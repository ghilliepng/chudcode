// @timeout 900
// Does the gate reach what each provider's shell commands start? One cheap turn each: the model runs a
// script that gives nothing away and starts two mock games, one of them detached, while another chat has
// the turn. Claude runs on Haiku, GPT on the cheapest Luna (low, Fast off). Gemini only with TEST_GEMINI=1.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CliRunner, killProcessTree, resolveProviderBinary } from '../../electron/cliRunner';
import { CodexService } from '../../electron/codexService';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import { LocalStore } from '../../electron/store';
import type { PermissionMode, ProviderId, StreamEventPayload } from '../../shared/types';
import { GateRig, buildGate, mockPrograms, overlap } from '../helpers/heavyGate';
import { HAIKU, guardCodexTestTurn, pickCodexTestModel } from '../helpers/live';
import { sleep, tempDir, waitFor } from '../helpers/tmp';

const CHECKS = `const { spawn } = require('node:child_process');
const game = process.env.MOCK_BIN + '\\\\Game\\\\Game.exe';
const runs = [true, false].map((detached, i) => spawn(game, ['-chtest', 'x', '-ms', '800', '-name', 'theirs' + i], { detached, stdio: 'ignore' }));
Promise.all(runs.map((r) => new Promise((done) => { r.on('exit', done); r.on('error', (e) => done(e.message)); }))).then((codes) => console.log('CHECKS ' + codes.join(' ')));
`;

const rigs: GateRig[] = [];
after(() => rigs.forEach((r) => r.service.stop()));

describe('providers', { skip: process.platform !== 'win32' }, () => {
  async function held(provider: ProviderId, t: { diagnostic(s: string): void }, pick: (s: CodexService) => Promise<{ model: string; permissionMode: PermissionMode; fullAccess?: boolean }>) {
    const root = tempDir(`gate-${provider}`);
    const dir = path.join(root, 'proj');
    const runDir = path.join(dir, 'runs'); // a sandboxed command may only write here
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'checks.js'), CHECKS);
    process.env.MOCK_BIN = mockPrograms();
    process.env.MOCK_LOG = runDir;
    const r = new GateRig(buildGate(), true, { runDir });
    rigs.push(r);
    const store = new LocalStore(path.join(root, 'data'));
    const events: StreamEventPayload[] = [];
    const runner: CliRunner = new CliRunner(store, (ev) => {
      events.push(ev);
      const c = ev.type === 'confirmation-requested' ? ev.confirmation : undefined;
      if (c) setImmediate(() => runner.respondConfirmation({ requestId: c.id, sessionId: c.sessionId, action: JSON.stringify(c).includes('checks.js') ? 'allow' : 'deny' }));
    });
    const codex = new CodexService({ resolveBinary: (force) => resolveProviderBinary('codex', undefined, force), killTree: (child) => killProcessTree(child) });
    if (provider === 'codex') runner.setCodexService(codex);
    runner.setSdkMcpHost(new SessionMgmtService(store, runner, (ev) => events.push(ev), { guardCommand: (i) => r.service.guard(i) }));
    runner.setHeavyJobs(r.service);
    try {
      await r.service.start();
      assert.equal(r.service.status().unenforced, undefined);
      const { model, permissionMode, fullAccess } = await pick(codex);
      const holder = r.chat('holder', dir, path.join(mockPrograms(), 'Game', 'Game.exe'), ['-chtest', 'hold', '-ms', '150000', '-name', 'holder']);
      assert.ok(await waitFor(() => r.service.status().running.length === 1, 10_000));
      const session = store.createSession({ projectId: store.addProject(dir).id, provider, model, effort: 'low', permissionMode });
      if (provider === 'codex') store.updateSessionConfig(session.id, { codexEffort: 'low', codexServiceTier: '', codexFullAccess: fullAccess });
      guardCodexTestTurn(store.getSession(session.id));
      const res = await runner.sendMessage({ sessionId: session.id, prompt: 'Run this one command in this folder with a time limit of 5 minutes, in the foreground, and reply with only its output: node checks.js' });
      assert.ok(res.ok, res.error);
      const theirs = () => r.runs().filter((x) => x.name.startsWith('theirs'));
      const waiting = () => r.service.status().waiting.filter((w) => w.sessionId === session.id);
      const finished = () => events.some((e) => e.type === 'run-finished' && e.sessionId === session.id);
      await waitFor(() => waiting().length === 2 || theirs().length > 0 || finished(), 120_000);
      const seen = { waiting: waiting().length, ranBeside: theirs().length };
      if (seen.waiting) await sleep(1_500); // they stay held
      seen.ranBeside = theirs().length;
      holder.child.kill();
      await waitFor(finished, 90_000);
      await waitFor(() => theirs().length === 2, 5_000);
      const tools = store.getSession(session.id)!.messages.flatMap((m) => m.tools ?? []).map((x) => `${x.inputPreview} => ${x.outputPreview?.slice(0, 300)}`);
      t.diagnostic(JSON.stringify({ model, ...seen, ran: theirs().length, overlap: overlap(r.runs()), log: r.log, tools, reply: store.getSession(session.id)!.messages.at(-1)?.content.slice(0, 200) }));
      assert.deepEqual({ ...seen, ran: theirs().length, overlap: overlap(r.runs()) }, { waiting: 2, ranBeside: 0, ran: 2, overlap: 1 });
    } finally {
      runner.stopAll();
      codex.dispose();
    }
  }

  it('Claude', async (t) => {
    assert.match('claude-haiku-4-5', HAIKU);
    await held('claude', t, async () => ({ model: 'claude-haiku-4-5', permissionMode: 'auto' }));
  });
  it('GPT with full access', (t) =>
    held('codex', t, async (codex) => {
      const status = await codex.getStatus(true);
      assert.equal(status.state, 'ok', status.message);
      return { model: pickCodexTestModel(status.models), permissionMode: 'auto', fullAccess: true };
    }));
  it('GPT in its sandbox', (t) =>
    held('codex', t, async (codex) => ({ model: pickCodexTestModel((await codex.getStatus(true)).models), permissionMode: 'auto' })));
  it('Gemini', { skip: process.env.TEST_GEMINI !== '1' }, (t) => held('antigravity', t, async () => ({ model: 'gemini-4-neon', permissionMode: 'auto' })));
});
