import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  CLAUDE_USAGE_STALE_MAX_MS,
  NoClaudePlanLimitsError,
  getClaudeUsage,
  mergeClaudeWindows,
} from '../src/services/claudeUsage';
import { readLatestClaudeLimitsFromLog } from './limitLog';
import { codexWindowTokens } from '../shared/codex';
import { getExplicitProjectDisplayName, getProjectDisplayName } from '../shared/projectName';
import {
  deriveCalibrationFactor,
  estimateWindow,
  parseAgyUsageJson,
  validateGeminiManualInput,
  type ManualWindowReading,
} from '../shared/geminiCalibration';
import type {
  ClaudeLimitWindow,
  ClaudeUsageSnapshot,
  GeminiManualUsageInput,
  StreamEventPayload,
  UsageAnalyticsRequest,
  UsageAnalyticsResponse,
  UsageLimitBar,
} from '../shared/types';
import type { LocalStore } from './store';

/** One manual /usage reading the user typed in; each window carries its absolute reset time. */
interface GeminiManualEntry {
  at: number;
  fiveHour?: ManualWindowReading;
  weekly?: ManualWindowReading;
  thirdPartyFiveHour?: ManualWindowReading;
  thirdPartyWeekly?: ManualWindowReading;
  /** 'agy' = read from `agy usage --json`; absent = typed in by the user. */
  source?: 'agy';
}

const MAX_GEMINI_HISTORY = 12;
/** How often `agy usage` may run: on a refresh, and sooner when the refresh is forced. */
const AGY_USAGE_MIN_INTERVAL_MS = 3 * 60_000;
const AGY_USAGE_FORCED_MIN_INTERVAL_MS = 30_000;
/** Gap between readings right after Gemini turns end. */
export const AGY_USAGE_AFTER_TURN_MIN_INTERVAL_MS = 15_000;
/** Gap between readings while a Gemini session is working. */
export const AGY_USAGE_WHILE_RUNNING_MIN_INTERVAL_MS = 60_000;
const AGY_USAGE_TIMEOUT_MS = 30_000;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

interface OfficialClaudeUsageSnapshot {
  fetchedAt: number;
  windows: ClaudeLimitWindow[];
  /** True when the last update came from a partial event (e.g. rate_limit_event) rather than full get_usage. */
  partial?: boolean;
}

interface PersistedUsageSummaryCache {
  version: number;
  cachedAt: number;
  summary?: UsageAnalyticsResponse;
  geminiHistory?: GeminiManualEntry[];
  claude?: OfficialClaudeUsageSnapshot;
  /** Set when Claude limits were explicitly cleared (sign-out / account switch / no plan limits). */
  claudeClearedAt?: number;
}

const SUMMARY_CACHE_VERSION = 1;
const DEFAULT_USAGE_REQ: UsageAnalyticsRequest = {
  timeframe: '90d',
  providerFilter: 'all',
  projectFilter: 'all',
  forceRefresh: false,
};

export function findAgyBinary(customPath?: string): string | null {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidates = [
    customPath?.trim() || '',
    path.join(localAppData, 'agy', 'bin', 'agy.exe'),
    path.join(home, '.local', 'bin', 'agy.exe'),
    'agy.exe',
    'agy',
  ].filter(Boolean);

  for (const cand of candidates) {
    if (path.isAbsolute(cand)) {
      if (fs.existsSync(cand)) return cand;
    } else {
      return cand;
    }
  }
  return null;
}

/** Heap cap for the usage worker; it streams transcripts, so this is far above normal use. */
export const USAGE_WORKER_MAX_OLD_GEN_MB = 1536;
/** A scan that has not answered in this long is killed so the queue never stalls. */
export const USAGE_WORKER_TIMEOUT_MS = 5 * 60_000;
/** The usage worker stops (after saving its cache) when nothing has asked for this long. */
export const USAGE_WORKER_IDLE_MS = 10 * 60_000;

export class UsageAnalyticsService {
  private inflight: Map<string, Promise<UsageAnalyticsResponse>> = new Map();
  private geminiHistory: GeminiManualEntry[] = [];
  private claudeCache: OfficialClaudeUsageSnapshot | null = null;
  private claudeClearedAt = 0;
  private claudeInflight: Promise<OfficialClaudeUsageSnapshot | null> | null = null;
  private claudeLastAttemptAt = 0;
  private summaryCache: { cachedAt: number; data: UsageAnalyticsResponse } | null = null;
  private backgroundRefreshInflight: Promise<void> | null = null;
  private deferredRefreshTimer: NodeJS.Timeout | null = null;
  private hasRefreshedThisRun = false;
  private readonly summaryCachePath: string;

  constructor(
    private readonly store: LocalStore,
    private readonly emit?: (event: StreamEventPayload) => void
  ) {
    this.summaryCachePath = path.join(this.store.getDataDir(), 'usage-summary-cache.json');
    this.loadPersistedCache();
  }

