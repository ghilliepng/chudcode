// Live PC load: the sampler's 5-minute window, the room-for-one-more rule, and the scheduler using both.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LoadSampler, parseNvidiaSmi, type GpuReading } from '../../electron/roadmap/loadSampler';
import { admission, type Config } from '../../electron/roadmap/host';
import { approvalPath, registerStarts } from '../../electron/roadmap/approvals';
import { tick, type LaunchInput } from '../../electron/roadmap/runner';
import type { Job } from '../../shared/roadmap';
import { validateRoadmapWrite } from '../../shared/roadmapIpc';
import {
  DEFAULT_LOAD_LIMITS,
  evaluateLoad,
  normalizeLoadLimits,
  runningWork,
  type LoadProfile,
  type LoadWindow,
  type RunningWork,
} from '../../shared/roadmapLoad';
import { makeRepo, tempDir } from '../helpers/tmp';

const NOW = 1_800_000_000_000;
const mem = (typicalGB: number, totalGB: number, peakGB = typicalGB) => ({ typicalGB, peakGB, totalGB });
const pc = (over: Partial<LoadWindow> = {}): LoadWindow => ({
  cpuPct: 30,
  cpuThreads: 16,
  ram: mem(12, 32),
  commit: mem(30, 100),
  gpu: { pct: 20, vram: mem(6, 32) },
  seconds: 300,
  at: NOW,
  ...over,
});
const hold = (load: LoadWindow | null, profile: LoadProfile, running: RunningWork[] = []) =>
  evaluateLoad({ load, limits: DEFAULT_LOAD_LIMITS, running, profile, now: NOW });
const old = (profile: LoadProfile): RunningWork => ({ profile, startedAt: NOW - 3_600_000 });
const fresh = (profile: LoadProfile): RunningWork => ({ profile, startedAt: NOW - 60_000 });

describe('evaluateLoad', () => {
  test('starts a task when the PC has room, whatever fixed units would have said', () => {
    assert.equal(hold(pc(), 'heavy'), null);
    assert.equal(hold(pc(), 'light', Array.from({ length: 9 }, () => old('light'))), null);
  });

  test('a short RAM spike in the window still holds a task', () => {
    assert.equal(hold(pc({ ram: mem(18, 32) }), 'medium'), null);
    assert.equal(hold(pc({ ram: mem(18, 32, 29) }), 'medium')?.resource, 'ram');
  });

  test('tasks that just started count in full, since the readings do not show them yet', () => {
    const load = pc({ ram: mem(15, 32) });
    assert.equal(hold(load, 'heavy', [old('heavy'), old('heavy')]), null);
    assert.equal(hold(load, 'heavy', [fresh('heavy'), fresh('heavy'), fresh('medium')])?.resource, 'ram');
  });

  test('a heavy task that is quiet now still has its spike kept free', () => {
    const load = pc({ ram: mem(21, 32) });
    assert.equal(hold(load, 'heavy'), null);
    assert.equal(hold(load, 'heavy', [old('heavy')])?.resource, 'ram');
  });

  test('commit memory assumes every running task spikes at once', () => {
    const load = pc({ commit: mem(70, 100) });
    assert.equal(hold(load, 'heavy', [old('heavy')]), null);
    assert.equal(hold(load, 'heavy', Array.from({ length: 4 }, () => old('heavy')))?.resource, 'commit');
    assert.equal(hold(pc({ commit: null }), 'heavy', Array.from({ length: 4 }, () => old('heavy'))), null);
  });

  test('VRAM and GPU only hold tasks that use the GPU, and are skipped without one', () => {
    const full = pc({ gpu: { pct: 99, vram: mem(30, 32) } });
    assert.equal(hold(full, 'light'), null);
    assert.equal(hold(full, 'heavy')?.resource, 'vram');
    assert.equal(hold(pc({ gpu: { pct: 80, vram: mem(6, 32) } }), 'heavy')?.resource, 'gpu');
    assert.equal(hold(pc({ gpu: null }), 'heavy'), null);
  });

  test('CPU goes by the average', () => {
    assert.equal(hold(pc({ cpuPct: 60 }), 'heavy'), null);
    assert.equal(hold(pc({ cpuPct: 70 }), 'heavy')?.resource, 'cpu');
    assert.equal(hold(pc({ cpuPct: 70 }), 'light'), null);
  });

  test('nothing starts before the PC is measured', () => {
    assert.equal(hold(null, 'light')?.reason, 'Measuring PC load');
  });

  test('stored reasons carry no figures; the dashboard text does', () => {
    const holds = [
      hold(pc({ ram: mem(31, 32) }), 'light'),
      hold(pc({ commit: mem(95, 100) }), 'light'),
      hold(pc({ gpu: { pct: 5, vram: mem(31, 32) } }), 'heavy'),
      hold(pc({ gpu: { pct: 99, vram: mem(1, 32) } }), 'heavy'),
      hold(pc({ cpuPct: 99 }), 'light'),
    ];
    assert.deepEqual(holds.map((h) => h?.resource), ['ram', 'commit', 'vram', 'gpu', 'cpu']);
    for (const h of holds) {
      assert.doesNotMatch(h!.reason, /\d/);
      assert.match(h!.detail, /\d/);
    }
  });

  test('a running task takes its last start and any heavier operation it was granted', () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    const task = { resourceProfile: 'light', startedAt: at(-9e6), history: [
      { at: at(-9e6), phase: 'running' }, { at: at(-60_000), phase: 'verifying' }, { at: at(-10), phase: 'queued' },
    ] } as const;
    assert.deepEqual(runningWork(task, NOW), { profile: 'light', startedAt: NOW - 60_000 });
    const granted = { ...task, history: [], operation: 'heavy', reservedUntil: at(590_000) } as const;
    assert.deepEqual(runningWork(granted, NOW), { profile: 'heavy', startedAt: NOW - 10_000 });
    assert.equal(runningWork({ ...granted, reservedUntil: at(-1) }, NOW).profile, 'light');
  });
});

