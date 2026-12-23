// Discord RPC branding is fixed (application, logo, state GIFs): nothing to enter, store or migrate.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DISCORD_RECONNECT_DELAYS_MS, DiscordRpcService } from '../../electron/discordRpc';
import { LocalStore } from '../../electron/store';
import {
  DISCORD_APPLICATION_ID,
  DISCORD_LARGE_IMAGE_KEY,
  DISCORD_STATE_IMAGES,
  normalizeDiscordRpcSettings,
} from '../../shared/discordRpc';
import { DEFAULT_DISCORD_RPC, DEFAULT_SETTINGS } from '../../shared/pricing';
import type { AppSettings, Session } from '../../shared/types';
import { SettingsModal } from '../../src/components/SettingsModal';
import { tempDir, waitFor } from '../helpers/tmp';

const OLD_ID = '999888777666555444';
const LEGACY = {
  clientId: OLD_ID,
  clientSecret: 'legacy-secret',
  largeImageKey: 'legacy-logo',
  stateImages: { idle: 'https://example.com/legacy.gif', thinking: '', coding: 'legacy-coding', running: 7 },
};
const LEGACY_TEXT = /clientId|clientSecret|largeImageKey|stateImages|999888777666555444|legacy/;

function storeWith(discordRpc: unknown) {
  const dir = tempDir('discord-app');
  const statePath = path.join(dir, 'state.json');
  fs.writeFileSync(
    statePath,
    JSON.stringify({ storageVersion: 2, projects: [], sessions: [], ledger: [], settings: { ...DEFAULT_SETTINGS, discordRpc } })
  );
  return { dir, statePath, store: new LocalStore(dir) };
}

interface FakeDiscord {
  /** Whether Discord is "running" (its pipe accepts connections). */
  up: boolean;
  frames: Record<string, any>[];
  sockets: EventEmitter[];
}

function frame(op: number, payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(8);
  header.writeInt32LE(op, 0);
  header.writeInt32LE(json.length, 4);
  return Buffer.concat([header, json]);
}

const READY = frame(1, { cmd: 'DISPATCH', evt: 'READY', data: { user: { username: 'tester' } } });

/** Runs `fn` with Discord's local pipe replaced by a fake that records every frame written to it. */
async function withFakeDiscord(fn: (discord: FakeDiscord) => Promise<void>) {
  const discord: FakeDiscord = { up: true, frames: [], sockets: [] };
  const real = net.createConnection;
  (net as { createConnection: unknown }).createConnection = () => {
    const up = discord.up;
    const sock = Object.assign(new EventEmitter(), {
      destroyed: false,
      write: (b: Buffer) => {
        discord.frames.push(JSON.parse(b.subarray(8).toString('utf8')));
        return true;
      },
      destroy: () => {},
    });
    if (up) discord.sockets.push(sock);
    setImmediate(() => (up ? sock.emit('connect') : sock.emit('error', new Error('ENOENT'))));
    return sock;
  };
  try {
    await fn(discord);
  } finally {
    (net as { createConnection: unknown }).createConnection = real;
  }
}

/** Lets pending connection attempts finish without using timers (which a test may have mocked). */
async function settle() {
  for (let i = 0; i < 50; i++) await new Promise<void>((r) => setImmediate(r));
}

test('the built-in branding is the registered application, its logo and the six chud-rpc GIFs', () => {
  assert.equal(DISCORD_APPLICATION_ID, '1576017459180474398');
  assert.equal(DISCORD_LARGE_IMAGE_KEY, 'chudcode');
  assert.deepEqual(
    DISCORD_STATE_IMAGES,
    Object.fromEntries(
      ['idle', 'thinking', 'coding', 'running', 'reading', 'subagents'].map((s) => [
        s,
        `https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/${s}.gif`,
      ])
    )
  );
});

