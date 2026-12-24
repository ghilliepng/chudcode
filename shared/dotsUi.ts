import type { DotsCallAction, DotsState } from './types';

/** Shown wherever the signed-in user's own Dot name isn't known (signed out, still loading, no profile). */
export const GENERIC_DOT_NAME = 'ChatGPT Dot';
export const DOTS_VIEW_TITLE = 'ChatGPT Dots';

/** The Dot's own name as read from the official view, or the generic label. */
export function dotDisplayName(dotName: string | null | undefined): string {
  return dotName?.trim() || GENERIC_DOT_NAME;
}

/** Command palette wording. */
export function dotPaletteLabels(dotName: string | null | undefined): { toggle: string; toggleHint: string; external: string } {
  const name = dotDisplayName(dotName);
  return {
    toggle: name === GENERIC_DOT_NAME ? `Toggle Floating ${name} Widget` : `Toggle Floating ${name} Widget (ChatGPT Dots)`,
    toggleHint: `Show or hide the draggable ${name} call widget without leaving your coding workspace`,
    external: `Open ${name} in Browser App Window`,
  };
}

/** Tooltip of the sidebar's Dot shortcut. */
export function dotShortcutTitle(s: {
  dotName?: string | null;
  embedFailed?: boolean;
  callActive: boolean;
  open?: boolean;
  timerText?: string;
}): string {
  const name = dotDisplayName(s.dotName);
  const timer = s.timerText ? ` (${s.timerText})` : '';
  if (s.embedFailed) {
    return `${name === GENERIC_DOT_NAME ? name : `${name} (ChatGPT Dots)`} — opens in browser app window (Ctrl+Shift+D)`;
  }
  if (s.callActive) {
    return s.open
      ? `${name} · Call active${timer} — click to hide floating widget (Ctrl+Shift+D)`
      : `${name} · Call active in background${timer} — click to show floating widget (Ctrl+Shift+D)`;
  }
  return s.open
    ? `Hide floating ${name} widget (keeps session alive, Ctrl+Shift+D)`
    : `Open floating ${name} widget (Ctrl+Shift+D)`;
}

export type DotsCompactMode =
  | 'embed-failed'
  | 'active-call'
  | 'call-controls-lost'
  | 'ready'
  | 'connecting'
  | 'stalled'
  | 'sign-in'
  | 'open-official';

/** States with no working call control, where the card offers Reconnect. */
export const RECONNECT_MODES: ReadonlySet<DotsCompactMode> = new Set(['call-controls-lost', 'stalled', 'sign-in', 'open-official']);

/** Reloading the Dot page now would, or might, end a call. */
export function reloadMayEndCall(s: Pick<DotsState, 'callStatus' | 'callControlsLost'>): boolean {
  return s.callStatus === 'active' || Boolean(s.callControlsLost);
}

export interface DotsCompactPresentation {
  mode: DotsCompactMode;
  subtitle: string;
  /** True only while genuinely loading or hydrating the official Dots view before controls settle. */
  isConnecting: boolean;
  /** True only when the real official Start Call control is confirmed visible & enabled. */
  canStartCall: boolean;
}

/**
 * Pure presentation state machine for the compact ChatGPT Dots widget.
 * Guarantees one stable Connecting state while genuinely initializing/hydrating, never fakes readiness,
 * and never flickers back to Sign-in / Open Official View while loading or after real controls are confirmed.
 */
export function deriveDotsCompactPresentation(
  dotsState: DotsState,
  pendingAction: DotsCallAction | null,
  verifiedTimerDisplay: string
): DotsCompactPresentation {
  if (dotsState.embedFailed) {
    return {
      mode: 'embed-failed',
      subtitle: 'Unavailable',
      isConnecting: false,
      canStartCall: false,
    };
  }

  // Checked before sign-in/connecting: a call that may still be running must never look like it ended.
  if (dotsState.callControlsLost) {
    return {
      mode: 'call-controls-lost',
      subtitle: dotsState.callStatus === 'active' ? verifiedTimerDisplay || '00:00' : 'Call may be on',
      isConnecting: false,
      canStartCall: false,
    };
  }

  if (dotsState.callStatus === 'active') {
    return {
      mode: 'active-call',
      subtitle: verifiedTimerDisplay || '00:00',
      isConnecting: false,
      canStartCall: false,
    };
  }

  if (dotsState.onDotsPage && dotsState.callStatus === 'idle' && dotsState.controls.canStart) {
    return {
      mode: 'ready',
      subtitle: pendingAction === 'start' ? 'Connecting…' : 'Ready',
      isConnecting: false,
      canStartCall: true,
    };
  }

  if (!dotsState.mounted || dotsState.loading || Boolean(dotsState.hydrating)) {
    if (dotsState.connectStalled) {
      return { mode: 'stalled', subtitle: 'Not responding', isConnecting: false, canStartCall: false };
    }
    return {
      mode: 'connecting',
      subtitle: 'Connecting…',
      isConnecting: true,
      canStartCall: false,
    };
  }

  if (!dotsState.onDotsPage) {
    return {
      mode: 'sign-in',
      subtitle: 'Sign in',
      isConnecting: false,
      canStartCall: false,
    };
  }

  return {
    mode: 'open-official',
    subtitle: 'No call controls',
    isConnecting: false,
    canStartCall: false,
  };
}
