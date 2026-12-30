/**
 * Defers non-visual work (background IPC refreshes, CLI scans, media resume) until after
 * the browser has had a chance to paint the restored frame on Alt-Tab / window focus.
 * Returns a cancel function.
 */
export function scheduleAfterPaint(fn: () => void, delayMs = 60): () => void {
  let cancelled = false;
  let rafId = 0;
  let timerId: number | undefined;
  rafId = window.requestAnimationFrame(() => {
    rafId = 0;
    if (cancelled) return;
    timerId = window.setTimeout(() => {
      timerId = undefined;
      if (!cancelled) fn();
    }, delayMs);
  });
  return () => {
    cancelled = true;
    if (rafId) window.cancelAnimationFrame(rafId);
    if (timerId !== undefined) window.clearTimeout(timerId);
  };
}
