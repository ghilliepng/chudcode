/**
 * The user's added Claude accounts (see shared/claudeAccounts.ts): add, sign in, sign out, remove,
 * status and plan limits. Everything goes through the unmodified Claude Code CLI:
 *   - sign-in:  `claude auth login` in a visible terminal the user completes themselves
 *   - identity: `claude auth status --json`
 *   - sign-out: `claude auth logout`
 *   - limits:   the CLI's `get_usage` control request (no model turn)
 * No credential file is opened here, and no CLI output is logged.
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AppSettings,
  ClaudeAccountAction,
  ClaudeAccountResult,
  ClaudeAccountProfile,
  ClaudeAccountView,
  ClaudeUsageSnapshot,
  Session,
} from '../shared/types';
import {
  CLAUDE_CREDENTIAL_ENV_PATTERN,
  MAIN_CLAUDE_ACCOUNT,
  MAIN_CLAUDE_ACCOUNT_LABEL,
  MAX_CLAUDE_ACCOUNTS,
  activeClaudeAccounts,
  canChangeClaudeAccount,
  claudeAccountEnv,
  claudeAccountProblem,
  claudeAccountProfiles,
  cleanClaudeAccountLabel,
  findClaudeAccount,
  parseClaudeAuthStatus,
  type ClaudeAuthStatus,
} from '../shared/claudeAccounts';
import { NoClaudePlanLimitsError, normalizeUsage, staleClaudeUsage } from '../src/services/claudeUsage';
import { isUncPath, isWithinRoot, normFsPath } from './mainSecurity';
import { openTerminalPlan, type ProviderSetupPlan } from './providerSetup';

export interface ClaudeLaunch {
  exe: string;
  prefixArgs: string[];
}

const STATUS_TIMEOUT_MS = 30_000;
const STATUS_TTL_MS = 60_000;
const USAGE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 20_000;
const MAX_PROBE_LINE = 1_000_000;

export interface ClaudeAccountsDeps {
  dataDir: string;
  getSettings: () => AppSettings;
  updateSettings: (patch: Partial<AppSettings>) => unknown;
  /** Chats, without their messages. */
  sessions: () => Session[];
  getSession: (id: string) => Session | undefined;
  isBusy: (sessionId: string) => boolean;
  /** Close an idle Claude process, so a signed-out or removed account keeps nothing running. */
  releaseIdle: (sessionId: string) => unknown;
  saveSession: (session: Session) => void;
  resolveLaunch: () => Promise<ClaudeLaunch | null>;
  /** `get_usage` from an idle chat process of this account, or null. */
  liveUsage: (accountId: string) => Promise<unknown>;
  /** Accounts changed. Holds emails: only ever sent to the app's own windows. */
  onChanged: () => void;
  // Test seams.
  runAuth?: (launch: ClaudeLaunch, args: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string }>;
  openTerminal?: (plan: ProviderSetupPlan) => Promise<{ ok: boolean; error?: string }>;
  probeUsage?: (launch: ClaudeLaunch, env: NodeJS.ProcessEnv, cwd: string) => Promise<unknown>;
  baseEnv?: () => NodeJS.ProcessEnv;
  now?: () => number;
}

/** PowerShell ends a single-quoted string at curly quotes as well as at '. */
function psQuote(value: string): string {
  return `'${value.replace(/['‘’‚‛]/g, '$&$&')}'`;
}

/**
 * The terminal that runs Claude Code's own sign-in for one account folder. The folder is set inside the
 * script because Windows Terminal starts tabs from its own environment, and the script is encoded
 * because Windows Terminal reads `;` in arguments as "next command".
 */
