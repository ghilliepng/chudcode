// Records the plan-limit percentages next to the tokens spent, in <dataDir>/limit-log.jsonl, so the two
// can be compared (`npm run limit:report`). Numbers and ids only: no prompts, replies or file paths.
import fs from 'node:fs';
import path from 'node:path';
import type { ClaudeLimitWindow, ClaudeUsageSnapshot } from '../shared/types';
import type { LimitRecord, ModelTokens, WindowReading } from '../shared/limitAnalysis';

export const LIMIT_LOG_FILE = 'limit-log.jsonl';
/** At this size the log moves to `.1` (replacing the previous one) and starts again. */
const MAX_LOG_BYTES = 10 * 1024 * 1024;

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' ? (v as Obj) : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** A window from a `rate_limit_event` (utilization 0–1) as a percentage. */
function eventWindow(v: unknown): WindowReading | undefined {
  const w = obj(v);
  if (!w || typeof w.utilization !== 'number' || typeof w.resetsAt !== 'number') return undefined;
  const pct = w.utilization <= 1 ? w.utilization * 100 : w.utilization;
  const resetsAt = w.resetsAt > 1e12 ? w.resetsAt : w.resetsAt * 1000;
  return { pct: Number(pct.toFixed(2)), resetsAt };
}

function scopedEventWindows(i: Obj, windows: Obj | undefined): Record<string, WindowReading> | undefined {
  const out: Record<string, WindowReading> = {};
  const add = (rawKey: string, val: unknown) => {
    if (!/^seven_day_.+/i.test(rawKey) && !/^sevenDay[A-Z].*/.test(rawKey)) return;
    const suffix = rawKey.replace(/^seven_day_/i, '').replace(/^sevenDay/i, '').toLowerCase().replace(/[-_\s]/g, '');
    if (!suffix || suffix === 'oauthapps' || suffix === 'cowork') return;
    const parsed = eventWindow(val);
    if (parsed) out[`seven_day_${suffix}`] = parsed;
  };
  if (windows) {
    for (const [k, v] of Object.entries(windows)) add(k, v);
  }
  if (typeof i.rateLimitType === 'string' && !out[i.rateLimitType]) {
    add(i.rateLimitType, i);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The CLI's `result.modelUsage` (running totals, restored from the transcript on resume or fork, so they
 * include earlier processes) or `model_usage_since_last_result` (what this process counted since its last result).
 */
function modelTotals(v: unknown): Record<string, ModelTokens> {
  const out: Record<string, ModelTokens> = {};
  for (const [model, raw] of Object.entries(obj(v) || {})) {
    const m = obj(raw);
    if (!m) continue;
    out[model] = {
      input: num(m.inputTokens),
      output: num(m.outputTokens),
      cacheRead: num(m.cacheReadInputTokens),
      cacheWrite: num(m.cacheCreationInputTokens),
      costUsd: num(m.costUSD),
    };
  }
  return out;
}

export class LimitLog {
  constructor(private readonly dataDir: () => string) {}

  private write(record: LimitRecord): void {
    try {
      const file = path.join(this.dataDir(), LIMIT_LOG_FILE);
      try {
        if (fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.1`);
      } catch {
        // no log yet
      }
      fs.appendFileSync(file, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
    } catch {
      // measuring must never break a chat
    }
  }

  /** A `rate_limit_event` line from a Claude process. */
  rateLimitEvent(sessionId: string, cli: string | undefined, info: unknown, now = Date.now()): void {
    const i = obj(info);
    if (!i) return;
    const windows = obj(i.unifiedWindows);
    const fiveHour = eventWindow(windows?.five_hour ?? (i.rateLimitType === 'five_hour' ? i : undefined));
    const sevenDay = eventWindow(windows?.seven_day ?? (i.rateLimitType === 'seven_day' ? i : undefined));
    const scoped = scopedEventWindows(i, windows);
    this.write({
      t: now,
      kind: 'limit',
      session: sessionId,
      cli,
      status: typeof i.status === 'string' ? i.status : undefined,
      overage: i.isUsingOverage === true || undefined,
      fiveHour,
      sevenDay,
      ...(scoped ? { scoped } : {}),
    });
  }

  /** The `result` line that ends a turn. */
  turn(
    sessionId: string,
    cli: string | undefined,
    result: unknown,
    context: { model?: string; effort?: string; compacted: boolean },
    now = Date.now()
  ): void {
    const r = obj(result);
    const u = obj(r?.usage);
    if (!r || !cli) return;
    this.write({
      t: now,
      kind: 'turn',
      session: sessionId,
      cli,
      model: context.model,
      effort: context.effort,
      compacted: context.compacted || undefined,
      turn: {
        input: num(u?.input_tokens),
        output: num(u?.output_tokens),
        cacheRead: num(u?.cache_read_input_tokens),
        cacheWrite: num(u?.cache_creation_input_tokens),
      },
      totals: modelTotals(r.modelUsage),
      own: r.model_usage_since_last_result !== undefined ? modelTotals(r.model_usage_since_last_result) : undefined,
    });
  }

  /**
   * An idle compaction (see shared/idleCompact.ts): `cli` is the fork, `base` the chat it was made
   * from, `turn` the compaction's own tokens (cacheRead / cacheWrite show whether it hit the cache).
   */
  idleCompact(
    sessionId: string,
    info: {
      action: string;
      cli?: string;
      base?: string;
      model?: string;
      error?: string;
      tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
      costUsd?: number;
      leftoverTurn?: boolean;
      preTokens?: number;
      postTokens?: number;
    },
    now = Date.now()
  ): void {
    this.write({
      t: now,
      kind: 'idle-compact',
      session: sessionId,
      action: info.action,
      cli: info.cli,
      base: info.base,
      model: info.model,
      error: info.error ? info.error.slice(0, 200) : undefined,
      turn: info.tokens,
      costUsd: info.costUsd,
      leftoverTurn: info.leftoverTurn,
      preTokens: info.preTokens,
      postTokens: info.postTokens,
    });
  }

  /** The account's usage as read from Anthropic, whichever app has been spending it. */
  poll(snapshot: ClaudeUsageSnapshot): void {
    if (snapshot.source !== 'live') return;
    const read = (id: string): WindowReading | undefined => {
      const w = snapshot.limits.find((l) => l.id === id);
      const resetsAt = w?.resetsAt ? Date.parse(w.resetsAt) : NaN;
      return w && Number.isFinite(resetsAt) ? { pct: w.usedPct, resetsAt } : undefined;
    };
    const fiveHour = read('five_hour');
    const sevenDay = read('seven_day');
    const scoped: Record<string, WindowReading> = {};
    for (const w of snapshot.limits) {
      if (!w.id.startsWith('seven_day_')) continue;
      const resetsAt = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
      if (Number.isFinite(resetsAt)) scoped[w.id] = { pct: w.usedPct, resetsAt };
    }
    const hasScoped = Object.keys(scoped).length > 0;
    if (!fiveHour && !sevenDay && !hasScoped) return;
    this.write({
      t: Date.parse(snapshot.fetchedAt) || Date.now(),
      kind: 'poll',
      fiveHour,
      sevenDay,
      ...(hasScoped ? { scoped } : {}),
    });
  }
}

const TAIL_READ_BYTES = 192 * 1024;

function labelForScopedWindow(id: string): string {
  const suffix = id.replace(/^seven_day_/i, '').replace(/_/g, ' ').trim();
  if (!suffix) return 'Weekly';
  return `Weekly · ${suffix.charAt(0).toUpperCase()}${suffix.slice(1).toLowerCase()}`;
}

/**
 * Recovers the most recent non-expired Claude limit readings for this PC's main login from
 * `<dataDir>/limit-log.jsonl` (reading only the tail so multi-MB logs stay fast).
 * Entries at or before `notBeforeMs` are ignored so cleared/switched accounts are never resurrected.
 */
export function readLatestClaudeLimitsFromLog(
  dataDir: string,
  now = Date.now(),
  opts?: { notBeforeMs?: number }
): ClaudeUsageSnapshot | null {
  const file = path.join(dataDir, LIMIT_LOG_FILE);
  let text = '';
  let fd: number | null = null;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) return null;
    const start = Math.max(0, stat.size - TAIL_READ_BYTES);
    const len = stat.size - start;
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(file, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    text = buf.subarray(0, bytesRead).toString('utf8');
    // If we started mid-file, drop the potentially truncated first line
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  if (!text) return null;
  const notBefore = opts?.notBeforeMs ?? 0;
  const byId = new Map<string, ClaudeLimitWindow>();
  const lines = text.split('\n');

  const consider = (
    id: string,
    label: string,
    reading: WindowReading | undefined,
    observedAt: number,
    source: 'usage' | 'event'
  ) => {
    if (!reading || byId.has(id)) return;
    if (!Number.isFinite(reading.pct) || reading.pct < 0) return;
    if (!Number.isFinite(reading.resetsAt) || reading.resetsAt <= now) return;
    const usedPct = Math.max(0, Math.min(100, Math.round(reading.pct)));
    byId.set(id, {
      id,
      label,
      usedPct,
      leftPct: Math.max(0, Math.min(100, 100 - usedPct)),
      resetsAt: new Date(reading.resetsAt).toISOString(),
      observedAt,
      source,
    });
  };

  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw || (!raw.includes('"kind":"limit"') && !raw.includes('"kind":"poll"'))) continue;
    let rec: LimitRecord;
    try {
      rec = JSON.parse(raw) as LimitRecord;
    } catch {
      continue;
    }
    if (rec.kind !== 'limit' && rec.kind !== 'poll') continue;
    if (typeof rec.t !== 'number' || !Number.isFinite(rec.t)) continue;
    if (notBefore > 0 && rec.t <= notBefore) break;
    const source: 'usage' | 'event' = rec.kind === 'poll' ? 'usage' : 'event';
    consider('five_hour', '5-hour', rec.fiveHour, rec.t, source);
    consider('seven_day', '7-day', rec.sevenDay, rec.t, source);
    if (rec.scoped && typeof rec.scoped === 'object') {
      for (const [id, reading] of Object.entries(rec.scoped)) {
        if (!id.startsWith('seven_day_')) continue;
        consider(id, labelForScopedWindow(id), reading, rec.t, source);
      }
    }
  }

  if (byId.size === 0) return null;
  const order = (id: string) => (id === 'five_hour' ? 0 : id === 'seven_day' ? 1 : id === 'thirty_day' ? 2 : 10);
  const limits = Array.from(byId.values()).sort((a, b) => order(a.id) - order(b.id) || a.id.localeCompare(b.id));
  const newestAt = limits.reduce((max, w) => Math.max(max, w.observedAt ?? 0), 0) || now;
  return {
    ok: true,
    source: 'live',
    fetchedAt: new Date(newestAt).toISOString(),
    limits,
  };
}
