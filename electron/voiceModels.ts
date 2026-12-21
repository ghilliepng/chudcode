/**
 * The `chudvoice://` scheme behind voice dictation. The renderer's Whisper worker loads two
 * things through it, and nothing else:
 *
 *   chudvoice://ort/<file>                              onnxruntime-web's WASM runtime (2 files)
 *   chudvoice://hf/<owner>/<repo>/resolve/main/<file>    model files of an allowlisted Whisper repo
 *
 * Model files come from disk (<dataDir>/voice-models/<owner>/<repo>/<pinned commit>/...).
 * transformers.js asks for revision `main`; this handler always serves the commit pinned in
 * shared/voice.ts. The first request for a file downloads it from huggingface.co, streaming it to
 * the renderer (so its progress bar moves) while writing it to disk. Kept free of Electron so it
 * can be unit tested: main.ts registers the scheme and passes in net.fetch.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { VOICE_MODELS, type VoiceModelKey, type VoiceModelSpec } from '../shared/voice';

export const VOICE_SCHEME = 'chudvoice';

/** The WebGPU build of onnxruntime-web that transformers.js loads (see src/voice/voiceWorker.ts). */
export const ORT_FILES = ['ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm'];

const FILE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MODEL_FILE_EXT = /\.(?:json|txt|onnx|onnx_data)$/i;

export type VoiceUrl =
  | { kind: 'ort'; file: string }
  | { kind: 'model'; spec: VoiceModelSpec; file: string };