export function buildClaudeLoginPlan(launch: ClaudeLaunch, configDir: string): ProviderSetupPlan {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `Get-ChildItem Env: | Where-Object { $_.Name -match ${psQuote(CLAUDE_CREDENTIAL_ENV_PATTERN)} } | ForEach-Object { Remove-Item -LiteralPath ('Env:' + $_.Name) }`,
    `$env:CLAUDE_CONFIG_DIR = ${psQuote(configDir)}`,
    "$ErrorActionPreference = 'Continue'",
    `& ${[launch.exe, ...launch.prefixArgs, 'auth', 'login', '--claudeai'].map(psQuote).join(' ')}`,
    "Write-Host ''",
    "Write-Host 'When sign-in is done, close this window and press Check in Chud Code.'",
  ].join('\n');
  return {
    kind: 'terminal',
    exe: 'powershell.exe',
    args: ['-NoLogo', '-NoExit', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    title: 'Claude sign-in',
  };
}

function defaultRunAuth(launch: ClaudeLaunch, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      launch.exe,
      [...launch.prefixArgs, ...args],
      { env, cwd: os.homedir(), windowsHide: true, timeout: STATUS_TIMEOUT_MS, maxBuffer: 256 * 1024 },
      (err, stdout) => {
        const code = err ? (err as { code?: unknown }).code : 0;
        // `auth status` exits 1 when signed out: that is an answer, not a failure.
        if (typeof code === 'number') resolve({ code, stdout: String(stdout) });
        // The error's own text repeats the command line; keep it out of the UI.
        else reject(new Error("Claude Code didn't answer."));
      }
    );
  });
}

/**
 * Asks a short-lived Claude process for the account's plan limits. No user message is written, so no
 * model turn runs; settings, hooks and MCP servers stay off. Resolves with `rate_limits`, null when this
 * login has none.
 */
export function probeClaudeUsage(launch: ClaudeLaunch, env: NodeJS.ProcessEnv, cwd: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      launch.exe,
      [
        ...launch.prefixArgs,
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--no-session-persistence',
        '--strict-mcp-config',
        '--setting-sources=',
      ],
      { env, cwd, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] }
    );
    let settled = false;
    let buf = '';
    const finish = (error: Error | null, value?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // With stdin closed the CLI leaves by itself; the kill is for one that doesn't.
      child.stdin.end();
      setTimeout(() => {
        if (child.exitCode === null) child.kill();
      }, 2000).unref();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('Claude Code took too long to report plan limits.')), timeoutMs);
    child.once('error', () => finish(new Error("Claude Code couldn't be started.")));
    child.once('close', () => finish(new Error('Claude Code closed before it reported plan limits.')));
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let ev: { type?: string; response?: { subtype?: string; request_id?: string; response?: unknown } };
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev?.type !== 'control_response' || ev.response?.request_id !== 'chud-usage') continue;
        if (ev.response.subtype !== 'success') finish(new Error("This version of Claude Code can't report plan limits."));
        else {
          const reply = ev.response.response as { rate_limits?: unknown; rate_limits_available?: unknown } | null;
          // "No limits for this login" is an answer; anything else without limits is a failed reading.
          if (reply?.rate_limits || reply?.rate_limits_available === false) finish(null, reply.rate_limits ?? null);
          else finish(new Error("Claude Code couldn't read plan limits right now."));
        }
        return;
      }
      if (buf.length > MAX_PROBE_LINE) finish(new Error('Claude Code sent an unexpected reply.'));
    });
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'chud-usage', request: { subtype: 'get_usage' } }) + '\n');
  });
}

export class ClaudeAccountsService {
  private readonly statuses = new Map<string, { at: number; status: ClaudeAuthStatus | null; error?: string }>();
  private readonly statusInflight = new Map<string, Promise<void>>();
  private readonly usage = new Map<string, { at: number; snapshot?: ClaudeUsageSnapshot; error?: Error }>();
  private readonly usageInflight = new Map<string, Promise<ClaudeUsageSnapshot>>();

