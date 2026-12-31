// Markdown -> HTML one top-level block at a time, with each block's HTML remembered AND verified
// streaming prefix reuse. While a reply streams, already-finalized earlier blocks are neither
// re-lexed nor re-parsed from index 0, turning O(N^2) streaming Markdown rendering into O(tail)
// while keeping byte-for-byte identical HTML output.
import { marked, type Token } from 'marked';

export interface MarkdownBlockRenderer {
  /** `context` is anything besides the text that changes the HTML (e.g. the folder relative images resolve against). */
  render(content: string, breaks: boolean, context?: string): string;
  stats: { blockHits: number; blockMisses: number; wholeDocument: number; prefixHits: number };
  clear(): void;
}

/** Blocks longer than this are rendered but not remembered. */
const MAX_CACHED_BLOCK_CHARS = 200_000;
/** Max concurrent streaming prefix states kept in the LRU. */
const MAX_STREAM_PREFIXES = 8;
/** Minimum finalized prefix length worth caching for incremental tail lexing. */
const MIN_PREFIX_CHARS = 64;
/** Link reference definitions can retroactively resolve `[ref][id]` in earlier blocks. */
const LINK_REF_DEF_RE = /(?:^|\r?\n)[ \t]{0,3}\[[^\]\r\n]+\]:/;

interface StreamPrefixState {
  readonly scopeKey: string;
  readonly prefixRaw: string;
  readonly prefixHtml: string;
}

function isWholeDocToken(t: Token): boolean {
  return t.type === 'html' || t.type === 'text' || t.type === 'def';
}

/**
 * Finds the safest token boundary to finalize as an immutable prefix. We leave the last two
 * non-space blocks in the active tail so that an in-progress final block (e.g. `-` becoming `- item`
 * after a list, or a setext underline, or an unclosed code fence) can never retroactively merge
 * into or alter any block inside the finalized prefix.
 */
function findSafePrefixEnd(tokens: readonly Token[]): number {
  const nonSpaceIndices: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'space') nonSpaceIndices.push(i);
  }
  if (nonSpaceIndices.length < 3) return 0;

  // Keep the last 2 non-space tokens in the mutable tail; finalize up to and including the 3rd-from-last
  // non-space token (plus any immediately following `space` token before the 2nd-from-last block).
  const candidateIdx = nonSpaceIndices[nonSpaceIndices.length - 3];
  const nextNonSpaceIdx = nonSpaceIndices[nonSpaceIndices.length - 2];

  // Ensure the boundary token ends on a newline and isn't an indented code block or list directly
  // adjacent to another block of the same kind.
  const boundaryToken = tokens[candidateIdx];
  const nextToken = tokens[nextNonSpaceIdx];
  if (
    (boundaryToken.type === 'list' && nextToken.type === 'list') ||
    (boundaryToken.type === 'code' && nextToken.type === 'code')
  ) {
    return 0;
  }

  // Advance past any space tokens immediately following candidateIdx so the tail starts cleanly at
  // column 0 of nextNonSpaceIdx.
  let cutEnd = nextNonSpaceIdx;
  while (cutEnd > candidateIdx + 1 && tokens[cutEnd - 1].type !== 'space') {
    cutEnd--;
  }
  // Verify the finalized raw slice ends with a blank line or newline so column-0 syntax holds.
  let lastRaw = '';
  for (let i = cutEnd - 1; i >= 0; i--) {
    if (tokens[i].raw) {
      lastRaw = tokens[i].raw;
      break;
    }
  }
  if (!lastRaw.endsWith('\n')) return 0;
  return cutEnd;
}

/**
 * `postProcess` turns a block's raw marked HTML into the final HTML (table wrapper, local image sources,
 * sanitising). Raw HTML in the text can open a tag in one block and close it in a later one, so a message
 * with any raw HTML block (or a top-level bare text token) is rendered as one document, exactly as before.
 */
