/**
 * Chud Code Remote end-to-end encryption (protocol v1).
 *
 * Shared by the desktop (Electron main, Node WebCrypto) and Chud Code Mobile (browser WebCrypto).
 *
 * Pairing (once per phone, approved on the PC):
 *   1. phone -> PC  start   { commit = SHA-256("chud-pair-commit-v1" | devicePub | deviceNonce) }
 *      PC   -> phone        { pairId, pcPub }
 *   2. phone -> PC  reveal  { devicePub, deviceNonce }   (PC checks it matches the commitment)
 *   3. Both sides show the same 6-digit code = SHA-256(pairId | pcPub | devicePub | deviceNonce).
 *      The user approves on the PC only if the codes match. Because the phone committed to its key
 *      before seeing the PC's, a man-in-the-middle (e.g. the tunnel relay) can't grind keys to make
 *      the codes collide; it gets a single 1-in-a-million guess.
 *   4. deviceKey = HKDF-SHA256(ECDH-P256(shared), salt = pairId, info = "chud-e2e-v1 device key").
 *
 * Traffic: every API request/response and WebSocket frame is AES-256-GCM encrypted with the device
 * key. The tunnel only ever sees ciphertext. Requests carry a timestamp + random nonce (replay
 * protection), responses are bound to the request nonce, and WebSocket frames are bound to the
 * connection nonce, direction and a strictly increasing sequence number.
 */

export const E2E_VERSION = 1;
export const E2E_MAX_SKEW_MS = 5 * 60 * 1000;
export const E2E_NONCE_TTL_MS = 11 * 60 * 1000;
export const PAIRING_TTL_MS = 3 * 60 * 1000;

type Bytes = Uint8Array<ArrayBuffer>;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function subtle(): SubtleCrypto {
  const c = globalThis.crypto;
  if (!c?.subtle) throw new Error('WebCrypto is unavailable (a secure https:// context is required).');
  return c.subtle;
}

export function newBytes(length: number): Bytes {
  return new Uint8Array(new ArrayBuffer(length));
}

