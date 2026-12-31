import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ReviewStatusCard } from './roadmap/ReviewStatusCard';
import { FIND_BAR_SLOT_ID, useFindBarAlignment } from './findBarSlot';
import { chatOwnsFindShortcut } from './findShortcut';
import {
  FindTargetContext,
  collectFindRanges,
  findUnit,
  paintFindRanges,
  revealFindRange,
  type FindTarget,
} from './findHighlight';
import { sessionActivity } from '../../shared/roadmapSession';
import {
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  CornerDownRight,
  Download,
  Eye,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  ListPlus,
  Loader2,
  Monitor,
  MoveHorizontal,
  Palette,
  PanelRightOpen,
  Paperclip,
  Pencil,
  Plus,
  FolderPlus,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  AlertTriangle,
  ExternalLink,
  Check,
  CheckCircle2,
  Cpu,
  XCircle,
  X,
} from 'lucide-react';
import { ClaudeAccountPicker } from './ClaudeAccountPicker';
import { MAIN_CLAUDE_ACCOUNT, accountForNewSession, canChangeClaudeAccount, claudeAccountProblem } from '../../shared/claudeAccounts';
import type {
  AppSettings,
  BackgroundTaskInfo,
  ChatFileAttachment,
  ChatImageAttachment,
  ChatMessage,
  ConfirmationDecision,
  EffortLevel,
  PendingConfirmationRequest,
  PermissionMode,
  Project,
  ProjectCommandItem,
  ProjectSkillItem,
  ProviderId,
  ProviderStatus,
  Session,
  ToolActivity,
  TurnFileDiff,
} from '../../shared/types';
import { formatTokens, formatUsd } from '../../shared/pricing';
import { getProjectDisplayName } from '../../shared/projectName';
import { claudeSupportsUltracode, composerEffortLevels, effortFor, formatEffortLabel, ultracodeFor } from '../../shared/effort';
import {
  formatTurnTimestamp,
  formatTurnTimestampFull,
  resolveTurnCompletedAt,
} from '../../shared/turnTimestamp';
import {
  parseSyntheticUserMessage,
  type ParsedSyntheticUserMessage,
  type SideSessionReportStatus,
} from '../../shared/syntheticUserMessage';
import { parseDotMessage } from '../../shared/dotMessage';
import {
  extractInlineMarkdownImagePaths,
  MarkdownView,
  normalizeComparableImagePath,
} from './MarkdownView';
import { ImageLightboxModal, type LightboxImageTarget } from './ImageLightboxModal';
import { KanseiDoriftoOverlay } from './KanseiDoriftoOverlay';
import { ProviderIcon } from './ProviderIcon';
import { useCodexStatus } from './hooks/useCodexStatus';
import { useModelCatalog } from './hooks/useModelCatalog';
import type { ModelCatalog } from '../../shared/modelCatalog';
import {
  filterModelOptions,
  isProviderConfirmed,
  isProviderDisconnected,
  isProviderOffered,
  providerConnectionNotice,
} from '../../shared/providerAvailability';
import {
  CODEX_FALLBACK_LABEL,
  CODEX_PERSISTENT_EFFORT,
  codexEffortLabel,
  codexFullAccessActive,
  codexFastTier,
  codexStatusProblem,
  codexTurnEffort,
  codexTurnServiceTier,
  type CodexModelInfo,
} from '../../shared/codex';
import { ConfirmCard } from './ConfirmCard';
import { AutoResumeBanner } from './AutoResumeBanner';
import { ErrorBoundary } from './ErrorBoundary';
import { InlineTitleInput } from './InlineTitleInput';
import { DictationButton, type DictationTarget } from './DictationButton';
import { insertDictation, resolveVoiceSettings } from '../../shared/voice';
import { dictation, useDictationActive } from '../voice/dictation';
import { ThemeBackdrop } from './ThemeBackdrop';
import { localFileUrl, peekLocalImageThumb, useLocalImageThumb } from '../utils/localImageThumbs';
import { useNearViewport } from '../utils/viewportGate';
import { requestExecutableLaunch } from '../utils/launchExecutableRequest';
import { reuseArray } from '../utils/sessionShare';
import { useLatestCallback, useStableArray, useStableHandler } from '../utils/reactHooks';
import {
  buildSubagentIndex,
  EMPTY_SESSIONS,
  groupMessages,
  isSubagentSpawn,
  isSubagentTask,
  subagentsForMessages,
} from '../utils/chatGrouping';
import { computeChatCenterExtraRight } from '../utils/chatCenterLayout';
import {
  COMPOSER_TEXTAREA_MAX_HEIGHT,
  computeComposerTextareaSizing,
} from '../utils/composerSizing';
import { formatLiveThoughtPreview } from '../utils/streamingPreview';
import {
  createThreadSearchIndex,
  locateSearchOccurrence, resolveThreadOccurrence,
  type ThreadSearchIndex,
} from '../utils/threadSearch';

export interface QueuedPromptItem {
  id: string;
  prompt: string;
  attachments?: ChatFileAttachment[];
  provider: ProviderId;
  model: string;
  effort: EffortLevel;
  permissionMode: PermissionMode;
}

const BUILTIN_SLASH_COMMANDS: ProjectCommandItem[] = [
  { name: 'compact', description: 'Compact conversation context to free up tokens', source: 'builtin' },
  { name: 'handoff', description: 'Hand off thread + git context to another CLI provider', source: 'builtin' },
  { name: 'review', description: 'Review current uncommitted git changes for bugs & issues', source: 'builtin' },
  { name: 'browser', description: 'Toggle the built-in in-app browser pane', source: 'builtin' },
  { name: 'split', description: 'Toggle side-by-side split session view', source: 'builtin' },
  { name: 'clear', description: 'Clear messages in the current session', source: 'builtin' },
  { name: 'reload', description: 'Relaunch Chud Code to pick up latest builds', source: 'builtin' },
];

