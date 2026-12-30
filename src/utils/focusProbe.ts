import type { FocusProbePayload } from '../../shared/types';
import { subscribeWindowVisibility } from './windowVisibility';

interface LongTaskRecord {
  start: number;
  end: number;
  dur: number;
}

const LONG_TASK_THRESHOLD_MS = 100;
const MAX_LONG_TASKS = 16;
const COALESCE_WINDOW_MS = 150;
const POST_PAINT_COLLECT_MS = 250;
const MIN_AWAY_TO_LOG_MS = 500;
const SLOW_RAF1_MS = 100;
const SLOW_RAF2_MS = 150;

let installed = false;

/**
 * Passive focus / visibility-return paint probe.
 * Measures focus/visibilitychange('visible') -> rAF1 -> rAF2 and overlapping main-thread
 * long tasks (>100ms), then writes one compact line to crash.log via main IPC so any future
 * Alt-Tab flash cleanly distinguishes renderer main-thread stalls from GPU/DWM surface discard.
 */
export function installFocusProbe(): void {
  if (installed || typeof window === 'undefined' || typeof document === 'undefined') return;
  installed = true;

  const longTasks: LongTaskRecord[] = [];
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration < LONG_TASK_THRESHOLD_MS) continue;
          longTasks.push({
            start: entry.startTime,
            end: entry.startTime + entry.duration,
            dur: entry.duration,
          });
          if (longTasks.length > MAX_LONG_TASKS) longTasks.shift();
        }
      });
      obs.observe({ type: 'longtask', buffered: false });
    } catch {
      // PerformanceObserver('longtask') unsupported in this environment
    }
  }

  let lastBlurAt = 0;
  let lastHiddenAt = 0;
  let hadBlur = false;
  let hadHidden = false;

  let activeProbe: {
    t0: number;
    trigger: FocusProbePayload['trigger'];
  } | null = null;

  window.addEventListener('blur', () => {
    lastBlurAt = performance.now();
    hadBlur = true;
  });

  const onReturnEvent = (source: 'focus' | 'vis') => {
    const now = performance.now();
    if (activeProbe && now - activeProbe.t0 <= COALESCE_WINDOW_MS) {
      if (activeProbe.trigger !== source) activeProbe.trigger = 'vis+focus';
      return;
    }

    const awayMs = hadBlur ? Math.max(0, Math.round(now - lastBlurAt)) : 0;
    const hiddenMs = hadHidden ? Math.max(0, Math.round(now - lastHiddenAt)) : 0;
    hadBlur = false;
    hadHidden = false;

    const probe = { t0: now, trigger: source as FocusProbePayload['trigger'] };
    activeProbe = probe;
    const atMs = Date.now();

    window.requestAnimationFrame(() => {
      const raf1Ms = Math.max(0, Math.round(performance.now() - probe.t0));
      window.requestAnimationFrame(() => {
        const raf2Ms = Math.max(0, Math.round(performance.now() - probe.t0));
        window.setTimeout(() => {
          if (activeProbe === probe) activeProbe = null;
          const winStart = probe.t0 - 20;
          const winEnd = probe.t0 + raf2Ms + POST_PAINT_COLLECT_MS;
          let longTaskCount = 0;
          let maxLongTaskMs = 0;
          for (const lt of longTasks) {
            if (lt.end >= winStart && lt.start <= winEnd) {
              longTaskCount++;
              const d = Math.round(lt.dur);
              if (d > maxLongTaskMs) maxLongTaskMs = d;
            }
          }

          const shouldLog =
            awayMs >= MIN_AWAY_TO_LOG_MS ||
            hiddenMs >= MIN_AWAY_TO_LOG_MS ||
            raf1Ms >= SLOW_RAF1_MS ||
            raf2Ms >= SLOW_RAF2_MS ||
            longTaskCount > 0;
          if (!shouldLog) return;

          const video = document.querySelector('video');
          const payload: FocusProbePayload = {
            trigger: probe.trigger,
            awayMs,
            hiddenMs,
            raf1Ms,
            raf2Ms,
            longTaskCount,
            maxLongTaskMs,
            videoReadyState: video ? video.readyState : undefined,
            videoPaused: video ? video.paused : undefined,
            atMs,
          };
          window.commandDeck?.logFocusProbe?.(payload);
        }, POST_PAINT_COLLECT_MS);
      });
    });
  };

  window.addEventListener('focus', () => onReturnEvent('focus'));
  subscribeWindowVisibility((hidden) => {
    if (hidden) {
      lastHiddenAt = performance.now();
      hadHidden = true;
    } else {
      onReturnEvent('vis');
    }
  });
}
