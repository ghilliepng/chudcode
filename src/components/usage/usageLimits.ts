/**
 * The subset of the fork's shared/usageLimits the burndown needs (LimitPool, displayLimitWindows,
 * elapsedShare), plus `buildChudLimitPools`, which turns Chud Code's own usage sources into pools:
 * Claude plan windows (5-hour, weekly, weekly per-model such as Fable), GPT windows read through
 * Codex, and the Gemini windows from `agy usage` (or the local estimate).
 */
import type { ClaudeLimitWindow, UsageLimitBar, UsageTimeBucket } from '../../../shared/types';
import type { DriverKind } from '../roadmap/ui';

export type UsageWindowKind = 'session' | 'weekly' | 'monthly' | 'other';

/** The fork's ServerProviderUsageWindow, reduced. */
export interface ServerProviderUsageWindow {
  readonly id: string;
  readonly kind: UsageWindowKind;
  readonly label: string;
  readonly usedPercent: number;
  readonly windowDurationMins?: number;
  /** ISO timestamp. */
  readonly resetsAt?: string;
}

export interface LimitPoolMember {
  readonly window: ServerProviderUsageWindow;
}

export interface LimitPoolWindow {
  readonly id: string;
  readonly kind: UsageWindowKind;
  readonly label: string;
  readonly members: readonly LimitPoolMember[];
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly paceRemainingPercent: number | null;
  readonly resets: ReadonlyArray<{ readonly at: number }>;
  /** Estimated (Gemini local tracker), or an older reading, rather than read from the provider just now. */
  readonly estimated?: boolean;
}

export interface LimitPool {
  readonly driver: DriverKind;
  readonly accounts: ReadonlyArray<{ readonly accentColor?: string }>;
  readonly windows: readonly LimitPoolWindow[];
}

const MINUTE = 60_000;

function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

export function elapsedShare(window: ServerProviderUsageWindow, now: number): number | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null || window.windowDurationMins === undefined) return null;
  const length = window.windowDurationMins * MINUTE;
  if (length <= 0) return null;
  return Math.max(0, Math.min(1, (length - (resetsAt - now)) / length));
}

export function paceRemainingPercent(window: ServerProviderUsageWindow, now: number): number | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : Math.round((1 - elapsed) * 100);
}

export function displayLimitWindows(pool: LimitPool): readonly LimitPoolWindow[] {
  return pool.windows;
}

function poolWindow(w: ServerProviderUsageWindow, now: number, estimated?: boolean): LimitPoolWindow {
  const used = Math.max(0, Math.min(100, w.usedPercent));
  const at = resetMillis(w);
  return {
    id: w.id,
    kind: w.kind,
    label: w.label,
    members: [{ window: w }],
    remainingPercent: 100 - used,
    usedPercent: used,
    paceRemainingPercent: paceRemainingPercent(w, now),
    resets: at !== null && at >= now ? [{ at }] : [],
    ...(estimated ? { estimated: true } : {}),
  };
}

const KIND_ORDER: Record<UsageWindowKind, number> = { session: 0, weekly: 1, monthly: 2, other: 3 };

function claudeWindow(w: ClaudeLimitWindow): ServerProviderUsageWindow {
  const base = { usedPercent: w.usedPct, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}) };
  if (w.id === 'five_hour') return { id: 'five_hour', kind: 'session', label: 'Session', windowDurationMins: 300, ...base };
  if (w.id === 'thirty_day') return { id: 'thirty_day', kind: 'monthly', label: '30-day', windowDurationMins: 43200, ...base };
  if (w.id === 'seven_day') return { id: 'seven_day', kind: 'weekly', label: 'Weekly', windowDurationMins: 10080, ...base };
  // Per-model weekly buckets (seven_day_fable, ...): "Weekly · Fable".
  return { id: w.id, kind: 'weekly', label: w.label || w.id, windowDurationMins: 10080, ...base };
}

function barWindow(bar: UsageLimitBar, now: number): ServerProviderUsageWindow {
  const mins =
    bar.windowMins ??
    (/(5h|5-hour|session)/i.test(`${bar.id} ${bar.label}`) ? 300 : /week/i.test(`${bar.id} ${bar.label}`) ? 10080 : undefined);
  const kind: UsageWindowKind = mins === undefined ? 'other' : mins <= 1440 ? 'session' : mins <= 10080 * 1.5 ? 'weekly' : 'monthly';
  const resetAt = bar.resetAt ?? (bar.resetInMs > 0 ? now + bar.resetInMs : undefined);
  return {
    id: bar.id,
    kind,
    label: bar.label,
    usedPercent: Math.max(0, Math.min(100, 100 - bar.pctLeft)),
    ...(mins !== undefined ? { windowDurationMins: mins } : {}),
    ...(resetAt !== undefined ? { resetsAt: new Date(resetAt).toISOString() } : {}),
  };
}

