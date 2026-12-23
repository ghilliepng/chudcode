/**
 * The one rule for "can this provider be used here?", shared by the window, the phone client and the
 * main process. It reads each provider's `connection` (electron/providerConnections.ts: the CLI's own
 * sign-in check), never just the CLI binary, cached quota numbers or a hardcoded model list.
 *
 * - connected                    -> models and usage shown
 * - signed_out / not_installed   -> hidden, chats kept (they show a "not signed in" notice)
 * - unverified (offline, no answer, CLI too old to ask) -> models stay; usage only if it was connected before
 * - checking (first moments)     -> as last known; nothing is shown for a provider never seen connected
 *
 * Settings always lists every provider, whatever this says.
 */
import type { ProviderId, ProviderStatus, UsageLimitBar } from './types';

type Statuses = readonly ProviderStatus[];

function statusOf(statuses: Statuses, provider: ProviderId): ProviderStatus | undefined {
  return statuses.find((s) => s.provider === provider);
}

/** Offer its models in pickers (new chats, model switches, handoffs, the dashboard). */
export function isProviderOffered(statuses: Statuses, provider: ProviderId): boolean {
  const s = statusOf(statuses, provider);
  if (!s) return false;
  const c = s.connection;
  if (!c) return s.available; // a host from before connection checks (phone client)
  if (c.state === 'connected' || c.state === 'unverified') return true;
  return c.state === 'checking' && c.lastConnectedAt !== undefined;
}

/** Connected now, or connected at the last check that got an answer: its account and quota are real. */
export function isProviderConfirmed(statuses: Statuses, provider: ProviderId): boolean {
  const s = statusOf(statuses, provider);
  if (!s) return false;
  const c = s.connection;
  if (!c) return s.available;
  if (c.state === 'connected') return true;
  return (c.state === 'unverified' || c.state === 'checking') && c.lastConnectedAt !== undefined;
}

/**
 * Like isProviderOffered, but excludes added-profile-only Claude (for default-account-only surfaces
 * such as Roadmap workers, which run on this PC's own `~/.claude` login).
 */
export function isPrimaryProviderOffered(statuses: Statuses, provider: ProviderId): boolean {
  const s = statusOf(statuses, provider);
  if (s?.connection?.viaAddedProfile) return false;
  return isProviderOffered(statuses, provider);
}

/**
 * Like isProviderConfirmed, but excludes added-profile-only Claude (for default-account-only
 * limits, burndown, and plan displays tied to this PC's own `~/.claude` login).
 */
export function isPrimaryProviderConfirmed(statuses: Statuses, provider: ProviderId): boolean {
  const s = statusOf(statuses, provider);
  if (s?.connection?.viaAddedProfile) return false;
  return isProviderConfirmed(statuses, provider);
}

/** Known for certain to be unusable: signed out or not installed. False while loading or unsure. */
export function isProviderDisconnected(statuses: Statuses, provider: ProviderId): boolean {
  const s = statusOf(statuses, provider);
  if (!s) return false;
  return s.connection ? s.connection.state === 'signed_out' || s.connection.state === 'not_installed' : !s.available;
}

/** The offered ones among `among`; null while the first check is still running. */
export function offeredProviderSet<P extends ProviderId>(statuses: Statuses, among: readonly P[]): ReadonlySet<P> | null {
  if (statuses.length === 0) return null;
  const out = new Set(among.filter((p) => isProviderOffered(statuses, p)));
  if (out.size === 0 && among.some((p) => statusOf(statuses, p)?.connection?.state === 'checking')) return null;
  return out;
}

/** Like offeredProviderSet, for default-account-only surfaces (Roadmap workers). */
export function primaryOfferedProviderSet<P extends ProviderId>(statuses: Statuses, among: readonly P[]): ReadonlySet<P> | null {
  if (statuses.length === 0) return null;
  const out = new Set(among.filter((p) => isPrimaryProviderOffered(statuses, p)));
  if (out.size === 0 && among.some((p) => statusOf(statuses, p)?.connection?.state === 'checking')) return null;
  return out;
}

