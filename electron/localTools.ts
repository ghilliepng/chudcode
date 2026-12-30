// Tools for the direct Local Qwen chat (Unsloth Studio etc.): files and shell, confined to the chat's
// project folder. File tools cannot leave the folder (symlinks and ".." are resolved first); the shell
// tool starts in it and is gated by the session's permission mode.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import type { PermissionMode } from '../shared/types';

export type ToolKind = 'read' | 'edit' | 'exec';

export interface LocalToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

const obj = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  properties,
  required,
});

export const LOCAL_TOOLS: LocalToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List the files and folders in a directory of the project.',
      parameters: obj({ path: { type: 'string', description: 'Folder, relative to the project root. Default: the root.' } }, []),
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file with line numbers. Use offset/limit for big files.',
      parameters: obj(
        {
          path: { type: 'string' },
          offset: { type: 'integer', description: 'First line to read (1-based).' },
          limit: { type: 'integer', description: 'Max lines (default 2000).' },
        },
        ['path']
      ),
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search file contents with a regular expression. Returns file:line: text.',
      parameters: obj(
        {
          pattern: { type: 'string', description: 'JavaScript regular expression.' },
          path: { type: 'string', description: 'Folder or file to search. Default: the root.' },
          glob: { type: 'string', description: 'Only files whose name ends with this, e.g. ".ts".' },
        },
        ['pattern']
      ),
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create a file or overwrite it completely. Parent folders are created.',
      parameters: obj({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace one exact piece of text in a file. old_string must appear exactly once.',
      parameters: obj(
        { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } },
        ['path', 'old_string', 'new_string']
      ),
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a PowerShell command in the project root and return its output (stdout + stderr).',
      parameters: obj(
        {
          command: { type: 'string' },
          timeout_seconds: { type: 'integer', description: 'Default 60, max 300.' },
        },
        ['command']
      ),
    },
  },
];

export const TOOL_KIND: Record<string, ToolKind> = {
  list_dir: 'read',
  read_file: 'read',
  search_files: 'read',
  write_file: 'edit',
  edit_file: 'edit',
  run_command: 'exec',
};

/** What a permission mode does with a tool: run it, ask the user first, or refuse it. */
export function toolPolicy(mode: PermissionMode | undefined, tool: string): 'allow' | 'ask' | 'deny' {
  const kind = TOOL_KIND[tool];
  if (!kind) return 'deny';
  if (kind === 'read') return 'allow';
  if (mode === 'plan') return 'deny';
  if (mode === 'manual') return 'ask';
  if (mode === 'acceptEdits') return kind === 'edit' ? 'allow' : 'ask';
  return 'allow'; // auto
}

const MAX_OUT = 30_000;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'dist-electron', 'dist-mobile', 'release', '.out']);
/** Generated or huge folders search_files never walks (Unity, Unreal, .NET, logs); matched case-insensitively. */
const SEARCH_SKIP_DIRS = [
  ...SKIP_DIRS,
  'library',
  'temp',
  'obj',
  'intermediate',
  'build',
  'builds',
  'logs',
  'deriveddatacache',
  '.vs',
];
/** search_files budgets: it runs in a worker that is terminated when any of these runs out. */
const SEARCH_TIME_MS = 15_000;
const SEARCH_MAX_BYTES = 200 * 1024 * 1024;
const SEARCH_MAX_FILES = 50_000;
const SEARCH_MAX_FILE_BYTES = 1_000_000;
const SEARCH_MAX_PATTERN = 1000;
const SEARCH_MAX_LINE = 4000;
const SEARCH_MAX_HITS = 100;

function clip(s: string, max = MAX_OUT): string {
  return s.length > max ? `${s.slice(0, max)}\n… [output cut: ${s.length - max} more characters]` : s;
}

/**
 * Lexical check of a tool path, before anything touches the disk: network/device paths
 * (`\\host`, `//host`, `/\host`, `\\?\`, `\\.\`), rooted (`\x`, `/x`) and drive-relative (`C:x`) paths
 * are refused, since even a stat of a UNC path sends the user's NTLM hash to that host. A full
 * `C:\...` path is only accepted when it already lies inside the root (as text), and is returned
 * relative to it.
 */
