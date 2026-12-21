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
  Partial<Pick<Session, 'activeBackgroundTasks' | 'autoResume' | 'messageCount' | 'messages' | 'lastMessageAt'>>;

export function sessionActivity(s: RoadmapSessionLike, hasPendingConfirmation: boolean): RoadmapActivity {
  const backgroundRunning = (s.activeBackgroundTasks ?? []).some((t) => t.status === 'running');
  if (s.status === 'running' || backgroundRunning) return 'active';
  if (s.status === 'rate_limited') return s.autoResume && !s.autoResume.gaveUp ? 'active' : 'waiting';
  if (hasPendingConfirmation) return 'waiting';
  if (s.archived) return 'closed';
  if (s.status === 'error') return 'failed';
  const count = s.messageCount ?? s.messages?.length ?? 0;
  return count > 0 || (s.lastMessageAt ?? 0) > 0 ? 'completed' : 'draft';
}
