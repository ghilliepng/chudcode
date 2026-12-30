import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { InspectorPanel, type InspectorPanelProps } from '../../src/components/InspectorPanel';
import {
  PROVIDER_USAGE_BAR_COLORS,
  USAGE_BAR_CRITICAL_COLOR,
  USAGE_BAR_CRITICAL_PCT,
  buildProviderUsageBlocks,
  formatCompactResetCountdown,
  formatSlotPercent,
  resolveUsageBarColor,
} from '../../src/components/usage/statusCardUsage';
import { DEFAULT_BUDGETS, DEFAULT_SETTINGS } from '../../shared/pricing';
import type { ProviderStatus, UsageAnalyticsResponse, UsageLimitBar } from '../../shared/types';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function bar(partial: Partial<UsageLimitBar> & Pick<UsageLimitBar, 'id' | 'provider' | 'label' | 'pctLeft'>): UsageLimitBar {
  return {
    paceLeftPct: 50,
    usedUsd: 0,
    capUsd: 0,
    usedTokens: 0,
    resetInMs: 0,
    ...partial,
  };
}

function summary(limits: UsageLimitBar[]): UsageAnalyticsResponse {
  return {
    timeframe: '90d',
    availableProjects: [],
    totals: {
      sessions: 0,
      costUsd: 0,
      processedTokens: 0,
      cachedInput: 0,
      uncachedInput: 0,
      cacheWrite: 0,
      output: 0,
      cacheSavingsUsd: 0,
      costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    },
    providers: [],
    series: [],
    models: [],
    limits,
  };
}

