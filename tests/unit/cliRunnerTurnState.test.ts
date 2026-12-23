// @timeout 180
// Turn-state reliability (AUDIT-PLAN phase 1): Stop while a send is starting, UTF-8 split across
// chunks, per-turn stderr, a Stop that needs the fallback kill, late updates for deleted sessions,
// new attachment folders on a live process, qwen-CLI run-finished once, and the direct local
// (Studio) chat: already-running guard, Stop while starting, /clear and /compress.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  CliRunner,
  LOCAL_CLEAR_REPLY,
  attachmentDirsCovered,
  clearResolveBinaryCache,
  killProcessTree,
  localChatCommand,
  localChatHistory,
  setTreeKillerForTests,
} from '../../electron/cliRunner';
import { LocalStore } from '../../electron/store';
import { forkMatchesBase, idleForkBase, sessionMessageCount } from '../../shared/idleCompact';
import type { ChatMessage, Session, StreamEventPayload } from '../../shared/types';
import { tempDir, waitFor, sleep } from '../helpers/tmp';

const FAKE_CLAUDE = String.raw`
const fs = require('fs');
const path = require('path');
const dir = path.dirname(process.argv[1]);
if (process.argv.includes('--version')) { console.log('0.0.0 (fake)'); process.exit(0); }
fs.appendFileSync(path.join(dir, 'starts.log'), JSON.stringify(process.argv.slice(2)) + '\n');
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const result = (text) => say({ type: 'result', is_error: false, result: text, session_id: 'fake-session', usage: { input_tokens: 1, output_tokens: 1 } });
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const line of lines) {
    const ev = JSON.parse(line);
    if (ev.type !== 'user') continue;
    const word = String(ev.message.content).split(' ')[0];
    if (word === 'utf8') {
      const bytes = Buffer.from(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'a—…😀中b' } } }) + '\n', 'utf8');
      const cut = bytes.indexOf(Buffer.from('😀', 'utf8')) + 2; // inside the emoji
      process.stdout.write(bytes.subarray(0, cut));
      setTimeout(() => { process.stdout.write(bytes.subarray(cut)); setTimeout(() => result(''), 30); }, 80);
    } else if (word === 'stderrlimit') {
      process.stderr.write('API Error: rate limit exceeded, try later\n');
      result('ok');
    } else if (word === 'crash') {
      setTimeout(() => process.exit(3), 50);
    } else if (word === 'hang') {
      // never answers, ignores interrupts
    } else if (word === 'slow') {
      setTimeout(() => result('done'), 400);
    } else result('done');
  }
});
process.stdin.on('end', () => process.exit(0));
`;

const FAKE_QWEN = String.raw`
if (process.argv.includes('--version')) { console.log('0.0.0 (fake)'); process.exit(0); }
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'qwen says hi' }] } }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'qwen says hi', session_id: 'q1', usage: { input_tokens: 1, output_tokens: 1 } }) + '\n');
  setTimeout(() => process.exit(0), 100);
});
`;

const runners: CliRunner[] = [];
after(() => runners.forEach((r) => r.stopAll()));

