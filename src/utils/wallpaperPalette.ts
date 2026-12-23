import type { CustomThemeColors } from '../../shared/types';
import { lightenToContrast, oklchToRgb, rgbToHex, rgbToOklch, type Oklch } from './oklch';

const HUE_BINS = 36;
const BIN_DEG = 360 / HUE_BINS;
/** Below this chroma, or this dark, a pixel counts as neutral: its hue is mostly noise. */
const MIN_CHROMA = 0.035;
const MIN_LIGHTNESS = 0.14;
/** A wallpaper needs at least this share of coloured pixels to get a coloured accent. */
const MIN_COLOURED_SHARE = 0.004;

/** Lightness at which each hue makes a clear but not glaring accent on a dark surface. */
const ACCENT_LIGHTNESS: Array<[hue: number, lightness: number]> = [
  [0, 0.63], [25, 0.62], [55, 0.71], [90, 0.79], [145, 0.74], [200, 0.76], [250, 0.69], [290, 0.67], [330, 0.67], [360, 0.63],
];

function accentLightness(hue: number): number {
  const i = ACCENT_LIGHTNESS.findIndex(([h]) => h >= hue);
  if (i <= 0) return ACCENT_LIGHTNESS[0][1];
  const [h0, l0] = ACCENT_LIGHTNESS[i - 1];
  const [h1, l1] = ACCENT_LIGHTNESS[i];
  return l0 + ((l1 - l0) * (hue - h0)) / (h1 - h0);
}

const hueDistance = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

/** Dark reds turn coral when lightened at the same hue, so they lean toward crimson (hue 20) instead. */
function accentHue(hue: number): number {
  return hue - 9 * Math.max(0, 1 - Math.abs(hue - 29) / 13);
}

interface Sample extends Oklch {
  weight: number;
}

/** Average hue and typical vividness of the coloured pixels near `hue`. */
function describeHue(samples: Sample[], hue: number): { h: number; c: number } {
  const near = samples.filter((s) => hueDistance(s.h, hue) <= 20).sort((a, b) => a.c - b.c);
  let x = 0;
  let y = 0;
  let total = 0;
  for (const s of near) {
    x += Math.cos((s.h * Math.PI) / 180) * s.weight;
    y += Math.sin((s.h * Math.PI) / 180) * s.weight;
    total += s.weight;
  }
  let seen = 0;
  let c = 0;
  for (const s of near) {
    seen += s.weight;
    c = s.c;
    if (seen >= total * 0.75) break;
  }
  return { h: ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360, c };
}

/**
 * Builds the six theme colours from RGBA pixels (one downscaled image, or several video frames in a row).
 * Accents take the wallpaper's strongest hues; surfaces are near-black with a slight tint of its overall
 * colour. Accents reach at least 4.5:1 against the card surface. Returns null when there are no pixels.
 */
export function paletteFromPixels(rgba: Uint8ClampedArray | Uint8Array): CustomThemeColors | null {
  const samples: Sample[] = [];
  const bins = new Array<number>(HUE_BINS).fill(0);
  let pixels = 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    if (rgba[i + 3] < 128) continue;
    pixels++;
    const { l, c, h } = rgbToOklch([rgba[i], rgba[i + 1], rgba[i + 2]]);
    sumA += c * Math.cos((h * Math.PI) / 180);
    sumB += c * Math.sin((h * Math.PI) / 180);
    if (c < MIN_CHROMA || l < MIN_LIGHTNESS || l > 0.97) continue;
    // Vivid pixels count for more than faintly tinted ones, so a small red figure beats a dull sky.
    const weight = c * c;
    samples.push({ l, c, h, weight });
    bins[Math.floor(h / BIN_DEG) % HUE_BINS] += weight;
  }
  if (pixels === 0) return null;

  const score = bins.map((v, i) => v + 0.5 * (bins[(i + 1) % HUE_BINS] + bins[(i + HUE_BINS - 1) % HUE_BINS]));
  const binHue = (i: number) => (i + 0.5) * BIN_DEG;
  const strongest = (indexes: number[]) => indexes.reduce((best, i) => (score[i] > score[best] ? i : best), indexes[0]);
  const all = score.map((_, i) => i);

  const meanHue = ((Math.atan2(sumB, sumA) * 180) / Math.PI + 360) % 360;
  const meanChroma = Math.hypot(sumA, sumB) / pixels;
  const coloured = samples.length / pixels >= MIN_COLOURED_SHARE;

  let accent: Oklch;
  let secondary: Oklch;
  if (coloured) {
    const first = strongest(all);
    const a = describeHue(samples, binHue(first));
    accent = { l: accentLightness(a.h), c: Math.min(0.175, Math.max(0.1, a.c)), h: accentHue(a.h) };
    const others = all.filter((i) => hueDistance(binHue(i), a.h) >= 45);
    const second = strongest(others);
    if (score[second] >= score[first] * 0.06) {
      const b = describeHue(samples, binHue(second));
      secondary = { l: accentLightness(b.h), c: Math.min(0.15, Math.max(0.07, b.c)), h: b.h };
    } else {
      // One-colour wallpaper: a softer neighbour of the accent.
      const h = (a.h + 35) % 360;
      secondary = { l: accentLightness(h), c: accent.c * 0.65, h };
    }
  } else {
    accent = { l: 0.8, c: Math.min(0.03, meanChroma), h: meanHue };
    secondary = { l: 0.68, c: Math.min(0.03, meanChroma), h: meanHue };
  }

  const tintHue = meanChroma > 0.006 ? meanHue : accent.h;
  const tint = coloured || meanChroma > 0.006 ? Math.min(0.014, Math.max(0.004, meanChroma * 0.25)) : 0;
  const surface = oklchToRgb({ l: 0.215, c: tint, h: tintHue });
  const hex = (c: Oklch) => rgbToHex(oklchToRgb(c));
  return {
    accent: hex(lightenToContrast(accent, surface, 4.5)),
    accentSecondary: hex(lightenToContrast(secondary, surface, 4.5)),
    bgBase: hex({ l: 0.15, c: tint * 0.8, h: tintHue }),
    sidebarBg: hex({ l: 0.18, c: tint * 0.9, h: tintHue }),
    surfaceBg: rgbToHex(surface),
    textPrimary: hex({ l: 0.945, c: Math.min(0.01, tint), h: tintHue }),
  };
}
