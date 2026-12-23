import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chargeEstimatedQuota, liveClaudeRoadmapQuota } from '../../electron/roadmap/quota';
import type { ClaudeUsageSnapshot } from '../../shared/types';

const now = Date.parse('2026-12-23T20:00:00Z');
const snapshot: ClaudeUsageSnapshot = { ok: true, source: 'live', fetchedAt: new Date(now - 1000).toISOString(), limits: [
  { id: 'five_hour', label: 'Session', leftPct: 37, usedPct: 63, resetsAt: '2026-12-23T21:00:00Z' },
  { id: 'seven_day', label: 'Weekly', leftPct: 92, usedPct: 8, resetsAt: '2026-12-27T00:00:00Z' },
  { id: 'seven_day_fable', label: 'Fable', leftPct: 2, usedPct: 98, resetsAt: '2026-12-27T00:00:00Z' },
] };
test('live Claude reset headroom does not double count 120% historical estimates', () => {
  const live = liveClaudeRoadmapQuota(snapshot, now);
  const quota = { 'claude-opus': 92, gemini: 13, ...live };
  chargeEstimatedQuota(quota, live, 'claude-opus', 120);
  chargeEstimatedQuota(quota, live, 'gemini', 10);
  assert.equal(quota['claude-opus'], 37);
  assert.equal(quota.gemini, 3);
  assert.equal(live['claude-fable'], 2);
  assert.equal(live['claude-sonnet'], 37);
});
test('exhausted session respects actual limit, model scoped limits remain isolated', () => {
  const limited = { ...snapshot, limits: snapshot.limits.map(w => w.id === 'five_hour' ? { ...w, leftPct: 0, usedPct: 100 } : w) };
  assert.equal(liveClaudeRoadmapQuota(limited, now)['claude-opus'], 0);
  const exhaustedFable = { ...snapshot, limits: snapshot.limits.map(w => w.id === 'seven_day_fable' ? { ...w, leftPct: 0 } : w) };
  assert.equal(liveClaudeRoadmapQuota(exhaustedFable, now)['claude-fable'], 0);
  assert.equal(liveClaudeRoadmapQuota(exhaustedFable, now)['claude-opus'], 37);
});
test('stale, expired or incomplete readings fall back to static budgeting', () => {
  assert.deepEqual(liveClaudeRoadmapQuota(snapshot, now + 181000), {});
  assert.deepEqual(liveClaudeRoadmapQuota({ ...snapshot, limits: [snapshot.limits[0]!] }, now), {});
  assert.deepEqual(liveClaudeRoadmapQuota({ ...snapshot, limits: snapshot.limits.map(w => ({ ...w, resetsAt: new Date(now - 1).toISOString() })) }, now), {});
  const quota = { 'claude-opus': 92 };
  chargeEstimatedQuota(quota, {}, 'claude-opus', 120);
  assert.equal(quota['claude-opus'], -28);
});
