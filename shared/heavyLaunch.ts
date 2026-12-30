/**
 * Is a process that just started a build or an automated in-game test? Judged by what Windows says about
 * it: its program, its command line, the desktop it draws on and what lies beside it. Gaming Mode's gate
 * (electron/heavyKeeper.ts) asks this for every candidate a chat starts, whatever script started it.
 *
 * Scripts come first, so that a script's own time limits haven't begun while it waits. The engines and
 * the built games are there for scripts nobody knows.
 */
import { INTERPRETERS, ORCHESTRATORS, bare, baseName, customKind, decodeUtf16, heavyScriptWithin, namedHeavy, type HeavyKind } from './heavyCommand';

export interface Launch {
  /** Full path of the program. */
  image: string;
  /** The same of the process that started it, '' when that is gone. */
  parentImage: string;
  command: string;
  /** "WinSta0\\Default" is the one the user sees. */
  desktop: string;
  /** A built game lies there (Unity, Unreal or Godot). */
  game: boolean;
}

export interface LaunchVerdict {
  /** `wrapper`: chud-heavy itself, which asks for its turn on its own. */
  what: 'script' | 'program' | 'wrapper';
  kind: HeavyKind;
  label: string;
}

const SHELLS = ['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'dash', 'zsh'];
const isUnity = (name: string) => name === 'unity';
const isUnreal = (name: string) => /^(unrealeditor|ue4editor)(-|$)/.test(name);

/** Switches of a game or an engine that nobody plays with. */
const AUTOMATED = new Set(['batchmode', 'nographics', 'headless', 'unattended', 'nullrhi', 'renderoffscreen', 'buildmachine', 'benchmark', 'autoplay', 'soak', 'smoke']);
const TEST_SWITCH = /^(ch|run|auto|smoke|soak|self|perf|load|stress|unit|integration|playmode|editmode|editor|run-?editor)?-?tests?$/;
const UNITY_BATCH = /^(quit|executemethod|build\w*player)$/;

/** Splits a command line the way Windows programs do. */
export function splitArgs(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === ' ' || line[i] === '\t') i++;
    if (i >= line.length) break;
    let text = '';
    let quoted = false;
    for (; i < line.length; i++) {
      const c = line[i]!;
      if (c === '\\') {
        let n = 1;
        while (line[i + n] === '\\') n++;
        if (line[i + n] === '"') {
          text += '\\'.repeat(n >> 1);
          if (n % 2) text += '"';
          i += n % 2 ? n : n - 1;
        } else {
          text += '\\'.repeat(n);
          i += n - 1;
        }
      } else if (c === '"') {
        // The program's own path knows no escapes, and "" inside quotes is a quote.
        if (quoted && out.length && line[i + 1] === '"') {
          text += '"';
          i++;
        } else quoted = !quoted;
      } else if (!quoted && (c === ' ' || c === '\t')) break;
      else text += c;
    }
    out.push(text);
  }
  return out;
}

const switchName = (a: string) => (/^--?[a-z]/i.test(a) ? a.replace(/^--?/, '').split(/[=:]/)[0]!.toLowerCase() : '');

const automated = (args: readonly string[]) =>
  args.some((a, i) => {
    const s = switchName(a);
    return AUTOMATED.has(s) || TEST_SWITCH.test(s) || (s === 'execcmds' && /automation/i.test(a + (args[i + 1] ?? '')));
  });

/** UnrealBuildTool also answers questions and writes project files: seconds, not a build. */
const notABuild = (args: readonly string[]) => args.some((a) => /^-projectfiles/i.test(a) || /^-mode=(?!build\b|test\b)/i.test(a));

