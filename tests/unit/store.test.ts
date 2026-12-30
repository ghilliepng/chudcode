// LocalStore persistence: throttled (adaptive) background saves, sync saveNow, atomic tmp + rename,
// byte-identical streamed output, retry on failure, load clean-up, in-place import upserts.
import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LocalStore, sliceRecentTailMessages, stateJsonPieces } from '../../electron/store';
import { sleep, tempDir, waitFor } from '../helpers/tmp';
import type { Session } from '../../shared/types';

const realOpenSync = fs.openSync;
const realPOpen = fs.promises.open;
const realRename = fs.renameSync;
const realError = console.error;
afterEach(() => {
  fs.openSync = realOpenSync;
  fs.promises.open = realPOpen;
  fs.renameSync = realRename;
  console.error = realError;
  mock.timers.reset();
});

/** Counts the store's temp-file opens (sync + background) and renames; the first `failRenames` renames fail. */
function spy(failRenames = 0) {
  const writes: string[] = [];
  const renames: [string, string][] = [];
  let attempts = 0;
  fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
    if (String(file).endsWith('.tmp')) writes.push(String(file));
    return (realOpenSync as (...a: unknown[]) => number)(file, ...rest);
  }) as typeof fs.openSync;
  fs.promises.open = ((file: fs.PathLike, ...rest: unknown[]) => {
    if (String(file).endsWith('.tmp')) writes.push(String(file));
    return (realPOpen as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest);
  }) as typeof fs.promises.open;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (attempts++ < failRenames) throw Object.assign(new Error('EPERM: file is held'), { code: 'EPERM' });
    renames.push([String(from), String(to)]);
    return realRename(from, to);
  }) as typeof fs.renameSync;
  return { writes, renames, attempts: () => attempts };
}

function fresh() {
  const dir = tempDir('store');
  const store = new LocalStore(dir);
  const statePath = path.join(dir, 'state.json');
  return { dir, store, statePath, saved: () => JSON.parse(fs.readFileSync(statePath, 'utf8')) };
}

function bigSession(id: string, n: number): Session {
  return {
    id,
    projectId: 'p',
    title: `t ${id} "quoted" \u2028 😀`,
    provider: 'claude',
    model: 'haiku',
    status: 'idle',
    messages: Array.from({ length: n }, (_, i) => ({
      id: `${id}-${i}`,
      role: i % 2 ? 'assistant' : 'user',
      content: `msg ${i} ` + 'x'.repeat(2000) + '\ud800 lone surrogate',
      timestamp: i,
      thinking: undefined,
    })),
    totalUsage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    lastContextTokens: 0,
    totalCostUsd: 0,
    contextWindowTokens: 200000,
    createdAt: 1,
    updatedAt: 2,
  } as unknown as Session;
}

test('many scheduleSave calls make one write', async () => {
  const { store } = fresh();
  const s = spy();
  for (let i = 0; i < 100; i++) store.scheduleSave();
  assert.equal(s.writes.length, 0, 'nothing is written synchronously');
  await sleep(450);
  await store.whenSaved();
  assert.equal(s.writes.length, 1);
  assert.equal(s.renames.length, 1);
});

test('a steady stream of changes cannot postpone the save (throttle, not debounce)', async () => {
  const { store } = fresh();
  const s = spy();
  const end = Date.now() + 2000;
  while (Date.now() < end) {
    store.scheduleSave();
    await sleep(50);
  }
  await store.whenSaved();
  assert.ok(s.renames.length >= 4, `saved ${s.renames.length} times in 2 s`);
});

test('saveNow writes a tmp file and renames it over state.json', () => {
  const { store, statePath, saved } = fresh();
  const s = spy();
  store.getSnapshot().projects.push({ id: 'p', name: 'p', path: 'C:\\p', createdAt: 1, collapsed: false });
  store.saveNow();
  assert.deepEqual(s.writes, [`${statePath}.tmp`], 'state.json is never written in place');
  assert.deepEqual(s.renames, [[`${statePath}.tmp`, statePath]]);
  assert.equal(saved().projects.length, 1);
  assert.equal(fs.existsSync(`${statePath}.tmp`), false);
});

test('the background save also goes through a tmp file + rename', async () => {
  const { store, statePath, saved } = fresh();
  const s = spy();
  store.getSnapshot().projects.push({ id: 'p', name: 'p', path: 'C:\\p', createdAt: 1, collapsed: false });
  store.scheduleSave();
  await sleep(300);
  await store.whenSaved();
  assert.equal(s.renames.length, 1);
  assert.equal(s.renames[0][1], statePath);
  assert.ok(s.renames[0][0].endsWith('.tmp') && s.renames[0][0] !== statePath);
  assert.equal(saved().projects.length, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(statePath)).filter((f) => f.endsWith('.tmp')), []);
});

