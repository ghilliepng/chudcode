/** Limits and sprite-sheet layout of a custom Dot avatar (Settings > Themes & Backgrounds). Documented in README.md. */
export const DOT_AVATAR_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
export const DOT_AVATAR_MAX_BYTES = 8 * 1024 * 1024;
export const DOT_AVATAR_MIN_SIDE = 16;
export const DOT_AVATAR_MAX_SIDE = 4096;

/** An image of exactly this size is a sprite sheet; its first row is the idle animation. */
export const DOT_SHEET = { width: 1536, height: 2288, cols: 8, rows: 11, cellWidth: 192, cellHeight: 208 };
export const DOT_FRAME_MS = 185;

export interface DotAvatarImage {
  dataUrl: string;
  /** True when the image has the sprite-sheet size. */
  sheet: boolean;
}

export type DotAvatarPickResult =
  | { status: 'picked'; image: DotAvatarImage }
  | { status: 'cancelled' }
  | { status: 'invalid'; error: string };

/** Number of idle frames: the first row's cells up to the first fully transparent one. */
export function countSheetFrames(cellHasPixels: boolean[]): number {
  const empty = cellHasPixels.indexOf(false);
  return empty === -1 ? cellHasPixels.length : empty;
}
