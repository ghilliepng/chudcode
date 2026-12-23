import { useSyncExternalStore } from 'react';

/**
 * Local, off-by-default choice to draw the Dot as the bundled animated cat. It is never derived from the
 * Dot's name, account or local-control consent: only the user turning it on changes the neutral graphic.
 */
export const DOT_CAT_AVATAR_KEY = 'chudcode.dotsCatAvatar';

const listeners = new Set<() => void>();

export function readDotCatAvatar(): boolean {
  try {
    return localStorage.getItem(DOT_CAT_AVATAR_KEY) === '1';
  } catch {
    return false;
  }
}

export function setDotCatAvatar(on: boolean): void {
  try {
    if (on) localStorage.setItem(DOT_CAT_AVATAR_KEY, '1');
    else localStorage.removeItem(DOT_CAT_AVATAR_KEY);
  } catch {
    // storage unavailable: stays neutral
  }
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function useDotCatAvatar(): boolean {
  return useSyncExternalStore(subscribe, readDotCatAvatar, readDotCatAvatar);
}
