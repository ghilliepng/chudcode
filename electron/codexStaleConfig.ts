/**
 * The Codex desktop app writes versioned Windows Store paths (…\OpenAI.Codex_<version>_x64__…) into
 * ~/.codex/config.toml, and the Store deletes the old folder on every update. Until the desktop app
 * rewrites the file, Codex prints "MCP server node_repl is unavailable … os error 3" on every thread.
 * This finds the entries whose program no longer exists and returns `-c` overrides that switch them
 * off for Chud Code's app-server only (the user's config file is never touched).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** `-c` args for every MCP server / notify hook in the config text whose absolute program path is missing. */
export function staleCodexConfigOverrides(toml: string, exists: (p: string) => boolean): string[] {
  const out: string[] = [];
  let section = '';
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1].trim();
      continue;
    }
    const server = /^mcp_servers\.([A-Za-z0-9_-]+)$/.exec(section);
    if (server) {
      const cmd = /^command\s*=\s*(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\s*$/.exec(line);
      const program = cmd ? (cmd[1] ?? cmd[2].replace(/\\\\/g, '\\')) : '';
      if (program && path.isAbsolute(program) && !exists(program)) out.push('-c', `mcp_servers.${server[1]}.enabled=false`);
      continue;
    }
    if (section === '') {
      // Top level: `notify = [ "C:\\…\\x.exe", "turn-ended" ]` (the first item is the program).
      const notify = /^notify\s*=\s*\[\s*(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/.exec(line);
      const program = notify ? (notify[1] ?? notify[2].replace(/\\\\/g, '\\')) : '';
      if (program && path.isAbsolute(program) && !exists(program)) out.push('-c', 'notify=[]');
    }
  }
  return out;
}

/** The MCP server names among those overrides (`-c mcp_servers.<name>.enabled=false`). */
export function staleCodexServerNames(overrides: string[]): string[] {
  const names: string[] = [];
  for (const o of overrides) {
    const m = /^mcp_servers\.([A-Za-z0-9_-]+)\.enabled=false$/.exec(o);
    if (m) names.push(m[1]);
  }
  return names;
}

/** Reads the real config; any problem means no overrides. */
export function staleCodexOverrides(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const home = env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const text = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    return staleCodexConfigOverrides(text, (p) => fs.existsSync(p));
  } catch {
    return [];
  }
}
