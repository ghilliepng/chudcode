/**
 * Budgeted, cached in-thread search index for long conversations
 * (adapted from T3 Code PR #69072, MIT License).
 *
 * Keeps normalized searchable message entries in memory up to a byte budget while retaining
 * lightweight source references for overflow messages — never discarding the entire cache when a
 * conversation exceeds the budget, and never truncating message text. Overflow messages are
 * normalized on demand and returned in exact timeline order.
 *
 * Also supports incremental query refinement: when a new query extends the previous query on the
 * same snapshot revision, only messages that matched the previous query are scanned.
 */
import type { ChatMessage } from '../../shared/types';

export const DEFAULT_SEARCH_CACHE_MAX_BYTES = 2_097_152; // 2 MiB
export const DEFAULT_SEARCH_CACHE_MAX_ROWS = 8_192;
const DEFAULT_MAX_CACHED_SESSIONS = 8;

export interface ThreadSearchMessageMatch {
  readonly messageId: string;
  readonly messageIndex: number;
  readonly count: number;
  /** Zero-based global occurrence index of the first match inside this message. */
  readonly firstGlobalIndex: number;
}

export interface ThreadSearchResult {
  readonly query: string;
  readonly totalMatches: number;
  readonly messageMatches: ReadonlyArray<ThreadSearchMessageMatch>;
  readonly matchingMessageIds: ReadonlySet<string>;
}

export interface ThreadSearchStats {
  cachedRows: number;
  overflowRows: number;
  cachedBytes: number;
  lastScanCachedHits: number;
  lastScanOverflowLoads: number;
  lastScanRefinedFromPrev: boolean;
}

export interface ThreadSearchIndexOptions {
  maxBytes?: number;
  maxRows?: number;
  maxSessions?: number;
}

interface CachedRow {
  readonly kind: 'cached';
  readonly messageIndex: number;
  readonly messageId: string;
  readonly revision: string;
  readonly messageRef: ChatMessage;
  readonly sourceBytes: number;
  readonly segments: readonly string[];
}

interface OverflowRow {
  readonly kind: 'overflow';
  readonly messageIndex: number;
  readonly messageId: string;
  readonly revision: string;
}

type SearchRow = CachedRow | OverflowRow;

interface SessionSearchSnapshot {
  sessionId: string;
  snapshotVersion: number;
  messagesRef: readonly ChatMessage[];
  lastMsgRef: ChatMessage | undefined;
  lastMsgRev: string;
  rows: SearchRow[];
  cachedRows: number;
  overflowRows: number;
  cachedBytes: number;
  lastQueryLower: string;
  lastMatchingIndices: number[];
  /** Bounded per-snapshot query history for instant repeat / backspace queries. */
  recentQueries: Map<string, { result: ThreadSearchResult; matchingIndices: number[] }>;
}

/** Lightweight fingerprint capturing content/thinking/blocks/tools changes without hashing full text. */
function messageRevision(msg: ChatMessage): string {
  const cLen = msg.content ? msg.content.length : 0;
  const tLen = msg.thinking ? msg.thinking.length : 0;
  const bLen = msg.blocks ? msg.blocks.length : 0;
  const lastBlock = bLen > 0 ? msg.blocks![bLen - 1] : undefined;
  const lastBlockLen =
    lastBlock && (lastBlock.type === 'text' || lastBlock.type === 'thinking')
      ? lastBlock.text.length
      : 0;
  const toolsLen = msg.tools ? msg.tools.length : 0;
  const lastTool = toolsLen > 0 ? msg.tools![toolsLen - 1] : undefined;
  const lastToolLen = lastTool?.summary ? lastTool.summary.length : 0;
  return `${cLen}:${tLen}:${bLen}:${lastBlockLen}:${toolsLen}:${lastToolLen}:${msg.completedAt ?? 0}`;
}

/** One searchable piece of a message, in the text as written. */
export interface SearchPart {
  readonly kind: 'text' | 'thinking' | 'tool';
  readonly text: string;
  /** Set when the piece is a tool row's summary. */
  readonly toolId?: string;
}

