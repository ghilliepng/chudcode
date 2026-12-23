// Which Claude plan is signed in, and the hand-over to Claude's own page for limit resets. Fixtures
// only: no CLI call, no browser and no reset is ever used.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClaudePlanService, runClaudeAuthStatus } from '../../electron/claudePlan';
import { LocalStore } from '../../electron/store';
import { DEFAULT_BUDGETS } from '../../shared/pricing';
import {
  CLAUDE_RESET_PAGE_URL,
  canConfirmClaudeReset,
  claudePlanSubtitle,
  claudeResetAvailability,
  claudeResetOutcome,
  claudeResetView,
  parseClaudeAuthStatus,
  unavailableClaudePlan,
} from '../../shared/claudePlan';
import type { ClaudeUsageSnapshot } from '../../shared/types';
import { ClaudeResetConfirm } from '../../src/components/usage/ClaudePlanSection';
import { buildProviderUsageBlocks } from '../../src/components/usage/statusCardUsage';
import { buildChudLimitPools } from '../../src/components/usage/usageLimits';

const NOW = Date.UTC(2026, 11, 23, 12);
/** `claude auth status --json` with made-up account details. */
const auth = (over: Record<string, unknown> = {}) => ({
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  email: 'someone@example.com',
  orgId: 'org-1',
  orgName: 'Someone',
  subscriptionType: 'pro',
  planTier: null,
  ...over,
});
const parse = (over?: Record<string, unknown>) => parseClaudeAuthStatus(auth(over), NOW, (s) => `key:${s}`)!;

const usage = (fiveHourLeft: number, over: Partial<ClaudeUsageSnapshot> = {}): ClaudeUsageSnapshot => ({
  ok: true,
  source: 'live',
  fetchedAt: new Date(NOW).toISOString(),
  limits: [
    {
      id: 'five_hour',
      label: '5-hour',
      leftPct: fiveHourLeft,
      usedPct: 100 - fiveHourLeft,
      resetsAt: new Date(NOW + 3_600_000).toISOString(),
    },
  ],
  ...over,
});

describe('plan from claude auth status', () => {
  test('Pro, the Max tiers, Team and Enterprise are told apart', () => {
    const label = (subscriptionType: string, planTier: string | null = null) => parse({ subscriptionType, planTier }).label;
    assert.equal(label('pro'), 'Claude Pro');
    assert.equal(label('max', 'max_5x'), 'Claude Max 5x');
    assert.equal(label('max', 'max_20x'), 'Claude Ultra');
    assert.equal(label('team'), 'Claude Team');
    assert.equal(label('enterprise'), 'Claude Enterprise');
  });

  test('Max without a tier we know names no tier', () => {
    for (const planTier of [undefined, null, 'max_7x']) {
      assert.equal(parse({ subscriptionType: 'max', planTier }).label, 'Claude Max');
    }
  });

  test('a missing or new plan is unknown, never Max', () => {
    for (const subscriptionType of [undefined, null, '', 'something_new', 'constructor', 5]) {
      const p = parse({ subscriptionType });
      assert.deepEqual([p.status, p.plan, p.label], ['unknown', undefined, 'Claude plan unknown']);
    }
  });

  test('signed out and API key sign-ins are not a plan', () => {
    assert.equal(parse({ loggedIn: false }).status, 'signed-out');
    assert.equal(parse({ authMethod: 'api_key' }).status, 'no-subscription');
    for (const raw of [null, [], 'text', {}, { subscriptionType: 'max' }]) {
      assert.equal(parseClaudeAuthStatus(raw, NOW, String), null);
    }
  });
});