/** Parses a chudvoice:// URL; null for anything outside the two allowlisted shapes. */
export function parseVoiceUrl(raw: string): VoiceUrl | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== `${VOICE_SCHEME}:` || u.search || u.username || u.password || u.port) return null;
  let pathname: string;
  try {
    pathname = decodeURIComponent(u.pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\\') || pathname.includes('\0')) return null;
  const parts = pathname.split('/').slice(1);
  if (u.host === 'ort') {
    return parts.length === 1 && ORT_FILES.includes(parts[0]) ? { kind: 'ort', file: parts[0] } : null;
  }
  if (u.host !== 'hf') return null;
  // owner / repo / 'resolve' / revision / file...
  if (parts.length < 5 || parts.length > 7 || parts[2] !== 'resolve') return null;
  const repo = `${parts[0]}/${parts[1]}`;
  const spec = Object.values(VOICE_MODELS).find((m) => m.repo === repo);
  // `main` is what transformers.js asks for; either way the pinned commit is what gets served
  if (!spec || (parts[3] !== 'main' && parts[3] !== spec.revision)) return null;
  const fileParts = parts.slice(4);
  if (!fileParts.every((p) => FILE_SEGMENT.test(p) && !p.includes('..'))) return null;
  const file = fileParts.join('/');
  if (!MODEL_FILE_EXT.test(file)) return null;
  return { kind: 'model', spec, file };
}

export function voiceModelDir(modelsDir: string, spec: VoiceModelSpec): string {
  return path.join(modelsDir, ...spec.repo.split('/'), spec.revision);
}

function contentType(file: string): string {
  if (file.endsWith('.mjs')) return 'text/javascript';
  if (file.endsWith('.wasm')) return 'application/wasm';
  if (file.endsWith('.json')) return 'application/json';
  if (file.endsWith('.txt')) return 'text/plain';
  return 'application/octet-stream';
}

function statFile(fp: string): fs.Stats | null {
  try {
    const st = fs.statSync(fp);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

const isProbe = (req: Request) => (req.headers.get('range') || '').trim() === 'bytes=0-0';

function serveLocal(fp: string, st: fs.Stats, req: Request): Response {
  const type = contentType(fp);
  if (isProbe(req)) {
    // transformers.js asks for byte 0 only to learn the size
    return new Response(new Uint8Array(st.size > 0 ? 1 : 0), {
      status: 206,
      headers: { 'content-type': type, 'content-range': `bytes 0-0/${st.size}`, 'content-length': '1' },
    });
  }
  const body = Readable.toWeb(fs.createReadStream(fp)) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, {
    status: 200,
    headers: { 'content-type': type, 'content-length': String(st.size) },
  });
}

export type UpstreamFetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<Response>;

/** Disk downloads in progress, so deleting the models can abort them. */
const activeDownloads = new Set<AbortController>();

export interface VoiceHandlerOptions {
  /** <dataDir>/voice-models */
  modelsDir: string;
  /** Folders to look in for the onnxruntime-web files, first match wins. */
  ortDirs: string[];
  /** net.fetch in the app; a fake in tests. */
  fetchUpstream: UpstreamFetch;
  log?: (msg: string) => void;
}

/** The chudvoice:// request handler. */
export function createVoiceRequestHandler(opts: VoiceHandlerOptions): (req: Request) => Promise<Response> {
  const inFlight = new Map<string, Promise<void>>();

  const download = async (spec: VoiceModelSpec, file: string, dest: string, req: Request): Promise<Response> => {
    const url = `https://huggingface.co/${spec.repo}/resolve/${spec.revision}/${file}`;
    if (isProbe(req)) {
      const head = await opts.fetchUpstream(url, { headers: { range: 'bytes=0-0' } });
      const headers: Record<string, string> = { 'content-type': contentType(file) };
      const range = head.headers.get('content-range');
      const len = head.headers.get('content-length');
      if (range) headers['content-range'] = range;
      if (len) headers['content-length'] = len;
      await head.body?.cancel().catch(() => {});
      return new Response(head.status === 206 ? new Uint8Array(1) : null, { status: head.status, headers });
    }
    // Registered before the first await, so a second request for the same file waits for this one
    const ctl = new AbortController();
    activeDownloads.add(ctl);
    let release!: () => void;
    inFlight.set(dest, new Promise<void>((r) => (release = r)));
    const done = () => {
      activeDownloads.delete(ctl);
      if (inFlight.get(dest)) inFlight.delete(dest);
      release();
    };
    let result: { response: Response; saved?: Promise<void> };
    try {
      result = await startDownload(spec, file, dest, url, ctl);
    } catch (err) {
      done();
      throw err;
    }
    if (result.saved) result.saved.catch(() => {}).finally(done);
    else done();
    return result.response;
  };

  const startDownload = async (
    spec: VoiceModelSpec,
    file: string,
    dest: string,
    url: string,
    ctl: AbortController
  ): Promise<{ response: Response; saved?: Promise<void> }> => {
    // identity: net.fetch would otherwise decode a compressed body, and content-length would no
    // longer match the bytes written
    const upstream = await opts.fetchUpstream(url, { headers: { 'accept-encoding': 'identity' }, signal: ctl.signal });
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel().catch(() => {});
      return { response: new Response(null, { status: upstream.ok ? 502 : upstream.status }) };
    }
    const encoding = upstream.headers.get('content-encoding');
    const total = encoding && encoding !== 'identity' ? 0 : Number(upstream.headers.get('content-length')) || 0;
    opts.log?.(`voice model download ${spec.repo}/${file} (${total} bytes)`);
    const [toRenderer, toDisk] = upstream.body.tee();
    const part = `${dest}.part`;
    const saved = (async () => {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try {
        await pipeline(
          Readable.fromWeb(toDisk as unknown as import('node:stream/web').ReadableStream<Uint8Array>),
          fs.createWriteStream(part),
          { signal: ctl.signal }
        );
        if (ctl.signal.aborted) throw new Error('aborted (models deleted)');
        const size = statFile(part)?.size ?? -1;
        if (total && size !== total) throw new Error(`size ${size} != ${total}`);
        fs.renameSync(part, dest);
      } catch (err) {
        fs.rmSync(part, { force: true });
        opts.log?.(`voice model download failed ${spec.repo}/${file}: ${String(err)}`);
        throw err;
      }
    })();
    const headers: Record<string, string> = { 'content-type': contentType(file) };
    if (total) headers['content-length'] = String(total);
    return { response: new Response(toRenderer, { status: 200, headers }), saved };
  };

  return async (req: Request): Promise<Response> => {
    if (req.method !== 'GET') return new Response(null, { status: 405 });
    const parsed = parseVoiceUrl(req.url);
    if (!parsed) return new Response(null, { status: 404 });
    if (parsed.kind === 'ort') {
      for (const dir of opts.ortDirs) {
        const fp = path.join(dir, parsed.file);
        const st = statFile(fp);
        if (st) return serveLocal(fp, st, req);
      }
      return new Response(null, { status: 404 });
    }
    const dest = path.join(voiceModelDir(opts.modelsDir, parsed.spec), ...parsed.file.split('/'));
    const pending = inFlight.get(dest);
    if (pending) await pending.catch(() => {});
    const st = statFile(dest);
    if (st) return serveLocal(dest, st, req);
    try {
      return await download(parsed.spec, parsed.file, dest, req);
    } catch (err) {
      opts.log?.(`voice model request failed ${req.url}: ${String(err)}`);
      return new Response(null, { status: 502 });
    }
  };
}

function dirBytes(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const fp = path.join(dir, e.name);
    if (e.isDirectory()) total += dirBytes(fp);
    else if (e.isFile() && !e.name.endsWith('.part')) total += statFile(fp)?.size ?? 0;
  }
  return total;
}

export interface VoiceModelStatus {
  key: VoiceModelKey;
  downloadedBytes: number;
}

/** Bytes on disk per model (at its pinned revision). */
export function getVoiceModelStatus(modelsDir: string): VoiceModelStatus[] {
  return Object.values(VOICE_MODELS).map((spec) => ({
    key: spec.key,
    downloadedBytes: dirBytes(voiceModelDir(modelsDir, spec)),
  }));
}

/** Deletes every downloaded voice model. */
export function deleteVoiceModels(modelsDir: string): { ok: boolean; error?: string } {
  for (const ctl of activeDownloads) ctl.abort();
  try {
    fs.rmSync(modelsDir, { recursive: true, force: true, maxRetries: 3 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
