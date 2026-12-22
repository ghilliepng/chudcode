// Remote (phone) server: value allowlists, attachment and image path checks, DNS-rebinding guard,
// CORS. The tunnel is never started; the HTTP tests listen on loopback only.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { RemoteControlService } from '../../electron/remoteServer';
import { LocalStore } from '../../electron/store';
import { DEFAULT_REMOTE_CONTROL } from '../../shared/pricing';
import type { ChatFileAttachment, SendMessageRequest, Session } from '../../shared/types';
import { tempDir } from '../helpers/tmp';

const store = new LocalStore(tempDir('data'));
const projectDir = tempDir('project');
const outsideDir = tempDir('outside');
const staticDir = path.join(tempDir('static'), 'dist-mobile');
fs.mkdirSync(staticDir, { recursive: true });
fs.writeFileSync(path.join(staticDir, 'index.html'), '<title>mobile</title>');
fs.writeFileSync(path.join(staticDir, '..', 'secret.txt'), 'TOP-SECRET');
const project = store.addProject(projectDir);

const sends: SendMessageRequest[] = [];
const runner = {
  sendMessage: async (req: SendMessageRequest) => {
    sends.push(req);
    return { ok: true };
  },
  stopSession: () => {},
};
const service = new RemoteControlService(store, runner as never, () => {}, staticDir);

type Api = { status: number; json?: any; binary?: { data: Buffer; mime: string } };
const inner = service as unknown as {
  routeApi: (method: string, pathname: string, url: URL, body: Record<string, unknown>) => Promise<Api>;
  sanitizeRemoteAttachments: (raw: unknown) => ChatFileAttachment[] | undefined;
  isAllowedHost: (req: unknown) => boolean;
  getCorsHeaders: (req: unknown) => Record<string, string>;
  startHttpServer: (host: string, port: number) => Promise<void>;
  stopHttpServer: () => Promise<void>;
  server: http.Server;
  tunnelUrl: string | null;
};
const api = (method: string, url: string, body: Record<string, unknown> = {}) => {
  const u = new URL(url, 'http://127.0.0.1');
  return inner.routeApi(method, u.pathname, u, body);
};

const HOSTILE = {
  provider: 'evil',
  model: '--dangerously-skip-permissions',
  effort: 'max; calc',
  permissionMode: 'bypassPermissions',
};

describe('allowlisted settings', () => {
  test('creating a session replaces unknown values with safe defaults', async () => {
    const res = await api('POST', '/api/sessions', { projectId: project.id, ...HOSTILE });
    assert.equal(res.status, 201);
    const s = res.json.session as Session;
    assert.deepEqual([s.provider, s.model, s.effort, s.permissionMode], ['claude', 'claude-opus-5-6', 'high', 'auto']);
  });

  test('every listed permission mode is accepted', async () => {
    for (const permissionMode of ['auto', 'acceptEdits', 'manual', 'plan']) {
      const res = await api('POST', '/api/sessions', { projectId: project.id, permissionMode });
      assert.equal(res.json.session.permissionMode, permissionMode);
    }
  });

  test('patching ignores unknown values and non-strings', async () => {
    const s = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku', effort: 'low', permissionMode: 'plan' });
    for (const body of [HOSTILE, { permissionMode: ['auto'], model: { toString: 'x' }, effort: 3 }, { model: 'a b' }, { permissionMode: '__proto__' }]) {
      const res = await api('PATCH', `/api/sessions/${s.id}`, body);
      assert.equal(res.status, 200);
      const now = store.getSession(s.id)!;
      assert.deepEqual([now.provider, now.model, now.effort, now.permissionMode], ['claude', 'haiku', 'low', 'plan']);
    }
    await api('PATCH', `/api/sessions/${s.id}`, { model: 'claude-opus-5-5[1m]', permissionMode: 'acceptEdits' });
    assert.equal(store.getSession(s.id)!.model, 'claude-opus-5-5[1m]');
    assert.equal(store.getSession(s.id)!.permissionMode, 'acceptEdits');
  });

  test('a chat on max is not lowered by the phone', async () => {
    const s = store.createSession({ projectId: project.id, provider: 'claude', model: 'claude-opus-5-6', effort: 'max', permissionMode: 'plan' });
    const res = await api('PATCH', `/api/sessions/${s.id}`, { effort: 'max', permissionMode: 'auto' });
    assert.equal(res.status, 200);
    assert.equal(store.getSession(s.id)!.effort, 'max');
  });

  test('control characters are stripped from titles', async () => {
    const s = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
    await api('PATCH', `/api/sessions/${s.id}`, { title: 'a\u0000b\nc' });
    assert.equal(store.getSession(s.id)!.title, 'a b c');
  });

  test('sending passes no unknown override to the runner', async () => {
    const s = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
    sends.length = 0;
    await api('POST', `/api/sessions/${s.id}/send`, { prompt: 'hi', ...HOSTILE, attachments: [{ path: path.join(outsideDir, 'x') }] });
    assert.equal(sends.length, 1);
    const { provider, model, effort, permissionMode, attachments } = sends[0];
    assert.deepEqual([provider, model, effort, permissionMode, attachments], [undefined, undefined, undefined, undefined, undefined]);
  });
});

