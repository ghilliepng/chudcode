// The main process's 'session-updated' batching before IPC (per-session timers and windows).
import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionCoalescer,
  isSessionWatched,
  prepareRendererSessionEvent,
  sessionUpdateIntervalMs,
} from '../../electron/sessionCoalescer';
import type { Session, StreamEventPayload } from '../../shared/types';

beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
afterEach(() => mock.timers.reset());

const update = (id: string, title: string): StreamEventPayload => ({
  type: 'session-updated',
  session: { id, title } as Session,
});
const finished: StreamEventPayload = { type: 'run-finished', sessionId: 'a' };

function setup() {
  const sent: StreamEventPayload[] = [];
  const c = createSessionCoalescer((e) => sent.push(e), 50);
  return { c, sent, titles: () => sent.map((e) => e.session?.title ?? e.type) };
}

test('many updates in 50 ms send one message per session, latest state wins', () => {
  const { c, sent, titles } = setup();
  for (let i = 0; i < 100; i++) c.push(update('a', `a${i}`));
  c.push(update('b', 'b0'));
  assert.equal(sent.length, 0);
  assert.equal(c.pendingCount(), 2);
  mock.timers.tick(49);
  assert.equal(sent.length, 0);
  mock.timers.tick(1);
  assert.deepEqual(titles(), ['a99', 'b0']);
  assert.equal(c.pendingCount(), 0);
});

test('a steady stream flushes every 50 ms (throttle, not debounce)', () => {
  const { c, sent } = setup();
  for (let i = 0; i < 20; i++) {
    c.push(update('a', `a${i}`));
    mock.timers.tick(10);
  }
  assert.equal(sent.length, 4);
});

test('any other event flushes queued updates first, then goes out at once', () => {
  const { c, titles, sent } = setup();
  c.push(update('a', 'final text'));
  c.push(finished);
  assert.deepEqual(titles(), ['final text', 'run-finished']);
  mock.timers.tick(100);
  assert.equal(sent.length, 2, 'the cancelled timer sends nothing more');
});

test('after an early flush the next update gets a fresh 50 ms window', () => {
  const { c, sent } = setup();
  c.push(update('a', '1'));
  mock.timers.tick(40);
  c.push(finished);
  c.push(update('a', '2'));
  mock.timers.tick(10);
  assert.equal(sent.length, 2, 'the old timer must not flush the new update early');
  mock.timers.tick(40);
  assert.equal(sent.length, 3);
});

test('a session-updated event without a session passes straight through', () => {
  const { c, sent } = setup();
  c.push({ type: 'session-updated' });
  assert.equal(sent.length, 1);
});

test('each session has its own timer and delay (a slow session does not hold back a fast one)', () => {
  const sent: StreamEventPayload[] = [];
  const c = createSessionCoalescer((e) => sent.push(e), (ev) => (ev.session?.id === 'big' ? 300 : 50));
  c.push(update('big', 'b0'));
  c.push(update('a', 'a0'));
  mock.timers.tick(50);
  assert.deepEqual(sent.map((e) => e.session?.title), ['a0'], 'the small session went out on its own schedule');
  c.push(update('a', 'a1'));
  mock.timers.tick(50);
  assert.deepEqual(sent.map((e) => e.session?.title), ['a0', 'a1']);
  mock.timers.tick(200);
  assert.deepEqual(sent.map((e) => e.session?.title), ['a0', 'a1', 'b0']);
});

test("an event about one session flushes only that session's pending update", () => {
  const { c, titles } = setup();
  c.push(update('a', 'a-final'));
  c.push(update('b', 'b-partial'));
  c.push(finished); // run-finished for 'a'
  assert.deepEqual(titles(), ['a-final', 'run-finished']);
  assert.equal(c.pendingCount(), 1, "b's update keeps waiting for its own window");
  mock.timers.tick(50);
  assert.deepEqual(titles(), ['a-final', 'run-finished', 'b-partial']);
});

test('events without a session flush nothing', () => {
  const { c, titles } = setup();
  c.push(update('a', 'a0'));
  c.push({ type: 'usage-updated' });
  c.push({ type: 'ledger-added', entry: { id: 'l' } as never });
  assert.deepEqual(titles(), ['usage-updated', 'ledger-added']);
  assert.equal(c.pendingCount(), 1);
});

test('a confirmation for a session goes out after that session\'s latest state', () => {
  const { c, titles } = setup();
  c.push(update('a', 'tool shown'));
  c.push({ type: 'confirmation-requested', confirmation: { id: 'c1', sessionId: 'a' } as never });
  assert.deepEqual(titles(), ['tool shown', 'confirmation-requested']);
});

test('flush() still sends everything pending', () => {
  const { c, titles } = setup();
  c.push(update('a', 'a0'));
  c.push(update('b', 'b0'));
  c.flush();
  assert.deepEqual(titles(), ['a0', 'b0']);
  mock.timers.tick(100);
  assert.equal(titles().length, 2);
});

test('update interval grows with session size (messages + tool calls)', () => {
  const sess = (msgs: number, toolsEach: number) =>
    ({ id: 's', messages: Array.from({ length: msgs }, () => ({ tools: Array.from({ length: toolsEach }) })) }) as unknown as Session;
  assert.equal(sessionUpdateIntervalMs(undefined), 50);
  assert.equal(sessionUpdateIntervalMs(sess(100, 0)), 50);
  assert.equal(sessionUpdateIntervalMs(sess(100, 6)), 150, '100 messages with 600 tool calls is big');
  assert.equal(sessionUpdateIntervalMs(sess(700, 4)), 300, 'the 700-message / 2,700-tool session');
});

