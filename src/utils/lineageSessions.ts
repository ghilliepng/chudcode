// Stabilizes the subset of sessions needed to render the Lineage section in InspectorPanel,
// so streaming text tokens inside subagents do not cause InspectorPanel to re-render on every frame.
import { useRef } from 'react';
import type { Session } from '../../shared/types';
import {
  earliestRunningBackgroundTaskStart,
  hasRunningBackgroundTask,
  resolveRootThreadId,
} from '../../shared/threadList';
import { collectDescendantSessions } from '../../shared/lineage';
import { reuseArray } from './sessionShare';

function lineageSignature(s: Session): readonly unknown[] {
  return [
    s.id,
    s.parentId ?? null,
    s.originToolUseId ?? null,
    s.title,
    s.subagentRole ?? null,
    s.provider,
    s.model,
    s.status,
    s.stateDetail ?? null,
    Boolean(s.archived),
    Boolean(s.detached),
    s.createdAt,
    s.lastRunStartedAt ?? null,
    s.lastRunCompletedAt ?? null,
    s.lastMessageAt ?? null,
    hasRunningBackgroundTask(s),
    earliestRunningBackgroundTaskStart(s),
  ];
}

function sameSignature(a: readonly unknown[], b: readonly unknown[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export interface LineageSessionsCache {
  byId: Map<string, { sig: readonly unknown[]; session: Session }>;
  list: Session[] | null;
}

export function createLineageSessionsCache(): LineageSessionsCache {
  return { byId: new Map(), list: null };
}

/**
 * Returns a stable array containing the root session + all non-archived descendants of `selectedSessionId`.
 * Unchanged sessions keep their exact object identity; unchanged lists keep their exact array identity.
 */
export function stabilizeLineageSessions(
  cache: LineageSessionsCache,
  sessions: readonly Session[],
  selectedSessionId: string | null
): Session[] {
  if (!selectedSessionId) {
    cache.byId = new Map();
    if (cache.list && cache.list.length === 0) return cache.list;
    cache.list = [];
    return cache.list;
  }

  const rootId = resolveRootThreadId(sessions, selectedSessionId);
  const root = rootId ? sessions.find((s) => s && s.id === rootId) : undefined;
  const descendants = root ? collectDescendantSessions(sessions, root.id) : [];
  const relevant = root ? [root, ...descendants] : [];

  const nextById = new Map<string, { sig: readonly unknown[]; session: Session }>();
  const out: Session[] = [];
  for (const s of relevant) {
    const sig = lineageSignature(s);
    const prev = cache.byId.get(s.id);
    const entry = prev && sameSignature(prev.sig, sig) ? prev : { sig, session: s };
    nextById.set(s.id, entry);
    out.push(entry.session);
  }
  cache.byId = nextById;
  cache.list = reuseArray(cache.list, out);
  return cache.list;
}

export function useLineageSessions(
  sessions: readonly Session[],
  selectedSessionId: string | null
): Session[] {
  const ref = useRef<LineageSessionsCache | null>(null);
  if (!ref.current) ref.current = createLineageSessionsCache();
  return stabilizeLineageSessions(ref.current, sessions, selectedSessionId);
}
