// The "chats were working when Chud Code closed" card: what is listed, and what Resume sends.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RestartResumeService } from '../../electron/restartResume';
import { LocalStore } from '../../electron/store';
import type { Session, StreamEventPayload } from '../../shared/types';
import { sleep, tempDir, waitFor } from '../helpers/tmp';

const FILE = 'interrupted-runs.json';

function open(dir = tempDir('data')) {
  const store = new LocalStore(dir);
  const project = store.getSnapshot().projects.at(-1) ?? store.addProject(tempDir('proj'));
  const sent: { id: string; prompt: string }[] = [];
  const events: StreamEventPayload[] = [];
  const busy = new Set<string>();
  const failing = new Set<string>();
  const service = new RestartResumeService({
    store,
    send: async (id, prompt) => {
      if (failing.has(id)) return { ok: false, error: 'folder is missing' };
      sent.push({ id, prompt });
      return { ok: true };
    },
    isBusy: (id) => busy.has(id),
    emit: (ev) => void events.push(ev),
    gapMs: 0,
    autoDelayMs: 30,
  });
  const chat = (title: string, over: Partial<Session> = {}) =>
    Object.assign(
      store.createSession({ projectId: project.id, title, provider: 'claude', model: 'claude-opus-5-6', effort: 'high' }),
      over
    );
  const sub = (parent: Session, title: string, over: Partial<Session> = {}) =>
    chat(title, { parentId: parent.id, startedBy: parent.id, ...over });
  const reply = (s: Session, done: boolean) => {
    s.messages.push({ id: randomUUID(), role: 'assistant', content: 'x', timestamp: Date.now(), ...(done ? { completedAt: Date.now() } : {}) });
    s.messageCount = s.messages.length;
    store.markSessionDirty(s.id);
  };
  /** What a clean close does: remember, stop everything, save. */
  const close = (opts: { capture?: boolean } = {}) => {
    if (opts.capture !== false) service.capture();
    for (const s of store.getSnapshot().sessions) {
      if (s.status !== 'running' && !s.activeBackgroundTasks) continue;
      s.status = 'idle';
      s.activeBackgroundTasks = undefined;
      s.updatedAt = Date.now();
    }
    store.saveNow();
  };
  const reopen = () => {
    const next = open(dir);
    next.service.start();
    return next;
  };
  return { dir, store, service, sent, events, busy, failing, chat, sub, reply, close, reopen };
}

const titles = (t: ReturnType<typeof open>) => t.service.state().chats.map((c) => c.title).sort();

describe('what is listed after a restart', () => {
  test('only main chats that were working, themselves or through a sub-session', () => {
    const t = open();
    t.chat('idle');
    t.chat('working', { status: 'running' });
    t.chat('background', { activeBackgroundTasks: [{ id: 'b', status: 'running', startedAt: 1 } as never] });
    const waiting = t.chat('waiting on a sub');
    t.sub(waiting, 'kid', { status: 'running' });
    t.sub(waiting, 'finished kid');
    t.chat('inline agent', { parentId: waiting.id, originToolUseId: 'x', status: 'running' });
    t.chat('archived', { status: 'running', archived: true });
    t.close();
    const next = t.reopen();
    assert.deepEqual(titles(next), ['background', 'waiting on a sub', 'working']);
    assert.deepEqual(next.service.state().chats.find((c) => c.title === 'waiting on a sub')?.subSessions, ['kid']);
  });

  test('covers that one close only', async () => {
    const t = open();
    t.chat('working', { status: 'running' });
    t.close();
    const second = t.reopen();
    assert.deepEqual(titles(second), ['working']);
    assert.equal(fs.existsSync(path.join(t.dir, FILE)), false);
    await second.service.resume();
    second.close();
    assert.deepEqual(titles(second.reopen()), []);
  });

  test('a crash: chats state.json still had as running', () => {
    const t = open();
    t.chat('idle');
    t.chat('working', { status: 'running' });
    t.store.saveNow();
    assert.deepEqual(titles(t.reopen()), ['working']);
  });

  test('a close by an older build: chats stopped in the same moment with a reply left open', () => {
    const t = open();
    t.reply(t.chat('done a minute before', { updatedAt: Date.now() - 60_000 }), true);
    t.reply(t.chat('working', { status: 'running' }), false);
    t.close({ capture: false });
    assert.deepEqual(titles(t.reopen()), ['working']);

    const quiet = open();
    quiet.reply(quiet.chat('finished just before closing'), true);
    quiet.close({ capture: false });
    assert.deepEqual(titles(quiet.reopen()), []);
  });

  test('a moved-out sub-session, or one whose main chat is archived, answers for itself', () => {
    const t = open();
    const main = t.chat('main');
    t.sub(main, 'moved out', { status: 'running', detached: true, parentId: undefined });
    t.sub(t.chat('old main', { archived: true }), 'orphan', { status: 'running' });
    t.close();
    assert.deepEqual(titles(t.reopen()), ['moved out', 'orphan']);
  });
});

