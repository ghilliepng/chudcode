// Renderer helpers that keep unchanged sessions / messages / turns identical across live updates,
// so memoised chat rendering can skip them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessage, Session } from '../../shared/types';
import { deepEqual, reuseArray, shareMessages, shareSession, upsertSession } from '../../src/utils/sessionShare';
import { buildSubagentIndex, EMPTY_SESSIONS, groupMessages, subagentsForMessages } from '../../src/utils/chatGrouping';

const msg = (id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, role, content: `c-${id}`, timestamp: 1, ...extra }) as ChatMessage;

const sess = (id: string, messages: ChatMessage[], extra: Partial<Session> = {}): Session =>
  ({ id, title: id, status: 'idle', messages, updatedAt: 1, createdAt: 1, ...extra }) as unknown as Session;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

test('deepEqual handles nested data', () => {
  assert.ok(deepEqual({ a: [1, { b: 'x' }], c: null }, { a: [1, { b: 'x' }], c: null }));
  assert.ok(!deepEqual({ a: [1, 2] }, { a: [1, 3] }));
  assert.ok(!deepEqual({ a: 1 }, { a: 1, b: undefined }));
  assert.ok(!deepEqual([1], { 0: 1 }));
  assert.ok(deepEqual(NaN, NaN));
});

test('an identical update returns the previous session object', () => {
  const prev = sess('s', [msg('1', 'user'), msg('2', 'assistant', { tools: [{ id: 't' } as never] })]);
  assert.equal(shareSession(prev, clone(prev)), prev);
});

test('only the changed message is new; the rest are reused', () => {
  const prev = sess('s', [msg('1', 'user'), msg('2', 'assistant'), msg('3', 'assistant')]);
  const next = clone(prev);
  next.messages[2].content += ' more';
  const out = shareSession(prev, next);
  assert.notEqual(out, prev);
  assert.equal(out.messages[0], prev.messages[0]);
  assert.equal(out.messages[1], prev.messages[1]);
  assert.equal(out.messages[2], next.messages[2]);
  assert.equal(out.messages[2].content, 'c-3 more');
});

test('a status-only change keeps the messages array', () => {
  const prev = sess('s', [msg('1', 'user'), msg('2', 'assistant')]);
  const next = clone(prev);
  next.status = 'running';
  const out = shareSession(prev, next);
  assert.notEqual(out, prev);
  assert.equal(out.status, 'running');
  assert.equal(out.messages, prev.messages);
});

test('a metadata-only summary update preserves already-loaded messages', () => {
  const prev = sess('s', [msg('1', 'user'), msg('2', 'assistant')], { messagesLoaded: true });
  const summary = sess('s', [], { title: 'Renamed', messagesLoaded: false });
  const out = shareSession(prev, summary);
  assert.equal(out.title, 'Renamed');
  assert.equal(out.messages, prev.messages);
  assert.equal(out.messagesLoaded, true);
});

test('a stale background summary drops cached messages so reopening reloads fresh transcript', () => {
  const prev = sess('s', [msg('1', 'user'), msg('2', 'assistant')], { messagesLoaded: true, status: 'idle' });
  const stale = sess('s', [], { status: 'running', messagesLoaded: false, messagesStale: true, updatedAt: 2 });
  const out = shareSession(prev, stale);
  assert.equal(out.status, 'running');
  assert.deepEqual(out.messages, []);
  assert.equal(out.messagesLoaded, false);
  assert.equal(out.messagesStale, undefined);

  // Repeated identical stale summaries reuse identity (0 redundant re-renders).
  const repeat = sess('s', [], { status: 'running', messagesLoaded: false, messagesStale: true, updatedAt: 2 });
  assert.equal(shareSession(out, repeat), out);
});

test('shareSession merges full Phase-2 history over partial tail and never downgrades full to partial', () => {
  const m1 = msg('1', 'user');
  const m2 = msg('2', 'assistant');
  const m3 = msg('3', 'user');
  const m4 = msg('4', 'assistant');
  const partial = sess('s', [m3, m4], { messagesLoaded: true, messagesPartial: true });
  const full = sess('s', [m1, m2, clone(m3), clone(m4)], { messagesLoaded: true });
  const merged = shareSession(partial, full);
  assert.equal(merged.messages.length, 4);
  assert.equal(merged.messagesPartial, undefined);
  assert.equal(merged.messages[2], m3, 'reuses already-rendered tail message object identity');
  assert.equal(merged.messages[3], m4);

  // Out-of-order partial arrival cannot overwrite an already fully-loaded session.
  const latePartial = sess('s', [clone(m4)], { messagesLoaded: true, messagesPartial: true });
  assert.equal(shareSession(merged, latePartial), merged);
});

