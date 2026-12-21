import React, { useEffect, useState } from 'react';
import DOMPurify from 'dompurify';
import {
  PAIRING_TTL_MS,
  aad,
  b64uDecode,
  b64uEncode,
  decodeText,
  deriveDeviceKeyBytes,
  exportPublicKey,
  generatePairingKeyPair,
  importDeviceKey,
  openEnvelope,
  pairingCode,
  pairingCommitment,
  randomBytes,
  randomId,
  sealEnvelope,
  toBytes,
  type E2EResponseMeta,
} from '../../shared/e2e';

// ---------------------------------------------------------------------------------------------
// Key storage: IndexedDB holding non-extractable CryptoKeys (script on the page can use the key
// while the app is open, but can never read the key bytes out).
// ---------------------------------------------------------------------------------------------

export interface StoredDevice {
  pcId: string;
  deviceId: string;
  key: CryptoKey;
  pcName?: string;
  pairedAt: number;
}

const DB_NAME = 'chudcode-e2e';
const STORE = 'devices';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: 'pcId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const r = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(r.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function loadStoredDevice(pcId: string): Promise<StoredDevice | null> {
  try {
    return ((await withStore('readonly', (s) => s.get(pcId))) as StoredDevice | undefined) || null;
  } catch {
    return null;
  }
}

export async function saveStoredDevice(dev: StoredDevice): Promise<void> {
  await withStore('readwrite', (s) => s.put(dev));
}

export async function deleteStoredDevice(pcId: string): Promise<void> {
  try {
    await withStore('readwrite', (s) => s.delete(pcId));
  } catch {
    // ignore
  }
}

export async function clearStoredDevices(): Promise<void> {
  try {
    await withStore('readwrite', (s) => s.clear());
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------------------------
// Encrypted transport
// ---------------------------------------------------------------------------------------------

export class RemoteApiError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly status?: number
  ) {
    super(message);
  }
}

export interface E2EResponse {
  status: number;
  contentType: string;
  body: Uint8Array<ArrayBuffer>;
}

export class E2ETransport {
  private clockOffset = 0;

  constructor(
    public readonly base: string,
    public readonly device: StoredDevice
  ) {}

  get deviceId(): string {
    return this.device.deviceId;
  }

  private now(): number {
    return Date.now() + this.clockOffset;
  }

  async request(method: string, path: string, body?: string | Uint8Array): Promise<E2EResponse> {
    const bodyBytes = body === undefined ? undefined : toBytes(body);
    for (let attempt = 0; attempt < 2; attempt++) {
      const n = randomId(16);
      const sealed = await sealEnvelope(
        this.device.key,
        aad.request(this.deviceId),
        { m: method, p: path, ts: this.now(), n },
        bodyBytes
      );
      const res = await fetch(`${this.base}/api/e2e`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Chud-Device': this.deviceId },
        body: sealed,
        cache: 'no-store',
      });
      if (res.status === 401) {
        const data = (await res.json().catch(() => ({}))) as { code?: string; error?: string };
        throw new RemoteApiError(data.error || 'Not paired', data.code || 'unpaired', 401);
      }
      if (!res.ok) {
        throw new RemoteApiError(`Request failed (${res.status})`, undefined, res.status);
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      // Throws if the response was tampered with or isn't the answer to *this* request.
      const opened = await openEnvelope<E2EResponseMeta>(
        this.device.key,
        aad.response(this.deviceId, n),
        buf
      );
      if (typeof opened.meta.serverTime === 'number') {
        // Authenticated PC clock: keeps our timestamps inside the PC's replay window.
        this.clockOffset = opened.meta.serverTime - Date.now();
      }
      if (opened.meta.s === 409 && attempt === 0) {
        try {
          const err = JSON.parse(decodeText(opened.body)) as { code?: string };
          if (err.code === 'clock_skew') continue;
        } catch {
          // fall through
        }
      }
      return { status: opened.meta.s, contentType: opened.meta.t, body: opened.body };
    }
    throw new RemoteApiError('Phone clock is out of sync with your PC.', 'clock_skew');
  }

  async json<T>(method: string, path: string, body?: string): Promise<T> {
    const r = await this.request(method, path, body);
    let data: (T & { ok?: boolean; error?: string }) | null = null;
    try {
      data = JSON.parse(decodeText(r.body)) as T & { ok?: boolean; error?: string };
    } catch {
      // non-JSON
    }
    if (r.status >= 400) {
      throw new RemoteApiError(data?.error || `Request failed (${r.status})`, undefined, r.status);
    }
    return data as T;
  }

  async openSocketUrl(): Promise<{ url: string; connNonce: string }> {
    const n = randomId(16);
    const sealed = await sealEnvelope(this.device.key, aad.wsOpen(this.deviceId), { ts: this.now(), n });
    const parsed = new URL(this.base || window.location.origin);
    const proto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    return {
      url: `${proto}//${parsed.host}/ws?d=${encodeURIComponent(this.deviceId)}&a=${b64uEncode(sealed)}`,
      connNonce: n,
    };
  }

  async openSocketFrame<T>(connNonce: string, seq: number, data: ArrayBuffer): Promise<T> {
    const { meta } = await openEnvelope<T>(
      this.device.key,
      aad.wsFrame(this.deviceId, connNonce, 'down', seq),
      new Uint8Array(data)
    );
    return meta;
  }
}

// ---------------------------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------------------------

export async function fetchPairInfo(base: string, token: string): Promise<{ pcId: string; name: string }> {
  const res = await fetch(`${base}/api/pair/info`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (res.status === 401) throw new RemoteApiError('Pairing token rejected', 'bad_token', 401);
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; pcId?: string; name?: string; e2e?: number };
  if (!res.ok || !data.ok || !data.pcId) {
    throw new RemoteApiError(
      data.e2e ? 'Could not reach your PC.' : 'Your PC needs the latest Chud Code to connect securely.',
      'pc_outdated',
      res.status
    );
  }
  return { pcId: data.pcId, name: data.name || 'PC' };
}

