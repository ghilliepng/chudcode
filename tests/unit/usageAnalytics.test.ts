// Gemini usage: read only with agy's own `agy usage --json` (never `agy -p`), manual readings
// validated and persisted, and "open usage" only ever starts the user's interactive agy in a
// terminal. spawn and execFile are replaced, so nothing launches.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { LimitLog } from '../../electron/limitLog';
import { UsageAnalyticsService } from '../../electron/usageAnalytics';
import { LocalStore } from '../../electron/store';
import type { GeminiManualUsageInput, UsageAnalyticsResponse, UsageLimitBar } from '../../shared/types';
import { tempDir, waitFor } from '../helpers/tmp';

// Even if the spawn stand-in below failed, nothing on PATH or ComSpec could open a window
process.env.ComSpec = path.join(tempDir('nocmd'), 'missing', 'cmd.exe');

const spawned: { cmd: string; args: string[]; options: Record<string, unknown> }[] = [];
let failCommand: (cmd: string) => boolean = () => false;
childProcess.spawn = ((cmd: string, args: string[], options: Record<string, unknown>) => {
  spawned.push({ cmd, args, options });
  const child = Object.assign(new EventEmitter(), { unref: () => {} });
  queueMicrotask(() => child.emit(failCommand(cmd) ? 'error' : 'spawn', new Error('ENOENT')));
  return child;
}) as unknown as typeof childProcess.spawn;

const execCalls: string[] = [];
const agyRuns: { cmd: string; args: string[]; options: Record<string, unknown> }[] = [];
let agyOutput = '';
let agyError: Error | null = null;
(childProcess as unknown as Record<string, unknown>).execFile = (
  cmd: string,
  args: string[],
  options: Record<string, unknown>,
  cb: (err: Error | null, stdout: string, stderr: string) => void
) => {
  agyRuns.push({ cmd, args, options });
  queueMicrotask(() => cb(agyError, agyError ? '' : agyOutput, ''));
  return new EventEmitter();
};
for (const fn of ['exec', 'execFileSync', 'execSync', 'spawnSync'] as const) {
  (childProcess as unknown as Record<string, unknown>)[fn] = (cmd: string) => {
    execCalls.push(cmd);
    throw new Error('not allowed in this test');
  };
}

type Inner = {
  getOfficialGeminiUsage: (force: boolean) => Promise<boolean>;
  agyUsageLastAttemptAt: number;
  applyOfficialGeminiLimits: (res: UsageAnalyticsResponse) => void;
  geminiHistory: {
    at: number;
    source?: 'agy';
    fiveHour?: { pctLeft: number; resetAt: number };
    weekly?: { pctLeft: number; resetAt: number };
    thirdPartyWeekly?: { pctLeft: number };
  }[];
  backgroundRefreshInflight: Promise<void> | null;
};
const H = 3600_000;
const good: GeminiManualUsageInput = { fiveHourPctLeft: 50, fiveHourResetMs: 2 * H, weeklyPctLeft: 70, weeklyResetMs: 48 * H };

function service(dir = tempDir('usage')) {
  const store = new LocalStore(dir);
  const svc = new UsageAnalyticsService(store);
  return { dir, store, svc, inner: svc as unknown as Inner, cache: path.join(dir, 'usage-summary-cache.json') };
}
beforeEach(() => {
  spawned.length = 0;
  execCalls.length = 0;
  agyRuns.length = 0;
  agyOutput = '';
  agyError = null;
  failCommand = () => false;
});

const agyJson = (fiveHourLeft: number, weeklyLeft: number) =>
  JSON.stringify({
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', remaining_fraction: weeklyLeft, reset_time: new Date(Date.now() + 5 * 24 * H).toISOString() },
              { id: 'gemini-5h', remaining_fraction: fiveHourLeft, reset_time: new Date(Date.now() + 2 * H).toISOString() },
            ],
          },
        ],
      },
    },
  });

