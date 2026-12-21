import type { Session } from './types';

/**
 * Sort key for session lists: when the last prompt was sent, else when the session was created.
 * Not updatedAt, which changes on every streamed token and made running sessions swap places.
 * Auto-resume prompts don't count, so a session doesn't move on its own after a limit reset.
 */
export function sessionOrderKey(s: Session): number {
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i];
    if (m.role === 'user' && !m.autoResume) return m.timestamp;
  }
  if (typeof s.lastUserMessageAt === 'number' && s.lastUserMessageAt > 0) {
    return s.lastUserMessageAt;
  }
  return s.createdAt || 0;
}
