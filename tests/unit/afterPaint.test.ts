// Regression checks for scheduleAfterPaint deferral & cancellation.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { scheduleAfterPaint } from '../../src/utils/afterPaint';

function withFakeWindow(run: (ctrl: {
  flushRaf: () => void;
  flushTimers: () => void;
  pendingRafs: () => number;
  pendingTimers: () => number;
}) => void): void {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  let nextId = 1;
  const rafs = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, { fn: () => void; delay: number }>();

  (globalThis as Record<string, unknown>).window = {
    requestAnimationFrame(cb: FrameRequestCallback) {
      const id = nextId++;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id: number) {
      rafs.delete(id);
    },
    setTimeout(fn: () => void, delay = 0) {
      const id = nextId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
  };

  try {
    run({
      flushRaf: () => {
        const entries = [...rafs.entries()];
        rafs.clear();
        for (const [, cb] of entries) cb(16);
      },
      flushTimers: () => {
        const entries = [...timers.entries()];
        timers.clear();
        for (const [, item] of entries) item.fn();
      },
      pendingRafs: () => rafs.size,
      pendingTimers: () => timers.size,
    });
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
  }
}

describe('scheduleAfterPaint', () => {
  test('defers callback until after rAF AND post-paint timeout', () => {
    withFakeWindow((ctrl) => {
      let ran = 0;
      scheduleAfterPaint(() => {
        ran++;
      }, 80);
      assert.equal(ran, 0);
      assert.equal(ctrl.pendingRafs(), 1);
      assert.equal(ctrl.pendingTimers(), 0);

      ctrl.flushRaf();
      assert.equal(ran, 0);
      assert.equal(ctrl.pendingRafs(), 0);
      assert.equal(ctrl.pendingTimers(), 1);

      ctrl.flushTimers();
      assert.equal(ran, 1);
    });
  });

  test('cancel before rAF prevents scheduling timeout or running callback', () => {
    withFakeWindow((ctrl) => {
      let ran = 0;
      const cancel = scheduleAfterPaint(() => {
        ran++;
      }, 80);
      cancel();
      assert.equal(ctrl.pendingRafs(), 0);
      ctrl.flushRaf();
      ctrl.flushTimers();
      assert.equal(ran, 0);
    });
  });

  test('cancel after rAF clears timeout and prevents running callback', () => {
    withFakeWindow((ctrl) => {
      let ran = 0;
      const cancel = scheduleAfterPaint(() => {
        ran++;
      }, 80);
      ctrl.flushRaf();
      assert.equal(ctrl.pendingTimers(), 1);
      cancel();
      assert.equal(ctrl.pendingTimers(), 0);
      ctrl.flushTimers();
      assert.equal(ran, 0);
    });
  });
});
