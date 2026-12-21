import type { Session } from '../../shared/types';
import {
  computeDescendantRunSummary,
  effectiveSnoozed,
  isThreadWorking,
  STALE_EXIT_MS,
  WORKING_EXIT_GRACE_MS,
  type UnreadBadgeState,
} from '../../shared/threadList';

interface TrackedState {
  working: boolean;
  pending: { deadline: number; completedAt: number | null } | null;
  placement: string | null;
  endedAt: number | null;
  orderedAt: number | null;
}

/**
 * 1:1 port of t3code `createInboxReturnTracker`:
 * Holds a recently-running thread in the Working shelf for 2 s (`WORKING_EXIT_GRACE_MS`) in case
 * a continuation or queued message starts right away — UNLESS the thread needs approval/input,
 * failed, hit a rate limit, or was moved/settled/pinned by the user, in which case it returns
 * immediately to the top of Active.
 */
export function createInboxReturnTracker() {
  const states = new Map<string, TrackedState>();
  const returns = new Map<string, number>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let version = 0;

  const schedule = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    let next = Infinity;
    for (const state of states.values()) {
      if (state.pending !== null) next = Math.min(next, state.pending.deadline);
    }
    if (next === Infinity) return;
    timer = setTimeout(() => {
      const at = Date.now();
      for (const [id, state] of states) {
        if (state.pending !== null && state.pending.deadline <= at) {
          state.working = false;
          returns.set(id, state.pending.completedAt ?? at);
          state.pending = null;
        }
      }
      schedule();
      version += 1;
      for (const listener of listeners) listener();
    }, Math.max(0, next - Date.now()));
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => version,
    observe(
      sessions: readonly Session[] | null,
      pendingConfirmIds?: ReadonlySet<string>,
      descendantConfirmIds?: ReadonlySet<string>,
      unreadBySession?: Record<string, UnreadBadgeState>,
      descendantAttnByParent?: ReadonlyMap<string, 'confirm' | 'needs_input' | 'finished'>
    ): {
      readonly isWorking: (s: Session) => boolean;
      readonly returnedAt: (s: Session) => number | undefined;
    } {
      if (sessions === null) {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        states.clear();
        returns.clear();
        return {
          isWorking: (s) =>
            isThreadWorking(s, {
              hasPendingConfirm: pendingConfirmIds?.has(s.id),
              descendantConfirm: descendantConfirmIds?.has(s.id),
              unreadState: unreadBySession?.[s.id],
              descendantAttn: descendantAttnByParent?.get(s.id) ?? null,
            }),
          returnedAt: () => undefined,
        };
      }

      const descendantRuns = computeDescendantRunSummary(sessions);
      const present = new Set<string>();
      const at = Date.now();
      for (const s of sessions) {
        present.add(s.id);
        const previous = states.get(s.id);
        const hasPendingConfirm = Boolean(pendingConfirmIds?.has(s.id));
        const descendantConfirm = Boolean(descendantConfirmIds?.has(s.id));
        const hasRunningDescendant = descendantRuns.runningAncestors.has(s.id);
        const unreadState = unreadBySession?.[s.id];
        const descendantAttn = descendantAttnByParent?.get(s.id) ?? null;
        const actual = isThreadWorking(s, {
          hasPendingConfirm,
          descendantConfirm,
          hasRunningDescendant,
          unreadState,
          descendantAttn,
        });
        const placement =
          actual || previous?.working
            ? JSON.stringify([
                s.archived ?? false,
                s.pinnedAt ?? null,
                s.settledOverride ?? null,
                s.settledAt ?? null,
                s.snoozedAt ?? null,
                s.snoozedUntil ?? null,
                s.activeOrderKey ?? null,
              ])
            : null;
        const actionable =
          hasPendingConfirm ||
          descendantConfirm ||
          unreadState === 'needs_input' ||
          descendantAttn === 'needs_input' ||
          s.status === 'error' ||
          s.status === 'rate_limited';
        const moved = previous !== undefined && previous.placement !== placement;
        const excluded =
          Boolean(s.archived) ||
          s.pinnedAt != null ||
          s.settledOverride === 'settled' ||
          effectiveSnoozed(s, {
            nowMs: at,
            hasPendingConfirm: hasPendingConfirm || descendantConfirm,
            unreadState,
          });

        const ownEndedAt = s.lastRunCompletedAt ?? null;
        const descEndedAt = descendantRuns.latestDescendantCompletedAtByParent.get(s.id) ?? null;
        const endedAt =
          ownEndedAt !== null && descEndedAt !== null
            ? Math.max(ownEndedAt, descEndedAt)
            : (ownEndedAt ?? descEndedAt);
        const endedLongAgo =
          endedAt !== null && endedAt <= at - STALE_EXIT_MS && previous?.endedAt !== endedAt;
        const completedAt =
          endedAt !== previous?.endedAt ? endedAt : (previous?.pending?.completedAt ?? null);
        const pending =
          !actual && previous?.working && !actionable && !moved && !excluded && !endedLongAgo
            ? { deadline: previous.pending?.deadline ?? at + WORKING_EXIT_GRACE_MS, completedAt }
            : null;
        const working = actual || (pending !== null && pending.deadline > at);
        if (previous?.working && !working) {
          returns.set(s.id, completedAt ?? at);
        }
        const orderedAt = s.activeOrderAt ?? null;
        if (previous !== undefined && previous.orderedAt !== orderedAt) {
          returns.delete(s.id);
        }
        states.set(s.id, {
          working,
          pending: working ? pending : null,
          placement,
          endedAt,
          orderedAt,
        });
      }

      for (const id of [...states.keys()]) {
        if (!present.has(id)) {
          states.delete(id);
          returns.delete(id);
        }
      }
      schedule();

      const observedWorking = new Map<string, boolean>();
      states.forEach((st, id) => observedWorking.set(id, st.working));
      const observedReturns = new Map(returns);
      return {
        isWorking: (s) =>
          observedWorking.get(s.id) ??
          isThreadWorking(s, {
            hasPendingConfirm: pendingConfirmIds?.has(s.id),
            descendantConfirm: descendantConfirmIds?.has(s.id),
            hasRunningDescendant: descendantRuns.runningAncestors.has(s.id),
            unreadState: unreadBySession?.[s.id],
            descendantAttn: descendantAttnByParent?.get(s.id) ?? null,
          }),
        returnedAt: (s) => observedReturns.get(s.id),
      };
    },
  };
}