describe('sanitizeRemoteAttachments', () => {
  const dir = path.join(store.getDataDir(), 'attachments');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  const inside = path.join(dir, 'photo.png');
  fs.writeFileSync(inside, 'png');
  const outside = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outside, 'secret');
  fs.writeFileSync(path.join(store.getDataDir(), 'near.txt'), 'x');
  const run = (...paths: unknown[]) => inner.sanitizeRemoteAttachments(paths.map((p) => ({ path: p })));

  test('keeps uploaded files and recomputes their metadata', () => {
    assert.deepEqual(inner.sanitizeRemoteAttachments([{ path: inside, name: '../../lie', size: 999, isImage: false }]), [
      { path: inside, name: 'photo.png', size: 3, isImage: true },
    ]);
  });

  test('refuses everything that is not a file in the attachments folder', () => {
    for (const bad of [
      outside,
      path.join(dir, '..', 'near.txt'),
      path.join(dir, 'sub'),
      path.join(dir, 'missing.png'),
      '\\\\server\\share\\a.png',
      '',
      42,
      null,
    ]) {
      assert.equal(run(bad), undefined, String(bad));
    }
    assert.equal(inner.sanitizeRemoteAttachments('nope'), undefined);
    assert.equal(inner.sanitizeRemoteAttachments([null, 'str']), undefined);
  });

  test('refuses a junction / symlink that escapes the attachments folder', () => {
    const link = path.join(dir, 'link');
    fs.symlinkSync(outsideDir, link, 'junction');
    assert.ok(fs.existsSync(path.join(link, 'secret.txt')), 'premise: the link reaches the outside file');
    assert.equal(run(path.join(link, 'secret.txt')), undefined);
  });

  test('takes at most 20', () => {
    assert.equal(run(...Array(30).fill(inside))!.length, 20);
  });
});

describe('/api/image', () => {
  fs.writeFileSync(path.join(projectDir, 'ok.png'), 'inside');
  fs.writeFileSync(path.join(projectDir, 'notes.txt'), 'text');
  fs.writeFileSync(path.join(outsideDir, 'private.png'), 'outside');
  const image = (p: string) => api('GET', `/api/image?path=${encodeURIComponent(p)}`);

  test('serves an image inside a project', async () => {
    const res = await image(path.join(projectDir, 'ok.png'));
    assert.equal(res.status, 200);
    assert.equal(res.binary!.data.toString(), 'inside');
  });

  test('refuses outside paths, traversal, non-images and UNC paths', async () => {
    assert.equal((await image(path.join(outsideDir, 'private.png'))).status, 403);
    assert.equal((await image(path.join(projectDir, '..', path.basename(outsideDir), 'private.png'))).status, 403);
    assert.equal((await image(path.join(projectDir, 'notes.txt'))).status, 404);
    assert.equal((await image('\\\\server\\share\\a.png')).status, 404);
  });

  test('refuses a junction / symlink in a project that points outside it', async () => {
    const link = path.join(projectDir, 'escape');
    fs.symlinkSync(outsideDir, link, 'junction');
    const res = await image(path.join(link, 'private.png'));
    assert.equal(res.status, 403);
    assert.equal(res.binary, undefined);
  });
});