test('saved bytes are identical between saveNow and background save, with split session files', async () => {
  const { dir, store, statePath } = fresh();
  const snap = store.getSnapshot();
  for (let i = 0; i < 5; i++) snap.sessions.push(bigSession(`s${i}`, i === 0 ? 900 : 30)); // > 1 MB chunks
  snap.sessions.push(undefined as never); // arrays print undefined as null
  snap.ledger.push({ id: 'l', source: 'live' } as never);
  (snap.settings as unknown as Record<string, unknown>).fn = () => 1; // dropped like JSON.stringify does
  // stateJsonPieces matches JSON.stringify byte-for-byte
  assert.equal([...stateJsonPieces(snap)].join(''), JSON.stringify(snap));

  store.saveNow();
  const syncIndex = fs.readFileSync(statePath, 'utf8');
  const syncParsed = JSON.parse(syncIndex);
  assert.equal(syncParsed.storageVersion, 2);
  assert.deepEqual(syncParsed.sessions[0].messages, [], 'state.json index keeps messages out of the monolithic file');
  assert.equal(syncParsed.sessions[0].messageCount, 900);
  const s0File = path.join(dir, 'sessions', 's0.json');
  const syncS0 = fs.readFileSync(s0File, 'utf8');
  assert.equal(syncS0, JSON.stringify(snap.sessions[0].messages));

  // Force rewrite via background save and verify byte-identical index & session file
  fs.rmSync(statePath);
  fs.rmSync(s0File);
  store.markSessionDirty('s0');
  store.scheduleSave();
  await sleep(300);
  await store.whenSaved();
  assert.equal(fs.readFileSync(statePath, 'utf8'), syncIndex, 'background save index matches saveNow');
  assert.equal(fs.readFileSync(s0File, 'utf8'), syncS0, 'background save session file matches saveNow');
});

test('state pieces match JSON.stringify for odd shapes', () => {
  for (const v of [{}, { a: undefined }, { a: [] }, { a: [undefined, 1], b: undefined, c: 'x' }, { x: 1, s: [{ y: 2 }] }]) {
    assert.equal([...stateJsonPieces(v)].join(''), JSON.stringify(v));
  }
});

test('saveNow cancels the pending throttled save', async () => {
  const { store } = fresh();
  const s = spy();
  store.scheduleSave();
  store.saveNow();
  await sleep(400);
  assert.equal(s.writes.length, 1);
});

test('saveNow during a background save wins; the background one never renames', async () => {
  const { dir, store, statePath, saved } = fresh();
  const snap = store.getSnapshot();
  for (let i = 0; i < 3; i++) snap.sessions.push(bigSession(`s${i}`, 700)); // several chunks
  const s = spy();
  store.scheduleSave();
  await waitFor(() => s.writes.length > 0, 2000, 1); // background save has started
  snap.sessions.length = 1;
  store.saveNow();
  await store.whenSaved();
  await sleep(50);
  const bgRenames = s.renames.filter(([from]) => from.endsWith('.bg.tmp'));
  assert.deepEqual(bgRenames, [], 'background save never renamed');
  const stateRenames = s.renames.filter(([, to]) => to === statePath);
  assert.deepEqual(stateRenames, [[`${statePath}.tmp`, statePath]], 'only the sync save renamed state.json');
  assert.equal(saved().sessions.length, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(statePath)).filter((f) => f.endsWith('.tmp')), []);
  assert.deepEqual(
    fs.readdirSync(path.join(dir, 'sessions')).filter((f) => f.endsWith('.tmp')),
    []
  );
});

test('changes made during a background save are saved afterwards', async () => {
  const { store, saved } = fresh();
  const snap = store.getSnapshot();
  for (let i = 0; i < 3; i++) snap.sessions.push(bigSession(`s${i}`, 700));
  const s = spy();
  store.scheduleSave();
  await waitFor(() => s.writes.length > 0, 2000, 1);
  snap.projects.push({ id: 'late', name: 'late', path: 'C:\\late', createdAt: 1, collapsed: false });
  store.scheduleSave();
  await waitFor(() => s.renames.length >= 2, 5000);
  await store.whenSaved();
  assert.equal(saved().projects.length, 1);
});

test('the save interval adapts to how long saves take', () => {
  const { store } = fresh();
  assert.equal(store.saveIntervalMs(), 250, 'small state: 250 ms');
  (store as unknown as { lastSaveBusyMs: number }).lastSaveBusyMs = 100;
  assert.equal(store.saveIntervalMs(), 800, '100 ms save: 8x');
  mock.timers.enable({ apis: ['setTimeout'] });
  const s = spy();
  store.scheduleSave();
  mock.timers.tick(799);
  assert.equal(s.writes.length, 0);
});

test('a failed save does not throw, keeps the old file, and retries until it works', () => {
  const { store, saved } = fresh();
  store.getSnapshot().projects.push({ id: 'p1', name: 'p1', path: 'C:\\p1', createdAt: 1, collapsed: false });
  store.saveNow();
  mock.timers.enable({ apis: ['setTimeout'] });
  console.error = () => {};
  const s = spy(2);
  store.getSnapshot().projects.length = 0;
  assert.doesNotThrow(() => store.saveNow());
  assert.equal(saved().projects.length, 1, 'previous state.json is intact');
  mock.timers.tick(500);
  assert.equal(s.attempts(), 2);
  mock.timers.tick(1000);
  assert.equal(s.attempts(), 3);
  assert.equal(saved().projects.length, 0);
  mock.timers.tick(60_000);
  assert.equal(s.attempts(), 3, 'no more writes after success');
});

