// Idle compaction: shortly before a big Claude chat's prompt cache expires, a fork of it is compacted
// while the cache is still warm. A user who comes back within the hour continues the original; one who
// comes back later continues the compacted fork instead of re-reading the whole chat at full price.
import type { AppSettings, IdleCompactTestSettings, Session } from './types';
import { COLD_CACHE_MS, COLD_COMPACT_MIN_TOKENS, isParkedChat, lastClaudeCallAt } from './autoCompact';

/** Fork and compact at this much idle time (the cache lasts COLD_CACHE_MS). */
export const IDLE_COMPACT_AFTER_MS = 55 * 60_000;
/** From this much idle time on, the next message goes to the compacted fork. */
export const IDLE_SWITCH_AFTER_MS = COLD_CACHE_MS;
/** Smaller chats are left alone: the same floor as the cold compaction, which would otherwise re-send the chat uncached. */
export const IDLE_COMPACT_MIN_TOKENS = COLD_COMPACT_MIN_TOKENS;
/** A compaction that hasn't finished by then is abandoned. */
export const IDLE_COMPACT_TIMEOUT_MS = 6 * 60_000;
/** Test mode can't set the minimum size below this. */
export const IDLE_TEST_MIN_TOKENS_FLOOR = 1_000;

export interface IdleCompactConfig {
  idleMs: number;
  switchMs: number;
  minTokens: number;
  testMode: boolean;
}

const clampInt = (v: unknown, lo: number, hi: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback;

/** Test-mode settings as they may be stored (from the renderer, so checked). */
export function sanitizeIdleCompactTest(v: unknown): IdleCompactTestSettings | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const idleMinutes = clampInt(o.idleMinutes, 1, 58, 6);
  // The switch must come after the compaction and no later than the cache lasts.
  const switchMinutes = clampInt(o.switchMinutes, idleMinutes + 1, 60, Math.min(60, idleMinutes + 1));
  return {
    enabled: o.enabled === true,
    idleMinutes,
    switchMinutes,
    minTokens: clampInt(o.minTokens, IDLE_TEST_MIN_TOKENS_FLOOR, 2_000_000, 5_000),
  };
}

export function idleCompactConfig(settings: Pick<AppSettings, 'idleCompactTest'>): IdleCompactConfig {
  const t = sanitizeIdleCompactTest(settings.idleCompactTest);
  if (t?.enabled) {
    return { idleMs: t.idleMinutes * 60_000, switchMs: t.switchMinutes * 60_000, minTokens: t.minTokens, testMode: true };
  }
  return { idleMs: IDLE_COMPACT_AFTER_MS, switchMs: IDLE_SWITCH_AFTER_MS, minTokens: IDLE_COMPACT_MIN_TOKENS, testMode: false };
}

/** Off with the auto-compact slider, and after a compaction missed the cache. */
export function idleCompactEnabled(settings: Pick<AppSettings, 'autoCompactPct' | 'idleCompactStatus'>): boolean {
  return settings.autoCompactPct !== 0 && !settings.idleCompactStatus?.disabledAt;
}

/**
 * True when the chat is big, idle long enough to compact and not so long that its cache is gone.
 * (Whether a process or task is running is the runner's check.)
 */
export function idleForkDue(session: Session, now: number, cfg: IdleCompactConfig): boolean {
  if (session.provider !== 'claude' || !session.cliSessionId || session.idleFork) return false;
  if (session.originToolUseId || session.forkFromCliSessionId) return false;
  // The user is done with it: it must not spend usage in the background.
  if (isParkedChat(session)) return false;
  // Sub-sessions started by another session are never resumed; only detached ones (adopted by the user) count.
  if (session.startedBy && !session.detached) return false;
  if (session.status === 'running' || session.status === 'rate_limited') return false;
  if ((session.lastContextTokens || 0) < cfg.minTokens) return false;
  const last = lastClaudeCallAt(session);
  if (!last) return false;
  const idle = now - last;
  return idle >= cfg.idleMs && idle < cfg.switchMs;
}

/** What a fork was made from. */
export interface IdleForkBase {
  baseCliSessionId: string;
  baseLastCallAt: number;
  baseMessageCount: number;
}

export function idleForkBase(session: Session): IdleForkBase {
  return {
    baseCliSessionId: session.cliSessionId || '',
    baseLastCallAt: lastClaudeCallAt(session),
    baseMessageCount: sessionMessageCount(session),
  };
}