  private loadPersistedCache(): void {
    try {
      if (fs.existsSync(this.summaryCachePath)) {
        const parsed = JSON.parse(
          fs.readFileSync(this.summaryCachePath, 'utf8')
        ) as PersistedUsageSummaryCache;
        if (parsed && parsed.version === SUMMARY_CACHE_VERSION) {
          if (Array.isArray(parsed.geminiHistory)) {
            this.geminiHistory = parsed.geminiHistory
              .filter((e) => e && typeof e.at === 'number')
              .slice(-MAX_GEMINI_HISTORY);
          }
          if (typeof parsed.claudeClearedAt === 'number' && Number.isFinite(parsed.claudeClearedAt)) {
            this.claudeClearedAt = parsed.claudeClearedAt;
          }
          if (parsed.claude && Array.isArray(parsed.claude.windows)) {
            this.claudeCache = parsed.claude;
          }
          if (parsed.summary && Array.isArray(parsed.summary.limits)) {
            this.summaryCache = {
              cachedAt: parsed.cachedAt || Date.now(),
              data: parsed.summary,
            };
          }
        }
      }
    } catch {
      // ignore corrupted cache
    }

    // Recover any newer live Claude limit readings from limit-log.jsonl (e.g. rate_limit_event
    // records written while `get_usage` was unavailable), ignoring entries from before an explicit
    // sign-out or account switch (`claudeClearedAt`).
    const now = Date.now();
    const fromLog = readLatestClaudeLimitsFromLog(this.store.getDataDir(), now, {
      notBeforeMs: this.claudeClearedAt || undefined,
    });
    if (fromLog && fromLog.limits.length > 0) {
      const logAt = Date.parse(fromLog.fetchedAt) || now;
      const merged = mergeClaudeWindows(this.claudeCache?.windows, fromLog.limits, now, {
        replaceAll: false,
        defaultSource: 'log',
      });
      if (merged.length > 0) {
        const newestAt = Math.max(this.claudeCache?.fetchedAt ?? 0, logAt);
        this.claudeCache = {
          fetchedAt: newestAt,
          windows: merged,
          partial: this.claudeCache ? this.claudeCache.partial : true,
        };
      }
    }

    if (this.summaryCache && this.claudeCache) {
      this.applyOfficialClaudeLimits(this.summaryCache.data, this.claudeCache);
    }
  }

  /** Returns the currently cached non-expired Claude reading (for seeding claudeUsage on startup). */
  getClaudeCachedSnapshot(now = Date.now()): ClaudeUsageSnapshot | null {
    if (!this.claudeCache || !this.claudeCache.windows.length) return null;
    const active = this.claudeCache.windows.filter((w) => !w.resetsAt || Date.parse(w.resetsAt) > now);
    if (active.length === 0) return null;
    const newestAt = active.reduce((max, w) => Math.max(max, w.observedAt ?? this.claudeCache!.fetchedAt), 0) || this.claudeCache.fetchedAt;
    return {
      ok: true,
      source: now - newestAt <= CLAUDE_USAGE_STALE_MAX_MS ? 'live' : 'cached',
      fetchedAt: new Date(newestAt).toISOString(),
      limits: active,
    };
  }

  /** When a provider's quota was last read live from its account (not estimated); survives restarts. */
  lastLiveReadingAt(provider: 'claude' | 'antigravity'): number | undefined {
    if (provider === 'claude') return this.claudeCache?.fetchedAt;
    return [...this.geminiHistory].reverse().find((e) => e.source === 'agy')?.at;
  }

  private savePersistedCache(): void {
    const payload: PersistedUsageSummaryCache = {
      version: SUMMARY_CACHE_VERSION,
      cachedAt: this.summaryCache?.cachedAt || Date.now(),
      summary: this.summaryCache?.data,
      geminiHistory: this.geminiHistory.length ? this.geminiHistory : undefined,
      claude: this.claudeCache || undefined,
      claudeClearedAt: this.claudeClearedAt || undefined,
    };
    const tmp = `${this.summaryCachePath}.tmp`;
    void fsp
      .writeFile(tmp, JSON.stringify(payload), 'utf8')
      .then(() => fsp.rename(tmp, this.summaryCachePath))
      .catch(() => {});
  }

  private cloneWithAdjustedResets(
    data: UsageAnalyticsResponse,
    cachedAt: number
  ): UsageAnalyticsResponse {
    const now = Date.now();
    const elapsedMs = Math.max(0, now - cachedAt);
    return {
      ...data,
      limits: data.limits.map((bar) => {
        const resetAt =
          typeof bar.resetAt === 'number' && bar.resetAt > 0
            ? bar.resetAt
            : bar.resetInMs > 0
              ? cachedAt + bar.resetInMs
              : 0;
        const resetInMs =
          resetAt > 0 ? Math.max(0, resetAt - now) : Math.max(0, (bar.resetInMs || 0) - elapsedMs);
        const hasFutureReset = resetAt > now;
        // Claude's own reading:
        // - without checkedAt (legacy/unverified), or past its reset window, or aged without a future reset -> estimated
        // - aged past CLAUDE_USAGE_STALE_MAX_MS while its quota reset window is still active -> keep real data, mark stale
        let claudePatch: { estimated?: boolean; stale?: boolean } | null = null;
        if (bar.provider === 'claude' && !bar.estimated) {
          const checkedAt = bar.checkedAt ?? 0;
          const rolledOver = resetAt > 0 && resetAt <= now;
          const aged = now - checkedAt > CLAUDE_USAGE_STALE_MAX_MS;
          if (!checkedAt || rolledOver || (aged && !hasFutureReset)) {
            claudePatch = { estimated: true, stale: undefined };
          } else if (aged) {
            claudePatch = { stale: true };
          }
        }
        return {
          ...bar,
          ...(claudePatch ? claudePatch : {}),
          resetAt: resetAt > 0 ? resetAt : undefined,
          resetInMs,
        };
      }),
    };
  }

  private isDefaultOverviewReq(req: UsageAnalyticsRequest): boolean {
    return (
      req.timeframe === '90d' &&
      req.providerFilter === 'all' &&
      req.projectFilter === 'all'
    );
  }

