import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { nativeImage } from 'electron';

/**
 * Downscaled copies of big local images for the chat.
 *
 * The chat shows pictures at most ~760x440 CSS px, but an <img> pointed at a 3000x2124 screenshot
 * makes Chromium decode and raster the whole thing, and decode it again each time it scrolls back
 * into view. Measured in this Electron build: ~270 ms scroll hitches and ~3x the renderer memory
 * versus small copies. So big PNGs are shrunk once, here, and cached on disk under `<dataDir>/thumbs`.
 *
 * Only PNGs are shrunk: they are what screenshots and pastes are, and they can't be decoded at a
 * reduced scale. Small images, animated PNGs and other formats are shown as they are.
 */

export type ThumbKind = 'inline' | 'tile';

/** Largest CSS box each kind is drawn at in the chat; `fit` matches the <img>'s object-fit. */
const KINDS: Record<ThumbKind, { w: number; h: number; fit: 'contain' | 'cover' }> = {
  inline: { w: 760, h: 440, fit: 'contain' }, // InlineImageCard: max-h-[440px] in the 740 px column
  tile: { w: 420, h: 315, fit: 'cover' }, // grid tiles: aspect 4/3, at most 420 px wide
};

/** Not worth a re-encode when the copy would keep more than this share of the width. */
const MIN_SHRINK = 0.75;
/** Bigger sources are shown as they are rather than decoded on the main thread (~6000x6000). */
const MAX_SOURCE_PIXELS = 36_000_000;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const HEAD_BYTES = 64 * 1024;
const PRUNE_MAX_BYTES = 256 * 1024 * 1024;
const PRUNE_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;

export interface PngInfo {
  width: number;
  height: number;
  animated: boolean;
}

/**
 * Size (and animation) from a PNG's first bytes; null when it isn't a PNG.
 */
export function readPngInfo(head: Buffer): PngInfo | null {
  if (head.length < 24 || head.readUInt32BE(0) !== 0x89504e47 || head.readUInt32BE(4) !== 0x0d0a1a0a) return null;
  if (head.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = head.readUInt32BE(16);
  const height = head.readUInt32BE(20);
  if (width === 0 || height === 0) return null;
  // An animation control chunk, if any, comes before the first image data
  let animated = false;
  for (let off = 8; off + 8 <= head.length; ) {
    const type = head.toString('ascii', off + 4, off + 8);
    if (type === 'acTL') {
      animated = true;
      break;
    }
    if (type === 'IDAT') break;
    off += 12 + head.readUInt32BE(off);
  }
  return { width, height, animated };
}

/** Size from a JPEG's SOF marker in its first bytes; null when invalid or SOF is past the head window. */
export function readJpegInfo(head: Buffer): PngInfo | null {
  if (head.length < 11 || head[0] !== 0xff || head[1] !== 0xd8) return null;
  let off = 2;
  while (off + 4 <= head.length) {
    while (off < head.length && head[off] !== 0xff) off++;
    while (off < head.length && head[off] === 0xff) off++;
    if (off >= head.length) return null;
    const marker = head[off++];
    // Standalone markers without length
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      if (marker === 0xd9) return null;
      continue;
    }
    if (marker === 0xda) return null; // Start of Scan before SOF
    if (off + 2 > head.length) return null;
    const segLen = head.readUInt16BE(off);
    if (segLen < 2) return null;
    // Start Of Frame markers (baseline, progressive, lossless, differential)
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (off + 7 > head.length) return null;
      const height = head.readUInt16BE(off + 3);
      const width = head.readUInt16BE(off + 5);
      if (width === 0 || height === 0) return null;
      return { width, height, animated: false };
    }
    off += segLen;
  }
  return null;
}

