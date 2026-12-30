import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, FileText, Maximize2, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { resolveLocalImagePath } from '../../shared/imagePath';

interface Props {
  src: string;
  alt?: string;
  className?: string;
  imgClassName?: string;
  /** Optional click handler on empty viewport area (e.g. close lightbox when not dragging). */
  onBackdropClick?: () => void;
  /** Optional caption rendered neatly above the zoom HUD. */
  caption?: string;
  /** Local file the image came from: enables Copy path in the right-click menu. */
  filePath?: string;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 12;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function rasterizeImageElementToPngDataUrl(img: HTMLImageElement | null): string | null {
  if (!img || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/png');
    return dataUrl.startsWith('data:image/png') ? dataUrl : null;
  } catch {
    return null;
  }
}

/**
 * Interactive image viewer with cursor-centered wheel zoom, drag-to-pan, double-click zoom,
 * pinch-to-zoom, keyboard shortcuts (+/-, 0), and a compact floating zoom HUD.
 */
export const ZoomableImage: React.FC<Props> = ({
  src,
  alt = 'Image preview',
  className = '',
  imgClassName = '',
  onBackdropClick,
  caption,
  filePath,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const [scale, setScale] = useState(1);
  const [tx, setTx] = useState(0);
  const [ty, setTy] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);

  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [fallbackSrc, setFallbackSrc] = useState<string | null>(null);
  const fallbackTriedRef = useRef(false);

  const resolvedFilePath = resolveLocalImagePath(filePath) || resolveLocalImagePath(src);

  useEffect(() => {
    setFallbackSrc(null);
    fallbackTriedRef.current = false;
  }, [src, resolvedFilePath]);

  const effectiveSrc = fallbackSrc || src;

  // Right-click menu: dismissed by clicks outside the menu, Escape, scroll outside, or losing focus.
  // Crucially, clicks INSIDE menuRef must NOT close the menu on capture-phase pointerdown, or the
  // menu unmounts before the button's onClick handler can fire.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      close();
    };
    const onWheel = (e: WheelEvent) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && menuRef.current) {
        const items = Array.from(
          menuRef.current.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
        );
        if (items.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const curIdx = items.findIndex((el) => el === document.activeElement);
        const nextIdx =
          e.key === 'ArrowDown'
            ? (curIdx + 1) % items.length
            : (curIdx <= 0 ? items.length - 1 : curIdx - 1);
        items[nextIdx]?.focus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', close);
    window.addEventListener('wheel', onWheel, true);
    // Move focus into the menu so Escape / Arrow keys / Enter work immediately
    menuRef.current?.focus({ preventScroll: true });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('wheel', onWheel, true);
    };
  }, [menu]);

  const flashCopied = (what: string) => {
    setCopied(what);
    window.setTimeout(() => setCopied((cur) => (cur === what ? null : cur)), 1400);
  };

  const copyImage = async () => {
    setMenu(null);
    // Main process owns the OS clipboard via Electron's clipboard.writeImage:
    // 1) local file on disk (exact original bytes), 2) src (data:, file:, public https:),
    // 3) rasterize loaded <img> to PNG data URL (handles webp/gif/bmp/svg/blob:) and send to Electron.
    let ok = false;
    const copyViaMain = window.commandDeck?.copyImage;
    if (copyViaMain) {
      const candidates: string[] = [];
      if (resolvedFilePath) candidates.push(resolvedFilePath);
      if (src && !candidates.includes(src)) candidates.push(src);
      for (const candidate of candidates) {
        try {
          if ((await copyViaMain(candidate)) === true) {
            ok = true;
            break;
          }
        } catch {
          // try next candidate
        }
      }
      if (!ok) {
        const pngDataUrl = rasterizeImageElementToPngDataUrl(imgRef.current);
        if (pngDataUrl) {
          try {
            ok = (await copyViaMain(pngDataUrl)) === true;
          } catch {
            ok = false;
          }
        }
      }
    }
    if (!ok && typeof navigator !== 'undefined' && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
      try {
        const pngDataUrl = rasterizeImageElementToPngDataUrl(imgRef.current);
        const blob = pngDataUrl
          ? await (await fetch(pngDataUrl)).blob()
          : await (await fetch(src)).blob();
        if (blob.type === 'image/png' || pngDataUrl) {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          ok = true;
        }
      } catch {
        ok = false;
      }
    }
    flashCopied(ok ? 'Image copied' : "Couldn't copy image");
  };

  const copyPath = async () => {
    setMenu(null);
    if (!resolvedFilePath) return;
    let ok = false;
    try {
      if (window.commandDeck?.copyText) {
        ok = (await window.commandDeck.copyText(resolvedFilePath)) === true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        await navigator.clipboard.writeText(resolvedFilePath);
        ok = true;
      } catch {
        ok = false;
      }
    }
    flashCopied(ok ? 'Path copied' : "Couldn't copy path");
  };

  const stateRef = useRef({ scale: 1, tx: 0, ty: 0 });
  stateRef.current = { scale, tx, ty };

  /** Mouse-drag position while a drag is in progress: written straight to the image, committed to state on release. */
  const liveDragRef = useRef<{ tx: number; ty: number } | null>(null);

  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    origTx: number;
    origTy: number;
    moved: boolean;
  }>({ active: false, pointerId: -1, startX: 0, startY: 0, origTx: 0, origTy: 0, moved: false });

  const pinchRef = useRef<{
    active: boolean;
    startDist: number;
    startScale: number;
    startTx: number;
    startTy: number;
    midX: number;
    midY: number;
  }>({ active: false, startDist: 0, startScale: 1, startTx: 0, startTy: 0, midX: 0, midY: 0 });

  // Reset zoom/pan when image source changes
  useEffect(() => {
    setScale(1);
    setTx(0);
    setTy(0);
    setNaturalSize(null);
  }, [src]);

  const resetView = useCallback(() => {
    setScale(1);
    setTx(0);
    setTy(0);
  }, []);

  /** Zooms to `nextScale`, keeping viewport coordinates `(clientX, clientY)` anchored. */
  const zoomAt = useCallback((nextScaleRaw: number, clientX?: number, clientY?: number) => {
    const el = containerRef.current;
    const { scale: curScale, tx: curTx, ty: curTy } = stateRef.current;
    const nextScale = clamp(nextScaleRaw, MIN_SCALE, MAX_SCALE);
    if (Math.abs(nextScale - curScale) < 0.0001) return;

    if (!el || clientX === undefined || clientY === undefined) {
      const ratio = nextScale / curScale;
      setScale(nextScale);
      if (nextScale <= 1.001 && nextScale >= 0.999) {
        setTx(0);
        setTy(0);
      } else {
        setTx(curTx * ratio);
        setTy(curTy * ratio);
      }
      return;
    }

    const rect = el.getBoundingClientRect();
    const px = clientX - (rect.left + rect.width / 2);
    const py = clientY - (rect.top + rect.height / 2);
    const ratio = nextScale / curScale;
    const nextTx = px - (px - curTx) * ratio;
    const nextTy = py - (py - curTy) * ratio;

    setScale(nextScale);
    if (Math.abs(nextScale - 1) < 0.01 && Math.abs(nextTx) < 8 && Math.abs(nextTy) < 8) {
      setTx(0);
      setTy(0);
    } else {
      setTx(nextTx);
      setTy(nextTy);
    }
  }, []);

  const stepZoom = useCallback(
    (factor: number) => {
      zoomAt(stateRef.current.scale * factor);
    },
    [zoomAt]
  );

  const zoomActualSize = useCallback(() => {
    const img = imgRef.current;
    if (!img || !naturalSize) return;
    const baseW = img.offsetWidth;
    if (!baseW) return;
    const targetScale = clamp(naturalSize.w / baseW, MIN_SCALE, MAX_SCALE);
    setScale(targetScale);
    setTx(0);
    setTy(0);
  }, [naturalSize]);

  // Non-passive wheel listener so wheel scrolling zooms the image cleanly without scrolling parent
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      // Trackpad pinch sets ctrlKey=true with smaller deltaY; standard mouse wheel uses larger deltaY
      const sensitivity = e.ctrlKey ? 0.008 : 0.0018;
      const factor = Math.exp(-e.deltaY * sensitivity);
      zoomAt(stateRef.current.scale * factor, e.clientX, e.clientY);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  // Keyboard shortcuts (+ / - / 0 / Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        stepZoom(1.25);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        stepZoom(1 / 1.25);
      } else if (e.key === '0') {
        e.preventDefault();
        resetView();
      } else if (e.key === 'Escape' && onBackdropClick) {
        e.preventDefault();
        e.stopPropagation();
        onBackdropClick();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [stepZoom, resetView, onBackdropClick]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') return; // Touch handled via dedicated pinch/pan handlers
    if (e.button !== 0) return;
    dragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origTx: stateRef.current.tx,
      origTy: stateRef.current.ty,
      moved: false,
    };
    if (stateRef.current.scale > 1.01) {
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(true);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) > 4) {
      d.moved = true;
      if (stateRef.current.scale > 1.01 && !e.currentTarget.hasPointerCapture(e.pointerId)) {
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        setDragging(true);
      }
    }
    if (stateRef.current.scale > 1.01 || Math.abs(d.origTx) > 0 || Math.abs(d.origTy) > 0) {
      // No React render per pointer move: move the image through its style, and commit on release
      const nx = d.origTx + dx;
      const ny = d.origTy + dy;
      liveDragRef.current = { tx: nx, ty: ny };
      const img = imgRef.current;
      if (img) {
        img.style.transition = 'none';
        img.style.transform = `translate3d(${nx}px, ${ny}px, 0) scale(${stateRef.current.scale})`;
      } else {
        setTx(nx);
        setTy(ny);
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (d.pointerId !== e.pointerId) return;
    d.active = false;
    const live = liveDragRef.current;
    liveDragRef.current = null;
    if (live) {
      setTx(live.tx);
      setTy(live.ty);
    }
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2) {
      const [a, b] = [e.touches[0], e.touches[1]];
      pinchRef.current = {
        active: true,
        startDist: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY) || 1,
        startScale: stateRef.current.scale,
        startTx: stateRef.current.tx,
        startTy: stateRef.current.ty,
        midX: (a.clientX + b.clientX) / 2,
        midY: (a.clientY + b.clientY) / 2,
      };
      dragRef.current.active = false;
    } else if (e.touches.length === 1 && stateRef.current.scale > 1.01) {
      const t = e.touches[0];
      dragRef.current = {
        active: true,
        pointerId: t.identifier,
        startX: t.clientX,
        startY: t.clientY,
        origTx: stateRef.current.tx,
        origTy: stateRef.current.ty,
        moved: false,
      };
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2 && pinchRef.current.active) {
      e.preventDefault();
      const [a, b] = [e.touches[0], e.touches[1]];
      const dist = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY) || 1;
      const midX = (a.clientX + b.clientX) / 2;
      const midY = (a.clientY + b.clientY) / 2;
      const p = pinchRef.current;
      const nextScale = clamp(p.startScale * (dist / p.startDist), MIN_SCALE, MAX_SCALE);
      const el = containerRef.current;
      if (el) {
        const rect = el.getBoundingClientRect();
        const px = p.midX - (rect.left + rect.width / 2);
        const py = p.midY - (rect.top + rect.height / 2);
        const ratio = nextScale / p.startScale;
        setScale(nextScale);
        setTx(px - (px - p.startTx) * ratio + (midX - p.midX));
        setTy(py - (py - p.startTy) * ratio + (midY - p.midY));
      } else {
        setScale(nextScale);
      }
    } else if (e.touches.length === 1 && dragRef.current.active) {
      e.preventDefault();
      const t = e.touches[0];
      const d = dragRef.current;
      const dx = t.clientX - d.startX;
      const dy = t.clientY - d.startY;
      if (Math.hypot(dx, dy) > 4) d.moved = true;
      setTx(d.origTx + dx);
      setTy(d.origTy + dy);
    }
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length < 2) pinchRef.current.active = false;
    if (e.touches.length === 0) dragRef.current.active = false;
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLImageElement>) => {
    e.stopPropagation();
    if (stateRef.current.scale > 1.05 || Math.abs(stateRef.current.tx) > 5 || Math.abs(stateRef.current.ty) > 5) {
      resetView();
    } else {
      zoomAt(2.5, e.clientX, e.clientY);
    }
  };

  const handleBackdropClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (dragRef.current.moved) {
      dragRef.current.moved = false;
      return;
    }
    if (e.target === e.currentTarget && onBackdropClick) {
      onBackdropClick();
    }
  };

  const pct = Math.round(scale * 100);
  const isZoomed = Math.abs(scale - 1) > 0.01 || Math.abs(tx) > 1 || Math.abs(ty) > 1;
  const cursorClass =
    scale > 1.01
      ? dragging
        ? 'cursor-grabbing'
        : 'cursor-grab'
      : onBackdropClick
        ? 'cursor-zoom-out'
        : 'cursor-zoom-in';

  return (
    <div
      ref={containerRef}
      onClick={handleBackdropClick}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setMenu({ x: e.clientX, y: e.clientY });
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      className={`relative flex-1 min-h-0 w-full h-full overflow-hidden flex items-center justify-center select-none touch-none ${cursorClass} ${className}`}
    >
      <img
        ref={imgRef}
        src={effectiveSrc}
        alt={alt}
        draggable={false}
        onLoad={(e) => {
          const im = e.currentTarget;
          if (im.naturalWidth && im.naturalHeight) {
            setNaturalSize({ w: im.naturalWidth, h: im.naturalHeight });
          }
        }}
        onError={() => {
          if (fallbackTriedRef.current || !resolvedFilePath || !window.commandDeck?.loadLocalImage) return;
          fallbackTriedRef.current = true;
          void window.commandDeck
            .loadLocalImage(resolvedFilePath)
            .then((url) => {
              if (url) setFallbackSrc(url);
            })
            .catch(() => {});
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (dragRef.current.moved) {
            dragRef.current.moved = false;
          }
        }}
        onDoubleClick={handleDoubleClick}
        style={{
          transform: `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`,
          transformOrigin: 'center center',
          imageRendering: scale >= 4 ? 'pixelated' : 'auto',
          transition: dragging || pinchRef.current.active ? 'none' : 'transform 80ms ease-out',
        }}
        className={`max-w-[94%] max-h-[84%] object-contain rounded-xl border border-white/15 shadow-2xl ${
          scale > 1.01 ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in'
        } ${imgClassName}`}
      />

      {menu &&
        (() => {
          const menuNode = (
            <div
              ref={menuRef}
              role="menu"
              tabIndex={-1}
              data-image-context-menu="true"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              style={{
                position: 'fixed',
                left: Math.max(8, Math.min(menu.x, window.innerWidth - 192)),
                top: Math.max(8, Math.min(menu.y, window.innerHeight - 96)),
              }}
              className="z-[700] w-[180px] py-1 rounded-lg bg-sidebar border border-white/15 shadow-2xl text-[12.5px] text-slate-100 cursor-default focus:outline-none titlebar-no-drag"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => void copyImage()}
                className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-white/10 focus:bg-white/10 focus:outline-none text-left"
              >
                <Copy className="w-3.5 h-3.5" />
                Copy image
              </button>
              {resolvedFilePath && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void copyPath()}
                  className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-white/10 focus:bg-white/10 focus:outline-none text-left"
                >
                  <FileText className="w-3.5 h-3.5" />
                  Copy path
                </button>
              )}
            </div>
          );
          return typeof document !== 'undefined' ? createPortal(menuNode, document.body) : menuNode;
        })()}
      {copied && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-30 flex items-center gap-1.5 px-3 py-1 rounded-full bg-black/80 border border-white/15 text-[12px] text-white pointer-events-none">
          <Check className="w-3.5 h-3.5 text-emerald-300" />
          {copied}
        </div>
      )}

      {/* Bottom Floating Zoom HUD */}
      <div
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20 flex flex-col items-center gap-1.5 max-w-[92%]"
      >
        {caption && (
          <div className="px-3 py-1 rounded-full bg-black/65 border border-white/10 backdrop-blur-md text-[11.5px] text-slate-300 font-mono truncate max-w-[82vw]">
            {caption}
          </div>
        )}
        <div className="flex items-center gap-1 px-2 py-1 rounded-full bg-sidebar/90 border border-white/15 shadow-2xl backdrop-blur-md text-[12px] text-slate-200">
          <button
            type="button"
            onClick={() => stepZoom(1 / 1.25)}
            disabled={scale <= MIN_SCALE + 0.01}
            className="p-1.5 rounded-full hover:bg-white/10 active:bg-white/15 disabled:opacity-35 text-slate-200 transition-colors"
            title="Zoom out (-)"
            aria-label="Zoom out"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={resetView}
            className="min-w-[52px] px-1.5 py-0.5 rounded-full hover:bg-white/10 font-mono text-[11.5px] text-white text-center transition-colors"
            title="Reset zoom to fit (0)"
          >
            {pct}%
          </button>

          <button
            type="button"
            onClick={() => stepZoom(1.25)}
            disabled={scale >= MAX_SCALE - 0.01}
            className="p-1.5 rounded-full hover:bg-white/10 active:bg-white/15 disabled:opacity-35 text-slate-200 transition-colors"
            title="Zoom in (+)"
            aria-label="Zoom in"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>

          <div className="w-px h-3.5 bg-white/15 mx-0.5" />

          {naturalSize && (
            <button
              type="button"
              onClick={zoomActualSize}
              className="px-2 py-0.5 rounded-full hover:bg-white/10 text-[11px] font-mono text-slate-300 hover:text-white transition-colors"
              title={`View actual pixel size (${naturalSize.w} × ${naturalSize.h})`}
            >
              1:1
            </button>
          )}

          {isZoomed && (
            <button
              type="button"
              onClick={resetView}
              className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/10 hover:bg-white/20 text-[11px] text-white transition-colors"
              title="Fit to view (0)"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Fit</span>
            </button>
          )}

          {naturalSize && (
            <span className="hidden sm:inline-flex items-center gap-1 pl-1.5 pr-1 text-[10.5px] font-mono text-slate-400">
              <Maximize2 className="w-2.5 h-2.5 opacity-60" />
              {naturalSize.w}×{naturalSize.h}
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