  private updateDefaultSummaryAndEmit(data: UsageAnalyticsResponse): void {
    const copy = structuredClone(data);
    this.applyOfficialLimits(copy);
    this.summaryCache = { cachedAt: Date.now(), data: copy };
    this.savePersistedCache();
    this.emit?.({
      type: 'usage-updated',
      usageSummary: this.cloneWithAdjustedResets(copy, this.summaryCache.cachedAt),
    });
  }

  private refreshDefaultInBackground(force: boolean): Promise<void> {
    if (this.backgroundRefreshInflight && !force) {
      return this.backgroundRefreshInflight;
    }

    const req: UsageAnalyticsRequest = { ...DEFAULT_USAGE_REQ, forceRefresh: force };
    let job: Promise<void> | null = null;
    job = (async () => {
      try {
        const workerPromise = this.runInWorker(req);
        const geminiPromise = this.getOfficialGeminiUsage(force);
        const claudePromise = this.getOfficialClaudeUsage(force);

        // Push worker results immediately once ready (don't wait for `agy usage` or the Claude lookup)
        const workerRes = this.takeCodexEvents(await workerPromise);
        this.hasRefreshedThisRun = true;
        this.updateDefaultSummaryAndEmit(workerRes);

        // Then apply each provider's live limits as soon as it answers
        await Promise.all(
          [claudePromise, geminiPromise].map(async (livePromise) => {
            if (await livePromise) this.updateDefaultSummaryAndEmit(workerRes);
          })
        );
      } catch {
        // ignore background refresh error
      } finally {
        if (this.backgroundRefreshInflight === job) {
          this.backgroundRefreshInflight = null;
        }
      }
    })();

    this.backgroundRefreshInflight = job;
    return job;
  }

  async getAnalytics(req: UsageAnalyticsRequest): Promise<UsageAnalyticsResponse> {
    const isDefault = this.isDefaultOverviewReq(req);

    // Instant stale-while-revalidate on startup: return persisted snapshot in <1ms and refresh live in background
    if (!req.forceRefresh && isDefault && this.summaryCache) {
      const now = Date.now();
      const elapsed = Math.max(0, now - this.summaryCache.cachedAt);
      const resetCrossed = this.summaryCache.data.limits.some((b) => {
        const at = typeof b.resetAt === 'number' && b.resetAt > 0 ? b.resetAt : b.resetInMs > 0 ? this.summaryCache!.cachedAt + b.resetInMs : 0;
        return at > 0 && at <= now;
      });
      const stale = !this.hasRefreshedThisRun || elapsed > 60_000 || resetCrossed;
      if (stale) {
        if (!this.hasRefreshedThisRun && !resetCrossed) {
          // Cold start already has a valid persisted summary: defer the heavy 35 MB worker cache scan
          // past the first-conversation-open window so disk/CPU stay free for opening the first chat.
          if (!this.deferredRefreshTimer && !this.backgroundRefreshInflight) {
            this.deferredRefreshTimer = setTimeout(() => {
              this.deferredRefreshTimer = null;
              void this.refreshDefaultInBackground(false);
            }, 4_000);
            this.deferredRefreshTimer.unref?.();
          }
        } else {
          void this.refreshDefaultInBackground(resetCrossed);
        }
      }
      return this.cloneWithAdjustedResets(this.summaryCache.data, this.summaryCache.cachedAt);
    }

    const dedupeKey = `${req.timeframe}:${req.providerFilter}:${req.projectFilter}:${req.forceRefresh ? '1' : '0'}`;
    const existing = this.inflight.get(dedupeKey);
    if (existing) return existing;

    const promise = (async () => {
      // Kick off live provider usage in parallel without blocking the worker response
      const geminiPromise = this.getOfficialGeminiUsage(Boolean(req.forceRefresh));
      const claudePromise = this.getOfficialClaudeUsage(Boolean(req.forceRefresh));
      const analyticsRes = this.takeCodexEvents(await this.runInWorker(req));

      this.applyOfficialLimits(analyticsRes);
      const computedAt = Date.now();
      for (const bar of analyticsRes.limits) {
        if (!bar.resetAt && bar.resetInMs > 0) {
          bar.resetAt = computedAt + bar.resetInMs;
        }
      }

      if (isDefault) {
        this.hasRefreshedThisRun = true;
        this.summaryCache = { cachedAt: computedAt, data: structuredClone(analyticsRes) };
        this.savePersistedCache();
      }

      // When a live provider lookup finishes, update cache and push live limits to renderer
      for (const livePromise of [claudePromise, geminiPromise]) {
        void livePromise
          .then((live) => {
            if (!live) return;
            this.savePersistedCache();
            if (this.summaryCache) {
              this.updateDefaultSummaryAndEmit(this.summaryCache.data);
            } else if (isDefault) {
              this.updateDefaultSummaryAndEmit(analyticsRes);
            }
          })
          .catch(() => {});
      }

      return analyticsRes;
    })().finally(() => {
      this.inflight.delete(dedupeKey);
    });

    this.inflight.set(dedupeKey, promise);
    return promise;
  }

