import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, FolderOpen, MoveHorizontal, Pencil, X } from 'lucide-react';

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
  const stageRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const updateSplitFromClientX = (clientX: number) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pct = ((clientX - rect.left) / Math.max(1, rect.width)) * 100;
    setSplitPct(Math.max(0, Math.min(100, pct)));
  };

  const pickDiskImage = async (slot: 'before' | 'after') => {
    const picked = await window.commandDeck.pickFiles();
    const img = picked.find((f) => f.isImage && f.previewDataUrl);
    if (!img || !img.previewDataUrl) return;
    const item = { src: img.previewDataUrl, label: img.name };
    if (slot === 'before') setBefore(item);
    else setAfter(item);
  };

  return (
    <div className="fixed inset-x-0 top-9 bottom-0 z-[75] bg-black/90 backdrop-blur-md flex flex-col titlebar-no-drag">
      {/* Header */}
      <div className="px-4 py-2.5 border-b border-white/[0.1] bg-black/60 flex items-center justify-between gap-3 flex-wrap shrink-0">
        <div className="flex items-center gap-2">
          <MoveHorizontal className="w-4 h-4" style={{ color: 'var(--accent)' }} />
          <span className="text-[13.5px] font-semibold text-white">Before / After Compare</span>
        </div>

        {/* Slot Pickers */}
        <div className="flex items-center gap-2 flex-wrap text-[12px]">
          <div className="flex items-center gap-1.5 bg-white/[0.06] border border-white/[0.09] rounded-lg px-2 py-1">
            <span className="text-slate-400 font-semibold uppercase text-[10.5px]">Before</span>
            {gallery.length > 0 && (
              <select
                value={before?.src || ''}
                onChange={(e) => {
                  const found = gallery.find((g) => g.src === e.target.value);
                  if (found) setBefore(found);
                }}
                className="bg-transparent text-white text-[12px] max-w-[150px] focus:outline-none"
              >
                <option value="" className="bg-popover">Select image...</option>
                {gallery.map((g, i) => (
                  <option key={`${g.label}-${i}`} value={g.src} className="bg-popover">
                    {g.label}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={() => void pickDiskImage('before')}
              className="p-1 rounded hover:bg-white/10 text-slate-300 hover:text-white"
              title="Choose Before image from PC"
            >
              <FolderOpen className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              const b = before;
              setBefore(after);
              setAfter(b);
            }}
            className="p-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.14] text-slate-300 hover:text-white"
            title="Swap Before and After"
          >
            <ArrowLeftRight className="w-3.5 h-3.5" />
          </button>

          <div className="flex items-center gap-1.5 bg-white/[0.06] border border-white/[0.09] rounded-lg px-2 py-1">
            <span className="text-brand-300 font-semibold uppercase text-[10.5px]">After</span>
            {gallery.length > 0 && (
              <select
                value={after?.src || ''}
                onChange={(e) => {
                  const found = gallery.find((g) => g.src === e.target.value);
                  if (found) setAfter(found);
                }}
                className="bg-transparent text-white text-[12px] max-w-[150px] focus:outline-none"
              >
                <option value="" className="bg-popover">Select image...</option>
                {gallery.map((g, i) => (
                  <option key={`${g.label}-${i}`} value={g.src} className="bg-popover">
                    {g.label}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={() => void pickDiskImage('after')}
              className="p-1 rounded hover:bg-white/10 text-slate-300 hover:text-white"
              title="Choose After image from PC"
            >
              <FolderOpen className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {after && onAnnotate && (
            <button
              type="button"
              onClick={() => onAnnotate(after)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.15] text-[12px] text-white"
            >
              <Pencil className="w-3.5 h-3.5" />
              <span>Annotate After</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-white/15 text-slate-300 hover:text-white"
            title="Close (Esc)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Compare Stage */}
      <div className="flex-1 min-h-0 flex items-center justify-center p-6 overflow-hidden">
        {!before || !after ? (
          <div className="max-w-md w-full rounded-2xl border border-dashed border-white/20 bg-white/[0.03] p-8 text-center space-y-4">
            <MoveHorizontal className="w-8 h-8 mx-auto text-slate-400" />
            <div className="space-y-1">
              <div className="text-[14.5px] font-medium text-white">
                Pick two images to compare
              </div>
              <div className="text-[12.5px] text-slate-400">
                Choose a Before and After screenshot or render from your PC (or from this session) to drag a live split slider across them.
              </div>
            </div>
            <div className="flex items-center justify-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => void pickDiskImage('before')}
                className="px-3.5 py-2 rounded-lg bg-white/[0.09] hover:bg-white/[0.16] text-[12.5px] text-white font-medium"
              >
                {before ? `Before: ${before.label}` : 'Choose Before...'}
              </button>
              <button
                type="button"
                onClick={() => void pickDiskImage('after')}
                style={{ backgroundColor: 'var(--accent)' }}
                className="px-3.5 py-2 rounded-lg text-[12.5px] text-primary-foreground font-semibold hover:opacity-90"
              >
                {after ? `After: ${after.label}` : 'Choose After...'}
              </button>
            </div>
          </div>
        ) : (
          <div
            ref={stageRef}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              setDragging(true);
              updateSplitFromClientX(e.clientX);
            }}
            onPointerMove={(e) => {
              if (dragging) updateSplitFromClientX(e.clientX);
            }}
            onPointerUp={() => setDragging(false)}
            className="relative select-none cursor-ew-resize rounded-xl overflow-hidden border border-white/15 shadow-2xl max-w-[92vw] max-h-[78vh]"
          >
            {/* Base layer: After (full right side) */}
            <img
              src={after.src}
              alt={after.label}
              draggable={false}
              className="block max-w-[92vw] max-h-[78vh] object-contain pointer-events-none"
            />

            {/* Top clipped layer: Before (left side up to splitPct%) */}
            <div
              style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
              className="absolute inset-0 pointer-events-none"
            >
              <img
                src={before.src}
                alt={before.label}
                draggable={false}
                className="w-full h-full object-contain"
              />
            </div>

            {/* Labels */}
            <div className="absolute top-3 left-3 px-2.5 py-1 rounded-md bg-black/70 border border-white/15 text-[11.5px] font-medium text-slate-200 pointer-events-none backdrop-blur-sm">
              BEFORE · {before.label}
            </div>
            <div className="absolute top-3 right-3 px-2.5 py-1 rounded-md bg-black/70 border border-brand-400/35 text-[11.5px] font-medium text-brand-200 pointer-events-none backdrop-blur-sm">
              AFTER · {after.label}
            </div>

            {/* Vertical Divider + Handle */}
            <div
              style={{ left: `${splitPct}%` }}
              className="absolute inset-y-0 -translate-x-1/2 w-[2px] bg-white shadow-[0_0_12px_rgba(0,0,0,0.85)] pointer-events-none"
            >
              <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-slate-950/90 border-2 border-white flex items-center justify-center shadow-xl">
                <MoveHorizontal className="w-4 h-4 text-white" />
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Slider Scrubber */}
      {before && after && (
        <div className="px-6 py-2.5 border-t border-white/[0.08] bg-black/45 flex items-center justify-center gap-3 text-[12px] text-slate-400">
          <span>Before</span>
          <input
            type="range"
            min={0}
            max={100}
            step={0.5}
            value={splitPct}
            onChange={(e) => setSplitPct(Number(e.target.value))}
            className="w-64 accent-brand-400"
          />
          <span>After</span>
          <span className="font-mono text-[11.5px] text-slate-500 w-10 text-right">
            {Math.round(splitPct)}%
          </span>
        </div>
      )}
    </div>
  );
};
