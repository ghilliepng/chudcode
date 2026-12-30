import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Bot,
  ChevronDown,
  ChevronRight,
  Eye,
  GitFork,
  PanelRight,
  Square,
} from 'lucide-react';
import type { Session } from '../../shared/types';
import {
  buildLineageTree,
  formatLineageDuration,
  type LineageAgentStatus,
  type LineageNode,
} from '../../shared/lineage';
import { formatCompactRelativeTime, type UnreadBadgeState } from '../../shared/threadList';
import { ProviderIcon } from './ProviderIcon';

export interface LineageSectionProps {
  sessions: readonly Session[];
  selectedSessionId: string | null;
  openPanelSessionId?: string | null;
  pendingConfirmSessionIds?: ReadonlySet<string>;
  unreadBySession?: Record<string, UnreadBadgeState>;
  onOpenAgent: (sessionId: string, opts?: { fullSize?: boolean }) => void;
  onStopAgent?: (sessionId: string) => void;
  onSelectParentSession?: (sessionId: string) => void;
  onTogglePanel?: () => void;
}

/** Leaf ticking timer so live elapsed text updates without re-rendering the full Inspector card. */
const LiveLineageElapsed: React.FC<{ since: number }> = ({ since }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer = 0;
    const schedule = () => {
      const t = Date.now();
      setNow(t);
      const elapsed = Math.max(0, t - since);
      const delay = elapsed < 60_000 ? 1000 : 15_000;
      timer = window.setTimeout(schedule, delay);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [since]);
  return <>{formatLineageDuration(Math.max(0, now - since))}</>;
};

const STATUS_DOT_CLASS: Record<LineageAgentStatus, string> = {
  running: 'bg-brand-400 animate-pulse',
  approval: 'bg-amber-400 animate-pulse',
  rate_limited: 'bg-amber-400',
  error: 'bg-rose-400',
  done: 'bg-emerald-400/80',
};

const STATUS_LABEL: Record<LineageAgentStatus, string> = {
  running: 'Running',
  approval: 'Needs approval',
  rate_limited: 'Rate limited',
  error: 'Error',
  done: 'Completed',
};

const PROVIDER_DISPLAY: Record<Session['provider'], string> = {
  claude: 'Claude',
  antigravity: 'Gemini',
  gemini: 'Gemini',
  ollama: 'Local Qwen',
  codex: 'GPT',
};

const PREVIOUS_AGENTS_PAGE_SIZE = 20;

