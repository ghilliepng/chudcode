/**
 * Which shell commands are heavy (a build or an automated in-game test) for Gaming Mode, and how to
 * wrap one in `chud-heavy`. Only execution counts: the command line is split the way the shell would
 * split it, and only the program of each part is judged, so reading, grepping, editing or diffing
 * `Tools/Build.ps1`, or naming it in a commit message, is never heavy.
 */

export type HeavyKind = 'build' | 'test';
export type HeavyShell = 'bash' | 'powershell' | 'cmd';

export interface HeavyMatch {
  kind: HeavyKind;
  /** Short name of what runs ("Build.ps1", "Unity"). */
  label: string;
  /** The same command line with every heavy part behind `chud-heavy`. */
  wrapped: string;
}

/** Scripts that are heavy wherever they are, with what they do. */
const DEFAULT_SCRIPTS: Readonly<Record<string, HeavyKind>> = {
  'build.ps1': 'build',
  'runhidden.ps1': 'test',
  'runlanes.ps1': 'test',
};

export const HEAVY_DEFAULTS_TEXT =
  'Unity -batchmode, UnrealEditor-Cmd, RunUAT / BuildCookRun, Unreal Build.bat, Build.ps1, RunHidden.ps1 and RunLanes.ps1';

const NAME_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_ .+-]{0,79}$/u;
export const MAX_HEAVY_NAMES = 50;

/** Extra script or program names from Settings: plain file names, no paths and no patterns. */
export function sanitizeHeavyNames(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const v of value) {
    const name = typeof v === 'string' ? v.trim() : '';
    if (!NAME_RE.test(name) || out.some((o) => o.toLowerCase() === name.toLowerCase())) continue;
    out.push(name);
    if (out.length === MAX_HEAVY_NAMES) break;
  }
  return out;
}

// ── Splitting a command line ────────────────────────────────────────────────

interface Word {
  /** Without quotes and escapes. */
  text: string;
  start: number;
  end: number;
  /** Starts with a quote. */
  quoted: boolean;
  /** Holds a variable or a substitution, so `text` is not what the shell will see. */
  variable: boolean;
  /** As written. */
  raw?: string;
}

interface Segment {
  words: Word[];
  /** Commands joined by `|` share a number. */
  pipeline: number;
  /** A here-document it reads. */
  stdin?: string;
}

const MAX_NESTING = 40;
const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\r';

