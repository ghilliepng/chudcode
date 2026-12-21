import React from 'react';

const RELOAD_KEY = 'chud:chunk-reload-at';
/** Don't reload again within this window, so a chunk that is genuinely missing can't loop. */
const RELOAD_COOLDOWN_MS = 30_000;

const failedChunkRetriers = new Set<() => void>();

/**
 * Called by ErrorBoundary's Retry: chunks whose import failed will be imported again the next time they mount
 * (React re-renders a rejected lazy several times before the boundary shows, so this can't happen automatically).
 */
export function retryFailedChunks(): void {
  for (const fn of failedChunkRetriers) fn();
}

/** True only for "the chunk file is gone" failures, not for errors thrown by the module itself. */
export function isChunkLoadError(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name || '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    name === 'ChunkLoadError' ||
    /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError|Loading chunk [\w-]+ failed/i.test(
      msg
    )
  );
}

/**
 * React.lazy for chunks that may no longer exist on disk.
 *
 * The packaged app loads its pieces (Settings, Usage dashboard, ...) from hashed files in dist/. If the app is
 * rebuilt while a window is still open, those old files are deleted, so opening a modal fails with a
 * "Failed to fetch dynamically imported module" error. Left alone, that error unmounts the whole React tree
 * (a blank window). Instead, for a genuine missing-chunk error only, reload the window once so it picks up the
 * new index.html and chunk names (a reload throws away unsent composer text, so other errors never reload).
 * If the reload already happened a moment ago, rethrow and let the nearest ErrorBoundary show it.
 *
 * React.lazy caches a rejected import forever, so the returned component makes a fresh lazy each time it
 * mounts after a failure: the ErrorBoundary's Retry then really re-runs the import.
 */
export function lazyChunk<T extends React.ComponentType<any>>(
  factory: () => Promise<{ default: T }>
): React.ComponentType<React.ComponentProps<T>> {
  let failed = false;
  let retryRequested = false;
  failedChunkRetriers.add(() => {
    if (failed) retryRequested = true;
  });
  const make = () =>
    React.lazy(() =>
      factory().catch((err: unknown) => {
        failed = true;
        if (!isChunkLoadError(err)) throw err;
        let last = 0;
        try {
          last = Number(window.sessionStorage.getItem(RELOAD_KEY)) || 0;
        } catch {
          // sessionStorage unavailable: fall through to rethrow
          throw err;
        }
        if (Date.now() - last < RELOAD_COOLDOWN_MS) throw err;
        try {
          window.sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
        } catch {
          throw err;
        }
        window.location.reload();
        // Stay suspended (fallback null) until the reload replaces the page
        return new Promise<{ default: T }>(() => {});
      })
    );
  let current = make();
  const Wrapped = (props: React.ComponentProps<T>) => {
    const [Inner] = React.useState(() => {
      if (retryRequested) {
        retryRequested = false;
        failed = false;
        current = make();
      }
      return current;
    });
    return React.createElement(Inner as React.ComponentType<any>, props);
  };
  return Wrapped;
}
