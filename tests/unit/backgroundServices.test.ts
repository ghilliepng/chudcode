// Background-service hardening: usage worker lifecycle, usage cache keeps entries on read errors,
// git untracked-file counting, subagent tail offsets, Claude usage request sharing.
import { describe, test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageAnalyticsService } from '../../electron/usageAnalytics';
import { LocalStore } from '../../electron/store';
import { parseAntigravityFileFast, parseClaudeFileFast } from '../../electron/usageWorker';
import { mapLimit, snapshotGitNumstat, statUntracked } from '../../electron/gitService';
import { readAppendedLines, snapshotLineStartOffset } from '../../electron/subagentTailer';
import * as usage from '../../src/services/claudeUsage';
import { makeRepo, tempDir } from '../helpers/tmp';

process.env.CLAUDE_OAUTH_ACCESS_TOKEN = 'test-token-not-real';

describe('usage worker lifecycle', () => {
  const workerFile = path.join(__dirname, 'usageWorker.cjs');
  const req = (timeframe: string) => ({ timeframe, providerFilter: 'all', projectFilter: 'all' }) as never;
  const svc = () => {
    const s = new UsageAnalyticsService(new LocalStore(tempDir('uw')));
    return s as unknown as {
      runInWorkerNow: (r: never) => Promise<unknown>;
      runInWorker: (r: never) => Promise<unknown>;
      workerTimeoutMs: number;
    };
  };
  const errors: unknown[][] = [];
  const realError = console.error;
  before(() => {
    console.error = (...a: unknown[]) => void errors.push(a);
  });
  beforeEach(() => {
    errors.length = 0;
  });

  test('a worker that exits without a message rejects', async () => {
    fs.writeFileSync(workerFile, 'process.exit(0);');
    await assert.rejects(svc().runInWorkerNow(req('7d')), /exited unexpectedly/);
    assert.ok(errors.length > 0, 'failure is logged');
  });

  test('a worker that answers resolves', async () => {
    fs.writeFileSync(
      workerFile,
      "require('node:worker_threads').parentPort.postMessage({ ok: true, data: { fine: true } });"
    );
    assert.deepEqual(await svc().runInWorkerNow(req('7d')), { fine: true });
  });

  test('the watchdog terminates a hung worker, and the queue keeps moving', async () => {
    fs.writeFileSync(workerFile, 'setInterval(() => {}, 1000);');
    const s = svc();
    s.workerTimeoutMs = 300;
    const first = s.runInWorker(req('7d'));
    const firstOutcome = first.then(
      () => 'ok',
      (e: Error) => e.message
    );
    const second = s.runInWorker(req('30d'));
    const secondOutcome = second.then(
      () => 'ok',
      (e: Error) => e.message
    );
    assert.match(await firstOutcome, /timed out/);
    assert.match(await secondOutcome, /timed out/);
    fs.writeFileSync(workerFile, "require('node:worker_threads').parentPort.postMessage({ ok: true, data: 1 });");
    assert.equal(await s.runInWorker(req('90d')), 1);
    console.error = realError;
  });
});

describe('usage cache entries survive read errors', () => {
  test('a Claude transcript that cannot be read keeps the previous entry', async () => {
    const prev = {
      mtimeMs: 1, size: 100, parsedBytes: 100, lineCount: 3, provider: 'claude' as const,
      projectKey: 'p', projectName: 'p',
      records: [{ mid: 'm1', ts: 1, model: 'claude-haiku-5-5', sid: 's', inTok: 1, outTok: 2, crTok: 0, cwTok: 0 }],
    };
    const missing = path.join(tempDir('rd'), 'gone.jsonl');
    assert.equal(await parseClaudeFileFast(missing, 'dir', 2, 500, prev), prev);
    assert.equal(await parseClaudeFileFast(missing, 'dir', 2, 50, prev), prev, 'also when it shrank (non-resumable)');
    const agyPrev = { ...prev, provider: 'antigravity' as const };
    assert.equal(await parseAntigravityFileFast(missing, 'c', 2, 500, agyPrev), agyPrev);
  });
});

describe('git untracked-file counting', () => {
  test('mapLimit keeps order and bounds concurrency', async () => {
    let live = 0;
    let max = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3, async (n) => {
      live++;
      max = Math.max(max, live);
      await new Promise((r) => setTimeout(r, 5));
      live--;
      return n * 2;
    });
    assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);
    assert.ok(max <= 3);
  });

  test('snapshot counts lines of untracked files and is stable across calls (cache)', async () => {
    const repo = makeRepo('untr');
    fs.writeFileSync(path.join(repo, 'new.txt'), 'a\nb\r\nc');
    fs.writeFileSync(path.join(repo, 'big.bin'), Buffer.alloc(600 * 1024, 65));
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\nworld\n'); // tracked, modified
    const one = await snapshotGitNumstat(repo);
    const two = await snapshotGitNumstat(repo);
    assert.ok(one && two);
    assert.equal(one.get('new.txt')!.added, 3);
    assert.equal(one.get('big.bin')!.added, 0, 'over 512 KB is not counted');
    assert.equal(one.get('a.txt')!.added, 1);
    assert.deepEqual([...one.entries()], [...two.entries()]);
    // changed content (different size) is recounted, not served from cache
    fs.writeFileSync(path.join(repo, 'new.txt'), 'a\nb\nc\nd\ne\n');
    assert.equal((await snapshotGitNumstat(repo))!.get('new.txt')!.added, 6);
    assert.equal(await statUntracked(path.join(repo, 'missing')), null);
  });
});

