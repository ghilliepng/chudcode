// Completion timestamp helpers for assistant turns that have finished and are waiting for a reply.
import type { ChatMessage } from './types';

export interface TurnCompletedAtOptions {
  /** True while the turn is still streaming/executing. */
  isRunningTurn: boolean;
  /**
   * True when this turn is a top-level chat turn that ended and handed control back to the user
   * (false for inline subagent transcripts, rate-limited/errored session states, or turns
   * immediately continued by auto-resume).
   */
  isWaitingForReply: boolean;
  /**
   * Optional precomputed check for whether the rendered turn ends with a non-error reply
   * (text or image) rather than an interrupted tool/thinking activity batch. When omitted,
   * inferred from the last message's blocks/content/images.
   */
  endsWithReply?: boolean;
}

function inferMessageEndsWithReply(msg: ChatMessage): boolean {
  if (msg.isError) return false;
  if (msg.blocks && msg.blocks.length > 0) {
    for (let i = msg.blocks.length - 1; i >= 0; i--) {
      const b = msg.blocks[i];
      if (b.type === 'text') {
        if (!b.text.trim()) continue;
        return true;
      }
      if (b.type === 'image') return true;
      // Trailing thinking or tool block means the turn did not finish with a reply.
      return false;
    }
  }
  return Boolean(msg.content?.trim() || (msg.images && msg.images.length > 0));
}

/**
 * Returns the epoch-ms completion timestamp for a finished assistant turn that ended waiting for
 * the user's reply, or `null` when no timestamp should be shown.
 */
export function resolveTurnCompletedAt(
  msgs: readonly ChatMessage[],
  opts: TurnCompletedAtOptions
): number | null {
  if (opts.isRunningTurn || !opts.isWaitingForReply || msgs.length === 0) return null;

  const lastMsg = msgs[msgs.length - 1];
  if (!lastMsg || lastMsg.role !== 'assistant' || lastMsg.isError) return null;

  for (const m of msgs) {
    for (const t of m.tools || []) {
      if (t.status === 'running') return null;
    }
  }

  const endsWithReply =
    opts.endsWithReply !== undefined ? opts.endsWithReply : inferMessageEndsWithReply(lastMsg);
  if (!endsWithReply) return null;

  if (typeof lastMsg.completedAt === 'number' && Number.isFinite(lastMsg.completedAt) && lastMsg.completedAt > 0) {
    return lastMsg.completedAt;
  }
  if (typeof lastMsg.timestamp === 'number' && Number.isFinite(lastMsg.timestamp) && lastMsg.timestamp > 0) {
    const dur =
      typeof lastMsg.durationMs === 'number' && Number.isFinite(lastMsg.durationMs) && lastMsg.durationMs > 0
        ? lastMsg.durationMs
        : 0;
    return lastMsg.timestamp + dur;
  }
  return null;
}

/**
 * Compact wall-clock label for a finished turn:
 * - Today: local time (e.g. "1:14 PM" or "13:14")
 * - Same year, other day: "Dec 14, 1:14 PM"
 * - Earlier year: "Dec 14, 2025, 1:14 PM"
 */
export function formatTurnTimestamp(at: number, now = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return '';
  const when = new Date(at);
  const ref = new Date(now);
  const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const sameYear = when.getFullYear() === ref.getFullYear();
  const sameDay = sameYear && when.getMonth() === ref.getMonth() && when.getDate() === ref.getDate();
  if (sameDay) return time;
  const date = when.toLocaleDateString(
    [],
    sameYear
      ? { month: 'short', day: 'numeric' }
      : { month: 'short', day: 'numeric', year: 'numeric' }
  );
  return `${date}, ${time}`;
}

/** Full local date + time (including seconds) for hover tooltips. */
export function formatTurnTimestampFull(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return '';
  return new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' });
}