function app(opts: { provider?: 'claude' | 'ollama'; emit?: (e: StreamEventPayload, s: Session) => void } = {}) {
  clearResolveBinaryCache();
  const dir = tempDir('turnstate');
  const claudeScript = path.join(dir, 'fake-claude.js');
  const qwenScript = path.join(dir, 'fake-qwen.js');
  fs.writeFileSync(claudeScript, FAKE_CLAUDE);
  fs.writeFileSync(qwenScript, FAKE_QWEN);
  const store = new LocalStore(path.join(dir, 'data'));
  store.updateSettings({ customCliPaths: { claude: claudeScript, ollama: qwenScript } });
  const events: StreamEventPayload[] = [];
  let s: Session;
  const runner = new CliRunner(store, (e) => {
    events.push(e);
    opts.emit?.(e, s);
  });
  runners.push(runner);
  const projectDir = tempDir('proj');
  const project = store.addProject(projectDir);
  s = store.createSession({
    projectId: project.id,
    provider: opts.provider || 'claude',
    model: opts.provider === 'ollama' ? 'qwen-test' : 'haiku',
  });
  const finished = () => events.filter((e) => e.type === 'run-finished' && e.sessionId === s.id).length;
  const lastAssistant = () => [...s.messages].reverse().find((m) => m.role === 'assistant')!;
  const starts = (): string[][] =>
    fs.existsSync(path.join(dir, 'starts.log'))
      ? fs.readFileSync(path.join(dir, 'starts.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      : [];
  const send = async (prompt: string, extra: Record<string, unknown> = {}) => {
    const before = finished();
    const r = await runner.sendMessage({ sessionId: s.id, prompt, ...extra });
    assert.ok(r.ok, r.error);
    assert.ok(await waitFor(() => finished() > before, 15000), `turn "${prompt}" finished`);
  };
  return { dir, projectDir, store, runner, s, events, finished, lastAssistant, starts, send };
}

describe('pure helpers', () => {
  test('localChatCommand recognises /clear and /compress only', () => {
    assert.equal(localChatCommand(' /CLEAR '), 'clear');
    assert.equal(localChatCommand('/compress'), 'compress');
    assert.equal(localChatCommand('/compact'), 'compress');
    assert.equal(localChatCommand('/clear please'), null);
    assert.equal(localChatCommand(undefined), null);
  });

  test('localChatHistory starts after the latest /clear or successful /compress', () => {
    const m = (role: 'user' | 'assistant', content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
      id: Math.random().toString(36),
      role,
      content,
      timestamp: 0,
      ...extra,
    });
    const msgs = [
      m('user', 'old question'),
      m('assistant', 'old answer'),
      m('user', '/clear'),
      m('assistant', LOCAL_CLEAR_REPLY),
      m('user', 'q1'),
      m('assistant', 'a1'),
      m('user', '/compress'),
      m('assistant', 'boom', { isError: true }),
      m('user', 'q2'),
      m('assistant', ''),
    ];
    const h = localChatHistory(msgs);
    assert.deepEqual(
      h.messages.map((x) => x.content),
      ['q1', 'a1', 'q2'],
      'nothing before /clear; the failed /compress and its error are left out'
    );
    assert.equal(h.summary, undefined);

    const withSummary = localChatHistory([...msgs, m('user', '/compress'), m('assistant', 'THE SUMMARY'), m('user', 'q3')]);
    assert.equal(withSummary.summary, 'THE SUMMARY');
    assert.deepEqual(withSummary.messages.map((x) => x.content), ['q3']);
  });

  test('attachmentDirsCovered: cwd, its subfolders and --add-dir folders', () => {
    const root = path.resolve('/work/proj');
    const other = path.resolve('/elsewhere');
    assert.equal(attachmentDirsCovered([root, path.join(root, 'a', 'b')], root, []), true);
    assert.equal(attachmentDirsCovered([other], root, []), false);
    assert.equal(attachmentDirsCovered([path.join(other, 'x')], root, [other]), true);
    assert.equal(attachmentDirsCovered([], root, []), true);
  });

  test('killProcessTree uses the tree killer on Windows', () => {
    const killed: number[] = [];
    setTreeKillerForTests((pid) => void killed.push(pid));
    try {
      let plain = 0;
      killProcessTree({ pid: 4242, exitCode: null, kill: () => (plain++, true) });
      if (process.platform === 'win32') assert.deepEqual(killed, [4242]);
      else assert.equal(plain, 1);
      killProcessTree({ pid: 4243, exitCode: 0, kill: () => (plain++, true) });
      assert.ok(!killed.includes(4243), 'an exited process is not tree-killed');
    } finally {
      setTreeKillerForTests(null);
    }
  });

  test('a prepared idle fork still matches after a restart (messages not loaded)', () => {
    const s = {
      cliSessionId: 'cli-1',
      messages: [{}, {}, {}] as ChatMessage[],
      messagesLoaded: true,
      lastClaudeCallAt: 1000,
    } as unknown as Session;
    const base = idleForkBase(s);
    assert.equal(base.baseMessageCount, 3);
    // As the store leaves it after a restart: summary only.
    const restarted = { ...s, messages: [], messagesLoaded: false, messageCount: 3 } as unknown as Session;
    assert.equal(sessionMessageCount(restarted), 3);
    assert.equal(forkMatchesBase(restarted, base), true);
    assert.equal(forkMatchesBase({ ...restarted, messageCount: 5 } as Session, base), false);
  });
});

describe('Claude CLI turns', () => {
  test('a UTF-8 character split across stdout chunks arrives intact', async () => {
    const a = app();
    await a.send('utf8');
    assert.equal(a.lastAssistant().content, 'a—…😀中b');
    assert.ok(!a.lastAssistant().content.includes('�'));
  });

  test('Stop while the send is still starting cancels it: no process, no turn, idle', async () => {
    let stopped = false;
    const a = app({
      emit: (e, s) => {
        if (!stopped && e.type === 'session-updated' && e.session?.id === s.id && e.session.status === 'running') {
          stopped = true;
          a.runner.interruptSession(s.id);
        }
      },
    });
    const r = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'hello' });
    assert.equal(r.ok, false);
    assert.match(r.error || '', /wasn't sent/);
    assert.equal(a.s.status, 'idle');
    assert.equal(a.s.messages.length, 0, 'the unsent turn is taken out again');
    await sleep(300);
    assert.equal(a.starts().length, 0, 'no CLI was started');
    assert.equal(a.runner.isSessionBusy(a.s.id), false);
    // The next send works normally.
    await a.send('hello');
    assert.equal(a.starts().length, 1);
  });

  test("an earlier turn's stderr doesn't mark a later failure as rate-limited", async () => {
    const a = app();
    await a.send('stderrlimit');
    assert.equal(a.s.status, 'idle');
    await a.send('crash');
    assert.equal(a.starts().length, 1, 'the second turn ran in the same live process');
    assert.equal(a.s.status, 'error');
    assert.ok(!a.events.some((e) => e.type === 'provider-rate-limited'), 'not reported as a rate limit');
  });

  test('a Stop that needs the fallback kill ends clean: idle, no error', async () => {
    const a = app();
    const r = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'hang' });
    assert.ok(r.ok);
    assert.ok(await waitFor(() => a.starts().length === 1 && a.runner.isSessionBusy(a.s.id), 10000));
    await sleep(200);
    a.runner.interruptSession(a.s.id);
    assert.ok(await waitFor(() => a.finished() > 0, 15000), 'turn finished after the fallback kill');
    assert.equal(a.s.status, 'idle');
    assert.ok(!a.lastAssistant().isError, 'no error on the stopped turn');
  });

  test('no session-updated for a session deleted while its turn runs', async () => {
    const a = app();
    const r = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'slow' });
    assert.ok(r.ok);
    await sleep(100);
    a.store.deleteSession(a.s.id);
    const mark = a.events.length;
    await sleep(1200);
    const late = a.events.slice(mark).filter((e) => e.type === 'session-updated' && e.session?.id === a.s.id);
    assert.equal(late.length, 0);
  });

  test('an attachment from a new folder restarts an idle live process with --add-dir', async () => {
    const a = app();
    await a.send('hello');
    const inside = path.join(a.projectDir, 'pic.png');
    fs.writeFileSync(inside, 'x');
    await a.send('hello', { attachments: [{ path: inside, name: 'pic.png' }] });
    assert.equal(a.starts().length, 1, 'a file in the project folder reuses the process');
    const otherDir = tempDir('elsewhere');
    const outside = path.join(otherDir, 'b.png');
    fs.writeFileSync(outside, 'x');
    await a.send('hello', { attachments: [{ path: outside, name: 'b.png' }] });
    const st = a.starts();
    assert.equal(st.length, 2, 'a new folder needs a new process');
    const args = st[1];
    const i = args.indexOf('--add-dir');
    assert.ok(i >= 0 && args.slice(i).includes(path.dirname(path.resolve(outside))), args.join(' '));
  });
});

