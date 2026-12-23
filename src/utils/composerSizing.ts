/**
 * Pure auto-grow and overflow sizing for ChatComposer's textarea.
 *
 * The textarea lives inside an inset wrapper (12px top, 8px bottom, 8px right)
 * so its scrollbar never overlaps the rounded-2xl composer border/corner.
 * Keeping the textarea max height at 164px preserves the original ~184px
 * maximum input region height above the composer toolbar.
 */
export const COMPOSER_TEXTAREA_MAX_HEIGHT = 164;

/**
 * Subpixel rounding tolerance (in CSS px) between `rows={1}` natural height
 * and `scrollHeight` on fractional DPI / zoom levels. A real second line adds
 * a full line-height (~24px), so <= 2px is always single-line rounding noise.
 */
export const COMPOSER_SINGLE_LINE_TOLERANCE_PX = 2;

export interface ComposerTextareaSizing {
  /** CSS `height` value: `'auto'` for empty/single-line, or `'<N>px'` when expanded. */
  heightCss: string;
  /** Numeric pixel height tracked between updates. */
  heightPx: number;
  /** CSS `overflow-y` value: `'auto'` only when content exceeds maxHeight. */
  overflowY: 'hidden' | 'auto';
  /** True when content exceeds maxHeight and vertical scrolling is enabled. */
  overflowing: boolean;
}

export function computeComposerTextareaSizing(
  scrollHeight: number,
  singleLineHeight: number,
  maxHeight: number = COMPOSER_TEXTAREA_MAX_HEIGHT
): ComposerTextareaSizing {
  const baseHeight = Math.max(1, Math.round(singleLineHeight));
  const cappedMax = Math.max(baseHeight, Math.round(maxHeight));
  const measured = Number.isFinite(scrollHeight) ? scrollHeight : baseHeight;

  if (measured <= baseHeight + COMPOSER_SINGLE_LINE_TOLERANCE_PX) {
    return {
      heightCss: 'auto',
      heightPx: baseHeight,
      overflowY: 'hidden',
      overflowing: false,
    };
  }

  if (measured > cappedMax) {
    return {
      heightCss: `${cappedMax}px`,
      heightPx: cappedMax,
      overflowY: 'auto',
      overflowing: true,
    };
  }

  const heightPx = Math.round(measured);
  return {
    heightCss: `${heightPx}px`,
    heightPx,
    overflowY: 'hidden',
    overflowing: false,
  };
}
