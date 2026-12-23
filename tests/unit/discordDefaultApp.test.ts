// Discord RPC uses Chud Code's built-in application: no client ID to enter, store or migrate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DiscordRpcService } from '../../electron/discordRpc';
import { LocalStore } from '../../electron/store';
import { DISCORD_APPLICATION_ID, normalizeDiscordRpcSettings } from '../../shared/discordRpc';
import { DEFAULT_DISCORD_RPC, DEFAULT_DISCORD_RPC_STATE_IMAGES, DEFAULT_SETTINGS } from '../../shared/pricing';
import type { AppSettings } from '../../shared/types';
import { SettingsModal } from '../../src/components/SettingsModal';
import { tempDir, waitFor } from '../helpers/tmp';

const OLD_ID = '999888777666555444';

function storeWith(discordRpc: unknown) {
  const dir = tempDir('discord-app');
  const statePath = path.join(dir, 'state.json');
  fs.writeFileSync(
    statePath,
    JSON.stringify({ storageVersion: 2, projects: [], sessions: [], ledger: [], settings: { ...DEFAULT_SETTINGS, discordRpc } })
  );
  return { dir, statePath, store: new LocalStore(dir) };
}

/** Runs `fn` with Discord's local pipe replaced by a fake, returning every frame written to it. */
async function withFakeDiscord(fn: (frames: Record<string, unknown>[]) => Promise<void>) {
  const frames: Record<string, unknown>[] = [];
  const real = net.createConnection;
  (net as { createConnection: unknown }).createConnection = () => {
    const sock = Object.assign(new EventEmitter(), {
      destroyed: false,
      write: (b: Buffer) => {
        frames.push(JSON.parse(b.subarray(8).toString('utf8')));
        return true;
      },
      destroy: () => {},
    });
    setImmediate(() => sock.emit('connect'));
    return sock;
  };
  try {
    await fn(frames);
  } finally {
    (net as { createConnection: unknown }).createConnection = real;
  }
}

test('the built-in application is the registered public Chud Code ID', () => {
  assert.equal(DISCORD_APPLICATION_ID, '1576017459180474398');
});

test('fresh install: off by default, and turning it on connects with the built-in application', async () => {
  const store = new LocalStore(tempDir('discord-fresh'));
  assert.deepEqual(store.getSettings().discordRpc, DEFAULT_DISCORD_RPC);
  assert.equal(store.getSettings().discordRpc?.enabled, false);

  await withFakeDiscord(async (frames) => {
    const rpc = new DiscordRpcService(store);
    rpc.start();
    assert.equal(rpc.getStatus().state, 'disabled');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(frames.length, 0, 'nothing is sent while disabled');

    store.updateSettings({ discordRpc: { ...store.getSettings().discordRpc!, enabled: true } });
    rpc.syncConfig();
    assert.equal(rpc.getStatus().state, 'waiting');
    assert.ok(await waitFor(() => frames.length > 0));
    assert.deepEqual(frames[0], { v: 1, client_id: DISCORD_APPLICATION_ID });

    store.updateSettings({ discordRpc: { ...store.getSettings().discordRpc!, enabled: false } });
    rpc.syncConfig();
    assert.equal(rpc.getStatus().state, 'disabled');
  });
});

for (const [name, clientId] of [
  ['empty', ''],
  ['custom', OLD_ID],
  ['malformed', { id: OLD_ID }],
] as const) {
  test(`migration: ${name} saved client ID is dropped and every other choice is kept`, async () => {
    const kept = {
      enabled: true,
      largeImageKey: 'my-logo',
      showProjectName: false,
      showModel: false,
      showLiveActivity: false,
      showTokens: false,
    };
    const { dir, statePath, store } = storeWith({
      ...kept,
      clientId,
      clientSecret: 'should-not-survive',
      stateImages: { idle: 'https://example.com/idle.gif', thinking: '', coding: 'https://files.catbox.moe/x.gif' },
    });
    const expected = {
      ...kept,
      stateImages: { ...DEFAULT_DISCORD_RPC_STATE_IMAGES, idle: 'https://example.com/idle.gif' },
    };
    assert.deepEqual(store.getSettings().discordRpc, expected);

    await withFakeDiscord(async (frames) => {
      const rpc = new DiscordRpcService(store);
      rpc.start();
      assert.ok(await waitFor(() => frames.length > 0));
      assert.equal(frames[0].client_id, DISCORD_APPLICATION_ID);
      rpc.disconnect();
    });

    store.saveNow();
    const saved = fs.readFileSync(statePath, 'utf8');
    assert.ok(!saved.includes('clientId') && !saved.includes(OLD_ID) && !saved.includes('should-not-survive'));
    assert.deepEqual(new LocalStore(dir).getSettings().discordRpc, expected);
  });
}

test('missing or malformed Discord settings load as the defaults', () => {
  for (const raw of [undefined, null, 'x', 5, { enabled: 'yes', largeImageKey: 4, stateImages: { idle: 7 } }]) {
    assert.deepEqual(normalizeDiscordRpcSettings(raw), DEFAULT_DISCORD_RPC);
    assert.deepEqual(storeWith(raw).store.getSettings().discordRpc, DEFAULT_DISCORD_RPC);
  }
});

test('a settings update cannot bring a client ID back, and one toggle leaves the rest alone', () => {
  const { store } = storeWith({ enabled: true, stateImages: { idle: 'https://example.com/idle.gif' } });
  store.updateSettings({ discordRpc: { showTokens: false, clientId: OLD_ID } } as unknown as Partial<AppSettings>);
  assert.deepEqual(store.getSettings().discordRpc, {
    ...DEFAULT_DISCORD_RPC,
    enabled: true,
    showTokens: false,
    stateImages: { ...DEFAULT_DISCORD_RPC_STATE_IMAGES, idle: 'https://example.com/idle.gif' },
  });
});

test('Discord settings show no client ID or app setup, and keep the other controls', () => {
  const html = renderToStaticMarkup(
    React.createElement(SettingsModal, {
      initialTab: 'discord',
      settings: { ...DEFAULT_SETTINGS, discordRpc: { ...DEFAULT_DISCORD_RPC, clientId: OLD_ID } as AppSettings['discordRpc'] },
      providerStatuses: [],
      onClose: () => {},
      onUpdateSettings: async () => {},
      onPickWallpaper: async () => {},
      onMatchWallpaper: async () => {},
      wallpaperThemeStatus: { kind: 'idle' },
      onRefreshProviders: async () => {},
      onOpenImportClaude: () => {},
    })
  );
  assert.doesNotMatch(html, /client id|application id|developers\/applications|dev portal|quick setup/i);
  assert.ok(!html.includes(OLD_ID) && !html.includes(DISCORD_APPLICATION_ID));
  for (const label of [
    'Discord Rich Presence',
    'Large Image Asset Key',
    'Animated State Images',
    'Show active project display name',
    'Show live tool activity',
    'Show active model &amp; effort',
    'Show session token count',
  ]) {
    assert.ok(html.includes(label), label);
  }
});