/** Every searchable piece of a message in timeline order (full text, never truncated). */
export function extractSearchParts(msg: ChatMessage): readonly SearchPart[] {
  const parts: SearchPart[] = [];
  const addTool = (t: { id: string; summary?: string }) => {
    if (t.summary) parts.push({ kind: 'tool', text: t.summary, toolId: t.id });
  };

  if (msg.blocks && msg.blocks.length > 0) {
    const toolById = new Map((msg.tools || []).map((t) => [t.id, t]));
    const seenTools = new Set<string>();
    let hasTextBlock = false;
    for (const b of msg.blocks) {
      if (b.type === 'text' && b.text) {
        hasTextBlock = true;
        parts.push({ kind: 'text', text: b.text });
      } else if (b.type === 'thinking' && b.text) {
        parts.push({ kind: 'thinking', text: b.text });
      } else if (b.type === 'tool') {
        seenTools.add(b.toolId);
        const tool = toolById.get(b.toolId);
        if (tool) addTool(tool);
      }
    }
    if (!hasTextBlock && msg.content) parts.push({ kind: 'text', text: msg.content });
    for (const t of msg.tools || []) if (!seenTools.has(t.id)) addTool(t);
  } else {
    if (msg.thinking) parts.push({ kind: 'thinking', text: msg.thinking });
    for (const t of msg.tools || []) addTool(t);
    if (msg.content) parts.push({ kind: 'text', text: msg.content });
  }

  return parts;
}

/** The searchable pieces lowercased once for case-insensitive matching. */
export function extractSearchSegments(msg: ChatMessage): readonly string[] {
  return extractSearchParts(msg).map((p) => p.text.toLowerCase());
}

/** Where one occurrence sits: its piece of the message, and which match inside that piece. */
export interface SearchOccurrenceLocation extends SearchPart {
  readonly indexInPart: number;
}

export function locateSearchOccurrence(
  msg: ChatMessage,
  query: string,
  occurrence: number
): SearchOccurrenceLocation | null {
  const needle = query.toLowerCase();
  let left = occurrence;
  for (const part of extractSearchParts(msg)) {
    const count = countSubstringMatches(part.text.toLowerCase(), needle);
    if (left < count) return { ...part, indexInPart: left };
    left -= count;
  }
  return null;
}

/** Exact non-overlapping occurrence count of `needleLower` inside `haystackLower`. */
export function countSubstringMatches(haystackLower: string, needleLower: string): number {
  const nLen = needleLower.length;
  if (nLen === 0 || haystackLower.length < nLen) return 0;
  let count = 0;
  let pos = haystackLower.indexOf(needleLower);
  while (pos !== -1) {
    count++;
    pos = haystackLower.indexOf(needleLower, pos + nLen);
  }
  return count;
}

function countSegmentMatches(segments: readonly string[], queryLower: string): number {
  let count = 0;
  for (let i = 0; i < segments.length; i++) {
    count += countSubstringMatches(segments[i], queryLower);
  }
  return count;
}

function segmentsByteSize(segments: readonly string[]): number {
  let chars = 0;
  for (let i = 0; i < segments.length; i++) chars += segments[i].length;
  // UTF-16 JS strings take 2 bytes per code unit.
  return chars * 2;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

export interface ResolvedThreadOccurrence {
  readonly messageId: string;
  readonly messageIndex: number;
  readonly occurrenceInMessage: number;
  readonly globalIndex: number;
}

/** Resolves a zero-based global match index to its message and per-message occurrence in O(log M). */
export function resolveThreadOccurrence(
  result: ThreadSearchResult,
  globalIndex: number
): ResolvedThreadOccurrence | null {
  if (result.totalMatches <= 0 || result.messageMatches.length === 0) return null;
  const wrapped = ((globalIndex % result.totalMatches) + result.totalMatches) % result.totalMatches;
  let lo = 0;
  let hi = result.messageMatches.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const entry = result.messageMatches[mid];
    if (wrapped < entry.firstGlobalIndex) {
      hi = mid - 1;
    } else if (wrapped >= entry.firstGlobalIndex + entry.count) {
      lo = mid + 1;
    } else {
      return {
        messageId: entry.messageId,
        messageIndex: entry.messageIndex,
        occurrenceInMessage: wrapped - entry.firstGlobalIndex,
        globalIndex: wrapped,
      };
    }
  }
  return null;
}

export class ThreadSearchIndex {
  private readonly maxBytes: number;
  private readonly maxRows: number;
  private readonly maxSessions: number;
  private readonly sessions = new Map<string, SessionSearchSnapshot>();
  private lastStats: ThreadSearchStats = {
    cachedRows: 0,
    overflowRows: 0,
    cachedBytes: 0,
    lastScanCachedHits: 0,
    lastScanOverflowLoads: 0,
    lastScanRefinedFromPrev: false,
  };

  constructor(opts: ThreadSearchIndexOptions = {}) {
    this.maxBytes = Math.max(0, opts.maxBytes ?? DEFAULT_SEARCH_CACHE_MAX_BYTES);
    this.maxRows = Math.max(1, opts.maxRows ?? DEFAULT_SEARCH_CACHE_MAX_ROWS);
    this.maxSessions = Math.max(1, opts.maxSessions ?? DEFAULT_MAX_CACHED_SESSIONS);
  }