  private async getOfficialClaudeUsage(force: boolean): Promise<OfficialClaudeUsageSnapshot | null> {
    if (this.claudeInflight) return this.claudeInflight;
    const now = Date.now();
    const minIntervalMs = force ? 30_000 : 120_000;
    if (now - this.claudeLastAttemptAt < minIntervalMs) return this.claudeCache;
    this.claudeLastAttemptAt = now;

    this.claudeInflight = (async () => {
      try {
        const snapshot = await getClaudeUsage();
        const at = Date.parse(snapshot.fetchedAt) || Date.now();
        if (snapshot.source === 'live') {
          this.claudeClearedAt = 0;
          this.claudeCache = {
            fetchedAt: at,
            windows: mergeClaudeWindows(this.claudeCache?.windows, snapshot.limits, at, {
              replaceAll: true,
              defaultSource: 'usage',
            }),
            partial: false,
          };
        } else if (snapshot.limits.length > 0 && (!this.claudeCache || at > this.claudeCache.fetchedAt)) {
          this.claudeCache = {
            fetchedAt: at,
            windows: mergeClaudeWindows(this.claudeCache?.windows, snapshot.limits, Date.now(), {
              replaceAll: false,
            }),
            partial: true,
          };
        }
        return this.claudeCache;
      } catch (err) {
        // Only a definite "no plan limits / signed out" wipes the cached reading; transient
        // get_usage failures (e.g. rate_limits: null) keep active non-expired windows labeled stale.
        if (err instanceof NoClaudePlanLimitsError) {
          this.claudeUnavailable();
        } else {
          this.markClaudeStale();
        }
        return null;
      } finally {
        this.claudeInflight = null;
      }
    })();

    return this.claudeInflight;
  }

  private applyOfficialLimits(res: UsageAnalyticsResponse): void {
    if (this.claudeCache) this.applyOfficialClaudeLimits(res, this.claudeCache);
    this.applyOfficialGeminiLimits(res);
    // GPT bars come straight from Codex (`account/rateLimits/read`), never from local tracking.
    res.limits = res.limits.filter((b) => b.provider !== 'codex');
    if (this.codexBars) {
      for (const bar of this.codexBars()) {
        // Tokens come from the Codex rollout files (the worker's scan), summed over the bar's window
        bar.usedTokens = codexWindowTokens(this.codexEvents, bar.windowMins, bar.resetAt, Date.now());
        res.limits.push(bar);
      }
    }
  }

  /** GPT token events [ts, tokens] of the last week from the latest scan (kept out of the cached summary). */
  private codexEvents: [number, number][] = [];

  /** Takes the Codex token events off a worker response (they stay in memory only). */
  private takeCodexEvents(res: UsageAnalyticsResponse): UsageAnalyticsResponse {
    if (res.codexTokenEvents) {
      this.codexEvents = res.codexTokenEvents;
      delete res.codexTokenEvents;
    }
    return res;
  }

  private codexBars: (() => UsageLimitBar[]) | null = null;

  /** Supplies the GPT (Codex) limit bars; called each time the summary is built. */
  setCodexBarsProvider(provider: (() => UsageLimitBar[]) | null): void {
    this.codexBars = provider;
  }

  /** Pushes fresh GPT bars to the windows (after Codex reported new rate limits). */
  refreshCodexBars(): void {
    if (this.summaryCache) this.updateDefaultSummaryAndEmit(this.summaryCache.data);
  }

  /**
   * Accepts a live Claude usage reading (from background polling or a stream `rate_limit_event`)
   * and pushes updated bars. Partial updates (e.g. `rate_limit_event`) merge into existing
   * non-expired windows so model-scoped buckets like Fable are preserved.
   */
  updateClaudeLive(snapshot: ClaudeUsageSnapshot, opts?: { partial?: boolean }): void {
    if (snapshot.source !== 'live' || !snapshot.limits.length) return;
    const now = Date.now();
    const fetchedAt = Date.parse(snapshot.fetchedAt) || now;
    const partial = opts?.partial === true;
    const stampedLimits = snapshot.limits.map((w) => ({
      ...w,
      observedAt: w.observedAt ?? fetchedAt,
      source: w.source ?? (partial ? ('event' as const) : ('usage' as const)),
    }));
    const merged = mergeClaudeWindows(this.claudeCache?.windows, stampedLimits, now, {
      replaceAll: !partial,
      defaultSource: partial ? 'event' : 'usage',
    });
    if (!merged.length) return;
    this.claudeClearedAt = 0;
    this.claudeCache = {
      fetchedAt: Math.max(fetchedAt, partial ? (this.claudeCache?.fetchedAt ?? 0) : 0),
      windows: merged,
      partial,
    };
    if (this.summaryCache) {
      this.updateDefaultSummaryAndEmit(this.summaryCache.data);
    } else {
      this.savePersistedCache();
    }
  }

  /**
   * Transient `get_usage` failure (e.g. CLI returned `rate_limits: null` or timed out): keep valid
   * non-expired windows in `claudeCache` and re-emit so bars past the live freshness window are
   * clearly marked `stale` instead of wiped to blank.
   */
  markClaudeStale(): void {
    if (!this.summaryCache) return;
    const adjusted = this.cloneWithAdjustedResets(this.summaryCache.data, this.summaryCache.cachedAt);
    this.emit?.({
      type: 'usage-updated',
      usageSummary: adjusted,
    });
  }

  /** Definite invalidation (account switched, signed out, or login has no plan limits): wipe cached percentages. */
  claudeUnavailable(): void {
    this.claudeCache = null;
    this.claudeClearedAt = Date.now();
    const bars = this.summaryCache?.data.limits.filter((b) => b.provider === 'claude' && !b.estimated) ?? [];
    if (!this.summaryCache || bars.length === 0) {
      this.savePersistedCache();
      return;
    }
    for (const bar of bars) {
      bar.estimated = true;
      delete bar.stale;
    }
    this.updateDefaultSummaryAndEmit(this.summaryCache.data);
  }

