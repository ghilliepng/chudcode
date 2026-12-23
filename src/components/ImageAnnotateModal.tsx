import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Circle,
  Loader2,
  Pencil,
  Send,
  Square,
  Trash2,
  Type,
  Undo2,
  X,
} from 'lucide-react';
import type { ChatFileAttachment } from '../../shared/types';

type ToolType = 'pen' | 'arrow' | 'rect' | 'circle' | 'text';

interface Point {
  x: number; // normalized 0..1 relative to image dimensions
  y: number;
}

type AnnotationShape =
  | { kind: 'pen'; color: string; width: number; points: Point[] }
  | { kind: 'arrow'; color: string; width: number; start: Point; end: Point }
  | { kind: 'rect'; color: string; width: number; start: Point; end: Point }
  | { kind: 'circle'; color: string; width: number; start: Point; end: Point }
  | { kind: 'text'; color: string; pos: Point; text: string };

const COLORS = [
  { hex: '#ef4444', label: 'Red' },
  { hex: '#facc15', label: 'Yellow' },
  { hex: '#38bdf8', label: 'Cyan' },
  { hex: '#22c55e', label: 'Green' },
  { hex: '#ffffff', label: 'White' },
];

const WIDTHS = [
  { val: 3, label: 'Thin' },
  { val: 5, label: 'Med' },
  { val: 9, label: 'Thick' },
];

interface Props {
  src: string;
  name?: string;
  onAttach: (attachment: ChatFileAttachment) => void;
  onClose: () => void;
}

function drawShape(
  ctx: CanvasRenderingContext2D,
  shape: AnnotationShape,
  w: number,
  h: number,
  scaleFactor: number
) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (shape.kind === 'pen') {
    if (shape.points.length < 2) {
      ctx.restore();
      return;
    }
    ctx.strokeStyle = shape.color;
    ctx.lineWidth = shape.width * scaleFactor;
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 4 * scaleFactor;
    ctx.beginPath();
    ctx.moveTo(shape.points[0].x * w, shape.points[0].y * h);
    for (let i = 1; i < shape.points.length; i++) {
      ctx.lineTo(shape.points[i].x * w, shape.points[i].y * h);
    }
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (shape.kind === 'rect') {
    const x1 = shape.start.x * w;
    const y1 = shape.start.y * h;
    const x2 = shape.end.x * w;
    const y2 = shape.end.y * h;
    ctx.strokeStyle = shape.color;
    ctx.lineWidth = shape.width * scaleFactor;
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 4 * scaleFactor;
    ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
    ctx.restore();
    return;
  }

  if (shape.kind === 'circle') {
    const x1 = shape.start.x * w;
    const y1 = shape.start.y * h;
    const x2 = shape.end.x * w;
    const y2 = shape.end.y * h;
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const rx = Math.max(2, Math.abs(x2 - x1) / 2);
    const ry = Math.max(2, Math.abs(y2 - y1) / 2);
    ctx.strokeStyle = shape.color;
    ctx.lineWidth = shape.width * scaleFactor;
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 4 * scaleFactor;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (shape.kind === 'arrow') {
    const x1 = shape.start.x * w;
    const y1 = shape.start.y * h;
    const x2 = shape.end.x * w;
    const y2 = shape.end.y * h;
    const lw = shape.width * scaleFactor;
    const headLen = Math.max(14 * scaleFactor, lw * 3.8);
    const angle = Math.atan2(y2 - y1, x2 - x1);

    ctx.strokeStyle = shape.color;
    ctx.fillStyle = shape.color;
    ctx.lineWidth = lw;
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 4 * scaleFactor;

    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2 - Math.cos(angle) * headLen * 0.65, y2 - Math.sin(angle) * headLen * 0.65);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(
      x2 - headLen * Math.cos(angle - Math.PI / 6),
      y2 - headLen * Math.sin(angle - Math.PI / 6)
    );
    ctx.lineTo(
      x2 - headLen * Math.cos(angle + Math.PI / 6),
      y2 - headLen * Math.sin(angle + Math.PI / 6)
    );
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    return;
  }

  if (shape.kind === 'text' && shape.text.trim()) {
    const fontSize = Math.round(16 * scaleFactor);
    ctx.font = `600 ${fontSize}px Inter, "Segoe UI", system-ui, sans-serif`;
    const padX = 9 * scaleFactor;
    const padY = 5 * scaleFactor;
    const textW = ctx.measureText(shape.text).width;
    const boxW = textW + padX * 2;
    const boxH = fontSize + padY * 2;
    const x = Math.min(Math.max(4, shape.pos.x * w), Math.max(4, w - boxW - 4));
    const y = Math.min(Math.max(4, shape.pos.y * h - boxH / 2), Math.max(4, h - boxH - 4));

    ctx.fillStyle = 'rgba(10, 12, 18, 0.86)';
    ctx.strokeStyle = shape.color;
    ctx.lineWidth = 2 * scaleFactor;
    ctx.beginPath();
    ctx.roundRect(x, y, boxW, boxH, 6 * scaleFactor);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = shape.color === '#ffffff' ? '#ffffff' : '#f8fafc';
    ctx.textBaseline = 'middle';
    ctx.fillText(shape.text, x + padX, y + boxH / 2 + 1);
    ctx.restore();
  }
}

