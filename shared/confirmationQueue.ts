// Open permission requests per session, oldest first. Every request is answered through its own id, so a
// second request never replaces the first (an unanswered request leaves the CLI waiting forever).
import type { PendingConfirmationRequest } from './types';

export type ConfirmationQueues = Record<string, PendingConfirmationRequest[]>;

/** Adds a request at the end of its session's queue (a repeated id is not added twice). */
export function addConfirmation(prev: ConfirmationQueues, conf: PendingConfirmationRequest): ConfirmationQueues {
  const queue = prev[conf.sessionId] || [];
  if (queue.some((c) => c.id === conf.id)) return prev;
  return { ...prev, [conf.sessionId]: [...queue, conf] };
}

/**
 * Removes the request with this id, or every request of the session when no id is given (the session
 * itself ended). Unknown ids and sessions leave the queues as they are.
 */
export function removeConfirmation(prev: ConfirmationQueues, sessionId: string, requestId?: string): ConfirmationQueues {
  const queue = prev[sessionId];
  if (!queue) return prev;
  const rest = requestId ? queue.filter((c) => c.id !== requestId) : [];
  if (requestId && rest.length === queue.length) return prev;
  const next = { ...prev };
  if (rest.length) next[sessionId] = rest;
  else delete next[sessionId];
  return next;
}