export function classifyLaunch(p: Launch, extraNames: readonly string[] = [], wrapperExe = ''): LaunchVerdict | null {
  const file = baseName(p.image);
  const name = bare(file);
  const args = splitArgs(p.command).slice(1);
  const verdict = (what: LaunchVerdict['what'], hit: { kind: HeavyKind; label: string } | null): LaunchVerdict | null =>
    hit && !ORCHESTRATORS.has(hit.label.toLowerCase()) ? { what, kind: hit.kind, label: hit.label } : null;

  if (wrapperExe && file.toLowerCase() === baseName(wrapperExe).toLowerCase()) {
    const at = args.findIndex((a) => /(^|[\\/])chud-heavy\.cjs$/i.test(a));
    return at >= 0 && args[at + 1] !== 'status' ? { what: 'wrapper', kind: 'build', label: 'chud-heavy' } : null;
  }

  // ── Scripts, judged at the shell that runs them ──
  if (name === 'powershell' || name === 'pwsh') return verdict('script', powershellScript(name, args, extraNames));
  if (name === 'cmd') {
    const c = /\s\/[ckr](?=[\s"])\s*(.*)$/is.exec(p.command);
    if (!c) return null;
    let line = c[1]!.trim();
    // cmd drops the outer pair of quotes: "" "a b.bat" x "" and "a b.bat x"
    if (line.startsWith('"') && line.endsWith('"') && (line.slice(1, -1).includes('"') || !/^"[^"]+\.(bat|cmd)"$/i.test(line))) line = line.slice(1, -1);
    const hit = heavyScriptWithin(line, 'cmd', extraNames);
    return hit && /^build\.bat$/i.test(hit.label) && notABuild(args.flatMap((a) => a.split(/\s+/))) ? null : verdict('script', hit);
  }
  if (SHELLS.includes(name) || INTERPRETERS.has(name)) {
    if (name === 'dotnet') {
      const tool = args.find((a) => /(^|[\\/])(automationtool|unrealbuildtool)\.dll$/i.test(a));
      if (tool) return notABuild(args) ? null : { what: 'program', kind: 'build', label: baseName(tool) };
    }
    const first = args.findIndex((a) => !/^[-+]/.test(a) && !(name === 'uv' && a === 'run'));
    // `bash -c "..."`: what it runs are processes of their own.
    if (first < 0 || (SHELLS.includes(name) && args.slice(0, first).some((a) => /^-[a-z]*c$/.test(a)))) return null;
    const script = baseName(args[first]!);
    return verdict('script', bare(script) === 'runuat' ? { kind: 'build', label: script } : namedHeavy(script, extraNames));
  }

  // ── Engines and games ──
  const program = (kind: HeavyKind): LaunchVerdict => ({ what: 'program', kind, label: file });
  const parent = bare(baseName(p.parentImage));
  const hidden = !/^(|default)$/i.test(p.desktop.split('\\').pop()!.trim());
  if (isUnity(name)) {
    // An editor's own import workers run with -batchmode too: they belong to it.
    if (isUnity(parent) || args.some((a) => /^AssetImportWorker/i.test(a))) return null;
    if (!hidden && !automated(args) && !args.some((a) => UNITY_BATCH.test(switchName(a)))) return null;
    return program(args.some((a) => TEST_SWITCH.test(switchName(a))) ? 'test' : 'build');
  }
  if (isUnreal(name)) {
    if (isUnreal(parent)) return null;
    if (!/-cmd$/.test(name) && !hidden && !automated(args) && !args.some((a) => /^-run=/i.test(a))) return null;
    return program(args.some((a) => /automation|^-game$|runtest/i.test(a)) ? 'test' : 'build');
  }
  if (name === 'unrealbuildtool' || name === 'automationtool') return notABuild(args) ? null : program('build');
  const named = extraNames.find((n) => bare(n) === name && !/\.\w+$/.test(n.replace(/\.exe$/i, '')));
  if (named) return program(customKind(named));
  return p.game && (hidden || automated(args)) ? program('test') : null;
}

function powershellScript(name: string, args: readonly string[], extra: readonly string[]): { kind: HeavyKind; label: string } | null {
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.toLowerCase().replace(/^\/(?=[a-z]+$)/, '-');
    const rest = args.slice(i + 1);
    if (/^-f(i(le?)?)?$/.test(t)) return rest[0] ? namedHeavy(baseName(rest[0]), extra) : null;
    if (/^-c(o\w*)?$/.test(t) && !t.startsWith('-config')) return heavyScriptWithin(rest.join(' '), 'powershell', extra);
    if (/^-e(c|n\w*)?$/.test(t)) return heavyScriptWithin(decodeUtf16(rest[0] ?? ''), 'powershell', extra);
    if (/^-(ex\w*|ep|w|win\w*|wo\w*|wd|o\w*|if|in\w*|v\w*|config\w*|psc\w*|custompipename|settingsfile)$/.test(t)) i++;
    else if (!t.startsWith('-')) {
      return name === 'pwsh' && /\.ps1$/i.test(args[i]!) ? namedHeavy(baseName(args[i]!), extra) : heavyScriptWithin(args.slice(i).join(' '), 'powershell', extra);
    }
  }
  return null;
}

/**
 * What the native side stops at its start for a closer look: `always` by name, and `hosts` only when one
 * of `words` stands in their command line, so ordinary shells and tools are never held up. (Built games
 * have any name; it knows them by the files beside them.) `*` at the end: any name that begins so.
 */
export function gateLists(extraNames: readonly string[], wrapperExe: string): { hosts: string[]; always: string[]; words: string[] } {
  const extra = extraNames.map(bare);
  return {
    hosts: [...SHELLS, 'dotnet', ...(extra.length ? [...INTERPRETERS].filter((n) => n !== 'dotnet') : []), ...(wrapperExe ? [bare(baseName(wrapperExe))] : [])],
    always: ['unity', 'unrealeditor*', 'ue4editor*', 'unrealbuildtool', 'automationtool', ...extra.filter((n) => !n.includes('.'))],
    // -EncodedCommand hides its text: always worth a look.
    words: ['chud-heavy.cjs', 'runhidden.ps1', 'build.ps1', 'runuat', 'build.bat', 'batchfiles', 'automationtool', 'unrealbuildtool', ' -enc', ' -en ', ' -ec ', ' -e ', ' /enc', ...extra],
  };
}
