/**
 * Which Claude plan the signed-in account is on, and what Chud Code can say about its limit resets.
 *
 * Plan: `claude auth status --json` (subscriptionType + planTier). Anything it doesn't report stays
 * unknown; no plan is ever assumed. Anthropic renamed Max 20x to Ultra; the CLI still reports it as
 * `max_20x` (support.claude.com/en/articles/17728952-what-is-the-ultra-plan).
 *
 * Limit resets ("Reset for free"): Anthropic lets people use one only in Claude itself, on
 * Settings > Usage (support.claude.com/en/articles/17007452-what-is-a-limit-reset). Claude Code and
 * its usage data don't say whether an account has one, so Chud Code reports that as `unreported`
 * and hands over to that page. It never uses a reset itself.
 */
import type { ClaudeLimitWindow, ClaudeUsageSnapshot } from './types';

export const CLAUDE_RESET_PAGE_URL = 'https://claude.ai/settings/usage';
export const CLAUDE_RESET_HELP_URL = 'https://support.claude.com/en/articles/17007452-what-is-a-limit-reset';

export type ClaudePlanKind = 'pro' | 'max' | 'ultra' | 'team' | 'enterprise';

export interface ClaudePlanSnapshot {
  /**
   * known: the CLI named the plan. unknown: signed in to a Claude account, but no plan we recognise.
   * no-subscription: API key, cloud provider or similar. unavailable: the CLI couldn't be asked.
   */
  status: 'known' | 'unknown' | 'no-subscription' | 'signed-out' | 'unavailable';
  plan?: ClaudePlanKind;
  /** The tier exactly as reported (e.g. `max_5x`). */
  tier?: string;
  /** Ready to show, e.g. "Claude Pro", "Claude Max 5x", "Claude plan unknown". */
  label: string;
  /** Opaque id of the signed-in account; absent when the CLI didn't identify it. */
  accountKey?: string;
  /** Email (or organization name) of that account. */
  accountName?: string;
  /** Epoch ms of the reading; 0 when there never was one. */
  fetchedAt: number;
  /** The last check failed, so this is an older reading. */
  stale: boolean;
}

export type ClaudeResetAvailability =
  | { state: 'available'; count: number; expiresAt?: string }
  | { state: 'none' }
  /** The account may have resets, but Claude doesn't tell other apps whether it does. */
  | { state: 'unreported' }
  | { state: 'unsupported'; reason: string };

export interface OpenClaudeResetPageRequest {
  accountKey: string;
  confirmed: boolean;
}

export type OpenClaudeResetPageResult =
  | { ok: true; before: ClaudeUsageSnapshot | null }
  | { ok: false; error: string };

function text(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

const PLAN_LABELS: Record<ClaudePlanKind, string> = {
  pro: 'Claude Pro',
  max: 'Claude Max',
  ultra: 'Claude Ultra',
  team: 'Claude Team',
  enterprise: 'Claude Enterprise',
};

export function unavailableClaudePlan(): ClaudePlanSnapshot {
  return { status: 'unavailable', label: 'Claude plan unavailable', fetchedAt: 0, stale: false };
}

/** Reads `claude auth status --json`. Null when it isn't that report at all. */
export function parseClaudeAuthStatus(
  raw: unknown,
  fetchedAt: number,
  accountKeyOf: (identity: string) => string
): ClaudePlanSnapshot | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.loggedIn !== 'boolean') return null;
  const base = { fetchedAt, stale: false };
  if (!r.loggedIn) return { ...base, status: 'signed-out', label: 'Not signed in to Claude' };
  if (r.authMethod !== 'claude.ai') {
    return { ...base, status: 'no-subscription', label: 'No Claude subscription in use' };
  }

  const email = text(r.email);
  const orgId = text(r.orgId);
  const accountName = email ?? text(r.orgName);
  const account = {
    ...(email || orgId ? { accountKey: accountKeyOf(`${orgId ?? ''}|${email ?? ''}`) } : {}),
    ...(accountName ? { accountName } : {}),
  };
  const tier = text(r.planTier)?.toLowerCase();
  const reported = text(r.subscriptionType)?.toLowerCase();
  const plan: ClaudePlanKind | undefined =
    reported === 'max' && tier === 'max_20x'
      ? 'ultra'
      : reported && Object.hasOwn(PLAN_LABELS, reported)
        ? (reported as ClaudePlanKind)
        : undefined;
  if (!plan) {
    return { ...base, ...account, status: 'unknown', ...(tier ? { tier } : {}), label: 'Claude plan unknown' };
  }
  return {
    ...base,
    ...account,
    status: 'known',
    plan,
    ...(tier ? { tier } : {}),
    label: plan === 'max' && tier === 'max_5x' ? 'Claude Max 5x' : PLAN_LABELS[plan],
  };
}

