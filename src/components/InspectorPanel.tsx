import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  ExternalLink,
  FileCode2,
  FolderOpen,
  FolderTree,
  GitBranch,
  GitCommit,
  GitPullRequest,
  Monitor,
  Pencil,
  Plug,
  RefreshCw,
  Shield,
  SlidersHorizontal,
  Smartphone,
  Upload,
} from 'lucide-react';
import {
  formatPrStateLabel,
  resolveGitActionControls,
  type GitActionMode,
  type GitPrLookupResult,
  type ProjectGitWorkflowMode,
  type PullRequestDisplayState,
} from '../../shared/gitActions';
import type {
  AppSettings,
  ConnectorInfo,
  ContextCategoryRow,
  GitInfo,
  Project,
  ProviderStatus,
  Session,
  SessionContextBreakdown,
  UsageAnalyticsResponse,
  UsageLedgerEntry,
} from '../../shared/types';
import { formatTokens } from '../../shared/pricing';
import { getProjectDisplayName } from '../../shared/projectName';
import { autoCompactWindow, modelContextWindow } from '../../shared/autoCompact';
import type { UnreadBadgeState } from '../../shared/threadList';
import { buildLineageTree } from '../../shared/lineage';
import { IdleCompactControls, IdleCompactNotice } from './IdleCompactControls';
import { LineageSection } from './LineageSection';
import { useClaudePlan } from './hooks/useClaudePlan';
import {
  USAGE_BAR_CRITICAL_PCT,
  buildProviderUsageBlocks,
  formatCompactResetCountdown,
  formatSlotPercent,
  resolveUsageBarColor,
} from './usage/statusCardUsage';

export interface InspectorPanelProps {
  activeTab: 'overview' | 'git';
  onTabChange: (tab: 'overview' | 'git') => void;
  project: Project | null;
  session: Session | null;
  gitInfo: GitInfo | null;
  prStatus?: GitPrLookupResult | null;
  prLoading?: boolean;
  connectors: ConnectorInfo[];
  ledger: UsageLedgerEntry[];
  usageSummary: UsageAnalyticsResponse | null;
  /** Usage rows are shown for the connected ones. */
  providerStatuses: ProviderStatus[];
  contextBreakdown: SessionContextBreakdown | null;
  contextLoading: boolean;
  settings: AppSettings;
  onRefreshGit: () => void;
  onOpenGitAction?: (mode: GitActionMode) => void;
  onSetProjectWorkflowMode?: (projectId: string, mode: ProjectGitWorkflowMode) => void;
  onRefreshContext: () => void;
  onRefreshUsage?: () => void;
  onCompactSession: () => Promise<void>;
  onUpdateSettings?: (patch: Partial<AppSettings>) => void | Promise<void>;
  onOpenFolderInExplorer: (path: string) => void;
  onRenameProject?: (project: Project) => void;
  fileBrowserOpen?: boolean;
  onToggleFileBrowser?: () => void;
  onAddWorktreeAsProject: (worktreePath: string) => void;
  onOpenUsageDashboard: () => void;
  onToggleRemoteControl?: () => void;
  onOpenRemoteSettings?: () => void;
  remoteClientCount?: number;
  onToggleWhiplashClip: () => void;
  onGetDiff: (filePath?: string) => Promise<string>;
  onCommit: (message: string) => Promise<{ ok: boolean; output: string }>;
  requestedDiffFile?: { path: string; nonce: number } | null;
  /** Lineage data for the currently selected conversation (root + non-archived descendants). */
  lineageSessions?: readonly Session[];
  openLineageSessionId?: string | null;
  pendingConfirmSessionIds?: ReadonlySet<string>;
  unreadBySession?: Record<string, UnreadBadgeState>;
  onOpenLineageAgent?: (sessionId: string, opts?: { fullSize?: boolean }) => void;
  onStopLineageAgent?: (sessionId: string) => void;
  onSelectParentSession?: (sessionId: string) => void;
  onToggleLineagePanel?: () => void;
}

const CONTEXT_COLORS: Record<ContextCategoryRow['id'], string> = {
  messages: 'var(--accent)',
  system_tools: '#f97316',
  mcp_tools: '#10b981',
  system_prompt: '#eab308',
  memory_files: '#94a3b8',
  skills: '#94a3b8',
  mcp_instructions: '#94a3b8',
  custom_agents: '#94a3b8',
  other: '#94a3b8',
  autocompact_buffer: '#52525b',
  free_space: '#1e2430',
  mcp_tools_deferred: '#64748b',
  system_tools_deferred: '#64748b',
};

const COLLAPSED_STORAGE_KEY = 'chudcode.statusCardCollapsed';
const NARROW_AUTO_COLLAPSE_WIDTH = 1320;

function readInitialCollapsed(): boolean {
  try {
    const saved = localStorage.getItem(COLLAPSED_STORAGE_KEY);
    if (saved === '1') return true;
    if (saved === '0') return false;
  } catch {
    // ignore
  }
  return typeof window !== 'undefined' && window.innerWidth < NARROW_AUTO_COLLAPSE_WIDTH;
}

function formatCtxTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) {
    const v = n / 1_000_000;
    return `${v >= 10 || Math.abs(v - Math.round(v)) < 0.05 ? Math.round(v) : v.toFixed(1)}M`;
  }
  if (n >= 1_000) {
    const v = n / 1_000;
    return `${v >= 100 && Math.abs(v - Math.round(v)) < 0.05 ? Math.round(v) : Math.abs(v - Math.round(v)) < 0.05 ? Math.round(v) : v.toFixed(1)}K`;
  }
  return String(Math.round(n));
}

function prBadgeClasses(state: PullRequestDisplayState): string {
  switch (state) {
    case 'draft':
      return 'bg-brand-500/12 border-brand-400/30 border-dashed text-brand-200/85 hover:bg-brand-500/22 hover:border-brand-300/45';
    case 'open':
      return 'bg-brand-500/18 border-brand-400/42 text-brand-200 hover:bg-brand-500/28 hover:border-brand-300/55';
    case 'changes_requested':
      return 'bg-amber-500/18 border-amber-400/40 text-amber-200 hover:bg-amber-500/28';
    case 'approved':
      return 'bg-emerald-500/18 border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/28';
    case 'merged':
      return 'bg-purple-500/20 border-purple-400/40 text-purple-200 hover:bg-purple-500/30';
    case 'closed':
      return 'bg-rose-500/18 border-rose-400/35 text-rose-200 hover:bg-rose-500/28';
  }
}

function shortPrState(state: PullRequestDisplayState): string {
  switch (state) {
    case 'changes_requested':
      return 'Changes';
    default:
      return formatPrStateLabel(state);
  }
}

type ExpandedDrawer = null | 'environment' | 'git';

