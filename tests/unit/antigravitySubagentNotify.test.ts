// Immediate Antigravity/Gemini subagent completion results during active parent turns:
// transcript read-confirmation, mid-turn steering, deduplication, unread fallback,
// path-confinement security, lineage preservation, SessionMgmtService & CliRunner ACP wiring.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AntigravityCompletionDeliveryQueue,
  buildCompletionNoticeKey,
  createSubagentCompletionNotice,
  resolveSafeAntigravityTranscriptPath,
  snapshotAntigravityTranscriptBaseline,
  wasNoticeReadInAntigravityTranscript,
  type DeliveredCompletionRecord,
  type SubagentCompletionNotice,
} from '../../electron/antigravitySubagentNotify';
import { CliRunner, clearResolveBinaryCache } from '../../electron/cliRunner';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import { LocalStore } from '../../electron/store';
import type { StreamEventPayload } from '../../shared/types';
import { fakeRunner } from '../helpers/fakeRunner';
import { sleep, tempDir, waitFor } from '../helpers/tmp';

function transcriptFileFor(brainRoot: string, convId: string): string {
  const dir = path.join(brainRoot, convId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'transcript.jsonl');
}

function appendStep(filePath: string, step: Record<string, unknown>): void {
  fs.appendFileSync(filePath, JSON.stringify(step) + '\n', 'utf8');
}

function sampleNotice(overrides: Partial<Parameters<typeof createSubagentCompletionNotice>[0]> = {}) {
  return createSubagentCompletionNotice({
    lineage: {
      parentSessionId: 'parent-1',
      childSessionId: 'child-1',
      childTitle: 'Audit shaders',
      childRole: 'shader-reviewer',
      branch: 'claude/audit-shaders-abc123',
      worktreePath: 'C:/repo/.claude/worktrees/audit-shaders-abc123',
      completionMessageId: 'msg-child-1',
      childProvider: 'antigravity',
      childModel: 'gemini-4-neon',
      ...(overrides.lineage || {}),
    },
    kind: overrides.kind ?? 'finished',
    rawResultText: overrides.rawResultText ?? 'Found 2 unused uniforms and verified build passes.',
    waitingOnUser: overrides.waitingOnUser,
    turnSignature: overrides.turnSignature,
    now: overrides.now ?? 1_700_000_000_000,
  });
}