test('appended and removed messages are handled', () => {
  const prev = sess('s', [msg('1', 'user'), msg('2', 'assistant')]);
  const appended = clone(prev);
  appended.messages.push(msg('3', 'user'));
  const out = shareSession(prev, appended);
  assert.equal(out.messages.length, 3);
  assert.equal(out.messages[1], prev.messages[1]);
  const removed = sess('s', [clone(prev.messages[1])]);
  const out2 = shareMessages(prev.messages, removed.messages);
  assert.equal(out2.length, 1);
  assert.equal(out2[0], prev.messages[1]);
});

test('no previous session, or a different id, returns next untouched', () => {
  const next = sess('s', [msg('1', 'user')]);
  assert.equal(shareSession(undefined, next), next);
  assert.equal(shareSession(sess('other', []), next), next);
});

test('reuseArray and upsertSession keep identity when nothing changed', () => {
  const a = { x: 1 };
  const b = { x: 2 };
  const prev = [a, b];
  assert.equal(reuseArray(prev, [a, b]), prev);
  const fresh = [b, a];
  assert.equal(reuseArray(prev, fresh), fresh);
  const s1 = sess('1', []);
  const s2 = sess('2', []);
  const list = [s1, s2];
  assert.equal(upsertSession(list, s2), list);
  const s2b = sess('2', [msg('m', 'user')]);
  const replaced = upsertSession(list, s2b);
  assert.deepEqual(replaced.map((s) => s.messages.length), [0, 1]);
  assert.equal(replaced[0], s1);
  const s3 = sess('3', []);
  assert.deepEqual(upsertSession(list, s3).map((s) => s.id), ['3', '1', '2']);
});

test('groupMessages builds turns and reuses unchanged turn arrays', () => {
  const m = [msg('u1', 'user'), msg('a1', 'assistant'), msg('a2', 'assistant'), msg('u2', 'user'), msg('a3', 'assistant')];
  const first = groupMessages(m);
  assert.deepEqual(
    first.groups.map((g) => (g.kind === 'single' ? g.msg.id : `${g.msgs.map((x) => x.id).join('+')}${g.isLast ? '!' : ''}`)),
    ['u1', 'a1+a2', 'u2', 'a3!']
  );
  const changed = [...m.slice(0, 4), { ...m[4], content: 'new' }];
  const second = groupMessages(changed, first.turns);
  const t1a = first.groups[1];
  const t1b = second.groups[1];
  assert.ok(t1a.kind === 'assistant-turn' && t1b.kind === 'assistant-turn');
  assert.equal(t1b.msgs, t1a.msgs);
  const t2a = first.groups[3];
  const t2b = second.groups[3];
  assert.ok(t2a.kind === 'assistant-turn' && t2b.kind === 'assistant-turn');
  assert.notEqual(t2b.msgs, t2a.msgs);
  // A growing turn gets a new array and is no longer last once a user message follows
  const grown = groupMessages([...m, msg('a4', 'assistant'), msg('u3', 'user')], second.turns);
  const t2c = grown.groups[3];
  assert.ok(t2c.kind === 'assistant-turn');
  assert.equal(t2c.msgs.length, 2);
  assert.equal(t2c.isLast, false);
});

test('subagentsForMessages finds direct and nested subagents in children order', () => {
  const tool = (id: string, childSessionId?: string) => ({ id, childSessionId }) as never;
  const nested = sess('nested', [], { originToolUseId: 'tn', parentId: 'p' } as Partial<Session>);
  const childA = sess('A', [msg('ca', 'assistant', { tools: [tool('tn')] })], { originToolUseId: 't1' } as Partial<Session>);
  const childB = sess('B', [], { originToolUseId: 't2' } as Partial<Session>);
  const childC = sess('C', [], { originToolUseId: 'tx' } as Partial<Session>);
  const children = [childB, nested, childA, childC];
  const idx = buildSubagentIndex(children);
  const turn = [msg('a1', 'assistant', { tools: [tool('t1'), tool('other', 'B')] })];
  assert.deepEqual(subagentsForMessages(turn, children, idx).map((s) => s.id), ['B', 'nested', 'A']);
  assert.equal(subagentsForMessages([msg('a2', 'assistant')], children, idx), EMPTY_SESSIONS);
  assert.equal(subagentsForMessages(turn, [], buildSubagentIndex([])), EMPTY_SESSIONS);
});
