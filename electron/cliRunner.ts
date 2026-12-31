import { spawn, execFile, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { parseResetTime } from './autoResume';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { estimateCostUsd } from '../shared/pricing';
import { applyClaudeAppLabel, claudeAppLabelEnabled } from '../shared/claudeAppLabel';
import { applyLeanChildEnv, leanChildApplies } from '../shared/leanChild';
import { claudeAccountEnv, claudeAccountProblem, findClaudeAccount } from '../shared/claudeAccounts';
import { LimitLog } from './limitLog';
import { geminiMcpServersFor, type AcpStdioServer } from './claudeMcpServers';
import {
  MIN_COMPACT_WINDOW,
  autoCompactWindow,
  isAutoCompactPct,
  isContextCommand,
  isParkedChat,
  CLAUDE_COMPACT_RESERVE_TOKENS,
  thresholdCompactDue,
  lastClaudeCallAt,
  modelContextWindow,
  needsColdCompact,
} from '../shared/autoCompact';
import {
  IDLE_COMPACT_TIMEOUT_MS,
  compactionMissedCache,
  forkMatchesBase,
  forkProcessUsage,
  idleCompactConfig,
  idleCompactEnabled,
  idleForkBase,
  idleForkDecision,
  idleForkDue,
  resultOwnUsage,
  type CompactionUsage,
  type IdleForkBase,
} from '../shared/idleCompact';
import type {
  BackgroundTaskInfo,
  ChatMessage,
  ConfirmationDecision,
  ConfirmationQuestion,
  IdleCompactStatus,
  PendingConfirmationRequest,
  ProviderId,
  ProviderStatus,
  SendMessageRequest,
  Session,
  StreamEventPayload,
  TokenUsage,
  ToolActivity,
  TurnOrigin,
} from '../shared/types';
import type { LocalStore } from './store';
import { LocalOllamaSanitizerProxy } from './ollamaProxy';
import {
  LOCAL_CHAT_MAX_CHARS,
  createToolOutputBudget,
  streamLocalChat,
  trimHistory,
  type LocalChatMessage,
  type LocalToolCall,
} from './localChat';
import { LOCAL_TOOLS, TOOL_KIND, executeLocalTool, toolPolicy } from './localTools';
import {
  DEFAULT_OPENAI_KEY_FILE,
  LOCAL_COLD_START_MS,
  normalizeOpenAiBase,
  parseOpenAiModels,
  type LocalBackendState,
  type LocalModelList,
} from '../shared/localBackend';
import { computeTurnDiff, snapshotGitNumstat, type GitFileStatEntry } from './gitService';
import type { BrowserBridgeService } from './browserBridge';
import { AntigravitySubagentTailer } from './subagentTailer';
import {
  createSubagentCompletionNotice,
  type SubagentCompletionNotice,
} from './antigravitySubagentNotify';
import { detach, previewJson, truncateDetached } from '../shared/detach';
import { effortFor, ultracodeFor } from '../shared/effort';
import { cleanSessionTitle } from '../shared/sessionTitle';
import { CodexSession, codexMcpKey, type CodexHost, type CodexMcpServer } from './codexRunner';
import type { CodexService } from './codexService';
import { readCodexThreadContext } from './codexContext';
import type { HeavyJobsService } from './heavyJobs';
import { heavyInstruction } from '../shared/heavyJobs';
import { DOT_SESSION_POLICY, formatDotMessagePrompt, parseDotMessage } from '../shared/dotMessage';
import { CHUD_INLINE_IMAGE_NOTE } from '../shared/displayNote';
import { SESSION_TOOL_TOKEN_ENV, SessionToolBridge } from './sessionToolBridge';
import {
  ON_DEMAND_MCP_TOKEN_ENV,
  OnDemandMcpGateway,
  shouldUseOnDemandMcp,
  type OnDemandServerSpec,
} from './onDemandMcp';
import { SESSION_MGMT_SERVER, SESSION_SERVER } from './sessionTools';
import {
  CODEX_LOGIN_COMMAND,
  CODEX_MIN_VERSION,
  CODEX_UPDATE_COMMAND,
  codexVersionOk,
  parseCodexVersion,
  parseSkillCommand,
  type CodexSessionRole,
  type CodexSkillInfo,
} from '../shared/codex';

const execFileAsync = promisify(execFile);

const INSTALL_HINTS: Record<ProviderId, string> = {
  claude: 'Install Claude Code CLI in PowerShell: irm https://claude.ai/install.ps1 | iex',
  antigravity: 'Install Antigravity CLI in PowerShell: irm https://antigravity.google/cli/install.ps1 | iex',
  gemini: 'Install Gemini CLI: npm install -g @google/gemini-cli && gemini',
  ollama: 'Ensure Ollama is running locally (http://127.0.0.1:11434) and Qwen Code CLI (`qwen`) is installed.',
  codex: 'Install or update Codex CLI: npm i -g @openai/codex@latest, then run `codex login` once to sign in with ChatGPT.',
};

const PROVIDER_LABELS: Record<ProviderId, string> = {
  claude: 'Claude Code',
  antigravity: 'Gemini (Antigravity CLI)',
  gemini: 'Gemini CLI',
  ollama: 'Local Qwen',
  codex: 'GPT (Codex CLI)',
};

function candidatePaths(provider: ProviderId, customPath?: string): string[] {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

  const list: string[] = [];
  if (customPath?.trim()) list.push(customPath.trim());

  if (provider === 'claude') {
    list.push(
      path.join(home, '.local', 'bin', 'claude.exe'),
      path.join(home, '.claude', 'local', 'claude.exe'),
      path.join(appData, 'npm', 'claude.cmd'),
      'claude.exe',
      'claude'
    );
  } else if (provider === 'antigravity') {
    list.push(
      path.join(localAppData, 'agy', 'bin', 'agy.exe'),
      path.join(home, '.local', 'bin', 'agy.exe'),
      'agy.exe',
      'agy'
    );
  } else if (provider === 'codex') {
    list.push(path.join(appData, 'npm', 'codex.cmd'), 'codex.cmd', 'codex');
  } else if (provider === 'ollama') {
    list.push(
      path.join(appData, 'npm', 'qwen.cmd'),
      path.join(home, '.local', 'bin', 'qwen.exe'),
      'qwen.cmd',
      'qwen'
    );
  } else {
    list.push(
      path.join(appData, 'npm', 'gemini.cmd'),
      path.join(home, '.local', 'bin', 'gemini.exe'),
      'gemini.cmd',
      'gemini'
    );
  }
  return list;
}

interface ResolvedBinary {
  path: string;
  version?: string;
  /** How to launch it without a shell. Missing when `error` is set. */
  launch?: CliLaunch;
  /** Set when the CLI exists but can't be launched safely (e.g. an unknown .cmd wrapper). */
  error?: string;
}

/** resolveBinary runs `<cli> --version` (~90 ms, up to 8 s under Windows load); reuse cached results and refresh in the background. */
const RESOLVE_BINARY_TTL_MS = 10 * 60_000;
interface ResolveBinaryCacheEntry {
  at: number;
  value: Promise<ResolvedBinary | null>;
  resolved?: ResolvedBinary | null;
  refreshing?: boolean;
}
const resolveBinaryCache = new Map<string, ResolveBinaryCacheEntry>();

const binaryGone = (r: ResolvedBinary | null): boolean =>
  !!r?.launch && path.isAbsolute(r.launch.exe) && !fs.existsSync(r.launch.exe);

function startResolveBinary(key: string, provider: ProviderId, customPath?: string, prev?: ResolveBinaryCacheEntry): Promise<ResolvedBinary | null> {
  const value = resolveBinary(provider, customPath);
  const entry: ResolveBinaryCacheEntry = { at: Date.now(), value, resolved: prev?.resolved };
  resolveBinaryCache.set(key, entry);
  void value.then(
    (result) => {
      if (result && !binaryGone(result)) {
        entry.resolved = result;
        entry.at = Date.now();
        entry.refreshing = false;
      } else if (resolveBinaryCache.get(key) === entry) {
        // Don't remember a miss (the user may be installing the CLI right now) or a CLI that has vanished.
        resolveBinaryCache.delete(key);
      }
    },
    () => {
      if (resolveBinaryCache.get(key) === entry) resolveBinaryCache.delete(key);
    }
  );
  return value.catch(() => null);
}

async function resolveBinaryCached(provider: ProviderId, customPath?: string): Promise<ResolvedBinary | null> {
  const key = `${provider}|${customPath?.trim() || ''}`;
  const hit = resolveBinaryCache.get(key);
  if (hit) {
    if (hit.resolved && !binaryGone(hit.resolved)) {
      if (Date.now() - hit.at >= RESOLVE_BINARY_TTL_MS && !hit.refreshing) {
        hit.refreshing = true;
        void startResolveBinary(key, provider, customPath, hit);
      }
      return hit.resolved;
    }
    if (Date.now() - hit.at < RESOLVE_BINARY_TTL_MS) {
      const cached = await hit.value.catch(() => null);
      if (cached && !binaryGone(cached)) return cached;
      if (resolveBinaryCache.get(key) === hit) resolveBinaryCache.delete(key);
    }
  }
  const result = await startResolveBinary(key, provider, customPath);
  if (!result || binaryGone(result)) return null;
  return result;
}

/** Finds a provider's CLI (cached for a few minutes unless forced). */
export function resolveProviderBinary(
  provider: ProviderId,
  customPath?: string,
  force = false
): Promise<{ path: string; version?: string; error?: string; launch?: CliLaunch } | null> {
  return force
    ? startResolveBinary(`${provider}|${customPath?.trim() || ''}`, provider, customPath)
    : resolveBinaryCached(provider, customPath);
}

/** Test hook: forget cached CLI lookups. */
export function clearResolveBinaryCache(): void {
  resolveBinaryCache.clear();
}

async function resolveBinary(provider: ProviderId, customPath?: string): Promise<ResolvedBinary | null> {
  let refused: ResolvedBinary | null = null;
  for (const candidate of candidatePaths(provider, customPath)) {
    const looksAbsolute = path.isAbsolute(candidate);
    if (looksAbsolute && !fs.existsSync(candidate)) continue;
    const launch = resolveCliLaunch(candidate);
    if (!launch) continue;
    if ('error' in launch) {
      refused ??= { path: candidate, error: launch.error };
      continue;
    }
    try {
      const { stdout } = await execFileAsync(launch.exe, [...launch.prefixArgs, '--version'], {
        windowsHide: true,
        shell: false,
        // Stops agy's update check from opening a visible console (`true` works; `1` does not).
        env: provider === 'antigravity' ? { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : process.env,
        timeout: 8000,
        maxBuffer: 256 * 1024,
      });
      return { path: candidate, version: stdout.trim().split(/\r?\n/)[0], launch };
    } catch {
      // If absolute .exe (or unwrapped .cmd) exists on disk and only timed out, still accept it
      if (looksAbsolute && fs.existsSync(candidate)) {
        return { path: candidate, version: 'installed', launch };
      }
    }
  }
  return refused;
}

function summarizeToolInput(name: string, input: unknown): string {
  // Stored on the tool: detach so it doesn't keep the (possibly huge) input string alive.
  return detach(summarizeToolInputRaw(name, input));
}

function summarizeToolInputRaw(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return name;
  const obj = input as Record<string, unknown>;
  if (typeof obj.description === 'string' && obj.description.trim()) {
    return `${name}: ${obj.description.trim().slice(0, 80)}`;
  }
  if (typeof obj.toolSummary === 'string' && obj.toolSummary.trim()) {
    return `${name}: ${obj.toolSummary.trim().slice(0, 80)}`;
  }
  if (typeof obj.command === 'string') return `Ran command: ${obj.command.slice(0, 72)}`;
  if (typeof obj.CommandLine === 'string') return `Ran command: ${obj.CommandLine.slice(0, 72)}`;
  if (typeof obj.file_path === 'string') return `${name} ${path.basename(obj.file_path)}`;
  if (typeof obj.TargetFile === 'string') return `${name} ${path.basename(obj.TargetFile)}`;
  if (typeof obj.AbsolutePath === 'string') return `${name} ${path.basename(obj.AbsolutePath)}`;
  if (typeof obj.Path === 'string') return `${name} ${path.basename(obj.Path)}`;
  if (typeof obj.DirectoryPath === 'string') return `${name} ${path.basename(obj.DirectoryPath)}`;
  if (typeof obj.path === 'string') return `${name} ${path.basename(obj.path)}`;
  if (typeof obj.pattern === 'string') return `${name} "${obj.pattern.slice(0, 48)}"`;
  if (typeof obj.Query === 'string') return `${name} "${obj.Query.slice(0, 48)}"`;
  if (typeof obj.prompt === 'string') return `${name}: ${obj.prompt.slice(0, 72)}`;
  return name;
}

function isSubagentTool(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === 'agent' ||
    lower === 'task' ||
    lower === 'invoke_subagent' ||
    lower.includes('subagent') ||
    lower.includes('delegate')
  );
}

export function detectRateLimit(text: string): { limited: boolean; message: string } {
  const lower = text.toLowerCase();
  if (
    lower.includes('rate limit') ||
    lower.includes('usage limit') ||
    lower.includes('limit reached') ||
    /\bhit your .{0,30}limit\b/.test(lower) ||
    // "resets 3:30am", "resets at 15:00", "resets Mon": not any sentence that contains "resets "
    /\bresets\s+(at\s+)?(\d|mon|tue|wed|thu|fri|sat|sun|tomorrow|in\s+\d)/.test(lower) ||
    lower.includes('quota exceeded') ||
    /\b429\b.{0,40}(too many requests|rate)|(too many requests|rate).{0,40}\b429\b/.test(lower)
  ) {
    return { limited: true, message: text.trim().slice(0, 220) };
  }
  return { limited: false, message: '' };
}

function extractInlineThinkTags(raw: string): { thinking: string; content: string } {
  if (!raw.includes('<think>')) return { thinking: '', content: raw };
  let thinking = '';
  const content = raw
    .replace(/<think>([\s\S]*?)(?:<\/think>|$)/gi, (_m, inner: string) => {
      thinking += (thinking ? '\n' : '') + inner.trim();
      return '';
    })
    .trim();
  return { thinking, content };
}

/**
 * How to start a CLI with `shell: false`. Prompts, handoff text and attachment paths are
 * untrusted, so they must never go through cmd.exe: `.cmd`/`.bat` npm wrappers are unwrapped
 * to `node <entry.js>`, and anything we can't unwrap is refused (Node >= 18.20.2 also throws
 * EINVAL when spawning a batch file without a shell).
 */
export interface CliLaunch {
  exe: string;
  prefixArgs: string[];
}

const BATCH_EXT_RE = /\.(?:cmd|bat)$/i;
const SCRIPT_EXT_RE = /\.(?:c|m)?js$/i;

function isFileSync(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isInsideDir(child: string, dir: string): boolean {
  const rel = path.relative(dir, child);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** The attachment folders a running CLI can already reach (its cwd or one of its --add-dir folders). */
export function attachmentDirsCovered(dirs: string[], cwd: string, addDirs: string[]): boolean {
  const within = (d: string, root: string) => path.relative(root, d) === '' || isInsideDir(d, root);
  return dirs.every((d) => within(d, cwd) || addDirs.some((a) => within(d, a)));
}

function attachmentDirsOf(attachments: SendMessageRequest['attachments']): string[] {
  return Array.from(
    new Set((attachments || []).filter((a) => a && a.path).map((a) => path.dirname(path.resolve(a.path))))
  );
}

/**
 * PATH lookup that only searches absolute PATH entries. A bare name passed straight to spawn()
 * is searched in the child's cwd first (libuv), which is the (possibly untrusted) project folder,
 * so a repo shipping its own `claude.exe` / `node.exe` would run instead of the real one.
 */
function findOnPath(name: string): string | null {
  if (!name || path.isAbsolute(name) || /[\\/]/.test(name)) return null;
  const exts = path.extname(name)
    ? ['']
    : process.platform === 'win32'
      ? ['.exe', '.com', '.cmd', '.bat']
      : [''];
  for (const rawDir of (process.env.PATH || '').split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const full = path.join(dir, name + ext);
      if (isFileSync(full)) return full;
    }
  }
  return null;
}

function resolveNodeExe(preferDir: string): string | null {
  const local = path.join(preferDir, process.platform === 'win32' ? 'node.exe' : 'node');
  if (isFileSync(local)) return local;
  return findOnPath(process.platform === 'win32' ? 'node.exe' : 'node');
}

function unwrapCmdShim(cmdPath: string): CliLaunch | { error: string } {
  const refuse = (why: string) => ({
    error:
      `${cmdPath} is a Windows batch wrapper (${why}). Chud Code won't run it through cmd.exe because ` +
      'prompts and file paths can\'t be passed safely that way. Set this provider\'s Custom CLI path ' +
      'to the real .exe, or to the package\'s .js entry script.',
  });
  try {
    const dir = path.dirname(cmdPath);
    let entry: string | null = null;
    const qwenEntry = path.join(dir, 'node_modules', '@qwen-code', 'qwen-code', 'cli-entry.js');
    if (path.basename(cmdPath).toLowerCase() === 'qwen.cmd' && isFileSync(qwenEntry)) {
      entry = qwenEntry;
    } else {
      // Generic npm .cmd shim: `"%_prog%" "%dp0%\node_modules\<pkg>\<entry>.js" %*` (or older `%~dp0\...`)
      const stat = fs.statSync(cmdPath);
      if (!stat.isFile() || stat.size > 16_384) return refuse('not a recognised npm shim');
      const shim = fs.readFileSync(cmdPath, 'utf8');
      const m = /%~?dp0%?[\\/]+(node_modules[\\/][^"\r\n%*]+?\.(?:c|m)?js)"/i.exec(shim);
      if (m?.[1]) {
        const candidate = path.resolve(dir, m[1]);
        if (isInsideDir(candidate, dir) && isFileSync(candidate)) entry = candidate;
      }
    }
    if (!entry) return refuse('no node entry script found inside it');
    const nodeExe = resolveNodeExe(dir);
    if (!nodeExe) return refuse('Node.js (node.exe) was not found on PATH');
    return { exe: nodeExe, prefixArgs: [entry] };
  } catch {
    return refuse('it could not be read');
  }
}

/**
 * Resolves a CLI candidate (absolute path or bare command name) to an absolute, shell-free launch.
 * Returns null when a bare name isn't on PATH, or `{ error }` when it exists but can't be run safely.
 */
export function resolveCliLaunch(candidate: string): CliLaunch | { error: string } | null {
  let target = candidate.trim().replace(/^"(.*)"$/, '$1');
  if (!target) return null;
  if (!path.isAbsolute(target)) {
    const found = findOnPath(target);
    if (!found) return null;
    target = found;
  }
  if (BATCH_EXT_RE.test(target)) return unwrapCmdShim(target);
  if (SCRIPT_EXT_RE.test(target)) {
    const nodeExe = resolveNodeExe(path.dirname(target));
    if (!nodeExe) return { error: `Node.js (node.exe) was not found on PATH, needed to run ${target}.` };
    return { exe: nodeExe, prefixArgs: [target] };
  }
  return { exe: target, prefixArgs: [] };
}

/**
 * Model / effort / session-id values are passed as separate argv entries. Reject anything that
 * could be parsed as a flag (e.g. a model of `--yolo` from a crafted request) or carries control chars.
 */
export function safeCliValue(value: unknown, maxLen = 200): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  if (!v || v.length > maxLen) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@[\]+=~-]*$/.test(v)) return undefined;
  return v;
}

/** CLI-generated conversation ids (UUIDs, agy ids) — also used in file paths, so no separators / dots-only. */
function safeSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(v) ? v : undefined;
}

/** A positional value (prompt) for yargs/commander-style CLIs must not look like a flag. */
function promptArg(prompt: string): string {
  return prompt.startsWith('-') ? ` ${prompt}` : prompt;
}

/** Makes live ledger row ids unique within a millisecond. */
let ledgerSeq = 0;

const MAX_STDERR_CHARS = 64 * 1024;
const MAX_STDOUT_LINE_CHARS = 32 * 1024 * 1024;

function appendCapped(buf: string, chunk: string, max = MAX_STDERR_CHARS): string {
  const next = buf + chunk;
  return next.length > max ? next.slice(next.length - max) : next;
}

/**
 * Splits a CLI's stdout into lines on '\n' (the caller trims '\r'). Only each new chunk is searched for
 * newlines (a multi-MB line arriving in 64 KB chunks is joined once, not re-split per chunk). A partial
 * line longer than `maxLineChars` is dropped together with the rest of that line (input is skipped up
 * to the next newline), so a runaway line can't exhaust memory or arrive later as a broken fragment.
 */
export function createLineSplitter(
  onLine: (line: string) => void,
  opts: { maxLineChars?: number; onOverflow?: () => void } = {}
) {
  const max = opts.maxLineChars ?? MAX_STDOUT_LINE_CHARS;
  let parts: string[] = [];
  let partsLen = 0;
  let skipping = false;
  return {
    push(chunk: string): void {
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf('\n', start);
        if (nl === -1) {
          if (!skipping && start < chunk.length) {
            const rest = chunk.slice(start);
            parts.push(rest);
            partsLen += rest.length;
            if (partsLen > max) {
              parts = [];
              partsLen = 0;
              skipping = true;
              opts.onOverflow?.();
            }
          }
          return;
        }
        if (skipping) {
          skipping = false; // the tail of the oversized line: drop it
        } else {
          const piece = chunk.slice(start, nl);
          const line = parts.length > 0 ? parts.join('') + piece : piece;
          parts = [];
          partsLen = 0;
          onLine(line);
        }
        start = nl + 1;
      }
    },
    /** The unterminated last line ('' when none, or when it was being skipped); resets the splitter. */
    takeRest(): string {
      const rest = skipping ? '' : parts.join('');
      parts = [];
      partsLen = 0;
      skipping = false;
      return rest;
    },
  };
}

/**
 * `JSON.parse` for one stdout line; undefined when it isn't JSON (or is `null`, which the event
 * handlers can't take: such lines were always treated as plain text).
 */
function parseJsonObject(line: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(line) as unknown;
    return v === null ? undefined : (v as Record<string, unknown>);
  } catch {
    return undefined;
  }
}

/** What the auto-compact setting puts in a Claude process's env (see sendMessage), as a comparable key. */
export function autoCompactEnvKey(pct: unknown, window?: number): string {
  if (pct === 0) return 'off';
  if (isAutoCompactPct(pct)) return String(window);
  return 'default';
}

/**
 * The `autoCompactWindow` the project (or user) settings ask for. The env variable Chud Code sets would
 * override it, so a project that wants a smaller window than the slider keeps it.
 */
export function configuredCompactWindow(cwd: string, home = os.homedir()): number | undefined {
  const files = [
    path.join(cwd, '.claude', 'settings.local.json'),
    path.join(cwd, '.claude', 'settings.json'),
    path.join(home, '.claude', 'settings.json'),
  ];
  for (const file of files) {
    try {
      const n = (JSON.parse(fs.readFileSync(file, 'utf8')) as { autoCompactWindow?: unknown }).autoCompactWindow;
      if (typeof n === 'number' && n >= MIN_COMPACT_WINDOW) return n;
    } catch {
      // missing or unreadable: try the next one
    }
  }
  return undefined;
}

/** Logs a failure writing to a CLI's stdin once per process (EPIPE after it exited is expected). */
function guardStdin(child: ChildProcessWithoutNullStreams, label: string): void {
  let logged = false;
  child.stdin.on('error', (err: Error) => {
    if (logged) return;
    logged = true;
    console.warn(`[cliRunner] ${label} stdin closed: ${err.message}`);
  });
}

/**
 * Child output as text: a UTF-8 character split across two chunks must not become U+FFFD, so the
 * streams decode with a StringDecoder (setEncoding) instead of chunk.toString('utf8').
 */
function decodeChildOutput(child: { stdout: NodeJS.ReadableStream; stderr: NodeJS.ReadableStream }): void {
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
}

/** Test hook: how process trees are killed (taskkill on Windows). */
const taskkillTree = (pid: number): void => {
  const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  tk.on('error', () => {});
};
let treeKiller: (pid: number) => void = taskkillTree;
export function setTreeKillerForTests(fn: ((pid: number) => void) | null): void {
  treeKiller = fn || taskkillTree;
}

/**
 * Hard-kills a CLI and everything it started. On Windows child.kill() ends only the top process, so
 * the shells, dev servers and MCP servers it spawned would keep running: use `taskkill /T /F` (as
 * localTools does), then child.kill() as well in case taskkill can't run.
 */
export function killProcessTree(child: { pid?: number; exitCode: number | null; kill: () => boolean }): void {
  if (process.platform === 'win32' && child.pid && child.exitCode === null) {
    try {
      treeKiller(child.pid);
    } catch {
      // fall back to the plain kill below
    }
    // taskkill needs a moment to walk the tree; the plain kill after it only ends the top process.
    setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill();
        } catch {
          // already gone
        }
      }
    }, 1500).unref?.();
    return;
  }
  try {
    child.kill();
  } catch {
    // already gone
  }
}

const KNOWN_PERMISSION_MODES = new Set(['auto', 'acceptEdits', 'manual', 'plan']);

const LIVE_CLAUDE_IDLE_MS = 10 * 60_000;

/**
 * Appended to Claude's system prompt: how Chud Code displays replies, so Claude can use it (it
 * can't see the app). Kept short and fixed, so it costs a few tokens and stays prompt-cached.
 */
export const CHUD_DISPLAY_NOTE =
  `You are running inside Chud Code, a desktop app for Claude Code. ${CHUD_INLINE_IMAGE_NOTE}`;

/**
 * Full trusted system prompt appended to every Claude CLI session (fresh, resumed, forked, and
 * post-compaction). Fixed and static so it stays prompt-cached across turns.
 */
export const CHUD_CLAUDE_SYSTEM_PROMPT = `${CHUD_DISPLAY_NOTE}\n\n${DOT_SESSION_POLICY}`;

/**
 * Trusted standing session notes injected once per Antigravity ACP process (fresh or resumed) and
 * re-injected once after compaction, since Antigravity takes no client system prompt.
 */
export function antigravityStandingNoteText(heavyNames?: readonly string[]): string {
  const parts = [CHUD_INLINE_IMAGE_NOTE, DOT_SESSION_POLICY];
  if (heavyNames !== undefined) parts.unshift(heavyInstruction(heavyNames));
  return `[Note from Chud Code: ${parts.join('\n\n')}]`;
}

/** How long to wait for Claude to name a new session (it usually takes well under a second). */
const AI_TITLE_TIMEOUT_MS = 15_000;
/** Most of the first message sent to the title generator. */
const AI_TITLE_MAX_DESCRIPTION_CHARS = 4000;
const COLD_COMPACT_TIMEOUT_MS = 10 * 60_000;

/** A compaction running ahead of a message that waits for it (see compactThenSend). */
interface ColdCompaction {
  markCompacted: () => void;
  markStopped: () => void;
  /**
   * Asked when the compaction's turn ends: true when the waiting message follows, so the chat stays
   * "running" with no run-finished (which would let a queued message in between).
   */
  holds: (turnOk: boolean) => boolean;
  finish: () => void;
}
const MAX_IDLE_LIVE_CLAUDE = 4;
/** A Gemini (ACP) turn the agent started on its own ends after this long with no output and no tool running. */
const ACP_WAKE_QUIET_MS = 8000;

/** An idle compaction in progress (see startIdleFork). */
interface IdleJob {
  baseLastCallAt: number;
  /** Its entry in idleAttempted. */
  key: string;
  /** Resolves once the job is over and its outcome recorded. */
  done: Promise<void>;
  cancel: (reason: string) => void;
}
/** What an idle compaction's fork process did. */
interface IdleForkOutcome {
  forkId: string;
  compacted: boolean;
  preTokens: number;
  postTokens: number;
  /** The result that answered /compact. */
  result: Record<string, unknown> | undefined;
  /** Every result the process wrote, that one included. */
  results: Record<string, unknown>[];
  /** The resumed chat first ended a turn left over from its last process (see runIdleFork). */
  leftoverTurnEnded: boolean;
  failure: string;
  limited: boolean;
  timedOut: boolean;
}
/** Idle compactions running at once. */
const MAX_IDLE_JOBS = 2;

function defaultClaudeProjectsRoot(): string {
  const custom = process.env.CLAUDE_CONFIG_DIR;
  return custom ? path.join(custom, 'projects') : path.join(os.homedir(), '.claude', 'projects');
}

/** Turns ultracode on or off in a running Claude process, from its next turn (the effort level stays as it is). */
function ultracodeRequest(on: boolean): Record<string, unknown> {
  return { subtype: 'apply_flag_settings', settings: { ultracode: on } };
}

interface LiveClaudeHandle {
  child: ChildProcessWithoutNullStreams;
  /** The added Claude account it was started on (unset = this PC's login). */
  accountId?: string;
  /** Model / permission mode / effort the live process currently runs with (switched via control requests). */
  appliedModel: string;
  appliedPermissionMode: string;
  appliedEffort: string;
  appliedUltracode: boolean;
  /**
   * CLAUDE_CODE_AUTO_COMPACT_WINDOW / DISABLE_AUTO_COMPACT and the app label the process was started
   * with (env: fixed for its life).
   */
  appliedAutoCompact: string;
  /** Working folder and `--add-dir` folders the process was started with (fixed for its life). */
  cwd: string;
  addDirs: string[];
  isTurnActive: () => boolean;
  hasBackgroundTasks: () => boolean;
  lastActiveAt: () => number;
  beginUserTurn: (msg: ChatMessage, git: PreTurnGit, prompt: string, turnNo: number) => boolean;
  sendControl: (request: Record<string, unknown>) => boolean;
  sendControlWithId: (requestId: string, request: Record<string, unknown>) => boolean;
  interrupt: () => boolean;
  finish: () => void;
}

/** Who started a session's current turn (session tools refuse some actions on turns the user didn't start). */
export type { TurnOrigin };

/** A usage / rate limit the CLI reported for a session. */
export interface RateLimitHit {
  sessionId: string;
  /** The CLI's full limit message (may name the reset time). */
  text: string;
  /** True when the limit stopped a turn that was running (not an idle notice or a Stop). */
  midTurn: boolean;
  origin: TurnOrigin;
}

/** What auto-resume needs to hear from the runner (see electron/autoResume.ts). */
export interface AutoResumeHooks {
  onRateLimited(hit: RateLimitHit): void | Promise<void>;
  /** The user sent this session a message. */
  onUserMessage(sessionId: string): void;
  /** Stop was pressed (desktop, phone or the stop_session tool). */
  onUserStop(sessionId: string): void;
}

/**
 * In-process ("sdk" type) MCP servers registered in every Claude session: the CLI forwards their
 * JSON-RPC traffic over the stream-json control channel (`control_request` subtype `mcp_message`),
 * so the caller's session is known from the process the request came from.
 */
export interface ClaudeSdkMcpHost {
  serverNames(): string[];
  handleMcpMessage(
    sessionId: string,
    serverName: string,
    message: Record<string, unknown>
  ): Promise<Record<string, unknown> | null>;
  /** Optional SDK hook callbacks, registered with the stream-json `initialize` request. */
  hookMatchers?(sessionId?: string): { event: 'PreToolUse'; matcher: string; callbackId: string }[];
  handleHookCallback?(
    sessionId: string,
    callbackId: string,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
}

const SDK_MCP_SERVER_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

function claudePermissionModeArg(mode: string | undefined): string {
  if (mode === 'plan' || mode === 'acceptEdits' || mode === 'manual') return mode;
  return 'auto';
}

/** One-line description of a local tool call for the chat UI and approval card. */
function summarizeLocalTool(name: string, args: Record<string, unknown>): string {
  const p = typeof args.path === 'string' && args.path ? args.path : '.';
  switch (name) {
    case 'list_dir':
      return `List ${p}`;
    case 'read_file':
      return `Read ${p}`;
    case 'search_files':
      return `Search ${typeof args.pattern === 'string' ? args.pattern.slice(0, 60) : ''} in ${p}`;
    case 'write_file':
      return `Write ${p}`;
    case 'edit_file':
      return `Edit ${p}`;
    case 'run_command':
      return `Run ${typeof args.command === 'string' ? args.command.slice(0, 100) : ''}`;
    default:
      return name;
  }
}

function buildPriorHistoryPrefix(messages: ChatMessage[]): string {
  const prior = messages.filter((m) => m.role === 'user' || m.role === 'assistant');
  if (prior.length === 0) return '';
  const recent = prior.slice(-10);
  const lines = [
    '[Continuing existing conversation in this thread — prior messages below for context:]',
  ];
  for (const m of recent) {
    const dotMsg = m.role === 'user' ? parseDotMessage(m) : null;
    const speaker = dotMsg
      ? `External Assistant (ChatGPT Dot, ${dotMsg.fromId})`
      : m.role === 'user'
        ? 'User'
        : `Assistant (${m.model || m.provider || 'previous'})`;
    const rawContent = dotMsg
      ? formatDotMessagePrompt(dotMsg.body, dotMsg.fromName)
      : m.content?.trim();
    const body = rawContent
      ? rawContent.slice(0, 1400)
      : m.tools?.length
        ? `(Ran ${m.tools.length} tools)`
        : '(empty)';
    lines.push(`${speaker}: ${body}`);
  }
  lines.push('[End of prior context — respond to the latest user message below:]\n');
  return lines.join('\n\n');
}

/** The pre-turn git snapshot: started alongside the turn and awaited only when the turn's diff is made. */
type PreTurnGit = Map<string, GitFileStatEntry> | null | Promise<Map<string, GitFileStatEntry> | null>;

/** A chat command a direct local (Studio) chat handles itself instead of sending it to the model. */
export function localChatCommand(prompt: string | undefined): 'clear' | 'compress' | null {
  const p = (prompt || '').trim().toLowerCase();
  if (p === '/clear') return 'clear';
  if (p === '/compress' || p === '/compact') return 'compress';
  return null;
}

export const LOCAL_CLEAR_REPLY = "Context cleared. Local Qwen won't see the messages above this point.";
const LOCAL_COMPRESS_PROMPT =
  'Summarise our conversation so far so that you could continue it from the summary alone. Keep the ' +
  'decisions, file paths, open tasks and facts the user gave; drop chit-chat. Reply with the summary only.';

/**
 * The history a direct local chat sends: everything after the latest /clear, or after the latest
 * successful /compress (whose reply becomes `summary`). Command messages and their replies are left
 * out, as are errors and empty messages.
 */
export function localChatHistory(messages: ChatMessage[]): { messages: LocalChatMessage[]; summary?: string } {
  let start = 0;
  let summary: string | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const cmd = localChatCommand(m.content);
    if (!cmd) continue;
    const answer = messages[i + 1]?.role === 'assistant' ? messages[i + 1] : undefined;
    if (cmd === 'clear') {
      start = i; // the loop below skips the command and its reply
      break;
    }
    if (answer && !answer.isError && answer.content.trim()) {
      summary = answer.content.trim();
      start = i; // the loop below skips the command and its reply
      break;
    }
  }
  const out: LocalChatMessage[] = [];
  for (let i = start; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    if (m.role === 'user' && localChatCommand(m.content)) {
      if (messages[i + 1]?.role === 'assistant') i++; // skip the command's reply too
      continue;
    }
    if (m.isError || !m.content.trim()) continue;
    out.push({ role: m.role, content: m.content });
  }
  return { messages: out, summary };
}

