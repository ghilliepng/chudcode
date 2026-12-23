// Unit tests for embedded Raiden (ChatGPT Dots) image viewing, caching, and original-res clipboard copy policy.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DotsImageMemoryCache,
  canUseDotsMainImageCache,
  deriveBaseDotsAssetKey,
  deriveCanonicalDotsImageKey,
  detectImageFormat,
  isDotsFetchableImageUrl,
  isNativeImageDirectlySupported,
  isValidImageBytes,
  mimeTypeForImageFormat,
  pickBestSrcsetUrl,
  resolveDotsImageCopyPlan,
} from '../../electron/dotsImagePolicy';
import {
  DOTS_IMAGE_ENHANCER_GLOBAL,
  DOTS_PERF_PROFILER_GLOBAL,
  buildInstallDotsImageEnhancerJs,
  buildInstallDotsPerfProfilerJs,
} from '../../electron/dotsImagePageScript';

describe('deriveCanonicalDotsImageKey & deriveBaseDotsAssetKey', () => {
  test('maps rotating ChatGPT estuary signed URLs for the same file to the same privacy-safe key', () => {
    const url1 =
      'https://chatgpt.com/backend-api/estuary/content?id=file_00000000abc123&ts=482910&p=fs&cid=1&sig=SECRET_SIG_111&v=0';
    const url2 =
      'https://chatgpt.com/backend-api/estuary/content?id=file_00000000abc123&ts=489999&p=fs&cid=1&sig=SECRET_SIG_222&v=0';

    const k1 = deriveCanonicalDotsImageKey(url1);
    const k2 = deriveCanonicalDotsImageKey(url2);
    assert.equal(k1, k2);
    assert.ok(k1 && k1.startsWith('estuary:file_00000000abc123'));
    assert.equal(k1.includes('SECRET_SIG'), false);

    // Base key shares identity even across variant params (e.g., thumbnail vs full-res)
    const thumb =
      'https://chatgpt.com/backend-api/estuary/content?id=file_00000000abc123&w=400&ts=1&sig=SECRET_A';
    const full =
      'https://chatgpt.com/backend-api/estuary/content?id=file_00000000abc123&p=fs&ts=2&sig=SECRET_B';
    assert.equal(deriveBaseDotsAssetKey(thumb), 'estuary:file_00000000abc123');
    assert.equal(deriveBaseDotsAssetKey(full), 'estuary:file_00000000abc123');
  });

  test('maps rotating oaiusercontent.com SAS URLs to the same asset key without leaking signatures', () => {
    const sas1 =
      'https://files.oaiusercontent.com/file-XYZ789?se=2026-12-23T01%3A00%3A00Z&sp=r&sv=2024-08-04&sr=b&sig=TOKEN_AAA';
    const sas2 =
      'https://files.oaiusercontent.com/file-XYZ789?se=2026-12-23T02%3A00%3A00Z&sp=r&sv=2024-08-04&sr=b&sig=TOKEN_BBB';

    const k1 = deriveBaseDotsAssetKey(sas1);
    const k2 = deriveBaseDotsAssetKey(sas2);
    assert.equal(k1, k2);
    assert.ok(k1 && k1.startsWith('oai:'));
    assert.equal(k1.includes('TOKEN_'), false);
  });

  test('normalizes /backend-api/files/<id>/download and generic resize query params', () => {
    assert.equal(
      deriveBaseDotsAssetKey('https://chatgpt.com/backend-api/files/file-AbCd1234/download?sig=secret'),
      'cgpt-file:file-AbCd1234'
    );
    const thumbGeneric = 'https://cdn.example.com/shots/screen1.png?w=512&quality=75&sig=s1';
    const fullGeneric = 'https://cdn.example.com/shots/screen1.png?sig=s2';
    assert.equal(deriveBaseDotsAssetKey(thumbGeneric), deriveBaseDotsAssetKey(fullGeneric));
    assert.notEqual(deriveCanonicalDotsImageKey(thumbGeneric), deriveCanonicalDotsImageKey(fullGeneric));
  });

  test('handles data:, blob:, and rejects unsafe or invalid URLs', () => {
    const dk = deriveBaseDotsAssetKey('data:image/png;base64,iVBORw0KGgo=');
    assert.ok(dk && dk.startsWith('data:'));
    const bk = deriveBaseDotsAssetKey('blob:https://chatgpt.com/550e8400-e29b-41d4-a716-446655440000');
    assert.ok(bk && bk.startsWith('blob:'));
    assert.equal(deriveBaseDotsAssetKey('file:///C:/secret.png'), null);
    assert.equal(deriveBaseDotsAssetKey('javascript:alert(1)'), null);
    assert.equal(deriveBaseDotsAssetKey(''), null);
  });
});

