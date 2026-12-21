// Markdown -> HTML one top-level block at a time, with each block's HTML remembered. While a reply streams
// only its last, growing block changes, so only that block is parsed, highlighted and sanitised again
// instead of the whole message on every frame.
import { marked } from 'marked';

export interface MarkdownBlockRenderer {
  /** `context` is anything besides the text that changes the HTML (e.g. the folder relative images resolve against). */
  render(content: string, breaks: boolean, context?: string): string;
  stats: { blockHits: number; blockMisses: number; wholeDocument: number };
  clear(): void;
}

/** Blocks longer than this are rendered but not remembered. */
const MAX_CACHED_BLOCK_CHARS = 200_000;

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
  const stats = { blockHits: 0, blockMisses: 0, wholeDocument: 0 };

  function render(content: string, breaks: boolean, context = ''): string {
    const opts = { ...marked.defaults, breaks, async: false as const };
    const tokens = marked.lexer(content || '', opts);
    if (tokens.some((t) => t.type === 'html' || t.type === 'text')) {
      stats.wholeDocument++;
      return postProcess(marked.parser(tokens, opts), context);
    }
    const prefix = `${breaks ? 1 : 0}\u0000${context}\u0000`;
    let out = '';
    for (const token of tokens) {
      if (token.type === 'space') continue;
      const raw = token.raw;
      const cacheable = raw.length <= MAX_CACHED_BLOCK_CHARS;
      const key = prefix + raw;
      const hit = cacheable ? cache.get(key) : undefined;
      if (hit !== undefined) {
        stats.blockHits++;
        cache.delete(key);
        cache.set(key, hit);
        out += hit;
        continue;
      }
      stats.blockMisses++;
      const html = postProcess(marked.parser([token], opts), context);
      if (cacheable) {
        cache.set(key, html);
        if (cache.size > maxEntries) cache.delete(cache.keys().next().value as string);
      }
      out += html;
    }
    return out;
  }

  return { render, stats, clear: () => cache.clear() };
}
