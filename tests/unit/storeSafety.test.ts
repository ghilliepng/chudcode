// LocalStore data safety (AUDIT-PLAN 0.1, 0.2, 0.4, item 18): a session file is never deleted or
// overwritten because the index looks stale or a read failed, a delete during a background save
// stays deleted, and the Claude import never overwrites Chud Code's own sessions or revives deleted ones.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LocalStore, mergeSessionMessages } from '../../electron/store';
import { sleep, tempDir, waitFor } from '../helpers/tmp';
import type { ChatMessage, Session } from '../../shared/types';

const realReadFileSync = fs.readFileSync;
const realPOpen = fs.promises.open;
const realError = console.error;
afterEach(() => {
  fs.readFileSync = realReadFileSync;
  fs.promises.open = realPOpen;
  console.error = realError;
});

const msg = (id: string, content = id, timestamp = 1): ChatMessage => ({ id, role: 'user', content, timestamp });

function sessionFile(dir: string, id: string): string {
  return path.join(dir, 'sessions', `${id}.json`);
}

function readJson(file: string): unknown {
  return JSON.parse(realReadFileSync(file, 'utf8') as string);
}

/** A store with one session holding two messages, saved to disk. */
function seeded() {
  const dir = tempDir('store-safety');
  const store = new LocalStore(dir);
  const s = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku' });
  s.messages.push(msg('m1', 'hello', 10), msg('m2', 'world', 20));
  store.saveNow();
  return { dir, id: s.id };
}

/** Rewrites state.json so the index says this session has no messages (as after a crash mid-save). */
function makeIndexStale(dir: string, id: string): void {
  const statePath = path.join(dir, 'state.json');
  const state = readJson(statePath) as { sessions: Session[] };
  const s = state.sessions.find((x) => x.id === id)!;
  s.messageCount = 0;
  s.lastMessagePreview = undefined;
  fs.writeFileSync(statePath, JSON.stringify(state));
}