const LineageTreeRow = React.memo<{
  node: LineageNode;
  openPanelSessionId?: string | null;
  viewingMainSessionId: string | null;
  unreadBySession?: Record<string, UnreadBadgeState>;
  collapsedIds: ReadonlySet<string>;
  onToggleBranch: (id: string) => void;
  onOpenAgent: (sessionId: string, opts?: { fullSize?: boolean }) => void;
  onStopAgent?: (sessionId: string) => void;
  nowMs: number;
}>(function LineageTreeRow({
  node,
  openPanelSessionId,
  viewingMainSessionId,
  unreadBySession,
  collapsedIds,
  onToggleBranch,
  onOpenAgent,
  onStopAgent,
  nowMs,
}) {
  const { session } = node;
  const isSelectedPanel = openPanelSessionId === session.id;
  const isViewingMain = viewingMainSessionId === session.id;
  const hasKids = node.children.length > 0;
  const isCollapsed = hasKids && collapsedIds.has(session.id);
  const canStop = node.isRunning && !node.isReadOnly && Boolean(onStopAgent);
  const unread = unreadBySession?.[session.id];

  const label = session.title || session.subagentRole || 'Subagent';
  const modelText = session.model ? ` · ${session.model}` : '';
  const modeText = node.isReadOnly ? 'Read-only subagent' : 'Interactive sub-session';
  const detailText = node.isRunning && session.stateDetail ? `\n${session.stateDetail}` : '';
  const tooltip = `${label}\n${PROVIDER_DISPLAY[session.provider]}${modelText} · ${STATUS_LABEL[node.status]} (${modeText})${detailText}\nClick to open in side panel · Ctrl+Click for full size`;

  const completedTimeText =
    node.completedDurationMs >= 1000
      ? formatLineageDuration(node.completedDurationMs)
      : formatCompactRelativeTime(node.endedAt ?? session.updatedAt ?? session.createdAt, nowMs);

  return (
    <div className="min-w-0">
      <div
        role="button"
        tabIndex={0}
        onClick={(e) => {
          onOpenAgent(session.id, { fullSize: e.ctrlKey || e.metaKey });
        }}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            onOpenAgent(session.id, { fullSize: true });
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpenAgent(session.id, { fullSize: e.ctrlKey || e.metaKey });
          }
        }}
        title={tooltip}
        className={`group/lineage relative flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-[12px] cursor-pointer transition-colors ${
          isSelectedPanel
            ? 'bg-white/[0.13] text-white'
            : isViewingMain
              ? 'bg-brand-500/15 text-brand-100'
              : node.status === 'approval'
                ? 'bg-amber-500/10 text-amber-100 hover:bg-amber-500/18'
                : 'text-slate-300 hover:bg-white/[0.06] hover:text-white'
        }`}
      >
        {/* Nested tree expand/collapse toggle when this agent spawned its own children */}
        {hasKids && (
          <button
            type="button"
            aria-label={isCollapsed ? 'Expand nested agents' : 'Collapse nested agents'}
            onClick={(e) => {
              e.stopPropagation();
              onToggleBranch(session.id);
            }}
            className="-ml-0.5 p-0.5 rounded hover:bg-white/15 text-slate-400 hover:text-white shrink-0"
          >
            {isCollapsed ? (
              <ChevronRight className="w-3 h-3" />
            ) : (
              <ChevronDown className="w-3 h-3" />
            )}
          </button>
        )}

        {/* Provider icon with overlaid live status dot (matches T3 Code Lineage rows) */}
        <span className="relative inline-flex items-center justify-center shrink-0">
          <ProviderIcon provider={session.provider} className="w-3.5 h-3.5" />
          <span
            className={`absolute -bottom-0.5 -right-0.5 w-[6px] h-[6px] rounded-full ring-[1.5px] ring-card ${STATUS_DOT_CLASS[node.status]}`}
          />
        </span>

        {/* Agent name */}
        <span
          className={`min-w-0 flex-1 truncate leading-snug ${
            isSelectedPanel || node.isRunning || node.status === 'approval'
              ? 'font-medium'
              : unread === 'needs_input'
                ? 'text-indigo-300 font-medium'
                : unread === 'finished'
                  ? 'text-emerald-300/95 font-medium'
                  : 'text-slate-300/90'
          }`}
        >
          {label}
        </span>

        {/* Subtle read-only badge for provider-native subagents */}
        {node.isReadOnly && (
          <Eye
            className="w-2.5 h-2.5 text-slate-500 shrink-0 opacity-75"
            aria-label="Read-only provider subagent"
          />
        )}

        {/* Right slot: elapsed time (swaps on hover to red Stop square for running interactive agents) */}
        <span className="relative ml-auto flex items-center justify-end shrink-0 min-w-[30px]">
          <span
            className={`font-mono text-[11px] tabular-nums ${
              node.status === 'approval'
                ? 'text-amber-300'
                : node.status === 'error'
                  ? 'text-rose-300/90'
                  : node.isRunning
                    ? 'text-slate-400'
                    : 'text-slate-500'
            } ${canStop ? 'group-hover/lineage:opacity-0 transition-opacity' : ''}`}
          >
            {node.isRunning && node.startedAt > 0 ? (
              <LiveLineageElapsed since={node.startedAt} />
            ) : node.status === 'approval' ? (
              'Wait'
            ) : (
              completedTimeText
            )}
          </span>

          {canStop && (
            <button
              type="button"
              aria-label={`Stop ${label}`}
              title={`Stop ${label}`}
              onClick={(e) => {
                e.stopPropagation();
                onStopAgent?.(session.id);
              }}
              className="pointer-events-none absolute right-0 inline-flex h-[18px] w-[18px] items-center justify-center rounded bg-rose-500/90 text-white opacity-0 shadow-sm transition-opacity hover:bg-rose-400 group-hover/lineage:pointer-events-auto group-hover/lineage:opacity-100"
            >
              <Square className="w-2.5 h-2.5 fill-current" />
            </button>
          )}
        </span>
      </div>

      {/* Nested child agents */}
      {hasKids && !isCollapsed && (
        <div className="ml-3 pl-2 border-l border-white/[0.1] mt-0.5 space-y-0.5">
          {node.children.map((child) => (
            <LineageTreeRow
              key={child.session.id}
              node={child}
              openPanelSessionId={openPanelSessionId}
              viewingMainSessionId={viewingMainSessionId}
              unreadBySession={unreadBySession}
              collapsedIds={collapsedIds}
              onToggleBranch={onToggleBranch}
              onOpenAgent={onOpenAgent}
              onStopAgent={onStopAgent}
              nowMs={nowMs}
            />
          ))}
        </div>
      )}
    </div>
  );
});