test('retries are capped, and a later change tries again', async () => {
  const { store } = fresh();
  mock.timers.enable({ apis: ['setTimeout'] });
  console.error = () => {};
  const s = spy(100);
  store.saveNow();
  for (let i = 0; i < 40; i++) mock.timers.tick(1000);
  assert.equal(s.attempts(), 6, 'first try + 5 retries');
  mock.timers.reset();
  store.scheduleSave();
  await waitFor(() => s.attempts() === 7, 3000);
  assert.equal(s.attempts(), 7);
  await sleep(50);
});

test('user actions schedule a save instead of writing synchronously', async () => {
  const { store, saved } = fresh();
  const s = spy();
  const project = store.addProject(tempDir('pa'));
  const sess = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
  store.renameSession(sess.id, 'renamed');
  store.updateSettings({ autoCompactPct: 60 } as never);
  store.reorderProjects([project.id]);
  store.clearSessionMessages(sess.id);
  assert.equal(s.writes.length, 0, 'nothing written synchronously');
  await sleep(350);
  await store.whenSaved();
  assert.equal(s.renames.length, 1, 'one save for all of them');
  assert.equal(saved().sessions[0].title, 'renamed');
  store.deleteSession(sess.id);
  store.removeProject(project.id);
  assert.equal(s.renames.length, 1);
  await sleep(350);
  await store.whenSaved();
  assert.equal(saved().sessions.length, 0);
  assert.equal(saved().projects.length, 0);
});

test('load resets running sessions to idle and drops live-only fields', () => {
  const { dir, store } = fresh();
  const project = store.addProject(tempDir('p2'));
  const running = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
  const errored = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
  Object.assign(running, { status: 'running', stateDetail: 'thinking', activeBackgroundTasks: [{ id: 't', label: 'x', startedAt: 1, status: 'running' }] });
  errored.status = 'error';
  store.addLedgerEntry({ id: 'live', source: 'live' } as never);
  store.addLedgerEntry({ id: 'old', source: 'import' } as never);
  store.saveNow();

  const loaded = new LocalStore(dir);
  const r = loaded.getSession(running.id)!;
  assert.equal(r.status, 'idle');
  assert.equal(r.stateDetail, undefined);
  assert.equal(r.activeBackgroundTasks, undefined);
  assert.equal(loaded.getSession(errored.id)!.status, 'error');
  assert.deepEqual(loaded.getSnapshot().ledger.map((e) => e.id), ['live']);
});

test('a corrupt state.json loads as a clean state instead of throwing', () => {
  const dir = tempDir('corrupt');
  fs.writeFileSync(path.join(dir, 'state.json'), '{ not json');
  assert.deepEqual(new LocalStore(dir).getSnapshot().sessions, []);
});

