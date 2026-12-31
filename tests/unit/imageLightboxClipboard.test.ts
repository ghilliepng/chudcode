import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveLocalImagePath, isDataImageUrl } from '../../shared/imagePath';
import {
  copyImageToClipboard,
  copyTextToClipboard,
  type ClipboardApi,
  type NativeImageApi,
  type NativeImageLike,
} from '../../electron/imageClipboard';

// Minimal valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf00000201010018dd8d0b0000000049454e44ae426082',
  'hex'
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;

function makeFakeNativeImage(): NativeImageApi {
  const mk = (empty: boolean, tag: string): NativeImageLike & { tag: string } => ({
    isEmpty: () => empty,
    tag,
  });
  return {
    createFromDataURL(url: string) {
      return mk(!url.startsWith('data:image/png;base64,'), `data:${url.slice(0, 32)}`);
    },
    createFromBuffer(buf: Buffer) {
      const isPng = buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      return mk(!isPng, `buf:${buf.length}`);
    },
    createFromPath(p: string) {
      return mk(!p.toLowerCase().endsWith('.png'), `path:${p}`);
    },
  };
}

function makeFakeClipboard() {
  const images: NativeImageLike[] = [];
  const texts: string[] = [];
  const api: ClipboardApi = {
    writeImage(img) {
      images.push(img);
    },
    writeText(t) {
      texts.push(t);
    },
  };
  return { api, images, texts };
}

test('resolveLocalImagePath handles spaces, %, #, ? in plain Windows paths and file:// URLs', () => {
  assert.equal(
    resolveLocalImagePath('C:\\Users\\Developer\\My Screenshots\\100% #1 (test).png'),
    'C:\\Users\\Developer\\My Screenshots\\100% #1 (test).png'
  );
  assert.equal(
    resolveLocalImagePath('C:/Users/Developer/My Screenshots/shot 1.png'),
    'C:\\Users\\Developer\\My Screenshots\\shot 1.png'
  );
  assert.equal(
    resolveLocalImagePath('file:///C:/Users/Developer/My%20Screenshots/100%25%20%231.png'),
    'C:\\Users\\Developer\\My Screenshots\\100% #1.png'
  );
  assert.equal(
    resolveLocalImagePath('file://localhost/D:/Images/shot%202.png?v=1#top'),
    'D:\\Images\\shot 2.png'
  );
});

test('resolveLocalImagePath rejects UNC paths, remote file URLs, data/http URLs, and relative paths', () => {
  assert.equal(resolveLocalImagePath('\\\\server\\share\\shot.png'), null);
  assert.equal(resolveLocalImagePath('//server/share/shot.png'), null);
  assert.equal(resolveLocalImagePath('file://server/share/shot.png'), null);
  assert.equal(resolveLocalImagePath('file:///%5C%5Cserver%5Cshare%5Cshot.png'), null);
  assert.equal(resolveLocalImagePath(TINY_PNG_DATA_URL), null);
  assert.equal(resolveLocalImagePath('https://example.com/a.png'), null);
  assert.equal(resolveLocalImagePath('blob:file:///1234'), null);
  assert.equal(resolveLocalImagePath('relative/shot.png'), null);
  assert.equal(resolveLocalImagePath(''), null);
  assert.equal(isDataImageUrl(TINY_PNG_DATA_URL), true);
  assert.equal(isDataImageUrl('https://example.com/a.png'), false);
});

test('copyImageToClipboard writes PNG data URLs via Electron clipboard', async () => {
  const cb = makeFakeClipboard();
  const ok = await copyImageToClipboard(TINY_PNG_DATA_URL, {
    nativeImage: makeFakeNativeImage(),
    clipboard: cb.api,
    canUserOpenPath: () => false,
  });
  assert.equal(ok, true);
  assert.equal(cb.images.length, 1);
});

