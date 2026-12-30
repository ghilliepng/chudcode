import type { Session, SessionTriagePatch } from './types';
import { sessionOrderKey } from './sessionOrder';

export const THREAD_LIST_SETTLED_INITIAL_COUNT = 10;
export const THREAD_LIST_SETTLED_PAGE_COUNT = 25;
export const DEFAULT_AUTO_SETTLE_DAYS = 7;
export const WORKING_EXIT_GRACE_MS = 2_000;
export const STALE_EXIT_MS = 60_000;

/** Sentinel timestamp for "Snooze indefinitely" (matches t3code). */
export const INDEFINITE_SNOOZE_UNTIL = Date.parse('9999-12-31T23:59:59.000Z');

export type ThreadListSection = 'pinned' | 'active' | 'working' | 'snoozed' | 'settled';

export type ThreadListStatus =
  | 'approval'
  | 'input'
  | 'working'
  | 'limited'
  | 'failed'
  | 'ready';

export type ThreadTopStatusIcon =
  | 'approval'
  | 'input'
  | 'working'
  | 'failed'
  | 'limited'
  | 'woke'
  | 'done';

export interface ThreadTopStatus {
  readonly icon: ThreadTopStatusIcon;
  readonly label: string;
  readonly tone: 'amber' | 'indigo' | 'sky' | 'rose' | 'emerald';
}

export type UnreadBadgeState = 'finished' | 'needs_input';

export interface ThreadAttentionContext {
  readonly hasPendingConfirm?: boolean;
  readonly pendingConfirmKind?: 'tool' | 'plan' | 'question' | null;
  readonly unreadState?: UnreadBadgeState;
  readonly descendantAttn?: 'confirm' | 'needs_input' | 'finished' | null;
  readonly hasRunningDescendant?: boolean;
}

export interface DescendantRunSummary {
  readonly runningAncestors: ReadonlySet<string>;
  readonly earliestRunningStartedAtByParent: ReadonlyMap<string, number>;
  readonly latestRunningStartedAtByParent: ReadonlyMap<string, number>;
  readonly latestDescendantCompletedAtByParent: ReadonlyMap<string, number>;
}

/**
 * Walks nested sub-sessions (skipping archived sessions and inline subagents)
 * and aggregates active/completed run metadata onto every ancestor up to the root thread.
 */
export function computeDescendantRunSummary(sessions: readonly Session[]): DescendantRunSummary {
  const byId = new Map<string, Session>();
  for (const s of sessions) {
    if (!s) continue;
    byId.set(s.id, s);
  }

  const runningAncestors = new Set<string>();
  const earliestRunningStartedAtByParent = new Map<string, number>();
  const latestRunningStartedAtByParent = new Map<string, number>();
  const latestDescendantCompletedAtByParent = new Map<string, number>();

  for (const s of sessions) {
    if (!s || s.archived) continue;
    const isRunning = isSessionActivelyWorking(s);
    // Inline subagents only count while running (a lone working subagent keeps its thread Working).
    if (s.originToolUseId && !isRunning) continue;
    if (!s.parentId) continue;

    const runStart = isRunning
      ? s.status === 'running'
        ? (s.lastRunStartedAt || s.updatedAt || s.createdAt || 0)
        : (earliestRunningBackgroundTaskStart(s) || s.lastRunStartedAt || s.updatedAt || s.createdAt || 0)
      : 0;
    const completedAt = s.lastRunCompletedAt || s.lastMessageAt || 0;

    let curParentId: string | undefined = s.parentId;
    const visited = new Set<string>([s.id]);
    while (curParentId && !visited.has(curParentId)) {
      visited.add(curParentId);
      if (isRunning) {
        runningAncestors.add(curParentId);
        if (runStart > 0) {
          const prevEarliest = earliestRunningStartedAtByParent.get(curParentId);
          if (prevEarliest === undefined || runStart < prevEarliest) {
            earliestRunningStartedAtByParent.set(curParentId, runStart);
          }
          const prevLatest = latestRunningStartedAtByParent.get(curParentId);
          if (prevLatest === undefined || runStart > prevLatest) {
            latestRunningStartedAtByParent.set(curParentId, runStart);
          }
        }
      }
      if (completedAt > 0) {
        const prevCompleted = latestDescendantCompletedAtByParent.get(curParentId);
        if (prevCompleted === undefined || completedAt > prevCompleted) {
          latestDescendantCompletedAtByParent.set(curParentId, completedAt);
        }
      }
      const parent = byId.get(curParentId);
      curParentId = parent?.parentId;
    }
  }

  return {
    runningAncestors,
    earliestRunningStartedAtByParent,
    latestRunningStartedAtByParent,
    latestDescendantCompletedAtByParent,
  };
}

/**
 * Resolves a session ID (which may be a nested sub-session) up to its top-level root thread ID.
 */