test('fresh install: off by default, and turning it on connects with the built-in branding', async () => {
  const store = new LocalStore(tempDir('discord-fresh'));
  assert.deepEqual(store.getSettings().discordRpc, {
    enabled: false,
    showProjectName: true,
    showModel: true,
    showLiveActivity: true,
    showTokens: true,
  });

  await withFakeDiscord(async ({ frames, sockets }) => {
    const rpc = new DiscordRpcService(store);
    rpc.start();
    assert.equal(rpc.getStatus().state, 'disabled');
    await settle();
    assert.equal(frames.length, 0, 'nothing is sent while disabled');

    store.updateSettings({ discordRpc: { ...store.getSettings().discordRpc!, enabled: true } });
    rpc.syncConfig();
    assert.equal(rpc.getStatus().state, 'waiting');
    assert.ok(await waitFor(() => frames.length > 0));
    assert.deepEqual(frames[0], { v: 1, client_id: DISCORD_APPLICATION_ID });
    sockets[0].emit('data', READY);
    assert.equal(rpc.getStatus().state, 'connected');
    assert.equal(frames[1].args.activity.assets.large_image, DISCORD_STATE_IMAGES.idle);

    store.updateSettings({ discordRpc: { ...store.getSettings().discordRpc!, enabled: false } });
    rpc.syncConfig();
    assert.equal(rpc.getStatus().state, 'disabled');
    assert.equal(frames.at(-1)!.args.activity, null, 'turning it off clears the profile');
  });
});

test('migration: customised branding is dropped, every switch is kept, and the saved file is cleaned', async () => {
  for (const on of [true, false]) {
    const kept = { enabled: true, showProjectName: on, showModel: !on, showLiveActivity: on, showTokens: !on };
    const { dir, statePath, store } = storeWith({ ...kept, ...LEGACY });
    assert.deepEqual(store.getSettings().discordRpc, kept);

    await withFakeDiscord(async ({ frames, sockets }) => {
      const rpc = new DiscordRpcService(store);
      rpc.start();
      assert.ok(await waitFor(() => frames.length > 0));
      sockets[0].emit('data', READY);
      assert.equal(frames[0].client_id, DISCORD_APPLICATION_ID);
      assert.equal(frames[1].args.activity.assets.large_image, DISCORD_STATE_IMAGES.idle);
      assert.doesNotMatch(JSON.stringify(frames), LEGACY_TEXT);
      rpc.disconnect();
    });

    store.saveNow();
    assert.doesNotMatch(fs.readFileSync(statePath, 'utf8'), LEGACY_TEXT);
    assert.deepEqual(new LocalStore(dir).getSettings().discordRpc, kept);
  }
});

test('missing or malformed Discord settings load as the defaults', () => {
  for (const raw of [undefined, null, 'x', 5, { clientId: '' }, { enabled: 'yes', largeImageKey: 4, stateImages: null }]) {
    assert.deepEqual(normalizeDiscordRpcSettings(raw), DEFAULT_DISCORD_RPC);
    assert.deepEqual(storeWith(raw).store.getSettings().discordRpc, DEFAULT_DISCORD_RPC);
  }
});

test('a settings update cannot bring branding back, and one toggle leaves the rest alone', () => {
  const { store } = storeWith({ enabled: true, showModel: false });
  store.updateSettings({ discordRpc: { ...LEGACY, showTokens: false } } as unknown as Partial<AppSettings>);
  assert.deepEqual(store.getSettings().discordRpc, {
    enabled: true,
    showProjectName: true,
    showModel: false,
    showLiveActivity: true,
    showTokens: false,
  });
});

