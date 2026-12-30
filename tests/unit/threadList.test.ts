import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalStore } from '../../electron/store';
import {
  activeOrderKeyAt,
  computeDescendantRunSummary,
  deriveThreadListShelves,
  effectiveSnoozed,
  INDEFINITE_SNOOZE_UNTIL,
  isAutoSettlementCandidate,
  partitionThreadList,
  pinOrderKeyBetween,
  planReorderKeys,
  resolveCustomSnooze,
  resolveNextThreadAfterPark,
  resolveRootThreadId,
  resolveSnoozePresets,
  resolveThreadTopStatus,
  shouldRecedeThreadListRow,
  snoozeWakeLabel,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
} from '../../shared/threadList';
import { createInboxReturnTracker } from '../../src/utils/inboxReturnTracker';
import { createSidebarSessionsCache, stabilizeSidebarSessions } from '../../src/utils/sidebarSessions';
import type { Session } from '../../shared/types';

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  const now = 1_700_000_000_000;
  return {
    projectId: 'proj-1',
    title: overrides.id,
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'high',
    permissionMode: 'auto',
    status: 'idle',
    messages: [],
    totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    lastContextTokens: 0,
    totalCostUsd: 0,
    contextWindowTokens: 200_000,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('partitionThreadList splits pinned, active, working, snoozed, and settled accurately', () => {
  const now = 1_700_000_000_000;
  const sessions: Session[] = [
    makeSession({ id: 'pinned-running', status: 'running', pinnedAt: now - 5000 }),
    makeSession({ id: 'working-1', status: 'running', lastRunStartedAt: now - 2000 }),
    makeSession({ id: 'working-confirm', status: 'running', lastRunStartedAt: now - 1000 }),
    makeSession({ id: 'active-done', status: 'idle', lastRunCompletedAt: now - 500 }),
    makeSession({ id: 'snoozed-1', snoozedAt: now - 1000, snoozedUntil: now + 60_000 }),
    makeSession({ id: 'settled-1', settledOverride: 'settled', settledAt: now - 10_000 }),
    makeSession({ id: 'archived-1', archived: true }),
    makeSession({ id: 'child-1', parentId: 'active-done' }),
  ];

  const p = partitionThreadList({
    sessions,
    nowMs: now,
    workingShelfEnabled: true,
    pendingConfirmSessionIds: new Set(['working-confirm']),
  });

  // Pinned stays in Pinned even while running
  assert.deepEqual(
    p.pinnedThreads.map((s) => s.id),
    ['pinned-running']
  );
  // Running thread needing approval pops to Active; regular idle stays in Active
  assert.deepEqual(
    p.activeThreads.map((s) => s.id),
    ['active-done', 'working-confirm']
  );
  // Regular running unpinned thread collapses into Working shelf
  assert.deepEqual(
    p.workingThreads.map((s) => s.id),
    ['working-1']
  );
  assert.deepEqual(
    p.snoozedThreads.map((s) => s.id),
    ['snoozed-1']
  );
  assert.deepEqual(
    p.settledThreads.map((s) => s.id),
    ['settled-1']
  );
  assert.equal(p.nextSnoozeWakeAt, now + 60_000);
});

test('snooze wakes early on pending confirmation or fresh error and on timer expiry', () => {
  const now = 1_700_000_000_000;
  const snoozed = makeSession({
    id: 's1',
    snoozedAt: now - 10_000,
    snoozedUntil: now + 60_000,
  });

  assert.equal(effectiveSnoozed(snoozed, { nowMs: now }), true);
  // Pending confirmation wakes immediately
  assert.equal(effectiveSnoozed(snoozed, { nowMs: now, hasPendingConfirm: true }), false);
  // Timer passing wakes it
  assert.equal(effectiveSnoozed(snoozed, { nowMs: now + 60_001 }), false);

  // Fresh error after snoozedAt wakes it; old error before snoozedAt does not
  const oldErr = makeSession({
    id: 's2',
    status: 'error',
    lastRunCompletedAt: now - 20_000,
    snoozedAt: now - 10_000,
    snoozedUntil: now + 60_000,
  });
  assert.equal(effectiveSnoozed(oldErr, { nowMs: now }), true);

  const freshErr = makeSession({
    id: 's3',
    status: 'error',
    lastRunCompletedAt: now - 5_000,
    snoozedAt: now - 10_000,
    snoozedUntil: now + 60_000,
  });
  assert.equal(effectiveSnoozed(freshErr, { nowMs: now }), false);

  // A deliberate snooze of an existing quota limit is respected.
  const oldLimit = makeSession({
    id: 's4',
    status: 'rate_limited',
    lastRunCompletedAt: now - 20_000,
    snoozedAt: now - 10_000,
    snoozedUntil: now + 60_000,
  });
  assert.equal(effectiveSnoozed(oldLimit, { nowMs: now }), true);
  assert.equal(effectiveSnoozed(oldLimit, { nowMs: now, hasPendingConfirm: true }), false);
  const freshLimit = { ...oldLimit, id: 's5', lastRunCompletedAt: now - 5_000 };
  assert.equal(effectiveSnoozed(freshLimit, { nowMs: now }), false);
  const p = partitionThreadList({ sessions: [oldLimit, freshLimit], nowMs: now });
  assert.deepEqual(p.snoozedThreads.map((s) => s.id), ['s4']);
  assert.deepEqual(p.activeThreads.map((s) => s.id), ['s5']);

  // Wake countdown labels
  assert.equal(snoozeWakeLabel(INDEFINITE_SNOOZE_UNTIL, now), '∞');
  assert.equal(snoozeWakeLabel(now + 25 * 60_000, now), '25m');
  assert.equal(snoozeWakeLabel(now + 3 * 60 * 60_000, now), '3h');
});

test('deriveThreadListShelves hides collapsed shelf rows except the currently open thread', () => {
  const now = 1_700_000_000_000;
  const working = [makeSession({ id: 'w1', status: 'running' }), makeSession({ id: 'w2', status: 'running' })];
  const snoozed = [makeSession({ id: 'sn1', snoozedUntil: now + 60_000 })];
  const settled = Array.from({ length: 15 }, (_, i) =>
    makeSession({ id: `set-${i}`, settledOverride: 'settled', settledAt: now - i * 1000 })
  );

  // All collapsed, active session is in Working
  const collapsed = deriveThreadListShelves({
    workingThreads: working,
    snoozedThreads: snoozed,
    settledThreads: settled,
    workingShelfExpanded: false,
    snoozedShelfExpanded: false,
    settledShelfExpanded: false,
    activeSessionId: 'w2',
    settledLimit: THREAD_LIST_SETTLED_INITIAL_COUNT,
  });
  assert.deepEqual(
    collapsed.visibleWorkingThreads.map((s) => s.id),
    ['w2']
  );
  assert.equal(collapsed.visibleSnoozedThreads.length, 0);
  assert.equal(collapsed.renderedSettledThreads.length, 0);
  assert.equal(collapsed.settledCount, 15);
  assert.equal(collapsed.hiddenSettledCount, 5);

  // Expanded Settled shows first 10 + still includes active route thread if past page limit
  const expanded = deriveThreadListShelves({
    workingThreads: working,
    snoozedThreads: snoozed,
    settledThreads: settled,
    workingShelfExpanded: true,
    snoozedShelfExpanded: true,
    settledShelfExpanded: true,
    activeSessionId: 'set-14',
    settledLimit: THREAD_LIST_SETTLED_INITIAL_COUNT,
  });
  assert.equal(expanded.renderedSettledThreads.length, 11);
  assert.equal(expanded.renderedSettledThreads[10]!.id, 'set-14');
  assert.equal(expanded.hiddenSettledCount, 4);
});

test('resolveThreadTopStatus and shouldRecedeThreadListRow match t3code priority and visual hierarchy', () => {
  const now = 1_700_000_000_000;
  const base = makeSession({ id: 't1', lastVisitedAt: now - 5000, lastRunCompletedAt: now - 1000 });

  // Unseen completion -> Done (bright, does not recede)
  const doneRes = resolveThreadTopStatus(base, { nowMs: now });
  assert.equal(doneRes.topStatus?.label, 'Done');
  assert.equal(shouldRecedeThreadListRow({ ...doneRes, isActive: false }), false);

  // Visited after completion -> null topStatus (shows relative time, recedes)
  const readSess = makeSession({ id: 't2', lastVisitedAt: now, lastRunCompletedAt: now - 1000 });
  const readRes = resolveThreadTopStatus(readSess, { nowMs: now });
  assert.equal(readRes.topStatus, null);
  assert.equal(shouldRecedeThreadListRow({ ...readRes, isActive: false }), true);
  assert.equal(shouldRecedeThreadListRow({ ...readRes, isActive: true }), false);

  // Pending approval beats running status
  const runningApproval = makeSession({ id: 't3', status: 'running' });
  const appRes = resolveThreadTopStatus(runningApproval, {
    nowMs: now,
    hasPendingConfirm: true,
    pendingConfirmKind: 'tool',
  });
  assert.equal(appRes.topStatus?.label, 'Approval');
  assert.equal(shouldRecedeThreadListRow({ ...appRes, isActive: false }), false);

  // Pending question -> Input
  const qRes = resolveThreadTopStatus(runningApproval, {
    nowMs: now,
    hasPendingConfirm: true,
    pendingConfirmKind: 'question',
  });
  assert.equal(qRes.topStatus?.label, 'Input');
});

test('order keys sort cleanly and support midpoint insertion and reordering', () => {
  const mid = pinOrderKeyBetween('a', 'z');
  assert.ok(mid && 'a' < mid && mid < 'z');

  const newer = activeOrderKeyAt(1_700_000_010_000);
  const older = activeOrderKeyAt(1_700_000_000_000);
  assert.ok(newer < older, 'newer timestamp must sort before older');

  const plan = planReorderKeys({
    orderedIds: ['b', 'a', 'c'],
    keysById: new Map([
      ['a', 'mbn'],
      ['b', 'mdn'],
      ['c', 'mfn'],
    ]),
    movedId: 'b',
  });
  assert.equal(plan.length, 1);
  assert.equal(plan[0]!.id, 'b');
  assert.ok(plan[0]!.orderKey < 'mbn');

  // Top insertion above an active implied key also produces a strictly smaller key
  const aboveActive = pinOrderKeyBetween(null, newer);
  assert.ok(aboveActive && aboveActive < newer);
});

test('resolveNextThreadAfterPark picks the next remaining thread in Active/Pinned', () => {
  const p1 = makeSession({ id: 'p1', pinnedAt: 1 });
  const a1 = makeSession({ id: 'a1' });
  const a2 = makeSession({ id: 'a2' });
  const a3 = makeSession({ id: 'a3' });

  assert.equal(
    resolveNextThreadAfterPark({
      parkedIds: new Set(['a1']),
      currentSessionId: 'a1',
      pinnedThreads: [p1],
      activeThreads: [a1, a2, a3],
    }),
    'a2'
  );
  // Settling the last thread falls back to the previous one
  assert.equal(
    resolveNextThreadAfterPark({
      parkedIds: new Set(['a3']),
      currentSessionId: 'a3',
      pinnedThreads: [p1],
      activeThreads: [a1, a2, a3],
    }),
    'a2'
  );
  // Settling everything returns null (opens New screen)
  assert.equal(
    resolveNextThreadAfterPark({
      parkedIds: new Set(['p1', 'a1']),
      currentSessionId: 'a1',
      pinnedThreads: [p1],
      activeThreads: [a1],
    }),
    null
  );
});

test('snooze presets and custom snooze resolve valid future timestamps', () => {
  const now = new Date('2026-12-15T10:00:00');
  const presets = resolveSnoozePresets(now);
  assert.ok(presets.length >= 4);
  assert.equal(presets[presets.length - 1]!.id, 'indefinite');
  for (const p of presets) {
    assert.ok(p.snoozedUntil > now.getTime());
  }
  const dur = resolveCustomSnooze({ mode: 'duration', amount: 45, unit: 'minutes' }, now);
  assert.equal(dur, now.getTime() + 45 * 60_000);
});

test('LocalStore persists triage patches and runs inactivity auto-settlement cleanly', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chud-threads-store-'));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chud-threads-proj-'));
  try {
    const store = new LocalStore(dataDir);
    const proj = store.addProject(projDir);
    const recent = store.createSession({ projectId: proj.id, title: 'Recent chat', provider: 'claude', model: 'claude-sonnet-5-5' });
    const oldIdle = store.createSession({ projectId: proj.id, title: 'Old idle chat', provider: 'claude', model: 'claude-sonnet-5-5' });
    const oldPinned = store.createSession({ projectId: proj.id, title: 'Old pinned chat', provider: 'claude', model: 'claude-sonnet-5-5' });

    const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
    oldIdle.createdAt = tenDaysAgo;
    oldIdle.updatedAt = tenDaysAgo;
    oldPinned.createdAt = tenDaysAgo;
    oldPinned.updatedAt = tenDaysAgo;

    // Pin oldPinned via updateSessionTriage
    const updated = store.updateSessionTriage([
      { sessionId: oldPinned.id, patch: { pinnedAt: Date.now(), pinOrderKey: 'mmn' } },
      { sessionId: recent.id, patch: { lastVisitedAt: Date.now() } },
    ]);
    assert.equal(updated.length, 2);

    // Auto-settle should settle ONLY oldIdle (not recent, not pinned)
    assert.equal(isAutoSettlementCandidate(oldIdle, Date.now(), { autoSettleAfterDays: 7 }).settle, true);
    const settled = store.runAutoSettle(Date.now());
    assert.deepEqual(
      settled.map((s) => s.id),
      [oldIdle.id]
    );
    assert.equal(oldIdle.settledOverride, 'settled');
    assert.equal(oldPinned.settledOverride, undefined);

    store.saveNow();

    // Reload from disk and verify triage fields survived
    const reloaded = new LocalStore(dataDir);
    const reloadedOld = reloaded.getSessionSummary(oldIdle.id);
    const reloadedPin = reloaded.getSessionSummary(oldPinned.id);
    assert.equal(reloadedOld?.settledOverride, 'settled');
    assert.ok(reloadedPin?.pinnedAt);
    assert.equal(reloadedPin?.pinOrderKey, 'mmn');
  } finally {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // background startup backup handle may still be closing on Windows
    }
    try {
      fs.rmSync(projDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore
    }
  }
});

