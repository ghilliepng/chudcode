// A session list that only changes when something the sidebar shows or sorts by changes, so the memoised
// Sidebar skips the re-render that every streamed frame would otherwise cause.
import { useRef } from 'react';
import type { Session } from '../../shared/types';
import { sessionOrderKey } from '../../shared/sessionOrder';
import { isResumeScheduled } from '../../shared/autoResume';
import {
  earliestRunningBackgroundTaskStart,
  hasRunningBackgroundTask,
} from '../../shared/threadList';
import { reuseArray } from './sessionShare';

/**
 * Everything Sidebar.tsx reads from a session: the row (title, status, provider, model, collapsed,
 * auto-resume time), the tree (id, parentId, projectId, originToolUseId, archived, subagentRole),
 * search (title, subagentRole) and ordering (sessionOrderKey = last user prompt / createdAt).
 * Add a field here when the sidebar starts reading another one.
 */
function sidebarSignature(s: Session): readonly unknown[] {
  return [
    s.id,
    s.title,
    s.status,
    s.collapsed,
    s.parentId,
    s.projectId,
    s.provider,
    s.model,
    s.subagentRole,
    s.originToolUseId,
    (s as { archived?: boolean }).archived,
    s.isProjectManager,
    isResumeScheduled(s.autoResume) ? s.autoResume!.at : 0,
    s.createdAt,
    sessionOrderKey(s),
    s.pinnedAt ?? null,
    s.pinOrderKey ?? null,
    s.activeOrderKey ?? null,
    s.activeOrderAt ?? null,
    s.settledOverride ?? null,
    s.settledAt ?? null,
    s.unsettledAt ?? null,
    s.snoozedAt ?? null,
    s.snoozedUntil ?? null,
    s.lastVisitedAt ?? null,
    s.lastRunStartedAt ?? null,
    s.lastRunCompletedAt ?? null,
    s.lastMessageAt ?? null,
    s.worktree?.branch ?? null,
    hasRunningBackgroundTask(s),
    earliestRunningBackgroundTaskStart(s),
  ];
}

function sameSignature(a: readonly unknown[], b: readonly unknown[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export interface SidebarSessionsCache {
  byId: Map<string, { sig: readonly unknown[]; session: Session }>;
  list: Session[] | null;
}

export function createSidebarSessionsCache(): SidebarSessionsCache {
  return { byId: new Map(), list: null };
}

/**
 * Returns the previous array (and previous session objects) while nothing the sidebar shows has changed.
 * Mutates `cache`.
 */
export function stabilizeSidebarSessions(cache: SidebarSessionsCache, sessions: Session[]): Session[] {
  const nextById = new Map<string, { sig: readonly unknown[]; session: Session }>();
  const out: Session[] = [];
  for (const s of sessions) {
    const sig = sidebarSignature(s);
    const prev = cache.byId.get(s.id);
    const entry = prev && sameSignature(prev.sig, sig) ? prev : { sig, session: s };
    nextById.set(s.id, entry);
    out.push(entry.session);
  }
  cache.byId = nextById;
  cache.list = reuseArray(cache.list, out);
  return cache.list;
}

export function useSidebarSessions(sessions: Session[]): Session[] {
  const ref = useRef<SidebarSessionsCache | null>(null);
  if (!ref.current) ref.current = createSidebarSessionsCache();
  return stabilizeSidebarSessions(ref.current, sessions);
}
