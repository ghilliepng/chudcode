import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalStore } from '../../electron/store';
import {
  buildLineageTree,
  collectDescendantSessions,
  countRunningSubagentsByThread,
  formatLineageDuration,
  isInteractiveAgentSession,
  isProviderNativeSubagent,
  resolveLineageTiming,
} from '../../shared/lineage';
import { partitionThreadList, resolveRootThreadId } from '../../shared/threadList';
import {
  createLineageSessionsCache,
  stabilizeLineageSessions,
} from '../../src/utils/lineageSessions';
import type { Session } from '../../shared/types';

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  const now = 1_700_000_000_000;
  return {
    projectId: 'proj-1',
    title: overrides.id,
    provider: 'claude',
    model: 'claude-sonnet-5-6',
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

test('formatLineageDuration formats seconds, minutes, and zero-padded hours like T3 Code', () => {
  assert.equal(formatLineageDuration(0), '0s');
  assert.equal(formatLineageDuration(14_400), '14s');
  assert.equal(formatLineageDuration(59_999), '59s');
  assert.equal(formatLineageDuration(60_000), '1m');
  assert.equal(formatLineageDuration(36 * 60_000), '36m');
  assert.equal(formatLineageDuration(70 * 60_000), '1h 10m');
  assert.equal(formatLineageDuration((7 * 60 + 3) * 60_000), '7h 03m');
});

test('distinguishes read-only provider-native subagents from interactive child sessions', () => {
  const nativeSubagent = makeSession({
    id: 'sub-native',
    parentId: 'root',
    originToolUseId: 'toolu_123',
    subagentRole: 'Explore',
  });
  const interactiveChild = makeSession({
    id: 'sub-interactive',
    parentId: 'root',
    subagentRole: 'Reviewer',
  });

  assert.equal(isProviderNativeSubagent(nativeSubagent), true);
  assert.equal(isInteractiveAgentSession(nativeSubagent), false);
  assert.equal(isProviderNativeSubagent(interactiveChild), false);
  assert.equal(isInteractiveAgentSession(interactiveChild), true);
});

test('buildLineageTree handles concurrent & nested subagents and separates running vs previous without duplicating nodes', () => {
  const base = 1_700_000_000_000;
  const sessions: Session[] = [
    makeSession({ id: 'root', title: 'Main Feature', createdAt: base }),
    // Branch 1: running interactive child with a nested completed native subagent AND a running nested child
    makeSession({
      id: 'child-run',
      parentId: 'root',
      title: 'Village: shared building kit',
      provider: 'claude',
      status: 'running',
      createdAt: base + 1000,
      lastRunStartedAt: base + 1000,
    }),
    makeSession({
      id: 'grandchild-done',
      parentId: 'child-run',
      originToolUseId: 'toolu_gc1',
      title: 'Explore textures',
      provider: 'claude',
      status: 'idle',
      createdAt: base + 2000,
      lastRunStartedAt: base + 2000,
      lastRunCompletedAt: base + 32_000,
    }),
    makeSession({
      id: 'grandchild-run',
      parentId: 'child-run',
      title: 'Verify meshes',
      provider: 'codex',
      status: 'running',
      createdAt: base + 3000,
      lastRunStartedAt: base + 3000,
    }),
    // Branch 2: idle parent with a running grandchild -> stays in activeBranches to preserve hierarchy
    makeSession({
      id: 'child-waiting-on-nested',
      parentId: 'root',
      title: 'Village: tea merchant',
      provider: 'antigravity',
      status: 'idle',
      createdAt: base + 4000,
    }),
    makeSession({
      id: 'grandchild-active',
      parentId: 'child-waiting-on-nested',
      originToolUseId: 'toolu_gc2',
      title: 'Search assets',
      provider: 'antigravity',
      status: 'running',
      createdAt: base + 5000,
      lastRunStartedAt: base + 5000,
    }),
    // Branch 3: fully completed branch with nested completed grandchild -> collapsed in previousBranches
    makeSession({
      id: 'child-done',
      parentId: 'root',
      title: 'Village: old barn',
      provider: 'claude',
      status: 'idle',
      createdAt: base + 6000,
      lastRunStartedAt: base + 6000,
      lastRunCompletedAt: base + 126_000,
    }),
    makeSession({
      id: 'grandchild-also-done',
      parentId: 'child-done',
      title: 'Audit barn colliders',
      provider: 'codex',
      status: 'idle',
      createdAt: base + 7000,
      lastRunStartedAt: base + 7000,
      lastRunCompletedAt: base + 90_000,
    }),
    // Archived child is excluded
    makeSession({
      id: 'child-archived',
      parentId: 'root',
      archived: true,
      createdAt: base + 8000,
    }),
    // Unrelated root thread is excluded
    makeSession({ id: 'other-root', title: 'Unrelated Thread', createdAt: base + 9000 }),
  ];

  const tree = buildLineageTree({
    sessions,
    selectedSessionId: 'root',
  });

  assert.equal(tree.rootSession?.id, 'root');
  assert.equal(tree.viewingDescendantInMain, false);
  assert.equal(tree.runningCount, 3); // child-run, grandchild-run, grandchild-active
  assert.equal(tree.totalCount, 7);
  assert.equal(tree.previousCount, 2); // child-done + grandchild-also-done

  assert.deepEqual(
    tree.activeBranches.map((n) => n.session.id),
    ['child-run', 'child-waiting-on-nested']
  );
  // Active children sorted before completed siblings inside active branch
  assert.deepEqual(
    tree.activeBranches[0]!.children.map((n) => n.session.id),
    ['grandchild-run', 'grandchild-done']
  );
  assert.equal(tree.activeBranches[0]!.children[0]!.isReadOnly, false);
  assert.equal(tree.activeBranches[0]!.children[1]!.isReadOnly, true);
  assert.equal(tree.activeBranches[0]!.children[1]!.depth, 1);

  // Completed subtree sits cleanly in previousBranches with nested hierarchy intact
  assert.deepEqual(
    tree.previousBranches.map((n) => n.session.id),
    ['child-done']
  );
  assert.deepEqual(
    tree.previousBranches[0]!.children.map((n) => n.session.id),
    ['grandchild-also-done']
  );
  assert.equal(tree.previousBranches[0]!.completedDurationMs, 120_000);

  // Opening a child full-size still resolves the full root lineage tree and flags viewingDescendantInMain
  const fromChild = buildLineageTree({
    sessions,
    selectedSessionId: 'grandchild-run',
  });
  assert.equal(fromChild.rootSession?.id, 'root');
  assert.equal(fromChild.viewingDescendantInMain, true);
  assert.equal(fromChild.totalCount, 7);
});

test('sidebar subagent counts match the Subagents panel for every thread as agents start and finish', () => {
  const run = (id: string, parentId: string, extra: Partial<Session> = {}) =>
    makeSession({ id, parentId, status: 'running', ...extra });
  const done = (id: string, parentId: string) => makeSession({ id, parentId, status: 'idle' });
  const roots = ['a', 'b', 'c'];
  const rootSessions = [
    makeSession({ id: 'a', status: 'running' }), // a running thread never counts itself
    makeSession({ id: 'b' }),
    makeSession({ id: 'c' }),
  ];
  const check = (kids: Session[], expected: Record<string, number>, confirms = new Set<string>()) => {
    const sessions = [...rootSessions, ...kids];
    const counts = countRunningSubagentsByThread(sessions, confirms);
    assert.deepEqual(Object.fromEntries(counts), expected);
    for (const id of roots) {
      const tree = buildLineageTree({ sessions, selectedSessionId: id, pendingConfirmSessionIds: confirms });
      assert.equal(counts.get(id) ?? 0, tree.runningCount, `thread ${id}`);
    }
  };

  check([], {});
  check([run('a1', 'a'), run('b1', 'b')], { a: 1, b: 1 });
  // nested, provider-native and background-task agents count; finished ones do not
  const nested = [
    run('a1', 'a'),
    run('a2', 'a1', { originToolUseId: 'toolu_1' }),
    done('a3', 'a'),
    run('a4', 'a3'),
    makeSession({
      id: 'a5',
      parentId: 'a',
      activeBackgroundTasks: [{ id: 't', status: 'running' }] as unknown as Session['activeBackgroundTasks'],
    }),
    run('b1', 'b'),
  ];
  check(nested, { a: 4, b: 1 });
  // waiting for approval is not running, as in the panel
  check(nested, { a: 3, b: 1 }, new Set(['a1']));
  // an archived agent hides its branch
  check([run('a1', 'a', { archived: true }), run('a2', 'a1'), run('b1', 'b')], { b: 1 });
  // back to zero
  check([done('a1', 'a'), run('b1', 'b')], { b: 1 });
  check([done('a1', 'a'), done('b1', 'b')], {});
});

test('main sidebar partition hides all subagents while preserving parent-child relationships and working status', () => {
  const now = 1_700_000_000_000;
  const sessions: Session[] = [
    makeSession({ id: 'root-1', title: 'Catgirl horror project', status: 'idle', createdAt: now - 5000 }),
    makeSession({
      id: 'sub-1',
      parentId: 'root-1',
      title: 'Review: crash setting',
      status: 'running',
      lastRunStartedAt: now - 1000,
    }),
    makeSession({
      id: 'sub-nested',
      parentId: 'sub-1',
      originToolUseId: 'toolu_nested',
      title: 'Inspect logs',
      status: 'running',
      lastRunStartedAt: now - 500,
    }),
  ];

  const partition = partitionThreadList({
    sessions,
    nowMs: now,
    workingShelfEnabled: true,
  });

  // Main sidebar only lists the root thread; children stay hidden without changing parentId
  assert.deepEqual(
    partition.visibleThreads.map((s) => s.id),
    ['root-1']
  );
  assert.deepEqual(
    partition.workingThreads.map((s) => s.id),
    ['root-1']
  );
  assert.equal(sessions[1]!.parentId, 'root-1');
  assert.equal(sessions[2]!.parentId, 'sub-1');
  assert.equal(resolveRootThreadId(sessions, 'sub-nested'), 'root-1');
  assert.deepEqual(
    collectDescendantSessions(sessions, 'root-1').map((s) => s.id),
    ['sub-1', 'sub-nested']
  );
});

test('stabilizeLineageSessions ignores streamed message churn in descendants but reacts to status/title changes', () => {
  const cache = createLineageSessionsCache();
  const root = makeSession({ id: 'root', status: 'idle' });
  const child0 = makeSession({
    id: 'c1',
    parentId: 'root',
    status: 'running',
    stateDetail: 'Reading files',
    messages: [{ id: 'm1', role: 'assistant', content: 'hi', timestamp: 100 }],
  });
  const first = stabilizeLineageSessions(cache, [root, child0], 'root');

  // Stream 50 frames of growing content + updatedAt: list identity must not change!
  for (let i = 0; i < 50; i++) {
    const streamed = makeSession({
      id: 'c1',
      parentId: 'root',
      status: 'running',
      stateDetail: 'Reading files',
      updatedAt: 200 + i,
      messages: [{ id: 'm1', role: 'assistant', content: 'hi'.repeat(i + 1), timestamp: 100 }],
    });
    const next = stabilizeLineageSessions(cache, [root, streamed], 'root');
    assert.equal(next, first);
  }

  // Completing the child changes status -> produces a new list
  const done = makeSession({
    id: 'c1',
    parentId: 'root',
    status: 'idle',
    lastRunCompletedAt: 5000,
  });
  const afterDone = stabilizeLineageSessions(cache, [root, done], 'root');
  assert.notEqual(afterDone, first);
  assert.equal(afterDone[1]!.status, 'idle');
});

test('completed interactive and provider-native subagents persist across LocalStore restarts and remain loadable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chud-lineage-store-'));
  try {
    const store1 = new LocalStore(dir);
    const root = store1.createSession({
      projectId: 'p1',
      title: 'Parent Chat',
      provider: 'claude',
      model: 'claude-opus-5-6',
    });
    const interactive = store1.createSession({
      projectId: 'p1',
      parentId: root.id,
      title: 'Interactive Child',
      provider: 'codex',
      model: 'gpt-6.3-astra',
    });
    interactive.messages.push({
      id: 'im1',
      role: 'assistant',
      content: 'Interactive review complete.',
      timestamp: Date.now(),
      startedAt: Date.now() - 45_000,
      completedAt: Date.now(),
    });
    interactive.lastRunStartedAt = Date.now() - 45_000;
    interactive.lastRunCompletedAt = Date.now();

    const nativeSub = store1.createSession({
      projectId: 'p1',
      parentId: interactive.id,
      originToolUseId: 'toolu_abc',
      subagentRole: 'Explore',
      title: 'Nested Native Subagent',
      provider: 'claude',
      model: 'claude-haiku-5-5',
    });
    nativeSub.messages.push({
      id: 'nm1',
      role: 'assistant',
      content: 'Found 4 files.',
      timestamp: Date.now(),
    });
    store1.markSessionDirty(interactive.id);
    store1.markSessionDirty(nativeSub.id);
    store1.saveNow();

    // Simulate app restart with a fresh LocalStore pointing at the same dataDir
    const store2 = new LocalStore(dir);
    const snap = store2.getRendererStateSnapshot();

    // Lineage tree is immediately visible from the restarted snapshot
    const tree = buildLineageTree({
      sessions: snap.sessions,
      selectedSessionId: root.id,
    });
    assert.equal(tree.totalCount, 2);
    assert.equal(tree.runningCount, 0);
    assert.equal(tree.previousCount, 2);
    assert.equal(tree.previousBranches[0]!.session.id, interactive.id);
    assert.equal(tree.previousBranches[0]!.isReadOnly, false);
    assert.equal(tree.previousBranches[0]!.children[0]!.session.id, nativeSub.id);
    assert.equal(tree.previousBranches[0]!.children[0]!.isReadOnly, true);

    // Clicking parent or child loads messages cleanly from disk
    const loaded = store2.getSessionWithDescendants(root.id);
    const loadedInteractive = loaded.find((s) => s.id === interactive.id);
    const loadedNative = loaded.find((s) => s.id === nativeSub.id);
    assert.equal(loadedInteractive?.messages[0]?.content, 'Interactive review complete.');
    assert.equal(loadedNative?.messages[0]?.content, 'Found 4 files.');
    assert.equal(resolveLineageTiming(loadedInteractive!).completedDurationMs, 45_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
