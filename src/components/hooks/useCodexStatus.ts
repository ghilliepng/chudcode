import { useCallback, useEffect, useState } from 'react';
import type { CodexStatus } from '../../../shared/codex';

export interface CodexStatusState {
  status: CodexStatus | null;
  /** Re-check the Codex CLI; `force` skips main's cache. */
  refresh: (force?: boolean) => void;
}

/** Latest Codex CLI status (path, version, sign-in, models, rate limits), kept live from stream events. */
export function useCodexStatus(): CodexStatusState {
  const [status, setStatus] = useState<CodexStatus | null>(null);

  const refresh = useCallback((force = false) => {
    window.commandDeck
      .getCodexStatus(force)
      .then((s) => setStatus(s))
      .catch(() => {});
  }, []);

  useEffect(() => {
    refresh(false);
    const unsub = window.commandDeck.onStreamEvent((ev) => {
      if (ev.type === 'codex-status' && ev.codexStatus) setStatus(ev.codexStatus);
    });
    return () => {
      unsub?.();
    };
  }, [refresh]);

  return { status, refresh };
}
