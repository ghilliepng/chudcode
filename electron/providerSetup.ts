import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ProviderId, ProviderSetupAction } from '../shared/types';

export type ProviderSetupPlan =
  | { kind: 'terminal'; exe: string; args: string[]; title: string }
  | { kind: 'external'; url: string }
  | { kind: 'error'; error: string };

export const VALID_PROVIDERS: readonly ProviderId[] = [
  'claude',
  'antigravity',
  'gemini',
  'codex',
  'ollama',
];

export const VALID_SETUP_ACTIONS: readonly ProviderSetupAction[] = ['install', 'login'];

export function isValidProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && (VALID_PROVIDERS as readonly string[]).includes(value);
}

export function isValidSetupAction(value: unknown): value is ProviderSetupAction {
  return typeof value === 'string' && (VALID_SETUP_ACTIONS as readonly string[]).includes(value);
}

const INSTALL_SCRIPTS: Partial<Record<ProviderId, { title: string; command: string }>> = {
  claude: {
    title: 'Install & connect Claude Code',
    command:
      "Write-Host 'Installing Claude Code CLI...' -ForegroundColor Cyan; " +
      'irm https://claude.ai/install.ps1 | iex; ' +
      "$exe = Join-Path $env:USERPROFILE '.local\\bin\\claude.exe'; " +
      "if (-not (Test-Path $exe)) { $cmd = Get-Command claude -ErrorAction SilentlyContinue; if ($cmd) { $exe = $cmd.Source } }; " +
      "if ($exe -and (Test-Path $exe)) { Write-Host ''; Write-Host 'Starting Claude Code sign-in. Switch back to Chud Code when done.' -ForegroundColor Green; & $exe } " +
      "else { Write-Host ''; Write-Host 'Finished. Switch back to Chud Code to continue.' -ForegroundColor Yellow }",
  },
  antigravity: {
    title: 'Install & connect Antigravity CLI',
    command:
      "Write-Host 'Installing Antigravity CLI...' -ForegroundColor Cyan; " +
      'irm https://antigravity.google/cli/install.ps1 | iex; ' +
      "$exe = Join-Path $env:LOCALAPPDATA 'agy\\bin\\agy.exe'; " +
      "if (-not (Test-Path $exe)) { $cmd = Get-Command agy -ErrorAction SilentlyContinue; if ($cmd) { $exe = $cmd.Source } }; " +
      "if ($exe -and (Test-Path $exe)) { Write-Host ''; Write-Host 'Starting Antigravity sign-in. Switch back to Chud Code when done.' -ForegroundColor Green; & $exe } " +
      "else { Write-Host ''; Write-Host 'Finished. Switch back to Chud Code to continue.' -ForegroundColor Yellow }",
  },
  codex: {
    title: 'Install & connect Codex CLI',
    command:
      "Write-Host 'Installing Codex CLI...' -ForegroundColor Cyan; " +
      'npm install -g @openai/codex@latest; ' +
      "if ($LASTEXITCODE -eq 0) { Write-Host ''; Write-Host 'Starting Codex sign-in. Switch back to Chud Code when done.' -ForegroundColor Green; codex login } " +
      "else { Write-Host ''; Write-Host 'Install failed — check the error above (Node.js/npm is required).' -ForegroundColor Red }",
  },
  gemini: {
    title: 'Install & connect Gemini CLI',
    command:
      "Write-Host 'Installing Gemini CLI...' -ForegroundColor Cyan; " +
      'npm install -g @google/gemini-cli; ' +
      "if ($LASTEXITCODE -eq 0) { Write-Host ''; Write-Host 'Starting Gemini sign-in. Switch back to Chud Code when done.' -ForegroundColor Green; gemini } " +
      "else { Write-Host ''; Write-Host 'Install failed — check the error above (Node.js/npm is required).' -ForegroundColor Red }",
  },
};