describe('load limits', () => {
  test('stored limits are repaired; sent limits must be right', () => {
    assert.deepEqual(normalizeLoadLimits({ cpu: 5, ram: 500 }), { cpu: 50, gpu: 95, ram: 98 });
    assert.deepEqual(normalizeLoadLimits(undefined), DEFAULT_LOAD_LIMITS);
    const send = (limits: unknown) =>
      validateRoadmapWrite({
        projectId: 'p',
        contents: JSON.stringify({ version: 1, milestones: [] }),
        expectedRoadmap: null,
        roadmapStarts: { ids: [], limits, windows: [], quota: {} },
      });
    assert.equal(typeof send({ cpu: 90, gpu: 95, ram: 94 }), 'object');
    for (const bad of [undefined, { cpu: 90, gpu: 95 }, { cpu: 90, gpu: 95, ram: 100 }, [10, 6, 10]]) {
      assert.equal(typeof send(bad), 'string');
    }
  });
});

/** A sampler on a hand-driven clock: `run(seconds)` takes one reading per second. */
function rig(gpu: () => Promise<GpuReading | null | 'missing'> = async () => null) {
  const state = { now: NOW, ram: 10, busy: 0.25, idle: 0, total: 0 };
  const sampler = new LoadSampler({
    now: () => state.now,
    cpuThreads: () => 16,
    cpuTimes: () => {
      state.total += 1000;
      state.idle += 1000 * (1 - state.busy);
      return { idle: state.idle, total: state.total };
    },
    ram: () => ({ usedGB: state.ram, totalGB: 32 }),
    commit: () => ({ usedGB: 40, totalGB: 100 }),
    gpu,
  });
  const run = (seconds: number) => {
    for (let i = 0; i < seconds; i += 1) {
      state.now += 1000;
      sampler.sample();
    }
  };
  return { state, sampler, run };
}

