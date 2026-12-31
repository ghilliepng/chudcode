import { useLayoutEffect, type RefObject } from 'react';

/** The top-row slot, left of the Settings icons, that a chat pane renders its Find in Thread bar into. */
export const FIND_BAR_SLOT_ID = 'find-in-thread-slot';

/** The top row's two 12px gaps, and the least of the chat title the bar may leave showing. */
const HEADER_GAPS_PX = 24;
const MIN_TITLE_PX = 80;

/**
 * How far in from the slot's right end the bar sits so that it ends where the text column ends.
 * `room` is how far it can move without losing width: a column that reaches under the icons keeps
 * the bar beside them, and a row too tight for the full move takes as much of it as fits.
 */
export function findBarInset(slotRight: number, columnRight: number, room: number): number {
  return Math.max(0, Math.min(slotRight - columnRight, room));
}

/** Keeps the bar's right edge on the text column's right edge while `active`. */
export function useFindBarAlignment(
  active: boolean,
  barRef: RefObject<HTMLElement | null>,
  columnRef: RefObject<HTMLElement | null>
): void {
  useLayoutEffect(() => {
    const slot = document.getElementById(FIND_BAR_SLOT_ID);
    const header = slot?.parentElement;
    const title = header?.firstElementChild;
    const bar = barRef.current;
    const column = columnRef.current;
    if (!active || !slot || !title || !bar || !column) return;

    const reset = () => {
      slot.style.paddingRight = '';
      slot.style.minWidth = '';
    };
    const align = () => {
      reset();
      const slotRight = slot.getBoundingClientRect().right;
      const width = bar.getBoundingClientRect().width;
      const room = slotRight - title.getBoundingClientRect().left - MIN_TITLE_PX - HEADER_GAPS_PX - width;
      const inset = findBarInset(slotRight, column.getBoundingClientRect().right, room);
      if (inset === 0) return;
      // The minimum width makes the chat title give way, not the bar.
      slot.style.paddingRight = `${inset}px`;
      slot.style.minWidth = `${width + inset}px`;
    };

    align();
    // The scroller too: re-centring the column changes its padding and can move the column without resizing it.
    const observer = new ResizeObserver(align);
    for (const el of [column, column.parentElement, header, title, bar]) if (el) observer.observe(el);
    window.addEventListener('resize', align);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', align);
      reset();
    };
  }, [active, barRef, columnRef]);
}
