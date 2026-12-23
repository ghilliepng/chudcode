/**
 * Pure image URL policy, canonical asset-key derivation, magic-byte validation,
 * and bounded resolution-preserving LRU cache for the embedded ChatGPT Dots (Raiden) view.
 * Kept free of Electron imports so every invariant can be unit-tested directly.
 */
import crypto from 'node:crypto';

/** Maximum remote image payload size accepted for clipboard copy (50 MB). */
export const DOTS_MAX_IMAGE_BYTES = 50 * 1024 * 1024;

/** Volatile authentication/signature/expiry query parameters stripped when deriving cache keys. */
const VOLATILE_AUTH_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'sig',
  'signature',
  'ts',
  'timestamp',
  'token',
  'auth',
  'expires',
  'expiry',
  'st',
  'se',
  'sp',
  'sv',
  'sr',
  'skoid',
  'sktid',
  'skt',
  'ske',
  'sks',
  'skv',
  'rscd',
  'rsct',
  'rscc',
  'rsce',
  'rscl',
  'x-amz-algorithm',
  'x-amz-credential',
  'x-amz-date',
  'x-amz-expires',
  'x-amz-security-token',
  'x-amz-signature',
  'x-amz-signedheaders',
  'x-goog-algorithm',
  'x-goog-credential',
  'x-goog-date',
  'x-goog-expires',
  'x-goog-signature',
  'x-goog-signedheaders',
]);

/** Resize/variant parameters stripped only when computing the base asset key shared by preview & full-res. */
const VARIANT_SIZE_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'w',
  'h',
  'width',
  'height',
  'size',
  'resize',
  'quality',
  'q',
  'format',
  'fm',
  'dpr',
  'fit',
  'crop',
  'v',
]);

function shortHash(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 24);
}

/**
 * Derives a privacy-safe canonical key identifying an image asset across rotating signed URLs.
 * Never embeds raw signatures, tokens, or query secrets in the returned key.
 *
 * When `stripVariantParams` is true (base asset key), thumbnail resize parameters are also stripped
 * so an inline preview and its full-resolution lightbox counterpart resolve to the same asset key.
 */
export function deriveCanonicalDotsImageKey(
  rawUrl: string | undefined,
  opts: { stripVariantParams?: boolean } = {}
): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  if (/^data:image\//i.test(trimmed)) {
    return `data:${shortHash(trimmed)}`;
  }

  if (/^blob:/i.test(trimmed)) {
    return `blob:${shortHash(trimmed)}`;
  }

  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;

  const host = u.hostname.toLowerCase();
  const pathname = u.pathname;
  const stripVariant = Boolean(opts.stripVariantParams);

  // ChatGPT Estuary attachment endpoint: ?id=file_...&ts=...&p=fs&cid=...&sig=...
  if (host === 'chatgpt.com' && /^\/backend-api\/estuary\/content\/?$/i.test(pathname)) {
    const fileId = (u.searchParams.get('id') || '').trim();
    if (fileId) {
      if (stripVariant) return `estuary:${fileId}`;
      const variantPairs: string[] = [];
      for (const [k, v] of u.searchParams.entries()) {
        const lk = k.toLowerCase();
        if (lk === 'id' || VOLATILE_AUTH_QUERY_PARAMS.has(lk)) continue;
        variantPairs.push(`${lk}=${v}`);
      }
      variantPairs.sort();
      return variantPairs.length > 0
        ? `estuary:${fileId}:${shortHash(variantPairs.join('&'))}`
        : `estuary:${fileId}`;
    }
  }

  // ChatGPT files API paths: /backend-api/files/<file_id>/...
  if (host === 'chatgpt.com') {
    const fileMatch = /\/backend-api\/files\/(?:download\/)?(file[-_][a-zA-Z0-9_-]+)/i.exec(pathname);
    if (fileMatch?.[1]) {
      return `cgpt-file:${fileMatch[1]}`;
    }
  }

  // OpenAI CDN / oaiusercontent signed blob URLs: path identifies the immutable asset, SAS query rotates
  if (host === 'oaiusercontent.com' || host.endsWith('.oaiusercontent.com')) {
    const kept: string[] = [];
    if (!stripVariant) {
      for (const [k, v] of u.searchParams.entries()) {
        const lk = k.toLowerCase();
        if (VOLATILE_AUTH_QUERY_PARAMS.has(lk)) continue;
        kept.push(`${lk}=${v}`);
      }
      kept.sort();
    }
    const canonical = kept.length > 0 ? `${pathname}?${kept.join('&')}` : pathname;
    return `oai:${shortHash(canonical)}`;
  }

  // Generic https image URL: origin + pathname + non-auth (and optionally non-variant) query params
  const kept: string[] = [];
  for (const [k, v] of u.searchParams.entries()) {
    const lk = k.toLowerCase();
    if (VOLATILE_AUTH_QUERY_PARAMS.has(lk)) continue;
    if (stripVariant && VARIANT_SIZE_QUERY_PARAMS.has(lk)) continue;
    kept.push(`${lk}=${v}`);
  }
  kept.sort();
  const canonical = kept.length > 0 ? `${u.origin}${pathname}?${kept.join('&')}` : `${u.origin}${pathname}`;
  return `img:${shortHash(canonical)}`;
}