test('stabilizeSidebarSessions detects triage field changes for memoised Sidebar', () => {
  const cache = createSidebarSessionsCache();
  const s1 = makeSession({ id: 'a' });
  const first = stabilizeSidebarSessions(cache, [s1]);
  const same = stabilizeSidebarSessions(cache, [{ ...s1 }]);
  assert.equal(same, first);

  const settled = stabilizeSidebarSessions(cache, [{ ...s1, settledOverride: 'settled', settledAt: 1234 }]);
  assert.notEqual(settled, first);
  assert.equal(settled[0]!.settledOverride, 'settled');
});

test('parent stays in Working while a nested sub-session is still running', () => {
  const now = 1_700_000_200_000;
  const main = makeSession({
    id: 'main-1',
    status: 'idle',
    lastRunCompletedAt: now - 17 * 60_000,
    lastVisitedAt: now - 16 * 60_000,
  });
  const doneChild = makeSession({
    id: 'sub-done',
    parentId: 'main-1',
    status: 'idle',
    lastRunCompletedAt: now - 10 * 60_000,
  });
  const runningChild = makeSession({
    id: 'sub-running',
    parentId: 'main-1',
    status: 'running',
    lastRunStartedAt: now - 31 * 60_000,
  });
  const otherInbox = makeSession({
    id: 'other-1',
    status: 'idle',
    lastRunCompletedAt: now - 17 * 60_000,
  });

  // While sub-running is still working, main-1 must be in Working (even with sub-done finished)
  const part = partitionThreadList({
    sessions: [main, doneChild, runningChild, otherInbox],
    nowMs: now,
    unreadBySession: { 'sub-done': 'finished' },
    descendantAttnByParent: new Map([['main-1', 'finished']]),
  });
  assert.deepEqual(
    part.workingThreads.map((t) => t.id),
    ['main-1']
  );
  assert.deepEqual(
    part.activeThreads.map((t) => t.id),
    ['other-1']
  );

  // Top status shows Working (not Done) while a sub-session is still running
  const workingStatus = resolveThreadTopStatus(main, {
    nowMs: now,
    descendantAttn: 'finished',
    hasRunningDescendant: true,
  });
  assert.equal(workingStatus.status, 'working');
  assert.equal(workingStatus.topStatus?.label, 'Working');

  // Descendant run summary exposes the running sub-session's start time
  const summary = computeDescendantRunSummary([main, doneChild, runningChild]);
  assert.equal(summary.runningAncestors.has('main-1'), true);
  assert.equal(summary.earliestRunningStartedAtByParent.get('main-1'), now - 31 * 60_000);

  // If a sub-session needs confirmation, main-1 immediately moves to Active (needs attention)
  const confirmPart = partitionThreadList({
    sessions: [main, doneChild, runningChild],
    nowMs: now,
    descendantConfirmSessionIds: new Set(['main-1']),
    descendantAttnByParent: new Map([['main-1', 'confirm']]),
  });
  assert.deepEqual(
    confirmPart.activeThreads.map((t) => t.id),
    ['main-1']
  );
  assert.equal(confirmPart.workingThreads.length, 0);

  // Once sub-running finishes, main-1 returns to Active
  const finishedChild: Session = {
    ...runningChild,
    status: 'idle',
    lastRunCompletedAt: now,
  };
  const afterPart = partitionThreadList({
    sessions: [main, doneChild, finishedChild, otherInbox],
    nowMs: now,
    unreadBySession: { 'sub-running': 'finished' },
    descendantAttnByParent: new Map([['main-1', 'finished']]),
  });
  assert.equal(afterPart.workingThreads.length, 0);
  assert.ok(afterPart.activeThreads.some((t) => t.id === 'main-1'));

  // Viewing a nested sub-session resolves to its root so collapsed Working shelf still shows it
  assert.equal(resolveRootThreadId([main, doneChild, runningChild], 'sub-running'), 'main-1');
  const collapsedShelves = deriveThreadListShelves({
    workingThreads: [main],
    snoozedThreads: [],
    settledThreads: [],
    workingShelfExpanded: false,
    snoozedShelfExpanded: false,
    settledShelfExpanded: false,
    activeSessionId: resolveRootThreadId([main, doneChild, runningChild], 'sub-running'),
    settledLimit: THREAD_LIST_SETTLED_INITIAL_COUNT,
  });
  assert.deepEqual(
    collapsedShelves.visibleWorkingThreads.map((t) => t.id),
    ['main-1']
  );

  // Auto-settle must NOT settle an old parent while a sub-session is still running
  const oldParent = makeSession({
    id: 'old-parent',
    createdAt: now - 10 * 24 * 60 * 60_000,
    updatedAt: now - 10 * 24 * 60 * 60_000,
  });
  assert.equal(
    isAutoSettlementCandidate(oldParent, now, {
      autoSettleAfterDays: 7,
      hasRunningDescendant: true,
    }).settle,
    false
  );

  // Inbox return tracker also recognizes a parent with a running sub-session as working
  const tracker = createInboxReturnTracker();
  const obs1 = tracker.observe([main, runningChild]);
  assert.equal(obs1.isWorking(main), true);
  // Immediately leaves Working if parent/child raises an actionable confirm
  const obs2 = tracker.observe([main, runningChild], undefined, new Set(['main-1']));
  assert.equal(obs2.isWorking(main), false);
});

