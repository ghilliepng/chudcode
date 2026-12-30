import { useEffect, useState, type RefObject } from 'react';

/**
 * Shared IntersectionObserver pool keyed by vertical scroll root so hundreds of chat images /
 * thumbnail grids share a single observer per scroll container instead of allocating one each.
 */
interface ObserverPool {
  readonly observer: IntersectionObserver;
  readonly callbacks: Map<Element, () => void>;
}

const ROOT_MARGIN = '800px 0px';
const rootPools = new WeakMap<Element, ObserverPool>();
let viewportPool: ObserverPool | null = null;

function findVerticalScrollRoot(el: Element): Element | null {
  let node = el.parentElement;
  while (node && node !== document.documentElement) {
    const oy = window.getComputedStyle(node).overflowY;
    if (oy === 'auto' || oy === 'scroll') return node;
    node = node.parentElement;
  }
  return null;
}

function getPool(root: Element | null): ObserverPool {
  if (root) {
    const existing = rootPools.get(root);
    if (existing) return existing;
  } else if (viewportPool) {
    return viewportPool;
  }

  const callbacks = new Map<Element, () => void>();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const cb = callbacks.get(entry.target);
        if (!cb) continue;
        callbacks.delete(entry.target);
        observer.unobserve(entry.target);
        cb();
      }
    },
    { root, rootMargin: ROOT_MARGIN }
  );
  const pool: ObserverPool = { observer, callbacks };
  if (root) rootPools.set(root, pool);
  else viewportPool = pool;
  return pool;
}

/**
 * Fires `onVisible` once when `el` is within 800px of its scroll container's viewport.
 * Returns a cleanup function that cancels observation.
 */
export function observeNearViewport(el: Element, onVisible: () => void): () => void {
  if (typeof window === 'undefined' || typeof IntersectionObserver === 'undefined') {
    onVisible();
    return () => {};
  }
  const root = findVerticalScrollRoot(el);
  const pool = getPool(root);
  pool.callbacks.set(el, onVisible);
  pool.observer.observe(el);
  return () => {
    if (pool.callbacks.delete(el)) {
      pool.observer.unobserve(el);
    }
  };
}

/**
 * Latches to `true` once `ref.current` enters within 800px of its vertical scroll container.
 * Used to defer offscreen thumbnail / directory IPCs until the user approaches them.
 */
export function useNearViewport(ref: RefObject<Element | null>, initiallyVisible = false): boolean {
  const [visible, setVisible] = useState(
    () => initiallyVisible || typeof IntersectionObserver === 'undefined'
  );
  useEffect(() => {
    if (visible) return;
    const el = ref.current;
    if (!el) return;
    return observeNearViewport(el, () => setVisible(true));
  }, [ref, visible]);
  return visible;
}