describe('qwen CLI turns', () => {
  test('run-finished is sent once per turn', async () => {
    const a = app({ provider: 'ollama' });
    a.store.updateSettings({ localQwenBackend: 'ollama' });
    await a.send('hi');
    await sleep(2500); // the CLI exits after its result; close must not finish the turn again
    assert.equal(a.finished(), 1);
    assert.equal(a.s.status, 'idle');
  });

  test('over the auto-compact threshold: compresses only when the next message comes, then sends it', async () => {
    const a = app({ provider: 'ollama' });
    a.store.updateSettings({ localQwenBackend: 'ollama', autoCompactPct: 40 });
    await a.send('hi');
    a.s.lastContextTokens = 60_000;
    a.s.contextWindowTokens = 128_000;
    await sleep(2500);
    assert.equal(a.s.messages.filter((m) => m.role === 'user').length, 1, 'idle: left alone');
    await a.send('next');
    assert.deepEqual(
      a.s.messages.filter((m) => m.role === 'user').map((m) => m.content),
      ['hi', '/compress', 'next']
    );
    assert.equal(a.finished(), 2, 'none for the compression itself');
    assert.ok(await waitFor(() => a.s.status === 'idle', 10000));
  });
});

/** Loopback fetch (the offline guard replaces the global one). */
const loopbackFetch = ((url: string, init: any = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request(url, { method: init.method || 'GET', headers: init.headers }, (res) => {
      resolve(new Response(Readable.toWeb(res) as any, { status: res.statusCode }));
    });
    req.on('error', (e: any) => reject(Object.assign(new TypeError('fetch failed'), { cause: e })));
    init.signal?.addEventListener('abort', () => req.destroy(new Error('aborted')));
    req.end(init.body);
  })) as unknown as typeof fetch;

