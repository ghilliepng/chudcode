// The Dots integration works for anyone's Dot: names come from the official view, the fallback is generic,
// and the original "raiden" identifiers stay as a compatibility contract.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  GENERIC_DOT_NAME,
  dotDisplayName,
  dotPaletteLabels,
  dotShortcutTitle,
} from '../../shared/dotsUi';
import type { DotsState } from '../../shared/types';
import { DOTS_PARTITION, nextDotName, parseDotNameFromProfileLabel } from '../../electron/dotsPolicy';
import { DotsService } from '../../electron/dotsService';
import { RAIDEN_BRIDGE_FILE } from '../../electron/raidenBridge';
import { LocalStore } from '../../electron/store';
import { DotAvatar, DotIcon } from '../../src/components/DotIcon';
import { DotAvatarCard } from '../../src/components/DotAvatarCard';
import {
  DOT_AVATAR_KEY,
  chooseCustomDotAvatar,
  pickCatDotAvatar,
  readDotAvatar,
  resetDotAvatar,
} from '../../src/utils/dotAvatarPref';
import type { DotAvatarPickResult } from '../../shared/dotAvatar';
import { DotsFloatingWidget } from '../../src/components/DotsFloatingWidget';
import { tempDir } from '../helpers/tmp';

const h = React.createElement;
const root = process.cwd();
const NAMES = ['Nova', 'Zoë’s Helper', '小猫', 'Mr. O\'Neil 3000', '👩‍🚀 Ada'];

describe('Dot names', () => {
  test('any name is read from the profile label; without a profile the label is generic', () => {
    for (const name of [...NAMES, 'Raiden']) {
      assert.equal(parseDotNameFromProfileLabel(`Open ${name}’s profile`), name);
      assert.equal(dotDisplayName(name), name);
    }
    for (const none of [undefined, null, '', '  ']) assert.equal(dotDisplayName(none), GENERIC_DOT_NAME);
    assert.equal(parseDotNameFromProfileLabel('Open profile menu'), null);
    assert.equal(parseDotNameFromProfileLabel(`Open ${'x'.repeat(41)}’s profile`), null);
    assert.equal(parseDotNameFromProfileLabel('Open No‮va\u0007’s profile'), 'Nova');
  });

  test('a known name survives reads without a profile, and is forgotten once signed out', () => {
    assert.equal(nextDotName('', 'Nova', { onDotsPage: true, loading: false }), 'Nova');
    assert.equal(nextDotName('Nova', null, { onDotsPage: true, loading: false }), 'Nova');
    assert.equal(nextDotName('Nova', 'Ada', { onDotsPage: true, loading: false }), 'Ada');
    assert.equal(nextDotName('Nova', null, { onDotsPage: false, loading: true }), 'Nova');
    assert.equal(nextDotName('Nova', null, { onDotsPage: false, loading: false }), '');
  });

  test('the service publishes the official name and drops it after sign-out', async () => {
    const states: DotsState[] = [];
    const service = new DotsService({ getMainWindow: () => null, onStateChange: (s) => states.push(s) });
    assert.equal(service.getState().dotName, '');
    let url = 'https://chatgpt.com/dots';
    let profileLabel = '';
    const none = { found: false, count: 0, disabled: false, label: '' };
    const webContents = {
      isDestroyed: () => false,
      getURL: () => url,
      isCurrentlyAudible: () => false,
      executeJavaScript: async () => ({
        start: { found: true, count: 1, disabled: false, label: 'Start call' },
        mute: { ...none, ariaPressed: null },
        end: none,
        timerText: '',
        profileLabel,
      }),
    };
    (service as unknown as { view: unknown }).view = { webContents };
    assert.equal((await service.syncBridgeState()).dotName, '');
    profileLabel = 'Open Nova’s profile';
    assert.equal((await service.syncBridgeState()).dotName, 'Nova');
    assert.equal(states.at(-1)?.dotName, 'Nova');
    url = 'https://auth.openai.com/log-in';
    assert.equal((await service.syncBridgeState()).dotName, '');
    assert.equal(states.at(-1)?.dotName, '');
  });
});

