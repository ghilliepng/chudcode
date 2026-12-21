import type { Session } from './types';

/**
 * A marker that changes only when a turn completes: the last finished assistant message's id and
 * completedAt. Used instead of `messages.length` / status so a `/context` breakdown is refreshed once
 * per finished turn, not on every send, streamed frame or status flip. An unloaded session (no messages
 * in memory yet) falls back to its stored message count.
 */
export function contextTurnMarkerOf(
  session: Pick<Session, 'messages' | 'messageCount'> | null | undefined
): string {
  if (!session) return '';
  const msgs = session.messages;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role === 'assistant' && m.completedAt) return `${m.id}:${m.completedAt}`;
  }
  return msgs.length ? '' : `n${session.messageCount || 0}`;
}
