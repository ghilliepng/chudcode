import fs from 'node:fs';
import path from 'node:path';

export const RETAINED_ASSET_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const RETAINED_ASSET_MAX_COUNT = 60;

/**
 * Syncs `srcDist` into `destDist` while retaining recently built hashed files in `destDist/assets/`.
 * Keeping prior hashed chunks prevents already-open Chud Code windows from failing dynamic imports
 * (and reloading) when a background rebuild happens before the user relaunches.
 */
export function syncDistPreservingRecentAssets(srcDist, destDist, nowMs = Date.now()) {
  fs.mkdirSync(destDist, { recursive: true });
  for (const entry of fs.readdirSync(destDist)) {
    if (entry === 'assets') continue;
    fs.rmSync(path.join(destDist, entry), { recursive: true, force: true });
  }
  fs.cpSync(srcDist, destDist, { recursive: true, force: true });

  const srcAssets = path.join(srcDist, 'assets');
  const destAssets = path.join(destDist, 'assets');
  if (!fs.existsSync(destAssets)) return;

  const currentNames = new Set(fs.existsSync(srcAssets) ? fs.readdirSync(srcAssets) : []);
  const stale = [];
  for (const entry of fs.readdirSync(destAssets, { withFileTypes: true })) {
    if (currentNames.has(entry.name)) continue;
    const full = path.join(destAssets, entry.name);
    if (!entry.isFile()) {
      fs.rmSync(full, { recursive: true, force: true });
      continue;
    }
    try {
      stale.push({ full, mtimeMs: fs.statSync(full).mtimeMs });
    } catch {
      // ignore
    }
  }
  stale.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const cutoff = nowMs - RETAINED_ASSET_MAX_AGE_MS;
  stale.forEach((item, idx) => {
    if (idx >= RETAINED_ASSET_MAX_COUNT || item.mtimeMs < cutoff) {
      fs.rmSync(item.full, { force: true });
    }
  });
}
