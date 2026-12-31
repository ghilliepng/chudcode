/**
 * Claude Code's own MCP servers (user scope and local scope in ~/.claude.json), so Gemini
 * (Antigravity) sessions can be given the same ones: Antigravity only sees the servers Chud Code
 * passes in ACP `session/new` / `session/resume`.
 *
 * Only stdio servers (command + args + env) are shared; HTTP/SSE servers and claude.ai
 * connectors stay Claude-only. A server is shared when the user switched it on in Settings,
 * or, with no choice made, when nothing in its command line or env looks like a credential.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ClaudeMcpServerInfo } from '../shared/types';

export interface ClaudeStdioServer {
  name: string;
  scope: 'user' | 'local';
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Something in its env names or args looks like a key or token: not shared unless the user says so. */
  looksSecret: boolean;
}

/** ACP stdio server entry (Agent Client Protocol `McpServer`). */
export interface AcpStdioServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** Chud Code's own servers: never taken from Claude's config under these names. */
export const RESERVED = new Set(['chud-browser', 'ccd_session', 'ccd_session_mgmt']);
/** In-process / bridge-only session tools: never proxied as user command servers. */
const SESSION_TOOL_ONLY = new Set(['ccd_session', 'ccd_session_mgmt']);
const SECRET_ENV_RE = /key|token|secret|passw|auth|cred|cookie|bearer|session/i;
const SECRET_ARG_RE = /(?:key|token|secret|passw|auth|bearer)\b|(?:^|[^a-z])(?:sk-|ghp_|gho_|xox[bp]-|AIza)/i;

let cache: { file: string; mtimeMs: number; size: number; data: unknown } | null = null;

function claudeJsonPath(home: string): string {
  return path.join(home, '.claude.json');
}

function readClaudeJson(home: string): Record<string, unknown> | null {
  const file = claudeJsonPath(home);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  if (cache && cache.file === file && cache.mtimeMs === st.mtimeMs && cache.size === st.size) {
    return cache.data as Record<string, unknown> | null;
  }
  let data: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // half-written by a running Claude: try again next time
  }
  cache = { file, mtimeMs: st.mtimeMs, size: st.size, data };
  return data;
}

const normDir = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function toServer(name: string, raw: unknown, scope: 'user' | 'local'): ClaudeStdioServer | null {
  if (!NAME_RE.test(name) || RESERVED.has(name)) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.type !== undefined && r.type !== 'stdio') return null;
  if (typeof r.command !== 'string' || !r.command.trim()) return null;
  const args = Array.isArray(r.args) ? r.args.filter((a): a is string => typeof a === 'string') : [];
  const env: Record<string, string> = {};
  if (r.env && typeof r.env === 'object' && !Array.isArray(r.env)) {
    for (const [k, v] of Object.entries(r.env as Record<string, unknown>)) {
      if (typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = v;
    }
  }
  const looksSecret =
    Object.keys(env).some((k) => SECRET_ENV_RE.test(k)) || args.some((a) => SECRET_ARG_RE.test(a));
  return { name, scope, command: r.command, args, env, looksSecret };
}

/**
 * Claude's stdio servers for a folder: user scope, then that folder's local scope (which wins on
 * a name clash, as in Claude Code), minus the ones disabled for the folder.
 */
export function readClaudeStdioServers(cwd: string | undefined, home = os.homedir()): ClaudeStdioServer[] {
  const json = readClaudeJson(home);
  if (!json) return [];
  const out = new Map<string, ClaudeStdioServer>();
  const user = json.mcpServers;
  if (user && typeof user === 'object') {
    for (const [name, raw] of Object.entries(user as Record<string, unknown>)) {
      const s = toServer(name, raw, 'user');
      if (s) out.set(name, s);
    }
  }
  const projects = json.projects;
  if (cwd && projects && typeof projects === 'object') {
    const want = normDir(cwd);
    const entry = Object.entries(projects as Record<string, unknown>).find(([k]) => normDir(k) === want)?.[1] as
      | Record<string, unknown>
      | undefined;
    if (entry && typeof entry === 'object') {
      if (entry.mcpServers && typeof entry.mcpServers === 'object') {
        for (const [name, raw] of Object.entries(entry.mcpServers as Record<string, unknown>)) {
          const s = toServer(name, raw, 'local');
          if (s) out.set(name, s);
        }
      }
      if (Array.isArray(entry.disabledMcpServers)) {
        for (const d of entry.disabledMcpServers) if (typeof d === 'string') out.delete(d);
      }
    }
  }
  return [...out.values()];
}

export function isSharedWithGemini(s: ClaudeStdioServer, share: Record<string, boolean> | undefined): boolean {
  const choice = share?.[s.name];
  return typeof choice === 'boolean' ? choice : !s.looksSecret;
}

/** The ACP `mcpServers` entries a Gemini session in `cwd` gets from Claude's config. */
export function geminiMcpServersFor(
  cwd: string | undefined,
  share: Record<string, boolean> | undefined,
  home = os.homedir()
): AcpStdioServer[] {
  return readClaudeStdioServers(cwd, home)
    .filter((s) => isSharedWithGemini(s, share))
    .map((s) => ({
      name: s.name,
      command: s.command,
      args: s.args,
      env: Object.entries(s.env).map(([name, value]) => ({ name, value })),
    }));
}

/** For Settings: user-scope servers (local-scope ones depend on the folder a session runs in). */
export function listClaudeMcpServers(share: Record<string, boolean> | undefined, home = os.homedir()): ClaudeMcpServerInfo[] {
  return readClaudeStdioServers(undefined, home).map((s) => ({
    name: s.name,
    command: path.basename(s.command),
    looksSecret: s.looksSecret,
    shared: isSharedWithGemini(s, share),
  }));
}

/** Settings patch from the renderer: server name → boolean, nothing else. */
export function sanitizeGeminiMcpShare(raw: unknown): Record<string, boolean> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 200)) {
    if (NAME_RE.test(k) && typeof v === 'boolean') out[k] = v;
  }
  return out;
}

/** Settings patch for per-server eager startup overrides (allows `chud-browser` and Claude servers, never session tools). */
export function sanitizeMcpEagerServers(raw: unknown): Record<string, boolean> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 200)) {
    if (NAME_RE.test(k) && !SESSION_TOOL_ONLY.has(k) && typeof v === 'boolean') out[k] = v;
  }
  return out;
}
