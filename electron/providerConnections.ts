/**
 * Which providers have an account connected on this PC. Asks each CLI with its own read-only status
 * command (`claude auth status --json`, `agy login --status`; GPT through CodexService's `account/read`).
 * Never reads credential files, never signs anyone in or out, never sends a prompt, and keeps no account
 * details: only a state and the time it was last seen connected (provider-connections.json).
 * What the states mean for the UI is in shared/providerAvailability.ts.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CodexStatus } from '../shared/codex';
import type { ProviderConnection, ProviderConnectionState, ProviderId, ProviderStatus } from '../shared/types';

export interface StatusCommandResult {
  /** Exit code; null when it didn't start or was stopped at the time limit. */
  code: number | null;
  stdout: string;
  stderr: string;
}

interface ProviderBinary {
  path: string;
  version?: string;
  error?: string;
  launch?: { exe: string; prefixArgs: string[] };
}

export interface ProviderConnectionDeps {
  dataDir: string;
  /** CLI detection (CliRunner.getProviderStatuses). */
  getBaseStatuses: (force: boolean) => Promise<ProviderStatus[]>;
  resolveBinary: (provider: ProviderId, force: boolean) => Promise<ProviderBinary | null>;
  getCodexStatus: (force: boolean) => Promise<CodexStatus>;
  /** When this account's quota was last read live (proof of an account when the CLI can't be asked). */
  lastLiveReadingAt?: (provider: ProviderId) => number | undefined;
  /** True when at least one active, usable added Claude profile is signed in (checked when the main login isn't). */
  hasSignedInClaudeProfile?: (force: boolean) => Promise<boolean>;
  /** A connection changed: the full, current status list. */
  onChange?: (statuses: ProviderStatus[]) => void;
  /** A provider that wasn't connected before now is. */
  onConnected?: (provider: ProviderId) => void;
  runCommand?: (exe: string, args: string[], provider: ProviderId) => Promise<StatusCommandResult>;
  now?: () => number;
  /** Pause between checks while a sign-in window is open. */
  watchIntervalMs?: number;
}

type ProbeResult = { state: Extract<ProviderConnectionState, 'connected' | 'signed_out' | 'unverified'>; message?: string };

const RECHECK_MS = 10 * 60_000;
const COMMAND_TIMEOUT_MS = 20_000;
const LIVE_READING_MAX_AGE_MS = 15 * 60_000;
const WATCH_INTERVAL_MS = 5_000;
const WATCH_MAX_MS = 10 * 60_000;
const CACHE_FILE = 'provider-connections.json';

/** Status commands, and the first CLI version that has them: an older one could take the words as a prompt. */
const STATUS_COMMANDS: Partial<Record<ProviderId, { args: string[]; since: string }>> = {
  claude: { args: ['auth', 'status', '--json'], since: '2.1.41' },
  antigravity: { args: ['login', '--status'], since: '1.5.28' },
};

const NOT_CHECKED = "The sign-in couldn't be checked (offline, or the CLI didn't answer).";

export function versionAtLeast(version: string | undefined, min: string): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(version || '');
  if (!m) return false;
  const want = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = Number(m[i + 1]) - want[i];
    if (d !== 0) return d > 0;
  }
  return true;
}

/** `claude auth status --json`: `loggedIn` covers subscriptions, API keys, gateways and cloud providers. */
export function parseClaudeAuthStatus(res: StatusCommandResult): ProbeResult {
  try {
    const loggedIn = (JSON.parse(res.stdout) as { loggedIn?: unknown } | null)?.loggedIn;
    if (loggedIn === true) return { state: 'connected' };
    if (loggedIn === false) return { state: 'signed_out' };
  } catch {
    /* no usable answer */
  }
  return { state: 'unverified', message: NOT_CHECKED };
}

/** `agy login --status`: exit 0 = signed in; exit 1 = signed out, or saved credentials it couldn't verify (offline). */
export function parseAgyLoginStatus(res: StatusCommandResult): ProbeResult {
  if (res.code === 0) return { state: 'connected' };
  const text = `${res.stdout}\n${res.stderr}`;
  if (res.code !== null && /\bnot (?:signed|logged) in\b|\binvalid_grant\b/i.test(text)) return { state: 'signed_out' };
  return { state: 'unverified', message: NOT_CHECKED };
}

export function codexConnectionState(status: Pick<CodexStatus, 'state' | 'message'>): { state: ProviderConnectionState; message?: string } {
  switch (status.state) {
    case 'ok':
      return { state: 'connected' };
    case 'signed_out':
      return { state: 'signed_out' };
    case 'missing':
      return { state: 'not_installed' };
    case 'unknown':
      return { state: 'checking' };
    default:
      return { state: 'unverified', message: status.message };
  }
}

