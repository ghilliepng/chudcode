// The merged housekeeping timer: each task runs on its own cadence, UI-only tasks pause while hidden.
import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHousekeeping,
  createWorktreeTrashSweepTask,
  HOUSEKEEPING_TICK_MS,
} from '../../electron/housekeeping';

beforeEach(() => mock.timers.enable({ apis: ['setInterval'] }));
afterEach(() => mock.timers.reset());

test('tasks run on their own cadence off one timer', () => {
  const runs: Record<string, number> = { fast: 0, slow: 0 };
  const hk = createHousekeeping(
    [
      { name: 'fast', everyTicks: 1, run: () => runs.fast++ },
      { name: 'slow', everyTicks: 4, run: () => runs.slow++ },
    ],
    () => false
  );
  hk.start();
  mock.timers.tick(HOUSEKEEPING_TICK_MS * 8);
  assert.deepEqual(runs, { fast: 8, slow: 2 });
  hk.stop();
  mock.timers.tick(HOUSEKEEPING_TICK_MS * 4);
  assert.equal(runs.fast, 8);
});

test('hidden window pauses only the tasks that ask for it; a throwing task does not stop the others', () => {
  let hidden = true;
  const runs = { ui: 0, always: 0 };
  const errors: string[] = [];
  const hk = createHousekeeping(
    [
      { name: 'boom', everyTicks: 1, run: () => { throw new Error('x'); } },
      { name: 'ui', everyTicks: 1, run: () => runs.ui++, pauseWhenHidden: true },
      { name: 'always', everyTicks: 1, run: () => runs.always++ },
    ],
    () => hidden,
    (name) => errors.push(name)
  );
  hk.start();
  mock.timers.tick(HOUSEKEEPING_TICK_MS * 3);
  assert.deepEqual(runs, { ui: 0, always: 3 });
  hidden = false;
  mock.timers.tick(HOUSEKEEPING_TICK_MS);
  assert.deepEqual(runs, { ui: 1, always: 4 });
  assert.equal(errors.length, 4);
  hk.stop();
});

test('worktree trash sweep task deduplicates normalized project roots and forwards results', () => {
  const swept: string[] = [];
  const reported: Array<{ root: string; removed: number }> = [];
  const task = createWorktreeTrashSweepTask(
    () => [
      'C:\\Projects\\App',
      'c:/projects/app/',
      '',
      'C:\\Projects\\Other',
    ],
    {
      everyTicks: 2,
      sweep: (root) => {
        swept.push(root);
        return { removed: 1, remaining: 0, warnings: [] };
      },
      onResult: (root, res) => reported.push({ root, removed: res.removed }),
    }
  );
  const hk = createHousekeeping([task], () => true);
  hk.start();
  mock.timers.tick(HOUSEKEEPING_TICK_MS * 2);
  assert.equal(swept.length, process.platform === 'win32' ? 2 : 3);
  assert.equal(reported.length, swept.length);
  assert.equal(reported[0]?.removed, 1);
  hk.stop();
});
