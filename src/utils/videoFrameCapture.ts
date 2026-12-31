/**
 * Captures the current decoded video frame directly from an HTMLVideoElement onto an offscreen
 * canvas at its native videoWidth × videoHeight (completely excluding HTML5 player controls,
 * borders, and overlays) and copies the lossless PNG frame to the OS clipboard.
 *
 * Dependency-injected so unit tests can exercise canvas extraction, error handling, Electron IPC
 * copying, and browser Clipboard API fallback cleanly under Node.
 */

export const HAVE_CURRENT_DATA = 2;
export const MAX_VIDEO_FRAME_PIXELS = 64_000_000;

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

export interface VideoFrameSource {
  readonly readyState: number;
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly error?: { code?: number; message?: string } | null;
  readonly crossOrigin?: string | null;
  readonly currentSrc?: string;
  readonly ownerDocument?: {
    createElement(tagName: 'canvas'): unknown;
    location?: { origin?: string };
  };
}

export interface Canvas2DContextLike {
  drawImage(image: unknown, dx: number, dy: number, dWidth: number, dHeight: number): void;
}

export interface CanvasLike {
  width: number;
  height: number;
  getContext(contextId: '2d'): Canvas2DContextLike | null;
  toDataURL(type?: string): string;
}

export interface VideoFrameCaptureDeps {
  createCanvas?: () => CanvasLike;
}

export type CaptureVideoFrameResult =
  | { ok: true; dataUrl: string; width: number; height: number }
  | { ok: false; error: string };

export interface CopyVideoFrameResult {
  ok: boolean;
  width?: number;
  height?: number;
  error?: string;
  method?: 'electron' | 'clipboard';
}

export interface ClipboardItemLike {
  readonly types?: readonly string[];
}

export type ClipboardItemConstructorLike = new (
  items: Record<string, Blob | string | PromiseLike<Blob | string>>
) => ClipboardItemLike;

export interface VideoFrameClipboardDeps extends VideoFrameCaptureDeps {
  /** Primary Electron IPC bridge (defaults to `window.commandDeck?.copyImage`). */
  copyImageViaElectron?: (dataUrl: string) => Promise<boolean>;
  /** Fallback browser Clipboard API write (defaults to `navigator.clipboard.write`). */
  writeClipboardItems?: (items: ClipboardItemLike[]) => Promise<void>;
  /** Optional `ClipboardItem` constructor override for unit tests. */
  ClipboardItemCtor?: ClipboardItemConstructorLike;
  /** Optional PNG data URL -> Blob decoder override for unit tests. */
  dataUrlToBlob?: (dataUrl: string) => Blob | null;
}

function isReadableOrigin(video: VideoFrameSource): boolean {
  if (video.crossOrigin !== null && video.crossOrigin !== undefined) return true;
  const src = video.currentSrc;
  if (typeof src !== 'string' || !/^https?:/i.test(src)) return true;
  const docOrigin = video.ownerDocument?.location?.origin;
  if (!docOrigin || docOrigin === 'null') return true;
  try {
    return new URL(src).origin === docOrigin;
  } catch {
    return false;
  }
}

/**
 * Returns true when the video element currently holds a decoded frame with valid dimensions
 * that can be drawn onto an offscreen canvas without player controls.
 */
export function canCaptureVideoFrame(video: VideoFrameSource | null | undefined): boolean {
  if (!video || video.error) return false;
  if (!Number.isFinite(video.readyState) || video.readyState < HAVE_CURRENT_DATA) return false;
  const width = Math.floor(video.videoWidth);
  const height = Math.floor(video.videoHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return false;
  }
  if (width * height > MAX_VIDEO_FRAME_PIXELS) return false;
  return isReadableOrigin(video);
}

function isSecurityError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err && typeof err.name === 'string' ? err.name : '';
  if (name === 'SecurityError') return true;
  const msg = 'message' in err && typeof err.message === 'string' ? err.message : '';
  return /tainted|cross-origin|security/i.test(msg);
}

/**
 * Draws the current decoded video frame directly onto an offscreen canvas at native
 * `videoWidth × videoHeight` and encodes it as a lossless `image/png` data URL.
 */
