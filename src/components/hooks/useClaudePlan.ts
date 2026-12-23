import { useEffect, useSyncExternalStore } from 'react';
import { unavailableClaudePlan, type ClaudePlanSnapshot } from '../../../shared/claudePlan';

const POLL_MS = 5 * 60_000;

// One reading shared by every view that shows the plan.
let current: ClaudePlanSnapshot | null = null;
const listeners = new Set<() => void>();

export async function refreshClaudePlan(force = false): Promise<void> {
  try {
    current = await window.commandDeck.getClaudePlan(force);
  } catch {
    current = current?.fetchedAt ? { ...current, stale: true } : unavailableClaudePlan();
  }
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

const getCurrent = () => current;

/** The signed-in Claude plan; null until the first answer. */
export function useClaudePlan(enabled = true): ClaudePlanSnapshot | null {
  const plan = useSyncExternalStore(subscribe, getCurrent, getCurrent);
  useEffect(() => {
    if (!enabled) return;
    void refreshClaudePlan();
    const id = window.setInterval(() => void refreshClaudePlan(), POLL_MS);
    return () => window.clearInterval(id);
  }, [enabled]);
  return plan;
}