/** One line for the status card. Null = not asked yet. */
export function claudePlanSubtitle(plan: ClaudePlanSnapshot | null | undefined): string {
  if (!plan) return 'Checking plan…';
  return plan.stale ? `${plan.label} · last known` : plan.label;
}

/** What is known about the account's limit resets. See the note at the top of this file. */
export function claudeResetAvailability(plan: ClaudePlanSnapshot): ClaudeResetAvailability {
  switch (plan.status) {
    case 'signed-out':
      return { state: 'unsupported', reason: 'Sign in to Claude Code to check your limits and resets.' };
    case 'no-subscription':
      return {
        state: 'unsupported',
        reason: 'Limit resets belong to Claude subscriptions, and this sign-in isn’t using one.',
      };
    case 'unavailable':
      return { state: 'unsupported', reason: 'Chud Code couldn’t read which Claude account is signed in.' };
    default:
      return plan.accountKey
        ? { state: 'unreported' }
        : { state: 'unsupported', reason: 'Claude Code didn’t say which account is signed in.' };
  }
}

export interface ClaudeResetView {
  text: string;
  /** Whether to offer the hand-over to Claude's own reset page. */
  canOpen: boolean;
}

export function claudeResetView(a: ClaudeResetAvailability): ClaudeResetView {
  if (a.state === 'unsupported') return { text: a.reason, canOpen: false };
  if (a.state === 'none' || (a.state === 'available' && a.count < 1)) {
    return { text: 'No limit resets on this account right now.', canOpen: false };
  }
  if (a.state === 'available') {
    const t = a.expiresAt ? Date.parse(a.expiresAt) : NaN;
    const expiry = Number.isFinite(t) ? `, use by ${new Date(t).toLocaleString()}` : '';
    return { text: `${a.count} limit reset${a.count === 1 ? '' : 's'} available${expiry}.`, canOpen: true };
  }
  return {
    text: 'Claude only shows whether you have a limit reset on its own usage page, so Chud Code can’t tell from here.',
    canOpen: true,
  };
}

/** True once the user has picked the account that is really signed in; nothing is preselected. */
export function canConfirmClaudeReset(plan: ClaudePlanSnapshot | null, selectedAccountKey: string | null): boolean {
  return Boolean(
    plan &&
      !plan.stale &&
      plan.accountKey &&
      selectedAccountKey === plan.accountKey &&
      claudeResetView(claudeResetAvailability(plan)).canOpen
  );
}

export interface ClaudeLimitChange {
  id: string;
  label: string;
  beforeLeftPct: number;
  afterLeftPct: number;
  /** The window's normal reset time passed in between, so this wasn't necessarily a limit reset. */
  scheduled: boolean;
}

/** Limits with more left than before the hand-over. Compare live readings only. */
export function restoredClaudeLimits(
  before: readonly ClaudeLimitWindow[],
  after: readonly ClaudeLimitWindow[],
  now: number
): ClaudeLimitChange[] {
  const out: ClaudeLimitChange[] = [];
  for (const b of before) {
    const a = after.find((w) => w.id === b.id);
    if (!a || a.leftPct <= b.leftPct) continue;
    const due = b.resetsAt ? Date.parse(b.resetsAt) : NaN;
    out.push({
      id: b.id,
      label: b.label,
      beforeLeftPct: b.leftPct,
      afterLeftPct: a.leftPct,
      scheduled: Number.isFinite(due) && due <= now,
    });
  }
  return out;
}

/** What to tell the user after they come back from Claude's usage page. */
export function claudeResetOutcome(
  before: ClaudeUsageSnapshot | null,
  after: ClaudeUsageSnapshot,
  now: number
): string {
  if (after.source !== 'live') {
    return 'Couldn’t get a live reading, so these limits may be out of date. Try again in a moment.';
  }
  if (!before) return 'Limits refreshed. There was no live reading from before to compare with.';
  const changes = restoredClaudeLimits(before.limits, after.limits, now);
  if (changes.length === 0) {
    return 'Your limits haven’t gone up. If you just used a reset, give it a moment and check again.';
  }
  return changes
    .map(
      (c) =>
        `${c.label}: ${c.beforeLeftPct}% → ${c.afterLeftPct}% left${c.scheduled ? ' (its normal reset time also passed)' : ''}`
    )
    .join('. ');
}
