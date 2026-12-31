/**
 * On-demand MCP command servers for Chud Code.
 *
 * Adapted from MIT-licensed T3 Code PRs #59040 and #64123 for Chud Code's loopback MCP architecture.
 *
 * Problem: Starting every configured stdio MCP command server eagerly with every Claude / Gemini
 * (Antigravity) / GPT (Codex) session spawns heavy child processes (`npx`, Playwright, Blender,
 * browser bridge, etc.) even when the agent never invokes any of their tools.
 *
 * Solution:
 * - Chud Code runs a loopback-only HTTP gateway (`127.0.0.1:0`) guarded by Host validation,
 *   Origin rejection, and per-process random Bearer tokens (stored only as SHA-256 hashes in memory,
 *   never written to disk config).
 * - Each eligible stdio command server is exposed to the agent via a tiny zero-dependency Node
 *   stdio shim (`ON_DEMAND_SHIM_SCRIPT`, matching `sessionToolBridge.ts`).
 * - Tool discovery (`initialize`, `tools/list`, `resources/list`, `resources/templates/list`,
 *   `prompts/list`) is cached per server definition fingerprint (command + args + lasting env + cwd
 *   + scope) with a 15-minute refresh window and 4-hour expiry. Subsequent sessions see the full
 *   tool catalog immediately with ZERO downstream command processes spawned.
 * - On the first actual invocation (`tools/call`, `resources/read`, `prompts/get`, or cache miss),
 *   the gateway lazily spawns the real downstream stdio MCP server in the session's `cwd` with its
 *   exact environment, performs `initialize` + `notifications/initialized`, refreshes stale catalogs
 *   when due, and forwards the call.
 * - Unexpected downstream exits clear the handle so the next call transparently re-spawns.
 * - Session close, archive, provider switch, or app shutdown deterministically kills all spawned
 *   downstream process trees (Windows-safe via `taskkill /T /F`).
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import type { AcpStdioServer } from './claudeMcpServers';

export const ON_DEMAND_MCP_TOKEN_ENV = 'CHUD_ONDEMAND_MCP_TOKEN';
export const ON_DEMAND_MCP_URL_ENV = 'CHUD_ONDEMAND_MCP_URL';
export const ON_DEMAND_MCP_SERVER_ENV = 'CHUD_ONDEMAND_MCP_SERVER';
export const ON_DEMAND_MCP_FINGERPRINT_ENV = 'CHUD_ONDEMAND_MCP_FINGERPRINT';

/** Discovery cache refresh interval (15 minutes, matching MCP_DISCOVERY_CACHE_TTL_S). */
export const CATALOG_REFRESH_MS = 15 * 60_000;
/** Discovery cache expiry (4 hours, matching MCP_DISCOVERY_CACHE_MAX_STALE_S). */
export const CATALOG_MAX_AGE_MS = 4 * 60 * 60_000;
/** Default startup/handshake timeout for lazily spawned downstream MCP servers. */
export const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_STDOUT_BUFFER = 32 * 1024 * 1024;
const SESSION_TOOL_RESERVED = new Set(['ccd_session', 'ccd_session_mgmt']);

const DISCOVERY_LIST_METHODS = new Set([
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'prompts/list',
]);

/** Env vars that change per session/restart and must not fragment catalog keys. */
const VOLATILE_ENV_RE =
  /^(?:PWD|OLDPWD|SHLVL|_|JOURNAL_STREAM|INVOCATION_ID|SYSTEMD_EXEC_PID|CHUD_SESSION_ID|CHUD_HEAVY_OWNER|CHUD_BROWSER_URL|CHUD_BROWSER_TOKEN|CHUD_BROWSER_CLI|CHUD_SESSION_MCP_TOKEN|CHUD_ONDEMAND_MCP_TOKEN|CHUD_ONDEMAND_MCP_URL|CHUD_ONDEMAND_MCP_SERVER|CHUD_ONDEMAND_MCP_FINGERPRINT|CLAUDE_PROJECT_DIR|CLAUDE_CODE_(?:SESSION_ID|TASK_LIST_ID|PROMPT_CACHE_TTL|RESUME_REASON|RESUME_INTERRUPTED_TURN)|MCP_CONNECTION_NONBLOCKING|T3CODE_THREAD_ID)$/i;

const CREDENTIAL_NAME_RE =
  /(?:TOKEN|KEY|PASSWORD|PASSWD|SECRET|AUTH|AUTHORIZATION|AUTH_CONFIG|COOKIE|BEARER|CRED|DATABASE_URL|CONNECTION_STRING|DSN)$/i;
const CREDENTIAL_URL_RE = /^[a-z][\w+.-]*:\/\/[^/]*@/i;
const TRIVIAL_ENV_VALUE_RE = /^(?:0|1|true|false|yes|no|on|off|trace|debug|info|warn|error)$/i;

export interface OnDemandServerSpec {
  /** Logical MCP server name (e.g. `blender`, `chud-browser`). */
  name: string;
  command: string;
  args: string[];
  /** Server-specific environment variables merged over `baseEnv` (or `process.env`) when spawned. */
  env: Record<string, string>;
  /** Working directory for the lazily spawned downstream server. */
  cwd: string;
  /** Optional provider/project scope included in the catalog fingerprint. */
  scopeKey?: string;
  /** Optional base environment (defaults to `process.env`). */
  baseEnv?: NodeJS.ProcessEnv;
  /** Optional startup/handshake timeout in ms (defaults to `MCP_TIMEOUT` env or 30 s). */
  startupTimeoutMs?: number;
}

export interface McpServerCatalog {
  version: 1;
  updatedAt: number;
  initializeResult: Record<string, unknown>;
  lists: Record<string, Record<string, unknown>>;
  unsupportedMethods?: string[];
}