test('a corrupt state.json is kept somewhere before it gets overwritten', () => {
  const dir = tempDir('corrupt2');
  fs.writeFileSync(path.join(dir, 'state.json'), '{ "sessions": [ truncated');
  new LocalStore(dir).saveNow();
  const kept = fs.readdirSync(dir).some((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('truncated'));
  assert.equal(kept, true);
});

test('a corrupt state.json is restored from the last good backup', async () => {
  const dir = tempDir('corrupt3');
  const first = new LocalStore(dir);
  first.createSession({ projectId: 'p', title: 'keep me', provider: 'claude', model: 'haiku', effort: 'low', permissionMode: 'manual' } as never);
  first.saveNow();
  const second = new LocalStore(dir); // a good start refreshes state.json.bak (in the background)
  await second.startupBackup;
  assert.ok(fs.existsSync(path.join(dir, 'state.json.bak')));
  assert.equal(fs.existsSync(path.join(dir, 'state.json.bak.tmp')), false);
  fs.writeFileSync(path.join(dir, 'state.json'), '{ "sessions": [ truncated');
  const restored = new LocalStore(dir);
  assert.deepEqual(restored.getSnapshot().sessions.map((x) => x.title), ['keep me']);
  assert.ok(fs.readdirSync(dir).some((f) => /^state\.corrupt-.*\.json$/.test(f)));
});

test('the startup backup does not block the constructor', () => {
  const dir = tempDir('bak-async');
  const first = new LocalStore(dir);
  first.saveNow();
  const second = new LocalStore(dir);
  // The copy is started, not finished, when the constructor returns.
  assert.equal(fs.existsSync(path.join(dir, 'state.json.bak')), false);
  return second.startupBackup;
});

test('re-importing a session updates the same object in place', () => {
  const { store } = fresh();
  const s = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku' });
  s.cliSessionId = 'cli-1';
  s.importedFromClaude = true;
  s.collapsed = true;
  const imported = { ...s, id: 'other-id', title: 'from import', collapsed: false, messages: [{ id: 'm', role: 'user', content: 'hi', timestamp: 1 }] } as Session;
  const { session, created } = store.upsertImportedSession(imported);
  assert.equal(created, false);
  assert.equal(session, s, 'same object (anything holding it keeps seeing updates)');
  assert.equal(store.getSession(s.id), s);
  assert.equal(s.title, 'from import');
  assert.equal(s.id, session.id);
  assert.equal(s.collapsed, true, 'collapsed is kept');
  assert.equal(s.messages.length, 1);
});

test('renaming cleans the title, marks it, and ignores blank names', () => {
  const { store } = fresh();
  const s = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku' });
  store.renameSession(s.id, '  My\n  game\tplan  ');
  assert.equal(s.title, 'My game plan');
  assert.equal(s.titleRenamed, true);
  store.renameSession(s.id, '   \n ');
  assert.equal(s.title, 'My game plan', 'blank rename keeps the old name');
  store.renameSession(s.id, 'x'.repeat(500));
  assert.equal(s.title.length, 200);
  assert.equal(store.renameSession('missing', 'x'), null);
});

test('a renamed session keeps its name when re-imported', () => {
  const { store } = fresh();
  const s = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku' });
  s.cliSessionId = 'cli-r';
  s.importedFromClaude = true;
  store.renameSession(s.id, 'Mine');
  store.upsertImportedSession({ ...s, title: 'from import', titleRenamed: undefined, messages: [{ id: 'm', role: 'user', content: 'hi', timestamp: 1 }] } as Session);
  assert.equal(s.title, 'Mine');
  assert.equal(s.titleRenamed, true);
  assert.equal(s.messages.length, 1, 'the rest still updates');
});

test('re-importing leaves a running session alone', () => {
  const { store } = fresh();
  const busy = new Set<string>();
  store.setSessionBusyCheck((id) => busy.has(id));
  const a = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku' });
  a.cliSessionId = 'cli-a';
  a.importedFromClaude = true;
  a.status = 'running';
  const r1 = store.upsertImportedSession({ ...a, status: 'idle', title: 'imported' } as Session);
  assert.equal(a.title, 'New session', 'running (status) session untouched');
  assert.notEqual(r1.session, a, 'caller gets a copy');
  r1.session.parentId = 'x';
  assert.equal(a.parentId, undefined);

  const b = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku' });
  b.cliSessionId = 'cli-b';
  b.importedFromClaude = true;
  busy.add(b.id); // runner says a turn is running
  store.upsertImportedSession({ ...b, title: 'imported' } as Session);
  assert.equal(b.title, 'New session');
  busy.clear();
  store.upsertImportedSession({ ...b, title: 'imported' } as Session);
  assert.equal(b.title, 'imported');
});

test('a session added while a background save is writing is never written twice', () => {
  const state = {
    projects: [],
    sessions: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    ledger: [],
    settings: {},
  };
  const gen = stateJsonPieces(state);
  const out: string[] = [];
  let step = 0;
  for (const piece of gen) {
    out.push(piece);
    if (++step === 5) state.sessions.unshift({ id: 'new' }); // right after session 'a' was written
  }
  const parsed = JSON.parse(out.join('')) as { sessions: { id: string }[] };
  const ids = parsed.sessions.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, `duplicate ids: ${ids.join(',')}`);
  assert.deepEqual(ids, ['a', 'b', 'c']);
});

test('a leftover monthly Gemini window loads as the weekly default', async () => {
  const { DEFAULT_BUDGETS } = await import('../../shared/pricing');
  const dir = tempDir('agy-monthly');
  const old = { provider: 'antigravity', label: 'Gemini', planName: 'Google AI Membership', monthlyFeeUsd: 20,
    budgetCapUsd: 80, sessionCapUsd: 25, windowType: 'monthly', resetDayOfWeek: 0, resetHourLocal: 0, resetDayOfMonth: 1 };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ settings: { budgets: { antigravity: old } }, sessions: [], projects: [] }));
  const agy = new LocalStore(dir).getSettings().budgets.antigravity;
  const d = DEFAULT_BUDGETS.antigravity;
  assert.deepEqual(
    [agy.windowType, agy.resetDayOfWeek, agy.resetHourLocal, agy.budgetCapUsd, agy.sessionCapUsd],
    [d.windowType, d.resetDayOfWeek, d.resetHourLocal, d.budgetCapUsd, d.sessionCapUsd]
  );
  assert.equal(agy.windowType, 'weekly');
});