  getStats(): ThreadSearchStats {
    return { ...this.lastStats };
  }

  clear(sessionId?: string): void {
    if (sessionId === undefined) {
      this.sessions.clear();
    } else {
      this.sessions.delete(sessionId);
    }
  }

  private syncSnapshot(sessionId: string, messages: readonly ChatMessage[]): SessionSearchSnapshot {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      // Refresh LRU order.
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, existing);
    }

    // O(1) fast path: exact same array reference, length, and last message revision.
    const lastMsg = messages.length > 0 ? messages[messages.length - 1] : undefined;
    const lastRev = lastMsg ? messageRevision(lastMsg) : '';
    if (
      existing &&
      existing.messagesRef === messages &&
      existing.rows.length === messages.length &&
      existing.lastMsgRef === lastMsg &&
      existing.lastMsgRev === lastRev
    ) {
      return existing;
    }

    // Secondary fast path: new array reference with identical message objects/revisions.
    if (existing && existing.rows.length === messages.length) {
      let unchanged = true;
      for (let i = 0; i < messages.length; i++) {
        const row = existing.rows[i];
        const msg = messages[i];
        if (row.kind === 'cached' && row.messageRef === msg) continue;
        if (row.messageId !== msg.id || row.revision !== messageRevision(msg)) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) {
        existing.messagesRef = messages;
        existing.lastMsgRef = lastMsg;
        existing.lastMsgRev = lastRev;
        return existing;
      }
    }

    // Index previously cached rows by messageId+revision so unchanged messages are reused even
    // when new messages append or earlier ones are prepended.
    const prevCachedByKey = new Map<string, CachedRow>();
    if (existing) {
      for (const row of existing.rows) {
        if (row.kind === 'cached') {
          prevCachedByKey.set(`${row.messageId}\u0000${row.revision}`, row);
        }
      }
    }

    const rows: SearchRow[] = new Array(messages.length);
    let bytesLeft = this.maxBytes;
    let cachedRows = 0;
    let overflowRows = 0;
    let cachedBytes = 0;

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      const revision = messageRevision(msg);
      const key = `${msg.id}\u0000${revision}`;
      const reused = prevCachedByKey.get(key);

      if (reused) {
        if (cachedRows < this.maxRows && reused.sourceBytes <= bytesLeft) {
          bytesLeft -= reused.sourceBytes;
          cachedBytes += reused.sourceBytes;
          cachedRows++;
          rows[i] =
            reused.messageIndex === i && reused.messageRef === msg
              ? reused
              : {
                  kind: 'cached',
                  messageIndex: i,
                  messageId: msg.id,
                  revision,
                  messageRef: msg,
                  sourceBytes: reused.sourceBytes,
                  segments: reused.segments,
                };
          continue;
        }
        overflowRows++;
        rows[i] = { kind: 'overflow', messageIndex: i, messageId: msg.id, revision };
        continue;
      }

      // Estimate byte size before extracting segments so giant overflow messages don't even allocate
      // long-lived cached strings when they exceed the remaining budget.
      const approxBytes =
        ((msg.content?.length ?? 0) +
          (msg.thinking?.length ?? 0) +
          (msg.blocks
            ? msg.blocks.reduce(
                (s, b) => s + (b.type === 'text' || b.type === 'thinking' ? b.text.length : 0),
                0
              )
            : 0)) *
        2;

      if (cachedRows < this.maxRows && approxBytes <= bytesLeft) {
        const segments = extractSearchSegments(msg);
        const exactBytes = segmentsByteSize(segments);
        if (exactBytes <= bytesLeft) {
          bytesLeft -= exactBytes;
          cachedBytes += exactBytes;
          cachedRows++;
          rows[i] = {
            kind: 'cached',
            messageIndex: i,
            messageId: msg.id,
            revision,
            messageRef: msg,
            sourceBytes: exactBytes,
            segments,
          };
          continue;
        }
      }

      overflowRows++;
      rows[i] = { kind: 'overflow', messageIndex: i, messageId: msg.id, revision };
    }

    const nextSnapshot: SessionSearchSnapshot = {
      sessionId,
      snapshotVersion: (existing?.snapshotVersion ?? 0) + 1,
      messagesRef: messages,
      lastMsgRef: lastMsg,
      lastMsgRev: lastRev,
      rows,
      cachedRows,
      overflowRows,
      cachedBytes,
      lastQueryLower: '',
      lastMatchingIndices: [],
      recentQueries: new Map(),
    };
    this.sessions.set(sessionId, nextSnapshot);
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    return nextSnapshot;
  }

  /**
   * Searches `messages` for `query` (case-insensitive) in exact timeline order.
   * Never truncates message text; overflow rows are normalized on demand.
   */
  search(
    sessionId: string,
    messages: readonly ChatMessage[],
    query: string,
    onOverflowLoad?: (messageId: string) => void
  ): ThreadSearchResult {
    const trimmedQuery = query;
    if (!trimmedQuery) {
      return {
        query: trimmedQuery,
        totalMatches: 0,
        messageMatches: [],
        matchingMessageIds: EMPTY_SET,
      };
    }

    const snapshot = this.syncSnapshot(sessionId, messages);
    const queryLower = trimmedQuery.toLowerCase();

    // Instant exact-query hit on the same snapshot (e.g. backspacing or toggling back to a prior query),
    // bypassed only when the caller attaches an explicit overflow-load observer.
    if (!onOverflowLoad) {
      const exactHit = snapshot.recentQueries.get(queryLower);
      if (exactHit) {
        snapshot.lastQueryLower = queryLower;
        snapshot.lastMatchingIndices = exactHit.matchingIndices;
        this.lastStats = {
          cachedRows: snapshot.cachedRows,
          overflowRows: snapshot.overflowRows,
          cachedBytes: snapshot.cachedBytes,
          lastScanCachedHits: exactHit.matchingIndices.length,
          lastScanOverflowLoads: 0,
          lastScanRefinedFromPrev: true,
        };
        return exactHit.result.query === trimmedQuery
          ? exactHit.result
          : { ...exactHit.result, query: trimmedQuery };
      }
    }

    // Incremental query refinement: find the longest cached query that is a substring of `queryLower`
    // (or the immediately previous query), since any message with 0 matches for a shorter substring
    // cannot match a longer query extending it.
    let candidateIndices: number[] | null = null;
    if (snapshot.lastQueryLower.length > 0 && queryLower.includes(snapshot.lastQueryLower)) {
      candidateIndices = snapshot.lastMatchingIndices;
    }
    for (const [prevQ, prevEntry] of snapshot.recentQueries) {
      if (
        prevQ.length > 0 &&
        queryLower.includes(prevQ) &&
        (candidateIndices === null || prevEntry.matchingIndices.length < candidateIndices.length)
      ) {
        candidateIndices = prevEntry.matchingIndices;
      }
    }
    const canRefine = candidateIndices !== null;

    let cachedHits = 0;
    let overflowLoads = 0;
    let totalMatches = 0;
    const messageMatches: ThreadSearchMessageMatch[] = [];
    const matchingMessageIds = new Set<string>();
    const nextMatchingIndices: number[] = [];

    const scanRow = (rowIndex: number) => {
      const row = snapshot.rows[rowIndex];
      let count = 0;
      if (row.kind === 'cached') {
        cachedHits++;
        count = countSegmentMatches(row.segments, queryLower);
      } else {
        overflowLoads++;
        onOverflowLoad?.(row.messageId);
        const msg = messages[row.messageIndex];
        if (msg) {
          const segments = extractSearchSegments(msg);
          count = countSegmentMatches(segments, queryLower);
        }
      }
      if (count > 0) {
        messageMatches.push({
          messageId: row.messageId,
          messageIndex: row.messageIndex,
          count,
          firstGlobalIndex: totalMatches,
        });
        matchingMessageIds.add(row.messageId);
        nextMatchingIndices.push(rowIndex);
        totalMatches += count;
      }
    };

    if (candidateIndices !== null) {
      for (let i = 0; i < candidateIndices.length; i++) {
        scanRow(candidateIndices[i]);
      }
    } else {
      for (let i = 0; i < snapshot.rows.length; i++) {
        scanRow(i);
      }
    }

    snapshot.lastQueryLower = queryLower;
    snapshot.lastMatchingIndices = nextMatchingIndices;

    const result: ThreadSearchResult = {
      query: trimmedQuery,
      totalMatches,
      messageMatches,
      matchingMessageIds,
    };

    snapshot.recentQueries.delete(queryLower);
    snapshot.recentQueries.set(queryLower, { result, matchingIndices: nextMatchingIndices });
    if (snapshot.recentQueries.size > 32) {
      const oldest = snapshot.recentQueries.keys().next().value;
      if (oldest !== undefined) snapshot.recentQueries.delete(oldest);
    }

    this.lastStats = {
      cachedRows: snapshot.cachedRows,
      overflowRows: snapshot.overflowRows,
      cachedBytes: snapshot.cachedBytes,
      lastScanCachedHits: cachedHits,
      lastScanOverflowLoads: overflowLoads,
      lastScanRefinedFromPrev: canRefine,
    };

    return result;
  }
}

export function createThreadSearchIndex(opts?: ThreadSearchIndexOptions): ThreadSearchIndex {
  return new ThreadSearchIndex(opts);
}