test('each activity shows its own built-in GIF, whatever was customised before', () => {
  const { store } = storeWith({ enabled: true, ...LEGACY });
  const project = store.addProject(tempDir('discord-project'));
  const add = () => {
    const { id } = store.createSession({ projectId: project.id, provider: 'claude', model: 'claude-opus-5-6', title: 'T' });
    const s = store.getSession(id) as Session;
    s.status = 'running';
    return s;
  };
  const rpc = new DiscordRpcService(store);
  assert.equal(rpc.buildPreview().largeImage, DISCORD_STATE_IMAGES.idle);
  const live = add();
  for (const [tool, state] of [['', 'thinking'], ['Edit', 'coding'], ['Bash', 'running'], ['Read', 'reading'], ['Task', 'subagents']] as const) {
    live.messages = [
      { id: 'm', role: 'assistant', content: '', timestamp: 1, tools: tool ? [{ id: 't', name: tool, status: 'running' }] : [] },
    ] as unknown as Session['messages'];
    const preview = rpc.buildPreview();
    assert.equal(preview.activityState, state);
    assert.equal(preview.largeImage, DISCORD_STATE_IMAGES[state]);
  }
  add();
  assert.equal(rpc.buildPreview().largeImage, DISCORD_STATE_IMAGES.subagents);
});

test('reconnects by itself when Discord starts late or restarts', async () => {
  const { store } = storeWith({ enabled: true });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withFakeDiscord(async (discord) => {
      discord.up = false;
      const rpc = new DiscordRpcService(store);
      rpc.start();
      await settle();
      assert.equal(discord.sockets.length, 0);
      assert.equal(rpc.getStatus().state, 'waiting');

      // Discord is still closed at the first retry and open by the second.
      mock.timers.tick(DISCORD_RECONNECT_DELAYS_MS[0]);
      await settle();
      assert.equal(discord.sockets.length, 0);
      discord.up = true;
      mock.timers.tick(DISCORD_RECONNECT_DELAYS_MS[1]);
      await settle();
      assert.equal(discord.sockets.length, 1);
      discord.sockets[0].emit('data', READY);
      assert.equal(rpc.getStatus().state, 'connected');

      // Discord restarts: the retry delay starts over from the shortest, and presence is sent again.
      discord.sockets[0].emit('close');
      assert.equal(rpc.getStatus().state, 'waiting');
      mock.timers.tick(DISCORD_RECONNECT_DELAYS_MS[0]);
      await settle();
      assert.equal(discord.sockets.length, 2);
      const before = discord.frames.length;
      discord.sockets[1].emit('data', READY);
      assert.equal(rpc.getStatus().state, 'connected');
      assert.equal(discord.frames[before].cmd, 'SET_ACTIVITY');

      // Turned off, it stays off.
      store.updateSettings({ discordRpc: { ...store.getSettings().discordRpc!, enabled: false } });
      rpc.syncConfig();
      mock.timers.tick(DISCORD_RECONNECT_DELAYS_MS.at(-1)!);
      await settle();
      assert.equal(discord.sockets.length, 2);
    });
  } finally {
    mock.timers.reset();
  }
});

test('Settings shows only the on/off switch, the profile preview and what to show', () => {
  const render = (discordRpc: unknown) =>
    renderToStaticMarkup(
      React.createElement(SettingsModal, {
        initialTab: 'discord',
        settings: { ...DEFAULT_SETTINGS, discordRpc: discordRpc as AppSettings['discordRpc'] },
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
  const html = render({ ...DEFAULT_DISCORD_RPC, ...LEGACY });
  const panel = html.slice(html.indexOf('Discord Rich Presence'));
  assert.equal(panel.match(/role="switch"/g)?.length, 5, 'on/off plus the four display switches');
  assert.doesNotMatch(html, /<input|<select|<textarea/);
  assert.equal(panel.match(/<button/g)?.length, 5, 'no other buttons');
  assert.doesNotMatch(html, /client id|application id|asset key|state images|\.gif|dev portal|quick setup|reconnect/i);
  assert.doesNotMatch(html, LEGACY_TEXT);
  assert.ok(!html.includes(DISCORD_APPLICATION_ID));
  for (const label of [
    'Live Discord Profile Preview',
    'What to show on Discord',
    'Show active project display name',
    'Show live tool activity',
    'Show active model &amp; effort',
    'Show session token count',
  ]) {
    assert.ok(html.includes(label), label);
  }
});
