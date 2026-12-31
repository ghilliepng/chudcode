import React, { createContext, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { RemotePairPrompt } from './components/RemotePairPrompt';
import { SessionApprovalCard } from './components/SessionApprovalCard';
import { InterruptedChatsCard } from './components/InterruptedChatsCard';
import { FinishedToasts, type FinishedToastItem, type FinishedToastKind } from './components/FinishedToasts';
import { addConfirmation, removeConfirmation } from '../shared/confirmationQueue';
import {
  ArrowRightLeft,
  Columns2,
  Download,
  FolderTree,
  GitPullRequest,
  Globe,
  House,
  MoreVertical,
  RotateCw,
  Search,
  Settings,
  Smartphone,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  AutoUpdateStatus,
  ChatFileAttachment,
  ConfirmationDecision,
  ConnectorInfo,
  DotsState,
  EffortLevel,
  GitInfo,
  PendingConfirmationRequest,
  PermissionMode,
  Project,
  ProviderId,
  ProviderStatus,
  RemoteControlStatus,
  Session,
  SessionContextBreakdown,
  SessionTriagePatch,
  UsageAnalyticsResponse,
  UsageLedgerEntry,
} from '../shared/types';
import {
  applyThemeCssVars,
  buildInitialSettingsFromCache,
  readCachedAppearance,
  readCachedDraftContext,
  readCachedProviderStatuses,
  readCachedUsageSummary,
  writeCachedAppearance,
  writeCachedDraftContext,
  writeCachedProviderStatuses,
  writeCachedUsageSummary,
} from './utils/startupCache';
import { useWallpaperTheme } from './utils/useWallpaperTheme';
import { scheduleAfterPaint } from './utils/afterPaint';
import { isWindowHidden, subscribeWindowVisibility } from './utils/windowVisibility';
import { Sidebar } from './components/Sidebar';
import { ThemeBackdrop } from './components/ThemeBackdrop';
import { ChatCanvas, type QueuedPromptItem } from './components/ChatCanvas';
import { InspectorPanel } from './components/InspectorPanel';
import { FIND_BAR_SLOT_ID } from './components/findBarSlot';
import { LineageAgentPanel } from './components/LineageAgentPanel';
import { InlineTitleInput } from './components/InlineTitleInput';
import { NewProjectModal } from './components/NewProjectModal';
import { RenameProjectModal } from './components/RenameProjectModal';
import { LaunchExecutableDialog } from './components/LaunchExecutableDialog';
import { requestExecutableLaunch } from './utils/launchExecutableRequest';
import { GitActionConfirmModal, type GitActionConfirmTarget } from './components/GitActionConfirmModal';
import type { GitActionMode, GitPrLookupResult, ProjectGitWorkflowMode } from '../shared/gitActions';
import { getProjectDisplayName } from '../shared/projectName';
import type { DockTab } from './components/DockPanel';
import type { CompareImageItem } from './components/ImageCompareModal';
import { ImageLightboxModal, type LightboxImageTarget } from './components/ImageLightboxModal';
import { collectImageGallery } from './components/imageGallery';
import { COMPARE_IMAGES_EVENT, type CompareImagesDetail } from './components/MarkdownView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { DotsFloatingWidget } from './components/DotsFloatingWidget';
import { DotIcon } from './components/DotIcon';
import { DOTS_VIEW_TITLE, dotDisplayName } from '../shared/dotsUi';
import { lazyChunk } from './utils/lazyChunk';
import { shareSession, upsertSession } from './utils/sessionShare';
import { useStableArray, useStableHandler } from './utils/reactHooks';
import { useSidebarSessions } from './utils/sidebarSessions';
import { useLineageSessions } from './utils/lineageSessions';
import { contextTurnMarkerOf } from '../shared/contextTurn';
import { hasRunningBackgroundTask, resolveRootThreadId } from '../shared/threadList';
import { buildLineageTree } from '../shared/lineage';
import {
  isProviderConfirmed,
  isProviderDisconnected,
  isProviderOffered,
  pickDraftModel,
  primaryOfferedProviderSet,
} from '../shared/providerAvailability';
import { resolveVoiceSettings } from '../shared/voice';
import { sessionActivityWithDescendants } from '../shared/roadmapSession';
import {
  LOCAL_ENVIRONMENT_ID,
  RoadmapHostProvider,
  type EmbeddedChatOptions,
  type EnvironmentProject,
  type RoadmapHostValue,
  type RoadmapProviderId,
  type RoadmapThreadShell,
} from './components/roadmap/roadmapHost';
import { hiddenPmChats, readPmThreads, readShowPmChats, usePmThreads, useShowPmChats } from './components/roadmap/pmVisibility';

const EMPTY_PROJECT_GROUPS: NonNullable<AppSettings['projectGroups']> = [];
const EMPTY_STRING_ARRAY: string[] = [];

interface EmbeddedRoadmapChatCtxValue {
  readonly sessions: Session[];
  readonly projects: Project[];
  readonly settings: AppSettings;
  readonly providerStatuses: ProviderStatus[];
  readonly ollamaModels: string[];
  readonly queuedBySession: Record<string, QueuedPromptItem[]>;
  readonly pendingConfirmations: Record<string, PendingConfirmationRequest[]>;
  readonly loadFailedIds: Record<string, boolean>;
  readonly defaultDraftConfig: {
    provider: ProviderId;
    model: string;
    effort: EffortLevel;
    permissionMode: PermissionMode;
    codexEffort?: string;
    codexServiceTier?: 'fast' | 'default';
    codexFullAccess?: boolean;
  };
  readonly embeddedChatIdRef: React.MutableRefObject<string | null>;
  readonly onEmbeddedChatActive: (sid: string | null, expectedPrev?: string) => void;
  readonly ensureSessionLoaded: (sid: string) => void;
  readonly noopSelectDraft: (projectId: string | null) => void;
  readonly openRenameProject: (project: Project) => void;
  readonly handleRespondConfirmation: (decision: ConfirmationDecision) => void;
  readonly embeddedOpenInMain: (sid: string) => void;
  readonly embeddedSend: (prompt: string, overrides: any) => Promise<void>;
  readonly embeddedQueue: (item: Omit<QueuedPromptItem, 'id'>) => void;
  readonly embeddedRemoveQueued: (qid: string) => void;
  readonly embeddedSendQueuedNow: (qid: string) => void;
  readonly embeddedClearQueue: () => void;
  readonly stableStartNewFromDraft: (prompt: string, overrides: any) => Promise<void>;
  readonly embeddedStop: () => void;
  readonly embeddedUpdateConfig: (patch: any) => void;
  readonly rememberDefaults: (patch: any) => void;
  readonly stableAddProject: () => void;
  readonly openImportClaude: () => void;
  readonly openThemes: () => void;
  readonly embeddedOpenFilePath: (fp: string) => void;
  readonly embeddedCompact: () => Promise<void>;
  readonly embeddedClear: () => Promise<void>;
  readonly annotateImage: (src: string, caption?: string) => void;
  readonly stableCompareImage: (src: string, caption?: string) => void;
  readonly openLightbox: (src: string, caption?: string, filePath?: string) => void;
}

const EmbeddedRoadmapChatContext = createContext<EmbeddedRoadmapChatCtxValue | null>(null);

/**
 * Isolated subscriber for the embedded PM chat inside RoadmapPmPane so streaming chunks in any
 * session never invalidate RoadmapHostProvider or re-render RoadmapPage / TaskDependencyMap.
 */
const EmbeddedRoadmapChat: React.FC<{
  readonly sessionId: string;
  readonly opts: EmbeddedChatOptions;
}> = React.memo(function EmbeddedRoadmapChat({ sessionId, opts }) {
  const ctx = useContext(EmbeddedRoadmapChatContext);
  const onEmbeddedChatActive = ctx?.onEmbeddedChatActive;
  useEffect(() => {
    if (!onEmbeddedChatActive) return;
    onEmbeddedChatActive(sessionId);
    return () => onEmbeddedChatActive(null, sessionId);
  }, [onEmbeddedChatActive, sessionId]);
  if (!ctx) return null;
  const sess = ctx.sessions.find((s) => s.id === sessionId);
  if (!sess) return null;
  ctx.embeddedChatIdRef.current = sessionId;
  if (sess.messagesLoaded === false) queueMicrotask(() => ctx.ensureSessionLoaded(sessionId));
  const proj = ctx.projects.find((p) => p.id === sess.projectId) || null;
  return (
    <ErrorBoundary label="PM chat" className="m-3 self-start flex-1">
      <ChatCanvas
        projects={ctx.projects}
        selectedDraftProjectId={null}
        onSelectDraftProject={ctx.noopSelectDraft}
        onRenameProject={ctx.openRenameProject}
        project={proj}
        session={sess}
        parentSession={null}
        childSessions={EMPTY_SESSIONS}
        settings={ctx.settings}
        wallpaperDataUrl={null}
        providerStatuses={ctx.providerStatuses}
        ollamaModels={ctx.ollamaModels}
        queuedMessages={ctx.queuedBySession[sessionId] || EMPTY_QUEUE}
        pendingConfirmation={ctx.pendingConfirmations[sessionId]?.[0] || null}
        onRespondConfirmation={ctx.handleRespondConfirmation}
        isSplitPane
        isFocusedPane
        loadFailed={Boolean(ctx.loadFailedIds[sessionId])}
        onRetryLoad={ctx.ensureSessionLoaded}
        onSelectSession={ctx.embeddedOpenInMain}
        onSendMessage={ctx.embeddedSend}
        onQueueMessage={ctx.embeddedQueue}
        onRemoveQueuedMessage={ctx.embeddedRemoveQueued}
        onSendQueuedNow={ctx.embeddedSendQueuedNow}
        onClearQueue={ctx.embeddedClearQueue}
        onStartNewFromDraft={ctx.stableStartNewFromDraft}
        onStopSession={ctx.embeddedStop}
        onUpdateConfig={ctx.embeddedUpdateConfig}
        onRememberDefaults={ctx.rememberDefaults}
        defaultDraftConfig={ctx.defaultDraftConfig}
        onAddProject={ctx.stableAddProject}
        onOpenImportClaude={ctx.openImportClaude}
        onOpenThemes={ctx.openThemes}
        onOpenFilePath={ctx.embeddedOpenFilePath}
        onCompactSession={ctx.embeddedCompact}
        onClearSession={ctx.embeddedClear}
        onAnnotateImage={ctx.annotateImage}
        onCompareImage={ctx.stableCompareImage}
        onOpenLightbox={ctx.openLightbox}
        externalPromptInsert={opts.promptInsert}
        onPromptChange={opts.onPromptChange}
        showSubagentActivity
        hideTopBar
      />
    </ErrorBoundary>
  );
});

// Modals load on first open (each is only mounted while open)
const SettingsModal = lazyChunk(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal }))
);
const ImportClaudeModal = lazyChunk(() =>
  import('./components/ImportClaudeModal').then((m) => ({ default: m.ImportClaudeModal }))
);
const UsageDashboardModal = lazyChunk(() =>
  import('./components/UsageDashboardModal').then((m) => ({ default: m.UsageDashboardModal }))
);
const ImageAnnotateModal = lazyChunk(() =>
  import('./components/ImageAnnotateModal').then((m) => ({ default: m.ImageAnnotateModal }))
);
const ImageCompareModal = lazyChunk(() =>
  import('./components/ImageCompareModal').then((m) => ({ default: m.ImageCompareModal }))
);

// Panels that start closed also load on first use (the dock pulls in the in-app browser and viewers)
const CommandPalette = lazyChunk(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);
const DockPanel = lazyChunk(() => import('./components/DockPanel').then((m) => ({ default: m.DockPanel })));
const FileBrowserPane = lazyChunk(() =>
  import('./components/FileBrowserPane').then((m) => ({ default: m.FileBrowserPane }))
);
// Home screen: the Roadmap dashboard (shown when no chat is open)
const RoadmapPage = lazyChunk(() =>
  import('./components/roadmap/RoadmapPage').then((m) => ({ default: m.RoadmapPage }))
);
const PullRequestsPage = lazyChunk(() =>
  import('./components/pullRequests/PullRequestsPage').then((m) => ({ default: m.PullRequestsPage }))
);
const BrowserPane = lazyChunk(() =>
  import('./components/BrowserPane').then((m) => ({ default: m.BrowserPane }))
);

const EMPTY_QUEUE: QueuedPromptItem[] = [];
const EMPTY_SESSIONS: Session[] = [];
const noopSelectDraft = (_projectId: string | null) => {};
const RELOAD_ACTIVE_SESSION_KEY = 'chudcode.reloadActiveSessionId';
const RELOAD_SPLIT_SESSION_KEY = 'chudcode.reloadSplitSessionId';

/** Apply buffered session updates (in arrival order) to a session list. */
function applyPendingSessions(list: Session[], pending: Map<string, Session>): Session[] {
  let out = list;
  for (const s of pending.values()) out = upsertSession(out, s);
  return out;
}

/** Length lastMessagePreview.content is cut to in electron/store.ts. */
const PREVIEW_MAX_CHARS = 280;

function looksLikeNeedsUserInput(session?: Session): boolean {
  if (!session) return false;
  if (session.status === 'rate_limited') return true;
  const lastAssistant = [...session.messages]
    .reverse()
    .find((m) => m.role === 'assistant' && !m.isError);
  const tailPreview = !lastAssistant ? session.lastAssistantPreview || '' : '';
  const rawContent =
    lastAssistant?.content ||
    tailPreview ||
    (session.messages.length === 0 &&
    session.lastMessagePreview?.role === 'assistant' &&
    !session.lastMessagePreview.isError
      ? session.lastMessagePreview.content
      : '');
  if (!rawContent) return false;
  // lastMessagePreview keeps only the first 280 chars (see electron/store.ts): when it's cut off, its
  // end isn't the reply's end, so don't guess from it (lastAssistantPreview already holds the tail).
  if (!lastAssistant && !tailPreview && rawContent.length >= PREVIEW_MAX_CHARS) return false;
  // Strip fenced code blocks before inspecting the tail of the assistant's reply
  const cleaned = rawContent
    .replace(/```[\s\S]*?```/g, '')
    .trim();
  if (!cleaned) return false;
  const tail = cleaned.slice(-360);
  const lines = tail
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1] || '';
  if (/\?\s*[\)"'\]]*$/.test(lastLine)) return true;
  if (
    /\b(would you like|do you want|should i|which (one|option|approach)|let me know|please confirm|want me to|ready to proceed|how would you like|waiting for your)\b/i.test(
      tail
    )
  ) {
    return true;
  }
  return false;
}

