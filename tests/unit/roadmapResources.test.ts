import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  createDefaultPcResourceSettings,
  evaluateTaskAdmission,
  formatMinutesAsTime,
  inferResourceProfile,
  parseTimeToMinutes,
  resolveActivePcMode,
  sumResourceUsage,
  type PcResourceSettings,
} from '../../src/components/roadmap/roadmapResources.logic';

describe("roadmapResources.logic", () => {
  test("resolves scheduled Exclusive and Light-Only windows including overnight wrap", () => {
    const settings: PcResourceSettings = {
      capacity: { cpu: 6, gpu: 4, ram: 6 },
      override: "auto",
      blocks: [
        {
          id: "day-light",
          label: "Daytime Light",
          days: [1], // Monday
          startMinute: 9 * 60,
          endMinute: 17 * 60,
          mode: "light-only",
          enabled: true,
        },
        {
          id: "night-exclusive",
          label: "Late Gaming",
          days: [1], // Monday 22:00 -> Tuesday 02:00
          startMinute: 22 * 60,
          endMinute: 2 * 60,
          mode: "exclusive",
          enabled: true,
        },
      ],
    };

    // Monday 12:00 -> light-only
    const monNoon = new Date(2026, 11, 14, 12, 0); // Dec 14, 2026 is Monday
    assert.equal(resolveActivePcMode(settings, monNoon).mode, "light-only");

    // Monday 18:30 -> full autonomy
    const monEve = new Date(2026, 11, 14, 18, 30);
    assert.equal(resolveActivePcMode(settings, monEve).mode, "full");

    // Tuesday 01:00 (wrapped from Monday 22:00) -> exclusive
    const tueEarly = new Date(2026, 11, 15, 1, 0);
    assert.equal(resolveActivePcMode(settings, tueEarly).mode, "exclusive");
  });

  test("blocks heavy tasks during light-only windows and when CPU/GPU/RAM budget overflows", () => {
    const base = createDefaultPcResourceSettings();

    const fixedNow = new Date(2026, 11, 14, 12, 0);
    const lightMode = resolveActivePcMode({ ...base, override: "light-only" }, fixedNow);
    assert.equal(
      evaluateTaskAdmission({
        taskProfile: "light",
        runningUsage: { cpu: 0, gpu: 0, ram: 0 },
        activeMode: lightMode,
      }).allowed
    , true);
    assert.equal(
      evaluateTaskAdmission({
        taskProfile: "heavy",
        runningUsage: { cpu: 0, gpu: 0, ram: 0 },
        activeMode: lightMode,
      }).allowed
    , false);

    const fullMode = resolveActivePcMode({ ...base, override: "full" }, fixedNow);
    const runningOneHeavy = sumResourceUsage(["heavy"]);
    // One heavy uses CPU 4/6, GPU 3/4, RAM 4/6 -> second heavy must be blocked, light is allowed!
    assert.equal(
      evaluateTaskAdmission({
        taskProfile: "heavy",
        runningUsage: runningOneHeavy,
        activeMode: fullMode,
      }).allowed
    , false);
    assert.equal(
      evaluateTaskAdmission({
        taskProfile: "light",
        runningUsage: runningOneHeavy,
        activeMode: fullMode,
      }).allowed
    , true);
  });

  test("infers resource profiles and formats/parses schedule times cleanly", () => {
    assert.equal(inferResourceProfile({ title: "RunUAT BuildCookRun Shipping" }), "heavy");
    assert.equal(inferResourceProfile({ title: "Fix header alignment gap" }), "light");
    assert.equal(formatMinutesAsTime(9 * 60 + 30), "09:30");
    assert.equal(parseTimeToMinutes("21:45"), 21 * 60 + 45);
  });
});
