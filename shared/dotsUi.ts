import type { DotsCallAction, DotsState } from './types';

export type DotsCompactMode =
  | 'embed-failed'
  | 'active-call'
  | 'ready'
  | 'connecting'
  | 'sign-in'
  | 'open-official';

export interface DotsCompactPresentation {
  mode: DotsCompactMode;
  subtitle: string;
  /** True only while genuinely loading or hydrating the official Dots view before controls settle. */
  isConnecting: boolean;
  /** True only when the real official Start Call control is confirmed visible & enabled. */
  canStartCall: boolean;
}

/**
 * Pure presentation state machine for the compact Raiden widget.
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
    subtitle: 'Open view',
    isConnecting: false,
    canStartCall: false,
  };
}