const InspectorPanelInner: React.FC<InspectorPanelProps> = ({
  activeTab,
  onTabChange,
  project,
  session,
  gitInfo,
  prStatus,
  prLoading = false,
  connectors,
  ledger,
  usageSummary,
  providerStatuses,
  contextBreakdown,
  contextLoading,
  settings,
  onRefreshGit,
  onOpenGitAction,
  onSetProjectWorkflowMode,
  onRefreshContext,
  onRefreshUsage,
  onCompactSession,
  onUpdateSettings,
  onOpenFolderInExplorer,
  onRenameProject,
  fileBrowserOpen,
  onToggleFileBrowser,
  onAddWorktreeAsProject,
  onOpenUsageDashboard,
  onToggleRemoteControl,
  onOpenRemoteSettings,
  remoteClientCount = 0,
  onToggleWhiplashClip,
  onGetDiff,
  onCommit,
  requestedDiffFile,
  lineageSessions,
  openLineageSessionId,
  pendingConfirmSessionIds,
  unreadBySession,
  onOpenLineageAgent,
  onStopLineageAgent,
  onSelectParentSession,
  onToggleLineagePanel,
}) => {
  const [collapsed, setCollapsed] = useState<boolean>(readInitialCollapsed);
  const manualCollapseOverrideRef = useRef<boolean>(false);

  // On narrow windows (< 1180px), gracefully tuck into the compact pill unless the user manually toggled it
  useEffect(() => {
    const onResize = () => {
      if (manualCollapseOverrideRef.current) return;
      if (window.innerWidth < NARROW_AUTO_COLLAPSE_WIDTH) {
        setCollapsed(true);
      } else {
        try {
          if (localStorage.getItem(COLLAPSED_STORAGE_KEY) !== '1') setCollapsed(false);
        } catch {
          setCollapsed(false);
        }
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const [openDrawer, setOpenDrawer] = useState<ExpandedDrawer>(
    activeTab === 'git' ? 'git' : null
  );
  const [expandedProvider, setExpandedProvider] = useState<
    'claude' | 'antigravity' | 'codex' | null
  >(null);
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  const [diffText, setDiffText] = useState<string>('');
  const [commitMsg, setCommitMsg] = useState('');
  const [commitStatus, setCommitStatus] = useState<string | null>(null);
  const [cardContextMenu, setCardContextMenu] = useState<{ x: number; y: number } | null>(null);
  const cardContextMenuRef = useRef<HTMLDivElement | null>(null);
  const commitInputRef = useRef<HTMLInputElement | null>(null);
  const [expandedCtxGroups, setExpandedCtxGroups] = useState<Record<string, boolean>>({});
  const [contextBreakdownOpen, setContextBreakdownOpen] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [autoCompactEditorOpen, setAutoCompactEditorOpen] = useState(false);
  const [draftAutoCompactPct, setDraftAutoCompactPct] = useState<number | null | undefined>(undefined);

  useEffect(() => {
    if (!cardContextMenu) return;
    const onDown = (e: MouseEvent) => {
      if (cardContextMenuRef.current && !cardContextMenuRef.current.contains(e.target as Node)) {
        setCardContextMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCardContextMenu(null);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [cardContextMenu]);

  const showGitActions = settings.showGitActions !== false;
  const isCollaborativePr = project?.gitWorkflowMode === 'collaborative-pr';
  const workflowMode: ProjectGitWorkflowMode = isCollaborativePr ? 'collaborative-pr' : 'solo';
  const activePr = prStatus?.pr ?? null;
  const gitControls = resolveGitActionControls({ workflowMode, gitInfo, activePr });
  const pushPolicy = gitControls.pushPolicy;

  const toggleCollapsed = () => {
    manualCollapseOverrideRef.current = true;
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(COLLAPSED_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  };

  const toggleDrawer = (target: Exclude<ExpandedDrawer, null>) => {
    setOpenDrawer((cur) => {
      const next = cur === target ? null : target;
      onTabChange(next === 'git' ? 'git' : 'overview');
      return next;
    });
  };

  // When a diff file is clicked from the chat transcript, ensure the card is visible and open Git diff
  useEffect(() => {
    if (!requestedDiffFile?.path) return;
    let active = true;
    setCollapsed(false);
    setOpenDrawer('git');
    setSelectedDiffFile(requestedDiffFile.path);
    setDiffText('Loading diff...');
    void onGetDiff(requestedDiffFile.path).then((txt) => {
      if (active) setDiffText(txt);
    });
    return () => {
      active = false;
    };
  }, [requestedDiffFile?.path, requestedDiffFile?.nonce, onGetDiff]);

  const toggleCtxGroup = (key: string) => {
    setExpandedCtxGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // Diff rows are rebuilt only when the diff text changes (not on every panel re-render)
  const diffRows = useMemo(
    () =>
      diffText.split('\n').map((line, idx) => (
        <div
          key={idx}
          className={
            line.startsWith('+') && !line.startsWith('+++')
              ? 'text-emerald-300 bg-emerald-500/10'
              : line.startsWith('-') && !line.startsWith('---')
                ? 'text-rose-300 bg-rose-500/10'
                : line.startsWith('@@')
                  ? 'text-brand-300'
                  : 'text-slate-400'
          }
        >
          {line}
        </div>
      )),
    [diffText]
  );

  // Live clock tick (every 15s while open) so reset countdowns stay fresh without unnecessary work when collapsed
  const [nowTick, setNowTick] = useState(() => Date.now());
  const usageCapturedAtRef = useRef<number>(Date.now());
  const wasCollapsedRef = useRef<boolean>(collapsed);
  useEffect(() => {
    usageCapturedAtRef.current = Date.now();
    setNowTick(Date.now());
  }, [usageSummary]);
  useEffect(() => {
    const justOpened = wasCollapsedRef.current && !collapsed;
    wasCollapsedRef.current = collapsed;
    if (collapsed) return;
    setNowTick(Date.now());
    if (justOpened && onRefreshUsage && Date.now() - usageCapturedAtRef.current >= 60_000) {
      onRefreshUsage();
    }
    const id = window.setInterval(() => setNowTick(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, [collapsed, onRefreshUsage]);

  // Build real usage blocks for Claude (Session, Weekly, Fable), Gemini, and GPT (Codex) from live usageSummary/ledger
  const claudePlan = useClaudePlan(!collapsed);
  const providerUsageBlocks = useMemo(
    () =>
      buildProviderUsageBlocks({
        usageSummary,
        ledger,
        settings,
        nowTick,
        usageCapturedAt: usageCapturedAtRef.current,
        claudePlan,
        providerStatuses,
      }),
    [ledger, settings, usageSummary, providerStatuses, nowTick, claudePlan]
  );

  // Fallback instant context breakdown before live /context finishes
  const effectiveContext: SessionContextBreakdown = useMemo(() => {
    if (contextBreakdown) return contextBreakdown;
    const maxTokens = session?.contextWindowTokens || 1_000_000;
    const u = session?.totalUsage || {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    const usedTokens = Math.min(maxTokens, session?.lastContextTokens || u.inputTokens + u.outputTokens);
    const autocompact = Math.min(Math.round(maxTokens * 0.055), 33_000);
    const freeTokens = Math.max(0, maxTokens - usedTokens - autocompact);
    const pctOf = (t: number) => Number(((t / Math.max(1, maxTokens)) * 100).toFixed(1));
    return {
      source: 'estimated',
      model: session?.model || 'claude',
      usedTokens,
      maxTokens,
      usedPct: Math.min(100, Math.round((usedTokens / Math.max(1, maxTokens)) * 100)),
      untilAutoCompactTokens: freeTokens,
      categories: [
        { id: 'messages', label: 'Messages', tokens: usedTokens, pct: pctOf(usedTokens), group: 'active' },
        {
          id: 'autocompact_buffer',
          label: 'Autocompact buffer',
          tokens: autocompact,
          pct: pctOf(autocompact),
          group: 'reserve',
        },
        {
          id: 'free_space',
          label: 'Free space',
          tokens: freeTokens,
          pct: pctOf(freeTokens),
          group: 'reserve',
        },
      ],
      details: {
        mcpTools: connectors.map((c) => ({ name: c.name, detail: `${c.source} · ${c.transport}`, tokens: 0 })),
        memoryFiles: [],
        skills: [],
        customAgents: [],
      },
    };
  }, [contextBreakdown, session, connectors]);

  const savedAutoCompactPct =
    settings.autoCompactPct === 0 ||
    (typeof settings.autoCompactPct === 'number' &&
      settings.autoCompactPct >= 20 &&
      settings.autoCompactPct <= 95)
      ? Math.round(settings.autoCompactPct)
      : null;
  const activeAutoCompactPct =
    draftAutoCompactPct !== undefined ? draftAutoCompactPct : savedAutoCompactPct;

  const commitAutoCompactPct = (next: number | null) => {
    setDraftAutoCompactPct(undefined);
    if (next === savedAutoCompactPct) return;
    void onUpdateSettings?.({ autoCompactPct: next });
  };

  // Apply custom auto-compact threshold live on top of the context breakdown
  const displayContext = useMemo(() => {
    const maxTokens = Math.max(1, effectiveContext.maxTokens);
    const usedTokens = effectiveContext.usedTokens;
    const defaultBufferRow = effectiveContext.categories.find((c) => c.id === 'autocompact_buffer');
    const defaultBufferTokens =
      defaultBufferRow?.tokens ?? Math.min(Math.round(maxTokens * 0.055), 33_000);
    const defaultTriggerPct = Math.max(
      20,
      Math.min(99, Math.round(((maxTokens - defaultBufferTokens) / maxTokens) * 100))
    );

    if (activeAutoCompactPct === null) {
      return {
        breakdown: effectiveContext,
        triggerTokens: Math.max(0, maxTokens - defaultBufferTokens),
        defaultBufferTokens,
        defaultTriggerPct,
        overThreshold: effectiveContext.untilAutoCompactTokens <= 0 && usedTokens > 0,
      };
    }

    const pctOf = (t: number) => Number(((t / maxTokens) * 100).toFixed(1));
    const nonReserve = effectiveContext.categories.filter((c) => c.group !== 'reserve');

    if (activeAutoCompactPct === 0) {
      const freeTokens = Math.max(0, maxTokens - usedTokens);
      return {
        breakdown: {
          ...effectiveContext,
          untilAutoCompactTokens: freeTokens,
          categories: [
            ...nonReserve.filter((c) => c.group === 'active'),
            {
              id: 'autocompact_buffer' as const,
              label: 'Autocompact (off)',
              tokens: 0,
              pct: 0,
              group: 'reserve' as const,
            },
            {
              id: 'free_space' as const,
              label: 'Free space',
              tokens: freeTokens,
              pct: pctOf(freeTokens),
              group: 'reserve' as const,
            },
            ...nonReserve.filter((c) => c.group === 'deferred'),
          ],
        },
        triggerTokens: maxTokens,
        defaultBufferTokens,
        defaultTriggerPct,
        overThreshold: false,
      };
    }

    // A share of the model's window; a project that sets a smaller window (maxTokens) keeps it.
    const triggerTokens = Math.min(
      maxTokens,
      autoCompactWindow(activeAutoCompactPct, modelContextWindow(session?.model, settings.pricing))
    );
    // The panel is drawn against that cap. Claude compacts a buffer's width below it, other CLIs at it.
    const capPct = (t: number) => Number(((t / Math.max(1, triggerTokens)) * 100).toFixed(1));
    const bufferTokens = !session || session.provider === 'claude' ? defaultBufferTokens : 0;
    const freeTokens = Math.max(0, triggerTokens - bufferTokens - usedTokens);
    return {
      breakdown: {
        ...effectiveContext,
        maxTokens: triggerTokens,
        usedPct: Math.round(capPct(usedTokens)),
        untilAutoCompactTokens: freeTokens,
        categories: [
          ...nonReserve.filter((c) => c.group === 'active').map((c) => ({ ...c, pct: capPct(c.tokens) })),
          {
            id: 'autocompact_buffer' as const,
            label: 'Autocompact buffer',
            tokens: bufferTokens,
            pct: capPct(bufferTokens),
            group: 'reserve' as const,
          },
          {
            id: 'free_space' as const,
            label: 'Free before compact',
            tokens: freeTokens,
            pct: capPct(freeTokens),
            group: 'reserve' as const,
          },
          ...nonReserve.filter((c) => c.group === 'deferred'),
        ],
      },
      triggerTokens,
      defaultBufferTokens,
      defaultTriggerPct,
      overThreshold: usedTokens >= triggerTokens - bufferTokens && usedTokens > 0,
    };
  }, [effectiveContext, activeAutoCompactPct, session?.model, session?.provider, settings.pricing]);

  const handleViewDiff = async (filePath: string) => {
    setSelectedDiffFile(filePath);
    setDiffText('Loading diff...');
    const txt = await onGetDiff(filePath);
    setDiffText(txt);
  };

  const handleCommit = async () => {
    if (!commitMsg.trim()) return;
    const res = await onCommit(commitMsg);
    setCommitStatus(res.ok ? 'Committed!' : res.output);
    if (res.ok) {
      setCommitMsg('');
      setSelectedDiffFile(null);
      setDiffText('');
      onRefreshGit();
    }
  };

  const ctxPct = displayContext.breakdown.usedPct;
  const aheadCount = gitInfo?.ahead ?? 0;
  const behindCount = gitInfo?.behind ?? 0;
  const changedCount = gitInfo?.changedFiles.length ?? 0;
  const isWideExpanded = openDrawer === 'git';
  const isResting =
    openDrawer === null &&
    expandedProvider === null &&
    !contextBreakdownOpen &&
    !autoCompactEditorOpen;

  const runningLineageCount = useMemo(() => {
    if (!session || !lineageSessions?.length) return 0;
    return buildLineageTree({
      sessions: lineageSessions,
      selectedSessionId: session.id,
      pendingConfirmSessionIds,
    }).runningCount;
  }, [session, lineageSessions, pendingConfirmSessionIds]);

  // Minimized floating pill (useful on narrow windows or when user collapses the card)
  if (collapsed) {
    return (
      <div className="absolute top-3 right-4 z-30 select-none">
        <button
          type="button"
          onClick={toggleCollapsed}
          className="floating-theme-card flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-[12.5px] hover:brightness-110 transition-all"
          title="Expand status card"
        >
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              runningLineageCount > 0 || session?.status === 'running'
                ? 'bg-brand-400 animate-pulse'
                : 'bg-emerald-400'
            }`}
          />
          <span className="font-medium truncate max-w-[120px]">
            {project ? getProjectDisplayName(project) : 'Environment'}
          </span>
          {runningLineageCount > 0 && (
            <span className="text-brand-300 font-medium tabular-nums text-[11.5px] shrink-0">
              {runningLineageCount} running
            </span>
          )}
          {gitInfo?.isRepo && (
            <span className="text-slate-400 font-mono text-[11.5px] truncate max-w-[85px]">
              {gitInfo.branch}
            </span>
          )}
          <span className="text-slate-300 tabular-nums text-[12px]">
            {ctxPct}%
          </span>
          <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
        </button>
      </div>
    );
  }

  return (
    <aside
      aria-label="Workspace status"
      onContextMenu={(e) => {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        e.preventDefault();
        const menuW = 204;
        const menuH = 92;
        setCardContextMenu({
          x: Math.min(e.clientX, window.innerWidth - menuW - 8),
          y: Math.min(e.clientY, window.innerHeight - menuH - 8),
        });
      }}
      className={`floating-theme-card absolute top-3 right-4 z-30 flex flex-col rounded-[16px] border overflow-hidden select-none max-w-[calc(100%-24px)] max-h-[calc(100%-24px)] ${
        isWideExpanded ? 'w-[clamp(296px,17.5vw,396px)]' : 'w-[clamp(242px,15vw,362px)]'
      }`}
    >
      <div
        className={`overflow-y-auto composited-scroll px-4 py-3 flex flex-col text-[13px] ${
          isResting ? 'min-h-[min(39vh,420px)] justify-between gap-2' : 'space-y-2.5'
        }`}
      >
        {/* Environment Header + Current Project & Branch */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => toggleDrawer('environment')}
              className="flex items-center gap-2 min-w-0 text-left text-slate-200 hover:text-white transition-colors"
              title="Toggle environment, remote control, connectors & tools"
            >
              <Monitor className="w-4 h-4 text-slate-400 shrink-0" />
              <span className="text-[13.5px] font-medium truncate text-strong">Environment</span>
              {settings.remoteControl?.enabled && (
                <Smartphone
                  className="w-3.5 h-3.5 text-emerald-400 shrink-0"
                  aria-label="Remote Control active"
                />
              )}
              {openDrawer === 'environment' && (
                <ChevronUp className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              )}
            </button>

            <button
              type="button"
              onClick={toggleCollapsed}
              className="p-1 rounded-md hover:bg-white/10 text-slate-400 hover:text-white transition-colors shrink-0"
              title="Collapse status card"
              aria-label="Collapse status card"
            >
              <ChevronDown className="w-4 h-4" />
            </button>
          </div>

          <div className="flex items-center justify-between gap-2 text-[13px]">
            {project ? (
              <div className="group/envproj flex items-center gap-1 min-w-0">
                <button
                  type="button"
                  onClick={() => onOpenFolderInExplorer(project.path)}
                  className="flex items-center gap-2 min-w-0 text-slate-100 hover:text-white text-left transition-colors"
                  title={`Open ${project.path} in Explorer`}
                >
                  <FolderOpen className="w-4 h-4 text-slate-400 shrink-0" />
                  <span className="truncate font-medium">{getProjectDisplayName(project)}</span>
                </button>
                {onRenameProject && (
                  <button
                    type="button"
                    onClick={() => onRenameProject(project)}
                    className="opacity-0 group-hover/envproj:opacity-100 focus:opacity-100 p-1 rounded hover:bg-white/10 text-slate-400 hover:text-white transition-opacity shrink-0"
                    title="Rename project (display only)"
                    aria-label="Rename project"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                )}
              </div>
            ) : (
              <span className="flex items-center gap-2 min-w-0 text-slate-400">
                <FolderOpen className="w-4 h-4 text-slate-500 shrink-0" />
                <span className="truncate">No folder</span>
              </span>
            )}

            <div className="flex items-center gap-2 shrink-0">
              {gitInfo?.isRepo && (
                <button
                  type="button"
                  onClick={() => toggleDrawer('git')}
                  className="flex items-center gap-1.5 text-slate-200 hover:text-white transition-colors max-w-[116px]"
                  title={`Branch: ${gitInfo.branch}${gitInfo.headShort ? ` (${gitInfo.headShort})` : ''} — click for Git actions`}
                >
                  <GitBranch className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                  <span className="font-mono text-[12px] truncate">{gitInfo.branch}</span>
                </button>
              )}
              <span
                className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                  session?.status === 'running'
                    ? 'bg-brand-400 animate-pulse'
                    : 'bg-emerald-400'
                }`}
                title={session?.status === 'running' ? 'Session running' : 'Local environment active'}
              />
            </div>
          </div>
        </div>

        {/* Expandable Environment Drawer (This computer, Browse files, Remote Control, Connectors, Whiplash) */}
        {openDrawer === 'environment' && (
          <div className="rounded-lg bg-black/25 border border-white/[0.08] p-2.5 space-y-2.5 text-[12px]">
            <div className="flex items-center justify-between text-slate-300">
              <span className="flex items-center gap-1.5">
                <Monitor className="w-3.5 h-3.5 text-slate-400" />
                <span>This computer</span>
              </span>
              <span className="text-[11px] text-emerald-400">Active</span>
            </div>

            {project && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-slate-300">
                  <button
                    type="button"
                    onClick={() => onOpenFolderInExplorer(project.path)}
                    className="truncate text-[11.5px] text-slate-400 hover:text-white text-left min-w-0"
                    title={project.path}
                  >
                    {project.path}
                  </button>
                  <div className="flex items-center gap-1 shrink-0">
                    {onRenameProject && (
                      <button
                        type="button"
                        onClick={() => onRenameProject(project)}
                        className="px-1.5 py-0.5 rounded bg-white/[0.06] hover:bg-white/[0.12] text-[11px] text-slate-200 inline-flex items-center gap-1"
                        title="Rename project (display only)"
                      >
                        <Pencil className="w-2.5 h-2.5" />
                        <span>Rename</span>
                      </button>
                    )}
                    {onToggleFileBrowser && (
                      <button
                        type="button"
                        onClick={onToggleFileBrowser}
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[11px] shrink-0 transition-colors ${
                          fileBrowserOpen
                            ? 'bg-amber-400/15 border-amber-300/35 text-amber-200'
                            : 'bg-white/[0.05] hover:bg-white/[0.11] border-white/[0.1] text-slate-300 hover:text-white'
                        }`}
                        title={
                          fileBrowserOpen
                            ? 'Hide in-app file browser (Ctrl+Shift+E)'
                            : 'Browse project files in-app (Ctrl+Shift+E)'
                        }
                      >
                        <FolderTree className="w-3 h-3" />
                        <span>Browse</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {project && onSetProjectWorkflowMode && (
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-white/[0.06] text-slate-300">
                <span className="flex items-center gap-1.5 truncate" title="Choose solo local merges or collaborative GitHub Pull Requests for this project">
                  <GitPullRequest className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="truncate">Delivery</span>
                </span>
                <div className="flex shrink-0 rounded-md bg-white/[0.05] p-0.5 border border-white/[0.08] text-[10.5px]">
                  <button
                    type="button"
                    onClick={() => onSetProjectWorkflowMode(project.id, 'solo')}
                    style={!isCollaborativePr ? { backgroundColor: 'var(--accent)' } : undefined}
                    className={`px-1.5 py-0.5 rounded font-medium transition-colors ${
                      !isCollaborativePr ? 'text-primary-foreground' : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    Solo
                  </button>
                  <button
                    type="button"
                    onClick={() => onSetProjectWorkflowMode(project.id, 'collaborative-pr')}
                    style={isCollaborativePr ? { backgroundColor: 'var(--accent)' } : undefined}
                    className={`px-1.5 py-0.5 rounded font-medium transition-colors ${
                      isCollaborativePr ? 'text-primary-foreground' : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    PR review
                  </button>
                </div>
              </div>
            )}

            {onUpdateSettings && (
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-white/[0.06] text-slate-300">
                <span className="flex items-center gap-1.5 truncate">
                  <GitCommit className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="truncate">Git actions row</span>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-label="Show Git actions row"
                  aria-checked={showGitActions}
                  onClick={() => void onUpdateSettings({ showGitActions: !showGitActions })}
                  style={showGitActions ? { backgroundColor: 'var(--accent)' } : undefined}
                  className={`relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full transition-colors ${
                    showGitActions ? '' : 'bg-white/[0.16]'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                      showGitActions ? 'translate-x-[15px]' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
            )}

            {onToggleRemoteControl && (
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-white/[0.06] text-slate-300">
                <button
                  type="button"
                  onClick={onOpenRemoteSettings}
                  className="flex items-center gap-1.5 truncate hover:text-white text-left"
                  title="Open Remote Control QR code & settings"
                >
                  <Smartphone className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="truncate">Remote Control</span>
                  {settings.remoteControl?.enabled && remoteClientCount > 0 && (
                    <span className="text-[10.5px] font-mono text-emerald-300 shrink-0">
                      · {remoteClientCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(settings.remoteControl?.enabled)}
                  onClick={onToggleRemoteControl}
                  style={
                    settings.remoteControl?.enabled
                      ? { backgroundColor: 'var(--accent)' }
                      : undefined
                  }
                  className={`relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full transition-colors ${
                    settings.remoteControl?.enabled ? '' : 'bg-white/[0.16]'
                  }`}
                  title={
                    settings.remoteControl?.enabled
                      ? 'Turn off Remote Control'
                      : 'Enable Mobile Remote Control'
                  }
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                      settings.remoteControl?.enabled ? 'translate-x-[15px]' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
            )}

            {/* Connectors / MCPs */}
            <div className="pt-1 border-t border-white/[0.06] space-y-1.5">
              <div className="text-[10.5px] uppercase tracking-wider text-slate-500 font-semibold">
                Connectors ({connectors.length})
              </div>
              {connectors.length === 0 ? (
                <div className="text-[11.5px] text-slate-500">
                  No local MCP servers found
                </div>
              ) : (
                <div className="space-y-1 max-h-32 overflow-y-auto">
                  {connectors.map((c) => (
                    <div key={`${c.source}:${c.name}`} className="flex items-center justify-between gap-2 text-slate-300">
                      <span className="flex items-center gap-1.5 truncate">
                        <Plug className="w-3 h-3 text-slate-500 shrink-0" />
                        <span className="truncate text-[11.5px]">{c.name}</span>
                      </span>
                      <span className="text-[10.5px] font-mono px-1.5 py-0.5 rounded bg-white/[0.06] text-slate-400 shrink-0">
                        {c.source}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Whiplash Clip */}
            <div className="pt-1 border-t border-white/[0.06] space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[10.5px] uppercase tracking-wider text-slate-500 font-semibold">
                  Whiplash
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.showWhiplashClip !== false}
                  onClick={onToggleWhiplashClip}
                  style={
                    settings.showWhiplashClip !== false
                      ? { backgroundColor: 'var(--accent)' }
                      : undefined
                  }
                  className={`relative inline-flex h-4 w-7 items-center rounded-full transition-colors ${
                    settings.showWhiplashClip !== false ? '' : 'bg-white/[0.14]'
                  }`}
                  title={settings.showWhiplashClip !== false ? 'Hide clip' : 'Show clip'}
                >
                  <span
                    className={`inline-block h-3 w-3 transform rounded-full bg-white shadow transition-transform ${
                      settings.showWhiplashClip !== false ? 'translate-x-3.5' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
              {settings.showWhiplashClip !== false && (
                <div className="rounded-lg overflow-hidden border border-white/[0.08] bg-black/40">
                  <video
                    src="./whiplash.mp4"
                    autoPlay
                    loop
                    muted
                    playsInline
                    className="w-full h-auto block object-cover"
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {/* Optional Compact Git Actions Row (can be hidden via right-click menu or Settings) */}
        {showGitActions && (
          <div className="pt-2 border-t border-white/[0.08] space-y-1.5">
            <div className="flex items-center justify-between gap-1.5">
              <button
                type="button"
                onClick={() => toggleDrawer('git')}
                className={`flex items-center gap-1.5 min-w-0 rounded-lg px-1.5 py-1 -ml-1.5 transition-colors ${
                  openDrawer === 'git'
                    ? 'bg-white/[0.11] text-white'
                    : 'text-slate-200 hover:bg-white/[0.06] hover:text-white'
                }`}
                title={
                  gitInfo?.isRepo
                    ? `Branch: ${gitInfo.branch}${gitInfo.isWorktree ? ` (worktree: ${gitInfo.worktreeName || gitInfo.cwd})` : ''} · ${
                        changedCount > 0 ? `${changedCount} changed` : 'clean'
                      }${gitInfo.upstream ? ` · ${gitInfo.upstream}` : ' · no upstream'} — click to inspect`
                    : 'Git status'
                }
              >
                <GitCommit className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <span className="font-medium text-[12.5px] text-strong truncate">
                  {gitInfo?.isRepo ? gitInfo.branch : 'Git'}
                </span>
                {gitInfo?.isRepo && gitInfo.isWorktree && (
                  <span
                    className="px-1 py-0.5 rounded bg-white/[0.08] text-[9.5px] font-mono text-slate-300 leading-none shrink-0"
                    title={`Linked worktree: ${gitInfo.cwd || ''}`}
                  >
                    wt
                  </span>
                )}
                {gitInfo?.isRepo ? (
                  <span className="flex items-center gap-1 font-mono text-[11px] text-slate-300 tabular-nums shrink-0">
                    {changedCount > 0 ? (
                      <span
                        className="px-1 py-0.5 rounded bg-amber-500/18 text-amber-300 text-[10px] leading-none"
                        title={`${changedCount} uncommitted file${changedCount === 1 ? '' : 's'}`}
                      >
                        {changedCount}
                      </span>
                    ) : (
                      <span
                        className="w-1.5 h-1.5 rounded-full bg-emerald-400/90"
                        title="Working tree clean"
                      />
                    )}
                    {gitInfo.upstream ? (
                      <>
                        <span
                          className="inline-flex items-center"
                          style={{ color: aheadCount > 0 ? 'var(--accent-secondary)' : undefined }}
                          title={`${aheadCount} ahead of ${gitInfo.upstream}`}
                        >
                          <ArrowUp className="w-2.5 h-2.5" />
                          {aheadCount}
                        </span>
                        {behindCount > 0 && (
                          <span
                            className="inline-flex items-center text-amber-300"
                            title={`${behindCount} behind ${gitInfo.upstream}`}
                          >
                            <ArrowDown className="w-2.5 h-2.5" />
                            {behindCount}
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="text-[10px] text-slate-400" title="No upstream branch tracked yet">
                        local
                      </span>
                    )}
                  </span>
                ) : (
                  <span className="text-[12px] text-slate-500">—</span>
                )}
              </button>

              {gitInfo?.isRepo && (
                <button
                  type="button"
                  onClick={onRefreshGit}
                  className="p-1 rounded hover:bg-white/10 text-slate-400 hover:text-white transition-colors shrink-0"
                  title="Refresh Git & PR status"
                  aria-label="Refresh Git and PR status"
                >
                  <RefreshCw className={`w-3 h-3 ${prLoading ? 'animate-spin text-slate-300' : ''}`} />
                </button>
              )}
            </div>

            {gitInfo?.isRepo && (
              <div className="flex flex-wrap items-center gap-1 text-[11px]">
                {gitControls.showCommit && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpenDrawer('git');
                      onTabChange('git');
                      window.setTimeout(() => commitInputRef.current?.focus(), 40);
                    }}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-slate-200 hover:text-white transition-colors"
                    title="Review changes and commit locally (does not push)"
                  >
                    <GitCommit className="w-3 h-3 text-amber-300 shrink-0" />
                    <span>Commit</span>
                  </button>
                )}

                {gitControls.showPush && onOpenGitAction && (
                  <button
                    type="button"
                    onClick={() => onOpenGitAction('push')}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-slate-200 hover:text-white transition-colors"
                    title={
                      pushPolicy?.isDefaultBranchPush
                        ? `Review and push ${gitInfo.branch} to ${gitInfo.remoteName || 'origin'} (Solo mode; requires confirmation)`
                        : `Review and push ${gitInfo.branch} to ${gitInfo.remoteName || 'origin'}`
                    }
                  >
                    <Upload className="w-3 h-3 shrink-0" style={{ color: 'var(--accent)' }} />
                    <span>Push</span>
                  </button>
                )}

                {gitControls.showProtectedBadge && (
                  <span
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-500/12 border border-amber-400/25 text-amber-200/90 text-[10.5px]"
                    title={
                      pushPolicy?.reason ||
                      `Protected branch (${gitInfo.branch}). Direct pushes are blocked to protect production.`
                    }
                  >
                    <Shield className="w-3 h-3 shrink-0 text-amber-400" />
                    <span>Protected</span>
                  </span>
                )}

                {gitControls.showPrBadge && activePr && (
                  <button
                    type="button"
                    onClick={() => void window.commandDeck.openExternalUrl(activePr.url)}
                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border transition-colors max-w-full ${prBadgeClasses(
                      activePr.displayState
                    )}`}
                    title={`PR #${activePr.number} (${formatPrStateLabel(activePr.displayState)}): ${activePr.title} — ${activePr.headRefName} → ${activePr.baseRefName}`}
                  >
                    <GitPullRequest className="w-3 h-3 shrink-0" />
                    <span className="font-mono">#{activePr.number}</span>
                    <span className="truncate">{shortPrState(activePr.displayState)}</span>
                    <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-75" />
                  </button>
                )}

                {gitControls.showUpdatePr && activePr && onOpenGitAction && (
                  <button
                    type="button"
                    onClick={() => onOpenGitAction('update-pr')}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-white/[0.07] hover:bg-white/[0.14] border border-white/[0.12] text-slate-100 hover:text-white transition-colors"
                    title={`Review and push new local commits to open PR #${activePr.number} (${activePr.headRefName} → ${activePr.baseRefName})`}
                  >
                    <Upload className="w-3 h-3 shrink-0" style={{ color: 'var(--accent)' }} />
                    <span>Update PR</span>
                  </button>
                )}

                {gitControls.showCreatePr && onOpenGitAction && (
                  <button
                    type="button"
                    onClick={() => onOpenGitAction('create-pr')}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-white/[0.07] hover:bg-white/[0.14] border border-white/[0.12] text-slate-100 hover:text-white transition-colors"
                    title={`Create Pull Request from ${gitInfo.branch} into ${gitInfo.defaultBranch || 'default branch'} (pushes branch after confirmation)`}
                  >
                    <GitPullRequest className="w-3 h-3 shrink-0" style={{ color: 'var(--accent)' }} />
                    <span>Create PR</span>
                  </button>
                )}

                {isCollaborativePr && (
                  <span
                    style={{
                      backgroundColor: 'color-mix(in srgb, var(--accent) 18%, transparent)',
                      borderColor: 'color-mix(in srgb, var(--accent) 44%, transparent)',
                      color: 'color-mix(in srgb, var(--accent) 30%, var(--text-primary))',
                    }}
                    className="ml-auto px-1.5 py-0.5 rounded border text-[10px] font-medium leading-tight"
                    title="Collaborative PR mode enabled for this project"
                  >
                    PR mode
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {/* Expandable Git Drawer */}
        {openDrawer === 'git' && (
          <div className="rounded-xl bg-black/25 border border-white/[0.09] p-2.5 space-y-3 text-[12px]">
            {!project ? (
              <div className="text-slate-500 text-center py-3">Select a project to inspect Git state.</div>
            ) : !gitInfo?.isRepo ? (
              <div className="text-slate-500 text-center py-3">
                {getProjectDisplayName(project)} is not a Git repository.
              </div>
            ) : (
              <>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-mono text-white min-w-0">
                      <GitBranch className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                      <span className="truncate">{gitInfo.branch}</span>
                      {gitInfo.headShort && (
                        <span className="text-slate-500 shrink-0">{gitInfo.headShort}</span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={onRefreshGit}
                      className="p-1 rounded hover:bg-white/10 text-slate-400 hover:text-white shrink-0"
                      title="Refresh Git"
                    >
                      <RefreshCw className={`w-3 h-3 ${prLoading ? 'animate-spin' : ''}`} />
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] text-slate-400">
                    <span className="truncate font-mono" title={gitInfo.cwd}>
                      {gitInfo.isWorktree
                        ? `Worktree: ${gitInfo.worktreeName || gitInfo.cwd}`
                        : gitInfo.upstream || 'No upstream tracked'}
                    </span>
                    {gitInfo.defaultBranch && (
                      <span className="font-mono text-slate-500 shrink-0">
                        base: {gitInfo.defaultBranch}
                      </span>
                    )}
                  </div>

                  {activePr && (
                    <button
                      type="button"
                      onClick={() => void window.commandDeck.openExternalUrl(activePr.url)}
                      className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg border text-[11px] transition-colors ${prBadgeClasses(
                        activePr.displayState
                      )}`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        <GitPullRequest className="w-3.5 h-3.5 shrink-0" />
                        <span className="font-mono shrink-0">#{activePr.number}</span>
                        <span className="truncate">{activePr.title}</span>
                      </span>
                      <span className="inline-flex items-center gap-1 shrink-0 font-medium">
                        <span>{shortPrState(activePr.displayState)}</span>
                        <ExternalLink className="w-3 h-3 opacity-75" />
                      </span>
                    </button>
                  )}

                  {!activePr &&
                    prStatus &&
                    !prStatus.ok &&
                    (prStatus.errorKind === 'gh_missing' || prStatus.errorKind === 'gh_unauthenticated') && (
                      <div className="p-1.5 rounded-md bg-amber-500/12 border border-amber-400/25 text-[10.5px] text-amber-200 flex items-start gap-1.5">
                        <AlertTriangle className="w-3 h-3 text-amber-400 shrink-0 mt-0.5" />
                        <span>{prStatus.error}</span>
                      </div>
                    )}

                  {gitInfo.hasRemote && onOpenGitAction && (
                    isCollaborativePr ? (
                      (gitControls.showUpdatePr || gitControls.showCreatePr) && (
                        <div className="flex items-center gap-1.5 pt-0.5">
                          {gitControls.showUpdatePr && activePr && (
                            <button
                              type="button"
                              onClick={() => onOpenGitAction('update-pr')}
                              className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.14] border border-white/[0.12] text-[11px] text-white transition-colors"
                              title={`Review and push new local commits to PR #${activePr.number}`}
                            >
                              <Upload className="w-3 h-3" style={{ color: 'var(--accent)' }} />
                              <span>Update PR</span>
                            </button>
                          )}
                          {gitControls.showCreatePr && (
                            <button
                              type="button"
                              onClick={() => onOpenGitAction('create-pr')}
                              className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.14] border border-white/[0.12] text-[11px] text-white transition-colors"
                            >
                              <GitPullRequest className="w-3 h-3" style={{ color: 'var(--accent)' }} />
                              <span>Create PR</span>
                            </button>
                          )}
                        </div>
                      )
                    ) : (
                      pushPolicy?.allowed && (
                        <div className="flex items-center gap-1.5 pt-0.5">
                          <button
                            type="button"
                            disabled={Boolean(gitInfo.upstream && aheadCount === 0)}
                            onClick={() => onOpenGitAction('push')}
                            className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-[11px] text-slate-200 hover:text-white transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                            title={
                              gitInfo.upstream && aheadCount === 0
                                ? `${gitInfo.branch} is up to date with ${gitInfo.upstream}`
                                : `Review and push ${gitInfo.branch} to ${gitInfo.remoteName || 'origin'}`
                            }
                          >
                            <Upload className="w-3 h-3" style={{ color: 'var(--accent)' }} />
                            <span>
                              {pushPolicy.isDefaultBranchPush ? `Push ${gitInfo.branch}` : 'Push branch'}
                            </span>
                          </button>
                          {!gitInfo.isProtectedBranch && (
                            <button
                              type="button"
                              onClick={() =>
                                onOpenGitAction(activePr?.state === 'open' ? 'update-pr' : 'create-pr')
                              }
                              className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.14] border border-white/[0.12] text-[11px] text-white transition-colors"
                            >
                              <GitPullRequest className="w-3 h-3" style={{ color: 'var(--accent)' }} />
                              <span>{activePr?.state === 'open' ? 'Update PR' : 'Create PR'}</span>
                            </button>
                          )}
                        </div>
                      )
                    )
                  )}

                  {gitInfo.isProtectedBranch && !pushPolicy?.allowed && (
                    <div className="p-1.5 rounded-md bg-amber-500/12 border border-amber-400/25 text-[10.5px] text-amber-200 flex items-start gap-1.5">
                      <Shield className="w-3 h-3 text-amber-400 shrink-0 mt-0.5" />
                      <span>
                        {pushPolicy?.reason ||
                          `Protected branch (${gitInfo.branch}) — direct pushes are blocked in Collaborative PR mode.`}
                      </span>
                    </div>
                  )}
                </div>

                {gitInfo.worktrees.length > 1 && (
                  <div className="space-y-1">
                    <div className="text-[10.5px] uppercase tracking-wider text-slate-500 font-semibold">
                      Git Worktrees ({gitInfo.worktrees.length})
                    </div>
                    <div className="space-y-1">
                      {gitInfo.worktrees.map((wt) => (
                        <div
                          key={wt.path}
                          className="p-1.5 rounded-md bg-white/[0.03] border border-white/[0.07] flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="font-mono text-[11px] text-slate-200 truncate">
                              {wt.branch}{' '}
                              {wt.isCurrent && <span className="text-emerald-400">(active)</span>}
                            </div>
                            <div className="text-[10px] text-slate-500 truncate" title={wt.path}>
                              {wt.path}
                            </div>
                          </div>
                          {!wt.isCurrent && (
                            <button
                              type="button"
                              onClick={() => onAddWorktreeAsProject(wt.path)}
                              style={{ color: 'var(--accent)' }}
                              className="text-[10.5px] shrink-0 hover:underline"
                            >
                              Open
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="space-y-1">
                  <div className="text-[10.5px] uppercase tracking-wider text-slate-500 font-semibold">
                    Changed Files ({gitInfo.changedFiles.length})
                  </div>
                  {gitInfo.changedFiles.length === 0 ? (
                    <div className="p-2 rounded-md bg-white/[0.03] border border-white/[0.06] text-slate-400 text-[11.5px]">
                      Working tree clean.
                    </div>
                  ) : (
                    <div className="space-y-1 max-h-40 overflow-y-auto">
                      {gitInfo.changedFiles.map((f) => (
                        <button
                          key={f.path}
                          type="button"
                          onClick={() => void handleViewDiff(f.path)}
                          className={`w-full flex items-center gap-1.5 px-2 py-1 rounded text-left text-[11px] font-mono transition-colors ${
                            selectedDiffFile === f.path
                              ? 'bg-white/[0.12] text-white'
                              : 'bg-white/[0.03] hover:bg-white/[0.07] text-slate-300'
                          }`}
                        >
                          <FileCode2 className="w-3 h-3 text-slate-400 shrink-0" />
                          <span className="text-amber-300 w-3 shrink-0">{f.status}</span>
                          <span className="truncate">{f.path}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {selectedDiffFile && (
                  <div className="space-y-1">
                    <div className="text-[10.5px] font-mono text-slate-400 truncate">
                      Diff: {selectedDiffFile}
                    </div>
                    <pre className="p-2 rounded-lg bg-black/50 border border-white/10 text-[10.5px] font-mono overflow-x-auto max-h-48 overflow-y-auto whitespace-pre">
                      {diffRows}
                    </pre>
                  </div>
                )}

                {gitInfo.changedFiles.length > 0 && (
                  <div className="space-y-1">
                    <div className="flex gap-1.5">
                      <input
                        ref={commitInputRef}
                        value={commitMsg}
                        onChange={(e) => setCommitMsg(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleCommit();
                        }}
                        placeholder="Quick commit message..."
                        className="flex-1 min-w-0 bg-white/[0.05] border border-white/[0.1] rounded-md px-2 py-1 text-[11.5px] text-white placeholder:text-slate-500 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => void handleCommit()}
                        style={{ backgroundColor: 'var(--accent)' }}
                        className="px-2.5 py-1 rounded-md text-primary-foreground font-semibold text-[11px] shrink-0"
                      >
                        Commit
                      </button>
                    </div>
                    {commitStatus && <div className="text-[11px] text-slate-400">{commitStatus}</div>}
                  </div>
                )}

                {gitInfo.recentCommits.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[10.5px] uppercase tracking-wider text-slate-500 font-semibold">
                      Recent Commits
                    </div>
                    <div className="space-y-1 max-h-40 overflow-y-auto">
                      {gitInfo.recentCommits.map((c) => (
                        <div
                          key={c.hash}
                          className="p-1.5 rounded-md bg-white/[0.03] border border-white/[0.06] space-y-0.5"
                        >
                          <div className="flex items-center gap-1.5 text-[11px] text-slate-200">
                            <GitCommit className="w-3 h-3 text-slate-500 shrink-0" />
                            <span className="truncate">{c.subject}</span>
                          </div>
                          <div className="flex items-center justify-between text-[10px] text-slate-500 font-mono pl-4">
                            <span>{c.hash}</span>
                            <span>{c.relativeTime}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* Lineage Section: running & previous subagents for the selected parent thread */}
        {session && lineageSessions && lineageSessions.length > 0 && onOpenLineageAgent && (
          <LineageSection
            sessions={lineageSessions}
            selectedSessionId={session.id}
            openPanelSessionId={openLineageSessionId}
            pendingConfirmSessionIds={pendingConfirmSessionIds}
            unreadBySession={unreadBySession}
            onOpenAgent={onOpenLineageAgent}
            onStopAgent={onStopLineageAgent}
            onSelectParentSession={onSelectParentSession}
            onTogglePanel={onToggleLineagePanel}
          />
        )}

        {/* Always-Visible Context Section (compact by default; inline breakdown toggle) */}
        <div className="pt-2 border-t border-white/[0.08] space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-semibold text-strong">
              Context
            </span>
            <div className="flex items-center gap-1 shrink-0">
              {onUpdateSettings && (
                <button
                  type="button"
                  onClick={() => setAutoCompactEditorOpen((o) => !o)}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10.5px] font-medium transition-colors ${
                    autoCompactEditorOpen
                      ? 'bg-amber-400/15 border-amber-300/35 text-amber-200'
                      : activeAutoCompactPct !== null
                        ? 'bg-white/[0.07] border-white/[0.14] text-slate-200 hover:bg-white/[0.12]'
                        : 'bg-white/[0.04] border-white/[0.08] text-slate-400 hover:text-slate-200 hover:bg-white/[0.09]'
                  }`}
                  title="Configure when auto-compact triggers"
                >
                  <SlidersHorizontal className="w-2.5 h-2.5 shrink-0" />
                  <span>
                    {activeAutoCompactPct === null
                      ? 'Auto'
                      : activeAutoCompactPct === 0
                        ? 'Auto off'
                        : `Auto ${activeAutoCompactPct}%`}
                  </span>
                </button>
              )}
              <button
                type="button"
                onClick={onRefreshContext}
                className="p-1 rounded hover:bg-white/10 text-slate-400 hover:text-slate-200 transition-colors"
                title="Refresh context breakdown"
                aria-label="Refresh context breakdown"
              >
                <RefreshCw className={`w-3 h-3 ${contextLoading ? 'animate-spin text-slate-300' : ''}`} />
              </button>
            </div>
          </div>

          <IdleCompactNotice settings={settings} onUpdateSettings={onUpdateSettings} />

          {(() => {
            const ctx = displayContext.breakdown;
            const activeRows = ctx.categories.filter((c) => c.group === 'active');
            const reserveRows = ctx.categories.filter((c) => c.group === 'reserve');
            const deferredRows = ctx.categories.filter((c) => c.group === 'deferred');
            const activeSegments = activeRows.filter((c) => c.tokens > 0);
            const bufferRow = reserveRows.find((c) => c.id === 'autocompact_buffer');
            const bufferWidthPct =
              bufferRow && bufferRow.tokens > 0
                ? Math.max(0.6, Math.min(80, (bufferRow.tokens / Math.max(1, ctx.maxTokens)) * 100))
                : 0;
            const detailSections: {
              key: 'mcp_tools' | 'memory_files' | 'skills' | 'custom_agents';
              label: string;
              items: SessionContextBreakdown['details']['mcpTools'];
            }[] = (
              [
                { key: 'mcp_tools' as const, label: 'MCP tools', items: ctx.details.mcpTools },
                { key: 'memory_files' as const, label: 'Memory files', items: ctx.details.memoryFiles },
                { key: 'custom_agents' as const, label: 'Custom agents', items: ctx.details.customAgents },
                { key: 'skills' as const, label: 'Skills', items: ctx.details.skills },
              ]
            ).filter((s) => s.items.length > 0);

            const detailCountMap: Record<string, number> = {
              mcp_tools: ctx.details.mcpTools.length,
              memory_files: ctx.details.memoryFiles.length,
              skills: ctx.details.skills.length,
              custom_agents: ctx.details.customAgents.length,
            };
            const sliderVal =
              typeof activeAutoCompactPct === 'number' && activeAutoCompactPct >= 20
                ? activeAutoCompactPct
                : Math.min(95, Math.max(20, displayContext.defaultTriggerPct));

            return (
              <div className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-semibold text-white text-[12.5px] tabular-nums shrink-0">
                    {ctx.usedPct}% used
                  </span>
                  <span className="font-mono text-[11.5px] text-slate-400 tabular-nums truncate">
                    {formatCtxTokens(ctx.usedTokens)} / {formatCtxTokens(ctx.maxTokens)}
                  </span>
                </div>

                <div className="relative py-0.5">
                  <div className="relative h-1.5 rounded-full bg-white/[0.11] overflow-hidden flex gap-[1px]">
                    {bufferWidthPct > 0 && (
                      <div
                        className="pointer-events-none absolute top-0 bottom-0 right-0 transition-all duration-150"
                        style={{
                          width: `${bufferWidthPct}%`,
                          backgroundColor: 'rgba(113, 113, 122, 0.45)',
                        }}
                        title={
                          bufferRow
                            ? `${bufferRow.label}: ${formatCtxTokens(bufferRow.tokens)} (${bufferRow.pct ?? 0}%)`
                            : undefined
                        }
                      />
                    )}
                    {activeSegments.map((seg) => {
                      const widthPct = Math.max(
                        0.6,
                        Math.min(100, (seg.tokens / Math.max(1, ctx.maxTokens)) * 100)
                      );
                      return (
                        <div
                          key={seg.id}
                          className="relative z-10 h-full transition-all duration-300"
                          style={{
                            width: `${widthPct}%`,
                            backgroundColor: CONTEXT_COLORS[seg.id],
                          }}
                          title={`${seg.label}: ${formatCtxTokens(seg.tokens)} (${seg.pct ?? 0}%)`}
                        />
                      );
                    })}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setContextBreakdownOpen((o) => !o)}
                  aria-expanded={contextBreakdownOpen}
                  className="w-full flex items-center justify-between gap-2 py-0.5 rounded-md text-[11px] text-slate-400 hover:text-slate-200 transition-colors"
                  title={contextBreakdownOpen ? 'Hide context breakdown' : 'Show context breakdown'}
                >
                  <span>Context breakdown</span>
                  {contextBreakdownOpen ? (
                    <ChevronUp className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  )}
                </button>

                {contextBreakdownOpen && (
                  <div className="rounded-lg bg-black/25 border border-white/[0.08] p-2 space-y-2">
                    <div className="space-y-1 text-[11.5px]">
                      {activeRows.map((row) => {
                        const canExpand =
                          Boolean(row.expandableGroup) &&
                          (detailCountMap[row.expandableGroup!] || 0) > 0;
                        return (
                          <div
                            key={`${row.id}:${row.label}`}
                            className="flex items-center justify-between gap-2"
                          >
                            <span className="flex items-center gap-1.5 min-w-0">
                              <span
                                className="w-2 h-2 rounded-[2px] shrink-0"
                                style={{ backgroundColor: CONTEXT_COLORS[row.id] }}
                              />
                              {canExpand ? (
                                <button
                                  type="button"
                                  onClick={() => toggleCtxGroup(row.expandableGroup!)}
                                  className="text-slate-300 hover:text-white truncate underline decoration-dotted decoration-slate-500/80 underline-offset-[3px] text-left"
                                  title={row.label}
                                >
                                  {row.label}
                                </button>
                              ) : (
                                <span className="text-slate-300 truncate" title={row.label}>
                                  {row.label}
                                </span>
                              )}
                            </span>
                            <span className="flex items-center gap-2 shrink-0 font-mono tabular-nums">
                              <span className="text-slate-400">{formatCtxTokens(row.tokens)}</span>
                              <span className="text-white font-medium w-[36px] text-right">
                                {row.pct === null ? '—' : `${row.pct.toFixed(1)}%`}
                              </span>
                            </span>
                          </div>
                        );
                      })}
                    </div>

                    {(reserveRows.length > 0 || deferredRows.length > 0) && (
                      <div className="pt-1.5 border-t border-white/[0.06] space-y-1 text-[11.5px]">
                        {reserveRows.map((row) => (
                          <div
                            key={`${row.id}:${row.label}`}
                            className="flex items-center justify-between gap-2"
                          >
                            <span className="flex items-center gap-1.5 min-w-0">
                              <span
                                className={`w-2 h-2 rounded-[2px] shrink-0 ${
                                  row.id === 'free_space' ? 'border border-white/15' : ''
                                }`}
                                style={{ backgroundColor: CONTEXT_COLORS[row.id] }}
                              />
                              {row.id === 'autocompact_buffer' && onUpdateSettings ? (
                                <button
                                  type="button"
                                  onClick={() => setAutoCompactEditorOpen((o) => !o)}
                                  className="text-slate-400 hover:text-slate-200 truncate underline decoration-dotted decoration-slate-600 underline-offset-[3px] text-left"
                                  title="Click to change auto-compact threshold"
                                >
                                  {row.label}
                                </button>
                              ) : (
                                <span className="text-slate-400 truncate" title={row.label}>
                                  {row.label}
                                </span>
                              )}
                            </span>
                            <span className="flex items-center gap-2 shrink-0 font-mono tabular-nums">
                              <span className="text-slate-400">{formatCtxTokens(row.tokens)}</span>
                              <span className="text-slate-200 font-medium w-[36px] text-right">
                                {row.pct === null ? '—' : `${row.pct.toFixed(1)}%`}
                              </span>
                            </span>
                          </div>
                        ))}

                        {deferredRows.map((row) => (
                          <div
                            key={`${row.id}:${row.label}`}
                            className="flex items-center justify-between gap-2"
                          >
                            <span className="flex items-center gap-1.5 min-w-0">
                              <span
                                className="w-2 h-2 rounded-[2px] shrink-0"
                                style={{ backgroundColor: CONTEXT_COLORS[row.id] }}
                              />
                              <span className="text-slate-400 truncate" title={row.label}>
                                {row.label}
                              </span>
                            </span>
                            <span className="flex items-center gap-2 shrink-0 font-mono tabular-nums">
                              <span className="text-slate-400">{formatCtxTokens(row.tokens)}</span>
                              <span className="text-slate-500 w-[36px] text-right">—</span>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {detailSections.length > 0 && (
                      <div className="pt-1 border-t border-white/[0.06] space-y-1 text-[11.5px]">
                        {detailSections.map((sec) => {
                          const open = Boolean(expandedCtxGroups[sec.key]);
                          return (
                            <div key={sec.key}>
                              <button
                                type="button"
                                onClick={() => toggleCtxGroup(sec.key)}
                                className="w-full flex items-center justify-between gap-2 py-0.5 text-slate-300 hover:text-white transition-colors"
                              >
                                <span className="flex items-center gap-1.5">
                                  {open ? (
                                    <ChevronDown className="w-3 h-3 text-slate-500" />
                                  ) : (
                                    <ChevronRight className="w-3 h-3 text-slate-500" />
                                  )}
                                  <span>{sec.label}</span>
                                </span>
                                <span className="font-mono text-[11px] text-slate-400">
                                  {sec.items.length}
                                </span>
                              </button>
                              {open && (
                                <div className="mt-1 ml-3.5 pl-2 border-l border-white/[0.08] max-h-32 overflow-y-auto space-y-1 py-0.5">
                                  {sec.items.map((item, idx) => (
                                    <div
                                      key={`${item.name}:${idx}`}
                                      className="flex items-center justify-between gap-2 text-[11px]"
                                    >
                                      <span
                                        className="truncate text-slate-300"
                                        title={item.detail ? `${item.name} (${item.detail})` : item.name}
                                      >
                                        {item.name}
                                      </span>
                                      <span className="font-mono text-slate-500 shrink-0">
                                        {item.tokens > 0 ? formatCtxTokens(item.tokens) : item.detail || ''}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {autoCompactEditorOpen && onUpdateSettings && (
                  <div className="rounded-lg bg-black/30 border border-white/[0.09] p-2 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="text-slate-300 font-medium">Max context</span>
                      <span className="font-mono text-amber-200 font-semibold">
                        {activeAutoCompactPct === null
                          ? `Default (~${displayContext.defaultTriggerPct}%)`
                          : activeAutoCompactPct === 0
                            ? 'Off'
                            : `${activeAutoCompactPct}% · ${formatCtxTokens(displayContext.triggerTokens)}`}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-mono text-slate-500">20%</span>
                      <input
                        type="range"
                        min={20}
                        max={95}
                        step={1}
                        value={sliderVal}
                        onChange={(e) => setDraftAutoCompactPct(Number(e.target.value))}
                        onPointerUp={(e) =>
                          commitAutoCompactPct(Number((e.target as HTMLInputElement).value))
                        }
                        onKeyUp={(e) =>
                          commitAutoCompactPct(Number((e.target as HTMLInputElement).value))
                        }
                        onBlur={() => {
                          if (draftAutoCompactPct !== undefined) {
                            commitAutoCompactPct(draftAutoCompactPct);
                          }
                        }}
                        style={{ accentColor: 'var(--accent)' }}
                        className="flex-1 h-1.5 cursor-pointer"
                        aria-label="Auto-compact threshold percentage"
                      />
                      <span className="text-[10px] font-mono text-slate-500">95%</span>
                    </div>

                    <div className="flex flex-wrap gap-1">
                      {[50, 65, 75, 85].map((preset) => {
                        const selected = activeAutoCompactPct === preset;
                        return (
                          <button
                            key={preset}
                            type="button"
                            onClick={() => commitAutoCompactPct(preset)}
                            className={`px-1.5 py-0.5 rounded text-[10.5px] font-mono border transition-colors ${
                              selected
                                ? 'bg-amber-400/20 border-amber-300/40 text-amber-100'
                                : 'bg-white/[0.04] hover:bg-white/[0.1] border-white/[0.08] text-slate-300'
                            }`}
                          >
                            {preset}%
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        onClick={() => commitAutoCompactPct(null)}
                        className={`px-1.5 py-0.5 rounded text-[10.5px] border transition-colors ${
                          activeAutoCompactPct === null
                            ? 'bg-amber-400/20 border-amber-300/40 text-amber-100'
                            : 'bg-white/[0.04] hover:bg-white/[0.1] border-white/[0.08] text-slate-300'
                        }`}
                      >
                        Default
                      </button>
                      <button
                        type="button"
                        onClick={() => commitAutoCompactPct(0)}
                        className={`px-1.5 py-0.5 rounded text-[10.5px] border transition-colors ${
                          activeAutoCompactPct === 0
                            ? 'bg-rose-500/20 border-rose-400/40 text-rose-200'
                            : 'bg-white/[0.04] hover:bg-white/[0.1] border-white/[0.08] text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        Off
                      </button>
                    </div>

                    <div className="text-[10.5px] text-slate-400 leading-snug">
                      {activeAutoCompactPct === 0
                        ? 'Auto-compact disabled. Use "Compact session" or /compact manually.'
                        : activeAutoCompactPct === null
                          ? `Uses CLI default (~${displayContext.defaultTriggerPct}%, ${formatCtxTokens(displayContext.defaultBufferTokens)} reserve).`
                          : `Context is capped at ${formatCtxTokens(displayContext.triggerTokens)} (${activeAutoCompactPct}% of the model's window).`}
                    </div>
                    <IdleCompactControls settings={settings} session={session} onUpdateSettings={onUpdateSettings} />
                  </div>
                )}

                <div className="pt-0.5 flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onUpdateSettings && setAutoCompactEditorOpen((o) => !o)}
                    className={`min-w-0 text-[11px] truncate text-left transition-colors ${
                      displayContext.overThreshold
                        ? 'text-amber-300 hover:text-amber-200'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                    title="Click to adjust auto-compact threshold"
                  >
                    {activeAutoCompactPct === 0
                      ? 'Auto-compact off'
                      : displayContext.overThreshold && typeof activeAutoCompactPct === 'number'
                        ? `Over ${activeAutoCompactPct}% threshold`
                        : `${formatCtxTokens(ctx.untilAutoCompactTokens)} until auto-compact`}
                  </button>
                  <button
                    type="button"
                    disabled={!session || session.status === 'running' || compacting}
                    onClick={async () => {
                      setCompacting(true);
                      try {
                        await onCompactSession();
                      } finally {
                        setCompacting(false);
                      }
                    }}
                    className="px-2 py-0.5 rounded-md bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-[11px] font-medium text-slate-200 transition-colors shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {compacting ? 'Compacting...' : 'Compact'}
                  </button>
                </div>
              </div>
            );
          })()}
        </div>

        {/* Provider Usage Bars: Claude (Session, Weekly, Fable), Gemini, GPT (Codex) */}
        <div className="pt-2 border-t border-white/[0.08] space-y-2">
          {providerUsageBlocks.length === 0 && providerStatuses.length > 0 && (
            <p className="px-1 text-[12px] text-slate-500">Usage limits show here once a provider is connected.</p>
          )}
          {providerUsageBlocks.map((block, blockIdx) => {
            const isExpanded = expandedProvider === block.provider;
            const detailSlots = [...block.primarySlots, ...block.extraSlots];
            return (
              <div
                key={block.provider}
                className={
                  blockIdx > 0
                    ? 'pt-2 border-t border-white/[0.06] space-y-1.5'
                    : 'space-y-1.5'
                }
              >
                <button
                  type="button"
                  onClick={() =>
                    setExpandedProvider((cur) => (cur === block.provider ? null : block.provider))
                  }
                  className="group w-full text-left space-y-1 rounded-lg px-1 py-0.5 hover:bg-white/[0.04] transition-colors"
                  title={`Click for ${block.title} reset times, token counts & additional limits`}
                >
                  <div className="flex items-center justify-between gap-2 leading-tight">
                    <span className="flex items-center gap-1.5 text-[13px] font-semibold text-strong min-w-0">
                      <span>{block.title}</span>
                      {block.statusLabel && (
                        <span
                          className="text-[10px] font-normal px-1.5 py-0.5 rounded bg-amber-500/12 border border-amber-400/25 text-amber-200/85 leading-none shrink-0"
                          title={block.statusDetail}
                        >
                          {block.statusLabel}
                        </span>
                      )}
                      {block.rateLimitMessage && (
                        <AlertTriangle
                          className="w-3.5 h-3.5 text-amber-400 shrink-0"
                          aria-label={block.rateLimitMessage}
                        />
                      )}
                    </span>
                    <span className="text-[11px] text-slate-400 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                      {isExpanded ? 'Hide' : 'Details'}
                    </span>
                  </div>

                  <div className="space-y-1">
                    {block.primarySlots.map((slot) => {
                      const pctText = formatSlotPercent(slot.pctUsed);
                      const countdownText = formatCompactResetCountdown(slot, nowTick);
                      const checkedAtStr = slot.checkedAt
                        ? new Date(slot.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                        : '';
                      const resetText =
                        slot.remainingMs > 0
                          ? `Resets in ${countdownText}`
                          : slot.justReset
                            ? 'Resetting…'
                            : slot.pctUsed === null
                              ? slot.estimated
                                ? 'No live reading · local spend only'
                                : 'No live usage data yet'
                              : slot.label === 'Session' || slot.label === '5-hour'
                                ? 'Idle'
                                : 'Reset time unavailable';
                      const freshnessSuffix = slot.stale
                        ? ` · Stale${checkedAtStr ? ` (${checkedAtStr})` : ''}`
                        : '';
                      const tooltip = `${block.title} · ${slot.label}: ${
                        slot.pctUsed !== null ? `${pctText} used` : slot.estimated ? 'estimated only' : 'unavailable'
                      }${slot.usedTokens > 0 ? ` (${formatTokens(slot.usedTokens)} tok)` : ''} · ${resetText}${freshnessSuffix}`;
                      const isCritical = slot.pctUsed !== null && slot.pctUsed >= USAGE_BAR_CRITICAL_PCT;
                      const barColor = resolveUsageBarColor(block.provider, slot.pctUsed);
                      return (
                        <div
                          key={slot.id}
                          className="grid grid-cols-[50px_minmax(32px,1fr)_46px_34px] items-center gap-x-2 text-[12.5px] leading-tight"
                          title={tooltip}
                        >
                          <span className="truncate text-slate-300/90 text-[12.5px]">
                            {slot.label}
                          </span>
                          <div className="h-[6px] rounded-full bg-white/[0.11] overflow-hidden">
                            <div
                              className={`h-full rounded-full transition-all duration-300${slot.stale ? ' opacity-75' : ''}`}
                              style={{
                                width:
                                  slot.pctUsed !== null
                                    ? `${Math.max(slot.pctUsed > 0 ? 2 : 0, Math.min(100, slot.pctUsed))}%`
                                    : '0%',
                                backgroundColor: barColor,
                              }}
                            />
                          </div>
                          <span
                            className={`text-left tabular-nums text-[11px] whitespace-nowrap leading-none ${
                              slot.justReset
                                ? 'text-emerald-400/90'
                                : countdownText === '—'
                                  ? 'text-slate-500'
                                  : 'text-slate-400/90'
                            }`}
                          >
                            {countdownText}
                          </span>
                          <span
                            className={`text-right font-mono tabular-nums text-[12.5px] font-medium ${
                              isCritical
                                ? 'text-[#ff3b5c]'
                                : slot.stale
                                  ? 'text-slate-300'
                                  : 'text-slate-100'
                            }`}
                          >
                            {pctText}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </button>

                {/* Expanded Provider Details: reset times, tokens, extra limits & rate limits */}
                {isExpanded && (
                  <div className="rounded-lg bg-black/25 border border-white/[0.08] p-2.5 space-y-2 text-[11.5px]">
                    {block.planSubtitle && (
                      <div className="text-slate-400 truncate">{block.planSubtitle}</div>
                    )}

                    {block.statusDetail && (
                      <div className="text-[11px] text-amber-200/85 leading-snug">
                        {block.statusDetail}
                      </div>
                    )}

                    {block.rateLimitMessage && (
                      <div className="p-1.5 rounded-md bg-amber-500/15 border border-amber-400/30 text-[11px] text-amber-200 flex items-start gap-1.5">
                        <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5 text-amber-400" />
                        <span className="break-words">{block.rateLimitMessage}</span>
                      </div>
                    )}

                    <div className="space-y-1.5">
                      {detailSlots.map((slot) => {
                        const isCritical =
                          slot.pctUsed !== null && slot.pctUsed >= USAGE_BAR_CRITICAL_PCT;
                        const detailCountdown = formatCompactResetCountdown(slot, nowTick);
                        return (
                        <div key={`detail:${slot.id}`} className="space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-slate-300 truncate">{slot.label}</span>
                            <span
                              className={`font-mono tabular-nums shrink-0 ${
                                isCritical ? 'text-[#ff3b5c] font-medium' : 'text-slate-200'
                              }`}
                            >
                              {slot.pctUsed !== null ? `${formatSlotPercent(slot.pctUsed)} used` : '—'}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2 text-[10.5px] text-slate-400">
                            <span className="font-mono">
                              {slot.usedTokens > 0 ? `${formatTokens(slot.usedTokens)} tok` : ''}
                            </span>
                            {slot.remainingMs > 0 ? (
                              <span className="inline-flex items-center gap-1">
                                <Clock className="w-2.5 h-2.5 text-slate-500" />
                                <span>Resets in {detailCountdown}</span>
                              </span>
                            ) : slot.justReset ? (
                              <span className="text-emerald-400">Resetting…</span>
                            ) : (
                              <span className="text-slate-500">
                                {slot.pctUsed === null
                                  ? 'No live data'
                                  : slot.label === 'Session' || slot.label === '5-hour'
                                    ? 'Idle'
                                    : 'Reset unavailable'}
                              </span>
                            )}
                          </div>
                        </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Full Usage & Limits Dashboard Link */}
        <div className="pt-2 border-t border-white/[0.08]">
          <button
            type="button"
            onClick={onOpenUsageDashboard}
            className="group w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.07] hover:border-white/[0.14] text-[12.5px] font-medium text-slate-200 hover:text-white transition-colors"
            title="Open full Usage & Limits view (reset times, token counts & extra limits)"
          >
            <span className="flex items-center gap-2 min-w-0">
              <BarChart3 className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
              <span className="truncate">View Full Usage &amp; Limits</span>
            </span>
            <ChevronRight className="w-3.5 h-3.5 text-slate-400 group-hover:text-white transition-colors shrink-0" />
          </button>
        </div>
      </div>

      {cardContextMenu && (
        <div
          ref={cardContextMenuRef}
          style={{
            left: cardContextMenu.x,
            top: cardContextMenu.y,
            backgroundColor: 'var(--sidebar-bg)',
          }}
          className="fixed z-50 w-52 rounded-lg border border-white/15 shadow-2xl py-1 text-[12px] text-slate-200"
        >
          {onUpdateSettings && (
            <button
              type="button"
              onClick={() => {
                setCardContextMenu(null);
                void onUpdateSettings({ showGitActions: !showGitActions });
              }}
              className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
            >
              <span className="flex items-center gap-2">
                <GitCommit className="w-3.5 h-3.5 text-slate-400" />
                <span>Show Git actions</span>
              </span>
              {showGitActions && <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />}
            </button>
          )}
          {project && onSetProjectWorkflowMode && (
            <button
              type="button"
              onClick={() => {
                const next = isCollaborativePr ? 'solo' : 'collaborative-pr';
                setCardContextMenu(null);
                onSetProjectWorkflowMode(project.id, next);
              }}
              className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
            >
              <span className="flex items-center gap-2">
                <GitPullRequest className="w-3.5 h-3.5 text-slate-400" />
                <span>Collaborative PR mode</span>
              </span>
              {isCollaborativePr && <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />}
            </button>
          )}
        </div>
      )}
    </aside>
  );
};

/**
 * `session` is a new object on every streamed frame, but the panel reads only a few of its fields (the
 * context numbers, model, provider, status and the idle-compaction fork). Compare those instead of the
 * object, so streaming text doesn't re-render the whole panel. Every other prop is compared by identity.
 */
export function inspectorPropsEqual(prev: InspectorPanelProps, next: InspectorPanelProps): boolean {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]) as Set<keyof InspectorPanelProps>;
  for (const k of keys) {
    if (k === 'session') continue;
    if (prev[k] !== next[k]) return false;
  }
  const x = prev.session;
  const y = next.session;
  if (x === y) return true;
  if (!x || !y) return false;
  const ux = x.totalUsage;
  const uy = y.totalUsage;
  return (
    x.id === y.id &&
    x.cwd === y.cwd &&
    x.worktree?.path === y.worktree?.path &&
    x.model === y.model &&
    x.provider === y.provider &&
    x.status === y.status &&
    x.contextWindowTokens === y.contextWindowTokens &&
    x.lastContextTokens === y.lastContextTokens &&
    x.idleFork === y.idleFork &&
    (ux === uy ||
      (!!ux &&
        !!uy &&
        ux.inputTokens === uy.inputTokens &&
        ux.outputTokens === uy.outputTokens &&
        ux.cacheReadTokens === uy.cacheReadTokens &&
        ux.cacheWriteTokens === uy.cacheWriteTokens))
  );
}

/** Memoised on the fields it reads (see inspectorPropsEqual); App passes stable handlers. */
export const InspectorPanel = React.memo(InspectorPanelInner, inspectorPropsEqual);
