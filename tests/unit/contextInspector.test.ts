// /context runs: one child at a time, newer non-forced requests replace a queued one, forced requests
// go first, and the retry only happens after a quick non-zero exit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContextRunQueue, runContextWithRetry, type ContextRunResult } from '../../electron/contextInspector';

const tick = () => new Promise<void>((r) => setImmediate(r));

function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}

test('only one job runs at a time', async () => {
  const q = new ContextRunQueue();
  let running = 0;
  let maxRunning = 0;
  const job = (name: string) => async () => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await tick();
    await tick();
    running--;
    return name;
  };
  const g = gate();
  const first = q.enqueue(async () => {
    await g.p;
    return job('a')();
  }, false);
  const second = q.enqueue(job('b'), true);
  const third = q.enqueue(job('c'), true);
  g.open();
  assert.deepEqual(await Promise.all([first, second, third]), ['a', 'b', 'c']);
  assert.equal(maxRunning, 1);
});

test('a newer non-forced request replaces a queued non-forced one; forced jumps ahead', async () => {
  const q = new ContextRunQueue();
  const order: string[] = [];
  const g = gate();
  const running = q.enqueue(async () => {
    await g.p;
    order.push('running');
  }, false);
  const old = q.enqueue(async () => void order.push('old'), false);
  const oldOutcome = old.then(
    () => 'ran',
    (e: Error) => e.message
  );
  const newer = q.enqueue(async () => void order.push('newer'), false);
  const forced = q.enqueue(async () => void order.push('forced'), true);
  g.open();
  await Promise.all([running, newer, forced]);
  assert.equal(await oldOutcome, 'superseded');
  assert.deepEqual(order, ['running', 'forced', 'newer']);
});

test('dispose rejects queued jobs and refuses new ones', async () => {
  const q = new ContextRunQueue();
  const g = gate();
  const running = q.enqueue(() => g.p, false);
  const queued = q.enqueue(async () => 1, false);
  const queuedOutcome = queued.catch((e: Error) => e.message);
  q.dispose();
  assert.equal(await queuedOutcome, 'disposed');
  await assert.rejects(q.enqueue(async () => 2, true), /disposed/);
  g.open();
  await running;
});

test('retry happens only after a quick non-zero exit, and only with a resume id', async () => {
  const calls: string[][] = [];
  const mk = (results: ContextRunResult[]) => async (args: string[]) => {
    calls.push(args);
    return results.shift()!;
  };
  const args = ['-p', '/context', '--no-session-persistence', '--resume', 'abc'];

  // quick failure -> retry
  assert.equal(
    await runContextWithRetry(mk([{ text: null, failedFast: true }, { text: 'ok', failedFast: false }]), args, 'abc'),
    'ok'
  );
  assert.equal(calls.length, 2);
  assert.ok(!calls[1].includes('--no-session-persistence'));
  assert.deepEqual(calls[1].slice(-2), ['--resume', 'abc']);

  // timeout / size cap / empty output -> no retry
  calls.length = 0;
  assert.equal(await runContextWithRetry(mk([{ text: null, failedFast: false }]), args, 'abc'), null);
  assert.equal(calls.length, 1);

  // quick failure but no resume id -> no retry
  calls.length = 0;
  assert.equal(await runContextWithRetry(mk([{ text: null, failedFast: true }]), ['-p', '/context'], undefined), null);
  assert.equal(calls.length, 1);

  // success -> single run
  calls.length = 0;
  assert.equal(await runContextWithRetry(mk([{ text: 'fine', failedFast: false }]), args, 'abc'), 'fine');
  assert.equal(calls.length, 1);
});

test('an impossible stored context figure is not shown as 100% used', async () => {
  const { buildLocalContextEstimate } = await import('../../electron/contextInspector');
  const session = { id: 's', provider: 'claude', messages: [], contextWindowTokens: 1_000_000, lastContextTokens: 3_243_882, totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } } as never;
  const b = buildLocalContextEstimate(session, undefined);
  assert.ok(b.usedTokens < 1_000_000, `usedTokens ${b.usedTokens}`);
});

// ---- cache key / turn marker (no respawn per send or status flip) ----
import { contextCacheKey } from '../../electron/contextInspector';
import type { Session } from '../../shared/types';

function sess(messages: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): Session {
  return { id: 's1', cliSessionId: 'c1', model: 'm', status: 'idle', messages, ...extra } as unknown as Session;
}

test('cache key ignores message count and status, changes when a turn completes', () => {
  const done = [
    { id: 'u1', role: 'user' },
    { id: 'a1', role: 'assistant', completedAt: 100 },
  ];
  const base = contextCacheKey(sess(done), '/p');
  // a new user message + a streaming assistant message (not completed) + running status: same key
  const mid = contextCacheKey(
    sess([...done, { id: 'u2', role: 'user' }, { id: 'a2', role: 'assistant' }], { status: 'running' }),
    '/p'
  );
  assert.equal(mid, base);
  // the turn completes: key changes once
  const after = contextCacheKey(
    sess([...done, { id: 'u2', role: 'user' }, { id: 'a2', role: 'assistant', completedAt: 200 }]),
    '/p'
  );
  assert.notEqual(after, base);
  // a different cwd / model is a different key
  assert.notEqual(contextCacheKey(sess(done), '/other'), base);
});

test('an unloaded session keys on its stored message count', () => {
  const a = contextCacheKey(sess([], { messageCount: 4 }), '/p');
  const b = contextCacheKey(sess([], { messageCount: 6 }), '/p');
  assert.notEqual(a, b);
});