export function lexicalToolPath(root: string, p: string): string {
  const raw = p.trim();
  const outside = () => new Error(`"${p}" is outside the project folder (${root}). Use a path relative to the project root.`);
  if (raw.includes('\0')) throw outside();
  if (/^[\\/]{2}/.test(raw)) throw outside(); // UNC, \\?\ and \\.\ device paths, mixed slashes
  if (/^[a-zA-Z]:/.test(raw)) {
    if (!/^[a-zA-Z]:[\\/]/.test(raw)) throw outside(); // drive-relative: C:foo
    // win32.relative compares case-insensitively and keeps the target's casing
    const rel = path.win32.relative(path.win32.resolve(root), path.win32.resolve(raw));
    if (rel === '') return '.';
    if (rel.startsWith('..') || path.win32.isAbsolute(rel)) throw outside();
    return rel;
  }
  if (/^[\\/]/.test(raw)) throw outside(); // rooted on the current drive
  return raw;
}

/** Resolves `p` inside `root`; throws when it would land outside (after following symlinks). */
export function resolveInRoot(root: string, p: string | undefined): string {
  const rel = p && p.trim() ? lexicalToolPath(root, p) : '.';
  const rootReal = fs.realpathSync(root);
  const target = path.resolve(rootReal, rel);
  // Lexically inside first (no fs call on anything outside), then check the nearest existing
  // ancestor, so new files in new folders are fine but links can't escape.
  const lexRel = path.relative(rootReal, target);
  if (lexRel.startsWith('..') || path.isAbsolute(lexRel)) {
    throw new Error(`"${p}" is outside the project folder (${rootReal}).`);
  }
  let probe = target;
  while (!fs.existsSync(probe)) {
    const up = path.dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  const real = fs.realpathSync(probe);
  const relReal = path.relative(rootReal, real);
  if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
    throw new Error(`"${p}" is outside the project folder (${rootReal}).`);
  }
  return target;
}

export interface ToolResult {
  ok: boolean;
  output: string;
}

/**
 * search_files body, run in a worker thread (as plain JS, no bundling needed): a slow or catastrophic
 * regex or a huge tree can't block the main process, and the worker is terminated on Stop or timeout.
 * Posts {hit} per match and {done, note} at the end.
 */
const SEARCH_WORKER_SOURCE = `
const { parentPort, workerData: w } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const skip = new Set(w.skipDirs);
const re = new RegExp(w.pattern, w.flags);
let files = 0, bytes = 0, hits = 0, note = '';
const deadline = Date.now() + w.timeMs;
function searchFile(file) {
  if (w.suffix && !file.endsWith(w.suffix)) return false;
  let st;
  try { st = fs.statSync(file); } catch { return false; }
  if (!st.isFile() || st.size > w.maxFileBytes) return false;
  if (++files > w.maxFiles) { note = 'file limit reached'; return true; }
  bytes += st.size;
  if (bytes > w.maxBytes) { note = 'size limit reached'; return true; }
  let buf;
  try { buf = fs.readFileSync(file); } catch { return false; }
  if (buf.subarray(0, 2048).includes(0)) return false;
  const lines = buf.toString('utf8').split(/\\r?\\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].length > w.maxLine ? lines[i].slice(0, w.maxLine) : lines[i];
    re.lastIndex = 0;
    if (re.test(line)) {
      parentPort.postMessage({ hit: path.relative(w.rootReal, file).replace(/\\\\/g, '/') + ':' + (i + 1) + ': ' + line.slice(0, 200) });
      if (++hits >= w.maxHits) return true;
    }
  }
  if (Date.now() > deadline) { note = 'time limit reached'; return true; }
  return false;
}
function walk(dir, depth) {
  if (depth > 12) return false;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (skip.has(e.name.toLowerCase()) || e.isSymbolicLink()) continue;
      if (walk(full, depth + 1)) return true;
    } else if (e.isFile()) {
      if (searchFile(full)) return true;
    }
  }
  return false;
}
if (w.isFile) searchFile(w.start); else walk(w.start, 0);
parentPort.postMessage({ done: true, note });
`;

