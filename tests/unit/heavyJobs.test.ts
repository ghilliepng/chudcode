// @timeout 180
// Gaming Mode: the queue, the loopback server and real `chud-heavy` processes running dummy programs.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { HeavyJobsService, type HeavyJobsDeps } from '../../electron/heavyJobs';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import { LocalStore } from '../../electron/store';
import {
  GAVE_UP_EXIT,
  HeavyQueue,
  KEEP_PLACE_MS,
  heavySurvivors,
  type HeavyAsk,
  type HeavyJobsStatus,
  type ProcInfo,
} from '../../shared/heavyJobs';
import { waitingByRow } from '../../src/utils/heavyJobs';
import type { Session } from '../../shared/types';
import { fakeRunner } from '../helpers/fakeRunner';
import { tempDir, waitFor } from '../helpers/tmp';

const ask = (member: string, extra: Partial<HeavyAsk> = {}): HeavyAsk => ({
  member,
  lease: `lease-${member}`,
  parents: [],
  kind: 'build',
  label: member,
  sessionId: `s-${member}`,
  ...extra,
});
const started = (q: HeavyQueue, now = 0) => q.grant(now).map((g) => g.member);

describe('queue', () => {
  it('runs one at a time, first come first served', () => {
    const q = new HeavyQueue(true);
    for (const m of ['a', 'b', 'c']) q.ask(ask(m), 1);
    assert.deepEqual(started(q), ['a']);
    assert.deepEqual([q.ahead('b'), q.ahead('c')], [1, 2]);
    assert.deepEqual(started(q), []);
    q.end('a');
    assert.deepEqual(started(q), ['b']);
    q.leave('c', 2);
    q.end('b');
    assert.deepEqual(started(q), []);
    assert.deepEqual(q.status(), { gamingMode: true, running: [], waiting: [] });
  });

  it('runs any number while off, and counts them when switched on', () => {
    const q = new HeavyQueue(false);
    q.ask(ask('a'), 1);
    q.ask(ask('b'), 1);
    assert.deepEqual(started(q), ['a', 'b']);
    q.setGaming(true);
    q.ask(ask('c'), 2);
    assert.deepEqual(started(q), []);
    q.end('a');
    assert.deepEqual(started(q), [], 'b still runs');
    q.end('b');
    assert.deepEqual(started(q), ['c']);
  });

  it('starts everything that waits when switched off', () => {
    const q = new HeavyQueue(true);
    for (const m of ['a', 'b', 'c']) q.ask(ask(m), 1);
    assert.deepEqual(started(q), ['a']);
    q.setGaming(false);
    assert.deepEqual(started(q), ['b', 'c']);
  });

  it('lets a call from inside a running job through, and keeps the turn until both are done', () => {
    const q = new HeavyQueue(true);
    q.ask(ask('a'), 1);
    q.ask(ask('b'), 1);
    started(q);
    q.ask(ask('inner', { parents: ['unknown', 'lease-a'] }), 2);
    assert.deepEqual(q.grant(2), [{ member: 'inner', gaming: true, nested: true }]);
    q.end('a');
    assert.deepEqual(started(q), [], 'the inner call still holds the turn');
    q.end('inner');
    assert.deepEqual(started(q), ['b']);
    // A lease that has ended gives nothing.
    q.ask(ask('late', { parents: ['lease-a'] }), 3);
    assert.deepEqual(started(q), []);
  });

  it('lets the inner call through once its caller reports in, even if it asked first', () => {
    const q = new HeavyQueue(true, 100);
    q.ask(ask('inner', { parents: ['lease-a'] }), 1);
    assert.deepEqual(started(q, 1), [], 'not before the start grace is over');
    q.adopt(ask('a'), 0);
    assert.deepEqual(q.grant(2), [{ member: 'inner', gaming: true, nested: true }]);
  });

  it('runs what one job started side by side one after another, and nobody waits for its own caller', () => {
    const q = new HeavyQueue(true);
    q.ask(ask('script'), 1);
    started(q);
    for (const m of ['g1', 'g2']) q.ask(ask(m, { parents: ['lease-script'] }), 2);
    q.ask(ask('other'), 2);
    assert.deepEqual(started(q), ['g1']);
    // Deeper still: a script inside g1, which starts two itself.
    q.ask(ask('deep', { parents: ['lease-script', 'lease-g1'] }), 3);
    assert.deepEqual(started(q), ['deep']);
    for (const m of ['d1', 'd2']) q.ask(ask(m, { parents: ['lease-script', 'lease-g1', 'lease-deep'] }), 4);
    assert.deepEqual(started(q), ['d1']);
    q.end('d1');
    assert.deepEqual(started(q), ['d2']);
    q.end('d2');
    q.end('deep');
    assert.deepEqual(started(q), [], 'g2 waits for g1');
    q.end('g1');
    assert.deepEqual(started(q), ['g2']);
    q.end('g2');
    assert.deepEqual(started(q), [], 'the script still has the turn');
    q.end('script');
    assert.deepEqual(started(q), ['other']);
  });

  it('switching on in the middle starts nothing until all that runs is done, but its own work goes on', () => {
    const q = new HeavyQueue(false);
    for (const m of ['a', 'b']) q.ask(ask(m), 1);
    started(q);
    q.setGaming(true);
    q.ask(ask('new'), 2);
    q.ask(ask('inner', { parents: ['lease-a'] }), 2);
    assert.deepEqual(started(q), ['inner']);
    for (const m of ['a', 'b']) q.end(m);
    assert.deepEqual(started(q), []);
    q.end('inner');
    assert.deepEqual(started(q), ['new']);
  });

  it('keeps the place of a chat that asks again within two minutes', () => {
    const q = new HeavyQueue(true);
    q.ask(ask('run'), 0);
    started(q);
    q.ask(ask('a', { sessionId: 's1' }), 1);
    q.ask(ask('b', { sessionId: 's2' }), 2);
    q.leave('a', 1000);
    q.ask(ask('a2', { sessionId: 's1' }), 1000 + KEEP_PLACE_MS - 1);
    assert.deepEqual(q.waitingMembers(), ['a2', 'b']);
    q.leave('a2', 5000);
    q.ask(ask('a3', { sessionId: 's1' }), 5000 + KEEP_PLACE_MS + 1);
    assert.deepEqual(q.waitingMembers(), ['b', 'a3'], 'too late: back of the queue');
    q.ask(ask('c', { sessionId: 's3' }), 6000, 10_000_000);
    assert.equal(q.waitingMembers()[0], 'c', 'time already waited counts after a reconnect');
  });
});

