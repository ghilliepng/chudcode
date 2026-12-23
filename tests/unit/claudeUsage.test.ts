// Claude plan usage: normalising both payload shapes, preferring a live CLI process and falling
// back otherwise. fetch is stubbed; the token is a fake one from the environment, so no credential
// file is read (the home folder is the test sandbox anyway).
import { describe, test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CLAUDE_OAUTH_ACCESS_TOKEN = 'test-token-not-real';
process.env.CLAUDE_USAGE_URL = 'http://usage.example.invalid/plain-http';

type Usage = typeof import('../../src/services/claudeUsage');
let usage: Usage;
before(async () => {
  // Imported late: the module reads its environment when it loads
  usage = await import('../../src/services/claudeUsage');
});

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

  test('OAuth endpoint shape, wrapped, with epoch-second resets and a monthly window', () => {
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
  let calls: { url: string; method: string }[] = [];
  let respond: () => Response;
  let clock = Date.now();
  const realNow = Date.now;
  before(() => {
    Date.now = () => clock;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method || 'GET' });
      return respond();
    }) as typeof fetch;
  });
  beforeEach(() => {
    clock += 60_000; // past the 15 s cache
    calls = [];
    respond = () => Response.json({ five_hour: { utilization: 1 }, seven_day: { utilization: 2 } });
  });

  test('the live CLI process is preferred: no HTTP at all', async () => {
    usage.setLiveClaudeUsageProvider(async () => CLI_SHAPE);
    const snap = await usage.getClaudeUsage();
    assert.equal(snap.source, 'live');
    assert.equal(snap.limits.length, 3);
    assert.deepEqual(calls, []);
  });

  test('a result is cached for 15 s', async () => {
    let asked = 0;
    usage.setLiveClaudeUsageProvider(async () => (asked++, CLI_SHAPE));
    await usage.getClaudeUsage();
    clock += 10_000;
    await usage.getClaudeUsage();
    assert.equal(asked, 1);
  });

  test('refreshClaudeUsage asks again within the cache time and right after a failure', async () => {
    let used = 97;
    usage.setLiveClaudeUsageProvider(async () => ({ five_hour: { utilization: used } }));
    assert.equal((await usage.getClaudeUsage()).limits[0].leftPct, 3);
    used = 0;
    assert.equal((await usage.getClaudeUsage()).limits[0].leftPct, 3, 'cached');
    assert.equal((await usage.refreshClaudeUsage()).limits[0].leftPct, 100);
    assert.equal((await usage.getClaudeUsage()).limits[0].leftPct, 100, 'the new reading is cached');

    usage.setLiveClaudeUsageProvider(null);
    respond = () => new Response('', { status: 500 });
    await assert.rejects(usage.refreshClaudeUsage());
    respond = () => Response.json({ five_hour: { utilization: 5 } });
    assert.equal((await usage.refreshClaudeUsage()).limits[0].leftPct, 95);
  });

  const fallbacks: [string, () => Promise<unknown>][] = [
    ['returns null', async () => null],
    ['lacks the 5-hour and weekly windows', async () => ({ limits: [scoped('Fable', 5)] })],
    ['returns an empty object', async () => ({})],
    [
      'throws',
      async () => {
        throw new Error('pipe closed');
      },
    ],
  ];
  for (const [name, provider] of fallbacks) {
    test(`falls back to the OAuth endpoint when the live provider ${name}`, async () => {
      usage.setLiveClaudeUsageProvider(provider);
      const snap = await usage.getClaudeUsage();
      assert.deepEqual(calls, [{ url: 'https://api.anthropic.com/api/oauth/usage', method: 'GET' }], 'plain-http override ignored');
      assert.equal(snap.limits[0].usedPct, 1);
    });
  }

  test('retries with POST on 405', async () => {
    usage.setLiveClaudeUsageProvider(null);
    let n = 0;
    respond = () => (n++ === 0 ? new Response('', { status: 405 }) : Response.json({ five_hour: { utilization: 3 } }));
    assert.equal((await usage.getClaudeUsage()).limits[0].usedPct, 3);
    assert.deepEqual(calls.map((c) => c.method), ['GET', 'POST']);
  });

  test('with no endpoint and no cached file, the error is reported without the token', async () => {
    usage.setLiveClaudeUsageProvider(null);
    respond = () => new Response('', { status: 401 });
    await assert.rejects(usage.getClaudeUsage(), (err: Error) => {
      assert.match(err.message, /rejected the local OAuth token/);
      assert.doesNotMatch(err.message, /test-token-not-real/);
      return true;
    });
  });

  test("falls back to the CLI's cached snapshot when the endpoint fails", async () => {
    assert.ok(os.homedir().startsWith(process.env.CHUD_TEST_ROOT!), 'home is the sandbox');
    fs.writeFileSync(
      path.join(os.homedir(), '.claude.json'),
      JSON.stringify({ cachedUsageUtilization: { fetchedAtMs: 1_700_000_000_000, utilization: { five_hour: { utilization: 66 } } } })
    );
    usage.setLiveClaudeUsageProvider(null);
    respond = () => new Response('oops', { status: 500 });
    const snap = await usage.getClaudeUsage();
    assert.equal(snap.source, 'cached');
    assert.equal(snap.limits[0].usedPct, 66);
    assert.equal(snap.fetchedAt, new Date(1_700_000_000_000).toISOString());
  });
});
