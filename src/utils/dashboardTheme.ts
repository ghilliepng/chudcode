import type { CustomThemeColors } from '../../shared/types';

type Rgb = [number, number, number];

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

function luminance([r, g, b]: Rgb): number {
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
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