test('copyImageToClipboard reads local files with spaces and % via plain path and file:// URL', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chud img 100% '));
  const imgFile = path.join(tmpDir, 'shot #1 (final) 50%.png');
  fs.writeFileSync(imgFile, TINY_PNG);
  try {
    const cb1 = makeFakeClipboard();
    const okPlain = await copyImageToClipboard(imgFile, {
      nativeImage: makeFakeNativeImage(),
      clipboard: cb1.api,
      canUserOpenPath: () => true,
    });
    assert.equal(okPlain, true);
    assert.equal(cb1.images.length, 1);

    const fileUrl = `file:///${imgFile.replace(/\\/g, '/').replace(/%/g, '%25').replace(/#/g, '%23').replace(/ /g, '%20')}`;
    const cb2 = makeFakeClipboard();
    const okUrl = await copyImageToClipboard(fileUrl, {
      nativeImage: makeFakeNativeImage(),
      clipboard: cb2.api,
      canUserOpenPath: () => true,
    });
    assert.equal(okUrl, true);
    assert.equal(cb2.images.length, 1);

    // Unauthorized path must be blocked
    const cbDenied = makeFakeClipboard();
    const okDenied = await copyImageToClipboard(imgFile, {
      nativeImage: makeFakeNativeImage(),
      clipboard: cbDenied.api,
      canUserOpenPath: () => false,
    });
    assert.equal(okDenied, false);
    assert.equal(cbDenied.images.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('copyImageToClipboard returns false on non-PNG/JPEG local file so renderer can rasterize to PNG', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chud-webp-'));
  const webpFile = path.join(tmpDir, 'sample image.webp');
  fs.writeFileSync(webpFile, Buffer.from('RIFF\x1a\x00\x00\x00WEBPVP8 ', 'binary'));
  try {
    const cb = makeFakeClipboard();
    const ok = await copyImageToClipboard(webpFile, {
      nativeImage: makeFakeNativeImage(),
      clipboard: cb.api,
      canUserOpenPath: () => true,
    });
    assert.equal(ok, false);
    assert.equal(cb.images.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('copyImageToClipboard supports public HTTPS image URLs and blocks private/loopback/non-image URLs', async () => {
  const cbOk = makeFakeClipboard();
  const okPublic = await copyImageToClipboard('https://images.example.com/render.png', {
    nativeImage: makeFakeNativeImage(),
    clipboard: cbOk.api,
    canUserOpenPath: () => false,
    fetchRemote: async () => ({
      ok: true,
      arrayBuffer: async () => TINY_PNG.buffer.slice(TINY_PNG.byteOffset, TINY_PNG.byteOffset + TINY_PNG.byteLength),
    }),
  });
  assert.equal(okPublic, true);
  assert.equal(cbOk.images.length, 1);

  // Private / loopback HTTPS URL must never call fetchRemote
  let fetchedPrivate = false;
  const cbPriv = makeFakeClipboard();
  const okPriv = await copyImageToClipboard('https://127.0.0.1/secret.png', {
    nativeImage: makeFakeNativeImage(),
    clipboard: cbPriv.api,
    canUserOpenPath: () => false,
    fetchRemote: async () => {
      fetchedPrivate = true;
      throw new Error('should not fetch loopback');
    },
  });
  assert.equal(okPriv, false);
  assert.equal(fetchedPrivate, false);

  // Non-image bytes from public HTTPS URL must be rejected
  const cbHtml = makeFakeClipboard();
  const okHtml = await copyImageToClipboard('https://images.example.com/not-an-image.png', {
    nativeImage: makeFakeNativeImage(),
    clipboard: cbHtml.api,
    canUserOpenPath: () => false,
    fetchRemote: async () => {
      const html = Buffer.from('<html><body>nope</body></html>');
      return {
        ok: true,
        arrayBuffer: async () => html.buffer.slice(html.byteOffset, html.byteOffset + html.byteLength),
      };
    },
  });
  assert.equal(okHtml, false);
  assert.equal(cbHtml.images.length, 0);
});

test('copyTextToClipboard writes Windows paths with spaces and rejects invalid inputs', () => {
  const cb = makeFakeClipboard();
  const winPath = 'C:\\Users\\Developer\\My Screenshots\\100% #1.png';
  assert.equal(copyTextToClipboard(winPath, cb.api), true);
  assert.deepEqual(cb.texts, [winPath]);

  assert.equal(copyTextToClipboard('', cb.api), false);
  assert.equal(copyTextToClipboard(null, cb.api), false);
  assert.equal(copyTextToClipboard(123, cb.api), false);
  assert.equal(cb.texts.length, 1);
});

test('lightbox layering and context menu regression invariants', () => {
  const root = path.resolve(__dirname, '../..');
  const menuSrc = fs.readFileSync(path.join(root, 'src/components/ImageContextMenu.tsx'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(root, 'src/index.css'), 'utf8');
  const dialogSrc = fs.readFileSync(path.join(root, 'src/components/MediaPreviewDialog.tsx'), 'utf8');
  const lightboxSrc = fs.readFileSync(path.join(root, 'src/components/ImageLightboxModal.tsx'), 'utf8');
  const compareSrc = fs.readFileSync(path.join(root, 'src/components/ImageCompareModal.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');

  // Context menu must NOT unmount on capture-phase pointerdown inside menuRef
  assert.match(menuSrc, /menuRef\.current\.contains\(e\.target\)/);
  // Context menu portals above the media preview dialog
  assert.match(menuSrc, /createPortal\(menuNode,\s*document\.body\)/);
  assert.match(cssSrc, /\.t3-media-menu\s*\{[^}]*z-index:\s*700/);
  // Shared media preview dialog portals above all app overlays
  assert.match(cssSrc, /\.t3-media-root\s*\{[^}]*z-index:\s*600/);
  assert.match(dialogSrc, /createPortal\(modal,\s*document\.body\)/);
  assert.match(dialogSrc, /aria-modal="true"/);
  assert.match(lightboxSrc, /<MediaPreviewDialog\b/);
  assert.match(compareSrc, /<MediaPreviewDialog\b/);
  // App occludes DotsFloatingWidget WebContentsView and marks workspace inert while lightbox/compare is open
  assert.match(appSrc, /dotsOccluded[\s\S]*lightboxTarget/);
  assert.match(appSrc, /el\.inert\s*=\s*true/);
});