  private applyOfficialClaudeLimits(
    res: UsageAnalyticsResponse,
    live: OfficialClaudeUsageSnapshot
  ): void {
    const now = Date.now();
    const matchedWindowIds = new Set<string>();
    let hasClaudeBars = false;
    const checkedSourceFor = (src?: ClaudeLimitWindow['source']): UsageLimitBar['checkedSource'] =>
      src === 'event' ? 'claude_event' : src === 'log' ? 'claude_log' : 'claude_usage';

    for (const bar of res.limits) {
      if (bar.provider !== 'claude') continue;
      hasClaudeBars = true;
      const windowId =
        bar.id === 'claude:session'
          ? 'five_hour'
          : bar.id === 'claude:main'
            ? 'seven_day'
            : bar.id === 'claude:fable'
              ? 'seven_day_fable'
              : bar.id.replace(/^claude:/, '');
      const win = live.windows.find((w) => w.id === windowId);
      if (!win) continue;
      matchedWindowIds.add(win.id);
      const observedAt = win.observedAt ?? live.fetchedAt;
      const resetMs = win.resetsAt ? Date.parse(win.resetsAt) : NaN;
      // The window rolled over since this reading was taken
      if (Number.isFinite(resetMs) && resetMs <= now) continue;
      const hasFutureReset = Number.isFinite(resetMs) && resetMs > now;
      const isOld = now - observedAt > CLAUDE_USAGE_STALE_MAX_MS;
      // Without an active future reset, an aged reading can't be trusted
      if (isOld && !hasFutureReset) continue;
      const resetInMs = hasFutureReset ? resetMs - now : 0;
      const durationMs = (windowId === 'five_hour' ? 5 : 7 * 24) * 60 * 60 * 1000;
      bar.pctLeft = win.leftPct;
      delete bar.estimated;
      if (isOld) bar.stale = true;
      else delete bar.stale;
      bar.checkedAt = observedAt;
      bar.checkedSource = checkedSourceFor(win.source);
      bar.resetInMs = resetInMs;
      bar.resetAt = resetInMs > 0 ? resetMs : undefined;
      bar.paceLeftPct = resetInMs > 0 ? Math.min(100, (resetInMs / durationMs) * 100) : 100;
    }

    if (!hasClaudeBars) return;

    // Only drop synthetic claude:fable when a FULL get_usage response explicitly omitted Fable
    if (!live.partial && !matchedWindowIds.has('seven_day_fable')) {
      res.limits = res.limits.filter(
        (b) => !(b.provider === 'claude' && b.id === 'claude:fable' && (b.usedTokens || 0) === 0)
      );
    }

    // Insert any live/stale model-scoped weekly windows (e.g. seven_day_fable) not yet present in res.limits
    const additions: UsageLimitBar[] = [];
    for (const win of live.windows) {
      if (!win.id.startsWith('seven_day_') || matchedWindowIds.has(win.id)) continue;
      const observedAt = win.observedAt ?? live.fetchedAt;
      const resetMs = win.resetsAt ? Date.parse(win.resetsAt) : NaN;
      if (Number.isFinite(resetMs) && resetMs <= now) continue;
      const hasFutureReset = Number.isFinite(resetMs) && resetMs > now;
      const isOld = now - observedAt > CLAUDE_USAGE_STALE_MAX_MS;
      if (isOld && !hasFutureReset) continue;
      const resetInMs = hasFutureReset ? resetMs - now : 0;
      const durationMs = SEVEN_DAYS_MS;
      additions.push({
        id: `claude:${win.id}`,
        provider: 'claude',
        label: win.label,
        pctLeft: win.leftPct,
        paceLeftPct: resetInMs > 0 ? Math.min(100, (resetInMs / durationMs) * 100) : 100,
        usedUsd: 0,
        capUsd: 0,
        usedTokens: 0,
        checkedAt: observedAt,
        checkedSource: checkedSourceFor(win.source),
        ...(isOld ? { stale: true } : {}),
        resetInMs,
        resetAt: resetInMs > 0 ? resetMs : undefined,
      });
    }
    if (additions.length > 0) {
      let lastClaudeIdx = -1;
      for (let i = 0; i < res.limits.length; i++) {
        if (res.limits[i].provider === 'claude') lastClaudeIdx = i;
      }
      res.limits.splice(lastClaudeIdx + 1, 0, ...additions);
    }
  }

  private agyUsageInflight: Promise<boolean> | null = null;
  private agyUsageLastAttemptAt = 0;

