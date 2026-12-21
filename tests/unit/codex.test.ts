// GPT sessions through `codex app-server`: protocol mapping (deltas, items, approvals, permission
// modes, rate limits, model/list) and a CodexSession driven by a fake app-server process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  CODEX_PERSISTENT_EFFORT,
  codexApprovalCard,
  codexApprovalReply,
  codexCancelReply,
  codexEffortLabel,
  codexFastTier,
  codexTurnEffort,
  codexTurnServiceTier,
  codexErrorMessage,
  codexItemToTool,
  codexNotice,
  codexPlanView,
  codexFullAccessActive,
  codexPolicyForMode,
  codexSessionPolicy,
  codexRateLimitBars,
  codexStatusProblem,
  codexTokenUsage,
  codexVersionOk,
  diffTokenUsage,
  isCodexModel,
  mergeRateLimitUpdate,
  parseCodexVersion,
  parseModelList,
  parseRateLimitsResponse,
  turnDiffFromUnified,
  unwrapShellCommand,
  type CodexModelInfo,
} from '../../shared/codex';
import { CodexAppServer } from '../../electron/codexAppServer';
import { needsColdCompact } from '../../shared/autoCompact';
import { idleForkDue } from '../../shared/idleCompact';
import { CodexSession, CodexTranscript, type CodexHost } from '../../electron/codexRunner';
import { SESSION_TOOL_TOKEN_ENV, SessionToolBridge } from '../../electron/sessionToolBridge';
import http from 'node:http';
import type { ThreadItem } from '../../shared/codexProtocol/generated/v2/ThreadItem';
import type { ChatMessage, ConfirmationDecision, PendingConfirmationRequest, Session, StreamEventPayload } from '../../shared/types';

// ── fixtures (shapes from codex-cli 0.178.0 `generate-ts`, values from a real model/list and rateLimits read) ──

const MODEL_LIST = {
  data: [
    {
      id: 'gpt-6.3-astra',
      model: 'gpt-6.3-astra',
      displayName: 'GPT-6.3-Astra',
      description: 'Frontier agentic coding model.',
      hidden: false,
      isDefault: true,
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map((reasoningEffort) => ({ reasoningEffort, description: '' })),
      defaultReasoningEffort: 'low',
      inputModalities: ['text', 'image', 'audio'],
      serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Faster responses' }, { id: 'bad tier!', name: 'x', description: '' }],
    },
    {
      id: 'gpt-6-luna',
      model: 'gpt-6-luna',
      displayName: 'GPT-6-Luna',
      description: '',
      hidden: false,
      isDefault: false,
      supportedReasoningEfforts: ['low', 'medium', 'high'].map((reasoningEffort) => ({ reasoningEffort, description: '' })),
      defaultReasoningEffort: 'medium',
      inputModalities: ['text'],
    },
    { id: 'secret-internal', model: 'secret-internal', displayName: 'Hidden', hidden: true, supportedReasoningEfforts: [], defaultReasoningEffort: 'low' },
    { id: 'gpt-6-luna', model: 'gpt-6-luna', displayName: 'Duplicate', hidden: false, supportedReasoningEfforts: [] },
    { id: 'bad id; rm -rf', model: 'bad id; rm -rf', displayName: 'Bad', hidden: false, supportedReasoningEfforts: [] },
  ],
  nextCursor: null,
};

const RATE_LIMITS = {
  ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: 'codex',
    limitName: null,
    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1797441129 },
    secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1798027929 },
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    planType: 'plus',
    rateLimitReachedType: null,
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: 'codex',
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1797441129 },
      secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1798027929 },
      planType: 'plus',
      rateLimitReachedType: null,
    },
  },
};

const msg = (): ChatMessage => ({ id: 'a1', role: 'assistant', content: '', thinking: '', tools: [], blocks: [], timestamp: 1 });

// ── models and versions ──

test('model/list: hidden, duplicate and unsafe ids are dropped; efforts and defaults kept', () => {
  const models = parseModelList(MODEL_LIST);
  assert.deepEqual(
    models.map((m) => m.id),
    ['gpt-6.3-astra', 'gpt-6-luna']
  );
  assert.equal(models[0].displayName, 'GPT-6.3-Astra');
  assert.equal(models[0].isDefault, true);
  assert.equal(models[0].defaultEffort, 'low');
  assert.deepEqual(models[0].efforts.slice(0, 5), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(parseModelList(null), []);
  assert.deepEqual(parseModelList({ data: 'nope' }), []);
});

test("effort: the model's own ids verbatim (ultra, persistent), never clamped; default when the model lacks it", () => {
  const [astra, luna] = parseModelList(MODEL_LIST);
  assert.deepEqual(astra.efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  assert.equal(codexTurnEffort({ codexEffort: 'ultra', effort: 'high' }, astra), 'ultra');
  assert.equal(codexTurnEffort({ codexEffort: CODEX_PERSISTENT_EFFORT, effort: 'high' }, astra), 'persistent');
  assert.equal(codexTurnEffort({ codexEffort: 'ultra', effort: 'high' }, luna), 'medium', 'not listed -> model default, not a mapped level');
  assert.equal(codexTurnEffort({ effort: 'max' }, luna), 'medium', 'no clamping of a Claude level');
  assert.equal(codexTurnEffort({ effort: 'high' }, luna), 'high', 'a session with no GPT effort yet keeps an exact match');
  assert.equal(codexTurnEffort({ codexEffort: 'ultra' }, undefined), 'ultra', 'unknown model list -> sent as is');
  assert.equal(codexTurnEffort({ codexEffort: 'bad id!' , effort: 'low' }, undefined), 'low');
  assert.deepEqual(['xhigh', 'persistent', 'ultra'].map(codexEffortLabel), ['XHigh', 'Persistent', 'Ultra']);
});

test("Fast: the model's service tier (priority), only when the model offers it", () => {
  const [astra, luna] = parseModelList(MODEL_LIST);
  assert.deepEqual(astra.serviceTiers, [{ id: 'priority', name: 'Fast', description: 'Faster responses' }], 'unsafe tier ids dropped');
  assert.deepEqual(luna.serviceTiers, []);
  assert.equal(codexFastTier(astra)!.id, 'priority');
  assert.equal(codexFastTier(luna), undefined);
  assert.equal(codexTurnServiceTier({ codexServiceTier: 'priority' }, astra), 'priority');
  assert.equal(codexTurnServiceTier({ codexServiceTier: 'priority' }, luna), undefined);
  assert.equal(codexTurnServiceTier({}, astra), undefined);
  assert.equal(codexFastTier({ ...astra, serviceTiers: undefined as never }), undefined, 'models cached before tiers existed');
});

test('GPT model ids and CLI versions', () => {
  for (const id of ['gpt-6.3-astra', 'gpt-5.6-luna', 'o4-mini', 'codex-mini-latest']) assert.equal(isCodexModel(id), true, id);
  for (const id of ['claude-opus-5-5', 'gemini-4-neon', '', 'qwen']) assert.equal(isCodexModel(id), false, id);
  assert.equal(parseCodexVersion('codex-cli 0.178.0'), '0.178.0');
  assert.equal(codexVersionOk('codex-cli 0.178.0'), true);
  assert.equal(codexVersionOk('0.177.1'), true);
  assert.equal(codexVersionOk('0.177.0'), false);
  assert.equal(codexVersionOk('0.99.9'), false);
  assert.equal(codexVersionOk('installed'), false);
  assert.match(codexStatusProblem({ state: 'too_old', version: '0.170.0' })!.fix!, /npm i -g @openai\/codex@latest/);
  assert.equal(codexStatusProblem({ state: 'signed_out' })!.fix, 'codex login');
  assert.equal(codexStatusProblem({ state: 'ok' }), null);
});

// ── permission modes ──

test('permission modes map like T3 Code', () => {
  const ask = codexPolicyForMode('manual', 'C:\\proj');
  assert.equal(ask.approvalPolicy, 'untrusted');
  assert.equal(ask.sandbox, 'read-only');
  assert.deepEqual(ask.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(ask.approvalsReviewer, 'user');
  assert.deepEqual(codexPolicyForMode('plan'), codexPolicyForMode('manual'));
  const edits = codexPolicyForMode('acceptEdits', 'C:\\proj');
  assert.equal(edits.approvalPolicy, 'on-request');
  assert.equal(edits.sandbox, 'workspace-write');
  assert.equal(edits.sandboxPolicy.type, 'workspaceWrite');
  assert.deepEqual((edits.sandboxPolicy as { writableRoots: string[] }).writableRoots, ['C:\\proj']);
  assert.equal(edits.approvalsReviewer, 'user');
  const auto = codexPolicyForMode('auto', 'C:\\proj');
  assert.equal(auto.approvalPolicy, 'on-request');
  assert.equal(auto.sandbox, 'workspace-write');
  assert.equal(auto.approvalsReviewer, 'user', 'no Codex auto-review: it spends ChatGPT plan usage');
  const full = codexPolicyForMode('fullAccess');
  assert.equal(full.approvalPolicy, 'never');
  assert.equal(full.sandbox, 'danger-full-access');
  assert.deepEqual(full.sandboxPolicy, { type: 'dangerFullAccess' });
  // unknown/missing -> the safest mapping
  assert.equal(codexPolicyForMode(undefined).sandbox, 'read-only');
});

test('Full access: a GPT chat with the flag gets never + dangerFullAccess; Plan and non-GPT chats never do', () => {
  const on = codexSessionPolicy({ provider: 'codex', permissionMode: 'auto', codexFullAccess: true }, 'C:\proj');
  assert.equal(on.approvalPolicy, 'never');
  assert.equal(on.sandbox, 'danger-full-access');
  assert.deepEqual(on.sandboxPolicy, { type: 'dangerFullAccess' });
  // the Chud mode is ignored while it is on, whichever it is (thread start/resume and every turn)
  for (const permissionMode of ['manual', 'acceptEdits', 'auto'] as const) {
    assert.deepEqual(codexSessionPolicy({ provider: 'codex', permissionMode, codexFullAccess: true }), on);
  }
  // Plan stays read-only (its plan note is added by the runner on permissionMode === 'plan')
  const plan = codexSessionPolicy({ provider: 'codex', permissionMode: 'plan', codexFullAccess: true });
  assert.deepEqual(plan, codexPolicyForMode('plan'));
  assert.equal(plan.sandbox, 'read-only');
  assert.equal(codexFullAccessActive({ provider: 'codex', permissionMode: 'plan', codexFullAccess: true }), false);
  // off, or not a literal true, or not a GPT chat: the normal mapping
  assert.deepEqual(codexSessionPolicy({ provider: 'codex', permissionMode: 'auto' }, 'C:\proj'), codexPolicyForMode('auto', 'C:\proj'));
  assert.deepEqual(codexSessionPolicy({ provider: 'codex', permissionMode: 'manual', codexFullAccess: 'yes' as never }), codexPolicyForMode('manual'));
  assert.deepEqual(codexSessionPolicy({ provider: 'claude', permissionMode: 'manual', codexFullAccess: true }), codexPolicyForMode('manual'));
});

// ── rate limits ──

test('rate limits: 5-hour and weekly windows, seconds -> ms, bars for the usage panel', () => {
  const now = 1797430000000;
  const limits = parseRateLimitsResponse(RATE_LIMITS, now)!;
  assert.deepEqual(
    limits.windows.map((w) => [w.id, w.label, w.usedPercent, w.resetsAt]),
    [
      ['five_hour', '5-hour', 12, 1797441129000],
      ['weekly', 'Weekly', 40, 1798027929000],
    ]
  );
  assert.equal(limits.planType, 'plus');
  const bars = codexRateLimitBars(limits, now);
  assert.deepEqual(
    bars.map((b) => [b.id, b.provider, b.label, b.pctLeft, b.checkedSource]),
    [
      ['codex:five_hour', 'codex', 'GPT · 5-hour', 88, 'codex'],
      ['codex:weekly', 'codex', 'GPT · Weekly', 60, 'codex'],
    ]
  );
  assert.equal(bars[0].resetInMs, 1797441129000 - now);
  assert.ok(bars[0].paceLeftPct > 0 && bars[0].paceLeftPct <= 100);
  assert.equal(parseRateLimitsResponse(null), null);
  assert.deepEqual(codexRateLimitBars(null), []);
});

test('rate limit updates are sparse: merge by window, ignore other buckets', () => {
  const now = 1797430000000;
  const prev = parseRateLimitsResponse(RATE_LIMITS, now)!;
  const upd = mergeRateLimitUpdate(prev, { rateLimits: { limitId: 'codex', primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1797441129 }, secondary: null } }, now + 1)!;
  assert.equal(upd.windows.find((w) => w.id === 'five_hour')!.usedPercent, 30);
  assert.equal(upd.windows.find((w) => w.id === 'weekly')!.usedPercent, 40);
  assert.equal(upd.planType, 'plus');
  const other = mergeRateLimitUpdate(prev, { rateLimits: { limitId: 'gpt-6-sol', primary: { usedPercent: 99, windowDurationMins: 300 } } }, now);
  assert.equal(other, prev);
  const first = mergeRateLimitUpdate(null, { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 60 } } }, now)!;
  assert.deepEqual(first.windows.map((w) => [w.id, w.label]), [['w60', '1-hour']]);
});