describe('isDotsFetchableImageUrl', () => {
  test('permits public HTTPS image URLs and blocks insecure or private/loopback targets', () => {
    assert.equal(isDotsFetchableImageUrl('https://chatgpt.com/backend-api/estuary/content?id=file_1'), true);
    assert.equal(isDotsFetchableImageUrl('https://files.oaiusercontent.com/file-abc'), true);
    assert.equal(isDotsFetchableImageUrl('https://sdmntprwestus.oaiusercontent.com/files/123/raw'), true);

    for (const bad of [
      'http://chatgpt.com/img.png',
      'file:///C:/Users/test/pic.png',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      'blob:https://chatgpt.com/abc',
      'https://localhost/img.png',
      'https://127.0.0.1/img.png',
      'https://10.0.0.5/img.png',
      'https://192.168.1.10/img.png',
      'https://172.16.4.2/img.png',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/img.png',
      'https://printer.local/img.png',
      '',
    ]) {
      assert.equal(isDotsFetchableImageUrl(bad), false, bad);
    }
  });
});

describe('pickBestSrcsetUrl', () => {
  test('selects highest width or density candidate and resolves relative URLs', () => {
    assert.equal(
      pickBestSrcsetUrl(
        'https://cdn.example.com/a-400.png 400w, https://cdn.example.com/a-1920.png 1920w, https://cdn.example.com/a-800.png 800w'
      ),
      'https://cdn.example.com/a-1920.png'
    );
    assert.equal(
      pickBestSrcsetUrl('/img/1x.png 1x, /img/3x.png 3x, /img/2x.png 2x', 'https://chatgpt.com/dots'),
      'https://chatgpt.com/img/3x.png'
    );
    assert.equal(pickBestSrcsetUrl(''), null);
  });
});

describe('image magic-byte detection', () => {
  test('detects PNG, JPEG, WebP, GIF, BMP, AVIF and rejects HTML/JSON', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
    const webp = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x20, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const gif = Buffer.from('GIF89a000000', 'ascii');
    const bmp = Buffer.from('BM0000000000', 'ascii');
    const avif = Buffer.from([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]);
    const html = Buffer.from('<!DOCTYPE html><html><body>403</body></html>', 'utf8');
    const json = Buffer.from('{"detail":"Unauthorized"}', 'utf8');

    assert.equal(detectImageFormat(png), 'png');
    assert.equal(detectImageFormat(jpg), 'jpeg');
    assert.equal(detectImageFormat(webp), 'webp');
    assert.equal(detectImageFormat(gif), 'gif');
    assert.equal(detectImageFormat(bmp), 'bmp');
    assert.equal(detectImageFormat(avif), 'avif');
    assert.equal(detectImageFormat(html), null);
    assert.equal(detectImageFormat(json), null);

    assert.equal(isValidImageBytes(webp), true);
    assert.equal(isValidImageBytes(html), false);
    assert.equal(isNativeImageDirectlySupported(png), true);
    assert.equal(isNativeImageDirectlySupported(jpg), true);
    assert.equal(isNativeImageDirectlySupported(webp), false);
    assert.equal(isNativeImageDirectlySupported(avif), false);
    assert.equal(mimeTypeForImageFormat('webp'), 'image/webp');
    assert.equal(mimeTypeForImageFormat('avif'), 'image/avif');
  });
});