/** Runs search_files in a worker with a time, size and file budget; honours `signal`. */
export function searchFilesInWorker(
  opts: { start: string; rootReal: string; isFile: boolean; pattern: string; suffix?: string; timeMs?: number },
  signal: AbortSignal
): Promise<ToolResult> {
  return new Promise((resolve) => {
    const hits: string[] = [];
    let settled = false;
    const timeMs = opts.timeMs ?? SEARCH_TIME_MS;
    const worker = new Worker(SEARCH_WORKER_SOURCE, {
      eval: true,
      workerData: {
        start: opts.start,
        rootReal: opts.rootReal,
        isFile: opts.isFile,
        pattern: opts.pattern,
        flags: '',
        suffix: opts.suffix || '',
        skipDirs: SEARCH_SKIP_DIRS.map((d) => d.toLowerCase()),
        timeMs,
        maxBytes: SEARCH_MAX_BYTES,
        maxFiles: SEARCH_MAX_FILES,
        maxFileBytes: SEARCH_MAX_FILE_BYTES,
        maxLine: SEARCH_MAX_LINE,
        maxHits: SEARCH_MAX_HITS,
      },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const finish = (note: string, ok = true) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      void worker.terminate();
      const capped = hits.length >= SEARCH_MAX_HITS ? `\n… [first ${SEARCH_MAX_HITS} matches]` : '';
      const tail = note ? `\n… [search stopped early: ${note}]` : '';
      resolve({ ok, output: clip(hits.length ? hits.join('\n') + capped + tail : `No matches.${tail}`) });
    };
    const onAbort = () => finish('stopped by the user', false);
    // A regex that never returns blocks the worker's own clock, so the hard limit lives out here.
    const timer = setTimeout(() => finish(`time limit (${Math.round(timeMs / 1000)} s) reached`), timeMs + 1000);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    worker.on('message', (m: { hit?: string; done?: boolean; note?: string }) => {
      if (typeof m.hit === 'string') hits.push(m.hit);
      if (m.done) finish(m.note || '');
    });
    worker.on('error', (e) => finish(`error: ${e.message}`, hits.length > 0));
    worker.on('exit', () => finish(''));
  });
}

/**
 * Windows PowerShell 5.1 writes redirected output in the OEM code page (and decodes native programs'
 * output with it): switch both to UTF-8 (no BOM) before the user's command.
 */
const PS_UTF8_PREFIX =
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $OutputEncoding = [Console]::OutputEncoding; ';

/** powershell.exe arguments for run_command (UTF-8 output forced first). */
export function powershellArgs(command: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-Command', PS_UTF8_PREFIX + command];
}

/** Told the shell's pid the moment it was started; what it returns is called when the shell was stopped. */
export type ShellStarted = (pid: number | undefined) => (() => void) | undefined;

export function runShell(command: string, cwd: string, timeoutMs: number, signal: AbortSignal, onStart?: ShellStarted): Promise<ToolResult> {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', powershellArgs(command), {
      cwd,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stopped = onStart?.(child.pid);
    let out = '';
    let done = false;
    const add = (d: string) => {
      if (out.length < MAX_OUT * 2) out += d.replace(/^\uFEFF/, '');
    };
    // setEncoding: a character split across two chunks is joined, not turned into U+FFFD
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const kill = () => {
      stopped?.();
      try {
        if (child.pid) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      } catch {
        // already gone
      }
    };
    const finish = (r: ToolResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const onAbort = () => {
      kill();
      finish({ ok: false, output: clip(`${out}\n[stopped by the user]`) });
    };
    const timer = setTimeout(() => {
      kill();
      finish({ ok: false, output: clip(`${out}\n[timed out after ${Math.round(timeoutMs / 1000)} s and was stopped]`) });
    }, timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => finish({ ok: false, output: `Could not start PowerShell: ${e.message}` }));
    child.on('close', (code) => finish({ ok: code === 0, output: clip(`${out}${code === 0 ? '' : `\n[exit code ${code}]`}`.trim() || '(no output)') }));
  });
}