describe('LoadSampler', () => {
  test('needs 30 seconds of readings first', () => {
    const { sampler, run } = rig();
    assert.equal(sampler.window(), null);
    run(30);
    assert.equal(sampler.window(), null);
    run(1);
    const w = sampler.window()!;
    assert.equal(w.seconds, 30);
    assert.equal(Math.round(w.cpuPct), 25);
    assert.deepEqual(w.commit, { typicalGB: 40, peakGB: 40, totalGB: 100 });
    assert.equal(w.gpu, null);
  });

  test('remembers a one-second RAM spike for 5 minutes, without moving the usual level', () => {
    const { state, sampler, run } = rig();
    run(60);
    state.ram = 29;
    run(1);
    state.ram = 10;
    run(290);
    assert.deepEqual(sampler.window()!.ram, { typicalGB: 10, peakGB: 29, totalGB: 32 });
    run(15);
    assert.equal(sampler.window()!.ram.peakGB, 10);
  });

  test('starts over after sleep, and does not trust readings that stopped', () => {
    const { state, sampler, run } = rig();
    run(120);
    state.now += 3_600_000;
    assert.equal(sampler.window(), null);
    run(5);
    assert.equal(sampler.window(), null);
    run(30);
    assert.equal(sampler.window()!.seconds, 34);
  });

  test('GPU: one call at a time, and no more once the tool is missing', async () => {
    let calls = 0;
    let finish: (r: GpuReading) => void = () => {};
    const slow = rig(() => (calls++, new Promise((resolve) => (finish = resolve))));
    slow.run(40);
    const first = slow.sampler.sampleGpu();
    await slow.sampler.sampleGpu();
    assert.equal(calls, 1);
    finish({ pct: 50, vram: { usedGB: 8, totalGB: 32 } });
    await first;
    assert.deepEqual(slow.sampler.window()!.gpu, { pct: 50, vram: { typicalGB: 8, peakGB: 8, totalGB: 32 } });

    let tries = 0;
    const none = rig(async () => (tries++, 'missing'));
    await none.sampler.sampleGpu();
    await none.sampler.sampleGpu();
    assert.equal(tries, 1);
  });

  test('reads nvidia-smi, taking the biggest card', () => {
    assert.deepEqual(parseNvidiaSmi('3, 512, 8192\r\n49, 6144, 32768\r\n'), {
      pct: 49,
      vram: { usedGB: 6, totalGB: 32 },
    });
    assert.equal(parseNvidiaSmi('[N/A], 1, 2'), null);
    assert.equal(parseNvidiaSmi(''), null);
  });
});

