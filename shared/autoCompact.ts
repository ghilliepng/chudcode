// The auto-compact slider, and when a resumed Claude chat counts as cold.
import type { ModelPriceEntry, Session } from './types';

/** The smallest window the Claude CLI accepts. */
export const MIN_COMPACT_WINDOW = 100_000;
/** Claude's prompt cache lives an hour: after that the next call re-reads the whole chat. */
export const COLD_CACHE_MS = 60 * 60_000;
/** Chats smaller than this are cheap enough to re-read as they are (the CLI uses the same floor). */
export const COLD_COMPACT_MIN_TOKENS = 100_000;

export function isAutoCompactPct(pct: unknown): pct is number {
  return typeof pct === 'number' && pct >= 20 && pct <= 95;
}

/** The model's full context window. */
export function modelContextWindow(model: string | undefined, pricing?: Record<string, ModelPriceEntry>): number {
  const id = (model || '').replace(/\[1m\]$/i, '');
  return pricing?.[id]?.contextWindow || (/haiku/i.test(id) ? 200_000 : 1_000_000);
}

/** The largest the context may get at this slider position: `pct` percent of the model's window. */
export function autoCompactWindow(pct: number, modelWindow: number): number {
  return Math.max(MIN_COMPACT_WINDOW, Math.round((modelWindow * Math.round(pct)) / 100));
}

/** When the main chat last called the API (which is what keeps its cache warm), or 0 if unknown. */
export function lastClaudeCallAt(session: Session): number {
  if (session.lastClaudeCallAt) return session.lastClaudeCallAt;
  // Chats from before this was recorded: the last reply that wasn't an error.
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m.role === 'assistant' && !m.isError && (m.content || m.tools?.length)) return m.completedAt || m.timestamp;
  }
  return 0;
}

/** True when sending to this chat now would re-read a large context that is no longer cached. */
export function needsColdCompact(session: Session, now: number): boolean {
  if (session.provider !== 'claude' || !session.cliSessionId) return false;
  if ((session.lastContextTokens || 0) < COLD_COMPACT_MIN_TOKENS) return false;
  const last = lastClaudeCallAt(session);
  return last > 0 && now - last >= COLD_CACHE_MS;
}