test('legacy v1 state.json migrates to split session files and externalizes inline dataUrl images', async () => {
  const dir = tempDir('v1-migrate');
  // 1x1 transparent PNG
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64'
  );
  const dataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const legacyState = {
    projects: [{ id: 'p1', name: 'Proj', path: 'C:\\proj', createdAt: 1 }],
    sessions: [
      {
        id: 'sess-a',
        projectId: 'p1',
        title: 'Legacy Chat',
        provider: 'claude',
        model: 'haiku',
        effort: 'high',
        permissionMode: 'auto',
        status: 'idle',
        messages: [
          {
            id: 'm1',
            role: 'user',
            content: 'look at this',
            images: [{ dataUrl, caption: 'shot' }],
            timestamp: 1000,
          },
          {
            id: 'm2',
            role: 'assistant',
            content: 'nice image',
            blocks: [{ type: 'image', image: { dataUrl } }],
            timestamp: 2000,
          },
        ],
        totalUsage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
        lastContextTokens: 0,
        totalCostUsd: 0,
        contextWindowTokens: 200000,
        createdAt: 500,
        updatedAt: 2000,
      },
    ],
    ledger: [],
  };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(legacyState));

  const store = new LocalStore(dir);
  await store.startupBackup;
  await store.whenSaved();

  // Original messages were freed from RAM after writing sessions/sess-a.json
  assert.equal(store.isSessionLoaded('sess-a'), false);
  const indexOnDisk = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(indexOnDisk.storageVersion, 2);
  assert.equal(indexOnDisk.sessions[0].messages.length, 0);
  assert.equal(indexOnDisk.sessions[0].messageCount, 2);
  assert.equal(indexOnDisk.sessions[0].lastUserMessageAt, 1000);

  // Opening the session transparently reloads its messages with externalized image paths
  const loaded = store.getSession('sess-a')!;
  assert.equal(store.isSessionLoaded('sess-a'), true);
  assert.equal(loaded.messages.length, 2);
  assert.equal(loaded.messages[0].images?.[0].dataUrl, undefined);
  const imgPath = loaded.messages[0].images?.[0].path;
  assert.ok(imgPath && fs.existsSync(imgPath), 'externalized image file exists');
  assert.deepEqual(fs.readFileSync(imgPath!), pngBytes, 'externalized bytes match original PNG');
  // Identical image in assistant block deduplicates to the exact same content-addressed file
  assert.equal(loaded.messages[1].blocks?.[0].type, 'image');
  const blockImg = loaded.messages[1].blocks?.[0] as { type: 'image'; image: { path?: string; dataUrl?: string } };
  assert.equal(blockImg.image.dataUrl, undefined);
  assert.equal(blockImg.image.path, imgPath);
});

test('dirty-session-only writes do not rewrite untouched session files, and lazy load stays lazy', async () => {
  const { dir, store } = fresh();
  const s1 = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku', title: 'One' });
  const s2 = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku', title: 'Two' });
  s1.messages.push({ id: 'u1', role: 'user', content: 'first', timestamp: 100 });
  s2.messages.push({ id: 'u2', role: 'user', content: 'second', timestamp: 200 });
  store.saveNow();

  // Reload from disk: neither session's messages are loaded into RAM yet
  const reloaded = new LocalStore(dir);
  assert.equal(reloaded.isSessionLoaded(s1.id), false);
  assert.equal(reloaded.isSessionLoaded(s2.id), false);

  // Renderer snapshot sends lightweight summaries with accurate sort metadata
  const { sessionOrderKey } = await import('../../shared/sessionOrder');
  const rendererSnap = reloaded.getRendererStateSnapshot();
  const rs1 = rendererSnap.sessions.find((x) => x.id === s1.id)!;
  const rs2 = rendererSnap.sessions.find((x) => x.id === s2.id)!;
  assert.equal(rs1.messagesLoaded, false);
  assert.equal(rs1.messages.length, 0);
  assert.equal(sessionOrderKey(rs1), 100);
  assert.equal(sessionOrderKey(rs2), 200);

  // Modify only s1 and save: sessions/<s2>.json must NOT be rewritten
  const loaded1 = reloaded.getSession(s1.id)!;
  loaded1.messages.push({ id: 'a1', role: 'assistant', content: 'reply', timestamp: 150 });
  loaded1.updatedAt = 150;
  const s = spy();
  reloaded.saveNow();
  const writtenTargets = s.renames.map(([, to]) => path.basename(to));
  assert.ok(writtenTargets.includes(`${s1.id}.json`), 'dirty session file written');
  assert.ok(writtenTargets.includes('state.json'), 'index file written');
  assert.ok(!writtenTargets.includes(`${s2.id}.json`), 'untouched session file skipped');
  assert.equal(reloaded.isSessionLoaded(s2.id), false, 'untouched session stayed unloaded');

  // Deleting a session cleans up its sidecar messages file
  reloaded.deleteSession(s1.id);
  await sleep(50);
  assert.equal(fs.existsSync(path.join(dir, 'sessions', `${s1.id}.json`)), false);
});

test('getSessionWithDescendants loads the parent and nested subagent sessions together', () => {
  const { dir, store } = fresh();
  const parent = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku', title: 'Parent' });
  const child = store.createSession({ projectId: 'p', parentId: parent.id, provider: 'claude', model: 'haiku', title: 'Child' });
  const grand = store.createSession({ projectId: 'p', parentId: child.id, provider: 'claude', model: 'haiku', title: 'Grand' });
  parent.messages.push({ id: 'pm', role: 'user', content: 'p', timestamp: 1 });
  child.messages.push({ id: 'cm', role: 'assistant', content: 'c', timestamp: 2 });
  grand.messages.push({ id: 'gm', role: 'assistant', content: 'g', timestamp: 3 });
  store.saveNow();

  const reloaded = new LocalStore(dir);
  const bundle = reloaded.getSessionWithDescendants(parent.id);
  assert.deepEqual(
    bundle.map((x) => [x.id, x.messages.length]),
    [
      [parent.id, 1],
      [child.id, 1],
      [grand.id, 1],
    ]
  );
});