export interface OnDemandStdioEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Environment variable names forwarded by the host CLI (the Bearer token stays out of disk config). */
  envVars: string[];
}

export interface OnDemandMcpSettingsLike {
  onDemandMcpServers?: boolean;
  mcpEagerServers?: Record<string, boolean>;
}

export type SpawnChildFn = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: boolean;
    windowsHide: boolean;
    stdio: ['pipe', 'pipe', 'pipe'];
  }
) => ChildProcess;

export type KillTreeFn = (child: { pid?: number; exitCode: number | null; kill: () => boolean }) => void;

export interface OnDemandMcpGatewayOptions {
  /** Optional directory for persisting discovered MCP catalogs across restarts. */
  cacheDir?: string;
  /** Checked on every request: may this session use MCP tools right now? */
  allowed?: (sessionId: string) => boolean;
  /** Catalog refresh threshold in ms (default 15 minutes). */
  refreshMs?: number;
  /** Catalog expiry age in ms (default 4 hours). */
  maxAgeMs?: number;
  /** Default startup/handshake timeout in ms (default 30 seconds). */
  startupTimeoutMs?: number;
  /** Clock function (injectable for tests). */
  now?: () => number;
  /** Custom spawn function (injectable for tests). */
  spawnFn?: SpawnChildFn;
  /** Custom Windows-safe process tree killer (injectable for tests / cliRunner's killProcessTree). */
  killTree?: KillTreeFn;
}

const sha256 = (text: string): string => crypto.createHash('sha256').update(text).digest('hex');

const normDir = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/**
 * Whether `serverName` should be proxied lazily via the on-demand MCP gateway.
 * - `ccd_session` / `ccd_session_mgmt` are NEVER proxied (they use in-process SDK / SessionToolBridge).
 * - Global toggle `onDemandMcpServers === false` disables lazy proxying for all servers.
 * - Per-server opt-out `mcpEagerServers[serverName] === true` starts that server eagerly every session.
 */
export function shouldUseOnDemandMcp(serverName: string, settings?: OnDemandMcpSettingsLike): boolean {
  if (!serverName || SESSION_TOOL_RESERVED.has(serverName)) return false;
  if (settings?.onDemandMcpServers === false) return false;
  if (settings?.mcpEagerServers?.[serverName] === true) return false;
  return true;
}

/** Deterministic SHA-256 fingerprint of a command server definition for catalog caching & key tracking. */
export function catalogFingerprint(spec: OnDemandServerSpec): string {
  const lastingEnv = Object.keys(spec.env || {})
    .filter((k) => !VOLATILE_ENV_RE.test(k) && spec.env[k] !== undefined)
    .sort()
    .map((k) => [k, spec.env[k]]);
  return sha256(
    JSON.stringify([
      spec.scopeKey || '',
      normDir(spec.cwd || ''),
      spec.name,
      spec.command,
      spec.args || [],
      lastingEnv,
    ])
  );
}

/**
 * Inline Node stdio MCP shim (zero dependencies, Node 20/22 compatible).
 * Supports both newline-delimited JSON and Content-Length framing, forwarding every message to
 * the Chud Code loopback gateway with its per-process Bearer token. No HTTP timeout on calls so
 * long-running tools or user approval prompts never fail prematurely.
 */