const LOGIN_SPECS: Partial<Record<ProviderId, { title: string; fallbackCmd: string; args: string[] }>> = {
  claude: { title: 'Sign in to Claude Code', fallbackCmd: 'claude', args: [] },
  antigravity: { title: 'Sign in to Antigravity CLI', fallbackCmd: 'agy', args: [] },
  codex: { title: 'Sign in to Codex CLI', fallbackCmd: 'codex', args: ['login'] },
  gemini: { title: 'Sign in to Gemini CLI', fallbackCmd: 'gemini', args: [] },
};

export function buildProviderSetupPlan(
  provider: ProviderId,
  action: ProviderSetupAction,
  resolvedPath?: string
): ProviderSetupPlan {
  if (provider === 'ollama') {
    return { kind: 'external', url: 'https://ollama.com/download' };
  }
  if (action === 'install') {
    const spec = INSTALL_SCRIPTS[provider];
    if (!spec) {
      return { kind: 'error', error: `No automatic installer is available for ${provider}.` };
    }
    return {
      kind: 'terminal',
      exe: 'powershell.exe',
      args: ['-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass', '-Command', spec.command],
      title: spec.title,
    };
  }
  const login = LOGIN_SPECS[provider];
  if (!login) {
    return { kind: 'error', error: `No sign-in helper is available for ${provider}.` };
  }
  const cleanPath = resolvedPath?.trim();
  const exe = cleanPath && path.isAbsolute(cleanPath) ? cleanPath : login.fallbackCmd;
  return {
    kind: 'terminal',
    exe,
    args: [...login.args],
    title: login.title,
  };
}

export interface OpenProviderSetupDeps {
  platform?: NodeJS.Platform;
  existsSync?: (p: string) => boolean;
  spawnDetached?: (cmd: string, args: string[]) => Promise<boolean>;
  openExternal?: (url: string) => Promise<void>;
  localAppData?: string;
  comspec?: string;
}

function defaultSpawnDetached(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
      });
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

export async function openProviderSetup(
  provider: ProviderId,
  action: ProviderSetupAction,
  resolvedPath: string | undefined,
  deps: OpenProviderSetupDeps = {}
): Promise<{ ok: boolean; error?: string; openedExternal?: boolean }> {
  const plan = buildProviderSetupPlan(provider, action, resolvedPath);
  if (plan.kind === 'error') {
    return { ok: false, error: plan.error };
  }
  if (plan.kind === 'external') {
    if (!deps.openExternal) {
      return { ok: false, error: `Open ${plan.url} in your browser to install Ollama.` };
    }
    try {
      await deps.openExternal(plan.url);
      return { ok: true, openedExternal: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  return openTerminalPlan(plan, deps);
}

/** Runs a terminal plan in a new, visible Windows Terminal tab (or console window). */
export async function openTerminalPlan(
  plan: ProviderSetupPlan,
  deps: OpenProviderSetupDeps = {}
): Promise<{ ok: boolean; error?: string }> {
  if (plan.kind !== 'terminal') return { ok: false, error: 'Nothing to run in a terminal.' };
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') {
    return { ok: false, error: 'One-click terminal setup is currently Windows-only.' };
  }

  const exists = deps.existsSync ?? fs.existsSync;
  const spawnDetached = deps.spawnDetached ?? defaultSpawnDetached;
  const localAppData =
    deps.localAppData ?? (process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'));

  const wtCandidates = [path.join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe'), 'wt.exe'];
  for (const wt of wtCandidates) {
    if (path.isAbsolute(wt) && !exists(wt)) continue;
    if (await spawnDetached(wt, ['new-tab', '--title', plan.title, plan.exe, ...plan.args])) {
      return { ok: true };
    }
  }
  const comspec = deps.comspec ?? (process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe');
  if (await spawnDetached(comspec, ['/c', 'start', plan.title, plan.exe, ...plan.args])) {
    return { ok: true };
  }
  return { ok: false, error: `Could not open a terminal window for ${plan.title}.` };
}