export async function executeLocalTool(
  root: string,
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  onShell?: ShellStarted
): Promise<ToolResult> {
  const str = (k: string) => (typeof args[k] === 'string' ? (args[k] as string) : undefined);
  const int = (k: string) => (Number.isFinite(Number(args[k])) ? Math.trunc(Number(args[k])) : undefined);
  try {
    switch (name) {
      case 'list_dir': {
        const dir = resolveInRoot(root, str('path'));
        const lines = fs
          .readdirSync(dir, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        return { ok: true, output: clip(lines.join('\n') || '(empty folder)') };
      }
      case 'read_file': {
        const file = resolveInRoot(root, str('path'));
        const stat = fs.statSync(file);
        if (!stat.isFile()) return { ok: false, output: 'Not a file.' };
        if (stat.size > 5_000_000) return { ok: false, output: 'File is larger than 5 MB.' };
        const buf = fs.readFileSync(file);
        if (buf.subarray(0, 4096).includes(0)) return { ok: false, output: 'Binary file, not shown.' };
        const lines = buf.toString('utf8').split(/\r?\n/);
        const start = Math.max(1, int('offset') ?? 1);
        const limit = Math.min(2000, Math.max(1, int('limit') ?? 2000));
        const slice = lines.slice(start - 1, start - 1 + limit);
        const text = slice.map((l, i) => `${start + i}\t${l}`).join('\n');
        const more = start - 1 + limit < lines.length ? `\n… [${lines.length - (start - 1 + limit)} more lines]` : '';
        return { ok: true, output: clip(text + more) };
      }
      case 'search_files': {
        const pattern = str('pattern');
        if (!pattern) return { ok: false, output: 'pattern is required.' };
        if (pattern.length > SEARCH_MAX_PATTERN) return { ok: false, output: `pattern is longer than ${SEARCH_MAX_PATTERN} characters.` };
        try {
          new RegExp(pattern);
        } catch (e) {
          return { ok: false, output: `Invalid regular expression: ${(e as Error).message}` };
        }
        const start = resolveInRoot(root, str('path'));
        const suffix = (str('glob') || '').replace(/^\*/, '');
        const rootReal = fs.realpathSync(root);
        const isFile = (await fs.promises.stat(start)).isFile();
        return await searchFilesInWorker({ start, rootReal, isFile, pattern, suffix }, signal);
      }
      case 'write_file': {
        const file = resolveInRoot(root, str('path'));
        const content = str('content');
        if (content === undefined) return { ok: false, output: 'content is required.' };
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, 'utf8');
        return { ok: true, output: `Wrote ${content.length} characters to ${path.relative(fs.realpathSync(root), file) || '.'}.` };
      }
      case 'edit_file': {
        const file = resolveInRoot(root, str('path'));
        const oldS = str('old_string');
        const newS = str('new_string');
        if (oldS === undefined || newS === undefined || oldS === '') return { ok: false, output: 'old_string and new_string are required.' };
        const text = fs.readFileSync(file, 'utf8');
        const first = text.indexOf(oldS);
        if (first < 0) return { ok: false, output: 'old_string was not found. Read the file again and copy the text exactly.' };
        if (text.indexOf(oldS, first + 1) >= 0) return { ok: false, output: 'old_string appears more than once. Include more surrounding text so it is unique.' };
        fs.writeFileSync(file, text.slice(0, first) + newS + text.slice(first + oldS.length), 'utf8');
        return { ok: true, output: 'Edited.' };
      }
      case 'run_command': {
        const command = str('command');
        if (!command || !command.trim()) return { ok: false, output: 'command is required.' };
        const secs = Math.min(300, Math.max(1, int('timeout_seconds') ?? 60));
        return await runShell(command, fs.realpathSync(root), secs * 1000, signal, onShell);
      }
      default:
        return { ok: false, output: `Unknown tool "${name}".` };
    }
  } catch (e) {
    return { ok: false, output: e instanceof Error ? e.message : String(e) };
  }
}
