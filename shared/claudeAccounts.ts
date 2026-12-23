/**
 * Several of the user's own Claude logins side by side, the way Claude Code documents it: each added
 * account is its own CLAUDE_CONFIG_DIR (login, settings, history), and sign-in is Claude Code's own
 * `claude auth login`. Chud Code never reads, stores or sends a credential of an added account.
 *
 * A chat is bound to one account when it is created and keeps it. Nothing here picks an account by
 * usage or moves a chat when a limit is hit: that would be quota evasion. See docs/claude-accounts.md.
 */
import type { AppSettings, ClaudeAccountProfile, Session } from './types';

/** The login Claude Code already uses on this PC. Sessions bound to it have no `claudeAccountId`. */
export const MAIN_CLAUDE_ACCOUNT = 'main';
export const MAIN_CLAUDE_ACCOUNT_LABEL = "This PC's Claude login";
export const MAX_CLAUDE_ACCOUNTS = 10;

type AccountSettings = Pick<AppSettings, 'claudeAccounts' | 'defaultClaudeAccountId'>;

const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Saved accounts, removed ones included. Malformed entries are skipped. */
export function claudeAccountProfiles(settings: AccountSettings): ClaudeAccountProfile[] {
  if (!Array.isArray(settings.claudeAccounts)) return [];
  return settings.claudeAccounts.filter(
    (a) =>
      !!a &&
      typeof a.id === 'string' &&
      ACCOUNT_ID_RE.test(a.id) &&
      a.id !== MAIN_CLAUDE_ACCOUNT &&
      typeof a.label === 'string' &&
      typeof a.configDir === 'string' &&
      a.configDir.length > 0
  );
}

export function activeClaudeAccounts(settings: AccountSettings): ClaudeAccountProfile[] {
  return claudeAccountProfiles(settings).filter((a) => !a.removedAt);
}

export function findClaudeAccount(settings: AccountSettings, id: string | undefined): ClaudeAccountProfile | undefined {
  return id ? claudeAccountProfiles(settings).find((a) => a.id === id) : undefined;
}

export function claudeAccountLabel(settings: AccountSettings, id: string | undefined): string {
  if (!id || id === MAIN_CLAUDE_ACCOUNT) return MAIN_CLAUDE_ACCOUNT_LABEL;
  return findClaudeAccount(settings, id)?.label || 'Unknown Claude account';
}

/**
 * Why a chat bound to this account can't run, or null when it can. A missing account is an error,
 * never a fallback to another login. The text can reach a paired phone, so it names no email.
 */
export function claudeAccountProblem(settings: AccountSettings, id: string | undefined): string | null {
  if (!id) return null;
  const account = findClaudeAccount(settings, id);
  if (!account) return 'This chat belongs to a Claude account Chud Code no longer knows. Start a new chat to use another account.';
  if (account.removedAt) {
    return `This chat belongs to the Claude account "${account.label}", which was removed. Restore it in Settings, or start a new chat on another account.`;
  }
  if (account.pendingEmail) {
    return `The Claude account "${account.label}" is now signed in with a different login than before. Confirm it in Settings before its chats continue.`;
  }
  return null;
}

/** Trimmed one-line label, or null when nothing usable is left. */
export function cleanClaudeAccountLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const label = raw.replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim();
  return label ? label.slice(0, 40).trim() : null;
}

/**
 * The account a new chat is bound to (undefined = this PC's login). An explicit choice wins, a
 * sub-session stays on its parent's account, and any other chat takes the user's default.
 */
export function accountForNewSession(
  settings: AccountSettings,
  parent: Pick<Session, 'claudeAccountId'> | undefined,
  requested: string | null | undefined
): string | undefined {
  if (requested === null || requested === MAIN_CLAUDE_ACCOUNT) return undefined;
  if (typeof requested === 'string' && requested) return requested;
  if (parent) return parent.claudeAccountId;
  return settings.defaultClaudeAccountId || undefined;
}

/** A chat's account is only a choice until its first message: its history lives in that account's folder. */
export function canChangeClaudeAccount(
  session: Pick<Session, 'messages' | 'messageCount' | 'cliSessionId' | 'forkFromCliSessionId' | 'status'>
): boolean {
  return (
    session.status !== 'running' &&
    !session.cliSessionId &&
    !session.forkFromCliSessionId &&
    (session.messages?.length || 0) === 0 &&
    (session.messageCount || 0) === 0
  );
}

/**
 * Variables that would make Claude Code use another credential or endpoint than the folder's own login
 * (https://code.claude.com/docs/en/authentication, "Authentication precedence").
 */
export const CLAUDE_CREDENTIAL_ENV_PATTERN =
  '^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL|PROFILE|CUSTOM_HEADERS|UNIX_SOCKET|IDENTITY_TOKEN.*|FEDERATION.*|ORGANIZATION_ID|SERVICE_ACCOUNT.*|WORKSPACE_ID)' +
  '|CLAUDE_CODE_OAUTH_.*|CLAUDE_CODE_API_KEY_.*|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY|MANTLE|ANTHROPIC_AWS|GATEWAY)' +
  '|CLAUDE_CONFIG_DIR|CLAUDE_SECURESTORAGE_CONFIG_DIR)$';

const CREDENTIAL_ENV_RE = new RegExp(CLAUDE_CREDENTIAL_ENV_PATTERN, 'i');

/** `base` for a Claude process of the account whose folder is `configDir`: its login and nothing else's. */
export function claudeAccountEnv(base: NodeJS.ProcessEnv, configDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) if (!CREDENTIAL_ENV_RE.test(key)) env[key] = value;
  env.CLAUDE_CONFIG_DIR = configDir;
  return env;
}

export interface ClaudeAuthStatus {
  loggedIn: boolean;
  authMethod?: string;
  email?: string;
  orgName?: string;
  subscriptionType?: string;
  configDirectory?: string;
}

/** `claude auth status --json`. Only the fields shown in Settings are kept. */
export function parseClaudeAuthStatus(stdout: string): ClaudeAuthStatus | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.loggedIn !== 'boolean') return null;
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : undefined);
  return {
    loggedIn: r.loggedIn,
    authMethod: text(r.authMethod),
    email: text(r.email),
    orgName: text(r.orgName),
    subscriptionType: text(r.subscriptionType),
    configDirectory: text(r.configDirectory),
  };
}
