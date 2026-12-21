function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const LANG_ALIASES: Record<string, string> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  cs: 'csharp',
  'c#': 'csharp',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  pwsh: 'powershell',
  yml: 'yaml',
  md: 'markdown',
  rs: 'rust',
  htm: 'html',
  xml: 'html',
  svg: 'html',
  scss: 'css',
};

export function normalizeLang(raw?: string): string {
  const clean = (raw || '').trim().toLowerCase().split(/\s+/)[0] || '';
  return LANG_ALIASES[clean] || clean;
}

const KEYWORDS_BY_LANG: Record<string, Set<string>> = {
  typescript: new Set([
    'import', 'export', 'from', 'default', 'as', 'type', 'interface', 'enum', 'namespace', 'declare',
    'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case',
    'break', 'continue', 'try', 'catch', 'finally', 'throw', 'new', 'class', 'extends', 'implements',
    'public', 'private', 'protected', 'readonly', 'static', 'async', 'await', 'of', 'in', 'typeof',
    'keyof', 'instanceof', 'void', 'null', 'undefined', 'true', 'false', 'this', 'super', 'yield',
  ]),
  javascript: new Set([
    'import', 'export', 'from', 'default', 'as', 'const', 'let', 'var', 'function', 'return', 'if',
    'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'try', 'catch', 'finally',
    'throw', 'new', 'class', 'extends', 'static', 'async', 'await', 'of', 'in', 'typeof', 'instanceof',
    'void', 'null', 'undefined', 'true', 'false', 'this', 'super', 'yield',
  ]),
  python: new Set([
    'import', 'from', 'as', 'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'break',
    'continue', 'try', 'except', 'finally', 'raise', 'with', 'pass', 'yield', 'lambda', 'async',
    'await', 'in', 'not', 'and', 'or', 'is', 'None', 'True', 'False', 'self', 'global', 'nonlocal',
  ]),
  csharp: new Set([
    'using', 'namespace', 'class', 'struct', 'record', 'interface', 'enum', 'public', 'private',
    'protected', 'internal', 'static', 'readonly', 'const', 'override', 'virtual', 'abstract', 'sealed',
    'async', 'await', 'void', 'var', 'new', 'return', 'if', 'else', 'for', 'foreach', 'while', 'do',
    'switch', 'case', 'break', 'continue', 'try', 'catch', 'finally', 'throw', 'null', 'true', 'false',
    'this', 'base', 'in', 'out', 'ref', 'get', 'set', 'init', 'string', 'int', 'float', 'double', 'bool',
  ]),
  rust: new Set([
    'fn', 'let', 'mut', 'const', 'pub', 'struct', 'enum', 'impl', 'trait', 'for', 'in', 'while', 'loop',
    'if', 'else', 'match', 'return', 'break', 'continue', 'use', 'mod', 'crate', 'self', 'Self', 'super',
    'async', 'await', 'move', 'where', 'type', 'true', 'false', 'Some', 'None', 'Ok', 'Err', 'unsafe',
  ]),
  go: new Set([
    'package', 'import', 'func', 'return', 'var', 'const', 'type', 'struct', 'interface', 'map', 'chan',
    'if', 'else', 'for', 'range', 'switch', 'case', 'default', 'break', 'continue', 'go', 'defer',
    'select', 'nil', 'true', 'false', 'make', 'new', 'append', 'len', 'cap',
  ]),
  bash: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'do', 'done', 'while', 'case', 'esac', 'in', 'function',
    'local', 'export', 'return', 'exit', 'echo', 'cd', 'npm', 'npx', 'git', 'node', 'python', 'true', 'false',
  ]),
  powershell: new Set([
    'if', 'else', 'elseif', 'foreach', 'for', 'while', 'switch', 'function', 'param', 'return', 'try',
    'catch', 'finally', 'throw', 'in', 'true', 'false', 'null',
  ]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'AS', 'GROUP', 'BY',
    'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
    'CREATE', 'TABLE', 'ALTER', 'DROP', 'INDEX', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'DISTINCT',
    'select', 'from', 'where', 'join', 'left', 'right', 'inner', 'on', 'as', 'group', 'by', 'order',
    'limit', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create', 'table', 'and', 'or', 'not', 'null',
  ]),
};

const HL_CACHE_MAX_ENTRIES = 400;
/** Code blocks longer than this are highlighted but not remembered (they would hold a lot of memory). */
const HL_CACHE_MAX_CODE_CHARS = 100_000;
const hlCache = new Map<string, string>();

/**
 * Highlighted HTML for a code block, remembered per (language, code): the same blocks are re-highlighted
 * whenever a chat turn re-renders, a long chat is reopened, or markdown re-parses while streaming.
 */