/** Convenience wrapper returning the base asset key shared by inline preview and full-res lightbox image. */
export function deriveBaseDotsAssetKey(rawUrl: string | undefined): string | null {
  return deriveCanonicalDotsImageKey(rawUrl, { stripVariantParams: true });
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  // IPv4 private / loopback / link-local / CGNAT
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  // IPv6 unique local / link-local / mapped loopback
  if (/^(fc|fd|fe8|fe9|fea|feb)/i.test(h) || /^::ffff:(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(h)) {
    return true;
  }
  return false;
}

/**
 * Validates whether a remote URL is safe for main-process `ses.fetch` during user-initiated "Copy image".
 * Strictly requires HTTPS and blocks local/loopback/private-network hosts.
 */
export function isDotsFetchableImageUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:') return false;
    if (isPrivateOrLoopbackHost(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses an HTML `srcset` attribute and returns the highest-resolution candidate URL.
 * Supports width descriptors (`1920w`) and pixel density descriptors (`2x`).
 */
export function pickBestSrcsetUrl(srcset: string | undefined, baseUrl?: string): string | null {
  if (!srcset || typeof srcset !== 'string') return null;
  // Split candidates safely (URLs may contain commas inside query/path segments when followed by non-whitespace)
  const candidates = srcset.trim().split(/,\s+(?=\S)/);
  let bestUrl: string | null = null;
  let bestScore = -1;

  for (const raw of candidates) {
    const parts = raw.trim().split(/\s+/);
    if (parts.length === 0 || !parts[0]) continue;
    let url = parts[0];
    if (baseUrl) {
      try {
        url = new URL(url, baseUrl).href;
      } catch {
        continue;
      }
    }
    const desc = parts[1] || '1x';
    let score = 1;
    const wMatch = /^(\d+(?:\.\d+)?)w$/i.exec(desc);
    const xMatch = /^(\d+(?:\.\d+)?)x$/i.exec(desc);
    if (wMatch) {
      score = Number(wMatch[1]);
    } else if (xMatch) {
      // Treat 2x as higher than 1x, but keep pixel widths comparable if mixed
      score = Number(xMatch[1]) * 1000;
    }
    if (Number.isFinite(score) && score > bestScore) {
      bestScore = score;
      bestUrl = url;
    }
  }
  return bestUrl;
}

export type DetectedImageFormat = 'png' | 'jpeg' | 'webp' | 'gif' | 'bmp' | 'avif';

/** Detects image format from binary magic bytes; returns null for non-image payloads (HTML, JSON, etc.). */
export function detectImageFormat(buf: Buffer | Uint8Array | null | undefined): DetectedImageFormat | null {
  if (!buf || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpeg';
  }
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'webp';
  }
  // GIF: GIF87a or GIF89a
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'gif';
  }
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'bmp';
  }
  // AVIF / HEIF: ....ftyp(avif|avis|heic|heix|mif1)
  if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = String.fromCharCode(buf[8], buf[9], buf[10], buf[11]);
    if (brand === 'avif' || brand === 'avis' || brand === 'heic' || brand === 'heix' || brand === 'mif1') {
      return 'avif';
    }
  }
  return null;
}

export function isValidImageBytes(buf: Buffer | Uint8Array | null | undefined): boolean {
  return detectImageFormat(buf) !== null;
}

/** Electron `nativeImage.createFromBuffer` natively decodes PNG and JPEG directly. */
export function isNativeImageDirectlySupported(buf: Buffer | Uint8Array | null | undefined): boolean {
  const fmt = detectImageFormat(buf);
  return fmt === 'png' || fmt === 'jpeg';
}

