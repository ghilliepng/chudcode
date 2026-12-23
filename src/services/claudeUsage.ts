import { homedir } from 'node:os';
import { join } from 'node:path';
import fs from 'node:fs';
import type { ClaudeLimitWindow, ClaudeUsageSnapshot } from '../../shared/types';

// Reads the local Claude Code/Desktop OAuth credential (sidecar process only —
// never exposed to the renderer) and polls Anthropic's usage endpoint for the
// live 5-hour / 7-day (and monthly, when exposed) utilization windows.
// The endpoint + field names were confirmed against the live API:
//   GET https://api.anthropic.com/api/oauth/usage
//   → { five_hour: { utilization: <pct used>, resets_at }, seven_day: {...} }

function requireHttpsUrl(raw: string | undefined, fallback: string): string {
  const clean = (raw || '').trim();
  if (!clean) return fallback;
  try {
    const u = new URL(clean);
    return u.protocol === 'https:' ? u.toString() : fallback;
  } catch {
    return fallback;
  }
}

const USAGE_URLS = Array.from(
  new Set([
    requireHttpsUrl(process.env.CLAUDE_USAGE_URL, 'https://api.anthropic.com/api/oauth/usage'),
    'https://api.anthropic.com/api/oauth/usage',
  ])
);

const REFRESH_URL = requireHttpsUrl(
  process.env.CLAUDE_OAUTH_REFRESH_URL,
  'https://console.anthropic.com/v1/oauth/token'
);

const UA = process.env.CLAUDE_USAGE_USER_AGENT || 'claude-cli/1.0.35 (external, cli)';
const BETA = process.env.CLAUDE_USAGE_BETA || 'oauth-2025-04-20';

const FETCH_TIMEOUT_MS = 12_000;
const TOKEN_MARGIN_MS = 5 * 60_000;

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

// ── credential readers ───────────────────────────────────────────────────

