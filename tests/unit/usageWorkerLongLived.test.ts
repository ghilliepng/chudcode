// The usage worker is long-lived: Claude turns run in Chud Code are counted once (JSONL only, not also the
// live ledger), the cache stays in memory between runs, and it is written at most every few minutes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { execFileSync } from 'node:child_process';
import { selectLiveLedger } from '../../electron/usageWorker';
import { DEFAULT_SETTINGS } from '../../shared/pricing';
import { tempDir } from '../helpers/tmp';

test('selectLiveLedger drops Claude and GPT entries (their transcripts are scanned) and keeps the others', () => {
  const out = selectLiveLedger([
    { id: '1', provider: 'claude' },
    { id: '2', provider: 'antigravity' },
    { id: '3', provider: 'ollama' },
    { id: '4', provider: 'codex' },
  ]);
  assert.deepEqual(out.map((e) => e.id), ['2', '3']);
});

const line = (i: number, out: number) =>
  JSON.stringify({
    type: 'assistant',
    cwd: String.raw`C:\Users\me\proj`,
    sessionId: 'sess1',
    timestamp: new Date(Date.now() - (10 - i) * 60_000).toISOString(),
    message: { id: `msg_${i}`, model: 'claude-haiku-5-5', usage: { input_tokens: 100, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  });

test('worker: no double count, cache in memory, written at most every few minutes', async () => {
  const root = tempDir('uwl');
  const cfg = path.join(root, 'claude');
  const proj = path.join(cfg, 'projects', 'C--Users-me-proj');
  fs.mkdirSync(proj, { recursive: true });
  const transcript = path.join(proj, 'sess1.jsonl');
  fs.writeFileSync(transcript, `${line(1, 1000)}\n${line(2, 1000)}\n`);
  const cachePath = path.join(root, 'usage-cache.json');
  process.env.CLAUDE_CONFIG_DIR = cfg;
  process.env.CODEX_HOME = path.join(root, 'codex'); // not the real ~/.codex

  const built = path.join(root, 'usageWorker.cjs');
  // esbuild's API can't live inside this bundled test, so bundle the worker in a child node process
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
  let nextId = 1;
  const call = (msg: Record<string, unknown>, want: (m: any) => boolean): Promise<any> =>
    new Promise((resolve) => {
      const on = (m: any) => {
        if (want(m)) {
          worker.off('message', on);
          resolve(m);
        }
      };
      worker.on('message', on);
      worker.postMessage(msg);
    });
  const weeklyReset = Date.now() + 2 * 86_400_000;
  const run = async () => {
    const id = nextId++;
    const res = await call(
      {
        type: 'run',
        id,
        payload: {
          cachePath,
          req: { timeframe: '7d', providerFilter: 'all', projectFilter: 'all' },
          pricing: DEFAULT_SETTINGS.pricing,
          budgets: DEFAULT_SETTINGS.budgets,
          claudeWeeklyResetAt: weeklyReset,
          // the same two turns, as the live ledger recorded them
          liveLedger: [1, 2].map((i) => ({
            id: `l${i}`, timestamp: Date.now() - 5 * 60_000, provider: 'claude', model: 'claude-haiku-5-5',
            sessionKey: 'claude:sess1', projectKey: 'unassigned', projectName: 'Workspace',
            inputTokens: 100, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0,
          })),
        },
      },
      (m) => m.id === id
    );
    assert.equal(res.ok, true, res.error);
    return res.data as {
      totals: { processedTokens: number };
      limits: { id: string; provider: string; estimated?: boolean; resetAt?: number }[];
    };
  };

  try {
    const first = await run();
    assert.equal(first.totals.processedTokens, 2 * 1100, 'two turns counted once, not four');
    assert.deepEqual(
      first.limits.filter((b) => b.provider === 'claude').map((b) => [b.id, b.estimated]),
      [['claude:session', true], ['claude:main', true]],
      'no reading from Claude: marked as an estimate'
    );
    assert.equal(first.limits.find((b) => b.id === 'claude:main')?.resetAt, weeklyReset, "Claude's own weekly reset is used");
    const savedAt = fs.statSync(cachePath).mtimeMs;
    const savedText = fs.readFileSync(cachePath, 'utf8');
    assert.ok(savedText.includes('msg_2'));

    // the transcript grows; the second run picks it up from memory and does NOT rewrite the cache yet
    fs.appendFileSync(transcript, `${line(3, 1000)}\n`);
    const second = await run();
    assert.equal(second.totals.processedTokens, 3 * 1100);
    assert.equal(fs.statSync(cachePath).mtimeMs, savedAt);
    assert.ok(!fs.readFileSync(cachePath, 'utf8').includes('msg_3'), 'write is rate-limited');

    // a flush (idle stop / quit) writes it
    await call({ type: 'flush' }, (m) => m.type === 'flushed');
    assert.ok(fs.readFileSync(cachePath, 'utf8').includes('msg_3'));
  } finally {
    await worker.terminate();
  }
});