export function createMarkdownBlockRenderer(
  postProcess: (html: string, context: string) => string,
  maxEntries = 600
): MarkdownBlockRenderer {
  const cache = new Map<string, string>();
  const streamPrefixes: StreamPrefixState[] = [];
  const stats = { blockHits: 0, blockMisses: 0, wholeDocument: 0, prefixHits: 0 };

  function renderTokens(
    tokens: readonly Token[],
    opts: Parameters<typeof marked.parser>[1],
    scopeKey: string,
    context: string
  ): { htmlParts: string[]; combined: string } {
    const htmlParts = new Array<string>(tokens.length);
    let combined = '';
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.type === 'space') {
        htmlParts[i] = '';
        continue;
      }
      const raw = token.raw;
      const cacheable = raw.length <= MAX_CACHED_BLOCK_CHARS;
      const key = scopeKey + raw;
      const hit = cacheable ? cache.get(key) : undefined;
      if (hit !== undefined) {
        stats.blockHits++;
        cache.delete(key);
        cache.set(key, hit);
        htmlParts[i] = hit;
        combined += hit;
        continue;
      }
      stats.blockMisses++;
      const html = postProcess(marked.parser([token], opts), context);
      if (cacheable) {
        cache.set(key, html);
        if (cache.size > maxEntries) cache.delete(cache.keys().next().value as string);
      }
      htmlParts[i] = html;
      combined += html;
    }
    return { htmlParts, combined };
  }

  function rememberPrefix(entry: StreamPrefixState): void {
    // Replace any existing prefix for the same growing document, or keep MRU bounded.
    for (let i = streamPrefixes.length - 1; i >= 0; i--) {
      const existing = streamPrefixes[i];
      if (
        existing.scopeKey === entry.scopeKey &&
        entry.prefixRaw.startsWith(existing.prefixRaw)
      ) {
        streamPrefixes.splice(i, 1);
        break;
      }
    }
    streamPrefixes.push(entry);
    if (streamPrefixes.length > MAX_STREAM_PREFIXES) {
      streamPrefixes.shift();
    }
  }

  function render(content: string, breaks: boolean, context = ''): string {
    const text = content || '';
    const opts = { ...marked.defaults, breaks, async: false as const };
    const scopeKey = `${breaks ? 1 : 0}\u0000${context}\u0000`;

    // Fast path: reuse a verified finalized streaming prefix and lex only the growing tail.
    let bestPrefix: StreamPrefixState | undefined;
    for (let i = streamPrefixes.length - 1; i >= 0; i--) {
      const candidate = streamPrefixes[i];
      if (
        candidate.scopeKey === scopeKey &&
        text.length > candidate.prefixRaw.length &&
        text.startsWith(candidate.prefixRaw)
      ) {
        if (!bestPrefix || candidate.prefixRaw.length > bestPrefix.prefixRaw.length) {
          bestPrefix = candidate;
        }
      }
    }

    if (bestPrefix) {
      const tail = text.slice(bestPrefix.prefixRaw.length);
      if (!LINK_REF_DEF_RE.test(tail)) {
        const tailTokens = marked.lexer(tail, opts);
        if (!tailTokens.some(isWholeDocToken) && Object.keys(tailTokens.links).length === 0) {
          stats.prefixHits++;
          const { htmlParts, combined } = renderTokens(tailTokens, opts, scopeKey, context);
          const safeTailCut = findSafePrefixEnd(tailTokens);
          if (safeTailCut > 0) {
            let addedRaw = '';
            let addedHtml = '';
            for (let i = 0; i < safeTailCut; i++) {
              addedRaw += tailTokens[i].raw;
              addedHtml += htmlParts[i];
            }
            if (addedRaw.length > 0) {
              rememberPrefix({
                scopeKey,
                prefixRaw: bestPrefix.prefixRaw + addedRaw,
                prefixHtml: bestPrefix.prefixHtml + addedHtml,
              });
            }
          }
          return bestPrefix.prefixHtml + combined;
        }
      }
    }

    const tokens = marked.lexer(text, opts);
    const hasLinkDefs = Object.keys(tokens.links).length > 0;
    if (hasLinkDefs || tokens.some(isWholeDocToken)) {
      stats.wholeDocument++;
      return postProcess(marked.parser(tokens, opts), context);
    }

    const hasDefs = LINK_REF_DEF_RE.test(text);
    const { htmlParts, combined } = renderTokens(tokens, opts, scopeKey, context);

    if (!hasDefs) {
      const safeCut = findSafePrefixEnd(tokens);
      if (safeCut > 0) {
        let prefixRaw = '';
        let prefixHtml = '';
        for (let i = 0; i < safeCut; i++) {
          prefixRaw += tokens[i].raw;
          prefixHtml += htmlParts[i];
        }
        if (prefixRaw.length >= MIN_PREFIX_CHARS) {
          rememberPrefix({ scopeKey, prefixRaw, prefixHtml });
        }
      }
    }

    return combined;
  }

  return {
    render,
    stats,
    clear: () => {
      cache.clear();
      streamPrefixes.length = 0;
    },
  };
}