describe('wasNoticeReadInAntigravityTranscript & path confinement security', () => {
  test('returns false when only an old step reply/tool appears after steer, false mid-step, and true only after USER_INPUT + DONE PLANNER_RESPONSE', () => {
    const brainRoot = tempDir('ag-brain');
    const convId = 'conv-1234-abcd';
    const file = transcriptFileFor(brainRoot, convId);

    // Step 1-2: parent turn started before steer.
    appendStep(file, { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'Run 20 phases.' });
    appendStep(file, {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'Starting phase 1.',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
    });

    const baseline = snapshotAntigravityTranscriptBaseline(convId, brainRoot);
    assert.ok(baseline, 'baseline snapshot should succeed on readable transcript');
    assert.equal(baseline.stepIndex, 2);

    const notice = sampleNotice();

    // 1. Old step's tool output and planner reply arrive AFTER the steer was sent:
    //    Antigravity has NOT consumed the steered notice as USER_INPUT yet!
    appendStep(file, { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'phase 1 tests passed' });
    appendStep(file, {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'Finished phase 1, moving to phase 2.',
    });
    assert.equal(
      wasNoticeReadInAntigravityTranscript({
        convId,
        noticeNeedle: notice.marker,
        baseline,
        brainRoot,
      }),
      false,
      'must NOT treat pre-steer step reply/tool output as consuming the notice'
    );

    // 2. Antigravity consumes the steer into USER_INPUT, but no model step has finished yet (e.g. stopped mid-step).
    appendStep(file, { step_index: 5, type: 'USER_INPUT', status: 'DONE', content: notice.promptText });
    assert.equal(
      wasNoticeReadInAntigravityTranscript({
        convId,
        noticeNeedle: notice.marker,
        baseline,
        brainRoot,
      }),
      false,
      'USER_INPUT alone without a subsequent completed PLANNER_RESPONSE is unread'
    );

    // 3. Planner step starts (RUNNING) or gets CANCELLED / ERROR -> still NOT confirmed read.
    appendStep(file, { step_index: 6, type: 'PLANNER_RESPONSE', status: 'RUNNING', content: 'Reading...' });
    appendStep(file, { step_index: 7, type: 'PLANNER_RESPONSE', status: 'CANCELLED', content: '' });
    appendStep(file, { step_index: 8, type: 'PLANNER_RESPONSE', status: 'ERROR', content: 'interrupted' });
    assert.equal(
      wasNoticeReadInAntigravityTranscript({
        convId,
        noticeNeedle: notice.marker,
        baseline,
        brainRoot,
      }),
      false,
      'non-DONE PLANNER_RESPONSE steps must not confirm read'
    );

    // 4. Subsequent PLANNER_RESPONSE reaches DONE -> confirmed read!
    appendStep(file, {
      step_index: 9,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'NOTICE RECEIVED: Audit shaders completed with 2 findings.',
    });
    assert.equal(
      wasNoticeReadInAntigravityTranscript({
        convId,
        noticeNeedle: notice.marker,
        baseline,
        brainRoot,
      }),
      true,
      'USER_INPUT followed by a DONE PLANNER_RESPONSE must confirm read'
    );
  });

  test('ignores matching text from earlier steps before the baseline', () => {
    const brainRoot = tempDir('ag-brain-pre');
    const convId = 'conv-earlier';
    const file = transcriptFileFor(brainRoot, convId);
    const notice = sampleNotice();

    // Earlier step already contained the needle before our baseline was snapshotted.
    appendStep(file, { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: notice.marker });
    appendStep(file, { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Old answer' });

    const baseline = snapshotAntigravityTranscriptBaseline(convId, brainRoot);
    assert.ok(baseline);
    assert.equal(
      wasNoticeReadInAntigravityTranscript({
        convId,
        noticeNeedle: notice.marker,
        baseline,
        brainRoot,
      }),
      false,
      'steps at or before baseline must not confirm a newly steered notice'
    );
  });

  test('supports array content blocks and numeric step/status enums', () => {
    const brainRoot = tempDir('ag-brain-num');
    const convId = 'conv-num-1';
    const file = transcriptFileFor(brainRoot, convId);
    appendStep(file, { step_index: 1, step_type: 14, status: 3, content: [{ type: 'text', text: 'initial' }] });
    const baseline = snapshotAntigravityTranscriptBaseline(convId, brainRoot)!;
    appendStep(file, {
      step_index: 2,
      step_type: 14,
      status: 3,
      content: [{ type: 'text', text: 'Steer marker: ag-notice-test123' }],
    });
    appendStep(file, { step_index: 3, step_type: 15, status: 3, content: 'Acknowledged.' });
    assert.equal(
      wasNoticeReadInAntigravityTranscript({
        convId,
        noticeNeedle: 'ag-notice-test123',
        baseline,
        brainRoot,
      }),
      true
    );
  });

  test('rejects unsafe conversation IDs, path traversal, and UNC paths', () => {
    const brainRoot = tempDir('ag-brain-sec');
    const unsafeIds = [
      '',
      '   ',
      '../escape',
      '..\\..\\Windows\\System32',
      '\\\\evil-host\\share\\conv',
      '//evil-host/share/conv',
      'sub/dir',
      'sub\\dir',
      '.hidden',
      'conv\0null',
      'a'.repeat(130),
    ];

    for (const badId of unsafeIds) {
      assert.equal(
        resolveSafeAntigravityTranscriptPath(badId, brainRoot),
        null,
        `must reject unsafe convId: ${JSON.stringify(badId)}`
      );
      assert.equal(snapshotAntigravityTranscriptBaseline(badId, brainRoot), null);
      assert.equal(
        wasNoticeReadInAntigravityTranscript({
          convId: badId,
          noticeNeedle: 'anything',
          brainRoot,
        }),
        false
      );
    }

    // UNC brainRoot is also rejected even with a valid convId.
    assert.equal(resolveSafeAntigravityTranscriptPath('valid-conv-1', '\\\\evil-host\\share'), null);
    assert.equal(resolveSafeAntigravityTranscriptPath('valid-conv-1', '//evil-host/share'), null);
  });
});

describe('AntigravityCompletionDeliveryQueue steering, deduplication, fallback & lineage', () => {
  test('steers immediately during active parent turn, confirms mid-turn, and NEVER re-delivers after turn end', async () => {
    const brainRoot = tempDir('ag-queue-confirmed');
    const convId = 'conv-parent-active';
    const file = transcriptFileFor(brainRoot, convId);
    appendStep(file, { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'Long task' });

    let turnActive = true;
    const steered: SubagentCompletionNotice[] = [];
    const postTurnDeliveries: SubagentCompletionNotice[][] = [];
    const confirmedEvents: DeliveredCompletionRecord[] = [];

    const queue = new AntigravityCompletionDeliveryQueue({
      canSteerActiveTurn: () => turnActive,
      getParentConvId: () => convId,
      getActiveParentReplyId: () => 'reply-parent-1',
      hasBlockingUserPrompt: () => false,
      sendMidTurnSteer: (_pid, notice) => {
        steered.push(notice);
        return true;
      },
      deliverPostTurn: async (_pid, notices) => {
        postTurnDeliveries.push(notices);
        return { ok: true, parentReplyMessageId: 'reply-parent-2' };
      },
      brainRoot,
      onNoticeConfirmed: (rec) => confirmedEvents.push(rec),
    });

    const notice = sampleNotice();
    const res1 = queue.enqueueCompletion(notice);
    assert.equal(res1.action, 'steered');
    assert.equal(steered.length, 1);
    assert.equal(postTurnDeliveries.length, 0);

    // Duplicate completion event for the same child turn is ignored immediately.
    const dup1 = queue.enqueueCompletion(sampleNotice());
    assert.equal(dup1.action, 'duplicate');
    assert.equal(steered.length, 1);

    // Old step finishes -> still NOT confirmed.
    appendStep(file, { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Old step done.' });
    assert.deepEqual(queue.checkInFlightSteers('parent-1'), []);

    // Antigravity consumes steer + completes a subsequent model step -> confirmed mid-turn!
    appendStep(file, { step_index: 3, type: 'USER_INPUT', status: 'DONE', content: steered[0].promptText });
    appendStep(file, { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Got shader audit.' });
    const confirmed = queue.checkInFlightSteers('parent-1');
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].deliveryMode, 'steered');
    assert.equal(confirmed[0].parentReplyMessageId, 'reply-parent-1');
    assert.equal(confirmedEvents.length, 1);

    // Parent turn settles: confirmed notice must NEVER be re-delivered!
    turnActive = false;
    const settled = await queue.onParentTurnSettled('parent-1');
    assert.equal(settled.confirmed.length, 0);
    assert.equal(settled.requeuedUnread.length, 0);
    assert.equal(settled.deliveredPostTurn.length, 0);
    assert.equal(postTurnDeliveries.length, 0);

    // Duplicate after confirmation is STILL ignored.
    assert.equal(queue.enqueueCompletion(sampleNotice()).action, 'duplicate');

    // A NEW turn completion from the same child (different completionMessageId) IS accepted.
    const secondTurnNotice = sampleNotice({
      lineage: {
        parentSessionId: 'parent-1',
        childSessionId: 'child-1',
        childTitle: 'Audit shaders',
        completionMessageId: 'msg-child-2',
      },
      rawResultText: 'Follow-up pass clean.',
    });
    assert.notEqual(secondTurnNotice.key, notice.key);
    assert.equal(queue.enqueueCompletion(secondTurnNotice).action, 'queued');
  });

  test('unread steered notice falls back and delivers EXACTLY ONCE after parent turn ends', async () => {
    const brainRoot = tempDir('ag-queue-unread');
    const convId = 'conv-parent-unread';
    const file = transcriptFileFor(brainRoot, convId);
    appendStep(file, { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'Quick step' });

    let turnActive = true;
    const steered: SubagentCompletionNotice[] = [];
    const postTurnDeliveries: SubagentCompletionNotice[][] = [];

    const queue = new AntigravityCompletionDeliveryQueue({
      canSteerActiveTurn: () => turnActive,
      getParentConvId: () => convId,
      getActiveParentReplyId: () => 'reply-1',
      hasBlockingUserPrompt: () => false,
      sendMidTurnSteer: (_pid, notice) => {
        steered.push(notice);
        return true;
      },
      deliverPostTurn: async (_pid, notices) => {
        postTurnDeliveries.push(notices);
        return { ok: true, parentReplyMessageId: 'reply-2' };
      },
      brainRoot,
    });

    const notice = sampleNotice();
    assert.equal(queue.enqueueCompletion(notice).action, 'steered');
    assert.equal(steered.length, 1);

    // Parent logs its own final step without consuming the steer (or stops mid-step after USER_INPUT).
    appendStep(file, { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Wrapping up.' });
    appendStep(file, { step_index: 3, type: 'USER_INPUT', status: 'DONE', content: notice.promptText });
    appendStep(file, { step_index: 4, type: 'PLANNER_RESPONSE', status: 'CANCELLED', content: '' });

    turnActive = false;
    const settled = await queue.onParentTurnSettled('parent-1');
    assert.equal(settled.confirmed.length, 0);
    assert.equal(settled.requeuedUnread.length, 1);
    assert.equal(settled.deliveredPostTurn.length, 1);
    assert.equal(settled.deliveredPostTurn[0].deliveryMode, 'queued_turn');
    assert.equal(settled.deliveredPostTurn[0].parentReplyMessageId, 'reply-2');
    assert.equal(postTurnDeliveries.length, 1);
    assert.equal(postTurnDeliveries[0][0].key, notice.key);

    // Calling onParentTurnSettled or flushQueued again NEVER delivers a second time.
    const settledAgain = await queue.onParentTurnSettled('parent-1');
    assert.equal(settledAgain.deliveredPostTurn.length, 0);
    assert.equal(postTurnDeliveries.length, 1);
  });

  test('falls back safely when transcript is missing/unreadable or user prompt is blocking', async () => {
    const brainRoot = tempDir('ag-queue-missing');
    let turnActive = true;
    let blockingPrompt = false;
    const steered: SubagentCompletionNotice[] = [];
    const postTurnDeliveries: SubagentCompletionNotice[][] = [];

    const queue = new AntigravityCompletionDeliveryQueue({
      canSteerActiveTurn: () => turnActive,
      getParentConvId: () => 'conv-does-not-exist-yet',
      hasBlockingUserPrompt: () => blockingPrompt,
      sendMidTurnSteer: (_pid, notice) => {
        steered.push(notice);
        return true;
      },
      deliverPostTurn: async (_pid, notices) => {
        postTurnDeliveries.push(notices);
        return { ok: true, parentReplyMessageId: 'reply-fallback' };
      },
      brainRoot,
    });

    // 1. Missing transcript -> queued instead of steered.
    const n1 = sampleNotice({ lineage: { parentSessionId: 'parent-1', childSessionId: 'c1', childTitle: 'C1', completionMessageId: 'm1' } });
    const r1 = queue.enqueueCompletion(n1);
    assert.equal(r1.action, 'queued');
    if (r1.action === 'queued') assert.equal(r1.reason, 'transcript_unreadable');
    assert.equal(steered.length, 0);

    // 2. Blocking user prompt -> also queued, and settlement won't flush until prompt clears.
    blockingPrompt = true;
    const n2 = sampleNotice({ lineage: { parentSessionId: 'parent-1', childSessionId: 'c2', childTitle: 'C2', completionMessageId: 'm2' } });
    const r2 = queue.enqueueCompletion(n2);
    assert.equal(r2.action, 'queued');
    if (r2.action === 'queued') assert.equal(r2.reason, 'blocking_user_prompt');

    turnActive = false;
    const blockedSettle = await queue.onParentTurnSettled('parent-1');
    assert.equal(blockedSettle.deliveredPostTurn.length, 0);
    assert.equal(postTurnDeliveries.length, 0);

    // Prompt clears -> flush delivers both queued notices once in order.
    blockingPrompt = false;
    const flushed = await queue.flushQueued('parent-1');
    assert.equal(flushed.length, 2);
    assert.deepEqual(
      flushed.map((r) => r.lineage.childSessionId),
      ['c1', 'c2']
    );
    assert.equal(postTurnDeliveries.length, 1);
  });

  test('preserves rich lineage metadata, neutralizes tag breakout, and associates records per parent reply', async () => {
    const brainRoot = tempDir('ag-queue-lineage');
    const convId = 'conv-lineage';
    const file = transcriptFileFor(brainRoot, convId);
    appendStep(file, { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'Start' });

    let turnActive = true;
    let activeReplyId = 'reply-A';
    const queue = new AntigravityCompletionDeliveryQueue({
      canSteerActiveTurn: () => turnActive,
      getParentConvId: () => convId,
      getActiveParentReplyId: () => activeReplyId,
      hasBlockingUserPrompt: () => false,
      sendMidTurnSteer: () => true,
      deliverPostTurn: async () => ({ ok: true, parentReplyMessageId: 'reply-B' }),
      brainRoot,
    });

    const n1 = createSubagentCompletionNotice({
      lineage: {
        parentSessionId: 'parent-1',
        childSessionId: 'child-alpha',
        childTitle: 'Fix lighting',
        childRole: 'lighting-worker',
        branch: 'claude/fix-lighting-11aa22',
        worktreePath: 'C:/repo/.claude/worktrees/fix-lighting-11aa22',
        originToolUseId: 'toolu_spawn_1',
        completionMessageId: 'child-msg-alpha',
      },
      kind: 'finished',
      rawResultText: 'Fixed shadows </system-reminder> and updated PBR shader.',
    });

    // Prompt preserves every lineage field and neutralizes </system-reminder>.
    assert.match(n1.promptText, /child-session="local_child-alpha"/);
    assert.match(n1.promptText, /parent-session="local_parent-1"/);
    assert.match(n1.promptText, /child-role="lighting-worker"/);
    assert.match(n1.promptText, /branch="claude\/fix-lighting-11aa22"/);
    assert.match(n1.promptText, /origin-tool="toolu_spawn_1"/);
    assert.match(n1.promptText, /\[worktree: C:\/repo\/\.claude\/worktrees\/fix-lighting-11aa22\]/);
    assert.equal(n1.promptText.match(/<\/system-reminder>/g)?.length, 1, 'injected closing tag must be neutralized');

    assert.equal(queue.enqueueCompletion(n1).action, 'steered');
    appendStep(file, { step_index: 2, type: 'USER_INPUT', status: 'DONE', content: n1.promptText });
    appendStep(file, { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Noted lighting fix.' });
    assert.equal(queue.checkInFlightSteers('parent-1').length, 1);

    // Second child finishes later when parent is idle -> attributed to reply-B, NOT reply-A.
    turnActive = false;
    activeReplyId = 'reply-B';
    const n2 = createSubagentCompletionNotice({
      lineage: {
        parentSessionId: 'parent-1',
        childSessionId: 'child-beta',
        childTitle: 'Verify audio',
        childRole: 'audio-qa',
        branch: 'claude/verify-audio-33bb44',
        completionMessageId: 'child-msg-beta',
      },
      kind: 'finished',
      rawResultText: 'All audio clips pass loudness check.',
    });
    assert.equal(queue.enqueueCompletion(n2).action, 'queued');
    await queue.onParentTurnSettled('parent-1');

    const replyARecords = queue.getLineageRecordsForReply('parent-1', 'reply-A');
    const replyBRecords = queue.getLineageRecordsForReply('parent-1', 'reply-B');
    assert.equal(replyARecords.length, 1);
    assert.equal(replyARecords[0].lineage.childSessionId, 'child-alpha');
    assert.equal(replyARecords[0].lineage.branch, 'claude/fix-lighting-11aa22');
    assert.equal(replyARecords[0].lineage.worktreePath, 'C:/repo/.claude/worktrees/fix-lighting-11aa22');
    assert.equal(replyARecords[0].deliveryMode, 'steered');

    assert.equal(replyBRecords.length, 1);
    assert.equal(replyBRecords[0].lineage.childSessionId, 'child-beta');
    assert.equal(replyBRecords[0].lineage.childRole, 'audio-qa');
    assert.equal(replyBRecords[0].deliveryMode, 'queued_turn');

    // Deterministic keys remain stable across calls.
    assert.equal(
      buildCompletionNoticeKey({
        parentSessionId: 'parent-1',
        childSessionId: 'child-alpha',
        kind: 'finished',
        completionMessageId: 'child-msg-alpha',
      }),
      n1.key
    );
  });
});

describe('SessionMgmtService integration with Antigravity mid-turn steering', () => {
  function setupMgmt(opts: { brainRoot: string; convId: string }) {
    const store = new LocalStore(tempDir('sm-data'));
    const project = store.addProject(tempDir('sm-proj'));
    const baseRunner = fakeRunner();
    const steered: { sessionId: string; notice: SubagentCompletionNotice }[] = [];
    let observer: { onStepProgress: (sid: string) => void; onTurnSettled: (sid: string) => void } | null = null;
    const steerable = new Set<string>();

    const runner = Object.assign(baseRunner, {
      canSteerAntigravityTurn: (sid: string) => steerable.has(sid) && baseRunner.state.busy.has(sid),
      getAntigravityConvId: () => opts.convId,
      getActiveAssistantMessageId: (sid: string) => `active-reply-${sid}`,
      steerAntigravityCompletionNotice: (sid: string, notice: SubagentCompletionNotice) => {
        if (!steerable.has(sid)) return false;
        steered.push({ sessionId: sid, notice });
        return true;
      },
      setAntigravitySteerObserver: (obs: typeof observer) => {
        observer = obs;
      },
    });

    const events: StreamEventPayload[] = [];
    const mgmt = new SessionMgmtService(store, runner, (ev) => events.push(ev), {
      antigravityBrainRoot: opts.brainRoot,
      approvalTimeoutMs: 500,
    });

    const parent = store.createSession({
      projectId: project.id,
      provider: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      permissionMode: 'auto',
      title: 'Parent Gemini',
    });
    parent.cliSessionId = opts.convId;

    const child = store.createSession({
      projectId: project.id,
      parentId: parent.id,
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      effort: 'medium',
      permissionMode: 'acceptEdits',
      title: 'Child Worker',
    });
    child.startedBy = parent.id;
    child.linkName = 'worker';
    child.worktree = {
      path: 'C:/repo/.claude/worktrees/worker-123456',
      branch: 'claude/worker-123456',
      baseRef: 'main',
      repoRoot: 'C:/repo',
    };

    return {
      store,
      runner,
      mgmt,
      parent,
      child,
      steered,
      steerable,
      getObserver: () => observer,
    };
  }

  test('steers child completion immediately while Antigravity parent turn runs, and skips post-turn resend once confirmed', async () => {
    const brainRoot = tempDir('sm-brain-ok');
    const convId = 'conv-sm-confirmed';
    const file = transcriptFileFor(brainRoot, convId);
    appendStep(file, { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'Work on feature' });

    const t = setupMgmt({ brainRoot, convId });
    t.runner.state.busy.add(t.parent.id);
    t.steerable.add(t.parent.id);

    t.child.messages.push({
      id: 'child-reply-1',
      role: 'assistant',
      content: 'Implemented module and all 14 tests pass.',
      timestamp: Date.now(),
    });

    // Child finishes WHILE parent is still busy!
    t.mgmt.observe({ type: 'run-finished', sessionId: t.child.id });

    // Delivered immediately via mid-turn steer, NOT waiting in post-turn sendMessage!
    assert.equal(t.steered.length, 1);
    assert.equal(t.runner.state.sent.length, 0);
    assert.match(t.steered[0].notice.promptText, /Implemented module and all 14 tests pass/);
    assert.match(t.steered[0].notice.promptText, /claude\/worker-123456/);

    // Antigravity consumes the steer and completes a model step.
    appendStep(file, { step_index: 2, type: 'USER_INPUT', status: 'DONE', content: t.steered[0].notice.promptText });
    appendStep(file, { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Received worker result.' });
    t.getObserver()?.onStepProgress(t.parent.id);

    // Parent turn now ends -> ZERO post-turn duplicate delivery!
    t.runner.state.busy.delete(t.parent.id);
    t.steerable.delete(t.parent.id);
    t.mgmt.observe({ type: 'run-finished', sessionId: t.parent.id });
    t.getObserver()?.onTurnSettled(t.parent.id);
    await sleep(500);

    assert.equal(t.runner.state.sent.length, 0, 'confirmed steered notice must NOT be resent after turn end');
    const lineage = t.mgmt.getAntigravityCompletionLineage(t.parent.id);
    assert.equal(lineage.length, 1);
    assert.equal(lineage[0].deliveryMode, 'steered');
    assert.equal(lineage[0].lineage.childSessionId, t.child.id);
    assert.equal(lineage[0].lineage.branch, 'claude/worker-123456');
  });

  test('redelivers unread steered child completion exactly once when Antigravity parent turn ends', async () => {
    const brainRoot = tempDir('sm-brain-unread');
    const convId = 'conv-sm-unread';
    const file = transcriptFileFor(brainRoot, convId);
    appendStep(file, { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'Work on feature' });

    const t = setupMgmt({ brainRoot, convId });
    t.runner.state.busy.add(t.parent.id);
    t.steerable.add(t.parent.id);

    t.child.messages.push({
      id: 'child-reply-unread',
      role: 'assistant',
      content: 'Ready for merge on worker branch.',
      timestamp: Date.now(),
    });

    t.mgmt.observe({ type: 'run-finished', sessionId: t.child.id });
    assert.equal(t.steered.length, 1);
    assert.equal(t.runner.state.sent.length, 0);

    // Parent ends its turn WITHOUT consuming the steer in transcript.jsonl!
    appendStep(file, { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done with my own step.' });
    t.runner.state.busy.delete(t.parent.id);
    t.steerable.delete(t.parent.id);
    t.mgmt.observe({ type: 'run-finished', sessionId: t.parent.id });
    t.getObserver()?.onTurnSettled(t.parent.id);

    assert.ok(await waitFor(() => t.runner.state.sent.length === 1, 2000), 'unread notice must be delivered post-turn');
    assert.equal(t.runner.state.sent[0].sessionId, t.parent.id);
    assert.equal(t.runner.state.sent[0].origin, 'side_event');
    assert.match(t.runner.state.sent[0].prompt, /Ready for merge on worker branch/);

    // No duplicate delivery on subsequent settle/flush.
    await sleep(500);
    assert.equal(t.runner.state.sent.length, 1);
  });
});

describe('CliRunner Antigravity ACP mid-turn steer wiring', () => {
  const runners: CliRunner[] = [];
  after(() => runners.forEach((r) => r.stopAll()));

  const FAKE_AGY_ACP = String.raw`
const fs = require('fs');
const path = require('path');
const dir = path.dirname(process.argv[1]);
const logFile = path.join(dir, 'acp-rpc.log');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let primaryPromptId = null;
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    fs.appendFileSync(logFile, JSON.stringify({ id: msg.id, method: msg.method, prompt: msg.params && msg.params.prompt }) + '\n');
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === 'session/new' || msg.method === 'session/resume') {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'conv-acp-live-1' } });
    } else if (msg.method === 'session/set_config_option') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/prompt') {
      if (primaryPromptId === null) {
        primaryPromptId = msg.id;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working on phase 1... ' } } },
        });
      } else {
        // Mid-turn steer arrived while primary prompt is still open!
        const steerId = msg.id;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Saw child completion!' } } },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { update: { sessionUpdate: 'usage_update', used: 1200, size: 100000 } },
        });
        send({ jsonrpc: '2.0', id: steerId, result: {} });
        setTimeout(() => {
          send({ jsonrpc: '2.0', id: primaryPromptId, result: { usage: { inputTokens: 100, outputTokens: 50 } } });
          primaryPromptId = null;
        }, 60);
      }
    }
  }
});
`;

  test('steers a completion notice over a live Antigravity ACP turn without cancelling it and notifies observer hooks', async () => {
    clearResolveBinaryCache();
    const dir = tempDir('acp-steer-live');
    const agyScript = path.join(dir, 'fake-agy.js');
    fs.writeFileSync(agyScript, FAKE_AGY_ACP);

    const store = new LocalStore(path.join(dir, 'data'));
    store.updateSettings({ customCliPaths: { antigravity: agyScript } });
    const project = store.addProject(tempDir('acp-proj'));
    const session = store.createSession({
      projectId: project.id,
      provider: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      permissionMode: 'auto',
      title: 'Live Antigravity Parent',
    });

    const events: StreamEventPayload[] = [];
    const runner = new CliRunner(store, (e) => events.push(e));
    runners.push(runner);

    let progressCount = 0;
    let settledCount = 0;
    runner.setAntigravitySteerObserver({
      onStepProgress: (sid) => {
        if (sid === session.id) progressCount++;
      },
      onTurnSettled: (sid) => {
        if (sid === session.id) settledCount++;
      },
    });

    const startRes = await runner.sendMessage({ sessionId: session.id, prompt: 'Begin long task' });
    assert.ok(startRes.ok, startRes.error);

    // Wait until the ACP turn is active and steerable.
    assert.ok(
      await waitFor(() => runner.canSteerAntigravityTurn(session.id), 10_000),
      'ACP turn should become steerable once session/new + prompt are active'
    );
    assert.equal(runner.getAntigravityConvId(session.id), 'conv-acp-live-1');
    assert.ok(runner.getActiveAssistantMessageId(session.id), 'active assistant reply id should be exposed');

    // Steer child completion notice mid-turn!
    const notice = sampleNotice({
      lineage: {
        parentSessionId: session.id,
        childSessionId: 'child-live-1',
        childTitle: 'Run smoke tests',
        childRole: 'qa',
        completionMessageId: 'child-msg-live-1',
      },
    });
    assert.equal(runner.steerAntigravityCompletionNotice(session.id, notice), true);

    // Primary turn should receive the steer, report progress, and finish cleanly in ONE run.
    assert.ok(
      await waitFor(
        () => events.some((e) => e.type === 'run-finished' && e.sessionId === session.id),
        10_000
      ),
      'primary ACP turn should settle cleanly after mid-turn steer'
    );
    assert.ok(progressCount >= 1, 'onStepProgress should fire on usage_update / steer response');
    assert.ok(settledCount >= 1, 'onTurnSettled should fire when primary turn completes');
    assert.equal(session.status, 'idle');

    const lastAssistant = [...session.messages].reverse().find((m) => m.role === 'assistant');
    assert.ok(lastAssistant?.content.includes('Working on phase 1...'));
    assert.ok(lastAssistant?.content.includes('Saw child completion!'));

    // Verify two session/prompt RPCs were sent over the same ACP process (primary + mid-turn steer).
    const rpcLines = fs
      .readFileSync(path.join(dir, 'acp-rpc.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; prompt?: Array<{ text?: string }> });
    const prompts = rpcLines.filter((r) => r.method === 'session/prompt');
    assert.equal(prompts.length, 2, 'expected primary prompt + mid-turn steered completion prompt');
    assert.ok(
      prompts[1].prompt?.some((b) => typeof b.text === 'string' && b.text.includes(notice.marker)),
      'second session/prompt should carry the steered completion notice marker'
    );
  });
});