  /**
   * Reads the Gemini limits with agy's own quota command, `agy usage --json` (agy 1.5.22+). It runs
   * no model turn and sends no prompt: it is not headless print mode (`agy -p`), which Google's
   * Antigravity terms forbid third-party tools to wrap, and which stays unused. Runs hidden, at
   * most every few minutes. Resolves true when a new reading was stored.
   */
  private getOfficialGeminiUsage(force: boolean, minIntervalMs?: number): Promise<boolean> {
    if (this.agyUsageInflight) return this.agyUsageInflight;
    const now = Date.now();
    const minInterval =
      minIntervalMs ?? (force ? AGY_USAGE_FORCED_MIN_INTERVAL_MS : AGY_USAGE_MIN_INTERVAL_MS);
    if (now - this.agyUsageLastAttemptAt < minInterval) return Promise.resolve(false);
    const exe = findAgyBinary(this.store.getSettings().customCliPaths?.antigravity);
    if (!exe) return Promise.resolve(false);
    this.agyUsageLastAttemptAt = now;
    const onDone = (err: Error | null, stdout: string): boolean => {
      const at = Date.now();
      const reading = err ? null : parseAgyUsageJson(String(stdout || ''), at);
      if (!reading) return false;
      this.geminiHistory = [...this.geminiHistory, { at, ...reading, source: 'agy' as const }].slice(
        -MAX_GEMINI_HISTORY
      );
      this.savePersistedCache();
      return true;
    };
    this.agyUsageInflight = new Promise<boolean>((resolve) => {
      try {
        execFile(
          exe,
          ['usage', '--json'],
          {
            timeout: AGY_USAGE_TIMEOUT_MS,
            windowsHide: true,
            cwd: os.tmpdir(),
            maxBuffer: 1024 * 1024,
            // agy's background update check opens a visible console (a Terminal flash on Windows);
            // `true` turns it off for this call (`1` does not). agy still updates when run by hand.
            env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
          },
          (err, stdout) => resolve(onDone(err, String(stdout || '')))
        );
      } catch {
        resolve(false);
      }
    }).finally(() => {
      this.agyUsageInflight = null;
    });
    return this.agyUsageInflight;
  }

  /**
   * Reads `agy usage` now unless the last reading is younger than `minIntervalMs`, and pushes the
   * updated bars to the windows. For moments Gemini usage just changed (a turn ended, one is running).
   */
  async refreshGeminiLive(minIntervalMs: number): Promise<void> {
    if (!(await this.getOfficialGeminiUsage(true, minIntervalMs))) return;
    if (this.summaryCache) this.updateDefaultSummaryAndEmit(this.summaryCache.data);
    else void this.refreshDefaultInBackground(false);
  }

  /** Newest-first search for a calibration factor (%/USD) from consecutive entries of one window. */
  private calibrationFactor(
    res: UsageAnalyticsResponse,
    pick: (e: GeminiManualEntry) => ManualWindowReading | undefined,
    defaultFactor: number
  ): number {
    const since = (at: number) => res.agyUsedSince?.find((m) => m.at === at)?.usedUsd;
    for (let i = this.geminiHistory.length - 1; i >= 1; i--) {
      const prev = pick(this.geminiHistory[i - 1]);
      const cur = pick(this.geminiHistory[i]);
      const sPrev = since(this.geminiHistory[i - 1].at);
      const sCur = since(this.geminiHistory[i].at);
      if (!prev || !cur || sPrev === undefined || sCur === undefined) continue;
      const f = deriveCalibrationFactor(prev, cur, Math.max(0, sPrev - sCur), defaultFactor);
      if (f !== null) return f;
    }
    return defaultFactor;
  }

  /**
   * Overlays the user's manual /usage readings on the Gemini bars: entered % minus locally tracked
   * usage since the entry, converted with a calibration factor (see shared/geminiCalibration.ts).
   * Windows whose reset time has passed keep the plain local estimate.
   */
  private applyOfficialGeminiLimits(res: UsageAnalyticsResponse): void {
    const last = this.geminiHistory[this.geminiHistory.length - 1];
    if (!last) return;
    const now = Date.now();
    const usedSinceLast = res.agyUsedSince?.find((m) => m.at === last.at)?.usedUsd ?? 0;

    const overlay = (
      bar: UsageLimitBar,
      pick: (e: GeminiManualEntry) => ManualWindowReading | undefined,
      label: string,
      durationMs: number
    ) => {
      const r = pick(last);
      if (!r) return;
      const factor = this.calibrationFactor(res, pick, 100 / Math.max(0.01, bar.capUsd || 1));
      const est = estimateWindow(r, now, usedSinceLast, factor);
      if (!est.applies) return;
      const resetInMs = Math.max(0, est.resetAt - now);
      // Only bars that really show the reading say when it was checked
      bar.checkedAt = last.at;
      bar.checkedSource = last.source === 'agy' ? 'agy' : 'manual';
      bar.label = label;
      bar.pctLeft = est.pctLeft;
      bar.resetInMs = resetInMs;
      bar.resetAt = est.resetAt;
      bar.paceLeftPct = Math.max(0, Math.min(100, (resetInMs / durationMs) * 100));
    };

    for (const bar of res.limits) {
      if (bar.provider !== 'antigravity') continue;
      if (bar.id === 'antigravity:session') {
        overlay(bar, (e) => e.fiveHour, 'Gemini · 5-hour', FIVE_HOURS_MS);
      } else if (bar.id === 'antigravity:main') {
        overlay(bar, (e) => e.weekly, 'Gemini · Weekly', SEVEN_DAYS_MS);
      }
    }

    // The shared Claude & GPT buckets cannot be split out of the local tracker, so they show the
    // entered value as-is until their window resets. Rebuilt each time so re-applying never duplicates.
    res.limits = res.limits.filter((b) => !b.id.startsWith('antigravity:3p-'));
    const shared: [string, string, ManualWindowReading | undefined, number][] = [
      ['antigravity:3p-5h', 'Claude & GPT (shared) · 5-hour', last.thirdPartyFiveHour, FIVE_HOURS_MS],
      ['antigravity:3p-weekly', 'Claude & GPT (shared) · Weekly', last.thirdPartyWeekly, SEVEN_DAYS_MS],
    ];
    for (const [id, label, r, durationMs] of shared) {
      if (!r || now >= r.resetAt) continue;
      const resetInMs = Math.max(0, r.resetAt - now);
      res.limits.push({
        id,
        provider: 'antigravity',
        label,
        pctLeft: r.pctLeft,
        paceLeftPct: Math.max(0, Math.min(100, (resetInMs / durationMs) * 100)),
        usedUsd: 0,
        capUsd: 0,
        usedTokens: 0,
        resetInMs,
        resetAt: r.resetAt,
        checkedAt: last.at,
        checkedSource: last.source === 'agy' ? 'agy' : 'manual',
      });
    }
  }

