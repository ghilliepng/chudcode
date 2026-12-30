import type {
  AppSettings,
  ProviderId,
  ProviderStatus,
  UsageAnalyticsResponse,
  UsageLedgerEntry,
  UsageLimitBar,
} from '../../../shared/types';
import { formatCountdown, getWindowStartAndNextReset } from '../../../shared/pricing';
import { claudePlanSubtitle, type ClaudePlanSnapshot } from '../../../shared/claudePlan';
import { isPrimaryProviderConfirmed } from '../../../shared/providerAvailability';

export type StatusCardProvider = 'claude' | 'antigravity' | 'codex';

export const PROVIDER_USAGE_BAR_COLORS: Record<StatusCardProvider, string> = {
  claude: '#d97757', // Claude orange (matches ProviderIcon / UsageDashboardModal)
  antigravity: '#38bdf8', // Gemini blue (matches ProviderIcon)
  codex: '#22c55e', // GPT green
};

export const USAGE_BAR_CRITICAL_PCT = 85;
export const USAGE_BAR_CRITICAL_COLOR = '#dc143c'; // True crimson red (avoids warm orange cast next to Claude)

export function resolveUsageBarColor(
  provider: StatusCardProvider,
  pctUsed: number | null
): string {
  if (pctUsed !== null && pctUsed >= USAGE_BAR_CRITICAL_PCT) {
    return USAGE_BAR_CRITICAL_COLOR;
  }
  return PROVIDER_USAGE_BAR_COLORS[provider];
}

export interface ResolvedUsageSlot {
  id: string;
  label: string;
  pctUsed: number | null;
  usedTokens: number;
  resetAt: number;
  remainingMs: number;
  justReset: boolean;
  /** Real reading older than the live freshness window (active quota cycle). */
  stale?: boolean;
  /** Underlying bar is a local spend estimate with no live/stale provider reading. */
  estimated?: boolean;
  /** Epoch ms of the provider reading behind this slot, when known. */
  checkedAt?: number;
}

export interface ProviderUsageBlock {
  provider: StatusCardProvider;
  title: string;
  planSubtitle: string;
  rateLimitMessage?: string;
  /** Compact muted badge on the provider header when displaying stale or estimated-only fallback. */
  statusLabel?: string;
  /** Human-readable explanation for tooltips and the expanded details drawer. */
  statusDetail?: string;
  primarySlots: ResolvedUsageSlot[];
  extraSlots: ResolvedUsageSlot[];
}

export function formatCompactResetCountdown(slot: ResolvedUsageSlot, nowTick: number): string {
  if (slot.remainingMs > 0) {
    if (slot.remainingMs < 60_000) return '<1m';
    return formatCountdown(slot.resetAt, nowTick);
  }
  if (slot.justReset) return 'Reset…';
  return '—';
}

export function formatSlotPercent(pctUsed: number | null): string {
  if (pctUsed === null || !Number.isFinite(pctUsed)) return '—';
  return `${Math.round(pctUsed)}%`;
}

function barToSlot(
  bar: UsageLimitBar,
  capturedAt: number,
  nowTick: number,
  labelOverride?: string
): ResolvedUsageSlot {
  if (bar.estimated) {
    return {
      ...emptySlot(bar.id, labelOverride || bar.label),
      usedTokens: bar.usedTokens || 0,
      estimated: true,
    };
  }
  const pctUsed = Math.max(0, Math.min(100, 100 - bar.pctLeft));
  const barResetAt =
    typeof bar.resetAt === 'number' && bar.resetAt > 0
      ? bar.resetAt
      : bar.resetInMs > 0
        ? capturedAt + bar.resetInMs
        : 0;
  const remainingMs = barResetAt > 0 ? Math.max(0, barResetAt - nowTick) : 0;
  return {
    id: bar.id,
    label: labelOverride || bar.label.replace(/^(Gemini|GPT)\s*·\s*/i, ''),
    pctUsed,
    usedTokens: bar.usedTokens || 0,
    resetAt: barResetAt,
    remainingMs,
    justReset: barResetAt > 0 && remainingMs === 0,
    ...(bar.stale ? { stale: true } : {}),
    ...(bar.checkedAt ? { checkedAt: bar.checkedAt } : {}),
  };
}