export function captureVideoFrameDataUrl(
  video: VideoFrameSource | null | undefined,
  deps?: VideoFrameCaptureDeps
): CaptureVideoFrameResult {
  if (!video) {
    return { ok: false, error: 'Video element is unavailable.' };
  }
  if (video.error) {
    return { ok: false, error: 'Video playback encountered an error.' };
  }
  if (!Number.isFinite(video.readyState) || video.readyState < HAVE_CURRENT_DATA) {
    return { ok: false, error: 'Video frame is not ready yet.' };
  }

  const width = Math.floor(video.videoWidth);
  const height = Math.floor(video.videoHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { ok: false, error: 'Video has no usable dimensions.' };
  }
  if (width * height > MAX_VIDEO_FRAME_PIXELS) {
    return { ok: false, error: 'Video frame is too large to capture.' };
  }

  let canvas: CanvasLike | null = null;
  try {
    if (deps?.createCanvas) {
      canvas = deps.createCanvas();
    } else if (video.ownerDocument?.createElement) {
      canvas = video.ownerDocument.createElement('canvas') as CanvasLike;
    } else if (typeof document !== 'undefined') {
      canvas = document.createElement('canvas') as unknown as CanvasLike;
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Could not create offscreen canvas.',
    };
  }

  if (!canvas) {
    return { ok: false, error: 'Offscreen canvas is unavailable.' };
  }

  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { ok: false, error: '2D canvas context is unavailable.' };
  }

  try {
    ctx.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/png');
    if (
      typeof dataUrl !== 'string' ||
      !dataUrl.startsWith(PNG_DATA_URL_PREFIX) ||
      dataUrl.length <= PNG_DATA_URL_PREFIX.length
    ) {
      return { ok: false, error: 'Could not encode video frame as PNG.' };
    }
    return { ok: true, dataUrl, width, height };
  } catch (err) {
    if (isSecurityError(err)) {
      return { ok: false, error: 'Cannot capture frame from a cross-origin video.' };
    }
    return {
      ok: false,
      error: err instanceof Error && err.message ? err.message : 'Could not capture video frame.',
    };
  }
}

/**
 * Decodes a `data:image/png;base64,...` string into a `Blob` without issuing a network fetch.
 */
export function pngDataUrlToBlob(dataUrl: string): Blob | null {
  if (typeof Blob === 'undefined' || !dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
    return null;
  }
  const base64 = dataUrl.slice(PNG_DATA_URL_PREFIX.length);
  if (!base64) return null;
  try {
    let bytes: Uint8Array<ArrayBuffer>;
    if (typeof atob === 'function') {
      const binary = atob(base64);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
    } else if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(base64, 'base64');
      bytes = new Uint8Array(buf.length);
      bytes.set(buf);
    } else {
      return null;
    }
    if (bytes.byteLength === 0) return null;
    return new Blob([bytes], { type: 'image/png' });
  } catch {
    return null;
  }
}

/**
 * Captures the current raw video frame (without player controls) as lossless PNG and writes it to
 * the OS clipboard via Electron's `window.commandDeck.copyImage` IPC bridge first, falling back to
 * `navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])` when needed.
 */
export async function copyVideoFrameToClipboard(
  video: VideoFrameSource | null | undefined,
  deps?: VideoFrameClipboardDeps
): Promise<CopyVideoFrameResult> {
  const captured = captureVideoFrameDataUrl(video, deps);
  if (!captured.ok) {
    return { ok: false, error: captured.error };
  }

  let lastError: string | undefined;

  const electronCopy =
    deps && 'copyImageViaElectron' in deps
      ? deps.copyImageViaElectron
      : typeof window !== 'undefined'
        ? window.commandDeck?.copyImage
        : undefined;

  if (typeof electronCopy === 'function') {
    try {
      const copied = await electronCopy(captured.dataUrl);
      if (copied === true) {
        return {
          ok: true,
          width: captured.width,
          height: captured.height,
          method: 'electron',
        };
      }
      lastError = 'Clipboard bridge could not write video frame.';
    } catch (err) {
      lastError = err instanceof Error && err.message ? err.message : 'Clipboard bridge failed.';
    }
  }

  const writeClipboard =
    deps && 'writeClipboardItems' in deps
      ? deps.writeClipboardItems
      : typeof navigator !== 'undefined' && typeof navigator.clipboard?.write === 'function'
        ? (items: ClipboardItemLike[]) => navigator.clipboard.write(items as ClipboardItem[])
        : undefined;

  const ClipboardItemImpl =
    deps && 'ClipboardItemCtor' in deps
      ? deps.ClipboardItemCtor
      : typeof ClipboardItem !== 'undefined'
        ? (ClipboardItem as unknown as ClipboardItemConstructorLike)
        : undefined;

  if (typeof writeClipboard === 'function' && ClipboardItemImpl) {
    const decodeBlob = deps?.dataUrlToBlob ?? pngDataUrlToBlob;
    const blob = decodeBlob(captured.dataUrl);
    if (!blob) {
      return { ok: false, error: 'Could not prepare PNG frame for clipboard.' };
    }
    try {
      const item = new ClipboardItemImpl({ 'image/png': blob });
      await writeClipboard([item]);
      return {
        ok: true,
        width: captured.width,
        height: captured.height,
        method: 'clipboard',
      };
    } catch (err) {
      lastError =
        err instanceof Error && err.message
          ? err.message
          : 'Browser clipboard rejected the video frame.';
    }
  }

  return {
    ok: false,
    error: lastError || 'Could not copy video frame to clipboard.',
  };
}