function findOAuthObject(root: unknown, depth = 0): Record<string, unknown> | null {
  if (!isObj(root) || depth > 6) return null;
  if (root.accessToken || root.access_token) return root;
  for (const key of ['claudeAiOauth', 'claude_ai_oauth', 'oauth', 'oauthAccount', 'credentials', 'auth']) {
    const v = root[key];
    if (isObj(v) && (v.accessToken || v.access_token)) return v;
  }
  for (const value of Object.values(root)) {
    if (isObj(value)) {
      const found = findOAuthObject(value, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function readCredentialsFromFiles(): { source: string; oauth: Record<string, unknown> } | null {
  const home = homedir();
  const candidates = [
    join(home, '.claude', '.credentials.json'),
    join(home, '.claude', 'credentials.json'),
    join(home, '.claude.json'),
    join(home, '.config', 'claude', 'credentials.json'),
  ];
  for (const file of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const oauth = findOAuthObject(data);
      if (oauth) return { source: file, oauth };
    } catch {
      /* keep looking */
    }
  }
  return null;
}

export async function readClaudeOAuth(): Promise<{
  source: string;
  accessToken: string;
  refreshToken: string;
  clientId: string;
  expiresAtMs: number;
}> {
  const envToken = process.env.CLAUDE_OAUTH_ACCESS_TOKEN;
  if (envToken) {
    return { source: 'env:CLAUDE_OAUTH_ACCESS_TOKEN', accessToken: envToken, refreshToken: '', clientId: '', expiresAtMs: 0 };
  }

  const found = readCredentialsFromFiles();

  if (!found) {
    throw new Error(
      'Claude OAuth credentials not found on this machine. Sign in to Claude Code or Claude Desktop once, then retry.'
    );
  }

  const oauth = found.oauth;
  const accessToken = String(oauth.accessToken || oauth.access_token || '');
  if (!accessToken) {
    throw new Error('Found Claude credentials, but no OAuth access token.');
  }

  return {
    source: found.source,
    accessToken,
    refreshToken: String(oauth.refreshToken || oauth.refresh_token || ''),
    clientId: String(oauth.clientId || oauth.client_id || ''),
    expiresAtMs: toMs(oauth.expiresAt ?? oauth.expires_at ?? oauth.expiry ?? 0),
  };
}

// ── token access (with expiry handling) ──────────────────────────────────

async function refreshViaFile(retrySource: string): Promise<string | null> {
  // Claude Code rewrites the credential file whenever it refreshes its own
  // token, so a fresh read usually yields a valid token with no network hop.
  try {
    const found = readCredentialsFromFiles();
    const o = found?.oauth;
    const token = o ? String(o.accessToken || o.access_token || '') : '';
    if (!token) return null;
    const expiresAtMs = toMs(o?.expiresAt ?? o?.expires_at ?? 0);
    if (expiresAtMs && Date.now() > expiresAtMs - TOKEN_MARGIN_MS) return null;
    void retrySource;
    return token;
  } catch {
    return null;
  }
}

async function refreshViaEndpoint(
  refreshToken: string,
  clientId: string
): Promise<string | null> {
  if (!refreshToken) return null;
  try {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId || '',
    });
    const res = await fetch(REFRESH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { access_token?: string };
    return data?.access_token ? String(data.access_token) : null;
  } catch {
    return null;
  }
}

async function getAccessToken(oauth: {
  source: string;
  accessToken: string;
  refreshToken: string;
  clientId: string;
  expiresAtMs: number;
}): Promise<string> {
  if (oauth.expiresAtMs && Date.now() > oauth.expiresAtMs - TOKEN_MARGIN_MS) {
    const fromFile = await refreshViaFile(oauth.source);
    if (fromFile) return fromFile;
    const fromEndpoint = await refreshViaEndpoint(oauth.refreshToken, oauth.clientId);
    if (fromEndpoint) return fromEndpoint;
    throw new Error('Claude OAuth access token expired. Re-login in Claude Code or Claude Desktop, then retry.');
  }
  return oauth.accessToken;
}

// ── usage fetch ──────────────────────────────────────────────────────────

async function fetchUsageJson(
  url: string,
  token: string
): Promise<unknown> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'User-Agent': UA,
    Accept: 'application/json',
    'anthropic-beta': BETA,
    'x-app': 'cli',
  };

  let res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (res.status === 405) {
    res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  }

  const text = await res.text();

  if (res.status === 401 || res.status === 403) {
    throw new Error(
      'Anthropic rejected the local OAuth token. Re-login in Claude Code or Claude Desktop, then retry.'
    );
  }
  if (!res.ok) {
    throw new Error(`Claude usage endpoint returned HTTP ${res.status}.`);
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('Claude usage endpoint returned a non-JSON response.');
  }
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

// ── cached fallback (written by the Claude Code CLI itself) ─────────────

function readCachedUsage(): { fetchedAtMs: number; raw: unknown } | null {
  try {
    const data = JSON.parse(
      fs.readFileSync(join(homedir(), '.claude.json'), 'utf8')
    ) as Record<string, unknown>;
    const cached = data.cachedUsageUtilization ?? data.usageUtilization;
    if (!isObj(cached)) return null;
    const root = isObj(cached.data) ? cached.data : cached;
    const inner = isObj(root.utilization) ? root.utilization : root;
    if (!inner.five_hour && !inner.seven_day) return null;
    const fetchedAtMs = toMs(root.fetchedAtMs) || toMs(root.fetched_at) || 0;
    return { fetchedAtMs, raw: inner };
  } catch {
    return null;
  }
}

// ── public API ───────────────────────────────────────────────────────────

let cache: { at: number; snapshot: ClaudeUsageSnapshot } | null = null;
const CACHE_TTL_MS = 15_000;

/** Read the existing usage cache without issuing any new API or model request. */
export function peekClaudeUsage(): ClaudeUsageSnapshot | null { return cache?.snapshot ?? null; }

/**
 * Optional source of usage from a live, idle Claude CLI process (control request `get_usage`).
 * Resolves with its `rate_limits` object (same shape as the OAuth usage endpoint) or null.
 */
let liveUsageProvider: (() => Promise<unknown>) | null = null;
export function setLiveClaudeUsageProvider(fn: (() => Promise<unknown>) | null): void {
  liveUsageProvider = fn;
}

let inflight: Promise<ClaudeUsageSnapshot> | null = null;
let lastFailure: { at: number; error: Error } | null = null;
const ERROR_CACHE_TTL_MS = 60_000;

/** Forget cached snapshots, errors and any in-flight request (tests). */
export function resetClaudeUsageCache(): void {
  cache = null;
  inflight = null;
  lastFailure = null;
}

/**
 * One request at a time: callers arriving while a fetch is running share it. A failure is remembered
 * for ~60 s (the last good snapshot is returned meanwhile, if there is one) so a dead network is not
 * hammered by every poll.
 */
export function getClaudeUsage(): Promise<ClaudeUsageSnapshot> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return Promise.resolve(cache.snapshot);
  if (lastFailure && Date.now() - lastFailure.at < ERROR_CACHE_TTL_MS) {
    return cache ? Promise.resolve(cache.snapshot) : Promise.reject(lastFailure.error);
  }
  return inflight ?? startFetch();
}

