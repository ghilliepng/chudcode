import type { CustomThemeColors } from '../../shared/types';
import { hexToRgb } from './dashboardTheme';
import { lightenToContrast, oklchToRgb, rgbToOklch, type Oklch, type Rgb } from './oklch';

/**
 * Accent shades (`brand-100` to `brand-500` in Tailwind). 400 is the accent itself. `lift` moves the others
 * toward white (or darker, when negative) and `chroma` scales vividness; the numbers reproduce Tailwind's sky
 * scale when the accent is brand-400. `min` is the contrast each must reach on cards: 300 and lighter are text.
 */
const BRAND_STEPS = [
  { step: 100, lift: 0.807, chroma: 0.16, min: 4.5 },
  { step: 200, lift: 0.61, chroma: 0.36, min: 4.5 },
  { step: 300, lift: 0.32, chroma: 0.7, min: 4.5 },
  { step: 400, lift: 0, chroma: 1, min: 3 },
  { step: 500, lift: -0.08, chroma: 1.05, min: 0 },
];

/** Tailwind's slate scale: the app's greys. Kept at these lightnesses, tinted like the theme's text colour. */
export const SLATE: Record<number, Rgb> = {
  50: [248, 250, 252],
  100: [241, 245, 249],
  200: [226, 232, 240],
  300: [203, 213, 225],
  400: [148, 163, 184],
  500: [100, 116, 139],
  600: [71, 85, 105],
  700: [51, 65, 85],
  800: [30, 41, 59],
  900: [15, 23, 42],
  950: [2, 6, 23],
};
/** Tint of the default preset's text, which goes with slate as it is. */
const SLATE_TEXT_CHROMA = 0.011;

const triplet = (rgb: Rgb) => rgb.join(' ');

/** `--brand-*`, `--slate-*` and `--rm-sidebar` RGB triplets for the active theme. Empty if a colour can't be parsed. */
export function deriveUiTokens(colors: CustomThemeColors): Record<string, string> {
  const accentRgb = hexToRgb(colors.accent);
  const surface = hexToRgb(colors.surfaceBg);
  const sidebar = hexToRgb(colors.sidebarBg);
  const textRgb = hexToRgb(colors.textPrimary);
  if (!accentRgb || !surface || !sidebar || !textRgb) return {};
  const out: Record<string, string> = { '--rm-sidebar': triplet(sidebar) };

  const accent = rgbToOklch(accentRgb);
  for (const { step, lift, chroma, min } of BRAND_STEPS) {
    const shade: Oklch = {
      l: lift >= 0 ? accent.l + (1 - accent.l) * lift : accent.l * (1 + lift),
      c: accent.c * chroma,
      h: accent.h,
    };
    out[`--brand-${step}`] = triplet(oklchToRgb(lightenToContrast(shade, surface, min)));
  }

  const text = rgbToOklch(textRgb);
  const strength = Math.min(1, text.c / SLATE_TEXT_CHROMA);
  for (const [step, rgb] of Object.entries(SLATE)) {
    const grey = rgbToOklch(rgb);
    out[`--slate-${step}`] = triplet(oklchToRgb({ l: grey.l, c: grey.c * strength, h: text.h }));
  }
  return out;
}