test('GPT effort / Fast: kept verbatim on the session, cleared with "", junk ignored; new GPT chats start with the last picked', () => {
  const store = new LocalStore(tempDir('codexcfg'));
  const project = store.addProject(tempDir('pc'));
  const s = store.createSession({ projectId: project.id, provider: 'codex', model: 'gpt-6.3-astra' });
  assert.equal(s.codexEffort, undefined);
  store.updateSessionConfig(s.id, { codexEffort: 'persistent', codexServiceTier: 'priority' });
  assert.deepEqual([s.codexEffort, s.codexServiceTier], ['persistent', 'priority']);
  store.updateSessionConfig(s.id, { codexServiceTier: '' });
  assert.equal(s.codexServiceTier, undefined);
  store.updateSessionConfig(s.id, { codexEffort: 'x; rm -rf /' } as never);
  store.updateSessionConfig(s.id, { codexEffort: 42 } as never);
  assert.equal(s.codexEffort, 'persistent', 'unsafe or non-string ids are dropped');
  store.updateSettings({ lastUsedCodexEffort: 'ultra', lastUsedCodexServiceTier: 'priority' });
  const next = store.createSession({ projectId: project.id, provider: 'codex', model: 'gpt-6.3-astra' });
  assert.deepEqual([next.codexEffort, next.codexServiceTier], ['ultra', 'priority']);
  const asked = store.createSession({ projectId: project.id, provider: 'codex', model: 'gpt-6.3-astra', codexEffort: 'high' });
  assert.equal(asked.codexEffort, 'high');
  const claude = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
  assert.equal(claude.codexEffort, undefined, 'Claude sessions never get GPT fields');
});

test('GPT Full access: user-set, GPT chats only, cleared by any mode change or leaving GPT, never inherited', () => {
  const dir = tempDir('fullaccess');
  const store = new LocalStore(dir);
  const project = store.addProject(tempDir('pfa'));
  const gpt = store.createSession({ projectId: project.id, provider: 'codex', model: 'gpt-6.3-astra', permissionMode: 'auto' });
  assert.equal(gpt.codexFullAccess, undefined);
  store.updateSessionConfig(gpt.id, { codexFullAccess: true });
  assert.equal(gpt.codexFullAccess, true);
  // junk is not true: it turns the flag off
  store.updateSessionConfig(gpt.id, { codexFullAccess: 'yes' } as never);
  assert.equal(gpt.codexFullAccess, undefined, 'only a literal true keeps it on');
  store.updateSessionConfig(gpt.id, { codexFullAccess: true });
  // other config changes leave it alone
  store.updateSessionConfig(gpt.id, { codexEffort: 'high' });
  assert.equal(gpt.codexFullAccess, true);
  // any permission-mode pick ends it, even the mode it already had
  store.updateSessionConfig(gpt.id, { permissionMode: 'auto' });
  assert.equal(gpt.codexFullAccess, undefined);
  // on + Plan together is not stored
  store.updateSessionConfig(gpt.id, { codexFullAccess: true, permissionMode: 'plan' });
  assert.equal(gpt.codexFullAccess, undefined);
  assert.equal('codexFullAccess' in gpt, false);

  // new chats never get it: not from a request, not from the settings
  const sneaky = store.createSession({ projectId: project.id, provider: 'codex', model: 'gpt-6.3-astra', codexFullAccess: true } as never);
  assert.equal(sneaky.codexFullAccess, undefined);
  const settingsBefore = JSON.stringify(store.getSettings());
  store.updateSessionConfig(gpt.id, { codexFullAccess: true });
  assert.equal(JSON.stringify(store.getSettings()), settingsBefore, 'turning it on never writes a last-used default');
  const fresh = store.createSession({ projectId: project.id, provider: 'codex', model: 'gpt-6.3-astra' });
  assert.equal(fresh.codexFullAccess, undefined);
  store.updateSessionConfig(gpt.id, { permissionMode: 'auto' });

  // a Claude chat can't hold it, even when asked
  const claude = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
  store.updateSessionConfig(claude.id, { codexFullAccess: true });
  assert.equal(claude.codexFullAccess, undefined);

  // leaving GPT clears it, and coming back does not restore it
  store.updateSessionConfig(gpt.id, { codexFullAccess: true });
  store.updateSessionConfig(gpt.id, { provider: 'claude', model: 'haiku' });
  assert.equal(gpt.codexFullAccess, undefined);
  store.updateSessionConfig(gpt.id, { provider: 'codex', model: 'gpt-6.3-astra' });
  assert.equal(gpt.codexFullAccess, undefined);
  // a provider + flag patch to a non-GPT provider can't set it either
  store.updateSessionConfig(gpt.id, { provider: 'claude', model: 'haiku', codexFullAccess: true });
  assert.equal(gpt.codexFullAccess, undefined);
});