/** Size (and animation bit) from a WebP RIFF header; null when it isn't a valid WebP. */
export function readWebpInfo(head: Buffer): PngInfo | null {
  if (
    head.length < 30 ||
    head.toString('ascii', 0, 4) !== 'RIFF' ||
    head.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return null;
  }
  const chunk = head.toString('ascii', 12, 16);
  if (chunk === 'VP8 ') {
    // Lossy keyframe header: start code 0x9d 0x01 0x2a at byte 23
    if (head[23] !== 0x9d || head[24] !== 0x01 || head[25] !== 0x2a) return null;
    const width = head.readUInt16LE(26) & 0x3fff;
    const height = head.readUInt16LE(28) & 0x3fff;
    if (width === 0 || height === 0) return null;
    return { width, height, animated: false };
  }
  if (chunk === 'VP8L') {
    if (head[20] !== 0x2f) return null;
    const bits = head.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height, animated: false };
  }
  if (chunk === 'VP8X') {
    const flags = head[20];
    const animated = (flags & 0x02) !== 0;
    const width = 1 + (head[24] | (head[25] << 8) | (head[26] << 16));
    const height = 1 + (head[27] | (head[28] << 8) | (head[29] << 16));
    return { width, height, animated };
  }
  return null;
}

/** Size (and animation flag) from a PNG, JPEG or WebP header; null for anything else. */
export function readImageInfo(head: Buffer): PngInfo | null {
  return readPngInfo(head) || readJpegInfo(head) || readWebpInfo(head);
}

/** Screen DPI scale rounded up to a half step (1, 1.5, 2 ... 3), so copies are shared across close values. */
export function dprBucket(dpr: unknown): number {
  const d = typeof dpr === 'number' && Number.isFinite(dpr) ? dpr : 1;
  return Math.min(3, Math.max(1, Math.ceil(d * 2) / 2));
}

/** Pixel size of the copy for a source of this size, or null when the source is small enough to show as is. */
export function thumbTargetSize(
  srcW: number,
  srcH: number,
  kind: ThumbKind,
  dpr: number
): { width: number; height: number } | null {
  const box = KINDS[kind];
  const bw = box.w * dpr;
  const bh = box.h * dpr;
  const s = box.fit === 'contain' ? Math.min(bw / srcW, bh / srcH) : Math.max(bw / srcW, bh / srcH);
  if (!(s < MIN_SHRINK)) return null;
  return { width: Math.max(1, Math.round(srcW * s)), height: Math.max(1, Math.round(srcH * s)) };
}

/** True when every pixel of a BGRA/RGBA bitmap is fully opaque (so the copy can be a JPEG). */
export function isOpaqueBitmap(bitmap: Buffer): boolean {
  for (let i = 3; i < bitmap.length; i += 4) {
    if (bitmap[i] !== 255) return false;
  }
  return true;
}

export interface EncodedThumb {
  data: Buffer;
  ext: 'jpg' | 'png';
}

/** Decodes, shrinks and re-encodes an image; null if it can't be decoded. Runs on the main thread. */
export type ThumbEncoder = (source: Buffer, width: number, height: number) => EncodedThumb | null;

const nativeImageEncoder: ThumbEncoder = (source, width, height) => {
  const img = nativeImage.createFromBuffer(source);
  if (img.isEmpty()) return null;
  const small = img.resize({ width, height, quality: 'good' });
  if (small.isEmpty()) return null;
  return isOpaqueBitmap(small.toBitmap())
    ? { data: small.toJPEG(90), ext: 'jpg' }
    : { data: small.toPNG(), ext: 'png' };
};