/** Chud's Claude bars ("claude:session", "claude:main", "claude:seven_day_fable") as plan windows. */
function claudeBarWindow(bar: UsageLimitBar, now: number): ServerProviderUsageWindow {
  const w = barWindow(bar, now);
  const key = bar.id.replace(/^claude:/, '');
  if (key === 'session') return { ...w, id: 'five_hour', kind: 'session', label: 'Session', windowDurationMins: 300 };
  if (key === 'main') return { ...w, id: 'seven_day', kind: 'weekly', label: 'Weekly', windowDurationMins: 10080 };
  return { ...w, id: key, kind: 'weekly', windowDurationMins: 10080 };
}

/** Antigravity bar ids → the fork's window ids (Gemini family first, the shared Claude & GPT bucket "3p"). */
function antigravityWindow(bar: UsageLimitBar, now: number): ServerProviderUsageWindow {
  const w = barWindow(bar, now);
  const key = bar.id.replace(/^antigravity:/, '');
  if (key === 'session') return { ...w, id: 'gemini-session', kind: 'session', label: 'Gemini · Session', windowDurationMins: 300 };
  if (key === 'main') return { ...w, id: 'gemini-weekly', kind: 'weekly', label: 'Gemini · Weekly', windowDurationMins: 10080 };
  if (key === '3p-5h') return { ...w, id: '3p-session', kind: 'session', label: 'Claude and GPT · Session', windowDurationMins: 300 };
  if (key === '3p-weekly') return { ...w, id: '3p-weekly', kind: 'weekly', label: 'Claude and GPT · Weekly', windowDurationMins: 10080 };
  return { ...w, id: key };
}

export function buildChudLimitPools(
  claude: readonly ClaudeLimitWindow[] | null,
  bars: readonly UsageLimitBar[],
  now: number,
  /** The Claude windows are an older reading: marked like an estimate. */
  claudeStale = false
): LimitPool[] {
  const pools: LimitPool[] = [];
  const sort = (ws: LimitPoolWindow[]) => ws.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
  const codex = bars.filter((b) => b.provider === 'codex');
  if (codex.length) pools.push({ driver: 'codex', accounts: [{}], windows: sort(codex.map((b) => poolWindow(barWindow(b, now), now))) });
  if (claude && claude.length) {
    pools.push({ driver: 'claudeAgent', accounts: [{}], windows: sort(claude.map((w) => poolWindow(claudeWindow(w), now, claudeStale))) });
  } else {
    // Plan windows unreadable (signed out, offline): the last bars Chud has, marked as estimates.
    // Bars worked out from local spend alone are left out: their caps fit no particular plan.
    const claudeBars = bars.filter((b) => b.provider === 'claude' && !b.estimated);
    if (claudeBars.length) {
      pools.push({
        driver: 'claudeAgent',
        accounts: [{}],
        windows: sort(claudeBars.map((b) => poolWindow(claudeBarWindow(b, now), now, true))),
      });
    }
  }
  const agy = bars.filter((b) => b.provider === 'antigravity');
  if (agy.length) {
    const windows = agy.map((b) => poolWindow(antigravityWindow(b, now), now, b.checkedSource !== 'agy'));
    // Gemini family before the shared bucket, session before weekly (the fork's antigravity order).
    windows.sort((a, b) => Number(a.id.startsWith('3p')) - Number(b.id.startsWith('3p')) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
    pools.push({ driver: 'antigravity', accounts: [{}], windows });
  }
  return pools;
}

/** The fork's UsageProviderKind for the three providers the roadmap routes to. */
export type UsageProviderKind = 'codex' | 'claude' | 'antigravity';

/** The fork's DailyTotals (one calendar day of token use per provider). */
export interface DailyTotals {
  readonly day: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly byProvider: ReadonlyMap<UsageProviderKind, { costUsd: number; totalTokens: number }>;
}

function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Daily per-provider totals from Chud Code's usage series (buckets of any size, summed per day). */
export function dailyTotalsFromSeries(series: readonly UsageTimeBucket[]): DailyTotals[] {
  const byDay = new Map<string, { costUsd: number; totalTokens: number; byProvider: Map<UsageProviderKind, { costUsd: number; totalTokens: number }> }>();
  for (const b of series) {
    const key = dayKey(b.timestamp);
    let entry = byDay.get(key);
    if (!entry) {
      entry = { costUsd: 0, totalTokens: 0, byProvider: new Map() };
      byDay.set(key, entry);
    }
    entry.costUsd += b.totalCostUsd || 0;
    entry.totalTokens += b.totalTokens || 0;
    for (const provider of ['claude', 'codex', 'antigravity'] as const) {
      const tokens = b.byProviderTokens?.[provider] ?? 0;
      const cost = b.byProviderCost?.[provider] ?? 0;
      if (!tokens && !cost) continue;
      const prev = entry.byProvider.get(provider) ?? { costUsd: 0, totalTokens: 0 };
      entry.byProvider.set(provider, { costUsd: prev.costUsd + cost, totalTokens: prev.totalTokens + tokens });
    }
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, v]) => ({ day, costUsd: v.costUsd, totalTokens: v.totalTokens, byProvider: v.byProvider }));
}
