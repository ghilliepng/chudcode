import type { Session, StreamEventPayload } from '../shared/types';
import { estimateSessionStreamSize } from './streamingText';

/** Payload byte thresholds for adaptive coalescing intervals on long streaming sessions. */
const LARGE_PAYLOAD_BYTES = 512 * 1024;
const HUGE_PAYLOAD_BYTES = 2 * 1024 * 1024;

/**
 * How long a session's 'session-updated' may wait before it is sent. Each update carries the whole
 * session, so big sessions (many messages/tool calls OR several MB of streamed text) refresh less
 * often. Both item count and JSON UTF-8 byte size are tracked incrementally in O(delta).
 */
export function sessionUpdateIntervalMs(session: Session | undefined): number {
  const messages = session?.messages;
  if (!messages || messages.length === 0) return 50;
  const { itemCount, payloadBytes } = estimateSessionStreamSize(session);
  if (itemCount > 1500 || payloadBytes > HUGE_PAYLOAD_BYTES) return 300;
  if (itemCount > 600 || payloadBytes > LARGE_PAYLOAD_BYTES) return 150;
  return 50;
}

/** The session an event is about, if any (used to keep a session's own events in order). */
export function eventSessionId(event: StreamEventPayload): string | undefined {
  return event.sessionId || event.session?.id || event.confirmation?.sessionId || undefined;
}

/**
 * 'session-updated' carries the FULL session (every message) and is emitted on every streamed
 * token. Sending each one over IPC makes the renderer re-clone and re-render the whole chat per
 * token, which with several parallel subagents can starve/crash the app. Coalesce them per session
 * to at most one message per window (latest state wins); each session has its own timer and window.
 * An event that names a session (e.g. 'run-finished') first sends that session's pending update, so
 * its final text arrives before it; other sessions keep waiting, and events without a session flush
 * nothing.
 */
/** While the window is minimised or hidden nobody sees the stream, so updates go out this rarely. */
export const HIDDEN_FLUSH_MS = 1500;

/** Background sessions not currently visible in any pane only push lightweight sidebar summaries at this cadence. */
export const UNWATCHED_SUMMARY_FLUSH_MS = 500;

/**
 * True when `session` is currently open in the renderer (primary chat, split pane, lineage panel,
 * or embedded Roadmap PM chat) OR is a descendant subagent of any open session.
 */
export function isSessionWatched(
  session: Session | undefined,
  watchedRoots: ReadonlySet<string>,
  lookupSession: (id: string) => Session | undefined
): boolean {
  if (!session || watchedRoots.size === 0) return false;
  if (watchedRoots.has(session.id)) return true;
  let parentId = session.parentId;
  const visited = new Set<string>([session.id]);
  while (parentId && !visited.has(parentId)) {
    if (watchedRoots.has(parentId)) return true;
    visited.add(parentId);
    parentId = lookupSession(parentId)?.parentId;
  }
  return false;
}

/**
 * Filters a `stream:event` right before crossing IPC to the desktop renderer:
 * watched sessions (and their subagents) receive full transcripts live, while unwatched background
 * sessions receive lightweight summaries (`messages: []`, `messagesLoaded: false`, `messagesStale: true`)
 * so active background workers cannot stall scrolling with multi-MB IPC clones and deepEqual walks.
 */
export function prepareRendererSessionEvent(
  event: StreamEventPayload,
  opts: {
    watchedInitialized: boolean;
    watchedRoots: ReadonlySet<string>;
    lookupSession: (id: string) => Session | undefined;
    toSummary: (s: Session) => Session;
  }
): StreamEventPayload {
  if (event.type !== 'session-updated' || !event.session) return event;
  if (!opts.watchedInitialized) return event;
  if (isSessionWatched(event.session, opts.watchedRoots, opts.lookupSession)) return event;
  // Already a metadata-only summary (e.g. rename/triage on an unloaded session): pass through without messagesStale.
  if (event.session.messagesLoaded === false) return event;
  const summary = opts.toSummary(event.session);
  if (summary.messagesLoaded === false) {
    return { ...event, session: { ...summary, messagesStale: true } };
  }
  return { ...event, session: summary };
}

export function createSessionCoalescer(
  send: (event: StreamEventPayload) => void,
  flushMs: number | ((event: StreamEventPayload) => number) = 50,
  hiddenFlushMs = HIDDEN_FLUSH_MS
) {
  let throttled = false;
  const pending = new Map<string, { event: StreamEventPayload; timer: NodeJS.Timeout }>();

  function flushSession(id: string): void {
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(id);
    send(entry.event);
  }

  function flush(): void {
    for (const id of [...pending.keys()]) flushSession(id);
  }

  function flushMatching(predicate: (event: StreamEventPayload) => boolean): void {
    for (const [id, entry] of [...pending.entries()]) {
      if (predicate(entry.event)) flushSession(id);
    }
  }

  function push(event: StreamEventPayload): void {
    if (event.type === 'session-updated' && event.session) {
      const id = event.session.id;
      const entry = pending.get(id);
      if (entry) {
        entry.event = event;
        return;
      }
      const base = typeof flushMs === 'function' ? flushMs(event) : flushMs;
      const delay = throttled ? Math.max(base, hiddenFlushMs) : base;
      pending.set(id, { event, timer: setTimeout(() => flushSession(id), delay) });
      return;
    }
    const id = eventSessionId(event);
    if (id) flushSession(id);
    send(event);
  }

  /**
   * Slow the stream down while the window is hidden or minimised; turning it off (window shown, restored
   * or focused) sends everything that is waiting at once, so the renderer is current when it appears.
   */
  function setThrottled(on: boolean): void {
    if (throttled === on) return;
    throttled = on;
    if (!on) flush();
  }

  return { push, flush, flushSession, flushMatching, setThrottled, isThrottled: () => throttled, pendingCount: () => pending.size };
}