test('sub-session with a running background task keeps its parent in Working and invalidates sidebar cache', () => {
  const now = 1_700_000_300_000;
  const bgStart = now - 35_000;
  const parent = makeSession({
    id: 'module-7',
    status: 'idle',
    lastRunCompletedAt: now - 4 * 60_000,
    lastVisitedAt: now - 3 * 60_000,
  });
  const bgChild = makeSession({
    id: 'sub-bg',
    parentId: 'module-7',
    status: 'idle',
    lastRunCompletedAt: now - 40_000,
    activeBackgroundTasks: [
      {
        id: 'bg-1',
        label: 'Bake quarters and lobby sheets on the GPU',
        startedAt: bgStart,
        status: 'running',
      },
    ],
  });

  // Descendant summary treats the idle sub-session with an active background task as running
  const summary = computeDescendantRunSummary([parent, bgChild]);
  assert.equal(summary.runningAncestors.has('module-7'), true);
  assert.equal(summary.earliestRunningStartedAtByParent.get('module-7'), bgStart);

  // Parent is placed in Working (not Active inbox) while sub-session's background task runs
  const part = partitionThreadList({
    sessions: [parent, bgChild],
    nowMs: now,
  });
  assert.deepEqual(
    part.workingThreads.map((t) => t.id),
    ['module-7']
  );
  assert.equal(part.activeThreads.length, 0);

  // Inbox return tracker also treats parent as working while child's background task runs
  const tracker = createInboxReturnTracker();
  const obs = tracker.observe([parent, bgChild]);
  assert.equal(obs.isWorking(parent), true);

  // Sidebar cache must invalidate when activeBackgroundTasks starts or finishes while status stays idle
  const cache = createSidebarSessionsCache();
  const idleChild: Session = { ...bgChild, activeBackgroundTasks: undefined };
  const s1 = stabilizeSidebarSessions(cache, [parent, idleChild]);
  const s2 = stabilizeSidebarSessions(cache, [parent, bgChild]);
  assert.notEqual(s2, s1);
  assert.equal(s2[1]?.activeBackgroundTasks?.length, 1);
  const s3 = stabilizeSidebarSessions(cache, [parent, idleChild]);
  assert.notEqual(s3, s2);
  assert.equal(s3[1]?.activeBackgroundTasks, undefined);

  // Once the background task finishes, parent returns to Active
  const afterPart = partitionThreadList({
    sessions: [parent, idleChild],
    nowMs: now,
  });
  assert.equal(afterPart.workingThreads.length, 0);
  assert.deepEqual(
    afterPart.activeThreads.map((t) => t.id),
    ['module-7']
  );
});
