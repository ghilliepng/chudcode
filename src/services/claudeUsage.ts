import type { ClaudeLimitWindow, ClaudeUsageSnapshot } from '../../shared/types';

// Plan limits (5-hour, weekly, monthly) of this PC's own Claude login, as Claude Code itself reports
// them: the `get_usage` control request, answered by an idle chat process or by a short-lived one.
// Chud Code reads no Claude credential and sends no request of its own to Anthropic. When the CLI
// can't answer, callers get the last reading marked 'cached' for a few minutes, then an error.

interface LimitDef {
  id: string;
  label: string;
  aliases: string[];
}

const LIMIT_DEFS: LimitDef[] = [
  {
    id: 'five_hour',
    label: '5-hour',
    aliases: ['five_hour', 'fiveHour', '5h', '5hour', '5-hour', 'fivehour', 'session'],
  },
  {
    id: 'seven_day',
    label: '7-day',
    aliases: ['seven_day', 'sevenDay', '7d', '7day', '7-day', 'weekly', 'week'],
  },
  {
    id: 'thirty_day',
    label: '30-day',
    aliases: ['thirty_day', 'thirtyDay', '30d', '30day', '30-day', 'monthly', 'month'],
  },
];

// ── helpers ──────────────────────────────────────────────────────────────

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normKey(k: string): string {
  return k.toLowerCase().replace(/[-_\s]/g, '');
}

function toMs(v: unknown): number {
  if (typeof v === 'number' && isFinite(v)) return v > 1e12 ? v : v * 1000;
  if (typeof v === 'string') {
    const n = Number(v);
    if (!Number.isNaN(n) && v.trim() !== '') return toMs(n);
    const t = Date.parse(v);
    return Number.isNaN(t) ? 0 : t;
  }
  return 0;
}

// ── normalisation ────────────────────────────────────────────────────────

