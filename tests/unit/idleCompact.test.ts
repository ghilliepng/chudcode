// @timeout 180
// Idle compaction with a fake clock and a stand-in Claude CLI (a node script): the fork is compacted at
// 55 min idle, the original continues when the user is back within the hour, the fork takes over after
// it, and the races (send while compacting, Stop, usage limit, stale fork, failure, timeout, cache miss).
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CliRunner, clearResolveBinaryCache } from '../../electron/cliRunner';
import { LocalStore } from '../../electron/store';
import {
  compactionMissedCache,
  forkProcessUsage,
  idleCompactConfig,
  resultOwnUsage,
  idleForkDecision,
  idleForkDue,
  sanitizeIdleCompactTest,
} from '../../shared/idleCompact';
import type { Session, StreamEventPayload } from '../../shared/types';
import { tempDir, waitFor, sleep } from '../helpers/tmp';

const MIN = 60_000;

describe('idle compaction rules', () => {
  const base = (over: Partial<Session> = {}): Session =>
    ({
      id: 's',
      provider: 'claude',
      cliSessionId: 'base',
      lastClaudeCallAt: 1000,
      lastContextTokens: 300_000,
      messages: [],
      status: 'idle',
      ...over,
    }) as unknown as Session;
  const fork = { cliSessionId: 'fork', baseCliSessionId: 'base', baseLastCallAt: 1000, baseMessageCount: 0, preparedAt: 2, postTokens: 9, cacheRead: 1, cacheWrite: 1 };
  const cfg = idleCompactConfig({});

  test('defaults are 55 / 60 min and 100K tokens; test mode is checked', () => {
    assert.deepEqual(cfg, { idleMs: 55 * MIN, switchMs: 60 * MIN, minTokens: 100_000, testMode: false });
    const t = idleCompactConfig({ idleCompactTest: { enabled: true, idleMinutes: 6, switchMinutes: 7, minTokens: 5000 } });
    assert.deepEqual(t, { idleMs: 6 * MIN, switchMs: 7 * MIN, minTokens: 5000, testMode: true });
    // Switch never before the compaction, never past the hour; size never below 1,000.
    assert.deepEqual(sanitizeIdleCompactTest({ enabled: true, idleMinutes: 10, switchMinutes: 3, minTokens: 5 }), {
      enabled: true,
      idleMinutes: 10,
      switchMinutes: 11,
      minTokens: 1000,
    });
    assert.equal(sanitizeIdleCompactTest({ enabled: true, idleMinutes: 59, switchMinutes: 90 })?.switchMinutes, 60);
    assert.equal(idleCompactConfig({ idleCompactTest: { enabled: false, idleMinutes: 1, switchMinutes: 2, minTokens: 1000 } }).testMode, false);
  });

  test('due: 100K floor, and sub-sessions are skipped unless detached', () => {
    const at = 1000 + 56 * MIN;
    assert.equal(idleForkDue(base(), at, cfg), true);
    assert.equal(idleForkDue(base({ lastContextTokens: 120_000 }), at, cfg), true, 'a 100-200K chat now qualifies');
    assert.equal(idleForkDue(base({ lastContextTokens: 90_000 }), at, cfg), false, 'below the floor');
    assert.equal(idleForkDue(base({ startedBy: 'local_parent' }), at, cfg), false, 'sub-sessions are never resumed');
    assert.equal(idleForkDue(base({ startedBy: 'local_parent', detached: true }), at, cfg), true, 'a detached one counts as top-level');
    assert.equal(idleForkDue(base({ settledOverride: 'settled' }), at, cfg), false, 'settled: left alone');
    assert.equal(idleForkDue(base({ settledOverride: 'unsettled' }), at, cfg), true, 'un-settled again');
  });

  test('decision on send', () => {
    const at = (min: number) => 1000 + min * MIN;
    assert.equal(idleForkDecision(base(), at(70), cfg, true, 'claude'), 'none');
    assert.equal(idleForkDecision(base({ idleFork: fork }), at(58), cfg, true, 'claude'), 'drop', 'back within the hour');
    assert.equal(idleForkDecision(base({ idleFork: fork }), at(58), cfg, true, 'claude', true), 'adopt', 'over the threshold');
    assert.equal(idleForkDecision(base({ idleFork: fork, lastClaudeCallAt: 5000 }), at(58), cfg, true, 'claude', true), 'drop', 'stale');
    assert.equal(idleForkDecision(base({ idleFork: fork }), at(60), cfg, true, 'claude'), 'adopt');
    assert.equal(idleForkDecision(base({ idleFork: fork }), at(300), cfg, true, 'claude'), 'adopt');
    assert.equal(idleForkDecision(base({ idleFork: fork }), at(70), cfg, false, 'claude'), 'drop', 'slider off');
    assert.equal(idleForkDecision(base({ idleFork: fork }), at(70), cfg, true, 'antigravity'), 'drop');
    assert.equal(idleForkDecision(base({ idleFork: fork, lastClaudeCallAt: 5000 }), at(70), cfg, true, 'claude'), 'drop', 'stale');
    assert.equal(idleForkDecision(base({ idleFork: fork, cliSessionId: 'other' }), at(70), cfg, true, 'claude'), 'drop', 'stale');
  });

  test('token figures and cache miss', () => {
    // A /compact result as the CLI (2.1.332) writes it for a fork: usage empty, modelUsage / total_cost_usd
    // the chat's running totals restored from its transcript, the fork's own calls only per result.
    const restored = { inputTokens: 62, outputTokens: 54170, cacheReadInputTokens: 3476104, cacheCreationInputTokens: 196497, costUSD: 1.6754224 };
    const leftover = {
      type: 'result',
      result: '',
      num_turns: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: { 'claude-sonnet-5-5': restored },
      model_usage_since_last_result: {},
      total_cost_usd: 1.6754224,
    };
    const compact = {
      type: 'result',
      result: '',
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: { 'claude-sonnet-5-5': { ...restored, inputTokens: 2103, cacheReadInputTokens: 3476104 + 300000 } },
      model_usage_since_last_result: {
        'claude-sonnet-5-5': { inputTokens: 2041, outputTokens: 1161, cacheReadInputTokens: 300000, cacheCreationInputTokens: 183, costUSD: 0.12 },
      },
      total_cost_usd: 1.7954224,
    };
    assert.deepEqual(forkProcessUsage([leftover, compact]), { input: 2041, output: 1161, cacheRead: 300000, cacheWrite: 183, costUsd: 0.12 });
    assert.deepEqual(resultOwnUsage(leftover), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
    // Older CLIs: the result's own usage if it has any; running totals never count.
    assert.deepEqual(forkProcessUsage([{ usage: { input_tokens: 3, output_tokens: 900, cache_read_input_tokens: 126004, cache_creation_input_tokens: 28 } }]), {
      input: 3,
      output: 900,
      cacheRead: 126004,
      cacheWrite: 28,
    });
    assert.equal(forkProcessUsage([{ usage: { input_tokens: 0 }, modelUsage: { m: restored }, total_cost_usd: 1.67 }]), undefined);
    assert.equal(resultOwnUsage({ modelUsage: { m: restored } }), undefined);
    assert.equal(compactionMissedCache({ input: 3, output: 900, cacheRead: 126004, cacheWrite: 28 }), false);
    assert.equal(compactionMissedCache({ input: 3, output: 900, cacheRead: 0, cacheWrite: 126000 }), true);
    assert.equal(compactionMissedCache({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), undefined);
  });
});

const FAKE_CLI = String.raw`
const fs = require('fs');
const path = require('path');
const dir = path.dirname(process.argv[1]);
if (process.argv.includes('--version')) { console.log('0.0.0 (fake)'); process.exit(0); }
const args = process.argv.slice(2);
const arg = (f) => (args.indexOf(f) >= 0 ? args[args.indexOf(f) + 1] : '');
const startsFile = path.join(dir, 'starts.log');
const n = fs.existsSync(startsFile) ? fs.readFileSync(startsFile, 'utf8').split('\n').filter(Boolean).length : 0;
const fork = args.includes('--fork-session');
const sid = fork ? 'fork-' + (n + 1) : arg('--resume') || 'new-session';
fs.appendFileSync(startsFile, JSON.stringify({
  resume: arg('--resume'), fork, sid, model: arg('--model'), effort: arg('--effort'), perm: arg('--permission-mode'),
  mcp: arg('--mcp-config'), cwd: process.cwd(), window: process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || '',
  off: process.env.DISABLE_AUTO_COMPACT || '', chud: process.env.CHUD_SESSION_ID || '',
}) + '\n');
if (fork) {
  fs.mkdirSync(path.join(dir, 'projects', 'p'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects', 'p', sid + '.jsonl'), '{}\n');
}
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const flag = (f) => fs.existsSync(path.join(dir, f));
// Like the real CLI (2.1.332): modelUsage and total_cost_usd are running totals that a resumed or forked
// session restores from its transcript; model_usage_since_last_result is what this process counted since
// its previous result; the result that answers a user line names its uuid (user_message_uuid).
const M = 'claude-haiku';
const totals = arg('--resume')
  ? { inputTokens: 62, outputTokens: 54170, cacheReadInputTokens: 3476104, cacheCreationInputTokens: 196497, costUSD: 1.6754224 }
  : { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 };
let since = {};
let resultIndex = 0;
const spend = (input, output, read, write, cost) => {
  const s = since[M] || (since[M] = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 });
  for (const [k, v] of [['inputTokens', input], ['outputTokens', output], ['cacheReadInputTokens', read], ['cacheCreationInputTokens', write], ['costUSD', cost]]) {
    s[k] += v;
    totals[k] += v;
  }
};
const result = (o, uuid) => {
  say({
    type: 'result', subtype: 'success', is_error: false, num_turns: 0, session_id: sid,
    ...(uuid && !flag('old-cli') ? { user_message_uuid: uuid } : {}),
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    total_cost_usd: totals.costUSD, modelUsage: { [M]: { ...totals } },
    ...(flag('old-cli') ? {} : { model_usage_since_last_result: since, result_index: resultIndex++ }),
    ...o,
  });
  since = {};
};
say({ type: 'system', subtype: 'init', session_id: sid });
// A chat whose last process died with a background task running: on resume the CLI reports the task
// stopped and ends that left-over turn (a result naming no message, no calls) before reading new input.
const leftover = !!arg('--resume') && flag('leftover');
if (leftover) {
  say({ type: 'system', subtype: 'task_notification', session_id: sid, task_id: 'b1', status: 'stopped' });
  result({ result: '' });
}
const mode = () => (fs.existsSync(path.join(dir, 'compact-mode')) ? fs.readFileSync(path.join(dir, 'compact-mode'), 'utf8') : 'ok');
const handle = (ev) => {
  const text = ev.message.content;
  const uuid = ev.uuid;
  fs.appendFileSync(path.join(dir, 'prompts.log'), sid + ':' + text.split('\n')[0] + '\n');
  if (text === '/compact') {
    const m = mode();
    const ok = (read, write) => {
      say({ type: 'system', subtype: 'status', session_id: sid, status: null, compact_result: 'success' });
      say({ type: 'system', subtype: 'compact_boundary', session_id: sid, compact_metadata: { trigger: 'manual', pre_tokens: 300000, post_tokens: 8000 } });
      say({ type: 'user', session_id: sid, message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' } });
      spend(10, 2000, read, write, 0.04);
      result({ result: '' }, uuid);
    };
    if (m !== 'small') say({ type: 'system', subtype: 'status', session_id: sid, status: 'compacting' });
    if (m === 'hang') return;
    if (m === 'ok') setTimeout(() => ok(300000, 30), 50);
    if (m === 'slow') setTimeout(() => ok(300000, 30), 1500);
    if (m === 'miss') setTimeout(() => ok(0, 300000), 50);
    if (m === 'small') {
      say({ type: 'user', session_id: sid, message: { role: 'user', content: '<local-command-stderr>Error: Not enough messages to compact.</local-command-stderr>' } });
      result({ result: '' }, uuid);
    }
    if (m === 'limit') {
      say({ type: 'rate_limit_event', session_id: sid, rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: 1 } });
      say({ type: 'system', subtype: 'status', session_id: sid, status: null, compact_result: 'failed' });
      say({ type: 'user', session_id: sid, message: { role: 'user', content: "<local-command-stderr>Error during compaction: You've hit your 5-hour limit</local-command-stderr>" } });
      result({ result: '' }, uuid);
    }
    return;
  }
  say({ type: 'assistant', session_id: sid, parent_tool_use_id: null, message: { id: 'm' + Math.random(), role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 1 } } });
  spend(5, 1, 100, 0, 0.001);
  result({ result: 'ok', num_turns: 1, usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } }, uuid);
};
// Input is handled a moment after it arrives (after a left-over turn, later still); input that ended
// first is dropped, as the real CLI drops a queued message once its input is closed.
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const line of lines) {
    const ev = JSON.parse(line);
    if (ev.type === 'user') setTimeout(() => handle(ev), leftover ? 300 : 5);
  }
});
process.stdin.on('end', () => process.exit(0));
`;

describe('with a fake CLI and a fake clock', () => {
  const runners: CliRunner[] = [];
  after(() => runners.forEach((r) => r.stopAll()));

  function app(opts: { tokens?: number; dir?: string; pct?: number } = {}) {
    clearResolveBinaryCache();
    const dir = opts.dir || tempDir('idle');
    const script = path.join(dir, 'fake-cli.js');
    fs.writeFileSync(script, FAKE_CLI);
    const store = new LocalStore(path.join(dir, 'data'));
    const events: StreamEventPayload[] = [];
    const runner = new CliRunner(store, (e) => events.push(e));
    runners.push(runner);
    const T0 = Date.now();
    const clock = { now: T0 };
    runner.setClock(() => clock.now);
    runner.setClaudeProjectsRoot(() => path.join(dir, 'projects'));
    let s = store.getSnapshot().sessions[0];
    if (!opts.dir) {
      store.updateSettings({ customCliPaths: { claude: script }, autoCompactPct: opts.pct ?? 50 } as never);
      const project = store.addProject(tempDir('proj'));
      // A 1M window: 300K is under the 50% threshold.
      s = store.createSession({ projectId: project.id, provider: 'claude', model: 'claude-opus-5-6' });
      s.cliSessionId = 'base-1';
      s.lastContextTokens = opts.tokens ?? 300_000;
      s.lastClaudeCallAt = T0;
      s.messages.push(
        { id: 'u1', role: 'user', content: 'earlier', timestamp: T0 - 1000 },
        { id: 'a1', role: 'assistant', content: 'reply', timestamp: T0 - 500 }
      );
    }
    const at = (minutes: number) => {
      clock.now = T0 + minutes * MIN;
    };
    const lines = (f: string) =>
      fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').filter(Boolean) : [];
    const starts = () => lines('starts.log').map((l) => JSON.parse(l) as Record<string, string | boolean>);
    const prompts = () => lines('prompts.log');
    const mode = (m: string) => fs.writeFileSync(path.join(dir, 'compact-mode'), m);
    /** Stand-in CLI switches: 'leftover' (a resumed chat first ends a left-over turn), 'old-cli' (no per-result figures, no uuid). */
    const flag = (name: string, on = true) => (on ? fs.writeFileSync(path.join(dir, name), '1') : fs.rmSync(path.join(dir, name), { force: true }));
    const finished = () => events.filter((e) => e.type === 'run-finished' && e.sessionId === s.id).length;
    const send = async (prompt: string, internal: Parameters<CliRunner['sendMessage']>[1] = {}) => {
      const before = finished();
      const r = await runner.sendMessage({ sessionId: s.id, prompt }, internal);
      assert.ok(r.ok, r.error);
      assert.ok(await waitFor(() => finished() > before, 15000), `turn "${prompt}" finished`);
    };
    /** Tick at `minutes` idle and wait for any compaction it started. */
    const tickAt = async (minutes: number) => {
      at(minutes);
      runner.idleCompactTick();
      await runner.whenIdleCompactionsSettled();
    };
    const logged = () =>
      lines(path.join('data', 'limit-log.jsonl'))
        .map((l) => JSON.parse(l))
        .filter((r) => r.kind === 'idle-compact');
    return { dir, store, runner, events, s, T0, clock, at, starts, prompts, mode, flag, send, tickAt, logged, finished };
  }

  test('compacts a fork at 55 min, leaves the original alone, and switches to it after the hour', async () => {
    const a = app();
    await a.tickAt(54);
    assert.equal(a.starts().length, 0, 'not before 55 min');
    await a.tickAt(56);
    const [f] = a.starts();
    assert.deepEqual([f.resume, f.fork, f.sid], ['base-1', true, 'fork-1']);
    assert.equal(a.s.cliSessionId, 'base-1', 'the original is untouched');
    assert.equal(a.s.idleFork?.cliSessionId, 'fork-1');
    assert.equal(a.s.idleFork?.postTokens, 8000);
    assert.equal(a.s.messages.length, 2, 'visible history unchanged');
    // Cache figures: limit log, settings status, ledger.
    const rec = a.logged().find((r) => r.action === 'compacted');
    assert.deepEqual([rec.cli, rec.base, rec.turn.cacheRead, rec.turn.cacheWrite], ['fork-1', 'base-1', 300000, 30]);
    const last = a.store.getSettings().idleCompactStatus?.last;
    assert.deepEqual([last?.ok, last?.cacheRead, last?.cacheWrite], [true, 300000, 30]);
    assert.ok(a.events.some((e) => e.type === 'idle-compact-status'));
    assert.ok(a.store.getSnapshot().ledger.some((e) => e.sessionId === a.s.id && e.cacheReadTokens === 300000));
    await a.tickAt(58);
    assert.equal(a.starts().length, 1, 'compacted once');

    a.at(61);
    await a.send('hello');
    assert.deepEqual(a.prompts(), ['fork-1:/compact', 'fork-1:hello'], 'no cold compaction, message to the fork');
    const last2 = a.starts()[1];
    assert.deepEqual([last2.resume, last2.fork], ['fork-1', false]);
    assert.equal(a.s.cliSessionId, 'fork-1');
    assert.equal(a.s.idleFork, undefined);
    assert.ok(fs.existsSync(path.join(a.dir, 'projects', 'p', 'fork-1.jsonl')), 'the adopted fork is kept');
    assert.deepEqual(
      a.s.messages.filter((m) => m.role === 'user').map((m) => m.content),
      ['earlier', 'hello']
    );
    assert.ok(a.logged().some((r) => r.action === 'adopted'));
  });

  test('the fork launches like the chat (model, effort, mode, cwd, env, MCP config)', async () => {
    const a = app();
    a.s.effort = 'low' as never;
    a.s.permissionMode = 'acceptEdits' as never;
    await a.tickAt(56);
    a.runner.stopSession(a.s.id);
    a.s.idleFork = undefined; // compare with a plain resume of the chat
    a.s.lastClaudeCallAt = a.clock.now;
    await a.send('hello');
    const [f, chat] = a.starts();
    for (const k of ['model', 'effort', 'perm', 'mcp', 'cwd', 'window', 'off', 'chud']) assert.equal(f[k], chat[k], k);
    assert.equal(chat.resume, 'base-1');
    assert.deepEqual([f.model, f.effort, f.perm, f.chud], ['claude-opus-5-6', 'low', 'acceptEdits', a.s.id]);
  });

  test('back within the hour: the original continues and the fork is dropped (its transcript deleted)', async () => {
    const a = app();
    await a.tickAt(56);
    assert.ok(fs.existsSync(path.join(a.dir, 'projects', 'p', 'fork-1.jsonl')));
    a.at(58);
    await a.send('hello');
    assert.deepEqual(a.prompts(), ['fork-1:/compact', 'base-1:hello']);
    assert.equal(a.s.cliSessionId, 'base-1');
    assert.equal(a.s.idleFork, undefined);
    assert.ok(await waitFor(() => !fs.existsSync(path.join(a.dir, 'projects', 'p', 'fork-1.jsonl'))), 'fork transcript removed');
  });

  test('auto-resume and messages from other sessions also go to the fork', async () => {
    for (const internal of [{ autoResume: true }, { origin: 'peer' as const }]) {
      const a = app();
      await a.tickAt(56);
      a.at(65);
      await a.send('continue', internal);
      assert.deepEqual(a.prompts(), ['fork-1:/compact', 'fork-1:continue']);
    }
  });

  test('an idle live process of the original is not reused after the switch', async () => {
    const a = app();
    a.s.lastClaudeCallAt = undefined;
    a.s.cliSessionId = undefined;
    a.s.messages = [];
    a.at(0);
    await a.send('first'); // live process stays up between turns
    const T = a.s.lastClaudeCallAt!;
    assert.ok(a.runner.hasLiveProcess(a.s.id));
    a.s.lastContextTokens = 300_000;
    a.clock.now = T + 56 * MIN;
    a.runner.idleCompactTick();
    await a.runner.whenIdleCompactionsSettled();
    assert.equal(a.s.idleFork?.cliSessionId, 'fork-2');
    a.clock.now = T + 61 * MIN;
    await a.send('second');
    assert.deepEqual(a.prompts(), ['new-session:first', 'fork-2:/compact', 'fork-2:second']);
  });

  test('sending while the fork compacts, within the hour: the fork is cancelled, the original answers', async () => {
    const a = app();
    a.mode('hang');
    a.at(56);
    a.runner.idleCompactTick();
    assert.ok(await waitFor(() => a.prompts().length === 1, 15000));
    a.at(57);
    await a.send('hello');
    await a.runner.whenIdleCompactionsSettled();
    assert.deepEqual(a.prompts(), ['fork-1:/compact', 'base-1:hello']);
    assert.equal(a.s.idleFork, undefined);
    assert.match(a.store.getSettings().idleCompactStatus?.last?.error || '', /Cancelled/);
    assert.ok(a.logged().some((r) => r.action === 'cancelled'));
  });

  test('sending after the switch while the fork compacts: the message waits, then goes to the fork', async () => {
    const a = app();
    a.mode('slow');
    a.at(59);
    a.runner.idleCompactTick();
    assert.ok(await waitFor(() => a.prompts().length === 1, 15000));
    a.at(61);
    const r = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'hello' });
    assert.ok(r.ok, r.error);
    assert.ok(await waitFor(() => a.finished() > 0, 15000));
    assert.deepEqual(a.prompts(), ['fork-1:/compact', 'fork-1:hello']);
  });

  test('Stop while the message waits for the compaction drops the message; nothing slips in', async () => {
    const a = app();
    a.mode('hang');
    a.at(59);
    a.runner.idleCompactTick();
    assert.ok(await waitFor(() => a.prompts().length === 1, 15000));
    a.at(61);
    const pending = a.runner.sendMessage({ sessionId: a.s.id, prompt: 'hello' });
    assert.ok(await waitFor(() => a.s.status === 'running', 5000));
    assert.equal(a.runner.isSessionBusy(a.s.id), true);
    assert.equal((await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'other' })).ok, false);
    a.runner.interruptSession(a.s.id);
    const r = await pending;
    assert.equal(r.ok, false);
    assert.match(r.error || '', /Stopped/);
    assert.equal(a.s.status, 'idle');
    assert.deepEqual(a.prompts(), ['fork-1:/compact']);
    a.runner.stopSession(a.s.id);
    await a.runner.whenIdleCompactionsSettled();
  });

  test('a chat that changed after the fork was made: the stale fork is discarded, cold compaction is the fallback', async () => {
    const a = app();
    await a.tickAt(56);
    assert.ok(a.s.idleFork);
    a.s.lastClaudeCallAt = a.T0 + 57 * MIN; // e.g. another turn ran on the original
    await a.tickAt(57);
    assert.equal(a.s.idleFork, undefined, 'dropped on the next tick');
    a.at(57 + 61);
    await a.send('hello');
    assert.deepEqual(a.prompts(), ['fork-1:/compact', 'base-1:/compact', 'base-1:hello']);
  });

  test('a stale fork is never adopted at send time either', async () => {
    const a = app();
    await a.tickAt(56);
    a.s.messages.push({ id: 'x', role: 'user', content: 'from elsewhere', timestamp: a.clock.now });
    a.at(61);
    await a.send('hello');
    assert.equal(a.prompts()[1], 'base-1:/compact', 'cold path on the original');
    assert.ok(a.prompts().includes('base-1:hello'));
  });

  test('a usage limit while compacting: no fork, not retried, no limit state on the chat', async () => {
    const a = app();
    a.mode('limit');
    await a.tickAt(56);
    assert.equal(a.s.idleFork, undefined);
    assert.match(a.store.getSettings().idleCompactStatus?.last?.error || '', /usage limit/);
    assert.notEqual(a.s.status, 'rate_limited');
    await a.tickAt(57);
    assert.equal(a.starts().length, 1, 'not retried for the same chat state');
    assert.ok(await waitFor(() => !fs.existsSync(path.join(a.dir, 'projects', 'p', 'fork-1.jsonl'))), 'failed fork removed');
  });

  test('the CLI refusing to compact, and a timeout, are failures', async () => {
    const a = app();
    a.mode('small');
    await a.tickAt(56);
    assert.equal(a.s.idleFork, undefined);
    // What the CLI printed, not a guess.
    assert.equal(a.store.getSettings().idleCompactStatus?.last?.error, 'Error: Not enough messages to compact.');

    const b = app();
    b.mode('hang');
    b.runner.setIdleCompactTimeout(400);
    await b.tickAt(56);
    assert.equal(b.s.idleFork, undefined);
    assert.match(b.store.getSettings().idleCompactStatus?.last?.error || '', /timed out/);
  });

  test('a chat whose last process left a turn over: the left-over result is not taken for the compaction', async () => {
    const a = app();
    a.flag('leftover');
    const costBefore = a.s.totalCostUsd;
    const ledgerBefore = a.store.getSnapshot().ledger.length;
    await a.tickAt(56);
    assert.deepEqual(a.prompts(), ['fork-1:/compact'], '/compact still ran');
    assert.equal(a.s.idleFork?.cliSessionId, 'fork-1');
    assert.equal(a.s.idleFork?.cacheRead, 300000);
    const rec = a.logged().find((r) => r.action === 'compacted');
    assert.ok(rec, JSON.stringify(a.logged()));
    assert.equal(rec.leftoverTurn, true);
    // Only the compaction's own calls; the chat's restored running totals (3.4M cache reads, $1.68) are not counted.
    assert.deepEqual(rec.turn, { input: 10, output: 2000, cacheRead: 300000, cacheWrite: 30 });
    assert.equal(rec.costUsd, 0.04);
    assert.equal(Number((a.s.totalCostUsd - costBefore).toFixed(6)), 0.04);
    const added = a.store.getSnapshot().ledger.slice(ledgerBefore);
    assert.deepEqual(
      added.map((e) => [e.cacheReadTokens, e.cacheWriteTokens, e.costUsd]),
      [[300000, 30, 0.04]]
    );
    assert.equal(a.store.getSettings().idleCompactStatus?.disabledAt, undefined, 'not a cache miss');
  });

  test('an older CLI (no per-result figures, no uuid): still compacts, its running totals are never counted', async () => {
    const a = app();
    a.flag('old-cli');
    a.flag('leftover');
    const costBefore = a.s.totalCostUsd;
    await a.tickAt(56);
    assert.equal(a.s.idleFork?.cliSessionId, 'fork-1');
    assert.equal(a.s.totalCostUsd, costBefore, 'nothing known, nothing recorded');
    assert.equal(a.store.getSettings().idleCompactStatus?.disabledAt, undefined, 'nothing to judge');
  });

  test('a resumed chat: each turn costs only its own calls, not the CLI running total', async () => {
    const a = app();
    a.s.lastClaudeCallAt = a.clock.now; // not idle: a plain resume of base-1
    const costBefore = a.s.totalCostUsd;
    await a.send('one');
    await a.send('two'); // same live process: the running total has grown again
    assert.equal(Number((a.s.totalCostUsd - costBefore).toFixed(6)), 0.002);
    const mine = a.store.getSnapshot().ledger.filter((e) => e.sessionId === a.s.id);
    assert.deepEqual(mine.map((e) => e.costUsd), [0.001, 0.001]);
    const replies = a.s.messages.filter((m) => m.role === 'assistant' && m.costUsd !== undefined);
    assert.deepEqual(replies.map((m) => m.costUsd), [0.001, 0.001]);
  });

  describe('a chat whose last process died with a background task running (left-over turn on resume)', () => {
    const replies = (a: ReturnType<typeof app>) => a.s.messages.filter((m) => m.role === 'assistant').slice(1);

    test('a normal send: the turn waits for its own reply, records it and its usage once', async () => {
      const a = app();
      a.flag('leftover');
      a.s.lastClaudeCallAt = a.clock.now; // warm: a plain resume of base-1
      const costBefore = a.s.totalCostUsd;
      await a.send('one');
      assert.deepEqual(a.prompts(), ['base-1:one']);
      assert.deepEqual(replies(a).map((m) => [m.content, m.costUsd]), [['ok', 0.001]]);
      assert.equal(a.s.status, 'idle');
      // The reused live process (no left-over turn any more) works as before.
      await a.send('two');
      assert.deepEqual(a.prompts(), ['base-1:one', 'base-1:two']);
      assert.deepEqual(replies(a).map((m) => m.content), ['ok', 'ok']);
      assert.equal(Number((a.s.totalCostUsd - costBefore).toFixed(6)), 0.002);
      assert.equal(a.starts().length, 1, 'one process');
      assert.equal(a.s.messages.filter((m) => m.role === 'user').length, 3, 'no message lost or doubled');
    });

    test('auto-resume and messages from other sessions', async () => {
      for (const internal of [{ autoResume: true }, { origin: 'peer' as const }]) {
        const a = app();
        a.flag('leftover');
        a.s.lastClaudeCallAt = a.clock.now;
        await a.send('continue', internal);
        assert.deepEqual(replies(a).map((m) => m.content), ['ok']);
      }
    });

    test('cold compact-then-send: compacts, then the message goes out once in the same process', async () => {
      const a = app();
      a.flag('leftover');
      a.at(120); // cache long gone, no idle fork
      const ledgerBefore = a.store.getSnapshot().ledger.length;
      await a.send('hello');
      assert.deepEqual(a.prompts(), ['base-1:/compact', 'base-1:hello']);
      // The /compact turn is not free: its own calls (stated only in model_usage_since_last_result) are in the ledger.
      const compactRow = a.store.getSnapshot().ledger.slice(ledgerBefore).find((e) => e.cacheReadTokens === 300000);
      assert.ok(compactRow && compactRow.costUsd === 0.04, JSON.stringify(a.store.getSnapshot().ledger.slice(ledgerBefore)));
      assert.equal(a.starts().length, 1, 'the live process is reused for the message');
      assert.equal(replies(a).at(-1)?.content, 'ok');
      assert.equal(a.s.messages.filter((m) => m.role === 'user' && m.content === 'hello').length, 1);
    });

    test('Stop before the CLI got to the message still ends the turn', async () => {
      const a = app();
      a.flag('leftover');
      a.s.lastClaudeCallAt = a.clock.now;
      const r = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'one' });
      assert.ok(r.ok);
      a.runner.interruptSession(a.s.id);
      assert.ok(await waitFor(() => a.s.status !== 'running', 10000), 'not stuck running');
      a.runner.stopSession(a.s.id);
    });

    test('an older CLI (results not numbered) is not second-guessed', async () => {
      const a = app();
      a.flag('old-cli');
      a.s.lastClaudeCallAt = a.clock.now;
      await a.send('one');
      assert.deepEqual(replies(a).map((m) => m.content), ['ok']);
    });
  });

  test('a cache miss turns idle compaction off with a notice (the fork already paid for is still used)', async () => {
    const a = app();
    a.mode('miss');
    await a.tickAt(56);
    const st = a.store.getSettings().idleCompactStatus;
    assert.ok(st?.disabledAt);
    assert.match(st?.disabledReason || '', /missed the prompt cache/);
    assert.ok(a.events.some((e) => e.type === 'idle-compact-status' && e.idleCompactStatus?.disabledAt));
    assert.ok(a.logged().some((r) => r.action === 'cache-miss'));
    assert.equal(a.s.idleFork?.cliSessionId, 'fork-1');
    // Off now: another big idle chat is left alone.
    const s2 = a.store.createSession({ projectId: a.s.projectId, provider: 'claude', model: 'haiku' });
    Object.assign(s2, { cliSessionId: 'base-2', lastContextTokens: 300_000, lastClaudeCallAt: a.clock.now - 56 * MIN });
    await a.tickAt(57);
    assert.equal(a.starts().length, 1);
    a.at(61);
    await a.send('hello');
    assert.deepEqual(a.prompts(), ['fork-1:/compact', 'fork-1:hello']);
  });

  test('left alone: slider off, small, running, background tasks, past the hour, other providers', async () => {
    const cases: [string, (a: ReturnType<typeof app>) => void, number][] = [
      ['slider off', (a) => a.store.updateSettings({ autoCompactPct: 0 } as never), 56],
      ['small', (a) => (a.s.lastContextTokens = 99_000), 56],
      ['running', (a) => (a.s.status = 'running'), 56],
      ['background tasks', (a) => (a.s.activeBackgroundTasks = [{ id: 't', label: 'x', startedAt: 1, status: 'running' }] as never), 56],
      ['past the hour', () => {}, 61],
      ['other provider', (a) => (a.s.provider = 'ollama'), 56],
      ['archived', (a) => (a.s.archived = true), 56],
      ['settled', (a) => a.store.updateSessionTriage([{ sessionId: a.s.id, patch: { settledOverride: 'settled' } }]), 56],
    ];
    for (const [name, setup, minutes] of cases) {
      const a = app();
      setup(a);
      await a.tickAt(minutes);
      assert.equal(a.starts().length, 0, name);
    }
  });

  test('turning the slider off drops a prepared fork', async () => {
    const a = app();
    await a.tickAt(56);
    a.store.updateSettings({ autoCompactPct: 0 } as never);
    await a.tickAt(57);
    assert.equal(a.s.idleFork, undefined);
  });

  test('test mode: 6 / 7 minutes and a small chat', async () => {
    const a = app({ tokens: 20_000 });
    a.store.updateSettings({ idleCompactTest: { enabled: true, idleMinutes: 6, switchMinutes: 7, minTokens: 5000 } } as never);
    await a.tickAt(5);
    assert.equal(a.starts().length, 0);
    await a.tickAt(6.5);
    assert.equal(a.s.idleFork?.cliSessionId, 'fork-1');
    a.at(7.5);
    await a.send('hello');
    assert.deepEqual(a.prompts(), ['fork-1:/compact', 'fork-1:hello']);
  });

  const settle = (a: ReturnType<typeof app>, on = true) =>
    a.runner.cancelParkedCompactions(
      a.store.updateSessionTriage([
        { sessionId: a.s.id, patch: { settledOverride: on ? 'settled' : 'unsettled', settledAt: on ? a.clock.now : null } },
      ])
    );

  test('over the threshold and idle: nothing until the cache is about to expire, then one proactive compaction', async () => {
    const a = app({ tokens: 420_000, pct: 40 });
    for (const m of [0, 1, 30, 54]) await a.tickAt(m);
    assert.equal(a.starts().length, 0, 'the turn ending over the threshold compacts nothing');
    await a.tickAt(55.25);
    assert.deepEqual(a.prompts(), ['fork-1:/compact']);
  });

  test('over the threshold, back while the cache is hot: the CLI gets the message as it is (it compacts natively)', async () => {
    const a = app({ tokens: 420_000, pct: 40 });
    a.at(20);
    await a.send('hello');
    assert.deepEqual(a.prompts(), ['base-1:hello'], 'no /compact of ours on top of the CLI one');
    assert.equal(a.starts()[0].window, '400000');
  });

  test('over the threshold, back within the hour after the proactive compaction: its fork is used, not a second compaction', async () => {
    const a = app({ tokens: 420_000, pct: 40 });
    await a.tickAt(56);
    a.at(58);
    await a.send('hello');
    assert.deepEqual(a.prompts(), ['fork-1:/compact', 'fork-1:hello']);
  });

  test('over the threshold, message sent while the proactive compaction runs: waits for it, then goes out once', async () => {
    const a = app({ tokens: 420_000, pct: 40 });
    a.mode('slow');
    a.at(56);
    a.runner.idleCompactTick();
    assert.ok(await waitFor(() => a.prompts().length === 1, 15000));
    await a.send('hello');
    assert.deepEqual(a.prompts(), ['fork-1:/compact', 'fork-1:hello']);
  });

  test('settling before the timer: never compacts; settling while it compacts: stopped at once', async () => {
    const a = app();
    a.at(50);
    settle(a);
    for (const m of [55.25, 57, 59]) await a.tickAt(m);
    assert.equal(a.starts().length, 0);

    const b = app();
    b.mode('hang');
    b.at(56);
    b.runner.idleCompactTick();
    assert.ok(await waitFor(() => b.prompts().length === 1, 15000));
    settle(b);
    await b.runner.whenIdleCompactionsSettled();
    assert.equal(b.s.idleFork, undefined);
    assert.match(b.store.getSettings().idleCompactStatus?.last?.error || '', /settled/);
    await b.tickAt(57);
    assert.equal(b.starts().length, 1, 'not started again while settled');
    // Undo within the hour: eligible again.
    settle(b, false);
    b.mode('ok');
    await b.tickAt(58);
    assert.equal(b.s.idleFork?.cliSessionId, 'fork-2');
  });

  test('settling in the instant between the tick and the CLI starting: the CLI never starts', async () => {
    const a = app();
    a.at(56);
    a.runner.idleCompactTick();
    assert.ok(a.runner.hasIdleCompaction(a.s.id));
    settle(a);
    await a.runner.whenIdleCompactionsSettled();
    assert.equal(a.prompts().length, 0);
    assert.equal(a.s.idleFork, undefined);
  });

  test('a settled chat that gets a message is judged afresh', async () => {
    // Cold by then: compacts once, then answers, and is no longer settled.
    const a = app();
    settle(a);
    await a.tickAt(56);
    a.at(200);
    await a.send('hello');
    assert.deepEqual(a.prompts(), ['base-1:/compact', 'base-1:hello']);
    assert.notEqual(a.s.settledOverride, 'settled');
    // Still warm: the message goes straight out, and the proactive compaction is back on.
    const b = app();
    settle(b);
    b.at(10);
    await b.send('hello');
    assert.deepEqual(b.prompts(), ['base-1:hello']);
    b.s.lastContextTokens = 300_000;
    b.clock.now = b.s.lastClaudeCallAt! + 56 * MIN;
    b.runner.idleCompactTick();
    await b.runner.whenIdleCompactionsSettled();
    assert.ok(b.s.idleFork);
  });

  test('a prepared fork survives a relaunch', async () => {
    const a = app();
    await a.tickAt(56);
    assert.ok(a.s.idleFork);
    a.store.scheduleSave();
    await a.store.whenSaved();
    a.runner.stopAll();
    const b = app({ dir: a.dir });
    assert.equal(b.s.idleFork?.cliSessionId, 'fork-1');
    b.clock.now = a.T0 + 61 * MIN;
    await b.send('hello');
    assert.deepEqual(b.prompts(), ['fork-1:/compact', 'fork-1:hello']);
  });
});

// Keep the event loop free of stray timers between files.
after(async () => {
  await sleep(50);
});
