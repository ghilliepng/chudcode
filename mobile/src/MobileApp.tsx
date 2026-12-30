import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FileDiff,
  GitBranch,
  KeyRound,
  Loader2,
  Menu,
  ShieldAlert,
  Wifi,
  WifiOff,
  Wrench,
  X,
} from 'lucide-react';
import type {
  BackgroundTaskInfo,
  ChatFileAttachment,
  ChatMessage,
  ConfirmationDecision,
  CustomThemeColors,
  EffortLevel,
  GitInfo,
  PendingConfirmationRequest,
  PermissionMode,
  Project,
  ProjectCommandItem,
  ProviderId,
  ProviderStatus,
  Session,
  StreamEventPayload,
  ToolActivity,
  UsageAnalyticsResponse,
} from '../../shared/types';
import { autoResumeLabel } from '../../shared/autoResume';
import {
  formatTurnTimestamp,
  formatTurnTimestampFull,
  resolveTurnCompletedAt,
} from '../../shared/turnTimestamp';
import { parseSyntheticUserMessage } from '../../shared/syntheticUserMessage';
import { parseDotMessage } from '../../shared/dotMessage';
import { composerConfigAfterSnapshot } from '../../shared/composerConfig';
import { addConfirmation, removeConfirmation, type ConfirmationQueues } from '../../shared/confirmationQueue';
import { ConfirmCard } from '../../src/components/ConfirmCard';
import { ZoomableImage } from '../../src/components/ZoomableImage';
import { ErrorBoundary } from '../../src/components/ErrorBoundary';
import { reuseArray, shareSession, upsertSession } from '../../src/utils/sessionShare';
import { MobileMarkdown } from './components/MobileMarkdown';
import { SessionDrawer } from './components/SessionDrawer';
import { GitSheet } from './components/GitSheet';
import { MobileComposer, type MobileQueuedItem } from './components/MobileComposer';
import { ConnectGate, type ConnectMachine, type ConnectUser } from './components/ConnectGate';
import { PairScreen, type PairPhase } from './components/PairScreen';
import {
  E2ETransport,
  RemoteApiError,
  SecureImg,
  clearStoredDevices,
  deleteStoredDevice,
  fetchPairInfo,
  loadStoredDevice,
  pairWithPc,
  remoteImageSrc,
  saveStoredDevice,
  setActiveTransport,
  useResolvedImageSrc,
} from './e2eClient';

const TOKEN_STORAGE_KEY = 'chudcode:remote:token:v1';
const ALERTS_STORAGE_KEY = 'chudcode:remote:alerts:v1';
const CONNECT_TOKEN_KEY = 'chudcode:connect:auth:v1';
const CONNECT_MACHINE_KEY = 'chudcode:connect:machine:v1';

interface RemoteStatePayload {
  ok: boolean;
  projects: Project[];
  sessions: Session[];
  providerStatuses: ProviderStatus[];
  ollamaModels: string[];
  pendingConfirmations: PendingConfirmationRequest[];
  theme?: CustomThemeColors;
  defaults: {
    provider: ProviderId;
    model: string;
    effort: EffortLevel;
    permissionMode: PermissionMode;
  };
}

