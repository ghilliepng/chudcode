// Phone path: a session update is serialised once and shared by every phone (each still seals it with
// its own key and sequence number), the wire format is unchanged, a session's own events come after
// its latest state, and big sessions use the same size-based interval as the window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import { RemoteControlService } from '../../electron/remoteServer';
import { LocalStore } from '../../electron/store';
import { aad, encodeMeta, openEnvelope, sealEnvelope, sealEnvelopeEncoded } from '../../shared/e2e';
import type { Session, StreamEventPayload } from '../../shared/types';
import { tempDir } from '../helpers/tmp';

const OPEN = 1;

function makeService() {
  const dir = tempDir('remote-share');
  const staticDir = path.join(dir, 'static');
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<title>mobile</title>');
  const store = new LocalStore(path.join(dir, 'data'));
  const runner = { sendMessage: async () => ({ ok: true }), stopSession: () => {} };
  return new RemoteControlService(store, runner as never, () => {}, staticDir);
}

async function makeClient(service: RemoteControlService, id: string) {
  const key = (await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])) as CryptoKey;
  const sent: Buffer[] = [];
  const ws = {
    readyState: OPEN,
    bufferedAmount: 0,
    send: (data: Buffer, cb?: () => void) => {
      sent.push(data);
      setImmediate(() => cb?.());
    },
    terminate: () => {
      ws.readyState = 3;
    },
  };
  const client = {
    id,
    ws,
    deviceId: `dev-${id}`,
    deviceLabel: id,
    ip: '127.0.0.1',
    connectedAt: Date.now(),
    alive: true,
    key,
    connNonce: `nonce-${id}`,
    sendSeq: 0,
    recvSeq: 0,
    sendChain: Promise.resolve(),
    recvChain: Promise.resolve(),
    outbox: [],
    latestSessions: new Map(),
    pumping: false,
    backedUpSince: 0,
  };
  (service as unknown as { clients: Map<string, unknown> }).clients.set(id, client);
  const decode = async () => {
    const out: any[] = [];
    for (let i = 0; i < sent.length; i++) {
      const { meta } = await openEnvelope(key, aad.wsFrame(client.deviceId, client.connNonce, 'down', i), new Uint8Array(sent[i]));
      out.push(meta);
    }
    return out;
  };
  return { client, ws, sent, decode };
}

const sessionWith = (id: string, text: string, extraMessages = 0): Session =>
  ({
    id,
    title: id,
    status: 'running',
    messages: [{ id: 'm', role: 'assistant', content: text }, ...Array.from({ length: extraMessages }, (_, i) => ({ id: `x${i}`, role: 'user', content: '' }))],
  }) as unknown as Session;

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('sealEnvelopeEncoded produces the same wire format as sealEnvelope', async () => {
  const key = (await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])) as CryptoKey;
  const meta = { type: 'stream', event: { type: 'session-updated', session: { id: 's', t: 'ü 😀  ' } } };
  const body = new Uint8Array([1, 2, 3]);
  const a = await sealEnvelope(key, 'aad', meta, body);
  const b = await sealEnvelopeEncoded(key, 'aad', encodeMeta(meta), body);
  assert.equal(a.length, b.length);
  assert.equal(a[0], b[0], 'same version byte');
  const oa = await openEnvelope(key, 'aad', a);
  const ob = await openEnvelope(key, 'aad', b);
  assert.deepEqual(ob.meta, oa.meta);
  assert.deepEqual([...ob.body], [...oa.body]);
});

test('one session update is serialised once for all phones, and each phone can decrypt it', async () => {
  const service = makeService();
  const p1 = await makeClient(service, 'p1');
  const p2 = await makeClient(service, 'p2');
  const p3 = await makeClient(service, 'p3');
  const realStringify = JSON.stringify;
  let sessionStringifies = 0;
  JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
    if ((value as { event?: { type?: string } })?.event?.type === 'session-updated') sessionStringifies++;
    return (realStringify as (...a: unknown[]) => string)(value, ...rest);
  }) as typeof JSON.stringify;
  try {
    service.forwardStreamEvent({ type: 'session-updated', session: sessionWith('s1', 'hello') } as StreamEventPayload);
    await settle(200);
  } finally {
    JSON.stringify = realStringify;
  }
  assert.equal(sessionStringifies, 1, 'serialised once, not once per phone');
  for (const p of [p1, p2, p3]) {
    const frames = await p.decode(); // fails if any phone's frame is not sealed with its own key / aad
    assert.equal(frames.length, 1);
    assert.equal(frames[0].event.session.messages[0].content, 'hello');
  }
});

test("an event about a session flushes only that session's update, before the event", async () => {
  const service = makeService();
  const { decode } = await makeClient(service, 'p1');
  service.forwardStreamEvent({ type: 'session-updated', session: sessionWith('a', 'a-final') } as StreamEventPayload);
  service.forwardStreamEvent({ type: 'session-updated', session: sessionWith('b', 'b-partial', 2000) } as StreamEventPayload);
  service.forwardStreamEvent({ type: 'run-finished', sessionId: 'a' } as StreamEventPayload);
  await settle(100);
  const early = (await decode()).map((f) => f.event?.type === 'session-updated' ? `upd:${f.event.session.id}` : f.event?.type);
  assert.deepEqual(early, ['upd:a', 'run-finished'], 'b (a big session) is still waiting for its own window');
  await settle(400);
  const all = (await decode()).map((f) => f.event?.type === 'session-updated' ? `upd:${f.event.session.id}` : f.event?.type);
  assert.deepEqual(all, ['upd:a', 'run-finished', 'upd:b']);
});

test('big sessions refresh phones on the same slower interval as the window', async () => {
  const service = makeService();
  const { sent } = await makeClient(service, 'p1');
  service.forwardStreamEvent({ type: 'session-updated', session: sessionWith('big', 'x', 2000) } as StreamEventPayload);
  await settle(120);
  assert.equal(sent.length, 0, 'a >1,500-item session waits 300 ms, not 60 ms');
  await settle(350);
  assert.equal(sent.length, 1);
});