/** Splits `src` into simple commands, in order, including those inside substitutions and blocks. */
function split(src: string, shell: HeavyShell): Segment[] {
  const out: Segment[] = [];
  const bash = shell === 'bash';
  const ps = shell === 'powershell';
  const isCmd = shell === 'cmd';
  let open = 0;
  let pipelines = 0;

  /** Reads commands from `i` up to the closing `until` (or the end); returns the index after it. */
  const scan = (i: number, until: string | null, sink: Segment[]): number => {
    let words: Word[] = [];
    let cur: Word | null = null;
    let skipNext = false;
    let heredocNext: { tabs: boolean } | null = null;
    const heredocs: { delim: string; tabs: boolean }[] = [];
    let pipeline = ++pipelines;
    let pipelineAt = sink.length;

    const word = (at: number): Word => (cur ??= { text: '', start: at, end: at, quoted: false, variable: false });
    const endWord = (at: number) => {
      if (!cur) return;
      cur.end = at;
      cur.raw = src.slice(cur.start, at);
      if (heredocNext) {
        heredocs.push({ delim: cur.text, tabs: heredocNext.tabs });
        heredocNext = null;
      } else if (skipNext) skipNext = false;
      else words.push(cur);
      cur = null;
    };
    const endSegment = (at: number, stdin = '') => {
      endWord(at);
      skipNext = false;
      if (words.length) sink.push({ words, pipeline, ...(stdin ? { stdin } : {}) });
      words = [];
      if (src[at] === '|' && src[at + 1] !== '|' && src[at - 1] !== '|') return;
      pipeline = ++pipelines;
      pipelineAt = sink.length;
    };
    /** A substitution or group: its commands count on their own; the word it stands in is unknown. */
    const nested = (at: number, from: number, close: string, into = sink): number => {
      const w = word(at);
      w.variable = true;
      if (open >= MAX_NESTING) return src.length;
      open++;
      const end = scan(from, close, into);
      open--;
      return end;
    };
    const doubleQuoted = (at: number): number => {
      const w = word(at);
      if (!w.text && w.start === at) w.quoted = true;
      let j = at + 1;
      while (j < src.length) {
        const c = src[j]!;
        if (bash && c === '\\' && /[$`"\\\n]/.test(src[j + 1] ?? '')) {
          if (src[j + 1] !== '\n') w.text += src[j + 1];
          j += 2;
        } else if (ps && c === '`' && j + 1 < src.length) {
          w.text += src[j + 1];
          j += 2;
        } else if (c === '"') {
          if (ps && src[j + 1] === '"') {
            w.text += '"';
            j += 2;
          } else return j + 1;
        } else if (!isCmd && c === '$' && src[j + 1] === '(') {
          j = nested(at, j + 2, ')');
        } else if (bash && c === '`') {
          j = nested(at, j + 1, '`');
        } else {
          if (!isCmd && c === '$' && /[\w{]/.test(src[j + 1] ?? '')) w.variable = true;
          if (isCmd && c === '%') w.variable = true;
          w.text += c;
          j++;
        }
      }
      return j;
    };

    while (i < src.length) {
      const c = src[i]!;
      const next = src[i + 1] ?? '';
      if (until !== null && c === until) {
        endSegment(i);
        return i + 1;
      }
      if (c === '\n') {
        endWord(i);
        const eolAt = i++;
        let stdin = '';
        for (const h of heredocs.splice(0)) {
          while (i < src.length) {
            const eol = src.indexOf('\n', i);
            const line = src.slice(i, eol < 0 ? src.length : eol).replace(/\r$/, '');
            i = eol < 0 ? src.length : eol + 1;
            if ((h.tabs ? line.replace(/^\t+/, '') : line) === h.delim) break;
            stdin += line + '\n';
          }
        }
        // PowerShell carries on after a trailing comma.
        if (!(ps && words.at(-1)?.text.endsWith(','))) endSegment(eolAt, stdin);
        continue;
      }
      if (isSpace(c)) {
        endWord(i);
        i++;
        continue;
      }
      if (!cur && c === '#' && !isCmd) {
        while (i < src.length && src[i] !== '\n') i++;
        continue;
      }
      if (bash && !cur && c === '[' && next === '[' && isSpace(src[i + 2] ?? '')) {
        // A test: what stands in it is compared, not run.
        const close = src.slice(i).search(/\s\]\]/);
        word(i).text = '[[';
        i += close < 0 ? 2 : close + 3;
        endWord(i);
        continue;
      }
      if (ps && c === '<' && next === '#') {
        endWord(i);
        const close = src.indexOf('#>', i + 2);
        i = close < 0 ? src.length : close + 2;
        continue;
      }
      if (ps && c === '@' && (next === "'" || next === '"')) {
        const w = word(i);
        w.quoted = true;
        const close = src.indexOf('\n' + next + '@', i + 2);
        w.text += src.slice(i + 2, close < 0 ? src.length : close).trim();
        i = close < 0 ? src.length : close + 3;
        continue;
      }
      if (c === "'" && !isCmd) {
        const ansi = bash && src[i - 1] === '$' && (cur as Word | null)?.text.endsWith('$');
        const w = word(i);
        if (ansi) w.text = w.text.slice(0, -1);
        else if (!w.text && w.start === i) w.quoted = true;
        i++;
        while (i < src.length) {
          if (ansi && src[i] === '\\') {
            w.text += src[i + 1] ?? '';
            i += 2;
          } else if (src[i] === "'") {
            if (ps && src[i + 1] === "'") {
              w.text += "'";
              i += 2;
            } else break;
          } else w.text += src[i++];
        }
        i++;
        continue;
      }
      if (c === '"') {
        i = doubleQuoted(i);
        continue;
      }
      if ((bash && c === '\\') || (ps && c === '`') || (isCmd && c === '^')) {
        if (next === '\n') i += 2;
        else if (next === '\r' && src[i + 2] === '\n') i += 3;
        else {
          word(i).text += next;
          i += 2;
        }
        continue;
      }
      if (!isCmd && c === '$' && next === '(') {
        i = nested(i, i + 2, ')');
        continue;
      }
      if (!isCmd && c === '$' && next === '{') {
        const w = word(i);
        const close = src.indexOf('}', i);
        const stop = close < 0 ? src.length : close + 1;
        w.text += src.slice(i, stop);
        w.variable = true;
        i = stop;
        continue;
      }
      if (bash && c === '`') {
        i = nested(i, i + 1, '`');
        continue;
      }
      if (bash && c === '(' && !cur && /(^|[\s;])case\s[^;]*\sin\s*$|;;&?\s*$|;&\s*$/.test(src.slice(Math.max(0, i - 200), i))) {
        // `(a|b)` before a `case` branch
        const close = src.indexOf(')', i);
        words = [];
        i = close < 0 ? src.length : close + 1;
        continue;
      }
      if (c === '(') {
        // Bash `name=(...)` is a list of values, not commands.
        const list: boolean = bash && /=$/.test((cur as Word | null)?.text ?? '');
        i = nested(i, i + 1, ')', list ? [] : sink);
        continue;
      }
      if (c === '>' || c === '<') {
        if (bash && next === '(') {
          i = nested(i, i + 2, ')');
          continue;
        }
        if (cur && /^(\d+|\*)$/.test((cur as Word).text) && !(cur as Word).quoted) cur = null;
        else endWord(i);
        if (bash && src.startsWith('<<', i) && src[i + 2] !== '<') {
          const tabs = src[i + 2] === '-';
          heredocNext = { tabs };
          i += tabs ? 3 : 2;
          continue;
        }
        i++;
        while (/[<>&|]/.test(src[i] ?? '') && !(src[i] === '|' && src[i - 1] !== '>')) i++;
        skipNext = true;
        continue;
      }
      if (c === '&') {
        if (bash && next === '>') {
          endWord(i);
          i += src[i + 2] === '>' ? 3 : 2;
          skipNext = true;
          continue;
        }
        const callable = !cur && (!words.length || /^(=|\+=|return)$/.test(words.at(-1)!.text));
        if (ps && next !== '&' && callable) {
          words.push({ text: '&', start: i, end: i + 1, quoted: false, variable: false });
          i++;
          continue;
        }
        endSegment(i);
        i++;
        continue;
      }
      if (c === '|' || c === ')' || (c === ';' && !isCmd) || (ps && (c === '{' || c === '}'))) {
        endWord(i);
        // `a|b)` in a bash `case` and `a {` in a PowerShell `switch` are patterns.
        if (bash && c === ')') {
          words = [];
          sink.length = pipelineAt;
        } else if (c === '{' && words.length === 1) words = [];
        endSegment(i);
        i++;
        continue;
      }
      const w = word(i);
      if ((!isCmd && c === '$' && /[\w?]/.test(next)) || (isCmd && c === '%')) w.variable = true;
      w.text += c;
      i++;
    }
    endSegment(i);
    return i;
  };
  scan(0, null, out);
  return out;
}

