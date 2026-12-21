// GPT (Codex) usage from ~/.codex/sessions rollout files: parsing, null info, duplicate token_count
// events, resuming an appended file, discovery, and the per-window sums behind the GPT bars.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { codexEvents, discoverCodexRollouts, parseCodexFileFast } from '../../electron/usageWorker';
import { codexRateLimitBars, codexWindowTokens, parseRateLimitsResponse } from '../../shared/codex';
import { DEFAULT_SETTINGS } from '../../shared/pricing';
import { tempDir } from '../helpers/tmp';

const SID = '01a27f2e-00e2-7742-97b9-cc49bac5f872';
const FILE = `rollout-2026-12-16T14-07-31-${SID}.jsonl`;

const usage = (i: number, c: number, o: number, r = 0) => ({
  input_tokens: i,
  cached_input_tokens: c,
  cache_write_input_tokens: 0,
  output_tokens: o,
  reasoning_output_tokens: r,
  total_tokens: i + o,
});

const tokenCount = (ts: string, last: ReturnType<typeof usage> | null, total: ReturnType<typeof usage> | null) =>
  JSON.stringify({
    timestamp: ts,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: last ? { total_token_usage: total, last_token_usage: last, model_context_window: 258400 } : null,
      rate_limits: { primary: { window_minutes: 300, resets_at: 1797441129 }, secondary: { window_minutes: 10080, resets_at: 1798027929 } },
    },
  });

const turnContext = (model: string) => JSON.stringify({ timestamp: '2026-12-16T14:07:33.000Z', type: 'turn_context', payload: { cwd: 'C:\\x', model } });

test('Codex rollout: one record per token_count, cached input split out, model from turn_context', async () => {
  const dir = tempDir('cx1');
  const f = path.join(dir, FILE);
  fs.writeFileSync(
    f,
    [
      JSON.stringify({ type: 'session_meta', payload: { id: SID } }),
      turnContext('gpt-5.6-luna'),
      tokenCount('2026-12-16T14:07:35.334Z', usage(13932, 9088, 67, 26), usage(13932, 9088, 67, 26)),
      tokenCount('2026-12-16T14:07:39.429Z', usage(14547, 13929, 41, 10), usage(28479, 23017, 108, 36)),
      '',
    ].join('\n')
  );
  const st = fs.statSync(f);
  const e = await parseCodexFileFast(f, st.mtimeMs, st.size);
  assert.equal(e.provider, 'codex');
  assert.equal(e.records.length, 2);
  const [a, b] = e.records;
  assert.equal(a.mid, `codex:${SID}:13999`);
  assert.equal(a.sid, SID);
  assert.equal(a.model, 'gpt-5.6-luna');
  assert.equal(a.ts, Date.parse('2026-12-16T14:07:35.334Z'));
  // Codex counts cached input inside input_tokens: input 13932 = 4844 uncached + 9088 cached; output 67 holds the reasoning
  assert.deepEqual([a.inTok, a.crTok, a.cwTok, a.outTok], [4844, 9088, 0, 67]);
  // same sum Claude/Gemini records use (input + output + cache read + cache write) = Codex total_tokens
  assert.equal(a.inTok + a.outTok + a.crTok + a.cwTok, 13999);
  assert.equal(b.inTok + b.outTok + b.crTok + b.cwTok, 14588);
});