function emptySlot(id: string, label: string): ResolvedUsageSlot {
  return {
    id,
    label,
    pctUsed: null,
    usedTokens: 0,
    resetAt: 0,
    remainingMs: 0,
    justReset: false,
  };
}

function ledgerFallbackSlot(
  prov: ProviderId,
  kind: 'session' | 'weekly',
  label: string,
  settings: Pick<AppSettings, 'budgets'>,
  ledger: readonly UsageLedgerEntry[],
  nowTick: number
): ResolvedUsageSlot {
  const cfg = settings.budgets[prov];
  if (!cfg) return emptySlot(`${prov}:${kind}:empty`, label);

  if (kind === 'session') {
    const fiveHoursMs = 5 * 60 * 60 * 1000;
    const since = nowTick - fiveHoursMs;
    const entries = ledger.filter((e) => e.provider === prov && e.timestamp >= since);
    const usd = entries.reduce((sum, e) => sum + e.costUsd, 0);
    const tokens = entries.reduce(
      (sum, e) => sum + e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheWriteTokens,
      0
    );
    const cap = cfg.sessionCapUsd || Math.max(15, Math.round(cfg.budgetCapUsd * 0.15));
    const pctUsed = cap > 0 ? Math.min(100, (usd / cap) * 100) : 0;
    return {
      id: `${prov}:session:ledger`,
      label,
      pctUsed,
      usedTokens: tokens,
      resetAt: 0,
      remainingMs: 0,
      justReset: false,
    };
  }

  const { windowStart, nextReset } = getWindowStartAndNextReset(cfg, new Date(nowTick));
  const entries = ledger.filter((e) => e.provider === prov && e.timestamp >= windowStart);
  const usd = entries.reduce((sum, e) => sum + e.costUsd, 0);
  const tokens = entries.reduce(
    (sum, e) => sum + e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheWriteTokens,
    0
  );
  const pctUsed = cfg.budgetCapUsd > 0 ? Math.min(100, (usd / cfg.budgetCapUsd) * 100) : 0;
  const remainingMs = Math.max(0, nextReset - nowTick);
  return {
    id: `${prov}:main:ledger`,
    label,
    pctUsed,
    usedTokens: tokens,
    resetAt: nextReset,
    remainingMs,
    justReset: false,
  };
}

