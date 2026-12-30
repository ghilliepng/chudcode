// Structural sharing for sessions arriving over IPC / the phone socket.
//
// Every `session-updated` event carries a brand-new copy of the whole session (hundreds of messages),
// even when only the last message changed. Reusing the previous objects wherever the content is equal
// lets React.memo / useMemo further down skip all the unchanged messages and turns.
import type { ChatMessage, Session } from '../../shared/types';

/** Plain-data deep equality (JSON-like values: objects, arrays, primitives). */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    // NaN === NaN for our purposes
    return typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b);
  }
  const aIsArr = Array.isArray(a);
  if (aIsArr !== Array.isArray(b)) return false;
  if (aIsArr) {
    const aa = a as unknown[];
    const bb = b as unknown[];
    if (aa.length !== bb.length) return false;
    for (let i = 0; i < aa.length; i++) if (!deepEqual(aa[i], bb[i])) return false;
    return true;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ka = Object.keys(ao);
  if (ka.length !== Object.keys(bo).length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
    if (!deepEqual(ao[k], bo[k])) return false;
  }
  return true;
}

/**
 * `next.messages`, but with every message that is deep-equal to one in `prevMessages` (same id)
 * replaced by the previous object. Returns `prevMessages` itself when nothing changed at all.
 */
export function shareMessages(prevMessages: ChatMessage[], nextMessages: ChatMessage[]): ChatMessage[] {
  if (prevMessages === nextMessages) return prevMessages;
  if (!Array.isArray(prevMessages) || !Array.isArray(nextMessages)) return nextMessages;
  if (prevMessages.length === 0) return nextMessages.length === 0 ? prevMessages : nextMessages;
  let same = prevMessages.length === nextMessages.length;
  let byId: Map<string, ChatMessage> | null = null;
  const out: ChatMessage[] = new Array(nextMessages.length);
  for (let i = 0; i < nextMessages.length; i++) {
    const m = nextMessages[i];
    let p: ChatMessage | undefined = prevMessages[i];
    if (!p || !m || p.id !== m.id) {
      if (!byId) {
        byId = new Map();
        for (const pm of prevMessages) if (pm && !byId.has(pm.id)) byId.set(pm.id, pm);
      }
      p = m ? byId.get(m.id) : undefined;
    }
    if (p && (p === m || deepEqual(p, m))) {
      out[i] = p;
      if (prevMessages[i] !== p) same = false;
    } else {
      out[i] = m;
      same = false;
    }
  }
  return same ? prevMessages : out;
}

/**
 * The session to store for an incoming update: `prev` itself when nothing changed, otherwise `next`
 * with unchanged messages (and the whole messages array, when possible) taken from `prev`.
 */
export function shareSession(prev: Session | undefined | null, next: Session): Session {
  const isStaleSummary = next.messagesStale === true;
  const cleanNext = isStaleSummary
    ? (() => {
        const copy = { ...next };
        delete copy.messagesStale;
        return copy;
      })()
    : next;
  if (!prev || prev === next || prev.id !== cleanNext.id) return cleanNext;
  // Never downgrade a fully-loaded session with an out-of-order partial Phase-1 tail slice.
  if (cleanNext.messagesPartial && prev.messagesLoaded !== false && !prev.messagesPartial) {
    return prev;
  }
  // A metadata-only summary (rename / collapse / config change on an unloaded session in main)
  // preserves already-loaded messages in the renderer, UNLESS main flagged `messagesStale` because
  // it stripped live transcript updates from an unwatched background session (so reopening reloads).
  const effectiveNext =
    cleanNext.messagesLoaded === false && prev.messagesLoaded !== false && !isStaleSummary
      ? {
          ...cleanNext,
          messages: prev.messages,
          messagesLoaded: prev.messagesLoaded,
          ...(prev.messagesPartial ? { messagesPartial: true } : {}),
        }
      : cleanNext;
  const messages = shareMessages(prev.messages, effectiveNext.messages);
  if (messages === prev.messages) {
    const pk = Object.keys(prev);
    const nk = Object.keys(effectiveNext);
    if (pk.length === nk.length) {
      let equal = true;
      const prevRec = prev as unknown as Record<string, unknown>;
      const nextRec = effectiveNext as unknown as Record<string, unknown>;
      for (const k of nk) {
        if (k === 'messages') continue;
        if (!Object.prototype.hasOwnProperty.call(prevRec, k) || !deepEqual(prevRec[k], nextRec[k])) {
          equal = false;
          break;
        }
      }
      if (equal) return prev;
    }
  }
  return messages === effectiveNext.messages ? effectiveNext : { ...effectiveNext, messages };
}

/** `prev` when it has exactly the same elements as `next` (by identity), else `next`. */
export function reuseArray<T>(prev: readonly T[] | undefined | null, next: T[]): T[] {
  if (!prev || prev.length !== next.length) return next;
  for (let i = 0; i < next.length; i++) if (prev[i] !== next[i]) return next;
  return prev as T[];
}

/** Replace (or prepend, when new) a session in a list. Returns `list` unchanged when `session` is already there. */
export function upsertSession(list: Session[], session: Session): Session[] {
  let found = false;
  let changed = false;
  const out = list.map((s) => {
    if (s.id !== session.id) return s;
    found = true;
    if (s === session) return s;
    changed = true;
    return session;
  });
  if (!found) return [session, ...list];
  return changed ? out : list;
}