/**
 * Messages in a session, also when its messages aren't loaded (after a restart most sessions are only
 * summaries with `messages: []`): then the stored `messageCount` is the real number.
 */
export function sessionMessageCount(session: Session): number {
  if (session.messagesLoaded === false && typeof session.messageCount === 'number') return session.messageCount;
  return session.messages.length;
}

/** False once the original chat moved on (a turn, a new CLI session, a cleared chat): the fork is stale. */
export function forkMatchesBase(session: Session, base: IdleForkBase): boolean {
  return (
    !!base.baseCliSessionId &&
    session.cliSessionId === base.baseCliSessionId &&
    lastClaudeCallAt(session) === base.baseLastCallAt &&
    sessionMessageCount(session) === base.baseMessageCount
  );
}

/**
 * When a message is about to be sent: 'adopt' the compacted fork (the original's cache has expired),
 * 'drop' it (the user came back in time, it is stale, or the feature is off), or 'none' (no fork).
 * `compactsAnyway`: the original is over the auto-compact threshold, so the CLI would compact it for this
 * message. The fork is that compaction, already paid for, so it is adopted even within the hour.
 */
export function idleForkDecision(
  session: Session,
  now: number,
  cfg: IdleCompactConfig,
  enabled: boolean,
  nextProvider: string,
  compactsAnyway = false
): 'adopt' | 'drop' | 'none' {
  const fork = session.idleFork;
  if (!fork) return 'none';
  if (!enabled || nextProvider !== 'claude' || session.provider !== 'claude') return 'drop';
  if (!forkMatchesBase(session, fork)) return 'drop';
  return compactsAnyway || now - fork.baseLastCallAt >= cfg.switchMs ? 'adopt' : 'drop';
}

export interface CompactionTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Did the compaction re-read the chat instead of reading it from cache? Undefined when the CLI
 * reported no input at all (nothing to judge). A warm fork reads nearly everything from cache
 * (a probe: 126,004 read, 28 written).
 */
export function compactionMissedCache(t: CompactionTokens): boolean | undefined {
  const total = t.input + t.cacheRead + t.cacheWrite;
  if (total <= 0) return undefined;
  return t.cacheRead < total * 0.5;
}

/** A fork process's own spend: tokens, and the CLI's cost for them when it stated one. */
export interface CompactionUsage extends CompactionTokens {
  costUsd?: number;
}

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/**
 * What the calls behind one CLI `result` line used, from its `model_usage_since_last_result` (what this
 * process counted since its previous result), or undefined when the CLI didn't state it (older versions).
 * Never `modelUsage` / `total_cost_usd`: those are running totals that a resumed or forked session
 * restores from its transcript, so they include turns other processes ran.
 */
export function resultOwnUsage(result: unknown): CompactionUsage | undefined {
  const since = asObj(asObj(result)?.model_usage_since_last_result);
  if (!since) return undefined;
  const sum: CompactionUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  for (const raw of Object.values(since)) {
    const m = asObj(raw);
    if (!m) continue;
    sum.input += num(m.inputTokens);
    sum.output += num(m.outputTokens);
    sum.cacheRead += num(m.cacheReadInputTokens);
    sum.cacheWrite += num(m.cacheCreationInputTokens);
    sum.costUsd! += num(m.costUSD);
  }
  sum.costUsd = Number(sum.costUsd!.toFixed(6));
  return sum;
}

/**
 * What a fork process spent, from all the `result` lines it wrote (a resumed chat can end a left-over
 * turn before /compact runs, and each call is stated on exactly one result). Without the per-result
 * figures, the last result's own `usage` when it has any; undefined when it can't be told.
 */
export function forkProcessUsage(results: readonly unknown[]): CompactionUsage | undefined {
  let total: CompactionUsage | undefined;
  for (const r of results) {
    const own = resultOwnUsage(r);
    if (!own) continue;
    total = total || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
    total.input += own.input;
    total.output += own.output;
    total.cacheRead += own.cacheRead;
    total.cacheWrite += own.cacheWrite;
    total.costUsd = Number((total.costUsd! + own.costUsd!).toFixed(6));
  }
  if (total) return total;
  const u = asObj(asObj(results[results.length - 1])?.usage) || {};
  const fromUsage: CompactionTokens = {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
  };
  return fromUsage.input + fromUsage.output + fromUsage.cacheRead + fromUsage.cacheWrite > 0 ? fromUsage : undefined;
}