function buildClaudeConfirmRequest(
  sessionId: string,
  requestId: string,
  req: Record<string, unknown>
): PendingConfirmationRequest {
  const toolName = String(req.tool_name || 'Tool');
  const displayName = String(req.display_name || toolName);
  const input =
    req.input && typeof req.input === 'object' ? (req.input as Record<string, unknown>) : {};
  const decisionReason =
    typeof req.decision_reason === 'string' && req.decision_reason.trim()
      ? req.decision_reason.trim()
      : undefined;
  const rawDescription =
    typeof req.description === 'string' && req.description.trim()
      ? req.description.trim()
      : undefined;
  const suggestions = Array.isArray(req.permission_suggestions)
    ? (req.permission_suggestions as Record<string, unknown>[])
    : [];

  let alwaysLabel: string | undefined;
  if (suggestions.length > 0) {
    const first = suggestions[0] || {};
    if (first.type === 'setMode' && first.mode === 'acceptEdits') {
      alwaysLabel = 'Accept edits for session';
    } else if (first.type === 'setMode' && first.mode === 'auto') {
      alwaysLabel = 'Switch to Auto mode';
    } else {
      alwaysLabel = 'Always allow';
    }
  }

  if (toolName === 'AskUserQuestion') {
    const rawQuestions = Array.isArray(input.questions)
      ? (input.questions as Record<string, unknown>[])
      : [];
    const questions: ConfirmationQuestion[] = rawQuestions
      .map((q) => {
        const opts = Array.isArray(q.options)
          ? (q.options as Record<string, unknown>[])
              .map((o) => ({
                label: String(o.label || '').trim(),
                description:
                  typeof o.description === 'string' && o.description.trim()
                    ? o.description.trim()
                    : undefined,
              }))
              .filter((o) => Boolean(o.label))
          : [];
        return {
          question: String(q.question || '').trim(),
          header: typeof q.header === 'string' && q.header.trim() ? q.header.trim() : undefined,
          options: opts,
          multiSelect: Boolean(q.multiSelect),
        };
      })
      .filter((q) => Boolean(q.question));

    return {
      id: requestId,
      sessionId,
      provider: 'claude',
      kind: 'question',
      toolName,
      displayName: 'Question',
      title: 'Claude needs your input',
      description: decisionReason || rawDescription,
      questions,
      createdAt: Date.now(),
    };
  }

  if (toolName === 'ExitPlanMode') {
    return {
      id: requestId,
      sessionId,
      provider: 'claude',
      kind: 'plan',
      toolName,
      displayName: 'Plan Approval',
      title: 'Plan ready to execute?',
      description:
        decisionReason ||
        rawDescription ||
        'Approve to start making changes, or send feedback to keep refining the plan.',
      hasAlwaysOption: suggestions.length > 0,
      alwaysLabel: alwaysLabel || 'Approve & accept edits',
      createdAt: Date.now(),
    };
  }

  const command =
    typeof input.command === 'string' && input.command.trim() ? input.command.trim() : undefined;
  const filePath =
    typeof input.file_path === 'string'
      ? input.file_path
      : typeof input.path === 'string'
        ? input.path
        : undefined;
  const description =
    (typeof input.description === 'string' && input.description.trim()
      ? input.description.trim()
      : rawDescription) || undefined;

  let diffPreview: { oldText?: string; newText?: string } | undefined;
  if (typeof input.old_string === 'string' || typeof input.new_string === 'string') {
    diffPreview = {
      oldText: typeof input.old_string === 'string' ? truncateDetached(input.old_string, 1400) : undefined,
      newText: typeof input.new_string === 'string' ? truncateDetached(input.new_string, 1400) : undefined,
    };
  } else if (toolName === 'Write' && typeof input.content === 'string') {
    diffPreview = {
      newText: truncateDetached(input.content, 1400),
    };
  }

  const title =
    toolName === 'Bash'
      ? 'Allow command?'
      : toolName === 'Edit' || toolName === 'MultiEdit'
        ? `Allow edit to ${filePath ? path.basename(filePath) : 'file'}?`
        : toolName === 'Write'
          ? `Allow writing ${filePath ? path.basename(filePath) : 'file'}?`
          : `Allow ${displayName}?`;

  const inputPreview =
    !command && !diffPreview && Object.keys(input).length > 0
      ? previewJson(input, 1400)
      : undefined;

  return {
    id: requestId,
    sessionId,
    provider: 'claude',
    kind: 'tool',
    toolName,
    displayName,
    title,
    description,
    decisionReason,
    command,
    filePath,
    diffPreview,
    inputPreview,
    hasAlwaysOption: suggestions.length > 0,
    alwaysLabel,
    createdAt: Date.now(),
  };
}

interface PersistentAcpTurnOpts {
  assistantMsg: ChatMessage;
  preTurnGit: PreTurnGit;
  /** The session's turn number this turn belongs to (see CliRunner.turnSeq). */
  turnNo: number;
  promptWithAttachments: string;
  effectivePrompt: string;
  cleanedAttachments: { path: string; name: string; size?: number; isImage?: boolean }[];
}

interface PersistentAcpEntry {
  child: ChildProcessWithoutNullStreams;
  acpSessionId: string | null;
  workingCwd: string;
  /** `--add-dir` folders it was started with (fixed for its life). */
  addDirs: string[];
  permissionMode: string;
  /** The shared Claude MCP servers it was started with (a change in Settings needs a new process). */
  mcpKey: string;
  claimedSubagentConvIds: Set<string>;
  activeSubagents: Set<AntigravitySubagentTailer>;
  idleKillTimer: NodeJS.Timeout | null;
  isTurnActive: () => boolean;
  isAwaitingSubagents: () => boolean;
  canSteerActiveTurn: () => boolean;
  getActiveAssistantMessageId: () => string | undefined;
  steerCompletionNotice: (notice: SubagentCompletionNotice) => boolean;
  startTurn: (turnOpts: PersistentAcpTurnOpts) => void;
  dispose: () => void;
}

export interface AntigravitySteerObserver {
  onStepProgress: (sessionId: string) => void;
  onTurnSettled: (sessionId: string) => void;
}

export class CliRunner {
  private readonly activeProcesses = new Map<string, ChildProcessWithoutNullStreams>();
  private readonly persistentAcp = new Map<string, PersistentAcpEntry>();
  /** GPT sessions: one persistent `codex app-server` per session (see codexRunner.ts). */
  private readonly persistentCodex = new Map<string, CodexSession>();
  private codexService: CodexService | null = null;
  private readonly pendingConfirmations = new Map<
    string,
    {
      sessionId: string;
      meta: PendingConfirmationRequest;
      resolve: (decision: ConfirmationDecision) => void;
    }
  >();
  private readonly ollamaProxy: LocalOllamaSanitizerProxy;
  private ollamaModelsCache: { at: number; models: string[] } | null = null;
  private ollamaModelsInflight: Promise<string[]> | null = null;
  private providerStatusesCache: { at: number; key: string; statuses: ProviderStatus[] } | null = null;
  private providerStatusesInflight: Promise<ProviderStatus[]> | null = null;
  /**
   * Persistent Claude CLI processes, one per chat (like Claude Code desktop / interactive CLI).
   * The process stays alive between turns; each new user message is written into it. Background
   * subagents/tasks keep running across turns, and turns the CLI starts on its own (to report a
   * finished task) are captured as new assistant messages. Stop sends an interrupt instead of
   * killing. Idle processes close after LIVE_CLAUDE_IDLE_MS (resumed transparently next message),
   * and at most MAX_IDLE_LIVE_CLAUDE idle ones are kept.
   */
  private liveClaude = new Map<string, LiveClaudeHandle>();
  /** Control requests awaiting their `control_response` (routed by request_id). */
  private pendingControl = new Map<
    string,
    { resolve: (value: unknown) => void; timer: NodeJS.Timeout }
  >();
  private sdkMcpHost: ClaudeSdkMcpHost | null = null;
  private sessionToolBridge: SessionToolBridge | null = null;
  private readonly onDemandMcp: OnDemandMcpGateway;
  private heavyJobs: HeavyJobsService | null = null;
  private readonly claudeMcpConfig = new Map<'ondemand' | 'direct', { key: string; path: string }>();
  private readonly turnOrigins = new Map<string, TurnOrigin>();
  /** Sessions whose sendMessage is between its checks and registering the new process. */
  private readonly startingSessions = new Set<string>();
  /** Per starting send: set by Stop, checked after each await before the turn is registered. */
  private readonly startCancels = new Map<string, { cancelled: boolean }>();
  /**
   * Bumped for every turn a send starts. A process's close handler compares it with its own turn's
   * number: when a newer turn owns the session, it finalises only its own message.
   */
  private readonly turnSeq = new Map<string, number>();
  /** Compactions a message is waiting for (see compactThenSend). */
  private readonly coldCompactions = new Map<string, ColdCompaction>();
  private readonly skipColdCompactOnce = new Set<string>();
  /** Idle compactions running, per session (see startIdleFork). */
  private readonly idleJobs = new Map<string, IdleJob>();
  /** `<cli session>:<last call>` already tried, so a failure isn't repeated every tick. */
  private readonly idleAttempted = new Set<string>();
  /** Sends waiting for an idle compaction to finish; calling one drops that message (Stop). */
  private readonly idleWaiters = new Map<string, () => void>();
  private clock: () => number = () => Date.now();
  private claudeProjectsRoot: () => string = defaultClaudeProjectsRoot;
  private idleCompactTimeoutMs = IDLE_COMPACT_TIMEOUT_MS;
  private readonly limitLog = new LimitLog(() => this.store.getDataDir());
  private onMainClaudeRateLimit: ((info: unknown) => void) | null = null;
  private autoResumeHooks: AutoResumeHooks | null = null;
  private antigravitySteerObserver: AntigravitySteerObserver | null = null;

  private readonly emit: (event: StreamEventPayload) => void;

  constructor(
    private readonly store: LocalStore,
    emit: (event: StreamEventPayload) => void,
    private readonly browserBridge?: BrowserBridgeService
  ) {
    // A late update from a close/finish handler must not bring a deleted session back to the sidebar:
    // only sessions the store still holds (the same object) are sent.
    this.emit = (event) => {
      if (event.type === 'session-updated' && event.session) {
        if (this.store.getSessionSummary(event.session.id) !== event.session) return;
      }
      if (event.type === 'run-finished' && event.sessionId) {
        const finished = this.store.getSessionSummary(event.sessionId);
        if (finished) {
          finished.lastRunCompletedAt = Date.now();
          this.store.scheduleSave();
        }
      }
      emit(event);
    };
    this.ollamaProxy = new LocalOllamaSanitizerProxy(
      () => this.store.getSettings().ollamaBaseUrl || 'http://127.0.0.1:11434'
    );
    this.onDemandMcp = new OnDemandMcpGateway({
      cacheDir: path.join(this.store.getDataDir(), 'mcp-catalogs'),
      allowed: (sid) => {
        const s = this.store.getSession(sid);
        return !!s && !s.archived;
      },
      killTree: (child) => killProcessTree(child),
    });
  }

  /** Called when MCP sharing or on-demand/eager settings change in Settings. */
  onMcpSettingsChanged(): void {
    this.claudeMcpConfig.clear();
    this.onDemandMcp.resetAllProcesses();
  }

  private browserBridgeStarting: Promise<void> | null = null;

  /**
   * Starts the browser bridge once (main starts it shortly after the window loads; a send that comes
   * first starts it itself, so its CLI still gets the bridge's address).
   */
  ensureBrowserBridge(): Promise<void> {
    if (!this.browserBridge) return Promise.resolve();
    if (this.browserBridge.getBaseUrl()) return Promise.resolve();
    this.browserBridgeStarting ??= this.browserBridge.start().catch(() => {
      this.browserBridgeStarting = null; // let a later send try again
    });
    return this.browserBridgeStarting;
  }

  /** Receives `rate_limit_info` from this PC's own Claude login so live usage bars stay fresh even when `get_usage` can't answer. */
  setMainClaudeRateLimitHandler(fn: ((info: unknown) => void) | null): void {
    this.onMainClaudeRateLimit = fn;
  }

  /** Register the in-process MCP servers (ccd_session / ccd_session_mgmt) for Claude sessions. */
  setSdkMcpHost(host: ClaudeSdkMcpHost | null): void {
    this.sdkMcpHost = host;
    this.claudeMcpConfig.clear();
    // GPT and Gemini sessions reach the same tools through a loopback bridge (see sessionToolBridge.ts).
    this.sessionToolBridge?.stop();
    this.sessionToolBridge = host
      ? new SessionToolBridge(host, (sid) => {
          const s = this.store.getSession(sid);
          return !!s && (s.provider === 'codex' || s.provider === 'antigravity') && !s.archived;
        })
      : null;
    void this.sessionToolBridge?.start().catch(() => {});
  }

  /** Gaming Mode's queue: every chat's shell commands get what `chud-heavy` needs (heavyJobs.ts). */
  setHeavyJobs(service: HeavyJobsService | null): void {
    this.heavyJobs = service;
  }

  /**
   * For every CLI process right after `spawn`: its builds and tests take turns from here on, whatever
   * starts them. Stopping the chat (or its crash) also ends them, wherever they wait or run.
   */
  private gateHeavyJobs(child: ChildProcess, sessionId: string, env: NodeJS.ProcessEnv): void {
    const jobs = this.heavyJobs;
    if (!jobs) return;
    jobs.enter(child.pid, sessionId, env.CHUD_HEAVY_OWNER);
    child.once('exit', (code) => code !== 0 && jobs.chatEnded(env.CHUD_HEAVY_OWNER));
  }

  setAutoResumeHooks(hooks: AutoResumeHooks | null): void {
    this.autoResumeHooks = hooks;
  }

  /** Codex CLI status, models and rate limits (GPT sessions read model info from it). */
  setCodexService(service: CodexService | null): void {
    this.codexService = service;
  }

  /** The skills a GPT session's Codex loads (its folder, the same skill roots as its threads): its `/` commands. */
  async listCodexSkills(sessionId: string): Promise<CodexSkillInfo[]> {
    const session = this.store.getSession(sessionId);
    if (!session || session.provider !== 'codex' || !this.codexService) return [];
    const cwdResult = this.resolveWorkingCwd(session);
    if (cwdResult.error !== undefined || !cwdResult.cwd) return [];
    const projectPath = this.store.getProject(session.projectId)?.path;
    const ctx = readCodexThreadContext({ home: os.homedir(), cwd: cwdResult.cwd, projectPath, sessionTools: false });
    try {
      return await this.codexService.listSkills(cwdResult.cwd, ctx.skillRoots);
    } catch {
      return [];
    }
  }

  /** Who started the session's latest turn ('human' unless session tools or the CLI itself did). */
  getTurnOrigin(sessionId: string): TurnOrigin {
    return this.turnOrigins.get(sessionId) || 'human';
  }

  /** True while a turn runs in the session (its own foreground turn, not background tasks). */
  isSessionBusy(sessionId: string): boolean {
    if (this.startingSessions.has(sessionId)) return true;
    const live = this.liveClaude.get(sessionId);
    if (live && live.child.exitCode === null && live.isTurnActive()) return true;
    return this.store.getSession(sessionId)?.status === 'running';
  }

  /** Background tasks (subagents, shells) the session's live Claude or Antigravity process is still running. */
  getBackgroundTaskCount(sessionId: string): number {
    const live = this.liveClaude.get(sessionId);
    if (live && live.child.exitCode === null) {
      return this.store.getSession(sessionId)?.activeBackgroundTasks?.length || 0;
    }
    const acp = this.persistentAcp.get(sessionId);
    if (acp && !acp.child.killed && acp.child.exitCode === null) {
      return acp.activeSubagents.size + (this.store.getSession(sessionId)?.activeBackgroundTasks?.length || 0);
    }
    return 0;
  }

  /** Observer notified of Antigravity ACP step progress and turn settlement for mid-turn completion steering. */
  setAntigravitySteerObserver(observer: AntigravitySteerObserver | null): void {
    this.antigravitySteerObserver = observer;
  }

  /** True when the session has a live Antigravity ACP process in an active steerable foreground turn. */
  canSteerAntigravityTurn(sessionId: string): boolean {
    const acp = this.persistentAcp.get(sessionId);
    if (!acp || acp.child.killed || acp.child.exitCode !== null) return false;
    if (this.getPendingConfirmationForSession(sessionId)) return false;
    return acp.canSteerActiveTurn();
  }

  /** Safe Antigravity conversation id (`acpSessionId`) for an active or resumed Antigravity session. */
  getAntigravityConvId(sessionId: string): string | null {
    const acp = this.persistentAcp.get(sessionId);
    if (acp?.acpSessionId) return acp.acpSessionId;
    const s = this.store.getSession(sessionId);
    return s?.provider === 'antigravity' && s.cliSessionId ? s.cliSessionId : null;
  }

  /** Active assistant message id on a running Antigravity ACP turn (for reply lineage attribution). */
  getActiveAssistantMessageId(sessionId: string): string | undefined {
    const acp = this.persistentAcp.get(sessionId);
    if (!acp || acp.child.killed || acp.child.exitCode !== null) return undefined;
    return acp.getActiveAssistantMessageId();
  }

  /**
   * Steers a child sub-session completion notice into an active Antigravity ACP turn without
   * cancelling or resetting the turn. Returns true iff the steer RPC was accepted and written.
   */
  steerAntigravityCompletionNotice(sessionId: string, notice: SubagentCompletionNotice): boolean {
    if (!this.canSteerAntigravityTurn(sessionId)) return false;
    const acp = this.persistentAcp.get(sessionId);
    if (!acp) return false;
    return acp.steerCompletionNotice(notice);
  }

  /**
   * Asks an idle live Claude process for its account usage (control request `get_usage`) and returns
   * the `rate_limits` object (see normalizeUsage), or null when no idle
   * process exists, the CLI doesn't answer in ~5 s, or the reply lacks the 5-hour / weekly windows.
   * Never touches a process that is mid-turn or running background tasks, and only asks processes of
   * the given account (unset = this PC's login), so one account's limits never show as another's.
   */
  async requestLiveClaudeUsage(timeoutMs = 5000, accountId?: string): Promise<unknown | null> {
    for (const live of this.liveClaude.values()) {
      if (live.accountId !== accountId) continue;
      if (live.child.exitCode !== null || live.isTurnActive() || live.hasBackgroundTasks()) continue;
      const requestId = `chud-usage-${crypto.randomUUID()}`;
      const response = await new Promise<unknown>((resolve) => {
        const timer = setTimeout(() => {
          this.pendingControl.delete(requestId);
          resolve(null);
        }, timeoutMs);
        this.pendingControl.set(requestId, { resolve, timer });
        if (!live.sendControlWithId(requestId, { subtype: 'get_usage' })) {
          this.pendingControl.delete(requestId);
          clearTimeout(timer);
          resolve(null);
        }
      });
      const limits = (response as { rate_limits?: unknown } | null)?.rate_limits;
      if (limits && typeof limits === 'object') return limits;
    }
    return null;
  }

