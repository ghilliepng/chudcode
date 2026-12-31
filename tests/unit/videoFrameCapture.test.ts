import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  HAVE_CURRENT_DATA,
  MAX_VIDEO_FRAME_PIXELS,
  canCaptureVideoFrame,
  captureVideoFrameDataUrl,
  copyVideoFrameToClipboard,
  pngDataUrlToBlob,
  type CanvasLike,
  type ClipboardItemLike,
  type VideoFrameSource,
} from '../../src/utils/videoFrameCapture';
import {
  copyImageToClipboard,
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

interface DrawCall {
  image: unknown;
  dx: number;
  dy: number;
  dWidth: number;
  dHeight: number;
}

function makeFakeCanvas(opts?: {
  nullContext?: boolean;
  dataUrl?: string;
  throwOnDraw?: Error;
  throwOnToDataUrl?: Error;
}) {
  const drawCalls: DrawCall[] = [];
  const toDataUrlCalls: Array<string | undefined> = [];
  const canvas: CanvasLike = {
    width: 0,
    height: 0,
    getContext(contextId: '2d') {
      assert.equal(contextId, '2d');
      if (opts?.nullContext) return null;
      return {
        drawImage(image, dx, dy, dWidth, dHeight) {
          if (opts?.throwOnDraw) throw opts.throwOnDraw;
          drawCalls.push({ image, dx, dy, dWidth, dHeight });
        },
      };
    },
    toDataURL(type?: string) {
      toDataUrlCalls.push(type);
      if (opts?.throwOnToDataUrl) throw opts.throwOnToDataUrl;
      return opts?.dataUrl ?? TINY_PNG_DATA_URL;
    },
  };
  return { canvas, drawCalls, toDataUrlCalls };
}

function makeFakeVideo(overrides: Partial<VideoFrameSource> = {}): VideoFrameSource {
  return {
    readyState: HAVE_CURRENT_DATA,
    videoWidth: 1920,
    videoHeight: 1080,
    error: null,
    crossOrigin: null,
    currentSrc: 'file:///C:/videos/demo.mp4',
    ...overrides,
  };
}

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
      const isPng =
        buf.length >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47;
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

test('captureVideoFrameDataUrl draws raw video frame at native videoWidth x videoHeight without DOM/controls', () => {
  const video = makeFakeVideo({ readyState: 4, videoWidth: 1280, videoHeight: 720 });
  const fake = makeFakeCanvas();

  const res = captureVideoFrameDataUrl(video, { createCanvas: () => fake.canvas });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.width, 1280);
    assert.equal(res.height, 720);
    assert.equal(res.dataUrl, TINY_PNG_DATA_URL);
  }
  // Canvas is sized to exact native video pixels and receives the raw video element directly
  assert.equal(fake.canvas.width, 1280);
  assert.equal(fake.canvas.height, 720);
  assert.deepEqual(fake.drawCalls, [
    { image: video, dx: 0, dy: 0, dWidth: 1280, dHeight: 720 },
  ]);
  assert.deepEqual(fake.toDataUrlCalls, ['image/png']);
});

test('captureVideoFrameDataUrl rejects unloaded, errored, zero-dimension, and oversized videos cleanly', () => {
  const fake = makeFakeCanvas();

  const missing = captureVideoFrameDataUrl(null, { createCanvas: () => fake.canvas });
  assert.equal(missing.ok, false);

  const notReady = captureVideoFrameDataUrl(makeFakeVideo({ readyState: 1 }), {
    createCanvas: () => fake.canvas,
  });
  assert.equal(notReady.ok, false);
  assert.match(notReady.error, /not ready/i);

  const errored = captureVideoFrameDataUrl(
    makeFakeVideo({ error: { code: 4, message: 'MEDIA_ERR_SRC_NOT_SUPPORTED' } }),
    { createCanvas: () => fake.canvas }
  );
  assert.equal(errored.ok, false);
  assert.match(errored.error, /error/i);

  const zeroW = captureVideoFrameDataUrl(makeFakeVideo({ videoWidth: 0, videoHeight: 720 }), {
    createCanvas: () => fake.canvas,
  });
  assert.equal(zeroW.ok, false);
  assert.match(zeroW.error, /dimensions/i);

  const zeroH = captureVideoFrameDataUrl(makeFakeVideo({ videoWidth: 1280, videoHeight: 0 }), {
    createCanvas: () => fake.canvas,
  });
  assert.equal(zeroH.ok, false);
  assert.match(zeroH.error, /dimensions/i);

  const nanDims = captureVideoFrameDataUrl(makeFakeVideo({ videoWidth: Number.NaN, videoHeight: 480 }), {
    createCanvas: () => fake.canvas,
  });
  assert.equal(nanDims.ok, false);

  const tooBig = captureVideoFrameDataUrl(
    makeFakeVideo({ videoWidth: MAX_VIDEO_FRAME_PIXELS, videoHeight: 2 }),
    { createCanvas: () => fake.canvas }
  );
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.error, /too large/i);

  // Never drew anything for rejected frames
  assert.equal(fake.drawCalls.length, 0);
});

