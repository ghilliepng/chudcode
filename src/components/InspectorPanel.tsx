import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Clock,
  FileCode2,
  FolderOpen,
  FolderTree,
  GitBranch,
  GitCommit,
  Monitor,
  Plug,
  RefreshCw,
  SlidersHorizontal,
  Smartphone,
} from 'lucide-react';
import type {
  AppSettings,
  ConnectorInfo,
  ContextCategoryRow,
  GitInfo,
  Project,
  ProviderId,
  Session,
  SessionContextBreakdown,
  UsageAnalyticsResponse,
  UsageLedgerEntry,
} from '../../shared/types';
import {
  formatCountdown,
  formatTokens,
  getWindowStartAndNextReset,
} from '../../shared/pricing';
import { autoCompactWindow, modelContextWindow } from '../../shared/autoCompact';
import { IdleCompactControls, IdleCompactNotice } from './IdleCompactControls';

export interface InspectorPanelProps {
  activeTab: 'overview' | 'git';
  onTabChange: (tab: 'overview' | 'git') => void;
  project: Project | null;
  session: Session | null;
  gitInfo: GitInfo | null;
  connectors: ConnectorInfo[];
  ledger: UsageLedgerEntry[];
  usageSummary: UsageAnalyticsResponse | null;
  contextBreakdown: SessionContextBreakdown | null;
  contextLoading: boolean;
  settings: AppSettings;
  onRefreshGit: () => void;
  onRefreshContext: () => void;
  onCompactSession: () => Promise<void>;
  onUpdateSettings?: (patch: Partial<AppSettings>) => void | Promise<void>;
  onOpenFolderInExplorer: (path: string) => void;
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
}