describe('DotsImageMemoryCache', () => {
  test('evicts LRU entries by count and byte budget and never downgrades full-res to preview', () => {
    const cache = new DotsImageMemoryCache({ maxEntries: 2, maxBytes: 2 * 1024 * 1024 });
    const previewBuf = Buffer.alloc(1024, 1);
    const fullBuf = Buffer.alloc(4096, 2);

    // Store preview then upgrade to full-res
    assert.equal(cache.set('k1', { buffer: previewBuf, width: 400, height: 300, isFullRes: false, updatedAt: 1 }), true);
    assert.equal(cache.set('k1', { buffer: fullBuf, width: 1920, height: 1080, isFullRes: true, updatedAt: 2 }), true);
    assert.equal(cache.get('k1')?.width, 1920);

    // Attempt to overwrite full-res with smaller preview must be rejected
    assert.equal(cache.set('k1', { buffer: previewBuf, width: 400, height: 300, isFullRes: false, updatedAt: 3 }), false);
    assert.equal(cache.get('k1')?.width, 1920);

    // LRU eviction on maxEntries = 2
    cache.set('k2', { buffer: previewBuf, width: 800, height: 600, isFullRes: true, updatedAt: 4 });
    // Touch k1 so k2 becomes least-recently-used
    assert.ok(cache.get('k1'));
    cache.set('k3', { buffer: previewBuf, width: 800, height: 600, isFullRes: true, updatedAt: 5 });
    assert.equal(cache.size, 2);
    assert.ok(cache.get('k1'));
    assert.ok(cache.get('k3'));
    assert.equal(cache.get('k2'), undefined);

    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.bytes, 0);
  });
});

describe('resolveDotsImageCopyPlan', () => {
  test('orders cache -> renderer local -> session fetch -> canvas -> copyImageAt cleanly', () => {
    assert.deepEqual(
      resolveDotsImageCopyPlan({
        baseAssetKey: 'estuary:file_1',
        hasMainCache: true,
        hasRendererCachedBlob: true,
        bestUrl: 'https://chatgpt.com/backend-api/estuary/content?id=file_1',
        isBlobOrData: false,
        canCopyImageAt: true,
      }),
      ['main-cache', 'renderer-cached-or-local', 'session-fetch', 'renderer-canvas', 'copy-image-at']
    );

    // blob: URL skips session-fetch (cannot be fetched from main process)
    assert.deepEqual(
      resolveDotsImageCopyPlan({
        baseAssetKey: 'blob:abc',
        hasMainCache: false,
        hasRendererCachedBlob: false,
        bestUrl: 'blob:https://chatgpt.com/abc',
        isBlobOrData: true,
        canCopyImageAt: false,
      }),
      ['renderer-cached-or-local', 'renderer-canvas']
    );
  });
});

describe('canUseDotsMainImageCache', () => {
  test('reuses cached full-res image and never downgrades a larger clean-viewer image to a cached thumbnail', () => {
    const thumbCache = { width: 400, height: 300, isFullRes: false };
    const fullCache = { width: 2560, height: 1440, isFullRes: true };

    // Thumbnail cache cannot satisfy a larger full-res viewer image
    assert.equal(
      canUseDotsMainImageCache(thumbCache, {
        naturalWidth: 2560,
        naturalHeight: 1440,
        inLightbox: true,
        bestUrl: 'https://chatgpt.com/backend-api/estuary/content?id=file_1',
        src: 'https://chatgpt.com/backend-api/estuary/content?id=file_1',
      }),
      false
    );

    // Even if somehow marked fullRes, a smaller cached image cannot satisfy a larger viewer image
    assert.equal(
      canUseDotsMainImageCache(
        { width: 400, height: 300, isFullRes: true },
        {
          naturalWidth: 1920,
          naturalHeight: 1080,
          inLightbox: true,
          bestUrl: 'https://chatgpt.com/backend-api/estuary/content?id=file_1',
          src: 'https://chatgpt.com/backend-api/estuary/content?id=file_1',
        }
      ),
      false
    );

    // Full-res cache satisfies both clean viewer and inline thumbnail copies
    assert.equal(
      canUseDotsMainImageCache(fullCache, {
        naturalWidth: 2560,
        naturalHeight: 1440,
        inLightbox: true,
        bestUrl: 'https://chatgpt.com/backend-api/estuary/content?id=file_1',
        src: 'https://chatgpt.com/backend-api/estuary/content?id=file_1',
      }),
      true
    );
    assert.equal(
      canUseDotsMainImageCache(fullCache, {
        naturalWidth: 400,
        naturalHeight: 300,
        inLightbox: false,
        bestUrl: 'https://chatgpt.com/backend-api/estuary/content?id=file_1',
        src: 'https://chatgpt.com/backend-api/estuary/content?id=file_1',
      }),
      true
    );
  });
});