function runStatusCommand(exe: string, args: string[], provider: ProviderId): Promise<StatusCommandResult> {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        exe,
        args,
        {
          timeout: COMMAND_TIMEOUT_MS,
          windowsHide: true,
          shell: false,
          cwd: os.tmpdir(),
          maxBuffer: 256 * 1024,
          // Stops agy's update check from opening a visible console (`true` works; `1` does not).
          env: provider === 'antigravity' ? { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : process.env,
        },
        (err, stdout, stderr) => {
          const code = !err ? 0 : typeof err.code === 'number' && !err.killed ? err.code : null;
          resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') });
        }
      );
      child.stdin?.end();
    } catch {
      resolve({ code: null, stdout: '', stderr: '' });
    }
  });
}

export class ProviderConnectionService {
  private base: ProviderStatus[] = [];
  private readonly connections = new Map<ProviderId, ProviderConnection>();
  /** Survives restarts, so a known account isn't hidden while it is being checked or the PC is offline. */
  private readonly lastConnectedAt: Partial<Record<ProviderId, number>>;
  private refreshInflight: Promise<void> | null = null;
  private refreshedAt = 0;
  private readonly watchers = new Map<ProviderId, NodeJS.Timeout>();
  private readonly now: () => number;
  private readonly run: NonNullable<ProviderConnectionDeps['runCommand']>;

  constructor(private readonly deps: ProviderConnectionDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.run = deps.runCommand ?? runStatusCommand;
    this.lastConnectedAt = this.load();
  }

  /** The latest known list, without checking anything. */
  current(): ProviderStatus[] {
    return this.base.map((s) => {
      const connection = this.connections.get(s.provider);
      return connection ? { ...s, connection } : s;
    });
  }

  /** `force` waits for fresh checks; otherwise answers with what is known and checks in the background when due. */
  async getStatuses(force = false): Promise<ProviderStatus[]> {
    this.setBase(await this.deps.getBaseStatuses(force));
    if (force) await this.refresh(true);
    else if (!this.refreshedAt || this.now() - this.refreshedAt >= RECHECK_MS) void this.refresh(false);
    return this.current();
  }

  /** CodexService reported a new status (it checks on its own schedule too). */
  applyCodexStatus(status: Pick<CodexStatus, 'state' | 'message'>): void {
    const { state, message } = codexConnectionState(status);
    this.set('codex', state, message);
  }

  /** Re-checks one provider now (e.g. after an added Claude profile changed). */
  async refreshProvider(provider: ProviderId, force = true): Promise<ProviderStatus[]> {
    await this.checkOne(provider, force);
    return this.current();
  }

  /**
   * A live quota reading from this PC's own login proves the primary account is connected right now
   * (recovers immediately if an earlier auth check timed out or ran mid-token-renewal).
   */
  noteLiveReading(provider: ProviderId): void {
    const cur = this.connections.get(provider);
    if (cur?.state === 'connected' && !cur.viaAddedProfile) {
      this.lastConnectedAt[provider] = this.now();
      return;
    }
    this.set(provider, 'connected', undefined, false);
  }

  /** After a setup window opened: check that provider every few seconds until it connects (at most 10 minutes). */
  watch(provider: ProviderId): void {
    if (provider === 'ollama' || provider === 'gemini') return;
    const until = this.now() + WATCH_MAX_MS;
    const tick = (): void => {
      clearTimeout(this.watchers.get(provider));
      const timer = setTimeout(() => {
        void this.checkOne(provider)
          .catch(() => {})
          .then(() => {
            if (this.watchers.get(provider) !== timer) return; // stopped, or restarted by a newer window
            if (this.connections.get(provider)?.state === 'connected' || this.now() >= until) this.watchers.delete(provider);
            else tick();
          });
      }, this.deps.watchIntervalMs ?? WATCH_INTERVAL_MS);
      timer.unref?.();
      this.watchers.set(provider, timer);
    };
    tick();
  }

  dispose(): void {
    for (const t of this.watchers.values()) clearTimeout(t);
    this.watchers.clear();
  }

  // -------------------------------------------------------------------------------------------

  private refresh(force: boolean): Promise<void> {
    if (this.refreshInflight) return this.refreshInflight;
    this.refreshInflight = Promise.all([this.probe('claude', force), this.probe('antigravity', force), this.checkCodex(force)])
      .then(() => {
        this.refreshedAt = this.now();
      })
      .finally(() => {
        this.refreshInflight = null;
      });
    return this.refreshInflight;
  }

  private async checkOne(provider: ProviderId, force = true): Promise<void> {
    if (provider === 'codex') await this.checkCodex(true);
    const bin = await this.deps.resolveBinary(provider, true);
    const known = this.base.find((s) => s.provider === provider);
    if (bin?.launch && !known?.available) this.setBase(await this.deps.getBaseStatuses(true));
    if (provider !== 'codex') await this.probe(provider, force);
  }

  private async checkCodex(force: boolean): Promise<void> {
    try {
      this.applyCodexStatus(await this.deps.getCodexStatus(force));
    } catch {
      this.set('codex', 'unverified', NOT_CHECKED);
    }
  }