const CONTEXT_COLORS: Record<ContextCategoryRow['id'], string> = {
  messages: '#3b82f6',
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

const InspectorPanelInner: React.FC<InspectorPanelProps> = ({
  activeTab,
  onTabChange,
  project,
  session,
  gitInfo,
  connectors,
  ledger,
  usageSummary,
  contextBreakdown,
  contextLoading,
  settings,
  onRefreshGit,
  onRefreshContext,
  onCompactSession,
  onUpdateSettings,
  onOpenFolderInExplorer,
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
}) => {
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  const [diffText, setDiffText] = useState<string>('');
  const [commitMsg, setCommitMsg] = useState('');
  const [commitStatus, setCommitStatus] = useState<string | null>(null);
  const [expandedCtxGroups, setExpandedCtxGroups] = useState<Record<string, boolean>>({});
  const [compacting, setCompacting] = useState(false);
  const [autoCompactEditorOpen, setAutoCompactEditorOpen] = useState(false);
  const [draftAutoCompactPct, setDraftAutoCompactPct] = useState<number | null | undefined>(undefined);

  useEffect(() => {
    if (!requestedDiffFile?.path) return;
    let active = true;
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
                  ? 'text-sky-300'
                  : 'text-slate-400'
          }
        >
          {line}
        </div>
      )),
    [diffText]
  );

  // Use the deduplicated off-thread analytics limits when loaded, falling back to live ledger
  // Live clock tick (every 30s) so budget reset countdowns tick down smoothly even while idle
  const [nowTick, setNowTick] = useState(() => Date.now());
  const usageCapturedAtRef = useRef<number>(Date.now());
  useEffect(() => {
    usageCapturedAtRef.current = Date.now();
    setNowTick(Date.now());
  }, [usageSummary]);
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const providerStats = useMemo(() => {
    const now = new Date(nowTick);
    const providers: ProviderId[] = ['claude', 'antigravity'];
    if (settings.budgets.codex && usageSummary?.limits.some((l) => l.provider === 'codex')) providers.push('codex');
    return providers.map((prov) => {
      const cfg = settings.budgets[prov];
      const { windowStart, nextReset } = getWindowStartAndNextReset(cfg, now);
      const limitBar = usageSummary?.limits.find((l) => l.id === `${prov}:main`);

      if (limitBar) {
        const pct = Math.max(0, Math.min(100, 100 - limitBar.pctLeft));
        const barResetAt =
          typeof limitBar.resetAt === 'number' && limitBar.resetAt > 0
            ? limitBar.resetAt
            : limitBar.resetInMs > 0
              ? usageCapturedAtRef.current + limitBar.resetInMs
              : nextReset;
        return {
          provider: prov,
          cfg,
          windowStart,
          nextReset: barResetAt,
          windowUsd: limitBar.usedUsd,
          windowTokens: limitBar.usedTokens,
          pct,
        };
      }

      const entries = ledger.filter((e) => e.provider === prov && e.timestamp >= windowStart);
      const windowUsd = entries.reduce((sum, e) => sum + e.costUsd, 0);
      const windowTokens = entries.reduce(
        (sum, e) => sum + e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheWriteTokens,
        0
      );
      const pct = cfg.budgetCapUsd > 0 ? Math.min(100, (windowUsd / cfg.budgetCapUsd) * 100) : 0;
      return {
        provider: prov,
        cfg,
        windowStart,
        nextReset,
        windowUsd,
        windowTokens,
        pct,
      };
    });
  }, [ledger, settings.budgets, usageSummary, nowTick]);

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

  return (
    <aside
      style={{ backgroundColor: 'var(--sidebar-bg)' }}
      className="w-[310px] shrink-0 h-full flex flex-col border-l border-white/[0.07] select-none"
    >
      {/* Tabs */}
      <div className="grid grid-cols-2 gap-1 p-2 border-b border-white/[0.07] text-[13px]">
        {(['overview', 'git'] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            onClick={() => onTabChange(tab)}
            style={
              activeTab === tab
                ? {
                    backgroundColor: 'rgba(255,255,255,0.09)',
                    color: '#fff',
                  }
                : undefined
            }
            className={`py-1.5 rounded-md capitalize font-medium transition-colors ${
              activeTab === tab ? '' : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04]'
            }`}
          >
            {tab === 'git' && gitInfo?.changedFiles.length
              ? `Git (${gitInfo.changedFiles.length})`
              : tab}
          </button>
        ))}
      </div>

      {/* Tab Body */}
      <div className="flex-1 overflow-y-auto p-3 space-y-4 text-[13px]">
        {activeTab === 'overview' && (
          <>
            {/* Environment Section (matches Claude Code Desktop right panel) */}
            <section className="space-y-2">
              <div className="text-[11.5px] uppercase tracking-wider text-slate-500 font-semibold">
                Environment
              </div>
              <div className="rounded-lg bg-white/[0.03] border border-white/[0.07] p-2.5 space-y-2">
                <div className="flex items-center justify-between text-slate-300">
                  <span className="flex items-center gap-2">
                    <Monitor className="w-3.5 h-3.5 text-slate-400" />
                    <span>This computer</span>
                  </span>
                  <span className="w-2 h-2 rounded-full bg-emerald-400" title="Active" />
                </div>

                {project && (
                  <div className="flex items-center justify-between gap-2 text-slate-300">
                    <button
                      type="button"
                      onClick={() => onOpenFolderInExplorer(project.path)}
                      className="flex items-center gap-2 truncate hover:text-white text-left min-w-0"
                      title={`Open ${project.path} in Explorer`}
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <span className="truncate">{project.name}</span>
                    </button>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {gitInfo?.headShort && (
                        <span className="text-[10.5px] font-mono text-slate-500">
                          {gitInfo.headShort}
                        </span>
                      )}
                      {onToggleFileBrowser && (
                        <button
                          type="button"
                          onClick={onToggleFileBrowser}
                          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[11px] transition-colors ${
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
                )}

                {gitInfo?.isRepo && (
                  <div className="flex items-center justify-between text-slate-300">
                    <span className="flex items-center gap-2 truncate">
                      <GitBranch className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                      <span className="font-mono truncate">{gitInfo.branch}</span>
                    </span>
                    <button
                      type="button"
                      onClick={onRefreshGit}
                      className="p-1 rounded hover:bg-white/10 text-slate-400"
                      title="Refresh Git state"
                    >
                      <RefreshCw className="w-3 h-3" />
                    </button>
                  </div>
                )}

                {onToggleRemoteControl && (
                  <div className="flex items-center justify-between gap-2 pt-0.5 text-slate-300">
                    <button
                      type="button"
                      onClick={onOpenRemoteSettings}
                      className="flex items-center gap-2 truncate hover:text-white text-left"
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
              </div>
            </section>

            {/* Context Window Breakdown */}
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] uppercase tracking-wider text-slate-500 font-semibold">
                  Context
                </span>
                <div className="flex items-center gap-1">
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
                      <SlidersHorizontal className="w-2.5 h-2.5" />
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
                    className="p-1 rounded hover:bg-white/10 text-slate-500 hover:text-slate-300"
                    title="Refresh context breakdown"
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
                  <div className="rounded-xl bg-white/[0.03] border border-white/[0.08] p-3 space-y-2.5">
                    {/* Top Summary Line */}
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-semibold text-white text-[13px]">
                        {ctx.usedPct}% used
                      </span>
                      <span className="font-mono text-[12px] text-slate-400">
                        {formatCtxTokens(ctx.usedTokens)} /{' '}
                        {formatCtxTokens(ctx.maxTokens)}
                      </span>
                    </div>

                    {/* Multi-segment Context Bar + Right-Anchored Reserve + Threshold Marker */}
                    <div className="relative py-0.5">
                      <div className="relative h-1.5 rounded-full bg-white/[0.08] overflow-hidden flex gap-[1px]">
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

                    {/* Active Category Rows */}
                    <div className="space-y-1.5 text-[12.5px]">
                      {activeRows.map((row) => {
                        const canExpand =
                          Boolean(row.expandableGroup) &&
                          (detailCountMap[row.expandableGroup!] || 0) > 0;
                        return (
                          <div
                            key={`${row.id}:${row.label}`}
                            className="flex items-center justify-between gap-2"
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <span
                                className="w-2.5 h-2.5 rounded-[3px] shrink-0"
                                style={{ backgroundColor: CONTEXT_COLORS[row.id] }}
                              />
                              {canExpand ? (
                                <button
                                  type="button"
                                  onClick={() => toggleCtxGroup(row.expandableGroup!)}
                                  className="text-slate-300 hover:text-white truncate underline decoration-dotted decoration-slate-500/80 underline-offset-[3px] text-left"
                                >
                                  {row.label}
                                </button>
                              ) : (
                                <span className="text-slate-300 truncate">{row.label}</span>
                              )}
                            </span>
                            <span className="flex items-center gap-2.5 shrink-0 font-mono tabular-nums">
                              <span className="text-slate-400">{formatCtxTokens(row.tokens)}</span>
                              <span className="text-white font-medium w-[38px] text-right">
                                {row.pct === null ? '—' : `${row.pct.toFixed(1)}%`}
                              </span>
                            </span>
                          </div>
                        );
                      })}
                    </div>

                    {/* Autocompact Buffer, Free Space & Deferred Rows */}
                    {(reserveRows.length > 0 || deferredRows.length > 0) && (
                      <div className="pt-2 border-t border-white/[0.06] space-y-1.5 text-[12.5px]">
                        {reserveRows.map((row) => (
                          <div
                            key={`${row.id}:${row.label}`}
                            className="flex items-center justify-between gap-2"
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <span
                                className={`w-2.5 h-2.5 rounded-[3px] shrink-0 ${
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
                                <span className="text-slate-400 truncate">{row.label}</span>
                              )}
                            </span>
                            <span className="flex items-center gap-2.5 shrink-0 font-mono tabular-nums">
                              <span className="text-slate-400">{formatCtxTokens(row.tokens)}</span>
                              <span className="text-slate-200 font-medium w-[38px] text-right">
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
                            <span className="flex items-center gap-2 min-w-0">
                              <span
                                className="w-2.5 h-2.5 rounded-[3px] shrink-0"
                                style={{ backgroundColor: CONTEXT_COLORS[row.id] }}
                              />
                              <span className="text-slate-400 truncate">{row.label}</span>
                            </span>
                            <span className="flex items-center gap-2.5 shrink-0 font-mono tabular-nums">
                              <span className="text-slate-400">{formatCtxTokens(row.tokens)}</span>
                              <span className="text-slate-500 w-[38px] text-right">—</span>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Expandable Detail Lists (MCP tools, Memory files, Custom agents, Skills) */}
                    {detailSections.length > 0 && (
                      <div className="pt-1.5 space-y-1 text-[12.5px]">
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
                                <span className="font-mono text-[12px] text-slate-400">
                                  {sec.items.length}
                                </span>
                              </button>
                              {open && (
                                <div className="mt-1 ml-4 pl-2 border-l border-white/[0.08] max-h-36 overflow-y-auto space-y-1 py-0.5">
                                  {sec.items.map((item, idx) => (
                                    <div
                                      key={`${item.name}:${idx}`}
                                      className="flex items-center justify-between gap-2 text-[11.5px]"
                                    >
                                      <span className="truncate text-slate-300" title={item.detail ? `${item.name} (${item.detail})` : item.name}>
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

                    {/* Inline Auto-Compact Threshold Controls */}
                    {autoCompactEditorOpen && onUpdateSettings && (
                      <div className="rounded-lg bg-black/25 border border-white/[0.09] p-2.5 space-y-2">
                        <div className="flex items-center justify-between gap-2 text-[11.5px]">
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
                                className={`px-1.5 py-0.5 rounded text-[11px] font-mono border transition-colors ${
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
                            className={`px-1.5 py-0.5 rounded text-[11px] border transition-colors ${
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
                            className={`px-1.5 py-0.5 rounded text-[11px] border transition-colors ${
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
                              : `Context is capped at ${formatCtxTokens(displayContext.triggerTokens)} (${activeAutoCompactPct}% of the model's window). Claude compacts just before that, and first compacts a large chat resumed after an hour idle.`}
                        </div>
                        <IdleCompactControls settings={settings} session={session} onUpdateSettings={onUpdateSettings} />
                      </div>
                    )}

                    {/* Footer: Remaining Until Auto-Compact + Compact Session Button */}
                    <div className="pt-2 border-t border-white/[0.06] flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => onUpdateSettings && setAutoCompactEditorOpen((o) => !o)}
                        className={`text-[12px] truncate text-left transition-colors ${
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
                        className="px-2.5 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-[12px] font-medium text-slate-200 transition-colors shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {compacting ? 'Compacting...' : 'Compact session'}
                      </button>
                    </div>
                  </div>
                );
              })()}
            </section>

            {/* Usage & Limits (unified per-provider multi-window cards) */}
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11.5px] uppercase tracking-wider text-slate-500 font-semibold">
                  Usage &amp; Limits
                </span>
                <button
                  type="button"
                  onClick={onOpenUsageDashboard}
                  style={{ color: 'var(--accent)' }}
                  className="text-[12px] hover:underline"
                >
                  Full Usage &amp; Limits →
                </button>
              </div>
              <div className="space-y-2.5">
                {providerStats.map((ps) => {
                  const providerBars = (usageSummary?.limits || []).filter(
                    (b) =>
                      b.provider === ps.provider &&
                      (!b.id.includes(':3p-') || 100 - b.pctLeft > 0)
                  );
                  const fallbackBar = {
                    id: `${ps.provider}:fallback`,
                    label: ps.cfg.windowType === 'monthly' ? 'Monthly' : 'Weekly',
                    pctLeft: Math.max(0, 100 - ps.pct),
                    usedTokens: ps.windowTokens,
                    resetInMs: Math.max(0, ps.nextReset - nowTick),
                    resetAt: ps.nextReset,
                  };
                  const barsToRender = providerBars.length > 0 ? providerBars : [fallbackBar];

                  return (
                    <div
                      key={ps.provider}
                      className="rounded-xl bg-white/[0.03] border border-white/[0.08] p-3 space-y-3"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <div className="font-semibold text-white text-[13.5px]">{ps.cfg.label}</div>
                        <div className="text-[11.5px] text-slate-400">
                          {ps.cfg.planName} · ${ps.cfg.monthlyFeeUsd}/mo
                        </div>
                      </div>

                      {ps.cfg.rateLimitMessage && !(ps.cfg.rateLimitUntil && ps.cfg.rateLimitUntil <= Date.now()) && (
                        <div className="p-2 rounded-md bg-amber-500/15 border border-amber-400/30 text-[12px] text-amber-200 flex items-start gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
                          <span className="break-words">{ps.cfg.rateLimitMessage}</span>
                        </div>
                      )}

                      <div className="space-y-2.5">
                        {barsToRender.map((bar) => {
                          const pctUsed = Math.max(0, Math.min(100, 100 - bar.pctLeft));
                          const shortLabel = bar.label.replace(/^(Gemini|GPT)\s*·\s*/i, '');
                          const barResetAt =
                            typeof bar.resetAt === 'number' && bar.resetAt > 0
                              ? bar.resetAt
                              : bar.resetInMs > 0
                                ? usageCapturedAtRef.current + bar.resetInMs
                                : 0;
                          const remainingMs = barResetAt > 0 ? Math.max(0, barResetAt - nowTick) : 0;
                          const justReset = barResetAt > 0 && remainingMs === 0;
                          return (
                            <div key={bar.id} className="space-y-1">
                              <div className="flex items-center justify-between text-[12.5px]">
                                <span className="text-slate-300 font-medium">{shortLabel}</span>
                                <span className="font-mono text-white font-semibold">
                                  {Math.round(pctUsed)}% used
                                </span>
                              </div>
                              <div className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                                <div
                                  className="h-full rounded-full transition-all duration-300"
                                  style={{
                                    width: `${pctUsed}%`,
                                    backgroundColor:
                                      pctUsed >= 95
                                        ? '#f43f5e'
                                        : ps.provider === 'claude'
                                          ? '#f59e0b'
                                          : 'var(--accent)',
                                  }}
                                />
                              </div>
                              <div className="flex items-center justify-between text-[11.5px] text-slate-400">
                                <span className="font-mono">
                                  {bar.usedTokens > 0 ? `${formatTokens(bar.usedTokens)} tok` : ''}
                                </span>
                                {remainingMs > 0 ? (
                                  <span className="flex items-center gap-1">
                                    <Clock className="w-2.5 h-2.5 text-slate-500" />
                                    <span>Resets in {formatCountdown(barResetAt, nowTick)}</span>
                                  </span>
                                ) : justReset ? (
                                  <span className="text-emerald-400">Resetting…</span>
                                ) : (
                                  <span className="text-slate-500">Idle</span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Connectors / MCPs */}
            <section className="space-y-2">
              <div className="text-[11.5px] uppercase tracking-wider text-slate-500 font-semibold">
                Connectors ({connectors.length})
              </div>
              <div className="rounded-lg bg-white/[0.03] border border-white/[0.07] p-2.5 space-y-1.5">
                {connectors.length === 0 ? (
                  <div className="text-[12.5px] text-slate-500">
                    No local MCP servers found in ~/.claude.json or ~/.gemini/config
                  </div>
                ) : (
                  connectors.map((c) => (
                    <div key={`${c.source}:${c.name}`} className="flex items-center justify-between text-slate-300">
                      <span className="flex items-center gap-2 truncate">
                        <Plug className="w-3 h-3 text-slate-500 shrink-0" />
                        <span className="truncate">{c.name}</span>
                      </span>
                      <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-white/[0.06] text-slate-400">
                        {c.source}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </section>

            {/* Tempo Monitor */}
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11.5px] uppercase tracking-wider text-slate-500 font-semibold">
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
                <div className="rounded-lg overflow-hidden border border-white/[0.08] bg-black/40 shadow-md">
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
            </section>
          </>
        )}

        {activeTab === 'git' && (
          <>
            {!project ? (
              <div className="text-slate-500 text-center py-8">Select a project to inspect Git state.</div>
            ) : !gitInfo?.isRepo ? (
              <div className="text-slate-500 text-center py-8">
                {project.name} is not a Git repository.
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 font-mono text-white">
                    <GitBranch className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                    <span>{gitInfo.branch}</span>
                    <span className="text-slate-500">{gitInfo.headShort}</span>
                  </div>
                  <button
                    type="button"
                    onClick={onRefreshGit}
                    className="p-1 rounded hover:bg-white/10 text-slate-400"
                    title="Refresh Git"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Worktrees (super handy for Claude Code Desktop worktrees!) */}
                {gitInfo.worktrees.length > 1 && (
                  <section className="space-y-1.5">
                    <div className="text-[11px] uppercase tracking-wider text-slate-500 font-semibold">
                      Git Worktrees ({gitInfo.worktrees.length})
                    </div>
                    <div className="space-y-1">
                      {gitInfo.worktrees.map((wt) => (
                        <div
                          key={wt.path}
                          className="p-2 rounded-md bg-white/[0.03] border border-white/[0.07] flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="font-mono text-[11.5px] text-slate-200 truncate">
                              {wt.branch} {wt.isCurrent && <span className="text-emerald-400">(active)</span>}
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
                  </section>
                )}

                {/* Changed Files */}
                <section className="space-y-1.5">
                  <div className="text-[11px] uppercase tracking-wider text-slate-500 font-semibold">
                    Changed Files ({gitInfo.changedFiles.length})
                  </div>
                  {gitInfo.changedFiles.length === 0 ? (
                    <div className="p-2.5 rounded-lg bg-white/[0.03] border border-white/[0.06] text-slate-400">
                      Working tree clean.
                    </div>
                  ) : (
                    <div className="space-y-1 max-h-48 overflow-y-auto">
                      {gitInfo.changedFiles.map((f) => (
                        <button
                          key={f.path}
                          type="button"
                          onClick={() => void handleViewDiff(f.path)}
                          className={`w-full flex items-center gap-2 px-2 py-1.5 rounded text-left text-[11.5px] font-mono transition-colors ${
                            selectedDiffFile === f.path
                              ? 'bg-white/[0.12] text-white'
                              : 'bg-white/[0.03] hover:bg-white/[0.07] text-slate-300'
                          }`}
                        >
                          <FileCode2 className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          <span className="text-amber-300 w-3 shrink-0">{f.status}</span>
                          <span className="truncate">{f.path}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>

                {/* Inline Diff Viewer */}
                {selectedDiffFile && (
                  <section className="space-y-1">
                    <div className="text-[10.5px] font-mono text-slate-400 truncate">
                      Diff: {selectedDiffFile}
                    </div>
                    <pre className="p-2 rounded-lg bg-black/50 border border-white/10 text-[10.5px] font-mono overflow-x-auto max-h-56 overflow-y-auto whitespace-pre">
                      {diffRows}
                    </pre>
                  </section>
                )}

                {/* Quick Commit */}
                {gitInfo.changedFiles.length > 0 && (
                  <section className="space-y-1.5">
                    <div className="flex gap-1.5">
                      <input
                        value={commitMsg}
                        onChange={(e) => setCommitMsg(e.target.value)}
                        placeholder="Quick commit message..."
                        className="flex-1 bg-white/[0.05] border border-white/[0.1] rounded-md px-2.5 py-1.5 text-[12px] text-white placeholder:text-slate-500 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => void handleCommit()}
                        style={{ backgroundColor: 'var(--accent)' }}
                        className="px-2.5 py-1.5 rounded-md text-slate-950 font-semibold text-[11.5px]"
                      >
                        Commit
                      </button>
                    </div>
                    {commitStatus && <div className="text-[11px] text-slate-400">{commitStatus}</div>}
                  </section>
                )}

                {/* Recent Commits */}
                <section className="space-y-1.5">
                  <div className="text-[11px] uppercase tracking-wider text-slate-500 font-semibold">
                    Recent Commits
                  </div>
                  <div className="space-y-1">
                    {gitInfo.recentCommits.map((c) => (
                      <div
                        key={c.hash}
                        className="p-2 rounded-md bg-white/[0.03] border border-white/[0.06] space-y-0.5"
                      >
                        <div className="flex items-center gap-1.5 text-[11.5px] text-slate-200">
                          <GitCommit className="w-3 h-3 text-slate-500 shrink-0" />
                          <span className="truncate">{c.subject}</span>
                        </div>
                        <div className="flex items-center justify-between text-[10.5px] text-slate-500 font-mono pl-4">
                          <span>{c.hash}</span>
                          <span>{c.relativeTime}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              </>
            )}
          </>
        )}
      </div>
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
