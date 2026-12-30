/**
 * Preserves literal Windows backslashes and local paths inside Markdown link/image
 * destinations before CommonMark (`marked`) parses them.
 *
 * Why this exists:
 * CommonMark treats `\` followed by any ASCII punctuation character (`.`, `_`, `-`,
 * `[`, `]`, `(`, `)`, `#`, `@`, `$`, `!`, `+`, `~`, `>`, etc.) as an escape sequence
 * inside link/image destinations — including inside `<...>` angle-bracket destinations
 * and link reference definitions. For Windows paths like:
 *   [Overview](<C:\Users\Developer\Demo Project\.claude\worktrees\...\shot_all.png>)
 * CommonMark silently strips the `\` before `.claude`, producing a nonexistent path
 * (`Demo Project.claude\...`).
 *
 * This module scans Markdown while skipping fenced code blocks and inline code spans,
 * and escapes odd backslash runs before ASCII punctuation (and trailing backslashes)
 * ONLY inside recognized non-UNC local path destinations. It also wraps bare unenclosed
 * local drive-letter / local `file:///` destinations containing spaces in `<...>` so
 * CommonMark recognizes them as links.
 */

// CommonMark ASCII punctuation characters EXCEPT backslash itself.
const CM_PUNCT_NO_BS = /^[!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~]$/;

const WIN_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const LOCAL_FILE_URL_RE = /^file:\/\/(?:localhost)?\/[a-zA-Z]:[\\/]/i;
const UNC_OR_NET_RE = /^(?:[\\/]{2}|file:\/\/(?!\/|localhost\/))/i;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * True when a Markdown destination looks like a local filesystem path (not a web URL,
 * anchor, data URI, or UNC/network path) and either contains a Windows backslash or is
 * a Windows drive-letter / local `file:///` path.
 */
export function isLocalMarkdownDestination(raw: string): boolean {
  const s = (raw || '').trim();
  if (!s || /[\r\n]/.test(s)) return false;
  if (UNC_OR_NET_RE.test(s)) return false;
  if (WIN_DRIVE_RE.test(s)) return true;
  if (LOCAL_FILE_URL_RE.test(s)) return true;
  if (URI_SCHEME_RE.test(s) || s.startsWith('#')) return false;
  // Relative path with at least one Windows backslash (e.g. `Tools\Blender\.looks\a.png`, `.\.out\a.png`)
  return s.includes('\\');
}

/**
 * Escapes odd runs of `\` that precede CommonMark ASCII punctuation or the end of the
 * destination string so CommonMark unescapes them back to the exact original path.
 *
 * Examples:
 *   `C:\Users\Developer\Demo Project\.claude\a.png` -> `C:\Users\Developer\Demo Project\\.claude\a.png`
 *     (CommonMark yields `C:\Users\Developer\Demo Project\.claude\a.png`)
 *   `C:\\Users\\Developer\\.claude\\a.png` -> unchanged (`\\.` already yields `\.`)
 *   `C:\Shots\` -> `C:\Shots\\` (so trailing `\` does not escape closing `>` or `)`)
 */
export function escapeLocalPathForCommonMark(dest: string): string {
  if (!dest.includes('\\')) return dest;
  let out = '';
  let i = 0;
  while (i < dest.length) {
    if (dest[i] !== '\\') {
      out += dest[i++];
      continue;
    }
    let j = i;
    while (j < dest.length && dest[j] === '\\') j++;
    const runLen = j - i;
    const next = j < dest.length ? dest[j] : '';
    const needsEscape = runLen % 2 === 1 && (next === '' || CM_PUNCT_NO_BS.test(next));
    out += needsEscape ? '\\'.repeat(runLen + 1) : dest.slice(i, j);
    i = j;
  }
  return out;
}

/**
 * Finds the end of a CommonMark inline code span starting at `start` (pointing at `` ` ``).
 * Returns index immediately after the closing backtick run, or -1 if unclosed.
 */
function findCodeSpanEnd(src: string, start: number): number {
  let ticks = 0;
  while (start + ticks < src.length && src[start + ticks] === '`') ticks++;
  let i = start + ticks;
  while (i < src.length) {
    if (src[i] === '`') {
      let run = 0;
      while (i + run < src.length && src[i + run] === '`') run++;
      if (run === ticks) return i + run;
      i += run;
    } else {
      i++;
    }
  }
  return -1;
}

/**
 * Parses an optional Markdown link title after whitespace (`"..."`, `'...'`, or `(...)`)
 * up to the closing `)` of an inline link, or EOL of a reference definition.
 * Returns index of the closing delimiter (for inline: `)`), or -1 if invalid.
 */