function failReadsOf(file: string, code = 'EBUSY'): { count: () => number } {
  let n = 0;
  fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (typeof p === 'string' && path.resolve(p) === path.resolve(file)) {
      n++;
      throw Object.assign(new Error(`${code}: resource busy or locked, open '${p}'`), { code });
    }
    return (realReadFileSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fs.readFileSync;
  return { count: () => n };
}

test('0.1: a crash between the session-file write and the index write keeps the file', async () => {
  const { dir, id } = seeded();
  makeIndexStale(dir, id);

  const store = new LocalStore(dir);
  assert.equal(store.isSessionLoaded(id), false, 'stale "empty" session is not taken as loaded-empty');
  const rs = store.getRendererStateSnapshot().sessions.find((x) => x.id === id)!;
  assert.equal(rs.messagesLoaded, false, 'renderer is told to load it');

  // Saves (throttled and sync) before anyone opens it must leave the file alone.
  store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku' });
  await store.whenSaved();
  store.saveNow();
  await sleep(30);
  assert.ok(fs.existsSync(sessionFile(dir, id)), 'session file still there');
  assert.equal((readJson(sessionFile(dir, id)) as unknown[]).length, 2);

  // Opening it reads the real messages.
  assert.deepEqual(store.getSession(id)!.messages.map((m) => m.id), ['m1', 'm2']);
  store.saveNow();
  const index = readJson(path.join(dir, 'state.json')) as { sessions: Session[] };
  assert.equal(index.sessions.find((x) => x.id === id)!.messageCount, 2, 'index repaired');
});

test('0.1: a loaded-empty session never deletes a file it did not read', async () => {
  const { dir, id } = seeded();
  // Simulate an index that is stale AND a startup listing that missed the file.
  makeIndexStale(dir, id);
  const realReaddir = fs.readdirSync;
  fs.readdirSync = ((p: fs.PathLike, ...rest: unknown[]) => {
    if (String(p).endsWith('sessions')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return (realReaddir as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fs.readdirSync;
  let store: LocalStore;
  try {
    store = new LocalStore(dir);
  } finally {
    fs.readdirSync = realReaddir;
  }
  const s = store.getSession(id)!;
  assert.equal(s.messages.length, 0, 'taken as empty (listing failed)');
  store.saveNow();
  await sleep(30);
  assert.equal((readJson(sessionFile(dir, id)) as unknown[]).length, 2, 'an empty save deletes nothing');

  // A new message is merged with the file instead of replacing it.
  s.messages.push(msg('m3', 'new', 30));
  s.updatedAt = 30;
  store.saveNow();
  assert.deepEqual((readJson(sessionFile(dir, id)) as ChatMessage[]).map((m) => m.id), ['m1', 'm2', 'm3']);
});

test('0.1: an explicit clear does delete the file', async () => {
  const { dir, id } = seeded();
  const store = new LocalStore(dir);
  store.clearSessionMessages(id);
  store.saveNow();
  await sleep(30);
  assert.equal(fs.existsSync(sessionFile(dir, id)), false);
});

test('0.1: a legacy v1 index with an empty session keeps that session\'s file', async () => {
  const { dir, id } = seeded();
  const statePath = path.join(dir, 'state.json');
  const state = readJson(statePath) as Record<string, unknown> & { sessions: Session[] };
  delete state.storageVersion; // as written by an older build
  for (const s of state.sessions) s.messages = [];
  fs.writeFileSync(statePath, JSON.stringify(state));

  const store = new LocalStore(dir);
  await store.startupBackup;
  store.saveNow();
  await store.whenSaved();
  assert.equal((readJson(sessionFile(dir, id)) as unknown[]).length, 2);
  assert.equal(store.getSession(id)!.messages.length, 2);
});

test('0.2: an EBUSY read leaves the session unloaded and the file and count untouched', async () => {
  const { dir, id } = seeded();
  const file = sessionFile(dir, id);
  const before = realReadFileSync(file, 'utf8');
  console.error = () => {};
  const store = new LocalStore(dir);
  const fail = failReadsOf(file);

  const s = store.getSession(id)!;
  assert.ok(fail.count() >= 1);
  assert.equal(s.messages.length, 0);
  assert.equal(s.messagesLoaded, false, 'not shown as an empty chat');
  assert.equal(s.messageCount, 2, 'messageCount is not rewritten');
  assert.equal(store.isSessionLoaded(id), false);

  store.saveNow();
  await sleep(30);
  assert.equal(realReadFileSync(file, 'utf8'), before, 'file unchanged');
  assert.equal(fs.readdirSync(path.join(dir, 'sessions')).some((f) => f.includes('.corrupt-')), false, 'not treated as corrupt');
  const index = readJson(path.join(dir, 'state.json')) as { sessions: Session[] };
  assert.equal(index.sessions.find((x) => x.id === id)!.messageCount, 2);

  // The next access retries once the file is readable again.
  fs.readFileSync = realReadFileSync;
  assert.deepEqual(store.getSession(id)!.messages.map((m) => m.id), ['m1', 'm2']);
});

test('0.2: messages added after a failed read are merged, never written over the history', async () => {
  const { dir, id } = seeded();
  const file = sessionFile(dir, id);
  console.error = () => {};
  const store = new LocalStore(dir);
  failReadsOf(file, 'EPERM');
  const s = store.getSession(id)!;
  s.messages.push(msg('m3', 'typed during the outage', 30)); // e.g. the runner appends a turn
  s.updatedAt = 30;
  store.saveNow();
  assert.equal((readJson(file) as unknown[]).length, 2, 'still unreadable: nothing written over it');

  fs.readFileSync = realReadFileSync;
  store.saveNow();
  assert.deepEqual((readJson(file) as ChatMessage[]).map((m) => m.id), ['m1', 'm2', 'm3']);
});

test('0.2: only invalid JSON counts as corruption (file moved aside)', () => {
  const { dir, id } = seeded();
  const file = sessionFile(dir, id);
  fs.writeFileSync(file, '[{"id":"m1",');
  console.error = () => {};
  const store = new LocalStore(dir);
  const s = store.getSession(id)!;
  assert.equal(s.messages.length, 0);
  assert.equal(s.messagesLoaded, true);
  const kept = fs.readdirSync(path.join(dir, 'sessions')).filter((f) => f.includes('.corrupt-'));
  assert.equal(kept.length, 1, 'the damaged bytes are kept');
  assert.equal(fs.existsSync(file), false);
});

test('item 18: deleting a session during an in-flight background save does not re-create its file', async () => {
  const dir = tempDir('store-del-race');
  const store = new LocalStore(dir);
  const s = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku' });
  s.messages.push(msg('a'));
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let opened = false;
  fs.promises.open = (async (file: fs.PathLike, ...rest: unknown[]) => {
    if (String(file).includes(s.id) && String(file).endsWith('.bg.tmp')) {
      opened = true;
      await gate;
    }
    return (realPOpen as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
  }) as typeof fs.promises.open;
  store.scheduleSave(s.id);
  assert.ok(await waitFor(() => opened), 'background save reached the session write');
  store.deleteSession(s.id);
  release();
  await store.whenSaved();
  await sleep(50);
  assert.equal(fs.existsSync(sessionFile(dir, s.id)), false, 'deleted file stays deleted');
  assert.equal(fs.readdirSync(path.join(dir, 'sessions')).filter((f) => f.endsWith('.tmp')).length, 0);
});

test('0.4: the import never overwrites a Chud Code session that shares its CLI id', () => {
  const dir = tempDir('store-import');
  const store = new LocalStore(dir);
  const own = store.createSession({ projectId: 'p', provider: 'claude', model: 'opus', permissionMode: 'plan', effort: 'low', parentId: 'boss' });
  own.cliSessionId = 'cli-own';
  own.subagentRole = 'reviewer';
  own.startedBy = 'boss';
  own.messages.push(msg('mine'));
  const r = store.upsertImportedSession({
    ...own,
    id: 'import-id',
    importedFromClaude: true,
    permissionMode: 'auto',
    effort: 'high',
    parentId: undefined,
    subagentRole: undefined,
    startedBy: undefined,
    messages: [msg('x'), msg('y')],
  } as Session);
  assert.equal(r.skipped, 'kept');
  assert.notEqual(r.session, own, 'caller gets a copy');
  assert.equal(own.permissionMode, 'plan');
  assert.equal(own.effort, 'low');
  assert.equal(own.parentId, 'boss');
  assert.equal(own.subagentRole, 'reviewer');
  assert.equal(own.startedBy, 'boss');
  assert.deepEqual(own.messages.map((m) => m.id), ['mine']);
  assert.equal(own.importedFromClaude, undefined);
});

test('0.4: re-importing an imported session keeps what the user set in Chud Code', () => {
  const dir = tempDir('store-reimport');
  const store = new LocalStore(dir);
  const first = store.upsertImportedSession({
    id: 'i1', projectId: 'p', title: 't', provider: 'claude', model: 'opus', effort: 'high', permissionMode: 'auto',
    cliSessionId: 'cli-i', status: 'idle', messages: [msg('a')], importedFromClaude: true, createdAt: 1, updatedAt: 1,
  } as Session);
  assert.equal(first.created, true);
  const s = first.session;
  s.permissionMode = 'plan';
  s.effort = 'medium';
  s.parentId = 'parent';
  s.subagentRole = 'Sub-session';
  s.startedBy = 'parent';
  const again = store.upsertImportedSession({
    ...s, id: 'other', permissionMode: 'auto', effort: 'high', parentId: undefined, subagentRole: undefined, startedBy: undefined,
    messages: [msg('a'), msg('b')],
  } as Session);
  assert.equal(again.session, s);
  assert.equal(again.skipped, undefined);
  assert.equal(s.permissionMode, 'plan');
  assert.equal(s.effort, 'medium');
  assert.equal(s.parentId, 'parent');
  assert.equal(s.subagentRole, 'Sub-session');
  assert.equal(s.startedBy, 'parent');
  assert.equal(s.messages.length, 2, 'messages still refresh');
});

test('0.4: deleted sessions are tombstoned and never re-imported, even after a restart', () => {
  const dir = tempDir('store-tomb');
  const store = new LocalStore(dir);
  const s = store.createSession({ projectId: 'p', provider: 'claude', model: 'opus' });
  s.cliSessionId = 'cli-gone';
  const child = store.createSession({ projectId: 'p', provider: 'claude', model: 'opus', parentId: s.id });
  child.cliSessionId = 'cli-gone::agent-1';
  store.deleteSession(s.id);
  const imported = { id: 'n', projectId: 'p', title: 't', provider: 'claude', model: 'opus', status: 'idle', messages: [msg('a')], importedFromClaude: true, createdAt: 1, updatedAt: 1 } as unknown as Session;
  assert.equal(store.upsertImportedSession({ ...imported, cliSessionId: 'cli-gone' }).skipped, 'deleted');
  assert.equal(store.upsertImportedSession({ ...imported, id: 'n2', cliSessionId: 'cli-gone::agent-1' }).skipped, 'deleted');
  assert.equal(store.getSnapshot().sessions.length, 0);
  store.saveNow();

  const reloaded = new LocalStore(dir);
  assert.equal(reloaded.upsertImportedSession({ ...imported, cliSessionId: 'cli-gone' }).skipped, 'deleted');
  assert.equal(reloaded.upsertImportedSession({ ...imported, id: 'n3', cliSessionId: 'cli-other' }).created, true);
});

test('getDeleteCascade lists the session and every descendant', () => {
  const store = new LocalStore(tempDir('store-cascade'));
  const a = store.createSession({ projectId: 'p', provider: 'claude', model: 'opus' });
  const b = store.createSession({ projectId: 'p', provider: 'claude', model: 'opus', parentId: a.id });
  const c = store.createSession({ projectId: 'p', provider: 'claude', model: 'opus', parentId: b.id });
  store.createSession({ projectId: 'p', provider: 'claude', model: 'opus' });
  assert.deepEqual(new Set(store.getDeleteCascade(a.id)), new Set([a.id, b.id, c.id]));
  assert.deepEqual(store.getDeleteCascade('missing'), []);
});

test('mergeSessionMessages keeps disk order, prefers in-memory copies and appends new ones', () => {
  const merged = mergeSessionMessages([msg('a', 'old'), msg('b')], [msg('a', 'new'), msg('c')]);
  assert.deepEqual(merged.map((m) => `${m.id}:${m.content}`), ['a:new', 'b:b', 'c:c']);
});

test('ledger dedupe by id survives external edits to the array', () => {
  const store = new LocalStore(tempDir('store-ledger'));
  const e = (id: string) => ({ id, timestamp: 1, provider: 'claude', model: 'm', source: 'live' }) as never;
  assert.equal(store.addLedgerEntry(e('1')), true);
  assert.equal(store.addLedgerEntry(e('1')), false);
  store.getSnapshot().ledger.push(e('2'));
  assert.equal(store.addLedgerEntry(e('2')), false, 'sees entries pushed directly');
  store.getSnapshot().ledger = [];
  assert.equal(store.addLedgerEntry(e('1')), true, 'sees a replaced array');
});

test('a running session raises the save interval; idle stays fast', () => {
  const store = new LocalStore(tempDir('store-interval'));
  const s = store.createSession({ projectId: 'p', provider: 'claude', model: 'opus' });
  assert.ok(store.saveIntervalMs() < 1000);
  s.status = 'running';
  assert.ok(store.saveIntervalMs() >= 3000);
});