test('token usage: cached input split out; per-turn diff never negative', () => {
  const u = codexTokenUsage({ inputTokens: 11978, cachedInputTokens: 10112, outputTokens: 5, cacheWriteInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 11983 });
  assert.deepEqual(u, { inputTokens: 1866, outputTokens: 5, cacheReadTokens: 10112, cacheWriteTokens: 0 });
  assert.deepEqual(diffTokenUsage(u, { inputTokens: 1000, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }), {
    inputTokens: 866,
    outputTokens: 0,
    cacheReadTokens: 10112,
    cacheWriteTokens: 0,
  });
  assert.deepEqual(codexTokenUsage(undefined), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
});

// ── items and deltas ──

const cmdItem = (over: Partial<Record<string, unknown>> = {}): ThreadItem =>
  ({
    type: 'commandExecution',
    id: 'cmd1',
    command: '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command \'node -e "console.log(6*7)"\'',
    cwd: 'C:\\proj',
    processId: null,
    source: 'agent',
    status: 'inProgress',
    commandActions: [],
    aggregatedOutput: null,
    exitCode: null,
    durationMs: null,
    pluginId: null,
    scriptPath: null,
    ...over,
  }) as unknown as ThreadItem;

test('items -> tool rows: commands (shell unwrapped), file changes, MCP calls; text items are not tools', () => {
  assert.equal(unwrapShellCommand('bash -lc \'ls -la\''), 'ls -la');
  assert.equal(unwrapShellCommand('git status'), 'git status');
  const running = codexItemToTool(cmdItem())!;
  assert.equal(running.name, 'Bash');
  assert.equal(running.summary, 'node -e "console.log(6*7)"');
  assert.equal(running.status, 'running');
  assert.equal(codexItemToTool(cmdItem({ status: 'completed', exitCode: 0, aggregatedOutput: '42\n' }))!.status, 'done');
  assert.equal(codexItemToTool(cmdItem({ status: 'completed', exitCode: 1 }))!.status, 'error');
  assert.equal(codexItemToTool(cmdItem({ status: 'declined' }))!.status, 'error');

  const fc = codexItemToTool({
    type: 'fileChange',
    id: 'fc1',
    status: 'completed',
    changes: [{ path: 'C:\\proj\\src\\a.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+b' }],
  } as unknown as ThreadItem)!;
  assert.equal(fc.name, 'Edit');
  assert.equal(fc.summary, 'Edit a.ts');
  assert.match(fc.outputPreview!, /\+b/);

  const mcp = codexItemToTool({
    type: 'mcpToolCall',
    id: 'm1',
    server: 'blender',
    tool: 'get_scene_info',
    status: 'completed',
    arguments: { detail: true },
    result: { content: [{ type: 'text', text: 'Scene: 3 objects' }], structuredContent: null },
    error: null,
  } as unknown as ThreadItem)!;
  assert.equal(mcp.name, 'mcp__blender__get_scene_info');
  assert.equal(mcp.outputPreview, 'Scene: 3 objects');
  assert.equal(mcp.status, 'done');

  assert.equal(codexItemToTool({ type: 'agentMessage', id: 'x', text: 'hi' } as unknown as ThreadItem), null);
  assert.equal(codexItemToTool({ type: 'reasoning', id: 'r', summary: [], content: [] } as unknown as ThreadItem), null);
});

test('transcript: reasoning, text deltas and tools keep their order in blocks; completed items fill gaps', () => {
  const m = msg();
  const tr = new CodexTranscript(m);
  tr.apply('turn/started', { threadId: 't', turn: { id: 'turn1' } });
  assert.equal(tr.turnId, 'turn1');
  tr.apply('item/started', { threadId: 't', turnId: 'turn1', item: { type: 'reasoning', id: 'r1', summary: [], content: [] } });
  tr.apply('item/reasoning/summaryTextDelta', { turnId: 'turn1', itemId: 'r1', delta: 'Thinking ', summaryIndex: 0 });
  tr.apply('item/reasoning/summaryTextDelta', { turnId: 'turn1', itemId: 'r1', delta: 'hard', summaryIndex: 0 });
  // raw reasoning for an item with a summary is not shown twice
  tr.apply('item/reasoning/textDelta', { turnId: 'turn1', itemId: 'r1', delta: 'RAW', contentIndex: 0 });
  assert.equal(tr.apply('item/agentMessage/delta', { turnId: 'turn1', itemId: 'm1', delta: 'Let me ' }).changed, true);
  tr.apply('item/agentMessage/delta', { turnId: 'turn1', itemId: 'm1', delta: 'check.' });
  tr.apply('item/started', { turnId: 'turn1', item: cmdItem() });
  tr.apply('item/commandExecution/outputDelta', { turnId: 'turn1', itemId: 'cmd1', delta: '4' });
  tr.apply('item/commandExecution/outputDelta', { turnId: 'turn1', itemId: 'cmd1', delta: '2\n' });
  assert.equal(m.tools![0].outputPreview, '42\n');
  tr.apply('item/completed', { turnId: 'turn1', item: cmdItem({ status: 'completed', exitCode: 0, aggregatedOutput: '42\n' }) });
  tr.apply('item/agentMessage/delta', { turnId: 'turn1', itemId: 'm2', delta: 'It is 4' });
  // the completed item's full text wins over partial deltas
  tr.apply('item/completed', { turnId: 'turn1', item: { type: 'agentMessage', id: 'm2', text: 'It is 42.' } });
  // a message that never streamed still shows
  tr.apply('item/completed', { turnId: 'turn1', item: { type: 'agentMessage', id: 'm3', text: 'Done.' } });
  // notifications for another turn are ignored
  assert.equal(tr.apply('item/agentMessage/delta', { turnId: 'old', itemId: 'zz', delta: 'stale' }).changed, false);

  assert.deepEqual(
    m.blocks!.map((b) => (b.type === 'tool' ? `tool:${b.toolId}` : `${b.type}:${b.text}`)),
    ['thinking:Thinking hard', 'text:Let me check.', 'tool:cmd1', 'text:It is 42.', 'text:Done.']
  );
  assert.equal(m.content, 'Let me check.\n\nIt is 42.\n\nDone.');
  assert.equal(m.thinking, 'Thinking hard');
  assert.equal(m.tools![0].status, 'done');
  assert.equal(m.tools![0].summary, 'node -e "console.log(6*7)"');

  const done = tr.apply('turn/completed', { threadId: 't', turn: { id: 'turn1', status: 'completed', error: null } });
  assert.deepEqual(done.turnCompleted, { status: 'completed', error: undefined, errorInfo: undefined });
  const failed = new CodexTranscript(msg()).apply('turn/completed', {
    turn: { id: 'x', status: 'failed', error: { message: 'You hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' } },
  });
  assert.equal(failed.turnCompleted!.error, 'You hit your usage limit.');
  assert.equal(failed.turnCompleted!.errorInfo, 'usageLimitExceeded');
});

test('transcript: token usage, retries and errors are reported, not written into the text', () => {
  const m = msg();
  const tr = new CodexTranscript(m);
  const r = tr.apply('thread/tokenUsage/updated', {
    threadId: 't',
    turnId: 'x',
    tokenUsage: {
      total: { totalTokens: 11983, inputTokens: 11978, cachedInputTokens: 10112, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 },
      last: { totalTokens: 11983, inputTokens: 11978, cachedInputTokens: 10112, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 },
      modelContextWindow: 258400,
    },
  });
  assert.equal(r.tokens!.contextTokens, 11983);
  assert.equal(r.tokens!.contextWindow, 258400);
  assert.equal(tr.apply('error', { error: { message: 'Reconnecting… 1/5' }, willRetry: true }).retrying, 'Reconnecting… 1/5');
  assert.equal(tr.apply('error', { error: { message: 'stream disconnected' }, willRetry: false }).error, 'stream disconnected');
  assert.equal(m.content, '');
});

// ── approvals ──

test('command approval: card shows the command; replies accept / acceptForSession / decline / cancel', () => {
  const params = { kind: 'command', threadId: 't', turnId: 'u', itemId: 'cmd1', startedAtMs: 1, environmentId: null, command: 'npm test', cwd: 'C:\\proj', reason: 'Needs to run tests' };
  const card = codexApprovalCard('item/commandExecution/requestApproval', params)!;
  assert.equal(card.provider, 'codex');
  assert.equal(card.kind, 'tool');
  assert.equal(card.command, 'npm test');
  assert.equal(card.decisionReason, 'Needs to run tests');
  assert.equal(card.hasAlwaysOption, true);
  const d = (action: ConfirmationDecision['action']): ConfirmationDecision => ({ requestId: 'r', sessionId: 's', action });
  assert.deepEqual(codexApprovalReply('item/commandExecution/requestApproval', params, d('allow')), { decision: 'accept' });
  assert.deepEqual(codexApprovalReply('item/commandExecution/requestApproval', params, d('allow_always')), { decision: 'acceptForSession' });
  assert.deepEqual(codexApprovalReply('item/commandExecution/requestApproval', params, d('deny')), { decision: 'decline' });
  assert.deepEqual(codexCancelReply('item/commandExecution/requestApproval'), { decision: 'cancel' });
  // command missing from the request: taken from the started item
  const fromItem = codexApprovalCard('item/commandExecution/requestApproval', { ...params, command: null }, cmdItem())!;
  assert.match(fromItem.command!, /console\.log/);
  const net = codexApprovalCard('item/commandExecution/requestApproval', { ...params, networkApprovalContext: { host: 'registry.npmjs.org', protocol: 'https' } })!;
  assert.match(net.title, /registry\.npmjs\.org/);
});

test('file change approval reads the diff from the started item', () => {
  const item = {
    type: 'fileChange',
    id: 'fc1',
    status: 'inProgress',
    changes: [{ path: 'C:\\proj\\a.ts', kind: { type: 'update', move_path: null }, diff: '-old\n+new' }],
  } as unknown as ThreadItem;
  const params = { threadId: 't', turnId: 'u', itemId: 'fc1', startedAtMs: 1, reason: null };
  const card = codexApprovalCard('item/fileChange/requestApproval', params, item)!;
  assert.equal(card.title, 'Apply changes to a.ts?');
  assert.equal(card.filePath, 'C:\\proj\\a.ts');
  assert.match(card.inputPreview!, /\+new/);
  assert.deepEqual(codexApprovalReply('item/fileChange/requestApproval', params, { requestId: 'r', sessionId: 's', action: 'allow' }), { decision: 'accept' });
});

test('permissions approval grants what was asked, for the turn or the session; deny grants nothing', () => {
  const params = {
    threadId: 't', turnId: 'u', itemId: 'p1', environmentId: null, startedAtMs: 1, cwd: 'C:\\proj', reason: 'download deps',
    permissions: { network: { enabled: true }, fileSystem: null },
  };
  const card = codexApprovalCard('item/permissions/requestApproval', params)!;
  assert.match(card.title, /network access/);
  assert.deepEqual(codexApprovalReply('item/permissions/requestApproval', params, { requestId: 'r', sessionId: 's', action: 'allow' }), {
    permissions: { network: { enabled: true } },
    scope: 'turn',
  });
  assert.equal((codexApprovalReply('item/permissions/requestApproval', params, { requestId: 'r', sessionId: 's', action: 'allow_always' }) as { scope: string }).scope, 'session');
  assert.deepEqual(codexApprovalReply('item/permissions/requestApproval', params, { requestId: 'r', sessionId: 's', action: 'deny' }), { permissions: {}, scope: 'turn' });
});

test('request_user_input becomes a question card; answers go back by question id', () => {
  const params = {
    threadId: 't', turnId: 'u', itemId: 'q', isBlocking: true, autoResolutionMs: null,
    questions: [
      { id: 'db', header: 'Database', question: 'Which database?', isOther: true, isSecret: false, options: [{ label: 'Postgres', description: 'recommended' }, { label: 'SQLite', description: '' }] },
      { id: 'name', header: 'Name', question: 'Project name?', isOther: true, isSecret: false, options: null },
    ],
  };
  const card = codexApprovalCard('item/tool/requestUserInput', params)!;
  assert.equal(card.kind, 'question');
  assert.equal(card.questions!.length, 2);
  assert.deepEqual(card.questions![0].options[0], { label: 'Postgres', description: 'recommended' });
  const reply = codexApprovalReply('item/tool/requestUserInput', params, {
    requestId: 'r', sessionId: 's', action: 'allow', answers: { 'Which database?': 'SQLite', 'Project name?': 'demo' },
  });
  assert.deepEqual(reply, { answers: { db: { answers: ['SQLite'] }, name: { answers: ['demo'] } } });
  assert.deepEqual(codexApprovalReply('item/tool/requestUserInput', params, { requestId: 'r', sessionId: 's', action: 'deny' }), { answers: {} });
  assert.equal(codexApprovalCard('item/tool/requestUserInput', { ...params, questions: [] }), null);
});

test('MCP elicitation: form fields become questions and typed content; url mode; decline', () => {
  const form = {
    threadId: 't', turnId: null, serverName: 'blender', environmentId: null, mode: 'form', _meta: null,
    message: 'Export settings',
    requestedSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', title: 'Format', enum: ['glb', 'fbx'] },
        scale: { type: 'number', title: 'Scale', description: 'Scale factor' },
        apply: { type: 'boolean', title: 'Apply modifiers' },
      },
      required: ['format'],
    },
  };
  const card = codexApprovalCard('mcpServer/elicitation/request', form)!;
  assert.equal(card.kind, 'question');
  assert.deepEqual(card.questions!.map((q) => q.question), ['Format', 'Scale factor', 'Apply modifiers']);
  assert.deepEqual(card.questions![2].options.map((o) => o.label), ['Yes', 'No']);
  const reply = codexApprovalReply('mcpServer/elicitation/request', form, {
    requestId: 'r', sessionId: 's', action: 'allow', answers: { Format: 'fbx', 'Scale factor': '2.5', 'Apply modifiers': 'No' },
  });
  assert.deepEqual(reply, { action: 'accept', content: { format: 'fbx', scale: 2.5, apply: false }, _meta: null });
  assert.deepEqual(codexApprovalReply('mcpServer/elicitation/request', form, { requestId: 'r', sessionId: 's', action: 'deny' }), {
    action: 'decline', content: null, _meta: null,
  });
  const url = { threadId: 't', turnId: null, serverName: 'gh', environmentId: null, mode: 'url', _meta: null, message: 'Sign in', url: 'https://example.com/auth', elicitationId: 'e1' };
  const urlCard = codexApprovalCard('mcpServer/elicitation/request', url)!;
  assert.equal(urlCard.kind, 'tool');
  assert.equal(urlCard.inputPreview, 'https://example.com/auth');
  assert.deepEqual(codexApprovalReply('mcpServer/elicitation/request', url, { requestId: 'r', sessionId: 's', action: 'allow' }), {
    action: 'accept', content: null, _meta: null,
  });
  assert.deepEqual(codexCancelReply('mcpServer/elicitation/request'), { action: 'cancel', content: null, _meta: null });
});