function findByAliases(obj: unknown, aliases: string[], depth = 0): unknown {
  if (!isObj(obj) || depth > 8) return undefined;
  const normAliases = aliases.map(normKey);
  for (const [key, value] of Object.entries(obj)) {
    if (normAliases.includes(normKey(key))) return value;
  }
  for (const value of Object.values(obj)) {
    if (isObj(value)) {
      const found = findByAliases(value, aliases, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

// Confirmed shape: five_hour / seven_day objects carry `utilization`, which is
// the PERCENT USED (0–100). `limits[].percent` in the same payload uses the
// same convention, which the probe verified against live values.
const USED_PCT_KEYS = [
  'utilization',
  'usedpercentage',
  'usedpercent',
  'usedpct',
  'percentused',
  'usagepercentage',
  'percent',
  'used',
  'usage',
];

const LEFT_PCT_KEYS = [
  'leftpercentage',
  'leftpercent',
  'leftpct',
  'left',
  'remainingpercentage',
  'remainingpercent',
  'remaining',
];

function clampPct(n: number): number {
  return Math.max(0, Math.min(100, n));
}

function numPct(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  if (!isFinite(n) || n < 0) return null;
  // Allow 0..1 fractions from alternate shapes; live values are 0..100.
  return n <= 1 && n !== 0 && n < 0.1 ? clampPct(n * 100) : clampPct(n);
}

function findPctInObject(obj: unknown, keys: string[], depth = 0): number | null {
  if (!isObj(obj) || depth > 4) return null;
  const normKeys = keys.map(normKey);
  for (const [key, value] of Object.entries(obj)) {
    const nk = normKey(key);
    if (normKeys.some((k) => nk === k || nk.startsWith(k))) {
      const p = numPct(value);
      if (p != null) return p;
    }
  }
  for (const value of Object.values(obj)) {
    if (isObj(value)) {
      const p = findPctInObject(value, keys, depth + 1);
      if (p != null) return p;
    }
  }
  return null;
}

function extractResets(node: unknown): string | undefined {
  if (!isObj(node)) return undefined;
  const value = node.resets_at ?? node.resetsAt ?? node.reset_at ?? node.resetAt ?? node.expires_at;
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'number') {
    const ms = toMs(value);
    if (ms) return new Date(ms).toISOString();
  }
  return undefined;
}

function normalizeWindow(raw: unknown, def: LimitDef): ClaudeLimitWindow | null {
  const node = findByAliases(raw, def.aliases);
  if (node == null) return null;
  if (typeof node === 'number' || typeof node === 'string') {
    const left = numPct(node);
    if (left == null) return null;
    return { id: def.id, label: def.label, leftPct: Math.round(left), usedPct: Math.round(100 - left) };
  }
  if (!isObj(node)) return null;

  const used = findPctInObject(node, USED_PCT_KEYS);
  if (used != null) {
    return {
      id: def.id,
      label: def.label,
      usedPct: Math.round(used),
      leftPct: Math.round(100 - used),
      resetsAt: extractResets(node),
    };
  }
  const left = findPctInObject(node, LEFT_PCT_KEYS);
  if (left != null) {
    return {
      id: def.id,
      label: def.label,
      leftPct: Math.round(left),
      usedPct: Math.round(100 - left),
      resetsAt: extractResets(node),
    };
  }
  return null;
}

// Model-scoped weekly windows (e.g. the Fable allowance) arrive either as
// `limits[]` entries with kind `weekly_scoped` and `scope.model.display_name`
// or as top-level `seven_day_<model>` / `sevenDay<Model>` objects.
function collectTopLevelScopedWindows(
  obj: unknown,
  out: ClaudeLimitWindow[],
  seen: Set<string>,
  depth = 0
): void {
  if (!isObj(obj) || depth > 4) return;
  for (const [key, value] of Object.entries(obj)) {
    if (/^seven_day_.+/i.test(key) || /^sevenDay[A-Z].*/.test(key)) {
      if (!isObj(value)) continue;
      const suffix = key
        .replace(/^seven_day_/i, '')
        .replace(/^sevenDay/i, '')
        .replace(/_/g, ' ')
        .trim();
      if (!suffix) continue;
      const normSuffix = normKey(suffix);
      if (normSuffix === 'oauthapps' || normSuffix === 'cowork') continue;
      const id = `seven_day_${normSuffix}`;
      if (seen.has(id)) continue;
      const used = findPctInObject(value, USED_PCT_KEYS);
      const left = used == null ? findPctInObject(value, LEFT_PCT_KEYS) : null;
      if (used == null && left == null) continue;
      const usedPct = Math.round(used != null ? used : 100 - left!);
      const leftPct = Math.round(left != null ? left : 100 - used!);
      const nice = suffix.charAt(0).toUpperCase() + suffix.slice(1).toLowerCase();
      seen.add(id);
      out.push({
        id,
        label: `Weekly · ${nice}`,
        usedPct,
        leftPct,
        resetsAt: extractResets(value),
      });
    } else if ((key === 'data' || key === 'utilization') && isObj(value)) {
      collectTopLevelScopedWindows(value, out, seen, depth + 1);
    }
  }
}

function normalizeScopedWindows(raw: unknown): ClaudeLimitWindow[] {
  const out: ClaudeLimitWindow[] = [];
  const seen = new Set<string>();
  const node = findByAliases(raw, ['limits']);
  if (Array.isArray(node)) {
    for (const entry of node) {
      if (!isObj(entry)) continue;
      const kind = typeof entry.kind === 'string' ? entry.kind : '';
      if (!kind.startsWith('weekly')) continue;
      const scope = isObj(entry.scope) ? entry.scope : null;
      const scopeModel = scope && isObj(scope.model) ? scope.model : null;
      const displayName =
        scopeModel && typeof scopeModel.display_name === 'string' && scopeModel.display_name
          ? scopeModel.display_name
          : null;
      if (!displayName) continue;
      const used = findPctInObject(entry, USED_PCT_KEYS);
      if (used == null) continue;
      const nice = displayName.charAt(0).toUpperCase() + displayName.slice(1).toLowerCase();
      const id = `seven_day_${normKey(displayName)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        label: `Weekly · ${nice}`,
        usedPct: Math.round(used),
        leftPct: Math.round(100 - used),
        resetsAt: extractResets(entry),
      });
    }
  }
  collectTopLevelScopedWindows(raw, out, seen);
  return out;
}

export function normalizeUsage(raw: unknown): ClaudeLimitWindow[] {
  const out: ClaudeLimitWindow[] = [];
  for (const def of LIMIT_DEFS) {
    const w = normalizeWindow(raw, def);
    if (w) out.push(w);
  }
  out.push(...normalizeScopedWindows(raw));
  return out;
}

function formatScopedLabel(suffix: string): string {
  const cleaned = suffix.replace(/_/g, ' ').trim();
  if (!cleaned) return 'Weekly';
  return `Weekly · ${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1).toLowerCase()}`;
}

function rateLimitWindowFromObj(
  id: string,
  label: string,
  node: unknown,
  observedAt?: number
): ClaudeLimitWindow | null {
  if (!isObj(node)) return null;
  const rawUtil =
    typeof node.utilization === 'number'
      ? node.utilization
      : typeof node.utilization === 'string' && node.utilization.trim() !== ''
        ? Number(node.utilization)
        : NaN;
  if (!Number.isFinite(rawUtil) || rawUtil < 0) return null;
  // In Claude Code's `rate_limit_event`, `utilization` is a 0..1 fraction (e.g. 0.11 = 11%, 1 = 100%).
  const pct = rawUtil <= 1 ? clampPct(rawUtil * 100) : clampPct(rawUtil);
  const usedPct = Math.round(pct);
  const leftPct = Math.round(100 - usedPct);
  const resetsAt = extractResets(node);
  return {
    id,
    label,
    usedPct,
    leftPct,
    ...(resetsAt ? { resetsAt } : {}),
    ...(observedAt ? { observedAt, source: 'event' as const } : {}),
  };
}

/**
 * Parses a Claude Code stream-json `rate_limit_event`'s `rate_limit_info` into canonical
 * `ClaudeLimitWindow`s (5-hour, 7-day, 30-day, and any model-scoped `seven_day_*` windows).
 */
export function normalizeRateLimitEvent(info: unknown, now = Date.now()): ClaudeLimitWindow[] {
  if (!isObj(info)) return [];
  const out: ClaudeLimitWindow[] = [];
  const seen = new Set<string>();
  const add = (w: ClaudeLimitWindow | null) => {
    if (!w || seen.has(w.id)) return;
    seen.add(w.id);
    out.push(w);
  };

  const windows = isObj(info.unifiedWindows) ? info.unifiedWindows : null;
  const canonicalFor = (key: string): { id: string; label: string } | null => {
    const nk = normKey(key);
    if (nk === 'fivehour' || nk === '5h' || nk === 'session') return { id: 'five_hour', label: '5-hour' };
    if (nk === 'sevenday' || nk === '7d' || nk === 'weekly') return { id: 'seven_day', label: '7-day' };
    if (nk === 'thirtyday' || nk === '30d' || nk === 'monthly') return { id: 'thirty_day', label: '30-day' };
    if (/^seven_day_.+/i.test(key) || /^sevenDay[A-Z].*/.test(key)) {
      const suffix = key.replace(/^seven_day_/i, '').replace(/^sevenDay/i, '').trim();
      const normSuffix = normKey(suffix);
      if (!normSuffix || normSuffix === 'oauthapps' || normSuffix === 'cowork') return null;
      return { id: `seven_day_${normSuffix}`, label: formatScopedLabel(suffix) };
    }
    return null;
  };

  if (windows) {
    for (const [key, val] of Object.entries(windows)) {
      const meta = canonicalFor(key);
      if (!meta) continue;
      add(rateLimitWindowFromObj(meta.id, meta.label, val, now));
    }
  }

  if (typeof info.rateLimitType === 'string' && info.rateLimitType) {
    const meta = canonicalFor(info.rateLimitType);
    if (meta && !seen.has(meta.id)) {
      add(rateLimitWindowFromObj(meta.id, meta.label, info, now));
    }
  }

  return sortClaudeWindows(out);
}

const CORE_WINDOW_ORDER: Record<string, number> = {
  five_hour: 0,
  seven_day: 1,
  thirty_day: 2,
};

function sortClaudeWindows(windows: ClaudeLimitWindow[]): ClaudeLimitWindow[] {
  return [...windows].sort((a, b) => {
    const oa = CORE_WINDOW_ORDER[a.id] ?? 10;
    const ob = CORE_WINDOW_ORDER[b.id] ?? 10;
    if (oa !== ob) return oa - ob;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Merges incoming Claude limit windows with an existing set.
 * - Full snapshots (`replaceAll: true`, e.g. from `get_usage`) replace the full set.
 * - Partial snapshots (`replaceAll: false`, e.g. from `rate_limit_event` or log seed) update the
 *   windows they carry while preserving any other non-expired windows (such as `seven_day_fable`).
 */
export function mergeClaudeWindows(
  prev: readonly ClaudeLimitWindow[] | undefined,
  incoming: readonly ClaudeLimitWindow[],
  now: number,
  opts?: { replaceAll?: boolean; defaultSource?: ClaudeLimitWindow['source'] }
): ClaudeLimitWindow[] {
  const stampedIncoming = incoming.map((w) => ({
    ...w,
    observedAt: w.observedAt ?? now,
    source: w.source ?? opts?.defaultSource ?? 'usage',
  }));
  if (opts?.replaceAll || !prev?.length) {
    return sortClaudeWindows(stampedIncoming);
  }
  const byId = new Map<string, ClaudeLimitWindow>();
  for (const w of prev) {
    const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (Number.isFinite(resetMs) && resetMs <= now) continue;
    byId.set(w.id, w);
  }
  for (const w of stampedIncoming) {
    const existing = byId.get(w.id);
    if (existing && (existing.observedAt ?? 0) > (w.observedAt ?? now)) continue;
    byId.set(w.id, w);
  }
  return sortClaudeWindows(Array.from(byId.values()));
}

// ── public API ───────────────────────────────────────────────────────────

/** A reading from an idle chat process is reused this long. */
const LIVE_TTL_MS = 15_000;
/** A reading that needed its own process is reused longer; just under the 2-minute background poll. */
const PROBE_TTL_MS = 100_000;
const ERROR_TTL_MS = 60_000;
/** After this long without a new reading the old one is dropped instead of shown as "last known". */
export const CLAUDE_USAGE_STALE_MAX_MS = 15 * 60_000;

let last: { at: number; ttl: number; snapshot: ClaudeUsageSnapshot } | null = null;
let lastFailure: { at: number; error: Error } | null = null;
let inflight: Promise<ClaudeUsageSnapshot> | null = null;

/** Read the existing usage cache without issuing any new request. */
export function peekClaudeUsage(): ClaudeUsageSnapshot | null {
  return last?.snapshot ?? null;
}

/**
 * Records a live `rate_limit_event` from a main-account Claude Code process.
 * Updates the shared live cache (merging with any still-valid scoped windows like Fable)
 * and clears transient `get_usage` failures so all callers get fresh live data immediately.
 */
export function recordClaudeRateLimitEvent(info: unknown, now = Date.now()): ClaudeUsageSnapshot | null {
  const incoming = normalizeRateLimitEvent(info, now);
  if (incoming.length === 0) return null;
  const merged = mergeClaudeWindows(last?.snapshot.limits, incoming, now, {
    replaceAll: false,
    defaultSource: 'event',
  });
  const snapshot: ClaudeUsageSnapshot = {
    ok: true,
    source: 'live',
    fetchedAt: new Date(now).toISOString(),
    limits: merged,
  };
  last = { at: now, ttl: LIVE_TTL_MS, snapshot };
  lastFailure = null;
  return snapshot;
}

/**
 * Seeds the in-memory cache on startup from persisted/logged readings when nothing fresher is in
 * memory yet. Uses `ttl: 0` so the first `getClaudeUsage()` still tries live `get_usage`, falling
 * back to this reading if `get_usage` fails.
 */
export function seedClaudeUsage(snapshot: ClaudeUsageSnapshot | null, now = Date.now()): void {
  if (!snapshot || !snapshot.limits.length) return;
  const fetchedAtMs = Date.parse(snapshot.fetchedAt);
  const at = Number.isFinite(fetchedAtMs) ? fetchedAtMs : now;
  if (last && last.at >= at) return;
  const active = snapshot.limits.filter((w) => !w.resetsAt || Date.parse(w.resetsAt) > now);
  if (active.length === 0) return;
  last = {
    at,
    ttl: 0,
    snapshot: {
      ok: true,
      source: now - at <= CLAUDE_USAGE_STALE_MAX_MS ? snapshot.source : 'cached',
      fetchedAt: new Date(at).toISOString(),
      limits: active,
    },
  };
}

/** `get_usage` from an idle Claude chat process: its `rate_limits` object, or null when none can answer. */
let liveUsageProvider: (() => Promise<unknown>) | null = null;
export function setLiveClaudeUsageProvider(fn: (() => Promise<unknown>) | null): void {
  liveUsageProvider = fn;
}

/**
 * `get_usage` from a short-lived Claude Code process. Resolves with `rate_limits` (null: this login has
 * no plan limits, or is signed out) and rejects with a message for the user when the CLI can't answer.
 */
let usageProbe: (() => Promise<unknown>) | null = null;
export function setClaudeUsageProbe(fn: (() => Promise<unknown>) | null): void {
  usageProbe = fn;
}

/** Forget readings, errors and any request on its way (another login, tests). */
export function resetClaudeUsageCache(): void {
  last = null;
  inflight = null;
  lastFailure = null;
}

/** The last reading marked as old, without windows that reset since; null when it is too old to show. */
export function staleClaudeUsage(snapshot: ClaudeUsageSnapshot, now: number): ClaudeUsageSnapshot | null {
  if (now - Date.parse(snapshot.fetchedAt) > CLAUDE_USAGE_STALE_MAX_MS) return null;
  const limits = snapshot.limits.filter((w) => !w.resetsAt || Date.parse(w.resetsAt) > now);
  return limits.length > 0 ? { ...snapshot, source: 'cached', limits } : null;
}

function lastKnownOr(error: Error): Promise<ClaudeUsageSnapshot> {
  const stale = last && staleClaudeUsage(last.snapshot, Date.now());
  return stale ? Promise.resolve(stale) : Promise.reject(error);
}

/**
 * One request at a time: callers arriving while one is running share it. A failure is remembered for
 * ~60 s, so polls don't start a process each. Rejects only when there is no reading fit to show.
 */
export function getClaudeUsage(): Promise<ClaudeUsageSnapshot> {
  const now = Date.now();
  if (lastFailure && now - lastFailure.at < ERROR_TTL_MS) return lastKnownOr(lastFailure.error);
  if (!lastFailure && last && now - last.at < last.ttl) return Promise.resolve(last.snapshot);
  return (inflight ?? startRead()).catch(lastKnownOr);
}

/**
 * Asks again even if the last reading or failure is recent (the user pressed Refresh). Rejects when the
 * CLI can't answer, so an old reading never passes for a new one.
 */
export async function refreshClaudeUsage(): Promise<ClaudeUsageSnapshot> {
  // A request already on its way may have been answered before the change the user wants to see.
  if (inflight) await inflight.catch(() => {});
  return inflight ?? startRead();
}

function startRead(): Promise<ClaudeUsageSnapshot> {
  const run: Promise<ClaudeUsageSnapshot> = readClaudeUsage().then(
    ({ limits, ttl }) => {
      const at = Date.now();
      const stamped = limits.map((w) => ({ ...w, observedAt: w.observedAt ?? at, source: w.source ?? ('usage' as const) }));
      const snapshot: ClaudeUsageSnapshot = { ok: true, source: 'live', fetchedAt: new Date(at).toISOString(), limits: stamped };
      if (inflight === run) {
        last = { at, ttl, snapshot };
        lastFailure = null;
        inflight = null;
      }
      return snapshot;
    },
    (err) => {
      const error = err instanceof Error ? err : new Error(String(err));
      if (inflight === run) {
        // The CLI did answer, and this login has no limits: the old reading is someone else's or over.
        if (error instanceof NoClaudePlanLimitsError) last = null;
        lastFailure = { at: Date.now(), error };
        inflight = null;
      }
      throw error;
    }
  );
  inflight = run;
  return run;
}

export class NoClaudePlanLimitsError extends Error {}

async function readClaudeUsage(): Promise<{ limits: ClaudeLimitWindow[]; ttl: number }> {
  if (liveUsageProvider) {
    try {
      const limits = normalizeUsage(await liveUsageProvider());
      if (limits.some((l) => l.id === 'five_hour' || l.id === 'seven_day')) return { limits, ttl: LIVE_TTL_MS };
    } catch {
      // no chat process could answer: ask one of our own
    }
  }
  if (!usageProbe) throw new Error('Claude limits are unavailable: no Claude Code process can report them.');
  const limits = normalizeUsage(await usageProbe());
  if (limits.length === 0) {
    throw new NoClaudePlanLimitsError(
      'Claude Code reported no plan limits. Check that it is signed in with a Claude subscription.'
    );
  }
  return { limits, ttl: PROBE_TTL_MS };
}
