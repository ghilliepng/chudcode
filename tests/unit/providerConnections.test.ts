// The connection service: status commands, last-known state, live changes and the sign-in watcher.
import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ProviderConnectionService,
  parseAgyLoginStatus,
  parseClaudeAuthStatus,
  versionAtLeast,
  type ProviderConnectionDeps,
  type StatusCommandResult,
} from '../../electron/providerConnections';
import { ClaudeAccountsService } from '../../electron/claudeAccounts';
import { DEFAULT_BUDGETS, DEFAULT_PRICING } from '../../shared/pricing';
import type { CodexState, CodexStatus } from '../../shared/codex';
import type { AppSettings, ProviderId, ProviderStatus } from '../../shared/types';

const IN: StatusCommandResult = { code: 0, stdout: '{"loggedIn":true,"email":"someone@example.com"}', stderr: '' };
const CLAUDE_OUT: StatusCommandResult = { code: 1, stdout: '{"loggedIn":false}', stderr: '' };
const AGY_OUT: StatusCommandResult = { code: 1, stdout: '', stderr: "Error: not signed in; run 'agy login' to sign in" };
const AGY_OFFLINE: StatusCommandResult = {
  code: 1,
  stdout: '',
  stderr: 'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": dial tcp: no such host',
};
const NO_ANSWER: StatusCommandResult = { code: null, stdout: '', stderr: '' };

let dataDir = '';
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chud-conn-'));
});

interface World {
  installed: Set<ProviderId>;
  versions: Partial<Record<ProviderId, string>>;
  answers: Partial<Record<ProviderId, StatusCommandResult>>;
  codex: CodexState;
  commands: string[];
  changes: ProviderStatus[][];
  connected: ProviderId[];
}

function setup(over: Partial<World> = {}, deps: Partial<ProviderConnectionDeps> = {}) {
  const world: World = {
    installed: new Set(['claude', 'antigravity', 'codex']),
    versions: { claude: '2.1.332 (Claude Code)', antigravity: '1.6.3', codex: 'codex-cli 0.178.0' },
    answers: { claude: IN, antigravity: { code: 0, stdout: 'Signed in as someone@example.com (Google OAuth).', stderr: '' } },
    codex: 'ok',
    commands: [],
    changes: [],
    connected: [],
    ...over,
  };
  const service = new ProviderConnectionService({
    dataDir,
    getBaseStatuses: async () =>
      (['claude', 'antigravity', 'ollama', 'codex'] as const).map((provider) => ({
        provider,
        label: provider,
        available: world.installed.has(provider),
        path: world.installed.has(provider) ? `C:\\${provider}.exe` : undefined,
        installHint: '',
      })),
    resolveBinary: async (p) =>
      world.installed.has(p) ? { path: `C:\\${p}.exe`, version: world.versions[p], launch: { exe: p, prefixArgs: [] } } : null,
    getCodexStatus: async () => ({ state: world.codex, models: [], checkedAt: 1 }) as CodexStatus,
    onChange: (s) => world.changes.push(s),
    onConnected: (p) => world.connected.push(p),
    runCommand: async (exe, args, p) => {
      world.commands.push([exe, ...args].join(' '));
      return world.answers[p] ?? NO_ANSWER;
    },
    watchIntervalMs: 5,
    ...deps,
  });
  return { world, service };
}

const states = (list: ProviderStatus[]) => Object.fromEntries(list.map((s) => [s.provider, s.connection?.state]));