// ── JSON-RPC client and a whole session against a fake app-server ──

type Line = Record<string, unknown>;

/** A stand-in `codex app-server`: reads JSON lines, `script` answers them. */
class FakeServer {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly received: Line[] = [];
  readonly proc: ChildProcessWithoutNullStreams;
  private buf = '';
  exited = false;

  constructor(private readonly script: (m: Line, s: FakeServer) => void) {
    const ee = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    Object.assign(ee, { stdin: this.stdin, stdout: this.stdout, stderr: this.stderr, pid: 4242, exitCode: null, killed: false });
    (ee as unknown as { kill: () => boolean }).kill = () => {
      this.exit(null);
      return true;
    };
    this.proc = ee;
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const m = JSON.parse(line) as Line;
        this.received.push(m);
        this.script(m, this);
      }
    });
  }

  send(m: Line): void {
    this.stdout.write(JSON.stringify(m) + '\n');
  }

  exit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    (this.proc as unknown as { exitCode: number | null }).exitCode = code ?? 1;
    setImmediate(() => this.proc.emit('close', code));
  }

  requests(method: string): Line[] {
    return this.received.filter((m) => m.method === method && m.id !== undefined);
  }
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting');
    await tick();
  }
}

test('client: unknown server requests get a JSON-RPC error instead of hanging; errors reject requests', async () => {
  const fake = new FakeServer((m, s) => {
    if (m.method === 'initialize') s.send({ id: m.id, result: { userAgent: 'x', codexHome: 'C:\\h', platformFamily: 'windows', platformOs: 'windows' } });
    if (m.method === 'boom') s.send({ id: m.id, error: { code: -32000, message: 'nope' } });
  });
  const rpc = new CodexAppServer({
    launch: { exe: 'node', prefixArgs: ['codex.js'] },
    cwd: '.',
    env: {},
    label: 'test',
    spawnFn: (exe, args) => {
      assert.deepEqual(args, ['codex.js', 'app-server', '-c', 'x=1']);
      return fake.proc;
    },
    extraArgs: ['-c', 'x=1'],
  });
  await rpc.start();
  assert.ok(fake.received.some((m) => m.method === 'initialized' && m.id === undefined));
  fake.send({ id: 99, method: 'item/tool/call', params: {} });
  await until(() => fake.received.some((m) => m.id === 99));
  const reply = fake.received.find((m) => m.id === 99)!;
  assert.equal((reply.error as { code: number }).code, -32601);
  await assert.rejects(rpc.request('boom', {}), /nope/);
  const pending = rpc.request('never', {});
  fake.exit(1);
  await assert.rejects(pending, /exited/);
  assert.equal(rpc.alive, false);
});

