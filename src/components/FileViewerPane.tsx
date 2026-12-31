import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Box,
  Camera,
  Check,
  Code2,
  RotateCw,
  Copy,
  ExternalLink,
  Eye,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  Film,
  GitCompare,
  Image as ImageIcon,
  Loader2,
  MoveHorizontal,
  Paperclip,
  Pencil,
  Play,
  SkipBack,
  SkipForward,
  X,
} from 'lucide-react';
import type { FilePreviewResult } from '../../shared/types';
import { MarkdownView } from './MarkdownView';
import { ZoomableImage } from './ZoomableImage';
import { highlightCode } from '../utils/highlight';
import {
  canCaptureVideoFrame,
  captureVideoFrameDataUrl,
  copyVideoFrameToClipboard,
} from '../utils/videoFrameCapture';

/** file:/// URL for a Windows path (spaces, '#', '?' escaped). */
function localFileUrl(p: string): string {
  return encodeURI(`file:///${p.replace(/\\/g, '/')}`).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

const Model3DViewer = React.lazy(() =>
  import('./Model3DViewer').then((m) => ({ default: m.Model3DViewer }))
);

interface Props {
  filePath: string;
  projectPath?: string;
  hasGitDiff?: boolean;
  onClose: () => void;
  onOpenFilePath: (nextPath: string) => void;
  onViewGitDiff?: () => void;
  onAttachFile?: (filePath: string) => void;
  onAnnotateImage?: (src: string, name?: string) => void;
  onCompareImage?: (src: string, name?: string) => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** Code lines rendered at first (one DOM row each); more on request. */
const CODE_ROWS_CHUNK = 1500;
/** Single lines longer than this (e.g. minified bundles) skip regex syntax tokenization to avoid freezes. */
const LONG_LINE_HIGHLIGHT_CAP = 10_000;

function escapePlainHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export const FileViewerPane: React.FC<Props> = ({
  filePath,
  projectPath,
  hasGitDiff,
  onClose,
  onOpenFilePath,
  onViewGitDiff,
  onAttachFile,
  onAnnotateImage,
  onCompareImage,
}) => {
  const [data, setData] = useState<FilePreviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [mdRawMode, setMdRawMode] = useState(false);
  const [htmlSourceMode, setHtmlSourceMode] = useState(false);
  const isHtmlFile = Boolean(data && data.kind === 'code' && /^\.?html?$/i.test(data.ext || ''));
  const htmlPreviewRef = useRef<{ reload?: () => void } | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [confirmingLaunch, setConfirmingLaunch] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [launchedAt, setLaunchedAt] = useState<string | null>(null);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [videoMenu, setVideoMenu] = useState<{ x: number; y: number } | null>(null);
  const [videoFrameFeedback, setVideoFrameFeedback] = useState<{
    kind: 'ok' | 'error';
    message: string;
  } | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoMenuRef = useRef<HTMLDivElement | null>(null);
  const videoFeedbackTimerRef = useRef<number | null>(null);
  const highlightRowRef = useRef<HTMLDivElement | null>(null);
  const activeFilePathRef = useRef(filePath);
  activeFilePathRef.current = filePath;
  // A big file is one DOM row per line; show the first chunk and grow on request (a line to jump to is always included).
  const [rowLimit, setRowLimit] = useState(CODE_ROWS_CHUNK);
  useEffect(() => setRowLimit(CODE_ROWS_CHUNK), [filePath]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setMdRawMode(false);
    setConfirmingLaunch(false);
    setLaunching(false);
    setLaunchError(null);
    setLaunchedAt(null);
    setVideoMenu(null);
    setVideoFrameFeedback(null);
    window.commandDeck
      .readFilePreview(filePath, projectPath)
      .then((res) => {
        if (active) setData(res);
      })
      .catch((err) => {
        if (active) {
          setData({
            ok: false,
            path: filePath,
            name: filePath.split(/[\\/]/).pop() || filePath,
            ext: '',
            kind: 'binary',
            size: 0,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [filePath, projectPath]);

  useEffect(() => {
    if (!loading && data?.highlightLine && highlightRowRef.current) {
      highlightRowRef.current.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [loading, data?.highlightLine, mdRawMode]);

  const rawLines = useMemo(() => (data?.content ? data.content.split('\n') : []), [data?.content]);

  // Code rows are rebuilt only when the visible slice or highlighted line changes; only the
  // rendered slice is syntax-highlighted (never an entire 15k-line file upfront), and minified
  // mega-lines fall back to plain escaped text so regex highlighting never stalls the renderer.
  const highlightLine = data?.highlightLine;
  const shownRows = Math.max(rowLimit, highlightLine ? highlightLine + 200 : 0);
  const visibleHighlightedLines = useMemo(() => {
    if (rawLines.length === 0) return [];
    const ext = (data?.ext || '').replace(/^\./, '').toLowerCase();
    const slice = rawLines.slice(0, shownRows);
    const hasMegaLine = slice.some((l) => l.length > LONG_LINE_HIGHLIGHT_CAP);
    if (!hasMegaLine) {
      return highlightCode(slice.join('\n'), ext).split('\n');
    }
    return slice.map((line) =>
      line.length > LONG_LINE_HIGHLIGHT_CAP ? escapePlainHtml(line) : highlightCode(line, ext)
    );
  }, [rawLines, data?.ext, shownRows]);

  const codeRows = useMemo(
    () =>
      visibleHighlightedLines.map((lineHtml, idx) => {
        const lineNo = idx + 1;
        const isHighlighted = highlightLine === lineNo;
        return (
          <div
            key={lineNo}
            ref={isHighlighted ? highlightRowRef : undefined}
            className={`flex px-3 hover:bg-white/[0.03] ${
              isHighlighted ? 'bg-brand-500/20 border-l-2 border-brand-400' : ''
            }`}
          >
            <span className="w-11 shrink-0 pr-3 text-right select-none text-slate-600">
              {lineNo}
            </span>
            <span
              className="whitespace-pre text-slate-200"
              dangerouslySetInnerHTML={{ __html: lineHtml || ' ' }}
            />
          </div>
        );
      }),
    [visibleHighlightedLines, highlightLine]
  );

  useEffect(() => {
    return () => {
      if (videoFeedbackTimerRef.current !== null) {
        window.clearTimeout(videoFeedbackTimerRef.current);
      }
    };
  }, []);

  // Dismiss video right-click menu on outside pointerdown/wheel, Escape, or window blur.
  // Pointerdown inside videoMenuRef is preserved so menu item onClick fires before unmounting.
  useEffect(() => {
    if (!videoMenu) return;
    const close = () => setVideoMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      if (videoMenuRef.current && e.target instanceof Node && videoMenuRef.current.contains(e.target)) {
        return;
      }
      close();
    };
    const onWheel = (e: WheelEvent) => {
      if (videoMenuRef.current && e.target instanceof Node && videoMenuRef.current.contains(e.target)) {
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
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && videoMenuRef.current) {
        const items = Array.from(
          videoMenuRef.current.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
        );
        if (items.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const curIdx = items.findIndex((el) => el === document.activeElement);
        const nextIdx =
          e.key === 'ArrowDown'
            ? (curIdx + 1) % items.length
            : curIdx <= 0
              ? items.length - 1
              : curIdx - 1;
        items[nextIdx]?.focus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', close);
    window.addEventListener('wheel', onWheel, true);
    videoMenuRef.current?.focus({ preventScroll: true });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('wheel', onWheel, true);
    };
  }, [videoMenu]);

  const flashVideoFeedback = (kind: 'ok' | 'error', message: string) => {
    if (videoFeedbackTimerRef.current !== null) {
      window.clearTimeout(videoFeedbackTimerRef.current);
    }
    setVideoFrameFeedback({ kind, message });
    videoFeedbackTimerRef.current = window.setTimeout(() => {
      videoFeedbackTimerRef.current = null;
      setVideoFrameFeedback(null);
    }, 1800);
  };

  const stepVideoFrame = (deltaFrames: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.pause();
    v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + deltaFrames / 30));
  };

  const handleCopyVideoFrame = async () => {
    setVideoMenu(null);
    const result = await copyVideoFrameToClipboard(videoRef.current);
    if (result.ok) {
      flashVideoFeedback('ok', 'Frame copied');
    } else {
      flashVideoFeedback('error', result.error || "Couldn't copy video frame");
    }
  };

  const grabVideoFrameToAnnotate = () => {
    setVideoMenu(null);
    const v = videoRef.current;
    if (!v || !onAnnotateImage) return;
    v.pause();
    const captured = captureVideoFrameDataUrl(v);
    if (!captured.ok) {
      flashVideoFeedback('error', captured.error || "Couldn't capture video frame");
      return;
    }
    onAnnotateImage(captured.dataUrl, `${displayName}-frame.png`);
  };

  const isWindows =
    typeof navigator === 'undefined'
      ? true
      : /win/i.test(navigator.platform || navigator.userAgent);
  const isWindowsExe = Boolean(
    isWindows &&
      data?.ok &&
      data.kind === 'binary' &&
      (data.ext || '').toLowerCase() === '.exe'
  );
  const opensInDefaultApp = Boolean(data?.ok && data.canOpenInDefaultApp);

  const handleConfirmLaunch = async () => {
    if (launching || !data?.ok || !isWindowsExe) return;
    const requestedFor = filePath;
    setLaunching(true);
    setLaunchError(null);
    try {
      const res = await window.commandDeck.launchExecutable(data.path);
      if (activeFilePathRef.current !== requestedFor) return;
      setConfirmingLaunch(false);
      if (res.ok) {
        setLaunchedAt(res.launchedAt || new Date().toISOString());
      } else {
        setLaunchError(res.error || 'Could not launch executable.');
      }
    } catch (err) {
      if (activeFilePathRef.current !== requestedFor) return;
      setConfirmingLaunch(false);
      setLaunchError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeFilePathRef.current === requestedFor) {
        setLaunching(false);
      }
    }
  };

  const displayName = data?.name || filePath.split(/[\\/]/).pop() || filePath;
  const Icon =
    data?.kind === 'directory' ? Folder :
    data?.kind === 'image'
      ? ImageIcon
      : data?.kind === 'video'
        ? Film
        : data?.kind === 'model3d'
          ? Box
          : data?.kind === 'markdown'
            ? FileText
            : FileCode2;

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {/* Header */}
      <div className="px-3.5 py-2 border-b border-white/[0.08] bg-black/20 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Icon className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
          <div className="min-w-0">
            <div className="text-[13.5px] font-medium text-white truncate">{displayName}</div>
            <div className="text-[11px] font-mono text-slate-400 truncate" title={data?.path || filePath}>
              {data?.path || filePath}
              {data?.size ? ` · ${formatBytes(data.size)}` : ''}
              {data?.lineCount ? ` · ${data.lineCount} lines` : ''}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {isHtmlFile && (
            <>
              {!htmlSourceMode && (
                <button
                  type="button"
                  onClick={() => htmlPreviewRef.current?.reload?.()}
                  className="p-1 rounded-md bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 transition-colors"
                  title="Reload the page (after the file changes)"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setHtmlSourceMode((v) => !v)}
                className="flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.12] text-[11.5px] text-slate-200 transition-colors"
                title={htmlSourceMode ? 'Show the page' : 'Show the HTML source'}
              >
                {htmlSourceMode ? <Eye className="w-3.5 h-3.5" /> : <Code2 className="w-3.5 h-3.5" />}
                <span>{htmlSourceMode ? 'Preview' : 'Source'}</span>
              </button>
            </>
          )}

          {data?.kind === 'markdown' && (
            <button
              type="button"
              onClick={() => setMdRawMode((v) => !v)}
              className="flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.12] text-[11.5px] text-slate-200 transition-colors"
              title={mdRawMode ? 'Show rendered Markdown' : 'Show raw Markdown source'}
            >
              {mdRawMode ? <Eye className="w-3.5 h-3.5" /> : <Code2 className="w-3.5 h-3.5" />}
              <span>{mdRawMode ? 'Rendered' : 'Raw'}</span>
            </button>
          )}

          {data?.kind === 'image' && data.dataUrl && onAnnotateImage && (
            <button
              type="button"
              onClick={() => onAnnotateImage(data.dataUrl!, data.name)}
              className="flex items-center gap-1 px-2 py-1 rounded-md bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/30 text-[11.5px] text-rose-100 transition-colors"
              title="Draw circles, arrows, or labels on this image and send to chat"
            >
              <Pencil className="w-3.5 h-3.5" />
              <span>Annotate</span>
            </button>
          )}

          {data?.kind === 'image' && data.dataUrl && onCompareImage && (
            <button
              type="button"
              onClick={() => onCompareImage(data.dataUrl!, data.name)}
              className="flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.14] text-[11.5px] text-slate-200 transition-colors"
              title="Open Before/After compare slider"
            >
              <MoveHorizontal className="w-3.5 h-3.5" />
              <span>Compare</span>
            </button>
          )}

          {hasGitDiff && onViewGitDiff && (
            <button
              type="button"
              onClick={onViewGitDiff}
              className="flex items-center gap-1 px-2 py-1 rounded-md bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/25 text-[11.5px] text-amber-200 transition-colors"
              title="Inspect uncommitted git diff"
            >
              <GitCompare className="w-3.5 h-3.5" />
              <span>Diff</span>
            </button>
          )}

          {data?.ok && data.kind !== 'directory' && onAttachFile && (
            <button
              type="button"
              onClick={() => onAttachFile(data.path)}
              className="p-1.5 rounded-md hover:bg-white/[0.1] text-slate-300 hover:text-white transition-colors"
              title="Attach file to chat"
            >
              <Paperclip className="w-3.5 h-3.5" />
            </button>
          )}

          {data?.content && (
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(data.content || '');
                setCopiedCode(true);
                setTimeout(() => setCopiedCode(false), 1400);
              }}
              className="p-1.5 rounded-md hover:bg-white/[0.1] text-slate-300 hover:text-white transition-colors"
              title="Copy file contents"
            >
              {copiedCode ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(data?.path || filePath);
              setCopiedPath(true);
              setTimeout(() => setCopiedPath(false), 1400);
            }}
            className="px-2 py-1 rounded-md hover:bg-white/[0.1] text-[11.5px] text-slate-300 hover:text-white transition-colors"
            title="Copy full path"
          >
            {copiedPath ? 'Copied' : 'Path'}
          </button>

          {opensInDefaultApp ? (
            <button
              type="button"
              onClick={() => void window.commandDeck.openPathInExplorer(data?.path || filePath)}
              className="p-1.5 rounded-md hover:bg-white/[0.1] text-slate-300 hover:text-white transition-colors"
              title={data?.kind === 'directory' ? 'Open folder in Explorer' : 'Open in default external app'}
            >
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void window.commandDeck.revealInExplorer(data?.path || filePath)}
              className="p-1.5 rounded-md hover:bg-white/[0.1] text-slate-300 hover:text-white transition-colors"
              title="Show in folder"
            >
              <FolderOpen className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md hover:bg-white/[0.12] text-slate-400 hover:text-white transition-colors"
            title="Close preview"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div
        className={`flex-1 min-h-0 flex flex-col ${
          data?.kind === 'model3d' || data?.kind === 'image' ? 'overflow-hidden' : 'overflow-auto composited-scroll'
        }`}
      >
        {loading ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-[13.5px] text-slate-400">
            <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--accent)' }} />
            <span>
              {filePath.toLowerCase().endsWith('.blend')
                ? 'Exporting .blend preview via local Blender...'
                : 'Loading preview...'}
            </span>
          </div>
        ) : !data?.ok ? (
          <div className="p-6 text-center space-y-3">
            <div className="text-[14px] text-rose-300 font-medium">Couldn&apos;t preview file</div>
            <div className="text-[12.5px] text-slate-400 font-mono break-all">
              {data?.error || filePath}
            </div>
            <button
              type="button"
              onClick={() => void window.commandDeck.revealInExplorer(data?.path || filePath)}
              className="px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[12.5px] text-white"
            >
              Show in folder
            </button>
          </div>
        ) : data.kind === 'directory' ? (
          <div className="p-4 space-y-2">
            <div className="text-sm text-slate-300">Folder contents</div>
            {data.directoryEntries?.length ? data.directoryEntries.map(entry => (
              <button type="button" key={entry.path} onClick={() => onOpenFilePath(entry.path)}
                className="w-full flex items-center gap-2 rounded-lg px-3 py-2 text-left hover:bg-white/[0.08] text-slate-200"
                title={entry.path}>
                {entry.isDirectory ? <Folder className="w-4 h-4 shrink-0" /> :
                  /\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(entry.name) ? <ImageIcon className="w-4 h-4 shrink-0" /> :
                    <FileText className="w-4 h-4 shrink-0" />}
                <span className="truncate">{entry.name}</span>
              </button>
            )) : <div className="text-sm text-slate-400">No previewable items.</div>}
            {data.directoryTruncated && <div className="text-xs text-slate-400">Showing the first 200 items.</div>}
          </div>
        ) : data.kind === 'model3d' && data.modelFormat && data.modelBase64 ? (
          <Suspense
            fallback={
              <div className="h-full flex items-center justify-center gap-2 text-[13px] text-slate-400">
                <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--accent)' }} />
                <span>Initializing 3D viewport...</span>
              </div>
            }
          >
            <Model3DViewer
              name={data.name}
              format={data.modelFormat}
              base64={data.modelBase64}
              convertedFromBlend={data.convertedFromBlend}
              onAnnotateSnapshot={onAnnotateImage}
              onCompareSnapshot={onCompareImage}
            />
          </Suspense>
        ) : isHtmlFile && !htmlSourceMode ? (
          <div className="h-full w-full bg-white relative overflow-hidden rounded-b-[15px]">
            <webview
              ref={(el) => {
                htmlPreviewRef.current = el as unknown as { reload?: () => void } | null;
              }}
              src={localFileUrl(data.path)}
              partition="chudhtmlpreview"
              className="w-full h-full rounded-b-[15px]"
            />
          </div>
        ) : data.kind === 'markdown' && !mdRawMode ? (
          <div className="p-6 max-w-[740px] mx-auto">
            <MarkdownView
              content={data.content || ''}
              onOpenFilePath={onOpenFilePath}
              breaks={false}
              baseDir={
                (() => {
                  const cut = Math.max(data.path.lastIndexOf('/'), data.path.lastIndexOf('\\'));
                  return cut > 2 ? data.path.slice(0, cut) : projectPath;
                })()
              }
              projectRoot={projectPath}
            />
          </div>
        ) : data.kind === 'image' && data.dataUrl ? (
          <ZoomableImage
            src={data.dataUrl}
            filePath={data.path}
            alt={data.name}
            className="bg-black/25 p-4"
          />
        ) : data.kind === 'video' && data.fileUrl ? (
          <div className="relative p-4 flex flex-col items-center gap-3 min-h-full bg-black/25">
            {videoFrameFeedback && (
              <div
                role="status"
                aria-live="polite"
                className={`absolute top-6 left-1/2 -translate-x-1/2 z-30 flex items-center gap-1.5 px-3 py-1 rounded-full bg-black/80 border text-[12px] pointer-events-none ${
                  videoFrameFeedback.kind === 'error'
                    ? 'border-rose-400/40 text-rose-200'
                    : 'border-white/15 text-white'
                }`}
              >
                {videoFrameFeedback.kind === 'error' ? (
                  <AlertTriangle className="w-3.5 h-3.5 text-rose-300" />
                ) : (
                  <Check className="w-3.5 h-3.5 text-emerald-300" />
                )}
                <span>{videoFrameFeedback.message}</span>
              </div>
            )}
            <video
              ref={videoRef}
              src={data.fileUrl}
              controls
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setVideoMenu({ x: e.clientX, y: e.clientY });
              }}
              className="w-full max-h-[68vh] rounded-xl border border-white/15 bg-black shadow-2xl"
            />
            {videoMenu &&
              (() => {
                const frameAvailable = canCaptureVideoFrame(videoRef.current);
                const menuNode = (
                  <div
                    ref={videoMenuRef}
                    role="menu"
                    tabIndex={-1}
                    data-video-context-menu="true"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    }}
                    style={{
                      position: 'fixed',
                      left: Math.max(8, Math.min(videoMenu.x, window.innerWidth - 212)),
                      top: Math.max(8, Math.min(videoMenu.y, window.innerHeight - 104)),
                    }}
                    className="z-[700] w-[200px] py-1 rounded-lg bg-sidebar border border-white/15 shadow-2xl text-[12.5px] text-slate-100 cursor-default focus:outline-none titlebar-no-drag"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!frameAvailable}
                      onClick={() => void handleCopyVideoFrame()}
                      className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-white/10 focus:bg-white/10 focus:outline-none text-left disabled:opacity-40 disabled:pointer-events-none"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy video frame</span>
                    </button>
                    {onAnnotateImage && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={!frameAvailable}
                        onClick={grabVideoFrameToAnnotate}
                        className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-white/10 focus:bg-white/10 focus:outline-none text-left disabled:opacity-40 disabled:pointer-events-none"
                      >
                        <Camera className="w-3.5 h-3.5" />
                        <span>Grab frame → Annotate</span>
                      </button>
                    )}
                  </div>
                );
                return typeof document !== 'undefined' ? createPortal(menuNode, document.body) : menuNode;
              })()}
            <div className="flex items-center flex-wrap gap-2 text-[12px]">
              <button
                type="button"
                onClick={() => stepVideoFrame(-1)}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-white/[0.08] hover:bg-white/[0.15] text-slate-200"
              >
                <SkipBack className="w-3.5 h-3.5" />
                <span>-1 frame</span>
              </button>
              <button
                type="button"
                onClick={() => stepVideoFrame(1)}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-white/[0.08] hover:bg-white/[0.15] text-slate-200"
              >
                <span>+1 frame</span>
                <SkipForward className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void handleCopyVideoFrame()}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-white/[0.08] hover:bg-white/[0.15] text-slate-200 transition-colors"
                title="Copy current raw video frame to clipboard as PNG (without player controls)"
              >
                {videoFrameFeedback?.kind === 'ok' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                <span>{videoFrameFeedback?.kind === 'ok' ? 'Copied!' : 'Copy Frame'}</span>
              </button>
              {onAnnotateImage && (
                <button
                  type="button"
                  onClick={grabVideoFrameToAnnotate}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/30 text-rose-100"
                  title="Capture current paused frame to annotate and send to chat"
                >
                  <Camera className="w-3.5 h-3.5" />
                  <span>Grab Frame → Annotate</span>
                </button>
              )}
              <div className="flex items-center gap-1 pl-2">
                {[0.25, 0.5, 1, 2].map((rate) => (
                  <button
                    key={rate}
                    type="button"
                    onClick={() => {
                      setPlaybackRate(rate);
                      if (videoRef.current) videoRef.current.playbackRate = rate;
                    }}
                    className={`px-2 py-1 rounded-md font-mono text-[11.5px] ${
                      playbackRate === rate
                        ? 'bg-white/[0.18] text-white font-semibold'
                        : 'bg-white/[0.05] text-slate-400 hover:text-white'
                    }`}
                  >
                    {rate}x
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : data.kind === 'binary' ? (
          isWindowsExe ? (
            <div className="p-8 text-center space-y-4 max-w-xl mx-auto">
              <FileCode2 className="w-8 h-8 mx-auto text-slate-400" />
              <div className="space-y-1">
                <div className="text-[14.5px] text-slate-100 font-medium">{data.name}</div>
                <div className="text-[12.5px] text-slate-400">
                  Windows executable ({formatBytes(data.size)}) — cannot preview as text.
                </div>
              </div>

              <div className="text-left rounded-lg bg-black/35 border border-white/[0.1] px-3.5 py-2.5 space-y-1">
                <div className="text-[10.5px] uppercase tracking-wider text-slate-400">
                  Resolved local path
                </div>
                <div className="text-[12px] font-mono text-slate-100 break-all select-all">
                  {data.path}
                </div>
              </div>

              <div className="text-[12px] text-slate-400">
                Launching will run this program directly on this PC.
              </div>

              {confirmingLaunch ? (
                <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-4 text-left space-y-3">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                    <div className="space-y-1 min-w-0">
                      <div className="text-[13px] font-semibold text-amber-100">
                        Confirm executable launch
                      </div>
                      <div className="text-[12px] text-amber-200/85">
                        Run this program on this PC now?
                      </div>
                      <div className="text-[11.5px] font-mono text-amber-50 bg-black/30 rounded-md px-2.5 py-1.5 break-all select-text">
                        {data.path}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={launching}
                      onClick={() => setConfirmingLaunch(false)}
                      className="px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[12.5px] text-slate-200 disabled:opacity-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={launching}
                      onClick={() => void handleConfirmLaunch()}
                      style={{ backgroundColor: 'var(--accent)' }}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[12.5px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-60"
                    >
                      {launching ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Play className="w-3.5 h-3.5" />
                      )}
                      <span>{launching ? 'Launching...' : 'Confirm & Launch'}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-center flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setLaunchError(null);
                      setConfirmingLaunch(true);
                    }}
                    style={{ backgroundColor: 'var(--accent)' }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[12.5px] font-semibold text-primary-foreground hover:opacity-90"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>Launch executable</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void window.commandDeck.revealInExplorer(data.path)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[12.5px] text-slate-200"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>Show in folder</span>
                  </button>
                </div>
              )}

              {launchedAt && (
                <div className="rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-3 py-2 text-[12px] text-emerald-200">
                  Launched <span className="font-medium text-emerald-100">{data.name}</span> at{' '}
                  {new Date(launchedAt).toLocaleTimeString()}.
                </div>
              )}

              {launchError && (
                <div className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3.5 py-2.5 text-left text-[12px] text-rose-200 space-y-1">
                  <div className="font-semibold text-rose-100">Could not launch executable</div>
                  <div className="break-words">{launchError}</div>
                </div>
              )}
            </div>
          ) : (
            <div className="p-8 text-center space-y-3">
              <FileCode2 className="w-8 h-8 mx-auto text-slate-500" />
              <div className="text-[14px] text-slate-200 font-medium">{data.name}</div>
              <div className="text-[12.5px] text-slate-400">
                Binary file ({formatBytes(data.size)}) — cannot preview as text.
              </div>
              <div className="flex items-center justify-center flex-wrap gap-2">
                {opensInDefaultApp ? (
                  <>
                    <button
                      type="button"
                      onClick={() => void window.commandDeck.openPathInExplorer(data.path)}
                      style={{ backgroundColor: 'var(--accent)' }}
                      className="px-3.5 py-1.5 rounded-lg text-[12.5px] font-semibold text-primary-foreground hover:opacity-90"
                    >
                      Open in Default App
                    </button>
                    <button
                      type="button"
                      onClick={() => void window.commandDeck.revealInExplorer(data.path)}
                      className="px-3.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[12.5px] text-slate-200"
                    >
                      Show in folder
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => void window.commandDeck.revealInExplorer(data.path)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[12.5px] text-white"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>Show in folder</span>
                  </button>
                )}
              </div>
            </div>
          )
        ) : (
          <div className="font-mono text-[12.5px] leading-[1.6] py-3">
            {codeRows}
            {rawLines.length > shownRows && (
              <div className="flex justify-center gap-2 py-3 font-sans">
                <button
                  type="button"
                  onClick={() => setRowLimit(shownRows + CODE_ROWS_CHUNK)}
                  className="px-3 py-1 rounded-full bg-white/[0.07] hover:bg-white/[0.13] border border-white/[0.1] text-[12px] text-slate-300"
                >
                  Show {Math.min(CODE_ROWS_CHUNK, rawLines.length - shownRows)} more lines ({rawLines.length - shownRows} left)
                </button>
                <button
                  type="button"
                  onClick={() => setRowLimit(rawLines.length)}
                  className="px-3 py-1 rounded-full bg-white/[0.07] hover:bg-white/[0.13] border border-white/[0.1] text-[12px] text-slate-300"
                >
                  Show all
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