export const ON_DEMAND_SHIM_SCRIPT = `
const http = require('http');
const url = new URL(process.env.CHUD_ONDEMAND_MCP_URL || 'http://127.0.0.1:1');
const token = process.env.CHUD_ONDEMAND_MCP_TOKEN || '';
const server = process.env.CHUD_ONDEMAND_MCP_SERVER || '';
let useContentLength = false;
function out(m) {
  const json = JSON.stringify(m);
  if (useContentLength) {
    process.stdout.write('Content-Length: ' + Buffer.byteLength(json, 'utf8') + '\\r\\n\\r\\n' + json);
  } else {
    process.stdout.write(json + '\\n');
  }
}
function fail(id, text) {
  if (id !== undefined && id !== null) {
    out({ jsonrpc: '2.0', id, error: { code: -32000, message: text } });
  }
}
function handle(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  if (!msg || typeof msg !== 'object') return;
  const body = JSON.stringify({ server, message: msg });
  const req = http.request({
    hostname: url.hostname,
    port: url.port,
    path: '/mcp',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      Authorization: 'Bearer ' + token,
    },
  }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { text += c; });
    res.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      if (res.statusCode !== 200 || !parsed || typeof parsed !== 'object') {
        return fail(msg.id, 'Chud Code MCP gateway unavailable (' + res.statusCode + ').');
      }
      if (parsed.reply) out(parsed.reply);
    });
  });
  req.on('error', (e) => fail(msg.id, 'Chud Code MCP gateway unreachable: ' + e.message));
  req.end(body);
}
let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length > 0) {
    if (buf.length >= 15 && buf.subarray(0, 15).toString('ascii').toLowerCase() === 'content-length:') {
      useContentLength = true;
      const headerEnd = buf.indexOf('\\r\\n\\r\\n');
      if (headerEnd < 0) break;
      const header = buf.subarray(0, headerEnd).toString('utf8');
      const m = /content-length:\\s*(\\d+)/i.exec(header);
      if (!m) { buf = buf.subarray(headerEnd + 4); continue; }
      const len = parseInt(m[1], 10);
      const total = headerEnd + 4 + len;
      if (buf.length < total) break;
      const body = buf.subarray(headerEnd + 4, total).toString('utf8');
      buf = buf.subarray(total);
      handle(body);
    } else {
      const nl = buf.indexOf(0x0a);
      if (nl < 0) break;
      const line = buf.subarray(0, nl).toString('utf8').trim();
      buf = buf.subarray(nl + 1);
      if (line) handle(line);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

/** Default Windows-safe process tree kill (mirrors cliRunner.ts's killProcessTree). */
export function defaultKillProcessTree(child: { pid?: number; exitCode: number | null; kill: () => boolean }): void {
  if (process.platform === 'win32' && child.pid && child.exitCode === null) {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 4000,
      });
    } catch {
      // fall through to direct kill
    }
    if (child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // already gone
      }
    }
    return;
  }
  try {
    child.kill();
  } catch {
    // already gone
  }
}

const WIN_BATCH_RE = /\.(cmd|bat)$/i;

function findExecutableOnPath(cmd: string, env: NodeJS.ProcessEnv): string | null {
  if (!cmd || /[\\/]/.test(cmd)) return null;
  const rawPath = env.PATH || env.Path || process.env.PATH || '';
  const dirs = rawPath
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d && path.isAbsolute(d));
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT || '.EXE;.COM;.CMD;.BAT')
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];
  const hasExt = path.extname(cmd) !== '';
  for (const dir of dirs) {
    const candidates = hasExt ? [path.join(dir, cmd)] : exts.map((ext) => path.join(dir, `${cmd}${ext}`));
    for (const candidate of candidates) {
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

function unwrapNpmCmdShim(cmdFile: string, env: NodeJS.ProcessEnv): { command: string; prefixArgs: string[] } | null {
  try {
    const st = fs.statSync(cmdFile);
    if (!st.isFile() || st.size > 16_384) return null;
    const text = fs.readFileSync(cmdFile, 'utf8');
    // Match standard npm/npx/pnpm .cmd shims pointing at "%dp0%\...\*.js|mjs|cjs"
    const match = /"%dp0%\\([^"\r\n]+\.(?:js|mjs|cjs))"/i.exec(text);
    if (!match) return null;
    const dir = path.dirname(cmdFile);
    const script = path.resolve(dir, match[1]);
    // Keep resolved target inside the shim directory
    const rel = path.relative(dir, script);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!fs.existsSync(script)) return null;
    const localNode = path.join(dir, 'node.exe');
    const nodeExe = fs.existsSync(localNode) ? localNode : findExecutableOnPath('node.exe', env) || process.execPath;
    return { command: nodeExe, prefixArgs: [script] };
  } catch {
    return null;
  }
}

/**
 * Resolves a command for spawning downstream stdio MCP servers safely on Windows and POSIX.
 * Unwraps npm/npx `.cmd` shims to `node.exe <script>` (no `cmd.exe`), falling back to `shell: true`
 * only for custom non-npm `.cmd`/`.bat` files on Windows.
 */
export function resolveMcpSpawn(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv
): { command: string; args: string[]; shell: boolean } {
  const trimmed = command.trim().replace(/^"(.*)"$/, '$1');
  if (process.platform !== 'win32') {
    return { command: trimmed, args, shell: false };
  }
  let target = trimmed;
  if (!path.isAbsolute(target) && !/[\\/]/.test(target)) {
    const found = findExecutableOnPath(target, env);
    if (found) target = found;
  }
  if (WIN_BATCH_RE.test(target)) {
    const unwrapped = unwrapNpmCmdShim(target, env);
    if (unwrapped) {
      return { command: unwrapped.command, args: [...unwrapped.prefixArgs, ...args], shell: false };
    }
    return { command: target, args, shell: true };
  }
  return { command: target, args, shell: false };
}

/** Returns true if serialized catalog JSON appears to contain any secret from the server's env or args. */
export function catalogContainsSecret(serialized: string, spec: OnDemandServerSpec): boolean {
  const secrets: string[] = [];
  for (const [k, v] of Object.entries(spec.env || {})) {
    if (!v || v.length < 6 || TRIVIAL_ENV_VALUE_RE.test(v)) continue;
    if (CREDENTIAL_NAME_RE.test(k) || CREDENTIAL_URL_RE.test(v)) secrets.push(v);
  }
  const args = spec.args || [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    const header = arg === '--header' ? args[i + 1] : arg.startsWith('--header=') ? arg.slice(9) : undefined;
    if (header) {
      const val = header.replace(/^[^:]*:\s*/, '').trim();
      if (val.length >= 6) {
        secrets.push(val);
        const bare = val.replace(/^Bearer\s+/i, '').trim();
        if (bare.length >= 6) secrets.push(bare);
      }
      continue;
    }
    const flag = /^--?(?:[^=]*(?:key|token|password|passwd|secret|auth|authorization|bearer|pat))(?:=(.*))?$/i.exec(arg);
    if (flag) {
      const val = flag[1] !== undefined ? flag[1] : args[i + 1];
      if (val && val.length >= 6 && !TRIVIAL_ENV_VALUE_RE.test(val)) secrets.push(val);
      continue;
    }
    if (CREDENTIAL_URL_RE.test(arg)) secrets.push(arg);
  }
  return secrets.some((s) => {
    const escaped = JSON.stringify(s).slice(1, -1);
    return escaped.length >= 6 && serialized.includes(escaped);
  });
}

function isCacheableListResult(method: string, result: unknown): result is Record<string, unknown> {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const r = result as Record<string, unknown>;
  // Never cache paginated lists (incomplete catalog)
  if (typeof r.nextCursor === 'string' && r.nextCursor.length > 0) return false;
  // Never cache an empty tools list (server may not have finished warming up)
  if (method === 'tools/list' && (!Array.isArray(r.tools) || r.tools.length === 0)) return false;
  return true;
}

/** In-memory + optional atomic disk store for discovered MCP server catalogs. */
export class McpCatalogStore {
  private readonly mem = new Map<string, McpServerCatalog>();
  private readonly cacheDir?: string;
  readonly refreshMs: number;
  readonly maxAgeMs: number;
  private readonly now: () => number;

  constructor(opts: { cacheDir?: string; refreshMs?: number; maxAgeMs?: number; now?: () => number } = {}) {
    this.cacheDir = opts.cacheDir;
    this.refreshMs = opts.refreshMs ?? CATALOG_REFRESH_MS;
    this.maxAgeMs = opts.maxAgeMs ?? CATALOG_MAX_AGE_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  private filePath(fingerprint: string): string | null {
    if (!this.cacheDir) return null;
    return path.join(this.cacheDir, `${fingerprint}.json`);
  }

  /** Returns the catalog if present and not expired (`age < maxAgeMs`), plus whether it is due for refresh (`age >= refreshMs`). */
  get(fingerprint: string): { catalog: McpServerCatalog; needsRefresh: boolean } | null {
    let entry = this.mem.get(fingerprint) || null;
    if (!entry) {
      const fp = this.filePath(fingerprint);
      if (fp) {
        try {
          const raw = fs.readFileSync(fp, 'utf8');
          const parsed = JSON.parse(raw) as Partial<McpServerCatalog>;
          if (
            parsed &&
            parsed.version === 1 &&
            typeof parsed.updatedAt === 'number' &&
            parsed.initializeResult &&
            typeof parsed.initializeResult === 'object' &&
            !Array.isArray(parsed.initializeResult) &&
            parsed.lists &&
            typeof parsed.lists === 'object' &&
            !Array.isArray(parsed.lists)
          ) {
            entry = {
              version: 1,
              updatedAt: parsed.updatedAt,
              initializeResult: parsed.initializeResult as Record<string, unknown>,
              lists: parsed.lists as Record<string, Record<string, unknown>>,
              ...(Array.isArray(parsed.unsupportedMethods)
                ? { unsupportedMethods: parsed.unsupportedMethods.filter((m): m is string => typeof m === 'string') }
                : {}),
            };
            this.mem.set(fingerprint, entry);
          }
        } catch {
          // missing or unreadable
        }
      }
    }
    if (!entry) return null;
    const age = this.now() - entry.updatedAt;
    if (age < 0 || age >= this.maxAgeMs) {
      this.invalidate(fingerprint);
      return null;
    }
    return { catalog: entry, needsRefresh: age >= this.refreshMs };
  }

  save(fingerprint: string, catalog: McpServerCatalog, spec: OnDemandServerSpec): void {
    this.mem.set(fingerprint, catalog);
    const fp = this.filePath(fingerprint);
    if (!fp || !this.cacheDir) return;
    const serialized = JSON.stringify(catalog);
    if (catalogContainsSecret(serialized, spec)) {
      // Never persist a catalog that echoed a secret to disk.
      try {
        fs.rmSync(fp, { force: true });
      } catch {
        // ignore
      }
      return;
    }
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      const tmp = `${fp}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, fp);
    } catch {
      // best-effort disk persistence; in-memory cache still holds it
    }
  }

  invalidate(fingerprint: string): void {
    this.mem.delete(fingerprint);
    const fp = this.filePath(fingerprint);
    if (fp) {
      try {
        fs.rmSync(fp, { force: true });
      } catch {
        // ignore
      }
    }
  }

  /** Removes expired catalog files from `cacheDir`. */
  pruneExpired(): void {
    if (!this.cacheDir) return;
    try {
      const files = fs.readdirSync(this.cacheDir);
      const cutoff = this.now() - this.maxAgeMs;
      for (const f of files) {
        if (!f.endsWith('.json') && !f.endsWith('.tmp')) continue;
        const full = path.join(this.cacheDir, f);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs < cutoff) fs.rmSync(full, { force: true });
        } catch {
          // ignore
        }
      }
    } catch {
      // dir doesn't exist yet
    }
  }
}