interface HostLog {
  events: StreamEventPayload[];
  cards: { meta: PendingConfirmationRequest; resolve: (d: ConfirmationDecision) => void }[];
  dismissed: string[];
  usage: unknown[];
  ended: { isError: boolean; errorText?: string; usageLimit: boolean }[];
  rate: unknown[];
}

function makeHost(session: Session, models: CodexModelInfo[] = []): { host: CodexHost; log: HostLog } {
  const log: HostLog = { events: [], cards: [], dismissed: [], usage: [], ended: [], rate: [] };
  const host: CodexHost = {
    getSession: (id) => (id === session.id ? session : undefined),
    scheduleSave: () => {},
    emit: (e) => log.events.push(e),
    isTurnCurrent: () => true,
    setActiveProcess: () => {},
    requestConfirmation: (meta, resolve) => log.cards.push({ meta, resolve }),
    dismissConfirmation: (id) => log.dismissed.push(id),
    clearConfirmations: () => {},
    recordUsage: (_s, _m, u) => log.usage.push(u),
    turnEnded: (s, m, info) => {
      log.ended.push({ isError: info.isError, errorText: info.errorText, usageLimit: info.usageLimit });
      if (s.status === 'running') s.status = info.isError ? 'error' : 'idle';
    },
    modelInfo: (id) => models.find((m) => m.id === id),
    onRateLimitsUpdated: (p) => log.rate.push(p),
    killTree: (child) => child.kill(),
  };
  return { host, log };
}

function makeSession(over: Partial<Session> = {}): Session {
  return {
    id: 's1',
    projectId: 'p',
    title: 'GPT',
    provider: 'codex',
    model: 'gpt-6-luna',
    effort: 'max',
    permissionMode: 'manual',
    status: 'running',
    messages: [],
    totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    lastContextTokens: 0,
    totalCostUsd: 0,
    contextWindowTokens: 0,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

const INIT = { userAgent: 'x', codexHome: 'C:\\h', platformFamily: 'windows', platformOs: 'windows' };

test('session: thread/start with MCP config + policy, turn/start with model and effort, approval round trip', async () => {
  const session = makeSession();
  const assistant = msg();
  session.messages.push({ id: 'u1', role: 'user', content: 'hi', timestamp: 1 }, assistant);
  const models = parseModelList(MODEL_LIST);
  const { host, log } = makeHost(session, models);
  const fake = new FakeServer((m, s) => {
    if (m.method === 'initialize') s.send({ id: m.id, result: INIT });
    // The user's own Codex config already has a "Blender" server: the shared one must not override it.
    if (m.method === 'config/read') s.send({ id: m.id, result: { config: { mcp_servers: { Blender: { command: 'mine' } } }, origins: {}, layers: null } });
    if (m.method === 'thread/start') s.send({ id: m.id, result: { thread: { id: 'thr_1' } } });
    if (m.method === 'turn/start') {
      s.send({ id: m.id, result: { turn: { id: 'turn_1', status: 'inProgress', items: [] } } });
      s.send({ method: 'turn/started', params: { threadId: 'thr_1', turn: { id: 'turn_1' } } });
      s.send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'Running it.' } });
      s.send({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: cmdItem({ command: 'npm test' }) } });
      s.send({ id: 'srv-1', method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: 'thr_1', turnId: 'turn_1', itemId: 'cmd1', startedAtMs: 1, environmentId: null } });
    }
    if (m.id === 'srv-1' && m.result) {
      s.send({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: cmdItem({ command: 'npm test', status: 'completed', exitCode: 0, aggregatedOutput: 'ok' }) } });
      s.send({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex', primary: { usedPercent: 3, windowDurationMins: 300 } } } });
      s.send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thr_1', turnId: 'turn_1',
          tokenUsage: {
            total: { totalTokens: 120, inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0 },
            last: { totalTokens: 120, inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0 },
            modelContextWindow: 200000,
          },
        },
      });
      s.send({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', error: null } } });
    }
  });
  const cs = new CodexSession(
    {
      sessionId: 's1',
      launch: { exe: 'node', prefixArgs: ['codex.js'] },
      env: {},
      cwd: 'C:\\proj',
      mcpServers: {
        blender: { command: 'uvx', args: ['blender-mcp'], env: { A: '1' } },
        github: { command: 'gh-mcp', args: [], env: {} },
      },
      mcpKey: 'k',
      spawnFn: () => fake.proc,
      idleShutdownMs: 60_000,
    },
    host
  );
  cs.startTurn({ assistantMsg: assistant, preTurnGit: null, turnNo: 1, text: 'run the tests', textWithHistory: 'HISTORY run the tests', imagePaths: ['C:\\img.png'] });
  await until(() => log.cards.length === 1);

  const ts = fake.requests('thread/start')[0].params as Record<string, unknown>;
  assert.equal(ts.cwd, 'C:\\proj');
  assert.equal(ts.approvalPolicy, 'untrusted');
  assert.equal(ts.sandbox, 'read-only');
  assert.equal(ts.approvalsReviewer, 'user');
  assert.equal(ts.model, 'gpt-6-luna');
  assert.deepEqual(ts.config, { mcp_servers: { github: { command: 'gh-mcp', args: [] } } }, "shared servers merge on top, never over the user's own");
  assert.equal(ts.developerInstructions, undefined, 'no extra developer instructions');
  assert.equal(session.cliSessionId, 'thr_1');

  const turn = fake.requests('turn/start')[0].params as Record<string, unknown>;
  assert.equal(turn.threadId, 'thr_1');
  assert.equal(turn.model, 'gpt-6-luna');
  assert.equal(turn.effort, 'medium', 'a level the model lacks is not clamped: the model default goes');
  assert.equal(turn.serviceTierForTurn, undefined, 'no Fast unless asked');
  assert.deepEqual(turn.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.deepEqual(turn.input, [
    { type: 'text', text: 'run the tests', text_elements: [] },
    { type: 'localImage', path: 'C:\\img.png' },
  ]);

  const card = log.cards[0];
  assert.equal(card.meta.id, 'codex:s1:srv-1');
  assert.equal(card.meta.command, 'npm test', 'command read from the started item');
  card.resolve({ requestId: card.meta.id, sessionId: 's1', action: 'allow_always' });
  await until(() => log.ended.length === 1);
  assert.deepEqual(fake.received.find((m) => m.id === 'srv-1')!.result, { decision: 'acceptForSession' });
  assert.deepEqual(log.ended[0], { isError: false, errorText: undefined, usageLimit: false });
  assert.deepEqual(log.usage[0], { inputTokens: 60, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0 });
  assert.equal(session.lastContextTokens, 120);
  assert.equal(session.contextWindowTokens, 200000);
  assert.equal(log.rate.length, 1);
  assert.equal(assistant.content, 'Running it.');
  assert.equal(assistant.tools![0].status, 'done');
  assert.equal(session.status, 'idle');
  assert.equal(cs.isTurnActive(), false);
  assert.equal(cs.alive, true, 'process stays for the next turn');
  cs.dispose();
});