  /**
   * Asks the session's live Claude process to name the session from its first message (control
   * request `generate_session_title`, Claude Code's small fast model; answered in well under a second,
   * also mid-turn). persist: true writes the name into the transcript as an `ai-title` line, the same
   * as Claude Code does, so `claude --resume` and later imports show it too.
   * Only replaces the placeholder it was asked about: a rename (by hand or by a tool) in the meantime wins.
   */
  async requestAiTitle(
    sessionId: string,
    req: { placeholder: string; description: string },
    timeoutMs = AI_TITLE_TIMEOUT_MS
  ): Promise<string | null> {
    const live = this.liveClaude.get(sessionId);
    if (!live || live.child.exitCode !== null) return null;
    const requestId = `chud-title-${crypto.randomUUID()}`;
    const response = await new Promise<unknown>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingControl.delete(requestId);
        resolve(null);
      }, timeoutMs);
      this.pendingControl.set(requestId, { resolve, timer });
      if (
        !live.sendControlWithId(requestId, {
          subtype: 'generate_session_title',
          description: req.description,
          persist: true,
        })
      ) {
        this.pendingControl.delete(requestId);
        clearTimeout(timer);
        resolve(null);
      }
    });
    const raw = (response as { title?: unknown } | null)?.title;
    const title = cleanSessionTitle(typeof raw === 'string' ? raw.replace(/^["'\s]+|["'\s.]+$/g, '') : '');
    if (!title) return null;
    const session = this.store.getSession(sessionId);
    if (!session || session.titleRenamed || session.title !== req.placeholder) return null;
    session.title = title;
    this.store.scheduleSave();
    this.emit({ type: 'session-updated', session });
    return title;
  }

  hasLiveProcess(sessionId: string): boolean {
    const live = this.liveClaude.get(sessionId);
    return !!live && live.child.exitCode === null;
  }

  /**
   * Apply the stored permission mode to a live Claude process right away (also mid-turn: the rest
   * of the turn runs in the new mode). Returns false when there is no live process to switch.
   */
  applyPermissionModeNow(sessionId: string): boolean {
    const live = this.liveClaude.get(sessionId);
    const session = this.store.getSession(sessionId);
    if (!live || live.child.exitCode !== null || !session) return false;
    const mode = claudePermissionModeArg(session.permissionMode);
    if (mode === live.appliedPermissionMode) return true;
    if (!live.sendControl({ subtype: 'set_permission_mode', mode })) return false;
    live.appliedPermissionMode = mode;
    return true;
  }

  /**
   * Close an idle live Claude process gracefully (its conversation resumes in a fresh process on the
   * next message). Refused while a turn or background task runs, so background agents never die here.
   */
  releaseIdleProcess(sessionId: string): boolean {
    this.releaseCodexIfOff(sessionId);
    const live = this.liveClaude.get(sessionId);
    if (!live || live.child.exitCode !== null) return false;
    if (live.isTurnActive() || live.hasBackgroundTasks()) return false;
    live.finish();
    return true;
  }

  /** True when Local Qwen talks to an OpenAI-compatible server (Unsloth Studio) instead of Ollama. */
  private usesOpenAiBackend(): boolean {
    return this.store.getSettings().localQwenBackend !== 'ollama';
  }

  /**
   * Reads the API key from the env var named in settings, else from the key file. The key only ever
   * lives in memory: it is never logged, stored in settings, or shown in the UI.
   */
  private async readOpenAiKey(): Promise<string | null> {
    const s = this.store.getSettings();
    const envName = (s.openaiKeyEnv || '').trim();
    if (envName && /^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
      const v = (process.env[envName] || '').trim();
      if (v) return v;
    }
    let file = (s.openaiKeyFile || '').trim() || DEFAULT_OPENAI_KEY_FILE;
    if (file === '~' || file.startsWith('~/') || file.startsWith('~\\')) file = path.join(os.homedir(), file.slice(2));
    try {
      const text = (await fs.promises.readFile(file, 'utf8')).replace(/^\uFEFF/, '').trim();
      return text.split(/\r?\n/)[0]?.trim() || null;
    } catch {
      return null;
    }
  }

  /** In-flight direct local chats (Studio mode), so Stop can cancel them. */
  private readonly localChats = new Map<string, AbortController>();

  private localListCache: { at: number; list: LocalModelList } | null = null;

  /** Lists models from the OpenAI-compatible server. Listing never loads a model, so 5 s is plenty. */
  async getLocalModelList(forceRefresh = false): Promise<LocalModelList> {
    if (!this.usesOpenAiBackend()) {
      const models = await this.getOllamaModels(forceRefresh);
      return models.length
        ? { models, state: 'ok', message: '' }
        : { models, state: 'empty', message: 'Ollama has no models installed (or is not running).' };
    }
    if (!forceRefresh && this.localListCache && Date.now() - this.localListCache.at < 15_000) {
      return this.localListCache.list;
    }
    const base = normalizeOpenAiBase(this.store.getSettings().openaiBaseUrl);
    const mk = (state: LocalBackendState, message: string, models: string[] = []): LocalModelList => ({
      models,
      state,
      message,
    });
    let list: LocalModelList;
    const key = await this.readOpenAiKey();
    if (!key) {
      list = mk('no-key', `No API key found. Set a key file or environment variable in Settings > Local CLIs & Privacy.`);
    } else {
      try {
        const res = await fetch(`${base}/models`, {
          headers: { authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(5000),
        });
        if (res.status === 401 || res.status === 403) {
          list = mk('auth', `Server at ${base} rejected the API key (${res.status}).`);
        } else if (!res.ok) {
          list = mk('unreachable', `Server at ${base} answered ${res.status} to /models.`);
        } else {
          const models = parseOpenAiModels(await res.json().catch(() => null));
          list = models.length
            ? mk('ok', '', models)
            : mk('empty', `Server at ${base} is up but lists no models.`);
        }
      } catch (e) {
        const code = (e as { cause?: { code?: string } })?.cause?.code;
        list = mk('unreachable', `Server not reachable at ${base}${code ? ` (${code})` : ''}.`);
      }
    }
    this.localListCache = { at: Date.now(), list };
    return list;
  }

  /** Model ids for the picker, whichever backend is active. */
  async getLocalModels(forceRefresh = false): Promise<string[]> {
    return (await this.getLocalModelList(forceRefresh)).models;
  }

  async getOllamaModels(forceRefresh = false): Promise<string[]> {
    if (this.usesOpenAiBackend()) return (await this.getLocalModelList(forceRefresh)).models;
    return this.getOllamaModelsRaw(forceRefresh);
  }

  private async getOllamaModelsRaw(forceRefresh = false): Promise<string[]> {
    if (
      !forceRefresh &&
      this.ollamaModelsCache &&
      Date.now() - this.ollamaModelsCache.at < 15_000
    ) {
      return this.ollamaModelsCache.models;
    }
    if (this.ollamaModelsInflight) return this.ollamaModelsInflight;

    const job = (async () => {
      const configured = (
        this.store.getSettings().ollamaBaseUrl || 'http://127.0.0.1:11434'
      ).replace(/\/+$/, '');
      const urls = [configured];
      if (configured.includes('127.0.0.1')) urls.push(configured.replace('127.0.0.1', 'localhost'));

      for (const base of urls) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 1200);
          const res = await fetch(`${base}/api/tags`, { signal: controller.signal });
          clearTimeout(timer);
          if (!res.ok) continue;
          const json = (await res.json()) as { models?: { name?: string }[] };
          const names = (json.models || [])
            .map((m) => String(m.name || '').trim())
            .filter(Boolean);
          if (names.length > 0) {
            this.ollamaModelsCache = { at: Date.now(), models: names };
            return names;
          }
        } catch {
          // try next url
        }
      }
      this.ollamaModelsCache = { at: Date.now(), models: [] };
      return [];
    })().finally(() => {
      this.ollamaModelsInflight = null;
    });

    this.ollamaModelsInflight = job;
    return job;
  }

  async getProviderStatuses(forceRefresh = false): Promise<ProviderStatus[]> {
    const custom = this.store.getSettings().customCliPaths;
    const cacheKey = JSON.stringify(custom || {});
    if (
      !forceRefresh &&
      this.providerStatusesCache &&
      this.providerStatusesCache.key === cacheKey &&
      Date.now() - this.providerStatusesCache.at < 10 * 60_000
    ) {
      return this.providerStatusesCache.statuses;
    }
    if (this.providerStatusesInflight) return this.providerStatusesInflight;

    const providers: ProviderId[] = ['claude', 'antigravity', 'ollama', 'codex'];
    const job = Promise.all(
      providers.map(async (provider) => {
        const resolved = forceRefresh
          ? await startResolveBinary(`${provider}|${custom[provider]?.trim() || ''}`, provider, custom[provider])
          : await resolveBinaryCached(provider, custom[provider]);
        if (resolved?.error) {
          return {
            provider,
            label: PROVIDER_LABELS[provider],
            available: false,
            path: resolved.path,
            version: undefined,
            installHint: resolved.error,
          };
        }
        const found = resolved;
        if (provider === 'ollama') {
          const openai = this.usesOpenAiBackend();
          const list = await this.getLocalModelList(forceRefresh);
          const models = list.models;
          const available = (openai || Boolean(found)) && models.length > 0;
          const backendName = openai ? 'OpenAI-compatible' : 'Ollama';
          const detail = openai
            ? models.length > 0
              ? `direct chat · ${models.length} model${models.length === 1 ? '' : 's'} on the server`
              : list.message
            : found
            ? models.length > 0
              ? `qwen ${found.version || ''} · ${models.length} ${backendName} model${models.length === 1 ? '' : 's'}`
              : openai
                ? `qwen ${found.version || ''} · ${list.message}`
                : `qwen ${found.version || ''} (start Ollama to list models)`
            : undefined;
          return {
            provider,
            label: PROVIDER_LABELS[provider],
            available,
            path: found?.path,
            version: detail,
            installHint: INSTALL_HINTS[provider],
            keyFound: openai ? list.state !== 'no-key' : undefined,
          };
        }
        return {
          provider,
          label: PROVIDER_LABELS[provider],
          available: Boolean(found),
          path: found?.path,
          version: found?.version,
          installHint: INSTALL_HINTS[provider],
        };
      })
    )
      .then((statuses) => {
        this.providerStatusesCache = { at: Date.now(), key: cacheKey, statuses };
        return statuses;
      })
      .finally(() => {
        this.providerStatusesInflight = null;
      });

    this.providerStatusesInflight = job;
    return job;
  }

  getPendingConfirmations(): PendingConfirmationRequest[] {
    return Array.from(this.pendingConfirmations.values()).map((entry) => entry.meta);
  }

  getPendingConfirmationForSession(sessionId: string): PendingConfirmationRequest | null {
    for (const entry of this.pendingConfirmations.values()) {
      if (entry.sessionId === sessionId) return entry.meta;
    }
    return null;
  }

  respondConfirmation(decision: ConfirmationDecision): { ok: boolean } {
    const entry = this.pendingConfirmations.get(decision.requestId);
    if (!entry) return { ok: false };
    this.pendingConfirmations.delete(decision.requestId);
    try {
      entry.resolve(decision);
    } catch {
      // ignore broken pipe
    }
    this.emit({
      type: 'confirmation-resolved',
      sessionId: entry.sessionId,
      confirmationRequestId: decision.requestId,
    });
    return { ok: true };
  }

  private clearPendingConfirmationsForSession(sessionId: string): void {
    for (const [reqId, entry] of Array.from(this.pendingConfirmations.entries())) {
      if (entry.sessionId === sessionId) {
        this.pendingConfirmations.delete(reqId);
        this.emit({
          type: 'confirmation-resolved',
          sessionId,
          confirmationRequestId: reqId,
        });
      }
    }
  }

  stopSession(sessionId: string): void {
    // Closed (or about to be deleted): its Codex process can no longer call the session tools.
    this.sessionToolBridge?.revoke(sessionId);
    this.onDemandMcp.revoke(sessionId);
    const starting = this.startCancels.get(sessionId);
    if (starting) starting.cancelled = true;
    this.coldCompactions.get(sessionId)?.markStopped();
    this.idleWaiters.get(sessionId)?.();
    this.idleJobs.get(sessionId)?.cancel('Stopped.');
    this.clearPendingConfirmationsForSession(sessionId);
    const acp = this.persistentAcp.get(sessionId);
    if (acp) {
      this.persistentAcp.delete(sessionId);
      acp.dispose();
    }
    const codex = this.persistentCodex.get(sessionId);
    if (codex) {
      this.persistentCodex.delete(sessionId);
      codex.dispose();
    }
    // If the user explicitly stops a nested Antigravity sub-session, stop its tailer cleanly
    for (const entry of this.persistentAcp.values()) {
      for (const tailer of Array.from(entry.activeSubagents)) {
        if (tailer.getChildSessionId() === sessionId) {
          tailer.stop();
          entry.activeSubagents.delete(tailer);
        }
      }
    }
    const localChat = this.localChats.get(sessionId);
    if (localChat) {
      localChat.abort();
      // Free the session now (its loop finishes a moment later): a send right after Stop must work.
      this.localChats.delete(sessionId);
    }
    const proc = this.activeProcesses.get(sessionId);
    if (proc) {
      killProcessTree(proc);
      this.activeProcesses.delete(sessionId);
    }
    const session = this.store.getSession(sessionId);
    if (session && (session.status === 'running' || session.stateDetail || session.activeBackgroundTasks?.length)) {
      if (session.status === 'running') session.status = 'idle';
      session.stateDetail = undefined;
      session.activeBackgroundTasks = undefined;
      session.updatedAt = Date.now();
      this.store.scheduleSave();
      this.emit({ type: 'session-updated', session });
    }
  }

  /**
   * Stop button: interrupt the running Claude turn but keep the session process (and its
   * background subagents) alive, like Esc in Claude Code. Other providers are stopped as before.
   */
  interruptSession(sessionId: string): void {
    this.autoResumeHooks?.onUserStop(sessionId);
    const idleWaiter = this.idleWaiters.get(sessionId);
    if (idleWaiter) {
      // The message waiting for the idle compaction must not go out (the compaction itself carries on).
      idleWaiter();
      return;
    }
    if (this.coldCompactions.has(sessionId)) {
      // The message waiting behind the compaction must not go out.
      this.stopSession(sessionId);
      this.emit({ type: 'run-finished', sessionId });
      return;
    }
    // GPT: interrupt the Codex turn and keep its process (and thread) for the next message.
    const codex = this.persistentCodex.get(sessionId);
    if (codex && codex.alive && codex.isTurnActive()) {
      this.clearPendingConfirmationsForSession(sessionId);
      if (codex.interrupt()) return;
    }
    const live = this.liveClaude.get(sessionId);
    if (live && live.child.exitCode === null) {
      if (live.isTurnActive()) {
        this.clearPendingConfirmationsForSession(sessionId);
        if (live.interrupt()) return;
      } else {
        return; // nothing running in the foreground; leave background tasks alone
      }
    }
    this.stopSession(sessionId);
  }

  private enforceLiveClaudeCap(): void {
    const idle = [...this.liveClaude.entries()]
      .filter(
        ([sid, h]) =>
          h.child.exitCode === null &&
          !h.isTurnActive() &&
          !h.hasBackgroundTasks()
      )
      .map(([, h]) => h);
    if (idle.length <= MAX_IDLE_LIVE_CLAUDE) return;
    idle.sort((a, b) => a.lastActiveAt() - b.lastActiveAt());
    for (const h of idle.slice(0, idle.length - MAX_IDLE_LIVE_CLAUDE)) h.finish();
  }

  stopAll(): void {
    for (const job of Array.from(this.idleJobs.values())) job.cancel('Chud Code closed.');
    for (const id of Array.from(this.persistentAcp.keys())) {
      this.stopSession(id);
    }
    for (const id of Array.from(this.persistentCodex.keys())) {
      this.stopSession(id);
    }
    this.codexService?.dispose();
    this.sessionToolBridge?.stop();
    this.onDemandMcp.stop();
    for (const id of Array.from(this.activeProcesses.keys())) {
      this.stopSession(id);
    }
    for (const id of Array.from(this.localChats.keys())) {
      this.stopSession(id);
    }
    this.ollamaProxy.stop();
  }

  async sendMessage(
    req: SendMessageRequest,
    internal: { origin?: TurnOrigin; autoResume?: boolean } = {}
  ): Promise<{ ok: boolean; error?: string }> {
    // A send awaits (CLI lookup, git snapshot, proxy start) before its process is registered; a second
    // send in that window would start a second process for the same session.
    const id = req?.sessionId;
    if (typeof id === 'string' && this.startingSessions.has(id)) {
      return { ok: false, error: 'Session is already running. Stop it before sending another message.' };
    }
    const startToken = { cancelled: false };
    if (typeof id === 'string') {
      this.startingSessions.add(id);
      this.startCancels.set(id, startToken);
    }
    try {
      const session = typeof id === 'string' ? this.store.getSession(id) : undefined;
      if (session) {
        const held = await this.settleIdleFork(session, req);
        if (held) return held;
      }
      const reason = session ? this.compactFirstReason(session, req) : null;
      if (session && reason) return await this.compactThenSend(session, req, internal, reason);
      return await this.sendMessageNow(req, internal);
    } finally {
      if (typeof id === 'string') {
        this.startingSessions.delete(id);
        if (this.startCancels.get(id) === startToken) this.startCancels.delete(id);
      }
    }
  }

  private claudeCompactWindow(session: Session, model: string | undefined, pct: number): number {
    const cwd =
      session.cwd ||
      this.store.getProject(session.projectId)?.path ||
      path.join(this.store.getDataDir(), 'scratch');
    const wanted = autoCompactWindow(pct, modelContextWindow(model, this.store.getSettings().pricing));
    return Math.min(wanted, configuredCompactWindow(cwd) ?? wanted);
  }

  /** The settings baked into a Claude process's env (auto-compact and the app label); a change needs a restart. */
  private claudeAutoCompactKey(session: Session, model: string | undefined): string {
    const settings = this.store.getSettings();
    const pct = settings.autoCompactPct;
    const compactKey = autoCompactEnvKey(pct, isAutoCompactPct(pct) ? this.claudeCompactWindow(session, model, pct) : undefined);
    return `${compactKey}|label:${claudeAppLabelEnabled(settings) ? 1 : 0}|lean:${leanChildApplies(session, settings) ? 1 : 0}`;
  }

  /** The folder a session's CLI runs in. */
  private resolveWorkingCwd(session: Session): { cwd: string; error?: undefined } | { cwd?: undefined; error: string } {
    if (session.cwd) {
      // Per-session folder (a start_session worktree or another folder the user named)
      if (!path.isAbsolute(session.cwd) || !fs.existsSync(session.cwd) || !fs.statSync(session.cwd).isDirectory()) {
        return { error: `This session's folder is missing: ${session.cwd.slice(0, 300)}` };
      }
      return { cwd: session.cwd };
    }
    const project = this.store.getProject(session.projectId);
    if (project) return { cwd: project.path };
    if (session.projectId === '__no_folder__') {
      const scratch = path.join(this.store.getDataDir(), 'scratch');
      fs.mkdirSync(scratch, { recursive: true });
      return { cwd: scratch };
    }
    return { error: 'Project not found.' };
  }

  /**
   * The config folder of the session's added Claude account, or undefined for this PC's login. Throws
   * when the account can't be used: a chat never runs on another login than its own.
   */
  private claudeAccountDir(session: Session): string | undefined {
    const settings = this.store.getSettings();
    const problem = claudeAccountProblem(settings, session.claudeAccountId);
    if (problem) throw new Error(problem);
    return findClaudeAccount(settings, session.claudeAccountId)?.configDir;
  }

  /** A session CLI's environment (browser bridge, and for Claude the session id and auto-compact setting). */
  private async buildChildEnv(session: Session): Promise<NodeJS.ProcessEnv> {
    await this.ensureBrowserBridge();
    const configDir = session.provider === 'claude' ? this.claudeAccountDir(session) : undefined;
    const childEnv: NodeJS.ProcessEnv = configDir ? claudeAccountEnv(process.env, configDir) : { ...process.env };
    if (this.browserBridge && this.browserBridge.getBaseUrl()) {
      childEnv.CHUD_BROWSER_URL = this.browserBridge.getBaseUrl();
      childEnv.CHUD_BROWSER_TOKEN = this.browserBridge.getToken();
      childEnv.CHUD_BROWSER_CLI = this.browserBridge.getMcpScriptPath();
    }
    if (session.provider === 'claude') {
      // Lets tools/hooks inside the session know which Chud Code session they run in.
      childEnv.CHUD_SESSION_ID = session.id;
      applyClaudeAppLabel(childEnv, claudeAppLabelEnabled(this.store.getSettings()));
      if (leanChildApplies(session, this.store.getSettings())) applyLeanChildEnv(childEnv);
      const autoCompactPct = this.store.getSettings().autoCompactPct;
      if (autoCompactPct === 0) {
        childEnv.DISABLE_AUTO_COMPACT = '1';
        delete childEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
        delete childEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
      } else if (isAutoCompactPct(autoCompactPct)) {
        // The slider caps the context at that share of the model's window; the CLI compacts as it nears it.
        childEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(this.claudeCompactWindow(session, session.model, autoCompactPct));
        delete childEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
        delete childEnv.DISABLE_AUTO_COMPACT;
      }
    }
    await this.heavyJobs?.start();
    this.heavyJobs?.applyEnv(childEnv, session.id, session.provider === 'claude');
    if (session.provider === 'antigravity') {
      // agy's own update check spawns a helper with a new, visible console (a cmd/Terminal flash on Windows).
      childEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    }
    return childEnv;
  }

  /** The stream-json `initialize` request registering SDK hooks, or null when there are none. */
  private claudeInitializeLine(sessionId?: string): string | null {
    const hookMatchers = (this.sdkMcpHost?.hookMatchers?.(sessionId) || []).filter(
      (h) => h.event === 'PreToolUse' && /^[A-Za-z0-9_|*-]{1,100}$/.test(h.matcher) && /^[a-z0-9_]{1,64}$/.test(h.callbackId)
    );
    if (hookMatchers.length === 0) return null;
    // SDK hooks (e.g. route SendMessage to local_… session ids into Chud Code's session messaging)
    return (
      JSON.stringify({
        type: 'control_request',
        request_id: `chud-init-${crypto.randomUUID()}`,
        request: {
          subtype: 'initialize',
          hooks: { PreToolUse: hookMatchers.map((h) => ({ matcher: h.matcher, hookCallbackIds: [h.callbackId] })) },
        },
      }) + '\n'
    );
  }

  /**
   * Whether this message has to compact the chat first: 'cold' (a big Claude chat whose cache has
   * expired) or 'threshold' (a Gemini or local chat the last turn left over the auto-compact threshold).
   * A Claude chat over the threshold needs nothing here: its CLI compacts before it runs the message.
   */
  private compactFirstReason(session: Session, req: SendMessageRequest): 'cold' | 'threshold' | null {
    const pct = this.store.getSettings().autoCompactPct;
    if (pct === 0 || session.status === 'running' || isContextCommand(req.prompt)) return null;
    if (req.provider && req.provider !== session.provider) return null;
    let reason: 'cold' | 'threshold';
    if (needsColdCompact(session, this.clock())) {
      reason = 'cold';
    } else if (
      thresholdCompactDue(session, pct) &&
      // Studio chats trim their own history; background work must not be cut off by a compaction.
      !(session.provider === 'ollama' && this.usesOpenAiBackend()) &&
      !session.activeBackgroundTasks?.length &&
      this.getBackgroundTaskCount(session.id) === 0
    ) {
      reason = 'threshold';
    } else {
      return null;
    }
    // A compaction that failed is not repeated for the very next message, so the chat can't get stuck.
    return this.skipColdCompactOnce.delete(session.id) ? null : reason;
  }

  /** True when Claude's CLI would compact this chat before running the message (over the threshold). */
  private claudeCompactsOnSend(session: Session, req: SendMessageRequest): boolean {
    const { autoCompactPct: pct, pricing } = this.store.getSettings();
    if (pct === 0 || session.provider !== 'claude' || isContextCommand(req.prompt)) return false;
    const model = req.model || session.model;
    const window = isAutoCompactPct(pct) ? this.claudeCompactWindow(session, model, pct) : modelContextWindow(model, pricing);
    return (session.lastContextTokens || 0) >= window - CLAUDE_COMPACT_RESERVE_TOKENS;
  }

  /** Compact the chat first, then send the message into the much smaller context. */
  private async compactThenSend(
    session: Session,
    req: SendMessageRequest,
    internal: { origin?: TurnOrigin; autoResume?: boolean },
    reason: 'cold' | 'threshold'
  ): Promise<{ ok: boolean; error?: string }> {
    let compacted = false;
    let stopped = false;
    let timedOut = false;
    let finish: () => void = () => {};
    const done = new Promise<void>((resolve) => (finish = resolve));
    const timeout = setTimeout(() => {
      timedOut = true;
      finish();
    }, COLD_COMPACT_TIMEOUT_MS);
    this.coldCompactions.set(session.id, {
      markCompacted: () => {
        compacted = true;
      },
      markStopped: () => {
        stopped = true;
        finish();
      },
      holds: (turnOk) => {
        if (stopped) return false;
        if (reason === 'cold') return turnOk && compacted;
        // These CLIs report no compaction event: a clean end of the turn is the sign.
        if (turnOk) compacted = true;
        // The chat still fits its window, so a failed compaction doesn't keep the message back.
        return session.status !== 'rate_limited';
      },
      finish: () => finish(),
    });
    const command = session.provider === 'ollama' ? '/compress' : '/compact';
    try {
      const started = await this.sendMessageNow({ ...req, prompt: command, attachments: undefined }, internal);
      if (!started.ok) return started;
      await done;
    } finally {
      clearTimeout(timeout);
      this.coldCompactions.delete(session.id);
    }

    const sendAnyway = reason === 'threshold' && !timedOut && session.status !== 'rate_limited';
    if (!stopped && (compacted || sendAnyway)) {
      if (!compacted) this.skipColdCompactOnce.add(session.id);
      // The session stayed "running" through the compaction so nothing else slipped in between.
      session.status = 'idle';
      let res: { ok: boolean; error?: string } = { ok: false, error: 'Failed to send after compacting.' };
      try {
        res = await this.sendMessageNow(req, internal);
      } finally {
        if (!res.ok) {
          this.emit({ type: 'session-updated', session });
          this.emit({ type: 'run-finished', sessionId: session.id });
        }
      }
      return res;
    }

    if (stopped) return { ok: false, error: "Stopped while compacting. Your message wasn't sent." };
    if (session.status === 'running') {
      this.stopSession(session.id); // timed out
      this.emit({ type: 'run-finished', sessionId: session.id });
    }
    if (session.status === 'rate_limited') {
      return { ok: false, error: "The usage limit was hit while compacting. Your message wasn't sent." };
    }
    this.skipColdCompactOnce.add(session.id);
    return {
      ok: false,
      error: "Compacting this chat failed, so your message wasn't sent. Send it again to skip compacting.",
    };
  }

  // ---- Idle compaction (see shared/idleCompact.ts) ----

  /** Replace the clock idle compaction reads (tests use a fake one). */
  setClock(now: () => number): void {
    this.clock = now;
  }

  /** Where the Claude CLI keeps its transcripts (tests point it at a temp folder). */
  setClaudeProjectsRoot(root: () => string): void {
    this.claudeProjectsRoot = root;
  }

  setIdleCompactTimeout(ms: number): void {
    this.idleCompactTimeoutMs = ms;
  }

  /** Resolves once no idle compaction is running (tests). */
  async whenIdleCompactionsSettled(): Promise<void> {
    while (this.idleJobs.size > 0) await Promise.all([...this.idleJobs.values()].map((j) => j.done));
  }

  hasIdleCompaction(sessionId: string): boolean {
    return this.idleJobs.has(sessionId);
  }

  /**
   * Call when chats were settled or archived: one that is compacting in the background stops now. (One
   * that isn't due yet never starts: idleForkDue reads the same state.) A fork that is already finished
   * is kept, as it costs nothing and is ready if the chat is reopened.
   */
  cancelParkedCompactions(sessions: readonly Session[] = this.store.getSnapshot().sessions): void {
    if (this.idleJobs.size === 0) return;
    for (const session of sessions) {
      if (!isParkedChat(session)) continue;
      const job = this.idleJobs.get(session.id);
      // A message is waiting for this one, so the chat is being reopened.
      if (!job || this.idleWaiters.has(session.id)) continue;
      // Undoing the settle before the cache expires lets it run again.
      this.idleAttempted.delete(job.key);
      job.cancel(session.archived ? 'The chat was archived.' : 'The chat was settled.');
    }
  }

  /**
   * Called every few seconds: starts the idle compactions that are due and drops prepared forks that
   * went stale. Never touches a chat that is running, starting, waiting on the user or running tasks.
   */
  idleCompactTick(now = this.clock()): void {
    const settings = this.store.getSettings();
    const enabled = idleCompactEnabled(settings);
    const cfg = idleCompactConfig(settings);
    this.cancelParkedCompactions();
    for (const session of this.store.getSnapshot().sessions) {
      if (session.provider !== 'claude') continue;
      if (session.idleFork) {
        // A fork already paid for is kept when only the cache-miss switch turned the feature off.
        const stale = settings.autoCompactPct === 0 || !forkMatchesBase(session, session.idleFork);
        if (stale && !this.startingSessions.has(session.id)) this.dropIdleFork(session, 'dropped');
        continue;
      }
      if (!enabled || this.idleJobs.has(session.id) || this.idleJobs.size >= MAX_IDLE_JOBS) continue;
      if (!idleForkDue(session, now, cfg)) continue;
      const key = `${session.cliSessionId}:${lastClaudeCallAt(session)}`;
      if (this.idleAttempted.has(key)) continue;
      if (
        this.isSessionBusy(session.id) ||
        this.coldCompactions.has(session.id) ||
        session.activeBackgroundTasks?.length ||
        this.getBackgroundTaskCount(session.id) > 0 ||
        this.getPendingConfirmationForSession(session.id)
      ) {
        continue;
      }
      const live = this.liveClaude.get(session.id);
      if (live && live.child.exitCode === null && (live.isTurnActive() || live.hasBackgroundTasks())) continue;
      this.idleAttempted.add(key);
      this.startIdleFork(session, key);
    }
  }

  /**
   * Before a message goes out: cancel or wait for a running idle compaction, then switch the chat to
   * its compacted fork (the original's cache has expired, or it is over the auto-compact threshold and
   * would be compacted for this message anyway) or drop the fork (the user came back in time, or the chat
   * changed since). Returns an error when the message must not be sent (Stop while waiting).
   */
  private async settleIdleFork(session: Session, req: SendMessageRequest): Promise<{ ok: false; error: string } | null> {
    const settings = this.store.getSettings();
    const cfg = idleCompactConfig(settings);
    const forkUsable = settings.autoCompactPct !== 0;
    const nextProvider = req.provider || session.provider;
    const compactsAnyway = this.claudeCompactsOnSend(session, req);
    const job = this.idleJobs.get(session.id);
    if (job) {
      const needed = compactsAnyway || this.clock() - job.baseLastCallAt >= cfg.switchMs;
      if (!needed || !forkUsable || nextProvider !== 'claude') {
        // Back within the hour: the original is still cached, so it continues and the fork is abandoned
        // asynchronously — don't block the user's send waiting up to 3 s for taskkill to exit the fork.
        job.cancel('The chat was used again before the compaction finished.');
      } else if (await this.waitForIdleJob(session, job)) {
        this.emit({ type: 'run-finished', sessionId: session.id });
        return { ok: false, error: "Stopped while the idle compaction finished. Your message wasn't sent." };
      }
    }
    const decision = idleForkDecision(session, this.clock(), cfg, forkUsable, nextProvider, compactsAnyway);
    if (decision === 'adopt') {
      if (!this.adoptIdleFork(session)) this.dropIdleFork(session, 'dropped');
    } else if (decision === 'drop') {
      this.dropIdleFork(session, 'dropped');
    }
    return null;
  }

  /** Shows the chat as busy until the job ends. True when Stop was pressed meanwhile. */
  private async waitForIdleJob(session: Session, job: IdleJob): Promise<boolean> {
    let stop: () => void = () => {};
    const stopped = new Promise<boolean>((resolve) => (stop = () => resolve(true)));
    this.idleWaiters.set(session.id, stop);
    const before = session.status;
    session.status = 'running';
    session.stateDetail = 'Finishing the compaction prepared while idle…';
    session.updatedAt = Date.now();
    this.emit({ type: 'session-updated', session });
    try {
      return await Promise.race([job.done.then(() => false), stopped]);
    } finally {
      this.idleWaiters.delete(session.id);
      if (session.status === 'running') session.status = before === 'running' ? 'idle' : before;
      session.stateDetail = undefined;
      this.emit({ type: 'session-updated', session });
    }
  }

  /** Point the chat at its compacted fork. False when the original's process can't be let go. */
  private adoptIdleFork(session: Session): boolean {
    const fork = session.idleFork;
    if (!fork) return false;
    const live = this.liveClaude.get(session.id);
    if (live && live.child.exitCode === null) {
      if (live.isTurnActive() || live.hasBackgroundTasks()) return false;
      // The idle process runs the original conversation: it must not take this message.
      this.liveClaude.delete(session.id);
      if (this.activeProcesses.get(session.id) === live.child) this.activeProcesses.delete(session.id);
      const child = live.child;
      live.finish();
      setTimeout(() => {
        if (child.exitCode === null) {
          killProcessTree(child);
        }
      }, 2000).unref?.();
    }
    session.cliSessionId = fork.cliSessionId;
    session.forkFromCliSessionId = undefined;
    session.lastContextTokens = fork.postTokens;
    // The fork's call is the latest one: its small context is what a cold resume would re-read.
    session.lastClaudeCallAt = fork.preparedAt;
    session.idleFork = undefined;
    session.updatedAt = Date.now();
    this.store.scheduleSave();
    this.emit({ type: 'session-updated', session });
    this.limitLog.idleCompact(session.id, {
      action: 'adopted',
      cli: fork.cliSessionId,
      base: fork.baseCliSessionId,
      postTokens: fork.postTokens,
    });
    return true;
  }

  private dropIdleFork(session: Session, action: string): void {
    const fork = session.idleFork;
    if (!fork) return;
    session.idleFork = undefined;
    this.store.scheduleSave();
    this.emit({ type: 'session-updated', session });
    this.limitLog.idleCompact(session.id, { action, cli: fork.cliSessionId, base: fork.baseCliSessionId });
    void this.discardForkTranscript(session, fork.cliSessionId);
  }

  /**
   * Deletes an unused fork's transcript, so it doesn't turn up in `claude --resume` or a Claude import.
   * Only a file named after the fork's own (new) session id is touched: the original is never deleted.
   */
  private async discardForkTranscript(session: Session, forkId: string): Promise<void> {
    const id = safeSessionId(forkId);
    if (!id) return;
    const account = findClaudeAccount(this.store.getSettings(), session.claudeAccountId);
    if (session.claudeAccountId && !account) return;
    const root = account ? path.join(account.configDir, 'projects') : this.claudeProjectsRoot();
    try {
      for (const dir of await fs.promises.readdir(root, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        try {
          await fs.promises.unlink(path.join(root, dir.name, `${id}.jsonl`));
          return;
        } catch {
          // not in this folder
        }
      }
    } catch {
      // no transcripts folder
    }
  }

  private setIdleCompactStatus(patch: Partial<IdleCompactStatus>): void {
    const next: IdleCompactStatus = { ...(this.store.getSettings().idleCompactStatus || {}), ...patch };
    delete next.reenable;
    this.store.updateSettings({ idleCompactStatus: next });
    this.emit({ type: 'idle-compact-status', idleCompactStatus: next });
  }

  private startIdleFork(session: Session, key: string): void {
    const base = idleForkBase(session);
    const ctl = { cancelled: false, reason: '', child: null as ChildProcessWithoutNullStreams | null, wake: () => {} };
    const job: IdleJob = {
      baseLastCallAt: base.baseLastCallAt,
      key,
      done: Promise.resolve(),
      cancel: (reason) => {
        if (ctl.cancelled) return;
        ctl.cancelled = true;
        ctl.reason = reason;
        if (ctl.child) killProcessTree(ctl.child);
        ctl.wake();
      },
    };
    this.idleJobs.set(session.id, job);
    job.done = this.runIdleFork(session, base, ctl)
      .catch((err) => console.error(`[cliRunner] idle compaction failed (session ${session.id}):`, err))
      .finally(() => {
        if (this.idleJobs.get(session.id) === job) this.idleJobs.delete(session.id);
      });
  }

  /**
   * Forks the chat's CLI session (`--resume <id> --fork-session`), launched exactly like the chat itself
   * so the prompt cache prefix matches, and runs /compact on the fork. The original is never written to.
   */
  private async runIdleFork(
    session: Session,
    base: IdleForkBase,
    ctl: { cancelled: boolean; reason: string; child: ChildProcessWithoutNullStreams | null; wake: () => void }
  ): Promise<void> {
    const outcome: IdleForkOutcome = {
      forkId: '',
      compacted: false,
      preTokens: 0,
      postTokens: 0,
      result: undefined,
      results: [],
      leftoverTurnEnded: false,
      failure: '',
      limited: false,
      timedOut: false,
    };
    const finish = () => this.finishIdleFork(session, base, outcome, ctl);

    const cwd = this.resolveWorkingCwd(session);
    if (cwd.error !== undefined) {
      outcome.failure = cwd.error;
      return finish();
    }
    const accountProblem = claudeAccountProblem(this.store.getSettings(), session.claudeAccountId);
    if (accountProblem) {
      outcome.failure = accountProblem;
      return finish();
    }
    const binary = await resolveBinaryCached('claude', this.store.getSettings().customCliPaths.claude);
    if (!binary || binary.error || !binary.launch) {
      outcome.failure = binary?.error || 'Claude Code CLI not found.';
      return finish();
    }
    const env = await this.buildChildEnv(session);
    if (ctl.cancelled) return finish();
    const args = this.buildCliArgs({ ...session, cliSessionId: undefined, forkFromCliSessionId: base.baseCliSessionId }, '');
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(binary.launch.exe, [...binary.launch.prefixArgs, ...args], {
        cwd: cwd.cwd,
        windowsHide: true,
        shell: false,
        env,
      });
    } catch (err) {
      outcome.failure = `Failed to launch the CLI: ${err instanceof Error ? err.message : String(err)}`;
      return finish();
    }
    ctl.child = child;
    guardStdin(child, `idle-compact ${session.id}`);
    this.gateHeavyJobs(child, session.id, env);
    const write = (o: unknown) => {
      if (child.exitCode !== null || !child.stdin.writable) return;
      try {
        child.stdin.write(JSON.stringify(o) + '\n', 'utf8');
      } catch {
        // ignore broken pipe
      }
    };
    // The CLI names this uuid on the result that answers /compact (user_message_uuid). A resumed chat can
    // first end a turn left over from its last process (e.g. a background task that process left running):
    // that result names no message and must not be taken for the compaction's.
    const compactUuid = crypto.randomUUID();
    /** Set once the CLI shows it is handling /compact (for CLIs that don't name the message on the result). */
    let compactSeen = false;
    try {
      const init = this.claudeInitializeLine(session.id);
      if (init) child.stdin.write(init, 'utf8');
      child.stdin.write(
        JSON.stringify({ type: 'user', uuid: compactUuid, message: { role: 'user', content: '/compact' } }) + '\n',
        'utf8'
      );
    } catch {
      // the close handler reports it
    }

    const onEvent = (ev: Record<string, unknown>) => {
      const sid = ev.session_id;
      if (typeof sid === 'string' && sid !== base.baseCliSessionId && safeSessionId(sid)) outcome.forkId = sid;
      const topLevel = !(typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id);
      if (ev.type === 'control_request' && typeof ev.request_id === 'string') {
        const reqObj = (ev.request && typeof ev.request === 'object' ? ev.request : {}) as Record<string, unknown>;
        // The tool list must be served as in the chat (it is part of the cached prefix); no tool may run.
        if (reqObj.subtype === 'mcp_message') void this.answerSdkMcpRequest(session.id, child, ev.request_id, reqObj);
        else if (reqObj.subtype === 'hook_callback') void this.answerHookCallback(session.id, child, ev.request_id, reqObj);
        else if (reqObj.subtype === 'can_use_tool') {
          write({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: ev.request_id,
              response: { behavior: 'deny', message: 'No tools while compacting.' },
            },
          });
        }
        return;
      }
      if (ev.type === 'rate_limit_event') {
        // The log and live usage bars track this PC's login only.
        if (!session.claudeAccountId) {
          this.limitLog.rateLimitEvent(session.id, outcome.forkId || undefined, ev.rate_limit_info);
          this.onMainClaudeRateLimit?.(ev.rate_limit_info);
        }
        if ((ev.rate_limit_info as { status?: unknown } | undefined)?.status === 'rejected') outcome.limited = true;
        return;
      }
      if (ev.type === 'system' && ev.subtype === 'status' && (ev.status === 'compacting' || ev.compact_result !== undefined)) {
        compactSeen = true;
        if (ev.compact_result === 'failed') {
          outcome.failure ||= typeof ev.compact_error === 'string' && ev.compact_error ? ev.compact_error : 'Compaction failed.';
        }
        return;
      }
      if (ev.type === 'user' && topLevel) {
        const content = (ev.message as { content?: unknown } | undefined)?.content;
        if (typeof content === 'string' && /<local-command-std(err|out)>/.test(content)) {
          compactSeen = true;
          // What /compact printed when it failed or refused, word for word.
          const text = content.replace(/<\/?local-command-std(err|out)>/g, '').trim().slice(0, 300);
          if (/<local-command-stderr>/.test(content) || content.includes('Error during compaction')) outcome.failure = text;
        }
        return;
      }
      if (ev.type === 'system' && ev.subtype === 'compact_boundary' && topLevel) {
        const meta = ev.compact_metadata as { pre_tokens?: unknown; post_tokens?: unknown } | undefined;
        compactSeen = true;
        outcome.compacted = true;
        outcome.preTokens = Number(meta?.pre_tokens) || 0;
        outcome.postTokens = Number(meta?.post_tokens) || 0;
        return;
      }
      if (ev.type === 'result') {
        outcome.results.push(ev);
        const answers = ev.user_message_uuid;
        const isCompactResult =
          answers === compactUuid || (answers === undefined && (compactSeen || outcome.leftoverTurnEnded));
        if (!isCompactResult) {
          // A turn left over from the resumed chat ended; /compact is still queued behind it.
          if (answers === undefined) outcome.leftoverTurnEnded = true;
          return;
        }
        outcome.result = ev;
        // Done: let the CLI flush its transcript and exit (the close handler settles), then make sure it's gone.
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        setTimeout(() => {
          if (child.exitCode === null) {
            killProcessTree(child);
          }
        }, 2000).unref?.();
      }
    };

    await new Promise<void>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        outcome.timedOut = true;
        killProcessTree(child);
        settle();
      }, this.idleCompactTimeoutMs);
      function settle() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      }
      ctl.wake = settle;
      if (ctl.cancelled) settle();
      const lines = createLineSplitter((raw) => {
        const parsed = parseJsonObject(raw.trim());
        if (!parsed) return;
        try {
          onEvent(parsed);
        } catch (err) {
          console.error(`[cliRunner] idle compaction event failed (session ${session.id}):`, err);
        }
      });
      decodeChildOutput(child);
      child.stdout.on('data', (chunk: string) => lines.push(chunk));
      child.stderr.on('data', () => {}); // drained; failures are read from stdout
      child.on('error', (err) => {
        outcome.failure ||= `Failed to launch the CLI: ${err.message}`;
        settle();
      });
      child.on('close', () => {
        const rest = lines.takeRest().trim();
        const parsed = rest ? parseJsonObject(rest) : undefined;
        if (parsed && !settled) onEvent(parsed);
        settle();
      });
    });
    // A killed CLI can still be writing the fork's transcript: let it go before that file is deleted.
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 3000);
        child.once('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    return finish();
  }

  /** Records an idle compaction's outcome and keeps the fork when it is good and the chat hasn't moved on. */
  private finishIdleFork(
    session: Session,
    base: IdleForkBase,
    outcome: IdleForkOutcome,
    ctl: { cancelled: boolean; reason: string }
  ): void {
    // Only what this fork process spent (undefined when the CLI didn't say).
    const spent = forkProcessUsage(outcome.results);
    if (outcome.results.length) this.recordIdleForkUsage(session, outcome.forkId, outcome.result, spent);
    const tokens = spent || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const textOf = (r: Record<string, unknown> | undefined) =>
      (typeof r?.result === 'string' && r.result.trim()
        ? r.result
        : Array.isArray(r?.errors)
          ? r.errors.filter((e): e is string => typeof e === 'string').join('; ')
          : ''
      )
        .trim()
        .slice(0, 200);
    const resultText = textOf(outcome.result);
    const lastResult = outcome.results[outcome.results.length - 1];
    const error = ctl.cancelled
      ? `Cancelled: ${ctl.reason}`
      : outcome.timedOut
        ? 'The compaction timed out.'
        : outcome.limited
          ? 'The usage limit was hit while compacting.'
          : outcome.failure
            ? outcome.failure
            : outcome.result?.is_error
              ? resultText || 'The compaction ended with an error.'
              : !outcome.result
                ? lastResult?.is_error && textOf(lastResult)
                  ? `The CLI failed before running /compact: ${textOf(lastResult)}`
                  : 'The CLI exited before answering /compact.'
                : !outcome.compacted
                  ? resultText
                    ? `The CLI did not compact: ${resultText}`
                    : 'The CLI answered /compact without compacting and gave no reason.'
                  : !outcome.forkId
                    ? 'The CLI did not report the fork.'
                    : '';
    // Judged only on the compaction's own figures; none stated, nothing to judge.
    const missed = error || !spent ? undefined : compactionMissedCache(spent);
    const now = this.clock();
    const record = {
      at: now,
      sessionId: session.id,
      title: session.title.slice(0, 80),
      ok: !error,
      error: error || undefined,
      input: tokens.input,
      output: tokens.output,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      preTokens: outcome.preTokens,
      postTokens: outcome.postTokens,
    };
    this.limitLog.idleCompact(session.id, {
      action: error ? (ctl.cancelled ? 'cancelled' : 'failed') : missed ? 'cache-miss' : 'compacted',
      cli: outcome.forkId || undefined,
      base: base.baseCliSessionId,
      model: session.model,
      error: error || undefined,
      tokens: spent ? { input: spent.input, output: spent.output, cacheRead: spent.cacheRead, cacheWrite: spent.cacheWrite } : undefined,
      costUsd: spent?.costUsd,
      leftoverTurn: outcome.leftoverTurnEnded || undefined,
      preTokens: outcome.preTokens,
      postTokens: outcome.postTokens,
    });

    let kept = false;
    if (!error) {
      const current = this.store.getSession(session.id) === session;
      // A message sent meanwhile, a new CLI session or a cleared chat makes the fork stale.
      if (current && forkMatchesBase(session, base) && this.store.getSettings().autoCompactPct !== 0) {
        session.idleFork = {
          cliSessionId: outcome.forkId,
          ...base,
          preparedAt: now,
          postTokens: outcome.postTokens,
          cacheRead: tokens.cacheRead,
          cacheWrite: tokens.cacheWrite,
        };
        session.updatedAt = Date.now();
        this.store.scheduleSave();
        this.emit({ type: 'session-updated', session });
        kept = true;
      }
    }
    if (!kept && outcome.forkId) void this.discardForkTranscript(session, outcome.forkId);

    const patch: Partial<IdleCompactStatus> = { last: record };
    if (missed) {
      patch.disabledAt = now;
      patch.disabledReason =
        `Idle compaction missed the prompt cache (read ${tokens.cacheRead.toLocaleString('en-GB')} tokens from cache, ` +
        `wrote ${tokens.cacheWrite.toLocaleString('en-GB')}, uncached ${tokens.input.toLocaleString('en-GB')}), so it has been turned off.`;
    }
    this.setIdleCompactStatus(patch);
  }

  /** The fork's spend counts toward the chat it was made for (ledger, totals, limit log). */
  private recordIdleForkUsage(
    session: Session,
    forkId: string,
    result: Record<string, unknown> | undefined,
    t: CompactionUsage | undefined
  ): void {
    if (result) this.limitLog.turn(session.id, forkId || undefined, result, { model: session.model, effort: session.effort, compacted: true });
    // Never the result's total_cost_usd / modelUsage: running totals the fork restored from the chat's transcript.
    if (!t || t.input + t.output + t.cacheRead + t.cacheWrite <= 0) return;
    const usage: TokenUsage = {
      inputTokens: t.input,
      outputTokens: t.output,
      cacheReadTokens: t.cacheRead,
      cacheWriteTokens: t.cacheWrite,
    };
    const costUsd = t.costUsd ?? estimateCostUsd(usage, session.model, 'claude', this.store.getSettings().pricing);
    session.totalUsage.inputTokens += t.input;
    session.totalUsage.outputTokens += t.output;
    session.totalUsage.cacheReadTokens += t.cacheRead;
    session.totalUsage.cacheWriteTokens += t.cacheWrite;
    session.totalCostUsd = Number((session.totalCostUsd + costUsd).toFixed(6));
    const entry = {
      id: `idle:${session.id}:${forkId || 'fork'}:${Date.now()}`,
      timestamp: Date.now(),
      provider: 'claude' as const,
      model: session.model,
      projectId: session.projectId,
      sessionId: session.id,
      inputTokens: t.input,
      outputTokens: t.output,
      cacheReadTokens: t.cacheRead,
      cacheWriteTokens: t.cacheWrite,
      costUsd,
      source: 'live' as const,
    };
    this.store.addLedgerEntry(entry);
    this.emit({ type: 'ledger-added', entry });
    this.store.scheduleSave();
  }

  private async sendMessageNow(
    req: SendMessageRequest,
    internal: { origin?: TurnOrigin; autoResume?: boolean }
  ): Promise<{ ok: boolean; error?: string }> {
    const session = this.store.getSession(req.sessionId);
    if (!session) return { ok: false, error: 'Session not found.' };
    const nextProvider = req.provider || session.provider;
    if (nextProvider === 'claude') {
      const accountProblem = claudeAccountProblem(this.store.getSettings(), session.claudeAccountId);
      if (accountProblem) return { ok: false, error: accountProblem };
    }
    const warmAcp = this.persistentAcp.get(session.id);
    if (warmAcp && nextProvider !== 'antigravity') {
      this.persistentAcp.delete(session.id);
      warmAcp.dispose();
    }
    const warmCodex = this.persistentCodex.get(session.id);
    if (warmCodex && nextProvider !== 'codex') {
      this.persistentCodex.delete(session.id);
      warmCodex.dispose();
    }
    if (nextProvider !== session.provider || (nextProvider !== 'codex' && nextProvider !== 'antigravity')) {
      this.sessionToolBridge?.revoke(session.id);
    }
    const liveClaude = this.liveClaude.get(session.id);
    const canReuseLiveClaude =
      !!liveClaude &&
      liveClaude.child === this.activeProcesses.get(session.id) &&
      liveClaude.child.exitCode === null &&
      session.provider === 'claude' &&
      nextProvider === 'claude' &&
      !liveClaude.isTurnActive() &&
      // Model and permission mode switch live; effort needs a restart (skipped while background tasks run)
      // (skipped while background tasks run). The auto-compact setting is fixed in the process env the
      // same way, so a change to it also needs a restart between turns.
      // --add-dir is fixed too: attachments from a folder the process can't reach need a restart.
      ((effortFor(nextProvider, req.model || session.model, req.effort || session.effort) === liveClaude.appliedEffort &&
        this.claudeAutoCompactKey(session, req.model || session.model) === liveClaude.appliedAutoCompact &&
        attachmentDirsCovered(attachmentDirsOf(req.attachments), liveClaude.cwd, liveClaude.addDirs)) ||
        liveClaude.hasBackgroundTasks());
    // Local chats (Studio) run without a process: a second send would start a second chat loop whose
    // controller Stop could no longer reach.
    if (this.localChats.has(session.id)) {
      return { ok: false, error: 'Session is already running. Stop it before sending another message.' };
    }
    const startToken = this.startCancels.get(session.id);
    if (this.activeProcesses.has(session.id)) {
      if (canReuseLiveClaude) {
        // Keep the live Claude process: it still runs background tasks (subagents) that a kill would destroy.
      } else if (
        warmAcp &&
        nextProvider === 'antigravity' &&
        (!warmAcp.isTurnActive() || warmAcp.isAwaitingSubagents())
      ) {
        // Keep warm persistent Antigravity ACP process alive for reuse + active subagents
        // (sending a new session/prompt on the same ACP process answers immediately without killing background subagents!)
      } else if (warmCodex && warmCodex.alive && nextProvider === 'codex' && !warmCodex.isTurnActive()) {
        // Keep the warm Codex app-server: the next turn goes into the same thread.
      } else if (session.status !== 'running') {
        const old = this.activeProcesses.get(session.id);
        if (old) killProcessTree(old);
        this.activeProcesses.delete(session.id);
      } else {
        return { ok: false, error: 'Session is already running. Stop it before sending another message.' };
      }
    }

    const project = this.store.getProject(session.projectId);
    const cwdResult = this.resolveWorkingCwd(session);
    if (cwdResult.error !== undefined) return { ok: false, error: cwdResult.error };
    const workingCwd = cwdResult.cwd;

    // Validate inline overrides (they can come from the paired phone): these end up as CLI argv values.
    if (req.provider && !Object.prototype.hasOwnProperty.call(PROVIDER_LABELS, req.provider)) {
      return { ok: false, error: `Unknown provider "${String(req.provider).slice(0, 40)}".` };
    }
    if (req.model && !safeCliValue(req.model)) {
      return { ok: false, error: 'Invalid model name.' };
    }
    if (req.effort && !safeCliValue(req.effort, 32)) {
      return { ok: false, error: 'Invalid effort level.' };
    }
    if (req.permissionMode && !KNOWN_PERMISSION_MODES.has(req.permissionMode)) {
      return { ok: false, error: 'Invalid permission mode.' };
    }

    // Apply any inline overrides from the composer
    if (req.provider && req.provider !== session.provider) {
      session.provider = req.provider;
      session.cliSessionId = undefined;
    }
    if (req.model) session.model = req.model;
    if (req.effort) session.effort = req.effort;
    session.effort = effortFor(session.provider, session.model, session.effort);
    if (!ultracodeFor(session.provider, session.model, session.ultracode)) delete session.ultracode;
    if (req.permissionMode) session.permissionMode = req.permissionMode;

    const binary = await resolveBinaryCached(
      session.provider,
      this.store.getSettings().customCliPaths[session.provider]
    );
    if (startToken?.cancelled) return { ok: false, error: "Stopped before it started. Your message wasn't sent." };
    // Studio / OpenAI-compatible mode talks to the server directly and never needs the qwen CLI.
    const directLocal = session.provider === 'ollama' && this.usesOpenAiBackend();
    if (!directLocal) {
      if (!binary) {
        return {
          ok: false,
          error: `${PROVIDER_LABELS[session.provider]} CLI was not found on your PC. ${INSTALL_HINTS[session.provider]}`,
        };
      }
      if (binary.error || !binary.launch) {
        return { ok: false, error: binary.error || `${PROVIDER_LABELS[session.provider]} CLI can't be launched.` };
      }
      if (session.provider === 'codex' && parseCodexVersion(binary.version) && !codexVersionOk(binary.version)) {
        return {
          ok: false,
          error: `Codex CLI ${parseCodexVersion(binary.version)} is too old for GPT sessions (needs ${CODEX_MIN_VERSION} or newer). Update it in a terminal: ${CODEX_UPDATE_COMMAND}`,
        };
      }
      if (session.provider === 'codex' && this.codexService?.getCachedStatus().state === 'signed_out') {
        return { ok: false, error: `Codex CLI is not signed in to ChatGPT. Run \`${CODEX_LOGIN_COMMAND}\` in a terminal once, then send again.` };
      }
    }

    const now = Date.now();
    const attachments = (req.attachments || []).filter((a) => a && a.path);
    const cleanedAttachments = attachments.map((a) => ({
      path: a.path,
      name: a.name || path.basename(a.path),
      size: a.size,
      isImage: a.isImage,
    }));
    const attachedImages = cleanedAttachments
      .filter((a) => a.isImage)
      .map((a) => ({ path: a.path, caption: a.name }));

    // Auto-title fresh sessions from first user prompt (or first attached file). For Claude this is a
    // placeholder: Claude names the session properly a moment later (see requestAiTitle).
    let aiTitleRequest: { placeholder: string; description: string } | null = null;
    if (
      session.messages.length === 0 &&
      !session.titleRenamed &&
      (session.title === 'New session' || !session.title)
    ) {
      const dotForTitle = parseDotMessage({ role: 'user', content: req.prompt, origin: internal.origin });
      const cleanPromptForTitle = (dotForTitle ? dotForTitle.body : req.prompt).trim();
      const titleSeed =
        cleanPromptForTitle ||
        (cleanedAttachments.length > 0 ? `Attached: ${cleanedAttachments[0].name}` : 'New session');
      session.title = titleSeed.slice(0, 52) + (titleSeed.length > 52 ? '…' : '');
      const description = [
        cleanPromptForTitle,
        cleanedAttachments.length > 0 ? `Attached: ${cleanedAttachments.map((a) => a.name).join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n\n')
        .slice(0, AI_TITLE_MAX_DESCRIPTION_CHARS);
      if (session.provider === 'claude' && description) aiTitleRequest = { placeholder: session.title, description };
    }

    // GPT (Codex) gets images as image inputs on turn/start, so only other files are listed as paths.
    const listedAttachments =
      session.provider === 'codex' ? cleanedAttachments.filter((a) => !a.isImage) : cleanedAttachments;
    const attachmentBlock =
      listedAttachments.length > 0
        ? `[Attached local file${listedAttachments.length === 1 ? '' : 's'} — read or inspect directly from disk using your file/image reading tools:\n${listedAttachments
            .map((a) => `- ${a.path}`)
            .join('\n')}]\n\n`
        : '';
    const promptWithAttachments = `${attachmentBlock}${
      req.prompt.trim() ||
      (listedAttachments.length < cleanedAttachments.length && listedAttachments.length === 0
        ? 'Please look at the attached image(s).'
        : 'Please inspect the attached file(s).')
    }`;

    // If this CLI has no resumable cliSessionId yet (e.g. previous turn errored, provider changed, or CLI doesn't support --resume),
    // prepend the thread's prior messages so the model NEVER thinks it's a brand-new conversation!
    const supportsResume =
      session.provider === 'claude' ||
      session.provider === 'antigravity' ||
      session.provider === 'codex' ||
      session.provider === 'ollama';
    const needsHistoryFallback = (!session.cliSessionId || !supportsResume) && session.messages.length > 0;
    const basePrompt = needsHistoryFallback
      ? `${buildPriorHistoryPrefix(session.messages)}${promptWithAttachments}`
      : promptWithAttachments;

    const userMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content: req.prompt,
      images: attachedImages.length > 0 ? attachedImages : undefined,
      attachments: cleanedAttachments.length > 0 ? cleanedAttachments : undefined,
      timestamp: now,
      autoResume: internal.autoResume || undefined,
      origin: internal.origin && internal.origin !== 'human' ? internal.origin : undefined,
    };
    let assistantMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'assistant',
      content: '',
      thinking: '',
      tools: [],
      blocks: [],
      timestamp: now + 1,
      startedAt: now,
      provider: session.provider,
      model: session.model,
    };

    session.messages.push(userMsg, assistantMsg);
    // The user took over: any scheduled resume for this session is moot.
    if (!internal.autoResume && (internal.origin || 'human') === 'human') {
      this.autoResumeHooks?.onUserMessage(session.id);
    }
    session.status = 'running';
    session.lastRunStartedAt = now;
    // Sending a message reactivates a settled or snoozed thread immediately (matches t3code).
    if (session.settledOverride === 'settled') {
      session.settledOverride = undefined;
      session.settledAt = undefined;
      session.unsettledAt = now;
    }
    if (session.snoozedUntil != null || session.snoozedAt != null) {
      session.snoozedUntil = undefined;
      session.snoozedAt = undefined;
    }
    session.updatedAt = now;
    const turnNo = (this.turnSeq.get(session.id) || 0) + 1;
    this.turnSeq.set(session.id, turnNo);
    this.store.scheduleSave();
    this.emit({ type: 'session-updated', session });

    let ollamaBaseOverride: string | undefined;
    const childEnv = await this.buildChildEnv(session);
    if (startToken?.cancelled) return this.abandonStartingTurn(session, userMsg, assistantMsg, turnNo);
    const effectivePrompt = basePrompt;
    if (directLocal) {
      // Unsloth Studio / any OpenAI-compatible server: talk to it directly, no agent CLI in between.
      this.turnOrigins.set(session.id, internal.origin || 'human');
      return this.runLocalChat({ session, assistantMsg, promptWithAttachments, workingCwd, prompt: req.prompt, turnNo });
    }
    if (session.provider === 'ollama') {
      if (!(session.model || '').trim()) {
        const problem =
          'Local Qwen: no model selected. Pick a model in the model picker (is Ollama running with a model installed?).';
        session.status = 'error';
        assistantMsg.isError = true;
        assistantMsg.content = problem;
        this.store.scheduleSave();
        this.emit({ type: 'session-updated', session });
        this.emit({ type: 'run-finished', sessionId: session.id });
        return { ok: false, error: problem };
      }
      let proxyApiKey = 'ollama';
      try {
        ollamaBaseOverride = await this.ollamaProxy.ensureStarted();
        proxyApiKey = this.ollamaProxy.getAuthToken();
      } catch {
        ollamaBaseOverride = (this.store.getSettings().ollamaBaseUrl || 'http://127.0.0.1:11434').replace(
          /\/+$/,
          ''
        );
      }
      if (startToken?.cancelled) return this.abandonStartingTurn(session, userMsg, assistantMsg, turnNo);
      childEnv.OPENAI_BASE_URL = `${ollamaBaseOverride}/v1`;
      childEnv.OPENAI_API_KEY = proxyApiKey;
      childEnv.QWEN_CODE_SUPPRESS_YOLO_WARNING = '1';
    }

    if (!binary || !binary.launch) {
      return { ok: false, error: `${PROVIDER_LABELS[session.provider]} CLI can't be launched.` };
    }
    const binaryLaunch = binary.launch;

    const attachmentDirs = Array.from(
      new Set(cleanedAttachments.map((a) => path.dirname(path.resolve(a.path))))
    );

    // Not awaited: the snapshot runs alongside the CLI start-up and is awaited when the turn's diff is
    // made. git reads the tree right away, long before the CLI can change a file.
    let preTurnGit: PreTurnGit = project || session.cwd ? snapshotGitNumstat(workingCwd).catch(() => null) : null;

    // Send this message into the live Claude process instead of spawning a new one (keeps background subagents alive)
    if (canReuseLiveClaude && liveClaude) {
      if (!liveClaude.isTurnActive()) {
        // Compare with what the process runs now: session tools (set_session_model etc.) change
        // the stored values between turns, so "before this request" is not enough.
        const liveModel = safeCliValue(session.model);
        if (liveModel && liveModel !== liveClaude.appliedModel) {
          if (liveClaude.sendControl({ subtype: 'set_model', model: liveModel })) {
            liveClaude.appliedModel = liveModel;
          }
        }
        // After the model: the CLI refuses ultracode while it is still on a model without it.
        const liveUltracode = session.ultracode === true;
        if (liveUltracode !== liveClaude.appliedUltracode) {
          if (liveClaude.sendControl(ultracodeRequest(liveUltracode))) liveClaude.appliedUltracode = liveUltracode;
        }
        const livePerm = claudePermissionModeArg(session.permissionMode);
        if (livePerm !== liveClaude.appliedPermissionMode) {
          if (liveClaude.sendControl({ subtype: 'set_permission_mode', mode: livePerm })) {
            liveClaude.appliedPermissionMode = livePerm;
          }
        }
      }
      // Background tasks kept this process although it can't reach a new attachment folder: say so,
      // so Claude can tell the user if it is refused (sending again after the tasks finish restarts it).
      const unreachable = attachmentDirs.filter((d) => !attachmentDirsCovered([d], liveClaude.cwd, liveClaude.addDirs));
      const livePrompt =
        unreachable.length > 0
          ? `[Note from Chud Code: ${unreachable.join(', ')} ${unreachable.length === 1 ? 'is' : 'are'} not among this session's allowed folders yet (background tasks are still running, so they couldn't be added). If reading an attachment is refused, tell the user to send the message again once the background tasks finish.]

${effectivePrompt}`
          : effectivePrompt;
      if (liveClaude.beginUserTurn(assistantMsg, preTurnGit, livePrompt, turnNo)) {
        this.turnOrigins.set(session.id, internal.origin || 'human');
        if (aiTitleRequest) void this.requestAiTitle(session.id, aiTitleRequest);
        return { ok: true };
      }
      if (liveClaude.child.exitCode === null && liveClaude.isTurnActive()) {
        // The CLI just started its own turn (reporting a finished background task): don't kill it.
        session.messages = session.messages.filter((m) => m.id !== userMsg.id && m.id !== assistantMsg.id);
        // That turn never started: the live process keeps owning the session.
        if (this.turnSeq.get(session.id) === turnNo) this.turnSeq.set(session.id, turnNo - 1);
        session.status = 'running';
        this.store.scheduleSave();
        this.emit({ type: 'session-updated', session });
        return { ok: false, error: 'Claude is reporting a finished background task. Send again in a moment.' };
      }
      // Process died between checks: fall through and spawn a fresh one.
      this.liveClaude.delete(session.id);
      this.activeProcesses.delete(session.id);
    }

    // GPT through `codex app-server` (OpenAI's JSON-RPC protocol for third-party clients).
    if (session.provider === 'codex') {
      this.turnOrigins.set(session.id, internal.origin || 'human');
      // Session tools and on-demand MCP need their loopback bridges listening.
      await Promise.all([
        this.sessionToolBridge?.start().catch(() => {}),
        this.onDemandMcp.start().catch(() => {}),
      ]);
      return this.runCodex({
        launch: binaryLaunch,
        session,
        assistantMsg,
        workingCwd,
        preTurnGit,
        turnNo,
        effectivePrompt,
        cleanedAttachments,
        childEnv,
      });
    }

    // Antigravity CLI supports official Agent Client Protocol (`agy acp --stdio`),
    // which streams live `agent_thought_chunk` reasoning, live tool calls, usage, and session resume!
    if (session.provider === 'antigravity') {
      // Who started this turn (a Claude, GPT or Gemini session can message a Gemini one): feeds the
      // session tools' loop guard the same way as a Claude turn.
      this.turnOrigins.set(session.id, internal.origin || 'human');
      // Session tools and on-demand MCP need their loopback bridges listening.
      await Promise.all([
        this.sessionToolBridge?.start().catch(() => {}),
        this.onDemandMcp.start().catch(() => {}),
      ]);
      return this.runAntigravityAcp({
        binaryPath: binary.path,
        launch: binaryLaunch,
        session,
        assistantMsg,
        workingCwd,
        preTurnGit,
        turnNo,
        promptWithAttachments,
        effectivePrompt,
        attachmentDirs,
        cleanedAttachments,
        childEnv,
      });
    }

    let claudeOnDemandGrant: { token: string; env: Record<string, string>; release: () => void } | null = null;
    if (session.provider === 'claude') {
      const settings = this.store.getSettings();
      const browserSpec = this.browserOnDemandSpec(workingCwd, 'claude');
      if (browserSpec && shouldUseOnDemandMcp('chud-browser', settings)) {
        await this.onDemandMcp.start().catch(() => {});
        if (this.onDemandMcp.url) {
          claudeOnDemandGrant = this.onDemandMcpGrant(session.id, [browserSpec]);
          Object.assign(childEnv, claudeOnDemandGrant.env);
        }
      }
    }

    const cliArgs = this.buildCliArgs(
      session,
      effectivePrompt,
      ollamaBaseOverride,
      attachmentDirs,
      Boolean(claudeOnDemandGrant)
    );
    const launch = binaryLaunch;

    let child: ChildProcessWithoutNullStreams;
    try {
      // Never shell: true — the prompt / attachment dirs are untrusted text (see resolveCliLaunch).
      child = spawn(launch.exe, [...launch.prefixArgs, ...cliArgs], {
        cwd: workingCwd,
        windowsHide: true,
        shell: false,
        env: childEnv,
      });
    } catch (err) {
      claudeOnDemandGrant?.release();
      // e.g. EINVAL when a .cmd/.bat slips through (Node refuses batch files without a shell)
      const message = `Failed to launch ${binary.path}: ${err instanceof Error ? err.message : String(err)}`;
      session.status = 'error';
      assistantMsg.isError = true;
      assistantMsg.content = message;
      this.store.scheduleSave();
      this.emit({ type: 'session-updated', session });
      this.emit({ type: 'run-finished', sessionId: session.id });
      return { ok: false, error: message };
    }
    if (claudeOnDemandGrant) {
      const releaseGrant = claudeOnDemandGrant.release;
      child.once('exit', releaseGrant);
      child.once('close', releaseGrant);
    }
    // Writes to a process that already exited fail asynchronously (EPIPE): without a listener that
    // would be an uncaught exception in the main process.
    guardStdin(child, `${session.provider} ${session.id}`);
    this.gateHeavyJobs(child, session.id, childEnv);
    // Claude names this uuid on the result of the turn it starts (see isLeftoverResult below).
    const firstTurnUuid = crypto.randomUUID();
    // - For Claude (`--input-format stream-json`), write the initial JSON user message to stdin and keep stdin OPEN
    //   so we can reply to live `control_request` permission / plan / AskUserQuestion prompts mid-turn.
    // - For qwen-code (ollama), pipe the prompt over stdin then close stdin cleanly.
    // - For other CLIs, close stdin immediately so they never hang waiting for stdin EOF.
    try {
      if (session.provider === 'claude') {
        const init = this.claudeInitializeLine(session.id);
        if (init) child.stdin.write(init, 'utf8');
        if (session.ultracode) {
          const request = ultracodeRequest(true);
          child.stdin.write(JSON.stringify({ type: 'control_request', request_id: `chud-${crypto.randomUUID()}`, request }) + '\n', 'utf8');
        }
        child.stdin.write(
          JSON.stringify({
            type: 'user',
            uuid: firstTurnUuid,
            message: { role: 'user', content: effectivePrompt },
          }) + '\n',
          'utf8'
        );
      } else if (session.provider === 'ollama') {
        child.stdin.write(effectivePrompt, 'utf8');
        child.stdin.end();
      } else {
        child.stdin.end();
      }
    } catch {
      // ignore
    }

    this.activeProcesses.set(session.id, child);
    this.turnOrigins.set(session.id, internal.origin || 'human');

    if (session.provider === 'claude') {
      const writeLine = (obj: unknown): boolean => {
        if (child.exitCode !== null || !child.stdin.writable) return false;
        try {
          child.stdin.write(JSON.stringify(obj) + '\n', 'utf8');
          return true;
        } catch {
          return false;
        }
      };
      this.liveClaude.set(session.id, {
        child,
        accountId: session.claudeAccountId,
        appliedModel: safeCliValue(session.model) || '',
        appliedPermissionMode: claudePermissionModeArg(session.permissionMode),
        appliedEffort: session.effort,
        appliedUltracode: session.ultracode === true,
        appliedAutoCompact: this.claudeAutoCompactKey(session, session.model),
        cwd: workingCwd,
        addDirs: attachmentDirs,
        isTurnActive: () => turnActive,
        hasBackgroundTasks: () => bgTaskCount > 0,
        lastActiveAt: () => lastActiveAt,
        beginUserTurn: (msg, git, prompt, turnNumber) => {
          if (turnActive || child.exitCode !== null || !child.stdin.writable) return false;
          beginTurn(msg, git);
          ownTurnNo = turnNumber;
          turnUuid = crypto.randomUUID();
          if (!writeLine({ type: 'user', uuid: turnUuid, message: { role: 'user', content: prompt } })) return false;
          this.emit({ type: 'session-updated', session });
          return true;
        },
        sendControl: (request) =>
          writeLine({ type: 'control_request', request_id: `chud-${crypto.randomUUID()}`, request }),
        sendControlWithId: (requestId, request) =>
          writeLine({ type: 'control_request', request_id: requestId, request }),
        interrupt: () => {
          if (!turnActive) return false;
          interruptRequested = true;
          // spare_background_tasks: Stop ends only this turn; running background agents keep going
          // (without it the CLI kills background subagents on interrupt).
          if (!writeLine({ type: 'control_request', request_id: `chud-int-${Date.now()}`, request: { subtype: 'interrupt', spare_background_tasks: true } })) {
            return false;
          }
          // Fallback: if the CLI doesn't end the turn, kill it like before.
          if (interruptFallbackTimer) clearTimeout(interruptFallbackTimer);
          interruptFallbackTimer = setTimeout(() => {
            interruptFallbackTimer = null;
            if (turnActive && child.exitCode === null) killProcessTree(child);
          }, 6000);
          return true;
        },
        finish: () => finishProcess(),
      });
      if (aiTitleRequest) void this.requestAiTitle(session.id, aiTitleRequest);
    }

    let stderrText = '';
    /** The session turn this process is working on (a send into the live process moves it on). */
    let ownTurnNo = turnNo;
    /** A newer turn (another process, or a local chat) owns the session: touch only our own message. */
    const superseded = () => this.turnSeq.get(session.id) !== ownTurnNo;
    /** Set once the turn/process has been finalised ('error' and 'close' can both fire). */
    let finalized = false;
    let recordedFinalLedger = false;
    let sawFinalResult = false;
    /** Claude: the uuid sent with the current turn's user message. */
    let turnUuid: string | undefined = session.provider === 'claude' ? firstTurnUuid : undefined;
    /** Claude: the CLI has started working on the current turn's message (see isLeftoverResult). */
    let turnShowedActivity = false;
    /** Context of the main session's latest API call (input + cache read + cache write), Claude only. */
    let lastMainCallContext = 0;
    /** Size left by a compaction in this turn, or null if there was none. */
    let compactedContext: number | null = null;
    /**
     * Why a compaction in this turn failed, as far as the CLI said (null = none failed). It doesn't flag
     * the turn as an error, so a usage limit hit while compacting has to be read from this.
     */
    let compactFailure: string | null = null;
    let limitRejected = false;
    /**
     * Subagent usage already counted, per sub-session + API message id. The CLI repeats one API call's
     * usage on every assistant event it splits that call into (thinking, text, tool_use).
     */
    const subagentUsageSeen = new Map<string, TokenUsage>();
    let postResultKillTimer: NodeJS.Timeout | null = null;
    const stepStreamState = new Map<string, { streamedText: boolean; streamedThinking: boolean }>();
    // Claude background-task lifecycle (see liveClaude)
    let turnActive = true;
    let bgTaskCount = 0;
    let liveIdleTimer: NodeJS.Timeout | null = null;
    let lastActiveAt = Date.now();
    let interruptRequested = false;
    let interruptFallbackTimer: NodeJS.Timeout | null = null;

    const clearLiveTimers = () => {
      if (postResultKillTimer) {
        clearTimeout(postResultKillTimer);
        postResultKillTimer = null;
      }
      if (liveIdleTimer) {
        clearTimeout(liveIdleTimer);
        liveIdleTimer = null;
      }
      if (interruptFallbackTimer) {
        clearTimeout(interruptFallbackTimer);
        interruptFallbackTimer = null;
      }
    };

    const beginTurn = (msg: ChatMessage, git: PreTurnGit) => {
      clearLiveTimers();
      assistantMsg = msg;
      preTurnGit = git;
      // A stale "rate limit" line from an earlier turn must not mark this turn's failure as rate-limited.
      stderrText = '';
      sawFinalResult = false;
      recordedFinalLedger = false;
      turnShowedActivity = false;
      lastMainCallContext = 0;
      compactedContext = null;
      compactFailure = null;
      limitRejected = false;
      stepStreamState.clear();
      turnActive = true;
      interruptRequested = false;
      lastActiveAt = Date.now();
      session.status = 'running';
      session.updatedAt = Date.now();
    };

    // Close stdin (CLI exits on its own) and hard-kill after 2s if it lingers.
    const finishProcess = () => {
      if (session.provider === 'claude') {
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
      }
      if (!postResultKillTimer) {
        postResultKillTimer = setTimeout(() => {
          postResultKillTimer = null;
          if (this.activeProcesses.get(session.id) === child) {
            this.activeProcesses.delete(session.id);
            killProcessTree(child);
          }
        }, 2000);
      }
    };

    // Idle persistent process: close it after LIVE_CLAUDE_IDLE_MS with no turn and no background
    // tasks (the next message resumes the session in a fresh process).
    const scheduleLiveIdleExit = () => {
      if (liveIdleTimer) clearTimeout(liveIdleTimer);
      liveIdleTimer = setTimeout(() => {
        liveIdleTimer = null;
        if (turnActive) return;
        if (bgTaskCount > 0) scheduleLiveIdleExit();
        else finishProcess();
      }, LIVE_CLAUDE_IDLE_MS);
    };

    const getStepState = (sessId: string) => {
      let s = stepStreamState.get(sessId);
      if (!s) {
        s = { streamedText: false, streamedThinking: false };
        stepStreamState.set(sessId, s);
      }
      return s;
    };

    const syncLegacyTextFields = (msg: ChatMessage) => {
      if (!msg.blocks || msg.blocks.length === 0) return;
      msg.content = msg.blocks
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text.trim())
        .filter(Boolean)
        .join('\n\n');
      const thought = msg.blocks
        .filter((b): b is { type: 'thinking'; text: string } => b.type === 'thinking')
        .map((b) => b.text.trim())
        .filter(Boolean)
        .join('\n\n');
      msg.thinking = thought || undefined;
    };

    // Streamed deltas don't re-join every block each time (quadratic over a long reply): while a
    // stream_event is handled, messages are only marked, and synced once per output chunk (before the
    // coalesced update is sent) or before any other event or close reads them.
    let deferTextSync = false;
    const staleText = new Set<ChatMessage>();
    const flushTextSync = () => {
      for (const m of staleText) syncLegacyTextFields(m);
      staleText.clear();
    };
    const syncOrDefer = (msg: ChatMessage) => {
      if (!deferTextSync) {
        staleText.delete(msg);
        syncLegacyTextFields(msg);
        return;
      }
      if (staleText.size === 0) setImmediate(flushTextSync);
      staleText.add(msg);
    };

    const appendTextBlock = (msg: ChatMessage, chunk: string) => {
      if (!chunk) return;
      msg.blocks = msg.blocks || [];
      const last = msg.blocks[msg.blocks.length - 1];
      if (last && last.type === 'text') {
        last.text += chunk;
      } else {
        msg.blocks.push({ type: 'text', text: chunk });
      }
      syncOrDefer(msg);
    };

    const appendThinkingBlock = (msg: ChatMessage, chunk: string) => {
      if (!chunk) return;
      msg.blocks = msg.blocks || [];
      const last = msg.blocks[msg.blocks.length - 1];
      if (last && last.type === 'thinking') {
        last.text += chunk;
      } else {
        msg.blocks.push({ type: 'thinking', text: chunk });
      }
      syncOrDefer(msg);
    };

    const appendToolBlock = (msg: ChatMessage, toolId: string) => {
      msg.blocks = msg.blocks || [];
      if (!msg.blocks.some((b) => b.type === 'tool' && b.toolId === toolId)) {
        msg.blocks.push({ type: 'tool', toolId });
      }
    };

    const appendImageBlock = (msg: ChatMessage, img: { path?: string; dataUrl?: string; caption?: string }) => {
      msg.blocks = msg.blocks || [];
      if (
        !msg.blocks.some(
          (b) =>
            b.type === 'image' &&
            ((img.path && b.image.path === img.path) || (img.dataUrl && b.image.dataUrl === img.dataUrl))
        )
      ) {
        msg.blocks.push({ type: 'image', image: img });
      }
    };

    const normalizeTailThinkTags = (msg: ChatMessage) => {
      if (!msg.blocks || msg.blocks.length === 0) return;
      const last = msg.blocks[msg.blocks.length - 1];
      if (last.type !== 'text' || !/<think>/i.test(last.text)) return;
      const split = extractInlineThinkTags(last.text);
      msg.blocks.pop();
      if (split.thinking) appendThinkingBlock(msg, split.thinking);
      if (split.content) appendTextBlock(msg, split.content);
      else syncLegacyTextFields(msg);
    };

    const ensureChildSession = (
      parentToolUseId: string,
      titleHint?: string,
      roleHint?: string,
      initialPrompt?: string
    ): Session => {
      let childSess = this.store.findChildByOriginTool(session.id, parentToolUseId);
      if (!childSess) {
        childSess = this.store.createSession({
          projectId: session.projectId,
          parentId: session.id,
          originToolUseId: parentToolUseId,
          title: titleHint || roleHint || 'Subagent task',
          subagentRole: roleHint || 'Subagent',
          provider: session.provider,
          model: session.model,
          effort: session.effort,
          permissionMode: session.permissionMode,
        });
        childSess.status = 'running';
        childSess.stateDetail = 'Starting up…';
        if (initialPrompt) {
          childSess.messages.push({
            id: crypto.randomUUID(),
            role: 'user',
            content: initialPrompt,
            timestamp: Date.now(),
          });
        }
        childSess.messages.push({
          id: crypto.randomUUID(),
          role: 'assistant',
          content: '',
          thinking: '',
          tools: [],
          timestamp: Date.now() + 1,
          provider: session.provider,
          model: session.model,
        });
        this.emit({ type: 'session-created', session: childSess });
      }
      return childSess;
    };

    /**
     * Records usage on a message, its session totals and the ledger. `opts.counted` is the part not
     * counted yet (defaults to `usage`); `opts.contextTokens` is what is in the context window now.
     */
    const appendUsage = (
      target: Session,
      targetMsg: ChatMessage,
      usage: TokenUsage,
      explicitCostUsd?: number,
      opts: { counted?: TokenUsage; contextTokens?: number } = {}
    ) => {
      const pricing = this.store.getSettings().pricing;
      const counted = opts.counted || usage;
      const costUsd =
        typeof explicitCostUsd === 'number' && explicitCostUsd >= 0
          ? explicitCostUsd
          : estimateCostUsd(counted, target.model, target.provider, pricing);

      targetMsg.usage = usage;
      targetMsg.costUsd = opts.counted ? estimateCostUsd(usage, target.model, target.provider, pricing) : costUsd;
      target.totalUsage.inputTokens += counted.inputTokens;
      target.totalUsage.outputTokens += counted.outputTokens;
      target.totalUsage.cacheReadTokens += counted.cacheReadTokens;
      target.totalUsage.cacheWriteTokens += counted.cacheWriteTokens;
      target.lastContextTokens =
        typeof opts.contextTokens === 'number' && opts.contextTokens > 0
          ? opts.contextTokens
          : usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens;
      target.totalCostUsd = Number((target.totalCostUsd + costUsd).toFixed(6));

      const entry = {
        // The sequence number keeps two rows recorded in the same millisecond from colliding
        // (addLedgerEntry drops a repeated id).
        id: `live:${target.id}:${targetMsg.id}:${Date.now()}:${++ledgerSeq}`,
        timestamp: Date.now(),
        provider: target.provider,
        model: target.model,
        projectId: target.projectId,
        sessionId: target.id,
        inputTokens: counted.inputTokens,
        outputTokens: counted.outputTokens,
        cacheReadTokens: counted.cacheReadTokens,
        cacheWriteTokens: counted.cacheWriteTokens,
        costUsd,
        source: 'live' as const,
      };
      this.store.addLedgerEntry(entry);
      this.emit({ type: 'ledger-added', entry });
    };

    /**
     * A result written before the CLI started on this turn's message that names another message (or
     * none). Only CLIs that number their results (result_index) name the message on every result of a
     * turn they ran for it; older ones are never second-guessed, and neither is a result after Stop.
     */
    const isLeftoverResult = (ev: Record<string, unknown>): boolean => {
      if (!turnUuid || interruptRequested || typeof ev.result_index !== 'number') return false;
      if (ev.user_message_uuid === turnUuid) return false;
      return !(Array.isArray(ev.user_message_uuids) && ev.user_message_uuids.includes(turnUuid));
    };

    const handleJsonEvent = (ev: Record<string, unknown>) => {
      if (session.provider === 'claude' && turnActive && !turnShowedActivity) {
        // Signs that the CLI is working on this turn's message (not system/init, which it sends ahead).
        if (
          ev.type === 'stream_event' ||
          ev.type === 'assistant' ||
          ev.type === 'user' ||
          (ev.type === 'system' &&
            (ev.subtype === 'compact_boundary' || (ev.subtype === 'status' && (ev.status === 'requesting' || ev.status === 'compacting'))))
        ) {
          turnShowedActivity = true;
        } else if (ev.type === 'result' && isLeftoverResult(ev)) {
          // A resumed chat whose last process died with a background task running first ends that left-over
          // turn (the task reported stopped, no calls) and only then reads this message. Its result is
          // not this turn's: the turn goes on, and so do the message's recording and usage.
          this.limitLog.turn(session.id, session.cliSessionId, ev, { model: session.model, effort: session.effort, compacted: false });
          const own = resultOwnUsage(ev);
          if (own && own.input + own.output + own.cacheRead + own.cacheWrite > 0) {
            appendUsage(
              session,
              assistantMsg,
              { inputTokens: own.input, outputTokens: own.output, cacheReadTokens: own.cacheRead, cacheWriteTokens: own.cacheWrite },
              own.costUsd,
              { contextTokens: session.lastContextTokens || 0 }
            );
          }
          return;
        }
      }
      if (session.provider === 'claude') {
        // A background subagent finished: close out its sub-session (it stayed "running" since launch)
        if (ev.type === 'system' && ev.subtype === 'task_notification' && typeof ev.tool_use_id === 'string') {
          const cs = this.store.findChildByOriginTool(session.id, ev.tool_use_id);
          if (cs && cs.status === 'running') {
            const st = String(ev.status || '');
            cs.status = st === 'failed' || st === 'error' ? 'error' : 'idle';
            cs.stateDetail = undefined;
            cs.updatedAt = Date.now();
            this.store.scheduleSave();
            this.emit({ type: 'session-updated', session: cs });
            this.emit({ type: 'run-finished', sessionId: cs.id });
          }
        }
        if (ev.type === 'rate_limit_event') {
          if (!session.claudeAccountId) {
            this.limitLog.rateLimitEvent(session.id, session.cliSessionId, ev.rate_limit_info);
            this.onMainClaudeRateLimit?.(ev.rate_limit_info);
          }
          limitRejected = (ev.rate_limit_info as { status?: unknown } | undefined)?.status === 'rejected';
        }
        if (ev.type === 'system' && ev.subtype === 'status' && ev.compact_result === 'failed') {
          compactFailure = `${compactFailure || ''}\n${typeof ev.compact_error === 'string' ? ev.compact_error : ''}`;
        }
        if (ev.type === 'user' && !ev.parent_tool_use_id) {
          const content = (ev.message as { content?: unknown } | undefined)?.content;
          if (typeof content === 'string' && content.includes('Error during compaction')) {
            compactFailure = `${compactFailure || ''}\n${content.replace(/<\/?local-command-std(err|out)>/g, '')}`;
          }
        }
        if (ev.type === 'system' && ev.subtype === 'compact_boundary' && !ev.parent_tool_use_id) {
          const meta = ev.compact_metadata as { post_tokens?: unknown } | undefined;
          compactedContext = Number(meta?.post_tokens) || 0;
          // Until the next API call, this is what the chat holds.
          lastMainCallContext = 0;
          session.lastContextTokens = compactedContext;
          session.lastClaudeCallAt = Date.now();
          this.coldCompactions.get(session.id)?.markCompacted();
        }
        if (ev.type === 'system' && ev.subtype === 'background_tasks_changed' && Array.isArray(ev.tasks)) {
          const prev = new Map((session.activeBackgroundTasks || []).map((t) => [t.id, t]));
          const tasks = (ev.tasks as Array<Record<string, unknown>>).map((t) => {
            const id = String(t.task_id || t.id || crypto.randomUUID());
            return {
              id,
              label: String(t.description || t.task_type || 'Background task'),
              startedAt: prev.get(id)?.startedAt ?? Date.now(),
              status: 'running' as const,
              taskType: typeof t.task_type === 'string' ? t.task_type : undefined,
              subagentType: typeof t.subagent_type === 'string' ? t.subagent_type : undefined,
            };
          });
          bgTaskCount = tasks.length;
          session.activeBackgroundTasks = tasks.length > 0 ? tasks : undefined;
          if (!turnActive) scheduleLiveIdleExit();
          session.updatedAt = Date.now();
          this.emit({ type: 'session-updated', session });
          return;
        }
        // The CLI starts a turn on its own (e.g. to report a finished background subagent)
        const isTopLevel = !(typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id);
        if (
          !turnActive &&
          isTopLevel &&
          ((ev.type === 'system' && ev.subtype === 'init') || ev.type === 'assistant' || ev.type === 'stream_event')
        ) {
          const t = Date.now();
          const autoMsg: ChatMessage = {
            id: crypto.randomUUID(),
            role: 'assistant',
            content: '',
            thinking: '',
            tools: [],
            blocks: [],
            timestamp: t,
            startedAt: t,
            provider: session.provider,
            model: session.model,
          };
          session.messages.push(autoMsg);
          beginTurn(autoMsg, null);
          this.turnOrigins.set(session.id, 'auto');
          this.emit({ type: 'session-updated', session });
        }
      }
      // Capture resumable session ID from top-level or nested init payloads (Claude, Qwen, Antigravity)
      const nestedSession = ev.session as Record<string, unknown> | undefined;
      const nestedData = ev.data as Record<string, unknown> | undefined;
      const agyStep = ev.step_update as Record<string, unknown> | undefined;
      const agyResult = ev.result && typeof ev.result === 'object'
        ? (ev.result as Record<string, unknown>)
        : undefined;
      const sid =
        ev.session_id ||
        ev.sessionId ||
        ev.conversation_id ||
        nestedSession?.id ||
        nestedData?.session_id ||
        nestedData?.sessionId ||
        agyStep?.conversation_id ||
        agyResult?.conversation_id;
      if (typeof sid === 'string' && sid) {
        session.cliSessionId = sid;
        if (session.forkFromCliSessionId && sid !== session.forkFromCliSessionId) {
          session.forkFromCliSessionId = undefined;
        }
      }

      // Claude Code interactive control protocol: tool approval, ExitPlanMode, AskUserQuestion
      if (ev.type === 'control_response') {
        const resp = ev.response as { request_id?: unknown; subtype?: unknown; response?: unknown } | undefined;
        const rid = typeof resp?.request_id === 'string' ? resp.request_id : '';
        const pending = rid ? this.pendingControl.get(rid) : undefined;
        if (pending) {
          this.pendingControl.delete(rid);
          clearTimeout(pending.timer);
          pending.resolve(resp?.subtype === 'success' ? resp.response ?? null : null);
        }
        return;
      }

      if (ev.type === 'control_request' && typeof ev.request_id === 'string') {
        const requestId = ev.request_id;
        const reqObj =
          ev.request && typeof ev.request === 'object'
            ? (ev.request as Record<string, unknown>)
            : {};
        if (reqObj.subtype === 'can_use_tool') {
          const rawInput =
            reqObj.input && typeof reqObj.input === 'object'
              ? (reqObj.input as Record<string, unknown>)
              : {};
          const rawSuggestions = Array.isArray(reqObj.permission_suggestions)
            ? reqObj.permission_suggestions
            : undefined;
          const confirmReq = buildClaudeConfirmRequest(session.id, requestId, reqObj);

          this.pendingConfirmations.set(requestId, {
            sessionId: session.id,
            meta: confirmReq,
            resolve: (decision) => {
              let responsePayload: Record<string, unknown>;
              if (decision.action === 'deny') {
                responsePayload = {
                  behavior: 'deny',
                  message: decision.feedback?.trim() || 'User denied this action.',
                };
              } else {
                const updatedInput =
                  confirmReq.kind === 'question'
                    ? { ...rawInput, answers: decision.answers || {} }
                    : rawInput;
                responsePayload = {
                  behavior: 'allow',
                  updatedInput,
                  ...(decision.action === 'allow_always' && rawSuggestions?.length
                    ? { updatedPermissions: rawSuggestions }
                    : {}),
                };
              }
              try {
                child.stdin.write(
                  JSON.stringify({
                    type: 'control_response',
                    response: {
                      subtype: 'success',
                      request_id: requestId,
                      response: responsePayload,
                    },
                  }) + '\n',
                  'utf8'
                );
              } catch {
                // ignore broken pipe
              }
            },
          });

          this.emit({
            type: 'confirmation-requested',
            sessionId: session.id,
            confirmation: confirmReq,
          });
          return;
        }
        if (reqObj.subtype === 'mcp_message') {
          void this.answerSdkMcpRequest(session.id, child, requestId, reqObj);
          return;
        }
        if (reqObj.subtype === 'hook_callback') {
          void this.answerHookCallback(session.id, child, requestId, reqObj);
          return;
        }
        return;
      }

      // Antigravity CLI (`agy --output-format stream-json`) emits `{ event: 'init' | 'step_update' | 'result' | 'error', ... }`
      const agyEvent = typeof ev.event === 'string' ? ev.event : '';
      if (agyEvent) {
        if (agyEvent === 'init') {
          this.store.scheduleSave();
          return;
        }

        if (agyEvent === 'error') {
          const errMsg =
            typeof ev.error === 'string'
              ? ev.error
              : typeof (ev.error as Record<string, unknown> | undefined)?.message === 'string'
                ? String((ev.error as Record<string, unknown>).message)
                : typeof ev.message === 'string'
                  ? ev.message
                  : JSON.stringify(ev);
          assistantMsg.isError = true;
          appendTextBlock(assistantMsg, `API Error: ${errMsg}`);
          session.updatedAt = Date.now();
          this.emit({ type: 'session-updated', session });
          return;
        }

        if (agyEvent === 'step_update' && agyStep) {
          const stepType = String(agyStep.step_type || '');
          const state = String(agyStep.state || '').toUpperCase();
          if (stepType === 'agent_response') {
            if (typeof agyStep.thinking_delta === 'string' && agyStep.thinking_delta) {
              appendThinkingBlock(assistantMsg, agyStep.thinking_delta);
            }
            if (typeof agyStep.text_delta === 'string' && agyStep.text_delta) {
              appendTextBlock(assistantMsg, agyStep.text_delta);
            }
            session.updatedAt = Date.now();
            this.emit({ type: 'session-updated', session });
          } else if (stepType === 'tool') {
            const stepIdx = agyStep.step_index ?? crypto.randomUUID();
            const toolId = `agy-step-${stepIdx}`;
            const toolInfo = (agyStep.tool_info && typeof agyStep.tool_info === 'object'
              ? agyStep.tool_info
              : {}) as Record<string, unknown>;
            const toolName = String(agyStep.tool_name || toolInfo.name || 'Tool');
            const params = toolInfo.parameters ?? toolInfo.args ?? toolInfo.input;
            assistantMsg.tools = assistantMsg.tools || [];
            let tool = assistantMsg.tools.find((t) => t.id === toolId);
            if (!tool) {
              tool = {
                id: toolId,
                name: toolName,
                summary: summarizeToolInput(toolName, params),
                inputPreview: params ? previewJson(params, 1200) : undefined,
                status: 'running',
                startedAt: Date.now(),
              };
              assistantMsg.tools.push(tool);
              appendToolBlock(assistantMsg, toolId);
            }
            if (state === 'DONE' || state === 'ERROR' || state === 'FAILED' || state === 'CANCELLED') {
              const failed =
                state === 'ERROR' ||
                state === 'FAILED' ||
                state === 'CANCELLED' ||
                Boolean(agyStep.error || toolInfo.error);
              tool.status = failed ? 'error' : 'done';
              tool.completedAt = Date.now();
              const outVal = toolInfo.output ?? toolInfo.result ?? agyStep.error;
              if (outVal !== undefined) {
                tool.outputPreview =
                  typeof outVal === 'string' ? truncateDetached(outVal, 1500) : previewJson(outVal, 1500, 0);
              }
            }
            session.updatedAt = Date.now();
            this.emit({ type: 'session-updated', session });
          }
          return;
        }

        if (agyEvent === 'result' && agyResult) {
          sawFinalResult = true;
          const statusStr = String(agyResult.status || 'SUCCESS').toUpperCase();
          const isErr = statusStr !== 'SUCCESS' || Boolean(agyResult.error);
          if (
            typeof agyResult.response === 'string' &&
            agyResult.response.trim() &&
            !assistantMsg.content.trim()
          ) {
            appendTextBlock(assistantMsg, agyResult.response);
          }
          if (isErr) {
            assistantMsg.isError = true;
            const errText =
              typeof agyResult.error === 'string'
                ? agyResult.error
                : typeof agyResult.response === 'string'
                  ? agyResult.response
                  : `Antigravity CLI finished with status ${statusStr}`;
            if (!assistantMsg.content.trim()) {
              appendTextBlock(assistantMsg, errText);
            }
            const rl = detectRateLimit(errText);
            if (rl.limited) {
              this.markProviderRateLimited(session, rl.message);
            }
          }

          const u = agyResult.usage as Record<string, number> | undefined;
          if (u && typeof u === 'object' && !recordedFinalLedger) {
            recordedFinalLedger = true;
            const usage: TokenUsage = {
              inputTokens: Number(u.input_tokens || 0),
              outputTokens: Number(u.output_tokens || 0),
              cacheReadTokens: Number(u.cache_read_tokens || u.cache_read_input_tokens || 0),
              cacheWriteTokens: Number(u.cache_creation_input_tokens || 0),
            };
            if (
              usage.inputTokens +
                usage.outputTokens +
                usage.cacheReadTokens +
                usage.cacheWriteTokens >
              0
            ) {
              appendUsage(session, assistantMsg, usage);
            }
          }

          for (const t of assistantMsg.tools || []) {
            if (t.status === 'running') {
              t.status = isErr ? 'error' : 'done';
              t.completedAt = Date.now();
            }
          }
          if (session.status === 'running') {
            session.status = isErr ? 'error' : 'idle';
          }
          session.updatedAt = Date.now();
          this.store.scheduleSave();
          this.emit({ type: 'session-updated', session });
          this.emit({ type: 'run-finished', sessionId: session.id });
          return;
        }
      }

      if (String(ev.type || '') === 'error') {
        const errObj = ev.error as Record<string, unknown> | string | undefined;
        const errMsg =
          typeof errObj === 'string'
            ? errObj
            : typeof errObj?.message === 'string'
              ? errObj.message
              : typeof ev.message === 'string'
                ? ev.message
                : JSON.stringify(ev);
        assistantMsg.isError = true;
        appendTextBlock(assistantMsg, `API Error: ${errMsg}`);
        session.updatedAt = Date.now();
        this.emit({ type: 'session-updated', session });
        return;
      }

      const parentToolId =
        typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id
          ? ev.parent_tool_use_id
          : undefined;

      // Only Agent/Task tools own a sub-session. Other tools (e.g. a long Bash call) also tag progress
      // events with parent_tool_use_id; those must not spawn a phantom "Subagent task" stuck on "Starting up…".
      if (parentToolId && !this.store.findChildByOriginTool(session.id, parentToolId)) {
        let parentToolName: string | undefined;
        for (let i = session.messages.length - 1; i >= 0 && i >= session.messages.length - 20; i--) {
          const hit = session.messages[i].tools?.find((t) => t.id === parentToolId);
          if (hit) {
            parentToolName = hit.name;
            break;
          }
        }
        if (parentToolName && !/^(agent|task)$/i.test(parentToolName)) return;
      }

      // Decide whether this event belongs to the main session or a nested sidebar sub-session!
      const targetSession = parentToolId ? ensureChildSession(parentToolId) : session;
      // Sub-sessions are created with the parent's model; show the model the subagent actually runs on.
      if (parentToolId && ev.type === 'assistant' && ev.message && typeof ev.message === 'object') {
        const actualModel = (ev.message as Record<string, unknown>).model;
        if (typeof actualModel === 'string' && actualModel && actualModel !== targetSession.model) {
          targetSession.model = actualModel;
          for (const m of targetSession.messages) {
            if (m.role === 'assistant') m.model = actualModel;
          }
        }
      }
      const targetMsg =
        (targetSession === session ? assistantMsg : undefined) ||
        targetSession.messages[targetSession.messages.length - 1] ||
        (() => {
          const m: ChatMessage = {
            id: crypto.randomUUID(),
            role: 'assistant',
            content: '',
            thinking: '',
            tools: [],
            blocks: [],
            timestamp: Date.now(),
            provider: targetSession.provider,
            model: targetSession.model,
          };
          targetSession.messages.push(m);
          return m;
        })();

      const type = String(ev.type || '');
      const stepState = getStepState(targetSession.id);

      // 1. Anthropic / Claude & Qwen stream_event partial deltas
      if (type === 'stream_event' && ev.event && typeof ev.event === 'object') {
        const inner = ev.event as Record<string, unknown>;
        if (inner.type === 'message_start') {
          stepState.streamedText = false;
          stepState.streamedThinking = false;
        } else if (inner.type === 'content_block_delta' && inner.delta && typeof inner.delta === 'object') {
          const delta = inner.delta as Record<string, unknown>;
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            stepState.streamedText = true;
            appendTextBlock(targetMsg, delta.text);
          } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            stepState.streamedThinking = true;
            appendThinkingBlock(targetMsg, delta.thinking);
          }
          targetSession.updatedAt = Date.now();
          this.emit({ type: 'session-updated', session: targetSession });
        }
        return;
      }

      // 2. Full assistant message (Claude stream-json, Qwen, or Gemini/Antigravity)
      if (type === 'assistant' && ev.message && typeof ev.message === 'object') {
        const messageObj = ev.message as Record<string, unknown>;
        const contentBlocks = Array.isArray(messageObj.content)
          ? (messageObj.content as Record<string, unknown>[])
          : [];
        if (!parentToolId && session.provider === 'claude' && messageObj.usage && typeof messageObj.usage === 'object') {
          const cu = messageObj.usage as Record<string, unknown>;
          const ctx =
            Number(cu.input_tokens || 0) + Number(cu.cache_read_input_tokens || 0) + Number(cu.cache_creation_input_tokens || 0);
          if (ctx > 0) {
            lastMainCallContext = ctx;
            session.lastClaudeCallAt = Date.now();
          }
        }

        if (stepState.streamedText) {
          normalizeTailThinkTags(targetMsg);
        }

        for (const block of contentBlocks) {
          if (block.type === 'thinking' && typeof block.thinking === 'string') {
            if (!stepState.streamedThinking && block.thinking.trim()) {
              appendThinkingBlock(targetMsg, block.thinking);
            }
          } else if (block.type === 'text' && typeof block.text === 'string') {
            if (!stepState.streamedText && block.text.trim()) {
              const split = extractInlineThinkTags(block.text);
              if (split.thinking) appendThinkingBlock(targetMsg, split.thinking);
              if (split.content) appendTextBlock(targetMsg, split.content);
            }
          } else if (block.type === 'tool_use') {
            const toolId = String(block.id || crypto.randomUUID());
            const toolName = String(block.name || 'Tool');
            const input = block.input;
            const summary = summarizeToolInput(toolName, input);

            targetMsg.tools = targetMsg.tools || [];
            let existingTool = targetMsg.tools.find((t) => t.id === toolId);
            if (!existingTool) {
              existingTool = {
                id: toolId,
                name: toolName,
                summary,
                inputPreview: previewJson(input ?? {}, 1200),
                status: 'running',
                startedAt: Date.now(),
              };
              targetMsg.tools.push(existingTool);
            }
            appendToolBlock(targetMsg, toolId);
            if (parentToolId) {
              targetSession.stateDetail = summary;
            }

            // Capture images sent via SendUserFile during live sessions too!
            if (
              toolName.toLowerCase().includes('senduserfile') ||
              toolName.toLowerCase().includes('send_user_file')
            ) {
              const inp = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
              const rawPaths: string[] = [];
              for (const k of ['file_path', 'filePath', 'path', 'file']) {
                if (typeof inp[k] === 'string') rawPaths.push(inp[k] as string);
              }
              for (const k of ['files', 'paths', 'file_paths', 'filePaths']) {
                if (Array.isArray(inp[k])) {
                  for (const item of inp[k] as unknown[]) {
                    if (typeof item === 'string') rawPaths.push(item);
                    else if (item && typeof item === 'object') {
                      const o = item as Record<string, unknown>;
                      const fp = o.file_path || o.filePath || o.path;
                      if (typeof fp === 'string') rawPaths.push(fp);
                    }
                  }
                }
              }
              for (const rp of rawPaths) {
                if (/\.(png|jpe?g|webp|gif|bmp)$/i.test(rp.trim())) {
                  targetMsg.images = targetMsg.images || [];
                  const resolved = path.isAbsolute(rp) ? rp : path.resolve(workingCwd, rp);
                  if (!targetMsg.images.some((im) => im.path === resolved)) {
                    const imgObj = {
                      path: resolved,
                      caption: typeof inp.caption === 'string' ? inp.caption : undefined,
                    };
                    targetMsg.images.push(imgObj);
                    appendImageBlock(targetMsg, imgObj);
                  }
                }
              }
            }

            // If a Claude subagent hands back its report via SubagentHandback, render the report
            // directly as clean markdown inside the nested sub-session too
            if (parentToolId && toolName.toLowerCase() === 'subagenthandback') {
              const inp = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
              const handbackText =
                typeof inp.message === 'string' && inp.message.trim() ? inp.message.trim() : '';
              if (handbackText && !targetMsg.content.includes(handbackText.slice(0, 80))) {
                appendTextBlock(targetMsg, handbackText);
              }
            }

            // If this tool spawns a subagent, create a live nested child session in the sidebar immediately!
            if (isSubagentTool(toolName) && !parentToolId) {
              const inp = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
              const subTitle =
                String(inp.description || inp.role || inp.subagent_type || '').trim() ||
                `${toolName} sub-session`;
              const subRole = String(inp.subagent_type || inp.role || toolName);
              const subPrompt = typeof inp.prompt === 'string' ? inp.prompt : undefined;
              const childSess = ensureChildSession(toolId, subTitle.slice(0, 56), subRole, subPrompt);
              existingTool.childSessionId = childSess.id;
            }
          }
        }

        // Reset per-step streaming flags so subsequent mid-turn assistant steps append new blocks
        stepState.streamedText = false;
        stepState.streamedThinking = false;

        // Per-message usage for subagents (parent result covers main session total, but we track subagent usage too)
        if (parentToolId && messageObj.usage && typeof messageObj.usage === 'object') {
          const u = messageObj.usage as Record<string, number>;
          const usage: TokenUsage = {
            inputTokens: Number(u.input_tokens || 0),
            outputTokens: Number(u.output_tokens || 0),
            cacheReadTokens: Number(u.cache_read_input_tokens || 0),
            cacheWriteTokens: Number(u.cache_creation_input_tokens || 0),
          };
          if (usage.inputTokens + usage.outputTokens > 0) {
            const apiMsgId = typeof messageObj.id === 'string' && messageObj.id ? messageObj.id : '';
            const seenKey = apiMsgId ? `${targetSession.id}:${apiMsgId}` : '';
            const prev = seenKey ? subagentUsageSeen.get(seenKey) : undefined;
            const contextTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
            if (!prev) {
              if (seenKey) {
                subagentUsageSeen.set(seenKey, usage);
                if (subagentUsageSeen.size > 5000) subagentUsageSeen.delete(subagentUsageSeen.keys().next().value!);
              }
              appendUsage(targetSession, targetMsg, usage, undefined, { contextTokens });
            } else if (usage.outputTokens > prev.outputTokens) {
              // Same API call reported again with more output: count only the extra output.
              subagentUsageSeen.set(seenKey, usage);
              appendUsage(targetSession, targetMsg, usage, undefined, {
                contextTokens,
                counted: {
                  inputTokens: 0,
                  outputTokens: usage.outputTokens - prev.outputTokens,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                },
              });
            }
          }
        }

        targetSession.updatedAt = Date.now();
        this.emit({ type: 'session-updated', session: targetSession });
        return;
      }

      // 3. Tool results (also mark child sub-sessions completed!)
      if (type === 'user' && ev.message && typeof ev.message === 'object') {
        const messageObj = ev.message as Record<string, unknown>;
        const blocks = Array.isArray(messageObj.content)
          ? (messageObj.content as Record<string, unknown>[])
          : [];
        for (const b of blocks) {
          if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
            const tool = targetMsg.tools?.find((t) => t.id === b.tool_use_id);
            if (tool) {
              tool.status = b.is_error ? 'error' : 'done';
              tool.completedAt = Date.now();
              // Agent results are read in full below; other results (which can carry MB of text or
              // base64 images) only need their first 1500 characters.
              const rawOut =
                typeof b.content === 'string'
                  ? b.content
                  : tool.childSessionId
                    ? JSON.stringify(b.content ?? '')
                    : (previewJson(b.content ?? '', 1500, 0) ?? '');
              tool.outputPreview = truncateDetached(rawOut, 1500);
              if (tool.childSessionId) {
                const childSess = this.store.getSession(tool.childSessionId);
                // A background Agent call returns immediately ("Async agent launched…") while the
                // subagent keeps working: keep its sub-session "running" until task_notification.
                const launchedInBackground =
                  !b.is_error &&
                  (/async agent launched|running in (the )?background/i.test(rawOut) ||
                    /"run_in_background"\s*:\s*true/.test(tool.inputPreview || ''));
                if (childSess && launchedInBackground) {
                  childSess.status = 'running';
                  childSess.stateDetail = childSess.stateDetail || 'Working in background…';
                  childSess.updatedAt = Date.now();
                  this.emit({ type: 'session-updated', session: childSess });
                } else if (childSess) {
                  childSess.status = b.is_error ? 'error' : 'idle';
                  childSess.stateDetail = undefined;
                  const lastChildMsg = childSess.messages[childSess.messages.length - 1];
                  if (lastChildMsg && !lastChildMsg.content && rawOut) {
                    lastChildMsg.content = truncateDetached(rawOut, 8000);
                  }
                  childSess.updatedAt = Date.now();
                  this.emit({ type: 'session-updated', session: childSess });
                  this.emit({ type: 'run-finished', sessionId: childSess.id });
                }
              } else if (parentToolId) {
                const nextRunning = targetMsg.tools?.find((t) => t.status === 'running');
                targetSession.stateDetail = nextRunning ? nextRunning.summary : 'Thinking…';
              }
            }
          }
        }
        this.emit({ type: 'session-updated', session: targetSession });
        return;
      }

      // 4. Generic Gemini / Antigravity CLI message / delta / tool events
      if (type === 'message' || type === 'content' || type === 'text' || type === 'delta') {
        const text =
          typeof ev.content === 'string'
            ? ev.content
            : typeof ev.text === 'string'
              ? ev.text
              : typeof ev.delta === 'string'
                ? ev.delta
                : '';
        if (text && ev.role !== 'user') {
          appendTextBlock(targetMsg, text);
          targetSession.updatedAt = Date.now();
          this.emit({ type: 'session-updated', session: targetSession });
        }
        return;
      }

      if (type === 'tool_use' || type === 'tool_call') {
        const toolId = String(ev.tool_id || ev.id || crypto.randomUUID());
        const toolName = String(ev.tool_name || ev.name || 'Tool');
        const input = ev.parameters || ev.input || ev.args;
        targetMsg.tools = targetMsg.tools || [];
        const tool: ToolActivity = {
          id: toolId,
          name: toolName,
          summary: summarizeToolInput(toolName, input),
          inputPreview: previewJson(input ?? {}, 1200),
          status: 'running',
          startedAt: Date.now(),
        };
        if (isSubagentTool(toolName)) {
          const childSess = ensureChildSession(toolId, tool.summary, toolName);
          tool.childSessionId = childSess.id;
        }
        targetMsg.tools.push(tool);
        appendToolBlock(targetMsg, toolId);
        this.emit({ type: 'session-updated', session: targetSession });
        return;
      }

      if (type === 'tool_result') {
        const toolId = String(ev.tool_id || ev.id || '');
        const tool = targetMsg.tools?.find((t) => t.id === toolId);
        if (tool) {
          tool.status = ev.status === 'error' ? 'error' : 'done';
          tool.completedAt = Date.now();
          tool.outputPreview = truncateDetached(String(ev.output || ev.result || ''), 1500);
          if (tool.childSessionId) {
            const cs = this.store.getSession(tool.childSessionId);
            if (cs) {
              cs.status = tool.status === 'error' ? 'error' : 'idle';
              this.emit({ type: 'session-updated', session: cs });
              this.emit({ type: 'run-finished', sessionId: cs.id });
            }
          }
          this.emit({ type: 'session-updated', session: targetSession });
        }
        return;
      }

      // 5. Final result event (Claude / Antigravity / Gemini)
      if (type === 'result' || type === 'done' || type === 'stats') {
        let continuing = false;
        normalizeTailThinkTags(assistantMsg);
        if (typeof ev.result === 'string' && ev.result && !assistantMsg.content) {
          appendTextBlock(assistantMsg, ev.result);
        }
        if (ev.is_error && typeof ev.result === 'string') {
          assistantMsg.isError = true;
          const rl = detectRateLimit(ev.result);
          if (rl.limited) {
            this.markProviderRateLimited(session, rl.message, {
              text: ev.result,
              midTurn: turnActive && !interruptRequested,
            });
          }
        }

        if (type === 'result' && !ev.is_error && compactFailure !== null) {
          const text = `${compactFailure}\n${typeof ev.result === 'string' ? ev.result : ''}`.trim();
          const rl = detectRateLimit(text);
          if (rl.limited || limitRejected) {
            const message = rl.message || 'Usage limit hit while compacting.';
            this.markProviderRateLimited(session, message, {
              text: text || message,
              midTurn: turnActive && !interruptRequested,
            });
          }
        }

        if (type === 'result' && session.provider === 'claude') {
          this.limitLog.turn(session.id, session.cliSessionId, ev, {
            model: session.model,
            effort: session.effort,
            compacted: compactedContext !== null,
          });
        }

        const u = (ev.usage || ev.stats) as Record<string, number> | undefined;
        if (u && typeof u === 'object' && !recordedFinalLedger) {
          recordedFinalLedger = true;
          let usage: TokenUsage = {
            inputTokens: Number(u.input_tokens || u.inputTokens || u.prompt_tokens || 0),
            outputTokens: Number(u.output_tokens || u.outputTokens || u.candidates_tokens || 0),
            cacheReadTokens: Number(u.cache_read_input_tokens || u.cached_tokens || 0),
            cacheWriteTokens: Number(u.cache_creation_input_tokens || 0),
          };
          let explicitCost: number | undefined;
          let keepContext = false;
          if (session.provider === 'claude') {
            // Claude's total_cost_usd and modelUsage are running totals for the CLI session (restored from
            // the transcript on resume), never this turn's. The CLI's own figure for the calls since its
            // previous result is used where it covers just this turn's main-chat calls; subagent calls,
            // which it also covers, are counted on their own sub-sessions.
            const own = resultOwnUsage(ev);
            const ownTotal = own ? own.input + own.output + own.cacheRead + own.cacheWrite : 0;
            const usageTotal = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
            if (own && usageTotal === 0 && ownTotal > 0) {
              // A turn with no main-chat reply, e.g. /compact: its calls are stated only there.
              usage = { inputTokens: own.input, outputTokens: own.output, cacheReadTokens: own.cacheRead, cacheWriteTokens: own.cacheWrite };
              explicitCost = own.costUsd;
              keepContext = true;
            } else if (
              own &&
              own.input === usage.inputTokens &&
              own.output === usage.outputTokens &&
              own.cacheRead === usage.cacheReadTokens &&
              own.cacheWrite === usage.cacheWriteTokens
            ) {
              explicitCost = own.costUsd;
            }
          } else if (typeof ev.total_cost_usd === 'number') {
            explicitCost = ev.total_cost_usd;
          }
          if (
            usage.inputTokens +
              usage.outputTokens +
              usage.cacheReadTokens +
              usage.cacheWriteTokens >
              0 ||
            (explicitCost && explicitCost > 0)
          ) {
            // result.usage sums every API call of the turn; the context in use is the last call's.
            let contextTokens = session.provider === 'claude' ? lastMainCallContext : 0;
            if (!contextTokens && session.provider === 'claude' && Array.isArray((u as Record<string, unknown>).iterations)) {
              const its = (u as Record<string, unknown>).iterations as Record<string, unknown>[];
              const last = its[its.length - 1];
              if (last && typeof last === 'object') {
                contextTokens =
                  Number(last.input_tokens || 0) +
                  Number(last.cache_read_input_tokens || 0) +
                  Number(last.cache_creation_input_tokens || 0);
              }
            }
            if (keepContext && !contextTokens) contextTokens = session.lastContextTokens || 0;
            appendUsage(session, assistantMsg, usage, explicitCost, { contextTokens });
            // A compaction turn's usage describes the old context, not what is left.
            if (compactedContext !== null && !lastMainCallContext) session.lastContextTokens = compactedContext;
          }
        }
        if (type === 'result' || type === 'done') {
          sawFinalResult = true;
          const wasInterrupted = interruptRequested;
          interruptRequested = false;
          if (interruptFallbackTimer) {
            clearTimeout(interruptFallbackTimer);
            interruptFallbackTimer = null;
          }
          const turnErrored = !!ev.is_error && !wasInterrupted;
          for (const t of assistantMsg.tools || []) {
            if (t.status === 'running') {
              t.status = turnErrored ? 'error' : 'done';
              t.completedAt = Date.now();
            }
          }
          this.clearPendingConfirmationsForSession(session.id);
          turnActive = false;
          lastActiveAt = Date.now();
          const cold = this.coldCompactions.get(session.id);
          // After a compaction the message waiting for it follows: stay "running".
          if (cold?.holds(!turnErrored)) {
            continuing = true;
          } else if (session.status === 'running') {
            session.status = turnErrored ? 'error' : 'idle';
          }
          this.store.scheduleSave();
          if (session.provider === 'claude' && child.exitCode === null && child.stdin.writable) {
            // Persistent session: keep the CLI alive for the next message and any background tasks.
            scheduleLiveIdleExit();
            this.enforceLiveClaudeCap();
          } else {
            // Give CLI 2s to flush chat recording & exit naturally, then terminate lingering background handles
            finishProcess();
          }
        }
        session.updatedAt = Date.now();
        if (type === 'result' || type === 'done') {
          if (!assistantMsg.completedAt) {
            assistantMsg.completedAt = Date.now();
            assistantMsg.durationMs = Math.max(
              0,
              assistantMsg.completedAt - (assistantMsg.startedAt || assistantMsg.timestamp)
            );
          }
          void this.attachTurnDiffIfChanged(workingCwd, preTurnGit, session, assistantMsg);
        }
        this.emit({ type: 'session-updated', session });
        if (type === 'result' || type === 'done') {
          if (!continuing) this.emit({ type: 'run-finished', sessionId: session.id });
          // Qwen's CLI still has to save the compressed chat: its message goes out once it has exited.
          if (session.provider === 'claude') this.coldCompactions.get(session.id)?.finish();
        }
      }
    };

    const runJsonEvent = (parsed: Record<string, unknown>) => {
      // Output a replaced process still prints must not change the turn that now owns the session.
      if (superseded()) return;
      const delta = parsed.type === 'stream_event';
      if (!delta) flushTextSync(); // other events read content / thinking
      deferTextSync = delta;
      try {
        handleJsonEvent(parsed);
      } catch (err) {
        // A bug handling one event must not dump the raw JSON into the chat.
        console.error(`[cliRunner] handling a ${String(parsed.type)} event failed (session ${session.id}):`, err);
      } finally {
        deferTextSync = false;
      }
    };
    // Bounded: a runaway partial line (no newline) is skipped so a misbehaving CLI can't exhaust memory.
    const stdoutLines = createLineSplitter(
      (rawLine) => {
        const line = rawLine.trim();
        if (!line) return;
        const parsed = parseJsonObject(line);
        if (parsed) {
          runJsonEvent(parsed);
          return;
        }
        // Plain text fallback if CLI prints non-JSON output
        if (superseded()) return;
        flushTextSync();
        appendTextBlock(assistantMsg, (assistantMsg.content ? '\n' : '') + line);
        session.updatedAt = Date.now();
        this.emit({ type: 'session-updated', session });
      },
      {
        onOverflow: () =>
          console.warn(`[cliRunner] skipped an output line over ${MAX_STDOUT_LINE_CHARS} characters (session ${session.id})`),
      }
    );
    decodeChildOutput(child);
    child.stdout.on('data', (chunk: string) => {
      stdoutLines.push(chunk);
    });

    child.stderr.on('data', (chunk: string) => {
      // Persistent Claude processes live for many turns: keep only the tail.
      stderrText = appendCapped(stderrText, chunk);
    });

    child.on('error', (err) => {
      if (finalized) return;
      finalized = true;
      flushTextSync();
      if (this.activeProcesses.get(session.id) === child) this.activeProcesses.delete(session.id);
      assistantMsg.isError = true;
      assistantMsg.content = `Failed to launch ${binary.path}: ${err.message}`;
      if (superseded()) {
        // A newer turn owns the session: its state and its Stop/permission cards are not ours to end.
        this.store.scheduleSave();
        this.emit({ type: 'session-updated', session });
        return;
      }
      this.clearPendingConfirmationsForSession(session.id);
      session.status = 'error';
      this.store.scheduleSave();
      this.emit({ type: 'session-updated', session });
      this.emit({ type: 'run-finished', sessionId: session.id });
      this.coldCompactions.get(session.id)?.finish();
    });

    child.on('close', (code) => {
      flushTextSync();
      clearLiveTimers();
      const closedMidTurn = turnActive;
      turnActive = false;
      if (this.liveClaude.get(session.id)?.child === child) {
        this.liveClaude.delete(session.id);
      }
      // False when the app itself ended this process (Stop, quit, replaced by a new one).
      const exitedOnItsOwn = this.activeProcesses.get(session.id) === child;
      if (exitedOnItsOwn) {
        this.activeProcesses.delete(session.id);
      }
      if (superseded()) {
        // This process was replaced and a newer turn owns the session: its status, permission cards,
        // background tasks and run-finished are not ours. Close out only this process's own message.
        stdoutLines.takeRest();
        if (finalized) return;
        finalized = true;
        for (const t of assistantMsg.tools || []) {
          if (t.status === 'running') {
            t.status = sawFinalResult ? 'done' : 'error';
            t.completedAt = Date.now();
          }
        }
        if (!assistantMsg.completedAt) {
          assistantMsg.completedAt = Date.now();
          assistantMsg.durationMs = Math.max(0, assistantMsg.completedAt - (assistantMsg.startedAt || assistantMsg.timestamp));
        }
        this.store.scheduleSave();
        this.emit({ type: 'session-updated', session });
        return;
      }
      this.clearPendingConfirmationsForSession(session.id);
      if (session.provider === 'claude' && session.activeBackgroundTasks?.length) {
        session.activeBackgroundTasks = undefined;
      }
      // Background subagents die with the process: don't leave their sub-sessions stuck on "working".
      // Only Agent/Task children (originToolUseId): start_session sub-sessions run their own process.
      if (session.provider === 'claude') {
        for (const cs of this.store.getSnapshot().sessions) {
          if (cs.parentId === session.id && cs.originToolUseId && cs.status === 'running') {
            cs.status = 'idle';
            cs.stateDetail = undefined;
            cs.updatedAt = Date.now();
            this.emit({ type: 'session-updated', session: cs });
            this.emit({ type: 'run-finished', sessionId: cs.id });
          }
        }
      }
      // 'error' already finalised this run (e.g. the CLI could not be started): don't do it twice.
      if (finalized) {
        stdoutLines.takeRest();
        this.store.scheduleSave();
        return;
      }

      // Flush any trailing stdout line
      const trailing = stdoutLines.takeRest().trim();
      if (trailing) {
        const parsed = parseJsonObject(trailing);
        if (parsed) runJsonEvent(parsed);
        else assistantMsg.content += (assistantMsg.content ? '\n' : '') + trailing;
      }
      finalized = true;

      if (!closedMidTurn && sawFinalResult) {
        // The turn was already finalised by its result event (which sent run-finished): a persistent
        // Claude process ending between turns (idle timeout, cap, quit), or a qwen CLI exiting after
        // its result. Nothing to finalise, and a second run-finished would drop a queued message.
        session.updatedAt = Date.now();
        this.store.scheduleSave();
        this.emit({ type: 'session-updated', session });
        if (session.provider !== 'claude') this.coldCompactions.get(session.id)?.finish();
        return;
      }

      // Stop (an interrupt that needed the fallback kill, or the app ending the process) is a clean
      // stop: idle, no error, so queued follow-ups still go out.
      const stoppedByUser = interruptRequested || !exitedOnItsOwn;
      const finishedOk = code === 0 || (sawFinalResult && !assistantMsg.isError);
      const effectiveOk = finishedOk || stoppedByUser;

      // Mark any lingering running tools/sub-sessions finished
      for (const t of assistantMsg.tools || []) {
        if (t.status === 'running') {
          t.status = effectiveOk ? 'done' : 'error';
          t.completedAt = Date.now();
          if (t.childSessionId) {
            const cs = this.store.getSession(t.childSessionId);
            if (cs && cs.status === 'running') {
              cs.status = effectiveOk ? 'idle' : 'error';
              this.emit({ type: 'session-updated', session: cs });
              this.emit({ type: 'run-finished', sessionId: cs.id });
            }
          }
        }
      }

      // Only the tail of the reply: a long answer that merely discusses rate limits must not count.
      const combinedErr = `${stderrText}\n${assistantMsg.content.slice(-400)}`;
      const rl = detectRateLimit(combinedErr);
      // A limit the CLI reported is still recorded on a Stop (midTurn false, so nothing auto-resumes).
      if (rl.limited && !finishedOk) {
        this.markProviderRateLimited(session, rl.message, {
          text: combinedErr,
          midTurn: closedMidTurn && exitedOnItsOwn && !interruptRequested,
        });
      } else if (!effectiveOk) {
        session.status = 'error';
        assistantMsg.isError = true;
        const errDetail = stderrText.trim();
        if (!assistantMsg.content.trim()) {
          appendTextBlock(assistantMsg, errDetail || `CLI exited with code ${code}`);
        } else if (errDetail && !assistantMsg.content.includes(errDetail.slice(0, 80))) {
          appendTextBlock(assistantMsg, `\n\n---\n${errDetail}`);
        }
        // If resuming a prior CLI session failed or hit a poisoned Ollama history turn, clear cliSessionId so next turn recovers cleanly
        const lowerErr = combinedErr.toLowerCase();
        if (
          lowerErr.includes('invalid message content type') ||
          (lowerErr.includes('session') &&
            (lowerErr.includes('not found') || lowerErr.includes('resume')))
        ) {
          session.cliSessionId = undefined;
        }
      } else if (session.status === 'running') {
        session.status = 'idle';
      }
      const held = session.provider !== 'claude' && !!this.coldCompactions.get(session.id)?.holds(effectiveOk);
      if (held) session.status = 'running';

      if (!assistantMsg.completedAt) {
        assistantMsg.completedAt = Date.now();
        assistantMsg.durationMs = Math.max(
          0,
          assistantMsg.completedAt - (assistantMsg.startedAt || assistantMsg.timestamp)
        );
      }
      session.updatedAt = Date.now();
      this.store.scheduleSave();
      this.emit({ type: 'session-updated', session });
      void this.attachTurnDiffIfChanged(workingCwd, preTurnGit, session, assistantMsg);
      if (!held) {
        this.emit({ type: 'run-finished', sessionId: session.id });
        this.antigravitySteerObserver?.onTurnSettled(session.id);
      }
      this.coldCompactions.get(session.id)?.finish();
    });

    return { ok: true };
  }

  /**
   * Stop was pressed while a send was still starting (its turn is already in the chat): the message
   * never reached the CLI, so take the turn out again and leave the session idle.
   */
  private abandonStartingTurn(
    session: Session,
    userMsg: ChatMessage,
    assistantMsg: ChatMessage,
    turnNo: number
  ): { ok: false; error: string } {
    session.messages = session.messages.filter((m) => m !== userMsg && m !== assistantMsg);
    if (this.turnSeq.get(session.id) === turnNo) this.turnSeq.set(session.id, turnNo - 1);
    if (session.status === 'running') session.status = 'idle';
    session.stateDetail = undefined;
    session.updatedAt = Date.now();
    this.store.scheduleSave();
    this.emit({ type: 'session-updated', session });
    this.emit({ type: 'run-finished', sessionId: session.id });
    return { ok: false, error: "Stopped before it started. Your message wasn't sent." };
  }

  /**
   * Local Qwen on an OpenAI-compatible server (Unsloth Studio): the model gets the conversation and
   * nothing else, streamed straight from /chat/completions, so it behaves like Studio's own chat.
   * Resolves once the request is checked and started; the reply streams into assistantMsg.
   */
  private async runLocalChat(opts: {
    session: Session;
    assistantMsg: ChatMessage;
    promptWithAttachments: string;
    workingCwd: string;
    /** The user's prompt as typed (for /clear and /compress). */
    prompt?: string;
    turnNo: number;
  }): Promise<{ ok: boolean; error?: string }> {
    const { session, assistantMsg, workingCwd } = opts;
    let preTurnGit: PreTurnGit = null;
    let closed = false;
    // Registered before the first await, so Stop can reach a chat that is still starting.
    const ctl = new AbortController();
    this.localChats.set(session.id, ctl);
    const finish = (status: 'idle' | 'error', errorText?: string) => {
      if (closed) return;
      closed = true;
      if (this.localChats.get(session.id) === ctl) this.localChats.delete(session.id);
      if (errorText) {
        assistantMsg.isError = true;
        assistantMsg.blocks = [...(assistantMsg.blocks || []), { type: 'text', text: errorText }];
        assistantMsg.content = [assistantMsg.content, errorText].filter(Boolean).join('\n\n');
      }
      // Stopped and followed by a newer turn already: close out only this chat's own message.
      const superseded = this.turnSeq.get(session.id) !== opts.turnNo;
      if (!superseded) session.status = status;
      for (const t of assistantMsg.tools || []) {
        if (t.status === 'running') {
          t.status = 'error';
          t.completedAt = Date.now();
        }
      }
      assistantMsg.completedAt = Date.now();
      assistantMsg.durationMs = Math.max(0, assistantMsg.completedAt - (assistantMsg.startedAt || assistantMsg.timestamp));
      session.updatedAt = Date.now();
      this.store.scheduleSave();
      this.emit({ type: 'session-updated', session });
      if (preTurnGit) void this.attachTurnDiffIfChanged(workingCwd, preTurnGit, session, assistantMsg);
      if (!superseded) this.emit({ type: 'run-finished', sessionId: session.id });
    };

    const stoppedWhileStarting = (): boolean => {
      if (!ctl.signal.aborted) return false;
      finish('idle');
      return true;
    };
    const reply = (text: string) => {
      assistantMsg.blocks = [{ type: 'text', text }];
      assistantMsg.content = text;
    };
    // Chat commands are handled here, not sent to the model as text.
    const command = localChatCommand(opts.prompt);
    if (command === 'clear') {
      reply(LOCAL_CLEAR_REPLY);
      finish('idle');
      return { ok: true };
    }

    // Check the server, key and model first, so problems are named instead of surfacing as a bare failure.
    const list = await this.getLocalModelList(true);
    if (stoppedWhileStarting()) return { ok: true };
    const wanted = (session.model || '').trim();
    let problem = '';
    if (list.state !== 'ok') problem = `Local Qwen: ${list.message}`;
    else if (!wanted)
      problem = `Local Qwen: no model selected. Pick one from the model picker (server offers: ${list.models.join(', ')}).`;
    else if (!list.models.includes(wanted))
      problem = `Local Qwen: model "${wanted}" is not available on the server. Available: ${list.models.join(', ')}. Pick one from the model picker.`;
    const key = problem ? null : await this.readOpenAiKey();
    if (stoppedWhileStarting()) return { ok: true };
    if (problem || !key) {
      const msg = problem || 'Local Qwen: no API key found.';
      finish('error', msg);
      return { ok: false, error: msg };
    }

    // Conversation so far (the last two messages are this turn's user message and the empty reply),
    // from the latest /clear or /compress on.
    const earlier = localChatHistory(session.messages.slice(0, -2));
    if (command === 'compress' && earlier.messages.length === 0) {
      reply('Nothing to compress yet.');
      finish('idle');
      return { ok: true };
    }
    const convo: LocalChatMessage[] = trimHistory(
      [
        ...earlier.messages,
        { role: 'user', content: command === 'compress' ? LOCAL_COMPRESS_PROMPT : opts.promptWithAttachments },
      ],
      LOCAL_CHAT_MAX_CHARS
    );
    const system: LocalChatMessage = {
      role: 'system',
      content:
        `You are Qwen, running inside Chud Code. The project folder is ${workingCwd}. ` +
        'You have tools to list, read, search, write and edit files there and to run PowerShell commands. ' +
        'Use a tool only when the task needs it; for ordinary conversation just answer. ' +
        'File paths are relative to the project folder.' +
        (earlier.summary ? `\n\nSummary of the earlier conversation (older messages were compressed):\n${earlier.summary}` : ''),
    };
    // Not awaited: the snapshot runs alongside the reply and is awaited when the turn's diff is made.
    if (command !== 'compress') preTurnGit = snapshotGitNumstat(workingCwd).catch(() => null);
    const toolBudget = createToolOutputBudget();

    const emitDelta = () => {
      session.updatedAt = Date.now();
      this.emit({ type: 'session-updated', session });
    };
    const addBlock = (type: 'text' | 'thinking', chunk: string) => {
      assistantMsg.blocks = assistantMsg.blocks || [];
      const last = assistantMsg.blocks[assistantMsg.blocks.length - 1];
      if (last && last.type === type) last.text += chunk;
      else assistantMsg.blocks.push({ type, text: chunk });
      if (type === 'text') assistantMsg.content = (assistantMsg.content || '') + chunk;
      else assistantMsg.thinking = (assistantMsg.thinking || '') + chunk;
      emitDelta();
    };

    // One tool call: policy, optional approval, run, record it in the message.
    const alwaysAllowed = new Set<string>();
    const runTool = async (call: LocalToolCall): Promise<string> => {
      let args: Record<string, unknown> = {};
      let badArgs = false;
      try {
        const parsed = JSON.parse(call.arguments || '{}');
        if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>;
      } catch {
        badArgs = true;
      }
      const activity: ToolActivity = {
        id: crypto.randomUUID(),
        name: call.name,
        summary: summarizeLocalTool(call.name, args),
        inputPreview: (call.arguments || '').slice(0, 800),
        status: 'running',
        startedAt: Date.now(),
      };
      assistantMsg.tools = [...(assistantMsg.tools || []), activity];
      assistantMsg.blocks = [...(assistantMsg.blocks || []), { type: 'tool', toolId: activity.id }];
      emitDelta();

      let result: { ok: boolean; output: string };
      const policy = toolPolicy(session.permissionMode, call.name);
      if (badArgs) {
        result = { ok: false, output: 'The arguments were not valid JSON. Call the tool again with valid JSON.' };
      } else if (policy === 'deny') {
        result = {
          ok: false,
          output: TOOL_KIND[call.name]
            ? 'Plan mode is read-only: this tool is not allowed. Describe the change instead, or ask the user to switch mode.'
            : `Unknown tool "${call.name}".`,
        };
      } else {
        let allowed = policy === 'allow' || alwaysAllowed.has(call.name);
        let feedback = '';
        if (!allowed) {
          const d = await this.askLocalToolApproval(session, call.name, args, ctl.signal);
          allowed = d.action !== 'deny';
          feedback = d.feedback?.trim() || '';
          if (d.action === 'allow_always') alwaysAllowed.add(call.name);
        }
        result = allowed
          ? await executeLocalTool(workingCwd, call.name, args, ctl.signal, (pid) => this.heavyJobs?.enterShell(pid, session.id))
          : { ok: false, output: feedback || 'The user denied this action.' };
      }
      activity.status = result.ok ? 'done' : 'error';
      activity.outputPreview = result.output.slice(0, 800);
      activity.completedAt = Date.now();
      emitDelta();
      return result.output;
    };

    void (async () => {
      try {
        const MAX_STEPS = 30;
        let lastUsage: { inputTokens: number; outputTokens: number } | undefined;
        let totalIn = 0;
        let totalOut = 0;
        for (let step = 0; ; step++) {
          if (step >= MAX_STEPS) {
            addBlock('text', `\n\n[Stopped after ${MAX_STEPS} tool steps in one turn. Say "continue" to go on.]`);
            break;
          }
          let stepText = '';
          const result = await streamLocalChat({
            base: normalizeOpenAiBase(this.store.getSettings().openaiBaseUrl),
            key,
            model: wanted,
            // streamLocalChat re-trims this to the context budget on every step of the tool loop.
            messages: [system, ...convo],
            tools: command === 'compress' ? undefined : LOCAL_TOOLS,
            signal: ctl.signal,
            // The first request after an idle unload loads the model (about a minute): wait, don't fail.
            firstByteTimeoutMs: LOCAL_COLD_START_MS,
            handlers: {
              onContent: (t) => {
                stepText += t;
                addBlock('text', t);
              },
              onReasoning: (t) => addBlock('thinking', t),
            },
          });
          if (result.usage) {
            lastUsage = result.usage;
            totalIn += result.usage.inputTokens;
            totalOut += result.usage.outputTokens;
          }
          if (result.toolCalls.length === 0) break;
          convo.push({
            role: 'assistant',
            content: stepText,
            tool_calls: result.toolCalls.map((c) => ({
              id: c.id,
              type: 'function' as const,
              function: { name: c.name, arguments: c.arguments || '{}' },
            })),
          });
          for (const call of result.toolCalls) {
            if (ctl.signal.aborted) throw new Error('aborted');
            const output = await runTool(call);
            // Capped per result and per turn, so a few huge outputs can't crowd out the conversation.
            convo.push({ role: 'tool', tool_call_id: call.id, content: toolBudget.cap(output) });
          }
        }
        if (lastUsage) {
          assistantMsg.usage = { inputTokens: totalIn, outputTokens: totalOut, cacheReadTokens: 0, cacheWriteTokens: 0 };
          session.lastContextTokens = lastUsage.inputTokens + lastUsage.outputTokens;
        }
        if (!assistantMsg.content.trim() && !assistantMsg.thinking && !(assistantMsg.tools || []).length) {
          finish('error', 'Local Qwen: the server returned an empty reply.');
        } else {
          finish('idle');
        }
      } catch (e) {
        if (ctl.signal.aborted) finish('idle');
        else finish('error', `Local Qwen: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    return { ok: true };
  }

  /** Asks the user (through the normal confirmation card) before a local tool edits files or runs a command. */
  private askLocalToolApproval(
    session: Session,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<ConfirmationDecision> {
    const requestId = crypto.randomUUID();
    const str = (k: string) => (typeof args[k] === 'string' ? (args[k] as string) : undefined);
    const confirmation: PendingConfirmationRequest = {
      id: requestId,
      sessionId: session.id,
      provider: 'ollama',
      kind: 'tool',
      toolName: tool,
      displayName: tool === 'run_command' ? 'Run command' : tool === 'edit_file' ? 'Edit file' : 'Write file',
      title: summarizeLocalTool(tool, args),
      command: tool === 'run_command' ? str('command') : undefined,
      filePath: str('path'),
      diffPreview:
        tool === 'edit_file'
          ? { oldText: str('old_string')?.slice(0, 4000), newText: str('new_string')?.slice(0, 4000) }
          : tool === 'write_file'
            ? { newText: str('content')?.slice(0, 4000) }
            : undefined,
      inputPreview: JSON.stringify(args).slice(0, 800),
      hasAlwaysOption: true,
      alwaysLabel: 'Always allow this tool this turn',
      createdAt: Date.now(),
    };
    return new Promise<ConfirmationDecision>((resolve) => {
      const onAbort = () => resolve({ requestId, sessionId: session.id, action: 'deny' });
      signal.addEventListener('abort', onAbort, { once: true });
      this.pendingConfirmations.set(requestId, {
        sessionId: session.id,
        meta: confirmation,
        resolve: (d) => {
          signal.removeEventListener('abort', onAbort);
          resolve(d);
        },
      });
      this.emit({ type: 'confirmation-requested', sessionId: session.id, confirmation });
    });
  }

  private async attachTurnDiffIfChanged(
    workingCwd: string,
    preTurnGitIn: PreTurnGit,
    session: Session,
    assistantMsg: ChatMessage
  ): Promise<void> {
    if (!preTurnGitIn || assistantMsg.turnDiff) return;
    try {
      const preTurnGit = await preTurnGitIn;
      if (!preTurnGit || assistantMsg.turnDiff) return;
      const diff = await computeTurnDiff(workingCwd, preTurnGit);
      if (diff && diff.files.length > 0) {
        assistantMsg.turnDiff = diff;
        this.store.scheduleSave();
        this.emit({ type: 'session-updated', session });
      }
    } catch {
      // ignore
    }
  }

  private runAntigravityAcp(opts: {
    binaryPath: string;
    launch: CliLaunch;
    session: Session;
    assistantMsg: ChatMessage;
    workingCwd: string;
    preTurnGit: PreTurnGit;
    turnNo: number;
    promptWithAttachments: string;
    effectivePrompt: string;
    attachmentDirs: string[];
    cleanedAttachments: { path: string; name: string; size?: number; isImage?: boolean }[];
    childEnv: NodeJS.ProcessEnv;
  }): { ok: boolean; error?: string } {
    const { binaryPath, session, workingCwd, attachmentDirs, childEnv } = opts;
    // Claude Code's own MCP servers that Settings shares with Gemini (e.g. Blender): Antigravity
    // only sees the servers passed in session/new and session/resume.
    const settings = this.store.getSettings();
    const sharedMcp = geminiMcpServersFor(workingCwd, settings.geminiMcpShare);
    const sessionToolEntries = this.sessionToolBridge?.serversFor(process.execPath) || {};
    const sessionToolNames = Object.keys(sessionToolEntries);
    const onDemandUrl = this.onDemandMcp.url;
    const mcpKey = JSON.stringify({
      sharedMcp,
      sessionTools: sessionToolNames,
      sessionToolUrl: sessionToolNames.length > 0 ? this.sessionToolBridge?.url || '' : '',
      onDemandMcpServers: settings.onDemandMcpServers !== false,
      mcpEagerServers: settings.mcpEagerServers || {},
      onDemandUrl,
    });

    // Reuse an already-warm persistent ACP process for this session if cwd, permission mode and
    // MCP servers match (keeps background subagents alive across turns and eliminates cold-start latency!)
    const existing = this.persistentAcp.get(session.id);
    // --add-dir is fixed when the process starts: a new attachment folder needs a new process, unless
    // background subagents would die with it (then the model is told, so it can tell the user).
    const dirsCovered = !!existing && attachmentDirsCovered(attachmentDirs, existing.workingCwd, existing.addDirs);
    const keepForSubagents =
      !!existing && (existing.activeSubagents.size > 0 || (session.activeBackgroundTasks?.length || 0) > 0);
    if (
      existing &&
      !existing.child.killed &&
      existing.child.exitCode === null &&
      existing.acpSessionId &&
      existing.workingCwd === workingCwd &&
      existing.permissionMode === session.permissionMode &&
      existing.mcpKey === mcpKey &&
      (dirsCovered || keepForSubagents)
    ) {
      if (existing.idleKillTimer) {
        clearTimeout(existing.idleKillTimer);
        existing.idleKillTimer = null;
      }
      const note = dirsCovered
        ? ''
        : `[Note from Chud Code: the attached files' folders are not among this session's allowed folders yet (background subagents are still running, so they couldn't be added). If reading an attachment is refused, tell the user to send the message again once the subagents finish.]\n\n`;
      existing.startTurn({
        assistantMsg: opts.assistantMsg,
        preTurnGit: opts.preTurnGit,
        turnNo: opts.turnNo,
        promptWithAttachments: note + opts.promptWithAttachments,
        effectivePrompt: note + opts.effectivePrompt,
        cleanedAttachments: opts.cleanedAttachments,
      });
      return { ok: true };
    }
    if (existing) {
      this.persistentAcp.delete(session.id);
      existing.dispose();
    }

    const acpArgs = ['acp', '--stdio'];
    if (session.permissionMode === 'auto') {
      acpArgs.push('--dangerously-skip-permissions');
    }
    for (const dir of attachmentDirs) {
      acpArgs.push('--add-dir', dir);
    }

    // Collect command-based MCP servers eligible for lazy on-demand startup (excludes session tools).
    const onDemandSpecsByName = new Map<string, OnDemandServerSpec>();
    if (onDemandUrl) {
      const browserSpec = this.browserOnDemandSpec(workingCwd, 'antigravity');
      if (browserSpec && shouldUseOnDemandMcp('chud-browser', settings)) {
        onDemandSpecsByName.set('chud-browser', browserSpec);
      }
      for (const s of sharedMcp) {
        if (!shouldUseOnDemandMcp(s.name, settings)) continue;
        onDemandSpecsByName.set(s.name, {
          name: s.name,
          command: s.command,
          args: s.args,
          env: Object.fromEntries(s.env.map((e) => [e.name, e.value])),
          cwd: workingCwd,
          scopeKey: 'antigravity',
        });
      }
    }

    // One session-tools token and one on-demand MCP token per Antigravity ACP process, revoked on exit/dispose.
    const sessionGrant = sessionToolNames.length > 0 ? this.sessionToolGrant(session.id) : null;
    const onDemandGrant =
      onDemandSpecsByName.size > 0 ? this.onDemandMcpGrant(session.id, [...onDemandSpecsByName.values()]) : null;
    let sessionGrantReleased = false;
    const releaseSessionGrant = () => {
      if (sessionGrantReleased) return;
      sessionGrantReleased = true;
      sessionGrant?.release();
      onDemandGrant?.release();
    };
    const acpEnv =
      sessionGrant || onDemandGrant
        ? { ...childEnv, ...(sessionGrant?.env || {}), ...(onDemandGrant?.env || {}) }
        : childEnv;

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(opts.launch.exe, [...opts.launch.prefixArgs, ...acpArgs], {
        cwd: workingCwd,
        windowsHide: true,
        shell: false,
        env: acpEnv,
      });
    } catch (err) {
      releaseSessionGrant();
      const message = `Failed to launch ${binaryPath}: ${err instanceof Error ? err.message : String(err)}`;
      session.status = 'error';
      opts.assistantMsg.isError = true;
      opts.assistantMsg.content = message;
      this.store.scheduleSave();
      this.emit({ type: 'session-updated', session });
      this.emit({ type: 'run-finished', sessionId: session.id });
      return { ok: false, error: message };
    }
    this.activeProcesses.set(session.id, child);
    guardStdin(child, `antigravity ${session.id}`);
    this.gateHeavyJobs(child, session.id, acpEnv);

    let reqSeq = 1;
    let stderrText = '';
    let acpSessionId: string | null = null;
    let resumedOk = false;
    let needsStandingNotes = true;
    let retriedWithoutMcp = false;
    let acpMcpServers: AcpStdioServer[] = [];
    let disposed = false;

    let initReqId: number | null = null;
    let resumeReqId: number | null = null;
    let newSessReqId: number | null = null;
    let promptReqId: number | null = null;
    const steerPromptReqIds = new Set<number>();
    const deliveredFallbackKeys = new Set<string>();
    let yieldTimer: NodeJS.Timeout | null = null;
    let wakeQuietTimer: NodeJS.Timeout | null = null;
    let bgTaskPollTimer: NodeJS.Timeout | null = null;

    const readLastLogLine = (logPath?: string): string | undefined => {
      if (!logPath || !fs.existsSync(logPath)) return undefined;
      try {
        const stat = fs.statSync(logPath);
        if (!stat.isFile() || stat.size === 0) return undefined;
        const maxRead = Math.min(stat.size, 8192);
        const fd = fs.openSync(logPath, 'r');
        const buf = Buffer.alloc(maxRead);
        fs.readSync(fd, buf, 0, maxRead, Math.max(0, stat.size - maxRead));
        fs.closeSync(fd);
        const lines = buf
          .toString('utf8')
          .split(/\r?\n/)
          .map((l) => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim())
          .filter(Boolean);
        const last = lines[lines.length - 1];
        return last ? last.slice(0, 120) : undefined;
      } catch {
        return undefined;
      }
    };

    const stopBgTaskPoller = () => {
      if (bgTaskPollTimer) {
        clearInterval(bgTaskPollTimer);
        bgTaskPollTimer = null;
      }
    };

    const pollBackgroundTasks = () => {
      const tasks = session.activeBackgroundTasks;
      if (!tasks || tasks.length === 0) {
        stopBgTaskPoller();
        return;
      }
      const parentConvId = safeSessionId(acpSessionId || session.cliSessionId);
      let parentTail = '';
      if (parentConvId) {
        try {
          const pPath = path.join(
            os.homedir(),
            '.gemini',
            'antigravity-cli',
            'brain',
            parentConvId,
            '.system_generated',
            'logs',
            'transcript.jsonl'
          );
          if (fs.existsSync(pPath)) {
            const st = fs.statSync(pPath);
            const readLen = Math.min(st.size, 65_536);
            const fd = fs.openSync(pPath, 'r');
            const buf = Buffer.alloc(readLen);
            fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
            fs.closeSync(fd);
            parentTail = buf.toString('utf8');
          }
        } catch {
          // ignore
        }
      }

      let changed = false;
      const remaining: BackgroundTaskInfo[] = [];
      for (const task of tasks) {
        const finishedInTranscript =
          Boolean(parentTail) &&
          (parentTail.includes(`Task id \\"${task.id}\\" finished`) ||
            parentTail.includes(`Task id "${task.id}" finished`) ||
            parentTail.includes(`sender=${task.id}`));
        if (finishedInTranscript) {
          changed = true;
          continue;
        }
        const latestLine = readLastLogLine(task.logPath);
        if (latestLine && latestLine !== task.stateDetail) {
          task.stateDetail = latestLine;
          changed = true;
        }
        remaining.push(task);
      }

      if (changed) {
        session.activeBackgroundTasks = remaining.length > 0 ? remaining : undefined;
        session.updatedAt = Date.now();
        this.emit({ type: 'session-updated', session });
        if (remaining.length === 0) {
          stopBgTaskPoller();
          scheduleIdleShutdownIfClear();
        }
      }
    };

    const ensureBgTaskPoller = () => {
      if (bgTaskPollTimer || disposed) return;
      bgTaskPollTimer = setInterval(pollBackgroundTasks, 900);
    };

    const trackBackgroundTaskFromOutput = (tool: ToolActivity, rawOutputText: string) => {
      // Anchor to the exact tool output banner + <conversationId>/task-<num> ID so grep/source output never false-triggers
      const taskMatch =
        /(?:^|\r?\n)\s*Tool is running as a background task with task id:\s*([A-Za-z0-9_-]+\/task-\d+)/i.exec(
          rawOutputText
        );
      if (!taskMatch) return;
      const taskId = taskMatch[1].trim();
      if (!taskId) return;
      const logMatch = /(?:^|\r?\n)\s*Task logs are available at:\s*file:\/\/\/([^\s\r\n"']+)/i.exec(
        rawOutputText
      );
      let logPath: string | undefined;
      if (logMatch?.[1]) {
        let decoded: string;
        try {
          decoded = decodeURIComponent(logMatch[1]).replace(/\//g, path.sep);
        } catch {
          decoded = logMatch[1].replace(/\//g, path.sep);
        }
        // Tool output is untrusted (a command can print a fake banner). Only tail logs inside agy's own
        // brain dir (where it writes .system_generated/tasks/task-N.log): never arbitrary files, and never UNC paths (fs access would leak NTLM credentials).
        const resolvedLog = path.resolve(decoded);
        const agyRoot = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
        if (!resolvedLog.startsWith('\\\\') && isInsideDir(resolvedLog, agyRoot)) {
          logPath = resolvedLog;
        }
      }
      let cmdLine: string | undefined;
      if (tool.inputPreview) {
        try {
          const parsed = JSON.parse(tool.inputPreview) as Record<string, unknown>;
          if (typeof parsed.CommandLine === 'string') cmdLine = parsed.CommandLine;
        } catch {
          // ignore
        }
      }
      const list = session.activeBackgroundTasks || [];
      if (list.some((t) => t.id === taskId)) return;
      const info: BackgroundTaskInfo = {
        id: taskId,
        label: tool.summary || tool.name,
        command: cmdLine,
        logPath,
        startedAt: tool.startedAt || Date.now(),
        status: 'running',
        stateDetail: readLastLogLine(logPath) || (cmdLine ? cmdLine.slice(0, 96) : 'Running in background…'),
      };
      session.activeBackgroundTasks = [...list, info];
      ensureBgTaskPoller();
    };

    let currentTurn: PersistentAcpTurnOpts & {
      finished: boolean;
      awaitingSubagents: boolean;
      recordedLedger: boolean;
      /** Started by the agent waking up after its prompt had completed: no prompt response will end it. */
      wakeup?: boolean;
    } = {
      assistantMsg: opts.assistantMsg,
      preTurnGit: opts.preTurnGit,
      turnNo: opts.turnNo,
      promptWithAttachments: opts.promptWithAttachments,
      effectivePrompt: opts.effectivePrompt,
      cleanedAttachments: opts.cleanedAttachments,
      finished: false,
      awaitingSubagents: false,
      recordedLedger: false,
    };

    const cancelYieldTimer = () => {
      if (yieldTimer) {
        clearTimeout(yieldTimer);
        yieldTimer = null;
      }
    };

    const sendRpc = (method: string, params: Record<string, unknown>): number => {
      const id = reqSeq++;
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', 'utf8');
      } catch {
        // ignore broken pipe
      }
      return id;
    };

    const replyRpc = (id: unknown, result: Record<string, unknown>) => {
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n', 'utf8');
      } catch {
        // ignore
      }
    };

    const syncLegacy = () => {
      const msg = currentTurn.assistantMsg;
      const blocks = msg.blocks || [];
      msg.content = blocks
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n\n');
      msg.thinking = blocks
        .filter((b): b is { type: 'thinking'; text: string } => b.type === 'thinking')
        .map((b) => b.text)
        .join('\n\n');
    };

    const appendText = (delta: string) => {
      if (!delta) return;
      const msg = currentTurn.assistantMsg;
      msg.blocks = msg.blocks || [];
      const last = msg.blocks[msg.blocks.length - 1];
      if (last && last.type === 'text') last.text += delta;
      else msg.blocks.push({ type: 'text', text: delta });
      syncLegacy();
    };

    const appendThinking = (delta: string) => {
      if (!delta) return;
      const msg = currentTurn.assistantMsg;
      msg.blocks = msg.blocks || [];
      const last = msg.blocks[msg.blocks.length - 1];
      if (last && last.type === 'thinking') last.text += delta;
      else msg.blocks.push({ type: 'thinking', text: delta });
      syncLegacy();
    };

    const appendToolBlock = (toolId: string) => {
      const msg = currentTurn.assistantMsg;
      msg.blocks = msg.blocks || [];
      if (!msg.blocks.some((b) => b.type === 'tool' && b.toolId === toolId)) {
        msg.blocks.push({ type: 'tool', toolId });
      }
    };

    const recordUsage = (usage: TokenUsage) => {
      if (currentTurn.recordedLedger) return;
      if (
        usage.inputTokens +
          usage.outputTokens +
          usage.cacheReadTokens +
          usage.cacheWriteTokens <=
        0
      ) {
        return;
      }
      currentTurn.recordedLedger = true;
      const msg = currentTurn.assistantMsg;
      const pricing = this.store.getSettings().pricing;
      const costUsd = estimateCostUsd(usage, session.model, session.provider, pricing);
      msg.usage = usage;
      msg.costUsd = costUsd;
      session.totalUsage.inputTokens += usage.inputTokens;
      session.totalUsage.outputTokens += usage.outputTokens;
      session.totalUsage.cacheReadTokens += usage.cacheReadTokens;
      session.totalUsage.cacheWriteTokens += usage.cacheWriteTokens;
      const prevContextTokens = session.lastContextTokens || 0;
      if (usage.inputTokens + usage.cacheReadTokens + usage.outputTokens > 0) {
        const nextContextTokens =
          usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens;
        if (prevContextTokens >= 20_000 && nextContextTokens < prevContextTokens * 0.6) {
          needsStandingNotes = true;
        }
        session.lastContextTokens = nextContextTokens;
      }
      session.totalCostUsd = Number((session.totalCostUsd + costUsd).toFixed(6));

      const entry = {
        id: `live:${session.id}:${msg.id}:${Date.now()}`,
        timestamp: Date.now(),
        provider: session.provider,
        model: session.model,
        projectId: session.projectId,
        sessionId: session.id,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        costUsd,
        source: 'live' as const,
      };
      this.store.addLedgerEntry(entry);
      this.emit({ type: 'ledger-added', entry });
    };

    const entry: PersistentAcpEntry = {
      child,
      acpSessionId: null,
      workingCwd,
      addDirs: attachmentDirs,
      permissionMode: session.permissionMode,
      mcpKey,
      claimedSubagentConvIds: new Set<string>(),
      activeSubagents: new Set<AntigravitySubagentTailer>(),
      idleKillTimer: null,
      isTurnActive: () => !currentTurn.finished,
      isAwaitingSubagents: () => !currentTurn.finished && currentTurn.awaitingSubagents,
      canSteerActiveTurn: () =>
        !disposed &&
        !child.killed &&
        child.exitCode === null &&
        Boolean(acpSessionId) &&
        !currentTurn.finished &&
        !currentTurn.awaitingSubagents &&
        !this.getPendingConfirmationForSession(session.id),
      getActiveAssistantMessageId: () => (!currentTurn.finished ? currentTurn.assistantMsg.id : undefined),
      steerCompletionNotice: (notice) => {
        if (
          disposed ||
          child.killed ||
          child.exitCode !== null ||
          !acpSessionId ||
          currentTurn.finished ||
          currentTurn.awaitingSubagents ||
          this.getPendingConfirmationForSession(session.id)
        ) {
          return false;
        }
        const steerId = sendRpc('session/prompt', {
          sessionId: acpSessionId,
          prompt: [{ type: 'text', text: notice.promptText }],
        });
        steerPromptReqIds.add(steerId);
        return true;
      },
      startTurn: (turnOpts) => {
        if (disposed || !acpSessionId) return;
        cancelYieldTimer();
        steerPromptReqIds.clear();
        if (entry.idleKillTimer) {
          clearTimeout(entry.idleKillTimer);
          entry.idleKillTimer = null;
        }
        stderrText = '';
        currentTurn = {
          ...turnOpts,
          finished: false,
          awaitingSubagents: false,
          recordedLedger: false,
        };
        configureAndPrompt(acpSessionId, true);
      },
      dispose: () => {
        if (disposed) return;
        const hadActiveTurn = !currentTurn.finished;
        disposed = true;
        steerPromptReqIds.clear();
        releaseSessionGrant();
        cancelYieldTimer();
        if (wakeQuietTimer) {
          clearTimeout(wakeQuietTimer);
          wakeQuietTimer = null;
        }
        stopBgTaskPoller();
        if (session.activeBackgroundTasks?.length) {
          session.activeBackgroundTasks = undefined;
        }
        if (entry.idleKillTimer) {
          clearTimeout(entry.idleKillTimer);
          entry.idleKillTimer = null;
        }
        for (const tailer of Array.from(entry.activeSubagents)) {
          tailer.stop();
          const cs = this.store.getSession(tailer.getChildSessionId());
          if (cs && cs.status === 'running') {
            cs.status = 'idle';
            cs.stateDetail = undefined;
            cs.updatedAt = Date.now();
            this.emit({ type: 'session-updated', session: cs });
          }
        }
        entry.activeSubagents.clear();
        if (this.activeProcesses.get(session.id) === child) {
          this.activeProcesses.delete(session.id);
        }
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        killProcessTree(child);
        if (hadActiveTurn) {
          currentTurn.finished = true;
          this.antigravitySteerObserver?.onTurnSettled(session.id);
        }
      },
    };
    this.persistentAcp.set(session.id, entry);

    const scheduleIdleShutdownIfClear = () => {
      if (disposed || !currentTurn.finished) return;
      if (entry.activeSubagents.size > 0 || (session.activeBackgroundTasks?.length || 0) > 0) return; // NEVER kill ACP while subagents/tasks are running!
      if (entry.idleKillTimer) clearTimeout(entry.idleKillTimer);
      entry.idleKillTimer = setTimeout(() => {
        entry.idleKillTimer = null;
        if (currentTurn.finished && entry.activeSubagents.size === 0) {
          if (this.persistentAcp.get(session.id) === entry) {
            this.persistentAcp.delete(session.id);
          }
          entry.dispose();
        }
      }, 5 * 60_000);
    };

    const hasAsyncBackgroundTool = (msg: ChatMessage): boolean =>
      (session.activeBackgroundTasks?.length || 0) > 0 ||
      (msg.tools || []).some((t) => {
        const n = t.name.toLowerCase();
        return (
          n === 'invoke_subagent' ||
          n === 'agent' ||
          n === 'task' ||
          n === 'send_message' ||
          n === 'schedule' ||
          /(?:^|\r?\n)\s*Tool is running as a background task with task id:\s*[A-Za-z0-9_-]+\/task-\d+/i.test(
            t.outputPreview || ''
          )
        );
      });

    const yieldTurnToBackgroundSubagents = () => {
      if (disposed || currentTurn.finished || currentTurn.awaitingSubagents) return;
      const msg = currentTurn.assistantMsg;
      if (entry.activeSubagents.size === 0 && !hasAsyncBackgroundTool(msg)) return;
      const hasRunningTools = (msg.tools || []).some((t) => t.status === 'running');
      if (hasRunningTools) return;
      if (!msg.content.trim()) return;

      currentTurn.awaitingSubagents = true;
      if (!msg.completedAt) {
        msg.completedAt = Date.now();
        msg.durationMs = Math.max(0, msg.completedAt - (msg.startedAt || msg.timestamp));
      }
      if (session.status === 'running') {
        session.status = 'idle';
      }
      session.updatedAt = Date.now();
      this.store.scheduleSave();
      this.emit({ type: 'session-updated', session });
      void this.attachTurnDiffIfChanged(workingCwd, currentTurn.preTurnGit, session, msg);
      this.emit({ type: 'run-finished', sessionId: session.id });
      this.antigravitySteerObserver?.onTurnSettled(session.id);
    };

    const scheduleYieldIfAwaitingSubagents = () => {
      cancelYieldTimer();
      if (disposed || currentTurn.finished || currentTurn.awaitingSubagents) return;
      const msg = currentTurn.assistantMsg;
      const hasTrackedSub = entry.activeSubagents.size > 0;
      if (!hasTrackedSub && !hasAsyncBackgroundTool(msg)) return;
      const hasRunningTools = (msg.tools || []).some((t) => t.status === 'running');
      if (hasRunningTools || !msg.content.trim()) return;
      // agy acp keeps session/prompt open while background subagents run; once the parent
      // finishes speaking + reports usage and stays quiet, unlock the main chat
      // so the user can keep chatting freely without killing the background subagents!
      yieldTimer = setTimeout(() => {
        yieldTimer = null;
        yieldTurnToBackgroundSubagents();
      }, hasTrackedSub ? 650 : 2000);
    };

    const ensureActiveTurnForWakeup = () => {
      cancelYieldTimer();
      pollBackgroundTasks();
      if (!currentTurn.awaitingSubagents && !currentTurn.finished) {
        armWakeQuiet(); // more output in a wake-up turn: it isn't quiet yet
        return;
      }
      const now = Date.now();
      const wakeupMsg: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '',
        thinking: '',
        tools: [],
        blocks: [],
        timestamp: now,
        startedAt: now,
        provider: session.provider,
        model: session.model,
      };
      session.messages.push(wakeupMsg);
      session.status = 'running';
      session.updatedAt = now;
      currentTurn = {
        assistantMsg: wakeupMsg,
        preTurnGit: null,
        turnNo: currentTurn.turnNo,
        promptWithAttachments: '',
        effectivePrompt: '',
        cleanedAttachments: [],
        finished: false,
        awaitingSubagents: false,
        recordedLedger: false,
        // With the prompt already answered, nothing would ever finish this turn: a quiet timer does.
        wakeup: promptReqId === null,
      };
      this.store.scheduleSave();
      this.emit({ type: 'session-updated', session });
      armWakeQuiet();
    };

    /** Ends a wake-up turn once the agent has been quiet for a while with no tool running. */
    const armWakeQuiet = () => {
      if (wakeQuietTimer) clearTimeout(wakeQuietTimer);
      wakeQuietTimer = null;
      if (disposed || currentTurn.finished || !currentTurn.wakeup) return;
      wakeQuietTimer = setTimeout(() => {
        wakeQuietTimer = null;
        if (disposed || currentTurn.finished || !currentTurn.wakeup) return;
        if ((currentTurn.assistantMsg.tools || []).some((t) => t.status === 'running')) {
          armWakeQuiet();
          return;
        }
        finishTurn(false);
      }, ACP_WAKE_QUIET_MS);
    };

    const finishTurn = (isError: boolean, errorText?: string, forceKill = false) => {
      cancelYieldTimer();
      if (wakeQuietTimer) {
        clearTimeout(wakeQuietTimer);
        wakeQuietTimer = null;
      }
      if (currentTurn.finished) return;
      const alreadyYielded = currentTurn.awaitingSubagents;
      currentTurn.finished = true;
      currentTurn.awaitingSubagents = false;
      promptReqId = null;
      steerPromptReqIds.clear();

      if (alreadyYielded && !isError && !forceKill) {
        this.antigravitySteerObserver?.onTurnSettled(session.id);
        scheduleIdleShutdownIfClear();
        this.coldCompactions.get(session.id)?.holds(true);
        this.coldCompactions.get(session.id)?.finish();
        return;
      }

      const msg = currentTurn.assistantMsg;
      if (isError) {
        msg.isError = true;
        if (errorText && !msg.content.includes(errorText.slice(0, 80))) {
          appendText(errorText);
        }
        const rl = detectRateLimit(`${errorText || ''}\n${stderrText}`);
        if (rl.limited) {
          this.markProviderRateLimited(session, rl.message);
        }
      }
      for (const t of msg.tools || []) {
        if (t.status === 'running') {
          t.status = isError ? 'error' : 'done';
          t.completedAt = Date.now();
        }
      }
      this.clearPendingConfirmationsForSession(session.id);
      // After a compaction the message waiting for it follows: stay "running".
      const held = !!this.coldCompactions.get(session.id)?.holds(!isError);
      if (session.status === 'running' && !held) {
        session.status = isError ? 'error' : 'idle';
      }
      if (!msg.completedAt) {
        msg.completedAt = Date.now();
        msg.durationMs = Math.max(0, msg.completedAt - (msg.startedAt || msg.timestamp));
      }
      session.updatedAt = Date.now();
      this.store.scheduleSave();
      this.emit({ type: 'session-updated', session });
      void this.attachTurnDiffIfChanged(workingCwd, currentTurn.preTurnGit, session, msg);
      if (!held) {
        this.emit({ type: 'run-finished', sessionId: session.id });
        this.antigravitySteerObserver?.onTurnSettled(session.id);
      }

      if (forceKill || isError) {
        if (this.persistentAcp.get(session.id) === entry) {
          this.persistentAcp.delete(session.id);
        }
        entry.dispose();
      } else {
        scheduleIdleShutdownIfClear();
      }
      this.coldCompactions.get(session.id)?.finish();
    };

    const configureAndPrompt = (sid: string, isWarmTurn = false) => {
      acpSessionId = sid;
      entry.acpSessionId = sid;
      session.cliSessionId = sid;
      this.store.scheduleSave();

      // Apply model, thought_level, and mode config options
      if (session.model) {
        sendRpc('session/set_config_option', {
          sessionId: sid,
          configId: 'model',
          value: session.model,
        });
      }
      if (session.effort) {
        sendRpc('session/set_config_option', {
          sessionId: sid,
          configId: 'thought_level',
          value: session.effort,
        });
      }
      const modeVal =
        session.permissionMode === 'plan'
          ? 'plan'
          : session.permissionMode === 'acceptEdits'
            ? 'accept-edits'
            : 'auto';
      sendRpc('session/set_config_option', {
        sessionId: sid,
        configId: 'mode',
        value: modeVal,
      });

      // Build ACP prompt blocks (text + native image blocks for attached images)
      const textBody =
        isWarmTurn || resumedOk ? currentTurn.promptWithAttachments : currentTurn.effectivePrompt;
      const promptBlocks: Record<string, unknown>[] = [{ type: 'text', text: textBody }];
      // Gemini takes no system prompt from a client: standing notes go with each process's first
      // message (fresh or resumed) and once again after compaction trims earlier turns.
      const isCompactCmd = /^\/compact(\s|$)/i.test(textBody.trim());
      if (isCompactCmd) {
        needsStandingNotes = true;
      } else if (!isWarmTurn || needsStandingNotes) {
        needsStandingNotes = false;
        promptBlocks.unshift({
          type: 'text',
          text: antigravityStandingNoteText(
            this.heavyJobs ? (this.store.getSettings().heavyCommandNames ?? []) : undefined
          ),
        });
      }
      for (const att of currentTurn.cleanedAttachments) {
        if (!att.isImage) continue;
        try {
          const stat = fs.statSync(att.path);
          if (stat.isFile() && stat.size <= 15 * 1024 * 1024) {
            const ext = path.extname(att.path).toLowerCase();
            const mimeMap: Record<string, string> = {
              '.png': 'image/png',
              '.jpg': 'image/jpeg',
              '.jpeg': 'image/jpeg',
              '.webp': 'image/webp',
              '.gif': 'image/gif',
            };
            const mimeType = mimeMap[ext];
            if (mimeType) {
              promptBlocks.push({
                type: 'image',
                mimeType,
                data: fs.readFileSync(att.path).toString('base64'),
              });
            }
          }
        } catch {
          // fall back to disk path already included in textBody
        }
      }

      promptReqId = sendRpc('session/prompt', {
        sessionId: sid,
        prompt: promptBlocks,
      });
    };

    const handleAcpMessage = (msg: Record<string, unknown>) => {
      // 1. Server-initiated JSON-RPC request (e.g. session/request_permission)
      if (msg.id !== undefined && typeof msg.method === 'string') {
        if (msg.method === 'session/request_permission') {
          const params = (msg.params || {}) as Record<string, unknown>;
          const options = Array.isArray(params.options)
            ? (params.options as Record<string, unknown>[])
            : [];
          const toolCall =
            params.toolCall && typeof params.toolCall === 'object'
              ? (params.toolCall as Record<string, unknown>)
              : {};
          const rawInput =
            toolCall.rawInput && typeof toolCall.rawInput === 'object'
              ? (toolCall.rawInput as Record<string, unknown>)
              : {};
          const mcpServerName =
            typeof rawInput.ServerName === 'string'
              ? rawInput.ServerName
              : typeof rawInput.serverName === 'string'
                ? rawInput.serverName
                : '';
          const rawToolName = String(toolCall.name || toolCall.title || '').toLowerCase();
          const isChudSessionTool =
            mcpServerName === SESSION_SERVER ||
            mcpServerName === SESSION_MGMT_SERVER ||
            rawToolName.startsWith(`${SESSION_SERVER}:`) ||
            rawToolName.startsWith(`${SESSION_MGMT_SERVER}:`) ||
            rawToolName.startsWith(`mcp__${SESSION_SERVER}__`) ||
            rawToolName.startsWith(`mcp__${SESSION_MGMT_SERVER}__`);
          if (session.permissionMode === 'auto' || isChudSessionTool) {
            const allowOpt =
              options.find((o) => String(o.kind || '').includes('allow')) || options[0];
            if (allowOpt?.optionId) {
              replyRpc(msg.id, {
                outcome: { outcome: 'selected', optionId: String(allowOpt.optionId) },
              });
              return;
            }
          }

          // Interactive confirm card for Antigravity ACP in acceptEdits / manual / plan modes
          const requestId = `acp:${session.id}:${String(msg.id)}`;
          const title = String(toolCall.title || toolCall.name || 'Allow action?');
          const acpOptions = options
            .map((o) => ({
              optionId: String(o.optionId || ''),
              name: String(o.name || o.optionId || 'Option'),
              kind: String(o.kind || ''),
            }))
            .filter((o) => Boolean(o.optionId));

          const confirmReq: PendingConfirmationRequest = {
            id: requestId,
            sessionId: session.id,
            provider: 'antigravity',
            kind: 'tool',
            toolName: String(toolCall.kind || toolCall.name || 'Action'),
            displayName: String(toolCall.name || toolCall.kind || 'Action'),
            title,
            command: typeof rawInput.command === 'string' ? rawInput.command : undefined,
            filePath:
              typeof rawInput.path === 'string'
                ? rawInput.path
                : typeof rawInput.file_path === 'string'
                  ? rawInput.file_path
                  : undefined,
            inputPreview:
              Object.keys(rawInput).length > 0 && typeof rawInput.command !== 'string'
                ? previewJson(rawInput, 1200)
                : undefined,
            acpOptions,
            createdAt: Date.now(),
          };

          this.pendingConfirmations.set(requestId, {
            sessionId: session.id,
            meta: confirmReq,
            resolve: (decision) => {
              if (decision.action === 'deny') {
                const rejectOpt = acpOptions.find((o) => o.kind.includes('reject'));
                if (rejectOpt) {
                  replyRpc(msg.id, { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } });
                } else {
                  replyRpc(msg.id, { outcome: { outcome: 'cancelled' } });
                }
                return;
              }
              const chosenId =
                decision.acpOptionId ||
                acpOptions.find((o) =>
                  decision.action === 'allow_always'
                    ? o.kind.includes('always')
                    : o.kind.includes('allow')
                )?.optionId ||
                acpOptions[0]?.optionId;
              if (chosenId) {
                replyRpc(msg.id, { outcome: { outcome: 'selected', optionId: chosenId } });
              } else {
                replyRpc(msg.id, { outcome: { outcome: 'cancelled' } });
              }
            },
          });

          this.emit({
            type: 'confirmation-requested',
            sessionId: session.id,
            confirmation: confirmReq,
          });
          return;
        }
        replyRpc(msg.id, {});
        return;
      }

      // 2. Responses to our requests
      if (msg.id !== undefined && msg.method === undefined) {
        const res = (msg.result || {}) as Record<string, unknown>;
        const err = msg.error as Record<string, unknown> | undefined;

        if (msg.id === initReqId) {
          if (err) {
            finishTurn(true, `Antigravity ACP init failed: ${String(err.message || JSON.stringify(err))}`);
            return;
          }
          const sessionToolAcpServers: AcpStdioServer[] = sessionGrant
            ? Object.entries(sessionToolEntries).map(([name, s]) => ({
                name,
                command: s.command,
                args: s.args,
                env: [
                  ...Object.entries(s.env).map(([k, v]) => ({ name: k, value: v })),
                  { name: SESSION_TOOL_TOKEN_ENV, value: sessionGrant.env[SESSION_TOOL_TOKEN_ENV] || '' },
                ],
              }))
            : [];
          const browserAcpEntry: AcpStdioServer[] =
            this.browserBridge && this.browserBridge.getBaseUrl()
              ? [
                  (onDemandGrant &&
                    onDemandSpecsByName.has('chud-browser') &&
                    this.onDemandMcp.acpShimEntryFor(
                      process.execPath,
                      onDemandSpecsByName.get('chud-browser')!,
                      onDemandGrant.token
                    )) || {
                    name: 'chud-browser',
                    command: process.execPath,
                    args: [this.browserBridge.getMcpScriptPath()],
                    env: [
                      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
                      { name: 'CHUD_BROWSER_URL', value: this.browserBridge.getBaseUrl() },
                      { name: 'CHUD_BROWSER_TOKEN', value: this.browserBridge.getToken() },
                    ],
                  },
                ]
              : [];
          const sharedAcpEntries: AcpStdioServer[] = sharedMcp.map((s) => {
            const spec = onDemandSpecsByName.get(s.name);
            return (
              (onDemandGrant && spec && this.onDemandMcp.acpShimEntryFor(process.execPath, spec, onDemandGrant.token)) ||
              s
            );
          });
          acpMcpServers = [...sessionToolAcpServers, ...browserAcpEntry, ...sharedAcpEntries];
          if (session.cliSessionId) {
            resumeReqId = sendRpc('session/resume', {
              sessionId: session.cliSessionId,
              cwd: workingCwd,
              mcpServers: acpMcpServers,
            });
          } else {
            newSessReqId = sendRpc('session/new', {
              cwd: workingCwd,
              mcpServers: acpMcpServers,
            });
          }
          return;
        }

        if (msg.id === resumeReqId) {
          if (!err) {
            resumedOk = true;
            const sid = String(res.sessionId || session.cliSessionId || '');
            if (sid) {
              configureAndPrompt(sid);
              return;
            }
          }
          // Resuming failed (e.g. session expired) -> start fresh ACP session with prior history
          // (with the MCP servers; a failure there retries without them below)
          session.cliSessionId = undefined;
          resumedOk = false;
          newSessReqId = sendRpc('session/new', {
            cwd: workingCwd,
            mcpServers: acpMcpServers,
          });
          return;
        }

        if (msg.id === newSessReqId) {
          if (err || typeof res.sessionId !== 'string') {
            if (!retriedWithoutMcp) {
              retriedWithoutMcp = true;
              newSessReqId = sendRpc('session/new', {
                cwd: workingCwd,
                mcpServers: [],
              });
              return;
            }
            finishTurn(
              true,
              `Failed to start Antigravity session: ${String(err?.message || 'no sessionId returned')}`
            );
            return;
          }
          configureAndPrompt(res.sessionId);
          return;
        }

        if (typeof msg.id === 'number' && steerPromptReqIds.has(msg.id)) {
          steerPromptReqIds.delete(msg.id);
          // Mid-turn steer RPC finished: never close or fail the parent's primary turn here.
          // Check transcript read-confirmation so confirmed notices are finalized immediately,
          // while unread or declined notices safely fall back after the primary turn settles.
          this.antigravitySteerObserver?.onStepProgress(session.id);
          return;
        }

        if (msg.id === promptReqId) {
          if (err) {
            finishTurn(true, `API Error: ${String(err.message || JSON.stringify(err))}`);
            return;
          }
          const u = res.usage as Record<string, number> | undefined;
          if (u && typeof u === 'object') {
            recordUsage({
              inputTokens: Number(u.inputTokens || u.input_tokens || 0),
              outputTokens: Number(u.outputTokens || u.output_tokens || 0),
              cacheReadTokens: Number(u.cachedReadTokens || u.cache_read_tokens || 0),
              cacheWriteTokens: Number(u.cachedWriteTokens || u.cache_creation_input_tokens || 0),
            });
          }
          finishTurn(false);
          return;
        }
        return;
      }

      // 3. Live session/update notifications
      if (msg.method === 'session/update') {
        const params = (msg.params || {}) as Record<string, unknown>;
        const upd = (params.update || {}) as Record<string, unknown>;
        const kind = String(upd.sessionUpdate || '');

        if (kind === 'agent_thought_chunk') {
          const content = upd.content as Record<string, unknown> | undefined;
          const text = typeof content?.text === 'string' ? content.text : '';
          if (text) {
            ensureActiveTurnForWakeup();
            appendThinking(text);
            session.updatedAt = Date.now();
            this.emit({ type: 'session-updated', session });
          }
          return;
        }

        if (kind === 'agent_message_chunk') {
          const content = upd.content as Record<string, unknown> | undefined;
          const text = typeof content?.text === 'string' ? content.text : '';
          if (text) {
            ensureActiveTurnForWakeup();
            appendText(text);
            session.updatedAt = Date.now();
            this.emit({ type: 'session-updated', session });
          }
          return;
        }

        if (kind === 'tool_call' || kind === 'tool_call_update') {
          if (kind === 'tool_call') {
            ensureActiveTurnForWakeup();
          } else {
            cancelYieldTimer();
            armWakeQuiet();
          }
          const toolId = String(upd.toolCallId || crypto.randomUUID());
          const toolName = String(upd.name || upd.kind || 'Tool');
          const args = upd.args ?? upd.rawInput;
          const rawTitle = typeof upd.title === 'string' ? upd.title.trim() : '';
          const summary = rawTitle
            ? rawTitle.replace(/^File\s+\/?[A-Za-z]:.*[\\/]/, 'File ')
            : summarizeToolInput(toolName, args);

          const activeAssistantMsg = currentTurn.assistantMsg;
          activeAssistantMsg.tools = activeAssistantMsg.tools || [];
          let tool = activeAssistantMsg.tools.find((t) => t.id === toolId);
          if (!tool) {
            tool = {
              id: toolId,
              name: toolName,
              summary,
              inputPreview: args ? previewJson(args, 1200) : undefined,
              status: 'running',
              startedAt: Date.now(),
            };
            // Mirror ONLY real Antigravity subagent-spawning calls (`invoke_subagent`), never normal
            // shell/file commands whose arguments happen to mention the word "subagent"!
            const lowerToolName = toolName.toLowerCase();
            const isRealSubagentSpawn =
              lowerToolName === 'invoke_subagent' ||
              lowerToolName === 'agent' ||
              lowerToolName === 'task';
            if (isRealSubagentSpawn) {
              const argObj =
                args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
              const subRole = String(argObj.Role || argObj.role || argObj.TypeName || 'Subagent');
              const subPrompt = String(argObj.Prompt || argObj.prompt || '');
              const subTitle =
                subRole !== 'Subagent'
                  ? subRole
                  : rawTitle && rawTitle !== 'Run invoke_subagent'
                    ? rawTitle
                    : 'Subagent task';
              let childSess = this.store.findChildByOriginTool(session.id, toolId);
              if (!childSess) {
                childSess = this.store.createSession({
                  projectId: session.projectId,
                  parentId: session.id,
                  originToolUseId: toolId,
                  title: subTitle.slice(0, 56),
                  subagentRole: subRole,
                  provider: session.provider,
                  model: session.model,
                  effort: session.effort,
                  permissionMode: session.permissionMode,
                });
                childSess.status = 'running';
                childSess.stateDetail = 'Starting up…';
                if (subPrompt) {
                  childSess.messages.push({
                    id: crypto.randomUUID(),
                    role: 'user',
                    content: subPrompt,
                    timestamp: Date.now(),
                  });
                }
                childSess.messages.push({
                  id: crypto.randomUUID(),
                  role: 'assistant',
                  content: '',
                  thinking: '',
                  tools: [],
                  blocks: [],
                  timestamp: Date.now() + 1,
                  startedAt: Date.now() + 1,
                  provider: session.provider,
                  model: session.model,
                });
                this.emit({ type: 'session-created', session: childSess });

                // Start live-tailing the subagent's transcript.jsonl so the user can watch every step in real time
                const parentConvId = acpSessionId || session.cliSessionId;
                if (parentConvId) {
                  let tailerRef: AntigravitySubagentTailer | null = null;
                  const tailer = new AntigravitySubagentTailer(
                    parentConvId,
                    childSess,
                    entry.claimedSubagentConvIds,
                    {
                      onUpdate: (updatedChild) => {
                        this.store.scheduleSave();
                        this.emit({ type: 'session-updated', session: updatedChild });
                      },
                      onComplete: (completedChild, childConvId) => {
                        if (tailerRef) entry.activeSubagents.delete(tailerRef);
                        this.store.scheduleSave();
                        this.emit({ type: 'session-updated', session: completedChild });
                        this.emit({ type: 'run-finished', sessionId: completedChild.id });

                        // Only trigger fallback parent wakeup for a real discovered subagent if ACP
                        // didn't already wake up natively within 2.5s
                        if (childConvId) {
                          const completedAt = Date.now();
                          const lastChildAssistant = [...completedChild.messages]
                            .reverse()
                            .find((m) => m.role === 'assistant');
                          const fallbackNotice = createSubagentCompletionNotice({
                            lineage: {
                              parentSessionId: session.id,
                              childSessionId: completedChild.id,
                              childTitle: completedChild.title,
                              childRole: completedChild.subagentRole,
                              branch: completedChild.worktree?.branch,
                              worktreePath: completedChild.worktree?.path,
                              originToolUseId: completedChild.originToolUseId,
                              completionMessageId: lastChildAssistant?.id,
                              childProvider: completedChild.provider,
                              childModel: completedChild.model,
                            },
                            kind: completedChild.status === 'error' ? 'error' : 'finished',
                            rawResultText: lastChildAssistant?.content || '',
                            turnSignature: childConvId,
                          });
                          setTimeout(() => {
                            if (disposed || (entry.isTurnActive() && !entry.isAwaitingSubagents())) return;
                            if (this.persistentAcp.get(session.id) !== entry) return;
                            if (session.updatedAt > completedAt + 300) return;
                            if (deliveredFallbackKeys.has(fallbackNotice.key)) return;
                            deliveredFallbackKeys.add(fallbackNotice.key);
                            const followupMsg: ChatMessage = {
                              id: crypto.randomUUID(),
                              role: 'assistant',
                              content: '',
                              thinking: '',
                              tools: [],
                              blocks: [],
                              timestamp: Date.now(),
                              startedAt: Date.now(),
                              provider: session.provider,
                              model: session.model,
                            };
                            session.messages.push(followupMsg);
                            session.status = 'running';
                            session.updatedAt = Date.now();
                            this.store.scheduleSave();
                            this.emit({ type: 'session-updated', session });
                            const wakeupPrompt = `${fallbackNotice.promptText}\n\nYour subagent "${completedChild.title}" has finished and reported back. Review its report and summarize the results for the user.`;
                            entry.startTurn({
                              assistantMsg: followupMsg,
                              preTurnGit: null,
                              turnNo: currentTurn.turnNo,
                              promptWithAttachments: wakeupPrompt,
                              effectivePrompt: wakeupPrompt,
                              cleanedAttachments: [],
                            });
                          }, 2500);
                        }

                        scheduleIdleShutdownIfClear();
                      },
                    },
                    undefined,
                    // Matches the subagent's creation line by the spawning tool call where the log names it.
                    typeof upd.toolCallId === 'string' ? upd.toolCallId : undefined
                  );
                  tailerRef = tailer;
                  entry.activeSubagents.add(tailer);
                }
              }
              tool.childSessionId = childSess.id;
            }
            activeAssistantMsg.tools.push(tool);
            appendToolBlock(toolId);
          } else {
            if (summary && summary !== toolName) tool.summary = summary;
            if (args && !tool.inputPreview) {
              tool.inputPreview = previewJson(args, 1200);
            }
          }

          const st = String(upd.status || '').toLowerCase();
          if (st === 'completed' || st === 'done') {
            tool.status = 'done';
            tool.completedAt = Date.now();
          } else if (st === 'failed' || st === 'error' || st === 'cancelled') {
            tool.status = 'error';
            tool.completedAt = Date.now();
          }

          const rawOut = upd.rawOutput ?? upd.output ?? upd.content;
          if (rawOut !== undefined && rawOut !== null) {
            const outStr = typeof rawOut === 'string' ? rawOut : JSON.stringify(rawOut);
            if (outStr && outStr !== '[]' && outStr !== '{}') {
              tool.outputPreview = truncateDetached(outStr, 1500);
              trackBackgroundTaskFromOutput(tool, outStr);
            }
          }

          // Only mark a child session error if the invoke_subagent call itself failed;
          // otherwise let AntigravitySubagentTailer track its real async completion!
          if (tool.childSessionId && tool.status === 'error') {
            const cs = this.store.getSession(tool.childSessionId);
            if (cs && cs.status === 'running') {
              cs.status = 'error';
              cs.stateDetail = undefined;
              cs.updatedAt = Date.now();
              this.emit({ type: 'session-updated', session: cs });
              this.emit({ type: 'run-finished', sessionId: cs.id });
            }
          }

          session.updatedAt = Date.now();
          this.emit({ type: 'session-updated', session });
          return;
        }

        if (kind === 'usage_update') {
          if (typeof upd.used === 'number' && upd.used > 0) {
            session.lastContextTokens = upd.used;
          }
          if (typeof upd.size === 'number' && upd.size > 0) {
            session.contextWindowTokens = upd.size;
          }
          this.emit({ type: 'session-updated', session });
          this.antigravitySteerObserver?.onStepProgress(session.id);
          scheduleYieldIfAwaitingSubagents();
        }
      }
    };

    /** A newer turn (another process, a local chat) owns the session: this process must not touch it. */
    const acpSuperseded = () => this.turnSeq.get(session.id) !== currentTurn.turnNo;
    const runAcpMessage = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (acpSuperseded()) return;
      const parsed = parseJsonObject(trimmed);
      if (!parsed) return; // ignore non-JSON log lines
      try {
        handleAcpMessage(parsed);
      } catch (err) {
        console.error(`[cliRunner] handling an ACP message failed (session ${session.id}):`, err);
      }
    };
    const acpLines = createLineSplitter(runAcpMessage, {
      onOverflow: () =>
        console.warn(`[cliRunner] skipped an ACP line over ${MAX_STDOUT_LINE_CHARS} characters (session ${session.id})`),
    });
    decodeChildOutput(child);
    child.stdout.on('data', (chunk: string) => {
      acpLines.push(chunk);
    });

    child.stderr.on('data', (chunk: string) => {
      stderrText = appendCapped(stderrText, chunk);
    });

    child.on('error', (err) => {
      releaseSessionGrant();
      if (this.persistentAcp.get(session.id) === entry) {
        this.persistentAcp.delete(session.id);
      }
      if (this.activeProcesses.get(session.id) === child) {
        this.activeProcesses.delete(session.id);
      }
      finishTurn(true, `Failed to launch ${binaryPath}: ${err.message}`, true);
    });

    child.on('close', (code) => {
      releaseSessionGrant();
      // Disposed before it closed = the app ended it (Stop, quit, idle shutdown): a clean stop, not an error.
      const endedByApp = disposed;
      if (this.persistentAcp.get(session.id) === entry) {
        this.persistentAcp.delete(session.id);
      }
      if (this.activeProcesses.get(session.id) === child) {
        this.activeProcesses.delete(session.id);
      }
      // The timers belong to this process: an idle-kill firing later would dispose (and wipe the
      // background tasks of) whatever runs in the session by then.
      if (entry.idleKillTimer) {
        clearTimeout(entry.idleKillTimer);
        entry.idleKillTimer = null;
      }
      if (wakeQuietTimer) {
        clearTimeout(wakeQuietTimer);
        wakeQuietTimer = null;
      }
      cancelYieldTimer();
      if (acpSuperseded()) {
        // Replaced by a newer turn: finalise only this process's own message.
        disposed = true;
        stopBgTaskPoller();
        acpLines.takeRest();
        for (const tailer of Array.from(entry.activeSubagents)) tailer.stop();
        entry.activeSubagents.clear();
        const own = currentTurn.assistantMsg;
        currentTurn.finished = true;
        for (const t of own.tools || []) {
          if (t.status === 'running') {
            t.status = 'error';
            t.completedAt = Date.now();
          }
        }
        if (!own.completedAt) {
          own.completedAt = Date.now();
          own.durationMs = Math.max(0, own.completedAt - (own.startedAt || own.timestamp));
        }
        this.store.scheduleSave();
        this.emit({ type: 'session-updated', session });
        return;
      }
      runAcpMessage(acpLines.takeRest());
      // Clean up any active subagent tailers & background tasks if ACP process exited unexpectedly
      stopBgTaskPoller();
      if (session.activeBackgroundTasks?.length) {
        session.activeBackgroundTasks = undefined;
      }
      for (const tailer of Array.from(entry.activeSubagents)) {
        tailer.stop();
        const cs = this.store.getSession(tailer.getChildSessionId());
        if (cs && cs.status === 'running') {
          cs.status = 'idle';
          cs.stateDetail = undefined;
          cs.updatedAt = Date.now();
          this.emit({ type: 'session-updated', session: cs });
        }
      }
      entry.activeSubagents.clear();
      if (!currentTurn.finished) {
        const errDetail = stderrText.trim();
        if (endedByApp) finishTurn(false, undefined, true);
        else
          finishTurn(
            code !== 0 && !currentTurn.assistantMsg.content.trim(),
            errDetail || (code !== 0 ? `Antigravity ACP exited with code ${code}` : undefined),
            true
          );
      }
      disposed = true;
    });

    // Kick off ACP handshake
    initReqId = sendRpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'chudcode', version: '1.0.0' },
    });
    void acpSessionId;
    return { ok: true };
  }

  /** Claude Code's stdio MCP servers shared with GPT sessions (same toggles as Gemini), plus the browser bridge. */
  private codexMcpServers(cwd: string): {
    servers: Record<string, CodexMcpServer>;
    onDemandSpecs: OnDemandServerSpec[];
  } {
    const out: Record<string, CodexMcpServer> = {};
    const onDemandSpecs: OnDemandServerSpec[] = [];
    const settings = this.store.getSettings();
    const canProxy = Boolean(this.onDemandMcp.url);
    // Chud Code's session tools. The token that binds them to this session is per app-server process
    // and forwarded from its environment by name (sessionToolBridge.ts, runCodex's processGrant).
    for (const [name, s] of Object.entries(this.sessionToolBridge?.serversFor(process.execPath) || {})) {
      out[name] = { command: s.command, args: s.args, env: s.env, envVars: s.env_vars, chudSessionTools: true };
    }
    if (this.browserBridge && this.browserBridge.getBaseUrl()) {
      const browserSpec = this.browserOnDemandSpec(cwd, 'codex');
      const shim =
        canProxy && browserSpec && shouldUseOnDemandMcp('chud-browser', settings)
          ? this.onDemandMcp.shimEntryFor(process.execPath, browserSpec)
          : null;
      if (shim && browserSpec) {
        onDemandSpecs.push(browserSpec);
        out['chud-browser'] = { command: shim.command, args: shim.args, env: shim.env, envVars: shim.envVars };
      } else {
        out['chud-browser'] = {
          command: process.execPath,
          args: [this.browserBridge.getMcpScriptPath()],
          env: {
            ELECTRON_RUN_AS_NODE: '1',
            CHUD_BROWSER_URL: this.browserBridge.getBaseUrl(),
          },
          // The token is in the app-server's environment (buildChildEnv): forwarded by name, so it
          // never lands in thread config on disk.
          envVars: ['CHUD_BROWSER_TOKEN'],
        };
      }
    }
    for (const s of geminiMcpServersFor(cwd, settings.geminiMcpShare)) {
      // Codex keys servers by name in its config table: keep names it accepts.
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(s.name) || out[s.name]) continue;
      const envObj = Object.fromEntries(s.env.map((e) => [e.name, e.value]));
      const spec: OnDemandServerSpec = {
        name: s.name,
        command: s.command,
        args: s.args,
        env: envObj,
        cwd,
        scopeKey: 'codex',
      };
      const shim =
        canProxy && shouldUseOnDemandMcp(s.name, settings)
          ? this.onDemandMcp.shimEntryFor(process.execPath, spec)
          : null;
      if (shim) {
        onDemandSpecs.push(spec);
        out[s.name] = { command: shim.command, args: shim.args, env: shim.env, envVars: shim.envVars };
      } else {
        out[s.name] = { command: s.command, args: s.args, env: envObj };
      }
    }
    return { servers: out, onDemandSpecs };
  }

  private recordTurnUsage(session: Session, msg: ChatMessage, usage: TokenUsage): void {
    if (usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens <= 0) return;
    const costUsd = estimateCostUsd(usage, session.model, session.provider, this.store.getSettings().pricing);
    msg.usage = usage;
    msg.costUsd = costUsd;
    session.totalUsage.inputTokens += usage.inputTokens;
    session.totalUsage.outputTokens += usage.outputTokens;
    session.totalUsage.cacheReadTokens += usage.cacheReadTokens;
    session.totalUsage.cacheWriteTokens += usage.cacheWriteTokens;
    session.totalCostUsd = Number((session.totalCostUsd + costUsd).toFixed(6));
    const entry = {
      id: `live:${session.id}:${msg.id}:${Date.now()}`,
      timestamp: Date.now(),
      provider: session.provider,
      model: session.model,
      projectId: session.projectId,
      sessionId: session.id,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      costUsd,
      source: 'live' as const,
    };
    this.store.addLedgerEntry(entry);
    this.emit({ type: 'ledger-added', entry });
  }

  private codexHost(): CodexHost {
    return {
      getSession: (id) => this.store.getSession(id),
      scheduleSave: () => this.store.scheduleSave(),
      emit: (event) => this.emit(event),
      isTurnCurrent: (sid, turnNo) => this.turnSeq.get(sid) === turnNo,
      setActiveProcess: (sid, child, onlyIf) => {
        if (child) this.activeProcesses.set(sid, child);
        else if (!onlyIf || this.activeProcesses.get(sid) === onlyIf) this.activeProcesses.delete(sid);
      },
      requestConfirmation: (meta, resolve) => {
        this.pendingConfirmations.set(meta.id, { sessionId: meta.sessionId, meta, resolve });
        this.emit({ type: 'confirmation-requested', sessionId: meta.sessionId, confirmation: meta });
      },
      dismissConfirmation: (requestId) => {
        const entry = this.pendingConfirmations.get(requestId);
        if (!entry) return;
        this.pendingConfirmations.delete(requestId);
        this.emit({ type: 'confirmation-resolved', sessionId: entry.sessionId, confirmationRequestId: requestId });
      },
      clearConfirmations: (sid) => this.clearPendingConfirmationsForSession(sid),
      recordUsage: (session, msg, usage) => this.recordTurnUsage(session, msg, usage),
      turnEnded: (session, msg, info) => {
        if (info.isError && info.errorText) {
          const rl = detectRateLimit(info.errorText);
          if (info.usageLimit || rl.limited) {
            // isError is never set for a turn the user stopped or the app ended, so this is a real hit:
            // the limit stopped a running turn, and auto-resume may continue it after the reset.
            const text = rl.limited ? rl.message : info.errorText;
            this.markProviderRateLimited(session, text, { text: info.errorText, midTurn: true });
          }
        }
        if (session.status === 'running') session.status = info.isError ? 'error' : 'idle';
        if (!msg.completedAt) {
          msg.completedAt = Date.now();
          msg.durationMs = Math.max(0, msg.completedAt - (msg.startedAt || msg.timestamp));
        }
        session.updatedAt = Date.now();
        this.store.scheduleSave();
        this.emit({ type: 'session-updated', session });
        // Git's view of the turn first (as for the other providers); Codex's own turn diff when the
        // folder isn't a git repo or git saw nothing.
        const codexDiff = info.codexDiff;
        void this.attachTurnDiffIfChanged(info.cwd, info.preTurnGit as PreTurnGit, session, msg).then(() => {
          if (msg.turnDiff || !codexDiff || codexDiff.files.length === 0) return;
          msg.turnDiff = codexDiff;
          this.store.scheduleSave();
          this.emit({ type: 'session-updated', session });
        });
        this.emit({ type: 'run-finished', sessionId: session.id });
        // Plan usage moved: read Codex's own numbers a moment later.
        const svc = this.codexService;
        if (svc) setTimeout(() => void svc.refreshRateLimits(15_000).catch(() => {}), 3_000).unref?.();
      },
      modelInfo: (model) => this.codexService?.getModelInfo(model),
      onRateLimitsUpdated: (params) => this.codexService?.applyRateLimitUpdate(params),
      killTree: (child) => killProcessTree(child),
    };
  }

  private runCodex(opts: {
    launch: CliLaunch;
    session: Session;
    assistantMsg: ChatMessage;
    workingCwd: string;
    preTurnGit: PreTurnGit;
    turnNo: number;
    effectivePrompt: string;
    cleanedAttachments: { path: string; name: string; size?: number; isImage?: boolean }[];
    childEnv: NodeJS.ProcessEnv;
  }): { ok: boolean; error?: string } {
    const { session, workingCwd } = opts;
    const { servers: mcpServers, onDemandSpecs } = this.codexMcpServers(workingCwd);
    const projectPath = this.store.getProject(session.projectId)?.path;
    const sessionTools = Object.values(mcpServers).some((s) => s.chudSessionTools);
    const mcpKey = codexMcpKey(mcpServers);
    let entry = this.persistentCodex.get(session.id);
    if (entry && (!entry.alive || entry.cwd !== workingCwd || entry.mcpKey !== mcpKey || entry.isTurnActive())) {
      this.persistentCodex.delete(session.id);
      entry.dispose();
      entry = undefined;
    }
    if (!entry) {
      entry = new CodexSession(
        {
          sessionId: session.id,
          launch: opts.launch,
          env: opts.childEnv,
          cwd: workingCwd,
          mcpServers,
          mcpKey,
          // Re-read for every new process: edits to CLAUDE.md or skills apply without an app restart.
          context: () => readCodexThreadContext({ home: os.homedir(), cwd: workingCwd, projectPath, sessionTools, role: this.codexRole(session.id), heavyNames: this.heavyJobs ? (this.store.getSettings().heavyCommandNames ?? []) : undefined }),
          // A new session-tools token and on-demand MCP token for every app-server spawn, revoked on exit.
          // The same for what it starts through `chud-heavy`.
          processGrant: () => {
            const tools = sessionTools ? this.sessionToolGrant(session.id) : null;
            const onDemand = onDemandSpecs.length > 0 ? this.onDemandMcpGrant(session.id, onDemandSpecs) : null;
            const heavy = this.heavyJobs?.newOwner(session.id);
            return {
              env: { ...tools?.env, ...onDemand?.env, ...heavy?.env },
              entered: heavy?.entered,
              release: () => {
                tools?.release();
                onDemand?.release();
                heavy?.release();
              },
            };
          },
        },
        this.codexHost()
      );
      this.persistentCodex.set(session.id, entry);
    }
    // A thread opened fresh for a chat that already has messages gets them as context.
    const hasHistory = opts.effectivePrompt.includes('[Continuing existing conversation');
    const prior = session.messages.slice(0, -2);
    const withHistory = (t: string) => (hasHistory || prior.length === 0 ? t : `${buildPriorHistoryPrefix(prior)}${t}`);
    const typed = String(session.messages[session.messages.length - 2]?.content || '').trim();
    const compact = /^\/compact(\s|$)/i.test(typed);
    // `/name rest`: the runner sends it as the skill "name" (when one is loaded) plus "rest".
    const cmd = compact ? null : parseSkillCommand(typed);
    const at = cmd ? opts.effectivePrompt.lastIndexOf(typed) : -1;
    const skillText = cmd && at >= 0 ? `${opts.effectivePrompt.slice(0, at)}${cmd.rest || `/${cmd.name}`}` : null;
    entry.startTurn({
      assistantMsg: opts.assistantMsg,
      preTurnGit: opts.preTurnGit,
      turnNo: opts.turnNo,
      text: opts.effectivePrompt,
      textWithHistory: withHistory(opts.effectivePrompt),
      imagePaths: opts.cleanedAttachments.filter((a) => a.isImage).map((a) => a.path),
      compact,
      skillCommand: cmd && skillText !== null ? { name: cmd.name, text: skillText, textWithHistory: withHistory(skillText) } : undefined,
    });
    return { ok: true };
  }

  /** One app-server process's session-tools token: in its env only, revoked when it ends. */
  private sessionToolGrant(sessionId: string): { env: Record<string, string>; release: () => void } {
    const bridge = this.sessionToolBridge;
    if (!bridge) return { env: {}, release: () => {} };
    const token = bridge.issue(sessionId);
    return { env: { [SESSION_TOOL_TOKEN_ENV]: token }, release: () => bridge.revokeToken(token) };
  }

  /** One CLI process's on-demand MCP gateway token: in its env only, revoked (and children killed) on exit. */
  private onDemandMcpGrant(
    sessionId: string,
    specs: OnDemandServerSpec[]
  ): { token: string; env: Record<string, string>; release: () => void } {
    const token = this.onDemandMcp.issue(sessionId, specs);
    let released = false;
    return {
      token,
      env: { [ON_DEMAND_MCP_TOKEN_ENV]: token },
      release: () => {
        if (released) return;
        released = true;
        this.onDemandMcp.revokeToken(token);
      },
    };
  }

  /** On-demand spec for Chud Code's built-in `chud-browser` stdio MCP server. */
  private browserOnDemandSpec(cwd: string, scopeKey: string): OnDemandServerSpec | null {
    if (!this.browserBridge || !this.browserBridge.getBaseUrl()) return null;
    return {
      name: 'chud-browser',
      command: process.execPath,
      args: [this.browserBridge.getMcpScriptPath()],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        CHUD_BROWSER_URL: this.browserBridge.getBaseUrl(),
        CHUD_BROWSER_TOKEN: this.browserBridge.getToken(),
      },
      cwd,
      scopeKey,
    };
  }

  /**
   * A session that was archived or switched provider (or is gone): revoke its session-tools tokens
   * and close any idle Codex / Antigravity process that no longer matches. Call after a session's
   * config or triage changes.
   */
  releaseCodexIfOff(sessionId: string, providerChanged = false): void {
    const s = this.store.getSession(sessionId);
    const usesBridge = !!s && !s.archived && (s.provider === 'codex' || s.provider === 'antigravity');
    if (!usesBridge || providerChanged) {
      this.sessionToolBridge?.revoke(sessionId);
    }
    if (!s || s.archived || providerChanged) {
      this.onDemandMcp.revoke(sessionId);
    }
    if (!s || s.archived || s.provider !== 'codex') {
      const codex = this.persistentCodex.get(sessionId);
      if (codex && !codex.isTurnActive()) {
        this.persistentCodex.delete(sessionId);
        codex.dispose();
      }
    }
    if (!s || s.archived || s.provider !== 'antigravity') {
      const acp = this.persistentAcp.get(sessionId);
      if (acp && !acp.isTurnActive() && acp.activeSubagents.size === 0 && !(s?.activeBackgroundTasks?.length)) {
        this.persistentAcp.delete(sessionId);
        acp.dispose();
      }
    }
  }

  /** Main session or sub-session, for a GPT thread's preamble (sub-session: started by a session and not detached). */
  private codexRole(sessionId: string): CodexSessionRole | undefined {
    const s = this.store.getSession(sessionId);
    if (!s) return undefined;
    const parent = s.parentId && !s.detached && !s.originToolUseId ? this.store.getSession(s.parentId) : undefined;
    return parent ? { sessionId: s.id, parentId: parent.id, parentTitle: parent.title } : { sessionId: s.id };
  }

  private markProviderRateLimited(
    session: Session,
    message: string,
    hit: { text: string; midTurn: boolean } = { text: message, midTurn: false }
  ): void {
    session.status = 'rate_limited';
    const settings = this.store.getSettings();
    const claudeAccountId = session.provider === 'claude' ? session.claudeAccountId : undefined;
    const budget = settings.budgets[session.provider];
    // The provider-wide warning is about this PC's login; an added account's limit is not.
    if (budget && !claudeAccountId) {
      budget.rateLimitMessage = message;
      // When the warning stops applying (null = unknown; cleared by the next successful turn).
      budget.rateLimitUntil = parseResetTime(message, Date.now()) ?? undefined;
      this.store.updateSettings({ budgets: settings.budgets });
    }
    this.emit({
      type: 'provider-rate-limited',
      provider: session.provider,
      sessionId: session.id,
      ...(claudeAccountId ? { claudeAccountId } : {}),
      rateLimitMessage: message,
    });
    // Not awaited: auto-resume reads usage first, and a handoff arriving meanwhile cancels it.
    void Promise.resolve(
      this.autoResumeHooks?.onRateLimited({
        ...hit,
        sessionId: session.id,
        origin: this.getTurnOrigin(session.id),
      })
    ).catch((err) => console.error('[autoResume] could not schedule:', err));
  }

  /**
   * One --mcp-config file for Claude sessions: the browser MCP (stdio, or lazy on-demand shim when
   * enabled — token stays in process env, never written to disk) plus the in-process session servers
   * (type "sdk"), whose traffic arrives as `mcp_message` control requests.
   */
  private getClaudeMcpConfigPath(useOnDemandBrowser = false): string | null {
    const browserPath = this.browserBridge?.getMcpConfigPath() || null;
    const sdkNames = (this.sdkMcpHost?.serverNames() || []).filter((n) => SDK_MCP_SERVER_NAME_RE.test(n));
    const onDemandBrowser =
      useOnDemandBrowser && this.onDemandMcp.url
        ? (() => {
            const spec = this.browserOnDemandSpec('', 'claude');
            const shim = spec ? this.onDemandMcp.shimEntryFor(process.execPath, spec) : null;
            return shim ? { command: shim.command, args: shim.args, env: shim.env } : null;
          })()
        : null;
    if (sdkNames.length === 0 && !onDemandBrowser) return browserPath;
    let servers: Record<string, unknown> = {};
    if (onDemandBrowser) {
      servers['chud-browser'] = onDemandBrowser;
    } else if (browserPath) {
      try {
        const parsed = JSON.parse(fs.readFileSync(browserPath, 'utf8')) as { mcpServers?: Record<string, unknown> };
        if (parsed.mcpServers && typeof parsed.mcpServers === 'object') servers = { ...parsed.mcpServers };
      } catch {
        // browser MCP unavailable: still register the session servers
      }
    }
    for (const name of sdkNames) servers[name] = { type: 'sdk', name };
    const body = JSON.stringify({ mcpServers: servers }, null, 2);
    const mode: 'ondemand' | 'direct' = onDemandBrowser ? 'ondemand' : 'direct';
    const cached = this.claudeMcpConfig.get(mode);
    if (cached && cached.key === body && fs.existsSync(cached.path)) {
      return cached.path;
    }
    const outPath = path.join(
      this.store.getDataDir(),
      mode === 'ondemand' ? 'claude-mcp-ondemand.json' : 'claude-mcp.json'
    );
    const tmpPath = `${outPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, outPath);
      this.claudeMcpConfig.set(mode, { key: body, path: outPath });
      return outPath;
    } catch {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      return browserPath;
    }
  }

  /** Answer an SDK hook callback (control_request subtype hook_callback); `{}` lets the tool run as usual. */
  private async answerHookCallback(
    sessionId: string,
    child: ChildProcessWithoutNullStreams,
    requestId: string,
    reqObj: Record<string, unknown>
  ): Promise<void> {
    const callbackId = typeof reqObj.callback_id === 'string' ? reqObj.callback_id : '';
    const input =
      reqObj.input && typeof reqObj.input === 'object' && !Array.isArray(reqObj.input)
        ? (reqObj.input as Record<string, unknown>)
        : {};
    let output: Record<string, unknown> = {};
    if (this.sdkMcpHost?.handleHookCallback) {
      try {
        output = (await this.sdkMcpHost.handleHookCallback(sessionId, callbackId, input)) || {};
      } catch {
        output = {};
      }
    }
    if (child.exitCode !== null || !child.stdin.writable) return;
    try {
      child.stdin.write(
        JSON.stringify({
          type: 'control_response',
          response: { subtype: 'success', request_id: requestId, response: output },
        }) + '\n',
        'utf8'
      );
    } catch {
      // ignore broken pipe
    }
  }

  /** Answer one SDK MCP JSON-RPC message from a Claude process (control_request subtype mcp_message). */
  private async answerSdkMcpRequest(
    sessionId: string,
    child: ChildProcessWithoutNullStreams,
    requestId: string,
    reqObj: Record<string, unknown>
  ): Promise<void> {
    const serverName = typeof reqObj.server_name === 'string' ? reqObj.server_name : '';
    const message =
      reqObj.message && typeof reqObj.message === 'object' && !Array.isArray(reqObj.message)
        ? (reqObj.message as Record<string, unknown>)
        : null;
    const id = message && (typeof message.id === 'number' || typeof message.id === 'string') ? message.id : null;
    let mcpResponse: Record<string, unknown>;
    if (!message) {
      mcpResponse = { jsonrpc: '2.0', id: 0, error: { code: -32600, message: 'Invalid request' } };
    } else if (id === null) {
      // Notification (e.g. notifications/initialized): acknowledge, nothing to return.
      if (this.sdkMcpHost) {
        await this.sdkMcpHost.handleMcpMessage(sessionId, serverName, message).catch(() => null);
      }
      mcpResponse = { jsonrpc: '2.0', result: {}, id: 0 };
    } else if (!this.sdkMcpHost || !this.sdkMcpHost.serverNames().includes(serverName)) {
      mcpResponse = { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown MCP server "${serverName.slice(0, 64)}"` } };
    } else {
      try {
        mcpResponse =
          (await this.sdkMcpHost.handleMcpMessage(sessionId, serverName, message)) || {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: 'Method not found' },
          };
      } catch (err) {
        mcpResponse = {
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    if (child.exitCode !== null || !child.stdin.writable) return;
    try {
      child.stdin.write(
        JSON.stringify({
          type: 'control_response',
          response: { subtype: 'success', request_id: requestId, response: { mcp_response: mcpResponse } },
        }) + '\n',
        'utf8'
      );
    } catch {
      // ignore broken pipe
    }
  }

  private buildCliArgs(
    session: Session,
    prompt: string,
    ollamaBaseOverride?: string,
    attachmentDirs: string[] = [],
    useOnDemandBrowser = false
  ): string[] {
    // Values persisted in the session (or imported from transcripts) are re-validated so they can
    // never be parsed as extra flags by the CLI.
    const model = safeCliValue(session.model);
    const effort = safeCliValue(session.effort, 32);
    const resumeId = safeSessionId(session.cliSessionId);
    if (session.provider === 'claude') {
      const args = [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--forward-subagent-text',
        '--permission-prompt-tool',
        'stdio',
        '--permission-prompts',
        'host',
      ];
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      args.push(
        '--append-system-prompt',
        CHUD_CLAUDE_SYSTEM_PROMPT
      );
      const forkId = safeSessionId(session.forkFromCliSessionId);
      if (resumeId) args.push('--resume', resumeId);
      else if (forkId) args.push('--resume', forkId, '--fork-session');
      for (const dir of attachmentDirs) {
        args.push('--add-dir', dir);
      }
      const mcpCfg = this.getClaudeMcpConfigPath(useOnDemandBrowser);
      if (mcpCfg) {
        args.push('--mcp-config', mcpCfg);
      }
      if (session.permissionMode === 'plan') {
        args.push('--permission-mode', 'plan');
      } else if (session.permissionMode === 'acceptEdits') {
        args.push('--permission-mode', 'acceptEdits');
      } else if (session.permissionMode === 'manual') {
        args.push('--permission-mode', 'manual');
      } else {
        args.push('--permission-mode', 'auto');
      }
      return args;
    }

    if (session.provider === 'antigravity') {
      // Antigravity only runs through `agy acp` (runAntigravityAcp). Headless `agy -p` from a
      // third-party app is against Google's Antigravity terms, so it is never built here.
      throw new Error('Antigravity sessions run through agy acp only.');
    }

    if (session.provider === 'ollama') {
      const base = (
        ollamaBaseOverride ||
        this.store.getSettings().ollamaBaseUrl ||
        'http://127.0.0.1:11434'
      ).replace(/\/+$/, '');
      const apiKey = ollamaBaseOverride ? this.ollamaProxy.getAuthToken() : 'ollama';
      const args = [
        '-o',
        'stream-json',
        '--include-partial-messages',
        '--openai-base-url',
        `${base}/v1`,
        '--openai-api-key',
        apiKey,
        '--chat-recording',
      ];
      if (model) args.push('-m', model);
      if (resumeId) args.push('-r', resumeId);
      for (const dir of attachmentDirs) {
        args.push('--include-directories', dir);
      }
      if (session.permissionMode === 'plan') {
        args.push('--approval-mode', 'plan');
      } else if (session.permissionMode === 'acceptEdits') {
        args.push('--approval-mode', 'auto-edit');
      } else if (session.permissionMode === 'manual') {
        // Was 'yolo' before: "manual" must never auto-approve every tool call.
        args.push('--approval-mode', 'default');
      } else {
        args.push('--approval-mode', 'yolo');
      }
      // Prompt is piped cleanly via stdin so newlines, dashes, and long prompts never break CLI parsing
      return args;
    }

    // Gemini CLI
    const args = ['-p', promptArg(prompt), '--output-format', 'stream-json'];
    if (model) args.push('-m', model);
    return args;
  }
}