/** Asks again even if the last reading or failure is recent (the user pressed Refresh). */
export async function refreshClaudeUsage(): Promise<ClaudeUsageSnapshot> {
  // A request already on its way may have been answered before the change the user wants to see.
  if (inflight) await inflight.catch(() => {});
  return inflight ?? startFetch();
}

function startFetch(): Promise<ClaudeUsageSnapshot> {
  const run = fetchClaudeUsage().then(
    (snap) => {
      lastFailure = null;
      return snap;
    },
    (err) => {
      lastFailure = { at: Date.now(), error: err instanceof Error ? err : new Error(String(err)) };
      throw err;
    }
  );
  inflight = run;
  const clear = (): void => {
    if (inflight === run) inflight = null;
  };
  run.then(clear, clear);
  return run;
}

async function fetchClaudeUsage(): Promise<ClaudeUsageSnapshot> {

  if (liveUsageProvider) {
    try {
      const raw = await liveUsageProvider();
      const limits = raw ? normalizeUsage(raw) : [];
      if (limits.some((l) => l.id === 'five_hour' || l.id === 'seven_day')) {
        const snapshot: ClaudeUsageSnapshot = {
          ok: true,
          source: 'live',
          fetchedAt: new Date().toISOString(),
          limits,
        };
        cache = { at: Date.now(), snapshot };
        return snapshot;
      }
    } catch {
      // fall through to the OAuth endpoint
    }
  }

  const oauth = await readClaudeOAuth();
  const token = await getAccessToken(oauth);

  let lastError: unknown = new Error('No Claude usage endpoint configured.');
  for (const url of Array.from(new Set(USAGE_URLS))) {
    try {
      const raw = await fetchUsageJson(url, token);
      const limits = normalizeUsage(raw);
      if (limits.length > 0) {
        const snapshot: ClaudeUsageSnapshot = {
          ok: true,
          source: 'live',
          fetchedAt: new Date().toISOString(),
          limits,
        };
        cache = { at: Date.now(), snapshot };
        return snapshot;
      }
      lastError = new Error('Claude usage response did not contain recognized window fields.');
    } catch (err) {
      lastError = err;
    }
  }

  // Live fetch failed — fall back to the snapshot the Claude Code CLI caches
  // locally (same endpoint shape), so the tab stays useful for a while.
  const cached = readCachedUsage();
  if (cached) {
    const limits = normalizeUsage(cached.raw);
    if (limits.length > 0) {
      const snapshot: ClaudeUsageSnapshot = {
        ok: true,
        source: 'cached',
        fetchedAt: cached.fetchedAtMs
          ? new Date(cached.fetchedAtMs).toISOString()
          : new Date().toISOString(),
        limits,
      };
      cache = { at: Date.now(), snapshot };
      return snapshot;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