test('session: resume an existing thread; Stop interrupts; open cards are cancelled; failed turns report usage limits', async () => {
  const session = makeSession({ cliSessionId: 'thr_old', permissionMode: 'auto' });
  const a1 = msg();
  session.messages.push({ id: 'u1', role: 'user', content: 'go', timestamp: 1 }, a1);
  const { host, log } = makeHost(session);
  let turnNo = 0;
  const fake = new FakeServer((m, s) => {
    if (m.method === 'initialize') s.send({ id: m.id, result: INIT });
    if (m.method === 'thread/resume') s.send({ id: m.id, result: { thread: { id: (m.params as { threadId: string }).threadId } } });
    if (m.method === 'turn/start') {
      turnNo++;
      const id = `turn_${turnNo}`;
      s.send({ id: m.id, result: { turn: { id } } });
      if (turnNo === 1) {
        s.send({ id: 'perm-1', method: 'item/permissions/requestApproval', params: { threadId: 'thr_old', turnId: id, itemId: 'p', environmentId: null, startedAtMs: 1, cwd: 'C:\\proj', reason: null, permissions: { network: { enabled: true }, fileSystem: null } } });
      } else {
        s.send({ method: 'turn/completed', params: { threadId: 'thr_old', turn: { id, status: 'failed', error: { message: "You've hit your usage limit. Try again later.", codexErrorInfo: 'usageLimitExceeded' } } } });
      }
    }
    if (m.method === 'turn/interrupt') {
      s.send({ id: m.id, result: {} });
      s.send({ method: 'serverRequest/resolved', params: { threadId: 'thr_old', requestId: 'perm-1' } });
      s.send({ method: 'turn/completed', params: { threadId: 'thr_old', turn: { id: 'turn_1', status: 'interrupted', error: null } } });
    }
  });
  const cs = new CodexSession(
    { sessionId: 's1', launch: { exe: 'node', prefixArgs: [] }, env: {}, cwd: 'C:\\proj', mcpServers: {}, mcpKey: 'k', spawnFn: () => fake.proc },
    host
  );
  cs.startTurn({ assistantMsg: a1, preTurnGit: null, turnNo: 1, text: 'go', textWithHistory: 'H go', imagePaths: [] });
  await until(() => log.cards.length === 1);
  const resume = fake.requests('thread/resume')[0].params as Record<string, unknown>;
  assert.equal(resume.threadId, 'thr_old');
  assert.equal(resume.approvalsReviewer, 'user');
  assert.equal(resume.config, null, 'no MCP servers -> no config override');
  const ts = fake.requests('turn/start')[0].params as Record<string, unknown>;
  assert.equal(ts.approvalPolicy, 'on-request');
  assert.equal((ts.sandboxPolicy as { type: string }).type, 'workspaceWrite');
  assert.equal(ts.effort, 'max', 'no model info -> effort passes through');

  assert.equal(cs.interrupt(), true);
  await until(() => log.ended.length === 1);
  assert.deepEqual(fake.requests('turn/interrupt')[0].params, { threadId: 'thr_old', turnId: 'turn_1' });
  assert.deepEqual(fake.received.find((m) => m.id === 'perm-1')!.result, { permissions: {}, scope: 'turn' }, 'open card cancelled on Stop');
  assert.ok(log.dismissed.includes('codex:s1:perm-1'));
  assert.equal(log.ended[0].isError, false);
  // a late answer to the dismissed card is not sent twice
  log.cards[0].resolve({ requestId: 'codex:s1:perm-1', sessionId: 's1', action: 'allow' });
  assert.equal(fake.received.filter((m) => m.id === 'perm-1').length, 1);

  // next turn on the same process: no new handshake, failed turn flagged as a usage limit
  const a2 = msg();
  session.status = 'running';
  cs.startTurn({ assistantMsg: a2, preTurnGit: null, turnNo: 2, text: 'again', textWithHistory: 'H again', imagePaths: [] });
  await until(() => log.ended.length === 2);
  assert.equal(fake.requests('initialize').length, 1);
  assert.equal(fake.requests('thread/resume').length, 1);
  assert.equal(log.ended[1].isError, true);
  assert.equal(log.ended[1].usageLimit, true);
  assert.match(log.ended[1].errorText || '', /^GPT usage limit reached on your ChatGPT plan[\s\S]*Codex: You've hit your usage limit/);
  assert.equal(a2.isError, true);
  assert.match(a2.content, /usage limit/);
  cs.dispose();
});

test('session: a resume that fails opens a new thread whose first turn carries the chat history', async () => {
  const session = makeSession({ cliSessionId: 'thr_gone' });
  session.messages.push(
    { id: 'u0', role: 'user', content: 'earlier', timestamp: 1 },
    { id: 'a0', role: 'assistant', content: 'earlier reply', timestamp: 2 },
    { id: 'u1', role: 'user', content: 'now', timestamp: 3 }
  );
  const a1 = msg();
  session.messages.push(a1);
  const { host, log } = makeHost(session);
  const fake = new FakeServer((m, s) => {
    if (m.method === 'initialize') s.send({ id: m.id, result: INIT });
    if (m.method === 'thread/resume') s.send({ id: m.id, error: { code: -32600, message: 'thread not found' } });
    if (m.method === 'thread/start') s.send({ id: m.id, result: { thread: { id: 'thr_new' } } });
    if (m.method === 'turn/start') {
      s.send({ id: m.id, result: { turn: { id: 't1' } } });
      s.send({ method: 'turn/completed', params: { threadId: 'thr_new', turn: { id: 't1', status: 'completed', error: null } } });
    }
  });
  const cs = new CodexSession(
    { sessionId: 's1', launch: { exe: 'node', prefixArgs: [] }, env: {}, cwd: 'C:\\proj', mcpServers: {}, mcpKey: 'k', spawnFn: () => fake.proc },
    host
  );
  cs.startTurn({ assistantMsg: a1, preTurnGit: null, turnNo: 1, text: 'now', textWithHistory: 'HISTORY now', imagePaths: [] });
  await until(() => log.ended.length === 1);
  assert.equal(session.cliSessionId, 'thr_new');
  assert.equal((fake.requests('turn/start')[0].params as { input: { text: string }[] }).input[0].text, 'HISTORY now');
  cs.dispose();
});

test('session: the app-server dying mid-turn ends the turn as an error with its stderr', async () => {
  const session = makeSession();
  const a1 = msg();
  session.messages.push({ id: 'u1', role: 'user', content: 'x', timestamp: 1 }, a1);
  const { host, log } = makeHost(session);
  const fake = new FakeServer((m, s) => {
    if (m.method === 'initialize') s.send({ id: m.id, result: INIT });
    if (m.method === 'thread/start') s.send({ id: m.id, result: { thread: { id: 'thr' } } });
    if (m.method === 'turn/start') {
      s.send({ id: m.id, result: { turn: { id: 't1' } } });
      s.stderr.write('fatal: sandbox setup failed\n');
      setTimeout(() => s.exit(3), 20);
    }
  });
  const cs = new CodexSession(
    { sessionId: 's1', launch: { exe: 'node', prefixArgs: [] }, env: {}, cwd: 'C:\\proj', mcpServers: {}, mcpKey: 'k', spawnFn: () => fake.proc },
    host
  );
  cs.startTurn({ assistantMsg: a1, preTurnGit: null, turnNo: 1, text: 'x', textWithHistory: 'x', imagePaths: [] });
  await until(() => log.ended.length === 1);
  assert.equal(log.ended[0].isError, true);
  assert.match(log.ended[0].errorText || '', /sandbox setup failed/);
  assert.equal(cs.alive, false);
});

// ── Codex-like rendering: plan, diff, notices, errors, compaction ──

test('plan updates become one TodoWrite row per turn, updated in place', () => {
  const m = msg();
  const tr = new CodexTranscript(m);
  tr.apply('turn/started', { threadId: 't', turn: { id: 'turn_1' } });
  tr.apply('turn/plan/updated', { threadId: 't', turnId: 'turn_1', explanation: null, plan: [{ step: 'Read code', status: 'inProgress' }, { step: 'Fix bug', status: 'pending' }] });
  tr.apply('turn/plan/updated', { threadId: 't', turnId: 'turn_1', explanation: 'Halfway', plan: [{ step: 'Read code', status: 'completed' }, { step: 'Fix bug', status: 'inProgress' }] });
  assert.equal(m.tools!.length, 1);
  assert.equal(m.tools![0].name, 'TodoWrite');
  assert.equal(m.tools![0].summary, 'Plan 1/2 · Fix bug');
  assert.equal(m.tools![0].inputPreview, 'Halfway\n\n[x] Read code\n[>] Fix bug');
  assert.equal(m.blocks!.filter((b) => b.type === 'tool').length, 1);
  tr.apply('turn/plan/updated', { threadId: 't', turnId: 'other', plan: [{ step: 'x', status: 'pending' }] });
  assert.equal(m.tools!.length, 1, 'other turns ignored');
  assert.equal(codexPlanView({ plan: [{ step: 'a', status: 'completed' }] })!.status, 'done');
  assert.equal(codexPlanView({ plan: [] }), null);
});

test('turn diff: kept from turn/diff/updated and summarised per file', () => {
  const m = msg();
  const tr = new CodexTranscript(m);
  tr.apply('turn/started', { threadId: 't', turn: { id: 'turn_1' } });
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1..2 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,3 @@',
    ' keep',
    '-old',
    '--- removed line that starts with dashes',
    '+new',
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1,2 @@',
    '+one',
    '+two',
  ].join('\n');
  tr.apply('turn/diff/updated', { threadId: 't', turnId: 'turn_1', diff });
  assert.equal(tr.diff, diff);
  assert.deepEqual(turnDiffFromUnified(tr.diff), {
    files: [
      { path: 'src/a.ts', added: 1, deleted: 2 },
      { path: 'new.txt', added: 2, deleted: 0 },
    ],
    totalAdded: 3,
    totalDeleted: 2,
  });
  assert.equal(turnDiffFromUnified(''), null);
});

