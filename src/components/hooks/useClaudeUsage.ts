import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClaudeUsageSnapshot } from '../../../shared/types';

export interface ClaudeUsageState {
  data: ClaudeUsageSnapshot | null;
  error: string | null;
  loading: boolean;
  lastUpdated: number | null;
  refresh: () => void;
}

const REFRESH_INTERVAL_MS = 30_000;

export function useClaudeUsage(enabled: boolean): ClaudeUsageState {
  const [data, setData] = useState<ClaudeUsageSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const snapshot = await window.commandDeck.getClaudeUsage();
      setData(snapshot);
      setError(null);
      setLastUpdated(Date.now());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [enabled, load]);

  return { data, error, loading, lastUpdated, refresh: () => void load() };
}