describe('ClaudePlanService', () => {
  const make = (first: unknown = auth()) => {
    const h = {
      now: NOW,
      report: first as unknown,
      reads: 0,
      opened: [] as string[],
      changes: 0,
      service: null as unknown as ClaudePlanService,
      usage: async () => usage(3),
    };
    h.service = new ClaudePlanService({
      readAuthStatus: async () => {
        h.reads++;
        if (h.report instanceof Error) throw h.report;
        return h.report;
      },
      refreshUsage: () => h.usage(),
      openExternal: async (url) => void h.opened.push(url),
      onAccountChanged: () => void h.changes++,
      now: () => h.now,
    });
    return h;
  };

  test('unavailable when the CLI never answered', async () => {
    const h = make(new Error('no claude'));
    assert.deepEqual(await h.service.get(), unavailableClaudePlan());
    await h.service.get();
    assert.equal(h.reads, 1, 'a failure is not retried straight away');
    await assert.rejects(runClaudeAuthStatus(null));
  });

  test('another login is noticed, so its predecessor\'s limits can be dropped', async () => {
    const h = make();
    await h.service.get(true);
    await h.service.get(true);
    h.report = new Error('offline');
    await h.service.get(true);
    assert.equal(h.changes, 0, 'the same account, and a failed check, change nothing');
    h.report = auth({ email: 'someone@else.invalid' });
    await h.service.get(true);
    assert.equal(h.changes, 1);
    h.report = { loggedIn: false };
    await h.service.get(true);
    assert.equal(h.changes, 2);
  });

  test('a failed check keeps the last plan, marked stale, for a day', async () => {
    const h = make();
    assert.equal((await h.service.get()).stale, false);
    h.report = new Error('offline');
    h.now += 10 * 60_000;
    const stale = await h.service.get();
    assert.deepEqual([stale.label, stale.stale, stale.fetchedAt], ['Claude Pro', true, NOW]);
    assert.equal(claudePlanSubtitle(stale), 'Claude Pro · last known');
    h.now += 25 * 3_600_000;
    assert.equal((await h.service.get()).status, 'unavailable');
    h.report = auth({ subscriptionType: 'max', planTier: 'max_5x' });
    assert.deepEqual([(await h.service.get(true)).label, (await h.service.get()).stale], ['Claude Max 5x', false]);
  });

  test('the reset page opens only for the chosen, still signed-in account, once confirmed', async () => {
    const h = make();
    const { accountKey } = await h.service.get();
    for (const req of [undefined, {}, { accountKey }, { accountKey, confirmed: 'yes' }, { confirmed: true }, { accountKey: 'other', confirmed: true }]) {
      assert.equal((await h.service.openResetPage(req)).ok, false);
    }
    assert.deepEqual(h.opened, []);

    const res = await h.service.openResetPage({ accountKey, confirmed: true });
    assert.ok(res.ok);
    assert.equal(res.before?.limits[0].leftPct, 3);
    assert.deepEqual(h.opened, [CLAUDE_RESET_PAGE_URL]);

    h.report = auth({ email: 'other@example.com', orgId: 'org-2' });
    const switched = await h.service.openResetPage({ accountKey, confirmed: true });
    assert.match(switched.ok ? '' : switched.error, /different Claude account/);
    h.report = new Error('offline');
    assert.equal((await h.service.openResetPage({ accountKey, confirmed: true })).ok, false, 'stale account');
    h.report = auth({ authMethod: 'api_key' });
    assert.equal((await h.service.openResetPage({ accountKey, confirmed: true })).ok, false, 'no subscription');
    assert.equal(h.opened.length, 1);
  });

  test('only a live reading counts as the one from before', async () => {
    const h = make();
    const { accountKey } = await h.service.get();
    h.usage = async () => usage(3, { source: 'cached' });
    assert.deepEqual(await h.service.openResetPage({ accountKey, confirmed: true }), { ok: true, before: null });
    h.usage = async () => Promise.reject(new Error('offline'));
    assert.deepEqual(await h.service.openResetPage({ accountKey, confirmed: true }), { ok: true, before: null });
  });
});

