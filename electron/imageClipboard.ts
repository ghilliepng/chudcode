/**
 * Main-process clipboard helpers for the enlarged image viewer (Copy image / Copy path).
 * Dependency-injected so unit tests can exercise all local-path, data-URL, and remote-URL
 * code paths without mutating the developer's real clipboard, while Electron runs the real
 * authorized `clipboard` and `nativeImage` APIs.
 */
import fs from 'node:fs';
import { isDotsFetchableImageUrl, detectImageFormat } from './dotsImagePolicy';
import { isUncPath } from './mainSecurity';
import { isDataImageUrl, resolveLocalImagePath } from '../shared/imagePath';

const MAX_DATA_URL_LEN = 80 * 1024 * 1024;
const MAX_LOCAL_FILE_BYTES = 50 * 1024 * 1024;
const MAX_REMOTE_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_CLIPBOARD_TEXT_LEN = 2 * 1024 * 1024;
const REMOTE_FETCH_TIMEOUT_MS = 10_000;

export interface NativeImageLike {
  isEmpty(): boolean;
}

export interface NativeImageApi {
  createFromDataURL(dataURL: string): NativeImageLike;
  createFromBuffer(buffer: Buffer): NativeImageLike;
  createFromPath(filePath: string): NativeImageLike;
}

export interface ClipboardApi {
  writeImage(image: NativeImageLike): void;
  writeText(text: string): void;
}

export interface ImageClipboardDeps {
  nativeImage: NativeImageApi;
  clipboard: ClipboardApi;
  canUserOpenPath: (absPath: string) => boolean;
  fetchRemote?: (url: string, signal: AbortSignal) => Promise<{ ok: boolean; arrayBuffer(): Promise<ArrayBuffer> }>;
  fsApi?: Pick<typeof fs, 'statSync' | 'readFileSync'>;
}

function decodeDataUrlToImage(dataUrl: string, nativeImage: NativeImageApi): NativeImageLike | null {
  const fromUrl = nativeImage.createFromDataURL(dataUrl);
  if (!fromUrl.isEmpty()) return fromUrl;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx <= 0) return null;
  const header = dataUrl.slice(0, commaIdx);
  if (!/;base64$/i.test(header)) return null;
  try {
    const buf = Buffer.from(dataUrl.slice(commaIdx + 1), 'base64');
    if (buf.length === 0) return null;
    const fromBuf = nativeImage.createFromBuffer(buf);
    return fromBuf.isEmpty() ? null : fromBuf;
  } catch {
    return null;
  }
}

/**
 * Decodes an authorized image source (data:image/..., local Windows path or file:/// URL,
 * or safe public https:// image URL) and writes it to the OS clipboard via Electron's
 * `clipboard.writeImage`. Returns `true` only when a non-empty image was written.
 */
export async function copyImageToClipboard(
  rawSrc: unknown,
  deps: ImageClipboardDeps
): Promise<boolean> {
  if (typeof rawSrc !== 'string') return false;
  const trimmed = rawSrc.trim();
  if (!trimmed || trimmed.length > MAX_DATA_URL_LEN) return false;

  try {
    // 1. Data URL (PNG/JPEG directly; other formats like WebP/SVG return false so renderer can rasterize to PNG)
    if (isDataImageUrl(trimmed)) {
      const img = decodeDataUrlToImage(trimmed, deps.nativeImage);
      if (!img || img.isEmpty()) return false;
      deps.clipboard.writeImage(img);
      return true;
    }

    // 2. Local file path or file:/// URL (preserves spaces, %, #, ? in plain paths; decodes file:// safely)
    const localPath = resolveLocalImagePath(trimmed);
    if (localPath) {
      if (isUncPath(localPath) || !deps.canUserOpenPath(localPath)) return false;
      const fsApi = deps.fsApi || fs;
      let stat: fs.Stats;
      try {
        stat = fsApi.statSync(localPath);
      } catch {
        return false;
      }
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_LOCAL_FILE_BYTES) return false;

      // Prefer createFromBuffer(readFileSync) so Windows paths with spaces, @2x names, or non-ASCII
      // characters decode at exact native resolution without NativeImage path heuristics.
      let img: NativeImageLike | null = null;
      try {
        const buf = fsApi.readFileSync(localPath);
        if (buf.length > 0) {
          const fromBuf = deps.nativeImage.createFromBuffer(buf);
          if (!fromBuf.isEmpty()) img = fromBuf;
        }
      } catch {
        // fall through to createFromPath
      }
      if (!img) {
        const fromPath = deps.nativeImage.createFromPath(localPath);
        if (!fromPath.isEmpty()) img = fromPath;
      }
      if (!img || img.isEmpty()) return false;
      deps.clipboard.writeImage(img);
      return true;
    }

    // 3. Public HTTPS image URL (blocks private/loopback hosts to prevent SSRF)
    if (/^https:\/\//i.test(trimmed) && isDotsFetchableImageUrl(trimmed) && deps.fetchRemote) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REMOTE_FETCH_TIMEOUT_MS);
      try {
        const res = await deps.fetchRemote(trimmed, controller.signal);
        if (!res.ok) return false;
        const arr = await res.arrayBuffer();
        if (!arr || arr.byteLength === 0 || arr.byteLength > MAX_REMOTE_IMAGE_BYTES) return false;
        const buf = Buffer.from(arr);
        if (!detectImageFormat(buf)) return false;
        const img = deps.nativeImage.createFromBuffer(buf);
        if (img.isEmpty()) return false;
        deps.clipboard.writeImage(img);
        return true;
      } finally {
        clearTimeout(timer);
      }
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Writes text (such as a local image file path) to the OS clipboard via Electron's `clipboard.writeText`.
 */
export function copyTextToClipboard(
  rawText: unknown,
  clipboard: Pick<ClipboardApi, 'writeText'>
): boolean {
  if (typeof rawText !== 'string' || rawText.length === 0 || rawText.length > MAX_CLIPBOARD_TEXT_LEN) {
    return false;
  }
  try {
    clipboard.writeText(rawText);
    return true;
  } catch {
    return false;
  }
}
