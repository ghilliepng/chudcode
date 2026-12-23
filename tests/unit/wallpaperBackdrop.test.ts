// Legacy Glass Blur & Column Scrim removal: store migration, startup cache, ThemeBackdrop, and SettingsModal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_SETTINGS } from '../../shared/pricing';
import { LocalStore } from '../../electron/store';
import { ThemeBackdrop } from '../../src/components/ThemeBackdrop';
import { SettingsModal } from '../../src/components/SettingsModal';
import {
  applyThemeCssVars,
  buildInitialSettingsFromCache,
  readCachedAppearance,
  writeCachedAppearance,
} from '../../src/utils/startupCache';
import { tempDir } from '../helpers/tmp';

const h = React.createElement;

test('DEFAULT_SETTINGS removes glassBlur and glassDarkness while preserving wallpaperOpacity', () => {
  const rec = DEFAULT_SETTINGS as unknown as Record<string, unknown>;
  assert.equal('glassBlur' in rec, false);
  assert.equal('glassDarkness' in rec, false);
  assert.equal(typeof DEFAULT_SETTINGS.wallpaperOpacity, 'number');
  assert.ok(DEFAULT_SETTINGS.wallpaperOpacity > 0 && DEFAULT_SETTINGS.wallpaperOpacity <= 1);
});

test('LocalStore safely ignores and strips legacy glassBlur/glassDarkness on load, update, and restart', () => {
  const dir = tempDir('legacy-glass');
  const statePath = path.join(dir, 'state.json');
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      storageVersion: 2,
      projects: [],
      sessions: [],
      ledger: [],
      settings: {
        ...DEFAULT_SETTINGS,
        themePreset: 'tokyo-neon',
        backdropStyle: 'image',
        wallpaperPath: 'C:\\wallpapers\\bg.png',
        wallpaperOpacity: 0.7,
        glassBlur: 28,
        glassDarkness: 0.9,
      },
    }),
    'utf8'
  );

  const store = new LocalStore(dir);
  const loaded = store.getSettings() as unknown as Record<string, unknown>;
  assert.equal('glassBlur' in loaded, false, 'legacy glassBlur stripped on load');
  assert.equal('glassDarkness' in loaded, false, 'legacy glassDarkness stripped on load');
  assert.equal(store.getSettings().wallpaperOpacity, 0.7);
  assert.equal(store.getSettings().themePreset, 'tokyo-neon');
  assert.equal(store.getSettings().backdropStyle, 'image');
  assert.equal(store.getSettings().wallpaperPath, 'C:\\wallpapers\\bg.png');

  // Legacy keys in an updateSettings patch are ignored while valid brightness updates persist.
  store.updateSettings({
    wallpaperOpacity: 0.85,
    glassBlur: 32,
    glassDarkness: 0.95,
  } as never);
  const afterUpdate = store.getSettings() as unknown as Record<string, unknown>;
  assert.equal('glassBlur' in afterUpdate, false);
  assert.equal('glassDarkness' in afterUpdate, false);
  assert.equal(store.getSettings().wallpaperOpacity, 0.85);

  // Persist and simulate a full app restart by loading a fresh LocalStore.
  store.saveNow();
  const persistedRaw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal('glassBlur' in persistedRaw.settings, false);
  assert.equal('glassDarkness' in persistedRaw.settings, false);
  assert.equal(persistedRaw.settings.wallpaperOpacity, 0.85);

  const restarted = new LocalStore(dir);
  const restartedRec = restarted.getSettings() as unknown as Record<string, unknown>;
  assert.equal('glassBlur' in restartedRec, false);
  assert.equal('glassDarkness' in restartedRec, false);
  assert.equal(restarted.getSettings().wallpaperOpacity, 0.85);
  assert.equal(restarted.getSettings().themePreset, 'tokyo-neon');
});