describe('Dot labels', () => {
  const state = (over: Partial<DotsState> = {}): DotsState => ({
    mounted: true,
    visible: false,
    loading: false,
    hydrating: false,
    audible: false,
    onDotsPage: true,
    dotName: '',
    callStatus: 'idle',
    muted: false,
    timerText: '',
    controls: { canStart: true, canMute: false, canEnd: false },
    url: 'https://chatgpt.com/dots',
    title: 'ChatGPT Dots',
    canGoBack: false,
    canGoForward: false,
    embedFailed: false,
    ...over,
  });
  const widget = (over: Partial<DotsState>, props: { expanded?: boolean; occluded?: boolean } = {}) =>
    renderToStaticMarkup(
      h(DotsFloatingWidget, {
        dotsState: state(over),
        expanded: false,
        occluded: false,
        onStateChange: () => {},
        onSetExpanded: () => {},
        onHide: () => {},
        ...props,
      })
    );
  test('every widget state is generic without a profile', () => {
    const signedOut = { onDotsPage: false, callStatus: 'unknown' as const };
    const all = [
      widget({}),
      widget({ mounted: false, callStatus: 'unknown' }),
      widget(signedOut),
      widget({ callStatus: 'active', timerText: '00:10' }),
      widget({ embedFailed: true }),
      widget({}, { expanded: true }),
      widget({}, { expanded: true, occluded: true }),
    ];
    for (const html of all) {
      assert.match(html, /ChatGPT Dot/);
      assert.doesNotMatch(html, /raiden/i);
    }
    assert.match(widget({}), /title="Call ChatGPT Dot"/);
    assert.match(widget(signedOut), /Sign in to ChatGPT Dots/);
  });

  /** Runs with a throwaway localStorage, the avatar IPC and an image decoder, as the renderer has. */
  const inRenderer = async (
    opts: { saved?: string; pick?: DotAvatarPickResult; decodes?: boolean; commits?: boolean },
    run: (calls: string[]) => void | Promise<void>
  ) => {
    const data = new Map<string, string>(opts.saved ? [[DOT_AVATAR_KEY, opts.saved]] : []);
    const calls: string[] = [];
    const fakes: Record<string, unknown> = {
      localStorage: {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => void data.set(k, v),
        removeItem: (k: string) => void data.delete(k),
      },
      window: {
        commandDeck: {
          dotsAvatarPick: async () => (calls.push('pick'), opts.pick ?? { status: 'cancelled' }),
          dotsAvatarCommit: async () => (calls.push('commit'), opts.commits !== false),
          dotsAvatarReset: async () => void calls.push('reset'),
          dotsAvatarLoad: async () => null,
        },
      },
      Image: class {
        src = '';
        async decode() {
          if (opts.decodes === false) throw new Error('EncodingError');
        }
      },
    };
    const before = Object.keys(fakes).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    for (const [k, value] of Object.entries(fakes)) Object.defineProperty(globalThis, k, { configurable: true, value });
    try {
      await run(calls);
    } finally {
      for (const [k, d] of before) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    }
  };
  const SRC = 'data:image/png;base64,QUJD';
  const picked: DotAvatarPickResult = { status: 'picked', image: { dataUrl: SRC, sheet: false } };
  const bothStates = (dotName: string) => [false, true].map((expanded) => widget({ dotName }, { expanded }));

  test('the widget shows the user\'s own Dot name in both states', () => {
    assert.match(widget({ dotName: 'Nova' }), /title="Call Nova"/);
    assert.match(widget({ dotName: 'Nova' }, { expanded: true }), /Loading Nova…/);
    assert.match(widget({ dotName: 'Raiden' }), /title="Call Raiden"/);
    assert.match(renderToStaticMarkup(h(DotAvatar, { dotName: 'Nova' })), /aria-label="Nova"/);
  });

  test('compact card and expanded header are neutral by default for every name, Raiden included', () =>
    inRenderer({}, () => {
      assert.equal(readDotAvatar().choice, 'neutral');
      for (const dotName of ['', 'Nova', 'Raiden']) {
        for (const html of bothStates(dotName)) {
          assert.doesNotMatch(html, /raiden-spritesheet|<img/);
          assert.match(html, /lucide-circle-dot/);
        }
      }
      assert.match(renderToStaticMarkup(h(DotIcon)), /lucide-circle-dot/);
    }));

  test('the cat is a local opt-in that applies to both states and resets', () =>
    inRenderer({}, () => {
      pickCatDotAvatar();
      for (const dotName of ['', 'Nova', 'Raiden']) {
        for (const html of bothStates(dotName)) assert.match(html, /raiden-spritesheet\.png/);
      }
      assert.match(renderToStaticMarkup(h(DotIcon)), /lucide-cat/);
      resetDotAvatar();
      for (const html of bothStates('Raiden')) assert.doesNotMatch(html, /raiden-spritesheet/);
    }));

  test('a custom image shows in both states and in the Settings preview until reset', () =>
    inRenderer({ pick: picked }, async (calls) => {
      assert.equal(await chooseCustomDotAvatar(), null);
      assert.deepEqual(calls, ['pick', 'commit']);
      for (const html of bothStates('Nova')) assert.ok(html.includes(`<img src="${SRC}" alt="Nova"`));
      const card = renderToStaticMarkup(h(DotAvatarCard));
      assert.ok(card.includes(SRC));
      assert.match(card, /Reset to Default/);
      resetDotAvatar();
      assert.equal(calls.at(-1), 'reset');
      for (const html of bothStates('Nova')) assert.doesNotMatch(html, /<img/);
      assert.doesNotMatch(renderToStaticMarkup(h(DotAvatarCard)), /Reset to Default/);
    }));

  test('a cancelled, refused, undecodable or unsaved image leaves the avatar as it was', async () => {
    const cases: [Parameters<typeof inRenderer>[0], RegExp | null, string[]][] = [
      [{}, null, ['pick']],
      [{ pick: { status: 'invalid', error: 'Too big.' } }, /Too big/, ['pick']],
      [{ pick: picked, decodes: false }, /damaged/, ['pick']],
      [{ pick: picked, commits: false }, /couldn't be saved/, ['pick', 'commit']],
    ];
    for (const [opts, message, expected] of cases) {
      await inRenderer(opts, async (calls) => {
        const error = await chooseCustomDotAvatar();
        if (message) assert.match(error ?? '', message);
        else assert.equal(error, null);
        assert.deepEqual(calls, expected);
        assert.equal(readDotAvatar().choice, 'neutral');
      });
    }
  });

  test('a saved custom choice without its file, or an unknown value, is neutral', async () => {
    for (const saved of ['custom', 'raiden', '1']) {
      await inRenderer({ saved }, () => {
        for (const html of bothStates('Raiden')) {
          assert.match(html, /lucide-circle-dot/);
          assert.doesNotMatch(html, /raiden-spritesheet|<img/);
        }
      });
    }
  });

  test('command palette and sidebar shortcut follow the name', () => {
    assert.equal(dotPaletteLabels('').toggle, 'Toggle Floating ChatGPT Dot Widget');
    assert.equal(dotPaletteLabels('Nova').toggle, 'Toggle Floating Nova Widget (ChatGPT Dots)');
    assert.equal(dotPaletteLabels('Nova').external, 'Open Nova in Browser App Window');
    assert.equal(dotShortcutTitle({ callActive: false }), 'Open floating ChatGPT Dot widget (Ctrl+Shift+D)');
    assert.match(dotShortcutTitle({ dotName: 'Nova', callActive: true, timerText: '01:02' }), /^Nova · Call active in background \(01:02\)/);
    assert.match(dotShortcutTitle({ embedFailed: true, callActive: false }), /^ChatGPT Dot — opens/);
    assert.match(dotShortcutTitle({ dotName: 'Nova', embedFailed: true, callActive: false }), /^Nova \(ChatGPT Dots\) — opens/);
  });

  test('no source file hardcodes a personal Dot name in anything shown', () => {
    // The window-title match that focuses an already-open browser window
    const allowed = new Set(['electron/dotsService.ts']);
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (/\.(tsx?|mjs|html)$/.test(e.name) && !allowed.has(rel)) {
          const code = fs.readFileSync(path.join(root, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
          if (/\bRaiden\b/.test(code)) offenders.push(rel);
        }
      }
    };
    for (const dir of ['src', 'electron', 'shared', 'scripts']) walk(dir);
    assert.deepEqual(offenders, []);
  });
});

describe('compatibility', () => {
  test('partition, descriptor and client keep their names', () => {
    assert.equal(DOTS_PARTITION, 'persist:chud-dots');
    assert.equal(RAIDEN_BRIDGE_FILE, 'raiden-control.json');
    const client = fs.readFileSync(path.join(root, 'scripts/raiden-ctl.mjs'), 'utf8');
    for (const id of ['CHUD_RAIDEN_DATA_DIR', 'raiden-control.json']) assert.ok(client.includes(id), id);
  });

  test('local control is off by default, and consent saved by an earlier version still loads', () => {
    const fresh = new LocalStore(tempDir('dots-fresh')).getSettings();
    assert.notEqual(fresh.raidenControlEnabled, true);
    assert.notEqual(fresh.raidenPreferredPermissions, true);
    const dir = tempDir('dots-legacy');
    fs.writeFileSync(
      path.join(dir, 'state.json'),
      JSON.stringify({ projects: [], sessions: [], settings: { raidenControlEnabled: true, raidenPreferredPermissions: true } })
    );
    const legacy = new LocalStore(dir).getSettings();
    assert.equal(legacy.raidenControlEnabled, true);
    assert.equal(legacy.raidenPreferredPermissions, true);
  });
});