export function highlightCode(code: string, rawLang?: string): string {
  if (!code) return '';
  if (code.length > HL_CACHE_MAX_CODE_CHARS) return highlightCodeUncached(code, rawLang);
  const key = `${normalizeLang(rawLang)}\u0000${code}`;
  const hit = hlCache.get(key);
  if (hit !== undefined) {
    hlCache.delete(key);
    hlCache.set(key, hit); // most recently used last
    return hit;
  }
  const out = highlightCodeUncached(code, rawLang);
  hlCache.set(key, out);
  if (hlCache.size > HL_CACHE_MAX_ENTRIES) hlCache.delete(hlCache.keys().next().value as string);
  return out;
}

/** Test hook. */
export function clearHighlightCache(): void {
  hlCache.clear();
}

function highlightCodeUncached(code: string, rawLang?: string): string {
  const lang = normalizeLang(rawLang);
  if (!code) return '';

  if (lang === 'diff') {
    return code
      .split('\n')
      .map((line) => {
        const esc = escapeHtml(line);
        if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="hl-add">${esc}</span>`;
        if (line.startsWith('-') && !line.startsWith('---')) return `<span class="hl-del">${esc}</span>`;
        if (line.startsWith('@@') || line.startsWith('diff ') || line.startsWith('+++') || line.startsWith('---')) {
          return `<span class="hl-meta">${esc}</span>`;
        }
        return esc;
      })
      .join('\n');
  }

  if (lang === 'json') {
    const escaped = escapeHtml(code);
    return escaped.replace(
      /(&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|\b(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g,
      (m, str: string, colon: string, boolNull: string, num: string) => {
        if (str) {
          return colon
            ? `<span class="hl-prop">${str}</span>${colon}`
            : `<span class="hl-str">${str}</span>`;
        }
        if (boolNull) return `<span class="hl-kw">${boolNull}</span>`;
        if (num) return `<span class="hl-num">${num}</span>`;
        return m;
      }
    );
  }

  if (lang === 'html') {
    const escaped = escapeHtml(code);
    return escaped.replace(
      /(&lt;!--[\s\S]*?--&gt;)|(&lt;\/?[a-zA-Z][\w:-]*)([\s\S]*?)(\/?&gt;)/g,
      (m, comment: string, openTag: string, attrs: string, closeTag: string) => {
        if (comment) return `<span class="hl-com">${comment}</span>`;
        const styledAttrs = (attrs || '').replace(
          /([a-zA-Z_:][\w:.-]*)(\s*=\s*)(&quot;[^&]*?&quot;|'[^']*?')/g,
          '<span class="hl-prop">$1</span>$2<span class="hl-str">$3</span>'
        );
        return `<span class="hl-tag">${openTag}</span>${styledAttrs}<span class="hl-tag">${closeTag}</span>`;
      }
    );
  }

  if (lang === 'css') {
    const escaped = escapeHtml(code);
    return escaped.replace(
      /(\/\*[\s\S]*?\*\/)|(&quot;[^&]*?&quot;|'[^']*?')|(--[\w-]+)|([a-z-]+)(?=\s*:)|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|ms|s)\b)/g,
      (m, com: string, str: string, cssVar: string, prop: string, val: string) => {
        if (com) return `<span class="hl-com">${com}</span>`;
        if (str) return `<span class="hl-str">${str}</span>`;
        if (cssVar) return `<span class="hl-type">${cssVar}</span>`;
        if (prop) return `<span class="hl-prop">${prop}</span>`;
        if (val) return `<span class="hl-num">${val}</span>`;
        return m;
      }
    );
  }

  const keywords = KEYWORDS_BY_LANG[lang] || KEYWORDS_BY_LANG.typescript;
  const usesHashComment = lang === 'python' || lang === 'bash' || lang === 'powershell' || lang === 'yaml';
  const tokenRe = usesHashComment
    ? /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\$[a-zA-Z_][\w]*)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][\w]*\b)/g
    : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][\w]*\b)/g;

  let out = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(code)) !== null) {
    if (match.index > lastIndex) {
      out += escapeHtml(code.slice(lastIndex, match.index));
    }
    const raw = match[0];
    if (match[1]) {
      out += `<span class="hl-com">${escapeHtml(raw)}</span>`;
    } else if (match[2]) {
      out += `<span class="hl-str">${escapeHtml(raw)}</span>`;
    } else if (usesHashComment && match[3]) {
      out += `<span class="hl-prop">${escapeHtml(raw)}</span>`;
    } else if ((usesHashComment && match[4]) || (!usesHashComment && match[3])) {
      out += `<span class="hl-num">${escapeHtml(raw)}</span>`;
    } else {
      const ident = raw;
      if (keywords.has(ident)) {
        out += `<span class="hl-kw">${escapeHtml(ident)}</span>`;
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(ident) && ident.length > 1) {
        out += `<span class="hl-type">${escapeHtml(ident)}</span>`;
      } else {
        const nextChar = code[tokenRe.lastIndex];
        if (nextChar === '(') {
          out += `<span class="hl-fn">${escapeHtml(ident)}</span>`;
        } else {
          out += escapeHtml(ident);
        }
      }
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < code.length) {
    out += escapeHtml(code.slice(lastIndex));
  }
  return out;
}