export function resolveRootThreadId(
  sessions: readonly Session[],
  sessionId: string | null
): string | null {
  if (!sessionId) return null;
  const byId = new Map<string, Session>();
  for (const s of sessions) {
    if (!s) continue;
    byId.set(s.id, s);
  }
  let cur = byId.get(sessionId);
  if (!cur) return sessionId;
  const visited = new Set<string>([cur.id]);
  while (cur.parentId && !visited.has(cur.parentId)) {
    const parent = byId.get(cur.parentId);
    if (!parent) break;
    visited.add(parent.id);
    cur = parent;
  }
  return cur.id;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
const HOUR_MS = 60 * 60 * 1_000;
const ORDER_CLOCK_SKEW_MS = 60_000;
const IMPLIED_KEY_WIDTH = 10;
const IMPLIED_KEY_MAX_MS = 26 ** IMPLIED_KEY_WIDTH - 1;
const LEADING_ORDER_TIER = 'b';

// ---------------------------------------------------------------------------
// Lexicographical order keys (1:1 port of t3code pinOrderKey / activeOrderKey)
// ---------------------------------------------------------------------------

const MIN_CODE = 97; // 'a'
const MAX_CODE = 122; // 'z'

/**
 * Generates a lowercase alphabetic key strictly between `before` and `after`
 * (null means unbounded). Returns null when no midpoint fits (caller regenerates spread keys).
 */
export function pinOrderKeyBetween(before: string | null, after: string | null): string | null {
  if (before !== null && after !== null && before >= after) return null;
  const a = before ?? '';
  const b = after ?? '';
  let prefix = '';
  let i = 0;
  while (i <= 48) {
    const lo = i < a.length ? a.charCodeAt(i) : MIN_CODE;
    const hi = i < b.length ? b.charCodeAt(i) : MAX_CODE + 1;
    if (lo > hi) return null;
    if (lo === hi) {
      // If `b` ended here and `a` had `'a'`, no shorter string is strictly between them.
      if (after !== null && i >= b.length) return null;
      prefix += String.fromCharCode(lo);
      i += 1;
      continue;
    }
    if (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = prefix + String.fromCharCode(mid);
      if ((before === null || before < candidate) && (after === null || candidate < after)) {
        return candidate;
      }
      return null;
    }
    // Adjacent characters (`hi === lo + 1`): descend into the lower branch.
    prefix += String.fromCharCode(lo);
    i += 1;
    if (i >= a.length) {
      const candidate = `${prefix}n`;
      if ((before === null || before < candidate) && (after === null || candidate < after)) {
        return candidate;
      }
    }
  }
  return null;
}

export function generateSpreadOrderKeys(count: number): string[] {
  if (count <= 0) return [];
  const out: string[] = [];
  const width = Math.max(2, Math.ceil(Math.log(count + 2) / Math.log(26)) + 1);
  const max = 26 ** width - 1;
  const step = Math.max(1, Math.floor(max / (count + 1)));
  for (let idx = 1; idx <= count; idx += 1) {
    let val = Math.min(max - 1, idx * step);
    let str = '';
    for (let d = 0; d < width; d += 1) {
      str = String.fromCharCode(MIN_CODE + (val % 26)) + str;
      val = Math.floor(val / 26);
    }
    out.push(`m${str}n`);
  }
  return out;
}

/**
 * Implied descending sort key for Active threads (newest timestamp sorts first).
 * Lives in a leading `'0'` tier ahead of spread keys so drops only write the moved row.
 */
export function activeOrderKeyAt(timestampMs: number): string {
  let value = IMPLIED_KEY_MAX_MS - Math.min(Math.max(Math.floor(timestampMs), 0), IMPLIED_KEY_MAX_MS);
  let digits = '';
  for (let index = 0; index < IMPLIED_KEY_WIDTH; index += 1) {
    digits = String.fromCharCode(MIN_CODE + (value % 26)) + digits;
    value = Math.floor(value / 26);
  }
  return `${LEADING_ORDER_TIER}${digits}n`;
}

export function planReorderKeys(input: {
  readonly orderedIds: readonly string[];
  readonly keysById: ReadonlyMap<string, string | null | undefined>;
  readonly movedId: string;
  readonly topKey?: string | null;
}): Array<{ readonly id: string; readonly orderKey: string }> {
  const { orderedIds, keysById, movedId, topKey } = input;
  const movedIndex = orderedIds.indexOf(movedId);
  if (movedIndex === -1) return [];
  const beforeId = movedIndex > 0 ? orderedIds[movedIndex - 1] : null;
  const afterId = movedIndex < orderedIds.length - 1 ? orderedIds[movedIndex + 1] : null;
  const beforeKey = beforeId !== null ? (keysById.get(beforeId) ?? null) : null;
  const afterKey = afterId !== null ? (keysById.get(afterId) ?? null) : null;
  const beforeUsable = beforeId === null || beforeKey !== null;
  const afterUsable = afterId === null || afterKey !== null;

  if (beforeUsable && afterUsable) {
    const lower =
      beforeKey === null && topKey && (afterKey === null || topKey < afterKey) ? topKey : beforeKey;
    const key = pinOrderKeyBetween(lower, afterKey);
    if (key !== null) return [{ id: movedId, orderKey: key }];
  }

  const keys = generateSpreadOrderKeys(orderedIds.length);
  return orderedIds.flatMap((id, index) => {
    const key = keys[index]!;
    return keysById.get(id) === key ? [] : [{ id, orderKey: key }];
  });
}

// ---------------------------------------------------------------------------
// Activity, Settlement, and Auto-Settle
// ---------------------------------------------------------------------------

export function resolveThreadActivityTimestamp(s: Session): number {
  let latest = 0;
  for (const c of [
    s.lastUserMessageAt,
    s.lastMessageAt,
    s.lastRunStartedAt,
    s.lastRunCompletedAt,
    s.lastMessagePreview?.timestamp,
  ]) {
    if (typeof c === 'number' && Number.isFinite(c) && c > latest) latest = c;
  }
  if (latest > 0) return latest;
  if (typeof s.updatedAt === 'number' && s.updatedAt > 0) return s.updatedAt;
  return s.createdAt || 0;
}

export function resolveSettledThreadTimestamp(s: Session): number {
  if (typeof s.settledAt === 'number' && Number.isFinite(s.settledAt) && s.settledAt > 0) {
    return s.settledAt;
  }
  return resolveThreadActivityTimestamp(s);
}

/** The triage change behind every explicit settle (sidebar button, drag, confirmed PR merge). */
export function settledTriagePatch(nowMs: number): SessionTriagePatch {
  return {
    settledOverride: 'settled',
    settledAt: nowMs,
    pinnedAt: null,
    pinOrderKey: null,
    snoozedAt: null,
    snoozedUntil: null,
  };
}

export function isAutoSettlementCandidate(
  s: Session,
  nowMs: number,
  options: {
    readonly autoSettleAfterDays: number | null;
    readonly hasPendingConfirm?: boolean;
    readonly hasRunningDescendant?: boolean;
  }
): { settle: boolean; settledAt?: number } {
  const days = options.autoSettleAfterDays;
  if (days === null || !Number.isFinite(days) || days <= 0) return { settle: false };
  if (s.archived || s.originToolUseId) return { settle: false };
  if (s.settledOverride === 'settled') return { settle: false };
  if (s.pinnedAt != null) return { settle: false };
  if (isSessionActivelyWorking(s) || options.hasRunningDescendant) return { settle: false };
  if (options.hasPendingConfirm) return { settle: false };
  if (effectiveSnoozed(s, { nowMs, hasPendingConfirm: options.hasPendingConfirm })) {
    return { settle: false };
  }
  const activityAt = resolveThreadActivityTimestamp(s);
  const timerWakeAt =
    typeof s.snoozedUntil === 'number' && s.snoozedUntil <= nowMs ? s.snoozedUntil : 0;
  const anchor = Math.max(activityAt, s.unsettledAt || 0, timerWakeAt, s.createdAt || 0);
  if (anchor <= 0) return { settle: false };
  if (anchor < nowMs - days * DAY_MS) {
    return { settle: true, settledAt: activityAt || anchor };
  }
  return { settle: false };
}

// ---------------------------------------------------------------------------
// Snooze & Wake (1:1 port of t3code threadSettled.ts)
// ---------------------------------------------------------------------------

export function isIndefiniteSnooze(snoozedUntil: number): boolean {
  return snoozedUntil >= INDEFINITE_SNOOZE_UNTIL;
}

export function threadRaisedHandWhileSnoozed(
  s: Session,
  ctx: { readonly hasPendingConfirm?: boolean; readonly unreadState?: UnreadBadgeState } = {}
): boolean {
  if (ctx.hasPendingConfirm) return true;
  const snoozedAt = s.snoozedAt ?? null;
  if (s.status === 'rate_limited') {
    // An already-limited thread can be deliberately snoozed; only a new limit wakes it.
    const limitAt = Math.max(s.autoResume?.limitedAt ?? 0, s.lastRunCompletedAt ?? 0, s.lastMessageAt ?? 0) || s.updatedAt || 0;
    if (snoozedAt === null || limitAt > snoozedAt) return true;
  }
  if (ctx.unreadState === 'needs_input') {
    const msgAt = s.lastRunCompletedAt || s.lastMessageAt || s.updatedAt || 0;
    if (snoozedAt === null || msgAt > snoozedAt) return true;
  }
  if (s.status === 'error') {
    const failedAt = s.lastRunCompletedAt || s.lastMessageAt || s.updatedAt || 0;
    if (snoozedAt === null || failedAt > snoozedAt) return true;
  }
  return false;
}

export function canSnooze(
  s: Session,
  ctx: { readonly hasPendingConfirm?: boolean } = {}
): boolean {
  if (ctx.hasPendingConfirm) return false;
  return true;
}

export function effectiveSnoozed(
  s: Session,
  options: {
    readonly nowMs: number;
    readonly hasPendingConfirm?: boolean;
    readonly unreadState?: UnreadBadgeState;
  }
): boolean {
  if (typeof s.snoozedUntil !== 'number' || !Number.isFinite(s.snoozedUntil)) return false;
  if (s.snoozedUntil <= options.nowMs) return false;
  return !threadRaisedHandWhileSnoozed(s, options);
}

export function threadWokeAt(
  s: Session,
  options: {
    readonly nowMs: number;
    readonly hasPendingConfirm?: boolean;
    readonly unreadState?: UnreadBadgeState;
  }
): number | null {
  if (typeof s.snoozedUntil !== 'number' || !Number.isFinite(s.snoozedUntil)) return null;
  if (threadRaisedHandWhileSnoozed(s, options)) {
    const eventAt = s.lastRunCompletedAt || s.lastMessageAt || s.updatedAt || s.snoozedAt || null;
    return eventAt;
  }
  return s.snoozedUntil <= options.nowMs ? s.snoozedUntil : null;
}

export function isThreadWokeUnseen(
  s: Session,
  options: {
    readonly nowMs: number;
    readonly hasPendingConfirm?: boolean;
    readonly unreadState?: UnreadBadgeState;
  }
): boolean {
  if (s.settledOverride === 'settled') return false;
  const wokeAt = threadWokeAt(s, options);
  if (wokeAt === null) return false;
  const visitedAt = s.lastVisitedAt ?? 0;
  const completedAt = s.lastRunCompletedAt ?? 0;
  return visitedAt < wokeAt && completedAt < wokeAt;
}

export interface SnoozePreset {
  readonly id: string;
  readonly label: string;
  readonly whenLabel: string;
  readonly snoozedUntil: number;
}

function formatTimeOfDay(date: Date): string {
  return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function addDays(base: Date, days: number): Date {
  const next = new Date(base.getTime());
  next.setDate(next.getDate() + days);
  return next;
}

/** T3 Code's default snooze presets, sorted soonest-first and deduped by minute. */
export function resolveSnoozePresets(now: Date = new Date()): SnoozePreset[] {
  const candidates: Array<{ id: string; label: string; wake: Date; labelNamesDay: boolean }> = [];

  // In 1 hour
  candidates.push({
    id: 'after:60',
    label: 'In 1 hour',
    wake: new Date(now.getTime() + 60 * 60_000),
    labelNamesDay: false,
  });

  // In 3 hours
  candidates.push({
    id: 'after:180',
    label: 'In 3 hours',
    wake: new Date(now.getTime() + 180 * 60_000),
    labelNamesDay: false,
  });

  // Later today (6:00 PM if still ahead)
  const evening = new Date(now.getTime());
  evening.setHours(18, 0, 0, 0);
  if (evening.getTime() > now.getTime() + 15 * 60_000) {
    candidates.push({
      id: 'at:today:18:00',
      label: 'This evening',
      wake: evening,
      labelNamesDay: true,
    });
  }

  // Tomorrow 9:00 AM
  const tomorrow = addDays(now, 1);
  tomorrow.setHours(9, 0, 0, 0);
  candidates.push({
    id: 'at:tomorrow:09:00',
    label: 'Tomorrow',
    wake: tomorrow,
    labelNamesDay: true,
  });

  // Next Monday 9:00 AM
  const daysUntilMon = (1 - now.getDay() + 7) % 7 || 7;
  if (daysUntilMon > 1) {
    const nextMon = addDays(now, daysUntilMon);
    nextMon.setHours(9, 0, 0, 0);
    candidates.push({
      id: 'at:monday:09:00',
      label: 'Next week',
      wake: nextMon,
      labelNamesDay: false,
    });
  }

  const seenMinutes = new Set<number>();
  const resolved: SnoozePreset[] = candidates
    .sort((a, b) => a.wake.getTime() - b.wake.getTime())
    .filter((c) => {
      const m = Math.floor(c.wake.getTime() / 60_000);
      if (seenMinutes.has(m)) return false;
      seenMinutes.add(m);
      return true;
    })
    .map((c) => {
      const time = formatTimeOfDay(c.wake);
      const sameDay = c.wake.toDateString() === now.toDateString();
      const weekday = c.wake.toLocaleDateString(undefined, { weekday: 'short' });
      return {
        id: c.id,
        label: c.label,
        whenLabel: c.labelNamesDay || sameDay ? time : `${weekday} ${time}`,
        snoozedUntil: c.wake.getTime(),
      };
    });

  resolved.push({
    id: 'indefinite',
    label: 'Indefinitely',
    whenLabel: '',
    snoozedUntil: INDEFINITE_SNOOZE_UNTIL,
  });
  return resolved;
}

export function snoozeWakeLabel(snoozedUntil: number, nowMs: number): string {
  if (isIndefiniteSnooze(snoozedUntil)) return '∞';
  if (!Number.isFinite(snoozedUntil) || snoozedUntil <= nowMs) return 'now';
  const minutes = Math.max(1, Math.floor(snoozedUntil / 60_000) - Math.floor(nowMs / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.ceil(minutes / 60)}h`;
  return `${Math.ceil(minutes / (24 * 60))}d`;
}

export type CustomSnoozeInput =
  | { readonly mode: 'duration'; readonly amount: number; readonly unit: 'minutes' | 'hours' | 'days' }
  | { readonly mode: 'date'; readonly date: string; readonly time: string };

export function resolveCustomSnooze(input: CustomSnoozeInput, now: Date = new Date()): number | null {
  let wakeMs: number;
  if (input.mode === 'duration') {
    if (!Number.isFinite(input.amount) || input.amount <= 0) return null;
    const unitMs =
      input.unit === 'minutes' ? 60_000 : input.unit === 'hours' ? HOUR_MS : DAY_MS;
    wakeMs = now.getTime() + input.amount * unitMs;
  } else {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !/^\d{2}:\d{2}$/.test(input.time)) return null;
    const wake = new Date(`${input.date}T${input.time}:00`);
    wakeMs = wake.getTime();
  }
  return Number.isFinite(wakeMs) && wakeMs > now.getTime() ? wakeMs : null;
}

// ---------------------------------------------------------------------------
// Thread status, unseen completion/failure, and visual receding (1:1 t3code)
// ---------------------------------------------------------------------------

export function hasUnseenCompletion(s: Session, unreadState?: UnreadBadgeState): boolean {
  if (unreadState === 'finished') return true;
  const completedAt = s.lastRunCompletedAt;
  if (typeof completedAt !== 'number' || !Number.isFinite(completedAt) || completedAt <= 0) {
    return false;
  }
  if (isSessionActivelyWorking(s) || s.status === 'error' || s.status === 'rate_limited') return false;
  if (typeof s.lastVisitedAt !== 'number' || !Number.isFinite(s.lastVisitedAt)) return false;
  return completedAt > s.lastVisitedAt;
}

export function hasUnseenRunFailure(s: Session): boolean {
  if (s.status !== 'error') return false;
  if (typeof s.lastVisitedAt !== 'number' || !Number.isFinite(s.lastVisitedAt)) return true;
  const failedAt = s.lastRunCompletedAt || s.lastMessageAt || s.updatedAt || 0;
  return failedAt > s.lastVisitedAt;
}

export function resolveThreadListStatus(
  s: Session,
  ctx: ThreadAttentionContext = {}
): ThreadListStatus {
  if (ctx.hasPendingConfirm) {
    return ctx.pendingConfirmKind === 'question' ? 'input' : 'approval';
  }
  if (ctx.descendantAttn === 'confirm') return 'approval';
  if (ctx.unreadState === 'needs_input' || ctx.descendantAttn === 'needs_input') return 'input';
  if (s.status === 'running') return 'working';
  if (s.status === 'rate_limited') return 'limited';
  if (s.status === 'error' && hasUnseenRunFailure(s)) return 'failed';
  if (ctx.hasRunningDescendant || hasRunningBackgroundTask(s)) return 'working';
  return 'ready';
}

/** A background task (e.g. a background command or subagent) is still running in this thread. */
export function hasRunningBackgroundTask(s: Session): boolean {
  return Boolean(s.activeBackgroundTasks?.some((t) => t.status === 'running'));
}

/** True when a session has an active turn or an in-flight background task. */
export function isSessionActivelyWorking(s: Session): boolean {
  return s.status === 'running' || hasRunningBackgroundTask(s);
}

/** Earliest `startedAt` timestamp among currently running background tasks, or null if none. */
export function earliestRunningBackgroundTaskStart(s: Session): number | null {
  if (!s.activeBackgroundTasks?.length) return null;
  let earliest = 0;
  for (const t of s.activeBackgroundTasks) {
    if (
      t.status === 'running' &&
      typeof t.startedAt === 'number' &&
      Number.isFinite(t.startedAt) &&
      t.startedAt > 0
    ) {
      if (earliest === 0 || t.startedAt < earliest) earliest = t.startedAt;
    }
  }
  return earliest > 0 ? earliest : null;
}

export function resolveThreadTopStatus(
  s: Session,
  ctx: ThreadAttentionContext & { readonly nowMs: number }
): {
  readonly status: ThreadListStatus;
  readonly topStatus: ThreadTopStatus | null;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
} {
  const status = resolveThreadListStatus(s, ctx);
  const isUnread =
    hasUnseenCompletion(s, ctx.unreadState) || ctx.descendantAttn === 'finished';
  const isWoke = isThreadWokeUnseen(s, {
    nowMs: ctx.nowMs,
    hasPendingConfirm: ctx.hasPendingConfirm,
    unreadState: ctx.unreadState,
  });

  let topStatus: ThreadTopStatus | null = null;
  if (status === 'approval') {
    topStatus = { icon: 'approval', label: 'Approval', tone: 'amber' };
  } else if (status === 'input') {
    topStatus = { icon: 'input', label: 'Input', tone: 'indigo' };
  } else if (status === 'working') {
    topStatus = { icon: 'working', label: 'Working', tone: 'sky' };
  } else if (status === 'limited') {
    topStatus = { icon: 'limited', label: 'Limited', tone: 'amber' };
  } else if (status === 'failed') {
    topStatus = { icon: 'failed', label: 'Failed', tone: 'rose' };
  } else if (isWoke) {
    topStatus = { icon: 'woke', label: 'Woke', tone: 'sky' };
  } else if (isUnread) {
    topStatus = { icon: 'done', label: 'Done', tone: 'emerald' };
  }

  return { status, topStatus, isUnread, isWoke };
}

/**
 * Whether a row steps back visually: it is busy, or it is read and has nothing new.
 * Exact 1:1 port of t3code `shouldRecedeThreadListRow`.
 */
export function shouldRecedeThreadListRow(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected?: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === 'input' ||
    input.status === 'approval' ||
    input.status === 'failed' ||
    input.status === 'limited'
  ) {
    return false;
  }
  if (input.status === 'working') return true;
  if (input.status === 'ready') return !input.isUnread && !input.isWoke;
  return false;
}

// ---------------------------------------------------------------------------
// Working detection, inbox sorting, and section partitioning (1:1 t3code)
// ---------------------------------------------------------------------------

export function isThreadWorking(
  s: Session,
  ctx: {
    readonly hasPendingConfirm?: boolean;
    readonly descendantConfirm?: boolean;
    readonly hasRunningDescendant?: boolean;
    readonly unreadState?: UnreadBadgeState;
    readonly descendantAttn?: 'confirm' | 'needs_input' | 'finished' | null;
  } = {}
): boolean {
  if (ctx.hasPendingConfirm || ctx.descendantConfirm) return false;
  if (ctx.unreadState === 'needs_input' || ctx.descendantAttn === 'needs_input') return false;
  if (s.status === 'running') return true;
  if (ctx.hasRunningDescendant || hasRunningBackgroundTask(s)) {
    if (s.status === 'rate_limited') return false;
    if (s.status === 'error' && hasUnseenRunFailure(s)) return false;
    return true;
  }
  return false;
}

export function resolveThreadListSection(input: {
  readonly snoozed: boolean;
  readonly settled: boolean;
  readonly pinned: boolean;
  readonly working?: boolean;
}): ThreadListSection {
  if (input.snoozed) return 'snoozed';
  if (input.settled) return 'settled';
  if (input.pinned) return 'pinned';
  if (input.working) return 'working';
  return 'active';
}

function activeAnchorTimestampMs(s: Session): number {
  return Math.max(s.createdAt || 0, s.unsettledAt || 0, sessionOrderKey(s));
}

function inboxReturnTimestampMs(s: Session, observedReturnAt?: number): number {
  return Math.max(
    s.createdAt || 0,
    s.unsettledAt || 0,
    s.lastRunCompletedAt || 0,
    s.lastMessageAt || 0,
    sessionOrderKey(s),
    observedReturnAt || 0
  );
}

export function computeActiveSortKey(
  s: Session,
  workingShelfEnabled: boolean,
  observedReturnAt?: number
): string {
  if (!workingShelfEnabled) {
    if (s.activeOrderKey) return s.activeOrderKey;
    return activeOrderKeyAt(activeAnchorTimestampMs(s));
  }
  const returnedAt = inboxReturnTimestampMs(s, observedReturnAt);
  if (
    observedReturnAt === undefined &&
    s.activeOrderKey &&
    typeof s.activeOrderAt === 'number' &&
    returnedAt <= s.activeOrderAt
  ) {
    const top = activeOrderKeyAt(s.activeOrderAt + ORDER_CLOCK_SKEW_MS);
    return s.activeOrderKey < top ? top : s.activeOrderKey;
  }
  return activeOrderKeyAt(returnedAt);
}

export function sortPinnedThreads<T extends Session>(threads: readonly T[]): T[] {
  if (threads.length < 2) return [...threads];
  const keyed: T[] = [];
  const keyless: T[] = [];
  for (const t of threads) {
    if (t.pinOrderKey) keyed.push(t);
    else keyless.push(t);
  }
  keyed.sort((a, b) =>
    a.pinOrderKey! < b.pinOrderKey!
      ? -1
      : a.pinOrderKey! > b.pinOrderKey!
        ? 1
        : a.id.localeCompare(b.id)
  );
  keyless.sort(
    (a, b) => (b.pinnedAt || b.createdAt || 0) - (a.pinnedAt || a.createdAt || 0) || a.id.localeCompare(b.id)
  );
  return [...keyed, ...keyless];
}

export function sortActiveThreads<T extends Session>(
  threads: readonly T[],
  workingShelfEnabled: boolean,
  observedReturnAt?: (s: T) => number | undefined
): T[] {
  if (threads.length < 2) return [...threads];
  const keys = new Map(
    threads.map((t) => [t, computeActiveSortKey(t, workingShelfEnabled, observedReturnAt?.(t))] as const)
  );
  return [...threads].sort((a, b) => {
    const ka = keys.get(a)!;
    const kb = keys.get(b)!;
    return (ka < kb ? -1 : ka > kb ? 1 : 0) || a.id.localeCompare(b.id);
  });
}

export function sortWorkingThreads<T extends Session>(
  threads: readonly T[],
  descendantRunStartedAt?: ReadonlyMap<string, number>
): T[] {
  if (threads.length < 2) return [...threads];
  return [...threads].sort((a, b) => {
    const ta = Math.max(
      a.lastRunStartedAt || 0,
      descendantRunStartedAt?.get(a.id) || 0,
      sessionOrderKey(a),
      a.createdAt || 0
    );
    const tb = Math.max(
      b.lastRunStartedAt || 0,
      descendantRunStartedAt?.get(b.id) || 0,
      sessionOrderKey(b),
      b.createdAt || 0
    );
    return tb - ta || a.id.localeCompare(b.id);
  });
}

export function sortSnoozedThreads<T extends Session>(threads: readonly T[]): T[] {
  if (threads.length < 2) return [...threads];
  return [...threads].sort(
    (a, b) => (a.snoozedUntil || 0) - (b.snoozedUntil || 0) || a.id.localeCompare(b.id)
  );
}

export function sortSettledThreads<T extends Session>(threads: readonly T[]): T[] {
  if (threads.length < 2) return [...threads];
  return [...threads].sort(
    (a, b) =>
      resolveSettledThreadTimestamp(b) - resolveSettledThreadTimestamp(a) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export interface PartitionThreadListInput {
  readonly sessions: readonly Session[];
  readonly nowMs: number;
  readonly scopedProjectIds?: ReadonlySet<string> | null;
  readonly workingShelfEnabled?: boolean;
  readonly pendingConfirmSessionIds?: ReadonlySet<string>;
  readonly unreadBySession?: Record<string, UnreadBadgeState>;
  readonly descendantConfirmSessionIds?: ReadonlySet<string>;
  readonly descendantRunningSessionIds?: ReadonlySet<string>;
  readonly descendantAttnByParent?: ReadonlyMap<string, 'confirm' | 'needs_input' | 'finished'>;
  /** Optional precomputed summary from `computeDescendantRunSummary(sessions)` to avoid recomputing it. */
  readonly descendantRunSummary?: DescendantRunSummary;
  readonly isWorking?: (s: Session) => boolean;
  readonly observedReturnAt?: (s: Session) => number | undefined;
}

export interface ThreadListPartition {
  readonly visibleThreads: readonly Session[];
  readonly pinnedThreads: readonly Session[];
  readonly activeThreads: readonly Session[];
  readonly workingThreads: readonly Session[];
  readonly snoozedThreads: readonly Session[];
  readonly settledThreads: readonly Session[];
  readonly searchableThreads: readonly Session[];
  readonly nextSnoozeWakeAt: number | null;
}

export function partitionThreadList(input: PartitionThreadListInput): ThreadListPartition {
  const descendantRuns = input.descendantRunSummary ?? computeDescendantRunSummary(input.sessions);
  const scoped = input.scopedProjectIds && input.scopedProjectIds.size > 0 ? input.scopedProjectIds : null;

  // Top-level visible threads (mirrors Sidebar.tsx visibility: skips inline subagents, archived and nested child sessions)
  const visibleThreads = input.sessions.filter((s) => {
    if (s.originToolUseId || s.archived) return false;
    if (s.parentId) return false;
    if (scoped && !scoped.has(s.projectId)) return false;
    return true;
  });

  const workingShelfEnabled = input.workingShelfEnabled !== false;
  const pinned: Session[] = [];
  const active: Session[] = [];
  const working: Session[] = [];
  const snoozed: Session[] = [];
  const settled: Session[] = [];

  for (const s of visibleThreads) {
    const hasPendingConfirm = Boolean(input.pendingConfirmSessionIds?.has(s.id));
    const descendantConfirm = Boolean(input.descendantConfirmSessionIds?.has(s.id));
    const hasRunningDescendant =
      descendantRuns.runningAncestors.has(s.id) ||
      Boolean(input.descendantRunningSessionIds?.has(s.id));
    const unreadState = input.unreadBySession?.[s.id];
    const descendantAttn = input.descendantAttnByParent?.get(s.id) ?? null;

    const isSnoozed = effectiveSnoozed(s, {
      nowMs: input.nowMs,
      hasPendingConfirm: hasPendingConfirm || descendantConfirm,
      unreadState,
    });
    const isSettled = s.settledOverride === 'settled';
    const isPinned = s.pinnedAt != null;
    const blocksWorking =
      hasPendingConfirm ||
      descendantConfirm ||
      unreadState === 'needs_input' ||
      descendantAttn === 'needs_input';
    const checkWorking = input.isWorking
      ? input.isWorking(s) && !blocksWorking
      : isThreadWorking(s, {
          hasPendingConfirm,
          descendantConfirm,
          hasRunningDescendant,
          unreadState,
          descendantAttn,
        });

    const section = resolveThreadListSection({
      snoozed: isSnoozed,
      settled: isSettled,
      pinned: isPinned,
      working: !isSnoozed && !isSettled && !isPinned && workingShelfEnabled && checkWorking,
    });

    switch (section) {
      case 'pinned':
        pinned.push(s);
        break;
      case 'active':
        active.push(s);
        break;
      case 'working':
        working.push(s);
        break;
      case 'snoozed':
        snoozed.push(s);
        break;
      case 'settled':
        settled.push(s);
        break;
    }
  }

  const pinnedThreads = sortPinnedThreads(pinned);
  const activeThreads = sortActiveThreads(active, workingShelfEnabled, input.observedReturnAt);
  const workingThreads = sortWorkingThreads(working, descendantRuns.latestRunningStartedAtByParent);
  const snoozedThreads = sortSnoozedThreads(snoozed);
  const settledThreads = sortSettledThreads(settled);

  const nextSnoozeWakeAt =
    snoozedThreads.find(
      (s) => typeof s.snoozedUntil === 'number' && !isIndefiniteSnooze(s.snoozedUntil)
    )?.snoozedUntil ?? null;

  return {
    visibleThreads,
    pinnedThreads,
    activeThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    searchableThreads: [
      ...pinnedThreads,
      ...activeThreads,
      ...workingThreads,
      ...snoozedThreads,
      ...settledThreads,
    ],
    nextSnoozeWakeAt,
  };
}

export interface DeriveThreadListShelvesInput {
  readonly workingThreads: readonly Session[];
  readonly snoozedThreads: readonly Session[];
  readonly settledThreads: readonly Session[];
  readonly workingShelfExpanded: boolean;
  readonly snoozedShelfExpanded: boolean;
  readonly settledShelfExpanded: boolean;
  readonly activeSessionId: string | null;
  readonly settledLimit: number;
}

export interface DerivedThreadListShelves {
  readonly visibleWorkingThreads: readonly Session[];
  readonly visibleSnoozedThreads: readonly Session[];
  readonly visibleSettledThreads: readonly Session[];
  readonly renderedSettledThreads: readonly Session[];
  readonly workingCount: number;
  readonly snoozedCount: number;
  readonly settledCount: number;
  readonly hiddenSettledCount: number;
}

function routeThreadOnly(threads: readonly Session[], activeId: string | null): readonly Session[] {
  if (!activeId) return [];
  const found = threads.find((t) => t.id === activeId);
  return found ? [found] : [];
}

/**
 * Exact 1:1 port of t3code `deriveThreadListShelves`:
 * When a shelf is collapsed, hides all rows except the currently open thread if it lives there.
 */
export function deriveThreadListShelves(input: DeriveThreadListShelvesInput): DerivedThreadListShelves {
  const limited =
    input.settledThreads.length > input.settledLimit
      ? input.settledThreads.slice(0, input.settledLimit)
      : input.settledThreads;
  const routeSettled =
    !input.activeSessionId || limited.some((t) => t.id === input.activeSessionId)
      ? undefined
      : input.settledThreads.find((t) => t.id === input.activeSessionId);
  const visibleSettledThreads = routeSettled ? [...limited, routeSettled] : limited;
  const renderedSettledThreads = input.settledShelfExpanded
    ? visibleSettledThreads
    : routeThreadOnly(visibleSettledThreads, input.activeSessionId);
  const visibleSnoozedThreads = input.snoozedShelfExpanded
    ? input.snoozedThreads
    : routeThreadOnly(input.snoozedThreads, input.activeSessionId);
  const visibleWorkingThreads = input.workingShelfExpanded
    ? input.workingThreads
    : routeThreadOnly(input.workingThreads, input.activeSessionId);

  return {
    visibleWorkingThreads,
    visibleSnoozedThreads,
    visibleSettledThreads,
    renderedSettledThreads,
    workingCount: input.workingThreads.length,
    snoozedCount: input.snoozedThreads.length,
    settledCount: input.settledThreads.length,
    hiddenSettledCount: Math.max(0, input.settledThreads.length - visibleSettledThreads.length),
  };
}

/**
 * Picks the next thread to view when the currently open thread is settled or snoozed
 * (1:1 port of t3code `advanceToNextThread.ts`).
 */
export function resolveNextThreadAfterPark(input: {
  readonly parkedIds: ReadonlySet<string>;
  readonly currentSessionId: string | null;
  readonly pinnedThreads: readonly Session[];
  readonly activeThreads: readonly Session[];
}): string | null {
  if (!input.currentSessionId || !input.parkedIds.has(input.currentSessionId)) {
    return input.currentSessionId;
  }
  const ordered = [...input.pinnedThreads, ...input.activeThreads];
  const idx = ordered.findIndex((s) => s.id === input.currentSessionId);
  if (idx >= 0) {
    for (let i = idx + 1; i < ordered.length; i += 1) {
      if (!input.parkedIds.has(ordered[i]!.id)) return ordered[i]!.id;
    }
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (!input.parkedIds.has(ordered[i]!.id)) return ordered[i]!.id;
    }
  }
  const firstRemaining = ordered.find((s) => !input.parkedIds.has(s.id));
  return firstRemaining ? firstRemaining.id : null;
}

// ---------------------------------------------------------------------------
// Compact relative time & live working duration formatting (1:1 t3code)
// ---------------------------------------------------------------------------

export function formatCompactRelativeTime(timestampMs: number, nowMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const diffMs = Math.max(0, nowMs - timestampMs);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(days / 365)}y`;
}

export function formatWorkingDuration(elapsedMs: number): string {
  const secs = Math.max(0, Math.floor(elapsedMs / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}