describe('resuming', () => {
  test('happens on its own once the window is up, not before', async () => {
    const t = cutOff();
    assert.equal(t.service.state().auto, true);
    await sleep(80);
    assert.equal(t.sent.length, 0);
    t.service.windowReady();
    t.service.windowReady(); // a reloaded window asks again
    assert.ok(await waitFor(() => t.sent.length === 3, 2000));
    await sleep(80);
    assert.equal(t.sent.length, 3);
    assert.deepEqual(t.service.state(), { chats: [], auto: false });
  });

  test('can be cancelled, for one chat or all', async () => {
    const t = cutOff();
    t.service.windowReady();
    t.service.dismiss([t.id('solo')]);
    assert.ok(await waitFor(() => t.sent.length === 2, 2000));
    assert.ok(!t.sent.some((s) => s.id === t.id('solo')));

    const all = cutOff();
    all.service.windowReady();
    all.service.dismiss(all.service.state().chats.map((c) => c.sessionId));
    await sleep(80);
    assert.equal(all.sent.length, 0);
  });

  test('a crash only offers it', async () => {
    const t = open();
    t.chat('working', { status: 'running' });
    t.store.saveNow();
    const next = t.reopen();
    assert.equal(next.service.state().auto, false);
    next.service.windowReady();
    await sleep(80);
    assert.equal(next.sent.length, 0);
    assert.deepEqual(titles(next), ['working']);
  });

  test('closing again before it happened keeps them due; after cancelling, not', () => {
    const t = cutOff();
    t.close();
    const again = t.reopen();
    assert.deepEqual(titles(again), ['lead', 'solo', 'waiting']);
    again.service.dismiss(again.service.state().chats.map((c) => c.sessionId));
    again.close();
    assert.deepEqual(titles(again.reopen()), []);
  });

  function cutOff() {
    const t = open();
    t.chat('solo', { status: 'running' });
    const lead = t.chat('lead', { status: 'running' });
    t.sub(lead, 'kid "one"', { status: 'running' });
    t.sub(t.chat('waiting'), 'kid two', { status: 'running' });
    t.close();
    const next = t.reopen();
    const id = (title: string) => next.store.getSnapshot().sessions.find((s) => s.title === title)!.id;
    return { ...next, id };
  }

  test('sends one message per main chat and none to sub-sessions, then clears the card', async () => {
    const t = cutOff();
    await t.service.resume();
    assert.deepEqual(t.sent.map((s) => s.id).sort(), [t.id('solo'), t.id('lead'), t.id('waiting')].sort());
    const to = (title: string) => t.sent.find((s) => s.id === t.id(title))!.prompt;
    assert.match(to('solo'), /Continue where you left off/);
    assert.doesNotMatch(to('solo'), /send_message/);
    assert.ok(to('lead').includes(`"kid one" (local_${t.id('kid "one"')})`));
    assert.doesNotMatch(to('waiting'), /Continue where you left off\./);
    assert.ok(to('waiting').includes('send_message'));
    assert.deepEqual(t.service.state(), { chats: [], auto: false });
    assert.deepEqual(t.events.at(-1)?.interruptedChats, { chats: [], auto: false });
  });

  test('a failed send stays listed with its error; dismissing sends nothing', async () => {
    const t = cutOff();
    t.failing.add(t.id('solo'));
    await t.service.resume([t.id('solo'), 'unknown']);
    const row = t.service.state().chats.find((c) => c.title === 'solo');
    assert.deepEqual([row?.error, row?.resuming], ['folder is missing', false]);
    t.service.dismiss([t.id('solo')]);
    assert.deepEqual(titles(t), ['lead', 'waiting']);
    assert.equal(t.sent.length, 0);
  });

  test('a chat the user already carried on is dropped and not messaged again', async () => {
    const t = cutOff();
    const solo = t.store.getSession(t.id('solo'))!;
    solo.status = 'running';
    t.service.observe({ type: 'session-updated', session: solo });
    assert.deepEqual(titles(t), ['lead', 'waiting']);
    t.busy.add(t.id('lead'));
    await t.service.resume();
    assert.deepEqual(t.sent.map((s) => s.id), [t.id('waiting')]);
  });

  test('clicking twice sends once', async () => {
    const t = cutOff();
    await Promise.all([t.service.resume(), t.service.resume()]);
    assert.equal(t.sent.length, 3);
  });
});