describe('what a killed wrapper leaves behind', () => {
  const m = { wrapperPid: 10, wrapperStart: 1000, childPid: 11, childStart: 1100 };
  const p = (pid: number, ppid: number, created: number): ProcInfo => ({ pid, ppid, created });
  const pids = (r: { below: ProcInfo[] }) => r.below.map((x) => x.pid).sort((a, b) => a - b);

  it('finds the whole tree, also below a dead child', () => {
    assert.equal(heavySurvivors([p(10, 1, 950)], m).wrapper, true);
    assert.deepEqual(pids(heavySurvivors([p(11, 10, 1090), p(12, 11, 1200), p(13, 12, 1300), p(99, 1, 1200)], m)), [11, 12, 13]);
    assert.deepEqual(pids(heavySurvivors([p(12, 11, 1200), p(13, 12, 1300)], m)), [12, 13]);
    assert.deepEqual(pids(heavySurvivors([], m)), []);
    // Before it could report its child
    assert.deepEqual(pids(heavySurvivors([p(12, 10, 1200)], { wrapperPid: 10, wrapperStart: 1000 })), [12]);
  });

  it('never takes a stranger with a reused id for ours', () => {
    const reused = heavySurvivors([p(10, 1, 900_000), p(20, 10, 900_100), p(11, 1, 800_000), p(21, 11, 800_100)], m);
    assert.deepEqual([reused.wrapper, pids(reused)], [false, []]);
    assert.deepEqual(pids(heavySurvivors([p(20, 10, 500), p(21, 11, 500)], m)), [], 'older than the wrapper');
  });

  it('follows processes it saw before when their parent is gone', () => {
    const known = [p(12, 11, 1200)];
    assert.deepEqual(pids(heavySurvivors([p(13, 12, 1300)], m, known)), [13]);
    // After an app restart only those: 50 got a reused parent id
    assert.deepEqual(pids(heavySurvivors([p(13, 12, 1300), p(50, 11, 9000)], m, known, true)), [13]);
  });

  it("doesn't take a reported child that is not the wrapper's", () => {
    assert.deepEqual(pids(heavySurvivors([p(11, 77, 1090), p(12, 11, 1200)], m)), []);
  });
});

// ── With real processes ─────────────────────────────────────────────────────

const cliSource = path.join(tempDir('heavy-cli'), 'heavyCli.cjs');
const DUMMY = `
const fs = require('fs');
const [log, id, ms, code] = process.argv.slice(1);
fs.appendFileSync(log, JSON.stringify({ id, at: Date.now(), on: true, gaming: process.env.CHUD_GAMING_MODE || '' }) + '\\n');
setTimeout(() => {
  fs.appendFileSync(log, JSON.stringify({ id, at: Date.now(), on: false }) + '\\n');
  process.exit(Number(code || 0));
}, Number(ms));
`;