test('canCaptureVideoFrame validates readiness, dimensions, and cross-origin readability', () => {
  assert.equal(canCaptureVideoFrame(null), false);
  assert.equal(canCaptureVideoFrame(makeFakeVideo({ readyState: 0 })), false);
  assert.equal(canCaptureVideoFrame(makeFakeVideo({ readyState: 1 })), false);
  assert.equal(canCaptureVideoFrame(makeFakeVideo({ videoWidth: 0 })), false);
  assert.equal(canCaptureVideoFrame(makeFakeVideo({ error: { code: 2 } })), false);

  // Local file:// video is readable
  assert.equal(canCaptureVideoFrame(makeFakeVideo()), true);

  // Cross-origin HTTPS without crossOrigin is blocked
  const crossOriginBlocked = makeFakeVideo({
    crossOrigin: null,
    currentSrc: 'https://cdn.example.com/clip.mp4',
    ownerDocument: {
      createElement: () => makeFakeCanvas().canvas,
      location: { origin: 'http://127.0.0.1:5173' },
    },
  });
  assert.equal(canCaptureVideoFrame(crossOriginBlocked), false);

  // Cross-origin HTTPS WITH crossOrigin="anonymous" is allowed
  assert.equal(
    canCaptureVideoFrame({ ...crossOriginBlocked, crossOrigin: 'anonymous' }),
    true
  );

  // Same-origin HTTPS is allowed
  assert.equal(
    canCaptureVideoFrame({
      ...crossOriginBlocked,
      currentSrc: 'http://127.0.0.1:5173/clip.mp4',
    }),
    true
  );
});

test('captureVideoFrameDataUrl handles missing 2D context, empty output, and tainted canvas SecurityError without throwing', () => {
  const video = makeFakeVideo();

  const noCtx = captureVideoFrameDataUrl(video, {
    createCanvas: () => makeFakeCanvas({ nullContext: true }).canvas,
  });
  assert.equal(noCtx.ok, false);
  assert.match(noCtx.error, /2d canvas context/i);

  const emptyOut = captureVideoFrameDataUrl(video, {
    createCanvas: () => makeFakeCanvas({ dataUrl: 'data:,' }).canvas,
  });
  assert.equal(emptyOut.ok, false);
  assert.match(emptyOut.error, /encode/i);

  const securityErr = Object.assign(
    new Error("Failed to execute 'toDataURL' on 'HTMLCanvasElement': Tainted canvases may not be exported."),
    { name: 'SecurityError' }
  );
  const tainted = captureVideoFrameDataUrl(video, {
    createCanvas: () => makeFakeCanvas({ throwOnToDataUrl: securityErr }).canvas,
  });
  assert.equal(tainted.ok, false);
  assert.match(tainted.error, /cross-origin/i);
});