test('GPT Full access: saved with the chat; a damaged state file cannot widen it', () => {
  const dir = tempDir('fullaccess-save');
  const store = new LocalStore(dir);
  const project = store.addProject(tempDir('pfa2'));
  const on = store.createSession({ projectId: project.id, provider: 'codex', model: 'gpt-6.3-astra' });
  const off = store.createSession({ projectId: project.id, provider: 'codex', model: 'gpt-6.3-astra' });
  const claude = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
  store.updateSessionConfig(on.id, { codexFullAccess: true });
  // as if hand-edited / left over from a provider switch in an older build
  (off as unknown as Record<string, unknown>).codexFullAccess = 'true';
  (claude as unknown as Record<string, unknown>).codexFullAccess = true;
  store.saveNow();
  const reloaded = new LocalStore(dir);
  const get = (id: string) => reloaded.getSnapshot().sessions.find((s) => s.id === id)!;
  assert.equal(get(on.id).codexFullAccess, true);
  assert.equal(get(off.id).codexFullAccess, undefined);
  assert.equal(get(claude.id).codexFullAccess, undefined);
});

test('sliceRecentTailMessages returns full small chats and user-aligned tail for huge chats', () => {
  const mk = (i: number, role: 'user' | 'assistant', toolCount = 0) => ({
    id: `m-${i}`,
    role,
    content: `msg ${i}`,
    timestamp: i + 1,
    ...(toolCount > 0 ? { tools: Array.from({ length: toolCount }, (_, j) => ({ id: `t-${i}-${j}` })) } : {}),
  });
  const small = [mk(0, 'user'), mk(1, 'assistant', 5)];
  const smallRes = sliceRecentTailMessages(small as never);
  assert.equal(smallRes.partial, false);
  assert.equal(smallRes.messages, small);

  const large = Array.from({ length: 120 }, (_, i) => mk(i, i % 2 === 0 ? 'user' : 'assistant', i % 2 === 1 ? 15 : 0));
  const largeRes = sliceRecentTailMessages(large as never, { maxMessages: 20, minMessages: 8, maxTools: 100 });
  assert.equal(largeRes.partial, true);
  assert.ok(largeRes.messages.length >= 8 && largeRes.messages.length <= 21);
  assert.equal(largeRes.messages[0]!.role, 'user', 'snaps to user-message boundary');
  assert.equal(largeRes.messages[largeRes.messages.length - 1]!.id, 'm-119');
});