/** Picker rows: offered providers only. A chat on another one keeps showing just its own model. */
export function filterModelOptions<T extends { provider: ProviderId; model: string }>(
  options: readonly T[],
  statuses: Statuses,
  active: { provider: ProviderId; model: string }
): T[] {
  return options.filter(
    (o) => isProviderOffered(statuses, o.provider) || (o.provider === active.provider && o.model === active.model)
  );
}

/** Quota bars of confirmed primary accounts only (cached or estimated bars of other providers are dropped). */
export function filterUsageLimits<T extends Pick<UsageLimitBar, 'provider'>>(limits: readonly T[], statuses: Statuses): T[] {
  return limits.filter((l) => isPrimaryProviderConfirmed(statuses, l.provider === 'gemini' ? 'antigravity' : l.provider));
}

const FALLBACK_MODELS: readonly { provider: ProviderId; model: string }[] = [
  { provider: 'claude', model: 'claude-opus-5-6' },
  { provider: 'antigravity', model: 'gemini-4-neon' },
  { provider: 'codex', model: '' }, // Codex's own default model
];

/**
 * Provider and model for a new chat: the last one used, else the newest chat's, else the first one
 * offered, always skipping providers known to be disconnected. Only a suggestion: the saved "last used"
 * choice is not rewritten, so it comes back when that provider is connected again.
 */
export function pickDraftModel(input: {
  statuses: Statuses;
  lastUsed?: { provider?: ProviderId; model?: string };
  /** Newest first. */
  recent: readonly { provider: ProviderId; model: string }[];
}): { provider: ProviderId; model: string } {
  const { statuses, lastUsed, recent } = input;
  if (lastUsed?.provider && lastUsed.model && !isProviderDisconnected(statuses, lastUsed.provider)) {
    return { provider: lastUsed.provider, model: lastUsed.model };
  }
  const latest = recent.find((r) => !isProviderDisconnected(statuses, r.provider));
  if (latest) return { provider: latest.provider, model: latest.model };
  return FALLBACK_MODELS.find((m) => isProviderOffered(statuses, m.provider)) ?? FALLBACK_MODELS[0];
}

/** What a chat on this provider shows above its messages, with the setup step that fixes it. */
export function providerConnectionNotice(
  status: ProviderStatus | undefined,
  opts?: { claudeAccountId?: string }
): { text: string; action: 'install' | 'login'; actionLabel: string } | null {
  if (!status) return null;
  if (status.provider === 'claude' && status.connection?.viaAddedProfile && !opts?.claudeAccountId) {
    return {
      text: "This PC's Claude login isn't signed in. This chat is kept: sign in to continue it, or start a new chat on your added Claude account.",
      action: 'login',
      actionLabel: 'Sign in',
    };
  }
  if (status.connection?.state === 'signed_out') {
    return {
      text: `${status.label} isn't signed in. This chat is kept: sign in to continue it, or pick another model.`,
      action: 'login',
      actionLabel: 'Sign in',
    };
  }
  if (!status.available) {
    return {
      text: `${status.label} isn't connected on this PC. This chat is kept: connect it to continue, or pick another model.`,
      action: 'install',
      actionLabel: status.provider === 'ollama' ? 'Download Ollama' : 'Install & Connect',
    };
  }
  return null;
}

/** The connection in a few words, for Settings. */
export function providerConnectionLabel(status: ProviderStatus): string {
  if (status.provider === 'ollama' || !status.connection) return status.available ? 'Detected' : 'Not found';
  switch (status.connection.state) {
    case 'connected':
      return status.connection.viaAddedProfile ? 'Signed in (added account)' : 'Signed in';
    case 'signed_out':
      return 'Not signed in';
    case 'not_installed':
      return 'Not found';
    case 'checking':
      return 'Checking…';
    default:
      return "Sign-in couldn't be checked";
  }
}
