// The shared "is this provider usable here" rule: what pickers, usage rows and new chats show.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  filterModelOptions,
  filterUsageLimits,
  isPrimaryProviderConfirmed,
  isPrimaryProviderOffered,
  isProviderConfirmed,
  isProviderDisconnected,
  isProviderOffered,
  offeredProviderSet,
  pickDraftModel,
  primaryOfferedProviderSet,
  providerConnectionLabel,
  providerConnectionNotice,
} from '../../shared/providerAvailability';
import { buildProviderUsageBlocks } from '../../src/components/usage/statusCardUsage';
import { buildChudLimitPools } from '../../src/components/usage/usageLimits';
import { parseClaudeAuthStatus } from '../../shared/claudePlan';
import { resolveAvailableModels } from '../../src/components/roadmap/roadmapDashboard.logic';
import { DEFAULT_BUDGETS } from '../../shared/pricing';
import type { ProviderConnectionState, ProviderId, ProviderStatus, UsageAnalyticsResponse } from '../../shared/types';

const T = 1_800_000_000_000;
const AMONG = ['claude', 'antigravity', 'codex'] as const;

function status(
  provider: ProviderId,
  state: ProviderConnectionState,
  extra: { seen?: boolean; available?: boolean; viaAddedProfile?: boolean } = {}
): ProviderStatus {
  return {
    provider,
    label: provider,
    available: extra.available ?? state !== 'not_installed',
    installHint: '',
    connection: {
      state,
      checkedAt: T,
      ...(extra.seen ?? state === 'connected' ? { lastConnectedAt: T } : {}),
      ...(extra.viaAddedProfile ? { viaAddedProfile: true } : {}),
    },
  };
}

/** The friend's PC: only Claude has an account; the other CLIs are there, but signed out. */
const claudeOnly = [
  status('claude', 'connected'),
  status('antigravity', 'signed_out'),
  status('ollama', 'not_installed'),
  status('codex', 'signed_out'),
];
const allThree = [status('claude', 'connected'), status('antigravity', 'connected'), status('codex', 'connected')];
const none = [status('claude', 'signed_out'), status('antigravity', 'not_installed'), status('codex', 'not_installed')];

const MODELS: { provider: ProviderId; model: string }[] = [
  { provider: 'claude', model: 'claude-opus-5-6' },
  { provider: 'claude', model: 'claude-sonnet-5-6' },
  { provider: 'antigravity', model: 'gemini-4-neon' },
  { provider: 'antigravity', model: 'gemini-4-carbon' },
  { provider: 'codex', model: 'gpt-6.3-astra' },
  { provider: 'ollama', model: '' },
];
const providersIn = (rows: { provider: ProviderId }[]) => [...new Set(rows.map((r) => r.provider))];

const LIMITS = [
  { provider: 'claude' as const, id: 'claude:main' },
  { provider: 'antigravity' as const, id: 'antigravity:main' },
  { provider: 'gemini' as const, id: 'gemini:main' },
  { provider: 'codex' as const, id: 'codex:weekly' },
];

/** The status card's rows, with cached GPT bars and Gemini estimates in the summary. */
function usageTitles(statuses: ProviderStatus[]): string[] {
  const bar = { label: 'x', pctLeft: 40, paceLeftPct: 50, usedUsd: 0, capUsd: 0, usedTokens: 0, resetInMs: 1000 };
  const usageSummary = {
    limits: [
      { ...bar, id: 'claude:session', provider: 'claude' },
      { ...bar, id: 'antigravity:main', provider: 'antigravity' },
      { ...bar, id: 'codex:weekly', provider: 'codex' },
    ],
  } as unknown as UsageAnalyticsResponse;
  return buildProviderUsageBlocks({
    usageSummary,
    ledger: [],
    settings: { budgets: DEFAULT_BUDGETS },
    nowTick: T,
    usageCapturedAt: T,
    providerStatuses: statuses,
  }).map((b) => b.title);
}

