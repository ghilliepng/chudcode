// "Match Wallpaper": palette from pixels, accent shades / greys from a theme, and the pixel-serving protocol.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { THEME_PRESETS, DEFAULT_SETTINGS, resolveThemeColors } from '../../shared/pricing';
import { paletteFromPixels } from '../../src/utils/wallpaperPalette';
import { deriveUiTokens } from '../../src/utils/themeTokens';
import { hexToRgb } from '../../src/utils/dashboardTheme';
import { contrast, oklchToRgb, rgbToOklch, type Rgb } from '../../src/utils/oklch';
import { createWallpaperRequestHandler } from '../../electron/wallpaperProtocol';

/** Pixels in the given proportions, e.g. [[80, black], [20, red]]. */
function pixels(parts: Array<[number, Rgb]>): Uint8ClampedArray {
  const out: number[] = [];
  for (const [n, [r, g, b]] of parts) for (let i = 0; i < n * 20; i++) out.push(r, g, b, 255);
  return new Uint8ClampedArray(out);
}
const rgb = (hex: string) => hexToRgb(hex) as Rgb;
const lch = (hex: string) => rgbToOklch(rgb(hex));

const WALLPAPERS: Record<string, Uint8ClampedArray> = {
  'red on black': pixels([[75, [12, 12, 15]], [22, [120, 22, 18]], [3, [215, 40, 40]]]),
  'blue sky': pixels([[70, [90, 150, 220]], [20, [235, 240, 250]], [10, [240, 170, 60]]]),
  'green forest': pixels([[60, [20, 50, 25]], [40, [70, 140, 60]]]),
  'black and white': pixels([[50, [10, 10, 10]], [50, [240, 240, 240]]]),
  black: pixels([[100, [0, 0, 0]]]),
  'neon yellow': pixels([[100, [250, 240, 20]]]),
  'deep blue': pixels([[100, [5, 5, 120]]]),
};

test('every wallpaper gives readable text and accents on near-black surfaces', () => {
  for (const [name, px] of Object.entries(WALLPAPERS)) {
    const p = paletteFromPixels(px)!;
    for (const v of Object.values(p)) assert.match(v, /^#[0-9a-f]{6}$/, name);
    for (const bg of [p.bgBase, p.sidebarBg, p.surfaceBg]) {
      assert.ok(lch(bg).l < 0.24 && lch(bg).c < 0.02, `${name}: ${bg} is a dark neutral`);
      assert.ok(contrast(rgb(p.textPrimary), rgb(bg)) >= 12, `${name}: text on ${bg}`);
      assert.ok(contrast(rgb(p.accent), rgb(bg)) >= 4.45, `${name}: accent on ${bg}`);
      assert.ok(contrast(rgb(p.accentSecondary), rgb(bg)) >= 4.45, `${name}: secondary on ${bg}`);
    }
  }
});

test('accents take the wallpaper hue; a red-on-black one gives a restrained crimson', () => {
  const red = lch(paletteFromPixels(WALLPAPERS['red on black'])!.accent);
  assert.ok(red.h > 10 && red.h < 40, `hue ${red.h}`);
  assert.ok(red.c <= 0.175, `chroma ${red.c}`);
  const blue = paletteFromPixels(WALLPAPERS['blue sky'])!;
  assert.ok(lch(blue.accent).h > 235 && lch(blue.accent).h < 270);
  assert.ok(lch(blue.accentSecondary).h > 55 && lch(blue.accentSecondary).h < 90, 'second hue is the orange');
  assert.ok(lch(paletteFromPixels(WALLPAPERS['black and white'])!.accent).c < 0.03, 'no invented colour');
  assert.equal(paletteFromPixels(new Uint8ClampedArray(0)), null);
});

test('the default preset keeps the sky and slate shades it had', () => {
  const t = deriveUiTokens(THEME_PRESETS['midnight-cockpit'].colors);
  const near = (name: string, want: Rgb) => {
    const got = t[name].split(' ').map(Number);
    got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= 14, `${name}: ${got} vs ${want}`));
  };
  assert.equal(t['--brand-400'], '56 189 248');
  near('--brand-300', [125, 211, 252]);
  near('--brand-200', [186, 230, 253]);
  near('--slate-400', [148, 163, 184]);
  near('--slate-200', [226, 232, 240]);
});

test('accent text shades stay readable, even for a very dark custom accent', () => {
  const themes = [...Object.values(THEME_PRESETS).map((p) => p.colors), { ...THEME_PRESETS['tokyo-neon'].colors, accent: '#3a0008' }];
  for (const c of themes) {
    const t = deriveUiTokens(c);
    for (const step of [100, 200, 300]) {
      const shade = t[`--brand-${step}`].split(' ').map(Number) as Rgb;
      assert.ok(contrast(shade, rgb(c.surfaceBg)) >= 4.5, `${c.accent} ${step}`);
    }
  }
});

test('oklch round trip', () => {
  for (const c of [[255, 0, 0], [18, 52, 86], [250, 250, 250]] as Rgb[]) {
    oklchToRgb(rgbToOklch(c)).forEach((v, i) => assert.ok(Math.abs(v - c[i]) <= 2, `${c}`));
  }
});

test('each theme mode resolves to its own colours and leaves the custom palette alone', () => {
  const custom = { ...THEME_PRESETS['sakura-dusk'].colors, accent: '#123456' };
  const wall = { ...THEME_PRESETS['tokyo-neon'].colors, accent: '#cc3344' };
  const s = { customTheme: custom, wallpaperTheme: { source: 'x', colors: wall } };
  assert.equal(resolveThemeColors({ ...s, themePreset: 'custom' }).accent, '#123456');
  assert.equal(resolveThemeColors({ ...s, themePreset: 'wallpaper' }).accent, '#cc3344');
  assert.equal(resolveThemeColors({ ...s, themePreset: 'amber-flightdeck' }).accent, '#f59e0b');
  assert.ok(resolveThemeColors({ themePreset: 'wallpaper', customTheme: DEFAULT_SETTINGS.customTheme }).accent);
});

test('protocol serves only the current wallpaper, with ranges and CORS', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wall-')), 'a.mp4');
  fs.writeFileSync(file, '0123456789');
  let current: string | null = file;
  const get = createWallpaperRequestHandler(() => current);
  const req = (range?: string) => new Request('http://current/file', range ? { headers: { range } } : undefined);
  const full = await get(req());
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('access-control-allow-origin'), '*');
  assert.equal(full.headers.get('cache-control'), 'no-store');
  assert.equal(await full.text(), '0123456789');
  const versioned = await get(new Request('http://current/file?v=file%3A%2F%2F%2Fa.mp4%3Ft%3D123'));
  assert.equal(versioned.status, 200);
  assert.equal(versioned.headers.get('cache-control'), 'private, max-age=3600');
  const part = await get(req('bytes=2-4'));
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(await part.text(), '234');
  assert.equal(await (await get(req('bytes=7-'))).text(), '789');
  assert.equal((await get(req('bytes=50-'))).status, 416);
  current = null;
  assert.equal((await get(req())).status, 404);
  current = path.join(path.dirname(file), 'secrets.txt');
  fs.writeFileSync(current, 'x');
  assert.equal((await get(req())).status, 404);
});