describe('agy usage', () => {
  test('runs only `agy usage --json`, hidden, and stores the reading tagged as from agy', async () => {
    const { inner } = service();
    agyOutput = agyJson(0.85, 0.92);
    assert.equal(await inner.getOfficialGeminiUsage(false), true);
    assert.equal(agyRuns.length, 1);
    assert.deepEqual(agyRuns[0].args, ['usage', '--json']);
    assert.equal(agyRuns[0].options.windowsHide, true);
    // agy's own update check opens a visible console window; it must be off for our calls ('true', not '1').
    assert.equal(agyRuns[0].options.env?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.ok(!agyRuns.some((r) => r.args.includes('-p') || r.args.includes('--print')), 'never print mode');
    const e = inner.geminiHistory.at(-1)!;
    assert.equal(e.source, 'agy');
    assert.deepEqual([Math.round(e.fiveHour!.pctLeft), Math.round(e.weekly!.pctLeft)], [85, 92]);
    assert.deepEqual([spawned, execCalls], [[], []]);
  });

  test('is throttled; a forced refresh may go sooner', async () => {
    const { inner } = service();
    agyOutput = agyJson(0.5, 0.5);
    await inner.getOfficialGeminiUsage(false);
    assert.equal(await inner.getOfficialGeminiUsage(false), false);
    assert.equal(agyRuns.length, 1);
    inner.agyUsageLastAttemptAt = Date.now() - 31_000;
    assert.equal(await inner.getOfficialGeminiUsage(false), false, 'not yet for a normal refresh');
    assert.equal(await inner.getOfficialGeminiUsage(true), true);
    assert.equal(agyRuns.length, 2);
  });

  test('refreshGeminiLive reads again after the given gap and pushes the bars', async () => {
    const dir = tempDir('usage-live');
    const events: string[] = [];
    const svc = new UsageAnalyticsService(new LocalStore(dir), (e) => events.push(e.type));
    const inner = svc as unknown as Inner & { summaryCache: unknown };
    inner.summaryCache = { cachedAt: Date.now(), data: { limits: [] } };
    agyOutput = agyJson(0.6, 0.9);
    await svc.refreshGeminiLive(15_000);
    assert.equal(agyRuns.length, 1);
    assert.deepEqual(events, ['usage-updated']);
    await svc.refreshGeminiLive(15_000);
    assert.equal(agyRuns.length, 1, 'too soon: no second run');
    inner.agyUsageLastAttemptAt = Date.now() - 16_000;
    await svc.refreshGeminiLive(15_000);
    assert.equal(agyRuns.length, 2);
  });

  test('a failed or unreadable run stores nothing', async () => {
    const { inner } = service();
    agyError = new Error('agy failed');
    assert.equal(await inner.getOfficialGeminiUsage(true), false);
    agyError = null;
    agyOutput = 'Gemini Models	Weekly Limit Remaining	92%';
    inner.agyUsageLastAttemptAt = 0;
    assert.equal(await inner.getOfficialGeminiUsage(true), false);
    assert.equal(inner.geminiHistory.length, 0);
  });
});

describe('manual readings', () => {
  test('invalid input is refused and nothing is stored', async () => {
    const { svc, inner, cache } = service();
    for (const bad of [{ ...good, fiveHourPctLeft: 150 }, { ...good, weeklyResetMs: -1 }, {} as GeminiManualUsageInput]) {
      const res = await svc.saveGeminiManualUsage(bad);
      assert.equal(res.ok, false);
      assert.ok(res.error);
    }
    assert.equal(inner.geminiHistory.length, 0);
    assert.equal(fs.existsSync(cache), false);
  });

  test('a valid reading is stored with absolute reset times and survives a restart', async () => {
    const { dir, svc, cache } = service();
    const before = Date.now();
    assert.equal((await svc.saveGeminiManualUsage({ ...good, thirdPartyWeeklyPctLeft: 20 })).ok, true);
    assert.ok(await waitFor(() => fs.existsSync(cache)));
    const entry = service(dir).inner.geminiHistory[0];
    assert.ok(entry.at >= before && entry.at <= Date.now());
    assert.deepEqual([entry.fiveHour!.pctLeft, entry.fiveHour!.resetAt - entry.at], [50, 2 * H]);
    assert.equal(entry.thirdPartyWeekly!.pctLeft, 20);
    assert.equal(fs.existsSync(`${cache}.tmp`), false);
    assert.deepEqual([spawned, execCalls], [[], []], 'saving a reading starts no other process');
    assert.ok(agyRuns.every((r) => r.args.join(' ') === 'usage --json'));
  });

  test('history keeps the newest 12', async () => {
    const { dir, svc, inner, cache } = service();
    for (let i = 0; i < 15; i++) {
      await svc.saveGeminiManualUsage({ ...good, fiveHourPctLeft: i });
    }
    assert.equal(inner.geminiHistory.length, 12);
    assert.equal(inner.geminiHistory[11].fiveHour!.pctLeft, 14);
    await waitFor(() => fs.existsSync(cache) && JSON.parse(fs.readFileSync(cache, 'utf8')).geminiHistory?.at(-1)?.fiveHour.pctLeft === 14);
    assert.ok(service(dir).inner.geminiHistory.length <= 12);
  });

  test('a corrupt cache file is ignored', () => {
    const dir = tempDir('badcache');
    fs.writeFileSync(path.join(dir, 'usage-summary-cache.json'), 'nope');
    assert.deepEqual(service(dir).inner.geminiHistory, []);
  });

  test('readings overlay the Gemini bars, and shared buckets are added once', async () => {
    const { svc, inner } = service();
    await svc.saveGeminiManualUsage({ ...good, thirdPartyFiveHourPctLeft: 33 });
    const at = inner.geminiHistory[0].at;
    const bar = (id: string) => ({ id, provider: 'antigravity', label: id, pctLeft: 99, capUsd: 10, resetInMs: 0 }) as UsageLimitBar;
    const res = {
      limits: [bar('antigravity:session'), bar('antigravity:main')],
      agyUsedSince: [{ at, usedUsd: 1 }],
    } as unknown as UsageAnalyticsResponse;
    inner.applyOfficialGeminiLimits(res);
    inner.applyOfficialGeminiLimits(res);
    assert.deepEqual(
      res.limits.map((b) => [b.id, b.pctLeft]),
      [['antigravity:session', 40], ['antigravity:main', 60], ['antigravity:3p-5h', 33]]
    );
    assert.ok(res.limits.every((b) => b.checkedAt === at));
  });
});

describe('openAntigravityUsage', { skip: process.platform !== 'win32' ? 'Windows terminal launch' : false }, () => {
  function setup() {
    const s = service();
    const exe = path.join(tempDir('agy bin'), 'agy.exe');
    fs.writeFileSync(exe, '');
    s.store.updateSettings({ customCliPaths: { antigravity: exe } });
    return { ...s, exe };
  }
  const noExtraArgs = (exe: string) => {
    for (const c of spawned) {
      assert.equal(c.options.shell, false);
      assert.equal(c.args.at(-1), exe, 'agy is started with no arguments of its own');
      assert.ok(!c.args.includes('-p') && !c.args.some((a) => /prompt|\/usage/i.test(a)));
      assert.equal(c.options.stdio, 'ignore', 'its output is never read');
    }
  };

  test('opens it in Windows Terminal with fixed arguments', async () => {
    const { svc, exe } = setup();
    assert.deepEqual(await svc.openAntigravityUsage(), { ok: true });
    assert.equal(spawned.length, 1);
    assert.equal(path.basename(spawned[0].cmd), 'wt.exe');
    assert.deepEqual(spawned[0].args, ['new-tab', '--title', 'Antigravity usage', exe]);
    noExtraArgs(exe);
  });

  test('falls back to cmd /c start when Windows Terminal is unavailable', async () => {
    const { svc, exe } = setup();
    failCommand = (cmd) => cmd.endsWith('wt.exe');
    assert.deepEqual(await svc.openAntigravityUsage(), { ok: true });
    const last = spawned.at(-1)!;
    assert.equal(last.cmd, process.env.ComSpec);
    assert.deepEqual(last.args, ['/c', 'start', '', exe]);
    noExtraArgs(exe);
  });

  test('reports failure when neither starts', async () => {
    const { svc } = setup();
    failCommand = () => true;
    assert.equal((await svc.openAntigravityUsage()).ok, false);
  });

  test('without an agy.exe on disk nothing is started', async () => {
    const { svc, store } = service();
    store.updateSettings({ customCliPaths: { antigravity: path.join(tempDir('none'), 'agy.exe') } });
    const res = await svc.openAntigravityUsage();
    assert.equal(res.ok, false);
    assert.match(res.error!, /Could not find/);
    assert.equal(spawned.length, 0);
  });
});

describe('Claude live limits and Fable window', () => {
  test('updateClaudeLive inserts missing seven_day_fable (including 0%) with its own reset timestamp and emits usage-updated', () => {
    const dir = tempDir('claude-fable');
    const emitted: UsageAnalyticsResponse[] = [];
    const svc = new UsageAnalyticsService(new LocalStore(dir), (ev) => {
      if (ev.type === 'usage-updated' && ev.usageSummary) emitted.push(ev.usageSummary);
    });
    const inner = svc as unknown as {
      summaryCache: { cachedAt: number; data: UsageAnalyticsResponse } | null;
    };
    const now = Date.now();
    const weeklyReset = now + 4 * 24 * H;
    const fableReset = now + 2 * 24 * H;
    inner.summaryCache = {
      cachedAt: now,
      data: {
        timeframe: '90d',
        availableProjects: [],
        totals: {
          sessions: 0,
          costUsd: 0,
          processedTokens: 0,
          cachedInput: 0,
          uncachedInput: 0,
          cacheWrite: 0,
          output: 0,
          cacheSavingsUsd: 0,
          costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        },
        providers: [],
        series: [],
        models: [],
        limits: [
          { id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 99, paceLeftPct: 90, usedUsd: 0, capUsd: 100, usedTokens: 0, resetInMs: 0 },
          { id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 90, paceLeftPct: 50, usedUsd: 0, capUsd: 1000, usedTokens: 0, resetInMs: 0, estimated: true },
          { id: 'antigravity:session', provider: 'antigravity', label: '5-hour', pctLeft: 80, paceLeftPct: 80, usedUsd: 0, capUsd: 50, usedTokens: 0, resetInMs: 0 },
        ],
      },
    };

    svc.updateClaudeLive({
      ok: true,
      source: 'live',
      fetchedAt: new Date(now).toISOString(),
      limits: [
        { id: 'five_hour', label: '5-hour', usedPct: 1, leftPct: 99, resetsAt: new Date(now + 4 * H).toISOString() },
        { id: 'seven_day', label: '7-day', usedPct: 68, leftPct: 32, resetsAt: new Date(weeklyReset).toISOString() },
        { id: 'seven_day_fable', label: 'Weekly · Fable', usedPct: 0, leftPct: 100, resetsAt: new Date(fableReset).toISOString() },
      ],
    });

    assert.equal(emitted.length, 1);
    const ids = emitted[0].limits.map((b) => b.id);
    assert.deepEqual(ids, ['claude:session', 'claude:main', 'claude:seven_day_fable', 'antigravity:session']);
    const weeklyBar = emitted[0].limits.find((b) => b.id === 'claude:main')!;
    const fableBar = emitted[0].limits.find((b) => b.id === 'claude:seven_day_fable')!;
    assert.equal(fableBar.pctLeft, 100);
    assert.equal(weeklyBar.resetAt, weeklyReset);
    assert.deepEqual([weeklyBar.pctLeft, weeklyBar.estimated], [32, undefined], 'a live reading replaces the estimate');
    assert.equal(fableBar.resetAt, fableReset);
  });

  test('updateClaudeLive drops stale synthetic claude:fable when live response omits Fable', () => {
    const dir = tempDir('claude-nofable');
    const emitted: UsageAnalyticsResponse[] = [];
    const svc = new UsageAnalyticsService(new LocalStore(dir), (ev) => {
      if (ev.type === 'usage-updated' && ev.usageSummary) emitted.push(ev.usageSummary);
    });
    const inner = svc as unknown as {
      summaryCache: { cachedAt: number; data: UsageAnalyticsResponse } | null;
    };
    const now = Date.now();
    inner.summaryCache = {
      cachedAt: now,
      data: {
        timeframe: '90d',
        availableProjects: [],
        totals: {
          sessions: 0,
          costUsd: 0,
          processedTokens: 0,
          cachedInput: 0,
          uncachedInput: 0,
          cacheWrite: 0,
          output: 0,
          cacheSavingsUsd: 0,
          costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        },
        providers: [],
        series: [],
        models: [],
        limits: [
          { id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 99, paceLeftPct: 90, usedUsd: 0, capUsd: 100, usedTokens: 0, resetInMs: 0 },
          { id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 32, paceLeftPct: 50, usedUsd: 0, capUsd: 1000, usedTokens: 0, resetInMs: 0 },
          { id: 'claude:fable', provider: 'claude', label: 'Weekly · Fable', pctLeft: 100, paceLeftPct: 50, usedUsd: 0, capUsd: 300, usedTokens: 0, resetInMs: 4 * 24 * H },
        ],
      },
    };

    svc.updateClaudeLive({
      ok: true,
      source: 'live',
      fetchedAt: new Date(now).toISOString(),
      limits: [
        { id: 'five_hour', label: '5-hour', usedPct: 1, leftPct: 99, resetsAt: new Date(now + 4 * H).toISOString() },
        { id: 'seven_day', label: '7-day', usedPct: 68, leftPct: 32, resetsAt: new Date(now + 4 * 24 * H).toISOString() },
      ],
    });

    assert.equal(emitted.length, 1);
    assert.deepEqual(emitted[0].limits.map((b) => b.id), ['claude:session', 'claude:main']);
  });

  test("Claude's percentages go when its reading is too old, or when Claude Code can't report any", () => {
    const now = Date.now();
    const bar = (id: string, checkedAt?: number): UsageLimitBar => ({
      id, provider: 'claude', label: id, pctLeft: 32, paceLeftPct: 50, usedUsd: 0, capUsd: 100, usedTokens: 7, resetInMs: 0, checkedAt,
    });
    const emitted: UsageAnalyticsResponse[] = [];
    const svc = new UsageAnalyticsService(new LocalStore(tempDir('claude-gone')), (ev) => {
      if (ev.type === 'usage-updated' && ev.usageSummary) emitted.push(ev.usageSummary);
    });
    const inner = svc as unknown as {
      summaryCache: { cachedAt: number; data: UsageAnalyticsResponse } | null;
      cloneWithAdjustedResets: (data: UsageAnalyticsResponse, at: number) => UsageAnalyticsResponse;
    };
    const data = {
      // the last bar is one saved by a version that read the numbers another way
      limits: [bar('claude:session', now - 60_000), bar('claude:main', now - 16 * 60_000), bar('claude:seven_day_fable')],
    } as UsageAnalyticsResponse;
    assert.deepEqual(inner.cloneWithAdjustedResets(data, now).limits.map((b) => b.estimated === true), [false, true, true]);

    inner.summaryCache = { cachedAt: now, data };
    svc.claudeUnavailable();
    assert.equal(emitted.length, 1);
    assert.ok(emitted[0].limits.every((b) => b.estimated && b.usedTokens === 7), 'tokens stay, percentages are hidden');
    svc.claudeUnavailable();
    assert.equal(emitted.length, 1, 'nothing left to change');
  });

  test('startup recovers live Claude bars from limit-log.jsonl when usage-summary-cache.json only has estimated rows', () => {
    const dir = tempDir('claude-log-seed');
    const now = Date.now();
    const fiveHrReset = now + 3 * H + 45 * 60_000;
    const sevenDayReset = now + 4 * 24 * H;
    const fableReset = now + 2 * 24 * H;

    // Write a usage-summary-cache.json matching a legacy broken on-disk state (estimated rows, no claude field)
    fs.writeFileSync(
      path.join(dir, 'usage-summary-cache.json'),
      JSON.stringify({
        version: 1,
        cachedAt: now - 30_000,
        summary: {
          timeframe: '90d',
          availableProjects: [],
          totals: {
            sessions: 1,
            costUsd: 10,
            processedTokens: 1000,
            cachedInput: 0,
            uncachedInput: 1000,
            cacheWrite: 0,
            output: 0,
            cacheSavingsUsd: 0,
            costByType: { input: 10, cacheRead: 0, cacheWrite: 0, output: 0 },
          },
          providers: [],
          series: [],
          models: [],
          limits: [
            { id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 73, paceLeftPct: 76, usedUsd: 31, capUsd: 120, usedTokens: 55_000, resetInMs: 13_000_000, estimated: true },
            { id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 32, paceLeftPct: 58, usedUsd: 1000, capUsd: 1500, usedTokens: 1_800_000, resetInMs: 350_000_000, estimated: true },
          ],
        },
      }),
      'utf8'
    );

    const log = new LimitLog(() => dir);
    // Older poll had Fable; newer rate_limit_event had 5-hour 11% & weekly 44%
    log.poll({
      ok: true,
      source: 'live',
      fetchedAt: new Date(now - 35 * 60_000).toISOString(),
      limits: [
        { id: 'seven_day', label: '7-day', usedPct: 43, leftPct: 57, resetsAt: new Date(sevenDayReset).toISOString() },
        { id: 'seven_day_fable', label: 'Weekly · Fable', usedPct: 0, leftPct: 100, resetsAt: new Date(fableReset).toISOString() },
      ],
    });
    log.rateLimitEvent(
      'sess-1',
      'cli-1',
      {
        status: 'allowed',
        unifiedWindows: {
          five_hour: { utilization: 0.11, resetsAt: fiveHrReset / 1000 },
          seven_day: { utilization: 0.44, resetsAt: sevenDayReset / 1000 },
        },
      },
      now - 60_000
    );

    const svc = new UsageAnalyticsService(new LocalStore(dir));
    const inner = svc as unknown as {
      summaryCache: { cachedAt: number; data: UsageAnalyticsResponse } | null;
      cloneWithAdjustedResets: (data: UsageAnalyticsResponse, at: number) => UsageAnalyticsResponse;
    };
    const res = inner.cloneWithAdjustedResets(inner.summaryCache!.data, inner.summaryCache!.cachedAt);
    const sessionBar = res.limits.find((b) => b.id === 'claude:session')!;
    const weeklyBar = res.limits.find((b) => b.id === 'claude:main')!;
    const fableBar = res.limits.find((b) => b.id === 'claude:seven_day_fable')!;

    assert.equal(sessionBar.estimated, undefined);
    assert.equal(sessionBar.stale, undefined);
    assert.equal(sessionBar.pctLeft, 89);
    assert.equal(sessionBar.resetAt, fiveHrReset);

    assert.equal(weeklyBar.estimated, undefined);
    assert.equal(weeklyBar.stale, undefined);
    assert.equal(weeklyBar.pctLeft, 56);
    assert.equal(weeklyBar.resetAt, sevenDayReset);

    assert.equal(fableBar.estimated, undefined);
    assert.equal(fableBar.stale, true, 'older Fable reading with future reset is preserved and marked stale');
    assert.equal(fableBar.pctLeft, 100);
    assert.equal(fableBar.resetAt, fableReset);
  });

  test('aged Claude reading with active future reset stays labeled stale while partial rate_limit_event preserves Fable', () => {
    const dir = tempDir('claude-stale-active');
    const emitted: UsageAnalyticsResponse[] = [];
    const svc = new UsageAnalyticsService(new LocalStore(dir), (ev) => {
      if (ev.type === 'usage-updated' && ev.usageSummary) emitted.push(ev.usageSummary);
    });
    const inner = svc as unknown as {
      summaryCache: { cachedAt: number; data: UsageAnalyticsResponse } | null;
      cloneWithAdjustedResets: (data: UsageAnalyticsResponse, at: number) => UsageAnalyticsResponse;
    };
    const now = Date.now();
    const fiveHrReset = now + 3 * H;
    const weeklyReset = now + 4 * 24 * H;
    const fableReset = now + 2 * 24 * H;

    inner.summaryCache = {
      cachedAt: now,
      data: {
        timeframe: '90d',
        availableProjects: [],
        totals: {
          sessions: 0,
          costUsd: 0,
          processedTokens: 0,
          cachedInput: 0,
          uncachedInput: 0,
          cacheWrite: 0,
          output: 0,
          cacheSavingsUsd: 0,
          costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        },
        providers: [],
        series: [],
        models: [],
        limits: [
          { id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 90, paceLeftPct: 80, usedUsd: 0, capUsd: 100, usedTokens: 0, resetInMs: 0, estimated: true },
          { id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 50, paceLeftPct: 50, usedUsd: 0, capUsd: 1000, usedTokens: 0, resetInMs: 0, estimated: true },
        ],
      },
    };

    // Full get_usage reading 25 min ago
    svc.updateClaudeLive({
      ok: true,
      source: 'live',
      fetchedAt: new Date(now - 25 * 60_000).toISOString(),
      limits: [
        { id: 'five_hour', label: '5-hour', usedPct: 5, leftPct: 95, resetsAt: new Date(fiveHrReset).toISOString() },
        { id: 'seven_day', label: '7-day', usedPct: 40, leftPct: 60, resetsAt: new Date(weeklyReset).toISOString() },
        { id: 'seven_day_fable', label: 'Weekly · Fable', usedPct: 0, leftPct: 100, resetsAt: new Date(fableReset).toISOString() },
      ],
    });

    // Transient poll failure marks stale without wiping active windows
    svc.markClaudeStale();
    const afterStale = emitted.at(-1)!;
    assert.deepEqual(
      afterStale.limits.map((b) => [b.id, b.pctLeft, Boolean(b.estimated), Boolean(b.stale)]),
      [
        ['claude:session', 95, false, true],
        ['claude:main', 60, false, true],
        ['claude:seven_day_fable', 100, false, true],
      ]
    );

    // Partial rate_limit_event updates Session & Weekly live while keeping active Fable stale
    svc.updateClaudeLive(
      {
        ok: true,
        source: 'live',
        fetchedAt: new Date(now).toISOString(),
        limits: [
          { id: 'five_hour', label: '5-hour', usedPct: 11, leftPct: 89, resetsAt: new Date(fiveHrReset).toISOString(), observedAt: now, source: 'event' },
          { id: 'seven_day', label: '7-day', usedPct: 44, leftPct: 56, resetsAt: new Date(weeklyReset).toISOString(), observedAt: now, source: 'event' },
        ],
      },
      { partial: true }
    );
    const afterEvent = emitted.at(-1)!;
    assert.deepEqual(
      afterEvent.limits.map((b) => [b.id, b.pctLeft, Boolean(b.estimated), Boolean(b.stale)]),
      [
        ['claude:session', 89, false, false],
        ['claude:main', 56, false, false],
        ['claude:seven_day_fable', 100, false, true],
      ]
    );
  });
});