async function pairPost<T>(base: string, token: string, path: string, body: unknown): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  const data = (await res.json().catch(() => ({}))) as T & { ok?: boolean; error?: string; status?: string };
  if (res.status === 404 && data.status === 'expired') return data;
  if (!res.ok || !data.ok) throw new RemoteApiError(data.error || `Pairing failed (${res.status})`);
  return data;
}

/**
 * Runs the full pairing flow. `onCode` receives the 6-digit code to show while the user approves on
 * the PC. Resolves with the new device key once approved.
 */
export async function pairWithPc(opts: {
  base: string;
  token: string;
  pcId: string;
  pcName: string;
  label: string;
  onCode: (code: string) => void;
  isCancelled: () => boolean;
}): Promise<StoredDevice> {
  const { base, token } = opts;
  const keys = await generatePairingKeyPair();
  const devicePub = await exportPublicKey(keys.publicKey);
  const deviceNonce = randomBytes(32);
  const commit = await pairingCommitment(devicePub, deviceNonce);

  const started = await pairPost<{ pairId: string; pcPub: string }>(base, token, '/api/pair/start', {
    commit: b64uEncode(commit),
    label: opts.label,
  });
  const pcPub = b64uDecode(started.pcPub);
  if (pcPub.length !== 65) throw new RemoteApiError('Invalid pairing response from PC');

  await pairPost(base, token, '/api/pair/reveal', {
    pairId: started.pairId,
    devicePub: b64uEncode(devicePub),
    deviceNonce: b64uEncode(deviceNonce),
  });
  opts.onCode(await pairingCode(started.pairId, pcPub, devicePub, deviceNonce));

  const deadline = Date.now() + PAIRING_TTL_MS;
  while (Date.now() < deadline) {
    if (opts.isCancelled()) throw new RemoteApiError('Pairing cancelled', 'cancelled');
    await new Promise((r) => setTimeout(r, 1500));
    const st = await pairPost<{ status?: string; deviceId?: string }>(base, token, '/api/pair/status', {
      pairId: started.pairId,
    });
    if (st.status === 'approved' && st.deviceId) {
      const raw = await deriveDeviceKeyBytes(keys.privateKey, pcPub, started.pairId);
      const key = await importDeviceKey(raw);
      raw.fill(0);
      return { pcId: opts.pcId, pcName: opts.pcName, deviceId: st.deviceId, key, pairedAt: Date.now() };
    }
    if (st.status === 'denied') throw new RemoteApiError('Pairing was denied on your PC.', 'denied');
    if (st.status === 'expired') break;
  }
  throw new RemoteApiError('Pairing timed out. Try again and approve it on your PC.', 'expired');
}

// ---------------------------------------------------------------------------------------------
// Encrypted image loading (images can't be plain <img src> URLs: the PC only answers encrypted calls)
// ---------------------------------------------------------------------------------------------

export const REMOTE_IMG_PREFIX = 'remote-img:';

let activeTransport: E2ETransport | null = null;
const imageCache = new Map<string, Promise<string>>();

export function setActiveTransport(t: E2ETransport | null): void {
  if (activeTransport === t) return;
  activeTransport = t;
  for (const p of imageCache.values()) {
    void p.then((u) => URL.revokeObjectURL(u)).catch(() => {});
  }
  imageCache.clear();
}

export function remoteImageSrc(filePath: string): string {
  return `${REMOTE_IMG_PREFIX}${filePath}`;
}

function resolveRemoteImage(src: string): Promise<string> {
  const t = activeTransport;
  if (!t) return Promise.reject(new Error('Not connected'));
  let p = imageCache.get(src);
  if (!p) {
    const filePath = src.slice(REMOTE_IMG_PREFIX.length);
    p = t
      .request('GET', `/api/image?path=${encodeURIComponent(filePath)}`)
      .then((r) => {
        if (r.status !== 200) throw new Error('Image unavailable');
        if (r.contentType === 'image/svg+xml') {
          const cleanSvg = DOMPurify.sanitize(decodeText(r.body), {
            USE_PROFILES: { svg: true, svgFilters: true },
            FORBID_TAGS: ['script', 'foreignObject'],
          });
          return URL.createObjectURL(new Blob([cleanSvg], { type: 'image/svg+xml' }));
        }
        return URL.createObjectURL(new Blob([r.body], { type: r.contentType }));
      });
    p.catch(() => imageCache.delete(src));
    imageCache.set(src, p);
  }
  return p;
}

/** Returns a displayable URL: data:/blob:/https: pass through; remote-img: is fetched encrypted. */
export function useResolvedImageSrc(src: string): string | null {
  const isRemote = src.startsWith(REMOTE_IMG_PREFIX);
  const [resolved, setResolved] = useState<string | null>(isRemote ? null : src);
  useEffect(() => {
    if (!isRemote) {
      setResolved(src);
      return;
    }
    let cancelled = false;
    setResolved(null);
    resolveRemoteImage(src)
      .then((u) => {
        if (!cancelled) setResolved(u);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [src, isRemote]);
  return resolved;
}

export const SecureImg: React.FC<React.ImgHTMLAttributes<HTMLImageElement> & { src: string }> = ({
  src,
  ...rest
}) => {
  const resolved = useResolvedImageSrc(src);
  if (!resolved) {
    return React.createElement('div', {
      className: `${rest.className || ''} w-24 h-24 bg-white/[0.04] animate-pulse`,
    });
  }
  return React.createElement('img', { ...rest, src: resolved });
};
