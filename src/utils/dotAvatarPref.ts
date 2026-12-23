import { useEffect, useSyncExternalStore } from 'react';
import { DOT_SHEET, countSheetFrames, type DotAvatarImage } from '../../shared/dotAvatar';

/**
 * How the Dot is drawn on this PC. Neutral unless the user picks something else in Settings; never derived
 * from the Dot's name, account or local-control consent.
 */
export type DotAvatarChoice = 'neutral' | 'cat' | 'custom';
export const DOT_AVATAR_KEY = 'chudcode.dotsAvatar';

/** A strip of equal frames side by side; 1 frame is a still image (or a GIF/WebP that animates itself). */
export interface CustomDotAvatar {
  src: string;
  frames: number;
}

interface Snapshot {
  choice: DotAvatarChoice;
  custom: CustomDotAvatar | null;
}

const listeners = new Set<() => void>();
let snapshot: Snapshot = { choice: 'neutral', custom: null };
let loadStarted = false;

function readChoice(): DotAvatarChoice {
  try {
    const saved = localStorage.getItem(DOT_AVATAR_KEY);
    return saved === 'cat' || saved === 'custom' ? saved : 'neutral';
  } catch {
    return 'neutral';
  }
}

export function readDotAvatar(): Snapshot {
  const choice = readChoice();
  if (choice !== snapshot.choice) snapshot = { ...snapshot, choice };
  return snapshot;
}

function save(choice: DotAvatarChoice, custom: CustomDotAvatar | null): void {
  try {
    if (choice === 'neutral') localStorage.removeItem(DOT_AVATAR_KEY);
    else localStorage.setItem(DOT_AVATAR_KEY, choice);
  } catch {
    // storage unavailable: stays neutral
  }
  snapshot = { choice: readChoice(), custom };
  for (const notify of listeners) notify();
}

async function decode(src: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}

const EMPTY_SHEET = 'empty first cell';

/** Decodes an image; a sprite sheet becomes a small strip of its idle frames. */
async function prepare(image: DotAvatarImage): Promise<CustomDotAvatar> {
  const img = await decode(image.dataUrl);
  if (!image.sheet) return { src: image.dataUrl, frames: 1 };
  const { cols, cellWidth, cellHeight } = DOT_SHEET;
  // Half size: 2x the widget's 48x52 avatar, sharp on high-DPI screens
  const w = cellWidth / 2;
  const h = cellHeight / 2;
  const canvas = document.createElement('canvas');
  canvas.width = w * cols;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('no canvas');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, cellWidth * cols, cellHeight, 0, 0, canvas.width, h);
  const cells = Array.from({ length: cols }, (_, i) => {
    const { data } = ctx.getImageData(i * w, 0, w, h);
    for (let p = 3; p < data.length; p += 4) if (data[p] > 8) return true;
    return false;
  });
  const frames = countSheetFrames(cells);
  if (frames === 0) throw new Error(EMPTY_SHEET);
  const row = ctx.getImageData(0, 0, w * frames, h);
  canvas.width = w * frames;
  ctx.putImageData(row, 0, 0);
  return { src: canvas.toDataURL('image/png'), frames };
}

/** Lets the user pick an image and uses it. Returns a message when it can't be used; the avatar then stays as it was. */
export async function chooseCustomDotAvatar(): Promise<string | null> {
  const picked = await window.commandDeck.dotsAvatarPick();
  if (picked.status === 'cancelled') return null;
  if (picked.status === 'invalid') return picked.error;
  let custom: CustomDotAvatar;
  try {
    custom = await prepare(picked.image);
  } catch (error) {
    return error instanceof Error && error.message === EMPTY_SHEET
      ? "That sprite sheet couldn't be used. Its top-left cell must have a picture in it."
      : "That image couldn't be opened. It may be damaged.";
  }
  if (!(await window.commandDeck.dotsAvatarCommit())) return "That image couldn't be saved.";
  loadStarted = true;
  save('custom', custom);
  return null;
}

export function pickCatDotAvatar(): void {
  void window.commandDeck.dotsAvatarReset().catch(() => {});
  save('cat', null);
}

/** Back to the neutral graphic; the stored copy of a custom image is deleted. */
export function resetDotAvatar(): void {
  void window.commandDeck.dotsAvatarReset().catch(() => {});
  save('neutral', null);
}

async function loadCustom(): Promise<void> {
  if (loadStarted) return;
  loadStarted = true;
  try {
    const image = await window.commandDeck.dotsAvatarLoad();
    if (!image) return;
    const custom = await prepare(image);
    if (readChoice() === 'custom' && !snapshot.custom) save('custom', custom);
  } catch {
    // missing or damaged: the neutral graphic stays
  }
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function useDotAvatar(): Snapshot {
  const current = useSyncExternalStore(subscribe, readDotAvatar, readDotAvatar);
  const missing = current.choice === 'custom' && !current.custom;
  useEffect(() => {
    if (missing) void loadCustom();
  }, [missing]);
  return current;
}
