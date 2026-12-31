/**
 * Incremental streaming thought preview formatting (adapted from T3 Code PR #68852, MIT License).
 *
 * Avoids O(N^2) reparsing and whitespace-collapsing of long growing reasoning / thought streams on
 * every token delta while preserving byte-for-byte identical output across leading bold headings,
 * late headings outside fenced code blocks, Markdown links, code spans, italic/bold emphasis,
 * CJK/Western sentence endings, and earlier-content rewrites.
 */

const codeSpanPattern = /(`+)([\s\S]*?)\1/g;

/** Removes Markdown links `[label](url)` (supporting balanced parens and escaped `\)`) keeping `label`. */
export function unlinkedText(markdown: string): string {
  if (!markdown.includes('[')) return markdown;
  let out = '';
  let i = 0;
  const n = markdown.length;
  while (i < n) {
    const openBracket = markdown.indexOf('[', i);
    if (openBracket === -1) {
      out += markdown.slice(i);
      break;
    }
    out += markdown.slice(i, openBracket);
    // Find matching `]` (ignoring escaped characters).
    let closeBracket = openBracket + 1;
    let depth = 1;
    while (closeBracket < n && depth > 0) {
      const ch = markdown[closeBracket];
      if (ch === '\\' && closeBracket + 1 < n) {
        closeBracket += 2;
        continue;
      }
      if (ch === '[') depth++;
      else if (ch === ']') depth--;
      closeBracket++;
    }
    if (depth !== 0 || markdown[closeBracket] !== '(') {
      out += '[';
      i = openBracket + 1;
      continue;
    }
    // Parse destination `(...)` with balanced parentheses and escapes.
    let closeParen = closeBracket + 1;
    let parenDepth = 1;
    while (closeParen < n && parenDepth > 0) {
      const ch = markdown[closeParen];
      if (ch === '\\' && closeParen + 1 < n) {
        closeParen += 2;
        continue;
      }
      if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth--;
      closeParen++;
    }
    if (parenDepth !== 0) {
      out += '[';
      i = openBracket + 1;
      continue;
    }
    const label = markdown.slice(openBracket + 1, closeBracket - 1);
    out += unlinkedText(label);
    i = closeParen;
  }
  return out;
}

/** Strips inline Markdown emphasis/code markers and collapses whitespace into single spaces. */
function plainText(unlinked: string): string {
  return unlinked
    .replace(/^[ \t]*[-*+][ \t]+/gm, '')
    .replace(/^[ \t]*\d+[.)][ \t]+/gm, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(codeSpanPattern, '$2')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/(^|\W)_(?![\s_])((?:[^_\n]|(?<=\w)_(?=\w))+)(?<![\s_])_(?!\w)/g, '$1$2')
    .replace(/\s+/g, ' ');
}

function firstSentence(text: string): string | undefined {
  // CJK sentences end in full-width marks with no space required after them.
  const m = /[.?!][^\s\p{L}\p{N}.?!]*(?=\s|$)|[。！？]/u.exec(text);
  if (!m) return undefined;
  return text.slice(0, m.index + m[0].length).trimEnd();
}

const leadingHeadingPattern = /^\s*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?:\n|$)/;
const headingLinePattern = /^ {0,3}\*\*([^*\r\n]+)\*\*[ \t]*\r?$/;
const fenceLinePattern = /^( {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]{1,4})+)? {0,3}(`{3,}|~{3,})/;

const MAX_THOUGHT_PREFIX = 2_048;

function matchingPrefix<T extends { source: string }>(
  source: string,
  cached: T | undefined
): T | undefined {
  return cached && source.length >= cached.source.length && source.slice(0, cached.source.length) === cached.source
    ? cached
    : undefined;
}

// ---- Incremental whitespace collapsing ----

let lastWorkEntry: { source: string; text: string } | undefined;

/**
 * Equivalent to `value.trim().replace(/\s+/g, ' ')`, reusing the previously collapsed prefix when
 * `value` grows monotonically during streaming.
 */
