/**
 * Self-contained on-demand context-menu hit-test, clipboard image reader, and image decoder helper
 * injected ONLY on https://chatgpt.com/dots* by DotsService.
 *
 * Design & security invariants:
 * - Never intercepts image clicks or mounts any intermediate preview/lightbox overlay;
 *   clicking an image opens ChatGPT Dots' native clean image viewer directly with zero extra layers or delays
 * - Zero preload, zero Node/IPC exposure to the web page
 * - Never reads chat prose, inputs, cookies, or auth tokens
 * - Never calls undocumented ChatGPT APIs or intercepts fetch/XHR
 * - Never exposes raw attachment URLs or query signatures in UI notices
 * - Strictly on-demand for user-initiated right-click -> Copy image
 */

export const DOTS_IMAGE_ENHANCER_GLOBAL = '__chudDotsImgEnhancerV1';
export const DOTS_PERF_PROFILER_GLOBAL = '__chudDotsPerfProfilerV1';
export const DOTS_PERF_LOG_PREFIX = '[chud-dots-perf] ';

/**
 * Returns the idempotent JS payload installed into the isolated Dots WebContentsView on /dots*.
 */
export function buildInstallDotsImageEnhancerJs(): string {
  return `(() => {
  const KEY = ${JSON.stringify(DOTS_IMAGE_ENHANCER_GLOBAL)};
  if (window[KEY] && window[KEY].installed) return true;

  const VOLATILE_AUTH_PARAMS = new Set([
    'sig', 'signature', 'ts', 'timestamp', 'token', 'auth', 'expires', 'expiry',
    'st', 'se', 'sp', 'sv', 'sr', 'skoid', 'sktid', 'skt', 'ske', 'sks', 'skv',
    'rscd', 'rsct', 'rscc', 'rsce', 'rscl',
    'x-amz-algorithm', 'x-amz-credential', 'x-amz-date', 'x-amz-expires',
    'x-amz-security-token', 'x-amz-signature', 'x-amz-signedheaders',
    'x-goog-algorithm', 'x-goog-credential', 'x-goog-date', 'x-goog-expires',
    'x-goog-signature', 'x-goog-signedheaders',
  ]);
  const VARIANT_SIZE_PARAMS = new Set([
    'w', 'h', 'width', 'height', 'size', 'resize', 'quality', 'q', 'format', 'fm', 'dpr', 'fit', 'crop', 'v',
  ]);

  const fastHash = (str) => {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    return ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0'));
  };

  const deriveBaseAssetKey = (rawUrl) => {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    if (/^data:image\\//i.test(trimmed)) return 'data:' + fastHash(trimmed.slice(0, 4096) + ':' + trimmed.length);
    if (/^blob:/i.test(trimmed)) return 'blob:' + fastHash(trimmed);
    let u;
    try {
      u = new URL(trimmed, location.href);
    } catch {
      return null;
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const host = u.hostname.toLowerCase();
    const pathname = u.pathname;
    if (host === 'chatgpt.com' && /^\\/backend-api\\/estuary\\/content\\/?$/i.test(pathname)) {
      const id = (u.searchParams.get('id') || '').trim();
      if (id) return 'estuary:' + id;
    }
    if (host === 'chatgpt.com') {
      const m = /\\/backend-api\\/files\\/(?:download\\/)?(file[-_][a-zA-Z0-9_-]+)/i.exec(pathname);
      if (m && m[1]) return 'cgpt-file:' + m[1];
    }
    if (host === 'oaiusercontent.com' || host.endsWith('.oaiusercontent.com')) {
      return 'oai:' + fastHash(pathname);
    }
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      const lk = k.toLowerCase();
      if (VOLATILE_AUTH_PARAMS.has(lk) || VARIANT_SIZE_PARAMS.has(lk)) continue;
      kept.push(lk + '=' + v);
    }
    kept.sort();
    const canonical = kept.length > 0 ? (u.origin + pathname + '?' + kept.join('&')) : (u.origin + pathname);
    return 'img:' + fastHash(canonical);
  };

  const pickBestSrcsetUrl = (srcset) => {
    if (!srcset || typeof srcset !== 'string') return null;
    const candidates = srcset.trim().split(/,\\s+(?=\\S)/);
    let bestUrl = null;
    let bestScore = -1;
    for (const raw of candidates) {
      const parts = raw.trim().split(/\\s+/);
      if (!parts[0]) continue;
      let resolved;
      try {
        resolved = new URL(parts[0], location.href).href;
      } catch {
        continue;
      }
      const desc = parts[1] || '1x';
      let score = 1;
      const wM = /^(\\d+(?:\\.\\d+)?)w$/i.exec(desc);
      const xM = /^(\\d+(?:\\.\\d+)?)x$/i.exec(desc);
      if (wM) score = Number(wM[1]);
      else if (xM) score = Number(xM[1]) * 1000;
      if (Number.isFinite(score) && score > bestScore) {
        bestScore = score;
        bestUrl = resolved;
      }
    }
    return bestUrl;
  };

  const blobToPngOrOriginal = async (blob) => {
    const type = (blob.type || '').toLowerCase();
    if (type === 'image/png' || type === 'image/jpeg') {
      const bmp = await createImageBitmap(blob);
      const width = bmp.width;
      const height = bmp.height;
      bmp.close();
      return { blob, width, height, format: type === 'image/jpeg' ? 'jpeg' : 'png' };
    }
    const bmp = await createImageBitmap(blob);
    try {
      const width = bmp.width;
      const height = bmp.height;
      let outBlob = null;
      if (typeof OffscreenCanvas !== 'undefined') {
        const oc = new OffscreenCanvas(width, height);
        const ctx = oc.getContext('2d');
        if (ctx) {
          ctx.drawImage(bmp, 0, 0);
          outBlob = await oc.convertToBlob({ type: 'image/png' });
        }
      }
      if (!outBlob) {
        const c = document.createElement('canvas');
        c.width = width;
        c.height = height;
        const ctx = c.getContext('2d');
        if (!ctx) throw new Error('no-2d-context');
        ctx.drawImage(bmp, 0, 0);
        outBlob = await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('toBlob-failed'))), 'image/png'));
      }
      return { blob: outBlob, width, height, format: 'png' };
    } finally {
      bmp.close();
    }
  };

  const exportImgToBlobNoNetwork = async (img) => {
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!(w > 0 && h > 0)) return null;
    if (typeof OffscreenCanvas !== 'undefined') {
      try {
        const oc = new OffscreenCanvas(w, h);
        const ctx = oc.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, w, h);
          return await oc.convertToBlob({ type: 'image/png' });
        }
      } catch {
        return null;
      }
    }
    try {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, w, h);
      return await new Promise((resolve) => c.toBlob((b) => resolve(b), 'image/png'));
    } catch {
      return null;
    }
  };

  // --- Toast helper (non-intrusive, never exposes URLs) ---
  let toastEl = null;
  let toastTimer = null;
  const showToast = (message, isError) => {
    try {
      if (toastTimer) clearTimeout(toastTimer);
      if (!toastEl || !toastEl.isConnected) {
        toastEl = document.createElement('div');
        toastEl.setAttribute('data-chud-dots-toast', '1');
        Object.assign(toastEl.style, {
          position: 'fixed',
          top: '14px',
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: '2147483647',
          pointerEvents: 'none',
          padding: '6px 14px',
          borderRadius: '9999px',
          fontSize: '12px',
          fontWeight: '500',
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          letterSpacing: '0.01em',
          boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
          backdropFilter: 'blur(10px)',
          transition: 'opacity 140ms ease',
          opacity: '0',
        });
        (document.body || document.documentElement).appendChild(toastEl);
      }
      toastEl.textContent = String(message || '');
      toastEl.style.background = isError ? 'rgba(127, 29, 29, 0.92)' : 'rgba(15, 19, 28, 0.92)';
      toastEl.style.color = isError ? '#fecaca' : '#f8fafc';
      toastEl.style.border = isError ? '1px solid rgba(248, 113, 113, 0.4)' : '1px solid rgba(255, 255, 255, 0.16)';
      requestAnimationFrame(() => {
        if (toastEl) toastEl.style.opacity = '1';
      });
      toastTimer = setTimeout(() => {
        if (toastEl) {
          toastEl.style.opacity = '0';
          const el = toastEl;
          setTimeout(() => {
            if (el === toastEl && el.style.opacity === '0') {
              el.remove();
              toastEl = null;
            }
          }, 180);
        }
      }, 1700);
    } catch {
      // ignore
    }
  };

  // --- Context-menu hit-test helpers ---
  const isInsideLightboxContainer = (el) => {
    if (!el || !el.closest) return false;
    if (el.closest('[role="dialog"], [aria-modal="true"], dialog[open]')) return true;
    let cur = el.parentElement;
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    for (let depth = 0; cur && depth < 8; depth++, cur = cur.parentElement) {
      const s = getComputedStyle(cur);
      if (s.position === 'fixed') {
        const r = cur.getBoundingClientRect();
        if (r.width >= vw * 0.65 && r.height >= vh * 0.65) return true;
      }
    }
    return false;
  };

  const isSmallCircularAvatar = (img, rect) => {
    const maxDim = Math.max(rect.width, rect.height);
    if (maxDim > 72) return false;
    const alt = (img.getAttribute('alt') || '').trim();
    if (/\\b(avatar|profile|user\\s+icon|logo)\\b/i.test(alt)) return true;
    const s = getComputedStyle(img);
    const br = parseFloat(s.borderTopLeftRadius || '0');
    const ratio = rect.width > 0 && rect.height > 0 ? Math.max(rect.width / rect.height, rect.height / rect.width) : 1;
    if (ratio <= 1.15 && (s.borderTopLeftRadius.includes('%') ? br >= 45 : br >= maxDim * 0.45)) {
      return true;
    }
    return false;
  };

  const isImageLikeHref = (href) => {
    if (!href) return true;
    try {
      const u = new URL(href, location.href);
      if (u.hash && u.origin === location.origin && u.pathname === location.pathname) return true;
      if (u.hostname.endsWith('.oaiusercontent.com') || u.hostname === 'oaiusercontent.com') return true;
      if (u.hostname === 'chatgpt.com' && /\\/backend-api\\/(estuary|files)\\//i.test(u.pathname)) return true;
      return /\\.(png|jpe?g|webp|gif|bmp|avif)(\\?|$)/i.test(u.pathname);
    } catch {
      return false;
    }
  };

  const isEligibleCopyImage = (im) => {
    if (!im || im.tagName !== 'IMG') return false;
    const s = getComputedStyle(im);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    const rect = im.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    const inLb = isInsideLightboxContainer(im);
    if (!inLb && im.naturalWidth > 0 && im.naturalWidth < 24 && im.naturalHeight < 24) return false;
    if (!inLb && isSmallCircularAvatar(im, rect)) return false;
    const src = im.currentSrc || im.src || '';
    return Boolean(src);
  };

  // --- Helpers called ONLY by DotsService main process for context-menu & Copy image ---
  const hitTestImageAt = (cssX, cssY) => {
    // 1. Check elements directly under pointer in top-to-bottom paint order (penetrates transparent wrappers/overlays)
    const pointEls = document.elementsFromPoint(cssX, cssY);
    let hitImg = null;
    for (const el of pointEls) {
      if (isEligibleCopyImage(el)) {
        hitImg = el;
        break;
      }
    }

    // 2. Fallback: find visible <img> whose bounding box covers (cssX, cssY), preferring open lightbox images
    if (!hitImg) {
      let bestScore = -1;
      for (const im of document.querySelectorAll('img')) {
        if (!isEligibleCopyImage(im)) continue;
        const r = im.getBoundingClientRect();
        if (cssX < r.left || cssX > r.right || cssY < r.top || cssY > r.bottom) continue;
        const inLb = isInsideLightboxContainer(im);
        if (!inLb && (r.width < 24 || r.height < 24)) continue;
        const score = (inLb ? 1e9 : 0) + r.width * r.height;
        if (score > bestScore) {
          bestScore = score;
          hitImg = im;
        }
      }
    }

    if (!hitImg) return { found: false };
    const src = hitImg.currentSrc || hitImg.src || '';
    if (!src) return { found: false };

    const inLightbox = isInsideLightboxContainer(hitImg);
    const baseKey = deriveBaseAssetKey(src);
    const srcsetBest = pickBestSrcsetUrl(hitImg.srcset);
    const parentLink = hitImg.closest('a[href]');
    const linkHref = parentLink ? parentLink.href : '';
    const linkImageHref = linkHref && isImageLikeHref(linkHref) && /^https?:/i.test(linkHref) ? linkHref : '';

    // Prefer highest-resolution known URL without mutating signed query params
    let bestUrl = src;
    if (srcsetBest) {
      bestUrl = srcsetBest;
    } else if (linkImageHref && !inLightbox) {
      bestUrl = linkImageHref;
    }

    return {
      found: true,
      src,
      bestUrl,
      baseAssetKey: baseKey,
      naturalWidth: hitImg.naturalWidth || 0,
      naturalHeight: hitImg.naturalHeight || 0,
      inLightbox,
      hasCachedBlob: false,
      isBlobOrData: /^(blob:|data:image\\/)/i.test(bestUrl) || /^(blob:|data:image\\/)/i.test(src),
    };
  };

  const blobToBase64 = (blob) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        if (idx === -1) return reject(new Error('invalid-data-url'));
        resolve(res.slice(idx + 1));
      };
      reader.onerror = () => reject(new Error('read-failed'));
      reader.readAsDataURL(blob);
    });

  const readImageForClipboard = async (baseAssetKey, preferredUrl, allowCanvasFallback) => {
    try {
      // 1. Local blob: or data:image/ URL (can only be read inside renderer, zero network)
      if (preferredUrl && /^(blob:|data:image\\/)/i.test(preferredUrl)) {
        const resp = await fetch(preferredUrl);
        const rawBlob = await resp.blob();
        const ready = await blobToPngOrOriginal(rawBlob);
        const base64 = await blobToBase64(ready.blob);
        return { ok: true, base64, width: ready.width, height: ready.height, format: ready.format, source: 'renderer-local' };
      }

      // 2. Canvas export from already-loaded non-tainted <img> in DOM (zero network)
      if (allowCanvasFallback) {
        const matchingImgs = Array.from(document.querySelectorAll('img')).filter((im) => {
          if (!im.complete || !(im.naturalWidth > 0 && im.naturalHeight > 0)) return false;
          const s = im.currentSrc || im.src || '';
          if (preferredUrl && s === preferredUrl) return true;
          return Boolean(baseAssetKey && deriveBaseAssetKey(s) === baseAssetKey);
        });
        matchingImgs.sort((a, b) => (b.naturalWidth * b.naturalHeight) - (a.naturalWidth * a.naturalHeight));
        for (const im of matchingImgs) {
          const blob = await exportImgToBlobNoNetwork(im);
          if (blob) {
            const base64 = await blobToBase64(blob);
            return { ok: true, base64, width: im.naturalWidth, height: im.naturalHeight, format: 'png', source: 'renderer-canvas' };
          }
        }
      }
      return { ok: false };
    } catch {
      return { ok: false };
    }
  };

  const decodeBytesToPngBase64 = async (base64, mimeType) => {
    try {
      const bin = atob(base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: mimeType || 'application/octet-stream' });
      const ready = await blobToPngOrOriginal(blob);
      const outBase64 = await blobToBase64(ready.blob);
      return { ok: true, base64: outBase64, width: ready.width, height: ready.height, format: ready.format };
    } catch {
      return { ok: false };
    }
  };

  /**
   * Targeted Chromium < 139 polyfill for Chromium Issue 420748301:
   * "Calling img.decode() is blocked by startViewTransition".
   *
   * In Chromium 130 (Electron 33), HTMLImageElement.prototype.decode() waits on BeginMainFrame
   * while document.startViewTransition() holds ScopedPauseRendering, creating a 4,000ms circular
   * deadlock until Blink aborts the transition with TimeoutError. External Chrome 139+ has the
   * engine fix so the same image preview opens immediately.
   *
   * While a ViewTransition is active (or starts while an img.decode() is in flight), resolve
   * img.decode() using off-main-thread createImageBitmap() instead of waiting on the paused
   * BeginMainFrame commit, preserving ChatGPT's native viewer and ViewTransition animation.
   */
  const installViewTransitionDecodeFix = () => {
    try {
      const uaMatch = /Chrome\\/(\\d+)\\./.exec(navigator.userAgent || '');
      const chromeMajor = uaMatch ? Number(uaMatch[1]) : 0;
      if (!(chromeMajor > 0 && chromeMajor < 139)) return false;

      const docProto = typeof Document !== 'undefined' ? Document.prototype : null;
      const vtTarget = docProto && typeof docProto.startViewTransition === 'function'
        ? docProto
        : (typeof document !== 'undefined' && typeof document.startViewTransition === 'function' ? document : null);
      const imgProto = typeof HTMLImageElement !== 'undefined' ? HTMLImageElement.prototype : null;
      if (!vtTarget || !imgProto || typeof imgProto.decode !== 'function') return false;
      if (vtTarget.startViewTransition.__chudVtDecodeFix && imgProto.decode.__chudVtDecodeFix) return true;

      let activeViewTransitions = 0;
      const pendingDecodes = new Set();

      const makeEncodingError = () => {
        try {
          return new DOMException('The source image cannot be decoded.', 'EncodingError');
        } catch {
          const e = new Error('The source image cannot be decoded.');
          e.name = 'EncodingError';
          return e;
        }
      };

      const unblockedDecode = (el) => {
        if (!el || (!el.currentSrc && !el.src)) {
          return Promise.reject(makeEncodingError());
        }
        const decodeLoaded = () => {
          if (!(el.naturalWidth > 0)) {
            return Promise.reject(makeEncodingError());
          }
          if (typeof createImageBitmap === 'function') {
            return createImageBitmap(el).then(
              (bmp) => {
                try { bmp.close(); } catch {}
              },
              (err) => {
                if (el.complete && el.naturalWidth > 0 && el.naturalHeight > 0) return;
                throw err;
              }
            );
          }
          return Promise.resolve();
        };
        if (el.complete) return decodeLoaded();
        return new Promise((resolve, reject) => {
          let finished = false;
          const cleanup = () => {
            el.removeEventListener('load', onLoad);
            el.removeEventListener('error', onError);
          };
          const onLoad = () => {
            if (finished) return;
            finished = true;
            cleanup();
            decodeLoaded().then(resolve, reject);
          };
          const onError = () => {
            if (finished) return;
            finished = true;
            cleanup();
            reject(makeEncodingError());
          };
          el.addEventListener('load', onLoad, { once: true });
          el.addEventListener('error', onError, { once: true });
          if (el.complete) {
            if (el.naturalWidth > 0) onLoad();
            else onError();
          }
        });
      };

      const origStartVT = vtTarget.startViewTransition;
      const origDecode = imgProto.decode;

      const patchedStartVT = function (...args) {
        activeViewTransitions += 1;
        if (pendingDecodes.size > 0) {
          for (const entry of Array.from(pendingDecodes)) {
            try { entry.unblock(); } catch {}
          }
        }
        let released = false;
        let safetyTimer = 0;
        const release = () => {
          if (released) return;
          released = true;
          if (safetyTimer) clearTimeout(safetyTimer);
          activeViewTransitions = Math.max(0, activeViewTransitions - 1);
        };
        safetyTimer = setTimeout(release, 5000);
        try {
          const vt = origStartVT.apply(this, args);
          if (vt && vt.ready && typeof vt.ready.then === 'function') {
            vt.ready.then(release, release);
          } else if (vt && vt.finished && typeof vt.finished.then === 'function') {
            vt.finished.then(release, release);
          } else {
            release();
          }
          if (vt && vt.finished && typeof vt.finished.then === 'function') {
            vt.finished.then(release, release);
          }
          return vt;
        } catch (err) {
          release();
          throw err;
        }
      };
      patchedStartVT.__chudVtDecodeFix = true;

      const patchedDecode = function (...args) {
        if (!(this instanceof HTMLImageElement)) {
          return origDecode.apply(this, args);
        }
        if (activeViewTransitions > 0) {
          return unblockedDecode(this);
        }
        const el = this;
        const nativePromise = origDecode.apply(el, args);
        return new Promise((resolve, reject) => {
          let settled = false;
          const entry = {
            unblock() {
              if (settled) return;
              pendingDecodes.delete(entry);
              unblockedDecode(el).then(
                () => {
                  if (!settled) { settled = true; resolve(); }
                },
                (err) => {
                  if (!settled) { settled = true; reject(err); }
                }
              );
            },
          };
          pendingDecodes.add(entry);
          nativePromise.then(
            () => {
              pendingDecodes.delete(entry);
              if (!settled) { settled = true; resolve(); }
            },
            (err) => {
              pendingDecodes.delete(entry);
              if (!settled) { settled = true; reject(err); }
            }
          );
        });
      };
      patchedDecode.__chudVtDecodeFix = true;

      vtTarget.startViewTransition = patchedStartVT;
      imgProto.decode = patchedDecode;
      return true;
    } catch {
      return false;
    }
  };

  const vtDecodeFixInstalled = installViewTransitionDecodeFix();

  Object.defineProperty(window, KEY, {
    value: Object.freeze({
      installed: true,
      vtDecodeFixInstalled,
      hitTestImageAt,
      readImageForClipboard,
      decodeBytesToPngBase64,
      showToast,
    }),
    configurable: false,
    enumerable: false,
    writable: false,
  });
  return true;
})()`;
}

