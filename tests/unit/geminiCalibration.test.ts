// Manual Gemini /usage readings: calibration factor, estimate, labels and input validation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveCalibrationFactor,
  estimateWindow,
  geminiCheckLabel,
  parseAgyUsageJson,
  validateGeminiManualInput,
} from '../../shared/geminiCalibration';

const H = 3600_000;
const t0 = Date.parse('2026-11-30T10:00:00');
const reset = t0 + 4 * H;
const reading = (pctLeft: number, at: number, resetAt = reset) => ({ pctLeft, resetAt, at });

test('factor: 80 -> 60 over $1.00 of local usage is 20 %/USD', () => {
  assert.equal(deriveCalibrationFactor(reading(80, t0), reading(60, t0 + H, reset + 60_000), 1, 10), 20);
});

test('no factor from a different window, rising usage, tiny usage or readings out of order', () => {
  assert.equal(deriveCalibrationFactor(reading(80, t0), reading(90, reset + H, reset + 5 * H), 1, 10), null);
  assert.equal(deriveCalibrationFactor(reading(50, t0), reading(60, t0 + H), 1, 10), null);
  assert.equal(deriveCalibrationFactor(reading(80, t0), reading(60, t0 + H), 0.001, 10), null);
  assert.equal(deriveCalibrationFactor(reading(80, t0 + H), reading(60, t0), 1, 10), null);
});

test('factor is clamped to a tenth .. ten times the default', () => {
  assert.equal(deriveCalibrationFactor(reading(80, t0), reading(20, t0 + H), 0.1, 10), 100);
  assert.equal(deriveCalibrationFactor(reading(80, t0), reading(79, t0 + H), 100, 10), 1);
});

test('estimate subtracts local usage, never goes below 0 and stops at the reset', () => {
  const e = estimateWindow(reading(60, t0), t0 + H, 2, 20);
  assert.deepEqual([e.applies, e.pctLeft], [true, 20]);
  assert.equal(estimateWindow(reading(10, t0), t0 + H, 5, 20).pctLeft, 0);
  assert.equal(estimateWindow(reading(10, t0), t0 + H, -5, 20).pctLeft, 10);
  assert.equal(estimateWindow(reading(60, t0), reset + 1, 0, 20).applies, false);
  assert.equal(estimateWindow(reading(60, t0), reset, 0, 20).applies, false);
});

test('labels', () => {
  assert.equal(geminiCheckLabel(t0, t0 + 60_000), 'Exact as of 10:00');
  assert.equal(geminiCheckLabel(t0, t0 + 5 * 60_000), 'Estimate · last checked 5m ago');
  assert.equal(geminiCheckLabel(t0, t0 + 2 * H), 'Estimate · last checked 2h ago');
  assert.equal(geminiCheckLabel(t0, t0 + 72 * H), 'Estimate · last checked 3d ago');
  assert.equal(geminiCheckLabel(undefined, t0), 'Estimate (not checked yet)');
});

test('validation', () => {
  const ok = { fiveHourPctLeft: 50, fiveHourResetMs: 2 * H, weeklyPctLeft: 70, weeklyResetMs: 3 * 24 * H };
  assert.equal(validateGeminiManualInput(ok), null);
  assert.equal(validateGeminiManualInput({ ...ok, fiveHourPctLeft: 0, weeklyPctLeft: 100, thirdPartyWeeklyPctLeft: 5 }), null);
  for (const bad of [
    { fiveHourPctLeft: 101 },
    { fiveHourPctLeft: undefined },
    { weeklyPctLeft: Number.NaN },
    { weeklyPctLeft: '50' as never },
    { fiveHourResetMs: 6 * H },
    { weeklyResetMs: 0 },
    { weeklyResetMs: 8 * 24 * H },
    { weeklyResetMs: Number.POSITIVE_INFINITY },
    { thirdPartyWeeklyPctLeft: -1 },
    { thirdPartyFiveHourPctLeft: 200 },
  ]) {
    assert.equal(typeof validateGeminiManualInput({ ...ok, ...bad }), 'string', JSON.stringify(bad));
  }
});

// Shape of `agy usage --json` from agy 1.5.22 (Dec 2026), trimmed
const AGY_USAGE = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t92%\t...',
  num_turns: 0,
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9167866110801697, reset_time: '2026-12-09T02:09:51Z' },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.8470941781997681, reset_time: '2026-12-02T22:39:11Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-05T19:10:00Z' },
            { id: '3p-5h', window: '5h', disabled: true, remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
});

test('agy usage --json becomes a reading: % left, reset times; disabled buckets skipped', () => {
  const at = Date.parse('2026-12-02T21:23:00Z');
  const r = parseAgyUsageJson(AGY_USAGE, at)!;
  assert.equal(Math.round(r.weekly!.pctLeft), 92);
  assert.equal(r.weekly!.resetAt, Date.parse('2026-12-09T02:09:51Z'));
  assert.equal(Math.round(r.fiveHour!.pctLeft), 85);
  assert.equal(r.fiveHour!.at, at);
  assert.equal(r.thirdPartyWeekly!.pctLeft, 0);
  assert.equal(r.thirdPartyFiveHour, undefined);
  // a window whose reset already passed is left out
  const late = parseAgyUsageJson(AGY_USAGE, Date.parse('2026-12-03T00:00:00Z'))!;
  assert.equal(late.fiveHour, undefined);
  assert.ok(late.weekly);
});

test('agy usage output that is not the JSON shape gives null', () => {
  assert.equal(parseAgyUsageJson('Gemini Models\tWeekly Limit Remaining\t92%', 0), null);
  assert.equal(parseAgyUsageJson('{"status":"ERROR"}', 0), null);
  assert.equal(parseAgyUsageJson('{"command":{"data":{"groups":[{"buckets":[{"id":"gemini-5h","remaining_fraction":"x"}]}]}}}', 0), null);
});

test('agy readings are labelled live, then by age; manual ones as before', () => {
  const now = 10 * 3600_000;
  assert.equal(geminiCheckLabel(now - 60_000, now, 'agy'), 'Live from agy');
  assert.equal(geminiCheckLabel(now - 25 * 60_000, now, 'agy'), 'From agy · 25m ago');
  assert.equal(geminiCheckLabel(undefined, now, 'agy'), 'Estimate (not checked yet)');
  assert.equal(geminiCheckLabel(now - 25 * 60_000, now, 'manual'), 'Estimate · last checked 25m ago');
});
