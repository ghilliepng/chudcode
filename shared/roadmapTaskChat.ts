/**
 * The chats the Roadmap dashboard starts. A worker is a top-level chat of its own; its separate reviewer,
 * if the task has one, sits under it. The project's PM chat only plans and is not involved.
 */

/** On a session the dashboard started: the ROADMAP.json task it works on. */
export interface RoadmapTaskLink {
  id: string;
  role: 'worker' | 'reviewer';
}

const NO_SESSIONS = 'Start no sessions of your own; helper subagents are fine, but they start nothing.';
const REPORT = 'End your turn with a short report (what changed, checks run, anything left).';

/** Keeps workers from listing review/merge handoff under remainingIssues in t3-report.json. */
export const WORKER_REMAINING_ISSUES_RULE =
  'Waiting for a review or merge is not a remainingIssues entry; leave remainingIssues empty unless real task work is unfinished.';

/** For the prompt of every worker. */
export const WORKER_CHAT_RULES =
  "You are this task's own chat, started from the project's Roadmap dashboard. " +
  'Never edit ROADMAP.json and never force-push. ' +
  "If this task or the project's rules say you get your own review and merge your own work, you may start one reviewer session (read-only: call start_session with initiation \"task_review\" in your current checkout — no new worktree/branch and no approval card — or \"user_asked\" on a direct user turn; helper subagents are fine, but they start nothing), then merge and push only where those rules say. " +
  `Otherwise: ${NO_SESSIONS} Do not merge or push. ` +
  "Hand finished work over the way this task and the project's rules say, for example by messaging the chat they name with your branch and commit. " +
  `If they say nothing about it, leave the commit on your branch: it waits for the user in the dashboard's Review Inbox. ${REPORT}`;

/** For the prompt of every separate reviewer. */
export const REVIEWER_CHAT_RULES = `You are the separate reviewer of this task. ${NO_SESSIONS} Never edit ROADMAP.json, merge, push, or hand the work over yourself. ${REPORT}`;

/** Trusted read-only framing prepended to an authorized `task_review` continuation session. */
export function taskReviewChatRules(taskId: string): string {
  return (
    `${REVIEWER_CHAT_RULES} ` +
    `Read-only code review for task "${taskId}": inspect code, diffs, logs, and evidence in this checkout only. ` +
    'Do not edit or write files, commit, merge, push, start builds/games/tests, or start new sessions.'
  );
}