/**
 * Passive, zero-overhead, privacy-safe click-to-viewer profiler installed on https://chatgpt.com/dots*.
 * Never prevents default, never mutates the page DOM/styles, and never logs raw URLs, query params,
 * auth signatures, or chat text — only numeric stage timings, pixel sizes, and sanitized resource kinds.
 */
export function buildInstallDotsPerfProfilerJs(): string {
  return `(() => {
  const KEY = ${JSON.stringify(DOTS_PERF_PROFILER_GLOBAL)};
  const PREFIX = ${JSON.stringify(DOTS_PERF_LOG_PREFIX)};
  if (window[KEY] && window[KEY].installed) return true;

  const r1 = (n) => Math.round(n * 10) / 10;
  const sanitizeErr = (err) => {
    const raw = err && typeof err === 'object'
      ? ((err.name ? String(err.name) + ': ' : '') + String(err.message || err))
      : String(err || '');
    return raw.replace(/(?:https?|blob|data):\\S+/gi, '<url>').slice(0, 140);
  };

  // Passive spy on document.startViewTransition (calls native method untouched, records timings & errors only)
  const vtHistory = [];
  if (typeof document.startViewTransition === 'function' && !document.startViewTransition.__chudPerfSpy) {
    const origStartVT = document.startViewTransition;
    const spiedStartVT = function (...args) {
      const rec = {
        t: performance.now(),
        argType: typeof args[0],
        types: args[0] && typeof args[0] === 'object' && Array.isArray(args[0].types)
          ? args[0].types.slice(0, 6).map((x) => String(x).slice(0, 32))
          : [],
        vis: document.visibilityState,
        hidden: Boolean(document.hidden),
        focus: typeof document.hasFocus === 'function' ? document.hasFocus() : null,
        cbStartT: -1,
        cbRet: '',
        cbDoneT: -1,
        cbDoneErr: '',
        readyT: -1,
        readyErr: '',
        finT: -1,
        finErr: '',
      };
      vtHistory.push(rec);
      if (vtHistory.length > 16) vtHistory.shift();

      let callArgs = args;
      if (typeof args[0] === 'function') {
        const origCb = args[0];
        callArgs = [
          function (...cbArgs) {
            rec.cbStartT = performance.now();
            try {
              const ret = origCb.apply(this, cbArgs);
              rec.cbRet = ret && typeof ret.then === 'function' ? 'promise' : 'sync';
              return ret;
            } catch (err) {
              rec.cbRet = 'throw';
              rec.cbDoneErr = sanitizeErr(err);
              throw err;
            }
          },
          ...args.slice(1),
        ];
      }

      const vt = origStartVT.apply(this, callArgs);
      try {
        if (vt && vt.updateCallbackDone && typeof vt.updateCallbackDone.then === 'function') {
          vt.updateCallbackDone.then(
            () => { rec.cbDoneT = performance.now(); },
            (err) => { rec.cbDoneT = performance.now(); rec.cbDoneErr = sanitizeErr(err); }
          );
        }
        if (vt && vt.ready && typeof vt.ready.then === 'function') {
          vt.ready.then(
            () => { rec.readyT = performance.now(); },
            (err) => { rec.readyT = performance.now(); rec.readyErr = sanitizeErr(err); }
          );
        }
        if (vt && vt.finished && typeof vt.finished.then === 'function') {
          vt.finished.then(
            () => { rec.finT = performance.now(); },
            (err) => { rec.finT = performance.now(); rec.finErr = sanitizeErr(err); }
          );
        }
      } catch {}
      return vt;
    };
    try {
      spiedStartVT.__chudPerfSpy = true;
      document.startViewTransition = spiedStartVT;
    } catch {}
  }

  // Passive spy on HTMLImageElement.prototype.decode
  const decodeHistory = [];
  if (
    typeof HTMLImageElement !== 'undefined' &&
    HTMLImageElement.prototype &&
    typeof HTMLImageElement.prototype.decode === 'function' &&
    !HTMLImageElement.prototype.decode.__chudPerfSpy
  ) {
    const origDecode = HTMLImageElement.prototype.decode;
    const spiedDecode = function (...args) {
      const rec = {
        t: performance.now(),
        doneT: -1,
        complete: Boolean(this && this.complete),
        natW: (this && this.naturalWidth) || 0,
        natH: (this && this.naturalHeight) || 0,
        src: (this && (this.currentSrc || this.src)) || '',
        err: '',
      };
      decodeHistory.push(rec);
      if (decodeHistory.length > 24) decodeHistory.shift();
      const p = origDecode.apply(this, args);
      if (p && typeof p.then === 'function') {
        p.then(
          () => { rec.doneT = performance.now(); },
          (err) => { rec.doneT = performance.now(); rec.err = sanitizeErr(err); }
        );
      }
      return p;
    };
    try {
      spiedDecode.__chudPerfSpy = true;
      HTMLImageElement.prototype.decode = spiedDecode;
    } catch {}
  }

  const recentRejections = [];
  window.addEventListener('unhandledrejection', (ev) => {
    recentRejections.push({ t: performance.now(), msg: sanitizeErr(ev && ev.reason) });
    if (recentRejections.length > 12) recentRejections.shift();
  });

  const classifySrc = (raw) => {
    if (!raw || typeof raw !== 'string') return 'none';
    if (/^blob:/i.test(raw)) return 'blob';
    if (/^data:/i.test(raw)) return 'data';
    try {
      const u = new URL(raw, location.href);
      const h = u.hostname.toLowerCase();
      const p = u.pathname.toLowerCase();
      if (h === 'chatgpt.com' && p.includes('/estuary/')) return 'estuary';
      if (h === 'chatgpt.com' && p.includes('/files/')) return 'cgpt-file';
      if (h === 'oaiusercontent.com' || h.endsWith('.oaiusercontent.com')) return 'oai';
      return 'other-http';
    } catch {
      return 'invalid';
    }
  };

  const classifyResource = (name, initiatorType) => {
    try {
      const u = new URL(name, location.href);
      const h = u.hostname.toLowerCase();
      const p = u.pathname.toLowerCase();
      if (p.endsWith('.wasm')) return 'wasm';
      if (p.endsWith('.js') || p.endsWith('.mjs') || initiatorType === 'script') return 'script';
      if (p.endsWith('.css') || initiatorType === 'css') return 'css';
      if (h === 'chatgpt.com' && p.includes('/estuary/')) return 'img-estuary';
      if (h === 'oaiusercontent.com' || h.endsWith('.oaiusercontent.com')) return 'img-oai';
      if (h === 'chatgpt.com' && p.includes('/backend-api/')) {
        const seg = p.split('/').filter(Boolean).slice(0, 3).join('/');
        return 'api:' + seg;
      }
      if (initiatorType === 'img' || /\\.(png|jpe?g|webp|avif|gif)$/.test(p)) return 'img-other';
      return initiatorType || 'other';
    } catch {
      return initiatorType || 'other';
    }
  };

  const deriveSafeKey = (raw) => {
    try {
      const enhancer = window[${JSON.stringify(DOTS_IMAGE_ENHANCER_GLOBAL)}];
      if (enhancer && typeof enhancer.hitTestImageAt === 'function') {
        // lightweight inline hash matching asset identity without exposing URLs
      }
    } catch {}
    if (!raw) return 'none';
    if (/^blob:/i.test(raw)) return 'blob:' + raw.length;
    if (/^data:/i.test(raw)) return 'data:' + raw.length;
    try {
      const u = new URL(raw, location.href);
      if (u.hostname === 'chatgpt.com' && u.pathname.includes('/estuary/')) {
        const id = (u.searchParams.get('id') || '').slice(0, 20);
        if (id) return 'est:' + id;
      }
      let h = 2166136261;
      const s = u.origin + u.pathname;
      for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
      return 'k:' + (h >>> 0).toString(16);
    } catch {
      return 'k:err';
    }
  };

  const findClickedInlineImg = (target) => {
    if (!target || !(target instanceof Element)) return null;
    if (target.closest('[role="dialog"], [aria-modal="true"], dialog[open]')) return null;
    let img = target.tagName === 'IMG' ? target : null;
    if (!img) {
      const btn = target.closest('button, a, [role="button"]');
      if (btn) {
        const imgs = btn.querySelectorAll('img');
        if (imgs.length === 1) img = imgs[0];
      }
    }
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width < 48 || rect.height < 48) return null;
    return { img, rect };
  };

  const findVisibleViewerRoot = () => {
    const dialogs = document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog[open]');
    for (let i = dialogs.length - 1; i >= 0; i--) {
      const d = dialogs[i];
      const r = d.getBoundingClientRect();
      if (r.width >= 200 && r.height >= 200) return d;
    }
    // Fallback: fullscreen fixed overlay containing a large img or canvas
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const candidates = document.querySelectorAll('body > div, #__next > div');
    for (let i = candidates.length - 1; i >= 0; i--) {
      const el = candidates[i];
      const r = el.getBoundingClientRect();
      if (r.width >= vw * 0.75 && r.height >= vh * 0.75) {
        const s = getComputedStyle(el);
        if (s.position === 'fixed' && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0) {
          if (el.querySelector('canvas, img')) return el;
        }
      }
    }
    return null;
  };

  const assetOpenCounts = new Map();
  let lastPointerDown = { t: 0, img: null };
  let activeRunCleanup = null;

  window.addEventListener('pointerdown', (e) => {
    const hit = findClickedInlineImg(e.target);
    if (hit) lastPointerDown = { t: performance.now(), img: hit.img };
  }, { capture: true, passive: true });

  window.addEventListener('click', (e) => {
    const hit = findClickedInlineImg(e.target);
    if (!hit) return;

    if (activeRunCleanup) {
      try { activeRunCleanup('superseded'); } catch {}
      activeRunCleanup = null;
    }

    const tClick = performance.now();
    const ptrDelta = lastPointerDown.img === hit.img && tClick - lastPointerDown.t < 1500
      ? r1(tClick - lastPointerDown.t)
      : -1;

    const clickedImg = hit.img;
    const clickedSrc = clickedImg.currentSrc || clickedImg.src || '';
    const assetKey = deriveSafeKey(clickedSrc);
    const openSeq = (assetOpenCounts.get(assetKey) || 0) + 1;
    assetOpenCounts.set(assetKey, openSeq);

    const resBeforeCount = performance.getEntriesByType('resource').length;

    const uaChrome = /Chrome\\/([0-9.]+)/.exec(navigator.userAgent || '');
    const report = {
      openSeq,
      assetKey,
      ptrToClickMs: ptrDelta,
      env: {
        vis: document.visibilityState,
        hidden: Boolean(document.hidden),
        focus: typeof document.hasFocus === 'function' ? document.hasFocus() : null,
        dpr: window.devicePixelRatio || 1,
        w: window.innerWidth || 0,
        h: window.innerHeight || 0,
        chrome: uaChrome ? uaChrome[1] : '',
        hasVT: typeof document.startViewTransition === 'function',
        vtFix: Boolean(window[${JSON.stringify(DOTS_IMAGE_ENHANCER_GLOBAL)}] && window[${JSON.stringify(DOTS_IMAGE_ENHANCER_GLOBAL)}].vtDecodeFixInstalled),
        anims: typeof document.getAnimations === 'function' ? document.getAnimations().length : -1,
        renderBlockers: document.querySelectorAll('[blocking="render"]').length,
      },
      clicked: {
        natW: clickedImg.naturalWidth || 0,
        natH: clickedImg.naturalHeight || 0,
        rectW: Math.round(hit.rect.width),
        rectH: Math.round(hit.rect.height),
        complete: Boolean(clickedImg.complete),
        decoding: clickedImg.decoding || '',
        loading: clickedImg.loading || '',
        hasSrcset: Boolean(clickedImg.srcset),
        srcKind: classifySrc(clickedSrc),
      },
      stages: {
        clickCaptureToBubbleMs: -1,
        microtaskMs: -1,
        timeout0Ms: -1,
        firstRafMs: -1,
        dialogMountMs: -1,
        mediaMountMs: -1,
        mediaReadyMs: -1,
        visiblePaintMs: -1,
      },
      stalls: {
        frames: 0,
        maxRafGapMs: 0,
        totalStallMs: 0,
        rafGaps: [],
        longTasks: [],
        eventTimings: [],
      },
      vtCalls: [],
      decodeCalls: [],
      rejections: [],
      mutations: { batches: 0, addedNodes: 0 },
      resources: [],
      viewer: null,
      reason: '',
    };

    const onBubbleClick = (ev) => {
      if (ev === e) {
        report.stages.clickCaptureToBubbleMs = r1(performance.now() - tClick);
        window.removeEventListener('click', onBubbleClick, false);
      }
    };
    window.addEventListener('click', onBubbleClick, false);

    queueMicrotask(() => {
      report.stages.microtaskMs = r1(performance.now() - tClick);
    });
    setTimeout(() => {
      report.stages.timeout0Ms = r1(performance.now() - tClick);
    }, 0);

    let done = false;
    let rafId = 0;
    let lastRafT = tClick;
    let settleTimer = null;
    let hardTimer = null;
    let ltObs = null;
    let evObs = null;
    let mo = null;
    let trackedViewerRoot = null;
    let waitingVisibleRaf = false;

    try {
      ltObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.startTime + entry.duration < tClick - 5) continue;
          if (report.stalls.longTasks.length < 25) {
            report.stalls.longTasks.push({
              atMs: r1(entry.startTime - tClick),
              durMs: r1(entry.duration),
              name: entry.name,
            });
          }
        }
      });
      ltObs.observe({ type: 'longtask', buffered: false });
    } catch {}

    try {
      evObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.name !== 'click' && entry.name !== 'pointerup' && entry.name !== 'pointerdown') continue;
          if (entry.startTime < tClick - 1500) continue;
          if (report.stalls.eventTimings.length < 10) {
            report.stalls.eventTimings.push({
              name: entry.name,
              atMs: r1(entry.startTime - tClick),
              inDelayMs: r1(entry.processingStart - entry.startTime),
              procMs: r1(entry.processingEnd - entry.processingStart),
              durMs: r1(entry.duration),
            });
          }
        }
      });
      evObs.observe({ type: 'event', durationThreshold: 16, buffered: false });
    } catch {}

    const checkViewerMedia = (root) => {
      if (!root || !root.isConnected) return false;
      const imgs = root.querySelectorAll('img');
      const canvases = root.querySelectorAll('canvas');
      let foundMedia = false;
      let readyMedia = false;

      for (const cv of canvases) {
        const r = cv.getBoundingClientRect();
        if (r.width >= 60 && r.height >= 60) {
          foundMedia = true;
          if (cv.width > 0 && cv.height > 0) readyMedia = true;
        }
      }
      for (const im of imgs) {
        const r = im.getBoundingClientRect();
        if (r.width >= 60 && r.height >= 60) {
          foundMedia = true;
          if (im.complete && im.naturalWidth > 0) {
            const op = Number(getComputedStyle(im).opacity);
            if (op > 0) readyMedia = true;
          }
        }
      }

      const nowRel = r1(performance.now() - tClick);
      if (foundMedia && report.stages.mediaMountMs < 0) {
        report.stages.mediaMountMs = nowRel;
      }
      if (readyMedia && report.stages.mediaReadyMs < 0) {
        report.stages.mediaReadyMs = nowRel;
        if (!waitingVisibleRaf) {
          waitingVisibleRaf = true;
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              if (done) return;
              report.stages.visiblePaintMs = r1(performance.now() - tClick);
              settleTimer = setTimeout(() => finish('visible'), 650);
            });
          });
        }
      }
      return readyMedia;
    };

    const inspectViewerOnce = () => {
      const root = trackedViewerRoot && trackedViewerRoot.isConnected ? trackedViewerRoot : findVisibleViewerRoot();
      const domTotal = document.getElementsByTagName('*').length;
      if (!root) return { found: false, domTotal };

      const viewerEls = root.getElementsByTagName('*');
      const media = [];
      for (const im of root.querySelectorAll('img')) {
        const r = im.getBoundingClientRect();
        if (r.width < 16 || r.height < 16) continue;
        const s = getComputedStyle(im);
        const imSrc = im.currentSrc || im.src || '';
        media.push({
          tag: 'IMG',
          natW: im.naturalWidth || 0,
          natH: im.naturalHeight || 0,
          rectW: Math.round(r.width),
          rectH: Math.round(r.height),
          sameSrc: Boolean(imSrc && imSrc === clickedSrc),
          sameAsset: deriveSafeKey(imSrc) === assetKey,
          srcKind: classifySrc(imSrc),
          complete: Boolean(im.complete),
          decoding: im.decoding || '',
          filter: s.filter !== 'none' ? s.filter : '',
          opacity: s.opacity,
        });
      }
      for (const cv of root.querySelectorAll('canvas')) {
        const r = cv.getBoundingClientRect();
        const s = getComputedStyle(cv);
        media.push({
          tag: 'CANVAS',
          w: cv.width,
          h: cv.height,
          rectW: Math.round(r.width),
          rectH: Math.round(r.height),
          filter: s.filter !== 'none' ? s.filter : '',
          opacity: s.opacity,
        });
      }

      const heavyEffects = [];
      const scanMax = Math.min(viewerEls.length, 300);
      for (let i = 0; i < scanMax; i++) {
        const el = viewerEls[i];
        const s = getComputedStyle(el);
        const hasBf = s.backdropFilter && s.backdropFilter !== 'none';
        const hasF = s.filter && s.filter !== 'none';
        if (hasBf || hasF) {
          const r = el.getBoundingClientRect();
          if (r.width >= 40 && r.height >= 40 && heavyEffects.length < 12) {
            heavyEffects.push({
              tag: el.tagName,
              w: Math.round(r.width),
              h: Math.round(r.height),
              bf: hasBf ? s.backdropFilter : '',
              f: hasF ? s.filter : '',
              wc: s.willChange !== 'auto' ? s.willChange : '',
              pos: s.position,
            });
          }
        }
      }
      // Also check root itself
      const rs = getComputedStyle(root);
      if ((rs.backdropFilter && rs.backdropFilter !== 'none') || (rs.filter && rs.filter !== 'none')) {
        const rr = root.getBoundingClientRect();
        heavyEffects.unshift({
          tag: 'ROOT:' + root.tagName,
          w: Math.round(rr.width),
          h: Math.round(rr.height),
          bf: rs.backdropFilter !== 'none' ? rs.backdropFilter : '',
          f: rs.filter !== 'none' ? rs.filter : '',
          wc: rs.willChange !== 'auto' ? rs.willChange : '',
          pos: rs.position,
        });
      }

      return {
        found: true,
        domTotal,
        viewerNodes: viewerEls.length,
        viewerRole: root.getAttribute('role') || root.tagName,
        media,
        heavyEffects,
      };
    };

    const finish = (reason) => {
      if (done) return;
      done = true;
      report.reason = reason;
      if (rafId) cancelAnimationFrame(rafId);
      if (settleTimer) clearTimeout(settleTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (ltObs) try { ltObs.disconnect(); } catch {}
      if (evObs) try { evObs.disconnect(); } catch {}
      if (mo) try { mo.disconnect(); } catch {}
      window.removeEventListener('click', onBubbleClick, false);

      try {
        for (const v of vtHistory) {
          if (v.t < tClick - 100) continue;
          report.vtCalls.push({
            atMs: r1(v.t - tClick),
            argType: v.argType,
            types: v.types,
            vis: v.vis,
            hidden: v.hidden,
            focus: v.focus,
            cbStartMs: v.cbStartT >= 0 ? r1(v.cbStartT - tClick) : -1,
            cbRet: v.cbRet,
            cbDoneMs: v.cbDoneT >= 0 ? r1(v.cbDoneT - tClick) : -1,
            cbDoneErr: v.cbDoneErr,
            readyMs: v.readyT >= 0 ? r1(v.readyT - tClick) : -1,
            readyErr: v.readyErr,
            finMs: v.finT >= 0 ? r1(v.finT - tClick) : -1,
            finErr: v.finErr,
          });
        }
        for (const d of decodeHistory) {
          if (d.t < tClick - 100 || report.decodeCalls.length >= 12) continue;
          report.decodeCalls.push({
            atMs: r1(d.t - tClick),
            durMs: d.doneT >= 0 ? r1(d.doneT - d.t) : -1,
            complete: d.complete,
            natW: d.natW,
            natH: d.natH,
            srcKind: classifySrc(d.src),
            err: d.err,
          });
        }
        for (const rj of recentRejections) {
          if (rj.t < tClick - 100) continue;
          report.rejections.push({ atMs: r1(rj.t - tClick), msg: rj.msg });
        }
      } catch {}

      try {
        const allRes = performance.getEntriesByType('resource');
        for (let i = resBeforeCount; i < allRes.length && report.resources.length < 10; i++) {
          const r = allRes[i];
          if (r.startTime < tClick - 50) continue;
          report.resources.push({
            kind: classifyResource(r.name, r.initiatorType),
            init: r.initiatorType || '',
            atMs: r1(r.startTime - tClick),
            respMs: r.responseStart > 0 ? r1(r.responseStart - tClick) : -1,
            endMs: r1(r.responseEnd - tClick),
            durMs: r1(r.duration),
            xfer: r.transferSize || 0,
            dec: r.decodedBodySize || 0,
            cached: r.transferSize === 0 && r.decodedBodySize > 0,
          });
        }
      } catch {}

      try {
        report.viewer = inspectViewerOnce();
      } catch {}

      try {
        console.debug(PREFIX + JSON.stringify(report));
      } catch {}
      if (activeRunCleanup === finish) activeRunCleanup = null;
    };

    activeRunCleanup = finish;

    const rootNode = document.body || document.documentElement;
    if (rootNode) {
      mo = new MutationObserver((records) => {
        if (done) return;
        report.mutations.batches += 1;
        let sawElement = false;
        for (const rec of records) {
          report.mutations.addedNodes += rec.addedNodes.length;
          if (rec.addedNodes.length > 0) sawElement = true;
        }
        if (!sawElement) return;
        if (!trackedViewerRoot || !trackedViewerRoot.isConnected) {
          const found = findVisibleViewerRoot();
          if (found) {
            trackedViewerRoot = found;
            if (report.stages.dialogMountMs < 0) {
              report.stages.dialogMountMs = r1(performance.now() - tClick);
            }
          }
        }
        if (trackedViewerRoot && report.stages.mediaReadyMs < 0) {
          checkViewerMedia(trackedViewerRoot);
        }
      });
      mo.observe(rootNode, { childList: true, subtree: true });
    }

    const onRaf = (now) => {
      if (done) return;
      report.stalls.frames += 1;
      if (report.stages.firstRafMs < 0) {
        report.stages.firstRafMs = r1(now - tClick);
      }
      const gap = now - lastRafT;
      lastRafT = now;
      if (gap > 40) {
        const rg = r1(gap);
        if (rg > report.stalls.maxRafGapMs) report.stalls.maxRafGapMs = rg;
        report.stalls.totalStallMs = r1(report.stalls.totalStallMs + rg);
        if (report.stalls.rafGaps.length < 20) {
          report.stalls.rafGaps.push({ atMs: r1(now - tClick), gapMs: rg });
        }
      }
      if (!trackedViewerRoot || !trackedViewerRoot.isConnected) {
        const found = findVisibleViewerRoot();
        if (found) {
          trackedViewerRoot = found;
          if (report.stages.dialogMountMs < 0) {
            report.stages.dialogMountMs = r1(now - tClick);
          }
        }
      }
      if (trackedViewerRoot && report.stages.mediaReadyMs < 0) {
        checkViewerMedia(trackedViewerRoot);
      }
      rafId = requestAnimationFrame(onRaf);
    };
    rafId = requestAnimationFrame(onRaf);
    hardTimer = setTimeout(() => finish('timeout'), 8500);
  }, { capture: true, passive: true });

  Object.defineProperty(window, KEY, {
    value: Object.freeze({ installed: true }),
    configurable: false,
    enumerable: false,
    writable: false,
  });
  return true;
})()`;
}
