import type { ClaudeUsageSnapshot } from '../../shared/types';

const CLAUDE_MODELS = ['claude-opus', 'claude-sonnet', 'claude-fable'] as const;
const FRESH_MS = 3 * 60_000; // existing usage poll runs every two minutes

/** Fresh provider headroom is already net of actual usage (including earlier tasks and resets). */
export function liveClaudeRoadmapQuota(snapshot: ClaudeUsageSnapshot | null | undefined, now = Date.now()): Record<string, number> {
  const out: Record<string, number> = {};
  const at = snapshot ? Date.parse(snapshot.fetchedAt) : NaN;
  if (!snapshot || !Number.isFinite(at) || now - at > FRESH_MS || at > now + 5000) return out;
  for (const model of CLAUDE_MODELS) {
    const family = model.slice('claude-'.length);
    const windows = snapshot.limits.filter(w =>
      w.id === 'five_hour' || w.id === 'seven_day' || w.id === 'thirty_day' || w.id === 'seven_day_' + family);
    // Never pretend the session window alone establishes weekly headroom.
    if (!windows.some(w => w.id === 'seven_day' || w.id === 'seven_day_' + family)) continue;
    if (windows.some(w => !Number.isFinite(w.leftPct) || (w.resetsAt && Date.parse(w.resetsAt) <= now))) continue;
    out[model] = Math.max(0, Math.min(100, ...windows.map(w => w.leftPct)));
  }
  return out;
}

/** Historical estimated costs only apply to static budgets, not a live remaining-usage reading. */
export function chargeEstimatedQuota(quota: Record<string, number>, live: Readonly<Record<string, number>>, model: string, estimate: number): void {
  if (!Object.hasOwn(live, model)) quota[model] = (quota[model] ?? 0) - estimate;
}
