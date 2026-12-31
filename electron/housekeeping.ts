import {
  normalizePathForCompare,
  sweepParkedWorktreeTrash,
  type SweepTrashResult,
} from './worktreeCleanup';

/**
 * One timer for the main process's periodic chores (instead of one setInterval each). Every task runs
 * every `everyTicks` ticks; a task that only feeds the UI can pause while the window is hidden or
 * minimised and simply runs again on its next due tick.
 */
export interface HousekeepingTask {
  name: string;
  /** Runs on every Nth tick (1 = every tick). */
  everyTicks: number;
  run: () => void;
  /** Skip while the window is hidden or minimised. */
  pauseWhenHidden?: boolean;
}

export const HOUSEKEEPING_TICK_MS = 15_000;

export function createHousekeeping(
  tasks: HousekeepingTask[],
  isHidden: () => boolean,
  onError: (name: string, err: unknown) => void = () => {}
) {
  let tickCount = 0;
  let timer: NodeJS.Timeout | null = null;

  function tick(): void {
    tickCount++;
    const hidden = isHidden();
    for (const task of tasks) {
      if (tickCount % task.everyTicks !== 0) continue;
      if (hidden && task.pauseWhenHidden) continue;
      try {
        task.run();
      } catch (err) {
        onError(task.name, err);
      }
    }
  }

  return {
    start(tickMs = HOUSEKEEPING_TICK_MS): void {
      if (timer) return;
      timer = setInterval(tick, tickMs);
      timer.unref?.();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },
    tick,
  };
}

export const WORKTREE_TRASH_SWEEP_EVERY_TICKS = Math.round(300_000 / HOUSEKEEPING_TICK_MS);

/**
 * Creates a periodic housekeeping task that best-effort sweeps previously parked `.trash` worktree
 * remnants across known project roots once Windows file locks are released.
 */
export function createWorktreeTrashSweepTask(
  getProjectRoots: () => Iterable<string>,
  opts?: {
    everyTicks?: number;
    sweep?: (repoRoot: string) => SweepTrashResult;
    onResult?: (repoRoot: string, result: SweepTrashResult) => void;
  }
): HousekeepingTask {
  const sweep = opts?.sweep ?? ((root: string) => sweepParkedWorktreeTrash(root));
  return {
    name: 'worktree-trash-sweep',
    everyTicks: opts?.everyTicks ?? WORKTREE_TRASH_SWEEP_EVERY_TICKS,
    run: () => {
      const seen = new Set<string>();
      for (const rawRoot of getProjectRoots()) {
        if (!rawRoot || !rawRoot.trim()) continue;
        const key = normalizePathForCompare(rawRoot);
        if (seen.has(key)) continue;
        seen.add(key);
        const res = sweep(rawRoot);
        opts?.onResult?.(rawRoot, res);
      }
    },
  };
}