export function collapseWorkEntryWhitespace(value: string): string {
  const source = value.trim();
  // Trimming before caching ensures a whitespace run never straddles the join boundary.
  const previous = matchingPrefix(source, lastWorkEntry);
  const text =
    (previous?.text ?? '') + source.slice(previous?.source.length ?? 0).replace(/\s+/g, ' ');
  lastWorkEntry = { source, text };
  return text;
}

// ---- Incremental latest **Heading** scan outside fenced code blocks ----

interface HeadingScan {
  source: string;
  lineStart: number;
  heading: string;
  fence: { marker: string; indent: number } | undefined;
}

let lastHeadingScan: HeadingScan | undefined;

function advanceHeadingLine(
  line: string,
  fence: { marker: string; indent: number } | undefined,
  heading: string
): { fence: { marker: string; indent: number } | undefined; heading: string } {
  const stripped = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (fence) {
    const closeRe = new RegExp(`^ {0,${fence.indent + 3}}${fence.marker[0]}{${fence.marker.length},}[ \\t]*$`);
    if (closeRe.test(stripped)) {
      return { fence: undefined, heading };
    }
    return { fence, heading };
  }
  const fenceMatch = fenceLinePattern.exec(stripped);
  if (fenceMatch) {
    const marker = fenceMatch[2];
    const afterMarker = stripped.slice(fenceMatch[0].length);
    // Backtick info strings cannot contain backticks (CommonMark).
    if (marker[0] !== '`' || !afterMarker.includes('`')) {
      const indent = (fenceMatch[1]?.length ?? 0);
      return { fence: { marker, indent }, heading };
    }
  }
  const headingMatch = headingLinePattern.exec(stripped);
  if (headingMatch) {
    return { fence, heading: headingMatch[1] };
  }
  return { fence, heading };
}

/**
 * Tracks the latest completed `**Heading**` line outside fenced code blocks, resuming from the
 * previous scan position when `markdown` grows monotonically.
 */
export function latestThoughtHeading(markdown: string, useCache = true): string | undefined {
  let heading = leadingHeadingPattern.exec(markdown)?.[1];
  if (heading === undefined) return undefined;
  const scan = useCache ? matchingPrefix(markdown, lastHeadingScan) : undefined;
  heading = scan?.heading ?? heading;
  let fence = scan?.fence;
  let lineStart = scan?.lineStart ?? 0;
  let lineEnd = markdown.indexOf('\n', scan?.source.length ?? 0);
  // Skip the final unterminated line: it may still be streaming (`**Note:**` before ` more text`).
  while (lineEnd !== -1) {
    const line = markdown.slice(lineStart, lineEnd);
    const next = advanceHeadingLine(line, fence, heading);
    fence = next.fence;
    heading = next.heading;
    lineStart = lineEnd + 1;
    lineEnd = markdown.indexOf('\n', lineStart);
  }
  if (useCache) {
    lastHeadingScan = { source: markdown, lineStart, heading, fence };
  }
  return heading;
}

// ---- Incremental streaming thought line extraction ----

let completedLines: { source: string; text: string; hasSentence: boolean } | undefined;