describe('subagent tail offsets', () => {
  test('only appended complete lines are returned; a half-written line waits', () => {
    const f = path.join(tempDir('tail'), 't.jsonl');
    fs.writeFileSync(f, 'l1\nl2\n');
    let r = readAppendedLines(f, 0)!;
    assert.deepEqual(r.lines, ['l1', 'l2']);
    assert.equal(r.nextOffset, 6);
    fs.appendFileSync(f, 'l3\r\npart');
    r = readAppendedLines(f, r.nextOffset)!;
    assert.deepEqual(r.lines, ['l3']);
    assert.equal(r.partial, 'part');
    fs.appendFileSync(f, 'ial\n');
    r = readAppendedLines(f, r.nextOffset)!;
    assert.deepEqual(r.lines, ['partial']);
    assert.deepEqual(readAppendedLines(f, r.nextOffset)!.lines, []);
  });

  test('a truncated file restarts from 0, and big files are read in slices', () => {
    const f = path.join(tempDir('tail'), 't.jsonl');
    fs.writeFileSync(f, 'aaaa\nbbbb\ncccc\n');
    const a = readAppendedLines(f, 0, 7)!; // only "aaaa\nbb" fits
    assert.deepEqual(a.lines, ['aaaa']);
    assert.equal(a.nextOffset, 5);
    const b = readAppendedLines(f, a.nextOffset, 100)!;
    assert.deepEqual(b.lines, ['bbbb', 'cccc']);
    fs.writeFileSync(f, 'x\n');
    assert.deepEqual(readAppendedLines(f, b.nextOffset)!.lines, ['x']);
    assert.equal(readAppendedLines(path.join(path.dirname(f), 'nope'), 0), null);
  });

  test('snapshot offset points at the line (pieces - 4), like the old whole-file count', () => {
    const f = path.join(tempDir('tail'), 't.jsonl');
    const text = 'a\nbb\nccc\ndddd\neeeee\n';
    fs.writeFileSync(f, text);
    const pieces = text.split('\n'); // 6 pieces, last empty
    const idx = Math.max(0, pieces.length - 4);
    const expected = pieces.slice(0, idx).join('\n').length + (idx > 0 ? 1 : 0);
    assert.equal(snapshotLineStartOffset(f), expected);
    fs.writeFileSync(f, 'a\nb');
    assert.equal(snapshotLineStartOffset(f), 0);
  });
});

describe('claude usage sharing', () => {
  const realNow = Date.now;
  let clock = Date.now();
  let calls = 0;
  let respond: () => Promise<Response>;
  before(() => {
    Date.now = () => clock;
    globalThis.fetch = (async () => {
      calls++;
      return respond();
    }) as typeof fetch;
  });
  beforeEach(() => {
    usage.resetClaudeUsageCache();
    usage.setLiveClaudeUsageProvider(null);
    clock += 120_000;
    calls = 0;
    // keep the CLI's local usage snapshot out of the way
    process.env.USERPROFILE = tempDir('home');
    process.env.HOME = process.env.USERPROFILE;
  });

  const ok = () => Response.json({ five_hour: { utilization: 1 }, seven_day: { utilization: 2 } });

  test('concurrent callers share one request', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    respond = async () => {
      await gate;
      return ok();
    };
    const a = usage.getClaudeUsage();
    const b = usage.getClaudeUsage();
    release();
    const [x, y] = await Promise.all([a, b]);
    assert.equal(x, y);
    assert.equal(calls, 1);
  });

  test('an error is cached for 60 s (last good snapshot returned meanwhile), then retried', async () => {
    respond = async () => ok();
    const good = await usage.getClaudeUsage();
    clock += 20_000; // past the 15 s success cache
    respond = async () => new Response('nope', { status: 500 });
    // the failing fetch rejects; afterwards calls are answered from the last good snapshot
    await usage.getClaudeUsage().then(
      () => undefined,
      () => undefined
    );
    const callsAfterFailure = calls;
    clock += 5_000;
    assert.equal(await usage.getClaudeUsage(), good);
    assert.equal(calls, callsAfterFailure, 'no new request during the error window');
    clock += 61_000;
    respond = async () => ok();
    const fresh = await usage.getClaudeUsage();
    assert.ok(calls > callsAfterFailure);
    assert.equal(fresh.ok, true);
    Date.now = realNow;
  });

  test('with no good snapshot the cached error is rethrown without new requests', async () => {
    respond = async () => new Response('nope', { status: 500 });
    await assert.rejects(usage.getClaudeUsage());
    const n = calls;
    await assert.rejects(usage.getClaudeUsage());
    assert.equal(calls, n);
  });
});