  /** Opens the user's own interactive agy in a visible terminal. Never reads its output. */
  async openAntigravityUsage(): Promise<{ ok: boolean; error?: string }> {
    const exe = findAgyBinary(this.store.getSettings().customCliPaths?.antigravity);
    if (!exe || !path.isAbsolute(exe)) {
      return { ok: false, error: 'Could not find the Antigravity CLI (agy.exe). Set its path in Settings.' };
    }
    const spawnDetached = (cmd: string, args: string[]): Promise<boolean> =>
      new Promise((resolve) => {
        try {
          const child = spawn(cmd, args, { detached: true, stdio: 'ignore', shell: false, windowsHide: false });
          child.once('error', () => resolve(false));
          child.once('spawn', () => {
            child.unref();
            resolve(true);
          });
        } catch {
          resolve(false);
        }
      });
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const wtCandidates = [path.join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe'), 'wt.exe'];
    for (const wt of wtCandidates) {
      if (path.isAbsolute(wt) && !fs.existsSync(wt)) continue;
      if (await spawnDetached(wt, ['new-tab', '--title', 'Antigravity usage', exe])) return { ok: true };
    }
    const comspec = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
    if (await spawnDetached(comspec, ['/c', 'start', '', exe])) return { ok: true };
    return { ok: false, error: 'Could not open a terminal window for Antigravity.' };
  }

  /** Stores a manual /usage reading and recomputes the Gemini bars immediately. */
  async saveGeminiManualUsage(
    input: GeminiManualUsageInput
  ): Promise<{ ok: boolean; error?: string; summary?: UsageAnalyticsResponse }> {
    const err = validateGeminiManualInput(input);
    if (err) return { ok: false, error: err };
    const at = Date.now();
    const fiveHourResetAt = at + input.fiveHourResetMs;
    const weeklyResetAt = at + input.weeklyResetMs;
    const entry: GeminiManualEntry = {
      at,
      fiveHour: { pctLeft: input.fiveHourPctLeft, resetAt: fiveHourResetAt, at },
      weekly: { pctLeft: input.weeklyPctLeft, resetAt: weeklyResetAt, at },
    };
    // The shared bucket resets are assumed to line up with the 5-hour / weekly windows
    if (typeof input.thirdPartyFiveHourPctLeft === 'number') {
      entry.thirdPartyFiveHour = { pctLeft: input.thirdPartyFiveHourPctLeft, resetAt: fiveHourResetAt, at };
    }
    if (typeof input.thirdPartyWeeklyPctLeft === 'number') {
      entry.thirdPartyWeekly = { pctLeft: input.thirdPartyWeeklyPctLeft, resetAt: weeklyResetAt, at };
    }
    this.geminiHistory = [...this.geminiHistory, entry].slice(-MAX_GEMINI_HISTORY);
    this.savePersistedCache();
    try {
      await this.refreshDefaultInBackground(true);
    } catch {
      // fall through to whatever summary exists
    }
    return {
      ok: true,
      summary: this.summaryCache
        ? this.cloneWithAdjustedResets(this.summaryCache.data, this.summaryCache.cachedAt)
        : undefined,
    };
  }

  prewarm(): void {
    void this.refreshDefaultInBackground(false);
  }

  /** One usage scan at a time; requests waiting for the same view share the next run. */
  private workerChain: Promise<void> = Promise.resolve();
  /** Watchdog limit for one worker run (overridable in tests). */
  protected workerTimeoutMs = USAGE_WORKER_TIMEOUT_MS;
  private queuedWorkerRuns = new Map<string, Promise<UsageAnalyticsResponse>>();

  private runInWorker(req: UsageAnalyticsRequest): Promise<UsageAnalyticsResponse> {
    const key = `${req.timeframe}:${req.providerFilter}:${req.projectFilter}:${req.rebuildCache ? 'rebuild' : ''}`;
    const queued = this.queuedWorkerRuns.get(key);
    if (queued) return queued;
    const run = this.workerChain.then(() => {
      this.queuedWorkerRuns.delete(key); // later requests queue behind this run and get fresher data
      return this.runInWorkerNow(req);
    });
    this.queuedWorkerRuns.set(key, run);
    this.workerChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** The long-lived usage worker (keeps the usage cache in memory between runs). */
  private worker: Worker | null = null;
  private pendingRun: {
    resolve: (v: UsageAnalyticsResponse) => void;
    reject: (e: Error) => void;
    watchdog: NodeJS.Timeout;
  } | null = null;
  private workerIdleTimer: NodeJS.Timeout | null = null;
  /** Idle this long and the worker saves its cache and exits (frees its memory). */
  protected workerIdleMs = USAGE_WORKER_IDLE_MS;

  private settlePending(fn: (p: NonNullable<UsageAnalyticsService['pendingRun']>) => void): void {
    const p = this.pendingRun;
    if (!p) return;
    this.pendingRun = null;
    clearTimeout(p.watchdog);
    // Allow process exit once no run is actively awaiting the long-lived worker.
    this.worker?.unref();
    fn(p);
  }

  private ensureWorker(workerPath: string): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(workerPath, {
      // Cap the heap so a runaway scan fails this worker instead of exhausting the machine
      resourceLimits: { maxOldGenerationSizeMb: USAGE_WORKER_MAX_OLD_GEN_MB },
    });
    worker.unref();
    this.worker = worker;
    worker.on('message', (msg: { type?: string; ok?: boolean; data?: UsageAnalyticsResponse; error?: string }) => {
      // A worker that was replaced (watchdog) must not answer or fail the run that replaced it
      if (msg?.type === 'flushed' || this.worker !== worker) return;
      this.settlePending((p) => {
        if (msg.ok && msg.data) p.resolve(msg.data);
        else {
          console.error('[usage] worker failed:', msg.error);
          p.reject(new Error(msg.error || 'Usage worker failed'));
        }
      });
    });
    worker.on('error', (err) => {
      if (this.worker !== worker) return;
      console.error('[usage] worker error:', err);
      this.worker = null;
      this.settlePending((p) => p.reject(err instanceof Error ? err : new Error(String(err))));
    });
    worker.on('exit', (code) => {
      if (this.worker !== worker) return;
      this.worker = null;
      // Exited (crash, OOM kill, process.exit) without ever sending a result
      this.settlePending((p) => {
        console.error(`[usage] worker exited with code ${code} without a result`);
        p.reject(new Error(`Usage worker exited unexpectedly (code ${code})`));
      });
    });
    return worker;
  }

  private armWorkerIdleTimer(): void {
    if (this.workerIdleTimer) clearTimeout(this.workerIdleTimer);
    this.workerIdleTimer = setTimeout(() => void this.stopWorker(), this.workerIdleMs);
    this.workerIdleTimer.unref?.();
  }

  /** Ask the worker to write its cache, then stop it (idle timeout, and on quit when awaited). */
  async stopWorker(): Promise<void> {
    if (this.deferredRefreshTimer) {
      clearTimeout(this.deferredRefreshTimer);
      this.deferredRefreshTimer = null;
    }
    if (this.workerIdleTimer) clearTimeout(this.workerIdleTimer);
    this.workerIdleTimer = null;
    const worker = this.worker;
    if (!worker || this.pendingRun) return;
    this.worker = null;
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      const t = setTimeout(done, 5000);
      t.unref?.();
      worker.once('message', (m: { type?: string }) => m?.type === 'flushed' && (clearTimeout(t), done()));
      worker.once('exit', () => (clearTimeout(t), done()));
      try {
        worker.postMessage({ type: 'flush' });
      } catch {
        done();
      }
    });
    void worker.terminate().catch(() => {});
  }

  private runInWorkerNow(req: UsageAnalyticsRequest): Promise<UsageAnalyticsResponse> {
    return new Promise((resolve, reject) => {
      if (this.pendingRun) {
        reject(new Error('Usage worker busy'));
        return;
      }
      const snap = this.store.getSnapshot();
      const projById = new Map(snap.projects.map((p) => [p.id, p]));
      const liveLedger = snap.ledger
        .filter((e) => e.source === 'live')
        .map((e) => {
          const proj = e.projectId ? projById.get(e.projectId) : undefined;
          return {
            id: e.id,
            timestamp: e.timestamp,
            provider: e.provider,
            model: e.model,
            sessionKey: `${e.provider}:${e.sessionId || e.id}`,
            projectKey: proj ? proj.path.toLowerCase() : 'unassigned',
            projectName: proj ? getProjectDisplayName(proj) : 'Workspace',
            inputTokens: e.inputTokens,
            outputTokens: e.outputTokens,
            cacheReadTokens: e.cacheReadTokens,
            cacheWriteTokens: e.cacheWriteTokens,
          };
        });

      const workerPath = path.join(__dirname, 'usageWorker.cjs');
      const cachePath = path.join(this.store.getDataDir(), 'usage-cache.json');
      if (this.workerIdleTimer) clearTimeout(this.workerIdleTimer);
      this.workerIdleTimer = null;

      const watchdog = setTimeout(() => {
        console.error('[usage] worker watchdog fired; terminating');
        const w = this.worker;
        this.worker = null; // the next run starts a fresh worker
        void w?.terminate().catch(() => {});
        this.settlePending((p) => p.reject(new Error('Usage worker timed out')));
      }, this.workerTimeoutMs);
      watchdog.unref?.();
      this.pendingRun = {
        resolve: (v) => {
          this.armWorkerIdleTimer();
          resolve(v);
        },
        reject: (e) => {
          if (this.worker) this.armWorkerIdleTimer();
          reject(e);
        },
        watchdog,
      };

      try {
        const worker = this.ensureWorker(workerPath);
        // Keep the event loop alive while a run is actively in flight (unref'd again on settle).
        worker.ref();
        worker.postMessage({
          type: 'run',
          payload: {
            cachePath,
            req,
            pricing: snap.settings.pricing,
            budgets: snap.settings.budgets,
            agyMarks: this.geminiHistory.map((e) => e.at),
            claudeWeeklyResetAt:
              Date.parse(this.claudeCache?.windows.find((w) => w.id === 'seven_day')?.resetsAt ?? '') || undefined,
            projectNames: Object.fromEntries(
              snap.projects.flatMap((p) => {
                const name = getExplicitProjectDisplayName(p);
                return name ? [[p.path.toLowerCase(), name]] : [];
              })
            ),
            liveLedger,
          },
        });
      } catch (err) {
        this.settlePending((p) => p.reject(err instanceof Error ? err : new Error(String(err))));
      }
    });
  }
}
