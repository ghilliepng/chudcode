/**
 * Tracks whether the main desktop window is hidden/minimized.
 *
 * The main BrowserWindow keeps `backgroundThrottling: false` so Chromium's Viz/DirectComposition
 * compositor retains its dark GPU swapchain across minimize/restore (preventing the Windows 11
 * white flash on restore). Because `document.hidden` stays false while minimized under that mode,
 * main pushes explicit `window:visibility` transitions so video playback, decorative animations,
 * and background polling still pause while minimized.
 */

type VisibilityListener = (hidden: boolean) => void;

const listeners = new Set<VisibilityListener>();
let mainHidden = false;
let initialized = false;
let lastNotified: boolean | null = null;

function computeHidden(): boolean {
  return mainHidden || (typeof document !== 'undefined' && document.hidden);
}

function notifyIfChanged(): void {
  const next = computeHidden();
  if (lastNotified === next) return;
  lastNotified = next;
  for (const cb of listeners) {
    try {
      cb(next);
    } catch {
      // isolate listener errors
    }
  }
}

function ensureInitialized(): void {
  if (initialized) return;
  initialized = true;
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', notifyIfChanged);
  }
  if (typeof window !== 'undefined') {
    window.commandDeck?.onWindowVisibility?.((hidden) => {
      mainHidden = Boolean(hidden);
      notifyIfChanged();
    });
  }
  lastNotified = computeHidden();
}

export function isWindowHidden(): boolean {
  ensureInitialized();
  return computeHidden();
}

export function subscribeWindowVisibility(cb: VisibilityListener): () => void {
  ensureInitialized();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
