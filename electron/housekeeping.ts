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
