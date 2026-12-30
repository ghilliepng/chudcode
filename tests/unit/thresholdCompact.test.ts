// @timeout 120
// The auto-compact threshold on Gemini chats (which Chud Code compacts itself), with a stand-in
// `agy acp` (a node script): a turn that ends over the threshold compacts nothing; the next message
// compacts once and then goes out, whatever is queued, stopped, settled or failing meanwhile.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CliRunner, clearResolveBinaryCache } from '../../electron/cliRunner';
import { LocalStore } from '../../electron/store';
import { isContextCommand, thresholdCompactDue } from '../../shared/autoCompact';
import type { Session, StreamEventPayload } from '../../shared/types';
import { tempDir, waitFor, sleep } from '../helpers/tmp';

const FAKE_AGY = String.raw`
const fs = require('fs');
const path = require('path');
const dir = path.dirname(process.argv[1]);
if (process.argv.includes('--version')) { console.log('0.0.0 (fake)'); process.exit(0); }
const read = (f, d) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : d);
const say = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id === undefined) continue;
    if (m.method !== 'session/prompt') { say({ id: m.id, result: { protocolVersion: 1, sessionId: 'acp-1', agentCapabilities: {} } }); continue; }
    const textBlocks = (m.params.prompt || []).filter((b) => b && b.type === 'text');
    const text = textBlocks[textBlocks.length - 1].text.trim();
    fs.appendFileSync(path.join(dir, 'prompts.log'), text.split('\n').pop() + '\n');
    const compact = text === '/compact';
    const mode = read('compact-mode', 'ok');
    if (compact && mode === 'hang') continue;
    if (compact && mode === 'fail') { say({ id: m.id, error: { code: 1, message: 'could not compact' } }); continue; }
    setTimeout(() => {
      if (!compact) say({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
      // Like agy: the compaction's own call still reports the old size; the next turn reports the new one.
      const used = Number(read('used', '450000'));
      say({ method: 'session/update', params: { update: { sessionUpdate: 'usage_update', used: used, size: 1000000 } } });
      if (compact) fs.writeFileSync(path.join(dir, 'used'), '30000');
      say({ id: m.id, result: { stopReason: 'end_turn' } });
    }, compact ? 150 : 20);
  }
});
process.stdin.on('end', () => process.exit(0));
`;

describe('threshold rule', () => {
  const base = (over: Partial<Session> = {}): Session =>
    ({
      provider: 'antigravity',
      lastContextTokens: 410_000,
      contextWindowTokens: 1_000_000,
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }],
      ...over,
    }) as unknown as Session;

  test('due only over the configured share of the window, and not right after a compaction', () => {
    assert.equal(thresholdCompactDue(base(), 40), true);
    assert.equal(thresholdCompactDue(base({ lastContextTokens: 390_000 }), 40), false);
    assert.equal(thresholdCompactDue(base(), 0), false, 'off');
    assert.equal(thresholdCompactDue(base(), null), false, 'CLI default');
    assert.equal(thresholdCompactDue(base({ provider: 'claude' }), 40), false, "Claude's CLI does it");
    assert.equal(thresholdCompactDue(base({ provider: 'codex' }), 40), false, "Codex's CLI does it");
    const after = (isError?: boolean) =>
      base({ messages: [{ role: 'user', content: '/compact' }, { role: 'assistant', content: '', isError }] as never });
    assert.equal(thresholdCompactDue(after(), 40), false, 'already compacted');
    assert.equal(thresholdCompactDue(after(true), 40), true, 'that compaction failed');
  });

  test('context commands', () => {
    for (const c of ['/compact', ' /compact keep the plan', '/compress', '/clear']) assert.equal(isContextCommand(c), true, c);
    for (const c of ['compact this', '/compactor', '', undefined]) assert.equal(isContextCommand(c), false, String(c));
  });
});