test('Codex rollout: null info, empty usage, junk lines and a missing total are handled', async () => {
  const dir = tempDir('cx2');
  const f = path.join(dir, FILE);
  const noTotal = JSON.stringify({ timestamp: '2026-12-16T15:00:00.000Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: usage(10, 0, 5) } } });
  fs.writeFileSync(
    f,
    [
      tokenCount('2026-12-16T14:00:00.000Z', null, null),
      tokenCount('2026-12-16T14:01:00.000Z', usage(0, 0, 0), usage(0, 0, 0)),
      '{not json "token_count"',
      JSON.stringify({ type: 'response_item', payload: { type: 'message', text: 'a "token_count" mention' } }),
      noTotal,
      '',
    ].join('\n')
  );
  const st = fs.statSync(f);
  const e = await parseCodexFileFast(f, st.mtimeMs, st.size);
  assert.equal(e.records.length, 1);
  assert.equal(e.records[0].inTok + e.records[0].outTok, 15);
  assert.equal(e.records[0].model, 'gpt-codex', 'no turn_context yet: the generic GPT price entry applies');
});

test('Codex rollout: a repeated token_count with identical totals counts once', async () => {
  const dir = tempDir('cx3');
  const f = path.join(dir, FILE);
  const one = tokenCount('2026-12-16T14:07:35.334Z', usage(100, 40, 10), usage(100, 40, 10));
  const dup = tokenCount('2026-12-16T14:07:36.000Z', usage(100, 40, 10), usage(100, 40, 10));
  const two = tokenCount('2026-12-16T14:08:00.000Z', usage(150, 100, 20), usage(250, 140, 30));
  fs.writeFileSync(f, [one, dup, two, ''].join('\n'));
  const st = fs.statSync(f);
  const e = await parseCodexFileFast(f, st.mtimeMs, st.size);
  assert.deepEqual(e.records.map((r) => r.mid), [`codex:${SID}:110`, `codex:${SID}:280`]);
  assert.equal(e.records[0].ts, Date.parse('2026-12-16T14:07:35.334Z'), 'the first event wins');
});

test('Codex rollout: an appended file resumes from the last byte, keeps the model, skips repeats', async () => {
  const dir = tempDir('cx4');
  const f = path.join(dir, FILE);
  const t1 = tokenCount('2026-12-16T14:00:00.000Z', usage(100, 0, 10), usage(100, 0, 10));
  fs.writeFileSync(f, [turnContext('gpt-5.6-luna'), t1, ''].join('\n'));
  let st = fs.statSync(f);
  const first = await parseCodexFileFast(f, st.mtimeMs, st.size);
  assert.equal(first.records.length, 1);
  assert.equal(first.parsedBytes, st.size);

  const t2 = tokenCount('2026-12-16T14:05:00.000Z', usage(120, 100, 8), usage(220, 100, 18));
  // a half-written last line is not consumed
  fs.appendFileSync(f, `${t1}\n${t2}\n${t2.slice(0, 40)}`);
  st = fs.statSync(f);
  const resumed = await parseCodexFileFast(f, st.mtimeMs, st.size, first);
  assert.deepEqual(resumed.records.map((r) => r.mid), [`codex:${SID}:110`, `codex:${SID}:238`]);
  assert.equal(resumed.records[1].model, 'gpt-5.6-luna', 'model carried over from the earlier turn_context');
  assert.ok(resumed.parsedBytes! < st.size);

  // the full re-read gives the same records
  const full = await parseCodexFileFast(f, st.mtimeMs, st.size);
  assert.deepEqual(resumed.records, full.records);
});

test('Codex rollout discovery: only rollout-*.jsonl under sessions, only files from the last 35 days', () => {
  const root = tempDir('cx5');
  const day = path.join(root, 'sessions', '2026', '12', '16');
  fs.mkdirSync(day, { recursive: true });
  const fresh = path.join(day, FILE);
  const old = path.join(day, `rollout-old-${SID}.jsonl`);
  const other = path.join(day, 'notes.jsonl');
  const body = 'x'.repeat(100);
  for (const p of [fresh, old, other]) fs.writeFileSync(p, body);
  const now = Date.now();
  const oldT = new Date(now - 40 * 24 * 60 * 60 * 1000);
  fs.utimesSync(old, oldT, oldT);
  fs.writeFileSync(path.join(root, 'auth.json'), '{}');
  const found = discoverCodexRollouts(path.join(root, 'sessions'), now);
  assert.deepEqual(found.map((x) => x.filePath), [fresh]);
  assert.deepEqual(discoverCodexRollouts(path.join(root, 'nope'), now), []);
});

test('GPT window sums: [resetAt - window, now], and the bars carry the window length', () => {
  const now = 1797430000000;
  const limits = parseRateLimitsResponse(
    { rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1797441129 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1798027929 } } },
    now
  )!;
  const [five, weekly] = codexRateLimitBars(limits, now);
  assert.equal(five.windowMins, 300);
  assert.equal(weekly.windowMins, 10080);
  const fiveStart = 1797441129000 - 300 * 60_000;
  assert.equal(1798027929000 - 10080 * 60_000, fiveStart, 'fixture: both windows started together');
  const events: [number, number][] = [
    [fiveStart - 1, 1_000_000], // before the 5-hour window
    [fiveStart, 100],
    [now - 1000, 200],
    [now + 5000, 7777], // the future is never counted
  ];
  assert.equal(codexWindowTokens(events, 300, five.resetAt, now), 300);
  assert.equal(codexWindowTokens(events, 10080, weekly.resetAt, now), 300);
  assert.equal(codexWindowTokens(events, 300, undefined, now), 0, 'no known reset: the window is unknown');
  assert.equal(codexWindowTokens(events, 300, now - 1, now), 0, 'a reset in the past: stale reading');
  assert.equal(codexWindowTokens(events, undefined, five.resetAt, now), 0);
  assert.equal(codexWindowTokens(null, 300, five.resetAt, now), 0);
  // a week-long window picks up older turns the 5-hour one does not
  const wk = codexWindowTokens([[now - 3 * 86_400_000, 500], [now - 1000, 200]], 10080, now + 3 * 86_400_000, now);
  assert.equal(wk, 700);
});

