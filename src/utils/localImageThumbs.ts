import { useEffect, useState } from 'react';

/**
 * Chat pictures are drawn from smaller copies the main process makes of big local images (see
 * electron/imageThumbs.ts): a full-size screenshot costs a full decode on every scroll back into view.
 * Opening a picture (viewer, annotate, compare) still uses the original file.
 */
export type ThumbKind = 'inline' | 'tile';

/** file:/// URL for an absolute drive-letter path (never UNC paths), else null. */
export function localFileUrl(p?: string | null): string | null {
  const s = (p || '').trim();
  if (!/^[a-zA-Z]:[\\/]/.test(s)) return null;
  return encodeURI(`file:///${s.replace(/\\/g, '/')}`).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

const MAX_REMEMBERED = 2000;
/** Last known URL per image and kind, so a remounted message shows its picture without a blank frame. */
const remembered = new Map<string, string | null>();
const inflight = new Map<string, Promise<string | null>>();

function remember(key: string, url: string | null): void {
  remembered.delete(key);
  remembered.set(key, url);
  if (remembered.size > MAX_REMEMBERED) {
    const oldest = remembered.keys().next().value;
    if (oldest !== undefined) remembered.delete(oldest);
  }
}

function thumbKey(absPath: string, kind: ThumbKind): string {
  return `${kind}|${absPath}`;
}

/** Returns the last known thumbnail URL synchronously if cached in memory, else undefined. */
export function peekLocalImageThumb(absPath: string | undefined, kind: ThumbKind): string | null | undefined {
  if (!absPath) return undefined;
  return remembered.get(thumbKey(absPath, kind));
}

/** Fetches (and caches) a chat-sized thumbnail URL via the main process, capped at 2x DPR. */
export function fetchLocalImageThumb(absPath: string, kind: ThumbKind): Promise<string | null> {
  const key = thumbKey(absPath, kind);
  const pending = inflight.get(key);
  if (pending) return pending;
  const api = typeof window !== 'undefined' ? window.commandDeck?.getImageThumbnail : undefined;
  const original = localFileUrl(absPath);
  const cappedDpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
  const job = (api ? api(absPath, kind, cappedDpr) : Promise.resolve(null))
    .then((shown) => (shown ? localFileUrl(shown) || original : original))
    .catch(() => original)
    .then((url) => {
      remember(key, url);
      return url;
    });
  inflight.set(key, job);
  void job.finally(() => inflight.delete(key));
  return job;
}

/**
 * URL to draw a local image at chat size: a smaller copy when the original is big, else the file
 * itself. `undefined` while the first lookup runs; `null` when the path has no file URL (the caller
 * loads it another way). When `enabled` is false (e.g. offscreen), returns any remembered URL
 * without firing an IPC lookup until the element nears the viewport.
 */
export function useLocalImageThumb(
  absPath: string | undefined,
  kind: ThumbKind,
  enabled = true
): string | null | undefined {
  const key = absPath ? thumbKey(absPath, kind) : '';
  const [state, setState] = useState<{ key: string; url: string | null | undefined }>(() => ({
    key,
    url: remembered.get(key),
  }));
  useEffect(() => {
    if (!enabled || !key || !absPath) return;
    let active = true;
    void fetchLocalImageThumb(absPath, kind).then((url) => {
      if (active) setState((prev) => (prev.key === key && prev.url === url ? prev : { key, url }));
    });
    return () => {
      active = false;
    };
  }, [enabled, key, absPath, kind]);
  if (!key) return undefined;
  return state.key === key ? state.url : remembered.get(key);
}