interface PendingRpc {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

/** Framed JSON-RPC 2.0 client over a spawned stdio MCP child process. */
class StdioMcpChild {
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private buf: Buffer = Buffer.alloc(0);
  private _closed = false;
  private stderrTail = '';

  constructor(
    readonly child: ChildProcess,
    private readonly killTree: KillTreeFn,
    private readonly onNotification: (msg: Record<string, unknown>) => void,
    private readonly onExit: () => void
  ) {
    child.stdout?.on('data', (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4096);
    });
    child.on('error', (err) => this.handleClose(`MCP process error: ${err.message}`));
    child.on('exit', (code, signal) =>
      this.handleClose(`MCP server exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`)
    );
  }

  get closed(): boolean {
    return this._closed || this.child.exitCode !== null;
  }

  private onStdout(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    if (this.buf.length > MAX_STDOUT_BUFFER) {
      this.buf = Buffer.alloc(0);
      return;
    }
    while (this.buf.length > 0) {
      if (this.buf.length >= 15 && this.buf.subarray(0, 15).toString('ascii').toLowerCase() === 'content-length:') {
        const headerEnd = this.buf.indexOf('\r\n\r\n');
        if (headerEnd < 0) break;
        const header = this.buf.subarray(0, headerEnd).toString('utf8');
        const m = /content-length:\s*(\d+)/i.exec(header);
        if (!m) {
          this.buf = this.buf.subarray(headerEnd + 4);
          continue;
        }
        const len = parseInt(m[1], 10);
        const total = headerEnd + 4 + len;
        if (this.buf.length < total) break;
        const body = this.buf.subarray(headerEnd + 4, total).toString('utf8');
        this.buf = this.buf.subarray(total);
        this.dispatchRaw(body);
      } else {
        const nl = this.buf.indexOf(0x0a);
        if (nl < 0) break;
        const line = this.buf.subarray(0, nl).toString('utf8').trim();
        this.buf = this.buf.subarray(nl + 1);
        if (line) this.dispatchRaw(line);
      }
    }
  }

