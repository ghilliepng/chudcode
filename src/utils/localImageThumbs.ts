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

function fetchThumbUrl(key: string, absPath: string, kind: ThumbKind): Promise<string | null> {
  const pending = inflight.get(key);
  if (pending) return pending;
  const api = typeof window !== 'undefined' ? window.commandDeck?.getImageThumbnail : undefined;
  const original = localFileUrl(absPath);
  const job = (api ? api(absPath, kind, window.devicePixelRatio || 1) : Promise.resolve(null))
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
 * loads it another way). A remembered URL is shown at once and re-checked, since the file may have
 * been overwritten since.
 */
export function useLocalImageThumb(absPath: string | undefined, kind: ThumbKind): string | null | undefined {
  const key = absPath ? `${kind}|${absPath}` : '';
  const [state, setState] = useState<{ key: string; url: string | null | undefined }>(() => ({
    key,
    url: remembered.get(key),
  }));
  useEffect(() => {
    if (!key || !absPath) return;
    let active = true;
    void fetchThumbUrl(key, absPath, kind).then((url) => {
      if (active) setState((prev) => (prev.key === key && prev.url === url ? prev : { key, url }));
    });
    return () => {
      active = false;
    };
  }, [key, absPath, kind]);
  if (!key) return undefined;
  return state.key === key ? state.url : remembered.get(key);
}
