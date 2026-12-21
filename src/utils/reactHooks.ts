// Small hooks that keep props stable so React.memo'd components can skip re-rendering.
import { useCallback, useMemo, useRef } from 'react';
import { reuseArray } from './sessionShare';

/** `next`, or the previous result when it holds exactly the same elements (stable identity for memo). */
export function useStableArray<T>(next: T[]): T[] {
  const ref = useRef<T[] | null>(null);
  const out = reuseArray(ref.current, next);
  ref.current = out;
  return out;
}

/** A stable function that always calls the latest `fn`; `undefined` while `fn` is undefined. */
export function useLatestCallback<A extends unknown[], R>(
  fn: ((...args: A) => R) | undefined
): ((...args: A) => R) | undefined {
  const ref = useRef(fn);
  ref.current = fn;
  const present = Boolean(fn);
  return useMemo(() => (present ? (...args: A) => ref.current!(...args) : undefined), [present]);
}

/** A stable function that always calls the latest `fn` (for event handlers, never called during render). */
export function useStableHandler<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}
