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

/** Electron puts the channel name in front of a main-process error; people don't need it. */
export function ipcErrorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
}

/** Says when the numbers shown are not current; null while they are. */
export function claudeUsageNote(data: ClaudeUsageSnapshot | null, error: string | null): string | null {
  if (data?.source === 'cached') {
    const at = new Date(data.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return `Last reading from ${at}. Claude Code isn't reporting limits right now.`;
  }
  return !data && error ? `Limits unavailable: ${error}` : null;
}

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
      // The main process already offers its last reading while that is recent enough
      setData(null);
      setError(ipcErrorText(err));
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