describe('direct local chat (Studio)', () => {
  const realFetch = globalThis.fetch;
  const servers: http.Server[] = [];
  after(() => {
    globalThis.fetch = realFetch;
    servers.forEach((s) => s.close());
  });

  async function studio(onModels?: () => void) {
    globalThis.fetch = loopbackFetch;
    const posts: any[] = [];
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        onModels?.();
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'qwen-test' }] }));
        return;
      }
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const parsed = JSON.parse(body);
        posts.push(parsed);
        const last = parsed.messages[parsed.messages.length - 1]?.content || '';
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        if (last.startsWith('SLOW')) {
          chunk({ choices: [{ delta: { content: 'thinking…' } }] });
          return; // stays open until the client aborts
        }
        const text = last.startsWith('Summarise our conversation') ? 'THE SUMMARY' : 'hi';
        chunk({ choices: [{ delta: { content: text } }] });
        chunk({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } });
        res.end('data: [DONE]\n\n');
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const a = app({ provider: 'ollama' });
    const keyFile = path.join(a.dir, 'key.txt');
    fs.writeFileSync(keyFile, 'test-key\n');
    a.store.updateSettings({ localQwenBackend: 'openai', openaiBaseUrl: `http://127.0.0.1:${port}`, openaiKeyFile: keyFile });
    return { ...a, posts };
  }

  test('/clear is handled locally and never sent to the model', async () => {
    const a = await studio();
    await a.send('/clear');
    assert.equal(a.lastAssistant().content, LOCAL_CLEAR_REPLY);
    assert.equal(a.posts.length, 0);
    assert.equal(a.s.status, 'idle');
  });

  test('a second send while a local chat runs is refused, and Stop still reaches the first', async () => {
    const a = await studio();
    const r1 = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'SLOW one' });
    assert.ok(r1.ok, r1.error);
    assert.ok(await waitFor(() => a.posts.length === 1, 10000));
    const r2 = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'two' });
    assert.equal(r2.ok, false);
    assert.match(r2.error || '', /already running/);
    a.runner.interruptSession(a.s.id);
    assert.ok(await waitFor(() => a.s.status === 'idle' && !a.runner.isSessionBusy(a.s.id), 10000));
    await a.send('three');
    assert.equal(a.lastAssistant().content, 'hi');
  });

  test('Stop while the local chat is still checking the server cancels it before any request', async () => {
    let a: Awaited<ReturnType<typeof studio>>;
    a = await studio(() => a.runner.stopSession(a.s.id));
    const r = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'hello' });
    assert.ok(r.ok);
    assert.ok(await waitFor(() => a.finished() > 0, 10000));
    await sleep(200);
    assert.equal(a.posts.length, 0, 'no chat request after Stop');
    assert.equal(a.s.status, 'idle');
    assert.ok(!a.lastAssistant().isError);
  });

  test('/compress summarises without tools; later turns send the summary, not the old messages', async () => {
    const a = await studio();
    await a.send('hello there');
    await a.send('/compress');
    assert.equal(a.lastAssistant().content, 'THE SUMMARY');
    const compressPost = a.posts[1];
    assert.equal(compressPost.tools, undefined, 'no tools while compressing');
    await a.send('next question');
    const last = a.posts[2];
    assert.match(last.messages[0].content, /THE SUMMARY/);
    const contents = last.messages.slice(1).map((m: any) => m.content);
    assert.deepEqual(contents, ['next question']);
  });
});
