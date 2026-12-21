// Auto-resume wording shared by the desktop UI and the phone page.
import type { AutoResumeState } from './types';
import { formatCountdown } from './pricing';

/** "15:02", or "Thu 15:02" when it isn't today. */
export function formatResumeTime(at: number, now = Date.now()): string {
  const when = new Date(at);
  const time = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (when.toDateString() === new Date(now).toDateString()) return time;
  return `${when.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** True while a resume is waiting for its time (not already sent, not given up). */
export function isResumeScheduled(state: AutoResumeState | undefined): state is AutoResumeState {
  return !!state && !state.sentAt && !state.gaveUp;
}

/** Banner line, or null when there is nothing to show. */
export function autoResumeLabel(state: AutoResumeState | undefined, now = Date.now()): string | null {
  if (!state || state.sentAt) return null;
  if (state.gaveUp) return 'Auto-resume gave up';
  const left = state.at - now;
  if (left <= 0) return 'Auto-resuming shortly';
  const inText = left < 60_000 ? '<1m' : formatCountdown(state.at, now);
  return `Auto-resuming at ${formatResumeTime(state.at, now)} (in ${inText})`;
}