describe('dotsImagePageScript compilation & behavior', () => {
  test('generates syntactically valid JS without any intermediate preview overlay or click interception', () => {
    const script = buildInstallDotsImageEnhancerJs();
    assert.ok(script.includes(DOTS_IMAGE_ENHANCER_GLOBAL));
    assert.doesNotThrow(() => new Function(script));
    assert.equal(script.includes('data-chud-dots-viewer'), false);
    assert.equal(script.includes('openInstantViewer'), false);
    assert.equal(script.includes('MutationObserver'), false);
    assert.equal(script.includes("addEventListener('click'"), false);

    const perfScript = buildInstallDotsPerfProfilerJs();
    assert.ok(perfScript.includes(DOTS_PERF_PROFILER_GLOBAL));
    assert.doesNotThrow(() => new Function(perfScript));
  });

  test('installs with zero side effects and hit-tests clean viewer images across sizes cleanly', () => {
    const script = buildInstallDotsImageEnhancerJs();
    const addedListeners: string[] = [];
    const createdNodes: string[] = [];

    const makeImg = (opts: {
      src: string;
      srcset?: string;
      naturalWidth: number;
      naturalHeight: number;
      rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
      inDialog?: boolean;
      display?: string;
      opacity?: string;
      borderRadius?: string;
      alt?: string;
    }) => ({
      tagName: 'IMG',
      src: opts.src,
      currentSrc: opts.src,
      srcset: opts.srcset || '',
      naturalWidth: opts.naturalWidth,
      naturalHeight: opts.naturalHeight,
      complete: true,
      parentElement: null,
      _style: {
        display: opts.display ?? 'block',
        visibility: 'visible',
        opacity: opts.opacity ?? '1',
        borderTopLeftRadius: opts.borderRadius ?? '0px',
        position: 'static',
      },
      getAttribute: (name: string) => (name === 'alt' ? opts.alt || '' : null),
      getBoundingClientRect: () => opts.rect,
      closest: (sel: string) => (opts.inDialog && sel.includes('role="dialog"') ? {} : null),
    });

    const hiddenTransitionImg = makeImg({
      src: 'https://chatgpt.com/backend-api/estuary/content?id=file_old&sig=1',
      naturalWidth: 1920,
      naturalHeight: 1080,
      rect: { left: 100, top: 100, right: 900, bottom: 600, width: 800, height: 500 },
      inDialog: true,
      opacity: '0',
    });
    const cleanViewerLargeImg = makeImg({
      src: 'https://chatgpt.com/backend-api/estuary/content?id=file_main&ts=123&p=fs&sig=secret',
      naturalWidth: 3840,
      naturalHeight: 2160,
      rect: { left: 100, top: 100, right: 900, bottom: 600, width: 800, height: 500 },
      inDialog: true,
    });
    const cleanViewerSmallSprite = makeImg({
      src: 'https://chatgpt.com/backend-api/estuary/content?id=file_tiny&p=fs&sig=s2',
      naturalWidth: 20,
      naturalHeight: 20,
      rect: { left: 400, top: 300, right: 440, bottom: 340, width: 40, height: 40 },
      inDialog: true,
    });
    const inlineAvatar = makeImg({
      src: 'https://chatgpt.com/avatar.png',
      naturalWidth: 48,
      naturalHeight: 48,
      rect: { left: 10, top: 10, right: 42, bottom: 42, width: 32, height: 32 },
      inDialog: false,
      borderRadius: '50%',
      alt: 'User avatar',
    });

    let activePointEls: unknown[] = [];
    let allImgs: unknown[] = [];

    const mockWindow: Record<string, unknown> = {
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener: (type: string) => addedListeners.push(`window:${type}`),
    };
    const mockDocument = {
      addEventListener: (type: string) => addedListeners.push(`document:${type}`),
      createElement: (tag: string) => {
        createdNodes.push(tag);
        return { style: {}, setAttribute: () => {}, remove: () => {} };
      },
      elementsFromPoint: () => activePointEls,
      querySelectorAll: () => allImgs,
      body: { appendChild: () => {} },
      documentElement: { appendChild: () => {} },
    };
    const mockLocation = { href: 'https://chatgpt.com/dots', origin: 'https://chatgpt.com', pathname: '/dots' };
    const mockGetComputedStyle = (el: { _style?: Record<string, string> }) =>
      el._style || { display: 'block', visibility: 'visible', opacity: '1', borderTopLeftRadius: '0px', position: 'static' };

    const runner = new Function('window', 'document', 'location', 'getComputedStyle', 'URL', `return ${script}`);
    const installed = runner(mockWindow, mockDocument, mockLocation, mockGetComputedStyle, URL);
    assert.equal(installed, true);
    assert.deepEqual(addedListeners, []);
    assert.deepEqual(createdNodes, []);

    const api = mockWindow[DOTS_IMAGE_ENHANCER_GLOBAL] as {
      installed: boolean;
      hitTestImageAt: (x: number, y: number) => Record<string, unknown>;
    };
    assert.equal(api.installed, true);

    // Skips invisible opacity:0 image and hits the clean viewer full-res image cleanly
    activePointEls = [hiddenTransitionImg, cleanViewerLargeImg];
    allImgs = [hiddenTransitionImg, cleanViewerLargeImg];
    const largeHit = api.hitTestImageAt(400, 300);
    assert.equal(largeHit.found, true);
    assert.equal(largeHit.baseAssetKey, 'estuary:file_main');
    assert.equal(largeHit.naturalWidth, 3840);
    assert.equal(largeHit.naturalHeight, 2160);
    assert.equal(largeHit.inLightbox, true);

    // Works for small images opened inside the clean viewer
    activePointEls = [cleanViewerSmallSprite];
    allImgs = [cleanViewerSmallSprite];
    const smallHit = api.hitTestImageAt(420, 320);
    assert.equal(smallHit.found, true);
    assert.equal(smallHit.baseAssetKey, 'estuary:file_tiny');
    assert.equal(smallHit.naturalWidth, 20);
    assert.equal(smallHit.inLightbox, true);

    // Still ignores small circular inline avatars
    activePointEls = [inlineAvatar];
    allImgs = [inlineAvatar];
    const avatarHit = api.hitTestImageAt(20, 20);
    assert.equal(avatarHit.found, false);
  });

  test('installs Chromium < 139 img.decode ViewTransition deadlock fix and stays no-op on Chromium 139+', async () => {
    const script = buildInstallDotsImageEnhancerJs();

    // 1. On Chromium 139+, polyfill must stay completely inactive
    {
      const origStartVT = () => ({ ready: Promise.resolve(), finished: Promise.resolve() });
      const origDecode = () => Promise.resolve();
      const MockDocument = function () {};
      MockDocument.prototype.startViewTransition = origStartVT;
      const MockImg = function () {};
      MockImg.prototype.decode = origDecode;
      const mockWindow: Record<string, unknown> = {};
      const runner = new Function(
        'window', 'document', 'Document', 'HTMLImageElement', 'navigator', 'location', 'URL',
        `return ${script}`
      );
      runner(
        mockWindow,
        Object.create(MockDocument.prototype),
        MockDocument,
        MockImg,
        { userAgent: 'Mozilla/5.0 Chrome/139.0.0.0 Safari/537.36' },
        { href: 'https://chatgpt.com/dots', origin: 'https://chatgpt.com', pathname: '/dots' },
        URL
      );
      const api = mockWindow[DOTS_IMAGE_ENHANCER_GLOBAL] as { vtDecodeFixInstalled: boolean };
      assert.equal(api.vtDecodeFixInstalled, false);
      assert.equal(MockDocument.prototype.startViewTransition, origStartVT);
      assert.equal(MockImg.prototype.decode, origDecode);
    }

    // 2. On Chromium 130 (Electron 33), unblocks both in-VT and pre-VT img.decode() via createImageBitmap
    {
      let nativeDecodeCalls = 0;
      let bitmapCloseCalls = 0;
      let resolveReady!: () => void;
      const origStartVT = (cb: () => unknown) => {
        const ready = new Promise<void>((r) => { resolveReady = r; });
        const cbRet = typeof cb === 'function' ? cb() : undefined;
        return {
          updateCallbackDone: Promise.resolve(cbRet),
          ready,
          finished: ready,
        };
      };
      // Simulate Chromium 130 native decode hanging forever if called during VT
      const origDecode = () => {
        nativeDecodeCalls += 1;
        return new Promise<void>(() => {});
      };
      const MockDocument = function () {};
      MockDocument.prototype.startViewTransition = origStartVT;
      const MockImg = function (this: Record<string, unknown>, opts: Record<string, unknown>) {
        Object.assign(this, opts);
      };
      MockImg.prototype.decode = origDecode;
      const mockDoc = Object.create(MockDocument.prototype);
      const mockWindow: Record<string, unknown> = {};
      const mockCreateImageBitmap = async () => ({
        close: () => { bitmapCloseCalls += 1; },
      });

      const runner = new Function(
        'window', 'document', 'Document', 'HTMLImageElement', 'navigator', 'createImageBitmap', 'location', 'URL',
        `return ${script}`
      );
      runner(
        mockWindow,
        mockDoc,
        MockDocument,
        MockImg,
        { userAgent: 'Mozilla/5.0 Chrome/130.0.6723.191 Safari/537.36' },
        mockCreateImageBitmap,
        { href: 'https://chatgpt.com/dots', origin: 'https://chatgpt.com', pathname: '/dots' },
        URL
      );

      const api = mockWindow[DOTS_IMAGE_ENHANCER_GLOBAL] as { vtDecodeFixInstalled: boolean };
      assert.equal(api.vtDecodeFixInstalled, true);

      // Pre-VT img.decode() started just before startViewTransition must unblock immediately when VT starts
      const preImg = new (MockImg as unknown as new (o: Record<string, unknown>) => { decode: () => Promise<void> })({
        src: 'blob:https://chatgpt.com/pre',
        currentSrc: 'blob:https://chatgpt.com/pre',
        complete: true,
        naturalWidth: 2048,
        naturalHeight: 1113,
      });
      const preDecodePromise = preImg.decode();
      assert.equal(nativeDecodeCalls, 1);

      // In-VT img.decode() must bypass hanging native decode completely
      const inVtImg = new (MockImg as unknown as new (o: Record<string, unknown>) => { decode: () => Promise<void> })({
        src: 'blob:https://chatgpt.com/in-vt',
        currentSrc: 'blob:https://chatgpt.com/in-vt',
        complete: true,
        naturalWidth: 2048,
        naturalHeight: 1113,
      });
      const vt = mockDoc.startViewTransition(() => inVtImg.decode());
      await preDecodePromise;
      await vt.updateCallbackDone;
      assert.equal(nativeDecodeCalls, 1); // in-VT did NOT call hanging native decode
      assert.equal(bitmapCloseCalls, 2); // both bitmaps closed

      // Empty src inside VT rejects with EncodingError
      const emptyImg = new (MockImg as unknown as new (o: Record<string, unknown>) => { decode: () => Promise<void> })({
        src: '',
        currentSrc: '',
        complete: true,
        naturalWidth: 0,
        naturalHeight: 0,
      });
      await assert.rejects(() => emptyImg.decode(), (err: Error) => err.name === 'EncodingError');

      // Finish VT and confirm activeViewTransitions returns to 0 (normal decode delegates to native)
      resolveReady();
      await vt.finished;
      void inVtImg.decode();
      assert.equal(nativeDecodeCalls, 2);
    }
  });
});
