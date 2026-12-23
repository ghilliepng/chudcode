import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { test } from 'node:test';
import { tempDir } from '../helpers/tmp';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { RaidenBridge, RAIDEN_BRIDGE_FILE, raidenThreadPermissions } from '../../electron/raidenBridge';
import type { Session, Project } from '../../shared/types';

async function main() {
  const dir = tempDir('raiden-bridge-test');
  const file = path.join(dir, RAIDEN_BRIDGE_FILE);
  let enabled = false;
  let creates = 0, sends = 0, revokes = 0;
  const projects = [{ id: 'project-one', name: 'private-folder', displayName: 'Demo', path: 'private-path', createdAt: 1 }] as Project[];
  const sessions: Session[] = [];
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+pC8cAAAAASUVORK5CYII=", "base64");
  const bridge = new RaidenBridge({
    dataDir: dir, enabled: () => enabled, projects: () => projects, sessions: () => sessions,
    getSession: id => sessions.find(s => s.id === id),
    create: req => {
      creates++;
      assert.equal(req.permissionMode, 'manual');
      assert.equal(req.effort, 'low');
      const s = { ...req, id: 'thread-' + creates, status: 'idle', updatedAt: 1, messages: [] } as Session;
      sessions.push(s); return s;
    },
    send: async (id, message, queue, attachments) => { sends++; assert.equal(id, 'thread-1'); assert.equal(message, 'Reply OK'); if (attachments) { assert.equal(attachments.length, 1); assert.equal(attachments[0].isImage, true); assert.equal(attachments[0].name, 'test.png'); assert.ok(fs.readFileSync(attachments[0].path).equals(png)); } return { ok: true, delivery: queue ? 'queued' : 'delivered', messageId: 'receipt' }; },
    revokeQueued: () => { revokes++; },
    models: provider => provider === 'claude' ? ['demo-model'] : [],
  });
  // Test the shipped client asynchronously against the real bridge, never a real provider or store.
  const cli = (cmd: string[], input?: unknown) => new Promise<any>((resolve, reject) => {
    const proc = spawn(process.execPath, [path.resolve(process.cwd(), 'scripts/raiden-ctl.mjs'), ...cmd], {
      env: { ...process.env, CHUD_RAIDEN_DATA_DIR: dir }, stdio: ['pipe','pipe','pipe'], windowsHide: true,
    });
    let out = ''; proc.stdout.on('data', c => { out += c.toString(); });
    proc.on('error', reject);
    proc.on('exit', () => { try { resolve(JSON.parse(out)); } catch { reject(new Error('Invalid client response')); } });
    proc.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  });
  try {
    await bridge.sync(false);
    assert.equal(fs.existsSync(file), false);
    assert.equal((await cli(['threads'])).ok, false);
    enabled = true; await bridge.sync(true);
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const base = 'http://127.0.0.1:' + cfg.port;
    const probe = (url: string, options: http.RequestOptions = {}, payload?: string) => new Promise<{status: number}>( (resolve,reject) => { const r = http.request(url, options, res => { res.resume(); res.on('end', () => resolve({status: res.statusCode || 0})); }); r.on('error',reject); r.end(payload); });
    assert.equal((await probe(base + '/v1/projects')).status, 403);
    assert.equal((await probe(base + '/v1/projects', { headers: { Authorization: 'Bearer '+cfg.token, Origin: 'http://evil.example' } })).status, 403);
    assert.deepEqual((await cli(['projects'])).projects, [{ id: 'project-one', name: 'Demo' }]);
    assert.deepEqual((await cli(['models'])).models.claude, ['demo-model']);
    const request = { requestId: 'create-one', projectId: 'project-one', title: 'Test', provider: 'claude', model: 'demo-model', effort: 'low', permissionMode: 'auto' };
    const made = await cli(['create'], request); assert.equal(made.ok, true);
    assert.equal((await cli(['create'], request)).thread.id, made.thread.id);
    assert.equal(creates, 1);
    assert.equal((await cli(['create'], { ...request, title: 'Different' })).ok, false);
    assert.equal((await cli(['create'], { ...request, requestId: 'bad-project', projectId: 'missing' })).ok, false);
    assert.equal((await cli(['threads'])).threads[0].title, 'Test');
    assert.equal((await cli(['thread', 'thread-1'])).thread.id, 'thread-1');
    const send = { requestId: 'send-one', threadId: 'thread-1', message: 'Reply OK', queueIfBusy: false };
    assert.equal((await cli(['send'], send)).delivery, 'delivered');
    assert.equal((await cli(['send'], send)).delivery, 'delivered');
    assert.equal(sends, 1);
    assert.equal((await cli(['send'], { ...send, requestId: 'send-two', queueIfBusy: true })).delivery, 'queued');
    assert.equal(sends, 2);
    const imagePath = path.join(dir, 'test.png');
    fs.writeFileSync(imagePath, png);
    assert.equal((await cli(['send'], {...send, requestId:'image-one', imagePaths:[imagePath]})).delivery, 'delivered');
    assert.equal(sends, 3);
    assert.equal((await cli(['send'], {...send, requestId:'bad-image', images:[{name:'test.png',base64Data:Buffer.from('not an image').toString('base64')}]})).ok, false);
    assert.equal((await cli(['send'], {...send, requestId:'queued-image', queueIfBusy:true, imagePaths:[imagePath]})).ok, false);
    assert.equal(sends, 3);
    sessions[0].archived = true;
    assert.equal((await cli(['send'], { ...send, requestId: 'archive' })).ok, false);
    assert.equal((await probe(base + '/v1/delete', { method: 'POST', headers: { Authorization: 'Bearer '+cfg.token, 'Content-Type': 'application/json' }, }, '{}')).status, 404);
    enabled = false; await bridge.sync(false);
    assert.equal(fs.existsSync(file), false); assert.ok(revokes >= 2);
    assert.equal((await cli(['threads'])).ok, false);
    enabled = true; await bridge.sync(true);
    assert.notEqual(JSON.parse(fs.readFileSync(file, 'utf8')).token, cfg.token);
  } finally { enabled = false; await bridge.sync(false); }
  console.log('Raiden bridge: real HTTP/client, authentication, origin, opt-in, permissions, duplicate requests and revoke passed.');
}
test('Raiden bridge authenticates the local client and deduplicates mutations', main);

 test('Only owner opt-in changes new-thread provider defaults', () => {
  for (const provider of ['claude','antigravity','codex'] as const) {
    assert.deepEqual(raidenThreadPermissions(provider, false), { permissionMode: 'manual', codexFullAccess: false });
    assert.deepEqual(raidenThreadPermissions(provider, true), { permissionMode: 'auto', codexFullAccess: provider === 'codex' });
  }
});