// ── Judging one command ─────────────────────────────────────────────────────

interface Found {
  kind: HeavyKind;
  label: string;
}

/**
 * Where the wrapper goes: `at`..`from` (a call operator) is replaced by it, and `from`..`to` is a script
 * PowerShell was asked to run directly. `whole`: the heavy part sits in something only the shell itself
 * can run, so the entire command line is wrapped.
 */
type SegmentHit = Found & ({ at: number; from: number; to: number } | { whole: true });

export const baseName = (p: string) => p.replace(/["']/g, '').split(/[\\/]/).pop()!.trim();
export const bare = (name: string) => name.toLowerCase().replace(/\.(exe|com|cmd|bat|sh)$/, '');
const ASSIGN_RE = /^([A-Za-z_]\w*)\+?=/;
const BASH_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{', 'time', 'exec', 'command', 'builtin']);
/** Programs that run the program named after them. */
const PREFIXES = new Set(['timeout', 'nohup', 'nice', 'env', 'sudo', 'winpty', 'stdbuf', 'setsid']);
export const INTERPRETERS = new Set(['python', 'python3', 'py', 'node', 'deno', 'bun', 'ruby', 'perl', 'dotnet', 'tsx', 'npx', 'uv']);
const PLATFORM_RE = /^(win64|win32|linux|linuxarm64|mac|android|ios|hololens|xsx|xb1|ps4|ps5|switch)$/i;
const CONFIG_RE = /^(debug|debuggame|development|test|shipping)$/i;
const READERS = /^(rg|grep|findstr|git|sed|awk|ag)$/;
const SHELLS = /^(powershell|pwsh|cmd|bash|sh|zsh|dash)$/;
/** `name=(...)` in bash, `$name = @(...)` in PowerShell: a list of arguments, used further on. */
const LIST_RE = /(?:^|[\s;])\$?(\w+)\s*\+?=\s*(?:\[[\w.]+(?:\[\])?\])?\s*@?\(/g;
const MAX_LIST = 5_000;
/** What `-File` would hand a script differently than PowerShell itself: lists, `-Switch:value`, splats and variables. */
const PS_ONLY_ARG = /[,$]|^-\w+:|^@/;
const MAX_DEPTH = 5;

export const customKind = (name: string): HeavyKind => (/test|run|play|soak|smoke|lane/i.test(name) ? 'test' : 'build');

/** Of those, the ones that only start others and wait for them: each of those takes its own turn. */
export const ORCHESTRATORS = new Set(['runlanes.ps1']);

/** Is a script or program of this name heavy? */
export function namedHeavy(file: string, extra: readonly string[]): { kind: HeavyKind; label: string } | null {
  const lower = file.toLowerCase();
  if (Object.hasOwn(DEFAULT_SCRIPTS, lower)) return { kind: DEFAULT_SCRIPTS[lower]!, label: file };
  const name = extra.find((n) => n.toLowerCase() === lower || n.toLowerCase() === bare(lower));
  return name ? { kind: customKind(name), label: file } : null;
}

class Judge {
  private readonly vars = new Map<string, string>();
  /** `own`: only scripts the shell runs in its own process count, not the programs it starts. */
  constructor(
    private readonly extra: readonly string[],
    private readonly own = false
  ) {}

  /** Remembers the argument lists a command line builds first. */
  learn(src: string): void {
    for (const m of src.matchAll(LIST_RE)) {
      const name = m[1]!.toLowerCase();
      const from = m.index + m[0].length;
      let end = from;
      for (let deep = 1; end < src.length && end - from < MAX_LIST; end++) {
        if (src[end] === '(') deep++;
        else if (src[end] === ')' && --deep === 0) break;
      }
      this.vars.set(name, `${this.vars.get(name) ?? ''} ${src.slice(from, end).replace(/["'()]/g, ' ')}`.trim());
    }
  }

  /** `$list`, `@list` and `${list[@]}` stand for what was put in them. */
  private expand(args: Word[]): Word[] {
    return args.flatMap((a) => {
      const name = /^(?:[$@](\w+)|\$\{(\w+)(?:\[[@*]\])?\})$/.exec(a.text);
      const value = name && this.vars.get((name[1] ?? name[2])!.toLowerCase());
      return value ? value.split(/[\s,]+/).filter(Boolean).map((text) => ({ ...a, text, variable: false })) : [a];
    });
  }

  /** The first heavy command in `text`, or null. */
  inside(text: string, shell: HeavyShell, depth: number): Found | null {
    if (depth > MAX_DEPTH) return null;
    this.learn(text);
    for (const seg of split(text, shell)) {
      const hit = this.segment(seg, shell, depth);
      if (hit) return hit;
    }
    return null;
  }

  segment(seg: Segment, shell: HeavyShell, depth: number): SegmentHit | null {
    const w = seg.words;
    let k = 0;
    let at = -1;
    let call = false;
    if (shell === 'powershell') {
      if (/^(\[[\w.[\]]+\])?\$[\w:]+$/.test(w[0]?.text ?? '') && /^\+?=$/.test(w[1]?.text ?? '')) {
        if (w[2] && !w[2].variable) this.vars.set(w[0]!.text.replace(/^\[.*\]/, '').slice(1).toLowerCase(), w[2].text);
        k = 2;
      }
      if (/^return$/i.test(w[k]?.text ?? '')) k++;
      if ((w[k]?.text === '&' || w[k]?.text === '.') && !w[k]!.quoted) {
        call = true;
        at = w[k]!.start;
        k++;
      }
      // A quoted string or a variable on its own is a value; only `&` or `.` runs it.
      if ((w[k]?.quoted || w[k]?.variable) && !call) return null;
    } else if (shell === 'bash') {
      for (; k < w.length; k++) {
        const set = w[k]!.quoted ? null : ASSIGN_RE.exec(w[k]!.text);
        if (set && !w[k]!.variable) this.vars.set(set[1]!.toLowerCase(), w[k]!.text.slice(set[0].length));
        if (!set && !BASH_KEYWORDS.has(w[k]!.text)) break;
      }
      while (k > 0 && k < w.length && w[k]!.text.startsWith('-')) k++;
      // `name() { command`
      if (w[k]?.raw?.endsWith('()')) {
        if (w[k + 1]?.text === '{') k += 2;
      } else if (w[k + 1]?.raw === '()' && w[k + 2]?.text === '{') k += 3;
    } else if (/^@?call$/i.test(w[0]?.text ?? '')) k = 1;

    const program = w[k];
    if (!program) return null;
    if (at < 0) at = program.start;
    let p = k;
    for (let hops = 0; hops < 4 && PREFIXES.has(bare(baseName(w[p]?.text ?? ''))); hops++) {
      const prefix = bare(baseName(w[p]!.text));
      p++;
      while (
        p < w.length &&
        (w[p]!.text.startsWith('-') || ASSIGN_RE.test(w[p]!.text) || ((prefix === 'timeout' || prefix === 'nice') && /^\d/.test(w[p]!.text)))
      ) {
        p++;
      }
    }
    if (!w[p]) return null;

    const args = this.expand(w.slice(p + 1));
    const name = bare(baseName(w[p]!.text));
    // Things only the shell itself runs: they can't stand behind chud-heavy as they are.
    if (shell === 'powershell' && /^(start-process|saps|start)$/.test(name)) return this.startProcess(args, depth);
    if (shell === 'powershell' && /^(invoke-expression|iex)$/.test(name)) {
      const hit = this.inside(args.map((a) => a.text).join(' '), 'powershell', depth + 1);
      return hit && { ...hit, whole: true };
    }
    if (shell === 'bash' && name === 'eval') {
      const hit = this.inside(args.map((a) => a.text).join(' '), 'bash', depth + 1);
      return hit && { ...hit, whole: true };
    }
    if (name === 'start') {
      if (this.own) return null;
      let s = 0;
      while (s < args.length && (/^\/\/?\w/.test(args[s]!.text) || (s === 0 && args[s]!.quoted))) s++;
      const hit = args[s] ? this.program(args[s]!, args.slice(s + 1), shell, depth) : null;
      return hit && { ...hit, whole: true };
    }
    // A shell fed from a here-document
    const fed = seg.stdin && SHELLS.test(name) && name !== 'cmd' && args.every((a) => a.text.startsWith('-') || /^(bypass|unrestricted)$/i.test(a.text));
    const hit =
      this.program(w[p]!, args, shell, depth) ?? (fed ? this.inside(seg.stdin!, /^p/.test(name) ? 'powershell' : 'bash', depth + 1) : null);
    if (!hit) return null;
    const script = shell === 'powershell' && p === k && /\.ps1$/i.test(this.resolve(program));
    if (script && w.slice(p + 1).some((a) => PS_ONLY_ARG.test((a.raw ?? a.text).replace(/'[^']*'|"[^"]*"/g, '')))) return { ...hit, whole: true };
    return { ...hit, at, from: program.start, to: script ? program.end : program.start };
  }

  private startProcess(args: Word[], depth: number): SegmentHit | null {
    if (this.own) return null;
    let file: Word | null = null;
    const rest: Word[] = [];
    for (let i = 0; i < args.length; i++) {
      const t = args[i]!.text;
      if (/^-(filepath|path)$/i.test(t)) file = args[++i] ?? null;
      else if (/^-(argumentlist|args)$/i.test(t)) continue;
      else if (/^-(workingdirectory|windowstyle|verb|redirect\w+|credential)$/i.test(t)) i++;
      else if (/^-(wait|passthru|nonewwindow|loaduserprofile|usenewenvironment)$/i.test(t)) continue;
      else if (!file) file = args[i]!;
      else rest.push(args[i]!);
    }
    if (!file) return null;
    const list = rest.flatMap((r) => r.text.split(/[\s,]+/).filter(Boolean).map((text) => ({ ...r, text: text.replace(/^["']|["']$/g, '') })));
    const hit = this.program(file, list, 'powershell', depth + 1);
    return hit && { ...hit, whole: true };
  }

  private resolve(word: Word): string {
    if (!word.variable) return word.text;
    const name = /^\$\{?([\w:]+)\}?$/.exec(word.text)?.[1];
    return (name && this.vars.get(name.toLowerCase())) || word.text;
  }

  /** Is running `program args` heavy? */
  private program(program: Word, args: Word[], shell: HeavyShell, depth: number): Found | null {
    const text = this.resolve(program);
    const file = baseName(text);
    const name = bare(file);
    if (name === 'chud-heavy' || name === 'chud-heavy.ps1') return null; // it takes the turn itself
    const has = (re: RegExp) => args.some((a) => re.test(a.text));

    const script = namedHeavy(file, this.extra);
    if (this.own && (ORCHESTRATORS.has(file.toLowerCase()) || !(shell === 'powershell' ? /\.ps1$/i : /^[^.]*$|\.(bat|cmd)$/i).test(file))) return null;
    if (script) return script;
    if (has(/^--?batchmode$/i) && !READERS.test(name) && !SHELLS.test(name) && !INTERPRETERS.has(name) && (/^unity/.test(name) || /\.exe$/i.test(file) || (program.variable && text === program.text))) {
      return { kind: has(/^--?run(editor)?tests$/i) || !(/^unity/.test(name) || program.variable) ? 'test' : 'build', label: /^\$|^$/.test(file) ? 'Unity' : file };
    }
    if (/^(unrealeditor|ue4editor)(-[\w-]+)?-cmd$/.test(name)) {
      return { kind: has(/automation|^-game$|runtest/i) ? 'test' : 'build', label: file };
    }
    if (name === 'runuat' || (/^automationtool(\.dll)?$/.test(name) && has(/^buildcookrun$/i))) return { kind: 'build', label: file };
    if (/^build\.(bat|sh)$/i.test(file) && (/batchfiles[\\/]/i.test(text) || (has(PLATFORM_RE) && has(CONFIG_RE)))) {
      return { kind: 'build', label: file };
    }
    if (this.own) return null;

    if (name === 'powershell' || name === 'pwsh') return this.powershell(name, args, depth);
    if (name === 'cmd') {
      const c = args.findIndex((a) => /^\/\/?[ckr]$/i.test(a.text));
      return c < 0 ? null : this.inside(cmdLine(args.slice(c + 1)), 'cmd', depth + 1);
    }
    if (/^(bash|sh|zsh|dash)$/.test(name)) {
      const c = args.findIndex((a) => !/^[-+]/.test(a.text) || /^-[a-z]*c$/.test(a.text));
      if (c < 0) return null;
      if (/^-[a-z]*c$/.test(args[c]!.text)) return args[c + 1] ? this.inside(args[c + 1]!.text, 'bash', depth + 1) : null;
      return this.program(args[c]!, args.slice(c + 1), shell, depth + 1);
    }
    if (INTERPRETERS.has(name)) {
      const first = args.findIndex((a) => !a.text.startsWith('-') && !(name === 'uv' && a.text === 'run'));
      if (first < 0 || depth > MAX_DEPTH) return null;
      return this.program(args[first]!, args.slice(first + 1), shell, depth + 1);
    }
    return null;
  }

  private powershell(name: string, args: Word[], depth: number): Found | null {
    for (let i = 0; i < args.length; i++) {
      const t = args[i]!.text.toLowerCase().replace(/^\/(?=[a-z]+$)/, '-');
      const rest = args.slice(i + 1);
      if (/^-f(i(le?)?)?$/.test(t)) return rest[0] ? this.program(rest[0], rest.slice(1), 'powershell', depth + 1) : null;
      if (/^-c(o\w*)?$/.test(t) && !t.startsWith('-config')) return this.inside(rest.map((a) => a.text).join(' '), 'powershell', depth + 1);
      if (/^-e(c|n\w*)?$/.test(t)) return this.inside(decodeUtf16(rest[0]?.text ?? ''), 'powershell', depth + 1);
      if (/^-(ex\w*|ep|w|win\w*|wo\w*|wd|o\w*|if|in\w*|v\w*|config\w*|psc\w*|custompipename|settingsfile)$/.test(t)) i++;
      else if (!t.startsWith('-')) {
        const line = args.slice(i);
        return name === 'pwsh' && /\.ps1$/i.test(line[0]!.text)
          ? this.program(line[0]!, line.slice(1), 'powershell', depth + 1)
          : this.inside(line.map((a) => a.text).join(' '), 'powershell', depth + 1);
      }
    }
    return null;
  }
}

/** What `cmd /c` runs: one quoted argument is a whole command line, unless it is just a path. */
function cmdLine(args: Word[]): string {
  const quote = (t: string) => (/\s/.test(t) ? `"${t}"` : t);
  if (args.length !== 1) return args.map((a) => quote(a.text)).join(' ');
  const t = args[0]!.text;
  return /^([a-z]:)?[\\/.][^&|"<>]*\.(exe|com|bat|cmd)$/i.test(t) && !/\s[-/]/.test(t) ? quote(t) : t;
}

export function decodeUtf16(b64: string): string {
  try {
    const raw = atob(b64);
    let out = '';
    for (let i = 0; i + 1 < raw.length; i += 2) out += String.fromCharCode(raw.charCodeAt(i) | (raw.charCodeAt(i + 1) << 8));
    return out;
  } catch {
    return '';
  }
}

/**
 * The heavy script a shell with this command line runs in its own process. What it starts as a program
 * doesn't count: that is judged when it starts (heavyLaunch.ts).
 */
export function heavyScriptWithin(text: string, shell: 'powershell' | 'cmd', extraNames: readonly string[]): { kind: HeavyKind; label: string } | null {
  if (text.length > MAX_COMMAND) return null;
  const hit = new Judge(extraNames, true).inside(text, shell, 0);
  return hit && { kind: hit.kind, label: hit.label };
}

/** Longer than any command worth judging; a hook must stay quick. */
const MAX_COMMAND = 100_000;

/**
 * The heavy part of a command line and how to run it through `chud-heavy`, or null when nothing in it
 * is heavy (or it already goes through chud-heavy).
 */
export function findHeavyCommand(command: string, shell: 'bash' | 'powershell', extraNames: readonly string[] = []): HeavyMatch | null {
  if (!command || command.length > MAX_COMMAND) return null;
  let line = command;
  let first: Found | null = null;
  // Each round wraps one part, which then no longer counts.
  for (let round = 0; round < 10; round++) {
    const judge = new Judge(extraNames);
    judge.learn(line);
    let hit: SegmentHit | null = null;
    let pipeline = 0;
    for (const seg of split(line, shell)) {
      if (hit && seg.pipeline !== pipeline) continue;
      const found = judge.segment(seg, shell, 0);
      if (!found) continue;
      // Two in one pipeline run at the same time: one turn for both, or the first would wait for the second.
      if (hit) {
        hit = { kind: hit.kind, label: hit.label, whole: true };
        break;
      }
      hit = found;
      pipeline = seg.pipeline;
    }
    if (!hit) break;
    first ??= { kind: hit.kind, label: hit.label };
    const prefix = `chud-heavy run --kind ${hit.kind} -- `;
    if ('whole' in hit) {
      const named = /^[\w.-]+$/.test(hit.label) ? prefix.replace('-- ', `--label ${hit.label} -- `) : prefix;
      line =
        shell === 'bash'
          ? `${named}bash -c '${line.replace(/'/g, `'\\''`)}'`
          : `${named}powershell -NoProfile -ExecutionPolicy Bypass -Command '${line.replace(/'/g, "''")}${/[#\n]/.test(line) ? '\n' : '; '}exit $LASTEXITCODE'`;
      break;
    }
    line =
      line.slice(0, hit.at) +
      prefix +
      (hit.to > hit.from ? 'powershell -NoProfile -ExecutionPolicy Bypass -File ' : '') +
      line.slice(hit.from);
  }
  return first && { ...first, wrapped: line };
}

/** Name to show for a wrapped command that has no --label. */
export function heavyLabel(argv: readonly string[]): string {
  const named = argv.find((a) => /\.(ps1|bat|cmd|sh|py|m?js)$/i.test(a)) ?? argv[0] ?? '';
  return baseName(named).slice(0, 80);
}