export function buildProviderUsageBlocks(params: {
  usageSummary: UsageAnalyticsResponse | null;
  ledger: readonly UsageLedgerEntry[];
  settings: Pick<AppSettings, 'budgets'>;
  nowTick: number;
  usageCapturedAt: number;
  claudePlan?: ClaudePlanSnapshot | null;
  /** Only providers with an account connected get rows (omit to show all). */
  providerStatuses?: readonly ProviderStatus[];
}): ProviderUsageBlock[] {
  const { usageSummary, ledger, settings, nowTick, usageCapturedAt, claudePlan, providerStatuses } = params;
  const limits = usageSummary?.limits || [];

  const specs: Array<{
    provider: StatusCardProvider;
    title: string;
    shortLabel: string;
    weeklyLabel: string;
    useLedgerFallback: boolean;
  }> = [
    { provider: 'claude', title: 'Claude', shortLabel: 'Session', weeklyLabel: 'Weekly', useLedgerFallback: false },
    { provider: 'antigravity', title: 'Gemini', shortLabel: '5-hour', weeklyLabel: 'Weekly', useLedgerFallback: true },
    { provider: 'codex', title: 'GPT (Codex)', shortLabel: '5-hour', weeklyLabel: 'Weekly', useLedgerFallback: false },
  ];

  const shown = providerStatuses ? specs.filter((s) => isPrimaryProviderConfirmed(providerStatuses, s.provider)) : specs;
  return shown.map(({ provider, title, shortLabel, weeklyLabel, useLedgerFallback }) => {
    const cfg = settings.budgets[provider];
    const provBars = limits.filter((b) => b.provider === provider);

    let shortBar: UsageLimitBar | undefined;
    let weeklyBar: UsageLimitBar | undefined;
    let fableBar: UsageLimitBar | undefined;

    if (provider === 'codex') {
      shortBar =
        provBars.find((b) => b.id === 'codex:five_hour') ||
        provBars.find((b) => typeof b.windowMins === 'number' && b.windowMins > 0 && b.windowMins <= 1440) ||
        provBars.find((b) => /5.?h|session/i.test(b.label));
      weeklyBar =
        provBars.find((b) => b.id === 'codex:weekly') ||
        provBars.find((b) => b !== shortBar && typeof b.windowMins === 'number' && b.windowMins > 1440) ||
        provBars.find((b) => b !== shortBar && /week/i.test(b.label));
    } else {
      shortBar = provBars.find((b) => b.id === `${provider}:session`);
      weeklyBar = provBars.find((b) => b.id === `${provider}:main`);
      if (provider === 'claude') {
        fableBar =
          provBars.find((b) => b.id === 'claude:seven_day_fable' || b.id === 'claude:fable') ||
          provBars.find((b) => b !== shortBar && b !== weeklyBar && /fable/i.test(`${b.id} ${b.label}`));
      }
    }

    const shortSlot: ResolvedUsageSlot = shortBar
      ? barToSlot(shortBar, usageCapturedAt, nowTick, shortLabel)
      : useLedgerFallback
        ? ledgerFallbackSlot(provider, 'session', shortLabel, settings, ledger, nowTick)
        : emptySlot(`${provider}:short:none`, shortLabel);

    const weeklySlot: ResolvedUsageSlot = weeklyBar
      ? barToSlot(weeklyBar, usageCapturedAt, nowTick, weeklyLabel)
      : useLedgerFallback
        ? ledgerFallbackSlot(provider, 'weekly', weeklyLabel, settings, ledger, nowTick)
        : emptySlot(`${provider}:weekly:none`, weeklyLabel);

    const primarySlots: ResolvedUsageSlot[] = [shortSlot, weeklySlot];
    if (provider === 'claude') {
      const fableSlot: ResolvedUsageSlot = fableBar
        ? barToSlot(fableBar, usageCapturedAt, nowTick, 'Fable')
        : emptySlot('claude:fable:none', 'Fable');
      primarySlots.push(fableSlot);
    }

    const primaryIds = new Set([shortBar?.id, weeklyBar?.id, fableBar?.id].filter(Boolean));
    const extraSlots = provBars
      .filter((b) => !primaryIds.has(b.id) && (!b.id.includes(':3p-') || 100 - b.pctLeft > 0))
      .map((b) => barToSlot(b, usageCapturedAt, nowTick));

    const activeRateLimit =
      cfg?.rateLimitMessage && !(cfg.rateLimitUntil && cfg.rateLimitUntil <= nowTick)
        ? cfg.rateLimitMessage
        : undefined;

    const planSubtitle =
      provider === 'claude'
        ? claudePlanSubtitle(claudePlan)
        : cfg
          ? `${cfg.planName}${cfg.monthlyFeeUsd > 0 ? ` · $${cfg.monthlyFeeUsd}/mo` : ''}`
          : '';

    let statusLabel: string | undefined;
    let statusDetail: string | undefined;
    if (provider === 'claude') {
      const liveSlots = primarySlots.filter((s) => s.pctUsed !== null && !s.stale);
      const staleSlots = primarySlots.filter((s) => s.pctUsed !== null && s.stale);
      const hasEstimated = primarySlots.some((s) => s.estimated);
      if (liveSlots.length === 0 && staleSlots.length > 0) {
        const latestAt = staleSlots.reduce((m, s) => Math.max(m, s.checkedAt || 0), 0);
        const atStr =
          latestAt > 0
            ? new Date(latestAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            : '';
        statusLabel = 'Stale';
        statusDetail = atStr
          ? `Last live reading from ${atStr} · Claude Code isn't reporting limits right now`
          : "Showing last known live reading · Claude Code isn't reporting limits right now";
      } else if (liveSlots.length === 0 && staleSlots.length === 0 && hasEstimated) {
        statusLabel = 'Est.';
        statusDetail = "Claude Code isn't reporting live limits right now · showing local token tracking only";
      }
    }

    return {
      provider,
      title,
      planSubtitle,
      rateLimitMessage: activeRateLimit,
      ...(statusLabel ? { statusLabel, statusDetail } : {}),
      primarySlots,
      extraSlots,
    };
  });
}
