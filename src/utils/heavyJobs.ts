// Gaming Mode's queue in the window: one copy for the chat rows, Settings and the dashboard, kept current
// by the main process ('heavy-jobs' events). The main process owns the switch, so all of them agree.
import { useSyncExternalStore } from 'react';
import type { HeavyJobsStatus, HeavyKind } from '../../shared/heavyJobs';
import type { Session } from '../../shared/types';

let status: HeavyJobsStatus = { gamingMode: false, running: [], waiting: [] };
let started = false;
const listeners = new Set<() => void>();

function set(next: HeavyJobsStatus): void {
  status = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!started) {
    started = true;
    let heard = false;
    window.commandDeck.onStreamEvent((ev) => {
      if (ev.type !== 'heavy-jobs' || !ev.heavyStatus) return;
      heard = true;
      set(ev.heavyStatus);
    });
    void window.commandDeck.getHeavyJobs().then(
      (s) => {
        if (!heard) set(s);
      },
      () => {}
    );
  }
  return () => listeners.delete(listener);
}

const snapshot = () => status;

export function useHeavyJobs(): HeavyJobsStatus {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function setGamingMode(on: boolean): void {
  void window.commandDeck.updateSettings({ gamingMode: on }).catch(() => {});
}

/**
 * What each sidebar row waits for: its own chat, or a sub-session under it. The first in the queue wins.
 * A chat whose job runs isn't waiting, even if its script has more in line behind that one.
 */
export function waitingByRow(
  waiting: HeavyJobsStatus['waiting'],
  sessions: readonly Session[],
  running: HeavyJobsStatus['running'] = []
): Map<string, HeavyKind> {
  const out = new Map<string, HeavyKind>();
  if (!waiting.length) return out;
  const parentOf = new Map(sessions.map((s) => [s.id, s.parentId]));
  for (const job of waiting) {
    if (job.sessionId && running.some((r) => r.sessionId === job.sessionId)) continue;
    const seen = new Set<string>();
    for (let id = job.sessionId; id && !seen.has(id); id = parentOf.get(id)) {
      seen.add(id);
      if (!out.has(id)) out.set(id, job.kind);
    }
  }
  return out;
}
