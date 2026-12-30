import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  createDefaultPcResourceSettings,
  evaluateTaskAdmission,
  formatMinutesAsTime,
  inferResourceProfile,
  parseTimeToMinutes,
  resolveActivePcMode,
  readPcResourceSettings,
  type PcLoad,
  type PcResourceSettings,
} from '../../src/components/roadmap/roadmapResources.logic';
import { DEFAULT_LOAD_LIMITS } from '../../shared/roadmapLoad';

describe("roadmapResources.logic", () => {
  test("resolves scheduled Exclusive and Light-Only windows including overnight wrap", () => {
    const settings: PcResourceSettings = {
      limits: DEFAULT_LOAD_LIMITS,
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

  test("blocks heavy tasks during light-only windows and when the live load leaves no room", () => {
    const base = createDefaultPcResourceSettings();
    const fixedNow = new Date(2026, 11, 14, 12, 0);
    const pcLoad = (ramGB: number): PcLoad => ({
      load: {
        cpuPct: 20,
        cpuThreads: 16,
        ram: { typicalGB: ramGB, peakGB: ramGB, totalGB: 32 },
        commit: null,
        gpu: null,
        seconds: 300,
        at: 0,
      },
      limits: base.limits,
      running: [],
      now: 0,
    });
    const check = (taskProfile: "light" | "heavy", override: "full" | "light-only" | "exclusive", load: PcLoad) =>
      evaluateTaskAdmission({
        taskProfile,
        pcLoad: load,
        activeMode: resolveActivePcMode({ ...base, override }, fixedNow),
      });
    assert.equal(check("light", "light-only", pcLoad(10)).allowed, true);
    assert.equal(check("heavy", "light-only", pcLoad(10)).allowed, false);
    assert.equal(check("light", "exclusive", pcLoad(10)).allowed, false);
    assert.equal(check("heavy", "full", pcLoad(10)).allowed, true);
    assert.equal(check("light", "full", pcLoad(27)).allowed, true);
    const held = check("heavy", "full", pcLoad(27));
    assert.equal(held.allowed, false);
    assert.match(held.reason ?? "", /^RAM: 27\.0 GB in use/);
    assert.equal(check("light", "full", { ...pcLoad(10), load: null }).allowed, false);
    // Gaming Mode: the same answer as the scheduler's admission()
    const gaming = { ...pcLoad(27), gamingMode: true };
    assert.equal(check("heavy", "full", gaming).allowed, true);
    assert.equal(check("heavy", "light-only", gaming).allowed, false);
    assert.equal(check("light", "exclusive", gaming).allowed, false);
  });

  test("settings saved before live load keep their mode and windows and get default limits", () => {
    const saved = { capacity: { cpu: 10, gpu: 6, ram: 10 }, override: "light-only", blocks: createDefaultPcResourceSettings().blocks };
    const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => JSON.stringify(saved) } });
    try {
      const read = readPcResourceSettings();
      assert.deepEqual(read, { limits: DEFAULT_LOAD_LIMITS, override: "light-only", blocks: saved.blocks });
    } finally {
      if (before) Object.defineProperty(globalThis, "localStorage", before);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  test("infers resource profiles and formats/parses schedule times cleanly", () => {
    assert.equal(inferResourceProfile({ title: "RunUAT BuildCookRun Shipping" }), "heavy");
    assert.equal(inferResourceProfile({ title: "Fix header alignment gap" }), "light");
    assert.equal(formatMinutesAsTime(9 * 60 + 30), "09:30");
    assert.equal(parseTimeToMinutes("21:45"), 21 * 60 + 45);
  });
});