export function toBytes(input: ArrayBuffer | ArrayBufferView | string): Bytes {
  if (typeof input === 'string') {
    const enc = textEncoder.encode(input);
    const out = newBytes(enc.length);
    out.set(enc);
    return out;
  }
  const view =
    input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  const out = newBytes(view.length);
  out.set(view);
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Bytes {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = newBytes(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function randomBytes(length: number): Bytes {
  const out = newBytes(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function b64uEncode(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function b64uDecode(str: string): Bytes {
  const norm = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(norm + '='.repeat((4 - (norm.length % 4)) % 4));
  const out = newBytes(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomId(byteLength = 16): string {
  return b64uEncode(randomBytes(byteLength));
}

export async function sha256(...parts: Uint8Array[]): Promise<Bytes> {
  return toBytes(await subtle().digest('SHA-256', concatBytes(...parts)));
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------------------------

export async function generatePairingKeyPair(): Promise<CryptoKeyPair> {
  // Private key is non-extractable: it can be used for ECDH but never read out.
  return (await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
    'deriveBits',
  ])) as CryptoKeyPair;
}

export async function exportPublicKey(key: CryptoKey): Promise<Bytes> {
  return toBytes(await subtle().exportKey('raw', key));
}

export async function pairingCommitment(devicePub: Uint8Array, deviceNonce: Uint8Array): Promise<Bytes> {
  return sha256(toBytes('chud-pair-commit-v1|'), devicePub, deviceNonce);
}

/** Six-digit short authentication string shown on both screens, formatted "123 456". */
export async function pairingCode(
  pairId: string,
  pcPub: Uint8Array,
  devicePub: Uint8Array,
  deviceNonce: Uint8Array
): Promise<string> {
  const h = await sha256(toBytes(`chud-pair-code-v1|${pairId}|`), pcPub, devicePub, deviceNonce);
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  const digits = String(n % 1_000_000).padStart(6, '0');
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/** Derives the 32-byte long-term device key from our private key and the peer's public key. */
export async function deriveDeviceKeyBytes(
  ownPrivateKey: CryptoKey,
  peerPublicRaw: Uint8Array,
  pairId: string
): Promise<Bytes> {
  const peer = await subtle().importKey(
    'raw',
    toBytes(peerPublicRaw),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const shared = await subtle().deriveBits({ name: 'ECDH', public: peer }, ownPrivateKey, 256);
  const hkdfKey = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  const bits = await subtle().deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toBytes(pairId),
      info: toBytes('chud-e2e-v1 device key'),
    },
    hkdfKey,
    256
  );
  return toBytes(bits);
}

export async function importDeviceKey(raw: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey('raw', toBytes(raw), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

// ---------------------------------------------------------------------------------------------
// Envelopes: [version:1][iv:12][AES-GCM(u32 metaLen | meta JSON | body bytes)]
// ---------------------------------------------------------------------------------------------

export const aad = {
  request: (deviceId: string) => `chud-e2e-v1|req|${deviceId}`,
  response: (deviceId: string, requestNonce: string) => `chud-e2e-v1|res|${deviceId}|${requestNonce}`,
  wsOpen: (deviceId: string) => `chud-e2e-v1|ws-open|${deviceId}`,
  wsFrame: (deviceId: string, connNonce: string, dir: 'up' | 'down', seq: number) =>
    `chud-e2e-v1|ws|${deviceId}|${connNonce}|${dir}|${seq}`,
};

export async function sealEnvelope(
  key: CryptoKey,
  aadText: string,
  meta: unknown,
  body?: Uint8Array
): Promise<Bytes> {
  return sealEnvelopeEncoded(key, aadText, encodeMeta(meta), body);
}

/** The meta part of an envelope as bytes (UTF-8 JSON), for sealing the same meta under several keys. */
export function encodeMeta(meta: unknown): Bytes {
  return toBytes(JSON.stringify(meta));
}

/**
 * sealEnvelope with the meta already encoded by encodeMeta (same output format): one multi-MB
 * session update is serialised once and sealed per phone.
 */
export async function sealEnvelopeEncoded(
  key: CryptoKey,
  aadText: string,
  metaBytes: Uint8Array,
  body?: Uint8Array
): Promise<Bytes> {
  const header = newBytes(4);
  new DataView(header.buffer).setUint32(0, metaBytes.length, false);
  const plaintext = concatBytes(header, metaBytes, body || newBytes(0));
  const iv = randomBytes(12);
  const ct = await subtle().encrypt(
    { name: 'AES-GCM', iv, additionalData: toBytes(aadText) },
    key,
    plaintext
  );
  return concatBytes(Uint8Array.of(E2E_VERSION), iv, new Uint8Array(ct));
}

export async function openEnvelope<M = Record<string, unknown>>(
  key: CryptoKey,
  aadText: string,
  data: Uint8Array
): Promise<{ meta: M; body: Bytes }> {
  if (data.length < 1 + 12 + 16 + 4 || data[0] !== E2E_VERSION) {
    throw new Error('Malformed encrypted envelope');
  }
  const iv = toBytes(data.subarray(1, 13));
  const ct = toBytes(data.subarray(13));
  const plain = toBytes(
    await subtle().decrypt({ name: 'AES-GCM', iv, additionalData: toBytes(aadText) }, key, ct)
  );
  const metaLen = new DataView(plain.buffer).getUint32(0, false);
  if (metaLen > plain.length - 4) throw new Error('Malformed encrypted envelope');
  const meta = JSON.parse(textDecoder.decode(plain.subarray(4, 4 + metaLen))) as M;
  return { meta, body: toBytes(plain.subarray(4 + metaLen)) };
}

export function decodeText(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

/** Request metadata carried inside every encrypted API call. */
export interface E2ERequestMeta {
  m: string; // HTTP method
  p: string; // path + query, e.g. /api/sessions/abc?x=1
  ts: number; // sender clock (ms)
  n: string; // random nonce (replay protection + response binding)
}

export interface E2EResponseMeta {
  s: number; // status code
  t: string; // content type
  serverTime?: number;
}

export interface E2EWsOpenMeta {
  ts: number;
  n: string; // connection nonce
}
