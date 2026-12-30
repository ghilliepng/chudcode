// Claude plan usage: normalising both payload shapes, and reading limits only through the Claude Code
// CLI (an idle chat process, else a short-lived one). Nothing here may use HTTP or a credential file.
import { describe, test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as usage from '../../src/services/claudeUsage';
import { claudeUsageNote, ipcErrorText } from '../../src/components/hooks/useClaudeUsage';
import { buildChudLimitPools } from '../../src/components/usage/usageLimits';

const RESET = '2026-11-30T15:00:00Z';
const scoped = (name: string, percent: number) => ({
  kind: 'weekly_scoped',
  percent,
  resets_at: RESET,
  scope: { model: { display_name: name } },
});
/** `rate_limits` as returned by the CLI's get_usage control request. */
const CLI_SHAPE = {
  five_hour: { utilization: 12.4, resets_at: RESET },
  seven_day: { utilization: 40, resets_at: RESET },
  limits: [
    { kind: 'session', percent: 12 },
    { kind: 'weekly_all', percent: 40 },
    scoped('Fable', 55),
  ],
};

describe('normalizeUsage', () => {
  const byId = (raw: unknown) => Object.fromEntries(usage.normalizeUsage(raw).map((w) => [w.id, w]));

  test('get_usage rate_limits: 5-hour, 7-day and the scoped Fable week', () => {
    assert.deepEqual(usage.normalizeUsage(CLI_SHAPE), [
      { id: 'five_hour', label: '5-hour', usedPct: 12, leftPct: 88, resetsAt: RESET },
      { id: 'seven_day', label: '7-day', usedPct: 40, leftPct: 60, resetsAt: RESET },
      { id: 'seven_day_fable', label: 'Weekly · Fable', usedPct: 55, leftPct: 45, resetsAt: RESET },
    ]);
  });

  test('wrapped shape, with epoch-second resets and a monthly window', () => {
    const w = byId({
      data: {
        five_hour: { utilization: 100, resets_at: 1_800_000_000 },
        seven_day: { utilization: 0, resets_at: null },
        thirty_day: { remaining_percent: 70 },
      },
    });
    assert.deepEqual([w.five_hour.usedPct, w.five_hour.leftPct], [100, 0]);
    assert.equal(w.five_hour.resetsAt, new Date(1_800_000_000_000).toISOString());
    assert.deepEqual([w.seven_day.usedPct, w.seven_day.leftPct, w.seven_day.resetsAt], [0, 100, undefined]);
    assert.deepEqual([w.thirty_day.usedPct, w.thirty_day.leftPct], [30, 70]);
  });

  test('percentages are clamped and rounded', () => {
    const w = byId({ five_hour: { utilization: 130 }, seven_day: { utilization: 33.6 } });
    assert.deepEqual([w.five_hour.usedPct, w.five_hour.leftPct], [100, 0]);
    assert.equal(w.seven_day.usedPct, 34);
  });

  test('one scoped window per model, only weekly ones with a name and a number', () => {
    const ids = usage
      .normalizeUsage({
        limits: [scoped('Fable', 10), scoped('fable', 99), scoped('Sonnet', 20), { kind: 'session', percent: 1, scope: { model: { display_name: 'X' } } }, { kind: 'weekly_scoped', percent: 1 }, scoped('Opus', Number.NaN), null],
      })
      .map((w) => [w.id, w.usedPct]);
    assert.deepEqual(ids, [['seven_day_fable', 10], ['seven_day_sonnet', 20]]);
  });

  test('top-level seven_day_fable with 0% utilization and separate reset timestamp is normalized without duplicates', () => {
    const FABLE_RESET = '2026-12-02T09:00:00Z';
    const w = byId({
      data: {
        five_hour: { utilization: 1, resets_at: RESET },
        seven_day: { utilization: 68, resets_at: RESET },
        seven_day_fable: { utilization: 0, resets_at: FABLE_RESET },
        seven_day_oauth_apps: { utilization: 0, resets_at: null },
      },
    });
    assert.deepEqual(w.seven_day_fable, {
      id: 'seven_day_fable',
      label: 'Weekly · Fable',
      usedPct: 0,
      leftPct: 100,
      resetsAt: FABLE_RESET,
    });
    assert.equal(w.seven_day_oauthapps, undefined);

    // Unused Fable in limits[] with resets_at: null preserves 0% and omits resetsAt
    const unused = byId({
      limits: [{ kind: 'weekly_scoped', percent: 0, resets_at: null, scope: { model: { display_name: 'Fable' } } }],
    });
    assert.deepEqual(unused.seven_day_fable, {
      id: 'seven_day_fable',
      label: 'Weekly · Fable',
      usedPct: 0,
      leftPct: 100,
      resetsAt: undefined,
    });
  });

  test('junk yields no windows', () => {
    for (const raw of [null, undefined, 3, 'x', [], {}, { five_hour: null }, { five_hour: {} }, { limits: 'x' }]) {
      assert.deepEqual(usage.normalizeUsage(raw), [], JSON.stringify(raw));
    }
  });
});

describe('getClaudeUsage', () => {
  const SECRET = 'sk-ant-oat01-not-real';
  let clock = Date.now();
  let http = 0;
  let probes = 0;
  let probe: () => Promise<unknown>;
  const failing = async (): Promise<unknown> => {
    throw new Error("This version of Claude Code can't report plan limits.");
  };
  before(() => {
    Date.now = () => clock;
    globalThis.fetch = (async () => {
      http++;
      throw new Error('no HTTP');
    }) as typeof fetch;
    // A login and the CLI's own usage cache lie around: neither may be used
    assert.ok(os.homedir().startsWith(process.env.CHUD_TEST_ROOT!), 'home is the sandbox');
    fs.mkdirSync(path.join(os.homedir(), '.claude'), { recursive: true });
    fs.writeFileSync(path.join(os.homedir(), '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: SECRET } }));
    fs.writeFileSync(
      path.join(os.homedir(), '.claude.json'),
      JSON.stringify({ cachedUsageUtilization: { fetchedAtMs: clock, utilization: { five_hour: { utilization: 66 } } } })
    );
    process.env.CLAUDE_OAUTH_ACCESS_TOKEN = SECRET;
  });
  beforeEach(() => {
    usage.resetClaudeUsageCache();
    clock += 60 * 60_000;
    http = 0;
    probes = 0;
    probe = async () => CLI_SHAPE;
    usage.setLiveClaudeUsageProvider(null);
    usage.setClaudeUsageProbe(() => (probes++, probe()));
  });
  const noHttp = () => assert.equal(http, 0);

  test('an idle chat process is preferred: no process of our own', async () => {
    usage.setLiveClaudeUsageProvider(async () => CLI_SHAPE);
    const snap = await usage.getClaudeUsage();
    assert.equal(snap.source, 'live');
    assert.equal(snap.limits.length, 3);
    assert.equal(probes, 0);
    noHttp();
  });

  test('a chat reading is reused for 15 s, a probe for longer', async () => {
    let asked = 0;
    usage.setLiveClaudeUsageProvider(async () => (asked++, CLI_SHAPE));
    await usage.getClaudeUsage();
    clock += 10_000;
    await usage.getClaudeUsage();
    assert.equal(asked, 1);
    clock += 10_000;
    await usage.getClaudeUsage();
    assert.equal(asked, 2);

    usage.resetClaudeUsageCache();
    usage.setLiveClaudeUsageProvider(null);
    await usage.getClaudeUsage();
    clock += 60_000;
    await usage.getClaudeUsage();
    assert.equal(probes, 1);
    clock += 60_000; // the 2-minute background poll gets a new one
    await usage.getClaudeUsage();
    assert.equal(probes, 2);
  });

  const unanswered: [string, () => Promise<unknown>][] = [
    ['returns null', async () => null],
    ['lacks the 5-hour and weekly windows', async () => ({ limits: [scoped('Fable', 5)] })],
    ['throws', async () => Promise.reject(new Error('pipe closed'))],
  ];
  for (const [name, provider] of unanswered) {
    test(`a short-lived process is asked when the chat process ${name}`, async () => {
      usage.setLiveClaudeUsageProvider(provider);
      assert.equal((await usage.getClaudeUsage()).limits[0].usedPct, 12);
      assert.equal(probes, 1);
      noHttp();
    });
  }

  test('refreshClaudeUsage asks again within the cache time and right after a failure', async () => {
    await usage.getClaudeUsage();
    probe = async () => ({ five_hour: { utilization: 0 } });
    assert.equal((await usage.getClaudeUsage()).limits[0].usedPct, 12, 'reused');
    assert.equal((await usage.refreshClaudeUsage()).limits[0].usedPct, 0);
    assert.equal((await usage.getClaudeUsage()).limits[0].usedPct, 0, 'the new reading is kept');
    probe = failing;
    await assert.rejects(usage.refreshClaudeUsage(), /can't report plan limits/, 'an old reading never passes for a new one');
    probe = async () => ({ five_hour: { utilization: 5 } });
    assert.equal((await usage.refreshClaudeUsage()).limits[0].usedPct, 5);
  });

  test('with no reading at all, a failure is an error: no token, file or HTTP fallback', async () => {
    probe = failing;
    await assert.rejects(usage.getClaudeUsage(), (err: Error) => {
      assert.match(err.message, /can't report plan limits/);
      assert.ok(!err.message.includes(SECRET));
      return true;
    });
    await assert.rejects(usage.getClaudeUsage());
    assert.equal(probes, 1, 'the failure is remembered');
    assert.equal(usage.peekClaudeUsage(), null);
    noHttp();
    usage.resetClaudeUsageCache();
    usage.setClaudeUsageProbe(null);
    await assert.rejects(usage.getClaudeUsage(), /unavailable/);
    noHttp();
  });

  test('after a failure the last reading is marked as old, loses windows that reset, then goes away', async () => {
    const at = clock;
    probe = async () => ({
      five_hour: { utilization: 80, resets_at: new Date(at + 5 * 60_000).toISOString() },
      seven_day: { utilization: 40, resets_at: new Date(at + 3 * 86_400_000).toISOString() },
    });
    await usage.getClaudeUsage();
    probe = failing;
    clock = at + 2 * 60_000;
    const stale = await usage.getClaudeUsage();
    assert.deepEqual([stale.source, stale.fetchedAt, stale.limits.length], ['cached', new Date(at).toISOString(), 2]);
    clock = at + 6 * 60_000;
    assert.deepEqual((await usage.getClaudeUsage()).limits.map((l) => l.id), ['seven_day']);
    clock = at + 16 * 60_000;
    await assert.rejects(usage.getClaudeUsage(), /can't report plan limits/);
    noHttp();
  });

  test('"no plan limits" is an answer: the earlier reading is dropped at once', async () => {
    await usage.getClaudeUsage();
    clock += 2 * 60_000;
    probe = async () => null;
    await assert.rejects(usage.getClaudeUsage(), /no plan limits/);
    assert.equal(usage.peekClaudeUsage(), null);
  });

  test('a reading still on its way when the login changed is not kept', async () => {
    let release!: (v: unknown) => void;
    probe = () => new Promise((r) => (release = r));
    const old = usage.getClaudeUsage();
    usage.resetClaudeUsageCache();
    release(CLI_SHAPE);
    await old;
    assert.equal(usage.peekClaudeUsage(), null);
  });

  test('the screen says when numbers are old or missing', async () => {
    const live = await usage.getClaudeUsage();
    const cached = { ...live, source: 'cached' as const };
    assert.equal(claudeUsageNote(live, null), null);
    assert.match(claudeUsageNote(cached, null)!, /^Last reading from .+isn't reporting limits/);
    assert.equal(
      claudeUsageNote(null, ipcErrorText(new Error("Error invoking remote method 'claude:usage': Error: Claude Code was not found on this PC."))),
      'Limits unavailable: Claude Code was not found on this PC.'
    );
    const marked = (stale: boolean) => buildChudLimitPools(live.limits, [], clock, stale)[0].windows.map((w) => w.estimated === true);
    assert.deepEqual([marked(false)[0], marked(true)[0]], [false, true]);
  });

  test('rate_limit_event updates live cache even when get_usage fails and preserves active Fable window', async () => {
    const at = clock;
    const fableReset = new Date(at + 3 * 86_400_000).toISOString();
    probe = async () => ({
      five_hour: { utilization: 3, resets_at: new Date(at + 4 * 3_600_000).toISOString() },
      seven_day: { utilization: 43, resets_at: new Date(at + 4 * 86_400_000).toISOString() },
      seven_day_fable: { utilization: 0, resets_at: fableReset },
    });
    await usage.getClaudeUsage();

    // Now get_usage starts failing (e.g. rate_limits: null)
    probe = failing;
    clock = at + 20 * 60_000;
    await assert.rejects(usage.getClaudeUsage());

    // A live Claude turn emits rate_limit_event with five_hour & seven_day (0..1 fractions, Unix sec resetsAt)
    const fiveHrResetSec = Math.floor((clock + 3 * 3_600_000) / 1000);
    const sevenDayResetSec = Math.floor((clock + 4 * 86_400_000) / 1000);
    const recorded = usage.recordClaudeRateLimitEvent(
      {
        status: 'allowed',
        unifiedWindows: {
          five_hour: { utilization: 0.11, resetsAt: fiveHrResetSec },
          seven_day: { utilization: 0.44, resetsAt: sevenDayResetSec },
        },
      },
      clock
    );
    assert.ok(recorded);
    assert.equal(recorded!.source, 'live');
    assert.deepEqual(
      recorded!.limits.map((w) => [w.id, w.usedPct, w.leftPct]),
      [
        ['five_hour', 11, 89],
        ['seven_day', 44, 56],
        ['seven_day_fable', 0, 100],
      ]
    );
    assert.equal(recorded!.limits.find((w) => w.id === 'seven_day_fable')?.resetsAt, fableReset);

    // getClaudeUsage immediately serves the fresh live reading without re-hitting failing get_usage
    const snap = await usage.getClaudeUsage();
    assert.equal(snap.source, 'live');
    assert.equal(snap.limits[0].usedPct, 11);
    assert.equal(snap.limits[1].usedPct, 44);
    noHttp();
  });

  test('normalizeRateLimitEvent parses top-level rateLimitType and scoped seven_day_fable windows', () => {
    const t = clock;
    const resetsAtSec = Math.floor((t + 2 * 86_400_000) / 1000);
    const single = usage.normalizeRateLimitEvent(
      { status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: resetsAtSec },
      t
    );
    assert.deepEqual(
      single.map((w) => [w.id, w.usedPct, w.leftPct]),
      [['five_hour', 100, 0]]
    );

    const scopedEv = usage.normalizeRateLimitEvent(
      {
        status: 'allowed',
        unifiedWindows: {
          five_hour: { utilization: 0, resetsAt: resetsAtSec },
          seven_day_fable: { utilization: 0.25, resetsAt: resetsAtSec },
          seven_day_oauth_apps: { utilization: 0.5, resetsAt: resetsAtSec },
        },
      },
      t
    );
    assert.deepEqual(
      scopedEv.map((w) => [w.id, w.label, w.usedPct]),
      [
        ['five_hour', '5-hour', 0],
        ['seven_day_fable', 'Weekly · Fable', 25],
      ]
    );
  });
});

test('no source file knows a Claude token, credential file or private endpoint', () => {
  const repo = path.resolve(__dirname, '..', '..');
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(e.name) && !/[\\/]mainSecurity\.ts$/.test(full)) {
        const text = fs.readFileSync(full, 'utf8');
        if (/api\/oauth\/usage|v1\/oauth\/token|claudeAiOauth|CLAUDE_OAUTH_|cachedUsageUtilization|\.credentials\.json/.test(text)) hits.push(full);
      }
    }
  };
  for (const dir of ['electron', 'src', 'shared']) walk(path.join(repo, dir));
  assert.deepEqual(hits, [], 'mainSecurity.ts only blocks such files');
});