const live = new Set<ChildProcess>();
const startedAt = new Map<ChildProcess, number>();
const services = new Set<HeavyJobsService>();

function fixture(gaming: boolean, over: Partial<HeavyJobsDeps> = {}, dir = tempDir('heavy')) {
  const state = { gaming, names: [] as string[], statuses: [] as HeavyJobsStatus[], logs: [] as string[] };
  const service = new HeavyJobsService({
    dir,
    cliSource,
    nodeExe: process.execPath,
    gamingMode: () => state.gaming,
    extraNames: () => state.names,
    onChange: (s) => state.statuses.push(s),
    log: (l) => state.logs.push(l),
    processes: async () => [...live].filter((c) => c.exitCode === null && c.signalCode === null).map((c) => ({ pid: c.pid!, ppid: process.pid, created: startedAt.get(c)! })),
    kill: async () => {},
    startGraceMs: 0,
    lostCheckMs: 40,
    ...over,
  });
  services.add(service);
  const log = path.join(dir, 'log.txt');
  /** Starts `chud-heavy run ...` the way a chat's shell would. */
  const heavy = (args: string[], opts: { session?: string; env?: Record<string, string>; cwd?: string } = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    service.applyEnv(env, opts.session ?? 'chat');
    const child = spawn(process.execPath, [path.join(dir, 'chud-heavy.cjs'), 'run', '--kind', 'build', ...args], {
      env: { ...env, ...opts.env },
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    live.add(child);
    startedAt.set(child, Date.now());
    const out = { stdout: '', stderr: '' };
    child.stdout.setEncoding('utf8').on('data', (d) => (out.stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (out.stderr += d));
    const exit = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
    return { child, out, exit };
  };
  const dummy = (id: string, ms: number, code = 0) => ['--label', id, '--', process.execPath, '-e', DUMMY, log, id, String(ms), String(code)];
  const events = () =>
    fs.existsSync(log)
      ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { id: string; at: number; on: boolean; gaming?: string })
      : [];
  const setGaming = (on: boolean) => {
    state.gaming = on;
    service.settingsChanged();
  };
  const running = () => service.status().running.map((j) => j.label);
  const waiting = () => service.status().waiting.map((j) => j.label);
  return { service, state, dir, heavy, dummy, events, setGaming, running, waiting };
}

/** The most jobs that ran at the same moment, from the timestamps the programs wrote themselves. */
function mostAtOnce(events: { at: number; on: boolean }[]): number {
  let now = 0;
  let most = 0;
  for (const e of [...events].sort((a, b) => a.at - b.at || Number(a.on) - Number(b.on))) {
    now += e.on ? 1 : -1;
    most = Math.max(most, now);
  }
  return most;
}

before(() => {
  const repo = path.resolve(__dirname, '..', '..');
  const build =
    "require('esbuild').buildSync({ entryPoints: [process.argv[1]], bundle: true, platform: 'node', format: 'cjs', outfile: process.argv[2], logLevel: 'silent' })";
  execFileSync(process.execPath, ['-e', build, path.join(repo, 'electron', 'heavyCli.ts'), cliSource], { cwd: repo });
});
after(() => {
  for (const s of services) s.stop();
  for (const c of live) if (c.exitCode === null) c.kill();
});

describe('chud-heavy', () => {
  it('never overlaps three jobs of different chats while on, and overlaps them while off', async () => {
    for (const gaming of [true, false]) {
      const t = fixture(gaming);
      await t.service.start();
      const jobs = ['one', 'two', 'three'].map((id) => t.heavy(t.dummy(id, 700), { session: `chat-${id}` }));
      assert.deepEqual(await Promise.all(jobs.map((j) => j.exit)), [0, 0, 0]);
      const events = t.events();
      assert.equal(events.length, 6);
      if (gaming) assert.equal(mostAtOnce(events), 1, JSON.stringify(events));
      else assert.ok(mostAtOnce(events) >= 2, JSON.stringify(events));
      assert.ok(events.filter((e) => e.on).every((e) => e.gaming === (gaming ? '1' : '')));
      assert.ok(await waitFor(() => t.running().length === 0));
    }
  });

  it('passes arguments, folder, input and exit code through unchanged', async () => {
    const t = fixture(true);
    await t.service.start();
    const cwd = tempDir('a folder');
    const args = ['plain', 'two words', 'say "hi"', "it's", 'back\\slash\\', '', '%PATH%', '$HOME', 'a&b|c>d', '^caret', '--kind', '--', 'ünï'];
    const show = 'process.stdin.on("data", d => { console.log(JSON.stringify({ args: process.argv.slice(1), cwd: process.cwd(), in: String(d), node: process.env.ELECTRON_RUN_AS_NODE })); process.exit(37); })';
    const job = t.heavy(['--', process.execPath, '-e', show, '--', ...args], { cwd, env: { ELECTRON_RUN_AS_NODE: '1' } });
    job.child.stdin!.end('typed');
    assert.equal(await job.exit, 37);
    assert.deepEqual(JSON.parse(job.out.stdout), { args, cwd, in: 'typed' });
    assert.equal(job.out.stderr, '', 'silent when there was nothing to wait for');

    const missing = t.heavy(['--', 'no-such-program-here']);
    assert.equal(await missing.exit, 127);
    const usage = t.heavy(['--nope']);
    assert.equal(await usage.exit, 64);
    assert.ok(await waitFor(() => t.running().length === 0));
  });

  it('runs a batch file with awkward arguments', { skip: process.platform !== 'win32' }, async () => {
    const t = fixture(false);
    await t.service.start();
    const bat = path.join(t.dir, 'my tool.cmd');
    fs.writeFileSync(bat, `@"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" -- %*\r\n@exit /b 5\r\n`);
    const args = ['two words', 'a&b', 'x|y>z', '(p)'];
    const job = t.heavy(['--', bat, ...args]);
    assert.equal(await job.exit, 5, job.out.stderr);
    assert.deepEqual(JSON.parse(job.out.stdout), args);
  });

  it('switching on with two running starts nothing until both are done; switching off starts all that wait', async () => {
    const t = fixture(false);
    await t.service.start();
    const first = [t.heavy(t.dummy('a', 1200)), t.heavy(t.dummy('b', 1500))];
    assert.ok(await waitFor(() => t.running().length === 2, 10_000));
    t.setGaming(true);
    const later = [t.heavy(t.dummy('c', 1500), { session: 'c' })];
    assert.ok(await waitFor(() => t.waiting().length === 1, 10_000));
    await Promise.all(first.map((j) => j.exit));
    assert.ok(await waitFor(() => t.running().join() === 'c', 10_000));
    const firstEnds = t.events().filter((e) => !e.on && e.id !== 'c').map((e) => e.at);
    assert.ok(await waitFor(() => t.events().some((e) => e.id === 'c')));
    assert.ok(t.events().find((e) => e.id === 'c')!.at >= Math.max(...firstEnds));

    later.push(t.heavy(t.dummy('d', 100), { session: 'd' }), t.heavy(t.dummy('e', 100), { session: 'e' }));
    assert.ok(await waitFor(() => t.waiting().length === 2, 10_000));
    t.setGaming(false);
    assert.equal(t.waiting().length, 0);
    assert.deepEqual(await Promise.all(later.map((j) => j.exit)), [0, 0, 0]);
    assert.match(later[1]!.out.stderr, /waiting to build, \d ahead/);
  });

  it('chud-heavy status says what runs and who waits, without waiting itself', async () => {
    const f = fixture(true);
    await f.service.start();
    const a = f.heavy(f.dummy('first', 60_000), { session: 's1' });
    await waitFor(() => f.running().length === 1, 10_000);
    const b = f.heavy(f.dummy('second', 10), { session: 's2' });
    await waitFor(() => f.waiting().length === 1, 10_000);
    const env: NodeJS.ProcessEnv = { ...process.env };
    f.service.applyEnv(env, 's1');
    const status = spawn(process.execPath, [path.join(f.dir, 'chud-heavy.cjs'), 'status'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    status.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    assert.equal(await new Promise((r) => status.on('close', r)), 0);
    assert.match(out, /^Gaming Mode is on/);
    assert.match(out, /Running:\n {2}build first \(this chat\), running/);
    assert.match(out, /Waiting:\n {2}1\. build second \(another chat\), waiting/);
    a.child.kill();
    b.child.kill();
    await Promise.all([a.exit, b.exit]);
  });

  it('lets a wrapped script call chud-heavy itself without waiting for its own turn', async () => {
    const t = fixture(true);
    await t.service.start();
    const inner = `const r = require('child_process').spawnSync(process.execPath, ${JSON.stringify([path.join(t.dir, 'chud-heavy.cjs'), 'run', '--kind', 'test', ...t.dummy('inner', 50, 9)])}, { stdio: 'inherit' }); process.exit(r.status);`;
    const job = t.heavy(['--', process.execPath, '-e', inner]);
    assert.equal(await job.exit, 9);
    assert.equal(t.state.statuses.some((s) => s.waiting.length > 0 && s.running.length > 0), false);
    assert.ok(await waitFor(() => t.running().length === 0));
  });

  it('gives up waiting with its own exit code, and the chat keeps its place', async () => {
    const t = fixture(true);
    await t.service.start();
    const holder = t.heavy(t.dummy('holder', 4000), { session: 'h' });
    assert.ok(await waitFor(() => t.running().length === 1, 10_000));
    const early = t.heavy(t.dummy('early', 50), { session: 's1', env: { CHUD_HEAVY_WAIT_MS: '900' } });
    assert.ok(await waitFor(() => t.waiting().length === 1, 10_000));
    const other = t.heavy(t.dummy('other', 50), { session: 's2' });
    assert.ok(await waitFor(() => t.waiting().length === 2, 10_000));
    assert.equal(await early.exit, GAVE_UP_EXIT);
    assert.match(early.out.stderr, /nothing was run/);
    assert.ok(await waitFor(() => t.waiting().join() === 'other'));
    const again = t.heavy(t.dummy('again', 50), { session: 's1' });
    assert.ok(await waitFor(() => t.waiting().join() === 'again,other', 10_000), t.waiting().join());
    await Promise.all([holder.exit, again.exit, other.exit]);
    assert.deepEqual(t.events().filter((e) => e.on).map((e) => e.id), ['holder', 'again', 'other']);
  });

  it('frees the turn of a killed wrapper, and its place in the queue', async () => {
    const t = fixture(true);
    await t.service.start();
    const a = t.heavy(t.dummy('a', 60_000), { session: 'a' });
    assert.ok(await waitFor(() => t.events().length === 1, 10_000));
    const b = t.heavy(t.dummy('b', 50), { session: 'b' });
    assert.ok(await waitFor(() => t.waiting().length === 1, 10_000));
    const c = t.heavy(t.dummy('c', 50), { session: 'c' });
    assert.ok(await waitFor(() => t.waiting().length === 2, 10_000));
    b.child.kill('SIGKILL');
    assert.ok(await waitFor(() => t.waiting().join() === 'c'));
    a.child.kill('SIGKILL');
    assert.equal(await c.exit, 0);
  });

  it('holds the turn while the command outlives its wrapper, and stops it', async () => {
    const killed: number[][] = [];
    let left: ProcInfo[] = [];
    const t = fixture(true, {
      processes: async () => left,
      kill: async (pids) => void killed.push(pids),
    });
    await t.service.start();
    const a = t.heavy(t.dummy('a', 60_000), { session: 'a' });
    assert.ok(await waitFor(() => t.events().length === 1, 10_000));
    // What Windows shows after the wrapper is killed: a grandchild with a dead parent.
    left = [{ pid: 4_000_001, ppid: a.child.pid!, created: Date.now() }];
    const b = t.heavy(t.dummy('b', 50), { session: 'b' });
    assert.ok(await waitFor(() => t.waiting().length === 1, 10_000));
    a.child.kill('SIGKILL');
    assert.ok(await waitFor(() => killed.length >= 2, 10_000), 'keeps trying');
    assert.deepEqual(killed[0], [4_000_001]);
    assert.deepEqual([t.running(), t.waiting()], [['a'], ['b']]);
    left = [];
    assert.equal(await b.exit, 0);
  });

  it('ends with its chat: what waits leaves, what runs is stopped', async () => {
    const t = fixture(true);
    await t.service.start();
    const env: NodeJS.ProcessEnv = {};
    t.service.applyEnv(env, 'a');
    const owner = { CHUD_HEAVY_OWNER: env.CHUD_HEAVY_OWNER! };
    const a = t.heavy(t.dummy('a', 60_000), { env: owner });
    assert.ok(await waitFor(() => t.events().length === 1, 10_000));
    const b = t.heavy(t.dummy('b', 50), { env: owner });
    assert.ok(await waitFor(() => t.waiting().length === 1, 10_000));
    const c = t.heavy(t.dummy('c', 50), { session: 'c' });
    assert.ok(await waitFor(() => t.waiting().length === 2, 10_000));
    t.service.chatEnded(env.CHUD_HEAVY_OWNER);
    assert.notEqual(await a.exit, 0);
    assert.notEqual(await b.exit, 0);
    assert.equal(await c.exit, 0);
    // One that lost its connection just then hears it when it is back.
    const d = t.heavy(t.dummy('d', 60_000), { session: 'd' });
    assert.ok(await waitFor(() => t.events().some((e) => e.id === 'd'), 10_000));
    const inner = t.service as unknown as { members: Map<string, { ask: HeavyAsk; owner?: string; res?: { destroy(): void } }> };
    const m = [...inner.members.values()].find((x) => x.ask.label === 'd')!;
    m.res!.destroy();
    while (m.res) await new Promise((r) => setImmediate(r)); // it is back within milliseconds
    t.service.chatEnded(m.owner);
    assert.notEqual(await d.exit, 0);
    const late = t.heavy(t.dummy('late', 50), { env: owner });
    assert.notEqual(await late.exit, 0);
    assert.deepEqual(t.events().filter((e) => e.on).map((e) => e.id), ['a', 'c', 'd']);
  });

  it('runs nothing when the app closes or is lost while it waits', async () => {
    const t = fixture(true);
    await t.service.start();
    const a = t.heavy(t.dummy('a', 6000), { session: 'a' });
    assert.ok(await waitFor(() => t.events().length === 1, 10_000));
    const waiters = ['b', 'c'].map((id) => t.heavy(t.dummy(id, 50), { session: id, env: { CHUD_HEAVY_LOST_MS: '1500' } }));
    assert.ok(await waitFor(() => t.waiting().length === 2, 10_000));
    // b hears nothing (a crash), c is told
    const inner = t.service as unknown as { queue: HeavyQueue; members: Map<string, { ask: HeavyAsk; res?: { destroy(): void } }> };
    const b = [...inner.members.values()].find((m) => m.ask.label === 'b')!;
    const all = inner.queue.waitingMembers();
    inner.queue.waitingMembers = () => all.filter((id) => id !== b.ask.member);
    t.service.stop();
    b.res!.destroy();
    for (const w of waiters) {
      assert.equal(await w.exit, GAVE_UP_EXIT);
      assert.match(w.out.stderr, /closed while this waited .* nothing was run/);
    }
    assert.equal(await a.exit, 0, 'what runs is left alone');
    assert.deepEqual(t.events().filter((e) => e.on).map((e) => e.id), ['a']);
  });

  it('survives an app restart: a running job reports in again and still holds its turn', async () => {
    const t = fixture(true);
    await t.service.start();
    const a = t.heavy(t.dummy('a', 5000), { session: 'a' });
    assert.ok(await waitFor(() => t.events().length === 1, 10_000));
    const w = t.heavy(t.dummy('w', 50), { session: 'w' });
    assert.ok(await waitFor(() => t.waiting().length === 1, 10_000));
    // A crash: nobody is told
    (t.service as unknown as { queue: HeavyQueue }).queue.waitingMembers = () => [];
    t.service.stop();
    // The new app knows from running.json that a turn is taken, before the wrapper is back.
    let asked = 0;
    const next = fixture(true, { processes: async () => (asked++, [{ pid: a.child.pid!, ppid: 1, created: Date.now() - 4000 }]) }, t.dir);
    await next.service.start();
    assert.deepEqual(next.running(), ['a']);
    assert.ok(await waitFor(() => next.waiting().join() === 'w', 10_000), 'the waiting one is back too');
    assert.equal(t.events().length, 1);
    assert.equal(await a.exit, 0);
    assert.equal(await w.exit, 0);
    assert.equal(mostAtOnce(t.events()), 1);
    assert.ok(await waitFor(() => next.running().length === 0));

    // A turn noted for a job that is gone is freed again.
    next.service.stop();
    fs.writeFileSync(
      path.join(t.dir, 'running.json'),
      JSON.stringify([{ ask: { member: 'a'.repeat(32), lease: 'b'.repeat(32), parents: [], kind: 'build', label: 'old' }, startedAt: 1, wrapperPid: 4_000_002, wrapperStart: Date.now() - 5000 }])
    );
    const third = fixture(true, {}, t.dir);
    await third.service.start();
    assert.deepEqual(third.running(), ['old']);
    assert.ok(await waitFor(() => third.running().length === 0));
  });

  it('says so and runs the command when the app cannot be reached, then registers as running', async () => {
    const t = fixture(true);
    await t.service.start();
    t.service.stop();
    const a = t.heavy(t.dummy('a', 9000), { session: 'a' });
    assert.ok(await waitFor(() => t.events().length === 1, 12_000));
    assert.match(a.out.stderr, /can't be reached/);
    const next = fixture(true, {}, t.dir);
    await next.service.start();
    assert.ok(await waitFor(() => next.running().join() === 'a', 8_000));
    assert.equal(await a.exit, 0);
    assert.ok(await waitFor(() => next.running().length === 0));
  });

  it('gives a regression gate a turn without blocking, in line with the others', async () => {
    let kicks = 0;
    const t = fixture(true, { onGateTurn: () => kicks++ });
    await t.service.start();
    const free = t.service.gateTurn('k0', 'gate');
    assert.ok(free, 'at once when nothing runs');
    assert.equal(kicks, 0);
    assert.equal(free.env.CHUD_GAMING_MODE, '1');
    // What the gate runs may call chud-heavy itself.
    const inner = t.heavy(t.dummy('inner', 50), { env: free.env });
    assert.equal(await inner.exit, 0);
    assert.ok(await waitFor(() => t.running().join() === 'gate'));

    const job = t.heavy(t.dummy('job', 300), { session: 'j' });
    assert.ok(await waitFor(() => t.waiting().length === 1, 10_000));
    assert.equal(t.service.gateTurn('k1', 'gate 1'), null);
    assert.equal(t.service.gateTurn('k1', 'gate 1'), null);
    assert.deepEqual(t.waiting(), ['job', 'gate 1']);
    free.release();
    assert.equal(await job.exit, 0);
    assert.ok(await waitFor(() => kicks === 1), 'the scheduler hears that the gate can start');
    const turn = t.service.gateTurn('k1', 'gate 1');
    assert.ok(turn);
    assert.equal(t.service.gateTurn('k1', 'gate 1'), null, 'handed out once');
    // The app closes while the gate runs: the next one waits for what is left of it.
    turn.started(4_000_003);
    t.service.stop();
    // Its first process went with the app; one below it is still there.
    let left: ProcInfo[] = [{ pid: 4_000_004, ppid: 4_000_003, created: Date.now() + 50 }];
    const next = fixture(true, { processes: async () => left, kill: async () => assert.fail('nothing from before is stopped') }, t.dir);
    await next.service.start();
    const after = next.heavy(next.dummy('after', 50));
    assert.ok(await waitFor(() => next.waiting().length === 1, 10_000));
    assert.deepEqual(next.running(), ['gate 1']);
    left = [];
    assert.equal(await after.exit, 0);
    turn.release();
  });
});

describe('endpoint', () => {
  it('refuses strangers, browsers and oversized or malformed requests', async () => {
    const t = fixture(true);
    await t.service.start();
    const { url, pass } = JSON.parse(fs.readFileSync(path.join(t.dir, 'endpoint.json'), 'utf8')) as { url: string; pass: string };
    assert.equal(url, t.service.url);
    const port = Number(new URL(url).port);
    const call = (route: string, body: string, headers: Record<string, string> = {}, method = 'POST') =>
      new Promise<number>((resolve) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: route, method, headers: { Authorization: `Bearer ${pass}`, ...headers } }, (res) => {
          res.resume();
          resolve(res.statusCode || 0);
          if (res.statusCode === 200) req.destroy();
        });
        req.on('error', () => resolve(-1));
        req.end(body);
      });
    const good = JSON.stringify({ member: 'a'.repeat(32), lease: 'b'.repeat(32), parents: [], kind: 'build', label: 'x', pid: process.pid, startedAt: Date.now() });
    assert.equal(await call('/turn', good, { Authorization: '' }), 401);
    assert.equal(await call('/turn', good, { Authorization: 'Bearer nope' }), 401);
    assert.equal(await call('/turn', good, { Host: 'evil.example' }), 403);
    assert.equal(await call('/turn', good, { Origin: 'http://localhost' }), 403);
    assert.equal(await call('/run', good), 404);
    assert.equal(await call('/turn', '', {}, 'GET'), 404);
    assert.equal(await call('/turn', 'x'.repeat(70_000)), 413);
    assert.equal(await call('/turn', '{'), 400);
    assert.equal(await call('/turn', 'null'), 400);
    assert.equal(await call('/turn', JSON.stringify({ ...JSON.parse(good), kind: 'rm' })), 400);
    assert.equal(await call('/turn', JSON.stringify({ ...JSON.parse(good), member: '../x' })), 400);
    assert.equal(await call('/turn', JSON.stringify({ ...JSON.parse(good), pid: 4_000_005 })), 400, 'no such process');
    assert.equal(await call('/done', JSON.stringify({ member: 'c'.repeat(32) })), 404);
    assert.equal(t.running().length + t.waiting().length, 0);
    assert.equal(await call('/turn', good), 200);
  });

  it("gives a chat's commands what they need, and nothing from an outer job", async () => {
    const t = fixture(true);
    const early: NodeJS.ProcessEnv = { Path: 'x', CHUD_HEAVY_LEASE: 'old', CHUD_GAMING_MODE: '1' };
    t.service.applyEnv(early, 's');
    assert.deepEqual(early, { Path: 'x' }, 'not listening yet');
    await t.service.start();
    const env: NodeJS.ProcessEnv = { Path: 'x' };
    t.service.applyEnv(env, 's');
    assert.equal(env.Path, `${t.dir}${path.delimiter}x`);
    assert.equal(env.PATH, undefined);
    if (process.platform === 'win32') {
      // PowerShell with Windows' default policy would find a .ps1 first and refuse it.
      assert.deepEqual(fs.readdirSync(t.dir).filter((f) => f.endsWith('.ps1')), []);
      const claude: NodeJS.ProcessEnv = { Path: 'x' };
      t.service.applyEnv(claude, 's', true);
      assert.equal(claude.Path, [path.join(t.dir, 'ps'), t.dir, 'x'].join(path.delimiter));
    }
    assert.equal(env.CHUD_HEAVY_SESSION, 's');
    assert.equal(env.CHUD_HEAVY_URL, t.service.url);
    assert.ok(fs.existsSync(env.CHUD_HEAVY_CLI!));
  });
});

describe('Claude guard', () => {
  const call = (command: unknown, tool_name = 'Bash') => ({ tool_name, tool_input: { command } });
  const reasonOf = (out: Record<string, unknown>) => (out.hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string } | undefined);

  it('refuses a bare heavy command with the wrapped one, only while on', async () => {
    const t = fixture(true);
    assert.deepEqual(t.service.guard(call('powershell -File Tools/Build.ps1')), {}, 'nothing to queue with yet');
    await t.service.start();
    const out = reasonOf(t.service.guard(call('powershell -File Tools/Build.ps1 -x')));
    assert.equal(out?.permissionDecision, 'deny');
    assert.match(out!.permissionDecisionReason, /\nchud-heavy run --kind build -- powershell -File Tools\/Build\.ps1 -x\n/);
    assert.match(out!.permissionDecisionReason, /run_in_background: true and timeout: 7200000/);
    assert.ok(reasonOf(t.service.guard(call('./Tools/RunHidden.ps1', 'PowerShell'))));
    assert.deepEqual(t.service.guard(call('cat Tools/Build.ps1')), {});
    assert.deepEqual(t.service.guard(call('chud-heavy run --kind build -- powershell -File Tools/Build.ps1')), {});
    assert.deepEqual(t.service.guard(call('powershell -File Pack.ps1')), {});
    t.state.names = ['Pack.ps1'];
    assert.ok(reasonOf(t.service.guard(call('powershell -File Pack.ps1'))));
    t.setGaming(false);
    assert.deepEqual(t.service.guard(call('powershell -File Tools/Build.ps1')), {});
  });

  it('never blocks a command on an error or an odd call', async () => {
    const t = fixture(true, {
      extraNames: () => {
        throw new Error('broken');
      },
    });
    await t.service.start();
    assert.deepEqual(t.service.guard(call('powershell -File Tools/Build.ps1')), {});
    assert.match(t.state.logs.join('\n'), /broken/);
    for (const odd of [{}, call(undefined), call(5), { tool_name: 'Bash' }, call('powershell -File Tools/Build.ps1', 'Read')]) {
      assert.deepEqual(t.service.guard(odd), {});
    }
  });

  it('is wired into the session hooks next to SendMessage', async () => {
    const store = new LocalStore(path.join(tempDir('heavy-hooks'), 'data'));
    const plain = new SessionMgmtService(store, fakeRunner(), () => {});
    assert.deepEqual(plain.hookMatchers().map((h) => h.matcher), ['SendMessage']);
    const deny = { hookSpecificOutput: { permissionDecision: 'deny' } };
    const mgmt = new SessionMgmtService(store, fakeRunner(), () => {}, { guardCommand: () => deny });
    const hook = mgmt.hookMatchers().find((h) => h.matcher === 'Bash|PowerShell')!;
    assert.deepEqual(await mgmt.handleHookCallback('s', hook.callbackId, call('x')), deny);
    assert.deepEqual(await mgmt.handleHookCallback('s', 'chud_session_send', { tool_name: 'SendMessage', tool_input: { to: 'someone' } }), {});
  });
});

describe('sidebar', () => {
  it("shows a waiting sub-session on its own row and its parents'", () => {
    const s = (id: string, parentId?: string) => ({ id, parentId }) as Session;
    const rows = waitingByRow(
      [
        { id: '1', kind: 'test', label: 'x', sessionId: 'kid', since: 1 },
        { id: '2', kind: 'build', label: 'x', sessionId: 'main', since: 2 },
        { id: '3', kind: 'build', label: 'gate', since: 3 },
      ],
      [s('main'), s('kid', 'main'), s('other')]
    );
    assert.deepEqual([...rows], [['kid', 'test'], ['main', 'test']]);
  });

  it('shows no waiting on a chat whose job runs while its script has more in line', () => {
    const job = (id: string, sessionId: string) => ({ id, kind: 'test' as const, label: 'x', sessionId, since: 1 });
    const rows = waitingByRow([job('2', 'a'), job('3', 'b')], [{ id: 'a' }, { id: 'b' }] as Session[], [job('1', 'a')]);
    assert.deepEqual([...rows.keys()], ['b']);
  });
});