  constructor(private readonly deps: ClaudeAccountsDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private baseEnv(): NodeJS.ProcessEnv {
    return this.deps.baseEnv?.() ?? process.env;
  }

  /** The folder Claude Code uses without us: never offered as an added account. */
  private mainConfigDir(): string {
    return this.baseEnv().CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude');
  }

  private envFor(account: ClaudeAccountProfile | null): NodeJS.ProcessEnv {
    return account ? claudeAccountEnv(this.baseEnv(), account.configDir) : { ...this.baseEnv() };
  }

  private patchAccount(id: string, patch: Partial<ClaudeAccountProfile>): void {
    this.deps.updateSettings({
      claudeAccounts: claudeAccountProfiles(this.deps.getSettings()).map((a) => (a.id === id ? { ...a, ...patch } : a)),
    });
  }

  private boundSessions(id: string): Session[] {
    return this.deps.sessions().filter((s) => s && s.claudeAccountId === id);
  }

  private busyCount(id: string): number {
    return this.boundSessions(id).filter((s) => s.provider === 'claude' && this.deps.isBusy(s.id)).length;
  }

  private busyError(id: string, what: string): string | null {
    const n = this.busyCount(id);
    return n > 0 ? `${n} chat${n === 1 ? ' is' : 's are'} running on this account. Stop ${n === 1 ? 'it' : 'them'} before you ${what}.` : null;
  }

  private forget(id: string): void {
    this.statuses.delete(id);
    this.usage.delete(id);
  }

  // ── status ─────────────────────────────────────────────────────────────

  private refreshStatus(id: string): Promise<void> {
    const running = this.statusInflight.get(id);
    if (running) return running;
    const run = this.readStatus(id).finally(() => this.statusInflight.delete(id));
    this.statusInflight.set(id, run);
    return run;
  }

  private async readStatus(id: string): Promise<void> {
    const account = id === MAIN_CLAUDE_ACCOUNT ? null : findClaudeAccount(this.deps.getSettings(), id);
    if (account === undefined) return;
    const set = (status: ClaudeAuthStatus | null, error?: string): void => {
      this.statuses.set(id, { at: this.now(), status, error });
    };
    try {
      const launch = await this.deps.resolveLaunch();
      if (!launch) return set(null, 'Claude Code was not found on this PC.');
      const { stdout } = await (this.deps.runAuth ?? defaultRunAuth)(launch, ['auth', 'status', '--json'], this.envFor(account));
      const status = parseClaudeAuthStatus(stdout);
      if (!status) return set(null, "Claude Code's sign-in status could not be read. Update Claude Code and check again.");
      if (account && status.configDirectory && normFsPath(status.configDirectory) !== normFsPath(account.configDir)) {
        // Something (e.g. managed settings) sends the CLI to another folder: its login is not this account's.
        return set(null, "Claude Code used a different folder than this account's, so the account can't be kept separate.");
      }
      set(status);
      if (account && status.loggedIn && status.email) this.noteEmail(account.id, status.email);
    } catch (err) {
      set(null, err instanceof Error ? err.message : "Claude Code didn't answer.");
    }
  }

  /** Remembers whose account this is; another email later has to be confirmed before chats continue. */
  private noteEmail(id: string, email: string): void {
    const account = findClaudeAccount(this.deps.getSettings(), id);
    if (!account) return;
    if (!account.email) this.patchAccount(id, { email, pendingEmail: undefined });
    else if (account.email.toLowerCase() === email.toLowerCase()) {
      if (account.pendingEmail) this.patchAccount(id, { pendingEmail: undefined });
    } else if (account.pendingEmail !== email) this.patchAccount(id, { pendingEmail: email });
  }

  async list(force = false): Promise<ClaudeAccountView[]> {
    const ids = [MAIN_CLAUDE_ACCOUNT, ...activeClaudeAccounts(this.deps.getSettings()).map((a) => a.id)];
    await Promise.all(
      ids.map((id) => {
        const cached = this.statuses.get(id);
        return !force && cached && this.now() - cached.at < STATUS_TTL_MS ? undefined : this.refreshStatus(id);
      })
    );
    return this.views();
  }

  /**
   * True when at least one active, usable added Claude profile is currently signed in.
   * Checks only added profiles (never redundantly re-probing this PC's own `~/.claude` login).
   */
  async hasSignedInAddedAccount(force = false): Promise<boolean> {
    const added = activeClaudeAccounts(this.deps.getSettings());
    if (added.length === 0) return false;
    await Promise.all(
      added.map((a) => {
        const cached = this.statuses.get(a.id);
        return !force && cached && this.now() - cached.at < STATUS_TTL_MS ? undefined : this.refreshStatus(a.id);
      })
    );
    return activeClaudeAccounts(this.deps.getSettings()).some((a) => {
      if (a.pendingEmail) return false;
      return this.statuses.get(a.id)?.status?.loggedIn === true;
    });
  }

  private views(): ClaudeAccountView[] {
    const settings = this.deps.getSettings();
    const defaultId = settings.defaultClaudeAccountId || MAIN_CLAUDE_ACCOUNT;
    const describe = (id: string): Pick<ClaudeAccountView, 'state' | 'email' | 'orgName' | 'plan' | 'authMethod' | 'error'> => {
      const cached = this.statuses.get(id);
      if (!cached) return { state: 'unknown' };
      if (!cached.status) return { state: 'error', error: cached.error };
      const s = cached.status;
      if (!s.loggedIn) return { state: 'signed_out' };
      return { state: 'signed_in', email: s.email, orgName: s.orgName, plan: s.subscriptionType, authMethod: s.authMethod };
    };
    const out: ClaudeAccountView[] = [
      {
        id: MAIN_CLAUDE_ACCOUNT,
        label: MAIN_CLAUDE_ACCOUNT_LABEL,
        main: true,
        isDefault: defaultId === MAIN_CLAUDE_ACCOUNT,
        configDir: this.mainConfigDir(),
        chats: 0,
        ...describe(MAIN_CLAUDE_ACCOUNT),
      },
    ];
    for (const a of claudeAccountProfiles(settings)) {
      out.push({
        id: a.id,
        label: a.label,
        main: false,
        isDefault: defaultId === a.id,
        configDir: a.configDir,
        chats: this.boundSessions(a.id).length,
        ...(a.removedAt ? { state: 'unknown' as const, removed: true } : describe(a.id)),
        ...(a.pendingEmail ? { loginChanged: { from: a.email || '', to: a.pendingEmail } } : {}),
      });
    }
    // The same login twice gives one shared limit, not two: say so.
    for (const v of out) {
      const twin = v.email && out.find((o) => o !== v && o.email?.toLowerCase() === v.email?.toLowerCase() && o.orgName === v.orgName);
      if (twin && !v.main) v.sameLoginAs = twin.label;
    }
    return out;
  }

  // ── limits ─────────────────────────────────────────────────────────────

  /** `get_usage` for this PC's own login, for src/services/claudeUsage. */
  async probeMainUsage(): Promise<unknown> {
    const launch = await this.deps.resolveLaunch();
    if (!launch) throw new Error('Claude Code was not found on this PC.');
    return (this.deps.probeUsage ?? probeClaudeUsage)(launch, this.envFor(null), this.deps.dataDir);
  }

  /**
   * Plan limits of one added account. Never falls back to another account's numbers. When the CLI can't
   * answer, resolves with this account's last reading marked 'cached' for a few minutes, unless forced.
   */
  getUsage(id: string, force = false): Promise<ClaudeUsageSnapshot> {
    const problem = claudeAccountProblem(this.deps.getSettings(), id);
    if (problem) return Promise.reject(new Error(problem));
    const cached = this.usage.get(id);
    if (!force && cached && this.now() - cached.at < USAGE_TTL_MS) {
      return cached.error ? this.lastUsageOr(id, cached.error) : Promise.resolve(cached.snapshot!);
    }
    const run = this.usageInflight.get(id) ?? this.startUsage(id);
    return force ? run : run.catch((err: Error) => this.lastUsageOr(id, err));
  }

  private lastUsageOr(id: string, error: Error): Promise<ClaudeUsageSnapshot> {
    const snapshot = this.usage.get(id)?.snapshot;
    const stale = snapshot && staleClaudeUsage(snapshot, this.now());
    return stale ? Promise.resolve(stale) : Promise.reject(error);
  }

  private startUsage(id: string): Promise<ClaudeUsageSnapshot> {
    const run = this.readUsage(id)
      .then(
        (snapshot) => {
          this.usage.set(id, { at: this.now(), snapshot });
          return snapshot;
        },
        (err: unknown) => {
          const error = err instanceof Error ? err : new Error(String(err));
          const snapshot = error instanceof NoClaudePlanLimitsError ? undefined : this.usage.get(id)?.snapshot;
          this.usage.set(id, { at: this.now(), error, snapshot });
          throw error;
        }
      )
      .finally(() => this.usageInflight.delete(id));
    this.usageInflight.set(id, run);
    return run;
  }

  private async readUsage(id: string): Promise<ClaudeUsageSnapshot> {
    const account = findClaudeAccount(this.deps.getSettings(), id)!;
    let limits = normalizeUsage(await this.deps.liveUsage(id).catch(() => null));
    if (limits.length === 0) {
      const launch = await this.deps.resolveLaunch();
      if (!launch) throw new Error('Claude Code was not found on this PC.');
      fs.mkdirSync(account.configDir, { recursive: true });
      limits = normalizeUsage(await (this.deps.probeUsage ?? probeClaudeUsage)(launch, this.envFor(account), account.configDir));
    }
    if (limits.length === 0) {
      throw new NoClaudePlanLimitsError(`Claude Code reported no plan limits for "${account.label}". Check that it is signed in with a Claude subscription.`);
    }
    return { ok: true, source: 'live', fetchedAt: new Date(this.now()).toISOString(), limits };
  }

  // ── actions ────────────────────────────────────────────────────────────

  /** `existingDir` comes from the folder dialog in the main process, never from the renderer. */
  async act(action: ClaudeAccountAction, existingDir?: string): Promise<ClaudeAccountResult> {
    const error = await this.run(action, existingDir);
    if (!error) this.deps.onChanged();
    return { ok: !error, ...(error ? { error } : {}), accounts: this.views() };
  }

  private async run(action: ClaudeAccountAction, existingDir?: string): Promise<string | null> {
    const settings = this.deps.getSettings();
    if (action.type === 'add') return this.add(action.label, existingDir);
    if (action.type === 'set-default' && action.id === MAIN_CLAUDE_ACCOUNT) {
      this.deps.updateSettings({ defaultClaudeAccountId: undefined });
      return null;
    }
    if (action.id === MAIN_CLAUDE_ACCOUNT) return "This PC's own Claude login is managed in Claude Code.";
    const account = findClaudeAccount(settings, action.id);
    if (!account) return 'That Claude account no longer exists.';
    if (account.removedAt && action.type === 'remove') {
      if (this.boundSessions(account.id).length > 0) return 'Chats still belong to this account.';
      this.deps.updateSettings({ claudeAccounts: claudeAccountProfiles(settings).filter((a) => a.id !== account.id) });
      return null;
    }
    if (account.removedAt && action.type !== 'restore') return 'Restore this account first.';

    switch (action.type) {
      case 'rename': {
        const label = cleanClaudeAccountLabel(action.label);
        if (!label) return 'Give the account a name.';
        if (this.labelTaken(label, account.id)) return 'Another account already has that name.';
        this.patchAccount(account.id, { label });
        return null;
      }
      case 'set-default': {
        const problem = claudeAccountProblem(settings, account.id);
        if (problem) return problem;
        this.deps.updateSettings({ defaultClaudeAccountId: account.id });
        return null;
      }
      case 'login':
        return this.login(account);
      case 'logout':
        return this.logout(account);
      case 'confirm-login':
        if (account.pendingEmail) this.patchAccount(account.id, { email: account.pendingEmail, pendingEmail: undefined });
        this.usage.delete(account.id);
        return null;
      case 'remove':
        return this.remove(account);
      case 'restore':
        if (this.labelTaken(account.label, account.id)) return 'Another account already has that name. Rename it first.';
        if (activeClaudeAccounts(settings).length >= MAX_CLAUDE_ACCOUNTS) return `Chud Code keeps up to ${MAX_CLAUDE_ACCOUNTS} added accounts.`;
        this.forget(account.id);
        this.patchAccount(account.id, { removedAt: undefined });
        return null;
    }
  }

  private labelTaken(label: string, exceptId?: string): boolean {
    const wanted = label.toLowerCase();
    return (
      wanted === MAIN_CLAUDE_ACCOUNT_LABEL.toLowerCase() ||
      activeClaudeAccounts(this.deps.getSettings()).some((a) => a.id !== exceptId && a.label.toLowerCase() === wanted)
    );
  }

  private add(rawLabel: unknown, existingDir?: string): string | null {
    const settings = this.deps.getSettings();
    const label = cleanClaudeAccountLabel(rawLabel);
    if (!label) return 'Give the account a name.';
    if (this.labelTaken(label)) return 'Another account already has that name.';
    if (activeClaudeAccounts(settings).length >= MAX_CLAUDE_ACCOUNTS) return `Chud Code keeps up to ${MAX_CLAUDE_ACCOUNTS} added accounts.`;
    const id = crypto.randomUUID();
    let configDir = path.join(this.deps.dataDir, 'claude-accounts', id);
    if (existingDir) {
      const problem = this.existingDirProblem(existingDir);
      if (problem) return problem;
      configDir = path.resolve(existingDir);
    } else {
      fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    }
    const profile: ClaudeAccountProfile = { id, label, configDir, managed: !existingDir, createdAt: this.now() };
    this.deps.updateSettings({ claudeAccounts: [...claudeAccountProfiles(settings), profile] });
    return null;
  }

  private existingDirProblem(dir: string): string | null {
    if (!path.isAbsolute(dir) || isUncPath(dir)) return 'Pick a folder on this PC.';
    let real: string;
    try {
      real = fs.realpathSync.native(dir);
      if (!fs.statSync(real).isDirectory()) return 'Pick a folder.';
    } catch {
      return "That folder can't be read.";
    }
    const same = (other: string): boolean => {
      try {
        return normFsPath(fs.realpathSync.native(other)) === normFsPath(real);
      } catch {
        return normFsPath(other) === normFsPath(real);
      }
    };
    const realHome = (() => {
      try {
        return fs.realpathSync.native(os.homedir());
      } catch {
        return os.homedir();
      }
    })();
    if (same(this.mainConfigDir()) || same(path.join(os.homedir(), '.claude'))) return "That is this PC's own Claude login. It is already in the list.";
    if (isWithinRoot(realHome, real)) return "Pick the account's own Claude config folder, not a folder that contains your profile.";
    const owner = claudeAccountProfiles(this.deps.getSettings()).find((a) => same(a.configDir));
    if (owner) return owner.removedAt ? `That folder belongs to the removed account "${owner.label}". Restore it instead.` : `That folder already belongs to "${owner.label}".`;
    return null;
  }

  private async login(account: ClaudeAccountProfile): Promise<string | null> {
    const busy = this.busyError(account.id, 'sign in again');
    if (busy) return busy;
    const launch = await this.deps.resolveLaunch();
    if (!launch) return 'Claude Code was not found on this PC. Install it under Providers first.';
    fs.mkdirSync(account.configDir, { recursive: true });
    this.releaseAll(account.id);
    this.forget(account.id);
    const res = await (this.deps.openTerminal ?? openTerminalPlan)(buildClaudeLoginPlan(launch, account.configDir));
    return res.ok ? null : `${res.error || 'Could not open a terminal.'} You can also run "claude auth login" yourself with CLAUDE_CONFIG_DIR set to ${account.configDir}`;
  }

  private async logout(account: ClaudeAccountProfile): Promise<string | null> {
    const busy = this.busyError(account.id, 'sign out');
    if (busy) return busy;
    const launch = await this.deps.resolveLaunch();
    if (!launch) return 'Claude Code was not found on this PC.';
    this.releaseAll(account.id);
    try {
      const { code } = await (this.deps.runAuth ?? defaultRunAuth)(launch, ['auth', 'logout'], this.envFor(account));
      if (code !== 0) return "Claude Code couldn't sign this account out.";
    } catch {
      return "Claude Code couldn't sign this account out.";
    } finally {
      this.forget(account.id);
    }
    return null;
  }

  /**
   * Chats keep pointing at a removed account (and refuse to run) instead of moving to another login.
   * Its folder, which holds their history, is left on disk. A folder Chud Code made is signed out; one
   * the user brought may be in use in a terminal, so its login is left alone.
   */
  private async remove(account: ClaudeAccountProfile): Promise<string | null> {
    const busy = this.busyError(account.id, 'remove it');
    if (busy) return busy;
    if (account.managed && fs.existsSync(account.configDir)) {
      const failed = await this.logout(account);
      if (failed) return `Not removed: ${failed}`;
    }
    this.releaseAll(account.id);
    this.forget(account.id);
    const settings = this.deps.getSettings();
    const keep = this.boundSessions(account.id).length > 0;
    const profiles = claudeAccountProfiles(settings);
    this.deps.updateSettings({
      claudeAccounts: keep ? profiles.map((a) => (a.id === account.id ? { ...a, removedAt: this.now() } : a)) : profiles.filter((a) => a.id !== account.id),
      ...(settings.defaultClaudeAccountId === account.id ? { defaultClaudeAccountId: undefined } : {}),
    });
    return null;
  }

  private releaseAll(id: string): void {
    for (const s of this.boundSessions(id)) this.deps.releaseIdle(s.id);
  }

  /** Moves a chat that has not started yet to another account. */
  setSessionAccount(sessionId: string, id: string): { ok: boolean; error?: string } {
    const session = this.deps.getSession(sessionId);
    if (!session) return { ok: false, error: 'Session not found.' };
    if (!canChangeClaudeAccount(session) || this.deps.isBusy(sessionId)) {
      return { ok: false, error: 'This chat already started on its account. Start a new chat to use another one.' };
    }
    const next = id === MAIN_CLAUDE_ACCOUNT ? undefined : id;
    const problem = claudeAccountProblem(this.deps.getSettings(), next);
    if (problem) return { ok: false, error: problem };
    if (next) session.claudeAccountId = next;
    else delete session.claudeAccountId;
    this.deps.saveSession(session);
    return { ok: true };
  }
}

/** Renderer input for `claude-accounts:act`, checked field by field. */
export function parseClaudeAccountAction(raw: unknown): ClaudeAccountAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.type === 'add') return typeof r.label === 'string' ? { type: 'add', label: r.label, existingFolder: r.existingFolder === true } : null;
  if (typeof r.id !== 'string' || !r.id || r.id.length > 64) return null;
  if (r.type === 'rename') return typeof r.label === 'string' ? { type: 'rename', id: r.id, label: r.label } : null;
  const simple = ['login', 'logout', 'remove', 'restore', 'set-default', 'confirm-login'] as const;
  const type = simple.find((t) => t === r.type);
  return type ? { type, id: r.id } : null;
}
