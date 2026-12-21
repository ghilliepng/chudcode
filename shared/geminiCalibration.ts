// Pure helpers for the manually-entered Gemini (Antigravity) usage readings.
//
// The user reads real numbers from `/usage` inside their own interactive agy window and types them
// into Chud Code. Between checks the shown "% left" is the entered value minus the usage the local
// tracker recorded since, converted to percent with a calibration factor (percent per USD).
//
// Reset rollover rule: once a window's entered reset time has passed, the entered value no longer
// applies and the bar falls back to the plain local estimate (which is anchored on the first message
// of the new cycle). We do not assume "100% left" because we do not know when the next window
// started or what was used in it before Chud Code saw it.

export const MIN_CALIBRATION_USD = 0.02;
/** Two entries describe the same reset window when their reset times differ by less than this. */
export const SAME_WINDOW_TOLERANCE_MS = 10 * 60_000;
export const EXACT_WINDOW_MS = 2 * 60_000;

export interface ManualWindowReading {
  /** % left as read from /usage (0..100). */
  pctLeft: number;
  /** Absolute epoch ms when the window resets (entered "resets in" + entry time). */
  resetAt: number;
  /** Epoch ms the reading was entered. */
  at: number;
}

const clampPct = (n: number) => Math.max(0, Math.min(100, n));

/**
 * Percent-per-USD derived from two consecutive readings of the same window.
 * Returns null when the pair cannot be used (different window, usage went up, no local usage).
 * The result is clamped to [default/10, default*10] so a noisy pair cannot go wild.
 */
export function deriveCalibrationFactor(
  prev: ManualWindowReading,
  cur: ManualWindowReading,
  usedBetweenUsd: number,
  defaultFactor: number
): number | null {
  if (!(cur.at > prev.at)) return null;
  if (Math.abs(prev.resetAt - cur.resetAt) > SAME_WINDOW_TOLERANCE_MS) return null;
  if (cur.at >= prev.resetAt) return null;
  const delta = prev.pctLeft - cur.pctLeft;
  if (!(delta > 0)) return null;
  if (!(usedBetweenUsd >= MIN_CALIBRATION_USD)) return null;
  const raw = delta / usedBetweenUsd;
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const lo = defaultFactor / 10;
  const hi = defaultFactor * 10;
  return Math.max(lo, Math.min(hi, raw));
}

export interface WindowEstimate {
  /** False once the entered reset time passed: callers should keep the local estimate. */
  applies: boolean;
  pctLeft: number;
  resetAt: number;
}

export function estimateWindow(
  entry: ManualWindowReading,
  now: number,
  usedSinceEntryUsd: number,
  factor: number
): WindowEstimate {
  if (now >= entry.resetAt) return { applies: false, pctLeft: 0, resetAt: entry.resetAt };
  const used = Math.max(0, usedSinceEntryUsd);
  return {
    applies: true,
    pctLeft: clampPct(entry.pctLeft - used * factor),
    resetAt: entry.resetAt,
  };
}

function ago(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60 ? ` ${m % 60}m` : ''} ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** An `agy usage` reading younger than this shows as live. */
export const AGY_LIVE_MS = 10 * 60_000;

/**
 * Label under each Gemini bar. `checkedAt` is the time of the last reading (undefined: never);
 * `source` is 'agy' when it came from `agy usage`, else it was typed in by hand.
 */
export function geminiCheckLabel(checkedAt: number | undefined, now: number, source?: 'agy' | 'manual' | 'codex'): string {
  if (source === 'codex') {
    if (!checkedAt) return 'Not read yet';
    const codexAge = Math.max(0, now - checkedAt);
    return codexAge < AGY_LIVE_MS ? 'Live from Codex' : `From Codex · ${ago(codexAge)}`;
  }
  if (!checkedAt) return 'Estimate (not checked yet)';
  const age = Math.max(0, now - checkedAt);
  if (source === 'agy') return age < AGY_LIVE_MS ? 'Live from agy' : `From agy · ${ago(age)}`;
  if (age < EXACT_WINDOW_MS) {
    const d = new Date(checkedAt);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `Exact as of ${hh}:${mm}`;
  }
  return `Estimate · last checked ${ago(age)}`;
}

export interface GeminiManualInput {
  fiveHourPctLeft?: number;
  fiveHourResetMs?: number;
  weeklyPctLeft?: number;
  weeklyResetMs?: number;
  thirdPartyFiveHourPctLeft?: number;
  thirdPartyWeeklyPctLeft?: number;
}

const FIVE_H = 5 * 3600_000;
const SEVEN_D = 7 * 24 * 3600_000;

/** Validates the manual form payload; returns an error string or null. */
export function validateGeminiManualInput(i: GeminiManualInput): string | null {
  const pct = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;
  const opt = (v: unknown) => v === undefined || pct(v);
  if (!pct(i.fiveHourPctLeft)) return '5-hour % left must be a number from 0 to 100.';
  if (!pct(i.weeklyPctLeft)) return 'Weekly % left must be a number from 0 to 100.';
  if (!opt(i.thirdPartyFiveHourPctLeft) || !opt(i.thirdPartyWeeklyPctLeft)) {
    return 'Claude & GPT % left must be a number from 0 to 100.';
  }
  const dur = (v: unknown, max: number) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= max;
  if (!dur(i.fiveHourResetMs, FIVE_H + 60_000)) return '5-hour reset must be between 1 minute and 5 hours.';
  if (!dur(i.weeklyResetMs, SEVEN_D + 60_000)) return 'Weekly reset must be between 1 minute and 7 days.';
  return null;
}

/** One `agy usage` reading, in the same shape as a manual entry. */
export interface AgyUsageReading {
  fiveHour?: ManualWindowReading;
  weekly?: ManualWindowReading;
  thirdPartyFiveHour?: ManualWindowReading;
  thirdPartyWeekly?: ManualWindowReading;
}

/**
 * Parses `agy usage --json` (agy 1.5.22+): command.data.groups[].buckets[] with
 * id gemini-5h / gemini-weekly / 3p-5h / 3p-weekly, remaining_fraction 0..1 and reset_time (ISO).
 * Disabled buckets and ones without a usable reset time are left out. null when nothing parses.
 */
export function parseAgyUsageJson(text: string, at: number): AgyUsageReading | null {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  const groups = (root as { command?: { data?: { groups?: unknown } } })?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;
  const out: AgyUsageReading = {};
  const slot: Record<string, keyof AgyUsageReading> = {
    'gemini-5h': 'fiveHour',
    'gemini-weekly': 'weekly',
    '3p-5h': 'thirdPartyFiveHour',
    '3p-weekly': 'thirdPartyWeekly',
  };
  for (const g of groups) {
    const buckets = (g as { buckets?: unknown })?.buckets;
    if (!Array.isArray(buckets)) continue;
    for (const b of buckets as Array<Record<string, unknown>>) {
      const key = typeof b?.id === 'string' ? slot[b.id] : undefined;
      if (!key || b.disabled === true) continue;
      const frac = b.remaining_fraction;
      const resetAt = typeof b.reset_time === 'string' ? Date.parse(b.reset_time) : NaN;
      if (typeof frac !== 'number' || !Number.isFinite(frac) || !Number.isFinite(resetAt) || resetAt <= at) continue;
      out[key] = { pctLeft: clampPct(frac * 100), resetAt, at };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}