test('getSessionFastAsync, getSessionWithDescendantsAsync, and prefetchRecentSessions preserve full history', async () => {
  const dir = tempDir('cold-fast-load');
  const store = new LocalStore(dir);
  const project = store.addProject(tempDir('p-cold'));
  const small = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
  small.messages.push(
    { id: 'su1', role: 'user', content: 'hi', timestamp: 10 },
    { id: 'sa1', role: 'assistant', content: 'hello', timestamp: 11 }
  );
  small.updatedAt = 100;

  const big = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
  for (let i = 0; i < 70; i++) {
    big.messages.push({
      id: `bm-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `turn ${i}`,
      timestamp: 200 + i,
    });
  }
  big.updatedAt = 300;

  const child = store.createSession({ projectId: project.id, parentId: big.id, provider: 'claude', model: 'haiku' });
  child.messages.push({ id: 'cm-1', role: 'assistant', content: 'subagent result', timestamp: 305 });
  child.updatedAt = 305;
  store.saveNow();

  // Cold restart: nothing loaded in RAM yet.
  const cold = new LocalStore(dir);
  assert.equal(cold.isSessionLoaded(small.id), false);
  assert.equal(cold.isSessionLoaded(big.id), false);
  assert.equal(cold.isSessionLoaded(child.id), false);

  // Fast load on small root with no descendants completes in 1 phase.
  const fastSmall = await cold.getSessionFastAsync(small.id);
  assert.equal(fastSmall.complete, true);
  assert.equal(fastSmall.sessions.length, 1);
  assert.equal(fastSmall.sessions[0]!.messages.length, 2);
  assert.equal(fastSmall.sessions[0]!.messagesPartial, undefined);

  // Fast load on large root with descendant returns partial root tail (Phase 1) without loading child yet.
  const fastBig = await cold.getSessionFastAsync(big.id);
  assert.equal(fastBig.complete, false);
  assert.equal(fastBig.sessions.length, 1);
  assert.equal(fastBig.sessions[0]!.messagesPartial, true);
  assert.ok(fastBig.sessions[0]!.messages.length < 70 && fastBig.sessions[0]!.messages.length >= 8);
  assert.equal(fastBig.sessions[0]!.messages.at(-1)!.id, 'bm-69');
  assert.equal(cold.isSessionLoaded(child.id), false, 'Phase 1 does not block on descendants');

  // Phase 2 async full hydration returns full root + descendant intact.
  const fullBig = await cold.getSessionWithDescendantsAsync(big.id);
  assert.equal(fullBig.length, 2);
  assert.equal(fullBig[0]!.messages.length, 70);
  assert.equal(fullBig[1]!.id, child.id);
  assert.equal(fullBig[1]!.messages.length, 1);

  // Fresh cold restart: bounded prefetch warms top recent roots without loading children.
  const cold2 = new LocalStore(dir);
  const warmed = await cold2.prefetchRecentSessions({ maxSessions: 1, maxTotalBytes: 1024 * 1024 });
  assert.equal(warmed, 1);
  assert.equal(cold2.isSessionLoaded(big.id), true, 'most recent root warmed');
  assert.equal(cold2.isSessionLoaded(small.id), false, 'respects maxSessions bound');
  assert.equal(cold2.isSessionLoaded(child.id), false, 'prefetch only warms roots');
});

test('evictIdleSessions losslessly frees oldest idle clean sessions while protecting active/dirty/watched ones', async () => {
  const dir = tempDir('evict-lru');
  const store = new LocalStore(dir);
  const project = store.addProject(tempDir('p-evict'));

  const make = (title: string, payloadChars: number) => {
    const s = store.createSession({ projectId: project.id, title, provider: 'claude', model: 'haiku' });
    s.messages.push(
      { id: `${title}-u`, role: 'user', content: `hello ${title}`, timestamp: 10 },
      { id: `${title}-a`, role: 'assistant', content: 'x'.repeat(payloadChars), timestamp: 11 }
    );
    return s;
  };

  const sOldest = make('oldest', 4000);
  const sSecond = make('second', 4000);
  const sWatched = make('watched', 4000);
  const sWatchedChild = store.createSession({ projectId: project.id, parentId: sWatched.id, title: 'child', provider: 'claude', model: 'haiku' });
  sWatchedChild.messages.push({ id: 'wc-1', role: 'assistant', content: 'y'.repeat(4000), timestamp: 12 });
  const sRunning = make('running', 4000);
  const sDirty = make('dirty', 4000);
  const sMutated = make('mutated', 4000);
  store.saveNow();

  // Reopen from disk so all are fileBacked and loaded cleanly.
  const reopened = new LocalStore(dir);
  const busy = new Set<string>([sRunning.id]);
  reopened.setSessionBusyCheck((id) => busy.has(id));

  for (const id of [sOldest.id, sSecond.id, sWatched.id, sWatchedChild.id, sRunning.id, sDirty.id, sMutated.id]) {
    reopened.getSession(id);
  }
  const t0 = 1_000_000;
  reopened.touchSessions([sOldest.id], t0);
  reopened.touchSessions([sSecond.id], t0 + 1000);
  reopened.touchSessions([sWatched.id, sWatchedChild.id, sRunning.id, sDirty.id, sMutated.id], t0 + 2000);

  // Mark one explicitly dirty, and mutate another directly in memory without marking dirty.
  reopened.markSessionDirty(sDirty.id);
  reopened.getSession(sMutated.id)!.messages.push({ id: 'unsaved', role: 'user', content: 'unsaved turn', timestamp: 99 });

  // Before minIdleMs elapses, nothing evicts.
  const tooEarly = reopened.evictIdleSessions({
    protectedIds: reopened.collectSubtreeIds([sWatched.id]),
    maxLoadedSessions: 2,
    minIdleMs: 60_000,
    nowMs: t0 + 30_000,
  });
  assert.deepEqual(tooEarly.evictedIds, []);

  // After minIdleMs elapses, only sOldest and sSecond are eligible; watched, watched-child, running, dirty, mutated stay loaded.
  const res = reopened.evictIdleSessions({
    protectedIds: reopened.collectSubtreeIds([sWatched.id]),
    maxLoadedSessions: 2,
    minIdleMs: 60_000,
    nowMs: t0 + 120_000,
  });
  assert.deepEqual(res.evictedIds, [sOldest.id, sSecond.id]);
  assert.ok(res.freedBytes >= 8000);
  assert.equal(reopened.isSessionLoaded(sOldest.id), false);
  assert.equal(reopened.isSessionLoaded(sSecond.id), false);
  assert.equal(reopened.isSessionLoaded(sWatched.id), true);
  assert.equal(reopened.isSessionLoaded(sWatchedChild.id), true);
  assert.equal(reopened.isSessionLoaded(sRunning.id), true);
  assert.equal(reopened.isSessionLoaded(sDirty.id), true);
  assert.equal(reopened.isSessionLoaded(sMutated.id), true);

  // Header metadata stays intact, and saving after eviction does NOT clobber evicted files on disk.
  const oldestSummary = reopened.getSessionSummary(sOldest.id)!;
  assert.equal(oldestSummary.messageCount, 2);
  assert.equal(oldestSummary.messagesLoaded, false);
  reopened.saveNow();

  // Transparent reload restores full exact messages losslessly.
  const reloaded = reopened.getSession(sOldest.id)!;
  assert.equal(reopened.isSessionLoaded(sOldest.id), true);
  assert.equal(reloaded.messages.length, 2);
  assert.equal(reloaded.messages[1]!.content.length, 4000);

  // Byte-budget eviction evicts even when count <= maxLoadedSessions.
  reopened.touchSessions([sOldest.id], t0);
  const byBytes = reopened.evictIdleSessions({
    protectedIds: reopened.collectSubtreeIds([sWatched.id]),
    maxLoadedSessions: 100,
    maxLoadedBytes: 1000,
    minIdleMs: 60_000,
    nowMs: t0 + 200_000,
  });
  assert.ok(byBytes.evictedIds.includes(sOldest.id));
  assert.equal(reopened.isSessionLoaded(sOldest.id), false);
});
