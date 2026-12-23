/**
 * The burndown's data hook (the fork's `useUsage`): limit pools and daily token totals from Chud
 * Code's own sources. GPT and Gemini bars come from App's usage summary; Claude plan windows are
 * read here (the main process caches them) and refreshed every minute while a burndown is shown.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ClaudeUsageSnapshot } from '../../../shared/types';
import { filterUsageLimits, isPrimaryProviderConfirmed } from '../../../shared/providerAvailability';
import { useRoadmapHost } from '../roadmap/roadmapHost';
import { buildChudLimitPools, dailyTotalsFromSeries, type DailyTotals, type LimitPool } from './usageLimits';

let claudeSnapshot: ClaudeUsageSnapshot | null = null;
let claudeFetchedAt = 0;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function fetchClaude(force = false): Promise<void> {
  if (!force && inflight) return inflight;
  if (!force && Date.now() - claudeFetchedAt < 55_000) return Promise.resolve();
  inflight = (force ? window.commandDeck.refreshClaudeUsage() : window.commandDeck.getClaudeUsage())
    .then(
      (snap) => {
        claudeSnapshot = snap ?? null;
        claudeFetchedAt = Date.now();
      },
      () => {
        claudeSnapshot = null;
      }
    )
    .then(emit)
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export interface ChudUsage {
  readonly pools: readonly LimitPool[];
  readonly daily: readonly DailyTotals[];
  readonly isPending: boolean;
  readonly isPartial: boolean;
  readonly refresh: () => Promise<void>;
}

export function useUsage(): ChudUsage {
  const host = useRoadmapHost();
  const claude = useSyncExternalStore(subscribe, () => claudeSnapshot);
  const [pending, setPending] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    void fetchClaude();
    const id = window.setInterval(() => {
      setNow(Date.now());
      void fetchClaude();
    }, 60_000);
    return () => window.clearInterval(id);
  }, []);

  const summary = host.usageSummary;
  const statuses = host.providerStatuses;
  const claudePrimaryConfirmed = isPrimaryProviderConfirmed(statuses, 'claude');
  const pools = useMemo(
    () =>
      buildChudLimitPools(
        claudePrimaryConfirmed ? (claude?.limits ?? null) : null,
        filterUsageLimits(summary?.limits ?? [], statuses),
        now,
        claude?.source === 'cached'
      ),
    [claude, claudePrimaryConfirmed, summary, statuses, now]
  );
  const daily = useMemo(() => dailyTotalsFromSeries(summary?.series ?? []), [summary]);

  const refresh = async () => {
    setPending(true);
    try {
      await Promise.all([fetchClaude(true), host.refreshUsage()]);
      setNow(Date.now());
    } finally {
      setPending(false);
    }
  };

  return {
    pools,
    daily,
    isPending: pending,
    isPartial: !summary || (claudePrimaryConfirmed && claude === null && !(summary.limits ?? []).some((b) => b.provider === 'claude' && !b.estimated)),
    refresh,
  };
}