test('codexEvents keeps Codex records of the last 8 days, oldest first, as [ts, tokens]', () => {
  const now = Date.UTC(2026, 11, 16);
  const rec = (provider: 'codex' | 'claude', ageH: number, o: number) => ({
    provider, timestamp: now - ageH * 3_600_000, inputTokens: 1, outputTokens: o, cacheReadTokens: 2, cacheWriteTokens: 3,
  });
  const out = codexEvents([rec('codex', 1, 10), rec('claude', 1, 99), rec('codex', 24 * 9, 5), rec('codex', 30, 20)], now);
  assert.deepEqual(out, [
    [now - 30 * 3_600_000, 26],
    [now - 1 * 3_600_000, 16],
  ]);
});

test('worker end to end: GPT tokens reach the dashboard totals, providers and the event list', async () => {
  const root = tempDir('cx6');
  const codexHome = path.join(root, 'codex');
  const day = path.join(codexHome, 'sessions', '2026', '12', '16');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"secret":"never read"}');
  const ts = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
  fs.writeFileSync(
    path.join(day, FILE),
    [turnContext('gpt-5.6-luna'), tokenCount(ts(30), usage(1000, 600, 100), usage(1000, 600, 100)), tokenCount(ts(20), usage(2000, 1500, 50), usage(3000, 2100, 150)), ''].join('\n')
  );
  process.env.CODEX_HOME = codexHome;
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');

  const built = path.join(root, 'usageWorker.cjs');
  const repo = path.resolve(__dirname, '..', '..');
  execFileSync(
    process.execPath,
    [
      '-e',
      "require('esbuild').buildSync({ entryPoints: [process.argv[1]], bundle: true, platform: 'node', format: 'cjs', outfile: process.argv[2], logLevel: 'silent' })",
      path.join(repo, 'electron', 'usageWorker.ts'),
      built,
    ],
    { cwd: repo }
  );
  const worker = new Worker(built);
  try {
    const res: any = await new Promise((resolve) => {
      worker.on('message', (m) => resolve(m));
      worker.postMessage({
        type: 'run',
        id: 1,
        payload: {
          cachePath: path.join(root, 'usage-cache.json'),
          req: { timeframe: '7d', providerFilter: 'all', projectFilter: 'all' },
          pricing: DEFAULT_SETTINGS.pricing,
          budgets: DEFAULT_SETTINGS.budgets,
          liveLedger: [
            // Chud Code's own GPT turn, also in the rollout: must not be counted twice
            { id: 'l1', timestamp: Date.now() - 20 * 60_000, provider: 'codex', model: 'gpt-5.6-luna', sessionKey: 'codex:s', projectKey: 'p', projectName: 'P', inputTokens: 500, outputTokens: 50, cacheReadTokens: 1500, cacheWriteTokens: 0 },
          ],
        },
      });
    });
    assert.equal(res.ok, true, res.error);
    const data = res.data;
    // 1100 + 2050 = total_tokens of the two turns
    assert.equal(data.totals.processedTokens, 3150);
    const prov = data.providers.find((p: any) => p.provider === 'codex');
    assert.equal(prov.tokens, 3150);
    assert.equal(prov.sessions, 1);
    assert.ok(prov.costUsd > 0, 'API-equivalent estimate from the existing GPT price entry');
    assert.deepEqual(data.codexTokenEvents.map((e: number[]) => e[1]), [1100, 2050]);
    assert.ok(data.series.reduce((s: number, b: any) => s + b.byProviderTokens.codex, 0) === 3150);
    assert.ok(!fs.readFileSync(path.join(root, 'usage-cache.json'), 'utf8').includes('never read'));
  } finally {
    await worker.terminate();
  }
});
