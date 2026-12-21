// Records the plan-limit percentages next to the tokens spent, in <dataDir>/limit-log.jsonl, so the two
// can be compared (`npm run limit:report`). Numbers and ids only: no prompts, replies or file paths.
import fs from 'node:fs';
import path from 'node:path';
import type { ClaudeUsageSnapshot } from '../shared/types';
import type { LimitRecord, ModelTokens } from '../shared/limitAnalysis';

export const LIMIT_LOG_FILE = 'limit-log.jsonl';
/** At this size the log moves to `.1` (replacing the previous one) and starts again. */
const MAX_LOG_BYTES = 10 * 1024 * 1024;

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' ? (v as Obj) : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** A window from a `rate_limit_event` (utilization 0–1) as a percentage. */
function eventWindow(v: unknown): { pct: number; resetsAt: number } | undefined {
  const w = obj(v);
  if (!w || typeof w.utilization !== 'number' || typeof w.resetsAt !== 'number') return undefined;
  return { pct: Number((w.utilization * 100).toFixed(2)), resetsAt: w.resetsAt * 1000 };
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
    this.write({
      t: now,
      kind: 'limit',
      session: sessionId,
      cli,
      status: typeof i.status === 'string' ? i.status : undefined,
      overage: i.isUsingOverage === true || undefined,
      fiveHour,
      sevenDay,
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
    const read = (id: string) => {
      const w = snapshot.limits.find((l) => l.id === id);
      const resetsAt = w?.resetsAt ? Date.parse(w.resetsAt) : NaN;
      return w && Number.isFinite(resetsAt) ? { pct: w.usedPct, resetsAt } : undefined;
    };
    const fiveHour = read('five_hour');
    const sevenDay = read('seven_day');
    if (!fiveHour && !sevenDay) return;
    this.write({ t: Date.parse(snapshot.fetchedAt) || Date.now(), kind: 'poll', fiveHour, sevenDay });
  }
}