describe('statusCardUsage', () => {
  const settings = { budgets: DEFAULT_BUDGETS };

  test('renders all seven rows with provider-specific percentages and independent reset countdowns', () => {
    const now = Date.UTC(2026, 11, 23, 12, 0, 0);
    const blocks = buildProviderUsageBlocks({
      usageSummary: summary([
        bar({ id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 99, resetAt: now + 4 * HOUR + 53 * MIN }),
        bar({ id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 32, resetAt: now + 4 * DAY + 20 * HOUR }),
        bar({ id: 'claude:seven_day_fable', provider: 'claude', label: 'Weekly · Fable', pctLeft: 100, resetAt: now + 2 * DAY + 11 * HOUR }),
        bar({ id: 'antigravity:session', provider: 'antigravity', label: 'Gemini · 5-hour', pctLeft: 12, resetAt: now + 2 * HOUR + 15 * MIN }),
        bar({ id: 'antigravity:main', provider: 'antigravity', label: 'Gemini · Weekly', pctLeft: 48, resetAt: now + 3 * DAY + 8 * HOUR }),
        bar({ id: 'codex:five_hour', provider: 'codex', label: 'GPT · 5-hour', pctLeft: 69, windowMins: 300, resetAt: now + 1 * HOUR + 42 * MIN }),
        bar({ id: 'codex:weekly', provider: 'codex', label: 'GPT · Weekly', pctLeft: 5, windowMins: 10080, resetAt: now + 5 * DAY + 6 * HOUR }),
      ]),
      ledger: [],
      settings,
      nowTick: now,
      usageCapturedAt: now,
    });

    assert.deepEqual(
      blocks.map((b) => [
        b.title,
        b.primarySlots.map((s) => [s.label, formatCompactResetCountdown(s, now), formatSlotPercent(s.pctUsed)]),
      ]),
      [
        [
          'Claude',
          [
            ['Session', '4h 53m', '1%'],
            ['Weekly', '4d 20h', '68%'],
            ['Fable', '2d 11h', '0%'],
          ],
        ],
        [
          'Gemini',
          [
            ['5-hour', '2h 15m', '88%'],
            ['Weekly', '3d 8h', '52%'],
          ],
        ],
        [
          'GPT (Codex)',
          [
            ['5-hour', '1h 42m', '31%'],
            ['Weekly', '5d 6h', '95%'],
          ],
        ],
      ]
    );
    // Fable is promoted to primarySlots and not duplicated in extraSlots
    assert.deepEqual(blocks[0].extraSlots, []);
  });

  test('genuinely unused Fable without a reset timestamp displays 0% and a dash countdown (never copies Weekly reset)', () => {
    const now = Date.UTC(2026, 11, 23, 12, 0, 0);
    const blocks = buildProviderUsageBlocks({
      usageSummary: summary([
        bar({ id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 100, resetInMs: 0 }),
        bar({ id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 40, resetAt: now + 4 * DAY + 20 * HOUR }),
        bar({ id: 'claude:seven_day_fable', provider: 'claude', label: 'Weekly · Fable', pctLeft: 100, resetInMs: 0 }),
      ]),
      ledger: [],
      settings,
      nowTick: now,
      usageCapturedAt: now,
    });

    const claude = blocks[0];
    assert.equal(claude.primarySlots[1].label, 'Weekly');
    assert.equal(formatCompactResetCountdown(claude.primarySlots[1], now), '4d 20h');
    assert.equal(claude.primarySlots[2].label, 'Fable');
    assert.equal(formatSlotPercent(claude.primarySlots[2].pctUsed), '0%');
    assert.equal(formatCompactResetCountdown(claude.primarySlots[2], now), '—');
  });

  test('unavailable Fable and Codex data display dashes rather than fabricated percentages or reset times', () => {
    const now = Date.UTC(2026, 11, 23, 12, 0, 0);
    const blocks = buildProviderUsageBlocks({
      usageSummary: summary([
        bar({ id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 90, resetAt: now + 3 * HOUR }),
        bar({ id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 50, resetAt: now + 4 * DAY }),
      ]),
      ledger: [],
      settings,
      nowTick: now,
      usageCapturedAt: now,
    });

    const fable = blocks[0].primarySlots[2];
    assert.equal(fable.label, 'Fable');
    assert.equal(fable.pctUsed, null);
    assert.equal(formatSlotPercent(fable.pctUsed), '—');
    assert.equal(formatCompactResetCountdown(fable, now), '—');

    const codex = blocks[2];
    assert.deepEqual(
      codex.primarySlots.map((s) => [s.label, formatCompactResetCountdown(s, now), formatSlotPercent(s.pctUsed)]),
      [
        ['5-hour', '—', '—'],
        ['Weekly', '—', '—'],
      ]
    );
  });

  test('countdowns tick down smoothly, show <1m under a minute, and transition to Reset… past resetAt', () => {
    const start = Date.UTC(2026, 11, 23, 12, 0, 0);
    const resetAt = start + 1 * HOUR + 5 * MIN;
    const data = summary([
      bar({ id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 80, resetAt }),
    ]);

    const atStart = buildProviderUsageBlocks({ usageSummary: data, ledger: [], settings, nowTick: start, usageCapturedAt: start })[0].primarySlots[0];
    assert.equal(formatCompactResetCountdown(atStart, start), '1h 5m');

    const at5mLeft = start + 1 * HOUR;
    const slot5m = buildProviderUsageBlocks({ usageSummary: data, ledger: [], settings, nowTick: at5mLeft, usageCapturedAt: start })[0].primarySlots[0];
    assert.equal(formatCompactResetCountdown(slot5m, at5mLeft), '5m');

    const at30sLeft = resetAt - 30_000;
    const slot30s = buildProviderUsageBlocks({ usageSummary: data, ledger: [], settings, nowTick: at30sLeft, usageCapturedAt: start })[0].primarySlots[0];
    assert.equal(formatCompactResetCountdown(slot30s, at30sLeft), '<1m');

    const pastReset = resetAt + 5_000;
    const slotPast = buildProviderUsageBlocks({ usageSummary: data, ledger: [], settings, nowTick: pastReset, usageCapturedAt: start })[0].primarySlots[0];
    assert.equal(slotPast.justReset, true);
    assert.equal(formatCompactResetCountdown(slotPast, pastReset), 'Reset…');
  });

  test('preserves provider bar colors and critical warning threshold at 85%', () => {
    assert.equal(resolveUsageBarColor('claude', 0), PROVIDER_USAGE_BAR_COLORS.claude);
    assert.equal(resolveUsageBarColor('claude', USAGE_BAR_CRITICAL_PCT - 1), PROVIDER_USAGE_BAR_COLORS.claude);
    assert.equal(resolveUsageBarColor('claude', USAGE_BAR_CRITICAL_PCT), USAGE_BAR_CRITICAL_COLOR);
    assert.equal(resolveUsageBarColor('antigravity', 52), PROVIDER_USAGE_BAR_COLORS.antigravity);
    assert.equal(resolveUsageBarColor('antigravity', 88), USAGE_BAR_CRITICAL_COLOR);
    assert.equal(resolveUsageBarColor('codex', 31), PROVIDER_USAGE_BAR_COLORS.codex);
    assert.equal(resolveUsageBarColor('codex', 95), USAGE_BAR_CRITICAL_COLOR);
    assert.equal(resolveUsageBarColor('codex', null), PROVIDER_USAGE_BAR_COLORS.codex);
  });

  test('keeps non-Fable scoped Claude limits in extraSlots without duplicating Fable', () => {
    const now = Date.UTC(2026, 11, 23, 12, 0, 0);
    const blocks = buildProviderUsageBlocks({
      usageSummary: summary([
        bar({ id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 90, resetAt: now + HOUR }),
        bar({ id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 50, resetAt: now + DAY }),
        bar({ id: 'claude:seven_day_fable', provider: 'claude', label: 'Weekly · Fable', pctLeft: 100, resetAt: now + 2 * DAY }),
        bar({ id: 'claude:seven_day_sonnet', provider: 'claude', label: 'Weekly · Sonnet', pctLeft: 80, resetAt: now + 3 * DAY }),
      ]),
      ledger: [],
      settings,
      nowTick: now,
      usageCapturedAt: now,
    });

    assert.deepEqual(blocks[0].primarySlots.map((s) => s.label), ['Session', 'Weekly', 'Fable']);
    assert.deepEqual(blocks[0].extraSlots.map((s) => s.label), ['Weekly · Sonnet']);
  });

  test('labels stale live readings and estimated-only fallback while preserving all three Claude rows', () => {
    const now = Date.UTC(2026, 11, 29, 21, 15, 0);
    const staleCheckedAt = now - 30 * MIN;
    const staleBlocks = buildProviderUsageBlocks({
      usageSummary: summary([
        bar({ id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 89, resetAt: now + 3 * HOUR + 45 * MIN, stale: true, checkedAt: staleCheckedAt }),
        bar({ id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 56, resetAt: now + 4 * DAY + 1 * HOUR, stale: true, checkedAt: staleCheckedAt }),
        bar({ id: 'claude:seven_day_fable', provider: 'claude', label: 'Weekly · Fable', pctLeft: 100, resetAt: now + 2 * DAY + 5 * HOUR, stale: true, checkedAt: staleCheckedAt }),
      ]),
      ledger: [],
      settings,
      nowTick: now,
      usageCapturedAt: now,
    });
    assert.equal(staleBlocks[0].statusLabel, 'Stale');
    assert.match(staleBlocks[0].statusDetail || '', /Last live reading/);
    assert.deepEqual(
      staleBlocks[0].primarySlots.map((s) => [s.label, formatCompactResetCountdown(s, now), formatSlotPercent(s.pctUsed), Boolean(s.stale)]),
      [
        ['Session', '3h 45m', '11%', true],
        ['Weekly', '4d 1h', '44%', true],
        ['Fable', '2d 5h', '0%', true],
      ]
    );

    const estBlocks = buildProviderUsageBlocks({
      usageSummary: summary([
        bar({ id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 73, estimated: true, usedTokens: 55_000 }),
        bar({ id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 32, estimated: true, usedTokens: 1_800_000 }),
      ]),
      ledger: [],
      settings,
      nowTick: now,
      usageCapturedAt: now,
    });
    assert.equal(estBlocks[0].statusLabel, 'Est.');
    assert.deepEqual(
      estBlocks[0].primarySlots.map((s) => [s.label, formatSlotPercent(s.pctUsed)]),
      [
        ['Session', '—'],
        ['Weekly', '—'],
        ['Fable', '—'],
      ]
    );
  });

  test('renders InspectorPanel with all three Claude bars, live values, reset countdowns, and labeled fallbacks', () => {
    const now = Date.now();
    const statuses: ProviderStatus[] = [
      { provider: 'claude', label: 'Claude', available: true, installHint: '', connection: { state: 'connected', checkedAt: now, lastConnectedAt: now } },
      { provider: 'antigravity', label: 'Gemini', available: true, installHint: '', connection: { state: 'connected', checkedAt: now, lastConnectedAt: now } },
      { provider: 'codex', label: 'Codex', available: true, installHint: '', connection: { state: 'connected', checkedAt: now, lastConnectedAt: now } },
    ];
    const baseProps = (limits: UsageLimitBar[]): InspectorPanelProps => ({
      activeTab: 'overview',
      onTabChange: () => {},
      project: null,
      session: null,
      gitInfo: null,
      connectors: [],
      ledger: [],
      usageSummary: summary(limits),
      providerStatuses: statuses,
      contextBreakdown: null,
      contextLoading: false,
      settings: DEFAULT_SETTINGS,
      onRefreshGit: () => {},
      onRefreshContext: () => {},
      onCompactSession: async () => {},
      onOpenFolderInExplorer: () => {},
      onAddWorktreeAsProject: () => {},
      onOpenUsageDashboard: () => {},
      onToggleWhiplashClip: () => {},
      onGetDiff: async () => '',
      onCommit: async () => ({ ok: true, output: '' }),
    });

    // Live Claude bars (including Session 11%, Weekly 44%, Fable 0% with independent resets)
    const liveHtml = renderToStaticMarkup(
      React.createElement(
        InspectorPanel,
        baseProps([
          bar({ id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 89, resetAt: now + 3 * HOUR + 45 * MIN + 30_000, checkedAt: now }),
          bar({ id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 56, resetAt: now + 4 * DAY + 1 * HOUR + 30_000, checkedAt: now }),
          bar({ id: 'claude:seven_day_fable', provider: 'claude', label: 'Weekly · Fable', pctLeft: 100, resetAt: now + 2 * DAY + 5 * HOUR + 30_000, checkedAt: now }),
        ])
      )
    );
    assert.match(liveHtml, />Claude</);
    assert.match(liveHtml, />Session</);
    assert.match(liveHtml, />Weekly</);
    assert.match(liveHtml, />Fable</);
    assert.match(liveHtml, />11%</);
    assert.match(liveHtml, />44%</);
    assert.match(liveHtml, />0%</);
    assert.match(liveHtml, />3h 45m</);
    assert.match(liveHtml, />4d 1h</);
    assert.match(liveHtml, />2d 5h</);
    assert.doesNotMatch(liveHtml, />Stale</);
    assert.doesNotMatch(liveHtml, />Est\.</);

    // Stale fallback renders all three bars with percentages, countdowns, and Stale badge
    const staleHtml = renderToStaticMarkup(
      React.createElement(
        InspectorPanel,
        baseProps([
          bar({ id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 89, resetAt: now + 3 * HOUR + 45 * MIN + 30_000, stale: true, checkedAt: now - 30 * MIN }),
          bar({ id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 56, resetAt: now + 4 * DAY + 1 * HOUR + 30_000, stale: true, checkedAt: now - 30 * MIN }),
          bar({ id: 'claude:seven_day_fable', provider: 'claude', label: 'Weekly · Fable', pctLeft: 100, resetAt: now + 2 * DAY + 5 * HOUR + 30_000, stale: true, checkedAt: now - 30 * MIN }),
        ])
      )
    );
    assert.match(staleHtml, />Stale</);
    assert.match(staleHtml, />11%</);
    assert.match(staleHtml, />44%</);
    assert.match(staleHtml, />0%</);

    // Estimated-only fallback keeps all three rows visible with Est. badge rather than blank
    const estHtml = renderToStaticMarkup(
      React.createElement(
        InspectorPanel,
        baseProps([
          bar({ id: 'claude:session', provider: 'claude', label: 'Session', pctLeft: 73, estimated: true }),
          bar({ id: 'claude:main', provider: 'claude', label: 'Weekly', pctLeft: 32, estimated: true }),
        ])
      )
    );
    assert.match(estHtml, />Claude</);
    assert.match(estHtml, />Est\.</);
    assert.match(estHtml, />Session</);
    assert.match(estHtml, />Weekly</);
    assert.match(estHtml, />Fable</);
  });
});
