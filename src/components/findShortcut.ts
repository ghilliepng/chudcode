/**
 * Which chat Ctrl+F belongs to. It works wherever the keyboard focus was left (sidebar, top bar,
 * file browser), so only chats on screen compete: the one holding focus, then a side agent panel
 * that was clicked last, and otherwise the main (or focused split) chat.
 */
export function ownsFindShortcut(o: {
  isFocusedPane: boolean;
  isSideChat: boolean;
  focusIn: 'this' | 'other' | null;
  pressedIn: 'this' | 'side' | null;
}): boolean {
  if (!o.isFocusedPane) return false;
  if (o.focusIn) return o.focusIn === 'this';
  return o.isSideChat ? o.pressedIn === 'this' : o.pressedIn !== 'side';
}

// Clicking chat text focuses nothing, so the last chat pressed on is remembered separately.
let pressedChat: Element | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener(
    'pointerdown',
    (e) => {
      pressedChat = e.target instanceof Element ? e.target.closest('main[data-chat-pane]') : null;
    },
    true
  );
}

const inSidePanel = (el: Element | null) => Boolean(el?.closest('[data-find-side-chat]'));

/** A full-window screen such as Settings lies over the chat. A small floating widget covers one spot at most. */
function isCovered(main: Element): boolean {
  const r = main.getBoundingClientRect();
  return [0.25, 0.5, 0.75].every((f) => {
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height * f);
    return top !== null && !main.contains(top);
  });
}

export function chatOwnsFindShortcut(main: Element, findBar: Element | null, isFocusedPane: boolean): boolean {
  if (isCovered(main)) return false;
  const active = document.activeElement;
  const pressed = pressedChat?.isConnected ? pressedChat : null;
  return ownsFindShortcut({
    isFocusedPane,
    isSideChat: inSidePanel(main),
    focusIn:
      active && (main.contains(active) || findBar?.contains(active))
        ? 'this'
        : active?.closest('main[data-chat-pane], [data-find-bar]')
          ? 'other'
          : null,
    pressedIn: pressed === main ? 'this' : inSidePanel(pressed) ? 'side' : null,
  });
}
