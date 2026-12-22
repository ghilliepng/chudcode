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

/** For the prompt of every worker. */
export const WORKER_CHAT_RULES =
  `You are this task's own chat, started from the project's Roadmap dashboard. ${NO_SESSIONS} ` +
  "Hand finished work over the way this task and the project's rules say, for example by messaging the chat they name with your branch and commit. " +
  `If they say nothing about it, leave the commit on your branch: it waits for the user in the dashboard's Review Inbox. ${REPORT}`;

/** For the prompt of every separate reviewer. */
export const REVIEWER_CHAT_RULES = `You are the separate reviewer of this task. ${NO_SESSIONS} Do not hand the work over yourself. ${REPORT}`;
