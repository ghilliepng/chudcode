import type { CustomThemeColors } from '../../shared/types';
import { contrast, type Rgb } from './oklch';

export function hexToRgb(hex: string): Rgb | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.replace(/./g, (c) => c + c);
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Mix `from` toward `to` by `t` (0..1). */
export function mixRgb(from: Rgb, to: Rgb, t: number): Rgb {
  return [0, 1, 2].map((i) => Math.round(from[i] + (to[i] - from[i]) * t)) as Rgb;
}

const triplet = ([r, g, b]: Rgb) => `${r} ${g} ${b}`;

/**
 * Derives the Home dashboard's `--rm-*` RGB triplets from the active theme colours.
 * destructive / success / warning are fixed status colours and stay in index.css.
 * `info` marks live/in-progress items, so it follows the accent.
 * Returns an empty object when a colour can't be parsed (the CSS fallbacks then apply).
 */
export function deriveDashboardTokens(colors: CustomThemeColors): Record<string, string> {
  const bg = hexToRgb(colors.bgBase);
  const surface = hexToRgb(colors.surfaceBg);
  const text = hexToRgb(colors.textPrimary);
  const accent = hexToRgb(colors.accent);
  if (!bg || !surface || !text || !accent) return {};
  const white: Rgb = [255, 255, 255];
  const onAccent = contrast(bg, accent) >= contrast(white, accent) ? bg : white;
  return {
    '--rm-background': triplet(bg),
    '--rm-foreground': triplet(text),
    '--rm-card': triplet(surface),
    '--rm-popover': triplet(surface),
    '--rm-primary': triplet(accent),
    '--rm-ring': triplet(accent),
    '--rm-info': triplet(accent),
    '--rm-primary-foreground': triplet(onAccent),
    '--rm-muted': triplet(mixRgb(surface, text, 0.08)),
    '--rm-border': triplet(mixRgb(surface, text, 0.16)),
    '--rm-input': triplet(mixRgb(surface, text, 0.2)),
    '--rm-muted-foreground': triplet(mixRgb(text, bg, 0.4)),
  };
}