  private async probe(provider: ProviderId, force = false): Promise<void> {
    const command = STATUS_COMMANDS[provider];
    if (!command) return;
    const bin = await this.deps.resolveBinary(provider, false).catch(() => null);
    if (!bin) {
      this.set(provider, 'not_installed');
      return;
    }
    if (!bin.launch) {
      this.set(provider, 'unverified', bin.error);
      return;
    }
    const supportsStatus = versionAtLeast(bin.version, command.since);
    let result: ProbeResult;
    if (!supportsStatus) {
      result = { state: 'unverified', message: 'This CLI version has no sign-in check. Update the CLI.' };
    } else {
      const res = await this.run(bin.launch.exe, [...bin.launch.prefixArgs, ...command.args], provider);
      result = provider === 'claude' ? parseClaudeAuthStatus(res) : parseAgyLoginStatus(res);
    }
    if (result.state === 'unverified') {
      const readAt = this.deps.lastLiveReadingAt?.(provider);
      if (readAt && this.now() - readAt < LIVE_READING_MAX_AGE_MS) result = { state: 'connected' };
    }
    let viaAddedProfile = false;
    if (provider === 'claude' && result.state !== 'connected' && supportsStatus && this.deps.hasSignedInClaudeProfile) {
      const addedConnected = await this.deps.hasSignedInClaudeProfile(force).catch(() => false);
      if (addedConnected) {
        result = { state: 'connected' };
        viaAddedProfile = true;
      }
    }
    this.set(provider, result.state, result.message, viaAddedProfile);
  }

  /** CLI detection results: what is missing is known at once, what is found still has to be asked. */
  private setBase(statuses: ProviderStatus[]): void {
    this.base = statuses;
    for (const s of statuses) {
      const cur = this.connections.get(s.provider)?.state;
      if (s.provider === 'ollama') {
        // No account: "configured" means its CLI or API key is there; the server being off is temporary.
        this.set('ollama', s.available ? 'connected' : s.path || s.keyFound ? 'unverified' : 'not_installed');
      } else if (s.provider === 'codex') {
        if (!cur) this.set('codex', s.path || s.available ? 'checking' : 'not_installed'); // CodexService says the rest
      } else if (!s.path && !s.available) {
        this.set(s.provider, 'not_installed');
      } else if (!cur || cur === 'not_installed') {
        this.set(s.provider, 'checking');
      }
    }
  }

  private set(provider: ProviderId, state: ProviderConnectionState, message?: string, viaAddedProfile = false): void {
    const prev = this.connections.get(provider);
    // A check that got no answer doesn't undo a definite "signed out".
    if (state === 'unverified' && prev?.state === 'signed_out') return;
    const knownBefore = this.lastConnectedAt[provider];
    if (state === 'connected') this.lastConnectedAt[provider] = this.now();
    else if (state === 'signed_out') delete this.lastConnectedAt[provider];
    const lastConnectedAt = this.lastConnectedAt[provider];
    const nextVia = state === 'connected' && viaAddedProfile ? true : undefined;
    this.connections.set(provider, {
      state,
      checkedAt: this.now(),
      ...(lastConnectedAt !== undefined ? { lastConnectedAt } : {}),
      ...(message ? { message } : {}),
      ...(nextVia ? { viaAddedProfile: true } : {}),
    });
    if ((knownBefore === undefined) !== (lastConnectedAt === undefined)) this.save();
    if (prev?.state === state && prev.message === message && prev.viaAddedProfile === nextVia) return;
    if (this.base.length > 0) this.deps.onChange?.(this.current());
    if (state === 'connected' && (knownBefore === undefined || (prev?.viaAddedProfile === true && !nextVia))) {
      this.deps.onConnected?.(provider);
    }
  }

  private load(): Partial<Record<ProviderId, number>> {
    const file = path.join(this.deps.dataDir, CACHE_FILE);
    try {
      if (fs.existsSync(file)) {
        const raw = (JSON.parse(fs.readFileSync(file, 'utf8')) as { lastConnectedAt?: Record<string, unknown> })?.lastConnectedAt;
        return Object.fromEntries(Object.entries(raw ?? {}).filter(([, at]) => typeof at === 'number'));
      }
    } catch {
      /* unreadable: start from the readings below */
    }
    // First run with this file: accounts whose quota was read live before count as known until checked.
    const seed: Partial<Record<ProviderId, number>> = {};
    for (const p of ['claude', 'antigravity', 'codex'] as const) {
      const at = this.deps.lastLiveReadingAt?.(p);
      if (at) seed[p] = at;
    }
    return seed;
  }

  private save(): void {
    const file = path.join(this.deps.dataDir, CACHE_FILE);
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ lastConnectedAt: this.lastConnectedAt }), 'utf8');
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      /* only costs a "checking" moment at the next start */
    }
  }
}
