/**
 * Incremental UTF-8 / JSON-encoded byte sizing and verified-prefix reuse for streaming text
 * (adapted from T3 Code PR #68853, MIT License).
 *
 * Avoids O(N^2) full-string re-scans and JSON re-serialization on every streamed token delta while
 * preserving exact UTF-8 byte lengths (including split/lone UTF-16 surrogates, JSON escape
 * accounting, rewrites, and truncations) without ever truncating text.
 */
import type { ChatMessage, Session } from '../shared/types';

/** Characters that JSON.stringify escapes or that require UTF-16 surrogate inspection. */
const NEEDS_JSON_SCAN_RE = /[\x00-\x1f"\\\ud800-\udfff]/;

/**
 * Exact UTF-8 byte length of `JSON.stringify(value)` (including the two surrounding quotes),
 * computed in O(N) without allocating the serialized string.
 */
export function jsonStringBytes(value: string): number {
  if (!NEEDS_JSON_SCAN_RE.test(value)) {
    return 2 + Buffer.byteLength(value, 'utf8');
  }
  let bytes = 2;
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x80) {
      if (
        c === 0x22 || // "
        c === 0x5c || // \
        c === 0x08 || // \b
        c === 0x09 || // \t
        c === 0x0a || // \n
        c === 0x0c || // \f
        c === 0x0d    // \r
      ) {
        bytes += 2;
      } else if (c < 0x20) {
        bytes += 6; // \u00XX
      } else {
        bytes += 1;
      }
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      // High surrogate: valid pair -> 4 UTF-8 bytes; lone surrogate -> \udXXX (6 bytes).
      const next = i + 1 < len ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 6;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      // Lone low surrogate -> \udXXX (6 bytes).
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Whether `text` extends `prefix` without modifying earlier characters. */
export function extendsPrefix(text: string, prefix: string): boolean {
  if (prefix.length === 0) return true;
  if (text.length < prefix.length) return false;
  return text === prefix || text.startsWith(prefix);
}

/**
 * Identifies one append-only text sequence. Every payload holding the same source holds a verified
 * prefix of that sequence, so the longer payload extends the shorter in O(1) without re-comparing.
 * A rewrite or truncation starts a fresh source.
 */
export interface StreamingTextSource {
  sizedLength: number;
  sizedBytes: number;
}

/**
 * Measures the exact JSON-encoded UTF-8 byte length of `text` by measuring only the characters
 * appended since `source.sizedLength`. Handles UTF-16 surrogate pairs split across two deltas.
 */
export function appendedJsonStringBytes(source: StreamingTextSource, text: string): number {
  const start = source.sizedLength;
  if (text.length < start) return jsonStringBytes(text);
  if (text.length > start) {
    const before = start === 0 ? 0 : text.charCodeAt(start - 1);
    const after = text.charCodeAt(start);
    // Sized apart, each half of a surrogate pair counts as \udXXX (6 bytes each = 12);
    // joined as one code point they encode to 4 UTF-8 bytes (delta = -8).
    const splitPair =
      before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
    source.sizedBytes += jsonStringBytes(text.slice(start)) - 2 - (splitPair ? 8 : 0);
    source.sizedLength = text.length;
  }
  return source.sizedBytes;
}

export interface StreamingTextSnapshot {
  readonly jsonBytes: number;
  readonly utf8Bytes: number;
  readonly appended: boolean;
  readonly deltaStart: number;
  readonly sourceId: number;
}

/**
 * Tracks a single streaming text value incrementally, updating exact JSON UTF-8 and raw UTF-8 byte
 * counts in O(delta) on append while safely resetting on rewrites or truncations.
 */
export class StreamingTextTracker {
  private text = '';
  private source: StreamingTextSource = { sizedLength: 0, sizedBytes: 2 };
  private rawUtf8Bytes = 0;
  private sourceId = 1;
  /** Tracked separately so `append()` never reads `this.text.charCodeAt()` and flattens V8 ConsStrings. */
  private lastCharCode = 0;

  get currentText(): string {
    return this.text;
  }

  get jsonBytes(): number {
    return this.source.sizedBytes;
  }

  get utf8Bytes(): number {
    return this.rawUtf8Bytes;
  }

  get currentSourceId(): number {
    return this.sourceId;
  }

  /** Appends `delta` in strict O(delta) without scanning or flattening the existing prefix. */
  append(delta: string): StreamingTextSnapshot {
    if (!delta) {
      return {
        jsonBytes: this.source.sizedBytes,
        utf8Bytes: this.rawUtf8Bytes,
        appended: true,
        deltaStart: this.text.length,
        sourceId: this.sourceId,
      };
    }
    const start = this.text.length;
    const before = this.lastCharCode;
    const after = delta.charCodeAt(0);
    const splitPair =
      before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;

    this.text += delta;
    this.lastCharCode = delta.charCodeAt(delta.length - 1);
    this.source.sizedBytes += jsonStringBytes(delta) - 2 - (splitPair ? 8 : 0);
    this.source.sizedLength = this.text.length;
    // In Buffer.byteLength, each lone surrogate becomes U+FFFD (3 bytes -> 6 total) vs 4 for a pair (-2).
    this.rawUtf8Bytes += Buffer.byteLength(delta, 'utf8') - (splitPair ? 2 : 0);

    return {
      jsonBytes: this.source.sizedBytes,
      utf8Bytes: this.rawUtf8Bytes,
      appended: true,
      deltaStart: start,
      sourceId: this.sourceId,
    };
  }

  /**
   * Updates from a full string snapshot. When `trustedAppend` is true and `nextText.length >= prev.length`,
   * skips prefix comparison for strict O(delta); otherwise verifies prefix continuity and safely
   * re-measures on rewrites/truncations.
   */
  update(nextText: string, opts?: { trustedAppend?: boolean }): StreamingTextSnapshot {
    if (nextText === this.text) {
      return {
        jsonBytes: this.source.sizedBytes,
        utf8Bytes: this.rawUtf8Bytes,
        appended: true,
        deltaStart: this.text.length,
        sourceId: this.sourceId,
      };
    }
    const prevLen = this.text.length;
    const isAppend =
      nextText.length >= prevLen &&
      (prevLen === 0 || (opts?.trustedAppend ? true : nextText.startsWith(this.text)));

    if (isAppend) {
      const delta = nextText.slice(prevLen);
      const before = this.lastCharCode;
      const after = delta.length > 0 ? delta.charCodeAt(0) : 0;
      const splitPair =
        delta.length > 0 &&
        before >= 0xd800 &&
        before <= 0xdbff &&
        after >= 0xdc00 &&
        after <= 0xdfff;

      this.text = nextText;
      if (delta.length > 0) {
        this.lastCharCode = delta.charCodeAt(delta.length - 1);
        this.source.sizedBytes += jsonStringBytes(delta) - 2 - (splitPair ? 8 : 0);
        this.source.sizedLength = nextText.length;
        this.rawUtf8Bytes += Buffer.byteLength(delta, 'utf8') - (splitPair ? 2 : 0);
      }
      return {
        jsonBytes: this.source.sizedBytes,
        utf8Bytes: this.rawUtf8Bytes,
        appended: true,
        deltaStart: prevLen,
        sourceId: this.sourceId,
      };
    }

    // Rewrite or truncation: allocate a fresh source and measure from scratch.
    this.sourceId++;
    this.text = nextText;
    this.lastCharCode = nextText.length > 0 ? nextText.charCodeAt(nextText.length - 1) : 0;
    const jsonBytes = jsonStringBytes(nextText);
    this.source = { sizedLength: nextText.length, sizedBytes: jsonBytes };
    this.rawUtf8Bytes = Buffer.byteLength(nextText, 'utf8');
    return {
      jsonBytes,
      utf8Bytes: this.rawUtf8Bytes,
      appended: false,
      deltaStart: 0,
      sourceId: this.sourceId,
    };
  }

  reset(): void {
    this.text = '';
    this.lastCharCode = 0;
    this.source = { sizedLength: 0, sizedBytes: 2 };
    this.rawUtf8Bytes = 0;
    this.sourceId++;
  }
}

/**
 * Convenience helper: computes the next exact JSON UTF-8 byte count given the previous state and
 * next string, reusing the verified prefix when `nextText` appends to `prevText`.
 */
export function incrementalJsonUtf8Bytes(
  prevText: string,
  prevJsonBytes: number,
  nextText: string
): number {
  if (nextText === prevText) return prevJsonBytes;
  if (prevText.length === 0) return jsonStringBytes(nextText);
  if (nextText.length >= prevText.length && nextText.startsWith(prevText)) {
    const start = prevText.length;
    if (nextText.length === start) return prevJsonBytes;
    const before = prevText.charCodeAt(start - 1);
    const after = nextText.charCodeAt(start);
    const splitPair =
      before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
    return prevJsonBytes + jsonStringBytes(nextText.slice(start)) - 2 - (splitPair ? 8 : 0);
  }
  return jsonStringBytes(nextText);
}

// ---- WeakMap-based payload linking & exact serialized-JSON estimation (PR #68853) ----

interface TextLink {
  readonly text: string;
  previous: TextLink | undefined;
  source: StreamingTextSource | undefined;
}

const payloadLinks = new WeakMap<object, TextLink>();
const cachedObjectSizes = new WeakMap<object, number>();

/** Resolves (and caches) a payload's shared StreamingTextSource the first time a consumer asks. */
export function streamingTextSource(payload: object): StreamingTextSource | undefined {
  const link = payloadLinks.get(payload);
  if (link === undefined) return undefined;
  if (link.source === undefined) {
    const { previous } = link;
    link.source =
      previous !== undefined && extendsPrefix(link.text, previous.text)
        ? (previous.source ??= { sizedLength: 0, sizedBytes: 2 })
        : { sizedLength: 0, sizedBytes: 2 };
    link.previous = undefined;
  }
  return link.source;
}

/** O(1) prefix check when two payloads share a verified StreamingTextSource. */
export function extendsLinkedText(
  nextPayload: object,
  nextText: string,
  previousPayload: object,
  previousText: string
): boolean {
  const source = streamingTextSource(nextPayload);
  return source !== undefined && source === streamingTextSource(previousPayload)
    ? nextText.length >= previousText.length
    : extendsPrefix(nextText, previousText);
}

const MAX_GROWING_TEXTS = 64;

/**
 * Links sequential immutable payloads carrying a growing text field (keyed by logical stream id)
 * so downstream consumers can verify prefix continuity once and size appended bytes in O(delta).
 */
export function makeStreamingTextLinker() {
  const latest = new Map<string, TextLink>();
  return (key: string, payload: object, text: string, growing: boolean) => {
    const previous = latest.get(key);
    latest.delete(key);
    if (previous === undefined && !growing) return;
    if (previous !== undefined) previous.previous = undefined;
    const link: TextLink = { text, previous, source: undefined };
    payloadLinks.set(payload, link);
    if (!growing) return;
    latest.set(key, link);
    if (latest.size > MAX_GROWING_TEXTS) {
      const oldest = latest.keys().next().value;
      if (oldest !== undefined) latest.delete(oldest);
    }
  };
}

const MAX_ESTIMATE_DEPTH = 32;
const STREAMED_STRING_KEYS = new Set(['text', 'markdown', 'content', 'thinking']);

/**
 * Estimates exact UTF-8 byte length of `JSON.stringify(value)`, using incremental sizing for linked
 * streaming text payloads and caching immutable nested objects.
 */
export function estimateJsonBytes(value: unknown, depth = 0, cacheNested = false): number {
  if (value === null) return 4;
  switch (typeof value) {
    case 'string':
      return jsonStringBytes(value);
    case 'number':
      return Number.isFinite(value) ? String(value).length : 4;
    case 'boolean':
      return value ? 4 : 5;
    case 'undefined':
    case 'function':
    case 'symbol':
      return 0;
    case 'object': {
      if (depth > MAX_ESTIMATE_DEPTH) {
        try {
          return Buffer.byteLength(JSON.stringify(value) || 'null', 'utf8');
        } catch {
          return 0;
        }
      }
      const obj = value as object;
      const shouldCache = cacheNested && depth > 0 && depth <= 2 && !payloadLinks.has(obj);
      if (shouldCache) {
        const hit = cachedObjectSizes.get(obj);
        if (hit !== undefined) return hit;
      }
      if (Array.isArray(obj)) {
        let total = 2; // []
        for (let i = 0; i < obj.length; i++) {
          if (i > 0) total += 1;
          const el = obj[i];
          const elBytes =
            el === undefined || typeof el === 'function' || typeof el === 'symbol'
              ? 4 // null in JSON arrays
              : estimateJsonBytes(el, depth + 1, cacheNested);
          total += elBytes;
        }
        if (shouldCache) cachedObjectSizes.set(obj, total);
        return total;
      }
      let total = 2; // {}
      let first = true;
      const rec = obj as Record<string, unknown>;
      for (const key of Object.keys(rec)) {
        const entry = rec[key];
        if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
          continue;
        }
        if (!first) total += 1;
        first = false;
        const source =
          typeof entry === 'string' && STREAMED_STRING_KEYS.has(key)
            ? streamingTextSource(obj)
            : undefined;
        total +=
          jsonStringBytes(key) +
          1 +
          (source === undefined
            ? estimateJsonBytes(entry, depth + 1, cacheNested)
            : appendedJsonStringBytes(source, entry as string));
      }
      if (shouldCache) cachedObjectSizes.set(obj, total);
      return total;
    }
    default:
      return 0;
  }
}

// ---- Session-level incremental byte tracker for Chud Code's sessionCoalescer ----

interface MessageSizeMemo {
  contentText: string;
  contentBytes: number;
  thinkingText: string;
  thinkingBytes: number;
  blocksCount: number;
  lastBlockText: string;
  blocksBytes: number;
  toolsCount: number;
  toolsBytes: number;
  totalBytes: number;
}

const messageSizeCache = new WeakMap<ChatMessage, MessageSizeMemo>();

interface SessionSizeState {
  /** Cached message-level memos by message id so mutated-in-place or cloned messages reuse prefixes. */
  byMsgId: Map<string, MessageSizeMemo>;
  /** Sum of bytes across prefix messages 0..prefixCount-1 whose object references haven't changed. */
  prefixRefs: ChatMessage[];
  prefixBytes: number;
  prefixItemCount: number;
}

const sessionSizeStates = new Map<string, SessionSizeState>();
const MAX_TRACKED_SESSIONS = 128;

function measureMessageIncremental(msg: ChatMessage, prev?: MessageSizeMemo): MessageSizeMemo {
  const content = msg.content || '';
  const thinking = msg.thinking || '';
  const blocks = msg.blocks;
  const tools = msg.tools;
  const blocksCount = blocks ? blocks.length : 0;
  const toolsCount = tools ? tools.length : 0;
  const lastBlock = blocksCount > 0 ? blocks![blocksCount - 1] : undefined;
  const lastBlockText =
    lastBlock && (lastBlock.type === 'text' || lastBlock.type === 'thinking') ? lastBlock.text : '';

  if (
    prev &&
    prev.contentText === content &&
    prev.thinkingText === thinking &&
    prev.blocksCount === blocksCount &&
    prev.lastBlockText === lastBlockText &&
    prev.toolsCount === toolsCount
  ) {
    return prev;
  }

  const contentBytes = prev
    ? incrementalJsonUtf8Bytes(prev.contentText, prev.contentBytes, content)
    : jsonStringBytes(content);
  const thinkingBytes = prev
    ? incrementalJsonUtf8Bytes(prev.thinkingText, prev.thinkingBytes, thinking)
    : thinking
      ? jsonStringBytes(thinking)
      : 0;

  let blocksBytes = 0;
  if (blocks && blocksCount > 0) {
    if (prev && prev.blocksCount === blocksCount && lastBlock && (lastBlock.type === 'text' || lastBlock.type === 'thinking')) {
      const prevLastBytes = jsonStringBytes(prev.lastBlockText);
      const nextLastBytes = incrementalJsonUtf8Bytes(prev.lastBlockText, prevLastBytes, lastBlockText);
      blocksBytes = prev.blocksBytes - prevLastBytes + nextLastBytes;
    } else {
      for (let i = 0; i < blocksCount; i++) {
        const b = blocks[i];
        if (b.type === 'text' || b.type === 'thinking') {
          blocksBytes += jsonStringBytes(b.text) + 24;
        } else {
          blocksBytes += 48;
        }
      }
    }
  }

  let toolsBytes = 0;
  if (tools && toolsCount > 0) {
    if (prev && prev.toolsCount === toolsCount) {
      toolsBytes = prev.toolsBytes;
    } else {
      for (let i = 0; i < toolsCount; i++) {
        const t = tools[i];
        if (!t) {
          toolsBytes += 96;
          continue;
        }
        toolsBytes +=
          96 +
          (t.summary ? jsonStringBytes(t.summary) : 0) +
          (t.inputPreview ? jsonStringBytes(t.inputPreview) : 0) +
          (t.outputPreview ? jsonStringBytes(t.outputPreview) : 0);
      }
    }
  }

  // Approximate per-message JSON envelope overhead (~128 bytes for id/role/timestamps/keys).
  const totalBytes = 128 + contentBytes + thinkingBytes + blocksBytes + toolsBytes;
  return {
    contentText: content,
    contentBytes,
    thinkingText: thinking,
    thinkingBytes,
    blocksCount,
    lastBlockText,
    blocksBytes,
    toolsCount,
    toolsBytes,
    totalBytes,
  };
}

export interface SessionSizeEstimate {
  /** Message count + tool count (matches legacy item-count heuristic). */
  readonly itemCount: number;
  /** Incrementally tracked JSON UTF-8 byte estimate of the session payload. */
  readonly payloadBytes: number;
}

/**
 * Incrementally computes both item count (`messages + tools`) and approximate JSON UTF-8 payload
 * bytes for a session in O(delta) during streaming. Historical messages with unchanged references
 * are skipped in O(1); the active streaming message sizes only newly appended characters.
 */
export function estimateSessionStreamSize(session: Session | undefined): SessionSizeEstimate {
  const messages = session?.messages;
  if (!session || !messages || messages.length === 0) {
    return { itemCount: 0, payloadBytes: 0 };
  }

  let state = sessionSizeStates.get(session.id);
  if (!state) {
    state = { byMsgId: new Map(), prefixRefs: [], prefixBytes: 0, prefixItemCount: 0 };
    sessionSizeStates.set(session.id, state);
    if (sessionSizeStates.size > MAX_TRACKED_SESSIONS) {
      const oldest = sessionSizeStates.keys().next().value;
      if (oldest !== undefined) sessionSizeStates.delete(oldest);
    }
  }

  const n = messages.length;
  // Find how much of the immutable prefix (0 .. n-2) is identical by reference.
  const maxPrefix = Math.min(state.prefixRefs.length, n - 1);
  let matched = 0;
  // Fast check: if the prefix length hasn't shrunk and the tail of the cached prefix matches,
  // verify boundary references; fall back to scan only if messages were spliced/replaced.
  if (
    maxPrefix > 0 &&
    state.prefixRefs[0] === messages[0] &&
    state.prefixRefs[maxPrefix - 1] === messages[maxPrefix - 1]
  ) {
    matched = maxPrefix;
  } else {
    state.prefixRefs = [];
    state.prefixBytes = 0;
    state.prefixItemCount = 0;
  }

  // If the cached prefix was longer than n - 1 (e.g. session cleared or truncated), rebuild.
  if (state.prefixRefs.length > n - 1) {
    state.prefixRefs = [];
    state.prefixBytes = 0;
    state.prefixItemCount = 0;
    matched = 0;
  }

  // Advance prefix cache up to n - 1 (leaving only the last message live).
  for (let i = matched; i < n - 1; i++) {
    const msg = messages[i];
    const cached = messageSizeCache.get(msg);
    const memo = cached ?? measureMessageIncremental(msg, state.byMsgId.get(msg.id));
    if (!cached) messageSizeCache.set(msg, memo);
    if (msg.id) state.byMsgId.set(msg.id, memo);
    state.prefixRefs.push(msg);
    state.prefixBytes += memo.totalBytes;
    state.prefixItemCount += 1 + (msg.tools?.length || 0);
  }

  // Measure the last (potentially actively streaming) message incrementally.
  const lastMsg = messages[n - 1];
  const prevMemo = (lastMsg.id ? state.byMsgId.get(lastMsg.id) : undefined) ?? messageSizeCache.get(lastMsg);
  const lastMemo = measureMessageIncremental(lastMsg, prevMemo);
  if (lastMsg.id) state.byMsgId.set(lastMsg.id, lastMemo);

  // Keep per-session map bounded if messages were cleared.
  if (state.byMsgId.size > Math.max(n * 2, 256)) {
    const alive = new Set<string>();
    for (let i = 0; i < n; i++) if (messages[i].id) alive.add(messages[i].id);
    for (const key of state.byMsgId.keys()) {
      if (!alive.has(key)) state.byMsgId.delete(key);
    }
  }

  return {
    itemCount: state.prefixItemCount + 1 + (lastMsg.tools?.length || 0),
    payloadBytes: state.prefixBytes + lastMemo.totalBytes,
  };
}

/** Clears cached session sizing state (useful in tests or when a session is deleted). */
export function clearSessionStreamSize(sessionId?: string): void {
  if (sessionId === undefined) sessionSizeStates.clear();
  else sessionSizeStates.delete(sessionId);
}
