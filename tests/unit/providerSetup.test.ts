import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildProviderSetupPlan,
  isValidProviderId,
  isValidSetupAction,
  openProviderSetup,
} from '../../electron/providerSetup';

describe('providerSetup', () => {
  it('validates provider ids and setup actions strictly', () => {
    assert.equal(isValidProviderId('claude'), true);
    assert.equal(isValidProviderId('antigravity'), true);
    assert.equal(isValidProviderId('codex'), true);
    assert.equal(isValidProviderId('gemini'), true);
    assert.equal(isValidProviderId('ollama'), true);
    assert.equal(isValidProviderId('bash'), false);
    assert.equal(isValidProviderId(''), false);

    assert.equal(isValidSetupAction('install'), true);
    assert.equal(isValidSetupAction('login'), true);
    assert.equal(isValidSetupAction('exec'), false);
  });

  it('builds safe install plans for CLI providers', () => {
    const claude = buildProviderSetupPlan('claude', 'install');
    assert.equal(claude.kind, 'terminal');
    if (claude.kind === 'terminal') {
      assert.equal(claude.exe, 'powershell.exe');
      assert.ok(claude.args.at(-1)?.includes('https://claude.ai/install.ps1'));
    }

    const agy = buildProviderSetupPlan('antigravity', 'install');
    assert.equal(agy.kind, 'terminal');
    if (agy.kind === 'terminal') {
      assert.equal(agy.exe, 'powershell.exe');
      assert.ok(agy.args.at(-1)?.includes('https://antigravity.google/cli/install.ps1'));
    }

    const codex = buildProviderSetupPlan('codex', 'install');
    assert.equal(codex.kind, 'terminal');
    if (codex.kind === 'terminal') {
      assert.ok(codex.args.at(-1)?.includes('@openai/codex@latest'));
    }

    const ollama = buildProviderSetupPlan('ollama', 'install');
    assert.deepEqual(ollama, { kind: 'external', url: 'https://ollama.com/download' });
  });

  it('builds login plans using resolved absolute binary when available', () => {
    const codex = buildProviderSetupPlan('codex', 'login', 'C:\\Tools\\codex.cmd');
    assert.deepEqual(codex, {
      kind: 'terminal',
      exe: 'C:\\Tools\\codex.cmd',
      args: ['login'],
      title: 'Sign in to Codex CLI',
    });

    const agyFallback = buildProviderSetupPlan('antigravity', 'login', 'relative/agy.exe');
    assert.deepEqual(agyFallback, {
      kind: 'terminal',
      exe: 'agy',
      args: [],
      title: 'Sign in to Antigravity CLI',
    });
  });

  it('launches wt.exe when present and falls back to cmd.exe', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const res1 = await openProviderSetup('claude', 'login', 'C:\\bin\\claude.exe', {
      platform: 'win32',
      localAppData: 'C:\\Local',
      existsSync: (p) => p.endsWith('wt.exe'),
      spawnDetached: async (cmd, args) => {
        calls.push({ cmd, args });
        return true;
      },
    });
    assert.deepEqual(res1, { ok: true });
    assert.equal(calls[0].cmd, 'C:\\Local\\Microsoft\\WindowsApps\\wt.exe');
    assert.equal(calls[0].args[0], 'new-tab');
    assert.ok(calls[0].args.includes('C:\\bin\\claude.exe'));

    const fallbackCalls: Array<{ cmd: string; args: string[] }> = [];
    const res2 = await openProviderSetup('codex', 'login', undefined, {
      platform: 'win32',
      localAppData: 'C:\\Local',
      comspec: 'C:\\Windows\\System32\\cmd.exe',
      existsSync: () => false,
      spawnDetached: async (cmd, args) => {
        fallbackCalls.push({ cmd, args });
        return cmd.endsWith('cmd.exe');
      },
    });
    assert.deepEqual(res2, { ok: true });
    assert.equal(fallbackCalls.at(-1)?.cmd, 'C:\\Windows\\System32\\cmd.exe');
    assert.ok(fallbackCalls.at(-1)?.args.includes('codex'));
    assert.ok(fallbackCalls.at(-1)?.args.includes('login'));
  });

  it('opens external download URL for ollama and refuses non-windows terminal setup', async () => {
    const urls: string[] = [];
    const ollama = await openProviderSetup('ollama', 'install', undefined, {
      openExternal: async (url) => {
        urls.push(url);
      },
    });
    assert.deepEqual(ollama, { ok: true, openedExternal: true });
    assert.deepEqual(urls, ['https://ollama.com/download']);

    const linux = await openProviderSetup('claude', 'install', undefined, {
      platform: 'linux',
    });
    assert.equal(linux.ok, false);
  });
});