describe('provider connections', () => {
  test('reads the CLIs own answers; offline is not signed out', () => {
    assert.equal(parseClaudeAuthStatus(IN).state, 'connected');
    assert.equal(parseClaudeAuthStatus(CLAUDE_OUT).state, 'signed_out');
    assert.equal(parseClaudeAuthStatus(NO_ANSWER).state, 'unverified');
    assert.equal(parseAgyLoginStatus({ code: 0, stdout: '', stderr: '' }).state, 'connected');
    assert.equal(parseAgyLoginStatus(AGY_OUT).state, 'signed_out');
    assert.equal(parseAgyLoginStatus(AGY_OFFLINE).state, 'unverified');
    assert.equal(parseAgyLoginStatus(NO_ANSWER).state, 'unverified');
    assert.equal(versionAtLeast('2.1.332 (Claude Code)', '2.1.41'), true);
    assert.equal(versionAtLeast('2.1.40', '2.1.41'), false);
    assert.equal(versionAtLeast('installed', '2.1.41'), false);
  });

  test('Claude-only PC with the other CLIs installed but signed out', async () => {
    const { world, service } = setup({ answers: { claude: IN, antigravity: AGY_OUT }, codex: 'signed_out' });
    assert.deepEqual(states(await service.getStatuses(true)), {
      claude: 'connected',
      antigravity: 'signed_out',
      ollama: 'not_installed',
      codex: 'signed_out',
    });
    assert.deepEqual(world.commands.sort(), ['antigravity login --status', 'claude auth status --json']);
  });

  test('answers at once with "checking", then pushes the result', async () => {
    const { world, service } = setup();
    assert.equal(states(await service.getStatuses(false)).claude, 'checking');
    await service.getStatuses(true);
    assert.equal(states(world.changes.at(-1)!).claude, 'connected');
  });

  test('sign-out and sign-in are pushed as they are found', async () => {
    const { world, service } = setup();
    await service.getStatuses(true);
    world.answers.antigravity = AGY_OUT;
    world.changes.length = 0;
    await service.getStatuses(true);
    assert.equal(world.changes.length, 1);
    assert.equal(states(world.changes[0]).antigravity, 'signed_out');
    world.answers.antigravity = { code: 0, stdout: '', stderr: '' };
    world.connected.length = 0;
    await service.getStatuses(true);
    assert.equal(states(service.current()).antigravity, 'connected');
    assert.deepEqual(world.connected, ['antigravity']);

    service.applyCodexStatus({ state: 'signed_out' });
    assert.equal(states(world.changes.at(-1)!).codex, 'signed_out');
  });

  test('a restart remembers accounts, not account details; a sign-out forgets them', async () => {
    const first = setup();
    await first.service.getStatuses(true);
    const saved = fs.readFileSync(path.join(dataDir, 'provider-connections.json'), 'utf8');
    assert.doesNotMatch(saved, /someone|example/);

    const offline = setup({ answers: { claude: NO_ANSWER, antigravity: AGY_OFFLINE }, codex: 'error' });
    const list = await offline.service.getStatuses(true);
    for (const p of ['claude', 'antigravity', 'codex'] as const) {
      const c = list.find((s) => s.provider === p)!.connection!;
      assert.equal(c.state, 'unverified');
      assert.ok(c.lastConnectedAt, p);
    }

    const out = setup({ answers: { claude: IN, antigravity: AGY_OUT } });
    await out.service.getStatuses(true);
    const again = await setup().service.getStatuses(false);
    assert.equal(again.find((s) => s.provider === 'antigravity')!.connection!.lastConnectedAt, undefined);
    assert.ok(again.find((s) => s.provider === 'claude')!.connection!.lastConnectedAt);
  });

  test('no answer after a definite sign-out stays signed out', async () => {
    const { world, service } = setup({ answers: { claude: IN, antigravity: AGY_OUT } });
    await service.getStatuses(true);
    world.answers.antigravity = NO_ANSWER;
    assert.equal(states(await service.getStatuses(true)).antigravity, 'signed_out');
  });

  test('a CLI too old for the status command is never run with it; a recent live quota reading counts instead', async () => {
    const old = { claude: '2.1.40', antigravity: '1.5.27' };
    const a = setup({ versions: old });
    assert.equal(states(await a.service.getStatuses(true)).claude, 'unverified');
    assert.deepEqual(a.world.commands, []);
    const b = setup({ versions: old }, { lastLiveReadingAt: (p) => (p === 'claude' ? Date.now() - 60_000 : undefined) });
    assert.equal(states(await b.service.getStatuses(true)).claude, 'connected');
  });

  test('first run after the update: accounts read before count as known while checking', async () => {
    const { service } = setup({}, { lastLiveReadingAt: () => 123 });
    const list = await service.getStatuses(false);
    assert.ok(list.filter((s) => s.provider !== 'ollama').every((s) => s.connection?.lastConnectedAt !== undefined));
  });

  test('the sign-in watcher notices a new install and sign-in by itself, then stops', async () => {
    const { world, service } = setup({ installed: new Set(['claude']), answers: { claude: IN }, codex: 'missing' });
    await service.getStatuses(true);
    assert.equal(states(service.current()).antigravity, 'not_installed');
    service.watch('antigravity');
    world.installed.add('antigravity');
    world.answers.antigravity = AGY_OUT;
    await waitFor(() => states(service.current()).antigravity === 'signed_out');
    world.answers.antigravity = { code: 0, stdout: '', stderr: '' };
    await waitFor(() => states(service.current()).antigravity === 'connected');
    await new Promise((r) => setTimeout(r, 30));
    const ran = world.commands.length;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(world.commands.length, ran);
    service.dispose();
  });

  test('signed-out primary login + signed-in added Claude profile connects viaAddedProfile and refreshes on profile changes', async () => {
    let settings = {
      customCliPaths: {},
      budgets: DEFAULT_BUDGETS,
      pricing: DEFAULT_PRICING,
    } as unknown as AppSettings;
    let workLoggedIn = true;
    let workEmail = 'work@example.com';
    const accounts = new ClaudeAccountsService({
      dataDir,
      getSettings: () => settings,
      updateSettings: (patch) => {
        settings = { ...settings, ...patch };
      },
      sessions: () => [],
      getSession: () => undefined,
      isBusy: () => false,
      releaseIdle: () => {},
      saveSession: () => {},
      resolveLaunch: async () => ({ exe: 'claude', prefixArgs: [] }),
      liveUsage: async () => null,
      onChanged: () => {},
      runAuth: async (_launch, args, env) => {
        if (args[1] === 'logout') {
          workLoggedIn = false;
          return { code: 0, stdout: '' };
        }
        const isWork = Boolean(env.CLAUDE_CONFIG_DIR);
        if (isWork && workLoggedIn) {
          return {
            code: 0,
            stdout: JSON.stringify({
              loggedIn: true,
              email: workEmail,
              subscriptionType: 'pro',
              configDirectory: env.CLAUDE_CONFIG_DIR,
            }),
          };
        }
        return { code: 1, stdout: '{"loggedIn":false}' };
      },
      openTerminal: async () => ({ ok: true }),
    });

    const added = await accounts.act({ type: 'add', label: 'Work' });
    assert.equal(added.ok, true);
    const workId = settings.claudeAccounts![0].id;

    const { world, service } = setup(
      { answers: { claude: CLAUDE_OUT, antigravity: AGY_OUT }, codex: 'signed_out' },
      { hasSignedInClaudeProfile: (force) => accounts.hasSignedInAddedAccount(force) }
    );

    // Primary login is signed out, but added Work profile is signed in -> connected viaAddedProfile.
    const first = await service.getStatuses(true);
    const claudeConn = first.find((s) => s.provider === 'claude')!.connection!;
    assert.equal(claudeConn.state, 'connected');
    assert.equal(claudeConn.viaAddedProfile, true);
    assert.equal(states(first).antigravity, 'signed_out');
    assert.equal(states(first).codex, 'signed_out');

    // Signing out the added profile + refreshing flips Claude to signed_out and clears viaAddedProfile.
    world.changes.length = 0;
    const outRes = await accounts.act({ type: 'logout', id: workId });
    assert.equal(outRes.ok, true);
    const afterLogout = await service.refreshProvider('claude', false);
    const connAfterLogout = afterLogout.find((s) => s.provider === 'claude')!.connection!;
    assert.equal(connAfterLogout.state, 'signed_out');
    assert.equal(connAfterLogout.viaAddedProfile, undefined);
    assert.equal(connAfterLogout.lastConnectedAt, undefined);
    assert.equal(world.changes.length, 1);

    // Signing Work back in under a different email pauses it (pendingEmail) and does NOT count as connected until confirmed.
    workLoggedIn = true;
    workEmail = 'other@example.com';
    const whilePending = await service.refreshProvider('claude', true);
    assert.equal(whilePending.find((s) => s.provider === 'claude')!.connection!.state, 'signed_out');
    assert.equal(settings.claudeAccounts![0].pendingEmail, 'other@example.com');

    await accounts.act({ type: 'confirm-login', id: workId });
    const afterConfirm = await service.refreshProvider('claude', false);
    assert.equal(afterConfirm.find((s) => s.provider === 'claude')!.connection!.state, 'connected');
    assert.equal(afterConfirm.find((s) => s.provider === 'claude')!.connection!.viaAddedProfile, true);

    // When primary login later signs in, viaAddedProfile clears and onConnected fires for primary limits.
    world.connected.length = 0;
    world.changes.length = 0;
    world.answers.claude = IN;
    const afterPrimaryLogin = await service.refreshProvider('claude', true);
    const connPrimary = afterPrimaryLogin.find((s) => s.provider === 'claude')!.connection!;
    assert.equal(connPrimary.state, 'connected');
    assert.equal(connPrimary.viaAddedProfile, undefined);
    assert.equal(world.changes.length, 1);
    assert.deepEqual(world.connected, ['claude']);
  });

  test('old Claude CLI does not invoke added-profile auth checks', async () => {
    let called = 0;
    const { service } = setup(
      { versions: { claude: '2.1.40', antigravity: '1.6.3', codex: 'codex-cli 0.178.0' } },
      {
        hasSignedInClaudeProfile: async () => {
          called++;
          return true;
        },
      }
    );
    const list = await service.getStatuses(true);
    assert.equal(list.find((s) => s.provider === 'claude')!.connection!.state, 'unverified');
    assert.equal(called, 0);
  });

  test('noteLiveReading recovers Claude to connected immediately when a live limit event arrives', async () => {
    const { service, world } = setup({ answers: { claude: NO_ANSWER } });
    await service.getStatuses(true);
    assert.equal(service.current().find((s) => s.provider === 'claude')!.connection!.state, 'unverified');

    world.changes.length = 0;
    service.noteLiveReading('claude');
    const conn = service.current().find((s) => s.provider === 'claude')!.connection!;
    assert.equal(conn.state, 'connected');
    assert.equal(conn.viaAddedProfile, undefined);
    assert.equal(world.changes.length, 1);
  });
});

async function waitFor(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail('timed out');
}
