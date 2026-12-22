/**
 * How a Chud Code session looks to the Roadmap dashboard and scheduler: the fork's thread "shell"
 * (run status, archived, pending approvals) reduced to one activity word. Shared by the renderer
 * (task cards, live queue) and electron/roadmap (scheduler passes) so both agree on what is busy.
 */
import type { Session } from './types';

/**
 * active    - a turn, background task or pending auto-resume is still working
 * waiting   - stopped on a question / approval card, or hit a usage limit with no resume queued
 * completed - the last turn finished normally
 * failed    - the last turn ended with an error
 * closed    - archived
 * draft     - created but never sent a message
 */
export type RoadmapActivity = 'active' | 'waiting' | 'completed' | 'failed' | 'closed' | 'draft';

export type RoadmapSessionLike = Pick<Session, 'status' | 'archived'> &
  Partial<
    Pick<
      Session,
      | 'id'
      | 'parentId'
      | 'startedBy'
      | 'detached'
      | 'originToolUseId'
      | 'activeBackgroundTasks'
      | 'autoResume'
      | 'messageCount'
      | 'messages'
      | 'lastMessageAt'
      | 'roadmapTask'
    >
  >;

export function sessionActivity(s: RoadmapSessionLike, hasPendingConfirmation: boolean): RoadmapActivity {
  const backgroundRunning = (s.activeBackgroundTasks ?? []).some((t) => t.status === 'running');
  if (s.status === 'running' || backgroundRunning) return 'active';
  if (s.archived) return 'closed';
  if (s.status === 'rate_limited') return s.autoResume && !s.autoResume.gaveUp ? 'active' : 'waiting';
  if (hasPendingConfirmation) return 'waiting';
  if (s.status === 'error') return 'failed';
  const count = s.messageCount ?? s.messages?.length ?? 0;
  return count > 0 || (s.lastMessageAt ?? 0) > 0 ? 'completed' : 'draft';
}

/**
 * Activity of a session including any linked, non-detached sub-sessions it spawned (`start_session`).
 * Keeps a Roadmap worker marked `active` (or `waiting`) while its sub-sessions are still working,
 * so the scheduler does not prematurely evaluate or block the parent while it waits for sub-sessions.
 * A task's separate reviewer sits under its worker but is not the worker's own work: the scheduler
 * follows it by itself, and counting it here would read as the worker having resumed.
 */
export function sessionActivityWithDescendants(
  session: RoadmapSessionLike,
  allSessions: readonly RoadmapSessionLike[],
  hasPendingConfirmation: (sessionId: string) => boolean,
): RoadmapActivity {
  const selfId = session.id;
  const own = sessionActivity(session, selfId ? hasPendingConfirmation(selfId) : false);
  if (!selfId || own === 'active' || own === 'closed' || allSessions.length === 0) return own;

  const visited = new Set<string>([selfId]);
  const stack: string[] = [selfId];
  let anyWaiting = false;

  while (stack.length > 0) {
    const parentId = stack.pop()!;
    for (const candidate of allSessions) {
      if (!candidate?.id || visited.has(candidate.id)) continue;
      if (candidate.archived || candidate.detached || candidate.originToolUseId) continue;
      if (candidate.roadmapTask?.role === 'reviewer') continue;
      const isChild = candidate.parentId === parentId || candidate.startedBy === parentId;
      if (!isChild) continue;
      visited.add(candidate.id);
      const act = sessionActivity(candidate, hasPendingConfirmation(candidate.id));
      if (act === 'active') return 'active';
      if (act === 'waiting') anyWaiting = true;
      stack.push(candidate.id);
    }
  }

  return anyWaiting ? 'waiting' : own;
}