describe('provider availability', () => {
  test('Claude only: no GPT or Gemini models, quota or dashboard routes, though their CLIs are installed', () => {
    const active = MODELS[0];
    assert.deepEqual(providersIn(filterModelOptions(MODELS, claudeOnly, active)), ['claude']);
    assert.deepEqual(filterUsageLimits(LIMITS, claudeOnly).map((l) => l.id), ['claude:main']);
    assert.deepEqual(usageTitles(claudeOnly), ['Claude']);
    const dash = resolveAvailableModels(offeredProviderSet(claudeOnly, AMONG));
    assert.equal(dash.hasMultipleProviders, false);
    assert.ok(dash.models.every((m) => m.startsWith('claude')));
  });

  test('three providers connected: everything is shown as before', () => {
    assert.deepEqual(filterModelOptions(MODELS.slice(0, 5), allThree, MODELS[0]), MODELS.slice(0, 5));
    assert.equal(filterUsageLimits(LIMITS, allThree).length, LIMITS.length);
    assert.deepEqual(usageTitles(allThree), ['Claude', 'Gemini', 'GPT (Codex)']);
    assert.deepEqual([...offeredProviderSet(allThree, AMONG)!], ['claude', 'antigravity', 'codex']);
  });

  test('two of three connected: only the signed-out one is hidden', () => {
    const two = [status('claude', 'connected'), status('antigravity', 'signed_out'), status('codex', 'connected')];
    assert.deepEqual(providersIn(filterModelOptions(MODELS, two, MODELS[0])), ['claude', 'codex']);
    assert.deepEqual(usageTitles(two), ['Claude', 'GPT (Codex)']);
  });

  test('none connected: no quota, no other provider routes, and new chats fall back to Claude', () => {
    assert.deepEqual(usageTitles(none), []);
    assert.deepEqual(filterUsageLimits(LIMITS, none), []);
    assert.deepEqual(filterModelOptions(MODELS, none, MODELS[0]), [MODELS[0]]);
    assert.equal(pickDraftModel({ statuses: none, recent: [] }).provider, 'claude');
    assert.ok(resolveAvailableModels(offeredProviderSet(none, AMONG)).models.every((m) => m.startsWith('claude')));
  });

  test('offline with a known account: models and usage stay', () => {
    const offline = [status('claude', 'connected'), status('antigravity', 'unverified', { seen: true })];
    assert.equal(isProviderOffered(offline, 'antigravity'), true);
    assert.equal(isProviderConfirmed(offline, 'antigravity'), true);
    assert.equal(isProviderDisconnected(offline, 'antigravity'), false);
  });

  test('sign-in never confirmed: models stay selectable but no quota is made up', () => {
    const unsure = [status('claude', 'connected'), status('codex', 'unverified')];
    assert.equal(isProviderOffered(unsure, 'codex'), true);
    assert.deepEqual(usageTitles(unsure), ['Claude']);
  });

  test('loading: a known account shows at once, an unknown one waits, and nothing counts as disconnected', () => {
    const loading = [status('claude', 'checking', { seen: true }), status('codex', 'checking')];
    assert.equal(isProviderOffered(loading, 'claude'), true);
    assert.equal(isProviderOffered(loading, 'codex'), false);
    assert.equal(isProviderDisconnected(loading, 'codex'), false);
    assert.equal(offeredProviderSet([], AMONG), null);
    assert.equal(offeredProviderSet([status('claude', 'checking')], AMONG), null);
  });

  test('a chat on a disconnected provider keeps its own model row and says how to reconnect', () => {
    const own = { provider: 'antigravity' as const, model: 'gemini-4-carbon' };
    const rows = filterModelOptions(MODELS, claudeOnly, own);
    assert.deepEqual(rows.filter((r) => r.provider === 'antigravity'), [own]);
    assert.deepEqual(rows.filter((r) => r.provider === 'codex'), []);
    assert.equal(providerConnectionNotice(status('antigravity', 'signed_out'))?.action, 'login');
    assert.equal(providerConnectionNotice(status('codex', 'not_installed'))?.action, 'install');
    assert.equal(providerConnectionNotice(status('claude', 'connected')), null);
    assert.equal(providerConnectionNotice(status('claude', 'unverified', { seen: true })), null);
  });

  test('new chats skip a disconnected last-used provider and return to it once it is back', () => {
    const lastUsed = { provider: 'antigravity' as const, model: 'gemini-4-neon' };
    const recent = [
      { provider: 'codex' as const, model: 'gpt-6.3-astra' },
      { provider: 'claude' as const, model: 'claude-sonnet-5-6' },
    ];
    assert.deepEqual(pickDraftModel({ statuses: claudeOnly, lastUsed, recent }), { provider: 'claude', model: 'claude-sonnet-5-6' });
    assert.deepEqual(pickDraftModel({ statuses: allThree, lastUsed, recent }), lastUsed);
    // Unknown is not disconnected: the choice stands while loading or offline.
    assert.deepEqual(pickDraftModel({ statuses: [], lastUsed, recent }), lastUsed);
    assert.deepEqual(pickDraftModel({ statuses: [status('antigravity', 'unverified')], lastUsed, recent }), lastUsed);
  });

  test('a host without connection checks falls back to CLI detection', () => {
    const old: ProviderStatus[] = [{ provider: 'claude', label: 'Claude', available: true, installHint: '' }];
    assert.equal(isProviderOffered(old, 'claude'), true);
    assert.equal(isProviderOffered(old, 'antigravity'), false);
  });

  test('signed-out primary + added Claude profile offers Claude models while keeping default-account roadmap/limits accurate', () => {
    const addedClaudeWithCodex = [
      status('claude', 'connected', { viaAddedProfile: true }),
      status('antigravity', 'signed_out'),
      status('codex', 'connected'),
    ];
    // General pickers & draft models offer Claude because the added profile is signed in.
    assert.equal(isProviderOffered(addedClaudeWithCodex, 'claude'), true);
    assert.equal(isProviderConfirmed(addedClaudeWithCodex, 'claude'), true);
    assert.equal(isProviderDisconnected(addedClaudeWithCodex, 'claude'), false);
    assert.deepEqual(providersIn(filterModelOptions(MODELS, addedClaudeWithCodex, MODELS[0])), ['claude', 'codex']);
    assert.equal(providerConnectionLabel(addedClaudeWithCodex[0]), 'Signed in (added account)');

    // Chat on the added profile has no warning; chat on this PC's signed-out login gets the sign-in notice.
    assert.equal(providerConnectionNotice(addedClaudeWithCodex[0], { claudeAccountId: 'work-id' }), null);
    const mainChatNotice = providerConnectionNotice(addedClaudeWithCodex[0]);
    assert.equal(mainChatNotice?.action, 'login');
    assert.match(mainChatNotice?.text || '', /added Claude account/);

    // Default-account-only Roadmap workers and main-login limits exclude added-profile-only Claude.
    assert.equal(isPrimaryProviderOffered(addedClaudeWithCodex, 'claude'), false);
    assert.equal(isPrimaryProviderConfirmed(addedClaudeWithCodex, 'claude'), false);
    assert.deepEqual([...primaryOfferedProviderSet(addedClaudeWithCodex, AMONG)!], ['codex']);
    const dash = resolveAvailableModels(primaryOfferedProviderSet(addedClaudeWithCodex, AMONG));
    assert.deepEqual(dash.models, ['astra']);
    assert.deepEqual(filterUsageLimits(LIMITS, addedClaudeWithCodex).map((l) => l.id), ['codex:weekly']);
    assert.deepEqual(usageTitles(addedClaudeWithCodex), ['GPT (Codex)']);
  });

  test('Claude-only Pro with stale CLI limits vs live limits and three-provider filtering', () => {
    const proPlan = parseClaudeAuthStatus(
      { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro', email: 'pro@example.com' },
      T,
      (s) => s
    );
    const bar = { label: 'x', pctLeft: 65, paceLeftPct: 50, usedUsd: 0, capUsd: 0, usedTokens: 0, resetInMs: 60_000 };
    const summary = {
      limits: [
        { ...bar, id: 'claude:session', provider: 'claude' as const },
        { ...bar, id: 'claude:main', provider: 'claude' as const, estimated: true },
        { ...bar, id: 'antigravity:main', provider: 'antigravity' as const },
        { ...bar, id: 'codex:weekly', provider: 'codex' as const },
      ],
    } as unknown as UsageAnalyticsResponse;

    const proBlocks = buildProviderUsageBlocks({
      usageSummary: summary,
      ledger: [],
      settings: { budgets: DEFAULT_BUDGETS },
      nowTick: T,
      usageCapturedAt: T,
      claudePlan: proPlan,
      providerStatuses: claudeOnly,
    });
    assert.equal(proBlocks.length, 1);
    assert.equal(proBlocks[0].planSubtitle, 'Claude Pro');
    assert.equal(proBlocks[0].primarySlots[0].pctUsed, 35);
    assert.equal(proBlocks[0].primarySlots[1].pctUsed, null); // estimated bar never shows a fake %

    const stalePools = buildChudLimitPools(
      [{ id: 'five_hour', label: '5-hour', usedPct: 35, leftPct: 65, resetsAt: new Date(T + 3_600_000).toISOString() }],
      filterUsageLimits(summary.limits, claudeOnly),
      T,
      true
    );
    assert.equal(stalePools.length, 1);
    assert.equal(stalePools[0].driver, 'claudeAgent');
    assert.equal(stalePools[0].windows[0].estimated, true);

    const allBlocks = buildProviderUsageBlocks({
      usageSummary: summary,
      ledger: [],
      settings: { budgets: DEFAULT_BUDGETS },
      nowTick: T,
      usageCapturedAt: T,
      claudePlan: proPlan,
      providerStatuses: allThree,
    });
    assert.deepEqual(allBlocks.map((b) => b.title), ['Claude', 'Gemini', 'GPT (Codex)']);
    assert.equal(allBlocks[0].planSubtitle, 'Claude Pro');
  });
});