/** The disk path behind a file:/// URL or a plain Windows path; null for data:, blob:, http(s). */
export function toLocalPath(src: string): string | null {
  const s = (src || '').trim();
  if (/^file:\/\//i.test(s)) {
    let p = s.replace(/^file:\/\/\/?/i, '');
    try {
      p = decodeURIComponent(p);
    } catch {
      // keep as written
    }
    return /^[a-zA-Z]:[\\/]/.test(p) ? p.replace(/\//g, '\\') : null;
  }
  return /^[a-zA-Z]:[\\/]/.test(s) ? s : null;
}

export const ImageAnnotateModal: React.FC<Props> =({ src, name, onAttach, onClose }) => {
  const [tool, setTool] = useState<ToolType>('arrow');
  const [color, setColor] = useState('#ef4444');
  const [strokeWidth, setStrokeWidth] = useState(5);
  const [shapes, setShapes] = useState<AnnotationShape[]>([]);
  const [activeShape, setActiveShape] = useState<AnnotationShape | null>(null);
  const [textDraft, setTextDraft] = useState<{ pos: Point; value: string } | null>(null);
  const [imgSize, setImgSize] = useState<{ w: number; h: number } | null>(null);
  const [saving, setSaving] = useState(false);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);

  const [loadError, setLoadError] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setLoadError(false);
    setImgSize(null);
    const show = (url: string) => {
      const img = new Image();
      // Only http(s) needs CORS for an exportable canvas; on file:// it makes the load fail
      if (/^https?:/i.test(url)) img.crossOrigin = 'anonymous';
      img.onload = () => {
        if (cancelled) return;
        imgRef.current = img;
        setImgSize({ w: img.naturalWidth, h: img.naturalHeight });
      };
      img.onerror = () => !cancelled && setLoadError(true);
      img.src = url;
    };
    // Chat thumbnails pass file:/// links (or plain paths): read them through the app as a data
    // URL so the canvas can draw them and still be saved
    const localPath = toLocalPath(src);
    if (localPath && window.commandDeck?.loadLocalImage) {
      void window.commandDeck
        .loadLocalImage(localPath)
        .then((dataUrl) => {
          if (cancelled) return;
          if (dataUrl) show(dataUrl);
          else setLoadError(true);
        })
        .catch(() => !cancelled && setLoadError(true));
    } else {
      show(src);
    }
    return () => {
      cancelled = true;
    };
  }, [src]);

  useEffect(() => {
    if (textDraft) {
      setTimeout(() => textInputRef.current?.focus(), 10);
    }
  }, [textDraft]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (textDraft) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        setShapes((prev) => prev.slice(0, -1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, textDraft]);

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img || !imgSize) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.max(1, Math.round(rect.width * dpr));
    const ch = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(img, 0, 0, cw, ch);

    const scaleFactor = dpr;
    for (const s of shapes) drawShape(ctx, s, cw, ch, scaleFactor);
    if (activeShape) drawShape(ctx, activeShape, cw, ch, scaleFactor);
  }, [shapes, activeShape, imgSize]);

  useEffect(() => {
    redraw();
  }, [redraw]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ro = new ResizeObserver(() => redraw());
    ro.observe(canvas);
    redraw();
    return () => ro.disconnect();
  }, [redraw, imgSize]);

  const getNormPoint = (e: React.PointerEvent<HTMLCanvasElement>): Point => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height))),
    };
  };

  const commitTextDraft = () => {
    if (!textDraft) return;
    const val = textDraft.value.trim();
    if (val) {
      setShapes((prev) => [...prev, { kind: 'text', color, pos: textDraft.pos, text: val }]);
    }
    setTextDraft(null);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    if (textDraft) {
      commitTextDraft();
      return;
    }
    const pt = getNormPoint(e);
    if (tool === 'text') {
      setTextDraft({ pos: pt, value: '' });
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    if (tool === 'pen') {
      setActiveShape({ kind: 'pen', color, width: strokeWidth, points: [pt] });
    } else if (tool === 'arrow') {
      setActiveShape({ kind: 'arrow', color, width: strokeWidth, start: pt, end: pt });
    } else if (tool === 'rect') {
      setActiveShape({ kind: 'rect', color, width: strokeWidth, start: pt, end: pt });
    } else if (tool === 'circle') {
      setActiveShape({ kind: 'circle', color, width: strokeWidth, start: pt, end: pt });
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!activeShape) return;
    const pt = getNormPoint(e);
    if (activeShape.kind === 'pen') {
      setActiveShape({ ...activeShape, points: [...activeShape.points, pt] });
    } else if (
      activeShape.kind === 'arrow' ||
      activeShape.kind === 'rect' ||
      activeShape.kind === 'circle'
    ) {
      setActiveShape({ ...activeShape, end: pt });
    }
  };

  const handlePointerUp = () => {
    if (!activeShape) return;
    setShapes((prev) => [...prev, activeShape]);
    setActiveShape(null);
  };

  const handleExportAndAttach = async () => {
    const img = imgRef.current;
    if (!img || !imgSize) return;
    setSaving(true);
    try {
      const maxDim = 2200;
      const ratio = Math.min(1, maxDim / Math.max(imgSize.w, imgSize.h));
      const outW = Math.max(1, Math.round(imgSize.w * ratio));
      const outH = Math.max(1, Math.round(imgSize.h * ratio));

      const off = document.createElement('canvas');
      off.width = outW;
      off.height = outH;
      const ctx = off.getContext('2d');
      if (!ctx) return;

      ctx.drawImage(img, 0, 0, outW, outH);
      const displayWidth = canvasRef.current?.getBoundingClientRect().width || outW;
      const scaleFactor = outW / Math.max(1, displayWidth);
      for (const s of shapes) drawShape(ctx, s, outW, outH, scaleFactor);

      const dataUrl = off.toDataURL('image/png');
      const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      const cleanBase = (name || 'screenshot')
        .replace(/^.*[\\/]/, '')
        .replace(/\.[^.]+$/, '')
        .replace(/[^a-zA-Z0-9._-]/g, '_');
      const saved = await window.commandDeck.savePastedFile(`annotated-${cleanBase}.png`, b64);
      if (saved) {
        onAttach(saved);
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  const aspect = imgSize ? `${imgSize.w} / ${imgSize.h}` : '16 / 9';

  return (
    <div className="fixed inset-x-0 top-9 bottom-0 z-[75] bg-black/90 backdrop-blur-md flex flex-col titlebar-no-drag">
      {/* Top Toolbar */}
      <div className="px-4 py-2.5 border-b border-white/[0.1] bg-black/60 flex items-center justify-between gap-3 flex-wrap shrink-0">
        <div className="flex items-center gap-2">
          <span className="text-[13.5px] font-semibold text-white">Annotate Screenshot</span>
          {name && (
            <span className="text-[12px] font-mono text-slate-400 truncate max-w-[220px]">{name}</span>
          )}
        </div>

        {/* Drawing Tools */}
        <div className="flex items-center gap-1.5 flex-wrap">
          <div className="flex items-center gap-0.5 p-1 rounded-lg bg-white/[0.06] border border-white/[0.08]">
            {(
              [
                { id: 'arrow', label: 'Arrow', icon: <ArrowUpRight className="w-3.5 h-3.5" /> },
                { id: 'circle', label: 'Circle', icon: <Circle className="w-3.5 h-3.5" /> },
                { id: 'rect', label: 'Box', icon: <Square className="w-3.5 h-3.5" /> },
                { id: 'pen', label: 'Freehand', icon: <Pencil className="w-3.5 h-3.5" /> },
                { id: 'text', label: 'Label', icon: <Type className="w-3.5 h-3.5" /> },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTool(t.id)}
                className={`flex items-center gap-1 px-2.5 py-1 rounded-md text-[12px] font-medium transition-colors ${
                  tool === t.id
                    ? 'bg-white/[0.18] text-white'
                    : 'text-slate-300 hover:bg-white/[0.08] hover:text-white'
                }`}
              >
                {t.icon}
                <span>{t.label}</span>
              </button>
            ))}
          </div>

          {/* Color Swatches */}
          <div className="flex items-center gap-1 px-2 py-1 rounded-lg bg-white/[0.06] border border-white/[0.08]">
            {COLORS.map((c) => (
              <button
                key={c.hex}
                type="button"
                onClick={() => setColor(c.hex)}
                style={{ backgroundColor: c.hex }}
                className={`w-4 h-4 rounded-full transition-transform ${
                  color === c.hex ? 'ring-2 ring-white scale-110' : 'opacity-75 hover:opacity-100'
                }`}
                title={c.label}
              />
            ))}
          </div>

          {/* Width */}
          <div className="flex items-center gap-0.5 p-1 rounded-lg bg-white/[0.06] border border-white/[0.08]">
            {WIDTHS.map((w) => (
              <button
                key={w.val}
                type="button"
                onClick={() => setStrokeWidth(w.val)}
                className={`px-2 py-0.5 rounded text-[11.5px] ${
                  strokeWidth === w.val
                    ? 'bg-white/[0.18] text-white font-medium'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {w.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            disabled={shapes.length === 0}
            onClick={() => setShapes((prev) => prev.slice(0, -1))}
            className="p-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-slate-300 hover:text-white disabled:opacity-30"
            title="Undo (Ctrl+Z)"
          >
            <Undo2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            disabled={shapes.length === 0}
            onClick={() => setShapes([])}
            className="p-1.5 rounded-lg bg-white/[0.06] hover:bg-rose-500/20 text-slate-300 hover:text-rose-200 disabled:opacity-30"
            title="Clear all annotations"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>

        {/* Actions */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={saving || !imgSize}
            onClick={() => void handleExportAndAttach()}
            style={{ backgroundColor: 'var(--accent)' }}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[12.5px] font-semibold text-primary-foreground hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
            <span>Attach to Chat</span>
          </button>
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

      {/* Canvas Workspace */}
      <div className="flex-1 min-h-0 flex items-center justify-center p-6 overflow-hidden">
        {!imgSize ? (
          <div className="flex items-center gap-2 text-slate-400 text-[13.5px]">
            {loadError ? (
              <span className="text-rose-300">Couldn't load this image for annotating.</span>
            ) : (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Loading image...</span>
              </>
            )}
          </div>
        ) : (
          <div
            className="relative max-w-full max-h-full shadow-2xl rounded-xl overflow-hidden border border-white/15"
            style={{
              aspectRatio: aspect,
              width: imgSize.w >= imgSize.h ? 'min(92vw, 1280px)' : 'auto',
              height: imgSize.h > imgSize.w ? 'min(78vh, 860px)' : 'auto',
              maxHeight: '78vh',
              maxWidth: '92vw',
            }}
          >
            <canvas
              ref={canvasRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              className="w-full h-full block cursor-crosshair touch-none"
            />
            {textDraft && (
              <div
                style={{
                  left: `${Math.min(82, Math.max(4, textDraft.pos.x * 100))}%`,
                  top: `${Math.min(88, Math.max(6, textDraft.pos.y * 100))}%`,
                }}
                className="absolute -translate-y-1/2 z-20 flex items-center gap-1 bg-slate-950/95 border border-white/25 rounded-lg px-2 py-1 shadow-xl"
              >
                <input
                  ref={textInputRef}
                  value={textDraft.value}
                  onChange={(e) => setTextDraft({ ...textDraft, value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitTextDraft();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setTextDraft(null);
                    }
                  }}
                  placeholder="Type callout label..."
                  className="bg-transparent text-[13px] text-white placeholder:text-slate-500 focus:outline-none w-44"
                />
                <button
                  type="button"
                  onClick={commitTextDraft}
                  style={{ backgroundColor: color }}
                  className="px-2 py-0.5 rounded text-[11px] font-semibold text-slate-950"
                >
                  Add
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="px-4 py-2 border-t border-white/[0.08] bg-black/40 text-center text-[12px] text-slate-400">
        Drag to draw {tool === 'text' ? '(click anywhere to place a text label)' : `with ${tool}`} · Ctrl+Z to undo · Esc to close
      </div>
    </div>
  );
};
