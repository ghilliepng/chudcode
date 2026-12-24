import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronsDownUp,
  ExternalLink,
  Home,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Phone,
  RotateCw,
  X,
} from 'lucide-react';
import type { DotsCallAction, DotsState } from '../../shared/types';
import { deriveDotsCompactPresentation, dotDisplayName, reloadMayEndCall, RECONNECT_MODES } from '../../shared/dotsUi';
import { DotAvatar } from './DotIcon';

interface Props {
  dotsState: DotsState;
  expanded: boolean;
  /** True when a modal/palette/overlay covers Chud Code so the native WebContentsView must hide. */
  occluded: boolean;
  onStateChange: (next: DotsState) => void;
  onSetExpanded: (expanded: boolean) => void;
  onHide: () => void;
}

const POS_STORAGE_KEY = 'chudcode.dotsFloatingPos';
const SIZE_STORAGE_KEY = 'chudcode.dotsFloatingExpandedSize';

const COMPACT_WIDTH = 258;
const COMPACT_APPROX_HEIGHT = 136;
/** Extra height of the compact card while it asks before reloading. */
const CONFIRM_EXTRA_HEIGHT = 48;
const DEFAULT_EXPANDED_SIZE = { width: 460, height: 640 };
const MIN_EXPANDED_W = 360;
const MAX_EXPANDED_W = 760;
const MIN_EXPANDED_H = 440;
const MAX_EXPANDED_H = 860;
const TITLEBAR_TOP_MIN = 42;
const EDGE_MARGIN = 10;

interface Pos {
  x: number;
  y: number;
}

interface Size {
  width: number;
  height: number;
}

function formatElapsed(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}

function clampPos(pos: Pos, width: number, height: number): Pos {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1480;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 940;
  const maxX = Math.max(EDGE_MARGIN, vw - width - EDGE_MARGIN);
  const maxY = Math.max(TITLEBAR_TOP_MIN, vh - height - EDGE_MARGIN);
  return {
    x: Math.max(EDGE_MARGIN, Math.min(maxX, Math.round(pos.x))),
    y: Math.max(TITLEBAR_TOP_MIN, Math.min(maxY, Math.round(pos.y))),
  };
}

function clampExpandedSize(size: Size): Size {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1480;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 940;
  const maxW = Math.max(MIN_EXPANDED_W, Math.min(MAX_EXPANDED_W, vw - EDGE_MARGIN * 2));
  const maxH = Math.max(MIN_EXPANDED_H, Math.min(MAX_EXPANDED_H, vh - TITLEBAR_TOP_MIN - EDGE_MARGIN));
  return {
    width: Math.max(MIN_EXPANDED_W, Math.min(maxW, Math.round(size.width))),
    height: Math.max(MIN_EXPANDED_H, Math.min(maxH, Math.round(size.height))),
  };
}

function loadInitialSize(): Size {
  try {
    const raw = localStorage.getItem(SIZE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Size>;
      if (Number.isFinite(parsed.width) && Number.isFinite(parsed.height)) {
        return clampExpandedSize({ width: Number(parsed.width), height: Number(parsed.height) });
      }
    }
  } catch {
    // ignore
  }
  return clampExpandedSize(DEFAULT_EXPANDED_SIZE);
}

function loadInitialPos(width: number, height: number): Pos {
  try {
    const raw = localStorage.getItem(POS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Pos>;
      if (Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
        return clampPos({ x: Number(parsed.x), y: Number(parsed.y) }, width, height);
      }
    }
  } catch {
    // ignore
  }
  const savedSidebarW = (() => {
    try {
      const w = Number(localStorage.getItem('chudcode.sidebarWidthPx.v2'));
      if (Number.isFinite(w) && w >= 240 && w <= 460) return w;
    } catch {
      // ignore
    }
    return 292;
  })();
  // 16px sidebar inset + 20px gap
  return clampPos({ x: savedSidebarW + 36, y: TITLEBAR_TOP_MIN + 10 }, width, height);
}