function streamedThoughtText(markdown: string): string {
  const previous = matchingPrefix(markdown, completedLines);
  if (previous?.hasSentence) return previous.text;
  const offset = previous?.source.length ?? 0;
  const rest = markdown.slice(offset);
  const unsafe = markdown.length <= MAX_THOUGHT_PREFIX ? 0 : rest.search(/\[|\*\*/);
  let text = previous?.text ?? '';
  const end = (unsafe === -1 ? rest : rest.slice(0, unsafe)).lastIndexOf('\n') + 1;
  if (end > 0) {
    const block = plainText(unlinkedText(rest.slice(0, end))).trimStart();
    const sentence = firstSentence(block);
    text += sentence ?? block;
    completedLines = {
      source: markdown.slice(0, offset + end),
      text,
      hasSentence: sentence !== undefined,
    };
    if (sentence !== undefined) return text;
  }
  if (unsafe !== -1) {
    const whole = plainText(unlinkedText(markdown)).trim();
    return firstSentence(whole) ?? whole;
  }
  const tail = plainText(unlinkedText(rest.slice(end))).trim();
  return tail ? text + (firstSentence(tail) ?? tail) : text.trimEnd();
}

/** Reference uncached implementation for exact differential parity tests & benchmarks. */
export function liveThoughtLineUncached(detail: string): string {
  const heading = latestThoughtHeading(detail, false);
  const markdown = heading ?? detail;
  if (heading !== undefined) return plainText(unlinkedText(markdown)).trim();
  const text = plainText(unlinkedText(markdown)).trim();
  return firstSentence(text) ?? text;
}

/**
 * Extracts the live single-line summary for a streaming reasoning/thought block (either the latest
 * completed `**Heading**` outside code fences, or the first sentence/collapsed plain prose),
 * avoiding O(N^2) reparsing of the growing thought string.
 */
export function liveThoughtLine(detail: string, previewLength = Infinity): string {
  const enough = Number.isFinite(previewLength) ? 2 * (previewLength + 1) : Infinity;
  const heading = latestThoughtHeading(detail, true);
  const markdown = heading ?? detail;
  if (heading !== undefined) return plainText(unlinkedText(markdown)).trim();

  // Read short prefixes, doubling in length, until one shows the first sentence or enough text.
  const start = markdown.slice(0, MAX_THOUGHT_PREFIX);
  for (const boundary of [/\n[ \t]*\n/g, /\n/g]) {
    while (boundary.exec(start) && boundary.lastIndex * 2 < markdown.length) {
      const prefix = markdown.slice(0, boundary.lastIndex);
      boundary.lastIndex *= 2;
      if (prefix.length < enough && !/[.?!][^\s\p{L}\p{N}.?!]*\s|[。！？]/u.test(prefix)) continue;
      const unlinked = unlinkedText(prefix);
      if (unlinked.includes('[')) continue;
      if (unlinked.includes('**')) {
        if (!/\n[ \t]*\n$/.test(prefix)) break;
        if (unlinked.replace(codeSpanPattern, '').includes('`')) continue;
      }
      const text = plainText(unlinked).trimStart();
      const sentence = firstSentence(text);
      if (sentence !== undefined) return sentence;
      if (text.trimEnd().length >= enough) return text;
    }
  }

  // In plain prose without Markdown delimiters, even a whitespace boundary is safe.
  if (markdown.length > start.length && !/[[*_`]/.test(start)) {
    const end =
      Math.max(start.lastIndexOf(' '), start.lastIndexOf('\n'), start.lastIndexOf('\t')) + 1;
    if (end > 0) {
      const text = plainText(unlinkedText(start.slice(0, end))).trimStart();
      const sentence = firstSentence(text);
      if (sentence !== undefined) return sentence;
      if (text.trimEnd().length >= enough) return text;
    }
  }

  return streamedThoughtText(markdown);
}

/** Clips a preview label cleanly at a code-point boundary without splitting surrogate pairs. */
function clipCodePoints(text: string, maxCodePoints: number): string {
  if (!Number.isFinite(maxCodePoints) || text.length <= maxCodePoints) return text;
  let count = 0;
  let i = 0;
  while (i < text.length && count < maxCodePoints) {
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    count++;
  }
  if (i >= text.length) return text;
  return `${text.slice(0, i).trimEnd()}…`;
}

/**
 * Formats a collapsed live reasoning preview snippet (used only for the 1-2 line collapsed rail;
 * expanded reasoning views always render the complete untruncated text).
 */
export function formatLiveThoughtPreview(markdown: string, maxLength = 240): string {
  if (!markdown) return '';
  return clipCodePoints(liveThoughtLine(markdown, maxLength), maxLength);
}

/** Resets module-level incremental scan caches (intended for unit tests and benchmarks). */
export function resetStreamingPreviewCaches(): void {
  lastWorkEntry = undefined;
  lastHeadingScan = undefined;
  completedLines = undefined;
}