async function fileExists(p: string): Promise<boolean> {
  try {
    const st = await fsp.stat(p);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

async function readHead(p: string): Promise<Buffer> {
  const fh = await fsp.open(p, 'r');
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export interface ThumbnailServiceOptions {
  /** Folder the copies are kept in. */
  dir: string;
  encoder?: ThumbEncoder;
  /** Pause between two encodes, so input and IPC get the main thread in between (ms). */
  yieldMs?: number;
}

export class ThumbnailService {
  private readonly dir: string;
  private readonly encoder: ThumbEncoder;
  private readonly yieldMs: number;
  private readonly inflight = new Map<string, Promise<string>>();
  /** Waiting encodes. Newest first: the chat mounts the bottom (visible) messages last. */
  private readonly queue: Array<() => Promise<void>> = [];
  private draining = false;
  private readonly touched = new Set<string>();
  private pruneScheduled = false;

  constructor(opts: ThumbnailServiceOptions) {
    this.dir = opts.dir;
    this.encoder = opts.encoder || nativeImageEncoder;
    this.yieldMs = opts.yieldMs ?? 16;
  }

  /**
   * Path of the image to show for `srcPath` drawn as `kind`: a cached or new smaller copy, or
   * `srcPath` itself when it is small, animated, unsupported, or can't be shrunk. Never throws.
   */
  async getThumbnail(srcPath: string, kind: ThumbKind, dpr: number): Promise<string> {
    this.schedulePrune();
    let st: fs.Stats;
    try {
      st = await fsp.stat(srcPath);
    } catch {
      return srcPath;
    }
    if (
      !st.isFile() ||
      st.size === 0 ||
      st.size > MAX_SOURCE_BYTES ||
      !/\.(?:png|jpe?g|webp)$/i.test(srcPath)
    ) {
      return srcPath;
    }

    const bucket = dprBucket(dpr);
    const key = crypto
      .createHash('sha256')
      .update(`${path.resolve(srcPath).toLowerCase()}|${st.mtimeMs}|${st.size}|${kind}|${bucket}`)
      .digest('hex')
      .slice(0, 32);
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const job = this.resolve(srcPath, key, kind, bucket).catch(() => srcPath);
    this.inflight.set(key, job);
    void job.finally(() => this.inflight.delete(key));
    return job;
  }

  private async resolve(srcPath: string, key: string, kind: ThumbKind, dpr: number): Promise<string> {
    for (const ext of ['jpg', 'png']) {
      const cached = path.join(this.dir, `${key}.${ext}`);
      if (await fileExists(cached)) {
        this.touch(cached);
        return cached;
      }
    }
    const info = readImageInfo(await readHead(srcPath));
    if (!info || info.animated || info.width * info.height > MAX_SOURCE_PIXELS) return srcPath;
    const target = thumbTargetSize(info.width, info.height, kind, dpr);
    if (!target) return srcPath;
    return this.enqueue(async () => {
      const source = await fsp.readFile(srcPath);
      const encoded = this.encoder(source, target.width, target.height);
      if (!encoded) return srcPath;
      await fsp.mkdir(this.dir, { recursive: true });
      const out = path.join(this.dir, `${key}.${encoded.ext}`);
      const tmp = `${out}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.writeFile(tmp, encoded.data);
      try {
        await fsp.rename(tmp, out);
      } catch {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        if (!(await fileExists(out))) return srcPath;
      }
      return out;
    });
  }

  private enqueue(work: () => Promise<string>): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      this.queue.unshift(() => work().then(resolve, reject));
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (let next = this.queue.shift(); next; next = this.queue.shift()) {
        await next().catch(() => {});
        if (this.queue.length > 0 && this.yieldMs > 0) await new Promise((r) => setTimeout(r, this.yieldMs));
      }
    } finally {
      this.draining = false;
    }
  }

  /** Marks a copy as used (once per run) so pruning keeps the ones still being looked at. */
  private touch(file: string): void {
    if (this.touched.has(file)) return;
    this.touched.add(file);
    const now = new Date();
    void fsp.utimes(file, now, now).catch(() => {});
  }

  private schedulePrune(): void {
    if (this.pruneScheduled) return;
    this.pruneScheduled = true;
    const t = setTimeout(() => void this.prune().catch(() => {}), 60_000);
    t.unref?.();
  }

  /** Drops copies unused for 60 days, then the least recently used ones beyond 256 MB. */
  async prune(now = Date.now()): Promise<number> {
    let names: string[];
    try {
      names = await fsp.readdir(this.dir);
    } catch {
      return 0;
    }
    const files: { p: string; size: number; mtime: number }[] = [];
    for (const name of names) {
      const p = path.join(this.dir, name);
      try {
        const st = await fsp.stat(p);
        if (st.isFile()) files.push({ p, size: st.size, mtime: st.mtimeMs });
      } catch {
        // gone already
      }
    }
    files.sort((a, b) => b.mtime - a.mtime);
    let kept = 0;
    let removed = 0;
    for (const f of files) {
      const age = now - f.mtime;
      // A .tmp younger than an hour may be a copy still being written
      const stale = age > PRUNE_MAX_AGE_MS || (/\.tmp$/i.test(f.p) && age > 60 * 60 * 1000);
      if (!stale && kept + f.size <= PRUNE_MAX_BYTES) {
        kept += f.size;
        continue;
      }
      try {
        await fsp.rm(f.p, { force: true });
        removed++;
      } catch {
        // in use; next time
      }
    }
    return removed;
  }
}