test('items: plan text, web search actions, image generation, review mode', () => {
  const m = msg();
  const tr = new CodexTranscript(m);
  tr.apply('turn/started', { threadId: 't', turn: { id: 'turn_1' } });
  tr.apply('item/completed', { threadId: 't', turnId: 'turn_1', item: { type: 'plan', id: 'p1', text: '1. Do it' } });
  assert.equal(m.content, '1. Do it');
  const open = codexItemToTool({ type: 'webSearch', id: 'w', query: '', action: { type: 'openPage', url: 'https://example.com/x' }, results: null } as unknown as ThreadItem)!;
  assert.equal(open.summary, 'Open https://example.com/x');
  const img = codexItemToTool({ type: 'imageGeneration', id: 'i', status: 'completed', revisedPrompt: 'a cat', failure: null, generationId: null, savedPath: 'C:\\out\\cat.png', result: '' } as unknown as ThreadItem)!;
  assert.deepEqual([img.name, img.summary, img.outputPreview, img.status], ['ImageGen', 'Generated cat.png', 'C:\\out\\cat.png', 'done']);
  assert.equal(codexItemToTool({ type: 'exitedReviewMode', id: 'r', review: 'LGTM' } as ThreadItem)!.outputPreview, 'LGTM');
  assert.equal(codexItemToTool({ type: 'userMessage', id: 'u', content: [] } as unknown as ThreadItem), null);
});

