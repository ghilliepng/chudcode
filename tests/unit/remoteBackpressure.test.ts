// A slow phone must not make the PC queue unbounded data (each session update can be several MB):
// unsent updates for a session collapse to the latest one, writing pauses while the socket is backed
// up, frames keep their sequence order, and a phone stuck for too long is dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import { RemoteControlService } from '../../electron/remoteServer';
import { LocalStore } from '../../electron/store';
import { aad, openEnvelope } from '../../shared/e2e';
import type { Session, StreamEventPayload } from '../../shared/types';
import { tempDir } from '../helpers/tmp';

const OPEN = 1;

function makeService() {
  const dir = tempDir('remote-bp');
  const staticDir = path.join(dir, 'static');
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<title>mobile</title>');
  const store = new LocalStore(path.join(dir, 'data'));
  const runner = { sendMessage: async () => ({ ok: true }), stopSession: () => {} };
  return new RemoteControlService(store, runner as never, () => {}, staticDir);
}

async function makeClient(service: RemoteControlService) {
  const key = (await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])) as CryptoKey;
  const sent: Buffer[] = [];
  let terminated = false;
  const ws = {
    readyState: OPEN,
    bufferedAmount: 0,
    send: (data: Buffer, cb?: () => void) => {
      sent.push(data);
      setImmediate(() => cb?.());
    },
    terminate: () => {
      terminated = true;
      ws.readyState = 3;
    },
  };
  const client = {
    id: 'c1',
    ws,
    deviceId: 'dev1',
    deviceLabel: 'phone',
    ip: '127.0.0.1',
    connectedAt: Date.now(),
    alive: true,
    key,
    connNonce: 'nonce1',
    sendSeq: 0,
    recvSeq: 0,
    sendChain: Promise.resolve(),
    recvChain: Promise.resolve(),
    outbox: [],
    latestSessions: new Map(),
    pumping: false,
    backedUpSince: 0,
  };
  (service as unknown as { clients: Map<string, unknown> }).clients.set(client.id, client);
  const decode = async () => {
    const out: any[] = [];
    for (let i = 0; i < sent.length; i++) {
      const { meta } = await openEnvelope(key, aad.wsFrame('dev1', 'nonce1', 'down', i), new Uint8Array(sent[i]));
      out.push(meta);
    }
    return out;
  };
  return { client, ws, sent, decode, isTerminated: () => terminated };
}

const sessionWith = (id: string, text: string): Session =>
  ({ id, title: id, status: 'running', messages: [{ id: 'm', role: 'assistant', content: text }] }) as unknown as Session;

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a backed-up phone keeps one pending update per session, then gets the latest', async () => {
  const service = makeService();
  const { client, ws, decode } = await makeClient(service);
  ws.bufferedAmount = 50 * 1024 * 1024; // phone not reading
  for (let i = 0; i < 300; i++) {
    service.forwardStreamEvent({ type: 'session-updated', session: sessionWith('s1', `v${i}`) } as StreamEventPayload);
    service.forwardStreamEvent({ type: 'session-updated', session: sessionWith('s2', `w${i}`) } as StreamEventPayload);
    if (i % 50 === 0) await settle(70); // let the 60 ms throttle fire several times
  }
  await settle(150);
  assert.ok(client.outbox.length <= 2, `outbox grew to ${client.outbox.length}`);
  ws.bufferedAmount = 0; // phone catches up
  await settle(400);
  const frames = await decode(); // also proves sequence numbers are in send order
  const last = new Map<string, string>();
  for (const f of frames) if (f.event?.type === 'session-updated') last.set(f.event.session.id, f.event.session.messages[0].content);
  assert.equal(last.get('s1'), 'v299');
  assert.equal(last.get('s2'), 'w299');
  assert.ok(frames.length <= 6, `sent ${frames.length} frames`);
});

test('run-finished arrives after the final text of that session', async () => {
  const service = makeService();
  const { decode } = await makeClient(service);
  service.forwardStreamEvent({ type: 'session-updated', session: sessionWith('s1', 'final') } as StreamEventPayload);
  service.forwardStreamEvent({ type: 'run-finished', sessionId: 's1' } as StreamEventPayload);
  await settle(200);
  const frames = await decode();
  const iText = frames.findIndex((f) => f.event?.type === 'session-updated');
  const iDone = frames.findIndex((f) => f.event?.type === 'run-finished');
  assert.ok(iText >= 0 && iDone > iText, JSON.stringify(frames.map((f) => f.event?.type)));
});

test('a phone stuck past the limit is dropped and its queue freed', async (t) => {
  const service = makeService();
  const { client, ws, isTerminated } = await makeClient(service);
  ws.bufferedAmount = 50 * 1024 * 1024;
  client.backedUpSince = Date.now() - 61_000; // already backed up for over a minute
  t.mock.timers?.reset?.();
  service.forwardStreamEvent({ type: 'run-finished', sessionId: 'x' } as StreamEventPayload);
  await settle(250);
  assert.equal(isTerminated(), true);
  assert.equal(client.outbox.length, 0);
});

test('a phone whose queue of events overflows is dropped', async () => {
  const service = makeService();
  const { client, ws, isTerminated } = await makeClient(service);
  ws.bufferedAmount = 50 * 1024 * 1024;
  for (let i = 0; i < 600; i++) service.forwardStreamEvent({ type: 'run-finished', sessionId: `s${i}` } as StreamEventPayload);
  await settle(50);
  assert.equal(isTerminated(), true);
  assert.equal(client.outbox.length, 0);
});
