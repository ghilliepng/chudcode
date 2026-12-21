// @timeout 900
// Claude-desktop-compatible session tools (ccd_session / ccd_session_mgmt) with the real CliRunner
// + LocalStore, a temp git repo and the real `claude` CLI (Haiku).
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import type { SessionApprovalRequest, StreamEventPayload } from '../../shared/types';
import { git as gitIn, makeRepo } from '../helpers/tmp';
import { HAIKU, OTHER_HAIKU, checker, liveFixture, sleep, waitFor } from '../helpers/live';

const BG =
  'This is an automated end-to-end test of Chud Code session tools. Keep every answer to the exact word asked for, use no other tools.';

test('session tools end to end', async (t) => {
  const check = checker(t);
  const approvals: SessionApprovalRequest[] = [];
  let approvalPolicy: (req: SessionApprovalRequest) => boolean | null = () => null; // null = leave pending
  let mgmt: SessionMgmtService | undefined;

  const f = liveFixture((ev) => observe(ev));
  const { store, runner, pid, waitRunFinished, assistants, users } = f;
  t.after(() => runner.stopAll());

  function observe(ev: StreamEventPayload) {
    mgmt?.observe(ev);
    if (ev.type === 'session-approval-requested' && ev.sessionApproval) {
      const req = ev.sessionApproval;
      approvals.push(req);
      const decision = approvalPolicy(req);
      if (decision !== null) setTimeout(() => mgmt!.respondApproval(req.id, decision), 1500);
    }
  }

  const repo = makeRepo('live-repo');
  const git = (...args: string[]) => gitIn(repo, ...args);
  const exportDir = path.join(f.root, 'exports');
  mgmt = new SessionMgmtService(store, runner, f.emit, {
    getClaudeLimits: async () => [
      { id: 'five_hour', label: '5-hour', usedPct: 12, leftPct: 88, resetsAt: new Date(Date.now() + 3 * 3600_000).toISOString() },
      { id: 'seven_day', label: '7-day', usedPct: 40, leftPct: 60, resetsAt: new Date(Date.now() + 4 * 86400_000).toISOString() },
      { id: 'seven_day_fable', label: 'Weekly · Fable', usedPct: 55, leftPct: 45, resetsAt: new Date(Date.now() + 4 * 86400_000).toISOString() },
    ],
    getLocalGeminiBars: async () => [],
    exportDir,
    approvalTimeoutMs: 120_000,
  });
  runner.setSdkMcpHost(mgmt);

  const lastAssistant = (sid: string) => assistants(sid).at(-1);
  const said = (sid: string, re: RegExp) => re.test(lastAssistant(sid)?.content || '');
  const idle = (sid: string, ms = 90_000) => waitFor(() => !runner.isSessionBusy(sid), ms, 250);
  const call = (caller: string, name: string, args: Record<string, unknown>) => mgmt!.callTool(caller, name, args);
  const children = (parentId: string) => store.getSnapshot().sessions.filter((s) => s.parentId === parentId && !s.originToolUseId);

  const project = store.addProject(repo);
  const main = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku', permissionMode: 'auto', effort: 'low' });
  const mainId = main.id;
  main.title = 'Main test session';

  // ── 1. start_session through the real CLI (SDK MCP server) ───────────────
  let done = waitRunFinished(mainId);
  const res = await runner.sendMessage({
    sessionId: mainId,
    prompt:
      'Load the tool with ToolSearch query "select:mcp__ccd_session__start_session", then call it exactly once with: ' +
      `initiation "user_asked", title "Child A", name "child-a", context "fresh", use_worktree false, model "haiku", effort "low", ` +
      `background "${BG}", prompt "Reply with only the word CHILDREADY." ` +
      'After the tool result, reply with only the word STARTED.',
  });
  await check(res.ok, `main turn 1 sent ${res.error || ''}`);
  await check(await done, 'main turn 1 finished');
  const kids1 = children(mainId);
  await check(kids1.length === 1, `start_session created one nested session (${kids1.length})`);
  const childA = kids1[0];
  if (!childA) return; // nothing else can run without it
  await check(childA.startedBy === mainId && !childA.originToolUseId, 'child A: parentId/startedBy set, no originToolUseId');
  await check(childA.linkName === 'child-a', `child A name: ${childA.linkName}`);
  await check(HAIKU.test(childA.model), `child A model is Haiku (${childA.model})`);
  const mainTools = (lastAssistant(mainId)?.tools || []).map((x) => x.name);
  await check(mainTools.includes('mcp__ccd_session__start_session'), `main called start_session (${mainTools.join(', ')})`);
  await check(await waitFor(() => said(childA.id, /CHILDREADY/) && !runner.isSessionBusy(childA.id), 120_000, 250), 'child A answered');
  await check(/^Background \(from the session that started this one\):/.test(users(childA.id)[0]?.content || ''), 'child A brief wrapped like the desktop');
  // Parent gets the turn-end note and is continued
  await check(
    await waitFor(() => users(mainId).some((m) => /you started \(local_/.test(m.content) && /<side-sessions-event>/.test(m.content)), 60_000, 250),
    'main got the "you started … finished a turn" note with side-sessions-event'
  );
  await check(await idle(mainId), 'main idle again after note turn');
  await check(runner.getTurnOrigin(mainId) === 'side_event', `note turn origin: ${runner.getTurnOrigin(mainId)}`);

  // ── 2. use_worktree: worktree created and the session runs in it ─────────
  const wt = await call(mainId, 'start_session', {
    initiation: 'user_asked',
    title: 'Worktree child',
    name: 'wt-child',
    context: 'fresh',
    use_worktree: true,
    model: 'haiku',
    background: BG,
    prompt: 'Run the Bash command `git rev-parse --abbrev-ref HEAD` once, then reply with only its output.',
  });
  await check(!wt.isError && /Started session "Worktree child" \(session_id: local_/.test(wt.text), `worktree start_session: ${wt.text.slice(0, 160)}`);
  const childB = children(mainId).find((s) => s.linkName === 'wt-child');
  await check(childB?.worktree, 'child B has worktree info');
  if (!childB?.worktree) return;
  const wtPath = childB.worktree.path;
  await check(fs.existsSync(wtPath) && path.dirname(wtPath) === path.join(repo, '.claude', 'worktrees'), `worktree folder exists: ${wtPath}`);
  await check(git('worktree', 'list').includes(path.basename(wtPath)), 'git worktree list shows it');
  await check(childB.cwd === wtPath, 'child B cwd = worktree');
  await check(await waitFor(() => !runner.isSessionBusy(childB.id) && !!lastAssistant(childB.id)?.completedAt, 120_000, 250), 'child B turn finished');
  const branchAnswer = lastAssistant(childB.id)?.content || '';
  await check(branchAnswer.includes(childB.worktree.branch), `child B ran in its worktree (answered "${branchAnswer.slice(0, 60)}")`);
  await idle(mainId);

  // ── 3. send_message to a running session: queued, then delivered ─────────
  const firstMsg = await call(mainId, 'send_message', {
    session_id: `local_${childA.id}`,
    message: 'Run the Bash command `sleep 8` (foreground, not in the background), then reply with only the word DONE-ONE.',
  });
  await check(/delivery: delivered/.test(firstMsg.text), 'first message delivered');
  await check(runner.isSessionBusy(childA.id), 'child A busy');
  const secondMsg = await call(mainId, 'send_message', { session_id: 'child-a', message: 'Reply with only the word QUEUED-TWO.' });
  await check(/delivery: queued/.test(secondMsg.text), 'second message queued while child A is mid-turn');
  await check(await waitFor(() => said(childA.id, /QUEUED-TWO/), 120_000, 250), 'queued message delivered after the turn ended');
  await check(assistants(childA.id).some((m) => /DONE-ONE/.test(m.content)), 'first turn answered DONE-ONE');
  const peerUser = users(childA.id).find((m) => /QUEUED-TWO/.test(m.content));
  await check(
    peerUser?.content.startsWith(`Another Claude session sent a message:\n<cross-session-message from="local_${mainId}" from-name="Main test session">`),
    'peer message wrapped as <cross-session-message from=… from-name=…>'
  );
  await idle(childA.id);
  await idle(mainId);

  // ── 4. get_session / list_events ──────────────────────────────────────────
  const gs = JSON.parse((await call(mainId, 'get_session', { session_id: `local_${childA.id}` })).text);
  await check(gs.sessionId === `local_${childA.id}` && gs.parentSessionId === `local_${mainId}` && gs.detached === false, 'get_session fields');
  await check(gs.name === 'child-a' && gs.permissionMode === 'auto' && HAIKU.test(gs.model), `get_session name/permissionMode/model (${gs.model})`);
  const self = JSON.parse((await call(mainId, 'get_session', { session_id: 'self' })).text);
  await check(self.sessionId === `local_${mainId}`, 'get_session self');
  const ev1 = await call(mainId, 'list_events', { session_id: `local_${childA.id}`, limit: 2 });
  await check(/^Session "Child A" \(idle\) — showing 2 of \d+ messages/.test(ev1.text) && /QUEUED-TWO/.test(ev1.text), 'list_events shows the latest messages');
  const cursor = /before_uuid="(c_[0-9a-f]+)"/.exec(ev1.text)?.[1];
  await check(cursor, 'list_events prints a paging cursor');
  const ev2 = await call(mainId, 'list_events', { session_id: childA.id, limit: 50, before_uuid: cursor });
  await check(/CHILDREADY/.test(ev2.text) && !/\[assistant\] QUEUED-TWO/.test(ev2.text), 'list_events pages backward');
  const ls = JSON.parse((await call(mainId, 'list_sessions', { linked: true })).text) as { startedBy?: string }[];
  await check(ls.length === 2 && ls.every((r) => r.startedBy === `local_${mainId}`), 'list_sessions linked: both children with startedBy');
  const search = await call(mainId, 'search_session_transcripts', { query: 'queued-two' });
  await check(search.text.includes(`local_${childA.id}`), 'search_session_transcripts finds child A');

  // ── 5. set_session_model waits for approval (deny, then approve) ──────────
  // Sonnet is only ever stored, never run: the session goes back to a Haiku id before its next turn.
  const originalModel = store.getSession(childA.id)!.model;
  approvalPolicy = (r) => (r.kind === 'set_model' ? false : null);
  let started = Date.now();
  const denied = await call(mainId, 'set_session_model', { session_id: `local_${childA.id}`, model: 'claude-sonnet-5-5' });
  const deniedWait = Date.now() - started;
  await check(denied.isError && /denied/.test(denied.text) && store.getSession(childA.id)!.model === originalModel, 'deny: model unchanged');
  await check(
    deniedWait >= 1400 && approvals.some((a) => a.kind === 'set_model' && a.requestedValue === 'claude-sonnet-5-5' && HAIKU.test(a.currentValue || '')),
    `deny: tool waited ${deniedWait}ms for the card`
  );
  approvalPolicy = (r) => (r.kind === 'set_model' ? true : null);
  started = Date.now();
  const approved = await call(mainId, 'set_session_model', { session_id: `local_${childA.id}`, model: 'claude-sonnet-5-5' });
  await check(!approved.isError && store.getSession(childA.id)!.model === 'claude-sonnet-5-5', `approve: ${approved.text.slice(0, 80)}`);
  await check(Date.now() - started >= 1400, 'approve: tool waited for the card');
  const cheaper = await call(mainId, 'set_session_model', { session_id: childA.id, model: OTHER_HAIKU });
  await check(!cheaper.isError && approvals.filter((a) => a.kind === 'set_model').length === 2, 'switch to a cheaper model needs no card');
  const pidBefore = pid(childA.id);
  const models = f.tapModels(childA.id);
  done = waitRunFinished(childA.id);
  await call(mainId, 'send_message', { session_id: childA.id, message: 'Reply with only the word AFTER-SWITCH.' });
  await check(await done, 'turn after model switch finished');
  await check(
    f.live(childA.id)?.appliedModel === OTHER_HAIKU && models.length > 0 && models.every((m) => m.startsWith(OTHER_HAIKU)),
    `live process switched model (applied ${f.live(childA.id)?.appliedModel}, replies from ${[...new Set(models)].join(', ')})`
  );
  await check(pid(childA.id) === pidBefore, 'model switch kept the same process');
  const selfModel = await call(mainId, 'set_session_model', { session_id: 'self', model: 'haiku' });
  await check(selfModel.isError && /re-price/.test(selfModel.text), 'set_session_model refuses self');
  approvalPolicy = (r) => (r.kind === 'set_effort' ? true : null);
  const effort = await call(mainId, 'set_session_effort', { session_id: childA.id, effort: 'medium' });
  await check(
    !effort.isError && store.getSession(childA.id)!.effort === 'medium' && approvals.some((a) => a.kind === 'set_effort'),
    `set_session_effort (higher than caller: card): ${effort.text.slice(0, 70)}`
  );
  approvalPolicy = () => null;
  await idle(mainId);

  // ── 6. stop_session interrupts without killing ────────────────────────────
  await call(mainId, 'send_message', {
    session_id: childB.id,
    message: 'Run this exact Bash command once in the foreground (not in the background): node -e "setTimeout(() => console.log(1), 30000)" ; then reply with only the word LATE.',
  });
  await check(await waitFor(() => !!lastAssistant(childB.id)?.tools?.some((x) => x.status === 'running'), 60_000, 250), 'child B is running a long command');
  const pidB = pid(childB.id);
  const stopRes = await call(mainId, 'stop_session', { session_id: `local_${childB.id}` });
  await check(!stopRes.isError && /^Stopped session/.test(stopRes.text), `stop_session: ${stopRes.text.slice(0, 80)}`);
  await check(await idle(childB.id, 20_000), 'child B idle after stop');
  await sleep(1500);
  await check(pidB && pid(childB.id) === pidB, `child B process survived the stop (pid ${pidB})`);
  const idleStop = await call(mainId, 'stop_session', { session_id: childB.id });
  await check(/is idle; nothing to stop/.test(idleStop.text), 'stop on idle session says so');
  await check(
    await waitFor(() => users(mainId).some((m) => /"Worktree child" you started \(local_[^)]+\) was stopped before its turn finished/.test(m.content)), 60_000, 250),
    'main told child B was stopped'
  );
  await idle(mainId);

  // ── 7. detach_session clears the parent ───────────────────────────────────
  const det = await call(mainId, 'detach_session', { session_id: `local_${childA.id}` });
  await check(!det.isError && /is now a top-level session/.test(det.text), 'detach result');
  await check(store.getSession(childA.id)!.parentId === undefined && store.getSession(childA.id)!.detached === true, 'child A parentId cleared, detached');
  const mainUsersBefore = users(mainId).length;
  done = waitRunFinished(childA.id);
  const detachedSend = await runner.sendMessage({ sessionId: childA.id, prompt: 'Reply with only the word DETACHED.' });
  await check(detachedSend.ok && (await done), 'detached child still runs');
  await sleep(2500);
  await check(users(mainId).length === mainUsersBefore, 'no note to main after detach');
  const detAgain = await call(mainId, 'detach_session', { session_id: childA.id });
  await check(detAgain.isError || /already a top-level/.test(detAgain.text), 'detach twice is refused / no-op');

  // ── 8. archive hides; unarchive restores ──────────────────────────────────
  const arch = await call(mainId, 'archive_session', { session_id: `local_${childB.id}`, reason: 'test finished' });
  await check(!arch.isError && store.getSession(childB.id)!.archived === true, 'archive_session sets archived (auto mode, own child: no card)');
  const visible = JSON.parse((await call(mainId, 'list_sessions', {})).text) as { sessionId: string }[];
  await check(!visible.some((r) => r.sessionId === `local_${childB.id}`), 'archived session hidden from list_sessions');
  const withArch = JSON.parse((await call(mainId, 'list_sessions', { include_archived: true })).text) as { sessionId: string; isArchived: boolean }[];
  await check(withArch.some((r) => r.sessionId === `local_${childB.id}` && r.isArchived), 'include_archived shows it');
  const unarch = await call(mainId, 'unarchive_session', { session_id: childB.id });
  await check(!unarch.isError && store.getSession(childB.id)!.archived === false, 'unarchive_session restores it');

  // ── 9. misc ───────────────────────────────────────────────────────────────
  const usage = JSON.parse((await call(mainId, 'get_usage', {})).text);
  await check(
    usage.plan.status === 'ok' && usage.plan.windows.some((w: { label: string }) => w.label === 'Weekly · Fable') && usage.context.session === 'self',
    'get_usage plan + context'
  );
  const refused = await call(childB.id, 'start_session', { initiation: 'user_asked', title: 'Nope', context: 'fresh', background: BG, prompt: 'x' });
  await check(refused.isError && /Start sessions only on the user's own words/.test(refused.text), 'user_asked start refused on a turn another session started');
  const proposal = await call(childB.id, 'start_session', { initiation: 'own_initiative', title: 'Proposed helper', context: 'fresh', background: BG, prompt: 'Reply DONE.' });
  await check(/^Proposed "Proposed helper" \(task_id: task_[0-9a-f]+\)/.test(proposal.text) && approvals.some((a) => a.kind === 'proposal'), 'own_initiative makes a proposal card');
  const taskId = /task_[0-9a-f]+/.exec(proposal.text)?.[0];
  const selfStart = await call(childB.id, 'start_session', { proposal_id: taskId });
  await check(selfStart.isError, 'it cannot start that proposal itself on a turn another session started');
  const dismissed = await call(childB.id, 'dismiss_task', { task_id: taskId });
  await check(/^Withdrew proposal/.test(dismissed.text) && mgmt.getPendingApprovals().every((a) => a.kind !== 'proposal'), 'dismiss_task withdraws it');
  const ren = await call(mainId, 'set_session_title', { session_id: childB.id, title: 'Renamed worktree child' });
  await check(store.getSession(childB.id)!.title === 'Renamed worktree child' && /was "Worktree child"/.test(ren.text), 'set_session_title');
  const unsupported = await call(mainId, 'set_session_fast_mode', { session_id: 'self', enabled: true });
  await check(unsupported.isError && /not supported in Chud Code/.test(unsupported.text), 'unsupported tool gives a clear error');
  const exp = await call(mainId, 'export_transcript', { session_id: childA.id });
  await check(!exp.isError && fs.readdirSync(exportDir).length === 1, 'export_transcript writes a file');
  await call(mainId, 'start_session', {
    initiation: 'user_asked', title: 'Bad', context: 'fresh', use_worktree: true, background: BG, prompt: 'Reply with only the word OK.', branch_name: '../../evil', name: '-rf',
  });
  const badKid = children(mainId).find((s) => s.title === 'Bad');
  await check(
    badKid?.worktree && !badKid.worktree.branch.includes('..') && path.dirname(badKid.worktree.path) === path.join(repo, '.claude', 'worktrees') && !path.basename(badKid.worktree.path).startsWith('-'),
    `hostile names sanitised (${badKid?.worktree?.branch}, ${path.basename(badKid?.worktree?.path || '')})`
  );
  if (badKid) await idle(badKid.id, 60_000);

  // ── 10. SendMessage (built-in) to a local_ id is routed via the hook ───────
  await idle(mainId);
  const beforeB = users(childB.id).length;
  done = waitRunFinished(mainId);
  await runner.sendMessage({
    sessionId: mainId,
    prompt: `Load the SendMessage tool with ToolSearch query "select:SendMessage", then call SendMessage once with to "local_${childB.id}" and message "Reply with only the word HOOKED." Do not use any other tool to send it, do not retry. Then reply with only the word SENT.`,
  });
  await check(await done, 'main SendMessage turn finished');
  await check(
    await waitFor(() => users(childB.id).length > beforeB && /HOOKED/.test(users(childB.id).at(-1)!.content), 60_000, 250),
    'built-in SendMessage reached child B as a cross-session message'
  );
  await idle(childB.id);
  await idle(mainId);

  await check(store.getSnapshot().sessions.every((s) => HAIKU.test(s.model)), 'every session ended on a Haiku model');
});
