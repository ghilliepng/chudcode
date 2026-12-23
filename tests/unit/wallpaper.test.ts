// Wallpaper file types: which files are accepted, and which URLs are shown as video.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isVideoWallpaperUrl, isWallpaperFile } from '../../shared/wallpaper';

test('images and MP4/WebM are accepted, anything else is not', () => {
  for (const f of ['C:\w\a.png', 'C:\w\a.JPG', 'C:\w\a.webp', 'C:\w\my loop.v2.MP4', '/w/a.webm']) {
    assert.equal(isWallpaperFile(f), true, f);
  }
  for (const f of ['C:\w\a.exe', 'C:\w\a.mp4.txt', 'C:\w\mp4', '', 'C:\w\a.mkv']) {
    assert.equal(isWallpaperFile(f), false, f);
  }
});

test('video URLs are recognised with the cache-busting query, images are not', () => {
  assert.equal(isVideoWallpaperUrl('file:///C:/w/loop.mp4?t=1700000000000'), true);
  assert.equal(isVideoWallpaperUrl('file:///C:/w/My%20Loop.WEBM'), true);
  assert.equal(isVideoWallpaperUrl('file:///C:/w/a.png?t=1'), false);
  assert.equal(isVideoWallpaperUrl('file:///C:/w/a.png?from=x.mp4'), false);
  assert.equal(isVideoWallpaperUrl('data:image/png;base64,AAAA.mp4'), false);
  assert.equal(isVideoWallpaperUrl(null), false);
});
