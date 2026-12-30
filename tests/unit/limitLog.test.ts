// The limit log records percentages beside tokens; the report splits them by app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LimitLog, LIMIT_LOG_FILE, readLatestClaudeLimitsFromLog } from '../../electron/limitLog';
import { limitRuns, spendByLabel, unrecordedUsage, type LimitRecord, type TranscriptCall } from '../../shared/limitAnalysis';

const RESET = 1796100000_000;

test('records a rate limit event, a turn and a live poll', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-log-'));
  const log = new LimitLog(() => dir);
  log.rateLimitEvent('s', 'c', { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.07, resetsAt: RESET / 1000 } } }, 1);
  log.turn(
    's',
    'c',
    {
      usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 },
      result: 'a private reply',
      modelUsage: { m: { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 10, cacheCreationInputTokens: 5, costUSD: 0.5 } },
    },
    { model: 'm', compacted: false },
    2
  );
  const snapshot = (source: 'live' | 'cached') => ({
    ok: true as const,
    source,
    fetchedAt: new Date(3).toISOString(),
    limits: [{ id: 'five_hour', label: '5h', usedPct: 8, leftPct: 92, resetsAt: new Date(RESET + 500).toISOString() }],
  });
  log.poll(snapshot('cached'));
  log.poll(snapshot('live'));
  const text = fs.readFileSync(path.join(dir, LIMIT_LOG_FILE), 'utf8');
  assert.doesNotMatch(text, /private/);
  const rows = text.trim().split('\n').map((l) => JSON.parse(l) as LimitRecord);
  assert.deepEqual(rows.map((r) => r.kind), ['limit', 'turn', 'poll']);
  assert.deepEqual(rows[0].fiveHour, { pct: 7, resetsAt: RESET });
  assert.deepEqual(rows[1].totals?.m, { input: 2, output: 4, cacheRead: 10, cacheWrite: 5, costUsd: 0.5 });
  assert.equal(rows[2].fiveHour?.pct, 8);
  fs.rmSync(dir, { recursive: true, force: true });
});

const reading = (t: number, pct: number, resetsAt = RESET, cli?: string): LimitRecord => ({
  t,
  kind: cli ? 'limit' : 'poll',
  cli,
  fiveHour: { pct, resetsAt },
});
const call = (t: number, cli: string, costUsd: number, app = 'sdk-cli'): TranscriptCall => ({
  t,
  cli,
  app,
  costUsd,
  input: 1,
  output: 1,
  cacheRead: 1,
  cacheWrite: 1,
});

test('splits a window into runs per app; stale readings and quiet stretches add nothing extra', () => {
  const records = [
    reading(0, 10, RESET, 'chud'),
    reading(10, 14),
    reading(20, 13), // stale
    reading(30, 15),
    reading(40, 25),
    reading(50, 2, RESET + 5 * 3600_000),
    reading(60, 6, RESET + 5 * 3600_000 + 400),
  ];
  const calls = [call(5, 'chud', 4), call(25, 'chud', 1), call(35, 'other', 30, 'claude-desktop'), call(55, 'chud', 2)];
  const runs = limitRuns(records, calls);
  assert.deepEqual(
    runs.map((r) => [r.label, r.pct, r.costUsd]),
    [
      ['chud-code', 5, 5],
      ['claude-desktop', 10, 30],
      ['chud-code', 4, 2],
    ]
  );
  assert.equal(spendByLabel(runs).get('chud-code')?.pct, 9);
});

test('compares what the CLI counted with the transcripts, across a restart of its totals', () => {
  const turn = (t: number, input: number, compacted?: boolean): LimitRecord => ({
    t,
    kind: 'turn',
    cli: 'c',
    compacted,
    totals: { m: { input, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 } },
  });
  const [u] = unrecordedUsage([turn(1, 100), turn(2, 400, true), turn(3, 50)], [call(2, 'c', 0), call(3, 'c', 0)]);
  assert.deepEqual(u, { cli: 'c', turns: 2, compactions: 1, cliTokens: 350, transcriptTokens: 8 });
  // Newer CLIs state each result's own calls: used as they are, whatever a resume restored into the totals.
  const own = (t: number, totals: number, mine: number): LimitRecord => ({
    ...turn(t, totals),
    own: { m: { input: mine, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 } },
  });
  const [v] = unrecordedUsage([own(1, 100, 100), own(2, 5000, 30), own(3, 5040, 40)], []);
  assert.equal(v.cliTokens, 70);
});

test('readLatestClaudeLimitsFromLog recovers newest active windows including Fable and respects notBeforeMs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-log-recover-'));
  try {
    const log = new LimitLog(() => dir);
    const now = Date.UTC(2026, 11, 29, 21, 15, 0);
    const expiredReset = now - 60_000;
    const fiveHrReset = now + 3 * 3_600_000 + 45 * 60_000;
    const sevenDayReset = now + 4 * 86_400_000;
    const fableReset = now + 2 * 86_400_000;

    // Older poll with Fable still active and an already-expired 5-hour window
    log.poll({
      ok: true,
      source: 'live',
      fetchedAt: new Date(now - 40 * 60_000).toISOString(),
      limits: [
        { id: 'five_hour', label: '5-hour', usedPct: 99, leftPct: 1, resetsAt: new Date(expiredReset).toISOString() },
        { id: 'seven_day', label: '7-day', usedPct: 43, leftPct: 57, resetsAt: new Date(sevenDayReset).toISOString() },
        { id: 'seven_day_fable', label: 'Weekly · Fable', usedPct: 0, leftPct: 100, resetsAt: new Date(fableReset).toISOString() },
      ],
    });
    // Newer rate_limit_event with updated five_hour & seven_day (no Fable in this event)
    log.rateLimitEvent(
      's1',
      'cli1',
      {
        status: 'allowed',
        unifiedWindows: {
          five_hour: { utilization: 0.11, resetsAt: fiveHrReset / 1000 },
          seven_day: { utilization: 0.44, resetsAt: sevenDayReset / 1000 },
        },
      },
      now - 60_000
    );

    const recovered = readLatestClaudeLimitsFromLog(dir, now);
    assert.ok(recovered);
    assert.deepEqual(
      recovered!.limits.map((w) => [w.id, w.usedPct, w.leftPct, w.resetsAt]),
      [
        ['five_hour', 11, 89, new Date(fiveHrReset).toISOString()],
        ['seven_day', 44, 56, new Date(sevenDayReset).toISOString()],
        ['seven_day_fable', 0, 100, new Date(fableReset).toISOString()],
      ]
    );
    assert.equal(recovered!.limits.find((w) => w.id === 'five_hour')?.observedAt, now - 60_000);
    assert.equal(recovered!.limits.find((w) => w.id === 'seven_day_fable')?.observedAt, now - 40 * 60_000);

    // Account switch/sign-out after all logged events must not resurrect them
    assert.equal(readLatestClaudeLimitsFromLog(dir, now, { notBeforeMs: now - 30_000 }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