export function mimeTypeForImageFormat(fmt: DetectedImageFormat): string {
  switch (fmt) {
    case 'png':
      return 'image/png';
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'bmp':
      return 'image/bmp';
    case 'avif':
      return 'image/avif';
  }
}

export interface DotsCachedImageEntry {
  /** PNG or JPEG bytes ready for Electron `nativeImage.createFromBuffer`. */
  buffer: Buffer;
  width: number;
  height: number;
  isFullRes: boolean;
  updatedAt: number;
}

export interface DotsImageMemoryCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
}

/**
 * Bounded LRU cache of decoded/clipboard-ready image buffers keyed by canonical base asset key.
 * Never overwrites a cached full-resolution image with a lower-resolution preview.
 */
export class DotsImageMemoryCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly map = new Map<string, DotsCachedImageEntry>();
  private totalBytes = 0;

  constructor(opts: DotsImageMemoryCacheOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? 24);
    this.maxBytes = Math.max(1024 * 1024, opts.maxBytes ?? 96 * 1024 * 1024);
  }

  get size(): number {
    return this.map.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get(key: string | null | undefined): DotsCachedImageEntry | undefined {
    if (!key) return undefined;
    const entry = this.map.get(key);
    if (!entry) return undefined;
    // Refresh LRU order
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }

  set(key: string | null | undefined, entry: DotsCachedImageEntry): boolean {
    if (!key || !entry.buffer || entry.buffer.length === 0 || entry.buffer.length > this.maxBytes) {
      return false;
    }
    const existing = this.map.get(key);
    if (existing) {
      const existingPixels = existing.width * existing.height;
      const nextPixels = entry.width * entry.height;
      // Preserve higher-resolution / full-res cached image over a lower-resolution preview
      if (existing.isFullRes && !entry.isFullRes && existingPixels >= nextPixels) {
        this.map.delete(key);
        this.map.set(key, existing);
        return false;
      }
      if (existingPixels > nextPixels && existing.isFullRes === entry.isFullRes) {
        this.map.delete(key);
        this.map.set(key, existing);
        return false;
      }
      this.totalBytes -= existing.buffer.length;
      this.map.delete(key);
    }

    this.map.set(key, entry);
    this.totalBytes += entry.buffer.length;
    this.evictIfNeeded();
    return true;
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }

  private evictIfNeeded(): void {
    while (this.map.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.buffer.length;
    }
    if (this.totalBytes < 0) this.totalBytes = 0;
  }
}

export interface DotsImageCopyCandidate {
  baseAssetKey: string | null;
  hasMainCache: boolean;
  hasRendererCachedBlob: boolean;
  bestUrl: string;
  isBlobOrData: boolean;
  canCopyImageAt: boolean;
}

export type DotsImageCopyStep = 'main-cache' | 'renderer-cached-or-local' | 'session-fetch' | 'renderer-canvas' | 'copy-image-at';

/**
 * Determines whether a cached main-process image entry can satisfy a Copy image request
 * without downgrading resolution (e.g., never serve a cached thumbnail for a larger viewer image).
 */
export function canUseDotsMainImageCache(
  cached: Pick<DotsCachedImageEntry, 'width' | 'height' | 'isFullRes'> | undefined,
  target: { naturalWidth: number; naturalHeight: number; inLightbox: boolean; bestUrl: string; src: string }
): boolean {
  if (!cached) return false;
  const targetPixels = Math.max(0, target.naturalWidth) * Math.max(0, target.naturalHeight);
  const cachedPixels = Math.max(0, cached.width) * Math.max(0, cached.height);
  if (targetPixels > 0 && cachedPixels < targetPixels) return false;
  return Boolean(cached.isFullRes || (!target.inLightbox && target.bestUrl === target.src));
}

/**
 * Pure priority planner for copying an image at its original resolution without redundant downloads.
 */
export function resolveDotsImageCopyPlan(c: DotsImageCopyCandidate): DotsImageCopyStep[] {
  const plan: DotsImageCopyStep[] = [];
  if (c.hasMainCache) {
    plan.push('main-cache');
  }
  if (c.hasRendererCachedBlob || c.isBlobOrData) {
    plan.push('renderer-cached-or-local');
  }
  if (isDotsFetchableImageUrl(c.bestUrl)) {
    plan.push('session-fetch');
  }
  // Fallback when offline/expired signed URL: try already-decoded renderer pixels before native Blink copy
  plan.push('renderer-canvas');
  if (c.canCopyImageAt) {
    plan.push('copy-image-at');
  }
  return plan;
}
