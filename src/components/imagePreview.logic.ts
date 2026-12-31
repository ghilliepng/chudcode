export interface ImageDimensions {
  width: number;
  height: number;
}

export type LightboxEscapeAction = 'ignore' | 'close-menu' | 'close-lightbox';

/**
 * Room for the image inside the viewer, as T3 Code's media dialog budgets it (pingdotgg/t3code,
 * MIT, `ZoomableImage.tsx`). `viewer` is the window less the native caption strip.
 */
export function mediaLimits(viewer: ImageDimensions, footerReserve = 0): ImageDimensions {
  return {
    width: Math.max(1, viewer.width * 0.92 - (viewer.width >= 640 ? 96 : 0)),
    height: Math.max(1, Math.min(viewer.height * 0.86, viewer.height - 160 - footerReserve)),
  };
}

/** Scale that fits the image into the room. Small images stay their size; vectors may grow. */
export function fitMediaScale(natural: ImageDimensions, limits: ImageDimensions, src = ''): number {
  return Math.min(
    /^data:image\/svg\+xml|\.svg($|\?|#)/i.test(src) ? Infinity : 1,
    limits.width / (natural.width || 1),
    limits.height / (natural.height || 1)
  );
}

/**
 * Resolves a clean human-readable filename for the preview header from the optional caption
 * or local file path.
 */
export function resolveLightboxDisplayName(caption?: string, filePath?: string): string {
  const trimmedCaption = typeof caption === 'string' ? caption.trim() : '';
  const trimmedPath = typeof filePath === 'string' ? filePath.trim() : '';
  // Chat pictures without a caption pass their path as one: show the file name instead
  if (trimmedCaption && trimmedCaption !== trimmedPath) return trimmedCaption;

  if (trimmedPath) {
    const cleaned = trimmedPath.replace(/[\\/]+$/, '');
    const cut = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
    const base = cut >= 0 ? cleaned.slice(cut + 1) : cleaned;
    if (base) return base;
  }

  return 'Image preview';
}

/**
 * Decides what pressing Escape should do while a media preview dialog is open:
 * - Already handled by a higher-priority dialog or key-repeat held from a nested popup -> ignore
 * - Image right-click context menu is open -> close ONLY the menu first
 * - Otherwise -> close ONLY this media preview dialog
 */
export function decideLightboxEscapeAction(opts: {
  defaultPrevented: boolean;
  contextMenuOpen: boolean;
  repeat?: boolean;
}): LightboxEscapeAction {
  if (opts.defaultPrevented || opts.repeat) return 'ignore';
  if (opts.contextMenuOpen) return 'close-menu';
  return 'close-lightbox';
}
