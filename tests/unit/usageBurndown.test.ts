import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { LimitPool, LimitPoolWindow } from '../../src/components/usage/usageLimits';
import type { DriverKind } from '../../src/components/roadmap/ui';

import {
  BURNDOWN_BIAS_PRESETS,
  buildBurndownTimelineFromPools,
  createDefaultProfile,
  defaultBiasPresetForSeries,
  evaluateCurveTarget,
  generateWaypointsFromExponent,
  interpolateCalendarValue,
  rankSeriesForNextTask,
  targetRemainingPercent,
  updateBurndownWaypoint,
} from '../../src/components/usage/usageBurndown.logic';

function closeTo(actual: number, expected: number, digits = 2): void {
  assert.ok(
    Math.abs(expected - actual) < Math.pow(10, -digits) / 2,
    `expected ${actual} to be close to ${expected} (${digits} digits)`,
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

function makePool(input: {
  driver: DriverKind;
  now: number;
  windows: readonly {
    readonly id: string;
    readonly kind: "weekly" | "session";
    readonly label: string;
    readonly usedPercent: number;
    readonly elapsedDays?: number;
    readonly durationMins?: number;
  }[];
}): LimitPool {
  const rawWindows = input.windows.map((w) => {
    const durationMins = w.durationMins ?? (w.kind === "session" ? 300 : 7 * 24 * 60);
    const durationMs = durationMins * 60 * 1000;
    const elapsedMs = (w.elapsedDays ?? (w.kind === "session" ? 0.1 : 3.5)) * DAY_MS;
    const remainingMs = Math.max(0, durationMs - elapsedMs);
    return {
      id: w.id,
      kind: w.kind,
      label: w.label,
      usedPercent: w.usedPercent,
      windowDurationMins: durationMins,
      resetsAt: new Date(input.now + remainingMs).toISOString(),
    };
  });

  const poolWindows: LimitPoolWindow[] = rawWindows.map((window) => {
    const remaining = Math.round(100 - window.usedPercent);
    const resetAt = Date.parse(window.resetsAt);
    const durationMs = window.windowDurationMins * 60 * 1000;
    const paceRemaining = Math.round(((resetAt - input.now) / durationMs) * 100);
    return {
      id: window.id,
      kind: window.kind,
      label: window.label,
      members: [{ window }],
      remainingPercent: remaining,
      usedPercent: window.usedPercent,
      paceRemainingPercent: paceRemaining,
      resets: [{ at: resetAt }],
    };
  });

  return {
    driver: input.driver,
    accounts: [{}],
    windows: poolWindows,
  };
}

describe("usageBurndown.logic", () => {
  test("assigns Astra/Codex front-loaded, Gemini balanced, and Claude steady bias by default", () => {
    assert.equal(defaultBiasPresetForSeries("codex"), "front-loaded");
    assert.equal(defaultBiasPresetForSeries("antigravity"), "balanced");
    assert.equal(defaultBiasPresetForSeries("claudeAgent"), "steady");

    assert.ok((BURNDOWN_BIAS_PRESETS["front-loaded"].exponent) > BURNDOWN_BIAS_PRESETS.balanced.exponent);
    assert.ok((BURNDOWN_BIAS_PRESETS.balanced.exponent) > BURNDOWN_BIAS_PRESETS.steady.exponent);
  });

  test("spans calendar timeline from earliest cycle start to latest reset across staggered models", () => {
    const now = Date.parse("2026-12-13T12:00:00.000Z");
    const claudePool = makePool({
      driver: "claudeAgent",
      now,
      windows: [
        { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 16, elapsedDays: 3.2 },
        { id: "session", kind: "session", label: "5h", usedPercent: 28, elapsedDays: 0.1 },
      ],
    });
    const codexPool = makePool({
      driver: "codex",
      now,
      windows: [
        { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 5, elapsedDays: 0.5 },
        { id: "primary", kind: "session", label: "5h", usedPercent: 10, elapsedDays: 0.05 },
      ],
    });

    const timeline = buildBurndownTimelineFromPools(
      [claudePool, codexPool],
      now,
      [],
      createDefaultProfile(),
    );

    assert.equal((timeline.visibleSeries).length, 2);
    // Earliest cycle started with Claude (3.2 days ago), latest ends with Codex (6.5 days from now).
    closeTo(timeline.startAt, now - 3.2 * DAY_MS, -3);
    closeTo(timeline.endAt, now + 6.5 * DAY_MS, -3);

    const claude = timeline.visibleSeries.find((s) => s.driver === "claudeAgent");
    assert.equal(claude?.sessionWindow?.remainingPercent, 72);
    closeTo(interpolateCalendarValue(claude!.predictedPoints, claude!.cycleEndAt), claude!.projectedRemainingAtReset,
      1);
  });

  test("nests Claude Fable under Claude Weekly and default-hides Fable and Antigravity 3P", () => {
    const now = Date.parse("2026-12-13T12:00:00.000Z");
    const claudePool = makePool({
      driver: "claudeAgent",
      now,
      windows: [
        { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 16, elapsedDays: 3.1 },
        {
          id: "weekly-fable",
          kind: "weekly",
          label: "Weekly · Fable",
          usedPercent: 15,
          elapsedDays: 3.1,
        },
      ],
    });
    const agPool = makePool({
      driver: "antigravity",
      now,
      windows: [
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini Models · Weekly",
          usedPercent: 2,
          elapsedDays: 0.5,
        },
        {
          id: "3p-weekly",
          kind: "weekly",
          label: "Claude and GPT models · Weekly",
          usedPercent: 0,
          elapsedDays: 3.5,
        },
      ],
    });

    const timeline = buildBurndownTimelineFromPools(
      [claudePool, agPool],
      now,
      [],
      createDefaultProfile(),
    );

    assert.equal((timeline.allSeries).length, 4);
    assert.equal((timeline.visibleSeries).length, 2);
    assert.deepEqual(timeline.visibleSeries.map((s) => s.id), [
      "claudeAgent:weekly",
      "antigravity:gemini-weekly",
    ]);
    assert.deepEqual(timeline.visibleSeries.map((s) => s.shortLabel), ["Claude", "Gemini"]);
    assert.deepEqual(timeline.visibleSeries.map((s) => s.label), [
      "Claude · Weekly",
      "Gemini",
    ]);
    const nested = timeline.subLimitsByParent.get("claudeAgent:weekly") ?? [];
    assert.equal((nested).length, 1);
    assert.equal(nested[0]?.id, "claudeAgent:weekly-fable");
    // Distinct color tints for same-provider pools.
    const ag3p = timeline.allSeries.find((s) => s.id === "antigravity:3p-weekly");
    const agGem = timeline.allSeries.find((s) => s.id === "antigravity:gemini-weekly");
    assert.notEqual(ag3p?.color, agGem?.color);
  });

  test("evaluates custom draggable waypoints and ranks Astra ahead of Gemini ahead of Claude mid-week", () => {
    const now = Date.parse("2026-12-13T12:00:00.000Z");
    const customCurve = {
      exponent: 1.0,
      density: 3 as const,
      waypoints: [
        { fraction: 0.25, remaining: 60 },
        { fraction: 0.5, remaining: 30 },
        { fraction: 0.75, remaining: 10 },
      ],
    };
    closeTo(evaluateCurveTarget(0.5, customCurve), 30, 5);
    closeTo(evaluateCurveTarget(0.375, customCurve), 45, 5);
    assert.equal((generateWaypointsFromExponent(2.4, 6)).length, 6);
    assert.ok((targetRemainingPercent(0.5, 2.4)) < 25);

    const pools = [
      makePool({
        driver: "claudeAgent",
        now,
        windows: [
          { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 45, elapsedDays: 3.5 },
        ],
      }),
      makePool({
        driver: "antigravity",
        now,
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 45,
            elapsedDays: 3.5,
          },
        ],
      }),
      makePool({
        driver: "codex",
        now,
        windows: [
          { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 45, elapsedDays: 3.5 },
        ],
      }),
    ];

    const timeline = buildBurndownTimelineFromPools(pools, now, [], createDefaultProfile());
    const ranked = rankSeriesForNextTask(timeline.visibleSeries);
    assert.deepEqual(ranked.map((item) => item.driver), [
      "codex",
      "antigravity",
      "claudeAgent",
    ]);
    assert.ok((ranked[0]!.safeTodayPercent) > ranked[2]!.safeTodayPercent);
  });

  test("enforces monotonic non-increasing waypoints when autoAdjust is enabled", () => {
    const start = [
      { fraction: 0.25, remaining: 75 },
      { fraction: 0.5, remaining: 50 },
      { fraction: 0.75, remaining: 25 },
    ];
    // Pulling Day 1 down to 20% must pull down future points (50%, 25%) to 20%.
    const pulledDown = updateBurndownWaypoint(start, 0, 20, true);
    assert.deepEqual(pulledDown.map((wp) => wp.remaining), [20, 20, 20]);

    // Pushing Day 3 up to 60% must push up earlier point (50%) to 60% while keeping 75%.
    const pushedUp = updateBurndownWaypoint(start, 2, 60, true);
    assert.deepEqual(pushedUp.map((wp) => wp.remaining), [75, 60, 60]);

    // When autoAdjust is disabled, other points stay untouched.
    const free = updateBurndownWaypoint(start, 0, 20, false);
    assert.deepEqual(free.map((wp) => wp.remaining), [20, 50, 25]);
  });
});