function extractInitialToken(): string {
  try {
    const hash = window.location.hash || '';
    const m = /(?:^#|&)token=([^&]+)/.exec(hash);
    if (m?.[1]) {
      const decoded = decodeURIComponent(m[1]).trim();
      if (decoded) {
        window.localStorage.setItem(TOKEN_STORAGE_KEY, decoded);
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
        return decoded;
      }
    }
    return (window.localStorage.getItem(TOKEN_STORAGE_KEY) || '').trim();
  } catch {
    return '';
  }
}

function describeThisDevice(): string {
  const ua = navigator.userAgent || '';
  const osName = /iPhone/i.test(ua)
    ? 'iPhone'
    : /iPad/i.test(ua)
      ? 'iPad'
      : /Android/i.test(ua)
        ? 'Android'
        : /Macintosh|Mac OS/i.test(ua)
          ? 'Mac'
          : /Windows/i.test(ua)
            ? 'Windows'
            : 'Phone';
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches;
  return `${osName} · ${standalone ? 'Home Screen app' : 'Browser'}`;
}

function formatDuration(ms?: number): string {
  if (!ms || ms < 500) return '';
  const totalSec = Math.max(1, Math.round(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function looksLikeNeedsInput(session?: Session): boolean {
  if (!session) return false;
  if (session.status === 'rate_limited') return true;
  const lastAssistant = [...session.messages]
    .reverse()
    .find((m) => m.role === 'assistant' && !m.isError);
  if (!lastAssistant) return false;
  const cleaned = (lastAssistant.content || '').replace(/```[\s\S]*?```/g, '').trim();
  if (!cleaned) return false;
  const tail = cleaned.slice(-340);
  const lines = tail
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1] || '';
  if (/\?\s*[\)"'\]]*$/.test(lastLine)) return true;
  return /\b(would you like|do you want|should i|which (one|option|approach)|let me know|please confirm|want me to|ready to proceed)\b/i.test(
    tail
  );
}

function readFileAsBase64(file: File): Promise<{ base64: string; dataUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const idx = dataUrl.indexOf(',');
      resolve({
        dataUrl,
        base64: idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl,
      });
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

const MobileBackgroundActivityBlock: React.FC<{
  subagents: Session[];
  tasks: BackgroundTaskInfo[];
  onSelectSession: (sid: string) => void;
}> = ({ subagents, tasks, onSelectSession }) => {
  const [expanded, setExpanded] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  if (subagents.length === 0 && tasks.length === 0) return null;

  const getSubSummary = (s: Session) => {
    const tools = s.messages.flatMap((m) => m.tools || []);
    const runningTool = [...tools].reverse().find((t) => t.status === 'running');
    const startedAt = s.messages.find((m) => m.role === 'assistant')?.startedAt || s.createdAt;
    return {
      session: s,
      role: s.subagentRole || s.title || 'Subagent',
      detail: s.stateDetail || runningTool?.summary || tools[tools.length - 1]?.summary || 'Working…',
      elapsed: formatDuration(Math.max(1000, nowTick - startedAt)),
      recentTools: tools.slice(-4),
    };
  };

  const subs = subagents.map(getSubSummary);
  const label =
    subs.length === 1 && tasks.length === 0
      ? `Subagent · ${subs[0].role}`
      : subs.length === 0 && tasks.length === 1
        ? `Task · ${tasks[0].label}`
        : `${subs.length > 0 ? `${subs.length} subagent${subs.length === 1 ? '' : 's'}` : ''}${
            subs.length > 0 && tasks.length > 0 ? ' · ' : ''
          }${tasks.length > 0 ? `${tasks.length} task${tasks.length === 1 ? '' : 's'}` : ''} running`;

  return (
    <div className="rounded-xl border border-sky-400/25 bg-sky-500/[0.06] overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full px-3 py-2 flex items-center justify-between gap-2 text-[12.5px] text-sky-100"
      >
        <span className="flex items-center gap-2 min-w-0">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400 shrink-0" />
          <span className="truncate font-medium">{label}</span>
        </span>
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
        )}
      </button>

      {!expanded && (
        <div className="px-3 pb-2 space-y-1 border-t border-white/[0.06] pt-1.5">
          {subs.map((sub) => (
            <div key={sub.session.id} className="flex items-center gap-1.5 text-[11.5px] text-slate-300">
              <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse shrink-0" />
              <span className="font-medium text-white shrink-0 max-w-[110px] truncate">{sub.role}</span>
              <span className="text-slate-400 font-mono truncate flex-1">{sub.detail}</span>
              <span className="font-mono text-slate-500 shrink-0">{sub.elapsed}</span>
            </div>
          ))}
          {tasks.map((task) => (
            <div key={task.id} className="flex items-center gap-1.5 text-[11.5px] text-slate-300">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse shrink-0" />
              <span className="font-medium text-white shrink-0 max-w-[120px] truncate">{task.label}</span>
              <span className="text-slate-400 font-mono truncate flex-1">{task.stateDetail || 'Running…'}</span>
              <span className="font-mono text-slate-500 shrink-0">
                {formatDuration(Math.max(1000, nowTick - task.startedAt))}
              </span>
            </div>
          ))}
        </div>
      )}

      {expanded && (
        <div className="px-3 pb-2.5 pt-2 space-y-2 border-t border-white/[0.06]">
          {subs.map((sub) => (
            <div key={sub.session.id} className="rounded-lg bg-black/30 border border-white/[0.07] p-2 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-semibold text-white truncate">{sub.role}</span>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-[11px] font-mono text-slate-400">{sub.elapsed}</span>
                  <button
                    type="button"
                    onClick={() => onSelectSession(sub.session.id)}
                    className="px-2 py-0.5 rounded bg-white/[0.08] text-[11px] text-sky-300"
                  >
                    Open
                  </button>
                </div>
              </div>
              <div className="text-[11px] font-mono text-sky-200/90 truncate">{sub.detail}</div>
              {sub.recentTools.map((t) => (
                <div key={t.id} className="flex items-center gap-1.5 text-[11px] text-slate-400 font-mono">
                  {t.status === 'running' ? (
                    <Loader2 className="w-3 h-3 animate-spin text-sky-400 shrink-0" />
                  ) : t.status === 'error' ? (
                    <AlertTriangle className="w-3 h-3 text-rose-400 shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                  )}
                  <span className="truncate">{t.summary || t.name}</span>
                </div>
              ))}
            </div>
          ))}
          {tasks.map((task) => (
            <div key={task.id} className="rounded-lg bg-black/30 border border-white/[0.07] p-2 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-semibold text-white truncate">{task.label}</span>
                <span className="text-[11px] font-mono text-slate-400 shrink-0">
                  {formatDuration(Math.max(1000, nowTick - task.startedAt))}
                </span>
              </div>
              {task.stateDetail && (
                <div className="text-[11px] font-mono text-amber-200/90 truncate">{task.stateDetail}</div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const LiveStreamingBar: React.FC<{ startedAt?: number }> = React.memo(({ startedAt }) => {
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const elapsed = startedAt ? formatDuration(nowTick - startedAt) : '';
  return (
    <div className="flex items-center gap-2 text-[12.5px] text-sky-300 px-1 py-1">
      <Loader2 className="w-3.5 h-3.5 animate-spin" />
      <span>Streaming live from PC{elapsed ? ` · ${elapsed}` : '…'}</span>
    </div>
  );
});

/** Read-only: when the PC will continue a session a usage limit stopped. */
const AutoResumeNote: React.FC<{ session: Session }> = ({ session }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [session.autoResume?.at]);
  const label = autoResumeLabel(session.autoResume, now);
  if (!label) return null;
  return (
    <div className="flex items-center gap-2 text-[12.5px] text-amber-200 px-1 py-1">
      <Clock className="w-3.5 h-3.5 shrink-0" />
      <span>{label}</span>
    </div>
  );
};

const MessageBubble: React.FC<{
  msg: ChatMessage;
  isRunning?: boolean;
  isWaitingForReply?: boolean;
  token: string;
  apiBase?: string;
  onOpenDiffFile?: (filePath: string) => void;
  onZoomImage?: (src: string, caption?: string) => void;
  subagents?: Session[];
  expandedSubs?: Record<string, boolean>;
  onToggleSub?: (id: string) => void;
}> = React.memo(({ msg, isRunning = false, isWaitingForReply = false, token, apiBase = '', onOpenDiffFile, onZoomImage, subagents, expandedSubs, onToggleSub }) => {
  const [showThinking, setShowThinking] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [showSynthetic, setShowSynthetic] = useState(false);

  const imageList = useMemo(() => {
    const out: { src: string; caption?: string }[] = [];
    const pushImg = (src?: string, pathStr?: string, caption?: string) => {
      const resolved =
        src ||
        (pathStr ? remoteImageSrc(pathStr) : '');
      if (resolved && !out.some((x) => x.src === resolved)) {
        out.push({ src: resolved, caption });
      }
    };
    for (const img of msg.images || []) {
      pushImg(img.dataUrl, img.path, img.caption);
    }
    for (const b of msg.blocks || []) {
      if (b.type === 'image') pushImg(b.image.dataUrl, b.image.path, b.image.caption);
    }
    for (const att of msg.attachments || []) {
      if (att.isImage) pushImg(att.previewDataUrl, att.path, att.name);
    }
    return out;
  }, [msg.images, msg.blocks, msg.attachments, token, apiBase]);

  if (msg.role === 'user') {
    const dotMessage = parseDotMessage(msg);
    const synthetic = !dotMessage && imageList.length === 0 ? parseSyntheticUserMessage(msg) : null;
    if (synthetic) {
      return (
        <div className="space-y-1.5">
          <button
            type="button"
            onClick={() => setShowSynthetic((v) => !v)}
            className="inline-flex items-center gap-1.5 max-w-full px-2.5 py-1.5 rounded-xl bg-white/[0.04] border border-white/[0.08] text-[12px] text-slate-300 text-left"
          >
            {synthetic.kind === 'side-session-report' ? (
              synthetic.anyWaiting ? (
                <Clock className="w-3.5 h-3.5 text-amber-300 shrink-0" />
              ) : synthetic.hasError ? (
                <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
              ) : (
                <GitBranch className="w-3.5 h-3.5 text-sky-400 shrink-0" />
              )
            ) : (
              <GitBranch className="w-3.5 h-3.5 text-sky-400 shrink-0" />
            )}
            <span className="truncate">{synthetic.summary}</span>
            {showSynthetic ? (
              <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            )}
          </button>
          {showSynthetic && (
            <div className="rounded-xl border border-white/[0.08] bg-white/[0.03] p-3 space-y-2 text-[12px] text-slate-300">
              {synthetic.kind === 'peer-message' ? (
                <div className="whitespace-pre-wrap break-words text-slate-200 leading-relaxed">
                  {synthetic.body}
                </div>
              ) : (
                <>
                  {synthetic.items.map((item, idx) => (
                    <div
                      key={`${item.sessionId || item.title}-${idx}`}
                      className="space-y-1 pb-2 last:pb-0 border-b last:border-b-0 border-white/[0.06]"
                    >
                      <div className="flex items-center flex-wrap gap-1.5">
                        <span className="font-medium text-slate-100">{item.title}</span>
                        <span className="text-[10.5px] text-slate-400">({item.status})</span>
                        {item.branch && (
                          <span className="font-mono text-[10.5px] text-slate-400">{item.branch}</span>
                        )}
                      </div>
                      {item.excerpt && (
                        <div className="whitespace-pre-wrap break-words text-slate-200 leading-relaxed max-h-56 overflow-y-auto">
                          {item.excerpt}
                        </div>
                      )}
                    </div>
                  ))}
                  {synthetic.linkedStatus && (
                    <div className="text-[11px] font-mono text-slate-400">{synthetic.linkedStatus}</div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      );
    }

    return (
      <div className="flex flex-col items-end gap-1.5">
        {imageList.length > 0 && (
          <div className="flex flex-wrap justify-end gap-1.5 max-w-[86%]">
            {imageList.map((im) => (
              <button
                key={im.src}
                type="button"
                onClick={() => onZoomImage?.(im.src, im.caption)}
                className="rounded-xl overflow-hidden border border-white/15 bg-black/40"
              >
                <SecureImg src={im.src} alt={im.caption || 'Attachment'} className="max-h-36 object-cover" />
              </button>
            ))}
          </div>
        )}
        {msg.autoResume && (
          <span className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/25 text-[10.5px] text-amber-200">
            auto-resume
          </span>
        )}
        <div
          style={{
            backgroundColor: 'color-mix(in srgb, var(--accent) 18%, transparent)',
            borderColor: 'color-mix(in srgb, var(--accent) 34%, transparent)',
          }}
          className="max-w-[88%] rounded-2xl rounded-br-md border px-3.5 py-2.5 text-[14.5px] text-white whitespace-pre-wrap break-words leading-relaxed"
        >
          {dotMessage ? (
            <>
              {dotMessage.body}
              <span className={`block text-[11.5px] text-slate-300/75 ${dotMessage.body ? 'mt-1.5' : ''}`}>
                {dotMessage.displaySuffix}
              </span>
            </>
          ) : (
            msg.content
          )}
        </div>
      </div>
    );
  }

  const allTools = msg.tools || [];
  const subPairs = (subagents || [])
    .map((c) => ({ child: c, tool: allTools.find((t) => t.id === c.originToolUseId || t.childSessionId === c.id) }))
    .filter((p): p is { child: Session; tool: ToolActivity } => Boolean(p.tool));
  const subToolIds = new Set(subPairs.map((p) => p.tool.id));
  const tools = allTools.filter((t) => !subToolIds.has(t.id));
  const runningTool = tools.find((t) => t.status === 'running');
  const durationLabel = formatDuration(msg.durationMs);
  const completedAt = resolveTurnCompletedAt([msg], {
    isRunningTurn: isRunning,
    isWaitingForReply,
  });
  const completedAtLabel = completedAt ? formatTurnTimestamp(completedAt) : '';

  return (
    <div className="space-y-2">
      {msg.thinking && (
        <div className="rounded-xl border border-white/[0.08] bg-white/[0.03] overflow-hidden">
          <button
            type="button"
            onClick={() => setShowThinking((v) => !v)}
            className="w-full px-3 py-2 flex items-center justify-between text-[12px] text-slate-400"
          >
            <span className="flex items-center gap-1.5">
              <Brain className="w-3.5 h-3.5 text-purple-300" />
              <span>Thinking</span>
            </span>
            {showThinking ? (
              <ChevronDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" />
            )}
          </button>
          {showThinking && (
            <div className="px-3 pb-2.5 text-[12px] text-slate-400 whitespace-pre-wrap max-h-56 overflow-y-auto border-t border-white/[0.06] pt-2">
              {msg.thinking}
            </div>
          )}
        </div>
      )}

      {tools.length > 0 && (
        <div className="rounded-xl border border-white/[0.08] bg-white/[0.03] overflow-hidden">
          <button
            type="button"
            onClick={() => setShowTools((v) => !v)}
            className="w-full px-3 py-2 flex items-center justify-between gap-2 text-[12px] text-slate-300"
          >
            <span className="flex items-center gap-1.5 truncate">
              {runningTool ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400 shrink-0" />
              ) : (
                <Wrench className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              )}
              <span className="truncate">
                {runningTool
                  ? runningTool.summary
                  : `Used ${tools.length} tool${tools.length === 1 ? '' : 's'}`}
              </span>
            </span>
            {showTools ? (
              <ChevronDown className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 shrink-0" />
            )}
          </button>
          {showTools && (
            <div className="px-3 pb-2.5 pt-1.5 space-y-1.5 border-t border-white/[0.06] max-h-60 overflow-y-auto">
              {tools.map((t) => (
                <div
                  key={t.id}
                  className="flex items-start gap-2 text-[11.5px] text-slate-300 bg-black/30 rounded-lg px-2.5 py-1.5"
                >
                  {t.status === 'running' ? (
                    <Loader2 className="w-3 h-3 mt-0.5 animate-spin text-sky-400 shrink-0" />
                  ) : t.status === 'error' ? (
                    <AlertTriangle className="w-3 h-3 mt-0.5 text-rose-400 shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-3 h-3 mt-0.5 text-emerald-400 shrink-0" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-mono text-slate-200 break-words">{t.summary || t.name}</div>
                    {t.outputPreview && (
                      <pre className="mt-1 text-[10.5px] text-slate-400 whitespace-pre-wrap break-all max-h-20 overflow-hidden">
                        {t.outputPreview.slice(0, 260)}
                      </pre>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {subPairs.map((p) => (
        <MobileSubagentCard
          key={p.child.id}
          child={p.child}
          open={Boolean(expandedSubs?.[p.child.id])}
          onToggle={() => onToggleSub?.(p.child.id)}
          token={token}
          apiBase={apiBase}
          onOpenDiffFile={onOpenDiffFile}
          onZoomImage={onZoomImage}
        />
      ))}

      {imageList.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {imageList.map((im) => (
            <button
              key={im.src}
              type="button"
              onClick={() => onZoomImage?.(im.src, im.caption)}
              className="rounded-xl overflow-hidden border border-white/15 bg-black/40"
            >
              <SecureImg src={im.src} alt={im.caption || 'Output image'} className="max-h-52 object-contain" />
            </button>
          ))}
        </div>
      )}

      {msg.content ? (
        <div
          className={`rounded-2xl px-3.5 py-2.5 border ${
            msg.isError
              ? 'bg-rose-500/10 border-rose-400/30 text-rose-200'
              : 'bg-white/[0.04] border-white/[0.07] text-slate-100'
          }`}
        >
          <MobileMarkdown content={msg.content} />
        </div>
      ) : null}

      {/* Per-turn Git Diff Pills + Duration & Timestamp */}
      {(msg.turnDiff?.files.length || durationLabel || completedAtLabel) && (
        <div className="flex items-center flex-wrap gap-1.5 px-0.5 text-[11px]">
          {msg.turnDiff && msg.turnDiff.files.length > 0 && (
            <>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/[0.05] border border-white/[0.08] font-mono">
                <FileDiff className="w-3 h-3 text-slate-400" />
                <span className="text-emerald-300">+{msg.turnDiff.totalAdded}</span>
                <span className="text-rose-300">-{msg.turnDiff.totalDeleted}</span>
              </span>
              {msg.turnDiff.files.slice(0, 4).map((f) => (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => onOpenDiffFile?.(f.path)}
                  className="px-2 py-0.5 rounded-full bg-white/[0.05] active:bg-white/[0.14] border border-white/[0.08] font-mono text-slate-300 truncate max-w-[165px]"
                >
                  {f.path.split(/[\\/]/).pop()}
                </button>
              ))}
            </>
          )}
          {(durationLabel || completedAtLabel) && (
            <span className="inline-flex items-center gap-2 text-slate-500 font-mono ml-auto tabular-nums">
              {durationLabel && (
                <span className="inline-flex items-center gap-1">
                  <Clock className="w-3 h-3" />
                  <span>{durationLabel}</span>
                </span>
              )}
              {completedAtLabel && completedAt && (
                <span title={`Finished ${formatTurnTimestampFull(completedAt)}`}>{completedAtLabel}</span>
              )}
            </span>
          )}
        </div>
      )}
    </div>
  );
});

const MobileSubagentCard: React.FC<{
  child: Session;
  open: boolean;
  onToggle: () => void;
  token: string;
  apiBase?: string;
  onOpenDiffFile?: (filePath: string) => void;
  onZoomImage?: (src: string, caption?: string) => void;
}> = ({ child, open, onToggle, token, apiBase, onOpenDiffFile, onZoomImage }) => {
  const running = child.status === 'running';
  const failed = child.status === 'error' || child.status === 'rate_limited';
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);
  const assistantMsgs = child.messages.filter((m) => m.role === 'assistant');
  const startedAt = assistantMsgs[0]?.startedAt || child.createdAt;
  const last = child.messages[child.messages.length - 1];
  const endedAt = last?.completedAt || child.updatedAt;
  const elapsed = formatDuration(running ? nowTick - startedAt : Math.max(0, endedAt - startedAt));
  const title = child.subagentRole || child.title || 'Subagent';
  return (
    <div className="rounded-xl border border-white/[0.09] bg-white/[0.04] overflow-hidden">
      <button
        type="button"
        onClick={onToggle}
        className="w-full px-3 py-2 flex items-center gap-2 text-[12px] text-slate-300 text-left"
      >
        {running ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400 shrink-0" />
        ) : failed ? (
          <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
        ) : (
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-slate-100 font-medium">{title}</span>
          <span className="block truncate text-[10.5px] text-slate-500 font-mono">
            {child.model} · {running ? 'running' : failed ? 'error' : 'done'}
            {elapsed ? ` · ${elapsed}` : ''}
          </span>
        </span>
        {open ? (
          <ChevronDown className="w-3.5 h-3.5 shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 shrink-0" />
        )}
      </button>
      {open && (
        <div className="px-2.5 py-2 space-y-2 border-t border-white/[0.06] max-h-96 overflow-y-auto">
          {assistantMsgs.length === 0 ? (
            <div className="text-[12px] text-slate-500">{running ? 'Starting…' : 'No output.'}</div>
          ) : (
            assistantMsgs.map((m) => (
              <MessageBubble
                key={m.id}
                msg={m}
                token={token}
                apiBase={apiBase}
                onOpenDiffFile={onOpenDiffFile}
                onZoomImage={onZoomImage}
              />
            ))
          )}
        </div>
      )}
    </div>
  );
};

const MobileLightbox: React.FC<{
  src: string;
  caption?: string;
  onClose: () => void;
}> = ({ src, caption, onClose }) => {
  const resolved = useResolvedImageSrc(src);
  return (
    <div className="fixed inset-0 z-50 bg-black/92 flex flex-col safe-top safe-bottom">
      <button
        type="button"
        onClick={onClose}
        className="absolute top-4 right-4 z-30 p-2 rounded-full bg-white/10 active:bg-white/20 text-white"
        aria-label="Close image"
      >
        <X className="w-5 h-5" />
      </button>
      {resolved ? (
        <ZoomableImage
          src={resolved}
          alt={caption || ''}
          caption={caption}
          onBackdropClick={onClose}
          className="p-3"
        />
      ) : (
        <div
          onClick={onClose}
          className="flex-1 flex items-center justify-center text-slate-400"
        >
          <Loader2 className="w-6 h-6 animate-spin" />
        </div>
      )}
    </div>
  );
};

export const MobileApp: React.FC = () => {
  // Chud Connect (native Chud Code Account + auto-roaming machine broker) state
  const [connectChecked, setConnectChecked] = useState(false);
  const [connectMode, setConnectMode] = useState(false);
  const [connectSignupsAllowed, setConnectSignupsAllowed] = useState(true);
  const [connectInviteRequired, setConnectInviteRequired] = useState(false);
  const [connectAuthToken, setConnectAuthToken] = useState<string>(
    () => (window.localStorage.getItem(CONNECT_TOKEN_KEY) || '').trim()
  );
  const [connectUser, setConnectUser] = useState<ConnectUser | null>(null);
  const [connectMachines, setConnectMachines] = useState<ConnectMachine[]>([]);
  const [selectedMachine, setSelectedMachine] = useState<ConnectMachine | null>(null);
  const [connectPending2fa, setConnectPending2fa] = useState<{
    challengeToken: string;
    email: string;
  } | null>(null);
  const [connectLoading, setConnectLoading] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [apiBase, setApiBase] = useState<string>('');

  // End-to-end encryption: this phone's key for the selected PC
  const [e2e, setE2e] = useState<E2ETransport | null>(null);
  const e2eRef = useRef<E2ETransport | null>(null);
  e2eRef.current = e2e;
  const [pcInfo, setPcInfo] = useState<{ pcId: string; name: string } | null>(null);
  const [needsPairing, setNeedsPairing] = useState(false);
  const [pairPhase, setPairPhase] = useState<PairPhase>('idle');
  const [pairCode, setPairCode] = useState<string | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
  const [e2eRetry, setE2eRetry] = useState(0);
  const pairCancelRef = useRef(false);

  const [token, setToken] = useState<string>(() => extractInitialToken());
  const [tokenInput, setTokenInput] = useState<string>('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authenticated, setAuthenticated] = useState<boolean>(false);
  const [connecting, setConnecting] = useState<boolean>(false);
  const [wsState, setWsState] = useState<'connected' | 'reconnecting' | 'offline'>('offline');
  const [alertsEnabled, setAlertsEnabled] = useState<boolean>(
    () => window.localStorage.getItem(ALERTS_STORAGE_KEY) === '1'
  );

  const [projects, setProjects] = useState<Project[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [expandedSubs, setExpandedSubs] = useState<Record<string, boolean>>({});
  const toggleSub = useCallback(
    (id: string) => setExpandedSubs((prev) => ({ ...prev, [id]: !prev[id] })),
    []
  );
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [providerStatuses, setProviderStatuses] = useState<ProviderStatus[]>([]);
  const [usageSummary, setUsageSummary] = useState<UsageAnalyticsResponse | null>(null);
  const [commands, setCommands] = useState<ProjectCommandItem[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null);
  const userNavigatedHomeRef = useRef(false);
  const [viewportStyle, setViewportStyle] = useState<React.CSSProperties>({});
  // Open approval requests per session (oldest first), each answered by its own request id.
  const [pendingConfirmations, setPendingConfirmations] = useState<ConfirmationQueues>({});
  const [unreadBySession, setUnreadBySession] = useState<
    Record<string, 'finished' | 'needs_input'>
  >({});
  const [queuedBySession, setQueuedBySession] = useState<Record<string, MobileQueuedItem[]>>({});

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [gitOpen, setGitOpen] = useState(false);
  const [gitInfo, setGitInfo] = useState<GitInfo | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  const [diffText, setDiffText] = useState('');
  const [lightboxImg, setLightboxImg] = useState<{ src: string; caption?: string } | null>(null);

  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [attachments, setAttachments] = useState<
    (ChatFileAttachment & { localPreview?: string })[]
  >([]);
  const [selectedProvider, setSelectedProvider] = useState<ProviderId>('claude');
  const [selectedModel, setSelectedModel] = useState<string>('claude-opus-5-6');
  const [selectedEffort, setSelectedEffort] = useState<EffortLevel>('high');
  const [selectedPerm, setSelectedPerm] = useState<PermissionMode>('auto');
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const sessionsRef = useRef<Session[]>(sessions);
  sessionsRef.current = sessions;
  const queuedRef = useRef(queuedBySession);
  queuedRef.current = queuedBySession;
  const alertsRef = useRef(alertsEnabled);
  alertsRef.current = alertsEnabled;
  const suppressAutoQueueRef = useRef<Set<string>>(new Set());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const isAtBottomRef = useRef(true);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  const edgeSwipeStartX = useRef<number | null>(null);

  const triggerAlert = useCallback((title: string, body: string, urgent = false) => {
    if (!alertsRef.current) return;
    try {
      navigator.vibrate?.(urgent ? [90, 50, 90] : 45);
    } catch {
      // ignore
    }
    if (
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted' &&
      document.visibilityState !== 'visible'
    ) {
      try {
        new Notification(title, { body, icon: '/logo.png' });
      } catch {
        // ignore
      }
    }
  }, []);

  const apiBaseRef = useRef<string>(apiBase);
  apiBaseRef.current = apiBase;
  const connectModeRef = useRef<boolean>(connectMode);
  connectModeRef.current = connectMode;
  const connectAuthTokenRef = useRef<string>(connectAuthToken);
  connectAuthTokenRef.current = connectAuthToken;
  const selectedMachineRef = useRef<ConnectMachine | null>(selectedMachine);
  selectedMachineRef.current = selectedMachine;

  const activateConnectMachine = useCallback((m: ConnectMachine) => {
    const base = m.tunnelUrl.replace(/\/+$/, '');
    window.localStorage.setItem(CONNECT_MACHINE_KEY, m.id);
    setSelectedMachine(m);
    selectedMachineRef.current = m;
    setApiBase(base);
    apiBaseRef.current = base;
    setToken(m.remoteToken);
    setConnectError(null);
  }, []);

  const refreshConnectMe = useCallback(
    async (authTok: string, autoPick = true): Promise<ConnectMachine | null> => {
      if (!authTok) return null;
      setConnectLoading(true);
      try {
        const res = await fetch('/connect/me', {
          headers: { Authorization: `Bearer ${authTok}` },
        });
        if (res.status === 401) {
          window.localStorage.removeItem(CONNECT_TOKEN_KEY);
          setConnectAuthToken('');
          setConnectUser(null);
          setConnectMachines([]);
          setSelectedMachine(null);
          setAuthenticated(false);
          setToken('');
          setApiBase('');
          return null;
        }
        const data = (await res.json()) as {
          ok: boolean;
          user?: ConnectUser;
          machines?: ConnectMachine[];
          error?: string;
        };
        if (!res.ok || !data.ok || !data.user) {
          setConnectError(data.error || 'Failed to load Chud Code Account');
          return null;
        }
        setConnectUser(data.user);
        const list = data.machines || [];
        setConnectMachines(list);
        setConnectError(null);

        if (autoPick) {
          const preferredId =
            selectedMachineRef.current?.id || window.localStorage.getItem(CONNECT_MACHINE_KEY) || '';
          const preferredOnline = list.find((m) => m.id === preferredId && m.online && m.tunnelUrl);
          const soleOnline =
            list.filter((m) => m.online && m.tunnelUrl).length === 1
              ? list.find((m) => m.online && m.tunnelUrl)
              : undefined;
          const pick = preferredOnline || soleOnline || null;
          if (pick) {
            activateConnectMachine(pick);
            return pick;
          }
        }
        return null;
      } catch (err) {
        setConnectError(err instanceof Error ? err.message : 'Network error');
        return null;
      } finally {
        setConnectLoading(false);
      }
    },
    [activateConnectMachine]
  );

  // Detect whether this PWA is served from Chud Connect (Cloudflare Worker) vs directly from PC
  useEffect(() => {
    let cancelled = false;
    fetch('/connect/health', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ok?: boolean; service?: string; signupsAllowed?: boolean; inviteRequired?: boolean } | null) => {
        if (cancelled) return;
        if (data?.ok && data.service === 'chud-connect') {
          setConnectMode(true);
          connectModeRef.current = true;
          setConnectSignupsAllowed(data.signupsAllowed !== false);
          setConnectInviteRequired(Boolean(data.inviteRequired));
          const savedAuth = (window.localStorage.getItem(CONNECT_TOKEN_KEY) || '').trim();
          if (savedAuth) {
            void refreshConnectMe(savedAuth, true);
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setConnectChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshConnectMe]);

  const handleConnectLogin = async (email: string, password: string) => {
    setConnectError(null);
    const res = await fetch('/connect/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, deviceLabel: navigator.userAgent.slice(0, 60) }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      requiresTwoFactor?: boolean;
      challengeToken?: string;
      token?: string;
      user?: ConnectUser;
      machines?: ConnectMachine[];
      error?: string;
    };
    if (res.ok && data.ok && data.requiresTwoFactor && data.challengeToken) {
      setConnectPending2fa({
        challengeToken: data.challengeToken,
        email: data.user?.email || email,
      });
      return;
    }
    if (!res.ok || !data.ok || !data.token || !data.user) {
      setConnectError(data.error || 'Sign in failed');
      return;
    }
    setConnectPending2fa(null);
    window.localStorage.setItem(CONNECT_TOKEN_KEY, data.token);
    setConnectAuthToken(data.token);
    setConnectUser(data.user);
    const list = data.machines || [];
    setConnectMachines(list);
    const soleOnline = list.find((m) => m.online && m.tunnelUrl);
    if (soleOnline && list.filter((m) => m.online && m.tunnelUrl).length === 1) {
      activateConnectMachine(soleOnline);
    }
  };

  const handleConnectVerify2fa = async (challengeToken: string, code: string) => {
    setConnectError(null);
    const res = await fetch('/connect/login/2fa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeToken, code }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      token?: string;
      user?: ConnectUser;
      machines?: ConnectMachine[];
      error?: string;
    };
    if (!res.ok || !data.ok || !data.token || !data.user) {
      setConnectError(data.error || 'Invalid 2FA code');
      return;
    }
    setConnectPending2fa(null);
    window.localStorage.setItem(CONNECT_TOKEN_KEY, data.token);
    setConnectAuthToken(data.token);
    setConnectUser(data.user);
    const list = data.machines || [];
    setConnectMachines(list);
    const soleOnline = list.find((m) => m.online && m.tunnelUrl);
    if (soleOnline && list.filter((m) => m.online && m.tunnelUrl).length === 1) {
      activateConnectMachine(soleOnline);
    }
  };

  const handleConnectRegister = async (
    email: string,
    password: string,
    displayName: string,
    inviteCode?: string
  ) => {
    setConnectError(null);
    const res = await fetch('/connect/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password,
        displayName,
        inviteCode,
        deviceLabel: navigator.userAgent.slice(0, 60),
      }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      token?: string;
      user?: ConnectUser;
      machines?: ConnectMachine[];
      error?: string;
    };
    if (!res.ok || !data.ok || !data.token || !data.user) {
      setConnectError(data.error || 'Registration failed');
      return;
    }
    window.localStorage.setItem(CONNECT_TOKEN_KEY, data.token);
    setConnectAuthToken(data.token);
    setConnectUser(data.user);
    setConnectMachines(data.machines || []);
  };

  const handleConnectLogout = async () => {
    const authTok = connectAuthTokenRef.current;
    if (authTok) {
      await fetch('/connect/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${authTok}` },
      }).catch(() => {});
    }
    window.localStorage.removeItem(CONNECT_TOKEN_KEY);
    window.localStorage.removeItem(CONNECT_MACHINE_KEY);
    // Signing out also forgets this phone's end-to-end keys (it must be re-paired to regain access).
    void clearStoredDevices();
    setActiveTransport(null);
    setE2e(null);
    setNeedsPairing(false);
    setConnectAuthToken('');
    setConnectUser(null);
    setConnectMachines([]);
    setSelectedMachine(null);
    setApiBase('');
    setToken('');
    setAuthenticated(false);
    setDrawerOpen(false);
    try {
      wsRef.current?.close();
    } catch {
      // ignore
    }
  };

  const handleDeleteConnectMachine = async (machineId: string) => {
    const authTok = connectAuthTokenRef.current;
    if (!authTok) return;
    await fetch(`/connect/machines/${encodeURIComponent(machineId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authTok}` },
    }).catch(() => {});
    setConnectMachines((prev) => prev.filter((m) => m.id !== machineId));
  };

  // Resolve this PC's identity, then load this phone's end-to-end key for it (or ask to pair)
  useEffect(() => {
    setActiveTransport(null);
    setE2e(null);
    setNeedsPairing(false);
    setPcInfo(null);
    if (!token) return;
    if (connectMode && !apiBase) return;
    let cancelled = false;
    let retryTimer: number | null = null;
    const base = apiBase;
    setConnecting(true);
    (async () => {
      try {
        const info = await fetchPairInfo(base, token);
        if (cancelled) return;
        setAuthError(null);
        setPcInfo(info);
        const stored = await loadStoredDevice(info.pcId);
        if (cancelled) return;
        if (stored) {
          const t = new E2ETransport(base, stored);
          setActiveTransport(t);
          setE2e(t);
        } else {
          setPairPhase('idle');
          setPairCode(null);
          setPairError(null);
          setNeedsPairing(true);
          setConnecting(false);
        }
      } catch (err) {
        if (cancelled) return;
        setConnecting(false);
        if (err instanceof RemoteApiError && err.code === 'bad_token' && !connectModeRef.current) {
          window.localStorage.removeItem(TOKEN_STORAGE_KEY);
          setToken('');
          setAuthError('Pairing token rejected or rotated. Scan the QR code again or paste the new token.');
          return;
        }
        const rawMsg = err instanceof Error ? err.message : String(err);
        const isTransientNet = /load failed|failed to fetch|networkerror|network request failed/i.test(rawMsg);
        setAuthError(
          isTransientNet && connectModeRef.current
            ? 'Waiting for your PC tunnel to come online… retrying automatically.'
            : rawMsg
        );
        // PC may have restarted with a new tunnel URL / pairing token: re-check Chud Connect and retry.
        retryTimer = window.setTimeout(() => {
          if (cancelled) return;
          if (connectModeRef.current && connectAuthTokenRef.current) {
            void refreshConnectMe(connectAuthTokenRef.current, true);
          }
          setE2eRetry((n) => n + 1);
        }, 4000);
      }
    })();
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [token, apiBase, connectMode, refreshConnectMe, e2eRetry]);

  const handleUnpaired = useCallback(() => {
    // The "unpaired" signal (plaintext 401 / WebSocket close code) is not authenticated, so anything on
    // the network path (tunnel, relay) could forge it. Never delete the stored key on it: just ask to
    // pair again. A successful pairing overwrites the key for this PC; a forged signal costs nothing
    // because the old key keeps working on the next reload.
    setActiveTransport(null);
    setE2e(null);
    setAuthenticated(false);
    setPairPhase('idle');
    setPairCode(null);
    setPairError('This phone is no longer paired with your PC. Pair it again to continue.');
    setNeedsPairing(true);
  }, []);

  // Every API call is end-to-end encrypted; the tunnel only sees ciphertext.
  const apiFetch = useCallback(
    async <T,>(url: string, _tok: string, init?: RequestInit): Promise<T> => {
      const t = e2eRef.current;
      if (!t) throw new Error('UNPAIRED');
      try {
        return await t.json<T>(
          (init?.method || 'GET').toUpperCase(),
          url,
          typeof init?.body === 'string' ? init.body : undefined
        );
      } catch (err) {
        if (err instanceof RemoteApiError && err.code === 'unpaired') {
          handleUnpaired();
          throw new Error('UNPAIRED');
        }
        throw err;
      }
    },
    [handleUnpaired]
  );

  const loadFullSession = useCallback(
    async (sid: string, tok: string) => {
      try {
        const res = await apiFetch<{
          ok: boolean;
          session: Session;
          pendingConfirmation: PendingConfirmationRequest | null;
        }>(`/api/sessions/${encodeURIComponent(sid)}`, tok);
        setSessions((prev) =>
          upsertSession(prev, shareSession(prev.find((s) => s.id === res.session.id), res.session))
        );
        if (res.pendingConfirmation) {
          setPendingConfirmations((prev) => addConfirmation(prev, res.pendingConfirmation!));
        }
      } catch {
        // ignore transient fetch errors
      }
    },
    [apiFetch]
  );

  const loadUsage = useCallback(
    async (tok: string) => {
      try {
        const res = await apiFetch<{ ok: boolean; usage: UsageAnalyticsResponse | null }>(
          '/api/usage',
          tok
        );
        if (res.usage) setUsageSummary(res.usage);
      } catch {
        // ignore
      }
    },
    [apiFetch]
  );

  const loadState = useCallback(
    async (tok: string) => {
      setConnecting(true);
      try {
        const data = await apiFetch<RemoteStatePayload>('/api/state', tok);
        setProjects(data.projects || []);
        setSessions(data.sessions || []);
        sessionsRef.current = data.sessions || [];
        setOllamaModels(data.ollamaModels || []);
        setProviderStatuses(data.providerStatuses || []);
        // An open session keeps its own model / effort / permission mode; only a new chat takes the defaults.
        const composerCfg = composerConfigAfterSnapshot(
          data.defaults,
          data.sessions || [],
          userNavigatedHomeRef.current ? null : activeSessionIdRef.current
        );
        setSelectedProvider(composerCfg.provider);
        setSelectedModel(composerCfg.model);
        setSelectedEffort(composerCfg.effort);
        setSelectedPerm(composerCfg.permissionMode);

        // Sync desktop theme CSS variables to mobile automatically
        if (data.theme) {
          const root = document.documentElement;
          root.style.setProperty('--accent', data.theme.accent);
          root.style.setProperty('--bg-base', data.theme.bgBase);
          root.style.setProperty('--sidebar-bg', data.theme.sidebarBg);
          root.style.setProperty('--surface-bg', data.theme.surfaceBg);
        }

        setPendingConfirmations((data.pendingConfirmations || []).reduce(addConfirmation, {} as ConfirmationQueues));
        setAuthenticated(true);
        setAuthError(null);

        const targetId = userNavigatedHomeRef.current
          ? null
          : activeSessionIdRef.current &&
              data.sessions.some((s) => s.id === activeSessionIdRef.current)
            ? activeSessionIdRef.current
            : data.pendingConfirmations?.[0]?.sessionId ||
              data.sessions.find((s) => !s.parentId)?.id ||
              data.sessions[0]?.id ||
              null;
        setActiveSessionId(targetId);
        if (targetId) void loadFullSession(targetId, tok);
        void loadUsage(tok);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === 'UNPAIRED') {
          handleUnpaired();
        } else if (
          connectModeRef.current &&
          /load failed|failed to fetch|networkerror|network request failed/i.test(msg)
        ) {
          setAuthError('Waiting for your PC tunnel to come online… retrying automatically.');
        } else {
          setAuthError(msg);
        }
      } finally {
        setConnecting(false);
      }
    },
    [apiFetch, loadFullSession, loadUsage, handleUnpaired]
  );

  // Resilient WebSocket connection across Wi-Fi <-> cellular handoffs & Chud Connect tunnel roaming
  useEffect(() => {
    if (!e2e) return;
    let disposed = false;

    void loadState(token);

    const clearTimer = () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };

    const connectWs = async () => {
      if (disposed) return;
      clearTimer();
      try {
        wsRef.current?.close();
      } catch {
        // ignore
      }

      let opened: { url: string; connNonce: string };
      try {
        opened = await e2e.openSocketUrl();
      } catch {
        return;
      }
      if (disposed) return;
      try {
        wsRef.current?.close();
      } catch {
        // ignore
      }
      const ws = new WebSocket(opened.url);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed) return;
        reconnectAttemptRef.current = 0;
        setWsState('connected');
      };

      type WsFrame = {
        type: string;
        pendingConfirmations?: PendingConfirmationRequest[];
        event?: StreamEventPayload;
      };
      // Frames are decrypted strictly in order; any tampered/replayed/reordered frame drops the socket.
      let recvSeq = 0;
      let recvChain: Promise<void> = Promise.resolve();
      ws.onmessage = (evt) => {
        if (disposed || !(evt.data instanceof ArrayBuffer)) return;
        const frame = evt.data;
        const seq = recvSeq++;
        recvChain = recvChain.then(() =>
          e2e.openSocketFrame<WsFrame>(opened.connNonce, seq, frame).then(
            (msg) => {
              if (!disposed) handleFrame(msg);
            },
            () => {
              try {
                ws.close(4004, 'Invalid encrypted frame');
              } catch {
                // ignore
              }
            }
          )
        );
      };

      const handleFrame = (msg: WsFrame) => {
        try {
          if (msg.type === 'welcome' && Array.isArray(msg.pendingConfirmations)) {
            setPendingConfirmations(msg.pendingConfirmations.reduce(addConfirmation, {} as ConfirmationQueues));
            return;
          }
          if (msg.type === 'stream' && msg.event) {
            const ev = msg.event;
            if (ev.type === 'project-updated' && ev.project) {
              const updatedProj = ev.project;
              setProjects((prev) => prev.map((p) => (p.id === updatedProj.id ? updatedProj : p)));
            } else if (ev.type === 'provider-status' && ev.providerStatuses) {
              setProviderStatuses(ev.providerStatuses);
            } else if (ev.type === 'session-created' && ev.session) {
              const created = ev.session;
              sessionsRef.current = sessionsRef.current.some((s) => s.id === created.id)
                ? sessionsRef.current
                : [created, ...sessionsRef.current];
              setSessions((prev) =>
                prev.some((s) => s.id === created.id) ? prev : [created, ...prev]
              );
            } else if (ev.type === 'session-updated' && ev.session) {
              // Reuse unchanged messages (and the whole session when nothing changed) so the
              // memoised message bubbles only re-render what changed
              const prevSession = sessionsRef.current.find((s) => s.id === ev.session!.id);
              const updated = shareSession(prevSession, ev.session);
              if (updated !== prevSession) {
                sessionsRef.current = upsertSession(sessionsRef.current, updated);
                setSessions((prev) => upsertSession(prev, updated));
              }
            } else if (ev.type === 'confirmation-requested' && ev.confirmation) {
              const conf = ev.confirmation;
              setPendingConfirmations((prev) => addConfirmation(prev, conf));
              triggerAlert('Chud Code needs approval', conf.title, true);
            } else if (ev.type === 'confirmation-resolved' && ev.sessionId) {
              const resolvedSid = ev.sessionId;
              const resolvedReq = ev.confirmationRequestId;
              setPendingConfirmations((prev) => removeConfirmation(prev, resolvedSid, resolvedReq));
            } else if (ev.type === 'run-finished' && ev.sessionId) {
              const sid = ev.sessionId;
              const sess = sessionsRef.current.find((s) => s.id === sid);
              const needsIn = looksLikeNeedsInput(sess);
              if (sid !== activeSessionIdRef.current) {
                setUnreadBySession((prev) => ({
                  ...prev,
                  [sid]: needsIn ? 'needs_input' : 'finished',
                }));
              }
              triggerAlert(
                needsIn ? 'Chud Code needs your input' : 'Chud Code finished',
                sess?.title || 'Session completed',
                needsIn
              );
              void loadUsage(token);

              // Auto-dispatch next mobile-queued message if session finished cleanly
              const qList = queuedRef.current[sid];
              if (
                !suppressAutoQueueRef.current.has(sid) &&
                qList &&
                qList.length > 0 &&
                sess &&
                sess.status === 'idle'
              ) {
                const [nextItem, ...rest] = qList;
                queuedRef.current = { ...queuedRef.current, [sid]: rest };
                setQueuedBySession((prev) => ({ ...prev, [sid]: rest }));
                setTimeout(() => {
                  void apiFetch(`/api/sessions/${encodeURIComponent(sid)}/send`, token, {
                    method: 'POST',
                    body: JSON.stringify({
                      prompt: nextItem.prompt,
                      attachments: nextItem.attachments,
                      provider: nextItem.provider,
                      model: nextItem.model,
                      effort: nextItem.effort,
                      permissionMode: nextItem.permissionMode,
                    }),
                  }).catch(() => {});
                }, 140);
              }
            }
          }
        } catch {
          // ignore
        }
      };

      ws.onclose = (ev) => {
        if (disposed || wsRef.current !== ws) return;
        if (ev.code === 4003) {
          handleUnpaired();
          return;
        }
        if (ev.code === 4001 || ev.code === 4002) {
          if (connectModeRef.current && connectAuthTokenRef.current) {
            // In Chud Connect mode, re-fetch latest token/tunnelUrl from broker before giving up
            void refreshConnectMe(connectAuthTokenRef.current, true);
            return;
          }
          setAuthenticated(false);
          setWsState('offline');
          window.localStorage.removeItem(TOKEN_STORAGE_KEY);
          setToken('');
          setAuthError(
            ev.code === 4001
              ? 'Token was rotated on desktop. Scan the updated QR code to reconnect.'
              : 'Disconnected from desktop.'
          );
          return;
        }
        setWsState('reconnecting');
        const delay = Math.min(8000, 1000 * Math.pow(1.6, reconnectAttemptRef.current));
        reconnectAttemptRef.current += 1;
        reconnectTimerRef.current = window.setTimeout(async () => {
          if (disposed) return;
          // In Chud Connect mode, auto-roam if PC restarted with a fresh Cloudflare tunnel URL!
          if (connectModeRef.current && connectAuthTokenRef.current && reconnectAttemptRef.current >= 2) {
            const refreshed = await refreshConnectMe(connectAuthTokenRef.current, true);
            if (
              refreshed &&
              (refreshed.tunnelUrl.replace(/\/+$/, '') !== apiBaseRef.current ||
                refreshed.remoteToken !== token)
            ) {
              // State update triggers clean effect re-run with the new tunnel URL
              return;
            }
          }
          void loadState(token);
          connectWs();
        }, delay);
      };

      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      };
    };

    connectWs();

    const handleNetworkRecover = () => {
      if (disposed) return;
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        reconnectAttemptRef.current = 0;
        void loadState(token);
        connectWs();
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') handleNetworkRecover();
    };

    window.addEventListener('online', handleNetworkRecover);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      disposed = true;
      clearTimer();
      window.removeEventListener('online', handleNetworkRecover);
      document.removeEventListener('visibilitychange', handleVisibility);
      try {
        wsRef.current?.close();
      } catch {
        // ignore
      }
    };
  }, [e2e, token, loadState, loadUsage, apiFetch, triggerAlert, refreshConnectMe, handleUnpaired]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) || null,
    [sessions, activeSessionId]
  );

  const activeProject = useMemo(
    () => (activeSession ? projects.find((p) => p.id === activeSession.projectId) || null : null),
    [activeSession, projects]
  );

  // Agent-tool subagents of the open chat; the same array while they are unchanged, so the
  // memoised message bubbles don't all re-render on every update
  const activeSubagentsRef = useRef<Session[]>([]);
  const activeSubagents = useMemo(() => {
    const next = activeSession
      ? sessions.filter((s) => s.parentId === activeSession.id && s.originToolUseId)
      : [];
    const out = reuseArray(activeSubagentsRef.current, next);
    activeSubagentsRef.current = out;
    return out;
  }, [sessions, activeSession]);

  // Sync composer model/effort/perm & slash commands when switching sessions
  useEffect(() => {
    if (activeSession) {
      setSelectedProvider(activeSession.provider);
      setSelectedModel(activeSession.model);
      setSelectedEffort(activeSession.effort || 'high');
      setSelectedPerm(activeSession.permissionMode);
    }
  }, [activeSession?.id]);

  useEffect(() => {
    if (!token || !authenticated) return;
    const q = activeProject ? `?projectId=${encodeURIComponent(activeProject.id)}` : '';
    void apiFetch<{ ok: boolean; commands: ProjectCommandItem[] }>(`/api/commands${q}`, token)
      .then((res) => setCommands(res.commands || []))
      .catch(() => {});
  }, [token, authenticated, activeProject?.id, apiFetch]);

  // Auto-refresh mobile usage/budgets once the earliest reset window passes
  useEffect(() => {
    if (!token || !authenticated || !usageSummary?.limits?.length) return;
    const now = Date.now();
    let earliestAt = Infinity;
    for (const bar of usageSummary.limits) {
      const at =
        typeof bar.resetAt === 'number' && bar.resetAt > 0
          ? bar.resetAt
          : bar.resetInMs > 0
            ? now + bar.resetInMs
            : 0;
      if (at > 0 && at < earliestAt) earliestAt = at;
    }
    if (!Number.isFinite(earliestAt)) return;
    const delayMs = Math.min(6 * 60 * 60 * 1000, Math.max(15_000, earliestAt - now + 3_000));
    const timer = window.setTimeout(() => {
      void loadUsage(token);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [token, authenticated, usageSummary, loadUsage]);

  // Keep iOS Standalone PWA pinned cleanly to the exact visual viewport (fills bottom bar immediately & handles keyboard)
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const syncViewport = () => {
      const kbOpen = window.innerHeight - vv.height > 100;
      setKeyboardOpen(kbOpen);
      if (kbOpen) {
        setViewportStyle({
          height: `${Math.round(vv.height)}px`,
          top: `${Math.round(vv.offsetTop)}px`,
        });
      } else {
        setViewportStyle({});
      }
    };
    syncViewport();
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
    return () => {
      vv.removeEventListener('resize', syncViewport);
      vv.removeEventListener('scroll', syncViewport);
    };
  }, []);

  // Sticky auto-scroll while streaming
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !isAtBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [activeSession?.messages.length, activeSession?.updatedAt]);

  const handleOpenNewHome = () => {
    userNavigatedHomeRef.current = true;
    setActiveSessionId(null);
    setDraftProjectId(null);
    setDrawerOpen(false);
  };

  const handleSelectSession = (sid: string) => {
    userNavigatedHomeRef.current = false;
    setActiveSessionId(sid);
    setDrawerOpen(false);
    setUnreadBySession((prev) => {
      if (!prev[sid]) return prev;
      const next = { ...prev };
      delete next[sid];
      return next;
    });
    if (token) void loadFullSession(sid, token);
  };

  const handleCreateSession = async (projectId: string) => {
    if (!token) return;
    userNavigatedHomeRef.current = false;
    try {
      const res = await apiFetch<{ ok: boolean; session: Session }>('/api/sessions', token, {
        method: 'POST',
        body: JSON.stringify({
          projectId,
          provider: selectedProvider,
          model: selectedModel,
          effort: selectedEffort,
          permissionMode: selectedPerm,
        }),
      });
      setSessions((prev) => [res.session, ...prev]);
      setActiveSessionId(res.session.id);
      setDrawerOpen(false);
    } catch {
      // ignore
    }
  };

  const handleRenameSession = async (sid: string, title: string) => {
    if (!token) return;
    try {
      const res = await apiFetch<{ ok: boolean; session: Session }>(
        `/api/sessions/${encodeURIComponent(sid)}`,
        token,
        { method: 'PATCH', body: JSON.stringify({ title }) }
      );
      setSessions((prev) => prev.map((s) => (s.id === sid ? res.session : s)));
    } catch {
      // ignore
    }
  };

  const handleDeleteSession = async (sid: string) => {
    if (!token) return;
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sid)}`, token, { method: 'DELETE' });
      setSessions((prev) => prev.filter((s) => s.id !== sid && s.parentId !== sid));
      if (activeSessionId === sid) {
        const fallback = sessions.find((s) => s.id !== sid && !s.parentId);
        setActiveSessionId(fallback?.id || null);
      }
    } catch {
      // ignore
    }
  };

  const handlePickFiles = async (files: FileList) => {
    if (!token) return;
    setUploadingAttachment(true);
    try {
      for (const file of Array.from(files)) {
        if (file.size > 15 * 1024 * 1024) continue;
        const { base64, dataUrl } = await readFileAsBase64(file);
        const res = await apiFetch<{ ok: boolean; attachment: ChatFileAttachment }>(
          '/api/attachments',
          token,
          {
            method: 'POST',
            body: JSON.stringify({ name: file.name, base64Data: base64 }),
          }
        );
        setAttachments((prev) => [
          ...prev,
          {
            ...res.attachment,
            localPreview: file.type.startsWith('image/') ? dataUrl : undefined,
          },
        ]);
      }
    } catch {
      // ignore
    } finally {
      setUploadingAttachment(false);
    }
  };

  /** Resolves true when the message was sent or queued (the composer then clears), false when it wasn't. */
  const handleSubmit = async (rawText: string): Promise<boolean> => {
    const text = rawText.trim();
    if ((!text && attachments.length === 0) || !token || sending) return false;

    // Builtin quick slash commands
    if (text === '/compact' && activeSessionId) {
      void handleCompact();
      return true;
    }
    if (text === '/clear' && activeSessionId) {
      void handleClearChat();
      return true;
    }

    const cleanAtts: ChatFileAttachment[] = attachments.map(({ localPreview: _lp, ...rest }) => rest);

    // Queue if current session is actively running
    if (activeSession && activeSession.status === 'running') {
      const item: MobileQueuedItem = {
        id: `${Date.now()}-${Math.random()}`,
        prompt: text,
        attachments: cleanAtts.length > 0 ? cleanAtts : undefined,
        provider: selectedProvider,
        model: selectedModel,
        effort: selectedEffort,
        permissionMode: selectedPerm,
      };
      const nextList = [...(queuedRef.current[activeSession.id] || []), item];
      queuedRef.current = { ...queuedRef.current, [activeSession.id]: nextList };
      setQueuedBySession((prev) => ({ ...prev, [activeSession.id]: nextList }));
      setAttachments([]);
      return true;
    }

    setSending(true);
    setSendError(null);
    try {
      let sid = activeSessionId;
      if (!sid) {
        userNavigatedHomeRef.current = false;
        const created = await apiFetch<{ ok: boolean; session: Session }>('/api/sessions', token, {
          method: 'POST',
          body: JSON.stringify({
            projectId: draftProjectId || '__no_folder__',
            provider: selectedProvider,
            model: selectedModel,
            effort: selectedEffort,
            permissionMode: selectedPerm,
          }),
        });
        sid = created.session.id;
        setSessions((prev) => [created.session, ...prev]);
        setActiveSessionId(sid);
      }
      isAtBottomRef.current = true;
      await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/send`, token, {
        method: 'POST',
        body: JSON.stringify({
          prompt: text,
          attachments: cleanAtts.length > 0 ? cleanAtts : undefined,
          provider: selectedProvider,
          model: selectedModel,
          effort: selectedEffort,
          permissionMode: selectedPerm,
        }),
      });
      // Only now are the text and attachments gone; a failed send leaves both for another try.
      setAttachments([]);
      return true;
    } catch (err) {
      setSendError(`Message not sent: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      setSending(false);
    }
  };

  const handleStop = async () => {
    if (!token || !activeSessionId) return;
    await apiFetch(`/api/sessions/${encodeURIComponent(activeSessionId)}/stop`, token, {
      method: 'POST',
    }).catch(() => {});
  };

  const handleSendQueuedNow = async (queueId: string) => {
    if (!token || !activeSessionId) return;
    const sid = activeSessionId;
    const list = queuedRef.current[sid] || [];
    const target = list.find((q) => q.id === queueId);
    if (!target) return;

    const rest = list.filter((q) => q.id !== queueId);
    queuedRef.current = { ...queuedRef.current, [sid]: rest };
    setQueuedBySession((prev) => ({ ...prev, [sid]: rest }));

    suppressAutoQueueRef.current.add(sid);
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/stop`, token, { method: 'POST' });
      await new Promise((r) => setTimeout(r, 140));
      await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/send`, token, {
        method: 'POST',
        body: JSON.stringify({
          prompt: target.prompt,
          attachments: target.attachments,
          provider: target.provider,
          model: target.model,
          effort: target.effort,
          permissionMode: target.permissionMode,
        }),
      });
    } finally {
      setTimeout(() => suppressAutoQueueRef.current.delete(sid), 450);
    }
  };

  const handleCompact = async () => {
    if (!token || !activeSessionId) return;
    await apiFetch(`/api/sessions/${encodeURIComponent(activeSessionId)}/compact`, token, {
      method: 'POST',
    }).catch(() => {});
  };

  const handleClearChat = async () => {
    if (!token || !activeSessionId) return;
    const res = await apiFetch<{ ok: boolean; session: Session }>(
      `/api/sessions/${encodeURIComponent(activeSessionId)}/clear`,
      token,
      { method: 'POST' }
    ).catch(() => null);
    if (res?.session) {
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
    }
  };

  const handleRespondConfirmation = async (decision: ConfirmationDecision) => {
    if (!token) return;
    setPendingConfirmations((prev) => removeConfirmation(prev, decision.sessionId, decision.requestId));
    await apiFetch(`/api/sessions/${encodeURIComponent(decision.sessionId)}/confirm`, token, {
      method: 'POST',
      body: JSON.stringify(decision),
    }).catch(() => {});
  };

  const handleLoadGitInfo = useCallback(async () => {
    if (!token || !activeProject) {
      setGitInfo(null);
      return;
    }
    setGitLoading(true);
    try {
      const res = await apiFetch<{ ok: boolean; git: GitInfo }>(
        `/api/git/info?projectId=${encodeURIComponent(activeProject.id)}`,
        token
      );
      setGitInfo(res.git);
    } catch {
      setGitInfo(null);
    } finally {
      setGitLoading(false);
    }
  }, [token, activeProject, apiFetch]);

  const handleLoadDiff = useCallback(
    async (filePath: string) => {
      if (!token || !activeProject) return;
      setSelectedDiffFile(filePath);
      setDiffText('Loading diff…');
      try {
        const res = await apiFetch<{ ok: boolean; diff: string }>(
          `/api/git/diff?projectId=${encodeURIComponent(activeProject.id)}&file=${encodeURIComponent(filePath)}`,
          token
        );
        setDiffText(res.diff || 'No diff changes.');
      } catch {
        setDiffText('Failed to load diff.');
      }
    },
    [token, activeProject, apiFetch]
  );

  const handleOpenGit = useCallback(
    (initialFile?: string) => {
      setGitOpen(true);
      setSelectedDiffFile(initialFile || null);
      setDiffText('');
      void handleLoadGitInfo();
      if (initialFile) void handleLoadDiff(initialFile);
    },
    [handleLoadGitInfo, handleLoadDiff]
  );

  const handleZoomImage = useCallback((src: string, caption?: string) => {
    setLightboxImg({ src, caption });
  }, []);

  const handleToggleAlerts = () => {
    const next = !alertsEnabled;
    setAlertsEnabled(next);
    window.localStorage.setItem(ALERTS_STORAGE_KEY, next ? '1' : '0');
    if (next && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission().catch(() => {});
    }
  };

  const handleDisconnect = () => {
    if (connectMode) {
      void handleConnectLogout();
      return;
    }
    window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    if (pcInfo) void deleteStoredDevice(pcInfo.pcId);
    setActiveTransport(null);
    setE2e(null);
    setToken('');
    setAuthenticated(false);
    setDrawerOpen(false);
    try {
      wsRef.current?.close();
    } catch {
      // ignore
    }
  };

  const handleStartPairing = async () => {
    if (!pcInfo || !token) return;
    pairCancelRef.current = false;
    setPairError(null);
    setPairCode(null);
    setPairPhase('working');
    try {
      const dev = await pairWithPc({
        base: apiBaseRef.current,
        token,
        pcId: pcInfo.pcId,
        pcName: pcInfo.name,
        label: describeThisDevice(),
        onCode: (c) => {
          setPairCode(c);
          setPairPhase('code');
        },
        isCancelled: () => pairCancelRef.current,
      });
      await saveStoredDevice(dev);
      const t = new E2ETransport(apiBaseRef.current, dev);
      setActiveTransport(t);
      setNeedsPairing(false);
      setPairPhase('idle');
      setPairCode(null);
      setPairError(null);
      setAuthError(null);
      setE2e(t);
    } catch (err) {
      if (err instanceof RemoteApiError && err.code === 'cancelled') return;
      setPairPhase('error');
      setPairCode(null);
      setPairError(err instanceof Error ? err.message : String(err));
    }
  };

  // Loading probe before deciding between Chud Connect Account login vs direct QR pairing
  if (!connectChecked) {
    return (
      <div className="min-h-[100dvh] flex flex-col items-center justify-center bg-[#0e1015] text-slate-400 gap-3">
        <Loader2 className="w-6 h-6 animate-spin text-sky-400" />
        <div className="text-[13px]">Loading Chud Code…</div>
      </div>
    );
  }

  // One-time end-to-end pairing with the selected PC
  if (needsPairing && pcInfo && token && (!connectMode || (connectUser && selectedMachine))) {
    return (
      <PairScreen
        pcName={selectedMachine?.name || pcInfo.name}
        phase={pairPhase}
        code={pairCode}
        error={pairError}
        onPair={() => void handleStartPairing()}
        onCancel={() => {
          pairCancelRef.current = true;
          setPairPhase('idle');
          setPairCode(null);
        }}
        onSwitchPc={
          connectMode
            ? () => {
                pairCancelRef.current = true;
                setNeedsPairing(false);
                setSelectedMachine(null);
                setToken('');
                setApiBase('');
                if (connectAuthToken) void refreshConnectMe(connectAuthToken, false);
              }
            : undefined
        }
      />
    );
  }

  // Chud Connect Account Login / Machine Picker
  if (connectMode && (!connectUser || !selectedMachine || !authenticated)) {
    return (
      <ConnectGate
        user={connectUser}
        machines={connectMachines}
        pending2fa={connectPending2fa}
        signupsAllowed={connectSignupsAllowed}
        inviteRequired={connectInviteRequired}
        loading={connectLoading || connecting}
        error={connectError || authError}
        onLogin={handleConnectLogin}
        onVerify2fa={handleConnectVerify2fa}
        onCancel2fa={() => {
          setConnectPending2fa(null);
          setConnectError(null);
        }}
        onRegister={handleConnectRegister}
        onLogout={handleConnectLogout}
        onRefreshMachines={async () => {
          if (connectAuthToken) await refreshConnectMe(connectAuthToken, false);
        }}
        onSelectMachine={(m) => activateConnectMachine(m)}
        onDeleteMachine={handleDeleteConnectMachine}
      />
    );
  }

  // Direct Pairing Screen (LAN or direct Cloudflare tunnel)
  if (!authenticated) {
    return (
      <div className="min-h-[100dvh] flex flex-col items-center justify-center p-6 safe-top safe-bottom bg-[#0e1015]">
        <div className="w-full max-w-[380px] rounded-2xl border border-white/[0.1] bg-[#141824] p-6 shadow-2xl space-y-5">
          <div className="flex flex-col items-center text-center space-y-2">
            <img src="/logo.png" alt="Chud Code" className="w-12 h-12 rounded-xl" />
            <h1 className="text-[19px] font-semibold text-white">Chud Code Remote</h1>
            <p className="text-[13px] text-slate-400 leading-relaxed">
              Scan the QR code in <span className="text-slate-200">Settings → Remote Control</span> on your PC, or paste your pairing token below.
            </p>
          </div>

          {authError && (
            <div className="rounded-xl bg-rose-500/10 border border-rose-400/30 px-3 py-2.5 text-[12.5px] text-rose-200">
              {authError}
            </div>
          )}

          <div className="space-y-2.5">
            <label className="block text-[11.5px] uppercase tracking-wider text-slate-400 font-semibold">
              Pairing Token
            </label>
            <div className="relative">
              <KeyRound className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="password"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && tokenInput.trim()) {
                    window.localStorage.setItem(TOKEN_STORAGE_KEY, tokenInput.trim());
                    setToken(tokenInput.trim());
                  }
                }}
                placeholder="Paste pairing token…"
                className="w-full bg-black/40 border border-white/15 rounded-xl pl-9 pr-3 py-2.5 text-[14px] font-mono text-white placeholder:text-slate-600 focus:outline-none focus:border-sky-400"
              />
            </div>
            <button
              type="button"
              disabled={connecting || !tokenInput.trim()}
              onClick={() => {
                const t = tokenInput.trim();
                window.localStorage.setItem(TOKEN_STORAGE_KEY, t);
                setToken(t);
              }}
              className="w-full py-2.5 rounded-xl bg-sky-400 text-slate-950 font-semibold text-[14px] active:opacity-85 disabled:opacity-40 flex items-center justify-center gap-2"
            >
              {connecting ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              <span>{connecting ? 'Connecting…' : 'Pair & Connect'}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  const activeConfirmation = activeSession ? pendingConfirmations[activeSession.id]?.[0] || null : null;
  const otherConfirm = Object.values(pendingConfirmations)
    .map((queue) => queue[0])
    .find((c) => c && c.sessionId !== activeSessionId);
  const unreadCount = Object.keys(unreadBySession).length;
  const confirmCount = Object.keys(pendingConfirmations).length;
  const lastAssistantMsg = activeSession
    ? [...activeSession.messages].reverse().find((m) => m.role === 'assistant')
    : undefined;

  return (
    <div
      style={{ backgroundColor: 'var(--bg-base)', ...viewportStyle }}
      className="mobile-shell"
      onTouchStart={(e) => {
        if (drawerOpen || gitOpen) return;
        const x = e.touches[0]?.clientX ?? 999;
        edgeSwipeStartX.current = x <= 28 ? x : null;
      }}
      onTouchEnd={(e) => {
        if (drawerOpen || gitOpen) {
          edgeSwipeStartX.current = null;
          return;
        }
        const start = edgeSwipeStartX.current;
        const end = e.changedTouches[0]?.clientX ?? 0;
        edgeSwipeStartX.current = null;
        if (start !== null && end - start > 60) {
          setDrawerOpen(true);
        }
      }}
    >
      {/* Top App Bar */}
      <header
        style={{ backgroundColor: 'var(--sidebar-bg)' }}
        className="shrink-0 safe-top border-b border-white/[0.08]"
      >
        <div className="px-3 py-2 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="relative p-2 rounded-xl bg-white/[0.06] active:bg-white/[0.14] text-slate-200 shrink-0"
            aria-label="Open sessions"
          >
            <Menu className="w-5 h-5" />
            {(confirmCount > 0 || unreadCount > 0) && (
              <span
                className={`absolute top-1.5 right-1.5 w-2 h-2 rounded-full ${
                  confirmCount > 0 ? 'bg-amber-400 animate-pulse' : 'bg-emerald-400'
                }`}
              />
            )}
          </button>

          <div className="min-w-0 flex-1 text-center">
            <div className="text-[14px] font-semibold text-white truncate">
              {activeSession?.title || 'New Session'}
            </div>
            <div className="flex items-center justify-center gap-1.5 text-[11px] text-slate-400">
              {wsState === 'connected' ? (
                <Wifi className="w-3 h-3 text-emerald-400 shrink-0" />
              ) : (
                <WifiOff className="w-3 h-3 text-amber-400 shrink-0" />
              )}
              <span className="truncate">
                {activeSession
                  ? activeProject
                    ? activeProject.name
                    : 'General'
                  : draftProjectId
                    ? projects.find((p) => p.id === draftProjectId)?.name || 'General'
                    : 'General (No project)'}{' '}
                ·{' '}
                {wsState === 'connected'
                  ? 'Live'
                  : wsState === 'reconnecting'
                    ? 'Reconnecting…'
                    : 'Offline'}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => handleOpenGit()}
            disabled={!activeProject}
            className="p-2 rounded-xl bg-white/[0.06] active:bg-white/[0.14] text-slate-200 disabled:opacity-35 shrink-0"
            aria-label="Git status and diff"
          >
            <GitBranch className="w-5 h-5" />
          </button>
        </div>

        {/* Cross-session Pending Confirmation Jump Banner */}
        {otherConfirm && (
          <button
            type="button"
            onClick={() => handleSelectSession(otherConfirm.sessionId)}
            className="w-full px-3.5 py-2 bg-amber-500/15 border-t border-amber-400/30 flex items-center justify-between gap-2 text-left text-[12px] text-amber-100"
          >
            <span className="flex items-center gap-2 min-w-0">
              <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0 animate-pulse" />
              <span className="truncate">
                <strong>Approval needed:</strong> {otherConfirm.title}
              </span>
            </span>
            <span className="text-[11px] font-semibold text-amber-300 shrink-0">Open →</span>
          </button>
        )}
      </header>

      {/* Scrollable Chat Transcript (scroll-locked when drawer/sheet is open) */}
      <main
        ref={scrollRef}
        onScroll={(e) => {
          if (drawerOpen || gitOpen) return;
          const el = e.currentTarget;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          const atBottom = dist < 80;
          isAtBottomRef.current = atBottom;
          setShowJumpBottom(!atBottom && el.scrollHeight > el.clientHeight + 120);
        }}
        className={`flex-1 min-h-0 px-3.5 py-4 space-y-3.5 overscroll-contain ${
          drawerOpen || gitOpen
            ? 'overflow-hidden pointer-events-none touch-none'
            : 'overflow-y-auto'
        }`}
      >
        {!activeSession ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-4 space-y-4 text-slate-400">
            <img src="/logo.png" alt="" className="w-12 h-12 rounded-xl opacity-90" />
            <div className="space-y-1">
              <div className="text-[17px] font-semibold text-white">Chud Code</div>
              <p className="text-[12.5px] leading-relaxed max-w-[300px]">
                Start a fresh chat right below, or choose a project folder first:
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 max-w-[340px]">
              <button
                type="button"
                onClick={() => setDraftProjectId(null)}
                className={`px-3 py-1.5 rounded-full text-[12px] border transition-colors ${
                  draftProjectId === null
                    ? 'bg-sky-500/20 border-sky-400/50 text-sky-100 font-medium'
                    : 'bg-white/[0.04] border-white/[0.09] text-slate-300'
                }`}
              >
                General · No folder
              </button>
              {projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setDraftProjectId(p.id)}
                  className={`px-3 py-1.5 rounded-full text-[12px] border transition-colors max-w-[170px] truncate ${
                    draftProjectId === p.id
                      ? 'bg-sky-500/20 border-sky-400/50 text-sky-100 font-medium'
                      : 'bg-white/[0.04] border-white/[0.09] text-slate-300'
                  }`}
                >
                  {p.name}
                </button>
              ))}
            </div>
          </div>
        ) : activeSession.messages.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-6 space-y-2.5 text-slate-400">
            <img src="/logo.png" alt="" className="w-11 h-11 opacity-85" />
            <div className="text-[15px] font-medium text-white">Ready from your phone</div>
            <p className="text-[13px] leading-relaxed">
              Send a prompt below to drive Chud Code on your PC, or open the menu to switch sessions.
            </p>
          </div>
        ) : (
          <>
            {activeSession.messages.map((m, idx) => {
              const nextMsg = activeSession.messages[idx + 1];
              const isLastInTurn = !nextMsg || nextMsg.role !== 'assistant';
              const isRunningMsg =
                activeSession.status === 'running' && idx === activeSession.messages.length - 1;
              const isWaitingForReply =
                m.role === 'assistant' &&
                isLastInTurn &&
                (nextMsg ? !(nextMsg.role === 'user' && nextMsg.autoResume) : activeSession.status === 'idle');
              return (
                <ErrorBoundary key={m.id} label="phone message" className="mx-3 my-2">
                  <MessageBubble
                    msg={m}
                    isRunning={isRunningMsg}
                    isWaitingForReply={isWaitingForReply}
                    token={token}
                    apiBase={apiBase}
                    onOpenDiffFile={handleOpenGit}
                    onZoomImage={handleZoomImage}
                    subagents={activeSubagents}
                    expandedSubs={expandedSubs}
                    onToggleSub={toggleSub}
                  />
                </ErrorBoundary>
              );
            })}
            {(() => {
              const runningSubs = sessions.filter(
                (s) => s.parentId === activeSession.id && !s.originToolUseId && s.status === 'running'
              );
              const runningTasks = (activeSession.activeBackgroundTasks || []).filter(
                (t) => t.status === 'running'
              );
              if (runningSubs.length === 0 && runningTasks.length === 0) return null;
              return (
                <MobileBackgroundActivityBlock
                  subagents={runningSubs}
                  tasks={runningTasks}
                  onSelectSession={handleSelectSession}
                />
              );
            })()}
            <AutoResumeNote session={activeSession} />
            {activeSession.status === 'running' && !activeConfirmation && (
              <LiveStreamingBar
                startedAt={lastAssistantMsg?.startedAt || lastAssistantMsg?.timestamp}
              />
            )}
          </>
        )}
      </main>

      {/* Bottom Composer + Confirm Card */}
      <footer
        style={{ backgroundColor: 'var(--sidebar-bg)' }}
        className={`shrink-0 relative px-3 pt-2 border-t border-white/[0.08] ${
          keyboardOpen ? 'safe-bottom-kb' : 'safe-bottom'
        }`}
      >
        {showJumpBottom && (
          <button
            type="button"
            onClick={() => {
              isAtBottomRef.current = true;
              setShowJumpBottom(false);
              if (scrollRef.current) {
                scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
              }
            }}
            className="absolute -top-11 left-1/2 -translate-x-1/2 px-3 py-1.5 rounded-full bg-[#171b26] border border-white/15 shadow-xl text-[12px] text-slate-100 flex items-center gap-1"
          >
            <ArrowDown className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
            <span>Latest</span>
          </button>
        )}

        {activeConfirmation && (
          <ConfirmCard key={activeConfirmation.id} request={activeConfirmation} onRespond={handleRespondConfirmation} />
        )}

        <MobileComposer
          isRunning={activeSession?.status === 'running'}
          sending={sending}
          uploadingAttachment={uploadingAttachment}
          attachments={attachments}
          queuedMessages={activeSession ? queuedBySession[activeSession.id] || [] : []}
          commands={commands}
          selectedProvider={selectedProvider}
          selectedModel={selectedModel}
          selectedEffort={selectedEffort}
          selectedPerm={selectedPerm}
          ollamaModels={ollamaModels}
          providerStatuses={providerStatuses}
          onChangeModel={(prov, mod) => {
            setSelectedProvider(prov);
            setSelectedModel(mod);
          }}
          onChangeEffort={setSelectedEffort}
          onChangePerm={setSelectedPerm}
          onPickFiles={(files) => void handlePickFiles(files)}
          onRemoveAttachment={(p) => setAttachments((prev) => prev.filter((a) => a.path !== p))}
          onSubmit={handleSubmit}
          sendError={sendError}
          onDismissSendError={() => setSendError(null)}
          onStop={() => void handleStop()}
          onSendQueuedNow={(qid) => void handleSendQueuedNow(qid)}
          onRemoveQueued={(qid) => {
            if (!activeSessionId) return;
            const next = (queuedRef.current[activeSessionId] || []).filter((q) => q.id !== qid);
            queuedRef.current = { ...queuedRef.current, [activeSessionId]: next };
            setQueuedBySession((prev) => ({ ...prev, [activeSessionId]: next }));
          }}
          onClearQueue={() => {
            if (!activeSessionId) return;
            queuedRef.current = { ...queuedRef.current, [activeSessionId]: [] };
            setQueuedBySession((prev) => ({ ...prev, [activeSessionId]: [] }));
          }}
          onCompact={() => void handleCompact()}
          onClearChat={() => void handleClearChat()}
        />
      </footer>

      {/* Slide-Over Session Drawer */}
      <SessionDrawer
        open={drawerOpen}
        projects={projects}
        sessions={sessions}
        activeSessionId={activeSessionId}
        pendingConfirmations={pendingConfirmations}
        unreadBySession={unreadBySession}
        usageSummary={usageSummary}
        providerStatuses={providerStatuses}
        notificationsEnabled={alertsEnabled}
        connectMachineName={connectMode ? selectedMachine?.name : undefined}
        connectUserEmail={connectMode ? connectUser?.email : undefined}
        onSwitchMachine={
          connectMode
            ? () => {
                setDrawerOpen(false);
                setSelectedMachine(null);
                setAuthenticated(false);
                setToken('');
                setApiBase('');
                try {
                  wsRef.current?.close();
                } catch {
                  // ignore
                }
                if (connectAuthToken) void refreshConnectMe(connectAuthToken, false);
              }
            : undefined
        }
        onToggleNotifications={handleToggleAlerts}
        onClose={() => setDrawerOpen(false)}
        onOpenNewHome={handleOpenNewHome}
        onSelectSession={handleSelectSession}
        onCreateSession={(pid) => void handleCreateSession(pid)}
        onRenameSession={handleRenameSession}
        onDeleteSession={handleDeleteSession}
        onRefresh={() => token && void loadState(token)}
        onUnpair={handleDisconnect}
      />

      {/* Read-Only Git Status & Diff Bottom Sheet */}
      <GitSheet
        open={gitOpen}
        project={activeProject}
        gitInfo={gitInfo}
        loading={gitLoading}
        selectedDiffFile={selectedDiffFile}
        diffText={diffText}
        onClose={() => setGitOpen(false)}
        onRefresh={() => void handleLoadGitInfo()}
        onSelectFile={(fp) => void handleLoadDiff(fp)}
      />

      {/* Image Lightbox */}
      {lightboxImg && (
        <MobileLightbox
          src={lightboxImg.src}
          caption={lightboxImg.caption}
          onClose={() => setLightboxImg(null)}
        />
      )}
    </div>
  );
};
