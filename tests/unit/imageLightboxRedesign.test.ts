import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  decideLightboxEscapeAction,
  fitMediaScale,
  mediaLimits,
  resolveLightboxDisplayName,
} from '../../src/components/imagePreview.logic';
import { galleryIndexOf, samePicturePath } from '../../src/components/imageGallery';

const ROOT = path.resolve(__dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');

test('resolveLightboxDisplayName prioritizes caption, falls back to filePath basename, then generic label', () => {
  assert.equal(resolveLightboxDisplayName('basin_close.png', 'C:\\renders\\other.png'), 'basin_close.png');
  assert.equal(resolveLightboxDisplayName('  hero_shot.webp  '), 'hero_shot.webp');
  assert.equal(
    resolveLightboxDisplayName('', 'C:\\Users\\Developer\\Projects\\DemoProject\\renders\\basin_close.png'),
    'basin_close.png'
  );
  // A chat picture without a caption passes its path as one
  assert.equal(resolveLightboxDisplayName('C:\\renders\\tap.png', 'C:\\renders\\tap.png'), 'tap.png');
  assert.equal(resolveLightboxDisplayName(undefined, '/mnt/renders/bathroom/mirror.jpg'), 'mirror.jpg');
  assert.equal(resolveLightboxDisplayName(undefined, 'C:\\renders\\folder\\'), 'folder');
  assert.equal(resolveLightboxDisplayName('', ''), 'Image preview');
  assert.equal(resolveLightboxDisplayName(undefined, undefined), 'Image preview');
});

test('decideLightboxEscapeAction closes open context menu first, ignores held repeat, then closes only preview', () => {
  assert.equal(decideLightboxEscapeAction({ defaultPrevented: true, contextMenuOpen: false }), 'ignore');
  assert.equal(
    decideLightboxEscapeAction({ defaultPrevented: false, contextMenuOpen: false, repeat: true }),
    'ignore'
  );
  assert.equal(decideLightboxEscapeAction({ defaultPrevented: false, contextMenuOpen: true }), 'close-menu');
  assert.equal(decideLightboxEscapeAction({ defaultPrevented: false, contextMenuOpen: false }), 'close-lightbox');
});

test('images are sized with T3 Code media limits and the header stays clear of the caption buttons', () => {
  // Example maximized 2560x1392 window, less the 52px caption strip
  const viewer = { width: 2560, height: 1392 - 52 };
  const limits = mediaLimits(viewer);
  assert.equal(limits.width, 2560 * 0.92 - 96);
  assert.equal(limits.height, Math.min(1340 * 0.86, 1340 - 160));

  const scale = fitMediaScale({ width: 3840, height: 2160 }, limits);
  assert.ok(3840 * scale <= limits.width + 1e-6 && 2160 * scale <= limits.height + 1e-6);
  // Small pictures are not blown up; vectors may be
  assert.equal(fitMediaScale({ width: 48, height: 32 }, limits), 1);
  assert.ok(fitMediaScale({ width: 48, height: 32 }, limits, 'data:image/svg+xml;base64,AAAA') > 1);

  // Below 640px there are no side arrows to make room for
  assert.equal(mediaLimits({ width: 600, height: 700 }).width, 600 * 0.92);

  const main = read('electron/main.ts');
  const overlay = Number(/const TITLEBAR_OVERLAY_HEIGHT\s*=\s*(\d+)/.exec(main)?.[1]);
  const css = read('src/index.css');
  assert.ok(overlay > 0);
  // The dialog starts 1.5rem below the measured caption strip
  assert.match(css, /padding: min\(calc\(var\(--t3-titlebar, 0px\) \+ 1\.5rem\), 50dvh\) 1rem 1\.5rem;/);
});

test('gallery arrows find the opened picture by file path, then by source', () => {
  assert.ok(samePicturePath('C:\\renders\\a.png', 'c:/renders/a.png'));
  assert.ok(samePicturePath('renders/a.png', 'C:\\project\\renders\\a.png'));
  assert.ok(!samePicturePath('C:\\renders\\aa.png', 'a.png'));
  assert.ok(!samePicturePath(undefined, 'a.png'));

  const items = [
    { src: 'file:///C:/t/1.png', filePath: 'C:\\renders\\one.png' },
    { src: 'data:image/png;base64,TWO' },
    { src: 'file:///C:/t/3.png', filePath: 'C:\\renders\\three.png' },
  ];
  assert.equal(galleryIndexOf(items, { src: 'data:other', filePath: 'C:/renders/three.png' }), 2);
  assert.equal(galleryIndexOf(items, { src: 'data:image/png;base64,TWO' }), 1);
  assert.equal(galleryIndexOf(items, { src: 'data:image/png;base64,NONE' }), -1);
});

test('preview and slider share T3 Code dialog, backdrop, header and buttons', () => {
  const dialog = read('src/components/MediaPreviewDialog.tsx');
  const lightbox = read('src/components/ImageLightboxModal.tsx');
  const compare = read('src/components/ImageCompareModal.tsx');
  const css = read('src/index.css');

  // T3's translucent black backdrop without blur, over the whole window
  const backdrop = /\.t3-media-backdrop\s*\{[^}]*\}/.exec(css)?.[0] ?? '';
  assert.match(backdrop, /#000\) 75%, transparent\);/);
  assert.doesNotMatch(backdrop, /backdrop-filter/);
  assert.match(css, /\.t3-media-root\s*\{[^}]*position: fixed;\s*inset: 0;/);

  for (const source of [lightbox, compare]) {
    assert.match(source, /<MediaPreviewDialog\b/);
    assert.match(source, /className="t3-media-header"/);
    assert.match(source, /data-lightbox-close="true"/);
    assert.match(source, /data-media-initial-focus="true"/);
  }
  assert.match(dialog, /role="dialog"/);

  // T3's header order: add to chat, draw on the image, close; arrows either side of the picture
  const order = ['Previous media', 'data-lightbox-action="attach"', 'data-lightbox-action="annotate"',
    'data-lightbox-action="compare"', 'data-lightbox-close', 'Next media'].map((needle) => lightbox.indexOf(needle));
  assert.ok(order.every((at, i) => at > (i ? order[i - 1] : -1)), `header order: ${order.join(', ')}`);

  assert.match(compare, /data-compare-stage="true"/);
  assert.match(compare, /role="slider"/);
  assert.match(compare, /clipPath:\s*`inset\(0 \$\{100 - splitPct\}% 0 0\)`/);
});

test('Escape isolation prevents preview dismissal from leaking to underlying workspace listeners', () => {
  const dialog = read('src/components/MediaPreviewDialog.tsx');
  assert.match(dialog, /window\.addEventListener\('keydown',\s*handle,\s*true\)/);
  assert.match(dialog, /e\.stopImmediatePropagation\(\)/);
  assert.match(read('src/components/ImageContextMenu.tsx'), /e\.stopImmediatePropagation\(\)/);
  assert.match(read('src/components/DictationButton.tsx'), /\[data-media-preview-dialog="true"/);
});

test('drawing happens inside the same dialog, which a stray click or Escape cannot throw away', () => {
  const lightbox = read('src/components/ImageLightboxModal.tsx');
  const standalone = read('src/components/ImageAnnotateModal.tsx');
  const annotator = read('src/components/ImageAnnotator.tsx');
  assert.match(lightbox, /<ImageAnnotator\b/);
  assert.match(lightbox, /onClose=\{drawing \? stopDrawing : onClose\}/);
  assert.match(lightbox, /closeOnEmptyArea=\{!drawing\}/);
  assert.match(standalone, /<MediaPreviewDialog\b/);
  assert.match(standalone, /closeOnEmptyArea=\{false\}/);
  // The old full-screen editor is gone
  assert.doesNotMatch(annotator, /bg-black\/90|fixed inset-x-0/);
  for (const tool of ['Arrow', 'Circle', 'Box', 'Freehand', 'Label', 'Thin', 'Med', 'Thick', 'Attach to Chat']) {
    assert.ok(annotator.includes(tool), `${tool} missing from the draw toolbar`);
  }
  assert.match(annotator, /data-escape-local="true"/);
  assert.match(read('src/components/MediaPreviewDialog.tsx'), /closest\('\[data-escape-local\]'\)/);
});

test('the ported viewer credits pingdotgg/t3code', () => {
  const notices = read('THIRD_PARTY_NOTICES.md');
  for (const file of ['MediaPreviewDialog', 'ImageLightboxModal', 'ImageCompareModal', 'ExpandedZoomableImage',
    'ImageContextMenu', 'imageGallery', 'ImageAnnotator']) {
    assert.ok(notices.includes(file), `${file} missing from THIRD_PARTY_NOTICES.md`);
  }
  assert.match(notices, /https:\/\/github\.com\/pingdotgg\/t3code/);
});
