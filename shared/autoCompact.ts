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

/**
 * Claude's CLI compacts this much below its window (room for the reply and the summary; seen compacting
 * from about 365K of a 400K window). A little generous, because the new message counts too.
 */
export const CLAUDE_COMPACT_RESERVE_TOKENS = 40_000;

/** `/compact`, `/compress` or `/clear`: the message deals with the context itself. */
export function isContextCommand(prompt: string | undefined): boolean {
  return /^\/(compact|compress|clear)(\s|$)/i.test((prompt || '').trim());
}

/** Settled (the user's own triage state, never the reply's wording) or archived: no compaction on its own. */
export function isParkedChat(session: Pick<Session, 'settledOverride' | 'archived'>): boolean {
  return session.settledOverride === 'settled' || !!session.archived;
}

/**
 * For the CLIs Chud Code compacts itself (Gemini, local Qwen): the last turn left the chat over the
 * threshold, so the next message compacts first. Nothing is stored or timed: an idle chat stays as it is,
 * and this is worked out again from the chat when a message is sent. Claude's CLI does the same natively.
 */
export function thresholdCompactDue(session: Session, pct: unknown): boolean {
  if (session.provider !== 'antigravity' && session.provider !== 'ollama') return false;
  if (!isAutoCompactPct(pct) || session.parentId || !session.messages.length) return false;
  const used = session.lastContextTokens || 0;
  const window = session.contextWindowTokens || 0;
  if (used <= 0 || window <= 0 || (used / window) * 100 < pct) return false;
  // Right after a compaction the recorded size is still that of the chat it summarised.
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m.role !== 'user') continue;
    const reply = session.messages[i + 1];
    return !(isContextCommand(m.content) && reply && !reply.isError);
  }
  return true;
}

/** True when sending to this chat now would re-read a large context that is no longer cached. */
export function needsColdCompact(session: Session, now: number): boolean {
  if (session.provider !== 'claude' || !session.cliSessionId) return false;
  if ((session.lastContextTokens || 0) < COLD_COMPACT_MIN_TOKENS) return false;
  const last = lastClaudeCallAt(session);
  return last > 0 && now - last >= COLD_CACHE_MS;
}