describe('isAllowedHost (DNS rebinding guard)', () => {
  const host = (h: string | undefined) => inner.isAllowedHost({ headers: { host: h } });

  test('allows loopback, tunnel and Tailscale names', () => {
    for (const h of ['127.0.0.1', '127.0.0.1:8787', 'localhost:1', 'LOCALHOST', '[::1]:8787', 'abc-def.trycloudflare.com', 'pc.tail1234.ts.net']) {
      assert.equal(host(h), true, h);
    }
  });

  test('refuses other hosts and look-alikes', () => {
    for (const h of [undefined, '', 'evil.example', '127.0.0.1.evil.example', 'localhost.evil.example', 'eviltrycloudflare.com', 'x.trycloudflare.com.evil.example', 'ts.net.evil.example', '192.168.1.20:8787', 'bad host', '127.0.0.1@evil.example']) {
      assert.equal(host(h), false, String(h));
    }
  });

  test('allows the current custom tunnel host only while it is set', () => {
    inner.tunnelUrl = 'https://my-tunnel.example.test';
    assert.equal(host('my-tunnel.example.test'), true);
    inner.tunnelUrl = null;
    assert.equal(host('my-tunnel.example.test'), false);
  });
});

describe('CORS', () => {
  const headers = (origin?: string) => inner.getCorsHeaders({ headers: origin === undefined ? {} : { origin } });
  const allowed = (origin: string) => headers(origin)['Access-Control-Allow-Origin'];
  beforeEach(() => {
    inner.tunnelUrl = null;
    store.updateSettings({ remoteControl: { ...DEFAULT_REMOTE_CONTROL, connect: undefined } });
  });

  test('echoes only trusted origins, never "*"', () => {
    for (const o of ['http://127.0.0.1:5173', 'http://localhost']) {
      assert.equal(allowed(o), o);
      assert.equal(headers(o).Vary, 'Origin');
    }
  });

  test('sends no CORS headers for other origins', () => {
    for (const o of [
      'https://evil.example',
      'null',
      'file://',
      'http://localhost.evil.example',
      'https://other.example.workers.dev',
      'http://connect.example.test',
      'https://other.connect.example.test',
      'https://random.trycloudflare.com',
      'not a url',
    ]) {
      assert.deepEqual(headers(o), {}, o);
    }
    assert.deepEqual(headers(undefined), {});
  });

  test('allows the configured Chud Connect and tunnel origins', () => {
    assert.deepEqual(headers('https://connect.example.test'), {});
    store.updateSettings({ remoteControl: { ...DEFAULT_REMOTE_CONTROL, connect: { serverUrl: 'connect.example.test/' } as never } });
    assert.equal(allowed('https://connect.example.test'), 'https://connect.example.test');
    inner.tunnelUrl = 'https://abc.trycloudflare.com/';
    assert.equal(allowed('https://abc.trycloudflare.com'), 'https://abc.trycloudflare.com');
  });

  test('a plain-http remote Chud Connect server is not trusted', () => {
    store.updateSettings({ remoteControl: { ...DEFAULT_REMOTE_CONTROL, connect: { serverUrl: 'http://connect.example.test' } as never } });
    assert.deepEqual(headers('http://connect.example.test'), {});
  });
});

describe('over HTTP (loopback)', () => {
  let port = 0;
  before(async () => {
    await inner.startHttpServer('127.0.0.1', 0);
    port = (inner.server.address() as AddressInfo).port;
  });
  after(() => inner.stopHttpServer());

  const request = (url: string, headers: Record<string, string> = {}, method = 'GET') =>
    new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      http
        .request({ host: '127.0.0.1', port, path: url, method, headers }, (res) => {
          let body = '';
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve({ status: res.statusCode || 0, body, headers: res.headers }));
        })
        .on('error', reject)
        .end();
    });

  test('a foreign Host header gets 421', async () => {
    assert.equal((await request('/', { host: 'evil.example' })).status, 421);
    assert.equal((await request('/api/state', { host: 'evil.example' })).status, 421);
  });

  test('plain API calls are refused: everything but pairing must be end-to-end encrypted', async () => {
    for (const url of ['/api/state', '/api/health', '/api/sessions', '/api/image?path=x']) {
      const res = await request(url);
      assert.equal(res.status, 401, url);
      assert.match(res.body, /e2e_required/);
    }
    assert.equal((await request('/api/pair/start', {}, 'POST')).status, 401);
    assert.equal((await request('/api/pair/start', { authorization: 'Bearer wrong' }, 'POST')).status, 401);
  });

  test('a preflight from a foreign origin gets no CORS permission', async () => {
    const res = await request('/api/e2e', { origin: 'https://evil.example' }, 'OPTIONS');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  });

  test('static files cannot be read from outside dist-mobile', async () => {
    assert.match((await request('/')).body, /mobile/);
    for (const url of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/..%5csecret.txt', '//..%2f..%2fsecret.txt']) {
      const res = await request(url);
      assert.doesNotMatch(res.body, /TOP-SECRET/, url);
    }
    assert.equal((await request('/..%2fsecret.txt')).status, 403);
  });
});