test('while throttled (window hidden) updates wait 1.5 s; un-throttling flushes at once', () => {
  const { c, sent, titles } = setup();
  c.setThrottled(true);
  for (let i = 0; i < 20; i++) {
    c.push(update('a', `a${i}`));
    mock.timers.tick(50);
  }
  assert.equal(sent.length, 0, 'no frames in the first second');
  mock.timers.tick(600); // 1000 + 600 > 1500
  assert.deepEqual(titles(), ['a19']);
  c.push(update('a', 'late'));
  mock.timers.tick(100);
  assert.equal(sent.length, 1);
  c.setThrottled(false); // window restored: send what is waiting now
  assert.deepEqual(titles(), ['a19', 'late']);
  c.push(update('a', 'after'));
  mock.timers.tick(50);
  assert.equal(titles().at(-1), 'after', 'back to the normal 50 ms window');
});

test('isSessionWatched matches watched roots and nested descendant subagents', () => {
  const byId = new Map<string, Session>([
    ['root', { id: 'root' } as Session],
    ['child', { id: 'child', parentId: 'root' } as Session],
    ['grand', { id: 'grand', parentId: 'child' } as Session],
    ['other', { id: 'other' } as Session],
    ['cycleA', { id: 'cycleA', parentId: 'cycleB' } as Session],
    ['cycleB', { id: 'cycleB', parentId: 'cycleA' } as Session],
  ]);
  const lookup = (id: string) => byId.get(id);
  const roots = new Set(['root']);
  assert.equal(isSessionWatched(byId.get('root'), roots, lookup), true);
  assert.equal(isSessionWatched(byId.get('child'), roots, lookup), true);
  assert.equal(isSessionWatched(byId.get('grand'), roots, lookup), true);
  assert.equal(isSessionWatched(byId.get('other'), roots, lookup), false);
  assert.equal(isSessionWatched(byId.get('cycleA'), roots, lookup), false);
  assert.equal(isSessionWatched(byId.get('root'), new Set(), lookup), false);
});

test('prepareRendererSessionEvent sends full payloads for watched sessions and stale summaries for unwatched ones', () => {
  const fullBg = {
    id: 'bg',
    title: 'Background',
    status: 'running',
    messagesLoaded: true,
    messages: [{ id: 'm1', role: 'assistant', content: 'huge output', timestamp: 1 }],
  } as unknown as Session;
  const fullWatched = {
    id: 'active',
    title: 'Active',
    status: 'running',
    messagesLoaded: true,
    messages: [{ id: 'm2', role: 'assistant', content: 'live token', timestamp: 2 }],
  } as unknown as Session;
  const subWatched = {
    id: 'sub',
    parentId: 'active',
    title: 'Subagent',
    status: 'running',
    messagesLoaded: true,
    messages: [{ id: 'm3', role: 'assistant', content: 'sub output', timestamp: 3 }],
  } as unknown as Session;
  const alreadySummary = {
    id: 'renamed',
    title: 'Renamed',
    status: 'idle',
    messagesLoaded: false,
    messages: [],
  } as unknown as Session;
  const byId = new Map<string, Session>([
    ['bg', fullBg],
    ['active', fullWatched],
    ['sub', subWatched],
    ['renamed', alreadySummary],
  ]);
  const opts = {
    watchedInitialized: true,
    watchedRoots: new Set(['active']),
    lookupSession: (id: string) => byId.get(id),
    toSummary: (s: Session) => ({ ...s, messages: [], messagesLoaded: false }),
  };

  // Before renderer reports watched sessions: pass through untouched.
  const preInit = prepareRendererSessionEvent(
    { type: 'session-updated', session: fullBg },
    { ...opts, watchedInitialized: false }
  );
  assert.equal(preInit.session, fullBg);

  // Watched root and descendant subagent receive full transcript.
  assert.equal(prepareRendererSessionEvent({ type: 'session-updated', session: fullWatched }, opts).session, fullWatched);
  assert.equal(prepareRendererSessionEvent({ type: 'session-updated', session: subWatched }, opts).session, subWatched);

  // Unwatched active session is stripped to a summary with messagesStale=true.
  const stripped = prepareRendererSessionEvent({ type: 'session-updated', session: fullBg }, opts);
  assert.deepEqual(stripped.session?.messages, []);
  assert.equal(stripped.session?.messagesLoaded, false);
  assert.equal(stripped.session?.messagesStale, true);

  // Already-unloaded metadata summary passes through without messagesStale.
  const metaOnly = prepareRendererSessionEvent({ type: 'session-updated', session: alreadySummary }, opts);
  assert.equal(metaOnly.session, alreadySummary);
  assert.equal(metaOnly.session?.messagesStale, undefined);
});

test('flushMatching flushes only matching pending sessions', () => {
  const { c, titles } = setup();
  c.push(update('a', 'a0'));
  c.push(update('b', 'b0'));
  c.flushMatching((ev) => ev.session?.id === 'b');
  assert.deepEqual(titles(), ['b0']);
  assert.equal(c.pendingCount(), 1);
  mock.timers.tick(50);
  assert.deepEqual(titles(), ['b0', 'a0']);
});