export const LineageSection: React.FC<LineageSectionProps> = ({
  sessions,
  selectedSessionId,
  openPanelSessionId,
  pendingConfirmSessionIds,
  unreadBySession,
  onOpenAgent,
  onStopAgent,
  onSelectParentSession,
  onTogglePanel,
}) => {
  const [previousExpanded, setPreviousExpanded] = useState(false);
  const [previousLimit, setPreviousLimit] = useState(PREVIOUS_AGENTS_PAGE_SIZE);
  const [collapsedBranches, setCollapsedBranches] = useState<Set<string>>(() => new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const tree = useMemo(
    () =>
      buildLineageTree({
        sessions,
        selectedSessionId,
        pendingConfirmSessionIds,
        unreadBySession,
      }),
    [sessions, selectedSessionId, pendingConfirmSessionIds, unreadBySession]
  );

  // Reset previous-agents collapse state when switching to a different root conversation
  const rootId = tree.rootSession?.id ?? null;
  useEffect(() => {
    setPreviousExpanded(false);
    setPreviousLimit(PREVIOUS_AGENTS_PAGE_SIZE);
    setCollapsedBranches(new Set());
  }, [rootId]);

  const toggleBranch = React.useCallback((id: string) => {
    setCollapsedBranches((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  if (!tree.rootSession || (tree.totalCount === 0 && !tree.viewingDescendantInMain)) {
    return null;
  }

  const summaryText =
    tree.runningCount > 0
      ? `${tree.runningCount} running`
      : tree.approvalCount > 0
        ? `${tree.approvalCount} waiting`
        : `${tree.totalCount}`;

  return (
    <div className="pt-2 border-t border-white/[0.08] space-y-1.5" data-testid="lineage-section">
      {/* Header: Subagents · N running + panel toggle */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <GitFork className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          <span className="text-[12.5px] font-semibold text-strong">Subagents</span>
          <span className="text-slate-500 text-[11px]">·</span>
          <span
            className={`text-[11.5px] truncate tabular-nums ${
              tree.runningCount > 0
                ? 'text-brand-300 font-medium'
                : tree.approvalCount > 0
                  ? 'text-amber-300 font-medium'
                  : 'text-slate-400'
            }`}
          >
            {summaryText}
          </span>
        </div>

        {onTogglePanel && tree.totalCount > 0 && (
          <button
            type="button"
            onClick={onTogglePanel}
            className={`p-1 rounded-md transition-colors shrink-0 ${
              openPanelSessionId
                ? 'bg-white/[0.12] text-brand-300'
                : 'text-slate-400 hover:bg-white/[0.08] hover:text-white'
            }`}
            title={openPanelSessionId ? 'Close agent side panel' : 'Open agent side panel'}
            aria-label={openPanelSessionId ? 'Close agent side panel' : 'Open agent side panel'}
            aria-pressed={Boolean(openPanelSessionId)}
          >
            <PanelRight className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* Back to parent thread link when a subagent is currently open as a full-size chat */}
      {tree.viewingDescendantInMain && onSelectParentSession && (
        <button
          type="button"
          onClick={() => onSelectParentSession(tree.rootSession!.id)}
          className="w-full flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.07] transition-colors text-left"
          title={`Return to parent thread: ${tree.rootSession.title}`}
        >
          <ArrowLeft className="w-3 h-3 text-slate-400 shrink-0" />
          <span className="truncate flex-1">{tree.rootSession.title}</span>
          <span className="text-[10px] text-slate-500 shrink-0">Parent</span>
        </button>
      )}

      {/* Running / Active Agents (scrollable so many concurrent agents stay compact) */}
      {tree.activeBranches.length > 0 && (
        <div className="space-y-0.5 max-h-[210px] overflow-y-auto pr-0.5">
          {tree.activeBranches.map((node) => (
            <LineageTreeRow
              key={node.session.id}
              node={node}
              openPanelSessionId={openPanelSessionId}
              viewingMainSessionId={selectedSessionId}
              unreadBySession={unreadBySession}
              collapsedIds={collapsedBranches}
              onToggleBranch={toggleBranch}
              onOpenAgent={onOpenAgent}
              onStopAgent={onStopAgent}
              nowMs={nowMs}
            />
          ))}
        </div>
      )}

      {/* Collapsible Previous / Completed Agents */}
      {tree.previousBranches.length > 0 && (
        <div className="space-y-0.5">
          <button
            type="button"
            aria-expanded={previousExpanded}
            onClick={() => setPreviousExpanded((v) => !v)}
            className="w-full flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-[12px] text-slate-400 hover:text-slate-100 hover:bg-white/[0.05] transition-colors text-left"
          >
            <Bot className="w-3.5 h-3.5 text-slate-400/90 shrink-0" />
            <span className="flex-1 truncate">Previous agents</span>
            <span className="font-mono text-[11px] tabular-nums text-slate-500">
              {tree.previousCount}
            </span>
            {previousExpanded ? (
              <ChevronDown className="w-3 h-3 text-slate-500 shrink-0" />
            ) : (
              <ChevronRight className="w-3 h-3 text-slate-500 shrink-0" />
            )}
          </button>

          {previousExpanded && (
            <div className="space-y-0.5 max-h-[210px] overflow-y-auto pr-0.5">
              {tree.previousBranches.slice(0, previousLimit).map((node) => (
                <LineageTreeRow
                  key={node.session.id}
                  node={node}
                  openPanelSessionId={openPanelSessionId}
                  viewingMainSessionId={selectedSessionId}
                  unreadBySession={unreadBySession}
                  collapsedIds={collapsedBranches}
                  onToggleBranch={toggleBranch}
                  onOpenAgent={onOpenAgent}
                  onStopAgent={onStopAgent}
                  nowMs={nowMs}
                />
              ))}
              {tree.previousBranches.length > previousLimit && (
                <button
                  type="button"
                  onClick={() => setPreviousLimit((n) => n + PREVIOUS_AGENTS_PAGE_SIZE)}
                  className="w-full py-1 rounded-md text-[11px] text-slate-400 hover:text-slate-100 hover:bg-white/[0.06] transition-colors text-center"
                >
                  Show {Math.min(PREVIOUS_AGENTS_PAGE_SIZE, tree.previousBranches.length - previousLimit)} more ({tree.previousBranches.length - previousLimit} left)
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