test('errors: model-not-supported, sign-in and rate limits read as plain advice; unknown errors pass through', () => {
  assert.match(codexErrorMessage('modelNotFound', 'model gpt-x not found', 'gpt-x'), /“gpt-x” isn't available to your ChatGPT plan[\s\S]*npm i -g @openai\/codex@latest[\s\S]*Codex: model gpt-x not found/);
  assert.match(codexErrorMessage('badRequest', "The 'gpt-7' model is not supported when using Codex with a ChatGPT account.", 'gpt-7'), /isn't available to your ChatGPT plan/);
  assert.match(codexErrorMessage(null, 'This model is not supported for your plan', 'gpt-7'), /isn't available/);
  assert.match(codexErrorMessage('unauthorized', '401'), /codex login/);
  assert.match(codexErrorMessage('rateLimitExceeded', 'slow down'), /rate-limiting/);
  assert.match(codexErrorMessage({ httpConnectionFailed: { httpStatusCode: null } }, 'connect error'), /Couldn't reach OpenAI/);
  assert.match(codexErrorMessage('contextWindowExceeded', ''), /\/compact/);
  assert.equal(codexErrorMessage('other', 'Something odd'), 'Something odd');
});

test('notices: warnings, config/deprecation notices, reroutes and failed MCP servers', () => {
  assert.equal(codexNotice('warning', { threadId: null, message: 'Heads up' })!.text, 'Heads up');
  assert.equal(
    codexNotice('guardianWarning', { message: 'Automatic approval review approved (risk: low, authorization: high): reads local files only.' }),
    null
  );
  assert.match(
    codexNotice('guardianWarning', { message: 'Automatic approval review denied (risk: high, authorization: low): deletes files outside the project.' })!.text,
    /denied/
  );
  assert.equal(codexNotice('configWarning', { summary: 'Bad key', details: 'Remove foo', path: 'C:\\c.toml' })!.text, 'Config: Bad key Remove foo (C:\\c.toml)');
  assert.match(codexNotice('model/rerouted', { threadId: 't', turnId: 'x', fromModel: 'gpt-a', toModel: 'gpt-b', reason: 'highRiskCyberActivity' })!.text, /from gpt-a to gpt-b/);
  assert.match(codexNotice('mcpServer/startupStatus/updated', { name: 'blender', status: 'failed', error: 'spawn uvx ENOENT', failureReason: null })!.text, /blender is unavailable: spawn uvx ENOENT/);
  assert.equal(codexNotice('mcpServer/startupStatus/updated', { name: 'blender', status: 'ready', error: null }), null);
  assert.equal(codexNotice('item/agentMessage/delta', {}), null);
});

test("Chud Code's own compaction never runs on GPT sessions", () => {
  const s = makeSession({ cliSessionId: 'thr', lastContextTokens: 900_000, status: 'idle' });
  s.messages.push({ id: 'a', role: 'assistant', content: 'x', timestamp: 1, completedAt: 1, provider: 'codex' } as ChatMessage);
  assert.equal(needsColdCompact(s, 10 * 24 * 3600_000), false);
  assert.equal(idleForkDue(s, 10 * 24 * 3600_000, { idleMs: 1, switchMs: 1, minTokens: 1, testMode: false }), false);
});

test('session: /compact runs thread/compact/start; warnings show once; a silent interrupt says so; the turn diff reaches the host', async () => {
  const session = makeSession({ cliSessionId: 'thr' });
  const a1 = msg();
  session.messages.push({ id: 'u1', role: 'user', content: '/compact', timestamp: 1 }, a1);
  const ended: { isError: boolean; codexDiff?: unknown }[] = [];
  const { host } = makeHost(session);
  host.turnEnded = (s, _m, info) => {
    ended.push({ isError: info.isError, codexDiff: info.codexDiff });
    s.status = 'idle';
  };
  let turns = 0;
  const fake = new FakeServer((m, s) => {
    if (m.method === 'initialize') {
      s.send({ id: m.id, result: INIT });
      s.send({ method: 'configWarning', params: { summary: 'Unknown key x', details: null } });
    }
    if (m.method === 'thread/resume') {
      s.send({ id: m.id, result: { thread: { id: 'thr' } } });
      s.send({ method: 'configWarning', params: { summary: 'Unknown key x', details: null } });
    }
    if (m.method === 'thread/compact/start') {
      s.send({ id: m.id, result: {} });
      s.send({ method: 'turn/started', params: { threadId: 'thr', turn: { id: 'c1' } } });
      s.send({ method: 'item/completed', params: { threadId: 'thr', turnId: 'c1', item: { type: 'contextCompaction', id: 'cc' } } });
      s.send({ method: 'turn/completed', params: { threadId: 'thr', turn: { id: 'c1', status: 'completed', error: null } } });
    }
    if (m.method === 'turn/start') {
      turns++;
      s.send({ id: m.id, result: { turn: { id: 't2' } } });
      s.send({ method: 'turn/diff/updated', params: { threadId: 'thr', turnId: 't2', diff: 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' } });
      s.send({ method: 'turn/completed', params: { threadId: 'thr', turn: { id: 't2', status: 'interrupted', error: null } } });
    }
  });
  const cs = new CodexSession(
    { sessionId: 's1', launch: { exe: 'node', prefixArgs: [] }, env: {}, cwd: 'C:\\proj', mcpServers: {}, mcpKey: 'k', spawnFn: () => fake.proc },
    host
  );
  cs.startTurn({ assistantMsg: a1, preTurnGit: null, turnNo: 1, text: '/compact', textWithHistory: '/compact', imagePaths: [], compact: true });
  await until(() => ended.length === 1);
  assert.equal(fake.requests('turn/start').length, 0, 'no message sent for /compact');
  assert.deepEqual(fake.requests('thread/compact/start')[0].params, { threadId: 'thr' });
  assert.equal(a1.tools![0].name, 'Compact');
  assert.equal((a1.content.match(/Unknown key x/g) || []).length, 1, 'repeated config warning shown once');

  const a2 = msg();
  session.status = 'running';
  cs.startTurn({ assistantMsg: a2, preTurnGit: null, turnNo: 2, text: 'go', textWithHistory: 'go', imagePaths: [] });
  await until(() => ended.length === 2);
  assert.equal(turns, 1);
  assert.match(a2.content, /Codex stopped the turn/);
  assert.deepEqual(ended[1].codexDiff, { files: [{ path: 'x', added: 1, deleted: 1 }], totalAdded: 1, totalDeleted: 1 });
  cs.dispose();
});

test('session: /compact on a chat with no GPT conversation says so and sends nothing', async () => {
  const session = makeSession();
  const a1 = msg();
  session.messages.push({ id: 'u1', role: 'user', content: '/compact', timestamp: 1 }, a1);
  const { host, log } = makeHost(session);
  const fake = new FakeServer((m, s) => {
    if (m.method === 'initialize') s.send({ id: m.id, result: INIT });
  });
  const cs = new CodexSession(
    { sessionId: 's1', launch: { exe: 'node', prefixArgs: [] }, env: {}, cwd: 'C:\\proj', mcpServers: {}, mcpKey: 'k', spawnFn: () => fake.proc },
    host
  );
  cs.startTurn({ assistantMsg: a1, preTurnGit: null, turnNo: 1, text: '/compact', textWithHistory: '/compact', imagePaths: [], compact: true });
  await until(() => log.ended.length === 1);
  assert.match(a1.content, /Nothing to compact yet/);
  assert.equal(fake.requests('thread/start').length + fake.requests('thread/compact/start').length, 0);
  cs.dispose();
});

test('session: persistent effort and Fast go on turn/start verbatim; a long turn outlives the idle timer and Stop still interrupts it', async () => {
  const session = makeSession({ model: 'gpt-6.3-astra', codexEffort: 'persistent', codexServiceTier: 'priority', cliSessionId: 'thr' });
  const a1 = msg();
  session.messages.push({ id: 'u1', role: 'user', content: 'refactor everything', timestamp: 1 }, a1);
  const { host, log } = makeHost(session, parseModelList(MODEL_LIST));
  const fake = new FakeServer((m, s) => {
    if (m.method === 'initialize') s.send({ id: m.id, result: INIT });
    if (m.method === 'thread/resume') s.send({ id: m.id, result: { thread: { id: 'thr' } } });
    if (m.method === 'turn/start') {
      s.send({ id: m.id, result: { turn: { id: 'long' } } });
      s.send({ method: 'turn/started', params: { threadId: 'thr', turn: { id: 'long' } } });
      // ...and then nothing for a long while (a persistent turn working away)
    }
    if (m.method === 'turn/interrupt') {
      s.send({ id: m.id, result: {} });
      s.send({ method: 'turn/completed', params: { threadId: 'thr', turn: { id: 'long', status: 'interrupted', error: null } } });
    }
  });
  const cs = new CodexSession(
    // idle shutdown far shorter than the turn: it must not fire while the turn runs
    { sessionId: 's1', launch: { exe: 'node', prefixArgs: [] }, env: {}, cwd: 'C:\proj', mcpServers: {}, mcpKey: 'k', spawnFn: () => fake.proc, idleShutdownMs: 20 },
    host
  );
  cs.startTurn({ assistantMsg: a1, preTurnGit: null, turnNo: 1, text: 'refactor everything', textWithHistory: 'x', imagePaths: [] });
  await until(() => fake.requests('turn/start').length === 1);
  const ts = fake.requests('turn/start')[0].params as Record<string, unknown>;
  assert.equal(ts.effort, 'persistent');
  assert.equal(ts.serviceTierForTurn, 'priority');
  await tick(300);
  assert.equal(cs.isTurnActive(), true, 'no timeout ends a long turn');
  assert.equal(cs.alive, true);
  assert.equal(log.ended.length, 0);
  assert.equal(cs.interrupt(), true);
  await until(() => log.ended.length === 1);
  assert.deepEqual(fake.requests('turn/interrupt')[0].params, { threadId: 'thr', turnId: 'long' });
  assert.equal(log.ended[0].isError, false);
  assert.doesNotMatch(a1.content, /Codex stopped the turn/, 'Stop by the user is not reported as Codex stopping');
  cs.dispose();
});

test('session: skill roots at boot, Claude rules as developer instructions, writable skill/memory roots, session tools approved by Chud, skills reloaded after a skill edit', async () => {
  const session = makeSession({ permissionMode: 'acceptEdits' });
  const a1 = msg();
  session.messages.push({ id: 'u1', role: 'user', content: 'improve the prompt skill', timestamp: 1 }, a1);
  const { host, log } = makeHost(session);
  const skills = 'C:\\Users\\me\\.claude\\skills';
  const fake = new FakeServer((m, s) => {
    if (m.method === 'initialize') s.send({ id: m.id, result: INIT });
    if (m.method === 'skills/extraRoots/set' || m.method === 'skills/list') s.send({ id: m.id, result: { data: [] } });
    if (m.method === 'config/read') s.send({ id: m.id, result: { config: {}, origins: {}, layers: null } });
    if (m.method === 'thread/start') s.send({ id: m.id, result: { thread: { id: 'thr' } } });
    if (m.method === 'turn/start') {
      s.send({ id: m.id, result: { turn: { id: 't1' } } });
      const change = { type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: `${skills}\\prompt\\SKILL.md`, kind: { type: 'update' }, diff: '' }] };
      s.send({ method: 'item/completed', params: { threadId: 'thr', turnId: 't1', item: change } });
      s.send({ method: 'turn/completed', params: { threadId: 'thr', turn: { id: 't1', status: 'completed', error: null } } });
    }
  });
  let reads = 0;
  const cs = new CodexSession(
    {
      sessionId: 's1',
      launch: { exe: 'node', prefixArgs: [] },
      env: {},
      cwd: 'C:\\proj',
      mcpServers: { ccd_session_mgmt: { command: 'node', args: ['-e', 'x'], env: { T: '1' }, chudSessionTools: true } },
      mcpKey: 'k',
      spawnFn: () => fake.proc,
      context: () => {
        reads++;
        return { developerInstructions: 'You are GPT… RULES', skillRoots: [skills], writableRoots: [skills, 'C:\\Users\\me\\.claude\\projects\\C--proj\\memory'] };
      },
    },
    host
  );
  cs.startTurn({ assistantMsg: a1, preTurnGit: null, turnNo: 1, text: 'improve the prompt skill', textWithHistory: 'x', imagePaths: [] });
  await until(() => log.ended.length === 1);
  assert.equal(reads, 1);
  const order = fake.received.filter((m) => m.id !== undefined && m.method).map((m) => m.method);
  assert.deepEqual(order.slice(0, 4), ['initialize', 'skills/extraRoots/set', 'config/read', 'thread/start']);
  assert.deepEqual(fake.requests('skills/extraRoots/set')[0].params, { extraRoots: [skills] });
  const ts = fake.requests('thread/start')[0].params as Record<string, unknown>;
  assert.equal(ts.developerInstructions, 'You are GPT… RULES');
  assert.deepEqual(ts.config, {
    mcp_servers: { ccd_session_mgmt: { command: 'node', args: ['-e', 'x'], env: { T: '1' }, default_tools_approval_mode: 'approve', tool_timeout_sec: 604800 } },
  });
  const turn = fake.requests('turn/start')[0].params as { sandboxPolicy: { writableRoots: string[] } };
  assert.deepEqual(turn.sandboxPolicy.writableRoots, ['C:\\proj', skills, 'C:\\Users\\me\\.claude\\projects\\C--proj\\memory']);
  await until(() => fake.requests('skills/list').length === 1);
  assert.deepEqual(fake.requests('skills/list')[0].params, { cwds: ['C:\\proj'], forceReload: true });
  fake.send({ method: 'skills/changed', params: {} });
  await until(() => fake.requests('skills/list').length === 2);
  cs.dispose();
});

test('session: /name for a loaded skill goes out as a skill input plus the rest, with a Skill row; other /words stay text', async () => {
  const session = makeSession({ permissionMode: 'acceptEdits' });
  const a1 = msg();
  session.messages.push({ id: 'u1', role: 'user', content: '/reflect focus on the build rule', timestamp: 1 }, a1);
  const { host, log } = makeHost(session);
  const skillList = {
    data: [
      {
        cwd: 'C:/proj',
        skills: [
          { name: 'skill-creator', description: 'Codex', path: 'C:/codex/skills/.system/skill-creator/SKILL.md', scope: 'system', enabled: true },
          { name: 'skill-creator', description: 'Claude', path: 'C:/me/.claude/skills/synced/b1/skill-creator/SKILL.md', scope: 'user', enabled: true },
          { name: 'reflect', description: 'lessons', path: 'C:/proj/.claude/skills/reflect/SKILL.md', scope: 'user', enabled: true },
        ],
        errors: [],
      },
    ],
  };
  let turnNo = 0;
  const fake = new FakeServer((m, s) => {
    if (m.method === 'initialize') s.send({ id: m.id, result: INIT });
    if (m.method === 'skills/list') s.send({ id: m.id, result: skillList });
    if (m.method === 'config/read') s.send({ id: m.id, result: { config: {}, origins: {}, layers: null } });
    if (m.method === 'thread/start') s.send({ id: m.id, result: { thread: { id: 'thr' } } });
    if (m.method === 'turn/start') {
      const id = `t${++turnNo}`;
      s.send({ id: m.id, result: { turn: { id } } });
      s.send({ method: 'turn/completed', params: { threadId: 'thr', turn: { id, status: 'completed', error: null } } });
    }
  });
  const cs = new CodexSession({ sessionId: 's1', launch: { exe: 'node', prefixArgs: [] }, env: {}, cwd: 'C:/proj', mcpServers: {}, mcpKey: 'k', spawnFn: () => fake.proc }, host);
  cs.startTurn({
    assistantMsg: a1,
    preTurnGit: null,
    turnNo: 1,
    text: '/reflect focus on the build rule',
    textWithHistory: '/reflect focus on the build rule',
    imagePaths: [],
    skillCommand: { name: 'reflect', text: 'focus on the build rule', textWithHistory: 'focus on the build rule' },
  });
  await until(() => log.ended.length === 1);
  const input1 = (fake.requests('turn/start')[0].params as { input: unknown[] }).input;
  assert.deepEqual(input1, [
    { type: 'skill', name: 'reflect', path: 'C:/proj/.claude/skills/reflect/SKILL.md' },
    { type: 'text', text: 'focus on the build rule', text_elements: [] },
  ]);
  const row = a1.tools?.find((t) => t.name === 'Skill');
  assert.equal(row?.summary, 'reflect');
  assert.equal(row?.status, 'done');
  assert.ok(a1.blocks?.some((b) => b.type === 'tool' && b.toolId === row!.id));

  // plugin-style name -> the user's skill-creator, not Codex's system one
  const a2 = msg();
  session.messages.push({ id: 'u2', role: 'user', content: '/anthropic-skills:skill-creator', timestamp: 2 }, a2);
  cs.startTurn({
    assistantMsg: a2,
    preTurnGit: null,
    turnNo: 2,
    text: '/anthropic-skills:skill-creator',
    textWithHistory: 'x',
    imagePaths: [],
    skillCommand: { name: 'anthropic-skills:skill-creator', text: '/anthropic-skills:skill-creator', textWithHistory: 'x' },
  });
  await until(() => log.ended.length === 2);
  const input2 = (fake.requests('turn/start')[1].params as { input: { type: string; path?: string }[] }).input;
  assert.equal(input2[0].type, 'skill');
  assert.equal(input2[0].path, 'C:/me/.claude/skills/synced/b1/skill-creator/SKILL.md');

  // no such skill: the prompt goes out unchanged, no Skill row
  const a3 = msg();
  session.messages.push({ id: 'u3', role: 'user', content: '/nope hi', timestamp: 3 }, a3);
  cs.startTurn({ assistantMsg: a3, preTurnGit: null, turnNo: 3, text: '/nope hi', textWithHistory: 'x', imagePaths: [], skillCommand: { name: 'nope', text: 'hi', textWithHistory: 'hi' } });
  await until(() => log.ended.length === 3);
  assert.deepEqual((fake.requests('turn/start')[2].params as { input: unknown[] }).input, [{ type: 'text', text: '/nope hi', text_elements: [] }]);
  assert.equal(a3.tools?.some((t) => t.name === 'Skill') ?? false, false);
  cs.dispose();
});

test('session: each app-server spawn gets a new session-tools token in its env only; it is revoked when that process ends', async () => {
  const bridge = new SessionToolBridge(
    {
      serverNames: () => ['ccd_session_mgmt'],
      handleMcpMessage: async (_sid, _server, m) => ({ jsonrpc: '2.0', id: m.id, result: {} }),
    },
    () => true
  );
  await bridge.start();
  const port = Number(new URL(bridge.url).port);
  const call = (token: string) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } },
        (res) => {
          res.resume();
          resolve(res.statusCode || 0);
        }
      );
      req.on('error', reject);
      req.end(JSON.stringify({ server: 'ccd_session_mgmt', message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }));
    });
  const entry = bridge.serversFor('node').ccd_session_mgmt;
  const session = makeSession();
  const spawned: { env: NodeJS.ProcessEnv; fake: FakeServer }[] = [];
  const startOne = (turnNo: number) => {
    const a = msg();
    session.messages.push({ id: `u${turnNo}`, role: 'user', content: 'hi', timestamp: turnNo }, a);
    const { host, log } = makeHost(session);
    const cs = new CodexSession(
      {
        sessionId: 's1',
        launch: { exe: 'node', prefixArgs: [] },
        env: { PATH: 'x' },
        cwd: 'C:/proj',
        mcpServers: { ccd_session_mgmt: { command: entry.command, args: entry.args, env: entry.env, envVars: entry.env_vars, chudSessionTools: true } },
        mcpKey: 'k',
        idleShutdownMs: 30,
        processGrant: () => {
          const token = bridge.issue('s1');
          return { env: { [SESSION_TOOL_TOKEN_ENV]: token }, release: () => bridge.revokeToken(token) };
        },
        spawnFn: (_exe, _args, opts) => {
          const fake = new FakeServer((m, s) => {
            if (m.method === 'initialize') s.send({ id: m.id, result: INIT });
            if (m.method === 'config/read') s.send({ id: m.id, result: { config: {}, origins: {}, layers: null } });
            if (m.method === 'thread/start' || m.method === 'thread/resume') s.send({ id: m.id, result: { thread: { id: 'thr' } } });
            if (m.method === 'turn/start') {
              s.send({ id: m.id, result: { turn: { id: `t${turnNo}` } } });
              s.send({ method: 'turn/completed', params: { threadId: 'thr', turn: { id: `t${turnNo}`, status: 'completed', error: null } } });
            }
          });
          spawned.push({ env: opts.env, fake });
          return fake.proc;
        },
      },
      host
    );
    cs.startTurn({ assistantMsg: a, preTurnGit: null, turnNo, text: 'hi', textWithHistory: 'hi', imagePaths: [] });
    return { cs, log };
  };
  try {
    const one = startOne(1);
    await until(() => one.log.ended.length === 1);
    const t1 = String(spawned[0].env[SESSION_TOOL_TOKEN_ENV] || '');
    assert.equal(t1.length, 64, 'the token is in the app-server process env');
    assert.equal(spawned[0].env.PATH, 'x');
    // ...and nowhere in what goes to Codex (thread config is written to disk by Codex)
    const sent = JSON.stringify(spawned[0].fake.received);
    assert.equal(sent.includes(t1), false, 'token not in any JSON-RPC message');
    const cfg = (spawned[0].fake.requests('thread/start')[0].params as { config: { mcp_servers: Record<string, Record<string, unknown>> } }).config;
    assert.deepEqual(cfg.mcp_servers.ccd_session_mgmt.env_vars, [SESSION_TOOL_TOKEN_ENV]);
    assert.equal(await call(t1), 200);
    // idle close: the process ends, its token dies
    await until(() => !one.cs.alive);
    assert.equal(await call(t1), 401, 'old token after the idle close');
    assert.equal(bridge.tokenCount('s1'), 0);
    // respawn: a new process, a new token; the old one stays dead
    const two = startOne(2);
    await until(() => two.log.ended.length === 1);
    const t2 = String(spawned[1].env[SESSION_TOOL_TOKEN_ENV] || '');
    assert.notEqual(t2, t1);
    assert.equal(await call(t2), 200);
    assert.equal(await call(t1), 401, 'old token after a respawn');
    // the process exiting on its own also revokes it
    spawned[1].fake.exit(1);
    await until(() => bridge.tokenCount('s1') === 0);
    assert.equal(await call(t2), 401);
    two.cs.dispose();
  } finally {
    bridge.stop();
  }
});
