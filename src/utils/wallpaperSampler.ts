import type { CustomThemeColors } from '../../shared/types';
import { WALLPAPER_SAMPLE_URL, isVideoWallpaperUrl } from '../../shared/wallpaper';
import { paletteFromPixels } from './wallpaperPalette';

const WIDTH = 160;
const HEIGHT = 90;
/** Where in the video frames are taken: spread out, clear of fades at either end. */
const FRAME_POSITIONS = [0.08, 0.25, 0.42, 0.58, 0.75, 0.92];
const TIMEOUT_MS = 20_000;

/** Bump when the palette maths changes, so stored palettes are built again. */
const PALETTE_VERSION = 1;

/** Identifies the wallpaper file (path and modified time) a stored palette came from. */
export function wallpaperThemeSource(url: string): string {
  const id = url.startsWith('data:') ? `data:${url.length}:${url.slice(-48)}` : url;
  return `v${PALETTE_VERSION}|${id}`;
}

function once(target: HTMLElement, event: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`no ${event}`)), TIMEOUT_MS);
    target.addEventListener(event, () => (window.clearTimeout(timer), resolve()), { once: true });
    target.addEventListener('error', () => (window.clearTimeout(timer), reject(new Error('unreadable'))), { once: true });
  });
}

/**
 * Theme colours for the current wallpaper, read once from a small copy of the image or of six video frames.
 * The video is a separate silent element that is thrown away afterwards; the playing wallpaper isn't touched.
 */
export async function generateWallpaperPalette(url: string): Promise<CustomThemeColors | null> {
  // A canvas can't read back pixels drawn from file://, so the main process serves the same file with CORS.
  const src = url.startsWith('data:') ? url : `${WALLPAPER_SAMPLE_URL}?v=${encodeURIComponent(url)}`;
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const read = (el: CanvasImageSource) => {
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(el, 0, 0, WIDTH, HEIGHT);
    return ctx.getImageData(0, 0, WIDTH, HEIGHT).data;
  };

  if (!isVideoWallpaperUrl(url)) {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const loaded = once(img, 'load');
    img.src = src;
    await loaded;
    return paletteFromPixels(read(img));
  }

  const video = document.createElement('video');
  try {
    video.crossOrigin = 'anonymous';
    video.muted = true;
    video.preload = 'auto';
    const loaded = once(video, 'loadeddata');
    video.src = src;
    await loaded;
    const frames: Uint8ClampedArray[] = [];
    if (Number.isFinite(video.duration)) {
      for (const at of FRAME_POSITIONS) {
        const seeked = once(video, 'seeked');
        video.currentTime = video.duration * at;
        await seeked;
        frames.push(read(video));
      }
    } else {
      frames.push(read(video));
    }
    const pixels = new Uint8ClampedArray(frames.length * WIDTH * HEIGHT * 4);
    frames.forEach((f, i) => pixels.set(f, i * f.length));
    return paletteFromPixels(pixels);
  } finally {
    video.removeAttribute('src');
    video.load();
  }
}
