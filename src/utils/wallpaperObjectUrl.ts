import { useMemo } from 'react';

const MAX_OBJECT_URLS = 3;
const objectUrls = new Map<string, string>();

function dataUrlKey(dataUrl: string): string {
  return `${dataUrl.length}|${dataUrl.slice(0, 64)}|${dataUrl.slice(-64)}`;
}

function dataUrlToObjectUrl(dataUrl: string): string | null {
  const key = dataUrlKey(dataUrl);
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