export const DotsFloatingWidget: React.FC<Props> = ({
  dotsState,
  expanded,
  occluded,
  onStateChange,
  onSetExpanded,
  onHide,
}) => {
  const [expandedSize, setExpandedSize] = useState<Size>(loadInitialSize);
  const [maximized, setMaximized] = useState(false);
  const [viewport, setViewport] = useState<Size>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1480,
    height: typeof window !== 'undefined' ? window.innerHeight : 940,
  }));
  const activeWidth = expanded ? expandedSize.width : COMPACT_WIDTH;
  const activeHeight = expanded ? expandedSize.height : COMPACT_APPROX_HEIGHT;

  const [pos, setPos] = useState<Pos>(() => loadInitialPos(activeWidth, activeHeight));
  const [dragging, setDragging] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [pendingAction, setPendingAction] = useState<DotsCallAction | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  /** The reload waiting for the user's yes because it could end a call. */
  const [confirmReload, setConfirmReload] = useState<'reconnect' | 'reload' | 'home' | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Reset temporary maximize when collapsing back to the compact call card
  useEffect(() => {
    if (!expanded && maximized) setMaximized(false);
  }, [expanded, maximized]);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const resizeRef = useRef<{ startX: number; startY: number; origW: number; origH: number } | null>(null);

  const isCallActive = dotsState.callStatus === 'active';

  // Smooth 1-second timer tick strictly anchored to verified callStartedAt
  useEffect(() => {
    if (!isCallActive || dotsState.callStartedAt === undefined) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isCallActive, dotsState.callStartedAt]);

  // Re-clamp position and expanded size whenever mode changes or app window resizes
  useEffect(() => {
    const reclamp = () => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
      setExpandedSize((prev) => clampExpandedSize(prev));
      setPos((prev) =>
        clampPos(
          prev,
          expanded ? expandedSize.width : COMPACT_WIDTH,
          expanded ? expandedSize.height : COMPACT_APPROX_HEIGHT
        )
      );
    };
    reclamp();
    window.addEventListener('resize', reclamp);
    return () => window.removeEventListener('resize', reclamp);
  }, [expanded, expandedSize.width, expandedSize.height]);

  // Persist position & size when not actively dragging/resizing
  useEffect(() => {
    if (!dragging) {
      try {
        localStorage.setItem(POS_STORAGE_KEY, JSON.stringify(pos));
      } catch {
        // ignore
      }
    }
  }, [dragging, pos]);

  useEffect(() => {
    if (!resizing) {
      try {
        localStorage.setItem(SIZE_STORAGE_KEY, JSON.stringify(expandedSize));
      } catch {
        // ignore
      }
    }
  }, [resizing, expandedSize]);

  // Keep the isolated WebContentsView hidden (while keeping the Dot session + active calls alive) when compact,
  // occluded, or embedFailed — without re-firing on every compact drag coordinate update.
  useEffect(() => {
    if (!expanded || occluded || dotsState.embedFailed) {
      void window.commandDeck
        .dotsSetLayout(false, undefined, { widgetActive: true })
        .then(onStateChange)
        .catch(() => {});
    }
  }, [expanded, occluded, dotsState.embedFailed, onStateChange]);

  // Sync native WebContentsView bounds only while the expanded window is actively shown.
  useEffect(() => {
    if (!expanded || occluded || dotsState.embedFailed) return;
    let rafId: number | null = null;

    const pushLayout = () => {
      rafId = null;
      const el = hostRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const width = Math.max(0, Math.round(rect.width));
      const height = Math.max(0, Math.round(rect.height));
      if (width === 0 || height === 0) {
        void window.commandDeck
          .dotsSetLayout(false, undefined, { widgetActive: true })
          .then(onStateChange)
          .catch(() => {});
        return;
      }
      void window.commandDeck
        .dotsSetLayout(
          true,
          {
            x: Math.max(0, Math.round(rect.left)),
            y: Math.max(0, Math.round(rect.top)),
            width,
            height,
          },
          { widgetActive: true }
        )
        .then(onStateChange)
        .catch(() => {});
    };

    const schedule = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(pushLayout);
    };

    schedule();

    const el = hostRef.current;
    const ro = el ? new ResizeObserver(schedule) : null;
    if (el && ro) ro.observe(el);
    window.addEventListener('resize', schedule);

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [
    expanded,
    maximized,
    occluded,
    dotsState.embedFailed,
    pos.x,
    pos.y,
    expandedSize.width,
    expandedSize.height,
    viewport.width,
    viewport.height,
    onStateChange,
  ]);

  const flashNotice = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => {
      setNotice((cur) => (cur === msg ? null : cur));
    }, 3500);
  }, []);

  const handleCallAction = useCallback(
    async (action: DotsCallAction) => {
      if (pendingAction) return;
      setPendingAction(action);
      setNotice(null);
      try {
        const res = await window.commandDeck.dotsCallAction(action);
        if (res.state) onStateChange(res.state);
        if (!res.ok) {
          flashNotice(res.message);
        }
      } catch {
        flashNotice('Could not reach the official Dots view. Click Expand to inspect.');
      } finally {
        setPendingAction(null);
      }
    },
    [pendingAction, onStateChange, flashNotice]
  );

  const handleOpenExternalApp = useCallback(async () => {
    try {
      const res = await window.commandDeck.dotsOpenExternalApp();
      if (res.ok) {
        flashNotice(
          res.mode === 'focused'
            ? 'Focused browser window'
            : res.browser
              ? `Opened in ${res.browser}`
              : 'Opened in browser'
        );
      }
    } catch {
      // ignore
    }
  }, [flashNotice]);

  const handleRetryEmbed = useCallback(() => {
    void window.commandDeck
      .dotsNavigateHome()
      .then(onStateChange)
      .catch(() => {});
  }, [onStateChange]);

  const reconnect = useCallback(
    async (confirmed: boolean) => {
      if (reconnecting) return;
      setReconnecting(true);
      setConfirmReload(null);
      try {
        const res = await window.commandDeck.dotsRecover(confirmed);
        onStateChange(res.state);
        if (res.outcome === 'confirm') setConfirmReload('reconnect');
        else if (res.outcome === 'controls-back') flashNotice('Call controls are back.');
        else if (res.outcome === 'busy') flashNotice('Still waiting for the last action. Try again in a few seconds.');
        else if (res.outcome === 'failed') flashNotice('Could not reopen your Dot. Try again.');
      } catch {
        flashNotice('Could not reopen your Dot. Try again.');
      } finally {
        setReconnecting(false);
      }
    },
    [reconnecting, onStateChange, flashNotice]
  );

  const reloadPage = useCallback(
    (kind: 'reload' | 'home') => {
      setConfirmReload(null);
      const api = window.commandDeck;
      void (kind === 'home' ? api.dotsNavigateHome() : api.dotsReload()).then(onStateChange).catch(() => {});
    },
    [onStateChange]
  );

  const onDragPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return;
    if (expanded && maximized) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pos.x, origY: pos.y };
    setDragging(true);
  };

  const onDragPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragRef.current;
    if (!st) return;
    const next = clampPos(
      { x: st.origX + (e.clientX - st.startX), y: st.origY + (e.clientY - st.startY) },
      activeWidth,
      activeHeight
    );
    setPos(next);
  };

  const onDragPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragRef.current = null;
    setDragging(false);
  };

  const onResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origW: expandedSize.width,
      origH: expandedSize.height,
    };
    setResizing(true);
  };

  const onResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = resizeRef.current;
    if (!st) return;
    const nextSize = clampExpandedSize({
      width: st.origW + (e.clientX - st.startX),
      height: st.origH + (e.clientY - st.startY),
    });
    setExpandedSize(nextSize);
    setPos((prev) => clampPos(prev, nextSize.width, nextSize.height));
  };

  const onResizePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    resizeRef.current = null;
    setResizing(false);
  };

  const dotName = dotDisplayName(dotsState.dotName);

  const verifiedTimerDisplay =
    isCallActive && dotsState.callStartedAt !== undefined
      ? formatElapsed(Math.floor((nowMs - dotsState.callStartedAt) / 1000))
      : isCallActive && dotsState.timerText
        ? dotsState.timerText
        : '';

  const compact = deriveDotsCompactPresentation(dotsState, pendingAction, verifiedTimerDisplay);
  const subtitleText = compact.subtitle;

  // An open question goes away with its reason: the controls came back, or the call ended.
  const canReconnect = RECONNECT_MODES.has(compact.mode);
  const mayEndCall = reloadMayEndCall(dotsState);
  useEffect(() => {
    if (confirmReload && !(confirmReload === 'reconnect' ? canReconnect : mayEndCall)) setConfirmReload(null);
  }, [confirmReload, canReconnect, mayEndCall]);
  useEffect(() => setConfirmReload(null), [expanded]);

  const signInMode = compact.mode === 'sign-in';
  const reconnectButton = (
    <button
      type="button"
      disabled={reconnecting}
      onClick={() => void reconnect(false)}
      aria-label="Reconnect"
      className="floating-theme-pill-btn shrink-0 h-[42px] px-3.5 rounded-full text-[13px] font-medium transition-colors disabled:opacity-60"
      title="Look for the call controls again, and reopen just your Dot if they stay gone. Asks first if a call could still be on."
    >
      {reconnecting ? <Loader2 className="w-4 h-4 animate-spin" /> : signInMode ? <RotateCw className="w-3.5 h-3.5" /> : 'Reconnect'}
    </button>
  );

  if (!expanded) {
    // Compact floating call card matching the active theme surface of the floating status card
    return (
      <div
        style={{
          left: `${pos.x}px`,
          top: `${confirmReload ? clampPos(pos, COMPACT_WIDTH, COMPACT_APPROX_HEIGHT + CONFIRM_EXTRA_HEIGHT).y : pos.y}px`,
          width: `${COMPACT_WIDTH}px`,
        }}
        className="floating-theme-card fixed z-40 flex flex-col rounded-[20px] border overflow-hidden select-none"
      >
        {notice && (
          <div className="px-3.5 py-1.5 bg-amber-500/12 border-b border-amber-400/20 text-[11px] text-amber-200 leading-snug">
            {notice}
          </div>
        )}

        {/* Top Row (draggable header region: Dot avatar + name + verified mm:ss timer + quiet window controls) */}
        <div
          onPointerDown={onDragPointerDown}
          onPointerMove={onDragPointerMove}
          onPointerUp={onDragPointerUp}
          onPointerCancel={onDragPointerUp}
          className={`px-3.5 pt-3 pb-2.5 flex items-start justify-between gap-2 ${
            dragging ? 'cursor-grabbing' : 'cursor-grab'
          }`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => onSetExpanded(true)}
              className="p-0 m-0 bg-transparent border-0 flex items-center justify-center shrink-0 rounded-lg focus:outline-none hover:opacity-95 transition-opacity"
              title={`Expand ${dotName} conversation & profile`}
            >
              <DotAvatar dotName={dotsState.dotName} size="card" />
            </button>
            <div className="min-w-0">
              <div className="text-[15.5px] font-semibold tracking-[-0.01em] text-white leading-[20px] truncate">
                {dotName}
              </div>
              <div className="mt-0.5 text-[13.5px] font-normal text-slate-400 tabular-nums leading-[18px] h-[18px] truncate">
                {subtitleText}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-0.5 shrink-0 -mr-1 -mt-0.5">
            <button
              type="button"
              onClick={() => onSetExpanded(true)}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.08] transition-colors"
              title="Expand to conversation & profile"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onHide}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.08] transition-colors"
              title="Hide widget (keeps session & active call alive)"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Bottom Pill Action Row */}
        <div className="px-3.5 pb-3.5">
          {dotsState.embedFailed ? (
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => void handleOpenExternalApp()}
                className="floating-theme-pill-btn flex-1 h-[42px] rounded-full text-[13px] font-medium flex items-center justify-center gap-1.5 transition-colors"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Browser App</span>
              </button>
              <button
                type="button"
                onClick={handleRetryEmbed}
                className="floating-theme-pill-btn h-[42px] px-4 rounded-full text-[13px] transition-colors"
              >
                Retry
              </button>
            </div>
          ) : confirmReload ? (
            <div role="alertdialog" aria-label="Reload your Dot?">
              <p className="mb-2.5 text-[12px] leading-snug text-amber-200">
                This reloads your Dot. If a call is still on, it will end.
              </p>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setConfirmReload(null)}
                  className="floating-theme-pill-btn flex-1 h-[42px] rounded-full text-[13px] font-medium transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void reconnect(true)}
                  className="flex-1 h-[42px] rounded-full bg-[#d9442e] hover:bg-[#e5503a] text-white text-[13px] font-medium transition-colors"
                >
                  Reload Dot
                </button>
              </div>
            </div>
          ) : canReconnect ? (
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => onSetExpanded(true)}
                className="floating-theme-pill-btn flex-1 h-[42px] rounded-full text-[13px] font-medium transition-colors"
                title={
                  compact.mode === 'call-controls-lost'
                    ? "Mute and hang-up can't be used from here right now. Your call may still be running: open the official view to mute or end it."
                    : 'Open the official ChatGPT Dots interface for sign-in, permissions, or controls'
                }
              >
                {compact.mode === 'call-controls-lost' ? 'Open Controls' : signInMode ? 'Sign in to ChatGPT Dots' : 'Open View'}
              </button>
              {reconnectButton}
            </div>
          ) : isCallActive ? (
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                disabled={pendingAction !== null || !dotsState.controls.canMute}
                onClick={() => void handleCallAction('toggle-mute')}
                className="floating-theme-pill-btn flex-1 h-[42px] rounded-full flex items-center justify-center transition-colors disabled:opacity-60"
                aria-label={dotsState.muted ? 'Unmute microphone' : 'Mute microphone'}
                title={
                  pendingAction === 'toggle-mute'
                    ? 'Confirming mute state…'
                    : dotsState.muted
                      ? 'Unmute microphone'
                      : 'Mute microphone'
                }
              >
                {pendingAction === 'toggle-mute' ? (
                  <Loader2 className="w-[18px] h-[18px] animate-spin text-slate-200" />
                ) : dotsState.muted ? (
                  <MicOff className="w-[18px] h-[18px]" />
                ) : (
                  <Mic className="w-[18px] h-[18px]" />
                )}
              </button>

              <button
                type="button"
                disabled={pendingAction !== null || !dotsState.controls.canEnd}
                onClick={() => void handleCallAction('end')}
                className="flex-1 h-[42px] rounded-full bg-[#d9442e] hover:bg-[#e5503a] text-white flex items-center justify-center transition-colors disabled:opacity-60"
                aria-label="Hang up"
                title={pendingAction === 'end' ? 'Ending call…' : 'Hang up'}
              >
                {pendingAction === 'end' ? (
                  <Loader2 className="w-[18px] h-[18px] animate-spin" />
                ) : (
                  <Phone className="w-[18px] h-[18px] rotate-[135deg] fill-current" />
                )}
              </button>
            </div>
          ) : compact.mode === 'ready' ? (
            <button
              type="button"
              disabled={pendingAction !== null}
              onClick={() => void handleCallAction('start')}
              className="floating-theme-pill-btn w-full h-[42px] rounded-full flex items-center justify-center gap-2 text-[13.5px] font-medium transition-colors disabled:opacity-60"
              title={`Call ${dotName}`}
            >
              {pendingAction === 'start' ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin text-slate-200" />
                  <span>Calling…</span>
                </>
              ) : (
                <>
                  <Phone className="w-4 h-4" />
                  <span>Call</span>
                </>
              )}
            </button>
          ) : (
            <button
              type="button"
              disabled
              className="floating-theme-pill-btn w-full h-[42px] rounded-full flex items-center justify-center gap-2 text-[13px] font-medium opacity-80 cursor-default"
              title={`Connecting to ${dotName}…`}
            >
              <Loader2 className="w-4 h-4 animate-spin text-slate-400" />
              <span>Connecting…</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  // Expanded floating window hosting the official ChatGPT Dots WebContentsView
  // Supports temporary maximize/restore for viewing large attachments without altering saved size/position.
  const expandedBoxStyle = maximized
    ? {
        left: `${EDGE_MARGIN}px`,
        top: `${TITLEBAR_TOP_MIN}px`,
        width: `${Math.max(MIN_EXPANDED_W, viewport.width - EDGE_MARGIN * 2)}px`,
        height: `${Math.max(MIN_EXPANDED_H, viewport.height - TITLEBAR_TOP_MIN - EDGE_MARGIN)}px`,
      }
    : {
        left: `${pos.x}px`,
        top: `${pos.y}px`,
        width: `${expandedSize.width}px`,
        height: `${expandedSize.height}px`,
      };

  return (
    <div
      style={expandedBoxStyle}
      className="floating-theme-card fixed z-40 flex flex-col rounded-[18px] border overflow-hidden select-none"
    >
      {/* Draggable Expanded Header (double-click to toggle temporary maximize/restore) */}
      <div
        onPointerDown={onDragPointerDown}
        onPointerMove={onDragPointerMove}
        onPointerUp={onDragPointerUp}
        onPointerCancel={onDragPointerUp}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          setMaximized((m) => !m);
        }}
        className={`floating-theme-subsurface h-9 shrink-0 px-3 flex items-center justify-between gap-2 border-b ${
          maximized ? 'cursor-default' : dragging ? 'cursor-grabbing' : 'cursor-grab'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <DotAvatar dotName={dotsState.dotName} size="header" />
          <span className="text-[12.5px] font-semibold text-white truncate">{dotName}</span>
          {isCallActive && verifiedTimerDisplay && (
            <span className="text-[12px] text-slate-400 tabular-nums shrink-0">{verifiedTimerDisplay}</span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {dotsState.canGoBack && (
            <button
              type="button"
              onClick={() => void window.commandDeck.dotsGoBack()}
              className="p-1.5 rounded-md hover:bg-white/[0.08] text-slate-400 hover:text-white transition-colors"
              title="Back"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => (mayEndCall ? setConfirmReload('reload') : reloadPage('reload'))}
            className="p-1.5 rounded-md hover:bg-white/[0.08] text-slate-400 hover:text-white transition-colors"
            title="Reload official Dots view"
          >
            <RotateCw className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => (mayEndCall ? setConfirmReload('home') : reloadPage('home'))}
            className="p-1.5 rounded-md hover:bg-white/[0.08] text-slate-400 hover:text-white transition-colors"
            title="Go to chatgpt.com/dots"
          >
            <Home className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => setMaximized((m) => !m)}
            className="p-1.5 rounded-md hover:bg-white/[0.1] text-slate-300 hover:text-white transition-colors"
            title={maximized ? 'Restore expanded window size' : 'Maximize expanded window to view large attachments'}
            aria-label={maximized ? 'Restore expanded window size' : 'Maximize expanded window'}
          >
            {maximized ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => {
              setMaximized(false);
              onSetExpanded(false);
            }}
            className="p-1.5 rounded-md hover:bg-white/[0.1] text-slate-300 hover:text-white transition-colors"
            title="Collapse to compact call card"
            aria-label="Collapse to compact call card"
          >
            <ChevronsDownUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void handleOpenExternalApp()}
            className="p-1.5 rounded-md hover:bg-white/[0.1] text-slate-400 hover:text-white transition-colors"
            title="Open or focus ChatGPT Dots in external browser app window"
          >
            <ExternalLink className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={onHide}
            className="p-1.5 rounded-md hover:bg-white/[0.12] text-slate-400 hover:text-white transition-colors"
            title={`Hide ${dotName} widget (keeps session & active call alive)`}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {notice && (
        <div className="px-3.5 py-1.5 bg-amber-500/12 border-b border-amber-400/20 text-[11px] text-amber-200 leading-snug">
          {notice}
        </div>
      )}

      {(confirmReload === 'reload' || confirmReload === 'home') && (
        <div
          role="alertdialog"
          aria-label="Reload your Dot?"
          className="px-3 py-1.5 flex items-center justify-between gap-2 bg-amber-500/12 border-b border-amber-400/20 text-[12px] text-amber-200"
        >
          <span>This reloads your Dot. If a call is still on, it will end.</span>
          <span className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setConfirmReload(null)}
              className="floating-theme-pill-btn px-2.5 py-1 rounded-full font-medium transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => reloadPage(confirmReload)}
              className="px-2.5 py-1 rounded-full bg-[#d9442e] hover:bg-[#e5503a] text-white font-medium transition-colors"
            >
              Reload Dot
            </button>
          </span>
        </div>
      )}

      <div
        style={{ backgroundColor: 'color-mix(in srgb, var(--bg-base) 92%, #000)' }}
        className="relative flex-1 min-h-0 flex flex-col"
      >
        <div ref={hostRef} className="relative flex-1 min-h-0 flex items-center justify-center">
          {dotsState.embedFailed ? (
            <div className="max-w-xs mx-4 rounded-xl border border-amber-400/25 bg-white/[0.03] p-4 text-center space-y-3">
              <div className="inline-flex items-center justify-center w-9 h-9 rounded-full bg-amber-500/15 border border-amber-400/30">
                <AlertTriangle className="w-4 h-4 text-amber-300" />
              </div>
              <div className="space-y-1">
                <h2 className="text-[13px] font-semibold text-white">Embedded Dots view unavailable</h2>
                <p className="text-[12px] text-slate-400 leading-relaxed">
                  {dotsState.errorMessage || 'ChatGPT Dots could not finish loading inside the embedded view.'}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void handleOpenExternalApp()}
                  className="floating-theme-pill-btn inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[12px] font-medium transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open Browser App</span>
                </button>
                <button
                  type="button"
                  onClick={handleRetryEmbed}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/[0.06] hover:bg-white/[0.12] text-[12px] text-slate-200 transition-colors"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                  <span>Retry</span>
                </button>
              </div>
            </div>
          ) : occluded ? (
            <div className="px-4 text-center text-[12px] text-slate-500">
              Paused visually while overlay is open — {dotName} &amp; audio stay live
            </div>
          ) : !dotsState.visible ? (
            <div className="flex items-center gap-2 text-[12px] text-slate-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />
              <span>Loading {dotName}…</span>
            </div>
          ) : null}
        </div>

        {/* Bottom-right resize handle (hidden while temporarily maximized) */}
        {!maximized && (
          <div
            onPointerDown={onResizePointerDown}
            onPointerMove={onResizePointerMove}
            onPointerUp={onResizePointerUp}
            onPointerCancel={onResizePointerUp}
            onDoubleClick={() => setExpandedSize(clampExpandedSize(DEFAULT_EXPANDED_SIZE))}
            title="Drag to resize (double-click to reset)"
            className={`floating-theme-subsurface h-3.5 shrink-0 flex items-center justify-end pr-1.5 border-t cursor-nwse-resize ${
              resizing ? 'text-white' : 'text-slate-500 hover:text-slate-300'
            }`}
          >
            <span className="text-[10px] leading-none">◢</span>
          </div>
        )}
      </div>
    </div>
  );
};