function formatElapsed(ms: number, precise = false): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  if (ms < 1000) return precise ? `${(ms / 1000).toFixed(1)}s` : '<1s';
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return precise || totalSec < 10 ? `${totalSec.toFixed(1)}s` : `${Math.round(totalSec)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  return `${mins}m ${secs < 10 ? '0' : ''}${secs}s`;
}

const NOOP = () => {};
const EMPTY_QUEUE: QueuedPromptItem[] = [];
const EMPTY_SKILLS: { name: string; detail?: string }[] = [];

/**
 * Wall-clock time for a live timer, re-rendering only the component that calls it. While
 * `ticking`, updates every `intervalMs`; once more than a minute has passed since `since`
 * (tenths are no longer shown) it updates once per elapsed second, on the second boundary.
 */
function useTickingNow(ticking: boolean, since: number, intervalMs = 200): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    let timer = 0;
    const tick = () => {
      const t = Date.now();
      setNow(t);
      const elapsed = t - since;
      const delay =
        Number.isFinite(elapsed) && elapsed >= 60_000 ? 1000 - (elapsed % 1000) + 1 : intervalMs;
      timer = window.setTimeout(tick, delay);
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [ticking, since, intervalMs]);
  return now;
}

/** Leaf text for a live elapsed timer, so only this text re-renders on every tick. */
const LiveElapsed: React.FC<{ since: number; ticking?: boolean; precise?: boolean; intervalMs?: number }> = ({
  since,
  ticking = true,
  precise = false,
  intervalMs,
}) => {
  const now = useTickingNow(ticking, since, intervalMs);
  return <>{formatElapsed(Math.max(0, now - since), precise)}</>;
};

interface Props {
  projects: Project[];
  selectedDraftProjectId: string | null;
  onSelectDraftProject: (projectId: string | null) => void;
  project: Project | null;
  session: Session | null;
  parentSession: Session | null;
  childSessions: Session[];
  settings: AppSettings;
  wallpaperDataUrl: string | null;
  providerStatuses: ProviderStatus[];
  ollamaModels: string[];
  queuedMessages?: QueuedPromptItem[];
  pendingConfirmation?: PendingConfirmationRequest | null;
  onRespondConfirmation?: (decision: ConfirmationDecision) => void;
  contextSkills?: { name: string; detail?: string }[];
  isSplitPane?: boolean;
  isFocusedPane?: boolean;
  /** Loading this session's messages failed (or came back empty); Retry re-runs the load. */
  loadFailed?: boolean;
  onRetryLoad?: (sessionId: string) => void;
  onFocusPane?: () => void;
  onCloseSplitPane?: () => void;
  onSelectSession: (sessionId: string) => void;
  onSendMessage: (
    prompt: string,
    overrides: {
      provider: ProviderId;
      model: string;
      effort: EffortLevel;
      permissionMode: PermissionMode;
      attachments?: ChatFileAttachment[];
    }
  ) => Promise<void>;
  onQueueMessage?: (item: Omit<QueuedPromptItem, 'id'>) => void;
  onRemoveQueuedMessage?: (queueId: string) => void;
  onSendQueuedNow?: (queueId: string) => void;
  onClearQueue?: () => void;
  onStartNewFromDraft: (
    prompt: string,
    draft: {
      projectId: string | null;
      provider: ProviderId;
      model: string;
      effort: EffortLevel;
      ultracode?: boolean;
      permissionMode: PermissionMode;
      /** Claude account picked for this chat; unset = the default for new chats. */
      claudeAccountId?: string;
      attachments?: ChatFileAttachment[];
    }
  ) => Promise<void>;
  onStopSession: () => void;
  onUpdateConfig: (
    patch: Partial<
      Pick<Session, 'provider' | 'model' | 'effort' | 'ultracode' | 'permissionMode' | 'codexEffort' | 'codexServiceTier' | 'codexFullAccess'>
    >
  ) => void;
  onRememberDefaults: (
    patch: Partial<
      Pick<
        AppSettings,
        | 'lastUsedProvider'
        | 'lastUsedModel'
        | 'lastUsedEffort'
        | 'lastUsedPermissionMode'
        | 'lastUsedCodexEffort'
        | 'lastCodexEffortLevel'
        | 'lastUsedCodexServiceTier'
      >
    >
  ) => void;
  defaultDraftConfig: {
    provider: ProviderId;
    model: string;
    effort: EffortLevel;
    permissionMode: PermissionMode;
  };
  onAddProject: () => void;
  onNewProject?: () => void;
  onRenameProject?: (project: Project) => void;
  onOpenImportClaude: () => void;
  onOpenThemes: () => void;
  onOpenFilePath?: (filePath: string) => void;
  onOpenDiffFilePath?: (filePath: string) => void;
  onQuickHandoff?: (targetProvider: ProviderId, extraNotes?: string) => Promise<void>;
  onOpenHandoffModal?: () => void;
  onCompactSession?: () => Promise<void>;
  onClearSession?: () => Promise<void>;
  onToggleSplit?: () => void;
  onToggleBrowser?: () => void;
  onRelaunchApp?: () => void;
  onAnnotateImage?: (src: string, name?: string) => void;
  onCompareImage?: (src: string, name?: string) => void;
  onOpenLightbox?: (src: string, caption?: string, filePath?: string) => void;
  externalAttachments?: ChatFileAttachment[];
  onConsumeExternalAttachments?: () => void;
  /** Text added to the composer (appended, or replacing it when `replace` is set). */
  externalPromptInsert?: { text: string; nonce: number; replace?: boolean } | null;
  /** Called with the composer text whenever it changes (the Home dashboard's embedded PM chat). */
  onPromptChange?: (text: string) => void;
  /** Hide the top session title bar (used when breadcrumb lives in the workspace header or Home PM pane). */
  hideTopBar?: boolean;
  /** Skip rendering the internal ThemeBackdrop (used when the parent workspace renders the full-height backdrop). */
  hideBackdrop?: boolean;
  /** External counter to trigger the Kansei Dorifto overlay from the workspace menu. */
  externalDriftTrigger?: number;
  /** Limit the model picker to Claude models. */
  claudeOnly?: boolean;
  /** Custom empty-thread welcome content when the session has 0 messages. */
  emptyState?: React.ReactNode;
  /** Read-only view for provider-native subagents (hides the interactive composer). */
  readOnly?: boolean;
  /** Compact horizontal padding (used inside the dedicated Lineage side panel). */
  compactPadding?: boolean;
  /** Horizontally centre conversation, composer, and New session screen on the full app window. */
  centerInWindow?: boolean;
  /** Opens a child/subagent session in the dedicated side panel without navigating away from the parent. */
  onOpenSubagentPanel?: (sessionId: string) => void;
  /**
   * Show subagents inside the conversation (cards, spawning calls, sub-session lists). Off in the main
   * chat, where the Subagents panel and the sidebar count already show them.
   */
  showSubagentActivity?: boolean;
}

const MODEL_OPTIONS: { provider: ProviderId; model: string; label: string; group: string }[] = [
  { provider: 'claude', model: 'claude-opus-5-6', label: 'Opus 5.6', group: 'Claude' },
  { provider: 'claude', model: 'claude-sonnet-5-6', label: 'Sonnet 5.6', group: 'Claude' },
  { provider: 'claude', model: 'claude-fable-5-2', label: 'Fable 5.2', group: 'Claude' },
  { provider: 'claude', model: 'claude-haiku-5-5', label: 'Haiku 5.5', group: 'Claude' },
  // Older models, still selectable.
  { provider: 'claude', model: 'claude-opus-5-5', label: 'Opus 5.5', group: 'Claude' },
  { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Sonnet 5.5', group: 'Claude' },
  { provider: 'antigravity', model: 'gemini-4-neon', label: 'Gemini 4 Neon', group: 'Gemini' },
  { provider: 'antigravity', model: 'gemini-4-carbon', label: 'Gemini 4 Carbon', group: 'Gemini' },
  { provider: 'antigravity', model: 'gemini-4-argon', label: 'Gemini 4 Argon', group: 'Gemini' },
  { provider: 'antigravity', model: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', group: 'Gemini' },
  { provider: 'antigravity', model: 'gemini-helium', label: 'Gemini Helium', group: 'Gemini' },
  { provider: 'antigravity', model: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', group: 'Gemini' },
];

/** MODEL_OPTIONS with the Claude and Gemini rows replaced by what those CLIs currently offer (static rows stay as the fallback). */
function mergeModelCatalog(catalog: ModelCatalog): typeof MODEL_OPTIONS {
  const live = (provider: ProviderId, group: string, rows: ModelCatalog['claude']) =>
    rows.map((r) => ({ provider, model: r.id, label: r.label, group }));
  const claude = catalog.claude.length > 0 ? live('claude', 'Claude', catalog.claude) : MODEL_OPTIONS.filter((o) => o.provider === 'claude');
  const gemini =
    catalog.gemini.length > 0 ? live('antigravity', 'Gemini', catalog.gemini) : MODEL_OPTIONS.filter((o) => o.provider === 'antigravity');
  return [...claude, ...gemini, ...MODEL_OPTIONS.filter((o) => o.provider !== 'claude' && o.provider !== 'antigravity')];
}
/** Latest merged list, for the module-level name formatter (set while rendering, like codexModelNames). */
let liveModelOptions: typeof MODEL_OPTIONS | null = null;

const EFFORT_OPTIONS_ALL: { value: EffortLevel; label: string }[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra High' },
  { value: 'max', label: 'Max' },
];

const PERMISSION_OPTIONS: { value: PermissionMode; label: string; desc: string }[] = [
  { value: 'auto', label: 'Auto', desc: 'Approve tools and edits automatically' },
  { value: 'acceptEdits', label: 'Accept Edits', desc: 'Auto-accept file edits, confirm commands' },
  { value: 'manual', label: 'Ask', desc: 'Confirm file edits and commands with cards' },
  { value: 'plan', label: 'Plan', desc: 'Read-only planning, approve plan before editing' },
];

// Display names of the Codex models, filled from the Codex status hook while ChatCanvas renders.
let codexModelNames = new Map<string, string>();

function formatModelDisplayName(provider: ProviderId, model: string): string {
  const raw = (model || '').trim();
  const lower = raw.toLowerCase();
  if (provider === 'codex') return raw ? codexModelNames.get(raw) || raw : CODEX_FALLBACK_LABEL;
  if (provider === 'claude') {
    // A bare alias runs whatever the installed CLI calls latest, so it gets no version number.
    if (lower === 'opus') return 'Opus';
    if (lower === 'sonnet') return 'Sonnet';
    if (lower === 'fable' || lower === 'claude-fable-5-2') return 'Fable 5.2';
    if (lower === 'haiku' || lower === 'claude-haiku-5-5') return 'Haiku 5.5';
    const ver = /^claude-(opus|sonnet|fable|haiku)-(\d+)-(\d+)/i.exec(raw);
    if (ver) {
      const fam = ver[1].charAt(0).toUpperCase() + ver[1].slice(1).toLowerCase();
      return `${fam} ${ver[2]}.${ver[3]}`;
    }
    return raw || 'Opus 5.6';
  }
  if (provider === 'antigravity' || provider === 'gemini') {
    const opt = (liveModelOptions ?? MODEL_OPTIONS).find((o) => o.provider === provider && o.model === raw);
    if (opt) {
      return opt.group === 'Claude & GPT (Google AI)' ? `${opt.label} · Google AI` : opt.label;
    }
    return raw
      .replace(/^gemini-(\d+(?:\.\d+)?)-/i, 'Gemini $1 ')
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }
  // Shorten HuggingFace GGUF repo IDs like hf.co/bartowski/Qwen3.8-27B-GGUF:Q6_K -> Qwen3.8-27B
  const tail = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  return tail.replace(/-GGUF(?::.*)?$/i, '').replace(/:latest$/i, '') || raw;
}

const ProviderMark = ProviderIcon;

const ToolRow = React.memo<{
  tool: ToolActivity;
  isRunningTurn?: boolean;
  onSelectSession: (id: string) => void;
}>(function ToolRow({ tool, isRunningTurn = true, onSelectSession }) {
  const [open, setOpen] = useState(false);
  const isFindTarget = React.useContext(FindTargetContext)?.toolId === tool.id;
  // Historical turns with an interrupted tool must not spin or tick forever offscreen.
  const isRunning = isRunningTurn && tool.status === 'running';
  // Running tools tick in a leaf <LiveElapsed>; finished ones show their fixed duration
  const elapsedMs = isRunning
    ? 0
    : tool.completedAt
      ? Math.max(0, tool.completedAt - tool.startedAt)
      : 0;

  return (
    <div className="my-1 rounded-md border border-white/[0.07] bg-white/[0.03] overflow-hidden">
      <div
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-2 px-2.5 py-1.5 text-[13px] text-slate-300 hover:bg-white/[0.04] cursor-pointer"
      >
        {isRunning ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin text-brand-400 shrink-0" />
        ) : tool.status === 'error' ? (
          <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
        ) : (
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400/80 shrink-0" />
        )}
        <span
          ref={findUnit(tool.summary, 'tool', tool.id)}
          // The current search match may sit past the ellipsis, so its row shows the whole summary.
          className={`${isFindTarget ? 'break-all' : 'truncate'} flex-1 font-mono text-[12.5px] text-slate-300/95`}
        >
          {tool.summary}
        </span>
        {(elapsedMs > 0 || isRunning) && (
          <span className="font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
            {isRunning ? <LiveElapsed since={tool.startedAt} precise /> : formatElapsed(elapsedMs, true)}
          </span>
        )}
        {tool.childSessionId && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectSession(tool.childSessionId!);
            }}
            style={{ color: 'var(--accent)' }}
            className="flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.07] hover:bg-white/[0.14] text-[12px] font-sans shrink-0"
          >
            <GitBranch className="w-3 h-3" />
            <span>Open Sub-session</span>
            <ExternalLink className="w-2.5 h-2.5" />
          </button>
        )}
        {open ? (
          <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
        )}
      </div>
      {open && (
        <div className="px-3 py-2 border-t border-white/[0.06] bg-black/30 space-y-2 text-[12px] font-mono">
          {tool.inputPreview && (
            <div>
              <div className="text-[11px] uppercase text-slate-500 mb-1">Input</div>
              <pre className="whitespace-pre-wrap text-slate-300 max-h-40 overflow-y-auto">
                {tool.inputPreview}
              </pre>
            </div>
          )}
          {tool.outputPreview && (
            <div>
              <div className="text-[11px] uppercase text-slate-500 mb-1">Output</div>
              <pre className="whitespace-pre-wrap text-slate-400 max-h-48 overflow-y-auto">
                {tool.outputPreview}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

const LOCAL_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg)$/i;

const InlineImageCard: React.FC<{
  img: ChatImageAttachment;
  onZoom: (src: string, caption?: string, filePath?: string) => void;
}> = ({ img, onZoom }) => {
  // Local images load straight from disk (file:///) as a copy sized for the chat (big screenshots
  // stutter scrolling at full size), and fall back to loadLocalImage() if the browser can't load
  // the file URL (dev server origin, odd paths). Offscreen cards defer thumbnail/IPC until near viewport.
  const localPath = !img.dataUrl && img.path && LOCAL_IMAGE_EXT_RE.test(img.path.trim()) ? img.path : undefined;
  const cardRef = useRef<HTMLDivElement | null>(null);
  const nearViewport = useNearViewport(
    cardRef,
    Boolean(img.dataUrl || (localPath && peekLocalImageThumb(localPath, 'inline')))
  );
  const thumbUrl = useLocalImageThumb(localPath, 'inline', nearViewport);
  const [ipcSrc, setIpcSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const fallbackTriedRef = useRef(false);

  // A different picture in the same card starts over
  useEffect(() => {
    fallbackTriedRef.current = false;
    setIpcSrc(null);
    setFailed(false);
  }, [img.dataUrl, img.path]);

  const loadViaIpc = useCallback(
    (isActive: () => boolean) => {
      if (!img.path) return;
      fallbackTriedRef.current = true;
      window.commandDeck
        .loadLocalImage(img.path)
        .then((url) => {
          if (!isActive()) return;
          if (url) setIpcSrc(url);
          else setFailed(true);
        })
        .catch(() => {
          if (isActive()) setFailed(true);
        });
    },
    [img.path]
  );

  // No file URL for this path: load it over IPC straight away once near viewport
  const needsIpc = nearViewport && !img.dataUrl && Boolean(img.path) && (!localPath || thumbUrl === null);
  useEffect(() => {
    if (!needsIpc || fallbackTriedRef.current) return;
    let active = true;
    loadViaIpc(() => active);
    return () => {
      active = false;
    };
  }, [needsIpc, loadViaIpc]);

  const src = img.dataUrl || ipcSrc || thumbUrl || null;

  const handleImgError = () => {
    if (img.dataUrl || !img.path) return;
    if (fallbackTriedRef.current) {
      setFailed(true);
      return;
    }
    loadViaIpc(() => true);
  };

  const handleZoom = () => {
    if (!src) return;
    const caption = img.caption || img.path;
    // The viewer, annotate and compare tools get a data URL of the original, as before
    if (src.startsWith('file:') && img.path) {
      const original = localFileUrl(img.path) || src;
      window.commandDeck
        .loadLocalImage(img.path)
        .then((url) => onZoom(url || original, caption, img.path))
        .catch(() => onZoom(original, caption, img.path));
      return;
    }
    onZoom(src, caption, img.path);
  };

  if (failed) {
    return (
      <div
        ref={cardRef}
        className="rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-[11.5px] font-mono text-slate-400"
      >
        Image not found on disk: {img.path}
      </div>
    );
  }

  if (!src) {
    return (
      <div
        ref={cardRef}
        className="h-44 w-64 rounded-xl border border-white/10 bg-white/[0.04] animate-pulse"
      />
    );
  }

  return (
    <div
      ref={cardRef}
      className="inline-block max-w-full rounded-xl overflow-hidden border border-white/15 bg-black/40 shadow-lg"
    >
      <img
        data-gallery-item
        data-gallery-path={img.path}
        data-gallery-name={img.caption || img.path?.split(/[\\/]/).pop()}
        src={src}
        alt={img.caption || img.path || 'Image'}
        loading="lazy"
        decoding="async"
        onClick={handleZoom}
        onError={handleImgError}
        className="max-h-[440px] max-w-full object-contain cursor-zoom-in block hover:opacity-95 transition-opacity"
      />
      {img.caption && (
        <div className="px-3 py-1.5 text-[11.5px] text-slate-300 border-t border-white/[0.08] bg-black/40">
          {img.caption}
        </div>
      )}
    </div>
  );
};

function deriveFallbackImages(msg: ChatMessage): ChatImageAttachment[] {
  if (msg.images && msg.images.length > 0) return msg.images;
  if (!msg.tools || msg.tools.length === 0) return [];
  const out: ChatImageAttachment[] = [];
  const seen = new Set<string>();
  const imgRe = /\.(png|jpe?g|webp|gif|bmp)$/i;
  for (const t of msg.tools) {
    if (!t.name.toLowerCase().includes('senduserfile') && !t.name.toLowerCase().includes('send_user_file')) continue;
    if (!t.inputPreview) continue;
    try {
      const obj = JSON.parse(t.inputPreview) as Record<string, unknown>;
      const caption = typeof obj.caption === 'string' ? obj.caption : undefined;
      const collect = (v: unknown) => {
        if (typeof v === 'string' && imgRe.test(v.trim())) {
          let p = v.trim();
          const m = /^\/([a-zA-Z])\/(.*)$/.exec(p);
          if (m) p = `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, '\\')}`;
          if (!seen.has(p)) {
            seen.add(p);
            out.push({ path: p, caption });
          }
        } else if (v && typeof v === 'object') {
          const o = v as Record<string, unknown>;
          collect(o.file_path || o.filePath || o.path || o.src);
        }
      };
      for (const k of ['file_path', 'filePath', 'path', 'file', 'image_path']) collect(obj[k]);
      for (const k of ['files', 'paths', 'file_paths', 'filePaths', 'attachments', 'images']) {
        if (Array.isArray(obj[k])) (obj[k] as unknown[]).forEach(collect);
      }
    } catch {
      // ignore truncated preview
    }
  }
  return out;
}

function summarizeToolBatch(tools: ToolActivity[]): string {
  if (tools.length === 1) {
    const t = tools[0];
    // Clean up verbose "run_shell_command: ..." prefixes into crisp Claude-style phrasing
    const cleaned = t.summary
      .replace(/^(run_shell_command|run_command|bash|powershell)\s*:\s*/i, '')
      .trim();
    if (cleaned && cleaned !== t.name) return cleaned;
  }

  let commands = 0;
  let reads = 0;
  let edits = 0;
  let searches = 0;
  let subagents = 0;
  let messages = 0;
  let other = 0;

  for (const t of tools) {
    const n = t.name.toLowerCase();
    if (n.includes('bash') || n.includes('shell') || n.includes('powershell') || n === 'run_command') {
      commands++;
    } else if (n.includes('read') || n.includes('view_file')) {
      reads++;
    } else if (n.includes('edit') || n.includes('write') || n.includes('replace')) {
      edits++;
    } else if (n.includes('grep') || n.includes('glob') || n.includes('search') || n.includes('find')) {
      searches++;
    } else if (n === 'agent' || n === 'task' || n.includes('subagent')) {
      subagents++;
    } else if (n.includes('sendmessage') || n.includes('send_message')) {
      messages++;
    } else {
      other++;
    }
  }

  const parts: string[] = [];
  if (commands > 0) parts.push(`Ran ${commands} command${commands === 1 ? '' : 's'}`);
  if (edits > 0) parts.push(`edited ${edits} file${edits === 1 ? '' : 's'}`);
  if (reads > 0) parts.push(`read ${reads} file${reads === 1 ? '' : 's'}`);
  if (searches > 0) parts.push(`searched ${searches === 1 ? 'once' : `${searches} times`}`);
  if (subagents > 0) parts.push(`ran ${subagents} subagent${subagents === 1 ? '' : 's'}`);
  if (messages > 0) parts.push(`sent ${messages} message${messages === 1 ? '' : 's'}`);
  if (other > 0) parts.push(`used ${other} tool${other === 1 ? '' : 's'}`);

  if (parts.length === 0) return `Used ${tools.length} tools`;
  const joined = parts.join(', ');
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

type ActivityItem =
  | { type: 'thinking'; text: string }
  | { type: 'tool'; tool: ToolActivity };

type TurnSegment =
  | { kind: 'activity'; items: ActivityItem[] }
  | { kind: 'text'; text: string; isError?: boolean }
  | { kind: 'images'; images: ChatImageAttachment[] };


// ---- Inline subagent cards (Claude-desktop style), only with showSubagentActivity ----
// Subagent sessions themselves are passed down as props (each turn gets only its own, so a streaming
// subagent re-renders just the turn that spawned it); the context holds the stable rest.
interface SubagentCtxValue {
  /** Show subagent-spawning calls and their cards in the turns. */
  showActivity: boolean;
  expanded: Record<string, boolean>;
  toggle: (id: string) => void;
  onOpenSubagentPanel?: (sessionId: string) => void;
  onZoomImage: (src: string, caption?: string, filePath?: string) => void;
  onOpenFilePath?: (filePath: string) => void;
  onOpenDiffFilePath?: (filePath: string) => void;
  /** Folder relative image links resolve against. */
  baseDir?: string;
  projectRoot?: string;
}
const SubagentCtx = React.createContext<SubagentCtxValue | null>(null);

function findSubagentForTool(subagents: Session[], tool: ToolActivity): Session | undefined {
  return subagents.find(
    (c) => c.originToolUseId && (c.originToolUseId === tool.id || c.id === tool.childSessionId)
  );
}

const SubagentCard = React.memo<{ child: Session; tool?: ToolActivity; subagents: Session[] }>(function SubagentCard({
  child,
  tool,
  subagents,
}) {
  const ctx = React.useContext(SubagentCtx);
  const isOpen = Boolean(ctx?.expanded[child.id]);
  const running = child.status === 'running';

  const assistantMsgs = useMemo(() => child.messages.filter((m) => m.role === 'assistant'), [child.messages]);
  const startedAt = assistantMsgs[0]?.startedAt || tool?.startedAt || child.createdAt;
  const lastMsg = child.messages[child.messages.length - 1];
  const endedAt = lastMsg?.completedAt || tool?.completedAt || child.updatedAt;
  const elapsedMs = running ? 0 : Math.max(0, endedAt - startedAt);
  const failed = child.status === 'error' || child.status === 'rate_limited';
  const title = child.subagentRole || child.title || 'Subagent';
  const desc = child.title && child.title !== title ? child.title : '';
  const model = child.model ? formatModelDisplayName(child.provider, child.model) : '';

  return (
    <div className="my-1.5 rounded-lg border border-white/[0.09] bg-white/[0.035] overflow-hidden">
      <div
        onClick={() => ctx?.toggle(child.id)}
        className="flex items-center gap-2 px-3 py-2 text-[13px] text-slate-300 hover:bg-white/[0.04] cursor-pointer"
      >
        {running ? (
          <span className="w-2 h-2 rounded-full bg-brand-400 animate-pulse shrink-0" />
        ) : failed ? (
          <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
        ) : (
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400/80 shrink-0" />
        )}
        <span className="font-medium text-slate-100 truncate max-w-[220px]">{title}</span>
        {desc && <span className="text-slate-400 truncate flex-1 min-w-0">{desc}</span>}
        {!desc && <span className="flex-1" />}
        {model && (
          <span className="text-[11px] font-mono text-slate-400 px-1.5 py-0.5 rounded bg-white/[0.06] shrink-0">
            {model}
          </span>
        )}
        <span
          className={`text-[11.5px] shrink-0 ${
            running ? 'text-brand-300' : failed ? 'text-rose-300' : 'text-emerald-300/80'
          }`}
        >
          {running ? 'Running' : failed ? 'Error' : 'Done'}
        </span>
        <span className="font-mono text-[11.5px] text-slate-500 tabular-nums shrink-0">
          {running ? <LiveElapsed since={startedAt} precise intervalMs={500} /> : formatElapsed(elapsedMs, false)}
        </span>
        {ctx?.onOpenSubagentPanel && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              ctx.onOpenSubagentPanel?.(child.id);
            }}
            className="p-0.5 rounded hover:bg-white/15 text-slate-400 hover:text-white shrink-0 transition-colors"
            title="Open in side panel"
            aria-label={`Open ${title} in side panel`}
          >
            <PanelRightOpen className="w-3.5 h-3.5" />
          </button>
        )}
        {isOpen ? (
          <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
        )}
      </div>
      {running && !isOpen && child.stateDetail && (
        <div className="px-3 pb-2 -mt-1 text-[12px] font-mono text-slate-400 truncate">
          {child.stateDetail}
        </div>
      )}
      {isOpen && (
        <div className="px-3 py-2 border-t border-white/[0.06] bg-black/25 max-h-[480px] overflow-y-auto">
          {assistantMsgs.length === 0 ? (
            <div className="text-[12.5px] text-slate-500 py-1">
              {running ? 'Starting…' : 'No output.'}
            </div>
          ) : (
            <ErrorBoundary label="subagent transcript">
              <AssistantTurnBlock
                msgs={assistantMsgs}
                importedFromClaude={child.importedFromClaude}
                isRunningTurn={running}
                onSelectSession={NOOP}
                onZoomImage={ctx?.onZoomImage || NOOP}
                onOpenFilePath={ctx?.onOpenFilePath}
                onOpenDiffFilePath={ctx?.onOpenDiffFilePath}
                baseDir={child.cwd || ctx?.baseDir}
                projectRoot={ctx?.projectRoot}
                subagents={subagents}
              />
            </ErrorBoundary>
          )}
        </div>
      )}
    </div>
  );
});

/**
 * Label + timer pill of an activity batch. Kept as a leaf so a live timer re-renders only this text,
 * not the batch's tool rows, subagent cards and thinking text.
 */
const ActivityHeaderText: React.FC<{
  tools: ToolActivity[];
  runningTool?: ToolActivity;
  isActiveRunning: boolean;
  /** Start of the running duration, or null when the duration is fixed (`staticMs`). */
  liveSince: number | null;
  /** Whether the running duration advances (otherwise it holds its last value). */
  ticking: boolean;
  staticMs: number;
}> = ({ tools, runningTool, isActiveRunning, liveSince, ticking, staticMs }) => {
  const now = useTickingNow(ticking && liveSince !== null, liveSince ?? 0);
  const batchDurationMs = liveSince !== null ? Math.max(0, now - liveSince) : staticMs;
  const toolSummary = useMemo(
    () => (!runningTool && tools.length > 0 ? summarizeToolBatch(tools) : ''),
    [runningTool, tools]
  );

  const label = runningTool
    ? `${runningTool.summary}${tools.length > 1 ? ` (${tools.length} steps)` : ''}`
    : tools.length > 0
      ? toolSummary
      : isActiveRunning
        ? 'Thinking...'
        : batchDurationMs > 0
          ? `Thought for ${formatElapsed(batchDurationMs)}`
          : 'Thought';

  const showTimerPill =
    (isActiveRunning && batchDurationMs >= 0) ||
    (!isActiveRunning && tools.length > 0 && batchDurationMs > 0);

  return (
    <>
      {/* Repeats a tool's summary: marked like it, but the current match is the row itself. */}
      <span data-find-unit={tools.length > 0 ? '' : undefined} className="truncate max-w-[600px]">
        {label}
      </span>
      {showTimerPill && (
        <span className="font-mono text-[12px] text-slate-500 tabular-nums shrink-0">
          · {formatElapsed(batchDurationMs, isActiveRunning)}
        </span>
      )}
    </>
  );
};

const ActivityBatchSummary = React.memo<{
  items: ActivityItem[];
  isActiveRunning: boolean;
  turnStartedAt?: number;
  /** Fixed turn duration (used when the turn is not running). */
  turnDurationMs?: number;
  /** Start of the turn while it is running (its duration is live), else null. */
  turnLiveSince: number | null;
  onSelectSession: (id: string) => void;
  subagents: Session[];
}>(function ActivityBatchSummary({
  items,
  isActiveRunning,
  turnStartedAt,
  turnDurationMs,
  turnLiveSince,
  onSelectSession,
  subagents,
}) {
  const [expanded, setExpanded] = useState(false);
  const mountedAtRef = useRef<number>(Date.now());
  // A group holding the current search match opens until the user closes it or the match moves on.
  const findTarget = React.useContext(FindTargetContext);
  const [closedForTarget, setClosedForTarget] = useState<FindTarget | null>(null);
  const holdsFindTarget =
    findTarget !== null &&
    items.some((it) =>
      it.type === 'tool'
        ? it.tool.id === findTarget.toolId
        : findTarget.kind === 'thinking' && it.text.includes(findTarget.text.trim())
    );
  const open = expanded || (holdsFindTarget && closedForTarget !== findTarget);

  const { tools, latestThoughtPreview, runningTool, errorCount } = useMemo(() => {
    const toolList = items
      .filter((it): it is { type: 'tool'; tool: ToolActivity } => it.type === 'tool')
      .map((it) => it.tool);
    const thinkingItems = items.filter(
      (it): it is { type: 'thinking'; text: string } => it.type === 'thinking'
    );
    const rawThought = thinkingItems[thinkingItems.length - 1]?.text || '';
    return {
      tools: toolList,
      latestThoughtPreview: rawThought ? formatLiveThoughtPreview(rawThought, 240) : '',
      runningTool: toolList.find((t) => t.status === 'running'),
      errorCount: toolList.filter((t) => t.status === 'error').length,
    };
  }, [items]);
  const { subagentPairs, subagentToolIds, subagentTools } = useMemo(() => {
    const pairs = tools
      .map((t) => ({ tool: t, child: findSubagentForTool(subagents, t) }))
      .filter((p): p is { tool: ToolActivity; child: Session } => Boolean(p.child));
    const ids = new Set(pairs.map((p) => p.tool.id));
    return {
      subagentPairs: pairs,
      subagentToolIds: ids,
      subagentTools: tools.filter((t) => t.childSessionId && !ids.has(t.id)),
    };
  }, [tools, subagents]);

  // Duration shown in the header: running ones are timed by the ActivityHeaderText leaf
  let liveSince: number | null = null;
  let ticking = false;
  let staticMs = 0;
  if (tools.length > 0) {
    const earliest = Math.min(...tools.map((t) => t.startedAt));
    if (isActiveRunning || runningTool) {
      liveSince = earliest;
      ticking = isActiveRunning;
    } else {
      const completed = tools.map((t) => t.completedAt || t.startedAt);
      const latest = Math.max(...completed);
      staticMs = latest > earliest ? latest - earliest : 0;
    }
  } else if (isActiveRunning) {
    liveSince = turnStartedAt || mountedAtRef.current;
    ticking = true;
  } else if (turnLiveSince !== null) {
    liveSince = turnLiveSince;
    ticking = true;
  } else {
    staticMs = turnDurationMs || 0;
  }

  return (
    <div className="my-2">
      <div className="flex items-center flex-wrap gap-2">
        <button
          type="button"
          onClick={() => {
            setExpanded(!open);
            if (holdsFindTarget) setClosedForTarget(findTarget);
          }}
          className="inline-flex items-center gap-1.5 text-[13.5px] text-slate-400 hover:text-slate-200 transition-colors text-left"
        >
          {isActiveRunning && (runningTool || tools.length === 0) && (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-brand-400 shrink-0" />
          )}
          <ActivityHeaderText
            tools={tools}
            runningTool={runningTool}
            isActiveRunning={isActiveRunning}
            liveSince={liveSince}
            ticking={ticking}
            staticMs={staticMs}
          />
          {!runningTool && errorCount > 0 && (
            <span className="text-[12px] text-rose-400/90">
              · {errorCount} failed
            </span>
          )}
          {open ? (
            <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          )}
        </button>

        {subagentTools.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => onSelectSession(t.childSessionId!)}
            style={{ color: 'var(--accent)' }}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.06] hover:bg-white/[0.13] text-[12px]"
          >
            <GitBranch className="w-3 h-3" />
            <span>Open Sub-session</span>
          </button>
        ))}
      </div>

      {subagentPairs.map((p) => (
        <SubagentCard key={p.child.id} child={p.child} tool={p.tool} subagents={subagents} />
      ))}

      {/* Live streaming reasoning snippet while actively thinking (before expanding) */}
      {!open && isActiveRunning && latestThoughtPreview && (
        <div
          onClick={() => setExpanded(true)}
          className="mt-1.5 pl-3 border-l border-white/[0.1] text-[13px] text-slate-400/85 italic line-clamp-2 cursor-pointer hover:text-slate-300 transition-colors"
        >
          {latestThoughtPreview}
        </div>
      )}

      {open && (
        <div className="mt-2 pl-3 border-l border-white/[0.1] space-y-1.5">
          {items.filter((it) => it.type !== 'tool' || !subagentToolIds.has(it.tool.id)).map((it, idx) =>
            it.type === 'thinking' ? (
              <div
                key={`think-${idx}`}
                ref={findUnit(it.text, 'thinking')}
                className="text-[13px] text-slate-400/90 whitespace-pre-wrap leading-relaxed py-0.5 max-h-64 overflow-y-auto"
              >
                {it.text}
              </div>
            ) : (
              <ToolRow key={it.tool.id} tool={it.tool} isRunningTurn={isActiveRunning} onSelectSession={onSelectSession} />
            )
          )}
        </div>
      )}
    </div>
  );
});

function getBackgroundSubagentInfo(s: Session) {
    const assistantMsgs = s.messages.filter((m) => m.role === 'assistant');
    const allTools: ToolActivity[] = [];
    let latestThinking = '';
    for (const m of assistantMsgs) {
      if (m.tools?.length) allTools.push(...m.tools);
      if (m.thinking?.trim()) latestThinking = m.thinking.trim();
    }
    const runningTool = [...allTools].reverse().find((t) => t.status === 'running');
    const lastTool = allTools[allTools.length - 1];
    const startedAt =
      assistantMsgs[0]?.startedAt ||
      assistantMsgs[0]?.timestamp ||
      s.createdAt;
    const role = s.subagentRole || s.title || 'Sub-session';
    const stateDetail =
      s.stateDetail ||
      runningTool?.summary ||
      (latestThinking ? `Thinking: ${formatLiveThoughtPreview(latestThinking, 90)}` : '') ||
      (lastTool ? lastTool.summary : 'Working…');
    return {
      session: s,
      role,
      startedAt,
      stateDetail,
      recentTools: allTools.slice(-6),
      totalTools: allTools.length,
      runningTool,
    };
}

const BackgroundActivityBlock = React.memo<{
  subagents: Session[];
  tasks: BackgroundTaskInfo[];
  onSelectSession: (id: string) => void;
}>(function BackgroundActivityBlock({ subagents, tasks, onSelectSession }) {
  const [expanded, setExpanded] = useState(false);
  // Timers tick in <LiveElapsed> leaves; per-subagent summaries only change with the sessions
  const subInfos = useMemo(() => subagents.map(getBackgroundSubagentInfo), [subagents]);
  const earliestStart = useMemo(
    () => Math.min(...subInfos.map((i) => i.startedAt), ...tasks.map((t) => t.startedAt)),
    [subInfos, tasks]
  );

  const totalCount = subagents.length + tasks.length;
  if (totalCount === 0) return null;

  const headerLabel = (() => {
    if (subInfos.length === 1 && tasks.length === 0) {
      return `Sub-session · ${subInfos[0].role}`;
    }
    if (subInfos.length === 0 && tasks.length === 1) {
      return `Background task · ${tasks[0].label}`;
    }
    const parts: string[] = [];
    if (subInfos.length > 0) {
      parts.push(`${subInfos.length} sub-session${subInfos.length === 1 ? '' : 's'}`);
    }
    if (tasks.length > 0) {
      parts.push(`${tasks.length} background task${tasks.length === 1 ? '' : 's'}`);
    }
    return `${parts.join(' · ')} running`;
  })();

  return (
    <div className="my-3">
      {/* Collapsible Header Pill (matches ActivityBatchSummary thinking/tool timer style) */}
      <div className="flex items-center flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex items-center gap-1.5 text-[13.5px] text-slate-300 hover:text-white transition-colors text-left"
        >
          <Loader2 className="w-3.5 h-3.5 animate-spin text-brand-400 shrink-0" />
          <span className="truncate max-w-[560px] font-medium">{headerLabel}</span>
          <span className="font-mono text-[12px] text-slate-500 tabular-nums shrink-0">
            · <LiveElapsed since={earliestStart} precise />
          </span>
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          )}
        </button>

        {subInfos.length === 1 && (
          <button
            type="button"
            onClick={() => onSelectSession(subInfos[0].session.id)}
            style={{ color: 'var(--accent)' }}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.06] hover:bg-white/[0.13] text-[12px]"
          >
            <GitBranch className="w-3 h-3" />
            <span>Open Sub-session</span>
          </button>
        )}
      </div>

      {/* Collapsed compact live preview rail */}
      {!expanded && (
        <div className="mt-1.5 pl-3 border-l border-white/[0.12] space-y-1">
          {subInfos.map((info) => (
            <div
              key={info.session.id}
              onClick={() => setExpanded(true)}
              className="flex items-center gap-2 text-[12.5px] text-slate-400 hover:text-slate-200 cursor-pointer py-0.5 transition-colors"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-brand-400 animate-pulse shrink-0" />
              <span className="text-slate-200 font-medium shrink-0 max-w-[190px] truncate">
                {info.role}
              </span>
              <span className="text-slate-500 shrink-0">·</span>
              <span className="font-mono text-[12px] text-slate-400 truncate flex-1">
                {info.stateDetail}
              </span>
              {info.totalTools > 0 && (
                <span className="text-[11px] text-slate-500 font-mono shrink-0">
                  {info.totalTools} step{info.totalTools === 1 ? '' : 's'}
                </span>
              )}
              <span className="font-mono text-[11.5px] text-slate-500 tabular-nums shrink-0">
                <LiveElapsed since={info.startedAt} precise />
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectSession(info.session.id);
                }}
                style={{ color: 'var(--accent)' }}
                className="px-1.5 py-0.5 rounded bg-white/[0.06] hover:bg-white/[0.14] text-[11px] shrink-0"
                title={`Open ${info.role} sub-session`}
              >
                Open
              </button>
            </div>
          ))}
          {tasks.map((task) => (
            <div
              key={task.id}
              onClick={() => setExpanded(true)}
              className="flex items-center gap-2 text-[12.5px] text-slate-400 hover:text-slate-200 cursor-pointer py-0.5 transition-colors"
            >
              <Terminal className="w-3 h-3 text-amber-400 shrink-0" />
              <span className="text-slate-200 font-medium shrink-0 max-w-[200px] truncate">
                {task.label}
              </span>
              {task.stateDetail && (
                <>
                  <span className="text-slate-500 shrink-0">·</span>
                  <span className="font-mono text-[12px] text-slate-400 truncate flex-1">
                    {task.stateDetail}
                  </span>
                </>
              )}
              <span className="font-mono text-[11.5px] text-slate-500 tabular-nums shrink-0 ml-auto">
                <LiveElapsed since={task.startedAt} precise />
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Expanded full live activity cards */}
      {expanded && (
        <div className="mt-2 pl-3 border-l border-white/[0.12] space-y-2.5">
          {subInfos.map((info) => (
            <div
              key={info.session.id}
              className="rounded-lg border border-white/[0.08] bg-white/[0.03] p-2.5 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-brand-400 shrink-0" />
                  <span className="text-[13px] font-semibold text-white truncate">
                    {info.role}
                  </span>
                  {info.session.title && info.session.title !== info.role && (
                    <span className="text-[12px] text-slate-400 truncate">
                      — {info.session.title}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="font-mono text-[11.5px] text-slate-400 tabular-nums">
                    <LiveElapsed since={info.startedAt} precise />
                  </span>
                  <button
                    type="button"
                    onClick={() => onSelectSession(info.session.id)}
                    style={{ color: 'var(--accent)' }}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.07] hover:bg-white/[0.14] text-[11.5px]"
                  >
                    <GitBranch className="w-3 h-3" />
                    <span>Open</span>
                    <ExternalLink className="w-2.5 h-2.5" />
                  </button>
                </div>
              </div>

              <div className="text-[12px] font-mono text-brand-200/90 bg-black/30 border border-white/[0.06] rounded px-2.5 py-1.5 truncate">
                {info.stateDetail}
              </div>

              {info.recentTools.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] uppercase tracking-wider text-slate-500 font-semibold">
                    Recent tool calls ({info.totalTools})
                  </div>
                  {info.recentTools.map((t) => (
                    <ToolRow key={t.id} tool={t} onSelectSession={onSelectSession} />
                  ))}
                </div>
              )}
            </div>
          ))}

          {tasks.map((task) => (
            <div
              key={task.id}
              className="rounded-lg border border-white/[0.08] bg-white/[0.03] p-2.5 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400 shrink-0" />
                  <span className="text-[13px] font-semibold text-white truncate">
                    {task.label}
                  </span>
                </div>
                <span className="font-mono text-[11.5px] text-slate-400 tabular-nums shrink-0">
                  <LiveElapsed since={task.startedAt} precise />
                </span>
              </div>
              {task.command && (
                <div className="text-[11.5px] font-mono text-slate-400 truncate" title={task.command}>
                  $ {task.command}
                </div>
              )}
              {task.stateDetail && (
                <div className="text-[12px] font-mono text-amber-200/90 bg-black/30 border border-white/[0.06] rounded px-2.5 py-1.5 truncate">
                  {task.stateDetail}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

export function buildTurnSegments(
  msgs: ChatMessage[],
  importedFromClaude?: boolean,
  hideSubagentSpawns = false,
  baseDir?: string
): TurnSegment[] {
  const segments: TurnSegment[] = [];

  // Collect local image paths already embedded inline in assistant Markdown text so fallback
  // attachment cards (e.g. send_user_file or legacy msg.images) don't duplicate them at the bottom.
  const embeddedInlineImgKeys = new Set<string>();
  const recordInlineImages = (text: string | undefined) => {
    if (!text || !text.includes('![')) return;
    for (const p of extractInlineMarkdownImagePaths(text)) {
      embeddedInlineImgKeys.add(normalizeComparableImagePath(p, baseDir));
    }
  };
  for (const msg of msgs) {
    if (msg.blocks && msg.blocks.length > 0) {
      for (const b of msg.blocks) {
        if (b.type === 'text') recordInlineImages(b.text);
      }
    } else {
      recordInlineImages(msg.content);
    }
  }
  const isEmbeddedInline = (im: ChatImageAttachment): boolean => {
    if (!im.path || embeddedInlineImgKeys.size === 0) return false;
    return embeddedInlineImgKeys.has(normalizeComparableImagePath(im.path, baseDir));
  };

  const pushActivity = (item: ActivityItem) => {
    if (hideSubagentSpawns && item.type === 'tool' && isSubagentSpawn(item.tool)) return;
    const last = segments[segments.length - 1];
    if (last && last.kind === 'activity') {
      if (item.type === 'thinking') {
        const prevAct = last.items[last.items.length - 1];
        if (prevAct && prevAct.type === 'thinking') {
          prevAct.text = `${prevAct.text}\n\n${item.text}`;
          return;
        }
      }
      last.items.push(item);
    } else {
      segments.push({ kind: 'activity', items: [item] });
    }
  };

  const pushText = (text: string, isError?: boolean) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    segments.push({ kind: 'text', text: trimmed, isError });
  };

  const pushImages = (imgs: ChatImageAttachment[]) => {
    if (imgs.length === 0) return;
    const last = segments[segments.length - 1];
    if (last && last.kind === 'images') {
      last.images.push(...imgs);
    } else {
      segments.push({ kind: 'images', images: [...imgs] });
    }
  };

  for (const msg of msgs) {
    const toolById = new Map<string, ToolActivity>();
    for (const t of msg.tools || []) toolById.set(t.id, t);

    if (msg.blocks && msg.blocks.length > 0) {
      const seenTools = new Set<string>();
      const seenImgKeys = new Set<string>();
      let lastTextBlockIdx = -1;
      for (let bi = 0; bi < msg.blocks.length; bi++) {
        const blk = msg.blocks[bi];
        if (blk.type === 'text' && blk.text.trim()) lastTextBlockIdx = bi;
      }
      for (let bi = 0; bi < msg.blocks.length; bi++) {
        const b = msg.blocks[bi];
        if (b.type === 'thinking' && b.text.trim()) {
          pushActivity({ type: 'thinking', text: b.text.trim() });
        } else if (b.type === 'tool') {
          const t = toolById.get(b.toolId);
          if (t && !seenTools.has(t.id)) {
            seenTools.add(t.id);
            pushActivity({ type: 'tool', tool: t });
          }
        } else if (b.type === 'text' && b.text.trim()) {
          const looksLikeError = /^(\[?API Error:|Failed to launch |CLI exited with code )/i.test(
            b.text.trim()
          );
          const blockIsError = Boolean(msg.isError && (bi === lastTextBlockIdx || looksLikeError));
          pushText(b.text, blockIsError);
        } else if (b.type === 'image') {
          const k = b.image.path || b.image.dataUrl || '';
          if (k) seenImgKeys.add(k);
          pushImages([b.image]);
        }
      }
      // Include any tools or fallback images not explicitly referenced in blocks
      for (const t of msg.tools || []) {
        if (!seenTools.has(t.id)) pushActivity({ type: 'tool', tool: t });
      }
      const fallbackImgs = deriveFallbackImages(msg).filter((im) => {
        if (isEmbeddedInline(im)) return false;
        const k = im.path || im.dataUrl || '';
        return !k || !seenImgKeys.has(k);
      });
      if (fallbackImgs.length > 0) pushImages(fallbackImgs);
    } else {
      const imgs = deriveFallbackImages(msg).filter((im) => !isEmbeddedInline(im));
      if (msg.thinking?.trim()) {
        pushActivity({ type: 'thinking', text: msg.thinking.trim() });
      }
      if (importedFromClaude) {
        // In Claude JSONL, text precedes tool_use within the same assistant entry
        if (msg.content?.trim()) pushText(msg.content, msg.isError);
        for (const t of msg.tools || []) pushActivity({ type: 'tool', tool: t });
        if (imgs.length > 0) pushImages(imgs);
      } else {
        for (const t of msg.tools || []) pushActivity({ type: 'tool', tool: t });
        if (imgs.length > 0) pushImages(imgs);
        if (msg.content?.trim()) pushText(msg.content, msg.isError);
      }
    }
  }

  return segments;
}

const AssistantTurnBlock = React.memo<{
  msgs: ChatMessage[];
  importedFromClaude?: boolean;
  isRunningTurn: boolean;
  isWaitingForReply?: boolean;
  onSelectSession: (id: string) => void;
  onZoomImage: (src: string, caption?: string, filePath?: string) => void;
  onOpenFilePath?: (filePath: string) => void;
  onOpenDiffFilePath?: (filePath: string) => void;
  baseDir?: string;
  projectRoot?: string;
  /** Subagent sessions spawned by tools in this turn (or nested inside those subagents). */
  subagents?: Session[];
}>(function AssistantTurnBlock({
  msgs,
  importedFromClaude,
  isRunningTurn,
  isWaitingForReply = false,
  onSelectSession,
  onZoomImage,
  onOpenFilePath,
  onOpenDiffFilePath,
  baseDir,
  projectRoot,
  subagents = EMPTY_SESSIONS,
}) {
  const [diffExpanded, setDiffExpanded] = useState(false);

  const showSubagentActivity = Boolean(React.useContext(SubagentCtx)?.showActivity);
  const { segments, endsWithReply, subagentCallRunning } = useMemo(() => {
    const all = buildTurnSegments(msgs, importedFromClaude, false, baseDir);
    const last = all[all.length - 1];
    const spawns = showSubagentActivity
      ? []
      : msgs.flatMap((m) => (m.tools || []).filter(isSubagentSpawn));
    return {
      segments: spawns.length > 0 ? buildTurnSegments(msgs, importedFromClaude, true, baseDir) : all,
      // Judged on the full turn: one that stopped at a hidden subagent call did not end with a reply
      endsWithReply: Boolean(last && ((last.kind === 'text' && !last.isError) || last.kind === 'images')),
      subagentCallRunning: spawns.some((t) => t.status === 'running'),
    };
  }, [msgs, importedFromClaude, showSubagentActivity, baseDir]);

  const mergedTurnDiff = useMemo(() => {
    const byPath = new Map<string, TurnFileDiff>();
    for (const m of msgs) {
      if (!m.turnDiff) continue;
      for (const f of m.turnDiff.files) {
        const prev = byPath.get(f.path);
        if (prev) {
          prev.added += f.added;
          prev.deleted += f.deleted;
        } else {
          byPath.set(f.path, { ...f });
        }
      }
    }
    const files = Array.from(byPath.values());
    if (files.length === 0) return null;
    return {
      files,
      totalAdded: files.reduce((s, f) => s + f.added, 0),
      totalDeleted: files.reduce((s, f) => s + f.deleted, 0),
    };
  }, [msgs]);

  const firstMsg = msgs[0];
  const lastMsg = msgs[msgs.length - 1];
  const turnStartedAt = firstMsg?.startedAt || firstMsg?.timestamp;
  // While the turn runs its duration is live: timed by leaf components from `turnLiveSince`,
  // so the turn itself doesn't re-render on every tick. Otherwise it is fixed (below).
  const turnLiveSince = isRunningTurn && turnStartedAt ? turnStartedAt : null;
  const turnDurationMs = useMemo(() => {
    let explicitSum = 0;
    for (const m of msgs) {
      if (typeof m.durationMs === 'number' && m.durationMs > 0) explicitSum += m.durationMs;
    }
    if (explicitSum > 0) return explicitSum;
    if (turnStartedAt && lastMsg?.completedAt && lastMsg.completedAt > turnStartedAt) {
      return lastMsg.completedAt - turnStartedAt;
    }
    // Fallback from tool timestamps if present
    const toolStarts: number[] = [];
    const toolEnds: number[] = [];
    for (const m of msgs) {
      for (const t of m.tools || []) {
        if (t.startedAt) toolStarts.push(t.startedAt);
        if (t.completedAt) toolEnds.push(t.completedAt);
      }
    }
    if (toolStarts.length > 0 && toolEnds.length > 0) {
      const span = Math.max(...toolEnds) - Math.min(...toolStarts);
      if (span > 0) return span;
    }
    return 0;
  }, [turnStartedAt, msgs, lastMsg?.completedAt]);

  let totalTokens = 0;
  let totalCost = 0;
  let hasCost = false;
  for (const m of msgs) {
    if (m.usage) {
      totalTokens +=
        m.usage.inputTokens +
        m.usage.outputTokens +
        m.usage.cacheReadTokens +
        m.usage.cacheWriteTokens;
    }
    if (m.costUsd !== undefined) {
      totalCost += m.costUsd;
      hasCost = true;
    }
  }

  const turnCompletedAt = resolveTurnCompletedAt(msgs, {
    isRunningTurn,
    isWaitingForReply,
    endsWithReply,
  });
  const completedAtLabel = turnCompletedAt ? formatTurnTimestamp(turnCompletedAt) : '';

  return (
    <div className="my-4 space-y-3">
      {segments.map((seg, idx) => {
        const isLastSegment = idx === segments.length - 1;
        if (seg.kind === 'activity') {
          return (
            <ActivityBatchSummary
              key={`act-${idx}`}
              items={seg.items}
              isActiveRunning={isRunningTurn && isLastSegment}
              turnStartedAt={turnStartedAt}
              turnDurationMs={turnDurationMs}
              turnLiveSince={turnLiveSince}
              onSelectSession={onSelectSession}
              subagents={subagents}
            />
          );
        }
        if (seg.kind === 'images') {
          return (
            <div key={`img-${idx}`} data-image-gallery className="flex flex-col items-start gap-3 py-1">
              {seg.images.map((im, i) => (
                <InlineImageCard key={`${im.path || i}`} img={im} onZoom={onZoomImage} />
              ))}
            </div>
          );
        }
        return (
          <div
            key={`txt-${idx}`}
            ref={findUnit(seg.text)}
            data-image-gallery
            className={seg.isError ? 'text-rose-300 bg-rose-500/10 border border-rose-500/25 rounded-lg p-3' : 'chat-reply'}
          >
            <MarkdownView content={seg.text} onOpenFilePath={onOpenFilePath} onZoomImage={onZoomImage} baseDir={baseDir} projectRoot={projectRoot} />
          </div>
        );
      })}

      {/* Also while the turn waits on a hidden subagent call, so it doesn't look stopped */}
      {isRunningTurn &&
        (segments.length === 0 ||
          (subagentCallRunning && segments[segments.length - 1].kind !== 'activity')) && (
        <div className="flex items-center gap-2 text-[13.5px] text-slate-400 py-1">
          <Loader2 className="w-3.5 h-3.5 animate-spin" style={{ color: 'var(--accent)' }} />
          <span>{subagentCallRunning ? 'Working...' : 'Thinking...'}</span>
          <span className="font-mono text-[12px] text-slate-500 tabular-nums">
            · {turnLiveSince !== null ? (
              <LiveElapsed since={turnLiveSince} precise />
            ) : (
              formatElapsed(turnDurationMs, true)
            )}
          </span>
        </div>
      )}

      {!isRunningTurn &&
        (mergedTurnDiff ||
          turnDurationMs > 0 ||
          totalTokens > 0 ||
          (hasCost && totalCost > 0) ||
          Boolean(completedAtLabel)) && (
          <div className="space-y-1.5 pt-0.5">
            <div className="flex items-center flex-wrap gap-3 text-[12px] text-slate-500 font-mono">
              <span>
                {lastMsg.provider === 'antigravity'
                  ? 'Gemini'
                  : lastMsg.provider === 'codex'
                    ? 'GPT'
                    : lastMsg.provider === 'ollama'
                      ? 'Local Qwen'
                      : lastMsg.provider}{' '}
                · {lastMsg.model}
              </span>
              {totalTokens > 0 && <span>{formatTokens(totalTokens)} tok</span>}
              {hasCost && totalCost > 0 && <span>{formatUsd(totalCost)}</span>}
              {turnDurationMs > 0 && (
                <span className="inline-flex items-center gap-1 text-slate-400 tabular-nums" title="Total turn time">
                  <Clock className="w-3 h-3 text-slate-500" />
                  <span>{formatElapsed(turnDurationMs)}</span>
                </span>
              )}
              {completedAtLabel && turnCompletedAt && (
                <span
                  className="text-slate-400 tabular-nums"
                  title={`Finished ${formatTurnTimestampFull(turnCompletedAt)}`}
                >
                  {completedAtLabel}
                </span>
              )}

              {mergedTurnDiff && (
                <button
                  type="button"
                  onClick={() => setDiffExpanded((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-[11.5px] transition-colors"
                  title="View files modified in this turn"
                >
                  <FileCode2 className="w-3 h-3 text-slate-400" />
                  <span className="text-emerald-300">+{mergedTurnDiff.totalAdded}</span>
                  <span className="text-rose-300">-{mergedTurnDiff.totalDeleted}</span>
                  <span className="text-slate-300 font-sans">
                    · {mergedTurnDiff.files.length} file{mergedTurnDiff.files.length === 1 ? '' : 's'}
                  </span>
                  {diffExpanded ? (
                    <ChevronDown className="w-3 h-3 text-slate-400" />
                  ) : (
                    <ChevronRight className="w-3 h-3 text-slate-400" />
                  )}
                </button>
              )}
            </div>

            {mergedTurnDiff && diffExpanded && (
              <div className="rounded-lg border border-white/[0.08] bg-black/35 p-2 space-y-1 max-w-[540px]">
                {mergedTurnDiff.files.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => (onOpenDiffFilePath || onOpenFilePath)?.(f.path)}
                    className="w-full flex items-center justify-between gap-3 px-2 py-1 rounded hover:bg-white/[0.08] text-left text-[12px] font-mono transition-colors"
                  >
                    <span className="text-brand-200 truncate">{f.path}</span>
                    <span className="flex items-center gap-2 shrink-0 text-[11.5px]">
                      <span className="text-emerald-300">+{f.added}</span>
                      <span className="text-rose-300">-{f.deleted}</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
    </div>
  );
});

function formatFileSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function reportStatusBadge(status: SideSessionReportStatus): { label: string; cls: string } {
  switch (status) {
    case 'finished':
      return { label: 'finished', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/25' };
    case 'waiting':
      return { label: 'waiting on you', cls: 'bg-amber-500/15 text-amber-200 border-amber-400/25' };
    case 'error':
      return { label: 'error', cls: 'bg-rose-500/15 text-rose-300 border-rose-400/25' };
    case 'failed':
      return { label: 'failed', cls: 'bg-rose-500/15 text-rose-300 border-rose-400/25' };
    case 'stopped':
      return { label: 'stopped', cls: 'bg-white/[0.07] text-slate-300 border-white/15' };
    case 'started':
      return { label: 'started', cls: 'bg-brand-500/15 text-brand-300 border-brand-400/25' };
    default:
      return { label: 'note', cls: 'bg-white/[0.07] text-slate-300 border-white/15' };
  }
}

const SyntheticUserMessageCard = React.memo<{
  parsed: ParsedSyntheticUserMessage;
  onSelectSession?: (id: string) => void;
  /** Find in Thread's current match is in this message, so the card shows its body. */
  forceOpen?: boolean;
}>(function SyntheticUserMessageCard({ parsed, onSelectSession, forceOpen = false }) {
  const [userExpanded, setExpanded] = useState(false);
  const expanded = userExpanded || forceOpen;
  const [showRaw, setShowRaw] = useState(false);

  if (parsed.kind === 'peer-message') {
    return (
      <div className="my-2.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex items-center gap-1.5 max-w-full px-2.5 py-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-[12.5px] text-slate-300 hover:text-white transition-colors text-left"
        >
          <ArrowRightLeft className="w-3.5 h-3.5 text-brand-400 shrink-0" />
          <span className="font-medium shrink-0">{parsed.summary}</span>
          {!expanded && parsed.preview && (
            <span className="truncate text-slate-400">· {parsed.preview}</span>
          )}
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          )}
        </button>

        {expanded && (
          <div className="mt-1.5 rounded-xl border border-white/[0.08] bg-black/30 backdrop-blur-sm p-3 space-y-2 text-[12.5px] text-slate-300">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-slate-100 truncate">{parsed.fromName}</span>
              {parsed.fromSessionId && onSelectSession && (
                <button
                  type="button"
                  onClick={() => onSelectSession(parsed.fromSessionId!)}
                  style={{ color: 'var(--accent)' }}
                  className="text-[11.5px] hover:underline shrink-0"
                >
                  Open session
                </button>
              )}
            </div>
            <div className="rounded-lg bg-white/[0.03] border border-white/[0.06] px-2.5 py-2 text-[12.5px] leading-relaxed text-slate-200 whitespace-pre-wrap break-words max-h-72 overflow-y-auto">
              {parsed.body}
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setShowRaw((v) => !v)}
                className="text-[11px] text-slate-500 hover:text-slate-300 transition-colors"
              >
                {showRaw ? 'Hide raw prompt' : 'Show raw prompt'}
              </button>
            </div>
            {showRaw && (
              <pre className="rounded-lg bg-black/40 border border-white/[0.06] p-2.5 text-[11px] text-slate-400 whitespace-pre-wrap break-words max-h-64 overflow-y-auto font-mono">
                {parsed.rawContent}
              </pre>
            )}
          </div>
        )}
      </div>
    );
  }

  const icon = parsed.anyWaiting ? (
    <Clock className="w-3.5 h-3.5 text-amber-300 shrink-0" />
  ) : parsed.hasError ? (
    <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
  ) : (
    <CornerDownRight className="w-3.5 h-3.5 text-brand-400 shrink-0" />
  );

  return (
    <div className="my-2.5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-1.5 max-w-full px-2.5 py-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-[12.5px] text-slate-300 hover:text-white transition-colors text-left"
      >
        {icon}
        <span className="truncate">{parsed.summary}</span>
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
        )}
      </button>

      {expanded && (
        <div className="mt-1.5 rounded-xl border border-white/[0.08] bg-black/30 backdrop-blur-sm p-3 space-y-2.5 text-[12.5px] text-slate-300">
          {parsed.items.map((item, idx) => {
            const badge = reportStatusBadge(item.status);
            return (
              <div
                key={`${item.sessionId || item.title}-${idx}`}
                className="space-y-1.5 pb-2.5 last:pb-0 border-b last:border-b-0 border-white/[0.06]"
              >
                <div className="flex items-center flex-wrap gap-2">
                  <span
                    className={`inline-flex items-center px-1.5 py-0.5 rounded-md border text-[10.5px] font-medium ${badge.cls}`}
                  >
                    {badge.label}
                  </span>
                  <span className="font-medium text-slate-100">{item.title}</span>
                  {item.branch && (
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.05] text-[11px] font-mono text-slate-400">
                      <GitBranch className="w-3 h-3 shrink-0" />
                      <span>{item.branch}</span>
                    </span>
                  )}
                  {item.sessionId && onSelectSession && (
                    <button
                      type="button"
                      onClick={() => onSelectSession(item.sessionId!)}
                      style={{ color: 'var(--accent)' }}
                      className="ml-auto text-[11.5px] hover:underline shrink-0"
                    >
                      Open session
                    </button>
                  )}
                </div>
                {item.excerpt && (
                  <div className="rounded-lg bg-white/[0.03] border border-white/[0.06] px-2.5 py-2 text-[12px] leading-relaxed text-slate-200 whitespace-pre-wrap break-words max-h-64 overflow-y-auto">
                    {item.excerpt}
                  </div>
                )}
                {item.truncatedNote && (
                  <div className="text-[11px] text-slate-500">{item.truncatedNote}</div>
                )}
              </div>
            );
          })}

          {parsed.linkedStatus && (
            <div className="text-[11.5px] text-slate-400 pt-0.5">
              <span className="text-slate-500">Linked: </span>
              <span className="font-mono text-[11px]">{parsed.linkedStatus}</span>
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setShowRaw((v) => !v)}
              className="text-[11px] text-slate-500 hover:text-slate-300 transition-colors"
            >
              {showRaw ? 'Hide raw prompt' : 'Show raw prompt'}
            </button>
          </div>
          {showRaw && (
            <pre className="rounded-lg bg-black/40 border border-white/[0.06] p-2.5 text-[11px] text-slate-400 whitespace-pre-wrap break-words max-h-64 overflow-y-auto font-mono">
              {parsed.rawContent}
            </pre>
          )}
        </div>
      )}
    </div>
  );
});

const MessageBlock = React.memo<{
  msg: ChatMessage;
  onZoomImage: (src: string, caption?: string, filePath?: string) => void;
  onSelectSession?: (id: string) => void;
  onOpenFilePath?: (filePath: string) => void;
}>(function MessageBlock({ msg, onZoomImage, onSelectSession, onOpenFilePath }) {
  const holdsFindTarget = React.useContext(FindTargetContext)?.messageId === msg.id;
  if (msg.role === 'user') {
    const dotMessage = parseDotMessage(msg);
    const synthetic = dotMessage ? null : parseSyntheticUserMessage(msg);
    if (synthetic && !msg.images?.length && !msg.attachments?.length) {
      return (
        <div ref={findUnit(msg.content)}>
          <SyntheticUserMessageCard parsed={synthetic} onSelectSession={onSelectSession} forceOpen={holdsFindTarget} />
        </div>
      );
    }
    const nonImageFiles = (msg.attachments || []).filter((a) => !a.isImage);
    return (
      <div className="flex flex-col items-end gap-2 my-4">
        {msg.images && msg.images.length > 0 && (
          <div data-image-gallery className="flex flex-wrap justify-end gap-2 max-w-[85%]">
            {msg.images.map((im, idx) => (
              <InlineImageCard key={`${im.path || idx}`} img={im} onZoom={onZoomImage} />
            ))}
          </div>
        )}
        {nonImageFiles.length > 0 && (
          <div className="flex flex-wrap justify-end gap-1.5 max-w-[85%]">
            {nonImageFiles.map((file) => (
              <button
                key={file.path}
                type="button"
                onClick={() => {
                  if (requestExecutableLaunch(file.path)) {
                    // Local .exe: the Yes/No launch dialog opened; nothing else to do.
                  } else if (onOpenFilePath && /\.exe$/i.test(file.path)) {
                    onOpenFilePath(file.path);
                  } else {
                    void window.commandDeck.openPathInExplorer(file.path);
                  }
                }}
                title={file.path}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/[0.07] hover:bg-white/[0.13] border border-white/[0.1] text-[11.5px] text-slate-200 transition-colors"
              >
                <FileText className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <span className="max-w-[220px] truncate">{file.name}</span>
                {file.size ? (
                  <span className="text-[10.5px] text-slate-400 font-mono">{formatFileSize(file.size)}</span>
                ) : null}
              </button>
            ))}
          </div>
        )}
        {msg.autoResume && (
          <span className="inline-flex items-center gap-1 -mb-1 px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/25 text-[10.5px] text-amber-200">
            <Clock className="w-3 h-3" />
            <span>auto-resume</span>
          </span>
        )}
        {(dotMessage || msg.content) && (
          <div ref={findUnit(msg.content)} className="max-w-[82%] rounded-xl px-4 py-2.5 bg-white/[0.09] border border-white/[0.1] text-[15px] leading-relaxed text-white whitespace-pre-wrap shadow-sm">
            {dotMessage ? (
              <>
                {dotMessage.body}
                <span className={`block text-[12px] text-slate-400 ${dotMessage.body ? 'mt-1.5' : ''}`}>
                  {dotMessage.displaySuffix}
                </span>
              </>
            ) : (
              msg.content
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={findUnit(msg.content)}
      className={`my-3 rounded-lg px-3.5 py-2.5 text-[13.5px] border whitespace-pre-wrap ${
        msg.isError
          ? 'bg-rose-500/10 border-rose-500/30 text-rose-200'
          : 'bg-white/[0.04] border-white/10 text-slate-300'
      }`}
    >
      {msg.content}
    </div>
  );
});

/**
 * The message list. Memoised so typing in the composer (and other ChatCanvas-only state) doesn't
 * re-render the transcript; unchanged turns keep their `msgs` / `subagents` arrays so React.memo
 * skips them when only the streaming turn changes.
 */
/** Newest chat entries (user messages + assistant turns) rendered at first: about 25 exchanges. */
const TRANSCRIPT_INITIAL_ENTRIES = 50;
/** Older entries added per "Show earlier" step so scrolling back doesn't stall on a massive commit. */
const TRANSCRIPT_LOAD_STEP = 24;
const TURN_IMAGE_HINT_RE = /(?:!\[|\.(?:png|jpe?g|webp|gif|bmp)\b)/i;

function estimateTurnHeight(entry: ReturnType<typeof groupMessages>['groups'][number]): number {
  if (entry.kind === 'single') {
    if (entry.msg.images && entry.msg.images.length > 0) return 380;
    const len = entry.msg.content?.length ?? 0;
    return len > 600 ? 240 : 120;
  }
  let textLen = 0;
  let hasImages = false;
  let toolCount = 0;
  for (const m of entry.msgs) {
    if (m.images && m.images.length > 0) hasImages = true;
    const c = m.content || '';
    textLen += c.length;
    if (!hasImages && TURN_IMAGE_HINT_RE.test(c)) hasImages = true;
    if (m.tools) toolCount += m.tools.length;
  }
  if (hasImages) return 460;
  if (textLen > 1200) return 340;
  if (toolCount > 0 || textLen > 400) return 220;
  return 150;
}

/** The nearest ancestor that scrolls vertically (the chat column). */
function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null;
  while (node) {
    const oy = getComputedStyle(node).overflowY;
    if (oy === 'auto' || oy === 'scroll') return node;
    node = node.parentElement;
  }
  return null;
}

const ChatTranscript = React.memo<{
  messages: ChatMessage[];
  importedFromClaude?: boolean;
  isRunning: boolean;
  sessionStatus?: Session['status'];
  baseDir?: string;
  projectRoot?: string;
  subagentChildren: Session[];
  subagentCtx: SubagentCtxValue;
  onSelectSession: (id: string) => void;
  onZoomImage: (src: string, caption?: string, filePath?: string) => void;
  onOpenFilePath?: (filePath: string) => void;
  onOpenDiffFilePath?: (filePath: string) => void;
  activeMatchMessageId?: string | null;
  matchingMessageIds?: ReadonlySet<string>;
  scrollToMessageRequest?: { messageId: string; nonce: number } | null;
  /** Find in Thread's query while its bar is open, and where the current match is. */
  findQuery?: string;
  findTarget?: FindTarget | null;
}>(function ChatTranscript({
  messages,
  importedFromClaude,
  isRunning,
  sessionStatus = 'idle',
  baseDir,
  projectRoot,
  subagentChildren,
  subagentCtx,
  onSelectSession,
  onZoomImage,
  onOpenFilePath,
  onOpenDiffFilePath,
  activeMatchMessageId,
  matchingMessageIds,
  scrollToMessageRequest,
  findQuery = '',
  findTarget = null,
}) {
  const turnsCacheRef = useRef<Map<string, ChatMessage[]> | undefined>(undefined);
  const grouped = useMemo(() => {
    const res = groupMessages(messages, turnsCacheRef.current);
    turnsCacheRef.current = res.turns;
    return res.groups;
  }, [messages]);

  const subagentIndex = useMemo(() => buildSubagentIndex(subagentChildren), [subagentChildren]);
  const subagentsCacheRef = useRef<Map<string, Session[]>>(new Map());
  const subagentsByTurn = useMemo(() => {
    const prev = subagentsCacheRef.current;
    const next = new Map<string, Session[]>();
    if (subagentChildren.length > 0) {
      for (const g of grouped) {
        if (g.kind !== 'assistant-turn') continue;
        const key = g.msgs[0].id;
        next.set(key, reuseArray(prev.get(key), subagentsForMessages(g.msgs, subagentChildren, subagentIndex)));
      }
    }
    subagentsCacheRef.current = next;
    return next;
  }, [grouped, subagentChildren, subagentIndex]);

  // Long chats render only the newest entries; older ones (and their markdown parse) wait behind
  // "Show earlier messages", which also loads itself when scrolled to.
  const [shown, setShown] = useState(TRANSCRIPT_INITIAL_ENTRIES);
  const hiddenCount = Math.max(0, grouped.length - shown);
  const topRef = useRef<HTMLDivElement | null>(null);
  const turnElsByMsgIdRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const anchorRef = useRef<{ height: number; top: number } | null>(null);
  const lastMetricsRef = useRef<{ firstKey: string | null; lastKey: string | null; count: number; height: number; top: number } | null>(null);
  const showEarlier = useCallback(() => {
    const scroller = findScrollParent(topRef.current);
    if (scroller) anchorRef.current = { height: scroller.scrollHeight, top: scroller.scrollTop };
    setShown((n) => n + TRANSCRIPT_LOAD_STEP);
  }, []);
  const hasHidden = hiddenCount > 0;
  const visibleGroups = hasHidden ? grouped.slice(hiddenCount) : grouped;
  const firstVisible = visibleGroups[0];
  const lastVisible = visibleGroups[visibleGroups.length - 1];
  const firstVisibleKey = firstVisible
    ? firstVisible.kind === 'single'
      ? firstVisible.msg.id
      : firstVisible.msgs[0].id
    : null;
  const lastVisibleKey = lastVisible
    ? lastVisible.kind === 'single'
      ? lastVisible.msg.id
      : lastVisible.msgs[0].id
    : null;
  // Keep what the user was looking at in place once older entries are added above it (both
  // "Show earlier" and Phase-2 progressive hydration when the user has already scrolled up).
  useLayoutEffect(() => {
    const scroller = findScrollParent(topRef.current);
    const anchor = anchorRef.current;
    if (anchor) {
      anchorRef.current = null;
      if (scroller) scroller.scrollTop = anchor.top + (scroller.scrollHeight - anchor.height);
    } else if (scroller && lastMetricsRef.current) {
      const prev = lastMetricsRef.current;
      const prepended =
        prev.lastKey !== null &&
        prev.lastKey === lastVisibleKey &&
        prev.firstKey !== firstVisibleKey &&
        visibleGroups.length > prev.count;
      const wasAwayFromBottom = prev.height - prev.top - scroller.clientHeight > 80;
      if (prepended && wasAwayFromBottom) {
        scroller.scrollTop = prev.top + (scroller.scrollHeight - prev.height);
      }
    }
    if (scroller) {
      lastMetricsRef.current = {
        firstKey: firstVisibleKey,
        lastKey: lastVisibleKey,
        count: visibleGroups.length,
        height: scroller.scrollHeight,
        top: scroller.scrollTop,
      };
    }
  }, [shown, firstVisibleKey, lastVisibleKey, visibleGroups.length]);
  useEffect(() => {
    const scroller = findScrollParent(topRef.current);
    if (!scroller) return;
    const onScrollTrack = () => {
      if (lastMetricsRef.current) {
        lastMetricsRef.current.height = scroller.scrollHeight;
        lastMetricsRef.current.top = scroller.scrollTop;
      }
    };
    scroller.addEventListener('scroll', onScrollTrack, { passive: true });
    return () => scroller.removeEventListener('scroll', onScrollTrack);
  }, []);
  useEffect(() => {
    const el = topRef.current;
    if (!hasHidden || !el || typeof IntersectionObserver === 'undefined') return;
    const scroller = findScrollParent(el);
    // The chat opens scrolled to the bottom; until the scroller has actually scrolled, the sentinel at
    // the top is only "visible" because that scroll hasn't happened yet, so don't load on that.
    let scrolled = false;
    const onScroll = () => {
      scrolled = true;
    };
    scroller?.addEventListener('scroll', onScroll, { passive: true });
    const io = new IntersectionObserver(
      (entries) => {
        if (scrolled && entries.some((e) => e.isIntersecting)) showEarlier();
      },
      { root: scroller, rootMargin: '600px 0px 0px 0px' }
    );
    io.observe(el);
    return () => {
      io.disconnect();
      scroller?.removeEventListener('scroll', onScroll);
    };
  }, [hasHidden, showEarlier, shown]);

  // Highlight the matched words, again whenever the transcript's text changes under them.
  const findRootRef = useRef<HTMLDivElement | null>(null);
  const activeFindRangeRef = useRef<Range | null>(null);
  const [findPaneKey] = useState(() => ({}));
  useLayoutEffect(() => {
    const root = findRootRef.current;
    if (!root || !findQuery) return;
    let frame: number | null = null;
    const paint = () => {
      frame = null;
      const activeRoot = findTarget ? turnElsByMsgIdRef.current.get(findTarget.messageId) ?? null : null;
      const ranges = collectFindRanges(root, findQuery, activeRoot, findTarget);
      activeFindRangeRef.current = ranges.active;
      paintFindRanges(findPaneKey, ranges);
    };
    paint();
    const observer = new MutationObserver(() => {
      if (frame === null) frame = requestAnimationFrame(paint);
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      activeFindRangeRef.current = null;
      paintFindRanges(findPaneKey, null);
    };
  }, [findQuery, findTarget, findPaneKey]);

  // Expand hidden earlier entries if Find in Thread jumps to an older message, then scroll it into view.
  useEffect(() => {
    if (!scrollToMessageRequest) return;
    const targetId = scrollToMessageRequest.messageId;
    const groupIdx = grouped.findIndex((entry) =>
      entry.kind === 'single' ? entry.msg.id === targetId : entry.msgs.some((m) => m.id === targetId)
    );
    if (groupIdx === -1) return;
    const neededShown = grouped.length - groupIdx + 4;
    if (neededShown > shown) {
      setShown(neededShown);
      return;
    }
    const raf = requestAnimationFrame(() => {
      const node = turnElsByMsgIdRef.current.get(targetId);
      const range = activeFindRangeRef.current;
      const scroller = findScrollParent(node ?? null);
      if (range && scroller && node?.contains(range.startContainer)) revealFindRange(range, scroller);
      else node?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(raf);
  }, [scrollToMessageRequest?.nonce, scrollToMessageRequest?.messageId, grouped, shown]);

  return (
    <SubagentCtx.Provider value={subagentCtx}>
    <FindTargetContext.Provider value={findTarget}>
    <div ref={findRootRef} className="contents">
      {hasHidden && (
        <div ref={topRef} className="flex justify-center py-2">
          <button
            type="button"
            onClick={showEarlier}
            className="px-3 py-1 rounded-full bg-white/[0.07] hover:bg-white/[0.13] border border-white/[0.1] text-[12px] text-slate-300 transition-colors"
          >
            Show earlier messages ({hiddenCount})
          </button>
        </div>
      )}
      {visibleGroups.map((entry, vIdx) => {
        const isLastEntry = vIdx === visibleGroups.length - 1;
        const nextEntry = visibleGroups[vIdx + 1];
        const followedByAutoResume =
          nextEntry?.kind === 'single' &&
          nextEntry.msg.role === 'user' &&
          Boolean(nextEntry.msg.autoResume);
        const isWaitingForReply = entry.kind === 'assistant-turn'
          ? entry.isLast
            ? sessionStatus === 'idle'
            : !followedByAutoResume
          : false;
        const inner =
          entry.kind === 'single' ? (
            <ErrorBoundary label="chat message">
              <MessageBlock
                msg={entry.msg}
                onZoomImage={onZoomImage}
                onSelectSession={onSelectSession}
                onOpenFilePath={onOpenFilePath}
              />
            </ErrorBoundary>
          ) : (
            <ErrorBoundary label="assistant turn">
              <AssistantTurnBlock
                msgs={entry.msgs}
                importedFromClaude={importedFromClaude}
                isRunningTurn={isRunning && entry.isLast}
                isWaitingForReply={isWaitingForReply}
                onSelectSession={onSelectSession}
                onZoomImage={onZoomImage}
                onOpenFilePath={onOpenFilePath}
                onOpenDiffFilePath={onOpenDiffFilePath}
                baseDir={baseDir}
                projectRoot={projectRoot}
                subagents={subagentsByTurn.get(entry.msgs[0].id) || EMPTY_SESSIONS}
              />
            </ErrorBoundary>
          );
        const key = entry.kind === 'single' ? entry.msg.id : entry.msgs[0].id;
        const entryMsgIds = entry.kind === 'single' ? [entry.msg.id] : entry.msgs.map((m) => m.id);
        const isActiveMatch = Boolean(activeMatchMessageId && entryMsgIds.includes(activeMatchMessageId));
        const hasMatch = Boolean(
          !isActiveMatch && matchingMessageIds && entryMsgIds.some((id) => matchingMessageIds.has(id))
        );
        // Always the same wrapper element: the newest entry used to be a Fragment and switched to a
        // div once another entry followed it, which remounted it (tool rows collapsed, markdown re-parsed,
        // images blinked). Only the class changes now; the newest entry skips content-visibility.
        const estH = isLastEntry ? undefined : estimateTurnHeight(entry);
        const matchCls = isActiveMatch
          ? 'ring-1 ring-brand-400/60 bg-brand-500/[0.07] rounded-xl px-2 -mx-2 transition-colors'
          : hasMatch
            ? 'ring-1 ring-white/[0.12] rounded-xl px-2 -mx-2 transition-colors'
            : '';
        const wrapperCls = [isLastEntry ? '' : 'chat-turn-item', matchCls].filter(Boolean).join(' ') || undefined;
        return (
          <div
            key={key}
            ref={(el) => {
              const map = turnElsByMsgIdRef.current;
              for (const mid of entryMsgIds) {
                if (el) map.set(mid, el);
                else if (map.get(mid)) map.delete(mid);
              }
            }}
            className={wrapperCls}
            style={estH !== undefined ? ({ '--turn-est-h': `${estH}px` } as React.CSSProperties) : undefined}
          >
            {inner}
          </div>
        );
      })}
    </div>
    </FindTargetContext.Provider>
    </SubagentCtx.Provider>
  );
});

function mayHaveMentionTrigger(text: string): boolean {
  return text.startsWith('/') || text.includes('@') || text.includes('$');
}

function countNewlines(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

interface ChatComposerHandle {
  ingestFiles: (files: FileList | File[]) => Promise<void>;
}

interface ChatComposerProps {
  composerRef: React.MutableRefObject<ChatComposerHandle | null>;
  sessionId?: string;
  sessionStatus?: Session['status'];
  sessionProvider?: ProviderId;
  sessionModel?: string;
  sessionEffort?: EffortLevel;
  sessionUltracode?: boolean;
  sessionPermissionMode?: PermissionMode;
  sessionClaudeAccountId?: string;
  /** The chat has started, so its Claude account is fixed. */
  claudeAccountLocked: boolean;
  claudeAccounts?: AppSettings['claudeAccounts'];
  defaultClaudeAccountId?: string;
  sessionCodexEffort?: string;
  sessionCodexServiceTier?: string;
  sessionCodexFullAccess?: boolean;
  projectPath?: string;
  selectedDraftProjectId: string | null;
  voiceSettings?: AppSettings['voiceDictation'];
  lastUsedCodexEffort?: string;
  lastCodexEffortLevel?: string;
  lastUsedCodexServiceTier?: string;
  statusMap: Map<ProviderId, ProviderStatus>;
  ollamaModels: string[];
  contextSkills: { name: string; detail?: string }[];
  defaultDraftConfig: Props['defaultDraftConfig'];
  claudeOnly?: boolean;
  isSplitPane: boolean;
  isFocusedPane: boolean;
  externalAttachments?: ChatFileAttachment[];
  onConsumeExternalAttachments?: () => void;
  externalPromptInsert?: { text: string; nonce: number; replace?: boolean } | null;
  onPromptChange?: (text: string) => void;
  availableFallbacks: { provider: ProviderId; label: string }[];
  onSendMessage: Props['onSendMessage'];
  onQueueMessage?: Props['onQueueMessage'];
  onStartNewFromDraft: Props['onStartNewFromDraft'];
  onStopSession: Props['onStopSession'];
  onUpdateConfig: Props['onUpdateConfig'];
  onRememberDefaults: Props['onRememberDefaults'];
  onQuickHandoff?: Props['onQuickHandoff'];
  onOpenHandoffModal?: Props['onOpenHandoffModal'];
  onCompactSession?: Props['onCompactSession'];
  onClearSession?: Props['onClearSession'];
  onToggleSplit?: Props['onToggleSplit'];
  onToggleBrowser?: Props['onToggleBrowser'];
  onRelaunchApp?: Props['onRelaunchApp'];
  onAnnotateImage?: Props['onAnnotateImage'];
  onOpenLightbox: (src: string, caption?: string, filePath?: string) => void;
  onSendingError: (err: string | null) => void;
  onBeforeSubmitScroll: () => void;
}

/**
 * Isolated memoised composer leaf. Typing re-renders only this small card (never the chat transcript
 * or ChatCanvasInner), and streaming session.messages updates never re-render the composer because it
 * only receives primitive session metadata.
 */
const ChatComposer = React.memo<ChatComposerProps>(function ChatComposer({
  composerRef,
  sessionId,
  sessionStatus,
  sessionProvider,
  sessionModel,
  sessionEffort,
  sessionUltracode,
  sessionPermissionMode,
  sessionClaudeAccountId,
  claudeAccountLocked,
  claudeAccounts,
  defaultClaudeAccountId,
  sessionCodexEffort,
  sessionCodexServiceTier,
  sessionCodexFullAccess,
  projectPath,
  selectedDraftProjectId,
  voiceSettings,
  lastUsedCodexEffort,
  lastCodexEffortLevel,
  lastUsedCodexServiceTier,
  statusMap,
  ollamaModels,
  contextSkills,
  defaultDraftConfig,
  claudeOnly,
  isSplitPane,
  isFocusedPane,
  externalAttachments,
  onConsumeExternalAttachments,
  externalPromptInsert,
  onPromptChange,
  availableFallbacks,
  onSendMessage,
  onQueueMessage,
  onStartNewFromDraft,
  onStopSession,
  onUpdateConfig,
  onRememberDefaults,
  onQuickHandoff,
  onOpenHandoffModal,
  onCompactSession,
  onClearSession,
  onToggleSplit,
  onToggleBrowser,
  onRelaunchApp,
  onAnnotateImage,
  onOpenLightbox,
  onSendingError,
  onBeforeSubmitScroll,
}) {
  const hasSession = Boolean(sessionId);
  const [prompt, setPrompt] = useState('');
  const dictationOwner = React.useId();
  const voice = useMemo(() => resolveVoiceSettings(voiceSettings), [voiceSettings]);
  /** Prompt box is showing live dictation (read-only until the final text is in). */
  const dictating = useDictationActive(dictationOwner);
  /** The prompt and selection when dictation started; live text replaces the selection. */
  const dictationAnchorRef = useRef<{ original: string; selStart: number; selEnd: number } | null>(null);
  /** Send once the final text is in (auto-send setting, or Enter / Send pressed mid-dictation). */
  const sendAfterDictationRef = useRef(false);
  const [dictationSendTick, setDictationSendTick] = useState(0);
  /** Session the dictation was started in; auto-send only if it's still the one on screen. */
  const dictationSessionRef = useRef<string | undefined>(undefined);
  const [cursorPos, setCursorPos] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null);
  const [projectFiles, setProjectFiles] = useState<string[]>([]);
  const [projectCommands, setProjectCommands] = useState<ProjectCommandItem[]>([]);
  const [projectSkills, setProjectSkills] = useState<ProjectSkillItem[]>([]);
  const [pendingAttachments, setPendingAttachments] = useState<ChatFileAttachment[]>([]);
  const [draftProvider, setDraftProvider] = useState<ProviderId>(defaultDraftConfig.provider);
  const [draftModel, setDraftModel] = useState<string>(defaultDraftConfig.model);
  const [draftEffort, setDraftEffort] = useState<EffortLevel>(defaultDraftConfig.effort);
  // Ultracode is picked per chat, so a new chat always starts with it off.
  const [draftUltracode, setDraftUltracode] = useState(false);
  const [draftMode, setDraftMode] = useState<PermissionMode>(defaultDraftConfig.permissionMode);
  const [openMenu, setOpenMenu] = useState<'model' | 'mode' | 'account' | null>(null);
  /** Account picked for the next new chat only (null: the default for new chats). */
  const [draftClaudeAccount, setDraftClaudeAccount] = useState<string | null>(null);
  // Full access (GPT chats): the one-line confirm shown in the picker, and the chats that already confirmed it.
  const [fullAccessAsk, setFullAccessAsk] = useState(false);
  const fullAccessConfirmedRef = useRef<Set<string>>(new Set());
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaWrapRef = useRef<HTMLDivElement | null>(null);
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const minTextareaHeightRef = useRef<number>(0);
  const lastTextareaHeightRef = useRef<number>(0);
  const lastTextareaOverflowRef = useRef<boolean>(false);
  const lastPromptLenRef = useRef<number>(0);
  const lastNewlinesRef = useRef<number>(0);

  // Load workspace files, slash commands, and skills for @ / $ popovers.
  // Deferred briefly so autocomplete discovery never races ahead of cold session:load on first open.
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      if (!active) return;
      if (projectPath) {
        window.commandDeck
          .listProjectFiles(projectPath)
          .then((files) => {
            if (active) setProjectFiles(files);
          })
          .catch(() => {
            if (active) setProjectFiles([]);
          });
      } else {
        setProjectFiles([]);
      }

      window.commandDeck
        .listProjectCommands(projectPath)
        .then((cmds) => {
          if (active) setProjectCommands(cmds);
        })
        .catch(() => {
          if (active) setProjectCommands([]);
        });

      window.commandDeck
        .listProjectSkills(projectPath)
        .then((sk) => {
          if (active) setProjectSkills(sk);
        })
        .catch(() => {
          if (active) setProjectSkills([]);
        });
    }, 120);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [projectPath]);

  // GPT sessions: the skills Codex loads for this session's folder are its `/` commands.
  const [codexSkills, setCodexSkills] = useState<ProjectCommandItem[]>([]);
  const codexSkillsSessionId = sessionProvider === 'codex' ? (sessionId ?? null) : null;
  useEffect(() => {
    setCodexSkills([]);
    if (!codexSkillsSessionId) return;
    let active = true;
    window.commandDeck
      .listCodexSkills(codexSkillsSessionId)
      .then((list) => {
        if (!active) return;
        const own = list.filter((s) => s.enabled).sort((a, b) => Number(a.scope === 'system') - Number(b.scope === 'system'));
        setCodexSkills(
          own.map((s) => ({ name: s.name, description: s.description || 'Skill', source: s.scope === 'repo' ? 'project' : 'user' }))
        );
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [codexSkillsSessionId]);

  const allCommands = useMemo(() => {
    const map = new Map<string, ProjectCommandItem>();
    for (const c of BUILTIN_SLASH_COMMANDS) map.set(c.name.toLowerCase(), c);
    for (const c of [...codexSkills, ...projectCommands]) {
      if (!map.has(c.name.toLowerCase())) map.set(c.name.toLowerCase(), c);
    }
    return Array.from(map.values());
  }, [projectCommands, codexSkills]);

  const allSkills = useMemo(() => {
    const map = new Map<string, ProjectSkillItem>();
    for (const s of projectSkills) map.set(s.name.toLowerCase(), s);
    for (const s of contextSkills) {
      if (!map.has(s.name.toLowerCase())) {
        map.set(s.name.toLowerCase(), {
          name: s.name,
          description: s.detail || 'Loaded session skill',
          source: 'context',
        });
      }
    }
    return Array.from(map.values());
  }, [projectSkills, contextSkills]);

  const activeTrigger = useMemo(() => {
    if (!mayHaveMentionTrigger(prompt)) return null;
    const before = prompt.slice(0, cursorPos);
    const m = /(?:^|\s)([@$/])([^\s]*)$/.exec(before);
    if (!m) return null;
    const char = m[1] as '@' | '$' | '/';
    const query = m[2] || '';
    const tokenStart = before.length - query.length - 1;
    // Slash commands only trigger at the very beginning of the input
    if (char === '/' && tokenStart !== 0) return null;
    if (mentionDismissedAt === tokenStart) return null;
    return { char, query, start: tokenStart, end: cursorPos };
  }, [prompt, cursorPos, mentionDismissedAt]);

  type MentionSuggestion =
    | { kind: '@'; value: string; label: string; detail: string }
    | { kind: '$'; value: string; label: string; detail: string; source: string }
    | { kind: '/'; value: string; label: string; detail: string; source: string; content?: string };

  const mentionSuggestions = useMemo<MentionSuggestion[]>(() => {
    if (!activeTrigger) return [];
    const q = activeTrigger.query.toLowerCase();
    if (activeTrigger.char === '@') {
      const scored: { file: string; score: number }[] = [];
      for (const file of projectFiles) {
        const lower = file.toLowerCase();
        const base = lower.split('/').pop() || lower;
        if (!q) {
          scored.push({ file, score: 1 });
        } else if (base.startsWith(q)) {
          scored.push({ file, score: 100 - base.length });
        } else if (base.includes(q)) {
          scored.push({ file, score: 60 - base.length * 0.2 });
        } else if (lower.includes(q)) {
          scored.push({ file, score: 30 - lower.length * 0.1 });
        }
      }
      scored.sort((a, b) => b.score - a.score);
      return scored.slice(0, 14).map(({ file }) => {
        const parts = file.split('/');
        const base = parts.pop() || file;
        return {
          kind: '@',
          value: file,
          label: base,
          detail: parts.join('/') || '.',
        };
      });
    }
    if (activeTrigger.char === '$') {
      return allSkills
        .filter((s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
        .slice(0, 14)
        .map((s) => ({
          kind: '$',
          value: s.name,
          label: `$${s.name}`,
          detail: s.description,
          source: s.source,
        }));
    }
    return allCommands
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q))
      .slice(0, 14)
      .map((c) => ({
        kind: '/',
        value: c.name,
        label: `/${c.name}`,
        detail: c.description,
        source: c.source,
        content: c.content,
      }));
  }, [activeTrigger, projectFiles, allSkills, allCommands]);

  useEffect(() => {
    setMentionIndex(0);
  }, [activeTrigger?.char, activeTrigger?.query]);

  const applyMentionSuggestion = (item: MentionSuggestion) => {
    if (!activeTrigger) return;
    const prefix = prompt.slice(0, activeTrigger.start);
    const suffix = prompt.slice(activeTrigger.end);
    const insertText = `${item.kind}${item.value} `;
    const nextPrompt = `${prefix}${insertText}${suffix}`;
    const nextCursor = prefix.length + insertText.length;
    setPrompt(nextPrompt);
    setCursorPos(nextCursor);
    setMentionDismissedAt(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  // Keep draft composer synced to persisted last-used model/provider/effort/mode whenever on New Session screen
  useEffect(() => {
    if (hasSession) return;
    setDraftProvider(defaultDraftConfig.provider);
    setDraftModel(defaultDraftConfig.model);
    setDraftEffort(defaultDraftConfig.effort);
    setDraftMode(defaultDraftConfig.permissionMode);
  }, [
    hasSession,
    defaultDraftConfig.provider,
    defaultDraftConfig.model,
    defaultDraftConfig.effort,
    defaultDraftConfig.permissionMode,
  ]);

  // Close composer popovers on outside click or Escape
  useEffect(() => {
    if (!openMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (menuContainerRef.current && !menuContainerRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu(null);
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openMenu]);

  // Measure and sync composer textarea height/overflow so empty and single-line share identical
  // natural `rows={1}` geometry (no stray scrollbar or 1st/last-char jump), while multiline
  // expands smoothly up to COMPOSER_TEXTAREA_MAX_HEIGHT and only then enables scrolling.
  const applyTextareaSizing = useCallback((el: HTMLTextAreaElement, forceRemeasure: boolean) => {
    if (minTextareaHeightRef.current <= 0) {
      el.style.overflowY = 'hidden';
      el.style.height = 'auto';
      const measuredBase = el.offsetHeight;
      if (measuredBase > 0) {
        minTextareaHeightRef.current = measuredBase;
        lastTextareaHeightRef.current = measuredBase;
        lastTextareaOverflowRef.current = false;
      }
    }
    const baseH = minTextareaHeightRef.current || 30;

    if (!el.value) {
      if (lastTextareaHeightRef.current !== baseH || el.style.height !== 'auto') {
        el.style.height = 'auto';
        lastTextareaHeightRef.current = baseH;
      }
      if (lastTextareaOverflowRef.current || el.style.overflowY !== 'hidden') {
        el.style.overflowY = 'hidden';
        lastTextareaOverflowRef.current = false;
      }
      return;
    }

    const prevScrollTop = forceRemeasure ? el.scrollTop : 0;
    if (forceRemeasure) {
      el.style.overflowY = 'hidden';
      el.style.height = 'auto';
      const measuredBase = el.offsetHeight;
      if (measuredBase > 0) minTextareaHeightRef.current = measuredBase;
    }

    const sizing = computeComposerTextareaSizing(
      el.scrollHeight,
      minTextareaHeightRef.current || baseH,
      COMPOSER_TEXTAREA_MAX_HEIGHT
    );
    if (forceRemeasure || sizing.heightPx !== lastTextareaHeightRef.current) {
      el.style.height = sizing.heightCss;
      lastTextareaHeightRef.current = sizing.heightPx;
    }
    if (forceRemeasure || sizing.overflowing !== lastTextareaOverflowRef.current) {
      el.style.overflowY = sizing.overflowY;
      lastTextareaOverflowRef.current = sizing.overflowing;
    }
    if (forceRemeasure && sizing.overflowing && prevScrollTop > 0) {
      el.scrollTop = prevScrollTop;
    }
  }, []);

  // Auto-grow composer textarea without forced synchronous reflows on steady single-line typing.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const prevLen = lastPromptLenRef.current;
    const prevNl = lastNewlinesRef.current;
    const prevH = lastTextareaHeightRef.current;
    const prevOverflow = lastTextareaOverflowRef.current;
    const nextNl = countNewlines(prompt);
    lastPromptLenRef.current = prompt.length;
    lastNewlinesRef.current = nextNl;

    if (!prompt) {
      applyTextareaSizing(el, false);
      return;
    }

    const baseH = minTextareaHeightRef.current;
    const mayShrink = prompt.length < prevLen || nextNl < prevNl;
    if (mayShrink) {
      if (baseH > 0 && prevH <= baseH && !prevOverflow) return;
      applyTextareaSizing(el, true);
      return;
    }

    if (prevH >= COMPOSER_TEXTAREA_MAX_HEIGHT && prevOverflow) return;
    applyTextareaSizing(el, baseH <= 0);
  }, [prompt, applyTextareaSizing]);

  // Re-sync height when the composer changes width (window resize, sidebar/split toggle).
  useEffect(() => {
    const wrap = textareaWrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return;
    let lastWidth = wrap.clientWidth;
    const ro = new ResizeObserver((entries) => {
      const nextWidth = Math.round(entries[0]?.contentRect.width ?? wrap.clientWidth);
      if (nextWidth === lastWidth || nextWidth <= 0) return;
      lastWidth = nextWidth;
      const el = textareaRef.current;
      if (el) applyTextareaSizing(el, true);
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [applyTextareaSizing]);

  const modelCatalog = useModelCatalog();
  const modelOptions = useMemo(() => mergeModelCatalog(modelCatalog), [modelCatalog]);
  liveModelOptions = modelOptions;
  const { status: codexStatus, refresh: refreshCodex } = useCodexStatus();
  const codexModels: CodexModelInfo[] = codexStatus?.models ?? [];
  codexModelNames = new Map(codexModels.map((m) => [m.id, m.displayName]));
  const codexProblem = codexStatus ? codexStatusProblem(codexStatus) : null;

  const activeProvider: ProviderId = hasSession ? sessionProvider! : draftProvider;
  // Antigravity in a third-party client is limited to Gemini models (Google's Antigravity terms);
  // older chats set to Claude/GPT-via-Antigravity fall back to Gemini on their next message.
  const rawActiveModel = hasSession ? (sessionModel || '') : draftModel;
  const activeModel =
    activeProvider === 'antigravity' && rawActiveModel && !/^gemini/i.test(rawActiveModel)
      ? 'gemini-4-neon'
      : rawActiveModel;
  // A new chat keeps the picked level in draftEffort even while the model on screen can't take it.
  const activeEffort = effortFor(activeProvider, activeModel, hasSession ? (sessionEffort ?? draftEffort) : draftEffort);
  const ultracodeOffered = activeProvider === 'claude' && claudeSupportsUltracode(activeModel);
  const ultracodeOn = ultracodeFor(activeProvider, activeModel, hasSession ? sessionUltracode : draftUltracode);
  const effortLevels = composerEffortLevels(activeProvider, activeModel);
  const effortOptionsShown = EFFORT_OPTIONS_ALL.filter((o) => effortLevels.includes(o.value));
  // GPT: the model's own effort ids (verbatim, incl. "ultra" / "persistent") and its Fast tier. A new
  // chat starts with the last ones picked (Settings keeps them; the session gets them when created).
  const activeCodexModel =
    activeProvider === 'codex'
      ? codexModels.find((m) => m.id === rawActiveModel) || (rawActiveModel ? undefined : codexModels.find((m) => m.isDefault))
      : undefined;
  const codexCfg = hasSession
    ? { codexEffort: sessionCodexEffort, codexServiceTier: sessionCodexServiceTier, effort: sessionEffort }
    : { codexEffort: lastUsedCodexEffort, codexServiceTier: lastUsedCodexServiceTier, effort: draftEffort };
  const activeCodexEffort = activeProvider === 'codex' ? codexTurnEffort(codexCfg, activeCodexModel) : undefined;
  const codexEffortSteps = (activeCodexModel?.efforts.length ? activeCodexModel.efforts : ['low', 'medium', 'high', 'xhigh']).filter(
    (e) => e !== CODEX_PERSISTENT_EFFORT
  );
  const codexHasPersistent = !!activeCodexModel?.efforts.includes(CODEX_PERSISTENT_EFFORT);
  const codexPersistentOn = activeCodexEffort === CODEX_PERSISTENT_EFFORT;
  // Codex sends one effort value, and "persistent" is one of them, so while it is on no other level
  // is sent. The last level picked stays marked (dimmed) and comes back when Persistent is turned off.
  const codexHeldLevel =
    lastCodexEffortLevel && codexEffortSteps.includes(lastCodexEffortLevel)
      ? lastCodexEffortLevel
      : activeCodexModel?.defaultEffort && activeCodexModel.defaultEffort !== CODEX_PERSISTENT_EFFORT
        ? activeCodexModel.defaultEffort
        : codexEffortSteps[0] || '';
  const codexFast = codexFastTier(activeCodexModel);
  const codexFastOn = !!codexFast && codexTurnServiceTier(codexCfg, activeCodexModel) === codexFast.id;
  const setCodexConfig = (patch: { codexEffort?: string; codexServiceTier?: string }) => {
    // '' clears a value (the store turns it into "unset").
    if (hasSession) onUpdateConfig(patch);
    const remember: { lastUsedCodexEffort?: string; lastCodexEffortLevel?: string; lastUsedCodexServiceTier?: string } = {};
    if (patch.codexEffort !== undefined) remember.lastUsedCodexEffort = patch.codexEffort;
    if (patch.codexEffort && patch.codexEffort !== CODEX_PERSISTENT_EFFORT) remember.lastCodexEffortLevel = patch.codexEffort;
    if (patch.codexServiceTier !== undefined) remember.lastUsedCodexServiceTier = patch.codexServiceTier;
    onRememberDefaults(remember);
  };
  const activeEffortLabel =
    activeProvider === 'codex'
      ? `${codexPersistentOn ? '∞ ' : ''}${codexEffortLabel(activeCodexEffort || '')}${codexFastOn ? ' · Fast' : ''}`
      : `${formatEffortLabel(activeEffort, activeProvider)}${ultracodeOn ? ' · Ultracode' : ''}`;
  const accountSettings = useMemo(() => ({ claudeAccounts, defaultClaudeAccountId }), [claudeAccounts, defaultClaudeAccountId]);
  // A picked account that was removed meanwhile no longer counts as a choice.
  const draftAccountChoice =
    draftClaudeAccount && (draftClaudeAccount === MAIN_CLAUDE_ACCOUNT || !claudeAccountProblem(accountSettings, draftClaudeAccount))
      ? draftClaudeAccount
      : undefined;
  const activeClaudeAccountId = hasSession ? sessionClaudeAccountId : accountForNewSession(accountSettings, undefined, draftAccountChoice);
  const activeMode: PermissionMode = hasSession ? (sessionPermissionMode || 'auto') : draftMode;
  // "Full access" is a GPT chat's own setting (not a mode a new chat or the defaults can hold).
  const fullAccessOffered = hasSession && activeProvider === 'codex';
  const fullAccessOn =
    fullAccessOffered &&
    codexFullAccessActive({
      provider: sessionProvider,
      permissionMode: sessionPermissionMode,
      codexFullAccess: sessionCodexFullAccess,
    });

  const providerStatuses = useMemo(() => Array.from(statusMap.values()), [statusMap]);
  const allModelOptions = useMemo(() => {
    if (claudeOnly) {
      return modelOptions.filter((o) => o.provider === 'claude').map((o) => ({
        ...o,
        subtitle: undefined as string | undefined,
      }));
    }
    const localList =
      ollamaModels.length > 0
        ? ollamaModels.map((m) => ({
            provider: 'ollama' as ProviderId,
            model: m,
            label: formatModelDisplayName('ollama', m),
            subtitle: m,
            group: 'Local Qwen',
          }))
        : [
            {
              provider: 'ollama' as ProviderId,
              // No model is named here on purpose: the runner refuses an empty model with a clear message
              // instead of silently falling back to one that may not exist.
              model: '',
              label: 'Local Qwen (no models found, see Settings > Local CLIs & Privacy)',
              subtitle: undefined as string | undefined,
              group: 'Local Qwen',
            },
          ];
    const gptList = (
      codexModels.length > 0
        ? codexModels.map((m) => ({
            provider: 'codex' as ProviderId,
            model: m.id,
            label: m.displayName,
            subtitle: m.id as string | undefined,
            group: 'GPT',
          }))
        : [
            {
              provider: 'codex' as ProviderId,
              model: '',
              label: CODEX_FALLBACK_LABEL,
              subtitle: undefined as string | undefined,
              group: 'GPT',
            },
          ]
    ) as { provider: ProviderId; model: string; label: string; subtitle: string | undefined; group: string }[];
    return filterModelOptions(
      [...modelOptions.map((o) => ({ ...o, subtitle: undefined as string | undefined })), ...gptList, ...localList],
      providerStatuses,
      { provider: activeProvider, model: activeModel }
    );
  }, [ollamaModels, claudeOnly, codexModels, modelOptions, providerStatuses, activeProvider, activeModel]);

  const addAttachments = useCallback((incoming: ChatFileAttachment[]) => {
    if (incoming.length === 0) return;
    setPendingAttachments((prev) => {
      const seen = new Set(prev.map((a) => a.path));
      const next = [...prev];
      for (const item of incoming) {
        if (!seen.has(item.path)) {
          seen.add(item.path);
          next.push(item);
        }
      }
      return next;
    });
  }, []);

  const fileToBase64 = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });

  const ingestFileList = useCallback(async (files: FileList | File[]) => {
    const arr = Array.from(files);
    if (arr.length === 0) return;
    const diskPaths: string[] = [];
    const rawFiles: File[] = [];
    for (const f of arr) {
      const p = window.commandDeck.getPathForFile(f);
      if (p) diskPaths.push(p);
      else rawFiles.push(f);
    }
    const added: ChatFileAttachment[] = [];
    if (diskPaths.length > 0) {
      const inspected = await window.commandDeck.inspectFiles(diskPaths);
      added.push(...inspected);
    }
    for (const rf of rawFiles) {
      try {
        const b64 = await fileToBase64(rf);
        const fallbackExt = rf.type.startsWith('image/') ? rf.type.split('/')[1] || 'png' : 'bin';
        const saved = await window.commandDeck.savePastedFile(rf.name || `pasted.${fallbackExt}`, b64);
        if (saved) added.push(saved);
      } catch {
        // ignore failed file read
      }
    }
    addAttachments(added);
  }, [addAttachments]);

  composerRef.current = { ingestFiles: ingestFileList };

  const handlePickFiles = async () => {
    const picked = await window.commandDeck.pickFiles();
    addAttachments(picked);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === 'file') {
        const f = items[i].getAsFile();
        if (f) pastedFiles.push(f);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      void ingestFileList(pastedFiles);
    }
  };

  // Accept attachments/text pushed from the In-App Browser or File Viewer
  useEffect(() => {
    if (!externalAttachments || externalAttachments.length === 0) return;
    addAttachments(externalAttachments);
    onConsumeExternalAttachments?.();
  }, [externalAttachments, onConsumeExternalAttachments, addAttachments]);

  useEffect(() => {
    if (!externalPromptInsert) return;
    if (externalPromptInsert.replace) {
      setPrompt(externalPromptInsert.text);
    } else {
      if (!externalPromptInsert.text) return;
      setPrompt((prev) => (prev ? `${prev}\n\n${externalPromptInsert.text}` : externalPromptInsert.text));
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [externalPromptInsert?.nonce]);

  const onPromptChangeRef = useRef(onPromptChange);
  onPromptChangeRef.current = onPromptChange;
  useEffect(() => {
    onPromptChangeRef.current?.(prompt);
  }, [prompt]);

  // Voice dictation into the prompt box: live text goes in at the caret (replacing a selection)
  // while you talk, the final pass replaces it, and cancelling puts the prompt back.
  const showDictation = (text: string, final: boolean) => {
    const anchor = dictationAnchorRef.current;
    if (!anchor) return;
    const next = insertDictation(anchor.original, text, anchor.selStart, anchor.selEnd);
    setPrompt(next.text);
    setCursorPos(next.cursor);
    requestAnimationFrame(() => {
      const t = textareaRef.current;
      if (!t) return;
      if (final) {
        t.focus();
        t.setSelectionRange(next.cursor, next.cursor);
      } else {
        t.scrollTop = t.scrollHeight;
      }
    });
  };
  const dictationBegin = useStableHandler(() => {
    const el = textareaRef.current;
    const original = el ? el.value : prompt;
    const selStart = el?.selectionStart ?? original.length;
    dictationAnchorRef.current = { original, selStart, selEnd: el?.selectionEnd ?? selStart };
    sendAfterDictationRef.current = false;
    dictationSessionRef.current = sessionId;
    requestAnimationFrame(() => textareaRef.current?.focus()); // so Enter means "stop and send"
  });
  const dictationPartial = useStableHandler((text: string) => showDictation(text, false));
  const dictationFinal = useStableHandler((text: string) => {
    showDictation(text, true);
    dictationAnchorRef.current = null;
    const send = sendAfterDictationRef.current || voice.autoSend;
    sendAfterDictationRef.current = false;
    // the user switched sessions mid-transcription: keep the text in the box, don't send it elsewhere
    if (send && text && dictationSessionRef.current === sessionId) setDictationSendTick((n) => n + 1);
  });
  const dictationCancel = useStableHandler(() => {
    const anchor = dictationAnchorRef.current;
    dictationAnchorRef.current = null;
    sendAfterDictationRef.current = false;
    if (anchor) setPrompt(anchor.original);
  });
  const dictationTarget = useMemo<DictationTarget>(
    () => ({ begin: dictationBegin, partial: dictationPartial, final: dictationFinal, cancel: dictationCancel }),
    [dictationBegin, dictationPartial, dictationFinal, dictationCancel]
  );

  // Send after dictation, once the final prompt has rendered (handleSubmit reads `prompt`)
  useEffect(() => {
    if (dictationSendTick > 0) void handleSubmit();
  }, [dictationSendTick]);

  const handleSubmit = async () => {
    if (dictation.getState().owner === dictationOwner) {
      // Enter / Send mid-dictation: finish it, then send the final text
      sendAfterDictationRef.current = true;
      void dictation.stop();
      return;
    }
    const trimmed = prompt.trim();
    if (!trimmed && pendingAttachments.length === 0) return;
    onBeforeSubmitScroll();

    // Intercept local slash commands before dispatching to CLI
    if (trimmed.startsWith('/')) {
      const spIdx = trimmed.indexOf(' ');
      const cmdName = (spIdx >= 0 ? trimmed.slice(1, spIdx) : trimmed.slice(1)).toLowerCase();
      const cmdArgs = spIdx >= 0 ? trimmed.slice(spIdx + 1).trim() : '';

      if (cmdName === 'split') {
        setPrompt('');
        onToggleSplit?.();
        return;
      }
      if (cmdName === 'browser') {
        setPrompt('');
        onToggleBrowser?.();
        return;
      }
      if (cmdName === 'reload') {
        setPrompt('');
        onRelaunchApp?.();
        return;
      }
      if (cmdName === 'handoff') {
        setPrompt('');
        if (hasSession && cmdArgs && onQuickHandoff && availableFallbacks[0]) {
          await onQuickHandoff(availableFallbacks[0].provider, cmdArgs);
        } else {
          onOpenHandoffModal?.();
        }
        return;
      }
      if (cmdName === 'clear' && hasSession && onClearSession) {
        setPrompt('');
        await onClearSession();
        return;
      }
      if (cmdName === 'compact' && hasSession && onCompactSession && sessionStatus !== 'running') {
        setPrompt('');
        await onCompactSession();
        return;
      }

      // Expand /review or project-local .claude/commands/*.md templates
      let expandedPrompt: string | null = null;
      if (cmdName === 'review') {
        expandedPrompt = cmdArgs
          ? `Review the current uncommitted git diff with focus on: ${cmdArgs}. Point out bugs, edge cases, regressions, or missing tests with exact file:line references.`
          : 'Review the current uncommitted git diff in this repository. Point out bugs, edge cases, regressions, or missing tests with exact file:line references.';
      } else {
        const customCmd = allCommands.find(
          (c) => c.source !== 'builtin' && c.name.toLowerCase() === cmdName && c.content
        );
        if (customCmd?.content) {
          expandedPrompt = customCmd.content.includes('$ARGUMENTS')
            ? customCmd.content.replace(/\$ARGUMENTS/g, cmdArgs)
            : cmdArgs
              ? `${customCmd.content}\n\n${cmdArgs}`
              : customCmd.content;
        }
      }

      if (expandedPrompt !== null) {
        const attachmentsToSend = [...pendingAttachments];
        onSendingError(null);
        setPrompt('');
        setPendingAttachments([]);
        if (hasSession && sessionStatus === 'running' && onQueueMessage) {
          onQueueMessage({
            prompt: expandedPrompt,
            attachments: attachmentsToSend.length > 0 ? attachmentsToSend : undefined,
            provider: activeProvider,
            model: activeModel,
            effort: activeEffort,
            permissionMode: activeMode,
          });
          return;
        }
        try {
          if (hasSession) {
            await onSendMessage(expandedPrompt, {
              provider: activeProvider,
              model: activeModel,
              effort: activeEffort,
              permissionMode: activeMode,
              attachments: attachmentsToSend.length > 0 ? attachmentsToSend : undefined,
            });
          } else {
            await onStartNewFromDraft(expandedPrompt, {
              projectId: selectedDraftProjectId,
              provider: draftProvider,
              model: draftModel,
              effort: draftEffort,
              ultracode: ultracodeOn,
              permissionMode: draftMode,
              claudeAccountId: draftAccountChoice,
              attachments: attachmentsToSend.length > 0 ? attachmentsToSend : undefined,
            });
            setDraftUltracode(false);
            setDraftClaudeAccount(null);
          }
        } catch (err) {
          onSendingError(err instanceof Error ? err.message : String(err));
          setPrompt((current) => current || trimmed);
          setPendingAttachments(attachmentsToSend);
        }
        return;
      }
    }

    const attachmentsToSend = [...pendingAttachments];
    onSendingError(null);
    setPrompt('');
    setPendingAttachments([]);

    // Queue message cleanly when the session is currently mid-turn!
    if (hasSession && sessionStatus === 'running') {
      if (onQueueMessage) {
        onQueueMessage({
          prompt: trimmed,
          attachments: attachmentsToSend.length > 0 ? attachmentsToSend : undefined,
          provider: activeProvider,
          model: activeModel,
          effort: activeEffort,
          permissionMode: activeMode,
        });
      }
      return;
    }

    try {
      if (hasSession) {
        await onSendMessage(trimmed, {
          provider: activeProvider,
          model: activeModel,
          effort: activeEffort,
          permissionMode: activeMode,
          attachments: attachmentsToSend.length > 0 ? attachmentsToSend : undefined,
        });
      } else {
        await onStartNewFromDraft(trimmed, {
          projectId: selectedDraftProjectId,
          provider: draftProvider,
          model: draftModel,
          effort: draftEffort,
          ultracode: ultracodeOn,
          permissionMode: draftMode,
          claudeAccountId: draftAccountChoice,
          attachments: attachmentsToSend.length > 0 ? attachmentsToSend : undefined,
        });
        setDraftUltracode(false);
        setDraftClaudeAccount(null);
      }
    } catch (err) {
      onSendingError(err instanceof Error ? err.message : String(err));
      setPrompt((current) => current || trimmed);
      setPendingAttachments(attachmentsToSend);
    }
  };

  const canSend = Boolean(prompt.trim() || pendingAttachments.length > 0);

  return (
    <div
      style={{
        backgroundColor: 'color-mix(in srgb, var(--surface-bg) 92%, #000)',
        contain: 'layout style',
      }}
      className="relative chat-column-width rounded-2xl border border-white/[0.12] shadow-2xl"
    >
      {/* Live @file / $skill / /command autocomplete popover */}
      {activeTrigger && mentionSuggestions.length > 0 && (
        <div
          style={{ backgroundColor: 'color-mix(in srgb, var(--sidebar-bg) 97%, #000)' }}
          className="absolute left-0 right-0 bottom-full mb-2 rounded-xl border border-white/[0.14] shadow-2xl backdrop-blur-xl overflow-hidden z-50"
        >
          <div className="px-3 py-1.5 border-b border-white/[0.07] flex items-center justify-between text-[11px] uppercase tracking-wider text-slate-500 font-semibold">
            <span>
              {activeTrigger.char === '@'
                ? 'Project Files'
                : activeTrigger.char === '$'
                  ? 'Skills'
                  : 'Slash Commands'}
            </span>
            <span className="normal-case font-normal text-slate-500">↑↓ · Tab/Enter · Esc</span>
          </div>
          <div className="max-h-[240px] overflow-y-auto p-1.5 space-y-0.5">
            {mentionSuggestions.map((item, idx) => {
              const selected = idx === mentionIndex;
              return (
                <button
                  key={`${item.kind}:${item.value}`}
                  type="button"
                  onMouseEnter={() => setMentionIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyMentionSuggestion(item);
                  }}
                  className={`w-full flex items-center justify-between gap-3 px-2.5 py-1.5 rounded-lg text-left transition-colors ${
                    selected
                      ? 'bg-white/[0.12] text-white'
                      : 'text-slate-300 hover:bg-white/[0.06]'
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    {item.kind === '@' ? (
                      <FileCode2 className="w-3.5 h-3.5 text-brand-400 shrink-0" />
                    ) : item.kind === '$' ? (
                      <Sparkles className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                    ) : (
                      <Terminal className="w-3.5 h-3.5 text-brand-300 shrink-0" />
                    )}
                    <span className="text-[13px] font-medium truncate">{item.label}</span>
                    <span className="text-[12px] text-slate-400 truncate">{item.detail}</span>
                  </span>
                  {'source' in item && (
                    <span className="text-[10.5px] font-mono px-1.5 py-0.5 rounded bg-white/[0.06] text-slate-400 shrink-0">
                      {item.source}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {/* Pending Attachments Preview Strip */}
      {pendingAttachments.length > 0 && (
        <div data-image-gallery className="flex flex-wrap gap-2 px-3.5 pt-3 pb-1">
          {pendingAttachments.map((att) => (
            <div
              key={att.path}
              title={att.path}
              className="group relative flex items-center gap-2 rounded-lg border border-white/[0.12] bg-white/[0.06] pr-7 pl-2 py-1.5 text-[11.5px] text-slate-200 max-w-[240px]"
            >
              {att.isImage && att.previewDataUrl ? (
                <img
                  data-gallery-item
                  data-gallery-path={att.path}
                  data-gallery-name={att.name}
                  data-gallery-composer="true"
                  src={att.previewDataUrl}
                  alt={att.name}
                  onClick={() => onOpenLightbox(att.previewDataUrl!, att.name, att.path)}
                  className="w-8 h-8 rounded object-cover shrink-0 cursor-zoom-in border border-white/10"
                />
              ) : (
                <FileText className="w-4 h-4 text-slate-400 shrink-0" />
              )}
              <div className="min-w-0">
                <div className="truncate font-medium leading-tight">{att.name}</div>
                {att.size ? (
                  <div className="text-[10px] text-slate-400 font-mono">{formatFileSize(att.size)}</div>
                ) : null}
              </div>
              {att.isImage && att.previewDataUrl && onAnnotateImage && (
                <button
                  type="button"
                  onClick={() => onAnnotateImage(att.previewDataUrl!, att.name)}
                  className="p-1 rounded bg-white/[0.08] hover:bg-rose-500/30 text-slate-300 hover:text-rose-100 shrink-0"
                  title="Annotate this image before sending"
                >
                  <Pencil className="w-3 h-3" />
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  setPendingAttachments((prev) => prev.filter((item) => item.path !== att.path))
                }
                className="absolute top-1 right-1 p-0.5 rounded bg-black/40 hover:bg-black/75 text-slate-300 hover:text-white"
                title="Remove attachment"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div
        ref={textareaWrapRef}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            e.preventDefault();
            textareaRef.current?.focus();
          }
        }}
        className="pt-3 pb-2 pr-2 cursor-text"
      >
        <textarea
          ref={textareaRef}
          value={prompt}
          onChange={(e) => {
            const nextVal = e.target.value;
            setPrompt(nextVal);
            if (mayHaveMentionTrigger(nextVal)) {
              const nextPos = e.target.selectionStart ?? nextVal.length;
              setCursorPos((prev) => (prev === nextPos ? prev : nextPos));
              setMentionDismissedAt((prev) => (prev === null ? prev : null));
            } else if (mentionDismissedAt !== null) {
              setMentionDismissedAt(null);
            }
          }}
          onClick={(e) => {
            const t = e.currentTarget;
            if (!mayHaveMentionTrigger(t.value)) return;
            const nextPos = t.selectionStart ?? t.value.length;
            setCursorPos((prev) => (prev === nextPos ? prev : nextPos));
          }}
          onKeyUp={(e) => {
            const t = e.currentTarget;
            if (!mayHaveMentionTrigger(t.value)) return;
            const nextPos = t.selectionStart ?? t.value.length;
            setCursorPos((prev) => (prev === nextPos ? prev : nextPos));
          }}
          onPaste={handlePaste}
          onKeyDown={(e) => {
            if (activeTrigger && mentionSuggestions.length > 0) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setMentionIndex((i) => (i + 1) % mentionSuggestions.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setMentionIndex((i) => (i - 1 + mentionSuggestions.length) % mentionSuggestions.length);
                return;
              }
              if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                e.preventDefault();
                applyMentionSuggestion(mentionSuggestions[mentionIndex]);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setMentionDismissedAt(activeTrigger.start);
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleSubmit();
            }
          }}
          rows={1}
          readOnly={dictating}
          placeholder={
            dictating
              ? 'Listening…'
              : sessionStatus === 'running'
                ? 'Agent is working — type to queue your next message...'
                : 'Ask anything. @ files, $ skills, / commands'
          }
          className={`block w-full bg-transparent pl-4 pr-2 pt-0.5 pb-1 text-[15px] placeholder:text-slate-400/70 focus:outline-none resize-none leading-[24px] overflow-y-hidden ${
            dictating ? 'text-slate-300 caret-transparent' : 'text-white'
          }`}
        />
      </div>

      <div
        ref={menuContainerRef}
        className="relative flex items-center justify-between gap-2 px-3 pb-2.5 pt-1 text-[13.5px]"
      >
        {/* Left: Attachment + voice dictation */}
        <div className="flex items-center gap-0.5 min-w-0">
          <button
            type="button"
            onClick={() => void handlePickFiles()}
            className="flex items-center gap-1.5 p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.08] transition-colors"
            title="Attach files or images (or drag & drop / Ctrl+V)"
          >
            <Plus className="w-[18px] h-[18px]" />
            {pendingAttachments.length > 0 && (
              <span className="text-[11px] font-mono text-white bg-white/[0.12] px-1.5 py-0.5 rounded-full leading-none">
                {pendingAttachments.length}
              </span>
            )}
          </button>
          {voice.enabled && (
            <DictationButton
              owner={dictationOwner}
              active={!isSplitPane || isFocusedPane !== false}
              voice={voice}
              target={dictationTarget}
            />
          )}
        </div>

        {/* Right: Model + Effort, Permission Mode, Circular Send/Stop */}
        <div className="flex items-center gap-1.5">
          {/* Combined Model + Effort Selector */}
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                if (openMenu !== 'model') refreshCodex(false);
                setOpenMenu((m) => (m === 'model' ? null : 'model'));
              }}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg transition-colors ${
                openMenu === 'model'
                  ? 'bg-white/[0.11] text-white'
                  : 'hover:bg-white/[0.07] text-slate-200'
              }`}
              title="Select model & reasoning effort"
            >
              <ProviderMark provider={activeProvider} className="w-[15px] h-[15px] shrink-0" />
              <span className="font-semibold text-white whitespace-nowrap">
                {formatModelDisplayName(activeProvider, activeModel)}
              </span>
              <span className="text-slate-400 font-normal whitespace-nowrap">
                {activeEffortLabel}
              </span>
            </button>

            {openMenu === 'model' && (
              <div
                style={{ backgroundColor: 'color-mix(in srgb, var(--sidebar-bg) 96%, #000)' }}
                className="absolute right-0 bottom-full mb-2 w-[280px] rounded-xl border border-white/[0.14] shadow-2xl backdrop-blur-xl overflow-hidden z-50"
              >
                <div className="max-h-[290px] overflow-y-auto p-1.5 space-y-2">
                  {['Claude', 'Gemini', 'GPT', 'Claude & GPT (Google AI)', 'Local Qwen'].map((grp) => {
                    const groupItems = allModelOptions.filter((o) => o.group === grp);
                    if (groupItems.length === 0) return null;
                    return (
                      <div key={grp} className="space-y-0.5">
                        <div className="px-2.5 py-1 text-[11px] uppercase tracking-wider text-slate-500 font-semibold">
                          {grp}
                        </div>
                        {grp === 'GPT' && codexProblem && (
                          <div className="px-2.5 py-1 text-[11.5px] text-slate-500 leading-snug">
                            {codexProblem.message}
                            {codexProblem.fix && (
                              <>
                                {' '}
                                Fix: <code className="font-mono text-slate-400">{codexProblem.fix}</code>
                              </>
                            )}
                          </div>
                        )}
                        {groupItems.map((o) => {
                          const note = isProviderDisconnected(providerStatuses, o.provider)
                            ? '(not connected)'
                            : o.provider !== 'codex' && !statusMap.get(o.provider)?.available
                              ? '(offline)'
                              : isProviderConfirmed(providerStatuses, o.provider)
                                ? null
                                : '(sign-in not checked)';
                          const isSelected =
                            activeProvider === o.provider &&
                            (activeModel === o.model ||
                              formatModelDisplayName(activeProvider, activeModel) === o.label);
                          return (
                            <button
                              key={`${o.provider}::${o.model}`}
                              type="button"
                              onClick={() => {
                                if (hasSession) {
                                  onUpdateConfig({ provider: o.provider, model: o.model });
                                } else {
                                  setDraftProvider(o.provider);
                                  setDraftModel(o.model);
                                  onRememberDefaults({
                                    lastUsedProvider: o.provider,
                                    lastUsedModel: o.model,
                                  });
                                }
                                setOpenMenu(null);
                              }}
                              className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-left text-[13.5px] transition-colors ${
                                isSelected
                                  ? 'bg-white/[0.11] text-white font-medium'
                                  : 'text-slate-300 hover:bg-white/[0.06] hover:text-white'
                              }`}
                              title={o.subtitle || o.model}
                            >
                              <span className="flex items-center gap-2 min-w-0">
                                <ProviderMark provider={o.provider} className="w-3.5 h-3.5 shrink-0" />
                                <span className="truncate">{o.label}</span>
                                {note && <span className="text-[11px] text-slate-500 shrink-0">{note}</span>}
                              </span>
                              {isSelected && (
                                <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>

                {/* Effort Picker inside Model Popover */}
                <div className="p-2 border-t border-white/[0.08] bg-black/25 space-y-1.5">
                  <div className="text-[11px] uppercase tracking-wider text-slate-500 font-semibold px-1">
                    Reasoning Effort
                  </div>
                  {activeProvider === 'codex' ? (
                    <>
                      {/* GPT: the model's own levels, verbatim from Codex's model/list */}
                      <div className="flex flex-wrap gap-1">
                        {codexEffortSteps.map((e) => {
                          const active = activeCodexEffort === e;
                          const held = codexPersistentOn && codexHeldLevel === e;
                          return (
                            <button
                              key={e}
                              type="button"
                              onClick={() => setCodexConfig({ codexEffort: e })}
                              title={held ? 'Your level when Persistent is off (Persistent replaces the effort level while on)' : undefined}
                              className={`flex-1 min-w-[42px] py-1 rounded-md text-[12px] font-medium transition-colors ${
                                active
                                  ? 'bg-white/[0.15] text-white'
                                  : held
                                    ? 'bg-white/[0.05] text-slate-300 ring-1 ring-inset ring-white/[0.15]'
                                    : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.06]'
                              }`}
                            >
                              {codexEffortLabel(e)}
                            </button>
                          );
                        })}
                      </div>
                      {(codexHasPersistent || codexFast) && (
                        <div className="flex gap-1">
                          {codexHasPersistent && (
                            <button
                              type="button"
                              aria-pressed={codexPersistentOn}
                              title="Persistent: keeps working on long tasks until they are done, which can take hours. Stop still interrupts it."
                              onClick={() => {
                                if (codexPersistentOn) {
                                  setCodexConfig({ codexEffort: codexHeldLevel });
                                } else {
                                  // Hold on to the current level so turning Persistent off brings it back.
                                  if (activeCodexEffort && activeCodexEffort !== CODEX_PERSISTENT_EFFORT) {
                                    onRememberDefaults({ lastCodexEffortLevel: activeCodexEffort });
                                  }
                                  setCodexConfig({ codexEffort: CODEX_PERSISTENT_EFFORT });
                                }
                              }}
                              className={`flex-1 py-1 rounded-md text-[12px] font-medium transition-colors ${
                                codexPersistentOn
                                  ? 'bg-white/[0.15] text-white'
                                  : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.06]'
                              }`}
                            >
                              ∞ Persistent
                            </button>
                          )}
                          {codexFast && (
                            <button
                              type="button"
                              aria-pressed={codexFastOn}
                              title={`${codexFast.name || 'Fast'}: ${codexFast.description || 'faster responses (priority processing); uses your ChatGPT plan limits faster.'}`}
                              onClick={() => setCodexConfig({ codexServiceTier: codexFastOn ? '' : codexFast.id })}
                              className={`flex-1 py-1 rounded-md text-[12px] font-medium transition-colors ${
                                codexFastOn
                                  ? 'bg-white/[0.15] text-white'
                                  : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.06]'
                              }`}
                            >
                              ⚡ {codexFast.name || 'Fast'}
                            </button>
                          )}
                        </div>
                      )}
                    </>
                  ) : (
                  <>
                  <div className={`grid gap-1 ${effortOptionsShown.length >= 5 ? 'grid-cols-5' : effortOptionsShown.length === 3 ? 'grid-cols-3' : 'grid-cols-4'}`}>
                    {effortOptionsShown.map((opt) => {
                      const active = activeEffort === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => {
                            if (hasSession) {
                              onUpdateConfig({ effort: opt.value });
                            } else {
                              setDraftEffort(opt.value);
                              onRememberDefaults({ lastUsedEffort: opt.value });
                            }
                          }}
                          className={`py-1 rounded-md text-[12px] font-medium transition-colors ${
                            active
                              ? 'bg-white/[0.15] text-white'
                              : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.06]'
                          }`}
                        >
                          {formatEffortLabel(opt.value, activeProvider, { compact: true })}
                        </button>
                      );
                    })}
                  </div>
                  {ultracodeOffered && (
                    <button
                      type="button"
                      aria-pressed={ultracodeOn}
                      title="Ultracode: Claude runs multi-agent workflows for every substantive task, at the effort level above. Uses your limits much faster. This chat only, from the next message."
                      onClick={() => {
                        if (hasSession) onUpdateConfig({ ultracode: !ultracodeOn });
                        else setDraftUltracode(!ultracodeOn);
                      }}
                      className={`w-full py-1 rounded-md text-[12px] font-medium transition-colors ${
                        ultracodeOn
                          ? 'bg-white/[0.15] text-white'
                          : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.06]'
                      }`}
                    >
                      Ultracode
                    </button>
                  )}
                  </>
                  )}
                </div>
              </div>
            )}
          </div>

          {activeProvider === 'claude' && (
            <ClaudeAccountPicker
              settings={accountSettings}
              accountId={activeClaudeAccountId}
              locked={claudeAccountLocked}
              open={openMenu === 'account'}
              onToggle={() => setOpenMenu((m) => (m === 'account' ? null : 'account'))}
              onPick={(id) => {
                setOpenMenu(null);
                if (!sessionId) setDraftClaudeAccount(id);
                else {
                  void window.commandDeck
                    .setSessionClaudeAccount(sessionId, id)
                    .then((res) => onSendingError(res.ok ? null : res.error || "The account couldn't be changed."))
                    .catch(() => onSendingError("The account couldn't be changed."));
                }
              }}
            />
          )}

          {/* Permission Mode Selector */}
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setFullAccessAsk(false);
                setOpenMenu((m) => (m === 'mode' ? null : 'mode'));
              }}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg transition-colors ${
                openMenu === 'mode'
                  ? 'bg-white/[0.11] text-white'
                  : 'hover:bg-white/[0.07] text-slate-200'
              }`}
              title="CLI execution permission mode"
            >
              {fullAccessOn ? (
                <ShieldAlert className="w-[15px] h-[15px] text-orange-400 shrink-0" />
              ) : activeMode === 'auto' ? (
                <ShieldCheck className="w-[15px] h-[15px] text-slate-300 shrink-0" />
              ) : (
                <Shield className="w-[15px] h-[15px] text-slate-300 shrink-0" />
              )}
              <span className={`font-medium whitespace-nowrap ${fullAccessOn ? 'text-orange-400' : 'text-white'}`}>
                {fullAccessOn ? 'Full access' : PERMISSION_OPTIONS.find((p) => p.value === activeMode)?.label || 'Auto'}
              </span>
            </button>

            {openMenu === 'mode' && (
              <div
                style={{ backgroundColor: 'color-mix(in srgb, var(--sidebar-bg) 96%, #000)' }}
                className="absolute right-0 bottom-full mb-2 w-[235px] rounded-xl border border-white/[0.14] shadow-2xl backdrop-blur-xl p-1.5 space-y-0.5 z-50"
              >
                {PERMISSION_OPTIONS.map((opt) => {
                  const isSelected = activeMode === opt.value && !fullAccessOn;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => {
                        if (hasSession) {
                          // Any normal mode ends Full access (the store clears it on a mode change).
                          onUpdateConfig({ permissionMode: opt.value });
                        } else {
                          setDraftMode(opt.value);
                          onRememberDefaults({ lastUsedPermissionMode: opt.value });
                        }
                        setOpenMenu(null);
                      }}
                      className={`w-full flex items-start justify-between gap-2 px-2.5 py-2 rounded-lg text-left transition-colors ${
                        isSelected
                          ? 'bg-white/[0.11] text-white'
                          : 'text-slate-300 hover:bg-white/[0.06] hover:text-white'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-medium leading-tight">{opt.label}</div>
                        <div className="text-[11.5px] text-slate-400 mt-0.5 leading-snug">
                          {opt.desc}
                        </div>
                      </div>
                      {isSelected && (
                        <Check className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: 'var(--accent)' }} />
                      )}
                    </button>
                  );
                })}
                {fullAccessOffered && sessionId && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        if (fullAccessOn) return;
                        if (fullAccessConfirmedRef.current.has(sessionId)) {
                          onUpdateConfig({ codexFullAccess: true });
                          setOpenMenu(null);
                        } else {
                          setFullAccessAsk(true);
                        }
                      }}
                      className={`w-full flex items-start justify-between gap-2 px-2.5 py-2 rounded-lg text-left transition-colors ${
                        fullAccessOn ? 'bg-orange-500/15' : 'hover:bg-orange-500/10'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-medium leading-tight text-orange-400">Full access</div>
                        <div className="text-[11.5px] text-orange-300/80 mt-0.5 leading-snug">
                          Unrestricted access to the internet and any file on your computer
                        </div>
                      </div>
                      {fullAccessOn && <Check className="w-3.5 h-3.5 shrink-0 mt-0.5 text-orange-400" />}
                    </button>
                    {fullAccessAsk && !fullAccessOn && (
                      <div className="px-2.5 py-2 rounded-lg border border-orange-400/30 bg-orange-500/10 space-y-2">
                        <div className="text-[11.5px] text-orange-200 leading-snug">
                          GPT can run any command and change any file without asking. Use it for this chat?
                        </div>
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setFullAccessAsk(false)}
                            className="px-2 py-1 rounded-md text-[11.5px] text-slate-300 hover:bg-white/[0.08]"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              fullAccessConfirmedRef.current.add(sessionId);
                              setFullAccessAsk(false);
                              onUpdateConfig({ codexFullAccess: true });
                              setOpenMenu(null);
                            }}
                            className="px-2 py-1 rounded-md text-[11.5px] font-medium bg-orange-500/25 hover:bg-orange-500/35 text-orange-100 border border-orange-400/40"
                          >
                            Use Full access
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {/* Circular Send / Queue / Stop Button */}
          {sessionStatus === 'running' ? (
            <div className="flex items-center gap-1 ml-1">
              {canSend && (
                <button
                  type="button"
                  onClick={() => void handleSubmit()}
                  style={{ backgroundColor: 'var(--accent)' }}
                  className="w-8 h-8 rounded-full flex items-center justify-center text-primary-foreground hover:opacity-90 transition-all"
                  title="Queue message (sends automatically when current turn finishes)"
                >
                  <ListPlus className="w-4 h-4" />
                </button>
              )}
              <button
                type="button"
                onClick={onStopSession}
                className="w-8 h-8 rounded-full flex items-center justify-center bg-rose-500/25 hover:bg-rose-500/35 text-rose-200 border border-rose-500/40 transition-colors"
                title="Stop agent"
              >
                <Square className="w-3 h-3 fill-current" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={!canSend}
              onClick={() => void handleSubmit()}
              style={{
                backgroundColor: canSend ? 'var(--accent)' : undefined,
              }}
              className={`ml-1 w-8 h-8 rounded-full flex items-center justify-center transition-all ${
                canSend
                  ? 'text-primary-foreground hover:opacity-90'
                  : 'bg-white/[0.1] text-slate-400 cursor-not-allowed'
              }`}
              title="Send prompt"
            >
              <ArrowUp className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
});

const ChatCanvasInner: React.FC<Props> = ({
  projects,
  selectedDraftProjectId,
  onSelectDraftProject,
  project,
  session,
  parentSession,
  childSessions,
  settings,
  wallpaperDataUrl,
  providerStatuses,
  ollamaModels,
  queuedMessages = EMPTY_QUEUE,
  pendingConfirmation = null,
  onRespondConfirmation,
  contextSkills = EMPTY_SKILLS,
  isSplitPane = false,
  isFocusedPane = true,
  loadFailed = false,
  onRetryLoad,
  onFocusPane,
  onCloseSplitPane,
  onSelectSession,
  onSendMessage,
  onQueueMessage,
  onRemoveQueuedMessage,
  onSendQueuedNow,
  onClearQueue,
  onStartNewFromDraft,
  onStopSession,
  onUpdateConfig,
  onRememberDefaults,
  defaultDraftConfig,
  onAddProject,
  onNewProject,
  onRenameProject,
  onOpenImportClaude,
  onOpenThemes,
  onOpenFilePath,
  onOpenDiffFilePath,
  onQuickHandoff,
  onOpenHandoffModal,
  onCompactSession,
  onClearSession,
  onToggleSplit,
  onToggleBrowser,
  onRelaunchApp,
  onAnnotateImage,
  onCompareImage,
  onOpenLightbox,
  externalAttachments,
  onConsumeExternalAttachments,
  externalPromptInsert,
  onPromptChange,
  hideTopBar,
  hideBackdrop,
  externalDriftTrigger,
  claudeOnly,
  emptyState,
  readOnly = false,
  compactPadding = false,
  centerInWindow = false,
  onOpenSubagentPanel,
  showSubagentActivity = false,
}) => {
  const mainRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerBarRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const mainEl = mainRef.current;
    const scrollEl = scrollRef.current;
    const composerBarEl = composerBarRef.current;
    if (!mainEl) return;
    if (!centerInWindow) {
      scrollEl?.style.removeProperty('padding-right');
      composerBarEl?.style.removeProperty('--chat-center-extra-right');
      return;
    }
    const basePaddingPx = compactPadding ? 16 : 24;
    const basePaddingCss = compactPadding ? '1rem' : '1.5rem';
    let lastExtraRight = -1;
    const syncCenterOffset = () => {
      const rect = mainEl.getBoundingClientRect();
      const extraRight = computeChatCenterExtraRight({
        windowWidth: window.innerWidth,
        paneLeft: rect.left,
        paneRight: rect.right,
        basePaddingPx,
      });
      if (extraRight === lastExtraRight) return;
      lastExtraRight = extraRight;
      // Apply non-inherited paddingRight directly on the scroll container so resizing never
      // cascades a CSS custom property across hundreds of chat turns inside <main>.
      if (scrollEl) {
        scrollEl.style.paddingRight = extraRight > 0 ? `calc(${basePaddingCss} + ${extraRight}px)` : '';
      }
      composerBarEl?.style.setProperty('--chat-center-extra-right', `${extraRight}px`);
    };
    syncCenterOffset();
    const ro = new ResizeObserver(syncCenterOffset);
    ro.observe(mainEl);
    window.addEventListener('resize', syncCenterOffset);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', syncCenterOffset);
      scrollEl?.style.removeProperty('padding-right');
      composerBarEl?.style.removeProperty('--chat-center-extra-right');
    };
  }, [centerInWindow, compactPadding]);
  const [subagentExpanded, setSubagentExpanded] = useState<Record<string, boolean>>({});
  const [handoffBusy, setHandoffBusy] = useState<ProviderId | null>(null);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [driftCount, setDriftCount] = useState(0);
  useEffect(() => {
    if (externalDriftTrigger && externalDriftTrigger > 0) {
      setDriftCount((c) => c + 1);
    }
  }, [externalDriftTrigger]);
  const [renamingTitle, setRenamingTitle] = useState(false);
  const sessionIdForRename = session?.id;
  useEffect(() => setRenamingTitle(false), [sessionIdForRename]);
  const [sendingError, setSendingError] = useState<string | null>(null);
  const [setupNotice, setSetupNotice] = useState<{
    provider: ProviderId;
    text: string;
    isError?: boolean;
  } | null>(null);
  const handleInstallProvider = useCallback(async (provider: ProviderId, action: 'install' | 'login' = 'install') => {
    setSetupNotice(null);
    try {
      const res = await window.commandDeck.openProviderSetup(provider, action);
      if (!res.ok) {
        setSetupNotice({ provider, text: res.error || 'Could not launch setup.', isError: true });
      } else {
        setSetupNotice({
          provider,
          text: res.openedExternal
            ? 'Opened download page. Switch back to Chud Code once installed.'
            : action === 'login'
              ? 'Sign-in window opened — finish signing in there. Chud Code notices by itself.'
              : 'Setup window opened — finish installing & signing in there, then switch back to Chud Code to auto-detect.',
        });
      }
    } catch (err) {
      setSetupNotice({
        provider,
        text: err instanceof Error ? err.message : String(err),
        isError: true,
      });
    }
  }, []);
  const [localLightbox, setLocalLightbox] = useState<LightboxImageTarget | null>(null);
  const stickToBottomRef = useRef(true);
  const composerRef = useRef<ChatComposerHandle | null>(null);
  // With showSubagentActivity, subagents (child sessions with originToolUseId) render inline as cards and
  // sub-sessions in the bar and the background block. Without it (the main chat) neither is shown here.
  // Arrays keep their identity while their sessions are unchanged, so memoised children can skip.
  const subagentChildren = useStableArray(
    useMemo(
      () => (showSubagentActivity ? childSessions.filter((c) => c.originToolUseId) : EMPTY_SESSIONS),
      [childSessions, showSubagentActivity]
    )
  );
  const realChildSessions = useStableArray(
    useMemo(
      () => (showSubagentActivity ? childSessions.filter((c) => !c.originToolUseId) : EMPTY_SESSIONS),
      [childSessions, showSubagentActivity]
    )
  );
  // Stable handlers for the memoised transcript (App passes fresh closures on every render)
  const stableExternalOpenLightbox = useLatestCallback(onOpenLightbox);
  const openLightbox = useCallback(
    (src: string, caption?: string, filePath?: string) => {
      if (stableExternalOpenLightbox) {
        stableExternalOpenLightbox(src, caption, filePath);
      } else {
        setLocalLightbox({ src, caption, filePath });
      }
    },
    [stableExternalOpenLightbox]
  );
  const toggleSubagent = useCallback(
    (id: string) => setSubagentExpanded((prev) => ({ ...prev, [id]: !prev[id] })),
    []
  );
  const stableSelectSession = useLatestCallback(onSelectSession)!;
  const stableOpenSubagentPanel = useLatestCallback(onOpenSubagentPanel);
  const stableOpenChildSession = useCallback(
    (id: string) => {
      if (stableOpenSubagentPanel) stableOpenSubagentPanel(id);
      else stableSelectSession(id);
    },
    [stableOpenSubagentPanel, stableSelectSession]
  );
  const stableOpenFilePath = useLatestCallback(onOpenFilePath);
  const stableOpenDiffFilePath = useLatestCallback(onOpenDiffFilePath);
  // Keep ChatComposer props referentially stable during tool streaming so React.memo(ChatComposer)
  // never re-renders when parent closures or contextBreakdown skill arrays recreate with same content.
  const stableSendMessage = useLatestCallback(onSendMessage)!;
  const stableQueueMessage = useLatestCallback(onQueueMessage);
  const stableStartNewFromDraft = useLatestCallback(onStartNewFromDraft)!;
  const stableStopSession = useLatestCallback(onStopSession)!;
  const stableUpdateConfig = useLatestCallback(onUpdateConfig)!;
  const stableRememberDefaults = useLatestCallback(onRememberDefaults)!;
  const stableQuickHandoff = useLatestCallback(onQuickHandoff);
  const stableOpenHandoffModal = useLatestCallback(onOpenHandoffModal);
  const stableCompactSession = useLatestCallback(onCompactSession);
  const stableClearSession = useLatestCallback(onClearSession);
  const stableToggleSplit = useLatestCallback(onToggleSplit);
  const stableToggleBrowser = useLatestCallback(onToggleBrowser);
  const stableRelaunchApp = useLatestCallback(onRelaunchApp);
  const stableAnnotateImage = useLatestCallback(onAnnotateImage);
  const stableConsumeExternalAttachments = useLatestCallback(onConsumeExternalAttachments);
  const stablePromptChange = useLatestCallback(onPromptChange);
  const stableContextSkillsRef = useRef(contextSkills);
  const stableContextSkills = useMemo(() => {
    const prev = stableContextSkillsRef.current;
    if (
      prev.length === contextSkills.length &&
      prev.every((s, i) => s.name === contextSkills[i]?.name && s.detail === contextSkills[i]?.detail)
    ) {
      return prev;
    }
    stableContextSkillsRef.current = contextSkills;
    return contextSkills;
  }, [contextSkills]);
  const subagentCtx = useMemo<SubagentCtxValue>(
    () => ({
      showActivity: showSubagentActivity,
      expanded: subagentExpanded,
      toggle: toggleSubagent,
      onOpenSubagentPanel: stableOpenSubagentPanel,
      onZoomImage: openLightbox,
      onOpenFilePath: stableOpenFilePath,
      onOpenDiffFilePath: stableOpenDiffFilePath,
      baseDir: session?.cwd || project?.path,
      projectRoot: project?.path,
    }),
    [
      showSubagentActivity,
      subagentExpanded,
      toggleSubagent,
      stableOpenSubagentPanel,
      openLightbox,
      stableOpenFilePath,
      stableOpenDiffFilePath,
      session?.cwd,
      project?.path,
    ]
  );
  const runningRealSubagents = useStableArray(
    useMemo(() => realChildSessions.filter((c) => c.status === 'running'), [realChildSessions])
  );
  const runningBackgroundTasks = useStableArray(
    useMemo(
      () =>
        (session?.activeBackgroundTasks || []).filter(
          (t) => t.status === 'running' && (showSubagentActivity || !isSubagentTask(t))
        ),
      [session?.activeBackgroundTasks, showSubagentActivity]
    )
  );
  const orphanSubagents = useMemo(() => {
    if (subagentChildren.length === 0) return [];
    // messages not loaded (or still partial Phase-1 tail): avoid flashing old subagents as orphaned
    if (session?.messagesLoaded === false || session?.messagesPartial) return [];
    const toolIds = new Set<string>();
    for (const m of session?.messages || []) for (const t of m.tools || []) {
      toolIds.add(t.id);
      if (t.childSessionId) toolIds.add(t.childSessionId);
    }
    // Only while it is still working: a finished helper whose tool call never reached the transcript
    // (e.g. its turn was interrupted) would otherwise sit at the bottom of the chat forever.
    return subagentChildren
      .filter((c) => !toolIds.has(c.originToolUseId!) && !toolIds.has(c.id))
      .filter((c) => c.status === 'running' || c.status === 'rate_limited')
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }, [subagentChildren, session?.messages, session?.messagesLoaded, session?.messagesPartial]);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const showJumpToBottomRef = useRef(false);
  const setShowJumpStable = (next: boolean) => {
    if (showJumpToBottomRef.current === next) return;
    showJumpToBottomRef.current = next;
    setShowJumpToBottom(next);
  };
  const dragDepthRef = useRef(0);

  // ---- Find in Thread (Ctrl+F / Cmd+F) using budgeted cached ThreadSearchIndex ----
  const searchIndexRef = useRef<ThreadSearchIndex | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const findBarRef = useRef<HTMLDivElement | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findMatchIndex, setFindMatchIndex] = useState(0);
  const [findScrollNonce, setFindScrollNonce] = useState(0);

  const findResult = useMemo(() => {
    if (!findOpen || !session || !findQuery) return null;
    if (!searchIndexRef.current) searchIndexRef.current = createThreadSearchIndex();
    return searchIndexRef.current.search(session.id, session.messages, findQuery);
  }, [findOpen, session?.id, session?.messages, findQuery]);

  const activeFindMatch = useMemo(() => {
    if (!findResult || findResult.totalMatches === 0) return null;
    return resolveThreadOccurrence(findResult, findMatchIndex);
  }, [findResult, findMatchIndex]);

  // Where the current match sits inside its message. Held steady while streaming rebuilds `messages`.
  const locatedFindTarget = useMemo(() => {
    if (!activeFindMatch || !session) return null;
    const msg = session.messages[activeFindMatch.messageIndex];
    const at = msg && locateSearchOccurrence(msg, findQuery, activeFindMatch.occurrenceInMessage);
    return at ? { ...at, messageId: activeFindMatch.messageId } : null;
  }, [activeFindMatch, findQuery, session?.messages]);
  const findTargetRef = useRef<FindTarget | null>(null);
  const previousTarget = findTargetRef.current;
  if (
    previousTarget?.messageId !== locatedFindTarget?.messageId ||
    previousTarget?.text !== locatedFindTarget?.text ||
    previousTarget?.toolId !== locatedFindTarget?.toolId ||
    previousTarget?.indexInPart !== locatedFindTarget?.indexInPart
  ) {
    findTargetRef.current = locatedFindTarget;
  }
  const findTarget = findTargetRef.current;

  const scrollToMessageRequest = useMemo(
    () =>
      findOpen && activeFindMatch && findScrollNonce > 0
        ? { messageId: activeFindMatch.messageId, nonce: findScrollNonce }
        : null,
    [findOpen, activeFindMatch, findScrollNonce]
  );

  const stepFindMatch = useCallback(
    (delta: number) => {
      if (!findResult || findResult.totalMatches <= 0) return;
      const total = findResult.totalMatches;
      stickToBottomRef.current = false;
      setFindMatchIndex((prev) => ((prev + delta) % total + total) % total);
      setFindScrollNonce((n) => n + 1);
    },
    [findResult]
  );

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
  }, []);

  useEffect(() => {
    setFindMatchIndex(0);
    if (findOpen && findQuery) {
      stickToBottomRef.current = false;
      setFindScrollNonce((n) => n + 1);
    }
  }, [findQuery, session?.id, findOpen]);

  useEffect(() => {
    if (!session) {
      setFindOpen(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && findOpen) {
        const active = document.activeElement as HTMLElement | null;
        if (!active || active === document.body || mainRef.current?.contains(active) || findBarRef.current?.contains(active)) {
          e.preventDefault();
          closeFindBar();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        // Never hijack Ctrl+F when a modal/dialog is open
        if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
        if (!mainRef.current || !chatOwnsFindShortcut(mainRef.current, findBarRef.current, isFocusedPane)) return;
        e.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [session, isFocusedPane, findOpen, closeFindBar]);

  useEffect(() => {
    setSendingError(null);
    // Switching sessions starts anchored at the latest message
    stickToBottomRef.current = true;
    setShowJumpStable(false);
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, [session?.id]);

  const lastScrollTopRef = useRef(0);
  const contentRef = useRef<HTMLDivElement | null>(null);
  useFindBarAlignment(Boolean(session && findOpen && (!isSplitPane || isFocusedPane)), findBarRef, contentRef);
  // True only while the user is physically scrolling (scrollbar drag, touch, nav keys).
  // Layout shifts (composer shrinking after send, blocks collapsing) also move scrollTop up,
  // and must NOT be mistaken for the user scrolling away from the bottom.
  const userScrollingRef = useRef(false);
  const sawUserScrollInFrameRef = useRef(false);
  const scrollRafRef = useRef<number | null>(null);

  const processChatScroll = () => {
    scrollRafRef.current = null;
    const sawUserScroll = sawUserScrollInFrameRef.current || userScrollingRef.current;
    sawUserScrollInFrameRef.current = false;
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distanceFromBottom <= 60;
    const movedUp = el.scrollTop < lastScrollTopRef.current - 1;
    lastScrollTopRef.current = el.scrollTop;
    if (movedUp && sawUserScroll) {
      stickToBottomRef.current = false;
    } else if (atBottom && !movedUp) {
      // Reaching the bottom again (by scrolling down) resumes following
      stickToBottomRef.current = true;
    } else if (stickToBottomRef.current && !atBottom) {
      // Following, but a layout shift moved us off the bottom: snap back
      followBottom();
    }
    setShowJumpStable(!stickToBottomRef.current && !atBottom && el.scrollHeight > el.clientHeight + 80);
  };

  const handleChatScroll = () => {
    if (userScrollingRef.current) sawUserScrollInFrameRef.current = true;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(processChatScroll);
  };

  useEffect(() => {
    const release = () => {
      userScrollingRef.current = false;
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('blur', release);
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  const stopFollowingByUser = () => {
    stickToBottomRef.current = false;
    const el = scrollRef.current;
    if (el && el.scrollHeight > el.clientHeight + 80) setShowJumpStable(true);
  };

  const jumpToBottom = () => {
    const el = scrollRef.current;
    stickToBottomRef.current = true;
    setShowJumpStable(false);
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
  };

  const followBottom = () => {
    const el = scrollRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
    }
  };

  useEffect(() => {
    followBottom();
  }, [session?.messages.length, session?.updatedAt]);

  // Follow every growth of the message list (streaming text, tool cards, images, ...)
  useEffect(() => {
    const content = contentRef.current;
    const scroller = scrollRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => followBottom());
    ro.observe(content);
    if (scroller) ro.observe(scroller);
    return () => ro.disconnect();
  }, []);

  // A new user message (typed, queued, or auto-sent from the queue) always re-engages following.
  // The reply placeholder is pushed right after the user message, so look for the last USER message.
  const lastUserMsgId = useMemo(() => {
    const msgs = session?.messages || [];
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') return msgs[i].id;
    return undefined;
  }, [session?.messages]);
  const seenUserMsgIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const prev = seenUserMsgIdRef.current;
    seenUserMsgIdRef.current = lastUserMsgId;
    // Skip the first value for this session (opening a chat is handled by the session-switch effect)
    if (!lastUserMsgId || prev === undefined || prev === lastUserMsgId) return;
    stickToBottomRef.current = true;
    setShowJumpStable(false);
    requestAnimationFrame(followBottom);
  }, [lastUserMsgId]);
  useEffect(() => {
    seenUserMsgIdRef.current = undefined;
  }, [session?.id]);

  const statusMap = useMemo(() => {
    const m = new Map<ProviderId, ProviderStatus>();
    for (const s of providerStatuses) m.set(s.provider, s);
    return m;
  }, [providerStatuses]);

  const currentProviderStatus = session ? statusMap.get(session.provider) : undefined;
  const connectionNotice = providerConnectionNotice(currentProviderStatus, {
    claudeAccountId: session?.claudeAccountId,
  });
  const nothingConnected =
    providerStatuses.length > 0 &&
    providerStatuses.every(
      (p) => isProviderDisconnected(providerStatuses, p.provider) || (p.provider === 'ollama' && !p.available)
    );

  const availableFallbacks = useMemo(() => {
    if (!session?.provider) return [];
    const order: ProviderId[] = ['antigravity', 'claude', 'codex', 'ollama', 'gemini'];
    return order
      .filter((p) => p !== session.provider && statusMap.get(p)?.available && isProviderOffered(providerStatuses, p))
      .map((p) => ({
        provider: p,
        label:
          p === 'antigravity'
            ? 'Gemini 4 Neon'
            : p === 'claude'
              ? 'Claude Sonnet'
              : p === 'codex'
                ? 'GPT (Codex default model)'
                : p === 'ollama'
                  ? `Local Qwen (${ollamaModels[0] || 'no model'})`
                  : 'Gemini CLI',
      }));
  }, [session?.provider, statusMap, providerStatuses, ollamaModels]);

  const scrollToBottomOnSubmit = useStableHandler(() => {
    stickToBottomRef.current = true;
    setShowJumpStable(false);
    requestAnimationFrame(followBottom);
  });

  const skipBackdrop = Boolean(hideBackdrop || hideTopBar);

  return (
    <main
      ref={mainRef}
      data-chat-pane
      onMouseDown={() => onFocusPane?.()}
      className={`relative flex-1 min-w-0 h-full flex flex-col overflow-hidden ${
        isSplitPane
          ? isFocusedPane
            ? 'ring-1 ring-inset ring-white/[0.14]'
            : 'opacity-95'
          : ''
      }`}
      onDragEnter={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          dragDepthRef.current += 1;
          setIsDraggingOver(true);
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDragLeave={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) setIsDraggingOver(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setIsDraggingOver(false);
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          void composerRef.current?.ingestFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Drag-and-drop overlay */}
      {isDraggingOver && (
        <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/60 backdrop-blur-sm pointer-events-none">
          <div
            style={{ borderColor: 'var(--accent)' }}
            className="px-6 py-5 rounded-2xl border-2 border-dashed bg-black/70 text-center space-y-1.5 shadow-2xl"
          >
            <Paperclip className="w-6 h-6 mx-auto text-white" />
            <div className="text-[14px] font-medium text-white">Drop files to attach</div>
            <div className="text-[11.5px] text-slate-400">Images, code, PDFs, or logs</div>
          </div>
        </div>
      )}
      {/* Workspace Wallpaper Backdrop */}
      {!skipBackdrop && <ThemeBackdrop settings={settings} wallpaperDataUrl={wallpaperDataUrl} />}

      {/* Takumi's Panda AE86 Inertia Drift Overlay */}
      <KanseiDoriftoOverlay triggerId={driftCount} />

      {/* Lightweight split-pane header (single-pane mode uses the integrated workspace breadcrumb) */}
      {!hideTopBar && (
      <div className="relative z-10 flex items-center justify-between gap-3 px-4 py-1.5 border-b border-white/[0.06] bg-black/20">
        <div className="flex items-center gap-2 min-w-0 text-[13px]">
          {project && (
            <>
              <span
                className="text-slate-400 truncate max-w-[140px]"
                title={project.path}
              >
                {getProjectDisplayName(project)}
              </span>
              <span className="text-slate-500/80 shrink-0">/</span>
            </>
          )}
          {parentSession && (
            <>
              <button
                type="button"
                onClick={() => onSelectSession(parentSession.id)}
                className="text-slate-400 hover:text-white truncate max-w-[160px]"
              >
                {parentSession.title}
              </button>
              <CornerDownRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            </>
          )}
          {session && renamingTitle ? (
            <InlineTitleInput
              initial={session.title}
              onCommit={(title) => {
                setRenamingTitle(false);
                void window.commandDeck.renameSession(session.id, title).catch((err) => console.error('Rename failed', err));
              }}
              onCancel={() => setRenamingTitle(false)}
              className="min-w-[140px] w-[min(360px,35vw)] bg-black/40 border border-brand-400/50 rounded px-1.5 py-0 text-[13px] font-medium text-white outline-none focus:border-brand-300"
            />
          ) : (
            <span
              className={`font-medium text-white truncate ${session ? 'cursor-text' : ''}`}
              title={session ? 'Double-click to rename' : undefined}
              onDoubleClick={() => {
                if (session) setRenamingTitle(true);
              }}
            >
              {session ? session.title : 'New session'}
            </span>
          )}
          {session?.subagentRole && (
            <span className="px-1.5 py-0.5 rounded bg-white/10 text-[11px] text-slate-300 shrink-0">
              {session.subagentRole}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {isSplitPane && onCloseSplitPane && (
            <button
              type="button"
              onClick={onCloseSplitPane}
              className="p-1 rounded-md hover:bg-white/[0.14] text-slate-400 hover:text-white transition-colors"
              title="Close split pane"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>
      )}

      {/* Find in Thread bar (Ctrl+F / Cmd+F): rendered into the top row, left of the Settings icons */}
      {session &&
        findOpen &&
        document.getElementById(FIND_BAR_SLOT_ID) &&
        createPortal(
          <div
            ref={findBarRef}
            data-find-bar
            role="search"
            aria-label="Find in thread"
            style={{ backgroundColor: 'color-mix(in srgb, var(--surface-bg) 95%, #000)' }}
            className={`titlebar-no-drag ${
              isSplitPane && !isFocusedPane ? 'hidden' : 'flex'
            } h-7 min-w-[13rem] items-center gap-1.5 px-2.5 rounded-lg border border-white/[0.14]`}
          >
            <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <input
              ref={findInputRef}
              type="text"
              value={findQuery}
              onChange={(e) => setFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  closeFindBar();
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  stepFindMatch(e.shiftKey ? -1 : 1);
                }
              }}
              placeholder="Find in thread…"
              className="w-48 sm:w-56 min-w-0 flex-initial bg-transparent text-[12.5px] text-white placeholder-slate-500 outline-none"
            />
            {findQuery && (
              <span className="text-[11.5px] font-mono tabular-nums text-slate-400 shrink-0 px-1">
                {findResult && findResult.totalMatches > 0
                  ? `${(activeFindMatch?.globalIndex ?? 0) + 1} / ${findResult.totalMatches}`
                  : 'No matches'}
              </span>
            )}
            <div className="flex items-center gap-0.5 shrink-0 border-l border-white/[0.1] pl-1">
              <button
                type="button"
                disabled={!findResult || findResult.totalMatches === 0}
                onClick={() => stepFindMatch(-1)}
                className="p-1 rounded-md text-slate-300 hover:text-white hover:bg-white/[0.1] disabled:opacity-35 disabled:pointer-events-none transition-colors"
                title="Previous match (Shift+Enter)"
                aria-label="Previous match"
              >
                <ChevronUp className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={!findResult || findResult.totalMatches === 0}
                onClick={() => stepFindMatch(1)}
                className="p-1 rounded-md text-slate-300 hover:text-white hover:bg-white/[0.1] disabled:opacity-35 disabled:pointer-events-none transition-colors"
                title="Next match (Enter)"
                aria-label="Next match"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={closeFindBar}
                className="p-1 rounded-md text-slate-400 hover:text-white hover:bg-white/[0.1] transition-colors"
                title="Close (Escape)"
                aria-label="Close find in thread"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>,
          document.getElementById(FIND_BAR_SLOT_ID)!
        )}

      {/* Center Reading Column */}
      <div
        ref={scrollRef}
        onScroll={handleChatScroll}
        onWheel={(e) => {
          if (e.deltaY < 0) stopFollowingByUser();
        }}
        onPointerDown={(e) => {
          // Grabbing the scrollbar (pointer lands on the scroller itself, not its content)
          if (e.target === e.currentTarget) userScrollingRef.current = true;
        }}
        onPointerUp={() => {
          userScrollingRef.current = false;
        }}
        onPointerCancel={() => {
          userScrollingRef.current = false;
        }}
        onTouchStart={() => {
          userScrollingRef.current = true;
        }}
        onTouchEnd={() => {
          userScrollingRef.current = false;
        }}
        onKeyDown={(e) => {
          if (['PageUp', 'Home', 'ArrowUp'].includes(e.key)) stopFollowingByUser();
        }}
        style={{
          scrollbarGutter: 'stable both-edges',
        }}
        className={`relative z-10 flex-1 overflow-y-auto composited-scroll ${compactPadding ? 'px-4' : 'px-6'}`}
      >
        <div ref={contentRef} className="min-h-full chat-column-width py-6">
          {!session ? (
            <div className="min-h-[68vh] flex flex-col items-center justify-center">
              {/* Clean selection card with Chud + "Nothing Ever compiles" board perched on top-left */}
              <div className="relative w-full max-w-[360px] mt-32">
                <img
                  src="./chud-board.png"
                  alt="Nothing Ever compiles"
                  className="w-[280px] h-auto object-contain absolute -top-[155px] left-1 drop-shadow-[0_8px_20px_rgba(0,0,0,0.65)] pointer-events-none select-none"
                />

                <div
                  style={{ backgroundColor: 'color-mix(in srgb, var(--surface-bg) 92%, #000)' }}
                  className="rounded-xl border border-white/[0.12] shadow-2xl overflow-hidden backdrop-blur-xl divide-y divide-white/[0.07]"
                >
                  {/* Recent / Saved Projects Picker (including No folder) */}
                  <div className="p-2 space-y-0.5 max-h-[200px] overflow-y-auto">
                    <button
                      type="button"
                      onClick={() => onSelectDraftProject(null)}
                      className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-left text-[14px] transition-colors ${
                        selectedDraftProjectId === null
                          ? 'bg-white/[0.11] text-white font-medium'
                          : 'text-slate-300 hover:bg-white/[0.06] hover:text-white'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Monitor className="w-4 h-4 text-slate-400 shrink-0" />
                        <span className="truncate">No folder</span>
                      </span>
                      {selectedDraftProjectId === null && (
                        <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                      )}
                    </button>

                    {projects.map((p) => {
                      const isPicked = p.id === selectedDraftProjectId;
                      const label = getProjectDisplayName(p);
                      return (
                        <div
                          key={p.id}
                          className={`group flex items-center gap-1 rounded-lg transition-colors ${
                            isPicked
                              ? 'bg-white/[0.11] text-white font-medium'
                              : 'text-slate-300 hover:bg-white/[0.06] hover:text-white'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => onSelectDraftProject(p.id)}
                            className="flex-1 min-w-0 flex items-center justify-between gap-2 px-2.5 py-2 text-left text-[14px]"
                            title={`${label}\n${p.path}`}
                          >
                            <span className="flex items-center gap-2.5 min-w-0">
                              <Folder className="w-4 h-4 text-slate-400 shrink-0" />
                              <span className="truncate">{label}</span>
                            </span>
                            {isPicked && (
                              <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                            )}
                          </button>
                          {onRenameProject && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onRenameProject(p);
                              }}
                              className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1.5 mr-1 rounded-md hover:bg-white/10 text-slate-400 hover:text-white transition-opacity shrink-0"
                              title="Rename project (display only)"
                              aria-label={`Rename ${label}`}
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* Quick Actions */}
                  <div className="p-2 space-y-0.5 text-[13.5px]">
                    <button
                      type="button"
                      onClick={onAddProject}
                      className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-slate-300 hover:bg-white/[0.06] hover:text-white transition-colors"
                    >
                      <FolderOpen className="w-4 h-4 text-slate-400 shrink-0" />
                      <span>Choose a folder to work in</span>
                    </button>
                    {onNewProject && (
                      <button
                        type="button"
                        onClick={onNewProject}
                        className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-slate-300 hover:bg-white/[0.06] hover:text-white transition-colors"
                      >
                        <FolderPlus className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
                        <span>New project</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={onOpenImportClaude}
                      className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-slate-300 hover:bg-white/[0.06] hover:text-white transition-colors"
                    >
                      <Download className="w-4 h-4 text-amber-300 shrink-0" />
                      <span>Import existing sessions (Claude, GPT, Gemini)</span>
                    </button>
                    <button
                      type="button"
                      onClick={onOpenThemes}
                      className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-slate-300 hover:bg-white/[0.06] hover:text-white transition-colors"
                    >
                      <Palette className="w-4 h-4 shrink-0" style={{ color: 'var(--accent-secondary)' }} />
                      <span>Customize theme &amp; wallpaper</span>
                    </button>
                  </div>
                </div>

                {nothingConnected && (
                  <div className="mt-3 p-3 rounded-xl bg-amber-500/10 border border-amber-400/25 text-[12px] text-amber-100 space-y-2">
                    <div className="font-medium text-amber-200">
                      Connect an AI provider to start chatting
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {([['claude', 'Claude Code'], ['antigravity', 'Antigravity'], ['codex', 'Codex']] as const).map(
                        ([provider, name]) => {
                          const signedOut = statusMap.get(provider)?.connection?.state === 'signed_out';
                          const primary = provider === 'claude';
                          return (
                            <button
                              key={provider}
                              type="button"
                              onClick={() => void handleInstallProvider(provider, signedOut ? 'login' : 'install')}
                              style={primary ? { backgroundColor: 'var(--accent)' } : undefined}
                              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-[11.5px] ${
                                primary
                                  ? 'font-semibold text-primary-foreground hover:opacity-90 transition-opacity'
                                  : 'bg-white/[0.08] hover:bg-white/[0.15] border border-white/10 font-medium text-white transition-colors'
                              }`}
                            >
                              <Terminal className="w-3.5 h-3.5" />
                              <span>{signedOut ? `Sign in to ${name}` : `Install ${name}`}</span>
                            </button>
                          );
                        }
                      )}
                    </div>
                    {setupNotice && (
                      <div
                        className={`text-[11px] ${
                          setupNotice.isError ? 'text-rose-200' : 'text-emerald-200'
                        }`}
                      >
                        {setupNotice.text}
                      </div>
                    )}
                  </div>
                )}

                {sendingError && (
                  <div className="mt-3 p-2.5 rounded-lg bg-rose-500/15 border border-rose-500/30 text-[12px] text-rose-200">
                    {sendingError}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              {/* Quick Sub-Sessions Bar if this parent has child sessions (with showSubagentActivity) */}
              {realChildSessions.length > 0 && (
                <div className="mb-4 p-2.5 rounded-lg bg-white/[0.04] border border-white/[0.08] space-y-1.5">
                  <div className="text-[11px] uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                    <GitBranch className="w-3 h-3" style={{ color: 'var(--accent)' }} />
                    <span>Sub-sessions ({realChildSessions.length})</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {realChildSessions.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => stableOpenChildSession(c.id)}
                        className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.13] text-[12px] text-slate-200 border border-white/[0.07]"
                      >
                        {c.status === 'running' ? (
                          <Loader2 className="w-3 h-3 animate-spin text-brand-400" />
                        ) : (
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${
                              c.provider === 'claude'
                                ? 'bg-amber-400'
                                : c.provider === 'antigravity'
                                  ? 'bg-cyan-400'
                                  : c.provider === 'codex'
                                    ? 'bg-emerald-400'
                                    : 'bg-indigo-400'
                            }`}
                          />
                        )}
                        <span className="truncate max-w-[200px]">{c.title}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Provider signed out or missing: the chat stays readable, with the step that reconnects it */}
              {currentProviderStatus && connectionNotice && (
                <div className="mb-4 p-3 rounded-lg bg-amber-500/10 border border-amber-400/30 text-[12px] text-amber-200 flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                  <div className="space-y-1.5 flex-1 min-w-0">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">{connectionNotice.text}</span>
                      <button
                        type="button"
                        onClick={() => void handleInstallProvider(currentProviderStatus.provider, connectionNotice.action)}
                        style={{ backgroundColor: 'var(--accent)' }}
                        className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11.5px] font-semibold text-primary-foreground hover:opacity-90 transition-opacity shrink-0"
                      >
                        {currentProviderStatus.provider === 'ollama' ? (
                          <ExternalLink className="w-3 h-3" />
                        ) : (
                          <Terminal className="w-3 h-3" />
                        )}
                        <span>{connectionNotice.actionLabel}</span>
                      </button>
                    </div>
                    {setupNotice?.provider === currentProviderStatus.provider ? (
                      <div
                        className={`text-[11px] ${
                          setupNotice.isError ? 'text-rose-200' : 'text-emerald-200'
                        }`}
                      >
                        {setupNotice.text}
                      </div>
                    ) : connectionNotice.action === 'login' ? null : (
                      <div className="text-[11px] text-amber-100/80">
                        Chud Code will auto-detect it when you switch back. Manual command:{' '}
                        <span className="font-mono select-all">{currentProviderStatus.installHint}</span>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {session.messagesLoaded === false && loadFailed ? (
                <div role="alert" className="py-16 flex items-center justify-center gap-3 text-[13px] text-rose-200">
                  <span>Couldn&apos;t load this conversation.</span>
                  <button
                    type="button"
                    onClick={() => onRetryLoad?.(session.id)}
                    className="px-2 py-0.5 rounded bg-white/[0.08] hover:bg-white/[0.16] text-[12px] text-slate-100"
                  >
                    Retry
                  </button>
                </div>
              ) : session.messagesLoaded === false ? (
                <div className="py-16 flex items-center justify-center gap-2 text-[13px] text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin text-slate-400" />
                  <span>Loading conversation…</span>
                </div>
              ) : session.messages.length === 0 ? (
                emptyState ? (
                  <>{emptyState}</>
                ) : (
                <div className="py-16 text-center space-y-3">
                  <Terminal className="w-8 h-8 mx-auto text-slate-500" />
                  <p className="text-[15px] text-slate-300 font-medium">
                    Ready in <span className="text-white">{getProjectDisplayName(project)}</span>
                  </p>
                  <p className="text-[13.5px] text-slate-400 max-w-md mx-auto">
                    Send a prompt below. Any subagents spawned by the CLI will automatically appear in the Subagents panel.
                  </p>
                </div>
                )
              ) : (
                <ChatTranscript
                  // Own key namespace: a sibling (AutoResumeBanner) is keyed by the bare session id, and a
                  // duplicate key made React remount the transcript on every render (typing) and leave the
                  // old copy's DOM behind.
                  key={`transcript:${session.id}`}
                  messages={session.messages}
                  importedFromClaude={session.importedFromClaude}
                  isRunning={session.status === 'running'}
                  sessionStatus={session.status}
                  baseDir={session.cwd || project?.path}
                  projectRoot={project?.path}
                  subagentChildren={subagentChildren}
                  subagentCtx={subagentCtx}
                  onSelectSession={stableOpenChildSession}
                  onZoomImage={openLightbox}
                  onOpenFilePath={stableOpenFilePath}
                  onOpenDiffFilePath={stableOpenDiffFilePath}
                  activeMatchMessageId={findOpen ? activeFindMatch?.messageId ?? null : null}
                  matchingMessageIds={findOpen ? findResult?.matchingMessageIds : undefined}
                  scrollToMessageRequest={scrollToMessageRequest}
                  findQuery={findOpen ? findQuery : ''}
                  findTarget={findOpen ? findTarget : null}
                />
              )}

              {orphanSubagents.length > 0 && (
                <SubagentCtx.Provider value={subagentCtx}>
                  {orphanSubagents.map((c) => (
                    <ErrorBoundary key={c.id} label="subagent card">
                      <SubagentCard child={c} subagents={subagentChildren} />
                    </ErrorBoundary>
                  ))}
                </SubagentCtx.Provider>
              )}

              {/* Live activity block: background tasks, plus running sub-sessions with showSubagentActivity */}
              {(runningRealSubagents.length > 0 || runningBackgroundTasks.length > 0) && (
                <BackgroundActivityBlock
                  subagents={runningRealSubagents}
                  tasks={runningBackgroundTasks}
                  onSelectSession={stableOpenChildSession}
                />
              )}

              <AutoResumeBanner key={session.id} session={session} />

              {session.roadmapTask?.role === 'worker' && session.projectId && !readOnly && (
                <ReviewStatusCard
                  key={`review:${session.projectId}:${session.roadmapTask.id}:${session.id}`}
                  projectId={session.projectId}
                  taskId={session.roadmapTask.id}
                  workerId={session.id}
                  workerRunning={session.status === 'running'}
                  activeReviewerIds={childSessions.filter(c => c.roadmapTask?.role === 'reviewer' && sessionActivity(c, false) === 'active').map(c => c.id)}
                  collaborative={project?.gitWorkflowMode === 'collaborative-pr'}
                  onOpenReview={stableOpenChildSession}
                />
              )}

              {/* 1-Click Rate-Limit Handoff Banner */}
              {session.status === 'rate_limited' && availableFallbacks.length > 0 && onQuickHandoff && (
                <div className="my-4 p-3.5 rounded-xl bg-amber-500/10 border border-amber-400/30 space-y-2.5">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-[13.5px] font-semibold text-amber-100">
                        Rate limit hit — continue seamlessly on another CLI
                      </div>
                      <div className="text-[12.5px] text-amber-200/80">
                        Packages your current git diff, branch, and recent turns into a nested sub-session.
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pl-6">
                    {availableFallbacks.map((fb) => (
                      <button
                        key={fb.provider}
                        type="button"
                        disabled={handoffBusy !== null}
                        onClick={async () => {
                          setHandoffBusy(fb.provider);
                          try {
                            await onQuickHandoff(
                              fb.provider,
                              'The previous provider hit a usage/rate limit mid-task. Pick up cleanly where it left off.'
                            );
                          } finally {
                            setHandoffBusy(null);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-400/20 hover:bg-amber-400/30 border border-amber-300/35 text-[12.5px] font-medium text-white transition-colors disabled:opacity-50"
                      >
                        {handoffBusy === fb.provider ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <ArrowRightLeft className="w-3.5 h-3.5 text-amber-300" />
                        )}
                        <span>Continue in {fb.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {sendingError && (
                <div className="my-3 p-3 rounded-lg bg-rose-500/15 border border-rose-500/30 text-[12.5px] text-rose-200">
                  {sendingError}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Bottom Floating Composer Bar (hidden for read-only provider-native subagents) */}
      <div
        ref={composerBarRef}
        style={
          centerInWindow
            ? {
                paddingRight: `calc(${compactPadding ? '1rem' : '1.5rem'} + var(--chat-center-extra-right, 0px))`,
              }
            : undefined
        }
        className={`relative z-20 ${compactPadding ? 'px-4 pb-3 pt-1.5' : 'px-6 pb-4 pt-2'}`}
      >
        {session && showJumpToBottom && (
          <div
            style={
              centerInWindow
                ? { left: 'calc(50% - var(--chat-center-extra-right, 0px) / 2)' }
                : undefined
            }
            className="absolute -top-10 left-1/2 -translate-x-1/2 z-30"
          >
            <button
              type="button"
              onClick={jumpToBottom}
              className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-popover/90 hover:bg-muted border border-brand-400/35 hover:border-brand-400/60 text-[12px] text-foreground shadow-lg backdrop-blur-md transition-colors"
            >
              <ArrowDown className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
              <span>Jump to bottom</span>
            </button>
          </div>
        )}
        {/* Claude-Code-style interactive confirmation / plan approval / question card */}
        {pendingConfirmation && onRespondConfirmation && (
          <ConfirmCard key={pendingConfirmation.id} request={pendingConfirmation} onRespond={onRespondConfirmation} />
        )}

        {readOnly ? (
          <div className="chat-column-width flex items-center justify-between gap-2 rounded-2xl border border-border bg-background/60 px-3.5 py-2.5 text-xs text-muted-foreground shadow-lg backdrop-blur-md">
            <span className="flex items-center gap-2 min-w-0">
              <Eye className="size-3.5 text-muted-foreground shrink-0" />
              <span className="truncate">
                Read-only provider subagent — message the parent thread to steer or follow up.
              </span>
            </span>
          </div>
        ) : (
        <>

        {/* Queued follow-up messages strip while agent is running */}
        {queuedMessages.length > 0 && (
          <div className="chat-column-width mb-2 rounded-xl border border-white/[0.11] bg-background/90 px-3 py-2 space-y-1.5">
            <div className="flex items-center justify-between text-[11.5px] text-slate-400">
              <span className="flex items-center gap-1.5 font-medium text-brand-300">
                <ListPlus className="w-3.5 h-3.5" />
                <span>Queued ({queuedMessages.length}) — sends automatically when turn finishes</span>
              </span>
              {onClearQueue && (
                <button
                  type="button"
                  onClick={onClearQueue}
                  className="text-slate-400 hover:text-white text-[11px]"
                >
                  Clear all
                </button>
              )}
            </div>
            <div className="space-y-1 max-h-24 overflow-y-auto">
              {queuedMessages.map((qm, idx) => (
                <div
                  key={qm.id}
                  className="flex items-center justify-between gap-2 px-2.5 py-1 rounded-lg bg-white/[0.05] text-[12.5px] text-slate-200"
                >
                  <span className="truncate flex-1">
                    <span className="text-slate-500 font-mono mr-1.5">{idx + 1}.</span>
                    {qm.prompt || `(${qm.attachments?.length || 0} attachment)`}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    {onSendQueuedNow && (
                      <button
                        type="button"
                        onClick={() => onSendQueuedNow(qm.id)}
                        className="flex items-center gap-1 px-2 py-0.5 rounded bg-brand-500/20 hover:bg-brand-500/35 border border-brand-400/30 text-[11px] font-medium text-brand-200 transition-colors"
                        title="Interrupt current turn and send this message now"
                      >
                        <ArrowUp className="w-3 h-3" />
                        <span>Send now</span>
                      </button>
                    )}
                    {onRemoveQueuedMessage && (
                      <button
                        type="button"
                        onClick={() => onRemoveQueuedMessage(qm.id)}
                        className="p-0.5 rounded hover:bg-white/10 text-slate-400 hover:text-white"
                        title="Remove from queue"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <ChatComposer
          composerRef={composerRef}
          sessionId={session?.id}
          sessionStatus={session?.status}
          sessionProvider={session?.provider}
          sessionModel={session?.model}
          sessionEffort={session?.effort}
          sessionUltracode={session?.ultracode}
          sessionPermissionMode={session?.permissionMode}
          sessionClaudeAccountId={session?.claudeAccountId}
          claudeAccountLocked={Boolean(session && !canChangeClaudeAccount(session))}
          claudeAccounts={settings.claudeAccounts}
          defaultClaudeAccountId={settings.defaultClaudeAccountId}
          sessionCodexEffort={session?.codexEffort}
          sessionCodexServiceTier={session?.codexServiceTier}
          sessionCodexFullAccess={session?.codexFullAccess}
          projectPath={project?.path}
          selectedDraftProjectId={selectedDraftProjectId}
          voiceSettings={settings.voiceDictation}
          lastUsedCodexEffort={settings.lastUsedCodexEffort}
          lastCodexEffortLevel={settings.lastCodexEffortLevel}
          lastUsedCodexServiceTier={settings.lastUsedCodexServiceTier}
          statusMap={statusMap}
          ollamaModels={ollamaModels}
          contextSkills={stableContextSkills}
          defaultDraftConfig={defaultDraftConfig}
          claudeOnly={claudeOnly}
          isSplitPane={isSplitPane}
          isFocusedPane={isFocusedPane}
          externalAttachments={externalAttachments}
          onConsumeExternalAttachments={stableConsumeExternalAttachments}
          externalPromptInsert={externalPromptInsert}
          onPromptChange={stablePromptChange}
          availableFallbacks={availableFallbacks}
          onSendMessage={stableSendMessage}
          onQueueMessage={stableQueueMessage}
          onStartNewFromDraft={stableStartNewFromDraft}
          onStopSession={stableStopSession}
          onUpdateConfig={stableUpdateConfig}
          onRememberDefaults={stableRememberDefaults}
          onQuickHandoff={stableQuickHandoff}
          onOpenHandoffModal={stableOpenHandoffModal}
          onCompactSession={stableCompactSession}
          onClearSession={stableClearSession}
          onToggleSplit={stableToggleSplit}
          onToggleBrowser={stableToggleBrowser}
          onRelaunchApp={stableRelaunchApp}
          onAnnotateImage={stableAnnotateImage}
          onOpenLightbox={openLightbox}
          onSendingError={setSendingError}
          onBeforeSubmitScroll={scrollToBottomOnSubmit}
        />
        </>
        )}
      </div>
      {/* Fallback click-to-zoom Image Lightbox when ChatCanvas is rendered standalone */}
      {localLightbox && (
        <ImageLightboxModal
          target={localLightbox}
          onClose={() => setLocalLightbox(null)}
          onAnnotate={onAnnotateImage}
          onCompare={onCompareImage}
        />
      )}
    </main>
  );
};

/** Memoised: a session update elsewhere (or an unrelated App state change) leaves this pane alone. */
export const ChatCanvas = React.memo(ChatCanvasInner);