export default function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [sessions, setSessionsState] = useState<Session[]>([]);
  const [stateHydrated, setStateHydrated] = useState(false);
  const loadedSessionOrderRef = useRef<string[]>([]);
  const loadingSessionIdsRef = useRef<Set<string>>(new Set());
  const hydratingFullIdsRef = useRef<Set<string>>(new Set());
  // Live `session-updated` events are buffered (latest per session) and applied once per frame;
  // sessionsRef is still updated synchronously on arrival.
  const pendingSessionsRef = useRef<Map<string, Session>>(new Map());
  const sessionFlushRef = useRef<{ raf: number; timer: number } | null>(null);
  const flushPendingSessions = useCallback(() => {
    const handle = sessionFlushRef.current;
    if (handle) {
      cancelAnimationFrame(handle.raf);
      window.clearTimeout(handle.timer);
      sessionFlushRef.current = null;
    }
    const pending = pendingSessionsRef.current;
    if (pending.size === 0) return;
    pendingSessionsRef.current = new Map();
    setSessionsState((prev) => applyPendingSessions(prev, pending));
  }, []);
  const scheduleSessionFlush = useCallback(() => {
    if (sessionFlushRef.current) return;
    // rAF normally; the timer keeps updates flowing while the window is hidden (no frames)
    sessionFlushRef.current = {
      raf: requestAnimationFrame(() => flushPendingSessions()),
      timer: window.setTimeout(() => flushPendingSessions(), 100),
    };
  }, [flushPendingSessions]);
  /** Any other session change first applies buffered live updates, so ordering is unchanged. */
  const setSessions = useCallback(
    (action: React.SetStateAction<Session[]>) => {
      flushPendingSessions();
      setSessionsState(action);
    },
    [flushPendingSessions]
  );
  useEffect(() => () => {
    const handle = sessionFlushRef.current;
    if (handle) {
      cancelAnimationFrame(handle.raf);
      window.clearTimeout(handle.timer);
    }
  }, []);
  const [ledger, setLedger] = useState<UsageLedgerEntry[]>([]);
  const [settings, setSettings] = useState<AppSettings>(() => buildInitialSettingsFromCache());
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [splitSessionId, setSplitSessionId] = useState<string | null>(null);
  const [lineagePanelSessionId, setLineagePanelSessionId] = useState<string | null>(null);
  const [lineagePanelHistory, setLineagePanelHistory] = useState<string[]>([]);
  const [focusedPane, setFocusedPane] = useState<'primary' | 'secondary'>('primary');
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null);
  const [providerStatuses, setProviderStatuses] = useState<ProviderStatus[]>(() => readCachedProviderStatuses());
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [connectors, setConnectors] = useState<ConnectorInfo[]>([]);
  const [gitInfo, setGitInfo] = useState<GitInfo | null>(null);
  const [gitPrStatus, setGitPrStatus] = useState<GitPrLookupResult | null>(null);
  const [gitPrLoading, setGitPrLoading] = useState(false);
  const [gitActionTarget, setGitActionTarget] = useState<GitActionConfirmTarget | null>(null);
  const gitPrReqIdRef = useRef(0);
  const [wallpaperDataUrl, setWallpaperDataUrl] = useState<string | null>(
    () => readCachedAppearance()?.wallpaperUrl ?? null
  );
  /** Video wallpaper that would not play: the theme background shows instead until another file is picked. */
  const [failedWallpaperUrl, setFailedWallpaperUrl] = useState<string | null>(null);
  const wallpaperPlayable = Boolean(wallpaperDataUrl) && wallpaperDataUrl !== failedWallpaperUrl;
  const [inspectorTab, setInspectorTab] = useState<'overview' | 'git'>('overview');
  const [requestedDiffFile, setRequestedDiffFile] = useState<{ path: string; nonce: number } | null>(null);
  const [settingsTab, setSettingsTab] = useState<'themes' | 'clis' | 'discord' | 'remote' | null>(null);
  const [remoteStatus, setRemoteStatus] = useState<RemoteControlStatus | null>(null);
  const [autoUpdateStatus, setAutoUpdateStatus] = useState<AutoUpdateStatus | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState<string | null>(null);
  const [importClaudeOpen, setImportClaudeOpen] = useState(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [renameProjectId, setRenameProjectId] = useState<string | null>(null);
  const renameProject = renameProjectId ? projects.find((p) => p.id === renameProjectId) || null : null;
  const applyRenamedProject = useCallback((updated: Project) => {
    setProjects((prev) =>
      prev.map((p) =>
        p.id === updated.id
          ? {
              ...p,
              name: updated.name,
              displayName: updated.displayName,
              gitWorkflowMode: updated.gitWorkflowMode,
            }
          : p
      )
    );
  }, []);
  const usageRefreshTimerRef = useRef<number | null>(null);
  const usageRefreshAtRef = useRef(0);
  const [usageDashboardOpen, setUsageDashboardOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);
  const overflowMenuRef = useRef<HTMLDivElement | null>(null);
  const [renamingBreadcrumb, setRenamingBreadcrumb] = useState(false);
  const [driftTrigger, setDriftTrigger] = useState(0);
  const [fileBrowserOpen, setFileBrowserOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('chudcode.fileBrowserOpen') === '1';
    } catch {
      return false;
    }
  });
  const [dockTabs, setDockTabs] = useState<DockTab[]>([]);
  const [activeDockTabId, setActiveDockTabId] = useState<string | null>(null);
  const [browserAgentAction, setBrowserAgentAction] = useState('');
  const [dotsOpen, setDotsOpen] = useState(false);
  const [dotsExpanded, setDotsExpanded] = useState(false);
  const [dotsState, setDotsState] = useState<DotsState>({
    mounted: false,
    visible: false,
    loading: false,
    hydrating: false,
    audible: false,
    onDotsPage: false,
    dotName: '',
    callStatus: 'unknown',
    muted: false,
    timerText: '',
    controls: { canStart: false, canMute: false, canEnd: false },
    url: 'https://chatgpt.com/dots',
    title: DOTS_VIEW_TITLE,
    canGoBack: false,
    canGoForward: false,
    embedFailed: false,
  });
  const dotsStateRef = useRef(dotsState);
  dotsStateRef.current = dotsState;
  // When an agent opens the in-app browser and the user has no browser tab open, the page loads in
  // this off-screen pane instead of taking over the dock. null = not created yet.
  const [agentBrowserMounted, setAgentBrowserMounted] = useState(false);
  const dockTabsRef = useRef<DockTab[]>([]);
  dockTabsRef.current = dockTabs;
  const [externalAttachments, setExternalAttachments] = useState<ChatFileAttachment[]>([]);
  const [externalPromptInsert, setExternalPromptInsert] = useState<{ text: string; nonce: number } | null>(null);
  const [paletteProjectFiles, setPaletteProjectFiles] = useState<string[]>([]);
  const [lightboxTarget, setLightboxTarget] = useState<LightboxImageTarget | null>(null);
  const appShellRef = useRef<HTMLDivElement | null>(null);
  const prevFocusBeforeLightboxRef = useRef<HTMLElement | null>(null);
  const [annotateTarget, setAnnotateTarget] = useState<{ src: string; name?: string } | null>(null);
  const [compareModal, setCompareModal] = useState<{
    before: CompareImageItem | null;
    after: CompareImageItem | null;
    gallery: CompareImageItem[];
  } | null>(null);
  const [usageSummary, setUsageSummary] = useState<UsageAnalyticsResponse | null>(() =>
    readCachedUsageSummary()
  );
  const [contextBreakdown, setContextBreakdown] = useState<SessionContextBreakdown | null>(() =>
    readCachedDraftContext()
  );
  const [contextLoading, setContextLoading] = useState(false);
  const contextReqIdRef = useRef(0);
  const prevContextSessionIdRef = useRef<string | null | undefined>(undefined);
  const activeSessionIdRef = useRef<string | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffTarget, setHandoffTarget] = useState<'antigravity' | 'claude' | 'ollama'>('antigravity');
  const [handoffAsSub, setHandoffAsSub] = useState(true);
  const [handoffNotes, setHandoffNotes] = useState('');
  const [queuedBySession, setQueuedBySession] = useState<Record<string, QueuedPromptItem[]>>({});
  const [unreadBySession, setUnreadBySession] = useState<
    Record<string, 'finished' | 'needs_input'>
  >({});
  /** In-app cards for chats that finished while another chat was open (oldest first). */
  const [finishedToasts, setFinishedToasts] = useState<FinishedToastItem[]>([]);
  /** Open permission requests per session, oldest first; each is answered by its own request id. */
  const [pendingConfirmations, setPendingConfirmations] = useState<
    Record<string, PendingConfirmationRequest[]>
  >({});
  /** Home (Roadmap dashboard) or Pull Requests view is shown while no chat is open, unless the user opened a new-chat draft. */
  const [homeOpen, setHomeOpen] = useState(true);
  const [pullRequestsOpen, setPullRequestsOpen] = useState(false);
  const [embeddedPmSessionId, setEmbeddedPmSessionId] = useState<string | null>(null);
  const embeddedPmSessionIdRef = useRef<string | null>(null);
  embeddedPmSessionIdRef.current = embeddedPmSessionId;
  const watchedSessionIdsRef = useRef<ReadonlySet<string>>(new Set());
  const ensureSessionLoadedRef = useRef<(sid: string | null) => void>(() => {});
  const [requestedPrProject, setRequestedPrProject] = useState<{ id: string; nonce: number } | null>(null);
  const [pullRequestsRefreshNonce, setPullRequestsRefreshNonce] = useState(0);
  const [pmThreads] = usePmThreads();
  const [showPmChats] = useShowPmChats();

  const queuedRef = useRef(queuedBySession);
  queuedRef.current = queuedBySession;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const providerStatusesRef = useRef(providerStatuses);
  providerStatusesRef.current = providerStatuses;
  const ollamaModelsRef = useRef(ollamaModels);
  ollamaModelsRef.current = ollamaModels;
  const sessionsRef = useRef(sessions);
  // Include live updates still waiting for the next frame, so readers always see the latest state
  sessionsRef.current =
    pendingSessionsRef.current.size > 0
      ? applyPendingSessions(sessions, pendingSessionsRef.current)
      : sessions;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const splitSessionIdRef = useRef<string | null>(null);
  splitSessionIdRef.current = splitSessionId;
  const lineagePanelSessionIdRef = useRef<string | null>(null);
  lineagePanelSessionIdRef.current = lineagePanelSessionId;
  const primarySessionIdRef = useRef<string | null>(null);
  primarySessionIdRef.current = activeSessionId;
  const autoHandoffTriggeredRef = useRef<Set<string>>(new Set());
  const suppressAutoQueueRef = useRef<Set<string>>(new Set());
  /** A queued message that wasn't sent (e.g. stopped while compacting first) goes back to the front of its queue. */
  const requeueUnsent = (sessionId: string, item: QueuedPromptItem) =>
    setQueuedBySession((prev) => ({ ...prev, [sessionId]: [item, ...(prev[sessionId] || [])] }));

  const defaultModelForProvider = useCallback(
    (prov: ProviderId): string => {
      if (prov === 'antigravity') return 'gemini-4-neon';
      if (prov === 'ollama') return ollamaModelsRef.current[0] || '';
      if (prov === 'gemini') return 'gemini-2.5-pro';
      return 'claude-sonnet-5-6';
    },
    []
  );

  const openBrowserTab = useCallback((url?: string, reuseExisting = false) => {
    setDockTabs((prev) => {
      if (reuseExisting) {
        const existing = prev.find((t) => t.kind === 'browser');
        if (existing) {
          setActiveDockTabId(existing.id);
          return prev;
        }
      }
      const id = `browser-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const initialUrl = url || 'https://www.google.com';
      let title = 'Browser';
      try {
        if (url) title = new URL(url).hostname.replace(/^www\./, '');
      } catch {
        // ignore
      }
      setActiveDockTabId(id);
      return [...prev, { id, kind: 'browser', title, initialUrl }];
    });
  }, []);

  // Once the user opens their own browser tab, it takes over as the agent's browser; drop the hidden one.
  useEffect(() => {
    if (agentBrowserMounted && dockTabs.some((t) => t.kind === 'browser')) setAgentBrowserMounted(false);
  }, [agentBrowserMounted, dockTabs]);

  const handleToggleBrowser = useCallback(() => {
    setDockTabs((prev) => {
      const active = prev.find((t) => t.id === activeDockTabId);
      if (active?.kind === 'browser') {
        const next = prev.filter((t) => t.id !== active.id);
        setActiveDockTabId(next[next.length - 1]?.id || null);
        return next;
      }
      const existing = prev.find((t) => t.kind === 'browser');
      if (existing) {
        setActiveDockTabId(existing.id);
        return prev;
      }
      const id = `browser-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setActiveDockTabId(id);
      return [...prev, { id, kind: 'browser', title: 'Browser', initialUrl: 'https://www.google.com' }];
    });
  }, [activeDockTabId]);

  const handleToggleFileBrowser = useCallback(() => {
    setFileBrowserOpen((open) => !open);
  }, []);

  const handleOpenHome = useStableHandler(() => {
    setActiveSessionId(null);
    setPullRequestsOpen(false);
    setHomeOpen(true);
    setFocusedPane('primary');
  });
  const handleOpenPullRequests = useStableHandler((projectId?: string) => {
    setActiveSessionId(null);
    setHomeOpen(false);
    setPullRequestsOpen(true);
    setFocusedPane('primary');
    if (projectId) {
      setRequestedPrProject({ id: projectId, nonce: Date.now() });
    }
  });
  const sidebarOpenPullRequests = useStableHandler(() => {
    handleOpenPullRequests();
  });
  /** Toggles the floating ChatGPT Dot widget; if embedded loading failed, uses the managed browser app window. */
  const handleToggleRaiden = useStableHandler(() => {
    if (dotsStateRef.current.embedFailed) {
      void window.commandDeck.dotsOpenExternalApp().catch(() => {});
      return;
    }
    if (dotsOpen) {
      setDotsOpen(false);
      return;
    }
    setDotsOpen(true);
    // Activate/reuse the isolated Dots view immediately on shortcut click instead of waiting for post-mount rAF.
    if (!dotsExpanded) {
      void window.commandDeck
        .dotsSetLayout(false, undefined, { widgetActive: true })
        .then(setDotsState)
        .catch(() => {});
    }
  });
  const handleOpenDotsExternal = useStableHandler(() => {
    void window.commandDeck.dotsOpenExternalApp().catch(() => {});
  });
  const handleCloseDots = useStableHandler(() => {
    setDotsOpen(false);
  });
  // Keep the WebContentsView hidden (while keeping the Dot session + voice calls alive!) whenever the floating widget is hidden.
  useEffect(() => {
    if (!dotsOpen) {
      void window.commandDeck
        .dotsSetLayout(false, undefined, { widgetActive: false })
        .then(setDotsState)
        .catch(() => {});
    }
  }, [dotsOpen]);
  /** Leaving a chat goes back to Home; only the explicit new-chat paths show the draft composer. */
  const openNewChatDraft = useCallback((projectId: string | null) => {
    setDraftProjectId(projectId);
    setActiveSessionId(null);
    setHomeOpen(false);
    setPullRequestsOpen(false);
  }, []);
  useEffect(() => {
    if (activeSessionId) {
      setPullRequestsOpen(false);
      setHomeOpen(true);
    }
  }, [activeSessionId]);

  useEffect(() => {
    try {
      localStorage.setItem('chudcode.fileBrowserOpen', fileBrowserOpen ? '1' : '0');
    } catch {
      // ignore
    }
  }, [fileBrowserOpen]);

  // Global hotkeys: Ctrl+K Command Palette, Ctrl+B In-App Browser, Ctrl+Shift+E File Browser, Ctrl+Shift+M Home (Roadmap) & Ctrl+Shift+R Relaunch Chud Code
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((open) => !open);
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        handleToggleBrowser();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        handleToggleFileBrowser();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        handleOpenHome();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        handleOpenPullRequests();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        handleToggleRaiden();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        void window.commandDeck.relaunchApp();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleToggleBrowser, handleToggleFileBrowser, handleOpenHome, handleOpenPullRequests, handleToggleRaiden]);

  // Apply active CSS theme variables live & persist lightweight startup appearance cache
  useEffect(() => {
    applyThemeCssVars(settings);
    writeCachedAppearance(settings, wallpaperDataUrl);
  }, [settings, wallpaperDataUrl]);

  // Load initial state + subscribe to live CLI stream events (fully decoupled — no CLI startup waterfall!)
  useEffect(() => {
    let mounted = true;

    // 1. Hydrate local workspace state immediately (never blocked by CLI --version or Ollama checks)
    void window.commandDeck
      .getInitialState()
      .then((snap) => {
        if (!mounted) return;
        setProjects(snap.projects);
        setSessions(snap.sessions);
        setLedger(snap.ledger);
        setSettings(snap.settings);
        // Restore the chat open before a page reload (sessionStorage clears when the window closes,
        // so fresh launches still start on the home screen).
        try {
          const savedPrimary = window.sessionStorage.getItem(RELOAD_ACTIVE_SESSION_KEY);
          const savedSplit = window.sessionStorage.getItem(RELOAD_SPLIT_SESSION_KEY);
          if (savedPrimary && !primarySessionIdRef.current && snap.sessions.some((s) => s.id === savedPrimary)) {
            setActiveSessionId(savedPrimary);
            if (savedSplit && savedSplit !== savedPrimary && snap.sessions.some((s) => s.id === savedSplit)) {
              setSplitSessionId(savedSplit);
            }
          }
        } catch {
          // sessionStorage unavailable
        }
        setStateHydrated(true);
        if (snap.settings.wallpaperPath) {
          void window.commandDeck
            .loadWallpaperDataUrl(snap.settings.wallpaperPath)
            .then((url) => {
              if (mounted) setWallpaperDataUrl(url);
            })
            .catch(() => {});
        } else {
          setWallpaperDataUrl(null);
        }
        if (snap.settings.remoteControl?.enabled) {
          void window.commandDeck
            .getRemoteControlStatus()
            .then((st) => {
              if (mounted) setRemoteStatus(st);
            })
            .catch(() => {});
        }
      })
      .catch(() => {});

    // 2. Load 90-day usage & budget limits immediately in parallel (main process serves persisted snapshot in <1ms
    //    and pushes a live 'usage-updated' event once background worker + `agy -p /usage` finish)
    void window.commandDeck
      .getUsageAnalytics({ timeframe: '90d', providerFilter: 'all', projectFilter: 'all' })
      .then((u) => {
        if (mounted) {
          setUsageSummary(u);
          writeCachedUsageSummary(u);
        }
      })
      .catch(() => {});

    // 3. Probe CLI binaries & Ollama models independently in background
    void window.commandDeck
      .getProviderStatuses()
      .then((statuses) => {
        if (mounted) setProviderStatuses(statuses);
      })
      .catch(() => {});

    void window.commandDeck
      .getOllamaModels()
      .then((oModels) => {
        if (mounted) setOllamaModels(oModels);
      })
      .catch(() => {});

    const unsub = window.commandDeck.onStreamEvent((ev) => {
      if (ev.type === 'project-updated' && ev.project) {
        applyRenamedProject(ev.project);
      } else if (ev.type === 'session-created' && ev.session) {
        setSessions((prev) => {
          if (prev.some((s) => s.id === ev.session!.id)) return prev;
          return [ev.session!, ...prev];
        });
      } else if (ev.type === 'session-updated' && ev.session) {
        // Reuse unchanged messages (and the whole session when nothing changed) so memoised
        // chat rendering only redoes what actually changed
        const incoming = ev.session;
        const staleSummary = incoming.messagesLoaded === false && incoming.messagesStale === true;
        const prevSession = sessionsRef.current.find((s) => s.id === incoming.id);
        const updated = shareSession(prevSession, incoming);
        if (updated !== prevSession) {
          sessionsRef.current = upsertSession(sessionsRef.current, updated);
          pendingSessionsRef.current.set(updated.id, updated);
          scheduleSessionFlush();
        }
        // Self-heal the rare race where an in-flight background summary arrived right after the user
        // switched into that session (or its ancestor) before main processed setWatchedSessions.
        if (staleSummary && watchedSessionIdsRef.current.size > 0) {
          const watched = watchedSessionIdsRef.current;
          let cur: Session | undefined = updated;
          let watchedRoot: string | null = null;
          const seen = new Set<string>();
          while (cur && !seen.has(cur.id)) {
            if (watched.has(cur.id)) {
              watchedRoot = cur.id;
              break;
            }
            seen.add(cur.id);
            cur = cur.parentId ? sessionsRef.current.find((s) => s.id === cur!.parentId) : undefined;
          }
          if (watchedRoot) {
            const reloadId = watchedRoot;
            queueMicrotask(() => ensureSessionLoadedRef.current(reloadId));
          }
        }
      } else if (ev.type === 'confirmation-requested' && ev.confirmation) {
        const conf = ev.confirmation;
        setPendingConfirmations((prev) => addConfirmation(prev, conf));
      } else if (ev.type === 'confirmation-resolved' && ev.sessionId) {
        const sid = ev.sessionId;
        const reqId = ev.confirmationRequestId;
        setPendingConfirmations((prev) => removeConfirmation(prev, sid, reqId));
      } else if (ev.type === 'remote-status-changed' && ev.remoteStatus) {
        setRemoteStatus(ev.remoteStatus);
      } else if (ev.type === 'auto-update-status' && ev.autoUpdateStatus) {
        setAutoUpdateStatus(ev.autoUpdateStatus);
        if (ev.autoUpdateStatus.state === 'ready' || ev.autoUpdateStatus.state === 'runtime-update-required') {
          setUpdateBannerDismissed(null);
        }
      } else if (ev.type === 'main-focus-session' && ev.sessionId) {
        const target = sessionsRef.current.find((s) => s.id === ev.sessionId);
        if (target) {
          ensureSessionLoadedRef.current(target.id);
          setActiveSessionId(target.id);
          setFocusedPane('primary');
        }
      } else if (ev.type === 'ledger-added' && ev.entry) {
        setLedger((prev) => [...prev, ev.entry!]);
      } else if (ev.type === 'provider-status' && ev.providerStatuses) {
        setProviderStatuses(ev.providerStatuses);
      } else if (ev.type === 'usage-updated' && ev.usageSummary) {
        setUsageSummary(ev.usageSummary);
        writeCachedUsageSummary(ev.usageSummary);
      } else if (ev.type === 'context-updated' && ev.contextBreakdown) {
        const targetSid = ev.sessionId || null;
        if (targetSid === null) {
          writeCachedDraftContext(null, ev.contextBreakdown);
        }
        if (targetSid === activeSessionIdRef.current) {
          setContextBreakdown(ev.contextBreakdown);
          setContextLoading(false);
        }
      } else if (ev.type === 'run-finished') {
        // Refresh usage after finished turns, at most every 15 s (parallel sessions/subagents
        // finishing together would otherwise queue a scan each).
        const runUsageRefresh = () => {
          usageRefreshTimerRef.current = null;
          usageRefreshAtRef.current = Date.now();
          // Refresh sidebar & limits usage live right after each finished turn (no idle polling loop!)
          window.commandDeck
            .getUsageAnalytics({
              timeframe: '90d',
              providerFilter: 'all',
              projectFilter: 'all',
              forceRefresh: true,
            })
            .then((u) => {
              if (mounted) {
                setUsageSummary(u);
                writeCachedUsageSummary(u);
              }
            })
            .catch(() => {});
        };
        if (!usageRefreshTimerRef.current) {
          const wait = Math.max(0, usageRefreshAtRef.current + 15_000 - Date.now());
          usageRefreshTimerRef.current = window.setTimeout(runUsageRefresh, wait);
        }

        if (ev.sessionId) {
          const sid = ev.sessionId;
          const finishedNow = Date.now();
          // The update that ended the turn may still be waiting for the next frame: read it first.
          const sess =
            pendingSessionsRef.current.get(sid) || sessionsRef.current.find((s) => s.id === sid);
          const isCurrentlyViewed =
            sid === primarySessionIdRef.current ||
            sid === splitSessionIdRef.current ||
            sid === lineagePanelSessionIdRef.current;
          // Stamp completion (and visit time if currently open) so Threads inbox sorting and Done badges stay exact.
          if (sess) {
            const stamped: Session = {
              ...sess,
              lastRunCompletedAt: finishedNow,
              ...(isCurrentlyViewed ? { lastVisitedAt: finishedNow } : {}),
            };
            sessionsRef.current = upsertSession(sessionsRef.current, stamped);
            pendingSessionsRef.current.set(sid, stamped);
            scheduleSessionFlush();
            if (isCurrentlyViewed) {
              void window.commandDeck.updateSessionTriage([
                { sessionId: sid, patch: { lastVisitedAt: finishedNow } },
              ]);
            }
          }
          const stillRunningBg = Boolean(sess && hasRunningBackgroundTask(sess));
          // Home's PM agent chats (hidden from the sidebar unless shown) don't raise badges or cards
          const hiddenPm =
            !readShowPmChats() && Object.values(readPmThreads()).some((r) => r.threadId === sid);
          if (!isCurrentlyViewed && !hiddenPm) {
            const badge: 'finished' | 'needs_input' = looksLikeNeedsUserInput(sess)
              ? 'needs_input'
              : 'finished';
            if (!stillRunningBg || badge === 'needs_input') {
              setUnreadBySession((prev) => ({ ...prev, [sid]: badge }));
              // A card only for top-level chats in Projects sidebar mode: in Threads mode,
              // finished chats already surface at the top of the Active inbox; sub-sessions
              // and Agent-tool subagents report to their parent chat instead.
              if (
                settingsRef.current.sidebarMode === 'projects' &&
                settingsRef.current.finishedToasts !== false &&
                sess &&
                !sess.parentId &&
                !sess.originToolUseId &&
                !sess.archived
              ) {
                const kind: FinishedToastKind = sess.status === 'error' ? 'error' : badge;
                setFinishedToasts((prev) =>
                  [...prev.filter((t) => t.sessionId !== sid), { sessionId: sid, kind, at: Date.now() }].slice(-30)
                );
              }
            }
          }

          // Automatically dispatch the next queued follow-up message if this session finished cleanly
          const qList = queuedRef.current[sid];
          if (
            !suppressAutoQueueRef.current.has(sid) &&
            qList &&
            qList.length > 0 &&
            sess &&
            sess.status === 'idle'
          ) {
            const [nextItem, ...rest] = qList;
            setQueuedBySession((prev) => ({
              ...prev,
              [sid]: rest,
            }));
            setTimeout(() => {
              void window.commandDeck
                .sendMessage({
                  sessionId: sid,
                  prompt: nextItem.prompt,
                  attachments: nextItem.attachments,
                  provider: nextItem.provider,
                  model: nextItem.model,
                  effort: nextItem.effort,
                  permissionMode: nextItem.permissionMode,
                })
                .then((r) => {
                  if (!r.ok) requeueUnsent(sid, nextItem);
                });
            }, 120);
          }
        }
      } else if (ev.type === 'idle-compact-status') {
        setSettings((prev) => ({ ...prev, idleCompactStatus: ev.idleCompactStatus }));
      } else if (ev.type === 'provider-rate-limit-cleared' && ev.provider) {
        setSettings((prev) => ({
          ...prev,
          budgets: {
            ...prev.budgets,
            [ev.provider!]: { ...prev.budgets[ev.provider!], rateLimitMessage: undefined, rateLimitUntil: undefined },
          },
        }));
      } else if (ev.type === 'claude-accounts-changed') {
        setSettings((prev) => ({
          ...prev,
          claudeAccounts: ev.claudeAccounts,
          defaultClaudeAccountId: ev.defaultClaudeAccountId,
        }));
      } else if (ev.type === 'provider-rate-limited' && ev.provider) {
        // The provider-wide warning is about this PC's Claude login, not an added account.
        if (!ev.claudeAccountId) {
          setSettings((prev) => ({
            ...prev,
            budgets: {
              ...prev.budgets,
              [ev.provider!]: {
                ...prev.budgets[ev.provider!],
                rateLimitMessage: ev.rateLimitMessage,
              },
            },
          }));
        }

        // Optional hands-free rate-limit auto-handoff to best available fallback provider
        if (
          settingsRef.current.autoHandoffOnRateLimit &&
          ev.sessionId &&
          !autoHandoffTriggeredRef.current.has(ev.sessionId)
        ) {
          const limitedProv = ev.provider;
          const statuses = providerStatusesRef.current;
          const preferred = settingsRef.current.autoHandoffFallbackProvider;
          const candidateOrder: ProviderId[] = [
            ...(preferred && preferred !== limitedProv ? [preferred] : []),
            'antigravity',
            'claude',
            'ollama',
            'gemini',
          ];
          const fallback = candidateOrder.find(
            (p) =>
              p !== limitedProv &&
              isProviderConfirmed(statuses, p) &&
              statuses.some((st) => st.provider === p && st.available)
          );
          if (fallback) {
            autoHandoffTriggeredRef.current.add(ev.sessionId);
            const fromSid = ev.sessionId;
            void window.commandDeck
              .createHandoff({
                fromSessionId: fromSid,
                targetProvider: fallback,
                targetModel: defaultModelForProvider(fallback),
                asSubsession: true,
                extraNotes: `Auto-handoff triggered because ${limitedProv} hit a usage/rate limit (${ev.rateLimitMessage || 'limit reached'}). Continue seamlessly from where the previous turn left off.`,
              })
              .then((next) => {
                if (!mounted) return;
                setActiveSessionId(next.id);
              })
              .catch(() => {});
          }
        }
      } else if (ev.type === 'browser-open') {
        // Never pop the browser open on the user's screen: the agent drives a visible browser tab
        // only if the user already has one; otherwise it gets a hidden off-screen browser.
        if (!dockTabsRef.current.some((t) => t.kind === 'browser')) setAgentBrowserMounted(true);
      } else if (ev.type === 'browser-activity') {
        setBrowserAgentAction(ev.browserAction || '');
      } else if (ev.type === 'dots-state' && ev.dotsState) {
        setDotsState(ev.dotsState);
      }
    });

    // Hydrate current Dots state so we never miss a prewarmed state broadcast before subscription.
    void window.commandDeck
      .dotsGetState()
      .then((st) => {
        if (mounted && st) setDotsState(st);
      })
      .catch(() => {});

    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  // Auto-refresh budget & limit windows when a reset boundary passes while idle or when returning after sleep/away
  const lastUsageRefreshRef = useRef<number>(Date.now());
  useEffect(() => {
    if (usageSummary) lastUsageRefreshRef.current = Date.now();
  }, [usageSummary]);

  useEffect(() => {
    let cancelled = false;
    const refreshUsage = (force: boolean) => {
      lastUsageRefreshRef.current = Date.now();
      window.commandDeck
        .getUsageAnalytics({
          timeframe: '90d',
          providerFilter: 'all',
          projectFilter: 'all',
          forceRefresh: force,
        })
        .then((u) => {
          if (!cancelled) {
            setUsageSummary(u);
            writeCachedUsageSummary(u);
          }
        })
        .catch(() => {});
    };

    // Schedule a one-shot refresh right after the earliest upcoming budget reset
    let resetTimer: number | null = null;
    if (usageSummary?.limits?.length) {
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
      if (Number.isFinite(earliestAt)) {
        // Wait 3s past the reset boundary (clamped to >=15s so we never tight-loop if a clock lags)
        const delayMs = Math.min(6 * 60 * 60 * 1000, Math.max(15_000, earliestAt - now + 3_000));
        resetTimer = window.setTimeout(() => {
          if (!cancelled) refreshUsage(true);
        }, delayMs);
      }
    }

    let cancelReturn: (() => void) | null = null;
    const onReturn = () => {
      if (cancelled || isWindowHidden()) {
        cancelReturn?.();
        cancelReturn = null;
        return;
      }
      cancelReturn?.();
      cancelReturn = scheduleAfterPaint(() => {
        cancelReturn = null;
        if (cancelled || isWindowHidden()) return;
        const now = Date.now();
        const resetPassed = (usageSummary?.limits || []).some(
          (b) => typeof b.resetAt === 'number' && b.resetAt > 0 && b.resetAt <= now
        );
        if (resetPassed || now - lastUsageRefreshRef.current >= 5 * 60_000) {
          refreshUsage(resetPassed);
        }
      }, 80);
    };

    window.addEventListener('focus', onReturn);
    const unsubVis = subscribeWindowVisibility(onReturn);
    return () => {
      cancelled = true;
      cancelReturn?.();
      if (resetTimer !== null) window.clearTimeout(resetTimer);
      window.removeEventListener('focus', onReturn);
      unsubVis();
    };
  }, [usageSummary]);

  useEffect(() => {
    if (providerStatuses.length > 0) writeCachedProviderStatuses(providerStatuses);
  }, [providerStatuses]);

  const lastProviderScanRef = useRef<number>(0);

  // Notice installed, signed-in and signed-out CLIs whenever the user switches back to Chud Code
  // (less often while everything is connected).
  useEffect(() => {
    let cancelScan: (() => void) | null = null;
    const onFocusCheckClis = () => {
      if (isWindowHidden()) {
        cancelScan?.();
        cancelScan = null;
        return;
      }
      cancelScan?.();
      cancelScan = scheduleAfterPaint(() => {
        cancelScan = null;
        if (isWindowHidden()) return;
        const statuses = providerStatusesRef.current;
        const anyMissing =
          statuses.length === 0 || statuses.some((p) => !p.available || (p.connection && p.connection.state !== 'connected'));
        const now = Date.now();
        if (now - lastProviderScanRef.current < (anyMissing ? 15_000 : 120_000)) return;
        lastProviderScanRef.current = now;
        const ollamaMissing = statuses.some((p) => p.provider === 'ollama' && !p.available);
        void window.commandDeck
          .getProviderStatuses(true)
          .then((next) => setProviderStatuses(next))
          .catch(() => {});
        if (ollamaMissing) {
          void window.commandDeck
            .getOllamaModels()
            .then((om) => setOllamaModels(om))
            .catch(() => {});
        }
      }, 120);
    };
    window.addEventListener('focus', onFocusCheckClis);
    const unsubVis = subscribeWindowVisibility(onFocusCheckClis);
    return () => {
      cancelScan?.();
      window.removeEventListener('focus', onFocusCheckClis);
      unsubVis();
    };
  }, []);

  const primarySession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) || null,
    [sessions, activeSessionId]
  );

  const secondarySession = useMemo(
    () => (splitSessionId ? sessions.find((s) => s.id === splitSessionId) || null : null),
    [sessions, splitSessionId]
  );

  const lineageAgentSession = useMemo(
    () => (lineagePanelSessionId ? sessions.find((s) => s.id === lineagePanelSessionId) || null : null),
    [sessions, lineagePanelSessionId]
  );

  const activeSession = focusedPane === 'secondary' && secondarySession ? secondarySession : primarySession;
  const inspectorLineageSessions = useLineageSessions(sessions, activeSession?.id || null);

  // Close the dedicated Lineage side panel when switching to a different root thread (or Home)
  const activeRootThreadId = useMemo(
    () => resolveRootThreadId(sessions, activeSession?.id || null),
    [sessions, activeSession?.id]
  );
  const prevActiveRootThreadIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      prevActiveRootThreadIdRef.current !== null &&
      prevActiveRootThreadIdRef.current !== activeRootThreadId
    ) {
      setLineagePanelSessionId(null);
      setLineagePanelHistory([]);
    }
    prevActiveRootThreadIdRef.current = activeRootThreadId;
  }, [activeRootThreadId]);
  /** Home (the Roadmap dashboard) or Pull Requests view fills the primary pane while no chat is open there. */
  const showPullRequests = pullRequestsOpen && !activeSessionId;
  const showHome = homeOpen && !pullRequestsOpen && !activeSessionId;
  const showWorkspacePage = showHome || showPullRequests;
  const dotsOccluded = Boolean(
    settingsTab ||
      usageDashboardOpen ||
      commandPaletteOpen ||
      overflowMenuOpen ||
      newProjectOpen ||
      renameProjectId ||
      gitActionTarget ||
      importClaudeOpen ||
      annotateTarget ||
      compareModal ||
      lightboxTarget ||
      handoffOpen ||
      remoteStatus?.pairRequests?.length
  );
  activeSessionIdRef.current = activeSession?.id || null;

  const primaryProject = useMemo(() => {
    if (primarySession) return projects.find((p) => p.id === primarySession.projectId) || null;
    if (draftProjectId) return projects.find((p) => p.id === draftProjectId) || null;
    return null;
  }, [primarySession, draftProjectId, projects]);

  const secondaryProject = useMemo(() => {
    if (secondarySession) return projects.find((p) => p.id === secondarySession.projectId) || null;
    return null;
  }, [secondarySession, projects]);

  const lineageAgentProject = useMemo(() => {
    if (lineageAgentSession) return projects.find((p) => p.id === lineageAgentSession.projectId) || null;
    return null;
  }, [lineageAgentSession, projects]);

  const activeProject = focusedPane === 'secondary' && secondarySession ? secondaryProject : primaryProject;

  const activeFileTabPath = useMemo(() => {
    const activeTab = dockTabs.find((t) => t.id === activeDockTabId) || dockTabs[dockTabs.length - 1];
    return activeTab?.kind === 'file' ? activeTab.filePath : null;
  }, [dockTabs, activeDockTabId]);

  const primaryParentSession = useMemo(() => {
    if (!primarySession?.parentId) return null;
    return sessions.find((s) => s.id === primarySession.parentId) || null;
  }, [primarySession, sessions]);

  const secondaryParentSession = useMemo(() => {
    if (!secondarySession?.parentId) return null;
    return sessions.find((s) => s.id === secondarySession.parentId) || null;
  }, [secondarySession, sessions]);

  const lineageAgentParentSession = useMemo(() => {
    if (!lineageAgentSession?.parentId) return null;
    return sessions.find((s) => s.id === lineageAgentSession.parentId) || null;
  }, [lineageAgentSession, sessions]);

  // Same array while the children are unchanged, so the memoised chat panes can skip updates
  // that come from unrelated sessions
  const primaryChildSessions = useStableArray(
    useMemo(() => {
      if (!primarySession) return [];
      return sessions
        .filter((s) => s.parentId === primarySession.id)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    }, [primarySession, sessions])
  );

  const secondaryChildSessions = useStableArray(
    useMemo(() => {
      if (!secondarySession) return [];
      return sessions
        .filter((s) => s.parentId === secondarySession.id)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    }, [secondarySession, sessions])
  );

  const lineageAgentChildSessions = useStableArray(
    useMemo(() => {
      if (!lineageAgentSession) return [];
      return sessions
        .filter((s) => s.parentId === lineageAgentSession.id)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    }, [lineageAgentSession, sessions])
  );

  const refreshGitAndConnectors = useCallback(async (projectPath?: string, gitCwd?: string) => {
    const targetCwd = gitCwd || projectPath;
    const [conns, git] = await Promise.all([
      window.commandDeck.getConnectors(projectPath),
      targetCwd ? window.commandDeck.getGitInfo(targetCwd) : Promise.resolve(null),
    ]);
    setConnectors(conns);
    setGitInfo(git);
    const prReqId = ++gitPrReqIdRef.current;
    if (targetCwd && git?.isRepo && git.hasRemote && !git.isProtectedBranch) {
      setGitPrLoading(true);
      void window.commandDeck
        .getGitPrStatus(targetCwd)
        .then((res) => {
          if (gitPrReqIdRef.current === prReqId) setGitPrStatus(res);
        })
        .catch(() => {
          if (gitPrReqIdRef.current === prReqId) setGitPrStatus(null);
        })
        .finally(() => {
          if (gitPrReqIdRef.current === prReqId) setGitPrLoading(false);
        });
    } else {
      setGitPrStatus(null);
      setGitPrLoading(false);
    }
  }, []);

  const refreshContextBreakdown = useCallback(
    async (sessionId: string | null, projectPath?: string, forceRefresh = false) => {
      const reqId = ++contextReqIdRef.current;
      if (forceRefresh) setContextLoading(true);
      try {
        const res = await window.commandDeck.inspectSessionContext(
          sessionId,
          projectPath,
          forceRefresh
        );
        if (contextReqIdRef.current === reqId) {
          setContextBreakdown(res);
          writeCachedDraftContext(sessionId, res);
        }
      } catch {
        // ignore
      } finally {
        if (contextReqIdRef.current === reqId) {
          setContextLoading(false);
        }
      }
    },
    []
  );

  // Git + connectors: refresh on project/worktree switch and when a turn ends (running -> not running), not on
  // every status flip. Each refresh spawns git processes; the Inspector's refresh button covers the rest.
  const activeGitCwd = activeSession?.cwd || activeSession?.worktree?.path || activeProject?.path;
  const gitRefreshStateRef = useRef<{ path?: string; gitCwd?: string; status?: string; init: boolean }>({ init: false });
  useEffect(() => {
    const prev = gitRefreshStateRef.current;
    const projPath = activeProject?.path;
    const status = activeSession?.status;
    const turnEnded = prev.status === 'running' && status !== 'running';
    const shouldRefresh = !prev.init || prev.path !== projPath || prev.gitCwd !== activeGitCwd || turnEnded;
    gitRefreshStateRef.current = { path: projPath, gitCwd: activeGitCwd, status, init: true };
    if (shouldRefresh) void refreshGitAndConnectors(projPath, activeGitCwd);
  }, [activeProject?.path, activeGitCwd, activeSession?.status, refreshGitAndConnectors]);

  useEffect(() => {
    if (!commandPaletteOpen || !activeProject?.path) {
      if (!activeProject?.path) setPaletteProjectFiles([]);
      return;
    }
    let active = true;
    window.commandDeck
      .listProjectFiles(activeProject.path)
      .then((files) => {
        if (active) setPaletteProjectFiles(files);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [commandPaletteOpen, activeProject?.path]);

  useEffect(() => {
    const nextSid = activeSession?.id || null;
    if (prevContextSessionIdRef.current !== undefined && prevContextSessionIdRef.current !== nextSid) {
      setContextBreakdown(nextSid === null ? readCachedDraftContext() : null);
    }
    prevContextSessionIdRef.current = nextSid;
  }, [activeSession?.id]);

  // Each `/context` refresh can start a `claude` child, so only ask while the numbers are on screen
  // (Inspector overview tab, window visible). Scoped inside this effect (never root React state)
  // so Alt-Tab visibilitychange never triggers a full App() re-render.
  const contextOverviewOpen = inspectorTab === 'overview';
  const contextTurnMarker = contextTurnMarkerOf(activeSession);
  const contextSessionRunning = activeSession?.status === 'running';
  useEffect(() => {
    if (!contextOverviewOpen || contextSessionRunning) return;
    const sid = activeSession?.id || null;
    const projPath = activeProject?.path;
    let cancelDeferred: (() => void) | null = null;
    if (!isWindowHidden()) {
      void refreshContextBreakdown(sid, projPath, false);
    }
    const onVis = (hidden: boolean) => {
      if (hidden) {
        cancelDeferred?.();
        cancelDeferred = null;
        return;
      }
      cancelDeferred?.();
      cancelDeferred = scheduleAfterPaint(() => {
        cancelDeferred = null;
        if (!isWindowHidden()) void refreshContextBreakdown(sid, projPath, false);
      }, 80);
    };
    const unsubVis = subscribeWindowVisibility(onVis);
    return () => {
      cancelDeferred?.();
      unsubVis();
    };
  }, [
    contextOverviewOpen,
    contextSessionRunning,
    contextTurnMarker,
    activeSession?.id,
    activeSession?.cliSessionId,
    activeProject?.path,
    refreshContextBreakdown,
  ]);

  useEffect(() => {
    void window.commandDeck.setActiveSessionForRpc(activeSessionId);
  }, [activeSessionId]);

  // Lazy-load full messages (plus descendant subagents) on demand whenever a session is opened
  // in the primary or split pane, and gently evict old idle sessions beyond an LRU cap so
  // clicking through dozens of historical chats never balloons renderer RAM.
  const [loadFailedIds, setLoadFailedIds] = useState<Record<string, true>>({});
  const markSessionLoadFailed = useCallback((id: string, failed: boolean) => {
    setLoadFailedIds((prev) => {
      if (Boolean(prev[id]) === failed) return prev;
      const next = { ...prev };
      if (failed) next[id] = true;
      else delete next[id];
      return next;
    });
  }, []);
  const ensureSessionLoaded = useCallback(
    (sessionId: string | null) => {
      if (!sessionId) return;
      const all = sessionsRef.current;
      const root = all.find((s) => s.id === sessionId);
      if (!root) return;

      // Track MRU order for gentle idle eviction
      const order = loadedSessionOrderRef.current;
      const idx = order.indexOf(sessionId);
      if (idx >= 0) order.splice(idx, 1);
      order.push(sessionId);

      // Collect root + any descendant subagent sessions
      const subtreeIds = new Set<string>([sessionId]);
      let added = true;
      while (added) {
        added = false;
        for (const s of all) {
          if (s.parentId && subtreeIds.has(s.parentId) && !subtreeIds.has(s.id)) {
            subtreeIds.add(s.id);
            added = true;
          }
        }
      }
      const needsRootFast = root.messagesLoaded === false;
      const needsFullHydration =
        Boolean(root.messagesPartial) ||
        all.some((s) => subtreeIds.has(s.id) && s.messagesLoaded === false);

      const evictIdleOverflow = () => {
        const MAX_IDLE_LOADED = 15;
        const curOrder = loadedSessionOrderRef.current;
        if (curOrder.length <= MAX_IDLE_LOADED) return;

        const current = sessionsRef.current;
        const protectedIds = new Set<string>();
        const protectSubtree = (rootId: string | null | undefined) => {
          if (!rootId || protectedIds.has(rootId)) return;
          protectedIds.add(rootId);
          let grown = true;
          while (grown) {
            grown = false;
            for (const s of current) {
              if (s.parentId && protectedIds.has(s.parentId) && !protectedIds.has(s.id)) {
                protectedIds.add(s.id);
                grown = true;
              }
            }
          }
        };
        protectSubtree(primarySessionIdRef.current);
        protectSubtree(splitSessionIdRef.current);
        protectSubtree(lineagePanelSessionIdRef.current);
        protectSubtree(embeddedPmSessionIdRef.current);
        for (const s of current) {
          if (s.status === 'running') protectSubtree(s.id);
        }

        const toEvict = new Set<string>();
        const kept: string[] = [];
        for (const id of curOrder) {
          if (protectedIds.has(id) || curOrder.length - toEvict.size <= MAX_IDLE_LOADED) {
            kept.push(id);
          } else {
            toEvict.add(id);
          }
        }
        loadedSessionOrderRef.current = kept;
        if (toEvict.size === 0) return;

        // Also include non-protected descendants of evicted roots
        let grown = true;
        while (grown) {
          grown = false;
          for (const s of current) {
            if (s.parentId && toEvict.has(s.parentId) && !protectedIds.has(s.id) && !toEvict.has(s.id)) {
              toEvict.add(s.id);
              grown = true;
            }
          }
        }

        setSessions((prev) => {
          let changed = false;
          const next = prev.map((s) => {
            if (!toEvict.has(s.id) || (s.messagesLoaded === false && !s.messagesPartial && s.messages.length === 0)) {
              return s;
            }
            changed = true;
            return { ...s, messages: [], messagesLoaded: false, messagesPartial: undefined };
          });
          return changed ? next : prev;
        });
      };

      const mergeLoadedSessions = (loadedList: Session[], isFullLoad: boolean) => {
        setSessions((prev) => {
          let out = prev;
          for (const loaded of loadedList) {
            const existing = out.find((s) => s.id === loaded.id);
            // Keep a newer live full streaming update if one arrived while IPC was in flight
            if (
              existing &&
              existing.messagesLoaded !== false &&
              !existing.messagesPartial &&
              existing.updatedAt > loaded.updatedAt
            ) {
              continue;
            }
            const normalized: Session = isFullLoad
              ? { ...loaded, messagesLoaded: true, messagesPartial: undefined }
              : { ...loaded, messagesLoaded: loaded.messagesLoaded !== false };
            out = upsertSession(out, shareSession(existing, normalized));
          }
          return out;
        });
      };

      const runFullHydration = (reportFailure: boolean) => {
        if (hydratingFullIdsRef.current.has(sessionId)) return;
        hydratingFullIdsRef.current.add(sessionId);
        void window.commandDeck
          .loadSession(sessionId)
          .then((loadedList) => {
            hydratingFullIdsRef.current.delete(sessionId);
            if (!Array.isArray(loadedList) || loadedList.length === 0) {
              if (reportFailure) markSessionLoadFailed(sessionId, true);
              return;
            }
            if (reportFailure && !loadedList.some((s) => s && s.id === sessionId && s.messagesLoaded !== false)) {
              markSessionLoadFailed(sessionId, true);
            }
            mergeLoadedSessions(loadedList, true);
            evictIdleOverflow();
          })
          .catch(() => {
            hydratingFullIdsRef.current.delete(sessionId);
            if (reportFailure) markSessionLoadFailed(sessionId, true);
          });
      };

      if (!needsFullHydration) {
        evictIdleOverflow();
        return;
      }

      // Root already visible (partial tail or loaded root with unloaded descendants): hydrate full in background.
      if (!needsRootFast) {
        runFullHydration(false);
        return;
      }

      if (loadingSessionIdsRef.current.has(sessionId)) {
        evictIdleOverflow();
        return;
      }

      const loadFast = window.commandDeck.loadSessionFast;
      if (!loadFast) {
        loadingSessionIdsRef.current.add(sessionId);
        markSessionLoadFailed(sessionId, false);
        void window.commandDeck
          .loadSession(sessionId)
          .then((loadedList) => {
            loadingSessionIdsRef.current.delete(sessionId);
            if (!Array.isArray(loadedList) || loadedList.length === 0) {
              markSessionLoadFailed(sessionId, true);
              return;
            }
            if (!loadedList.some((s) => s && s.id === sessionId && s.messagesLoaded !== false)) {
              markSessionLoadFailed(sessionId, true);
            }
            mergeLoadedSessions(loadedList, true);
            evictIdleOverflow();
          })
          .catch(() => {
            loadingSessionIdsRef.current.delete(sessionId);
            markSessionLoadFailed(sessionId, true);
          });
        return;
      }

      // Phase 1: fast async root-only (or recent tail) load so "Loading conversation…" clears right away.
      loadingSessionIdsRef.current.add(sessionId);
      markSessionLoadFailed(sessionId, false);
      void loadFast(sessionId)
        .then((res) => {
          loadingSessionIdsRef.current.delete(sessionId);
          const loadedList = res?.sessions;
          if (!Array.isArray(loadedList) || loadedList.length === 0) {
            markSessionLoadFailed(sessionId, true);
            return;
          }
          if (!loadedList.some((s) => s && s.id === sessionId && s.messagesLoaded !== false)) {
            markSessionLoadFailed(sessionId, true);
            return;
          }
          mergeLoadedSessions(loadedList, Boolean(res.complete));
          if (res.complete) {
            evictIdleOverflow();
          } else {
            // Phase 2: hydrate full history + descendant subagents right after Phase 1 paints.
            requestAnimationFrame(() => {
              window.setTimeout(() => runFullHydration(false), 0);
            });
          }
        })
        .catch(() => {
          loadingSessionIdsRef.current.delete(sessionId);
          markSessionLoadFailed(sessionId, true);
        });
    },
    [setSessions, markSessionLoadFailed]
  );
  ensureSessionLoadedRef.current = ensureSessionLoaded;

  const watchedSessionIds = useMemo(() => {
    const ids: string[] = [];
    if (activeSessionId) ids.push(activeSessionId);
    if (splitSessionId && !ids.includes(splitSessionId)) ids.push(splitSessionId);
    if (lineagePanelSessionId && !ids.includes(lineagePanelSessionId)) ids.push(lineagePanelSessionId);
    if (showHome && embeddedPmSessionId && !ids.includes(embeddedPmSessionId)) ids.push(embeddedPmSessionId);
    return ids;
  }, [activeSessionId, splitSessionId, lineagePanelSessionId, showHome, embeddedPmSessionId]);
  watchedSessionIdsRef.current = useMemo(() => new Set(watchedSessionIds), [watchedSessionIds]);

  // Tell main which sessions are currently visible BEFORE loading them so background workers stream
  // lightweight summaries only while active panes and their subagents stream full transcripts live.
  useEffect(() => {
    if (!stateHydrated) return;
    void window.commandDeck.setWatchedSessions?.(watchedSessionIds).catch(() => {});
  }, [stateHydrated, watchedSessionIds]);

  useEffect(() => {
    if (!stateHydrated) return;
    ensureSessionLoaded(activeSessionId);
  }, [stateHydrated, activeSessionId, ensureSessionLoaded]);

  useEffect(() => {
    if (!stateHydrated) return;
    ensureSessionLoaded(splitSessionId);
  }, [stateHydrated, splitSessionId, ensureSessionLoaded]);

  useEffect(() => {
    if (!stateHydrated) return;
    ensureSessionLoaded(lineagePanelSessionId);
  }, [stateHydrated, lineagePanelSessionId, ensureSessionLoaded]);

  useEffect(() => {
    if (!stateHydrated || !showHome) return;
    ensureSessionLoaded(embeddedPmSessionId);
  }, [stateHydrated, showHome, embeddedPmSessionId, ensureSessionLoaded]);

  // Mirror open chat ids to sessionStorage so any page reload returns to the current chat instead of home
  useEffect(() => {
    if (!stateHydrated) return;
    try {
      if (activeSessionId) window.sessionStorage.setItem(RELOAD_ACTIVE_SESSION_KEY, activeSessionId);
      else window.sessionStorage.removeItem(RELOAD_ACTIVE_SESSION_KEY);
      if (splitSessionId) window.sessionStorage.setItem(RELOAD_SPLIT_SESSION_KEY, splitSessionId);
      else window.sessionStorage.removeItem(RELOAD_SPLIT_SESSION_KEY);
    } catch {
      // ignore
    }
  }, [stateHydrated, activeSessionId, splitSessionId]);

  // Clear unread indicator and persist lastVisitedAt as soon as a session is opened in primary, split, or lineage panel
  useEffect(() => {
    const visitedIds = [activeSessionId, splitSessionId, lineagePanelSessionId].filter((x): x is string => Boolean(x));
    if (visitedIds.length > 0 && stateHydrated) {
      const now = Date.now();
      const updates: Array<{ sessionId: string; patch: SessionTriagePatch }> = [];
      for (const id of visitedIds) {
        const cur = sessionsRef.current.find((s) => s.id === id);
        if (!cur) continue;
        // Clear stale snooze once user visits a woken thread
        const wokeExpired = typeof cur.snoozedUntil === 'number' && cur.snoozedUntil <= now;
        updates.push({
          sessionId: id,
          patch: {
            lastVisitedAt: now,
            ...(wokeExpired ? { snoozedAt: null, snoozedUntil: null } : {}),
          },
        });
      }
      if (updates.length > 0) {
        const map = new Map(updates.map((u) => [u.sessionId, u.patch]));
        setSessions((prev) =>
          prev.map((s) => {
            const patch = map.get(s.id);
            if (!patch) return s;
            return {
              ...s,
              lastVisitedAt: patch.lastVisitedAt,
              ...(patch.snoozedUntil === null ? { snoozedAt: undefined, snoozedUntil: undefined } : {}),
            };
          })
        );
        void window.commandDeck.updateSessionTriage(updates);
      }
    }
    setUnreadBySession((prev) => {
      const hasPrimary = activeSessionId && prev[activeSessionId];
      const hasSplit = splitSessionId && prev[splitSessionId];
      const hasLineage = lineagePanelSessionId && prev[lineagePanelSessionId];
      if (!hasPrimary && !hasSplit && !hasLineage) return prev;
      const next = { ...prev };
      if (activeSessionId) delete next[activeSessionId];
      if (splitSessionId) delete next[splitSessionId];
      if (lineagePanelSessionId) delete next[lineagePanelSessionId];
      return next;
    });
  }, [activeSessionId, splitSessionId, lineagePanelSessionId, stateHydrated, setSessions]);

  // Opening a chat (any way) also clears its finished card
  useEffect(() => {
    setFinishedToasts((prev) =>
      prev.some((t) => t.sessionId === activeSessionId || t.sessionId === splitSessionId)
        ? prev.filter((t) => t.sessionId !== activeSessionId && t.sessionId !== splitSessionId)
        : prev
    );
  }, [activeSessionId, splitSessionId]);

  // Turning the cards off in Settings or using Threads mode clears any showing cards
  useEffect(() => {
    if (settings.finishedToasts === false || settings.sidebarMode !== 'projects') {
      setFinishedToasts((prev) => (prev.length ? [] : prev));
    }
  }, [settings.finishedToasts, settings.sidebarMode]);

  const dismissFinishedToast = useCallback((sid: string) => {
    setFinishedToasts((prev) => prev.filter((t) => t.sessionId !== sid));
  }, []);
  const dismissAllFinishedToasts = useCallback(() => setFinishedToasts([]), []);

  /** Open a chat from its card and bring its sidebar row into view (expanding what hides it). */
  const openFinishedToast = useCallback((sid: string) => {
    const s = sessionsRef.current.find((x) => x.id === sid);
    setActiveSessionId(sid);
    setFocusedPane('primary');
    if (!s) return;
    const proj = projectsRef.current.find((p) => p.id === s.projectId);
    if (proj?.collapsed) {
      void window.commandDeck.toggleProjectCollapsed(proj.id, false);
      setProjects((prev) => prev.map((p) => (p.id === proj.id ? { ...p, collapsed: false } : p)));
    }
    const groups = settingsRef.current.projectGroups || [];
    if (groups.some((g) => g.collapsed && g.projectIds.includes(s.projectId))) {
      const nextGroups = groups.map((g) =>
        g.collapsed && g.projectIds.includes(s.projectId) ? { ...g, collapsed: false } : g
      );
      void window.commandDeck.updateSettings({ projectGroups: nextGroups }).then(setSettings).catch(() => {});
    }
    // Collapsed parents (start_session families) hide the row too
    const byId = new Map(sessionsRef.current.map((x) => [x.id, x]));
    const collapsedAncestors: string[] = [];
    for (let p = s.parentId ? byId.get(s.parentId) : undefined, n = 0; p && n < 20; p = p.parentId ? byId.get(p.parentId) : undefined, n++) {
      if (p.collapsed) collapsedAncestors.push(p.id);
    }
    for (const aid of collapsedAncestors) void window.commandDeck.updateSessionConfig(aid, { collapsed: false });
    if (collapsedAncestors.length) {
      const open = new Set(collapsedAncestors);
      setSessions((prev) => prev.map((x) => (open.has(x.id) ? { ...x, collapsed: false } : x)));
    }
    // After the sidebar re-renders with the row visible
    window.setTimeout(() => {
      document
        .querySelector(`[data-session-row="${CSS.escape(sid)}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 120);
  }, []);

  const pendingConfirmSessionIds = useMemo(
    () => new Set(Object.keys(pendingConfirmations)),
    [pendingConfirmations]
  );

  const pendingConfirmKindBySession = useMemo(() => {
    const out: Record<string, 'tool' | 'plan' | 'question'> = {};
    for (const [sid, list] of Object.entries(pendingConfirmations)) {
      if (list && list.length > 0) out[sid] = list[0]!.kind;
    }
    return out;
  }, [pendingConfirmations]);

  const handleRespondConfirmation = useCallback((decision: ConfirmationDecision) => {
    setPendingConfirmations((prev) => removeConfirmation(prev, decision.sessionId, decision.requestId));
    void window.commandDeck.respondConfirmation(decision);
  }, []);

  const pickDefaultProvider = useCallback((): {
    provider: ProviderId;
    model: string;
    effort: EffortLevel;
    permissionMode: PermissionMode;
  } => {
    const effort = settings.lastUsedEffort || 'high';
    const permissionMode = settings.lastUsedPermissionMode || 'auto';
    const hasLastUsed = Boolean(settings.lastUsedProvider && settings.lastUsedModel);
    const recent = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    const picked = pickDraftModel({
      statuses: providerStatuses,
      lastUsed: { provider: settings.lastUsedProvider, model: settings.lastUsedModel },
      recent,
    });
    // Without a saved choice, the newest chat's effort and mode go with its model.
    const from = hasLastUsed ? undefined : recent.find((s) => s.provider === picked.provider && s.model === picked.model);
    return {
      ...picked,
      effort: from?.effort || effort,
      permissionMode: from?.permissionMode || permissionMode,
    };
  }, [
    providerStatuses,
    sessions,
    settings.lastUsedEffort,
    settings.lastUsedModel,
    settings.lastUsedPermissionMode,
    settings.lastUsedProvider,
  ]);

  // Computed once per change (not per render) and kept identical while its values are equal
  const defaultDraftConfigLatest = useMemo(() => pickDefaultProvider(), [pickDefaultProvider]);
  const defaultDraftConfig = useMemo(
    () => defaultDraftConfigLatest,
    [
      defaultDraftConfigLatest.provider,
      defaultDraftConfigLatest.model,
      defaultDraftConfigLatest.effort,
      defaultDraftConfigLatest.permissionMode,
    ]
  );

  const handleAddProject = async () => {
    const folder = await window.commandDeck.pickFolder();
    if (!folder) return;
    const proj = await window.commandDeck.addProject(folder);
    setProjects((prev) => (prev.some((p) => p.id === proj.id) ? prev : [proj, ...prev]));
    openNewChatDraft(proj.id);
  };

  const handleStartNewFromDraft = async (
    prompt: string,
    draft: {
      projectId: string | null;
      provider: ProviderId;
      model: string;
      effort: EffortLevel;
      ultracode?: boolean;
      permissionMode: PermissionMode;
      claudeAccountId?: string;
      attachments?: ChatFileAttachment[];
    }
  ) => {
    const targetProjectId = draft.projectId || '__no_folder__';
    const sess = await window.commandDeck.createSession({
      projectId: targetProjectId,
      provider: draft.provider,
      model: draft.model,
      effort: draft.effort,
      ultracode: draft.ultracode,
      permissionMode: draft.permissionMode,
      claudeAccountId: draft.claudeAccountId,
    });
    void handleUpdateSettings({
      lastUsedProvider: draft.provider,
      lastUsedModel: draft.model,
      lastUsedEffort: draft.effort,
      lastUsedPermissionMode: draft.permissionMode,
    });
    setActiveSessionId(sess.id);
    const res = await window.commandDeck.sendMessage({
      sessionId: sess.id,
      prompt,
      attachments: draft.attachments,
      provider: draft.provider,
      model: draft.model,
      effort: draft.effort,
      permissionMode: draft.permissionMode,
    });
    if (!res.ok) throw new Error(res.error || 'Failed to run CLI');
  };

  const handleAddWorktreeAsProject = async (worktreePath: string) => {
    const proj = await window.commandDeck.addProject(worktreePath);
    setProjects((prev) => (prev.some((p) => p.id === proj.id) ? prev : [proj, ...prev]));
    const def = pickDefaultProvider();
    const sess = await window.commandDeck.createSession({
      projectId: proj.id,
      provider: def.provider,
      model: def.model,
      effort: def.effort,
      permissionMode: def.permissionMode,
    });
    setActiveSessionId(sess.id);
  };

  const handleNewSession = async (projectId: string, parentId?: string) => {
    const parent = parentId ? sessions.find((s) => s.id === parentId) : undefined;
    const def = pickDefaultProvider();
    // A sub-session takes its parent's model, unless that provider isn't connected any more.
    const modelFrom = parent && !isProviderDisconnected(providerStatuses, parent.provider) ? parent : def;
    const sess = await window.commandDeck.createSession({
      projectId,
      parentId,
      title: parent ? `Sub-session of ${parent.title.slice(0, 26)}` : 'New session',
      subagentRole: parent ? 'Manual Sub-session' : undefined,
      provider: modelFrom.provider,
      model: modelFrom.model,
      effort: parent ? parent.effort : def.effort,
      permissionMode: parent ? parent.permissionMode : def.permissionMode,
    });
    if (parentId) {
      const rootId = resolveRootThreadId(sessionsRef.current, parentId) || parentId;
      if (primarySessionIdRef.current !== rootId) {
        setActiveSessionId(rootId);
        setFocusedPane('primary');
      }
      setLineagePanelHistory([]);
      setLineagePanelSessionId(sess.id);
    } else {
      setActiveSessionId(sess.id);
    }
  };

  const handleRenameSession = async (sessionId: string, title: string) => {
    try {
      // The main process broadcasts session-updated, which updates every view (and the phone)
      await window.commandDeck.renameSession(sessionId, title);
    } catch (err) {
      console.error('Rename failed', err);
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    await window.commandDeck.deleteSession(sessionId);
    setSessions((prev) => prev.filter((s) => s.id !== sessionId && s.parentId !== sessionId));
    if (activeSessionId === sessionId) setActiveSessionId(null);
    if (splitSessionId === sessionId) {
      setSplitSessionId(null);
      setFocusedPane('primary');
    }
    if (lineagePanelSessionId === sessionId) {
      setLineagePanelSessionId(null);
      setLineagePanelHistory([]);
    }
  };

  const handleSendMessageFor = async (
    sessionId: string,
    prompt: string,
    overrides: {
      provider: ProviderId;
      model: string;
      effort: EffortLevel;
      permissionMode: PermissionMode;
      attachments?: ChatFileAttachment[];
    }
  ) => {
    autoHandoffTriggeredRef.current.delete(sessionId);
    const res = await window.commandDeck.sendMessage({
      sessionId,
      prompt,
      ...overrides,
    });
    if (!res.ok) throw new Error(res.error || 'Failed to run CLI');
  };

  const handleQueueMessageFor = (sessionId: string, item: Omit<QueuedPromptItem, 'id'>) => {
    setQueuedBySession((prev) => ({
      ...prev,
      [sessionId]: [...(prev[sessionId] || []), { ...item, id: `${Date.now()}-${Math.random()}` }],
    }));
  };

  const handleRemoveQueuedMessage = (sessionId: string, queueId: string) => {
    setQueuedBySession((prev) => ({
      ...prev,
      [sessionId]: (prev[sessionId] || []).filter((q) => q.id !== queueId),
    }));
  };

  const handleSendQueuedNow = async (sessionId: string, queueId: string) => {
    const list = queuedRef.current[sessionId] || [];
    const target = list.find((q) => q.id === queueId);
    if (!target) return;

    // Remove the selected item from the queue immediately (other queued items stay in order)
    const remaining = list.filter((q) => q.id !== queueId);
    queuedRef.current = { ...queuedRef.current, [sessionId]: remaining };
    setQueuedBySession((prev) => ({
      ...prev,
      [sessionId]: (prev[sessionId] || []).filter((q) => q.id !== queueId),
    }));

    // Suppress automatic next-in-queue dispatch while interrupting the active turn
    suppressAutoQueueRef.current.add(sessionId);
    try {
      await window.commandDeck.stopSession(sessionId);
      await new Promise((r) => setTimeout(r, 120));
      autoHandoffTriggeredRef.current.delete(sessionId);
      const res = await window.commandDeck.sendMessage({
        sessionId,
        prompt: target.prompt,
        attachments: target.attachments,
        provider: target.provider,
        model: target.model,
        effort: target.effort,
        permissionMode: target.permissionMode,
      });
      if (!res.ok) requeueUnsent(sessionId, target);
    } finally {
      setTimeout(() => {
        suppressAutoQueueRef.current.delete(sessionId);
      }, 400);
    }
  };

  const handleClearQueue = (sessionId: string) => {
    setQueuedBySession((prev) => ({ ...prev, [sessionId]: [] }));
  };

  const handleQuickHandoffFor = async (
    fromSessionId: string,
    targetProvider: ProviderId,
    extraNotes?: string,
    pane: 'primary' | 'secondary' = 'primary'
  ) => {
    const next = await window.commandDeck.createHandoff({
      fromSessionId,
      targetProvider,
      targetModel: defaultModelForProvider(targetProvider),
      asSubsession: true,
      extraNotes,
    });
    if (pane === 'secondary') {
      setSplitSessionId(next.id);
      setFocusedPane('secondary');
    } else {
      setActiveSessionId(next.id);
      setFocusedPane('primary');
    }
  };

  const handleToggleSplit = () => {
    if (splitSessionId) {
      setSplitSessionId(null);
      setFocusedPane('primary');
      return;
    }
    const candidate =
      sessions.find((s) => s.id !== activeSessionId && s.parentId === activeSessionId) ||
      sessions.find((s) => s.id !== activeSessionId) ||
      null;
    if (candidate) {
      setSplitSessionId(candidate.id);
      setFocusedPane('secondary');
    }
  };

  const handleOpenFilePath = useCallback((rawPath: string, projPath?: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    // A local .exe asks "Launch program?" right away instead of opening the file preview pane.
    if (requestExecutableLaunch(trimmed)) return;
    const stripLine = (p: string) =>
      p
        .replace(/^file:\/\//i, '')
        .replace(/^\/([a-zA-Z]:)/, '$1')
        .replace(/#L\d+(?:-L\d+)?$/i, '')
        .replace(/:\d+(?::\d+)?$/, '')
        .replace(/\\/g, '/')
        .toLowerCase();
    const targetKey = stripLine(trimmed);
    const title =
      trimmed
        .replace(/#L\d+(?:-L\d+)?$/i, '')
        .replace(/:\d+(?::\d+)?$/, '')
        .split(/[\\/]/)
        .pop() || trimmed;

    setDockTabs((prev) => {
      const existing = prev.find((t) => t.kind === 'file' && stripLine(t.filePath) === targetKey);
      if (existing && existing.kind === 'file') {
        setActiveDockTabId(existing.id);
        return prev.map((t) =>
          t.kind === 'file' && t.id === existing.id
            ? { ...t, filePath: trimmed, projectPath: projPath || t.projectPath }
            : t
        );
      }
      const id = `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setActiveDockTabId(id);
      return [...prev, { id, kind: 'file', title, filePath: trimmed, projectPath: projPath }];
    });
  }, []);

  const handleOpenDiffFilePath = useCallback(
    (rawPath: string, projPath?: string) => {
      const clean = rawPath
        .replace(/^file:\/\//i, '')
        .replace(/^\/([a-zA-Z]:)/, '$1')
        .replace(/#L\d+(?:-L\d+)?$/i, '')
        .replace(/:\d+(?::\d+)?$/, '')
        .trim();
      if (!clean) return;
      const normClean = clean.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();

      const changed = gitInfo?.changedFiles || [];
      const gitMatch = changed.find((f) => {
        const nf = f.path.replace(/\\/g, '/').toLowerCase();
        return nf === normClean || normClean.endsWith(`/${nf}`) || nf.endsWith(`/${normClean}`);
      });
      if (gitMatch) {
        setInspectorTab('git');
        setRequestedDiffFile({ path: gitMatch.path, nonce: Date.now() });
        return;
      }

      handleOpenFilePath(rawPath, projPath);
    },
    [gitInfo?.changedFiles, handleOpenFilePath]
  );

  const handleCloseDockTab = useCallback(
    (tabId: string) => {
      setDockTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tabId);
        const next = prev.filter((t) => t.id !== tabId);
        if (activeDockTabId === tabId) {
          const fallback = next[Math.min(idx, next.length - 1)] || null;
          setActiveDockTabId(fallback?.id || null);
        }
        return next;
      });
    },
    [activeDockTabId]
  );

  const handleOpenCompareModal = useCallback(
    async (clickedSrc?: string, clickedName?: string) => {
      const gallery: CompareImageItem[] = [];
      const seen = new Set<string>();
      const pushItem = (src: string, label: string) => {
        if (!src || seen.has(src)) return;
        seen.add(src);
        gallery.push({ src, label });
      };

      // Gather images from the active session (loading messages + local paths on demand)
      if (activeSession) {
        let targetSession = activeSession;
        if (targetSession.messagesLoaded === false || targetSession.messagesPartial) {
          try {
            const loaded = await window.commandDeck.loadSession(targetSession.id);
            const found = loaded.find((s) => s.id === targetSession.id);
            if (found) targetSession = found;
          } catch {
            // ignore
          }
        }
        const rawCandidates: { dataUrl?: string; path?: string; label: string }[] = [];
        for (const m of targetSession.messages) {
          for (const im of m.images || []) {
            rawCandidates.push({
              dataUrl: im.dataUrl,
              path: im.path,
              label: im.caption || im.path?.split(/[\\/]/).pop() || 'Image',
            });
          }
          for (const b of m.blocks || []) {
            if (b.type === 'image') {
              rawCandidates.push({
                dataUrl: b.image.dataUrl,
                path: b.image.path,
                label: b.image.caption || b.image.path?.split(/[\\/]/).pop() || 'Image',
              });
            }
          }
        }
        // Load up to the 16 most recent images
        const recent = rawCandidates.slice(-16);
        for (const c of recent) {
          if (c.dataUrl) {
            pushItem(c.dataUrl, c.label);
          } else if (c.path) {
            try {
              const url = await window.commandDeck.loadLocalImage(c.path);
              if (url) pushItem(url, c.label);
            } catch {
              // ignore missing file
            }
          }
        }
      }

      if (clickedSrc) {
        pushItem(clickedSrc, clickedName || 'Selected image');
      }

      let before: CompareImageItem | null = null;
      let after: CompareImageItem | null = null;
      if (clickedSrc) {
        after = { src: clickedSrc, label: clickedName || 'After' };
        const other = [...gallery].reverse().find((g) => g.src !== clickedSrc);
        before = other || null;
      } else if (gallery.length >= 2) {
        before = gallery[gallery.length - 2];
        after = gallery[gallery.length - 1];
      } else if (gallery.length === 1) {
        after = gallery[0];
      }

      setCompareModal({ before, after, gallery });
    },
    [activeSession]
  );

  // A before/after pair tile in the chat (`x_before.png` + `x_after.png`) opens the slider on that pair.
  useEffect(() => {
    const onCompare = (e: Event) => {
      const d = (e as CustomEvent<CompareImagesDetail>).detail;
      if (!d?.before || !d?.after) return;
      const name = (p: string) => p.split(/[\\/]/).pop() || p;
      const load = async (p: string): Promise<CompareImageItem | null> => {
        try {
          const src = await window.commandDeck.loadLocalImage(p);
          return src ? { src, label: name(p) } : null;
        } catch {
          return null;
        }
      };
      void Promise.all([load(d.before), load(d.after)]).then(([before, after]) => {
        if (!before && !after) return;
        setCompareModal({ before, after, gallery: [before, after].filter((x): x is CompareImageItem => Boolean(x)) });
      });
    };
    window.addEventListener(COMPARE_IMAGES_EVENT, onCompare);
    return () => window.removeEventListener(COMPARE_IMAGES_EVENT, onCompare);
  }, []);

  const handleUpdateSessionConfigFor = async (
    sessionId: string,
    patch: Partial<Pick<Session, 'provider' | 'model' | 'effort' | 'ultracode' | 'permissionMode'>>
  ) => {
    const updated = await window.commandDeck.updateSessionConfig(sessionId, patch);
    if (updated) {
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    }
    const rememberPatch: Partial<AppSettings> = {};
    if (patch.provider) rememberPatch.lastUsedProvider = patch.provider;
    if (patch.model) rememberPatch.lastUsedModel = patch.model;
    if (patch.effort) rememberPatch.lastUsedEffort = patch.effort;
    if (patch.permissionMode) rememberPatch.lastUsedPermissionMode = patch.permissionMode;
    if (Object.keys(rememberPatch).length > 0) {
      void handleUpdateSettings(rememberPatch);
    }
  };

  const handleUpdateSettings = async (patch: Partial<AppSettings>) => {
    const next = await window.commandDeck.updateSettings(patch);
    setSettings(next);
    if (!next.wallpaperPath) setWallpaperDataUrl(null);
  };

  const handlePickWallpaper = async (): Promise<string | null> => {
    const res = await window.commandDeck.pickWallpaper();
    if (!res) return null;
    setFailedWallpaperUrl(null);
    setWallpaperDataUrl(res.dataUrl);
    const snap = await window.commandDeck.getInitialState();
    setSettings(snap.settings);
    return res.dataUrl;
  };

  const wallpaperTheme = useWallpaperTheme({
    active: stateHydrated && settings.themePreset === 'wallpaper',
    wallpaperUrl: wallpaperDataUrl,
    stored: settings.wallpaperTheme,
    onUpdateSettings: handleUpdateSettings,
  });
  const handleMatchWallpaper = async () => {
    const url = wallpaperDataUrl ?? (await handlePickWallpaper());
    if (url) await wallpaperTheme.enable(url);
  };

  // ---- Stable handlers for the memoised panes (each calls the latest closure when invoked) ----
  type SendOverrides = Parameters<typeof handleSendMessageFor>[2];
  type ConfigPatch = Parameters<typeof handleUpdateSessionConfigFor>[1];
  const stableStartNewFromDraft = useStableHandler(handleStartNewFromDraft);
  const stableAddProject = useStableHandler(() => void handleAddProject());
  // Sidebar props: the session list changes only when the sidebar's own fields do, and the handlers are
  // stable, so the memoised Sidebar skips every streamed frame.
  const pmSessionIds = useMemo(
    () => (showPmChats ? null : hiddenPmChats(pmThreads, sessions)),
    [pmThreads, showPmChats, sessions]
  );
  const sidebarSessions = useSidebarSessions(
    pmSessionIds && pmSessionIds.size > 0 ? sessions.filter((s) => !pmSessionIds.has(s.id)) : sessions
  );
  const sidebarSelectSession = useStableHandler((sid: string) => {
    ensureSessionLoadedRef.current(sid);
    setActiveSessionId(sid);
    setFocusedPane('primary');
  });
  const sidebarOpenSplit = useStableHandler((sid: string) => {
    if (sid === splitSessionId) {
      setSplitSessionId(null);
      setFocusedPane('primary');
    } else {
      ensureSessionLoadedRef.current(sid);
      setSplitSessionId(sid);
      setFocusedPane('secondary');
    }
  });
  const sidebarUpdateGroups = useStableHandler(
    (groups: NonNullable<AppSettings['projectGroups']>) => void handleUpdateSettings({ projectGroups: groups })
  );
  const sidebarRemoveProject = useStableHandler(async (id: string) => {
    await window.commandDeck.removeProject(id);
    setProjects((p) => p.filter((x) => x.id !== id));
    setSessions((s) => s.filter((x) => x.projectId !== id));
  });
  const openRenameProject = useStableHandler((project: Project) => setRenameProjectId(project.id));
  const handleSetProjectWorkflowMode = useStableHandler(async (projectId: string, mode: ProjectGitWorkflowMode) => {
    const updated = await window.commandDeck.setProjectWorkflowMode(projectId, mode);
    if (updated) applyRenamedProject(updated);
  });
  const sidebarToggleProject = useStableHandler(async (id: string, collapsed: boolean) => {
    await window.commandDeck.toggleProjectCollapsed(id, collapsed);
    setProjects((prev) => prev.map((p) => (p.id === id ? { ...p, collapsed } : p)));
  });
  const sidebarReorderProjects = useStableHandler((orderedIds: string[]) => {
    setProjects((prev) => {
      const byId = new Map(prev.map((p) => [p.id, p]));
      const next = orderedIds.map((id) => byId.get(id)).filter((p): p is Project => Boolean(p));
      for (const p of prev) {
        if (!orderedIds.includes(p.id)) next.push(p);
      }
      return next;
    });
    void window.commandDeck.reorderProjects(orderedIds);
  });
  const sidebarNewSessionScreen = useStableHandler(() => {
    openNewChatDraft(null);
    setFocusedPane('primary');
  });
  const sidebarNewSession = useStableHandler((pid: string, parentId?: string) => void handleNewSession(pid, parentId));
  const sidebarDeleteSession = useStableHandler((sid: string) => void handleDeleteSession(sid));
  const sidebarRenameSession = useStableHandler((sid: string, title: string) => void handleRenameSession(sid, title));
  const sidebarToggleSessionCollapse = useStableHandler(async (sid: string, collapsed: boolean) => {
    await window.commandDeck.updateSessionConfig(sid, { collapsed });
    setSessions((prev) => prev.map((s) => (s.id === sid ? { ...s, collapsed } : s)));
  });
  const sidebarOpenSettings = useStableHandler((t?: 'themes' | 'clis' | 'discord' | 'remote') =>
    setSettingsTab(t || 'themes')
  );
  const sidebarSetMode = useStableHandler((mode: 'threads' | 'projects') => {
    void handleUpdateSettings({ sidebarMode: mode });
  });
  const sidebarSetScopedProjectIds = useStableHandler((ids: string[]) => {
    void handleUpdateSettings({ sidebarProjectScopeIds: ids });
  });
  const sidebarUpdateSessionTriage = useStableHandler(
    (updates: Array<{ sessionId: string; patch: SessionTriagePatch }>) => {
      if (!updates.length) return;
      const byId = new Map(updates.map((u) => [u.sessionId, u.patch]));
      setSessions((prev) =>
        prev.map((s) => {
          const patch = byId.get(s.id);
          if (!patch) return s;
          const next = { ...s };
          for (const [k, v] of Object.entries(patch)) {
            if (v === null || v === undefined) {
              delete (next as Record<string, unknown>)[k];
            } else {
              (next as Record<string, unknown>)[k] = v;
            }
          }
          return next;
        })
      );
      void window.commandDeck.updateSessionTriage(updates);
    }
  );
  const sidebarMarkSessionUnread = useStableHandler((sid: string) => {
    setUnreadBySession((prev) => ({ ...prev, [sid]: 'finished' }));
    const cur = sessionsRef.current.find((s) => s.id === sid);
    const completedAt = cur?.lastRunCompletedAt || cur?.lastMessageAt || cur?.updatedAt || Date.now();
    sidebarUpdateSessionTriage([
      {
        sessionId: sid,
        patch: {
          lastVisitedAt: Math.max(0, completedAt - 1000),
          settledOverride: cur?.settledOverride === 'settled' ? 'unsettled' : undefined,
          settledAt: cur?.settledOverride === 'settled' ? null : undefined,
        },
      },
    ]);
  });
  const openNewProject = useCallback(() => setNewProjectOpen(true), []);
  const openImportClaude = useCallback(() => setImportClaudeOpen(true), []);
  const openThemes = useCallback(() => setSettingsTab('themes'), []);
  const stableToggleSplit = useStableHandler(handleToggleSplit);
  const stableToggleBrowser = useStableHandler(handleToggleBrowser);
  const relaunchApp = useCallback(() => void window.commandDeck.relaunchApp(), []);
  const openLightbox = useCallback((src: string, caption?: string, filePath?: string) => {
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      prevFocusBeforeLightboxRef.current = document.activeElement;
    }
    setOverflowMenuOpen(false);
    setLightboxTarget({ src, caption, filePath, gallery: collectImageGallery({ src, filePath }) });
  }, []);
  const closeLightbox = useCallback(() => setLightboxTarget(null), []);
  // While an expanded image preview or before/after comparison is open, make the underlying workspace
  // shell inert without unmounting anything so composer drafts, drawers, and the floating Raiden
  // widget keep their exact prior state and restore focus cleanly on close.
  useLayoutEffect(() => {
    const el = appShellRef.current as (HTMLDivElement & { inert: boolean }) | null;
    if (!el) return;
    if (lightboxTarget || compareModal || annotateTarget) {
      el.inert = true;
      return () => {
        el.inert = false;
      };
    }
    el.inert = false;
    const prev = prevFocusBeforeLightboxRef.current;
    prevFocusBeforeLightboxRef.current = null;
    if (prev && prev.isConnected) {
      prev.focus({ preventScroll: true });
    }
    return undefined;
  }, [lightboxTarget, annotateTarget, compareModal]);
  const annotateImage = useCallback((src: string, name?: string) => setAnnotateTarget({ src, name }), []);
  const stableCompareImage = useStableHandler((src: string, name?: string) => void handleOpenCompareModal(src, name));
  const consumeExternalAttachments = useCallback(() => setExternalAttachments([]), []);
  const rememberDefaults = useStableHandler((patch: Partial<AppSettings>) => {
    void handleUpdateSettings(patch);
  });
  const stableUpdateSettings = useStableHandler(handleUpdateSettings);

  // Primary pane
  const focusPrimaryPane = useCallback(() => setFocusedPane('primary'), []);
  const selectSessionPrimary = useCallback((sid: string) => {
    ensureSessionLoadedRef.current(sid);
    setActiveSessionId(sid);
    setFocusedPane('primary');
  }, []);
  const primarySendMessage = useStableHandler((prompt: string, overrides: SendOverrides) =>
    primarySession ? handleSendMessageFor(primarySession.id, prompt, overrides) : Promise.resolve()
  );
  const primaryQueueMessage = useStableHandler((item: Omit<QueuedPromptItem, 'id'>) => {
    if (primarySession) handleQueueMessageFor(primarySession.id, item);
  });
  const primaryRemoveQueued = useStableHandler((qid: string) => {
    if (primarySession) handleRemoveQueuedMessage(primarySession.id, qid);
  });
  const primarySendQueuedNow = useStableHandler((qid: string) => {
    if (primarySession) void handleSendQueuedNow(primarySession.id, qid);
  });
  const primaryClearQueue = useStableHandler(() => {
    if (primarySession) handleClearQueue(primarySession.id);
  });
  const primaryStop = useStableHandler(() => {
    if (primarySession) void window.commandDeck.stopSession(primarySession.id);
  });
  const primaryUpdateConfig = useStableHandler((patch: ConfigPatch) => {
    if (primarySession) void handleUpdateSessionConfigFor(primarySession.id, patch);
  });
  const primaryOpenFilePath = useStableHandler((fp: string) =>
    handleOpenFilePath(fp, primarySession?.cwd || primaryProject?.path)
  );
  const primaryOpenDiffFilePath = useStableHandler((fp: string) =>
    handleOpenDiffFilePath(fp, primarySession?.cwd || primaryProject?.path)
  );
  const primaryQuickHandoff = useStableHandler((prov: ProviderId, notes?: string) =>
    primarySession ? handleQuickHandoffFor(primarySession.id, prov, notes, 'primary') : Promise.resolve()
  );
  const primaryOpenHandoff = useCallback(() => {
    setFocusedPane('primary');
    setHandoffOpen(true);
  }, []);
  const primaryCompact = useStableHandler(async () => {
    if (primarySession) await window.commandDeck.compactSession(primarySession.id);
  });
  const primaryClear = useStableHandler(async () => {
    if (!primarySession) return;
    const updated = await window.commandDeck.clearSessionMessages(primarySession.id);
    if (updated) setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
  });

  // Secondary (split) pane — only rendered while secondarySession is set
  const focusSecondaryPane = useCallback(() => setFocusedPane('secondary'), []);
  const closeSplitPane = useCallback(() => {
    setSplitSessionId(null);
    setFocusedPane('primary');
  }, []);
  const selectSessionSecondary = useCallback((sid: string) => {
    ensureSessionLoadedRef.current(sid);
    setSplitSessionId(sid);
    setFocusedPane('secondary');
  }, []);
  const secondarySendMessage = useStableHandler((prompt: string, overrides: SendOverrides) =>
    secondarySession ? handleSendMessageFor(secondarySession.id, prompt, overrides) : Promise.resolve()
  );
  const secondaryQueueMessage = useStableHandler((item: Omit<QueuedPromptItem, 'id'>) => {
    if (secondarySession) handleQueueMessageFor(secondarySession.id, item);
  });
  const secondaryRemoveQueued = useStableHandler((qid: string) => {
    if (secondarySession) handleRemoveQueuedMessage(secondarySession.id, qid);
  });
  const secondarySendQueuedNow = useStableHandler((qid: string) => {
    if (secondarySession) void handleSendQueuedNow(secondarySession.id, qid);
  });
  const secondaryClearQueue = useStableHandler(() => {
    if (secondarySession) handleClearQueue(secondarySession.id);
  });
  const secondaryStop = useStableHandler(() => {
    if (secondarySession) void window.commandDeck.stopSession(secondarySession.id);
  });
  const secondaryUpdateConfig = useStableHandler((patch: ConfigPatch) => {
    if (secondarySession) void handleUpdateSessionConfigFor(secondarySession.id, patch);
  });
  const secondaryOpenFilePath = useStableHandler((fp: string) =>
    handleOpenFilePath(fp, secondarySession?.cwd || secondaryProject?.path)
  );
  const secondaryOpenDiffFilePath = useStableHandler((fp: string) =>
    handleOpenDiffFilePath(fp, secondarySession?.cwd || secondaryProject?.path)
  );
  const secondaryQuickHandoff = useStableHandler((prov: ProviderId, notes?: string) =>
    secondarySession ? handleQuickHandoffFor(secondarySession.id, prov, notes, 'secondary') : Promise.resolve()
  );
  const secondaryOpenHandoff = useCallback(() => {
    setFocusedPane('secondary');
    setHandoffOpen(true);
  }, []);
  const secondaryCompact = useStableHandler(async () => {
    if (secondarySession) await window.commandDeck.compactSession(secondarySession.id);
  });
  const secondaryClear = useStableHandler(async () => {
    if (!secondarySession) return;
    const updated = await window.commandDeck.clearSessionMessages(secondarySession.id);
    if (updated) setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
  });

  // Lineage dedicated right-side agent panel handlers
  const handleOpenLineageAgent = useStableHandler((sid: string, opts?: { fullSize?: boolean }) => {
    ensureSessionLoadedRef.current(sid);
    if (opts?.fullSize) {
      setActiveSessionId(sid);
      setFocusedPane('primary');
      if (lineagePanelSessionIdRef.current === sid) {
        setLineagePanelSessionId(null);
        setLineagePanelHistory([]);
      }
      return;
    }
    setLineagePanelHistory([]);
    setLineagePanelSessionId(sid);
  });
  const handleOpenLineageAgentInPanel = useStableHandler((sid: string) => {
    handleOpenLineageAgent(sid, { fullSize: false });
  });
  const handleNavigateLineageNested = useStableHandler((sid: string) => {
    const cur = lineagePanelSessionIdRef.current;
    if (cur && cur !== sid) {
      setLineagePanelHistory((prev) => [...prev.slice(-19), cur]);
    }
    setLineagePanelSessionId(sid);
  });
  const handleLineageGoBack = useStableHandler(() => {
    if (lineagePanelHistory.length > 0) {
      const prevId = lineagePanelHistory[lineagePanelHistory.length - 1]!;
      setLineagePanelHistory((h) => h.slice(0, -1));
      setLineagePanelSessionId(prevId);
      return;
    }
    if (lineageAgentSession?.parentId && lineageAgentSession.parentId !== activeRootThreadId) {
      setLineagePanelSessionId(lineageAgentSession.parentId);
    }
  });
  const handleCloseLineagePanel = useCallback(() => {
    // Closing the panel is purely a UI toggle — never stops or interrupts any running agent.
    setLineagePanelSessionId(null);
    setLineagePanelHistory([]);
  }, []);
  const handleOpenLineageFullSize = useStableHandler((sid: string) => {
    handleOpenLineageAgent(sid, { fullSize: true });
  });
  const handleStopLineageAgent = useStableHandler((sid: string) => {
    void window.commandDeck.stopSession(sid);
  });
  const handleToggleLineagePanel = useStableHandler(() => {
    if (lineagePanelSessionIdRef.current) {
      handleCloseLineagePanel();
      return;
    }
    const tree = buildLineageTree({
      sessions: inspectorLineageSessions,
      selectedSessionId: activeSession?.id || null,
      pendingConfirmSessionIds,
      unreadBySession,
    });
    const firstTarget = tree.activeBranches[0]?.session.id || tree.previousBranches[0]?.session.id;
    if (firstTarget) {
      setLineagePanelHistory([]);
      setLineagePanelSessionId(firstTarget);
    }
  });
  const lineageSendMessage = useStableHandler((prompt: string, overrides: SendOverrides) =>
    lineageAgentSession ? handleSendMessageFor(lineageAgentSession.id, prompt, overrides) : Promise.resolve()
  );
  const lineageQueueMessage = useStableHandler((item: Omit<QueuedPromptItem, 'id'>) => {
    if (lineageAgentSession) handleQueueMessageFor(lineageAgentSession.id, item);
  });
  const lineageRemoveQueued = useStableHandler((qid: string) => {
    if (lineageAgentSession) handleRemoveQueuedMessage(lineageAgentSession.id, qid);
  });
  const lineageSendQueuedNow = useStableHandler((qid: string) => {
    if (lineageAgentSession) void handleSendQueuedNow(lineageAgentSession.id, qid);
  });
  const lineageClearQueue = useStableHandler(() => {
    if (lineageAgentSession) handleClearQueue(lineageAgentSession.id);
  });
  const lineageStop = useStableHandler(() => {
    if (lineageAgentSession && !lineageAgentSession.originToolUseId) {
      void window.commandDeck.stopSession(lineageAgentSession.id);
    }
  });
  const lineageUpdateConfig = useStableHandler((patch: ConfigPatch) => {
    if (lineageAgentSession) void handleUpdateSessionConfigFor(lineageAgentSession.id, patch);
  });
  const lineageOpenFilePath = useStableHandler((fp: string) =>
    handleOpenFilePath(fp, lineageAgentSession?.cwd || lineageAgentProject?.path)
  );
  const lineageOpenDiffFilePath = useStableHandler((fp: string) =>
    handleOpenDiffFilePath(fp, lineageAgentSession?.cwd || lineageAgentProject?.path)
  );
  const lineageQuickHandoff = useStableHandler(async (prov: ProviderId, notes?: string) => {
    if (!lineageAgentSession) return;
    const next = await window.commandDeck.createHandoff({
      fromSessionId: lineageAgentSession.id,
      targetProvider: prov,
      targetModel: defaultModelForProvider(prov),
      asSubsession: true,
      extraNotes: notes,
    });
    handleNavigateLineageNested(next.id);
  });
  const lineageCompact = useStableHandler(async () => {
    if (lineageAgentSession) await window.commandDeck.compactSession(lineageAgentSession.id);
  });
  const lineageClear = useStableHandler(async () => {
    if (!lineageAgentSession) return;
    const updated = await window.commandDeck.clearSessionMessages(lineageAgentSession.id);
    if (updated) setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
  });

  // ---- Home: the Roadmap dashboard's host (projects, sessions, providers, usage, chat embedding) ----
  const roadmapProjects = useMemo<EnvironmentProject[]>(
    () =>
      projects
        .filter((p) => p.path && p.id !== '__no_folder__')
        .map((p) => ({
          environmentId: LOCAL_ENVIRONMENT_ID,
          id: p.id,
          title: getProjectDisplayName(p),
          workspaceRoot: p.path,
          ...(p.gitWorkflowMode ? { gitWorkflowMode: p.gitWorkflowMode } : {}),
        })),
    [projects]
  );
  // Only rebuilt while Home is on screen, and kept identical when nothing the dashboard reads changed
  // (sessions update on every streamed chunk).
  const roadmapShellsRef = useRef<{ key: string; shells: RoadmapThreadShell[] }>({ key: '', shells: [] });
  const roadmapThreadShells = useMemo(() => {
    if (!showHome) return roadmapShellsRef.current.shells;
    const shells: RoadmapThreadShell[] = [];
    for (const s of sessions) {
      if (s.originToolUseId) continue;
      shells.push({
        environmentId: LOCAL_ENVIRONMENT_ID,
        id: s.id,
        projectId: s.projectId,
        title: s.title,
        provider: s.provider,
        model: s.model,
        activity: sessionActivityWithDescendants(s, sessions, (sid) =>
          Boolean(pendingConfirmations[sid]?.length)
        ),
        archived: Boolean(s.archived),
        updatedAt: s.lastMessageAt || s.createdAt || 0,
        ...(s.worktree
          ? { worktreePath: s.worktree.path, branch: s.worktree.branch }
          : s.cwd
            ? { worktreePath: s.cwd }
            : {}),
      });
    }
    const key = JSON.stringify(shells);
    if (key === roadmapShellsRef.current.key) return roadmapShellsRef.current.shells;
    roadmapShellsRef.current = { key, shells };
    return shells;
  }, [showHome, sessions, pendingConfirmations]);
  const roadmapProviders = useMemo<ReadonlySet<RoadmapProviderId> | null>(
    () => primaryOfferedProviderSet(providerStatuses, ['claude', 'antigravity', 'codex'] as const),
    [providerStatuses]
  );
  const roadmapVoice = useMemo(() => resolveVoiceSettings(settings.voiceDictation), [settings.voiceDictation]);

  // The PM pane's embedded chat: one session at a time, so its handlers read the id from a ref.
  const embeddedChatIdRef = useRef<string | null>(null);
  const handleEmbeddedChatActive = useCallback((sid: string | null, expectedPrev?: string) => {
    setEmbeddedPmSessionId((prev) => {
      if (sid === null && expectedPrev && prev !== expectedPrev) return prev;
      return prev === sid ? prev : sid;
    });
  }, []);
  const embeddedSend = useStableHandler((prompt: string, overrides: SendOverrides) =>
    embeddedChatIdRef.current ? handleSendMessageFor(embeddedChatIdRef.current, prompt, overrides) : Promise.resolve()
  );
  const embeddedQueue = useStableHandler((item: Omit<QueuedPromptItem, 'id'>) => {
    if (embeddedChatIdRef.current) handleQueueMessageFor(embeddedChatIdRef.current, item);
  });
  const embeddedRemoveQueued = useStableHandler((qid: string) => {
    if (embeddedChatIdRef.current) handleRemoveQueuedMessage(embeddedChatIdRef.current, qid);
  });
  const embeddedSendQueuedNow = useStableHandler((qid: string) => {
    if (embeddedChatIdRef.current) void handleSendQueuedNow(embeddedChatIdRef.current, qid);
  });
  const embeddedClearQueue = useStableHandler(() => {
    if (embeddedChatIdRef.current) handleClearQueue(embeddedChatIdRef.current);
  });
  const embeddedStop = useStableHandler(() => {
    if (embeddedChatIdRef.current) void window.commandDeck.stopSession(embeddedChatIdRef.current);
  });
  const embeddedUpdateConfig = useStableHandler((patch: ConfigPatch) => {
    if (embeddedChatIdRef.current) void handleUpdateSessionConfigFor(embeddedChatIdRef.current, patch);
  });
  const embeddedOpenFilePath = useStableHandler((fp: string) => {
    const s = sessionsRef.current.find((x) => x.id === embeddedChatIdRef.current);
    handleOpenFilePath(fp, s?.cwd || projectsRef.current.find((p) => p.id === s?.projectId)?.path);
  });
  const embeddedCompact = useStableHandler(async () => {
    if (embeddedChatIdRef.current) await window.commandDeck.compactSession(embeddedChatIdRef.current);
  });
  const embeddedClear = useStableHandler(async () => {
    if (!embeddedChatIdRef.current) return;
    const updated = await window.commandDeck.clearSessionMessages(embeddedChatIdRef.current);
    if (updated) setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
  });
  const embeddedOpenInMain = useStableHandler((sid: string) => {
    setActiveSessionId(sid);
    setFocusedPane('primary');
  });

  const embeddedRoadmapChatCtx = useMemo<EmbeddedRoadmapChatCtxValue | null>(
    () =>
      showHome
        ? {
            sessions,
            projects,
            settings,
            providerStatuses,
            ollamaModels,
            queuedBySession,
            pendingConfirmations,
            loadFailedIds,
            defaultDraftConfig,
            embeddedChatIdRef,
            onEmbeddedChatActive: handleEmbeddedChatActive,
            ensureSessionLoaded,
            noopSelectDraft,
            openRenameProject,
            handleRespondConfirmation,
            embeddedOpenInMain,
            embeddedSend,
            embeddedQueue,
            embeddedRemoveQueued,
            embeddedSendQueuedNow,
            embeddedClearQueue,
            stableStartNewFromDraft,
            embeddedStop,
            embeddedUpdateConfig,
            rememberDefaults,
            stableAddProject,
            openImportClaude,
            openThemes,
            embeddedOpenFilePath,
            embeddedCompact,
            embeddedClear,
            annotateImage,
            stableCompareImage,
            openLightbox,
          }
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      showHome,
      showHome ? sessions : null,
      showHome ? projects : null,
      showHome ? settings : null,
      showHome ? providerStatuses : null,
      showHome ? ollamaModels : null,
      showHome ? queuedBySession : null,
      showHome ? pendingConfirmations : null,
      showHome ? loadFailedIds : null,
      showHome ? defaultDraftConfig : null,
    ]
  );

  const renderEmbeddedSessionChat = useCallback(
    (sid: string, opts: EmbeddedChatOptions) => <EmbeddedRoadmapChat sessionId={sid} opts={opts} />,
    []
  );

  const roadmapHost = useMemo<RoadmapHostValue>(
    () => ({
      projects: roadmapProjects,
      threadShells: roadmapThreadShells,
      availableProviders: roadmapProviders,
      providerStatuses,
      voice: roadmapVoice,
      usageSummary,
      refreshUsage: async () => {
        const u = await window.commandDeck.getUsageAnalytics({
          timeframe: '90d',
          providerFilter: 'all',
          projectFilter: 'all',
          forceRefresh: true,
        });
        setUsageSummary(u);
        writeCachedUsageSummary(u);
      },
      openSession: (sid) => {
        setActiveSessionId(sid);
        setFocusedPane('primary');
      },
      renderSessionChat: renderEmbeddedSessionChat,
      stageComposerText: (sid, text) => {
        setActiveSessionId(sid);
        setFocusedPane('primary');
        setExternalPromptInsert({ text, nonce: Date.now() });
      },
      startSession: async (input) => {
        const provider = input.provider as ProviderId;
        const effort = input.effort as EffortLevel;
        try {
          const sess = await window.commandDeck.createSession({
            projectId: input.projectId,
            title: input.title,
            provider,
            model: input.model,
            effort,
            ...(provider === 'codex' ? { codexEffort: input.effort } : {}),
            permissionMode: 'auto',
          });
          setSessions((prev) => (prev.some((s) => s.id === sess.id) ? prev : [sess, ...prev]));
          const res = await window.commandDeck.sendMessage({
            sessionId: sess.id,
            prompt: input.prompt,
            provider,
            model: input.model,
            effort,
            permissionMode: 'auto',
          });
          if (!res.ok) console.warn('PM agent message failed', res.error);
          return sess;
        } catch (err) {
          console.error('PM agent start failed', err);
          return null;
        }
      },
      setSessionModel: (sid, provider, model, effort) => {
        void window.commandDeck
          .updateSessionConfig(sid, {
            provider,
            model,
            effort: effort as EffortLevel,
            ...(provider === 'codex' ? { codexEffort: effort } : {}),
          })
          .then((updated) => {
            if (updated) setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
          })
          .catch(() => {});
      },
      startNow: (req) =>
        window.commandDeck
          .roadmapStartNow(req)
          .catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) })),
      kickOffDraft: async (input) => {
        const res = await window.commandDeck.roadmapKickoff({
          projectId: input.projectId,
          taskId: input.taskId,
          title: input.title,
          provider: input.provider,
          model: input.model,
          effort: input.effort,
        });
        if (!res.ok) {
          console.error('Roadmap kickoff failed', res.error);
          return null;
        }
        setActiveSessionId(res.sessionId);
        setFocusedPane('primary');
        setExternalPromptInsert({ text: input.prompt, nonce: Date.now() });
        return { sessionId: res.sessionId };
      },
      setProjectWorkflowMode: handleSetProjectWorkflowMode,
      openTaskGitAction: (input) => {
        setGitActionTarget({
          mode: input.mode,
          projectId: input.projectId,
          taskId: input.taskId,
          taskTitle: input.taskTitle,
        });
      },
      openPullRequests: (projectId) => {
        handleOpenPullRequests(projectId);
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      roadmapProjects,
      roadmapThreadShells,
      roadmapProviders,
      roadmapVoice,
      usageSummary,
      providerStatuses,
      renderEmbeddedSessionChat,
    ]
  );

  // Dock panel
  const closeAllDockTabs = useCallback(() => {
    setDockTabs([]);
    setActiveDockTabId(null);
  }, []);
  const newBrowserTab = useCallback((url?: string) => openBrowserTab(url, false), [openBrowserTab]);
  const updateDockTabTitle = useCallback((tabId: string, title: string) => {
    setDockTabs((prev) => prev.map((t) => (t.id === tabId && t.title !== title ? { ...t, title } : t)));
  }, []);
  const dockOpenFilePath = useCallback(
    (nextPath: string, projPath?: string) => handleOpenFilePath(nextPath, projPath),
    [handleOpenFilePath]
  );
  const dockViewGitDiff = useCallback(
    (fp: string, projPath?: string) => handleOpenDiffFilePath(fp, projPath),
    [handleOpenDiffFilePath]
  );
  const dockAttachFile = useCallback(async (absPath: string) => {
    const inspected = await window.commandDeck.inspectFiles([absPath]);
    if (inspected.length > 0) setExternalAttachments(inspected);
  }, []);
  const dockAttachScreenshot = useCallback((att: ChatFileAttachment) => setExternalAttachments([att]), []);
  const dockInsertPageText = useCallback(
    (text: string) => setExternalPromptInsert({ text, nonce: Date.now() }),
    []
  );

  // Inspector panel
  const activeProjectPath = activeProject?.path;
  const activeSessionIdForInspector = activeSession?.id || null;
  const inspectorRefreshGit = useCallback(
    () => void refreshGitAndConnectors(activeProjectPath, activeGitCwd),
    [refreshGitAndConnectors, activeProjectPath, activeGitCwd]
  );
  const inspectorOpenGitAction = useCallback(
    (mode: GitActionMode) => {
      if (!activeGitCwd) return;
      setGitActionTarget({
        mode,
        cwd: activeGitCwd,
        projectId: activeProject?.id,
        taskId: activeSession?.roadmapTask?.id,
        taskTitle: activeSession?.title,
      });
    },
    [activeGitCwd, activeProject?.id, activeSession?.roadmapTask?.id, activeSession?.title]
  );
  const inspectorRefreshContext = useCallback(
    () => void refreshContextBreakdown(activeSessionIdForInspector, activeProjectPath, true),
    [refreshContextBreakdown, activeSessionIdForInspector, activeProjectPath]
  );
  const inspectorRefreshUsage = useCallback(() => {
    void window.commandDeck
      .getUsageAnalytics({
        timeframe: '90d',
        providerFilter: 'all',
        projectFilter: 'all',
        forceRefresh: false,
      })
      .then((u) => {
        setUsageSummary(u);
        writeCachedUsageSummary(u);
      })
      .catch(() => {});
  }, []);
  const inspectorCompact = useCallback(async () => {
    if (!activeSessionIdForInspector) return;
    await window.commandDeck.compactSession(activeSessionIdForInspector);
  }, [activeSessionIdForInspector]);
  const openFolderInExplorer = useCallback((p: string) => void window.commandDeck.openPathInExplorer(p), []);
  const stableAddWorktree = useStableHandler((wt: string) => void handleAddWorktreeAsProject(wt));
  const openUsageDashboard = useCallback(() => setUsageDashboardOpen(true), []);
  const openRemoteSettings = useCallback(() => setSettingsTab('remote'), []);
  const toggleRemoteControl = useStableHandler(() => {
    const cur = settings.remoteControl || {
      enabled: false,
      mode: 'lan' as const,
      tunnelProvider: 'auto' as const,
      port: 47821,
      token: '',
    };
    void handleUpdateSettings({
      remoteControl: { ...cur, enabled: !cur.enabled },
    });
  });
  const toggleWhiplashClip = useStableHandler(
    () => void handleUpdateSettings({ showWhiplashClip: settings.showWhiplashClip === false })
  );
  // Changes only with the project/worktree or a git refresh (end of a turn), so an open diff isn't
  // re-fetched on every streamed update
  const inspectorGetDiff = useCallback(
    (f?: string) => (activeGitCwd ? window.commandDeck.getGitDiff(activeGitCwd, f) : Promise.resolve('')),
    [activeGitCwd, gitInfo]
  );
  const inspectorCommit = useCallback(
    (msg: string) =>
      activeGitCwd
        ? window.commandDeck.gitCommit(activeGitCwd, msg)
        : Promise.resolve({ ok: false, output: 'No project selected' }),
    [activeGitCwd]
  );

  // The picked handoff target, or the first one offered when it isn't connected.
  const handoffTargets = (['antigravity', 'claude', 'ollama'] as const).filter((p) => isProviderOffered(providerStatuses, p));
  const handoffTo = handoffTargets.includes(handoffTarget) ? handoffTarget : handoffTargets[0];

  const handleRunHandoff = async () => {
    if (!activeSession || !handoffTo) return;
    const targetModel =
      handoffTo === 'antigravity'
        ? 'gemini-4-neon'
        : handoffTo === 'ollama'
          ? ollamaModels[0] || ''
          : 'claude-sonnet-5-6';
    const next = await window.commandDeck.createHandoff({
      fromSessionId: activeSession.id,
      targetProvider: handoffTo,
      targetModel,
      asSubsession: handoffAsSub,
      extraNotes: handoffNotes,
    });
    setHandoffOpen(false);
    setHandoffNotes('');
    setActiveSessionId(next.id);
  };

  // Close contextual top-right overflow menu on outside click or Escape
  useEffect(() => {
    if (!overflowMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (overflowMenuRef.current && !overflowMenuRef.current.contains(e.target as Node)) {
        setOverflowMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOverflowMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [overflowMenuOpen]);

  // Cancel inline breadcrumb rename when switching sessions
  useEffect(() => {
    setRenamingBreadcrumb(false);
  }, [activeSession?.id, showHome]);

  const activeParentSession =
    focusedPane === 'secondary' && secondarySession ? secondaryParentSession : primaryParentSession;

  const browserOpen = dockTabs.some((t) => t.kind === 'browser');

  return (
    <>
    <div
      ref={appShellRef}
      aria-hidden={lightboxTarget || compareModal ? true : undefined}
      className="relative h-screen w-screen flex overflow-hidden"
      style={{ backgroundColor: 'var(--bg-base)' }}
    >
      {/* Continuous wallpaper / backdrop behind the whole window: the sidebar card, breadcrumb and window controls float on it */}
      <div className="absolute inset-0 pointer-events-none">
        <ThemeBackdrop
          settings={settings}
          wallpaperDataUrl={wallpaperPlayable ? wallpaperDataUrl : null}
          wide={showWorkspacePage}
          onWallpaperFailed={setFailedWallpaperUrl}
        />
      </div>

      {/* Floating Left Sidebar Card (integrated Chud Code branding at top + drag-resize) */}
      <Sidebar
        projects={projects}
        sessions={sidebarSessions}
        activeSessionId={activeSessionId}
        splitSessionId={splitSessionId}
        unreadBySession={unreadBySession}
        pendingConfirmSessionIds={pendingConfirmSessionIds}
        pendingConfirmKindBySession={pendingConfirmKindBySession}
        providerStatuses={providerStatuses}
        sidebarMode={settings.sidebarMode ?? 'threads'}
        workingShelfEnabled={settings.workingShelfEnabled !== false}
        scopedProjectIds={settings.sidebarProjectScopeIds ?? EMPTY_STRING_ARRAY}
        onSetSidebarMode={sidebarSetMode}
        onSetScopedProjectIds={sidebarSetScopedProjectIds}
        onUpdateSessionTriage={sidebarUpdateSessionTriage}
        onMarkSessionUnread={sidebarMarkSessionUnread}
        onSelectSession={sidebarSelectSession}
        onPreloadSession={ensureSessionLoaded}
        onOpenSplitSession={sidebarOpenSplit}
        onAddProject={stableAddProject}
        onNewProject={openNewProject}
        projectGroups={settings.projectGroups ?? EMPTY_PROJECT_GROUPS}
        onUpdateProjectGroups={sidebarUpdateGroups}
        onRemoveProject={sidebarRemoveProject}
        onRenameProject={openRenameProject}
        onSetProjectWorkflowMode={handleSetProjectWorkflowMode}
        onToggleProject={sidebarToggleProject}
        onReorderProjects={sidebarReorderProjects}
        onOpenNewSessionScreen={sidebarNewSessionScreen}
        onOpenHome={handleOpenHome}
        homeActive={showHome}
        onOpenPullRequests={sidebarOpenPullRequests}
        pullRequestsActive={showPullRequests}
        onToggleRaiden={handleToggleRaiden}
        dotsOpen={dotsOpen}
        dotsCallStatus={dotsState.callStatus}
        dotsMounted={dotsState.mounted}
        dotsEmbedFailed={dotsState.embedFailed}
        dotsDotName={dotsState.dotName}
        dotsTimerText={dotsState.timerText}
        onNewSession={sidebarNewSession}
        onDeleteSession={sidebarDeleteSession}
        onRenameSession={sidebarRenameSession}
        onToggleSessionCollapse={sidebarToggleSessionCollapse}
        onOpenSettings={sidebarOpenSettings}
      />

      {/* Right Workspace Column: Integrated Breadcrumb Top Strip + Main Body */}
      <div className="relative flex-1 flex flex-col min-w-0 h-full overflow-hidden">
        {/* Integrated Workspace Top Strip (no separate full-width toolbar; native window controls stay on right) */}
        <header className="relative z-30 h-10 shrink-0 flex items-center justify-between gap-3 pl-5 pr-[142px] titlebar-drag select-none">
          {/* Project / Thread Breadcrumb */}
          <div className="relative top-[5px] flex items-center gap-2 min-w-0 text-[13.5px] titlebar-no-drag">
            {showHome ? (
              <span className="font-medium text-slate-100 truncate">Home</span>
            ) : showPullRequests ? (
              <span className="font-medium text-slate-100 truncate">Pull Requests</span>
            ) : (
              <>
                {activeProject && (
                  <>
                    <span
                      className="text-slate-300/85 truncate max-w-[200px]"
                      title={activeProject.path}
                    >
                      {getProjectDisplayName(activeProject)}
                    </span>
                    <span className="text-slate-500/80 shrink-0">/</span>
                  </>
                )}
                {activeParentSession && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        if (focusedPane === 'secondary' && secondarySession) {
                          setSplitSessionId(activeParentSession.id);
                        } else {
                          setActiveSessionId(activeParentSession.id);
                        }
                      }}
                      className="text-slate-300/85 hover:text-white truncate max-w-[180px] transition-colors"
                      title={activeParentSession.title}
                    >
                      {activeParentSession.title}
                    </button>
                    <span className="text-slate-500/80 shrink-0">/</span>
                  </>
                )}
                {activeSession && renamingBreadcrumb ? (
                  <InlineTitleInput
                    initial={activeSession.title}
                    onCommit={(title) => {
                      setRenamingBreadcrumb(false);
                      void window.commandDeck
                        .renameSession(activeSession.id, title)
                        .catch((err) => console.error('Rename failed', err));
                    }}
                    onCancel={() => setRenamingBreadcrumb(false)}
                    className="min-w-[160px] w-[min(420px,38vw)] bg-black/45 border border-brand-400/50 rounded px-1.5 py-0.5 text-[13.5px] font-medium text-white outline-none"
                  />
                ) : (
                  <span
                    className={`font-semibold text-white truncate ${activeSession ? 'cursor-text' : ''}`}
                    title={activeSession ? `${activeSession.title} (double-click to rename)` : undefined}
                    onDoubleClick={() => {
                      if (activeSession) setRenamingBreadcrumb(true);
                    }}
                  >
                    {activeSession ? activeSession.title : 'New session'}
                  </span>
                )}
                {activeSession?.subagentRole && (
                  <span className="px-1.5 py-0.5 rounded bg-white/10 text-[11px] text-slate-200 shrink-0">
                    {activeSession.subagentRole}
                  </span>
                )}
              </>
            )}
          </div>

          {/* Find in Thread bar, when a chat pane has it open */}
          <div id={FIND_BAR_SLOT_ID} className="relative top-[2px] flex flex-1 justify-end" />

          {/* Quick Icon Controls (File Browser, In-App Browser, Settings) + Contextual Overflow Menu */}
          <div ref={overflowMenuRef} className="relative top-[6px] flex items-center gap-0.5 shrink-0 titlebar-no-drag">
            <button
              type="button"
              onClick={handleToggleFileBrowser}
              aria-label={fileBrowserOpen ? 'Hide project file browser' : 'Open project file browser'}
              aria-pressed={fileBrowserOpen}
              className={`h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors ${
                fileBrowserOpen
                  ? 'text-amber-300 bg-white/[0.12]'
                  : 'text-slate-300/80 hover:bg-white/[0.1] hover:text-white'
              }`}
              title={
                fileBrowserOpen
                  ? 'Hide project file browser (Ctrl+Shift+E)'
                  : 'Open project file browser (Ctrl+Shift+E)'
              }
            >
              <FolderTree className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={handleToggleBrowser}
              aria-label={browserOpen ? 'Toggle in-app browser' : 'Open in-app browser'}
              aria-pressed={browserOpen}
              className={`h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors ${
                browserOpen
                  ? 'text-brand-300 bg-white/[0.12]'
                  : 'text-slate-300/80 hover:bg-white/[0.1] hover:text-white'
              }`}
              title={
                browserOpen
                  ? 'Toggle in-app browser (Ctrl+B)'
                  : 'Open in-app browser (Ctrl+B)'
              }
            >
              <Globe className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setSettingsTab('themes')}
              aria-label="Settings"
              className={`h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors ${
                settingsTab
                  ? 'text-white bg-white/[0.14]'
                  : 'text-slate-300/80 hover:bg-white/[0.1] hover:text-white'
              }`}
              title="Settings"
            >
              <Settings className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setOverflowMenuOpen((o) => !o)}
              aria-label="Workspace actions menu"
              aria-expanded={overflowMenuOpen}
              title="More workspace actions"
              className={`relative h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors ${
                overflowMenuOpen
                  ? 'bg-white/[0.14] text-white'
                  : 'text-slate-300/85 hover:bg-white/[0.1] hover:text-white'
              }`}
            >
              <MoreVertical className="w-4 h-4" />
              {remoteStatus?.running && (
                <span
                  className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-emerald-400"
                  title="Remote Control active"
                />
              )}
            </button>

            {overflowMenuOpen && (
              <div
                role="menu"
                className="floating-theme-card absolute right-0 top-full mt-1.5 z-50 w-64 rounded-xl border py-1.5 text-[12.5px] text-slate-200"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOverflowMenuOpen(false);
                    setCommandPaletteOpen(true);
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-white/[0.08] text-left"
                >
                  <span className="flex items-center gap-2">
                    <Search className="w-3.5 h-3.5 text-slate-400" />
                    <span>Commands</span>
                  </span>
                  <kbd className="text-[10.5px] font-mono text-slate-500">Ctrl+K</kbd>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOverflowMenuOpen(false);
                    handleOpenHome();
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-white/[0.08] text-left"
                >
                  <span className="flex items-center gap-2">
                    <House className="w-3.5 h-3.5 text-slate-400" />
                    <span>Home (Roadmap)</span>
                  </span>
                  <kbd className="text-[10.5px] font-mono text-slate-500">Ctrl+Shift+M</kbd>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOverflowMenuOpen(false);
                    handleOpenPullRequests();
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-white/[0.08] text-left"
                >
                  <span className="flex items-center gap-2">
                    <GitPullRequest className="w-3.5 h-3.5 text-slate-400" />
                    <span>Pull Requests</span>
                  </span>
                  <kbd className="text-[10.5px] font-mono text-slate-500">Ctrl+Shift+G</kbd>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOverflowMenuOpen(false);
                    handleToggleRaiden();
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-white/[0.08] text-left"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <DotIcon className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    <span className="truncate">{dotDisplayName(dotsState.dotName)}</span>
                    {dotsState.callStatus === 'active' && (
                      <span className="text-[10.5px] text-emerald-300 tabular-nums shrink-0">
                        {dotsState.timerText || 'Live'}
                      </span>
                    )}
                  </span>
                  <kbd className="text-[10.5px] font-mono text-slate-500 shrink-0">Ctrl+Shift+D</kbd>
                </button>

                <div className="my-1 border-t border-white/[0.08]" />

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOverflowMenuOpen(false);
                    handleToggleSplit();
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-white/[0.08] text-left"
                >
                  <span className="flex items-center gap-2">
                    <Columns2
                      className={`w-3.5 h-3.5 ${splitSessionId ? 'text-brand-300' : 'text-slate-400'}`}
                    />
                    <span>{splitSessionId ? 'Close Split View' : 'Split View'}</span>
                  </span>
                  <span className="text-[10.5px] font-mono text-slate-500">/split</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOverflowMenuOpen(false);
                    setSettingsTab('remote');
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-white/[0.08] text-left"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <Smartphone
                      className={`w-3.5 h-3.5 shrink-0 ${
                        remoteStatus?.running ? 'text-emerald-300' : 'text-slate-400'
                      }`}
                    />
                    <span className="truncate">Remote Control</span>
                  </span>
                  {remoteStatus?.running && (
                    <span className="text-[10.5px] text-emerald-300 shrink-0">
                      {remoteStatus.clients.length > 0
                        ? `${remoteStatus.clients.length} connected`
                        : remoteStatus.mode === 'tunnel' && remoteStatus.tunnelState === 'connected'
                          ? 'Tunnel'
                          : 'LAN'}
                    </span>
                  )}
                </button>

                {!showWorkspacePage && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOverflowMenuOpen(false);
                      setDriftTrigger((c) => c + 1);
                    }}
                    className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-white/[0.08] text-left"
                  >
                    <span className="flex items-center gap-2">
                      <Sparkles className="w-3.5 h-3.5 text-slate-400" />
                      <span>Kansei Dorifto</span>
                    </span>
                  </button>
                )}

                <div className="my-1 border-t border-white/[0.08]" />

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOverflowMenuOpen(false);
                    setImportClaudeOpen(true);
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-white/[0.08] text-left"
                >
                  <span className="flex items-center gap-2">
                    <Download className="w-3.5 h-3.5 text-slate-400" />
                    <span>Import Local Chats</span>
                  </span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOverflowMenuOpen(false);
                    void window.commandDeck.relaunchApp();
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-white/[0.08] text-left"
                >
                  <span className="flex items-center gap-2">
                    <RotateCw className="w-3.5 h-3.5 text-slate-400" />
                    <span>Relaunch Chud Code</span>
                  </span>
                  <kbd className="text-[10.5px] font-mono text-slate-500">Ctrl+Shift+R</kbd>
                </button>
              </div>
            )}
          </div>
        </header>

        {/* Main Workspace Body (supports Home, single/split Chat + floating status card, FileBrowser, DockPanel) */}
        <div className="relative z-10 flex-1 flex min-w-0 min-h-0 overflow-hidden">
          <div className="relative flex-1 flex min-w-4 h-full overflow-hidden">
          {showHome ? (
            <div className="relative flex min-w-0 flex-1 flex-col">
              <div className="relative z-10 flex min-h-0 flex-1 flex-col">
                <ErrorBoundary label="home" className="m-4 self-start flex-1">
                  <Suspense fallback={null}>
                    <EmbeddedRoadmapChatContext.Provider value={embeddedRoadmapChatCtx}>
                      <RoadmapHostProvider value={roadmapHost}>
                        <RoadmapPage />
                      </RoadmapHostProvider>
                    </EmbeddedRoadmapChatContext.Provider>
                  </Suspense>
                </ErrorBoundary>
              </div>
            </div>
          ) : showPullRequests ? (
            <div className="relative flex min-w-0 flex-1 flex-col">
              <div className="relative z-10 flex min-h-0 flex-1 flex-col">
                <ErrorBoundary label="pull requests" className="m-4 self-start flex-1">
                  <Suspense fallback={null}>
                    <PullRequestsPage
                      projects={projects}
                      projectsHydrated={stateHydrated}
                      requestedProjectId={requestedPrProject}
                      refreshNonce={pullRequestsRefreshNonce}
                      onOpenSession={(sid) => {
                        setActiveSessionId(sid);
                        setFocusedPane('primary');
                      }}
                      onOpenGitAction={(target) => setGitActionTarget(target)}
                    />
                  </Suspense>
                </ErrorBoundary>
              </div>
            </div>
          ) : (
            <>
              <ErrorBoundary label="chat pane" className="m-4 self-start flex-1">
                <ChatCanvas
                  projects={projects}
                  selectedDraftProjectId={draftProjectId}
                  onSelectDraftProject={setDraftProjectId}
                  onRenameProject={openRenameProject}
                  project={primaryProject}
                  session={primarySession}
                  parentSession={primaryParentSession}
                  childSessions={primaryChildSessions}
                  settings={settings}
                  wallpaperDataUrl={wallpaperDataUrl}
                  providerStatuses={providerStatuses}
                  ollamaModels={ollamaModels}
                  queuedMessages={primarySession ? queuedBySession[primarySession.id] || EMPTY_QUEUE : EMPTY_QUEUE}
                  pendingConfirmation={primarySession ? pendingConfirmations[primarySession.id]?.[0] || null : null}
                  onRespondConfirmation={handleRespondConfirmation}
                  contextSkills={contextBreakdown?.details.skills}
                  isSplitPane={Boolean(secondarySession)}
                  isFocusedPane={focusedPane === 'primary'}
                  loadFailed={Boolean(primarySession && loadFailedIds[primarySession.id])}
                  onRetryLoad={ensureSessionLoaded}
                  onFocusPane={focusPrimaryPane}
                  onSelectSession={selectSessionPrimary}
                  onOpenSubagentPanel={handleOpenLineageAgentInPanel}
                  readOnly={Boolean(primarySession?.originToolUseId)}
                  onSendMessage={primarySendMessage}
                  onQueueMessage={primaryQueueMessage}
                  onRemoveQueuedMessage={primaryRemoveQueued}
                  onSendQueuedNow={primarySendQueuedNow}
                  onClearQueue={primaryClearQueue}
                  onStartNewFromDraft={stableStartNewFromDraft}
                  onStopSession={primaryStop}
                  onUpdateConfig={primaryUpdateConfig}
                  onRememberDefaults={rememberDefaults}
                  defaultDraftConfig={defaultDraftConfig}
                  onAddProject={stableAddProject}
                  onNewProject={openNewProject}
                  onOpenImportClaude={openImportClaude}
                  onOpenThemes={openThemes}
                  onOpenFilePath={primaryOpenFilePath}
                  onOpenDiffFilePath={primaryOpenDiffFilePath}
                  onQuickHandoff={primaryQuickHandoff}
                  onOpenHandoffModal={primaryOpenHandoff}
                  onCompactSession={primaryCompact}
                  onClearSession={primaryClear}
                  onToggleSplit={stableToggleSplit}
                  onToggleBrowser={stableToggleBrowser}
                  onRelaunchApp={relaunchApp}
                  onAnnotateImage={annotateImage}
                  onCompareImage={stableCompareImage}
                  onOpenLightbox={openLightbox}
                  externalAttachments={focusedPane === 'primary' ? externalAttachments : undefined}
                  onConsumeExternalAttachments={consumeExternalAttachments}
                  externalPromptInsert={focusedPane === 'primary' ? externalPromptInsert : null}
                  hideTopBar={!secondarySession}
                  hideBackdrop
                  centerInWindow={!secondarySession}
                  externalDriftTrigger={driftTrigger}
                />
              </ErrorBoundary>

              {secondarySession && (
                <div className="flex-1 flex min-w-0 h-full overflow-hidden border-l border-white/[0.1]">
                  <ErrorBoundary label="split chat pane" className="m-4 self-start flex-1">
                    <ChatCanvas
                      projects={projects}
                      selectedDraftProjectId={draftProjectId}
                      onSelectDraftProject={setDraftProjectId}
                      onRenameProject={openRenameProject}
                      project={secondaryProject}
                      session={secondarySession}
                      parentSession={secondaryParentSession}
                      childSessions={secondaryChildSessions}
                      settings={settings}
                      wallpaperDataUrl={wallpaperDataUrl}
                      providerStatuses={providerStatuses}
                      ollamaModels={ollamaModels}
                      queuedMessages={queuedBySession[secondarySession.id] || EMPTY_QUEUE}
                      pendingConfirmation={pendingConfirmations[secondarySession.id]?.[0] || null}
                      onRespondConfirmation={handleRespondConfirmation}
                      contextSkills={contextBreakdown?.details.skills}
                      isSplitPane
                      isFocusedPane={focusedPane === 'secondary'}
                      loadFailed={Boolean(secondarySession && loadFailedIds[secondarySession.id])}
                      onRetryLoad={ensureSessionLoaded}
                      onFocusPane={focusSecondaryPane}
                      onCloseSplitPane={closeSplitPane}
                      onSelectSession={selectSessionSecondary}
                      onOpenSubagentPanel={handleOpenLineageAgentInPanel}
                      readOnly={Boolean(secondarySession?.originToolUseId)}
                      onSendMessage={secondarySendMessage}
                      onQueueMessage={secondaryQueueMessage}
                      onRemoveQueuedMessage={secondaryRemoveQueued}
                      onSendQueuedNow={secondarySendQueuedNow}
                      onClearQueue={secondaryClearQueue}
                      onStartNewFromDraft={stableStartNewFromDraft}
                      onStopSession={secondaryStop}
                      onUpdateConfig={secondaryUpdateConfig}
                      onRememberDefaults={rememberDefaults}
                      defaultDraftConfig={defaultDraftConfig}
                      onAddProject={stableAddProject}
                      onNewProject={openNewProject}
                      onOpenImportClaude={openImportClaude}
                      onOpenThemes={openThemes}
                      onOpenFilePath={secondaryOpenFilePath}
                      onOpenDiffFilePath={secondaryOpenDiffFilePath}
                      onQuickHandoff={secondaryQuickHandoff}
                      onOpenHandoffModal={secondaryOpenHandoff}
                      onCompactSession={secondaryCompact}
                      onClearSession={secondaryClear}
                      onToggleSplit={stableToggleSplit}
                      onToggleBrowser={stableToggleBrowser}
                      onRelaunchApp={relaunchApp}
                      onAnnotateImage={annotateImage}
                      onCompareImage={stableCompareImage}
                      onOpenLightbox={openLightbox}
                      externalAttachments={focusedPane === 'secondary' ? externalAttachments : undefined}
                      onConsumeExternalAttachments={consumeExternalAttachments}
                      externalPromptInsert={focusedPane === 'secondary' ? externalPromptInsert : null}
                      hideBackdrop
                    />
                  </ErrorBoundary>
                </div>
              )}

              {/* Compact Floating Status Card (replaces permanent full-height right sidebar) */}
              <ErrorBoundary label="inspector panel" className="absolute top-2.5 right-4 z-30">
                <InspectorPanel
                  activeTab={inspectorTab}
                  onTabChange={setInspectorTab}
                  onRenameProject={openRenameProject}
                  onSetProjectWorkflowMode={handleSetProjectWorkflowMode}
                  project={activeProject}
                  session={activeSession}
                  gitInfo={gitInfo}
                  prStatus={gitPrStatus}
                  prLoading={gitPrLoading}
                  connectors={connectors}
                  ledger={ledger}
                  usageSummary={usageSummary}
                  providerStatuses={providerStatuses}
                  contextBreakdown={contextBreakdown}
                  contextLoading={contextLoading}
                  settings={settings}
                  requestedDiffFile={requestedDiffFile}
                  onRefreshGit={inspectorRefreshGit}
                  onOpenGitAction={inspectorOpenGitAction}
                  onRefreshContext={inspectorRefreshContext}
                  onRefreshUsage={inspectorRefreshUsage}
                  onUpdateSettings={stableUpdateSettings}
                  onCompactSession={inspectorCompact}
                  onOpenFolderInExplorer={openFolderInExplorer}
                  fileBrowserOpen={fileBrowserOpen}
                  onToggleFileBrowser={handleToggleFileBrowser}
                  onAddWorktreeAsProject={stableAddWorktree}
                  onOpenUsageDashboard={openUsageDashboard}
                  remoteClientCount={remoteStatus?.clients.length || 0}
                  onOpenRemoteSettings={openRemoteSettings}
                  onToggleRemoteControl={toggleRemoteControl}
                  onToggleWhiplashClip={toggleWhiplashClip}
                  onGetDiff={inspectorGetDiff}
                  onCommit={inspectorCommit}
                  lineageSessions={inspectorLineageSessions}
                  openLineageSessionId={lineagePanelSessionId}
                  pendingConfirmSessionIds={pendingConfirmSessionIds}
                  unreadBySession={unreadBySession}
                  onOpenLineageAgent={handleOpenLineageAgent}
                  onStopLineageAgent={handleStopLineageAgent}
                  onSelectParentSession={selectSessionPrimary}
                  onToggleLineagePanel={handleToggleLineagePanel}
                />
              </ErrorBoundary>
            </>
          )}
          </div>

          {!showWorkspacePage && lineageAgentSession && (
            <ErrorBoundary label="lineage agent panel" className="m-4 self-start" onDismiss={handleCloseLineagePanel}>
              <LineageAgentPanel
                projects={projects}
                project={lineageAgentProject}
                session={lineageAgentSession}
                parentSession={lineageAgentParentSession}
                childSessions={lineageAgentChildSessions}
                canGoBack={
                  lineagePanelHistory.length > 0 ||
                  Boolean(
                    lineageAgentSession.parentId &&
                      lineageAgentSession.parentId !== activeRootThreadId
                  )
                }
                onGoBack={handleLineageGoBack}
                onClose={handleCloseLineagePanel}
                onOpenFullSize={handleOpenLineageFullSize}
                onNavigateAgent={handleNavigateLineageNested}
                settings={settings}
                providerStatuses={providerStatuses}
                ollamaModels={ollamaModels}
                queuedMessages={queuedBySession[lineageAgentSession.id] || EMPTY_QUEUE}
                pendingConfirmation={pendingConfirmations[lineageAgentSession.id]?.[0] || null}
                onRespondConfirmation={handleRespondConfirmation}
                loadFailed={Boolean(loadFailedIds[lineageAgentSession.id])}
                onRetryLoad={ensureSessionLoaded}
                onSendMessage={lineageSendMessage}
                onQueueMessage={lineageQueueMessage}
                onRemoveQueuedMessage={lineageRemoveQueued}
                onSendQueuedNow={lineageSendQueuedNow}
                onClearQueue={lineageClearQueue}
                onStartNewFromDraft={stableStartNewFromDraft}
                onStopSession={lineageStop}
                onUpdateConfig={lineageUpdateConfig}
                onRememberDefaults={rememberDefaults}
                defaultDraftConfig={defaultDraftConfig}
                onAddProject={stableAddProject}
                onOpenImportClaude={openImportClaude}
                onOpenThemes={openThemes}
                onOpenFilePath={lineageOpenFilePath}
                onOpenDiffFilePath={lineageOpenDiffFilePath}
                onQuickHandoff={lineageQuickHandoff}
                onCompactSession={lineageCompact}
                onClearSession={lineageClear}
                onAnnotateImage={annotateImage}
                onCompareImage={stableCompareImage}
                onOpenLightbox={openLightbox}
              />
            </ErrorBoundary>
          )}

          {fileBrowserOpen && (
            <Suspense fallback={null}>
            <FileBrowserPane
              project={activeProject}
              gitInfo={gitInfo}
              activeFilePath={activeFileTabPath}
              onOpenFile={(absPath) => handleOpenFilePath(absPath, activeProject?.path)}
              onMentionFile={(relPath) =>
                setExternalPromptInsert({ text: `@${relPath}`, nonce: Date.now() })
              }
              onRefreshGit={() => void refreshGitAndConnectors(activeProject?.path)}
              onAddProject={() => void handleAddProject()}
              onClose={() => setFileBrowserOpen(false)}
            />
            </Suspense>
          )}

          {agentBrowserMounted && (
            <div
              aria-hidden
              style={{ position: 'fixed', left: -12000, top: 0, width: 1100, height: 800, pointerEvents: 'none' }}
              className="flex flex-col"
            >
              <Suspense fallback={null}>
                <BrowserPane
                  initialUrl="about:blank"
                  isActive
                  hidden
                  onClose={() => setAgentBrowserMounted(false)}
                />
              </Suspense>
            </div>
          )}

          {dockTabs.length > 0 && (
            <ErrorBoundary label="dock panel" className="m-4 self-start">
              <Suspense fallback={null}>
              <DockPanel
                tabs={dockTabs}
                activeTabId={activeDockTabId}
                activeProjectPath={activeProject?.path}
                gitInfo={gitInfo}
                browserAgentAction={browserAgentAction}
                onSelectTab={setActiveDockTabId}
                onCloseTab={handleCloseDockTab}
                onCloseAll={closeAllDockTabs}
                onNewBrowserTab={newBrowserTab}
                onUpdateTabTitle={updateDockTabTitle}
                onOpenFilePath={dockOpenFilePath}
                onViewGitDiff={dockViewGitDiff}
                onAttachFile={dockAttachFile}
                onAttachScreenshot={dockAttachScreenshot}
                onInsertPageText={dockInsertPageText}
                onAnnotateImage={annotateImage}
                onCompareImage={stableCompareImage}
              />
              </Suspense>
            </ErrorBoundary>
          )}
        </div>
      </div>

      {/* Draggable floating ChatGPT Dot widget (never replaces the coding workspace) */}
      {dotsOpen && (
        <ErrorBoundary label="dots widget" className="fixed top-12 right-4 z-40" onDismiss={handleCloseDots}>
          <Suspense fallback={null}>
            <DotsFloatingWidget
              dotsState={dotsState}
              expanded={dotsExpanded}
              occluded={dotsOccluded}
              onStateChange={setDotsState}
              onSetExpanded={setDotsExpanded}
              onHide={handleCloseDots}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {/* End-to-end pairing approval for Chud Code Mobile */}
      {remoteStatus?.pairRequests?.length ? (
        <RemotePairPrompt requests={remoteStatus.pairRequests} onStatus={setRemoteStatus} />
      ) : null}

      {/* Cards for chats that finished while another chat was open (Projects sidebar mode only) */}
      {settings.sidebarMode === 'projects' ? (
        <FinishedToasts
          toasts={finishedToasts}
          sessions={sessions}
          projects={projects}
          onOpen={openFinishedToast}
          onDismiss={dismissFinishedToast}
          onDismissAll={dismissAllFinishedToasts}
        />
      ) : null}

      {/* After a restart: chats it cut off, to resume in one click */}
      <InterruptedChatsCard
        projects={projects}
        onOpenSession={(id) => {
          setActiveSessionId(id);
        }}
      />

      {/* Approval cards for session tools (set_session_model, archive_session, start_session offers) */}
      <SessionApprovalCard
        onOpenSession={(id) => {
          setActiveSessionId(id);
        }}
      />

      {/* Settings / Themes Modal */}
      {settingsTab && (
        <ErrorBoundary label="modal" className="fixed bottom-4 right-4 z-[60]" onDismiss={() => setSettingsTab(null)}>
<Suspense fallback={null}>
          <SettingsModal
            initialTab={settingsTab}
            sessions={sessions}
            onSelectSession={(id) => {
              setSettingsTab(null);
              selectSessionPrimary(id);
            }}
            settings={settings}
            providerStatuses={providerStatuses}
            onClose={() => setSettingsTab(null)}
            onUpdateSettings={handleUpdateSettings}
            onPickWallpaper={handlePickWallpaper}
            onMatchWallpaper={handleMatchWallpaper}
            wallpaperThemeStatus={wallpaperTheme.status}
            wallpaperUnavailable={stateHydrated && Boolean(settings.wallpaperPath) && !wallpaperPlayable}
            onRefreshProviders={async () => {
              const [st, om] = await Promise.all([
                window.commandDeck.getProviderStatuses(true),
                window.commandDeck.getOllamaModels(),
              ]);
              setProviderStatuses(st);
              setOllamaModels(om);
            }}
            onOpenImportClaude={() => {
              setSettingsTab(null);
              setImportClaudeOpen(true);
            }}
          />
        </Suspense>
</ErrorBoundary>
      )}

      {/* Full-Screen Usage, Cost, Tokens & Limits Dashboard */}
      {usageDashboardOpen && (
        <ErrorBoundary label="modal" className="fixed bottom-4 right-4 z-[60]" onDismiss={() => setUsageDashboardOpen(false)}>
<Suspense fallback={null}>
          <UsageDashboardModal onClose={() => setUsageDashboardOpen(false)} providerStatuses={providerStatuses} />
        </Suspense>
</ErrorBoundary>
      )}

      {/* Ctrl+K Command Palette */}
      {commandPaletteOpen && (
      <Suspense fallback={null}>
      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        onRenameProject={openRenameProject}
        projects={projects}
        sessions={sessions}
        activeSession={activeSession}
        isSplitActive={Boolean(splitSessionId)}
        isBrowserOpen={dockTabs.some((t) => t.kind === 'browser')}
        isFileBrowserOpen={fileBrowserOpen}
        ollamaModels={ollamaModels}
        providerStatuses={providerStatuses}
        projectFiles={paletteProjectFiles}
        onPreviewFile={(fp) => handleOpenFilePath(fp, activeProject?.path)}
        onToggleBrowser={handleToggleBrowser}
        onToggleFileBrowser={handleToggleFileBrowser}
        onOpenHome={handleOpenHome}
        onOpenDots={handleToggleRaiden}
        dotName={dotsState.dotName}
        onOpenDotsExternal={handleOpenDotsExternal}
        onOpenImageCompare={() => void handleOpenCompareModal()}
        onSelectSession={(sid, split) => {
          if (split) {
            setSplitSessionId(sid);
            setFocusedPane('secondary');
          } else {
            setActiveSessionId(sid);
            setFocusedPane('primary');
          }
        }}
        onNewSessionInProject={(pid) => {
          openNewChatDraft(pid);
          setFocusedPane('primary');
        }}
        onToggleSplit={handleToggleSplit}
        onOpenHandoff={() => setHandoffOpen(true)}
        onCompactSession={() => {
          if (activeSession) void window.commandDeck.compactSession(activeSession.id);
        }}
        onClearSession={() => {
          if (!activeSession) return;
          void window.commandDeck.clearSessionMessages(activeSession.id).then((updated) => {
            if (updated) setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
          });
        }}
        onOpenSettings={(t) => setSettingsTab(t || 'themes')}
        onOpenUsageDashboard={() => setUsageDashboardOpen(true)}
        onOpenImportClaude={() => setImportClaudeOpen(true)}
        onRelaunchApp={() => void window.commandDeck.relaunchApp()}
        onSwitchModel={(provider, model) => {
          if (activeSession) {
            void handleUpdateSessionConfigFor(activeSession.id, { provider, model });
          } else {
            void handleUpdateSettings({ lastUsedProvider: provider, lastUsedModel: model });
          }
        }}
      />
      </Suspense>
      )}

      {/* New Project Modal */}
      {newProjectOpen && (
        <NewProjectModal
          onClose={() => setNewProjectOpen(false)}
          onCreated={(proj, warning) => {
            setNewProjectOpen(false);
            setProjects((prev) => (prev.some((p) => p.id === proj.id) ? prev : [proj, ...prev]));
            openNewChatDraft(proj.id);
            if (warning) window.alert(warning);
          }}
        />
      )}

      {/* Git Push / Create Pull Request Owner Confirmation Modal */}
      {gitActionTarget && (
        <GitActionConfirmModal
          target={gitActionTarget}
          onClose={() => setGitActionTarget(null)}
          onCompleted={() => {
            void refreshGitAndConnectors(activeProjectPath, activeGitCwd);
            setPullRequestsRefreshNonce((n) => n + 1);
          }}
        />
      )}

      {/* Rename Project Modal (display name only; the folder is never touched) */}
      {renameProject && (
        <RenameProjectModal
          key={renameProject.id}
          project={renameProject}
          onClose={() => setRenameProjectId(null)}
          onSave={async (projectId, displayName) => {
            const updated = await window.commandDeck.renameProject(projectId, displayName);
            if (updated) applyRenamedProject(updated);
            return updated;
          }}
        />
      )}

      {/* Import Claude Code Chats Modal */}
      {importClaudeOpen && (
        <ErrorBoundary label="modal" className="fixed bottom-4 right-4 z-[60]" onDismiss={() => setImportClaudeOpen(false)}>
<Suspense fallback={null}>
          <ImportClaudeModal
            onClose={() => setImportClaudeOpen(false)}
            onImported={async () => {
              const snap = await window.commandDeck.getInitialState();
              setProjects(snap.projects);
              setSessions(snap.sessions);
              setLedger(snap.ledger);
              if (!activeSessionId && snap.sessions[0]) {
                setActiveSessionId(snap.sessions[0].id);
              }
            }}
          />
        </Suspense>
</ErrorBoundary>
      )}

      {/* Click-to-Annotate Screenshot Modal */}
      {annotateTarget && (
        <ErrorBoundary label="modal" className="fixed bottom-4 right-4 z-[60]" onDismiss={() => setAnnotateTarget(null)}>
<Suspense fallback={null}>
          <ImageAnnotateModal
            src={annotateTarget.src}
            name={annotateTarget.name}
            onAttach={(att) => setExternalAttachments([att])}
            onClose={() => setAnnotateTarget(null)}
          />
        </Suspense>
</ErrorBoundary>
      )}

      {/* 1-Click Context Handoff Modal */}
      {handoffOpen && activeSession && (
        <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-6">
          <div
            style={{ backgroundColor: 'var(--sidebar-bg)' }}
            className="w-full max-w-[480px] rounded-2xl border border-white/15 shadow-2xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 font-semibold text-white">
                <ArrowRightLeft className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                <span>Hand Off Session Context</span>
              </div>
              <button
                type="button"
                onClick={() => setHandoffOpen(false)}
                className="p-1 rounded hover:bg-white/10 text-slate-400"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-[12.5px] text-slate-400 leading-relaxed">
              Packages your current git branch, recent commits, uncommitted changes, and the latest messages from{' '}
              <span className="text-white font-medium">{activeSession.title}</span> into a fresh turn on another CLI.
            </p>

            <div className="space-y-3 text-[12.5px]">
              <label className="block space-y-1">
                <span className="text-slate-300">Target provider</span>
                <select
                  value={handoffTo ?? ''}
                  disabled={!handoffTo}
                  onChange={(e) => setHandoffTarget(e.target.value as 'antigravity' | 'claude' | 'ollama')}
                  className="w-full bg-white/[0.06] border border-white/10 rounded-lg px-3 py-2 text-white"
                >
                  {handoffTargets.map((p) => (
                    <option key={p} value={p} className="bg-popover">
                      {p === 'antigravity'
                        ? 'Gemini (Gemini 4 Neon)'
                        : p === 'claude'
                          ? 'Claude (Sonnet)'
                          : `Local Qwen (${ollamaModels[0] || 'no model'})`}
                    </option>
                  ))}
                  {!handoffTo && <option value="" className="bg-popover">No provider connected</option>}
                </select>
              </label>

              <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={handoffAsSub}
                  onChange={(e) => setHandoffAsSub(e.target.checked)}
                />
                <span>Spawn as nested sub-session under this thread in sidebar</span>
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300">Next task instructions (optional)</span>
                <textarea
                  rows={3}
                  value={handoffNotes}
                  onChange={(e) => setHandoffNotes(e.target.value)}
                  placeholder="e.g. Finish implementing the Tokyo kaiju boss phase 3 camera shake..."
                  className="w-full bg-white/[0.05] border border-white/10 rounded-lg px-3 py-2 text-white placeholder:text-slate-500 resize-none"
                />
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setHandoffOpen(false)}
                className="px-3.5 py-1.5 rounded-lg text-[12.5px] bg-white/[0.07] hover:bg-white/[0.12] text-slate-200"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleRunHandoff()}
                disabled={!handoffTo}
                style={{ backgroundColor: 'var(--accent)' }}
                className="px-4 py-1.5 rounded-lg text-[12.5px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                Create Handoff Session
              </button>
            </div>
          </div>
        </div>
      )}

      {autoUpdateStatus &&
        (autoUpdateStatus.state === 'ready' || autoUpdateStatus.state === 'runtime-update-required') &&
        updateBannerDismissed !== `${autoUpdateStatus.state}:${autoUpdateStatus.targetCommit || ''}` && (
          <div className="fixed bottom-4 right-4 z-50 max-w-sm rounded-xl border border-emerald-400/35 bg-popover/95 backdrop-blur-md shadow-2xl px-3.5 py-2.5 text-[12px] text-slate-200 flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-emerald-200">
                {autoUpdateStatus.state === 'ready'
                  ? `Update ready${autoUpdateStatus.targetCommit ? ` (${autoUpdateStatus.targetCommit})` : ''}`
                  : `New Chud Code release available${autoUpdateStatus.targetVersion ? ` (v${autoUpdateStatus.targetVersion})` : ''}`}
              </div>
              <div className="text-[11px] text-slate-400 truncate">
                {autoUpdateStatus.state === 'ready'
                  ? autoUpdateStatus.notes || 'Applies automatically when you restart or close Chud Code.'
                  : 'Requires a fresh download because the Electron runtime updated.'}
              </div>
            </div>
            {autoUpdateStatus.state === 'ready' ? (
              <button
                type="button"
                onClick={() => void window.commandDeck.restartAndUpdate()}
                className="shrink-0 px-2.5 py-1 rounded-lg bg-emerald-400 text-slate-950 font-semibold text-[11.5px] hover:bg-emerald-300 transition-colors"
              >
                Restart
              </button>
            ) : (
              <button
                type="button"
                onClick={() =>
                  void window.commandDeck.openExternalUrl(
                    autoUpdateStatus.releasesUrl || 'https://github.com/ghilliepng/chudcode/releases'
                  )
                }
                className="shrink-0 px-2.5 py-1 rounded-lg bg-primary text-primary-foreground font-semibold text-[11.5px] hover:opacity-90 transition-opacity"
              >
                Download
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                setUpdateBannerDismissed(`${autoUpdateStatus.state}:${autoUpdateStatus.targetCommit || ''}`)
              }
              aria-label="Dismiss update notification"
              className="shrink-0 p-0.5 rounded text-slate-400 hover:text-white"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
    </div>

    {/* Top-layer Yes/No confirmation for clicked local .exe links (never launches without Yes) */}
    <LaunchExecutableDialog />

    {/* Top-layer click-to-zoom Image Lightbox (outside inert workspace shell, above all floating widgets) */}
    {lightboxTarget && (
      <ErrorBoundary label="image lightbox" className="fixed bottom-4 right-4 z-[600]" onDismiss={closeLightbox}>
        <ImageLightboxModal
          target={lightboxTarget}
          onClose={closeLightbox}
          onAttachDrawing={(att) => setExternalAttachments([att])}
          onCompare={stableCompareImage}
          onAttach={(filePath) => void dockAttachFile(filePath)}
          onOpenFile={(filePath) => handleOpenFilePath(filePath, activeProject?.path)}
        />
      </ErrorBoundary>
    )}

    {/* Top-layer Before / After Image Compare Slider (same unified media preview dialog layer) */}
    {compareModal && (
      <ErrorBoundary label="image compare" className="fixed bottom-4 right-4 z-[600]" onDismiss={() => setCompareModal(null)}>
        <Suspense fallback={null}>
          <ImageCompareModal
            initialBefore={compareModal.before}
            initialAfter={compareModal.after}
            gallery={compareModal.gallery}
            onClose={() => setCompareModal(null)}
            onAnnotate={(item) => {
              setCompareModal(null);
              setAnnotateTarget({ src: item.src, name: item.label });
            }}
          />
        </Suspense>
      </ErrorBoundary>
    )}
    </>
  );
}