describe('a Gemini chat over the threshold', () => {
  const runners: CliRunner[] = [];
  after(async () => {
    runners.forEach((r) => r.stopAll());
    await sleep(50);
  });

  async function app() {
    clearResolveBinaryCache();
    const dir = tempDir('threshold');
    const script = path.join(dir, 'fake-agy.js');
    fs.writeFileSync(script, FAKE_AGY);
    const store = new LocalStore(path.join(dir, 'data'));
    store.updateSettings({ customCliPaths: { antigravity: script }, autoCompactPct: 40 } as never);
    const events: StreamEventPayload[] = [];
    const runner = new CliRunner(store, (e) => events.push(e));
    runners.push(runner);
    const project = store.addProject(tempDir('proj'));
    const s = store.createSession({ projectId: project.id, provider: 'antigravity', model: 'gemini-4-neon' });
    const prompts = () =>
      fs.existsSync(path.join(dir, 'prompts.log')) ? fs.readFileSync(path.join(dir, 'prompts.log'), 'utf8').trim().split('\n') : [];
    const finished = () => events.filter((e) => e.type === 'run-finished' && e.sessionId === s.id).length;
    const mode = (m: string) => fs.writeFileSync(path.join(dir, 'compact-mode'), m);
    const send = async (prompt: string) => {
      const before = finished();
      const r = await runner.sendMessage({ sessionId: s.id, prompt });
      assert.ok(r.ok, r.error);
      assert.ok(await waitFor(() => finished() > before, 15000), `turn "${prompt}" finished`);
    };
    await send('first'); // ends at 450K of 1M, over the 40% threshold
    assert.equal(s.lastContextTokens, 450_000);
    return { store, runner, s, prompts, finished, mode, send };
  }

  test('idle: does not compact; the next message compacts once, then runs', async () => {
    const a = await app();
    await sleep(900); // the old trigger fired 350 ms after the turn
    assert.deepEqual(a.prompts(), ['first']);
    assert.equal(a.s.status, 'idle');
    const before = a.finished();
    await a.send('second');
    assert.deepEqual(a.prompts(), ['first', '/compact', 'second']);
    assert.equal(a.finished() - before, 1, 'one run-finished, so a queued message cannot slip in between');
    await a.send('third');
    assert.deepEqual(a.prompts(), ['first', '/compact', 'second', 'third'], 'not compacted again');
  });

  test('a second send during the compaction is refused, and the first is not lost', async () => {
    const a = await app();
    const p = a.runner.sendMessage({ sessionId: a.s.id, prompt: 'second' });
    assert.ok(await waitFor(() => a.prompts().includes('/compact'), 15000));
    assert.equal(a.runner.isSessionBusy(a.s.id), true);
    assert.equal((await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'other' })).ok, false);
    assert.ok((await p).ok);
    assert.ok(await waitFor(() => a.finished() === 2, 15000));
    assert.deepEqual(a.prompts(), ['first', '/compact', 'second']);
  });

  test('settled: nothing runs; a message later compacts as usual', async () => {
    const a = await app();
    a.runner.cancelParkedCompactions(
      a.store.updateSessionTriage([{ sessionId: a.s.id, patch: { settledOverride: 'settled', settledAt: 1 } }])
    );
    await sleep(900);
    assert.deepEqual(a.prompts(), ['first']);
    await a.send('back');
    assert.deepEqual(a.prompts(), ['first', '/compact', 'back']);
    assert.notEqual(a.s.settledOverride, 'settled');
  });

  test('a manual /compact is sent once and counts', async () => {
    const a = await app();
    await a.send('/compact');
    await a.send('second');
    assert.deepEqual(a.prompts(), ['first', '/compact', 'second']);
  });

  test('a failed compaction does not lose the message', async () => {
    const a = await app();
    a.mode('fail');
    await a.send('second');
    assert.deepEqual(a.prompts(), ['first', '/compact', 'second']);
    assert.equal(a.s.status, 'idle');
  });

  test('Stop while compacting: the message is reported as not sent, and the chat is free again', async () => {
    const a = await app();
    a.mode('hang');
    const p = a.runner.sendMessage({ sessionId: a.s.id, prompt: 'second' });
    assert.ok(await waitFor(() => a.prompts().includes('/compact'), 15000));
    a.runner.interruptSession(a.s.id);
    const r = await p;
    assert.equal(r.ok, false);
    assert.match(r.error || '', /Stopped/);
    assert.equal(a.runner.isSessionBusy(a.s.id), false);
    assert.deepEqual(a.prompts(), ['first', '/compact']);
  });
});