describe('limit resets', () => {
  test('what Claude does not report is said to be unknown, whatever the plan', () => {
    for (const p of [parse(), parse({ subscriptionType: 'max', planTier: 'max_5x' }), parse({ subscriptionType: null })]) {
      const a = claudeResetAvailability(p);
      assert.deepEqual(a, { state: 'unreported' });
      assert.equal(claudeResetView(a).canOpen, true);
      assert.doesNotMatch(claudeResetView(a).text, /\d/);
    }
  });

  test('no hand-over without a subscription or an identified account', () => {
    const cases = [
      parse({ loggedIn: false }),
      parse({ authMethod: 'api_key' }),
      parse({ email: null, orgId: null }),
      unavailableClaudePlan(),
    ];
    for (const p of cases) {
      const a = claudeResetAvailability(p);
      assert.equal(a.state, 'unsupported');
      assert.equal(claudeResetView(a).canOpen, false);
    }
  });

  test('none and available', () => {
    assert.equal(claudeResetView({ state: 'none' }).canOpen, false);
    assert.equal(claudeResetView({ state: 'available', count: 0 }).canOpen, false);
    const one = claudeResetView({ state: 'available', count: 1, expiresAt: new Date(NOW).toISOString() });
    assert.match(one.text, /^1 limit reset available, use by /);
    assert.equal(one.canOpen, true);
    assert.equal(claudeResetView({ state: 'available', count: 2, expiresAt: 'nonsense' }).text, '2 limit resets available.');
  });

  test('nothing is preselected and the button waits for the account', () => {
    const plan = parse();
    assert.equal(canConfirmClaudeReset(plan, null), false);
    assert.equal(canConfirmClaudeReset(plan, 'other'), false);
    assert.equal(canConfirmClaudeReset({ ...plan, stale: true }, plan.accountKey!), false);
    assert.equal(canConfirmClaudeReset(plan, plan.accountKey!), true);

    const html = (selected: string | null) =>
      renderToStaticMarkup(
        React.createElement(ClaudeResetConfirm, {
          plan,
          selected,
          busy: false,
          onSelect: () => {},
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
    const openButton = (h: string) => h.match(/<button[^>]*>(?:(?!<\/button>).)*Open Claude/)![0].match(/<button[^>]*>/)![0];
    assert.doesNotMatch(html(null), /checked=""/);
    assert.match(openButton(html(null)), /disabled=""/);
    assert.match(html(plan.accountKey!), /checked=""/);
    assert.doesNotMatch(openButton(html(plan.accountKey!)), /disabled=""/);
    assert.match(html(null), /someone@example\.com · Claude Pro/);
  });

  test('afterwards only a real live change is reported as one', () => {
    assert.equal(claudeResetOutcome(usage(3), usage(100), NOW), '5-hour: 3% → 100% left');
    assert.match(claudeResetOutcome(usage(3), usage(100), NOW + 2 * 3_600_000), /normal reset time also passed/);
    assert.match(claudeResetOutcome(usage(3), usage(3), NOW), /haven’t gone up/);
    assert.match(claudeResetOutcome(usage(3), usage(100, { source: 'cached' }), NOW), /live reading/);
    assert.match(claudeResetOutcome(null, usage(100), NOW), /no live reading from before/);
  });
});

describe('no made-up plan or quota', () => {
  const settings = { budgets: DEFAULT_BUDGETS };
  const bar = (id: string, pctLeft: number, estimated?: boolean) => ({
    id, provider: 'claude' as const, label: 'Weekly', pctLeft, paceLeftPct: 50, usedUsd: 5, capUsd: 1080, usedTokens: 900, resetInMs: 0,
    ...(estimated ? { estimated } : {}),
  });
  const claudeBlock = (limits: ReturnType<typeof bar>[], claudePlan?: ReturnType<typeof parse> | null) =>
    buildProviderUsageBlocks({
      usageSummary: { limits } as never,
      ledger: [{ id: 'l', provider: 'claude', timestamp: NOW - 1000, costUsd: 50, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } as never],
      settings,
      nowTick: NOW,
      usageCapturedAt: NOW,
      claudePlan,
    })[0];

  test('the status card shows the plan that was read and no price', () => {
    assert.equal(claudeBlock([], parse()).planSubtitle, 'Claude Pro');
    assert.equal(claudeBlock([], parse({ subscriptionType: null })).planSubtitle, 'Claude plan unknown');
    assert.equal(claudeBlock([], unavailableClaudePlan()).planSubtitle, 'Claude plan unavailable');
    assert.equal(claudeBlock([], null).planSubtitle, 'Checking plan…');
  });

  test('no percentage from local spend against a fixed cap', () => {
    const pct = (limits: ReturnType<typeof bar>[]) => claudeBlock(limits).primarySlots.slice(0, 2).map((s) => s.pctUsed);
    assert.deepEqual(pct([]), [null, null]);
    assert.deepEqual(pct([bar('claude:session', 40, true), bar('claude:main', 90, true)]), [null, null]);
    assert.deepEqual(pct([bar('claude:session', 40), bar('claude:main', 90)]), [60, 10]);

    assert.deepEqual(buildChudLimitPools(null, [bar('claude:main', 90, true)], NOW), []);
    assert.equal(buildChudLimitPools(null, [bar('claude:main', 90)], NOW).length, 1);
  });

  test('a saved "Claude Max" from an older version is dropped; the caps stay', () => {
    const dir = fs.mkdtempSync(path.join(process.env.CHUD_TEST_ROOT!, 'plan-'));
    const claude = { ...DEFAULT_BUDGETS.claude, planName: 'Claude Max', monthlyFeeUsd: 100, sessionCapUsd: 42 };
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ settings: { budgets: { claude } }, sessions: [], projects: [] }));
    const loaded = new LocalStore(dir).getSettings().budgets.claude;
    assert.deepEqual([loaded.planName, loaded.monthlyFeeUsd, loaded.sessionCapUsd], ['Claude', 0, 42]);
  });
});
