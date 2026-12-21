import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error plain ESM helper script
import { RETAINED_ASSET_MAX_AGE_MS, syncDistPreservingRecentAssets } from '../../scripts/syncDistAssets.mjs';

test('syncDistPreservingRecentAssets keeps recent prior chunks and prunes expired or non-asset files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chud-sync-dist-'));
  try {
    const src = path.join(tmp, 'src');
    const dest = path.join(tmp, 'dest');
    fs.mkdirSync(path.join(src, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(dest, 'assets'), { recursive: true });

    const now = Date.now();
    // Existing app dist has old index.html, a removed root file, a recent chunk, and an expired chunk
    fs.writeFileSync(path.join(dest, 'index.html'), 'old-index');
    fs.writeFileSync(path.join(dest, 'obsolete.txt'), 'remove-me');
    const recentChunk = path.join(dest, 'assets', 'DockPanel-OLD123.js');
    const expiredChunk = path.join(dest, 'assets', 'DockPanel-ANCIENT.js');
    fs.writeFileSync(recentChunk, 'old-dock');
    fs.writeFileSync(expiredChunk, 'ancient-dock');
    const recentSec = (now - 10 * 60 * 1000) / 1000;
    const expiredSec = (now - RETAINED_ASSET_MAX_AGE_MS - 60_000) / 1000;
    fs.utimesSync(recentChunk, recentSec, recentSec);
    fs.utimesSync(expiredChunk, expiredSec, expiredSec);

    // New build produces updated index.html and new hashed chunk
    fs.writeFileSync(path.join(src, 'index.html'), 'new-index');
    fs.writeFileSync(path.join(src, 'assets', 'DockPanel-NEW456.js'), 'new-dock');

    syncDistPreservingRecentAssets(src, dest, now);

    assert.equal(fs.readFileSync(path.join(dest, 'index.html'), 'utf8'), 'new-index');
    assert.equal(fs.existsSync(path.join(dest, 'obsolete.txt')), false);
    assert.equal(fs.existsSync(path.join(dest, 'assets', 'DockPanel-NEW456.js')), true);
    assert.equal(fs.existsSync(recentChunk), true, 'recent prior chunk should stay so running windows do not reload');
    assert.equal(fs.existsSync(expiredChunk), false, 'expired prior chunk should be pruned');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