function skipOptionalTitleToCloseParen(src: string, start: number): number {
  let i = start;
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i++;
  if (i < src.length && src[i] === ')') return i;
  // Must have had at least one whitespace before a title
  if (i === start || i >= src.length) return -1;
  const quote = src[i];
  if (quote !== '"' && quote !== "'" && quote !== '(') return -1;
  const closeQuote = quote === '(' ? ')' : quote;
  i++;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\r' || ch === '\n') return -1;
    if (ch === '\\' && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (ch === closeQuote) {
      i++;
      while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i++;
      return i < src.length && src[i] === ')' ? i : -1;
    }
    i++;
  }
  return -1;
}

/**
 * Splits a bare space-containing Windows destination (between `(` and `)`) into
 * `{ dest, titleSuffix }` if an optional quoted title sits at the end.
 */
function splitTrailingQuotedTitle(inner: string): { dest: string; titleSuffix: string } {
  const m = /^(.*?)([ \t]+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')[ \t]*)$/.exec(inner);
  if (m && m[1].trim()) {
    return { dest: m[1].trimEnd(), titleSuffix: m[2] };
  }
  return { dest: inner.trimEnd(), titleSuffix: '' };
}

/**
 * Attempts to normalize an inline link/image destination starting right after `](`.
 * Returns `{ replacement, endIndex }` (where `endIndex` is the index of `)`) or `null`
 * if this is not a local path destination that needs handling.
 */
function tryRewriteInlineDestination(src: string, openParenIdx: number): { replacement: string; endIndex: number } | null {
  let i = openParenIdx + 1;
  let leadWs = '';
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) {
    leadWs += src[i++];
  }
  if (i >= src.length || src[i] === '\r' || src[i] === '\n') return null;

  // Case 1: Angle-bracket destination `](<...>)`
  if (src[i] === '<') {
    const destStart = i + 1;
    // Windows paths cannot contain `>` or newlines; find the first `>` on this line
    // followed by optional whitespace/title and `)`.
    let j = destStart;
    while (j < src.length && src[j] !== '\r' && src[j] !== '\n') {
      if (src[j] === '<') return null; // invalid unescaped `<` inside `<...>`
      if (src[j] === '>') {
        const closeParen = skipOptionalTitleToCloseParen(src, j + 1);
        if (closeParen !== -1) {
          const rawDest = src.slice(destStart, j);
          if (!isLocalMarkdownDestination(rawDest)) return null;
          const escaped = escapeLocalPathForCommonMark(rawDest);
          if (escaped === rawDest) return null;
          const afterAngle = src.slice(j + 1, closeParen);
          return {
            replacement: `${leadWs}<${escaped}>${afterAngle}`,
            endIndex: closeParen,
          };
        }
      }
      j++;
    }
    return null;
  }

  // Case 2: Bare destination `](...)` without angle brackets
  const destStart = i;
  const startsWithDriveOrLocalFile =
    WIN_DRIVE_RE.test(src.slice(destStart, destStart + 4)) ||
    LOCAL_FILE_URL_RE.test(src.slice(destStart, destStart + 24));

  // First try standard no-whitespace bare destination (tracks balanced parens).
  let j = destStart;
  let parenDepth = 0;
  while (j < src.length) {
    const ch = src[j];
    if (ch === '\r' || ch === '\n' || ch === ' ' || ch === '\t') break;
    if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      if (parenDepth === 0) break;
      parenDepth--;
    }
    j++;
  }

  if (j < src.length && (src[j] === ')' || src[j] === ' ' || src[j] === '\t')) {
    const closeParen = src[j] === ')' ? j : skipOptionalTitleToCloseParen(src, j);
    if (closeParen !== -1) {
      const rawDest = src.slice(destStart, j);
      if (isLocalMarkdownDestination(rawDest)) {
        const escaped = escapeLocalPathForCommonMark(rawDest);
        if (escaped !== rawDest) {
          const afterDest = src.slice(j, closeParen);
          return {
            replacement: `${leadWs}${escaped}${afterDest}`,
            endIndex: closeParen,
          };
        }
      }
      return null;
    }
  }

  // Subcase 2b: Bare drive-letter or local `file:///` destination containing unencoded spaces,
  // e.g. `[Overview](C:\Users\Developer\Demo Project\.claude\...\shot_all.png)`.
  if (startsWithDriveOrLocalFile) {
    let k = destStart;
    let depth = 0;
    while (k < src.length) {
      const ch = src[k];
      if (ch === '\r' || ch === '\n' || ch === '<' || ch === '>') return null;
      if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        if (depth === 0) break;
        depth--;
      }
      k++;
    }
    if (k < src.length && src[k] === ')') {
      const inner = src.slice(destStart, k);
      const { dest, titleSuffix } = splitTrailingQuotedTitle(inner);
      // Guard against wrapping prose that happens to mention two separate paths
      if (
        dest &&
        /\s/.test(dest) &&
        isLocalMarkdownDestination(dest) &&
        !/[a-zA-Z]:[\\/]/.test(dest.slice(3))
      ) {
        const escaped = escapeLocalPathForCommonMark(dest);
        return {
          replacement: `${leadWs}<${escaped}>${titleSuffix}`,
          endIndex: k,
        };
      }
    }
  }

  return null;
}

