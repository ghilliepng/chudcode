/**
 * Before / After slider in the same media dialog as the image preview (ported from T3 Code,
 * pingdotgg/t3code, MIT). The slider itself is Chud Code's: the frame sizes, grows with zoom and
 * scrolls like the preview's, while a press or drag on it moves the divider.
 */
import React, { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ArrowLeftRight, FolderOpen, MoveHorizontal, Pencil, X } from 'lucide-react';
import { MediaActionButton, MediaPreviewDialog, useViewerSize } from './MediaPreviewDialog';
import { fitMediaScale, mediaLimits, type ImageDimensions } from './imagePreview.logic';

export interface CompareImageItem {
  src: string;
  label: string;
}

interface Props {
  initialBefore?: CompareImageItem | null;
  initialAfter?: CompareImageItem | null;
  gallery?: CompareImageItem[];
  onClose: () => void;
  onAnnotate?: (item: CompareImageItem) => void;
}

const MAX_ZOOM = 8;
/** Height kept free under the frame for the image pickers. */
const PICKER_RESERVE = 40;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export const ImageCompareModal: React.FC<Props> = ({
  initialBefore = null,
  initialAfter = null,
  gallery = [],
  onClose,
  onAnnotate,
}) => {
  const [before, setBefore] = useState<CompareImageItem | null>(initialBefore);
  const [after, setAfter] = useState<CompareImageItem | null>(initialAfter);
  const [splitPct, setSplitPct] = useState(50);
  const [dragging, setDragging] = useState(false);
  const [natural, setNatural] = useState<ImageDimensions>({ width: 0, height: 0 });
  const [zoom, setZoom] = useState(1);
  const viewerSize = useViewerSize();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef(1);
  zoomRef.current = zoom;

  const limits = mediaLimits(viewerSize, PICKER_RESERVE);
  const fit = fitMediaScale(natural, limits, after?.src);
  const width = natural.width * fit * zoom;
  const height = natural.height * fit * zoom;

  useEffect(() => setZoom(1), [before?.src, after?.src, viewerSize]);

  const changeZoom = (next: number, point?: { x: number; y: number }) => {
    const viewport = viewportRef.current;
    const current = zoomRef.current;
    const clamped = clamp(next, 1, MAX_ZOOM);
    if (!viewport || current === clamped) return;
    const bounds = viewport.getBoundingClientRect();
    const x = point ? point.x - bounds.left : viewport.clientWidth / 2;
    const y = point ? point.y - bounds.top : viewport.clientHeight / 2;
    const anchorX = (viewport.scrollLeft + x) / current;
    const anchorY = (viewport.scrollTop + y) / current;
    const clientX = bounds.left + x;
    const clientY = bounds.top + y;
    flushSync(() => setZoom(clamped));
    zoomRef.current = clamped;
    const resized = viewport.getBoundingClientRect();
    viewport.scrollLeft = anchorX * clamped - (clientX - resized.left);
    viewport.scrollTop = anchorY * clamped - (clientY - resized.top);
  };
  const changeZoomRef = useRef(changeZoom);
  changeZoomRef.current = changeZoom;

  // As in the preview: pinch or Ctrl+wheel zooms, a plain wheel pans by scrolling
  const hasBoth = Boolean(before && after);
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.deltaY === 0) return;
      event.preventDefault();
      const delta =
        event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
      changeZoomRef.current(zoomRef.current * Math.exp(-delta * 0.01), { x: event.clientX, y: event.clientY });
    };
    viewport.addEventListener('wheel', wheel, { passive: false });
    return () => viewport.removeEventListener('wheel', wheel);
  }, [hasBoth]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if ((event.target as HTMLElement).tagName === 'SELECT') return;
    const step = event.shiftKey ? 10 : 2;
    if (event.key === 'ArrowLeft') setSplitPct((v) => clamp(v - step, 0, 100));
    else if (event.key === 'ArrowRight') setSplitPct((v) => clamp(v + step, 0, 100));
    else if (event.key === '+' || event.key === '=') changeZoom(zoom * 1.5);
    else if (event.key === '-') changeZoom(zoom / 1.5);
    else if (event.key === '0') changeZoom(1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const updateSplit = (clientX: number) => {
    const content = contentRef.current;
    if (!content) return;
    const rect = content.getBoundingClientRect();
    setSplitPct(clamp(((clientX - rect.left) / Math.max(1, rect.width)) * 100, 0, 100));
  };

  const pickDiskImage = async (slot: 'before' | 'after') => {
    const picked = await window.commandDeck.pickFiles();
    const img = picked.find((f) => f.isImage && f.previewDataUrl);
    if (!img || !img.previewDataUrl) return;
    const item = { src: img.previewDataUrl, label: img.name };
    if (slot === 'before') setBefore(item);
    else setAfter(item);
  };

  const noteSize = (img: HTMLImageElement) => {
    if (img.naturalWidth && img.naturalHeight) {
      setNatural({ width: img.naturalWidth, height: img.naturalHeight });
    }
  };

  const picker = (
    slot: 'before' | 'after',
    name: 'Before' | 'After',
    value: CompareImageItem | null,
    setValue: (item: CompareImageItem) => void
  ) => (
    <div className="t3-media-picker">
      <span>{name}</span>
      {gallery.length > 0 && (
        <select
          aria-label={`Select ${name} image`}
          value={value?.src || ''}
          onChange={(e) => {
            const found = gallery.find((g) => g.src === e.target.value);
            if (found) setValue(found);
          }}
          className="t3-media-select"
        >
          <option value="">Select...</option>
          {gallery.map((g, i) => (
            <option key={`${g.label}-${i}`} value={g.src}>
              {g.label}
            </option>
          ))}
        </select>
      )}
      <MediaActionButton label={`Choose ${name} image from PC`} tooltip onClick={() => void pickDiskImage(slot)}>
        <FolderOpen aria-hidden="true" />
      </MediaActionButton>
    </div>
  );

  return (
    <MediaPreviewDialog
      ariaLabel="Before / After image comparison"
      onClose={onClose}
      onKeyDown={onKeyDown}
      dialogDataAttr="compare"
    >
      <div className="t3-media-column">
        <div className="t3-media-header" data-lightbox-toolbar="true">
          <span className="t3-media-title">Before / After</span>
          {before && after && (
            <MediaActionButton
              label="Swap Before and After"
              tooltip
              onClick={() => {
                setBefore(after);
                setAfter(before);
              }}
            >
              <ArrowLeftRight aria-hidden="true" />
            </MediaActionButton>
          )}
          {after && onAnnotate && (
            <MediaActionButton
              data-lightbox-action="annotate"
              label="Draw on After image"
              tooltip
              onClick={() => onAnnotate(after)}
            >
              <Pencil aria-hidden="true" />
            </MediaActionButton>
          )}
          <MediaActionButton
            data-media-initial-focus="true"
            data-lightbox-close="true"
            label="Close image comparison"
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </MediaActionButton>
        </div>

        {!before || !after ? (
          <div className="t3-media-empty-panel">
            <MoveHorizontal aria-hidden="true" />
            <p>Pick two images to compare</p>
            <div>
              <button type="button" onClick={() => void pickDiskImage('before')}>
                {before ? `Before: ${before.label}` : 'Choose Before...'}
              </button>
              <button type="button" onClick={() => void pickDiskImage('after')}>
                {after ? `After: ${after.label}` : 'Choose After...'}
              </button>
            </div>
          </div>
        ) : (
          <div className="t3-compare">
            <div
              ref={viewportRef}
              data-compare-stage="true"
              data-zoom={zoom}
              tabIndex={0}
              role="region"
              aria-label="Before and After comparison"
              className="t3-zoom-viewport t3-compare-viewport"
              style={{ width: width || undefined, height: height || undefined, maxHeight: limits.height }}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                const viewport = e.currentTarget;
                const bounds = viewport.getBoundingClientRect();
                // A press on a scrollbar is the scrollbar's
                if (
                  e.clientX - bounds.left >= viewport.clientWidth ||
                  e.clientY - bounds.top >= viewport.clientHeight
                )
                  return;
                viewport.setPointerCapture(e.pointerId);
                setDragging(true);
                updateSplit(e.clientX);
              }}
              onPointerMove={(e) => {
                if (dragging) updateSplit(e.clientX);
              }}
              onPointerUp={() => setDragging(false)}
              onLostPointerCapture={() => setDragging(false)}
            >
              <div
                ref={contentRef}
                className="t3-compare-content"
                style={{ width: width || undefined, height: height || undefined }}
              >
                {/* Base layer: After (right side) */}
                <img
                  key={after.src}
                  src={after.src}
                  alt={after.label}
                  draggable={false}
                  onLoad={(e) => noteSize(e.currentTarget)}
                />
                {/* Clipped layer: Before (left of the divider) */}
                <div style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }} className="t3-compare-before">
                  <img src={before.src} alt={before.label} draggable={false} />
                </div>
                <div className="t3-compare-divider" style={{ left: `${splitPct}%` }}>
                  <div
                    role="slider"
                    tabIndex={0}
                    aria-label="Before and After split position"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(splitPct)}
                    className="t3-compare-handle"
                  >
                    <MoveHorizontal aria-hidden="true" />
                  </div>
                </div>
              </div>
            </div>
            <span className="t3-compare-badge t3-compare-badge-before">Before</span>
            <span className="t3-compare-badge t3-compare-badge-after">After</span>
          </div>
        )}

        {(gallery.length > 0 || (before && after)) && (
          <div className="t3-media-pickers">
            {picker('before', 'Before', before, setBefore)}
            {picker('after', 'After', after, setAfter)}
          </div>
        )}
      </div>
    </MediaPreviewDialog>
  );
};
