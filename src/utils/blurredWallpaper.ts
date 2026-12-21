import { useEffect, useMemo, useState } from 'react';

/**
 * Pre-blurs a static wallpaper image once on an offscreen canvas and caches the resulting object URL.
 *
 * Replaces per-frame CSS `backdrop-filter: blur(...)` on `.chat-glass-column`, which otherwise
 * forces Chromium/Viz to re-run a full-height Gaussian blur shader pass on every compositor frame
 * (e.g. 144 times/sec while any spinner or streaming text animates above the static wallpaper).
 */

const MAX_CACHE_ENTRIES = 6;
const MAX_BLUR_DIM = 1600;

const cache = new Map<string, string>();
/** Keys whose blur failed (decode error, no canvas): not retried on every remount. */
const failed = new Set<string>();
const inflight = new Map<string, Promise<string | null>>();

function cacheKey(dataUrl: string, blurPx: number): string {
  const rounded = Math.round(blurPx * 2) / 2;
  return `${rounded}|${dataUrl.length}|${dataUrl.slice(0, 64)}|${dataUrl.slice(-64)}`;
}

function remember(key: string, url: string): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, url);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestUrl = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldestUrl) {
      try {
        URL.revokeObjectURL(oldestUrl);
      } catch {
        // ignore
      }
    }
  }
}

function renderBlurredWallpaper(dataUrl: string, blurPx: number): Promise<string | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      try {
        const natW = img.naturalWidth || img.width;
        const natH = img.naturalHeight || img.height;
        if (!natW || !natH) {
          resolve(null);
          return;
        }
        const scale = Math.min(1, MAX_BLUR_DIM / Math.max(natW, natH));
        const w = Math.max(1, Math.round(natW * scale));
        const h = Math.max(1, Math.round(natH * scale));
        const effectiveBlur = Math.max(0.5, blurPx * scale);
        const pad = Math.ceil(effectiveBlur * 2.5);

        // Build a padded source canvas whose outer border repeats the edge pixels,
        // preventing dark/transparent vignette bleed around the image edges during blur.
        const padded = document.createElement('canvas');
        padded.width = w + pad * 2;
        padded.height = h + pad * 2;
        const pctx = padded.getContext('2d');
        if (!pctx) {
          resolve(null);
          return;
        }
        // Fill border with slightly oversized stretch first, then stamp crisp image centered
        pctx.drawImage(img, 0, 0, padded.width, padded.height);
        pctx.drawImage(img, pad, pad, w, h);

        const out = document.createElement('canvas');
        out.width = w;
        out.height = h;
        const octx = out.getContext('2d');
        if (!octx) {
          resolve(null);
          return;
        }
        octx.filter = `blur(${effectiveBlur}px)`;
        octx.drawImage(padded, -pad, -pad);
        octx.filter = 'none';

        out.toBlob(
          (blob) => {
            if (!blob) {
              resolve(null);
              return;
            }
            resolve(URL.createObjectURL(blob));
          },
          'image/jpeg',
          0.92
        );
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

export function useBlurredWallpaper(wallpaperDataUrl: string | null, blurPx: number): string | null {
  const effectiveBlur = Number.isFinite(blurPx) ? Math.max(0, blurPx) : 0;
  const key = wallpaperDataUrl && effectiveBlur > 0 ? cacheKey(wallpaperDataUrl, effectiveBlur) : null;

  const [blurredUrl, setBlurredUrl] = useState<string | null>(() => (key ? cache.get(key) ?? null : null));

  useEffect(() => {
    if (!wallpaperDataUrl || effectiveBlur <= 0 || !key) {
      setBlurredUrl(null);
      return;
    }
    const cached = cache.get(key);
    if (cached) {
      setBlurredUrl(cached);
      return;
    }
    if (failed.has(key)) {
      setBlurredUrl(null);
      return;
    }

    let active = true;
    let pending = inflight.get(key);
    if (!pending) {
      pending = renderBlurredWallpaper(wallpaperDataUrl, effectiveBlur).then((url) => {
        inflight.delete(key);
        if (url) remember(key, url);
        else failed.add(key);
        return url;
      });
      inflight.set(key, pending);
    }

    void pending.then((url) => {
      if (active) setBlurredUrl(url);
    });

    return () => {
      active = false;
    };
  }, [key, wallpaperDataUrl, effectiveBlur]);

  return blurredUrl;
}

const MAX_OBJECT_URLS = 3;
const objectUrls = new Map<string, string>();

function dataUrlToObjectUrl(dataUrl: string): string | null {
  const key = cacheKey(dataUrl, 0);
  const hit = objectUrls.get(key);
  if (hit) return hit;
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const meta = dataUrl.slice(5, comma);
  if (!/;base64$/i.test(meta)) return null;
  try {
    const bin = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: meta.split(';')[0] || 'image/png' }));
    objectUrls.set(key, url);
    while (objectUrls.size > MAX_OBJECT_URLS) {
      const oldest = objectUrls.keys().next().value;
      if (oldest === undefined) break;
      const oldUrl = objectUrls.get(oldest);
      objectUrls.delete(oldest);
      if (oldUrl) URL.revokeObjectURL(oldUrl);
    }
    return url;
  } catch {
    return null;
  }
}

/**
 * Wallpaper URL for CSS. A `data:` URL (dev builds, small wallpapers) is megabytes of text that React would
 * re-write into the style attribute on every render, so it is decoded to a blob URL once and reused. Packaged
 * builds already pass a short `file://` URL, which is returned unchanged.
 */
export function useWallpaperObjectUrl(src: string | null): string | null {
  return useMemo(() => {
    if (!src) return null;
    if (!src.startsWith('data:')) return src;
    return dataUrlToObjectUrl(src) ?? src;
  }, [src]);
}