test('copyVideoFrameToClipboard uses primary Electron bridge when available and skips browser fallback', async () => {
  const video = makeFakeVideo({ videoWidth: 640, videoHeight: 360 });
  const fake = makeFakeCanvas();
  const receivedUrls: string[] = [];
  let fallbackCalled = false;

  const res = await copyVideoFrameToClipboard(video, {
    createCanvas: () => fake.canvas,
    copyImageViaElectron: async (dataUrl) => {
      receivedUrls.push(dataUrl);
      return true;
    },
    writeClipboardItems: async () => {
      fallbackCalled = true;
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.width, 640);
  assert.equal(res.height, 360);
  assert.equal(res.method, 'electron');
  assert.deepEqual(receivedUrls, [TINY_PNG_DATA_URL]);
  assert.equal(fallbackCalled, false);
});

test('copyVideoFrameToClipboard falls back to browser ClipboardItem PNG write when Electron bridge returns false or is absent', async () => {
  const video = makeFakeVideo({ videoWidth: 800, videoHeight: 600 });

  class FakeClipboardItem implements ClipboardItemLike {
    readonly items: Record<string, Blob | string | PromiseLike<Blob | string>>;
    readonly types: readonly string[];
    constructor(items: Record<string, Blob | string | PromiseLike<Blob | string>>) {
      this.items = items;
      this.types = Object.keys(items);
    }
  }

  // Case 1: Electron bridge returns false
  const written1: FakeClipboardItem[] = [];
  const res1 = await copyVideoFrameToClipboard(video, {
    createCanvas: () => makeFakeCanvas().canvas,
    copyImageViaElectron: async () => false,
    ClipboardItemCtor: FakeClipboardItem,
    writeClipboardItems: async (items) => {
      written1.push(...(items as FakeClipboardItem[]));
    },
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.width, 800);
  assert.equal(res1.height, 600);
  assert.equal(res1.method, 'clipboard');
  assert.equal(written1.length, 1);
  assert.deepEqual(written1[0].types, ['image/png']);
  const blob1 = written1[0].items['image/png'] as Blob;
  assert.equal(blob1.type, 'image/png');
  const bytes1 = Buffer.from(await blob1.arrayBuffer());
  assert.deepEqual(bytes1, TINY_PNG);

  // Case 2: Electron bridge absent (undefined)
  const written2: FakeClipboardItem[] = [];
  const res2 = await copyVideoFrameToClipboard(video, {
    createCanvas: () => makeFakeCanvas().canvas,
    copyImageViaElectron: undefined,
    ClipboardItemCtor: FakeClipboardItem,
    writeClipboardItems: async (items) => {
      written2.push(...(items as FakeClipboardItem[]));
    },
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.method, 'clipboard');
  assert.equal(written2.length, 1);

  // Case 3: Both paths fail -> clean error result without throwing
  const res3 = await copyVideoFrameToClipboard(video, {
    createCanvas: () => makeFakeCanvas().canvas,
    copyImageViaElectron: async () => {
      throw new Error('IPC unavailable');
    },
    ClipboardItemCtor: FakeClipboardItem,
    writeClipboardItems: async () => {
      throw new Error('Document is not focused');
    },
  });
  assert.equal(res3.ok, false);
  assert.match(res3.error || '', /not focused/i);
});

test('pngDataUrlToBlob decodes valid PNG data URLs and rejects invalid inputs', async () => {
  const blob = pngDataUrlToBlob(TINY_PNG_DATA_URL);
  assert.ok(blob);
  assert.equal(blob.type, 'image/png');
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), TINY_PNG);

  assert.equal(pngDataUrlToBlob('data:image/jpeg;base64,/9j/4AAQ'), null);
  assert.equal(pngDataUrlToBlob('data:image/png;base64,'), null);
  assert.equal(pngDataUrlToBlob('not-a-data-url'), null);
});

test('integration: captured video frame PNG data URL is accepted by electron/imageClipboard copyImageToClipboard', async () => {
  const video = makeFakeVideo({ videoWidth: 1920, videoHeight: 1080 });
  const cb = makeFakeClipboard();
  const nativeImage = makeFakeNativeImage();

  const res = await copyVideoFrameToClipboard(video, {
    createCanvas: () => makeFakeCanvas().canvas,
    copyImageViaElectron: (dataUrl) =>
      copyImageToClipboard(dataUrl, {
        nativeImage,
        clipboard: cb.api,
        canUserOpenPath: () => false,
      }),
    writeClipboardItems: undefined,
  });

  assert.equal(res.ok, true);
  assert.equal(res.method, 'electron');
  assert.equal(res.width, 1920);
  assert.equal(res.height, 1080);
  assert.equal(cb.images.length, 1);
  assert.equal(cb.images[0].isEmpty(), false);
});

test('FileViewerPane wires Copy Frame button, video right-click menu, and shared videoFrameCapture helper', () => {
  const root = path.resolve(__dirname, '../..');
  const paneSrc = fs.readFileSync(path.join(root, 'src/components/FileViewerPane.tsx'), 'utf8');

  // Uses shared helper for both Copy Frame and Grab Frame -> Annotate (no duplicated canvas capture)
  assert.match(paneSrc, /import[\s\S]*copyVideoFrameToClipboard[\s\S]*from '\.\.\/utils\/videoFrameCapture'/);
  assert.match(paneSrc, /captureVideoFrameDataUrl\(/);
  assert.doesNotMatch(paneSrc, /document\.createElement\('canvas'\)/);

  // Right-click menu on <video> portaled above overlays with capture-phase pointerdown guard
  assert.match(paneSrc, /data-video-context-menu="true"/);
  assert.match(paneSrc, /Copy video frame/);
  assert.match(paneSrc, /Copy Frame/);
  assert.match(paneSrc, /videoMenuRef\.current\.contains\(e\.target\)/);
  assert.match(paneSrc, /createPortal\(menuNode,\s*document\.body\)/);
});