test('startupCache ignores legacy glassBlur/glassDarkness and never sets their CSS variables', () => {
  const storage = new Map<string, string>();
  const cssVars = new Map<string, string>();
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  try {
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
      },
    };
    (globalThis as Record<string, unknown>).document = {
      documentElement: {
        style: {
          setProperty: (k: string, v: string) => {
            cssVars.set(k, v);
          },
        },
      },
    };

    storage.set(
      'chudcode:startup:appearance:v1',
      JSON.stringify({
        themePreset: 'sakura-dusk',
        customTheme: DEFAULT_SETTINGS.customTheme,
        backdropStyle: 'image',
        wallpaperPath: 'C:\\w\\pic.png',
        wallpaperUrl: 'file:///C:/w/pic.png',
        wallpaperOpacity: 0.65,
        glassBlur: 24,
        glassDarkness: 0.85,
      })
    );

    const cached = readCachedAppearance() as unknown as Record<string, unknown>;
    assert.ok(cached);
    assert.equal('glassBlur' in cached, false);
    assert.equal('glassDarkness' in cached, false);
    assert.equal(cached.wallpaperOpacity, 0.65);

    const initial = buildInitialSettingsFromCache();
    assert.equal(initial.wallpaperOpacity, 0.65);
    assert.equal(initial.themePreset, 'sakura-dusk');
    assert.equal('glassBlur' in (initial as unknown as Record<string, unknown>), false);
    assert.equal('glassDarkness' in (initial as unknown as Record<string, unknown>), false);

    applyThemeCssVars(initial);
    assert.ok(cssVars.has('--accent'));
    assert.ok(cssVars.has('--bg-base'));
    assert.ok(cssVars.has('--text-primary'));
    assert.equal(cssVars.has('--glass-blur'), false);
    assert.equal(cssVars.has('--glass-darkness'), false);

    writeCachedAppearance(initial, 'file:///C:/w/pic.png');
    const written = JSON.parse(storage.get('chudcode:startup:appearance:v1')!);
    assert.equal('glassBlur' in written, false);
    assert.equal('glassDarkness' in written, false);
    assert.equal(written.wallpaperOpacity, 0.65);
  } finally {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
  }
});

test('ThemeBackdrop renders wallpaper dimmed solely by wallpaperOpacity with no scrim or blur', () => {
  // All built-in backgrounds and missing-image fallback dim over black.
  for (const backdropStyle of ['aurora-mesh', 'cyber-grid', 'sunset-horizon', 'none', 'image'] as const) {
    for (const wallpaperOpacity of [0.15, 0.55, 1]) {
      const html = renderToStaticMarkup(h(ThemeBackdrop, {
        settings: { backdropStyle, wallpaperOpacity },
        wallpaperDataUrl: null,
      }));
      assert.match(html, /bg-black/);
      assert.ok(html.includes('opacity:' + wallpaperOpacity));
      if (backdropStyle === 'none' || backdropStyle === 'image') {
        assert.match(html, /background-color:var\(--bg-base\)/);
      } else {
        assert.ok(html.includes('backdrop-' + backdropStyle));
      }
      assert.doesNotMatch(html, /glass-darkness|glass-blur|blur\(/i);
    }
  }

  // Image wallpaper renders black backing + wallpaper at exact wallpaperOpacity, with no scrim or blur.
  const imgHtml = renderToStaticMarkup(
    h(ThemeBackdrop, {
      settings: { backdropStyle: 'image', wallpaperOpacity: 0.8 },
      wallpaperDataUrl: 'file:///C:/wallpapers/scene.png',
    })
  );
  assert.match(imgHtml, /bg-black/);
  assert.match(imgHtml, /background-image:url\(&quot;file:\/\/\/C:\/wallpapers\/scene\.png&quot;\)/);
  assert.match(imgHtml, /opacity:0\.8/);
  assert.doesNotMatch(imgHtml, /glass-darkness|glass-blur|rgba\(0,\s*0,\s*0|blur\(/i);

  // Full brightness (1.0) applies opacity:1 with no extra darkening layer.
  const fullHtml = renderToStaticMarkup(
    h(ThemeBackdrop, {
      settings: { backdropStyle: 'image', wallpaperOpacity: 1 },
      wallpaperDataUrl: 'file:///C:/wallpapers/scene.png',
    })
  );
  assert.match(fullHtml, /opacity:1/);
  assert.doesNotMatch(fullHtml, /glass-darkness|rgba\(0,\s*0,\s*0/i);

  // Video wallpaper preserves WallpaperVideo playback markup with opacity and no scrim or blur.
  const videoHtml = renderToStaticMarkup(
    h(ThemeBackdrop, {
      settings: { backdropStyle: 'image', wallpaperOpacity: 0.6 },
      wallpaperDataUrl: 'file:///C:/wallpapers/loop.mp4?t=1',
    })
  );
  assert.match(videoHtml, /<video\b/);
  assert.match(videoHtml, /opacity:0\.6/);
  assert.doesNotMatch(videoHtml, /glass-darkness|glass-blur|rgba\(0,\s*0,\s*0|blur\(/i);
});

test('SettingsModal Themes & Backgrounds keeps Wallpaper Brightness and omits Glass Blur and Column Scrim', () => {
  const html = renderToStaticMarkup(
    h(SettingsModal, {
      initialTab: 'themes',
      settings: { ...DEFAULT_SETTINGS, wallpaperOpacity: 0.7 },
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
  assert.match(html, /Wallpaper Brightness/);
  assert.match(html, /70%/);
  assert.doesNotMatch(html, /Glass Blur/);
  assert.doesNotMatch(html, /Column Scrim/);
  assert.doesNotMatch(html, /Frosted Glass|Whiplash Sidebar Clip/);
  assert.match(html, />Background<\/h3>/);
});