describe('scheduler on live load', () => {
  const telemetry = (load: LoadWindow | null) => ({
    cpu: 99, ram: 50, gpu: 99, diskGB: 90, vramMB: 0, processes: [], at: new Date().toISOString(), load,
  });
  const job = (over: Partial<Job> = {}): Job => ({
    id: 'L-1', title: 't', summary: 's', acceptance: ['works'], ownedPaths: ['a'], model: 'claude-opus', verifier: 'none',
    effort: 'high', resourceProfile: 'heavy', estimatedQuotaPercent: 1, status: 'todo', phase: 'queued',
    startApproval: { token: randomUUID(), expiresAt: new Date(Date.now() + 86_000_000).toISOString() },
    ...over,
  });
  const settings = { limits: DEFAULT_LOAD_LIMITS, windows: [], quota: { 'claude-opus': 50 } };

  async function setup(tasks: Job[]) {
    const root = makeRepo();
    const approvals = approvalPath(tempDir('state'));
    const file = path.join(root, 'ROADMAP.json');
    const contents = JSON.stringify({ version: 1, milestones: [{ tasks }] });
    fs.writeFileSync(file, contents);
    const launches: LaunchInput[] = [];
    const active = new Set<string>();
    const pass = async (load: LoadWindow | null) => {
      await tick(
        undefined,
        [{ id: 'p', workspaceRoot: root }],
        async (id) => (active.has(id) ? { projectId: 'p', activity: 'active', provider: 'claude' } : null),
        async (input) => {
          launches.push(input);
          active.add(input.threadId);
        },
        approvals,
        async () => telemetry(load)
      );
      return JSON.parse(fs.readFileSync(file, 'utf8')) as { host?: object; milestones: { tasks: Job[] }[] };
    };
    return { root, approvals, contents, launches, pass };
  }

  test('an approval file that still holds fixed units goes live at once', async () => {
    const t = await setup([job()]);
    await registerStarts(t.approvals, t.root, t.contents, { ...settings, ids: ['L-1'] });
    const ledger = JSON.parse(fs.readFileSync(t.approvals, 'utf8'));
    delete ledger.config.limits;
    ledger.config.capacity = [0, 0, 0]; // fixed units would never let this start
    fs.writeFileSync(t.approvals, JSON.stringify(ledger));

    const now = Date.now();
    let doc = await t.pass(pc({ at: now, ram: mem(18, 32, 31) }));
    assert.equal(doc.milestones[0]!.tasks[0]!.queueReason, 'Waiting for free RAM');
    assert.equal(t.launches.length, 0);
    assert.ok(doc.host && !('load' in doc.host), 'the load window stays out of ROADMAP.json');

    doc = await t.pass(pc({ at: now }));
    assert.equal(doc.milestones[0]!.tasks[0]!.phase, 'running');
    assert.equal(t.launches.length, 1);
  });

  test('a task started by hand skips the check but still counts for the next one', async () => {
    const forced = job({ id: 'L-2', ownedPaths: ['b'] });
    const t = await setup([forced, job()]);
    await registerStarts(t.approvals, t.root, t.contents, { ...settings, ids: ['L-2'] }, true);
    const tight = pc({ at: Date.now(), ram: mem(22, 32) });
    await t.pass(pc({ at: Date.now(), ram: mem(31, 32) }));
    assert.deepEqual(t.launches.map((l) => l.taskId), ['L-2']);

    const raw = fs.readFileSync(path.join(t.root, 'ROADMAP.json'), 'utf8');
    await registerStarts(t.approvals, t.root, raw, { ...settings, ids: ['L-1'] });
    const doc = await t.pass(tight); // 22 + 5 alone would fit under 30.1
    assert.equal(doc.milestones[0]!.tasks[1]!.queueReason, 'Waiting for free RAM');
    assert.equal(t.launches.length, 1);
  });

  test('a policy file with fixed units and no limits keeps them', () => {
    const cfg: Config = { projects: {}, capacity: [3, 6, 10], windows: [], quota: {}, expiresAt: '2099-01-01' };
    const calm = { ...telemetry(null), cpu: 5, gpu: 5, vramMB: 9000 };
    assert.equal(admission(cfg, calm, [], 'heavy'), 'Capacity reserved');
    assert.equal(admission(cfg, calm, [], 'medium'), null);
    assert.equal(admission({ ...cfg, limits: DEFAULT_LOAD_LIMITS }, { ...calm, load: pc() }, [], 'heavy'), null);
    assert.equal(admission({ ...cfg, limits: DEFAULT_LOAD_LIMITS, maxCpu: 4 }, { ...calm, load: pc() }, [], 'light'), 'Host under pressure');
  });

  test('Gaming Mode judges a heavy task as light work, and keeps windows, pressure and pause as they are', async () => {
    const at = new Date(2026, 0, 6, 12);
    const live: Config = { projects: {}, limits: DEFAULT_LOAD_LIMITS, windows: [], quota: {}, expiresAt: '2099-01-01' };
    const host = { ...telemetry(pc({ ram: mem(27, 32) })), cpu: 5, gpu: 5, vramMB: 9000 };
    const check = (cfg: Config, gaming: boolean, h = host) => admission(cfg, h, [job()], 'heavy', at, gaming);
    assert.equal(check(live, false), 'Waiting for free RAM');
    assert.equal(check(live, true), null);
    assert.equal(check(live, true, { ...host, load: pc({ ram: mem(31.5, 32) }) }), 'Waiting for free RAM', 'light work needs room too');
    const fixed: Config = { ...live, limits: undefined, capacity: [3, 6, 10] };
    assert.equal(check(fixed, false), 'Capacity reserved');
    assert.equal(check(fixed, true), null);
    assert.equal(check({ ...live, maxCpu: 4 }, true), 'Host under pressure');
    for (const mode of ['light-only', 'exclusive'] as const) {
      const cfg = { ...live, windows: [{ days: [2], start: '09:00', end: '17:00', mode }] };
      assert.ok(check(cfg, true), mode);
      assert.equal(check(cfg, true), check(cfg, false), 'the window goes by the task itself');
    }
  });
});
