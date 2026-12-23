/**
 * Asks the installed Claude Code which account and plan are signed in (`claude auth status --json`:
 * no model turn, no credentials read here), and hands the user over to Claude's own page for limit
 * resets. Chud Code never uses a reset: outside Claude's own apps there is no supported way to.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import {
  CLAUDE_RESET_PAGE_URL,
  claudeResetAvailability,
  claudeResetView,
  parseClaudeAuthStatus,
  unavailableClaudePlan,
  type ClaudePlanSnapshot,
  type OpenClaudeResetPageResult,
} from '../shared/claudePlan';
import type { ClaudeUsageSnapshot } from '../shared/types';

const PLAN_TTL_MS = 5 * 60_000;
const RETRY_AFTER_FAILURE_MS = 60_000;
/** An older reading than this is dropped rather than shown as "last known". */
const STALE_MAX_AGE_MS = 24 * 60 * 60_000;
const AUTH_STATUS_TIMEOUT_MS = 15_000;

export interface ClaudeLaunch {
  exe: string;
  prefixArgs: string[];
}

/** Resolves with the CLI's JSON report; rejects when it can't be run or prints anything else. */
export function runClaudeAuthStatus(launch: ClaudeLaunch | null): Promise<unknown> {
  if (!launch) return Promise.reject(new Error('Claude Code was not found.'));
  return new Promise((resolve, reject) => {
    execFile(
      launch.exe,
      [...launch.prefixArgs, 'auth', 'status', '--json'],
      { cwd: os.homedir(), windowsHide: true, timeout: AUTH_STATUS_TIMEOUT_MS, maxBuffer: 256 * 1024 },
      (_err, stdout) => {
        // The exit code is ignored: signed out may count as a failure yet still print the report.
        // The output names the account, so it stays out of error messages.
        try {
          resolve(JSON.parse(String(stdout)));
        } catch {
          reject(new Error('Claude Code did not report its sign-in status.'));
        }
      }
    );
  });
}

export interface ClaudePlanServiceDeps {
  readAuthStatus: () => Promise<unknown>;
  refreshUsage: () => Promise<ClaudeUsageSnapshot>;
  openExternal: (url: string) => Promise<void>;
  /** Another login than at the last check: its limits are not the ones on screen. */
  onAccountChanged?: () => void;
  now?: () => number;
}

const accountKeyOf = (identity: string): string =>
  crypto.createHash('sha256').update(identity).digest('hex').slice(0, 24);

export class ClaudePlanService {
  private last: ClaudePlanSnapshot | null = null;
  private failedAt = 0;
  private inflight: Promise<ClaudePlanSnapshot> | null = null;

  constructor(private readonly deps: ClaudePlanServiceDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  get(force = false): Promise<ClaudePlanSnapshot> {
    if (this.inflight) return this.inflight;
    if (!force) {
      const now = this.now();
      if (this.failedAt) {
        if (now - this.failedAt < RETRY_AFTER_FAILURE_MS) return Promise.resolve(this.afterFailure());
      } else if (this.last && now - this.last.fetchedAt < PLAN_TTL_MS) {
        return Promise.resolve(this.last);
      }
    }
    this.inflight = this.read().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async read(): Promise<ClaudePlanSnapshot> {
    try {
      const snapshot = parseClaudeAuthStatus(await this.deps.readAuthStatus(), this.now(), accountKeyOf);
      if (!snapshot) throw new Error('Unrecognised sign-in report.');
      const changed = this.last !== null && this.last.accountKey !== snapshot.accountKey;
      this.last = snapshot;
      this.failedAt = 0;
      if (changed) this.deps.onAccountChanged?.();
      return snapshot;
    } catch {
      this.failedAt = this.now();
      return this.afterFailure();
    }
  }

  private afterFailure(): ClaudePlanSnapshot {
    if (!this.last || this.now() - this.last.fetchedAt > STALE_MAX_AGE_MS) return unavailableClaudePlan();
    return { ...this.last, stale: true };
  }

  /**
   * Opens Claude's usage page after the user picked the account and confirmed. The account is read
   * again first, so a sign-in change since the dialog opened stops it.
   */
  async openResetPage(raw: unknown): Promise<OpenClaudeResetPageResult> {
    const req = (raw && typeof raw === 'object' ? raw : {}) as { accountKey?: unknown; confirmed?: unknown };
    if (req.confirmed !== true) return { ok: false, error: 'This needs your confirmation first.' };
    if (typeof req.accountKey !== 'string' || !req.accountKey) return { ok: false, error: 'Choose the account first.' };
    // A check already running may have started before a sign-in change.
    if (this.inflight) await this.inflight;
    const plan = await this.get(true);
    if (plan.stale) return { ok: false, error: 'Couldn’t check which Claude account is signed in. Try again.' };
    const view = claudeResetView(claudeResetAvailability(plan));
    if (!view.canOpen) return { ok: false, error: view.text };
    if (plan.accountKey !== req.accountKey) {
      return { ok: false, error: 'A different Claude account is signed in now. Check it and choose again.' };
    }
    const usage = await this.deps.refreshUsage().catch(() => null);
    try {
      await this.deps.openExternal(CLAUDE_RESET_PAGE_URL);
    } catch {
      return { ok: false, error: `Couldn’t open your browser. Go to ${CLAUDE_RESET_PAGE_URL} instead.` };
    }
    return { ok: true, before: usage?.source === 'live' ? usage : null };
  }
}