/**
 * Rewrites a Markdown link reference definition line if its destination is a local path:
 *   `[1]: <C:\Users\Developer\Demo Project\.claude\...\shot_all.png>`
 *   `[1]: C:\Users\Developer\Demo Project\.claude\...\shot_all.png`
 */
function rewriteReferenceDefinitionLine(line: string): string {
  const m = /^([ ]{0,3}\[[^\]\r\n]+\]:[ \t]*)(.+)$/.exec(line);
  if (!m) return line;
  const prefix = m[1];
  const rest = m[2];
  if (rest.startsWith('<')) {
    const close = rest.indexOf('>');
    if (close <= 1) return line;
    const rawDest = rest.slice(1, close);
    const tail = rest.slice(close + 1);
    if (tail && !/^[ \t]*(?:(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^)\\])*\))[ \t]*)?$/.test(tail)) {
      return line;
    }
    if (!isLocalMarkdownDestination(rawDest)) return line;
    const escaped = escapeLocalPathForCommonMark(rawDest);
    return escaped === rawDest ? line : `${prefix}<${escaped}>${tail}`;
  }

  // Bare reference definition
  const { dest, titleSuffix } = splitTrailingQuotedTitle(rest);
  if (!dest || !isLocalMarkdownDestination(dest)) return line;
  if (/\s/.test(dest)) {
    if (!(WIN_DRIVE_RE.test(dest) || LOCAL_FILE_URL_RE.test(dest))) return line;
    if (/[<>]/.test(dest) || /[a-zA-Z]:[\\/]/.test(dest.slice(3))) return line;
    return `${prefix}<${escapeLocalPathForCommonMark(dest)}>${titleSuffix}`;
  }
  const escaped = escapeLocalPathForCommonMark(dest);
  return escaped === dest ? line : `${prefix}${escaped}${titleSuffix}`;
}

/**
 * Normalizes local filesystem paths inside Markdown link/image destinations so CommonMark
 * (`marked`) preserves literal Windows backslashes (e.g. `\.claude`, `\_renders`, trailing `\`)
 * and space-containing Windows paths, without touching code blocks, inline code, web URLs,
 * or UNC/network paths.
 */
export function normalizeMarkdownLocalPaths(markdown: string): string {
  if (!markdown || (!markdown.includes('](') && !markdown.includes(']:'))) return markdown;

  const lines = markdown.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let li = 0; li < lines.length; li++) {
    const rawLine = lines[li];
    const hasCr = rawLine.endsWith('\r');
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;

    // Track fenced code blocks (``` or ~~~ with 0-3 leading spaces)
    const fenceMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const info = fenceMatch[2];
      if (!inFence) {
        // CommonMark: backtick fence info strings cannot contain backticks
        if (marker[0] !== '`' || !info.includes('`')) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
        }
        continue;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && info.trim() === '') {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
    }
    if (inFence) continue;

    // First check if the line is a link reference definition (`[id]: ...`)
    let nextLine = line.includes(']:') ? rewriteReferenceDefinitionLine(line) : line;

    // Then scan inline link/image destinations (`](...)`), skipping inline code spans
    if (nextLine.includes('](')) {
      let out = '';
      let i = 0;
      let changed = false;
      while (i < nextLine.length) {
        const ch = nextLine[i];
        if (ch === '`') {
          const end = findCodeSpanEnd(nextLine, i);
          if (end !== -1) {
            out += nextLine.slice(i, end);
            i = end;
            continue;
          }
          // Unclosed backtick run: copy all consecutive backticks literally
          let j = i;
          while (j < nextLine.length && nextLine[j] === '`') j++;
          out += nextLine.slice(i, j);
          i = j;
          continue;
        }
        if (ch === ']' && i + 1 < nextLine.length && nextLine[i + 1] === '(') {
          const rewritten = tryRewriteInlineDestination(nextLine, i + 1);
          if (rewritten) {
            out += `](${rewritten.replacement})`;
            i = rewritten.endIndex + 1;
            changed = true;
            continue;
          }
        }
        out += ch;
        i++;
      }
      if (changed) nextLine = out;
    }

    if (nextLine !== line) {
      lines[li] = hasCr ? `${nextLine}\r` : nextLine;
    }
  }

  return lines.join('\n');
}
