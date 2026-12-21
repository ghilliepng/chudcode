// AUDIT-PLAN item 26: an inline image is only dropped when its path is an immutable attachment-store
// file; an image that points at a project file keeps its bytes (moved into the content-addressed store).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { externalizeMessageImages } from '../../electron/imageStorage';
import { tempDir } from '../helpers/tmp';
import type { ChatMessage } from '../../shared/types';

// 1x1 PNGs, red and blue
const RED = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const BLUE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==';

test('an image pointing at a project file keeps its own bytes when that file changes later', () => {
  const dataDir = tempDir('img-data');
  const project = tempDir('img-proj');
  const shot = path.join(project, 'screenshot.png');
  fs.writeFileSync(shot, Buffer.from(RED.split(',')[1], 'base64'));
  const msgs: ChatMessage[] = [{ id: 'm', role: 'assistant', content: '', timestamp: 1, images: [{ path: shot, dataUrl: RED }] }];

  assert.equal(externalizeMessageImages(dataDir, msgs), true);
  const img = msgs[0].images![0];
  assert.equal(img.dataUrl, undefined, 'no inline base64 left');
  assert.ok(img.path && img.path.startsWith(path.join(dataDir, 'attachments')), `moved to the store: ${img.path}`);

  // The project file is overwritten by a later run: the old message still shows the red pixel.
  fs.writeFileSync(shot, Buffer.from(BLUE, 'base64'));
  assert.equal(fs.readFileSync(img.path!).toString('base64'), RED.split(',')[1]);
});

test('an image already in the attachment store just drops its inline copy', () => {
  const dataDir = tempDir('img-data2');
  const first: ChatMessage[] = [{ id: 'a', role: 'user', content: '', timestamp: 1, images: [{ dataUrl: RED }] }];
  externalizeMessageImages(dataDir, first);
  const stored = first[0].images![0].path!;
  const again: ChatMessage[] = [{ id: 'b', role: 'user', content: '', timestamp: 2, images: [{ path: stored, dataUrl: RED }] }];
  assert.equal(externalizeMessageImages(dataDir, again), true);
  assert.deepEqual(again[0].images![0], { path: stored });
});