  private dispatchRaw(raw: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const obj = msg as Record<string, unknown>;
    if (typeof obj.id === 'number' && obj.method === undefined) {
      const waiter = this.pending.get(obj.id);
      if (waiter) {
        this.pending.delete(obj.id);
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.resolve(obj);
      }
      return;
    }
    if (typeof obj.method === 'string' && obj.id === undefined) {
      this.onNotification(obj);
    }
  }

  private handleClose(reason: string): void {
    if (this._closed) return;
    this._closed = true;
    const detail = this.stderrTail.trim();
    const err = new Error(detail ? `${reason}: ${detail.slice(-300)}` : reason);
    for (const [, waiter] of this.pending) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pending.clear();
    this.onExit();
  }

  notify(method: string, params?: unknown): void {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed) return;
    const msg: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    try {
      this.child.stdin.write(`${JSON.stringify(msg)}\n`);
    } catch {
      // ignore broken pipe
    }
  }

  request(method: string, params?: unknown, timeoutMs = 0): Promise<Record<string, unknown>> {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error('MCP server is not running'));
    }
    const id = this.nextId++;
    const msg: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) msg.params = params;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const entry: PendingRpc = { resolve, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(new Error(`MCP request "${method}" timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      try {
        this.child.stdin!.write(`${JSON.stringify(msg)}\n`, (err) => {
          if (err && this.pending.delete(id)) {
            if (entry.timer) clearTimeout(entry.timer);
            reject(err);
          }
        });
      } catch (err) {
        if (this.pending.delete(id)) {
          if (entry.timer) clearTimeout(entry.timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  close(): void {
    if (!this._closed) {
      this._closed = true;
      const err = new Error('MCP server closed');
      for (const [, waiter] of this.pending) {
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.reject(err);
      }
      this.pending.clear();
    }
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    this.killTree(this.child);
  }
}

const DEFAULT_CLIENT_INIT_PARAMS = {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'chud-code-ondemand', version: '1.0.0' },
};

/** Manages lazy spawn, cached discovery, refresh, crash recovery, and cleanup for one server route. */
class LazyMcpRoute {
  readonly fingerprint: string;
  private proc: StdioMcpChild | null = null;
  private starting: Promise<StdioMcpChild> | null = null;
  private clientInitParams: unknown = DEFAULT_CLIENT_INIT_PARAMS;
  private pendingCatalog: {
    initializeResult: Record<string, unknown>;
    lists: Record<string, Record<string, unknown>>;
    unsupportedMethods: Set<string>;
  } | null = null;
  private needsRefresh = false;
  private disposed = false;
  private gen = 0;

  constructor(
    readonly spec: OnDemandServerSpec,
    private readonly catalogs: McpCatalogStore,
    private readonly spawnFn: SpawnChildFn,
    private readonly killTree: KillTreeFn,
    private readonly now: () => number,
    private readonly defaultStartupTimeoutMs: number,
    private readonly onSpawned: () => void
  ) {
    this.fingerprint = catalogFingerprint(spec);
  }

  get hasLiveProcess(): boolean {
    return !!this.proc && !this.proc.closed;
  }

  private startupTimeoutMs(): number {
    if (typeof this.spec.startupTimeoutMs === 'number' && this.spec.startupTimeoutMs > 0) {
      return this.spec.startupTimeoutMs;
    }
    const envVal = Number(this.spec.env?.MCP_TIMEOUT || this.spec.baseEnv?.MCP_TIMEOUT || process.env.MCP_TIMEOUT);
    if (Number.isFinite(envVal) && envVal > 0) return envVal;
    return this.defaultStartupTimeoutMs;
  }

  private savePendingCatalog(touchTimestamp: boolean): void {
    if (!this.pendingCatalog) return;
    const existing = this.catalogs.get(this.fingerprint)?.catalog;
    const catalog: McpServerCatalog = {
      version: 1,
      updatedAt: touchTimestamp || !existing ? this.now() : existing.updatedAt,
      initializeResult: this.pendingCatalog.initializeResult,
      lists: { ...this.pendingCatalog.lists },
      ...(this.pendingCatalog.unsupportedMethods.size > 0
        ? { unsupportedMethods: [...this.pendingCatalog.unsupportedMethods].sort() }
        : {}),
    };
    // Only persist once we have at least one list (e.g. tools/list) so we don't save an incomplete handshake-only catalog.
    if (Object.keys(catalog.lists).length > 0) {
      this.catalogs.save(this.fingerprint, catalog, this.spec);
    }
  }

  private async ensureLiveProcess(): Promise<StdioMcpChild> {
    if (this.disposed) throw new Error('MCP route closed');
    if (this.proc && !this.proc.closed) return this.proc;
    if (this.starting) return this.starting;

    const myGen = this.gen;
    const launchPromise = (async () => {
      const mergedEnv: NodeJS.ProcessEnv = { ...(this.spec.baseEnv ?? process.env), ...(this.spec.env || {}) };
      const resolved = resolveMcpSpawn(this.spec.command, this.spec.args || [], mergedEnv);
      const rawChild = this.spawnFn(resolved.command, resolved.args, {
        cwd: this.spec.cwd || process.cwd(),
        env: mergedEnv,
        shell: resolved.shell,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.onSpawned();

      const wrapper = new StdioMcpChild(
        rawChild,
        this.killTree,
        (notif) => {
          const m = String(notif.method || '');
          if (m.endsWith('/list_changed')) {
            this.catalogs.invalidate(this.fingerprint);
          }
        },
        () => {
          if (this.proc === wrapper) this.proc = null;
        }
      );

      if (this.disposed || this.gen !== myGen) {
        wrapper.close();
        throw new Error(this.disposed ? 'MCP route closed' : 'MCP route reset');
      }

      this.proc = wrapper;
      try {
        const initReply = await wrapper.request('initialize', this.clientInitParams, this.startupTimeoutMs());
        if (this.disposed || this.gen !== myGen) {
          wrapper.close();
          throw new Error(this.disposed ? 'MCP route closed' : 'MCP route reset');
        }
        if (initReply.error) {
          const errObj = initReply.error as Record<string, unknown>;
          throw new Error(String(errObj.message || 'MCP initialize failed'));
        }
        wrapper.notify('notifications/initialized');
        if (initReply.result && typeof initReply.result === 'object' && !Array.isArray(initReply.result)) {
          const existing = this.catalogs.get(this.fingerprint)?.catalog;
          this.pendingCatalog = {
            initializeResult: initReply.result as Record<string, unknown>,
            lists: existing ? { ...existing.lists } : {},
            unsupportedMethods: new Set(existing?.unsupportedMethods || []),
          };
        }
        return wrapper;
      } catch (err) {
        if (this.proc === wrapper) this.proc = null;
        wrapper.close();
        throw err;
      }
    })();

    this.starting = launchPromise;
    try {
      return await launchPromise;
    } finally {
      if (this.starting === launchPromise) this.starting = null;
    }
  }

  /** Refreshes cached discovery lists from an already-live downstream server when past the 15-min refresh window. */
  private async refreshCatalogFromLive(proc: StdioMcpChild): Promise<void> {
    if (!this.needsRefresh || this.disposed || proc.closed) return;
    this.needsRefresh = false;
    const caps = (this.pendingCatalog?.initializeResult?.capabilities || {}) as Record<string, unknown>;
    const toFetch: string[] = ['tools/list'];
    if (caps.resources) toFetch.push('resources/list');
    if (caps.prompts) toFetch.push('prompts/list');
    let updatedAny = false;
    const refreshTimeout = Math.min(this.startupTimeoutMs(), 5_000);
    for (const method of toFetch) {
      if (this.disposed || proc.closed) return;
      try {
        const reply = await proc.request(method, {}, refreshTimeout);
        if (reply.result && isCacheableListResult(method, reply.result)) {
          if (this.pendingCatalog) {
            this.pendingCatalog.lists[method] = reply.result;
            this.pendingCatalog.unsupportedMethods.delete(method);
            updatedAny = true;
          }
        } else if (reply.error && (reply.error as Record<string, unknown>).code === -32601) {
          this.pendingCatalog?.unsupportedMethods.add(method);
        }
      } catch {
        // best-effort refresh
      }
    }
    if (updatedAny) this.savePendingCatalog(true);
  }

  async handleMessage(message: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    if (this.disposed) {
      return message.id === undefined || message.id === null
        ? null
        : { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'MCP route closed' } };
    }

    const method = typeof message.method === 'string' ? message.method : '';
    const id = message.id;
    const isNotification = id === undefined || id === null;
    const params = message.params;

    // 1. Notifications (never spawn an idle server just to deliver a notification)
    if (isNotification) {
      if (method === 'notifications/initialized') {
        // Already sent by ensureLiveProcess when spawning; nothing extra needed.
        return null;
      }
      if (this.proc && !this.proc.closed && method) {
        this.proc.notify(method, params);
      }
      return null;
    }

    // 2. Keepalive ping: answer locally when idle so pings don't wake unused servers
    if (method === 'ping' && !this.hasLiveProcess) {
      return { jsonrpc: '2.0', id, result: {} };
    }

    // 3. `initialize`: serve immediately from warm catalog without spawning!
    if (method === 'initialize') {
      if (params && typeof params === 'object') {
        this.clientInitParams = params;
      }
      const cached = this.catalogs.get(this.fingerprint);
      if (cached && !this.hasLiveProcess) {
        this.needsRefresh = cached.needsRefresh;
        this.pendingCatalog = {
          initializeResult: cached.catalog.initializeResult,
          lists: { ...cached.catalog.lists },
          unsupportedMethods: new Set(cached.catalog.unsupportedMethods || []),
        };
        return { jsonrpc: '2.0', id, result: cached.catalog.initializeResult };
      }
      try {
        await this.ensureLiveProcess();
        const result = this.pendingCatalog?.initializeResult || {
          protocolVersion: '2024-11-05',
          capabilities: {},
          serverInfo: { name: this.spec.name, version: '0.0.0' },
        };
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    // 4. Discovery list methods (`tools/list`, `resources/list`, `resources/templates/list`, `prompts/list`)
    if (DISCOVERY_LIST_METHODS.has(method)) {
      const hasCursor =
        !!params && typeof params === 'object' && !Array.isArray(params) && typeof (params as Record<string, unknown>).cursor === 'string' && ((params as Record<string, unknown>).cursor as string).length > 0;
      const cached = !hasCursor ? this.catalogs.get(this.fingerprint) : null;
      if (cached && !this.hasLiveProcess) {
        this.needsRefresh = this.needsRefresh || cached.needsRefresh;
        if (cached.catalog.lists[method]) {
          return { jsonrpc: '2.0', id, result: cached.catalog.lists[method] };
        }
        if (cached.catalog.unsupportedMethods?.includes(method)) {
          return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
        }
        const caps = (cached.catalog.initializeResult.capabilities || {}) as Record<string, unknown>;
        if ((method === 'resources/list' || method === 'resources/templates/list') && !caps.resources) {
          return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
        }
        if (method === 'prompts/list' && !caps.prompts) {
          return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
        }
      }

      // Cache miss (cold start, expired, paginated, or live child): spawn if needed and forward.
      try {
        const proc = await this.ensureLiveProcess();
        const reply = await proc.request(method, params, this.startupTimeoutMs());
        if (!hasCursor && this.pendingCatalog) {
          if (reply.result && isCacheableListResult(method, reply.result)) {
            this.pendingCatalog.lists[method] = reply.result;
            this.pendingCatalog.unsupportedMethods.delete(method);
            this.savePendingCatalog(true);
            this.needsRefresh = false;
          } else if (reply.error && (reply.error as Record<string, unknown>).code === -32601) {
            this.pendingCatalog.unsupportedMethods.add(method);
            this.savePendingCatalog(false);
          }
        }
        return { ...reply, jsonrpc: '2.0', id };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    // 5. Actual invocation (`tools/call`, `resources/read`, `prompts/get`, or any other RPC):
    //    lazily spawn downstream child, initialize, refresh stale catalog if due, and forward!
    try {
      const proc = await this.ensureLiveProcess();
      const reply = await proc.request(method, params, 0);
      if (this.needsRefresh && !proc.closed) {
        // Refresh cached discovery lists now that the real server is up (bounded to 5 s).
        await this.refreshCatalogFromLive(proc);
      }
      return { ...reply, jsonrpc: '2.0', id };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  /** Stops the running downstream child process without disposing the route (next call re-spawns). */
  resetProcess(): void {
    this.gen++;
    const p = this.proc;
    this.proc = null;
    this.starting = null;
    p?.close();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resetProcess();
  }
}

interface TokenGrant {
  sessionId: string;
  routes: Map<string, LazyMcpRoute>;
}

/**
 * Loopback HTTP gateway managing on-demand stdio MCP command servers across all Chud Code sessions.
 */
export class OnDemandMcpGateway {
  private server: http.Server | null = null;
  private starting: Promise<void> | null = null;
  private port = 0;
  /** sha256(token) -> grant owning isolated lazy routes for one CLI process. */
  private readonly grants = new Map<string, TokenGrant>();
  /** sessionId -> set of sha256(token) hashes belonging to that session. */
  private readonly bySession = new Map<string, Set<string>>();
  readonly catalogs: McpCatalogStore;
  private readonly allowed: (sessionId: string) => boolean;
  private readonly spawnFn: SpawnChildFn;
  private readonly killTree: KillTreeFn;
  private readonly now: () => number;
  private readonly defaultStartupTimeoutMs: number;
  private _totalSpawns = 0;

  constructor(opts: OnDemandMcpGatewayOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.catalogs = new McpCatalogStore({
      cacheDir: opts.cacheDir,
      refreshMs: opts.refreshMs,
      maxAgeMs: opts.maxAgeMs,
      now: this.now,
    });
    this.allowed = opts.allowed ?? (() => true);
    this.spawnFn = opts.spawnFn ?? ((cmd, args, o) => spawn(cmd, args, o));
    this.killTree = opts.killTree ?? defaultKillProcessTree;
    this.defaultStartupTimeoutMs = opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  }

  get url(): string {
    return this.port ? `http://127.0.0.1:${this.port}` : '';
  }

  start(): Promise<void> {
    if (this.server) return Promise.resolve();
    this.starting ??= new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleHttp(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'internal error' }));
        });
      });
      srv.requestTimeout = 0;
      srv.timeout = 0;
      srv.headersTimeout = 30_000;
      srv.on('error', (err) => {
        this.starting = null;
        reject(err);
      });
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        this.port = addr && typeof addr === 'object' ? addr.port : 0;
        this.server = srv;
        srv.unref();
        this.catalogs.pruneExpired();
        resolve();
      });
    });
    return this.starting;
  }

  /** Stops the HTTP server and deterministically kills all spawned downstream MCP child processes. */
  stop(): void {
    for (const grant of this.grants.values()) {
      for (const route of grant.routes.values()) route.dispose();
      grant.routes.clear();
    }
    this.grants.clear();
    this.bySession.clear();
    this.server?.close();
    this.server = null;
    this.starting = null;
    this.port = 0;
  }

  /**
   * Issues a fresh per-process Bearer token for `sessionId` bound to isolated lazy routes for `specs`.
   * Only the SHA-256 hash of the token is kept in memory.
   */
  issue(sessionId: string, specs: OnDemandServerSpec[]): string {
    const token = crypto.randomBytes(32).toString('hex');
    const hash = sha256(token);
    const routes = new Map<string, LazyMcpRoute>();
    for (const spec of specs) {
      if (!spec.name || SESSION_TOOL_RESERVED.has(spec.name)) continue;
      routes.set(
        spec.name,
        new LazyMcpRoute(
          spec,
          this.catalogs,
          this.spawnFn,
          this.killTree,
          this.now,
          this.defaultStartupTimeoutMs,
          () => {
            this._totalSpawns++;
          }
        )
      );
    }
    this.grants.set(hash, { sessionId, routes });
    let set = this.bySession.get(sessionId);
    if (!set) {
      set = new Set();
      this.bySession.set(sessionId, set);
    }
    set.add(hash);
    return token;
  }

  /** Revokes one process token and kills every downstream MCP server process it spawned. */
  revokeToken(token: string): void {
    if (!token) return;
    const hash = sha256(token);
    const grant = this.grants.get(hash);
    if (!grant) return;
    this.grants.delete(hash);
    for (const route of grant.routes.values()) route.dispose();
    grant.routes.clear();
    const set = this.bySession.get(grant.sessionId);
    set?.delete(hash);
    if (set && set.size === 0) this.bySession.delete(grant.sessionId);
  }

  /** Revokes every token of `sessionId` and kills all its spawned downstream MCP processes. */
  revoke(sessionId: string): void {
    const set = this.bySession.get(sessionId);
    if (!set) return;
    for (const hash of set) {
      const grant = this.grants.get(hash);
      if (grant) {
        for (const route of grant.routes.values()) route.dispose();
        grant.routes.clear();
        this.grants.delete(hash);
      }
    }
    this.bySession.delete(sessionId);
  }

  /** Stops all currently running downstream child processes (e.g., when MCP settings change). */
  resetAllProcesses(): void {
    for (const grant of this.grants.values()) {
      for (const route of grant.routes.values()) route.resetProcess();
    }
  }

  /** Stops any running downstream child processes for a single named server across sessions. */
  resetServer(serverName: string): void {
    for (const grant of this.grants.values()) {
      grant.routes.get(serverName)?.resetProcess();
    }
  }

  /** Live token count for a session (diagnostics / tests). */
  tokenCount(sessionId: string): number {
    return this.bySession.get(sessionId)?.size || 0;
  }

  /** Currently running downstream MCP child processes (overall or for one session). */
  activeProcessCount(sessionId?: string): number {
    let count = 0;
    for (const grant of this.grants.values()) {
      if (sessionId !== undefined && grant.sessionId !== sessionId) continue;
      for (const route of grant.routes.values()) {
        if (route.hasLiveProcess) count++;
      }
    }
    return count;
  }

  /** Cumulative number of downstream MCP child processes spawned by this gateway. */
  totalSpawns(): number {
    return this._totalSpawns;
  }

  /** Whether a non-expired discovery catalog is cached for `spec`. */
  hasWarmCatalog(spec: OnDemandServerSpec): boolean {
    return this.catalogs.get(catalogFingerprint(spec)) !== null;
  }

  /** Reads the cached discovery catalog for `spec`, if warm. */
  getCatalog(spec: OnDemandServerSpec): McpServerCatalog | null {
    return this.catalogs.get(catalogFingerprint(spec))?.catalog ?? null;
  }

  /** Invalidates any cached catalog for `spec`. */
  invalidateCatalog(spec: OnDemandServerSpec): void {
    this.catalogs.invalidate(catalogFingerprint(spec));
  }

  /**
   * Builds a deterministic stdio shim entry (Codex / Claude `--mcp-config`) with NO secret in `env`.
   * The per-process Bearer token is passed separately via `ON_DEMAND_MCP_TOKEN_ENV` in the CLI's env.
   */
  shimEntryFor(nodeExe: string, spec: OnDemandServerSpec): OnDemandStdioEntry | null {
    if (!this.port || !spec.name || SESSION_TOOL_RESERVED.has(spec.name)) return null;
    return {
      command: nodeExe,
      args: ['-e', ON_DEMAND_SHIM_SCRIPT],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        [ON_DEMAND_MCP_URL_ENV]: this.url,
        [ON_DEMAND_MCP_SERVER_ENV]: spec.name,
        // Deterministic fingerprint of the underlying spec so codexMcpKey detects config edits.
        [ON_DEMAND_MCP_FINGERPRINT_ENV]: catalogFingerprint(spec).slice(0, 16),
      },
      envVars: [ON_DEMAND_MCP_TOKEN_ENV],
    };
  }

  /** Builds an Antigravity ACP `McpServer` stdio shim entry (token passed directly in ACP server env). */
  acpShimEntryFor(nodeExe: string, spec: OnDemandServerSpec, token: string): AcpStdioServer | null {
    const base = this.shimEntryFor(nodeExe, spec);
    if (!base) return null;
    return {
      name: spec.name,
      command: base.command,
      args: base.args,
      env: [
        ...Object.entries(base.env).map(([name, value]) => ({ name, value })),
        { name: ON_DEMAND_MCP_TOKEN_ENV, value: token },
      ],
    };
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    body: unknown,
    extraHeaders?: Record<string, string>
  ): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      ...extraHeaders,
    });
    res.end(payload);
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rejectEarly = (status: number, error: string) => {
      req.resume();
      this.sendJson(res, status, { error }, { Connection: 'close' });
    };
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) {
      return rejectEarly(403, 'Forbidden Host header');
    }
    if (req.headers.origin) {
      return rejectEarly(403, 'Forbidden');
    }
    if (req.method !== 'POST' || req.url !== '/mcp') {
      return rejectEarly(404, 'Not found');
    }
    const auth = String(req.headers.authorization || '');
    const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    const grant = token ? this.grants.get(sha256(token)) : undefined;
    if (!grant) {
      return rejectEarly(401, 'Unauthorized');
    }

    let raw = '';
    for await (const chunk of req) {
      raw += chunk.toString('utf8');
      if (raw.length > MAX_BODY_BYTES) {
        return rejectEarly(413, 'Request too large');
      }
    }

    let body: { server?: unknown; message?: unknown };
    try {
      body = JSON.parse(raw);
    } catch {
      return this.sendJson(res, 400, { error: 'Bad JSON' });
    }

    const serverName = typeof body.server === 'string' ? body.server : '';
    const message =
      body.message && typeof body.message === 'object' && !Array.isArray(body.message)
        ? (body.message as Record<string, unknown>)
        : null;
    const route = serverName ? grant.routes.get(serverName) : undefined;
    if (!message || !route) {
      return this.sendJson(res, 400, { error: 'Unknown MCP server route' });
    }

    const id = message.id;
    if (!this.allowed(grant.sessionId)) {
      const reply =
        id === undefined || id === null
          ? null
          : {
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: 'This session cannot use on-demand MCP servers now.' },
            };
      return this.sendJson(res, 200, { reply });
    }

    const reply = await route.handleMessage(message);
    this.sendJson(res, 200, { reply });
  }
}
