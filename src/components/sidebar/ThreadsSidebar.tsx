import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlarmClockOff,
  Check,
  ChevronDown,
  CircleDashed,
  Clock,
  Columns2,
  Folder,
  GitBranch,
  GitPullRequest,
  MailOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  SquarePen,
  House,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type { DotsState, Project, Session, SessionTriagePatch } from '../../../shared/types';
import { getProjectDisplayName } from '../../../shared/projectName';
import { countRunningSubagentsByThread } from '../../../shared/lineage';
import { dotDisplayName, dotShortcutTitle } from '../../../shared/dotsUi';
import {
  activeOrderKeyAt,
  canSnooze,
  computeActiveSortKey,
  computeDescendantRunSummary,
  deriveThreadListShelves,
  isSessionActivelyWorking,
  partitionThreadList,
  planReorderKeys,
  resolveNextThreadAfterPark,
  resolveRootThreadId,
  resolveSnoozePresets,
  settledTriagePatch,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ThreadListSection,
  type UnreadBadgeState,
} from '../../../shared/threadList';
import { createInboxReturnTracker } from '../../utils/inboxReturnTracker';
import { ProjectScopeMenu } from './ProjectScopeMenu';
import { ProjectAvatar } from './ProjectAvatar';
import { ProviderIcon } from '../ProviderIcon';
import { GamingModeBar } from '../GamingMode';
import { useHeavyJobs, waitingByRow } from '../../utils/heavyJobs';
import { DotIcon } from '../DotIcon';
import { SubagentCountBadge } from '../SubagentCountBadge';
import {
  ThreadRow,
  type ThreadDropVerb,
  type ThreadSweepAction,
} from './ThreadRow';

// Module-level inbox return tracker so 2s working-exit grace survives view toggles
const inboxReturnTracker = createInboxReturnTracker();

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    if (v === '1') return true;
    if (v === '0') return false;
  } catch {
    // ignore
  }
  return fallback;
}

function writeBoolPref(key: string, val: boolean): void {
  try {
    localStorage.setItem(key, val ? '1' : '0');
  } catch {
    // ignore
  }
}

interface UndoRecord {
  action: 'Settled' | 'Snoozed' | 'Unpinned';
  count: number;
  restore: Array<{ sessionId: string; patch: SessionTriagePatch }>;
  restoreActiveId?: string | null;
}

interface ContextMenuState {
  x: number;
  y: number;
  session: Session;
  section: ThreadListSection;
  showSnoozeSubmenu: boolean;
}

export interface ThreadsSidebarProps {
  projects: Project[];
  sessions: Session[];
  activeSessionId: string | null;
  splitSessionId?: string | null;
  unreadBySession: Record<string, UnreadBadgeState>;
  pendingConfirmSessionIds?: Set<string>;
  pendingConfirmKindBySession?: Record<string, 'tool' | 'plan' | 'question'>;
  workingShelfEnabled: boolean;
  scopedProjectIds: string[];
  onSetScopedProjectIds: (ids: string[]) => void;
  onSelectSession: (sessionId: string) => void;
  onPreloadSession?: (sessionId: string) => void;
  onOpenSplitSession?: (sessionId: string) => void;
  onOpenNewSessionScreen: () => void;
  /** Opens the Home (Roadmap) dashboard. */
  onOpenHome?: () => void;
  homeActive?: boolean;
  /** Opens the dedicated Pull Requests view. */
  onOpenPullRequests?: () => void;
  pullRequestsActive?: boolean;
  /** Toggles the floating ChatGPT Dot widget. */
  onToggleRaiden?: () => void;
  dotsOpen?: boolean;
  dotsCallStatus?: DotsState['callStatus'];
  dotsMounted?: boolean;
  dotsEmbedFailed?: boolean;
  dotsDotName?: string;
  dotsTimerText?: string;
  onNewSession: (projectId: string, parentId?: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, title: string) => void;
  onToggleSessionCollapse: (sessionId: string, collapsed: boolean) => void;
  onUpdateSessionTriage: (updates: Array<{ sessionId: string; patch: SessionTriagePatch }>) => void;
  onMarkSessionUnread?: (sessionId: string) => void;
  onAddProject: () => void;
  onNewProject?: () => void;
  onRenameProject?: (project: Project) => void;
}

const CollapsibleShelfHeader: React.FC<{
  label: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  working?: boolean;
  className?: string;
  dragging?: boolean;
  isDropTarget?: boolean;
  onDragOver?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
}> = ({
  label,
  count,
  expanded,
  onToggle,
  working = false,
  className = '',
  dragging = false,
  isDropTarget = false,
  onDragOver,
  onDrop,
}) => (
  <li
    className={`list-none mx-0.5 h-8 ${className}`}
    onDragOver={onDragOver}
    onDrop={onDrop}
  >
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className={`flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-left text-[12px] font-medium transition-colors hover:bg-white/[0.04] ${
        isDropTarget
          ? 'text-brand-300 bg-brand-500/10'
          : dragging
            ? 'text-slate-200'
            : working
              ? 'text-brand-300 hover:text-brand-200'
              : 'text-slate-400/90 hover:text-slate-200'
      }`}
    >
      {working && <CircleDashed className="w-3 h-3 shrink-0 animate-spin text-brand-300" />}
      <span className={`min-w-0 truncate ${working ? 'session-title-working' : ''}`}>{label}</span>
      <span className="flex-1" />
      <span className={`font-normal tabular-nums ${working ? 'text-brand-300/90' : 'text-slate-500'}`}>
        {count}
      </span>
      <ChevronDown
        className={`w-3 h-3 shrink-0 transition-transform duration-150 ${
          expanded ? '' : '-rotate-90'
        }`}
      />
    </button>
  </li>
);

const DragBoundaryLabel: React.FC<{
  label: string;
  isDropTarget: boolean;
  onDragOver?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
}> = ({ label, isDropTarget, onDragOver, onDrop }) => (
  <li
    onDragOver={onDragOver}
    onDrop={onDrop}
    className="list-none mx-0.5 h-6 flex items-center gap-2 px-2"
  >
    <span
      className={`shrink-0 text-[11px] font-medium ${
        isDropTarget ? 'text-brand-300' : 'text-slate-400'
      }`}
    >
      {label}
    </span>
    <span
      aria-hidden
      className={`h-px flex-1 ${isDropTarget ? 'bg-brand-400/60' : 'bg-white/[0.14]'}`}
    />
  </li>
);

const SectionDropPlaceholder: React.FC<{
  label: string;
  isDropTarget: boolean;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
}> = ({ label, isDropTarget, onDragOver, onDrop }) => (
  <li onDragOver={onDragOver} onDrop={onDrop} className="list-none mx-0.5 my-1">
    <div
      className={`flex h-9 items-center justify-center rounded-md border border-dashed text-[12px] transition-colors ${
        isDropTarget
          ? 'border-brand-400/70 bg-brand-500/10 text-brand-300'
          : 'border-white/20 text-slate-400'
      }`}
    >
      {label}
    </div>
  </li>
);

export const ThreadsSidebar: React.FC<ThreadsSidebarProps> = ({
  projects,
  sessions,
  activeSessionId,
  splitSessionId,
  unreadBySession,
  pendingConfirmSessionIds,
  pendingConfirmKindBySession,
  workingShelfEnabled,
  scopedProjectIds,
  onSetScopedProjectIds,
  onSelectSession,
  onPreloadSession,
  onOpenSplitSession,
  onOpenNewSessionScreen,
  onOpenHome,
  homeActive,
  onOpenPullRequests,
  pullRequestsActive,
  onToggleRaiden,
  dotsOpen,
  dotsCallStatus,
  dotsMounted,
  dotsEmbedFailed,
  dotsDotName,
  dotsTimerText,
  onNewSession,
  onDeleteSession,
  onRenameSession,
  onToggleSessionCollapse,
  onUpdateSessionTriage,
  onMarkSessionUnread,
  onAddProject,
  onNewProject,
  onRenameProject,
}) => {
  const [query, setQuery] = useState('');
  const [searchHighlightIdx, setSearchHighlightIdx] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  // Collapsible shelves — all collapsed by default (1:1 t3code)
  const [workingExpanded, setWorkingExpanded] = useState(() =>
    readBoolPref('chudcode.shelf.working', false)
  );
  const [snoozedExpanded, setSnoozedExpanded] = useState(() =>
    readBoolPref('chudcode.shelf.snoozed', false)
  );
  const [settledExpanded, setSettledExpanded] = useState(() =>
    readBoolPref('chudcode.shelf.settled', false)
  );
  const [settledLimit, setSettledLimit] = useState(THREAD_LIST_SETTLED_INITIAL_COUNT);

  const toggleWorking = () => {
    setWorkingExpanded((v) => {
      writeBoolPref('chudcode.shelf.working', !v);
      return !v;
    });
  };
  const toggleSnoozed = () => {
    setSnoozedExpanded((v) => {
      writeBoolPref('chudcode.shelf.snoozed', !v);
      return !v;
    });
  };
  const toggleSettled = () => {
    setSettledExpanded((v) => {
      writeBoolPref('chudcode.shelf.settled', !v);
      return !v;
    });
  };

  // Minute clock for relative timestamps + snooze countdowns
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Subscribe to the 2s inbox return tracker
  const trackerVersion = useSyncExternalStore(
    inboxReturnTracker.subscribe,
    inboxReturnTracker.getSnapshot,
    inboxReturnTracker.getSnapshot
  );

  // Project lookup
  const projectById = useMemo(() => {
    const m = new Map<string, Project>();
    for (const p of projects) m.set(p.id, p);
    return m;
  }, [projects]);

  const projectNameOf = useCallback(
    (projectId: string) => {
      if (projectId === '__no_folder__') return 'General';
      return getProjectDisplayName(projectById.get(projectId)) || 'Project';
    },
    [projectById]
  );

  // Nested sub-sessions map & descendant attention bubbling
  const { childrenByParent, descendantAttnByParent, descendantConfirmSet, runningKidsByParent } =
    useMemo(() => {
      const kids = new Map<string, Session[]>();
      for (const s of sessions) {
        if (s.originToolUseId || s.archived) continue;
        if (s.parentId) {
          const list = kids.get(s.parentId) || [];
          list.push(s);
          kids.set(s.parentId, list);
        }
      }
      for (const list of kids.values()) {
        list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      }

      const attnMap = new Map<string, 'confirm' | 'needs_input' | 'finished'>();
      const confirmSet = new Set<string>();
      const runningMap = new Map<string, number>();

      for (const parentId of kids.keys()) {
        const stack = [...(kids.get(parentId) || [])];
        let best: 'confirm' | 'needs_input' | 'finished' | null = null;
        let running = 0;
        const visited = new Set<string>();
        while (stack.length > 0) {
          const cur = stack.pop()!;
          if (visited.has(cur.id)) continue;
          visited.add(cur.id);
          if (isSessionActivelyWorking(cur)) running += 1;
          if (pendingConfirmSessionIds?.has(cur.id)) {
            best = 'confirm';
            confirmSet.add(parentId);
          } else {
            const u = unreadBySession[cur.id];
            if (u === 'needs_input' && best !== 'confirm') best = 'needs_input';
            else if (u === 'finished' && !best) best = 'finished';
          }
          const nested = kids.get(cur.id);
          if (nested?.length) stack.push(...nested);
        }
        if (best) attnMap.set(parentId, best);
        if (running > 0) runningMap.set(parentId, running);
      }

      return {
        childrenByParent: kids,
        descendantAttnByParent: attnMap,
        descendantConfirmSet: confirmSet,
        runningKidsByParent: runningMap,
      };
    }, [sessions, pendingConfirmSessionIds, unreadBySession]);

  // Aggregated descendant run metadata (keeps parent in Working while any sub-session is running)
  const descendantRuns = useMemo(() => computeDescendantRunSummary(sessions), [sessions]);

  // Rows whose chat (or a sub-session of it) waits for its turn to build or test (Gaming Mode)
  const heavyWaiting = useHeavyJobs().waiting;
  const heavyWaitingByRow = useMemo(() => waitingByRow(heavyWaiting, sessions), [heavyWaiting, sessions]);

  // Same count the Subagents panel shows, for every thread at once
  const runningSubagentsByThread = useMemo(
    () => countRunningSubagentsByThread(sessions, pendingConfirmSessionIds),
    [sessions, pendingConfirmSessionIds]
  );

  // Valid scoped project ids (drop any removed project)
  const activeScopedIds = useMemo(
    () => scopedProjectIds.filter((id) => projectById.has(id)),
    [scopedProjectIds, projectById]
  );
  const scopedProjectSet = useMemo(
    () => (activeScopedIds.length > 0 ? new Set(activeScopedIds) : null),
    [activeScopedIds]
  );

  // Observe working transitions with 2s grace
  const inboxObs = useMemo(
    () =>
      workingShelfEnabled
        ? inboxReturnTracker.observe(
            sessions,
            pendingConfirmSessionIds,
            descendantConfirmSet,
            unreadBySession,
            descendantAttnByParent
          )
        : inboxReturnTracker.observe(
            null,
            pendingConfirmSessionIds,
            descendantConfirmSet,
            unreadBySession,
            descendantAttnByParent
          ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      sessions,
      workingShelfEnabled,
      pendingConfirmSessionIds,
      descendantConfirmSet,
      unreadBySession,
      descendantAttnByParent,
      trackerVersion,
    ]
  );

  // Partition into Pinned / Active / Working / Snoozed / Settled
  const partition = useMemo(
    () =>
      partitionThreadList({
        sessions,
        nowMs,
        scopedProjectIds: scopedProjectSet,
        workingShelfEnabled,
        pendingConfirmSessionIds,
        unreadBySession,
        descendantConfirmSessionIds: descendantConfirmSet,
        descendantRunningSessionIds: descendantRuns.runningAncestors,
        descendantRunSummary: descendantRuns,
        descendantAttnByParent,
        isWorking: inboxObs.isWorking,
        observedReturnAt: inboxObs.returnedAt,
      }),
    [
      sessions,
      nowMs,
      scopedProjectSet,
      workingShelfEnabled,
      pendingConfirmSessionIds,
      unreadBySession,
      descendantConfirmSet,
      descendantRuns,
      descendantAttnByParent,
      inboxObs,
    ]
  );

  // Exact wake timer for the soonest snoozed thread
  useEffect(() => {
    if (partition.nextSnoozeWakeAt === null) return;
    const delay = Math.max(50, Math.min(2_147_000_000, partition.nextSnoozeWakeAt - Date.now() + 100));
    const timer = window.setTimeout(() => setNowMs(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [partition.nextSnoozeWakeAt]);

  // Resolve active sub-session to its root thread so collapsed shelves still show the parent row
  const activeRootSessionId = useMemo(
    () => resolveRootThreadId(sessions, activeSessionId),
    [sessions, activeSessionId]
  );

  // Derive visible shelf rows (hides everything in collapsed shelves except the open route thread)
  const shelves = useMemo(
    () =>
      deriveThreadListShelves({
        workingThreads: partition.workingThreads,
        snoozedThreads: partition.snoozedThreads,
        settledThreads: partition.settledThreads,
        workingShelfExpanded: workingExpanded,
        snoozedShelfExpanded: snoozedExpanded,
        settledShelfExpanded: settledExpanded,
        activeSessionId: activeRootSessionId,
        settledLimit,
      }),
    [
      partition.workingThreads,
      partition.snoozedThreads,
      partition.settledThreads,
      workingExpanded,
      snoozedExpanded,
      settledExpanded,
      activeRootSessionId,
      settledLimit,
    ]
  );

  // Search across all visible threads (including Snoozed and Settled!)
  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;
  const searchResults = useMemo(() => {
    if (!isSearching) return [];
    const tokens = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
    return partition.searchableThreads.filter((s) => {
      const hay = `${s.title} ${projectNameOf(s.projectId)} ${s.worktree?.branch || ''} ${
        s.subagentRole || ''
      }`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }, [isSearching, trimmedQuery, partition.searchableThreads, projectNameOf]);

  useEffect(() => {
    setSearchHighlightIdx(0);
  }, [trimmedQuery]);

  // Inline rename state + F2 shortcut
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const canRename = Boolean(onRenameSession);
  const canSplit = Boolean(onOpenSplitSession);

  useEffect(() => {
    if (!canRename || !activeSessionId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'F2' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const row = document.querySelector(`[data-session-row="${CSS.escape(activeSessionId)}"]`);
      if (!row) return;
      e.preventDefault();
      row.scrollIntoView({ block: 'nearest' });
      setRenamingId(activeSessionId);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canRename, activeSessionId]);

  // 5-second Undo notice (1:1 with t3code SidebarThreadUndoNotice)
  const [undoNotice, setUndoNotice] = useState<UndoRecord | null>(null);
  const undoTimerRef = useRef<number | null>(null);

  const pushUndo = useCallback((record: UndoRecord) => {
    if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
    setUndoNotice(record);
    undoTimerRef.current = window.setTimeout(() => {
      undoTimerRef.current = null;
      setUndoNotice(null);
    }, 5500);
  }, []);

  useEffect(
    () => () => {
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
    },
    []
  );

  const performUndo = useCallback(() => {
    if (!undoNotice) return;
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    const rec = undoNotice;
    setUndoNotice(null);
    onUpdateSessionTriage(rec.restore);
    if (rec.restoreActiveId) {
      onSelectSession(rec.restoreActiveId);
    }
  }, [undoNotice, onUpdateSessionTriage, onSelectSession]);

  // Ctrl+Z triggers undo notice when not focused in a text input
  useEffect(() => {
    if (!undoNotice) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      e.preventDefault();
      performUndo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undoNotice, performUndo]);

  const sessionById = useMemo(() => {
    const m = new Map<string, Session>();
    for (const s of sessions) m.set(s.id, s);
    return m;
  }, [sessions]);

  const snapshotTriage = (s: Session): SessionTriagePatch => ({
    pinnedAt: s.pinnedAt ?? null,
    pinOrderKey: s.pinOrderKey ?? null,
    activeOrderKey: s.activeOrderKey ?? null,
    activeOrderAt: s.activeOrderAt ?? null,
    settledOverride: s.settledOverride ?? null,
    settledAt: s.settledAt ?? null,
    unsettledAt: s.unsettledAt ?? null,
    snoozedAt: s.snoozedAt ?? null,
    snoozedUntil: s.snoozedUntil ?? null,
  });

  // ---- Triage actions ----
  const settleIds = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return;
      const now = Date.now();
      const restore: Array<{ sessionId: string; patch: SessionTriagePatch }> = [];
      const updates: Array<{ sessionId: string; patch: SessionTriagePatch }> = [];
      for (const id of ids) {
        const s = sessionById.get(id);
        if (!s) continue;
        restore.push({ sessionId: id, patch: snapshotTriage(s) });
        updates.push({ sessionId: id, patch: settledTriagePatch(now) });
      }
      if (updates.length === 0) return;
      const parkedSet = new Set(ids);
      const nextId = resolveNextThreadAfterPark({
        parkedIds: parkedSet,
        currentSessionId: activeSessionId,
        pinnedThreads: partition.pinnedThreads,
        activeThreads: partition.activeThreads,
      });
      const prevActive = activeSessionId && parkedSet.has(activeSessionId) ? activeSessionId : null;
      onUpdateSessionTriage(updates);
      pushUndo({
        action: 'Settled',
        count: updates.length,
        restore,
        restoreActiveId: prevActive,
      });
      if (prevActive !== null) {
        if (nextId) onSelectSession(nextId);
        else onOpenNewSessionScreen();
      }
    },
    [
      sessionById,
      activeSessionId,
      partition.pinnedThreads,
      partition.activeThreads,
      onUpdateSessionTriage,
      pushUndo,
      onSelectSession,
      onOpenNewSessionScreen,
    ]
  );

  const unsettleIds = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return;
      const now = Date.now();
      const updates: Array<{ sessionId: string; patch: SessionTriagePatch }> = ids.map((id) => ({
        sessionId: id,
        patch: {
          settledOverride: 'unsettled',
          settledAt: null,
          unsettledAt: now,
          activeOrderKey: null,
          activeOrderAt: null,
        },
      }));
      onUpdateSessionTriage(updates);
    },
    [onUpdateSessionTriage]
  );

  const snoozeIds = useCallback(
    (ids: string[], snoozedUntil: number) => {
      if (ids.length === 0) return;
      const now = Date.now();
      const restore: Array<{ sessionId: string; patch: SessionTriagePatch }> = [];
      const updates: Array<{ sessionId: string; patch: SessionTriagePatch }> = [];
      for (const id of ids) {
        const s = sessionById.get(id);
        if (!s) continue;
        restore.push({ sessionId: id, patch: snapshotTriage(s) });
        updates.push({
          sessionId: id,
          patch: {
            snoozedAt: now,
            snoozedUntil,
            settledOverride: null,
            settledAt: null,
          },
        });
      }
      if (updates.length === 0) return;
      const parkedSet = new Set(ids);
      const nextId = resolveNextThreadAfterPark({
        parkedIds: parkedSet,
        currentSessionId: activeSessionId,
        pinnedThreads: partition.pinnedThreads,
        activeThreads: partition.activeThreads,
      });
      const prevActive = activeSessionId && parkedSet.has(activeSessionId) ? activeSessionId : null;
      onUpdateSessionTriage(updates);
      pushUndo({
        action: 'Snoozed',
        count: updates.length,
        restore,
        restoreActiveId: prevActive,
      });
      if (prevActive !== null) {
        if (nextId) onSelectSession(nextId);
        else onOpenNewSessionScreen();
      }
    },
    [
      sessionById,
      activeSessionId,
      partition.pinnedThreads,
      partition.activeThreads,
      onUpdateSessionTriage,
      pushUndo,
      onSelectSession,
      onOpenNewSessionScreen,
    ]
  );

  const unsnoozeIds = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return;
      const now = Date.now();
      onUpdateSessionTriage(
        ids.map((id) => ({
          sessionId: id,
          patch: {
            snoozedAt: null,
            snoozedUntil: null,
            unsettledAt: now,
          },
        }))
      );
    },
    [onUpdateSessionTriage]
  );

  const pinId = useCallback(
    (id: string) => {
      const now = Date.now();
      const orderedIds = [id, ...partition.pinnedThreads.map((t) => t.id).filter((x) => x !== id)];
      const keysById = new Map(partition.pinnedThreads.map((t) => [t.id, t.pinOrderKey]));
      const plan = planReorderKeys({ orderedIds, keysById, movedId: id });
      const updates: Array<{ sessionId: string; patch: SessionTriagePatch }> = [
        {
          sessionId: id,
          patch: {
            pinnedAt: now,
            pinOrderKey: plan.find((p) => p.id === id)?.orderKey ?? null,
            settledOverride: null,
            settledAt: null,
            snoozedAt: null,
            snoozedUntil: null,
          },
        },
        ...plan
          .filter((p) => p.id !== id)
          .map((p) => ({ sessionId: p.id, patch: { pinOrderKey: p.orderKey } })),
      ];
      onUpdateSessionTriage(updates);
    },
    [partition.pinnedThreads, onUpdateSessionTriage]
  );

  const unpinId = useCallback(
    (id: string) => {
      const s = sessionById.get(id);
      if (!s) return;
      pushUndo({
        action: 'Unpinned',
        count: 1,
        restore: [{ sessionId: id, patch: snapshotTriage(s) }],
      });
      onUpdateSessionTriage([
        {
          sessionId: id,
          patch: { pinnedAt: null, pinOrderKey: null },
        },
      ]);
    },
    [sessionById, pushUndo, onUpdateSessionTriage]
  );

  const dismissWokeId = useCallback(
    (id: string) => {
      onUpdateSessionTriage([
        {
          sessionId: id,
          patch: {
            snoozedAt: null,
            snoozedUntil: null,
            lastVisitedAt: Date.now(),
          },
        },
      ]);
    },
    [onUpdateSessionTriage]
  );

  // ---- Drag-to-settle / Drag-to-unsettle / Drag-to-wake sweep (1:1 t3code) ----
  const [actionSweep, setActionSweep] = useState<{
    action: ThreadSweepAction;
    keys: Set<string>;
  } | null>(null);
  const sweepStateRef = useRef<{
    action: ThreadSweepAction;
    originId: string;
    originY: number;
    swept: boolean;
    keys: Set<string>;
  } | null>(null);

  const orderedSectionIds = useMemo(() => {
    const ids: Array<{ id: string; section: ThreadListSection }> = [];
    for (const s of partition.pinnedThreads) ids.push({ id: s.id, section: 'pinned' });
    for (const s of partition.activeThreads) ids.push({ id: s.id, section: 'active' });
    for (const s of shelves.visibleWorkingThreads) ids.push({ id: s.id, section: 'working' });
    for (const s of shelves.visibleSnoozedThreads) ids.push({ id: s.id, section: 'snoozed' });
    for (const s of shelves.renderedSettledThreads) ids.push({ id: s.id, section: 'settled' });
    return ids;
  }, [
    partition.pinnedThreads,
    partition.activeThreads,
    shelves.visibleWorkingThreads,
    shelves.visibleSnoozedThreads,
    shelves.renderedSettledThreads,
  ]);

  const handleSweepStart = useCallback(
    (originId: string, action: ThreadSweepAction, startEvent: React.PointerEvent) => {
      const originY = startEvent.clientY;
      sweepStateRef.current = {
        action,
        originId,
        originY,
        swept: false,
        keys: new Set([originId]),
      };

      const canApply = (section: ThreadListSection): boolean => {
        if (action === 'settle') {
          return section === 'pinned' || section === 'active' || section === 'working';
        }
        if (action === 'unsettle') return section === 'settled';
        return section === 'snoozed';
      };

      const idAtY = (y: number): string | null => {
        const list = listRef.current;
        if (!list) return null;
        let found: string | null = null;
        for (const row of list.querySelectorAll<HTMLElement>('li[data-thread-item]')) {
          const rect = row.getBoundingClientRect();
          if (found !== null && rect.top > y) break;
          found = row.dataset.threadItem || null;
        }
        return found;
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKey);
        sweepStateRef.current = null;
        setActionSweep(null);
      };

      const onMove = (e: PointerEvent) => {
        const st = sweepStateRef.current;
        if (!st) return;
        if (!st.swept && Math.abs(e.clientY - st.originY) < 8) return;
        st.swept = true;
        const targetId = idAtY(e.clientY) ?? st.originId;
        const allIds = orderedSectionIds.map((x) => x.id);
        const a = allIds.indexOf(st.originId);
        const b = allIds.indexOf(targetId);
        if (a < 0 || b < 0) return;
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        const nextKeys = new Set<string>();
        for (let i = lo; i <= hi; i += 1) {
          const entry = orderedSectionIds[i]!;
          if (canApply(entry.section)) nextKeys.add(entry.id);
        }
        st.keys = nextKeys;
        setActionSweep({ action: st.action, keys: nextKeys });
      };

      const onUp = () => {
        const st = sweepStateRef.current;
        cleanup();
        if (!st || !st.swept) return;
        const ids = [...st.keys];
        if (ids.length === 0) return;
        if (st.action === 'settle') settleIds(ids);
        else if (st.action === 'unsettle') unsettleIds(ids);
        else unsnoozeIds(ids);
      };

      const onCancel = () => cleanup();
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          cleanup();
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKey);
    },
    [orderedSectionIds, settleIds, unsettleIds, unsnoozeIds]
  );

  // ---- Drag-and-drop between Pinned / Active / Settled + reordering ----
  const [dragState, setDragState] = useState<{
    sessionId: string;
    fromSection: ThreadListSection;
    targetSection: 'pinned' | 'active' | 'settled' | null;
    overRowId: string | null;
    position: 'before' | 'after' | null;
  } | null>(null);

  const resolveDropVerb = (
    from: ThreadListSection,
    to: 'pinned' | 'active' | 'settled' | null
  ): ThreadDropVerb | null => {
    if (!to || to === from) return null;
    if (to === 'pinned') return 'pin';
    if (to === 'settled') return 'settle';
    if (from === 'pinned') return 'unpin';
    if (from === 'settled') return 'unsettle';
    return 'wake';
  };

  const handleDragStartRow = useCallback(
    (e: React.DragEvent, sessionId: string, fromSection: ThreadListSection) => {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/x-chud-thread-id', sessionId);
      setDragState({
        sessionId,
        fromSection,
        targetSection: null,
        overRowId: null,
        position: null,
      });
    },
    []
  );

  const handleDragOverRow = useCallback(
    (e: React.DragEvent, overId: string, overSection: ThreadListSection) => {
      if (!dragState) return;
      if (overSection === 'working' || overSection === 'snoozed') return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const pos: 'before' | 'after' = e.clientY - rect.top > rect.height / 2 ? 'after' : 'before';
      setDragState((cur) => {
        if (!cur) return null;
        if (cur.targetSection === overSection && cur.overRowId === overId && cur.position === pos) {
          return cur;
        }
        return { ...cur, targetSection: overSection, overRowId: overId, position: pos };
      });
    },
    [dragState]
  );

  const handleDragOverSection = useCallback(
    (e: React.DragEvent, targetSection: 'pinned' | 'active' | 'settled') => {
      if (!dragState) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setDragState((cur) => {
        if (!cur) return null;
        if (cur.targetSection === targetSection && cur.overRowId === null) return cur;
        return { ...cur, targetSection, overRowId: null, position: null };
      });
    },
    [dragState]
  );

  const commitDrop = useCallback(
    (targetSection: 'pinned' | 'active' | 'settled', overRowId: string | null, pos: 'before' | 'after' | null) => {
      const cur = dragState;
      setDragState(null);
      if (!cur) return;
      const { sessionId, fromSection } = cur;
      if (targetSection === 'settled') {
        if (fromSection !== 'settled') settleIds([sessionId]);
        return;
      }

      const now = Date.now();
      if (targetSection === 'pinned') {
        const list = partition.pinnedThreads.map((t) => t.id).filter((id) => id !== sessionId);
        let insertIdx = 0;
        if (overRowId) {
          const idx = list.indexOf(overRowId);
          if (idx >= 0) insertIdx = pos === 'after' ? idx + 1 : idx;
          else insertIdx = list.length;
        }
        list.splice(insertIdx, 0, sessionId);
        const keysById = new Map(partition.pinnedThreads.map((t) => [t.id, t.pinOrderKey]));
        const plan = planReorderKeys({ orderedIds: list, keysById, movedId: sessionId });
        const movedKey = plan.find((p) => p.id === sessionId)?.orderKey ?? null;
        const updates: Array<{ sessionId: string; patch: SessionTriagePatch }> = [
          {
            sessionId,
            patch: {
              pinnedAt: sessionById.get(sessionId)?.pinnedAt ?? now,
              pinOrderKey: movedKey,
              settledOverride: null,
              settledAt: null,
              snoozedAt: null,
              snoozedUntil: null,
            },
          },
          ...plan
            .filter((p) => p.id !== sessionId)
            .map((p) => ({ sessionId: p.id, patch: { pinOrderKey: p.orderKey } })),
        ];
        onUpdateSessionTriage(updates);
        return;
      }

      // Target: Active
      const list = partition.activeThreads.map((t) => t.id).filter((id) => id !== sessionId);
      let insertIdx = 0;
      if (overRowId) {
        const idx = list.indexOf(overRowId);
        if (idx >= 0) insertIdx = pos === 'after' ? idx + 1 : idx;
        else insertIdx = list.length;
      }
      list.splice(insertIdx, 0, sessionId);
      const keysById = new Map(
        partition.activeThreads.map((t) => [
          t.id,
          computeActiveSortKey(t, workingShelfEnabled, inboxObs.returnedAt(t)),
        ])
      );
      const plan = planReorderKeys({
        orderedIds: list,
        keysById,
        movedId: sessionId,
        topKey: activeOrderKeyAt(now),
      });
      const movedKey = plan.find((p) => p.id === sessionId)?.orderKey ?? null;
      const updates: Array<{ sessionId: string; patch: SessionTriagePatch }> = [
        {
          sessionId,
          patch: {
            pinnedAt: null,
            pinOrderKey: null,
            settledOverride: fromSection === 'settled' ? 'unsettled' : null,
            settledAt: null,
            unsettledAt: fromSection === 'settled' || fromSection === 'snoozed' ? now : undefined,
            snoozedAt: null,
            snoozedUntil: null,
            activeOrderKey: movedKey,
            activeOrderAt: now,
          },
        },
        ...plan
          .filter((p) => p.id !== sessionId)
          .map((p) => ({
            sessionId: p.id,
            patch: { activeOrderKey: p.orderKey, activeOrderAt: now },
          })),
      ];
      onUpdateSessionTriage(updates);
    },
    [
      dragState,
      settleIds,
      partition.pinnedThreads,
      partition.activeThreads,
      sessionById,
      workingShelfEnabled,
      inboxObs,
      onUpdateSessionTriage,
    ]
  );

  const handleDropRow = useCallback(
    (e: React.DragEvent, overId: string, overSection: ThreadListSection) => {
      e.preventDefault();
      if (overSection === 'working' || overSection === 'snoozed') {
        setDragState(null);
        return;
      }
      commitDrop(overSection, overId, dragState?.position ?? 'before');
    },
    [commitDrop, dragState]
  );

  const handleDragEndRow = useCallback(() => setDragState(null), []);

  // ---- Right-click Context Menu ----
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!contextMenu) return;
    const onDown = (e: MouseEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [contextMenu]);

  const handleRowContextMenu = useCallback(
    (e: React.MouseEvent, session: Session, section: ThreadListSection) => {
      e.preventDefault();
      const x = Math.min(e.clientX, window.innerWidth - 220);
      const y = Math.min(e.clientY, window.innerHeight - 300);
      setContextMenu({ x, y, session, section, showSnoozeSubmenu: false });
    },
    []
  );

  // ---- New thread button (matches t3code behavior) ----
  const handleNewThreadClick = (e: React.MouseEvent) => {
    if (activeScopedIds.length === 1) {
      onNewSession(activeScopedIds[0]!);
      return;
    }
    if (e.shiftKey) {
      const cur = activeSessionId ? sessionById.get(activeSessionId) : null;
      if (cur && cur.projectId !== '__no_folder__') {
        onNewSession(cur.projectId);
        return;
      }
    }
    if (projects.length === 1) {
      onNewSession(projects[0]!.id);
      return;
    }
    onOpenNewSessionScreen();
  };

  const renderRow = (s: Session, section: ThreadListSection, showTopSeparator = false) => {
    const variant: 'card' | 'slim' =
      section === 'pinned' || section === 'active' || section === 'working' ? 'card' : 'slim';
    const isDraggingThis = dragState?.sessionId === s.id;
    const dropInd =
      dragState && dragState.overRowId === s.id && dragState.sessionId !== s.id
        ? dragState.position
        : null;
    const kids = childrenByParent.get(s.id);
    const hasRunningDesc =
      (runningKidsByParent.get(s.id) ?? 0) > 0 || descendantRuns.runningAncestors.has(s.id);
    return (
      <React.Fragment key={s.id}>
        {showTopSeparator && (
          <li
            aria-hidden="true"
            role="presentation"
            className="list-none mx-2 h-px shrink-0 bg-white/[0.08]"
          />
        )}
        <ThreadRow
          session={s}
          projectName={projectNameOf(s.projectId)}
          variant={variant}
          section={section}
          nowMs={nowMs}
          isActive={s.id === activeRootSessionId}
          isSplit={Boolean(splitSessionId && s.id === splitSessionId)}
          hasPendingConfirm={Boolean(pendingConfirmSessionIds?.has(s.id))}
          pendingConfirmKind={pendingConfirmKindBySession?.[s.id] ?? null}
          unreadState={unreadBySession[s.id]}
          descendantAttn={descendantAttnByParent.get(s.id) ?? null}
          kidsCount={kids?.length ?? 0}
          runningKidsCount={hasRunningDesc ? Math.max(1, runningKidsByParent.get(s.id) ?? 0) : 0}
          runningSubagentCount={runningSubagentsByThread.get(s.id) ?? 0}
          heavyWaiting={heavyWaitingByRow.get(s.id) ?? null}
          runningDescendantStartedAt={descendantRuns.earliestRunningStartedAtByParent.get(s.id) ?? null}
          isRenaming={renamingId === s.id}
          canRename={canRename}
          canSplit={canSplit}
          sweepAction={actionSweep?.keys.has(s.id) ? actionSweep.action : null}
          dropVerb={isDraggingThis ? resolveDropVerb(dragState.fromSection, dragState.targetSection) : null}
          isDragging={isDraggingThis}
          dropIndicator={dropInd}
          onSelect={onSelectSession}
          onPreload={onPreloadSession}
          onOpenSplit={onOpenSplitSession}
          onSettle={(id) => settleIds([id])}
          onUnsettle={(id) => unsettleIds([id])}
          onSnooze={(id, until) => snoozeIds([id], until)}
          onUnsnooze={(id) => unsnoozeIds([id])}
          onUnpin={unpinId}
          onDismissWoke={dismissWokeId}
          onToggleCollapse={onToggleSessionCollapse}
          onStartRename={setRenamingId}
          onCommitRename={(id, title) => {
            setRenamingId(null);
            onRenameSession?.(id, title);
          }}
          onCancelRename={() => setRenamingId(null)}
          onContextMenu={handleRowContextMenu}
          onSweepStart={handleSweepStart}
          onDragStartRow={handleDragStartRow}
          onDragOverRow={handleDragOverRow}
          onDropRow={handleDropRow}
          onDragEndRow={handleDragEndRow}
        />
      </React.Fragment>
    );
  };

  const hasWorkingShelf = shelves.workingCount > 0;
  const hasSnoozedShelf = shelves.snoozedCount > 0;
  const hasSettledShelf = shelves.settledCount > 0 || dragState !== null;

  const isTopEmpty =
    partition.pinnedThreads.length === 0 &&
    partition.activeThreads.length === 0 &&
    !dragState;

  const dotLabel = dotDisplayName(dotsDotName);
  const dotCallActive = dotsCallStatus === 'active';
  const dotTitle = dotShortcutTitle({
    dotName: dotsDotName,
    embedFailed: dotsEmbedFailed,
    callActive: dotCallActive,
    open: dotsOpen,
    timerText: dotsTimerText,
  });

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* Header bar: Search + 4 action slots (Project picker, Home, New thread, ChatGPT Dot shortcut) */}
      <div className="px-2.5 pt-1 pb-2 border-b border-white/[0.06]">
        <div className="flex items-center gap-1">
          <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md bg-white/[0.04] border border-white/[0.07] px-2 text-slate-300 focus-within:border-white/20 focus-within:bg-white/[0.06]">
            <Search className="w-3.5 h-3.5 shrink-0 text-slate-500" />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (!isSearching) return;
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setQuery('');
                } else if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSearchHighlightIdx((i) => Math.min(searchResults.length - 1, i + 1));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSearchHighlightIdx((i) => Math.max(0, i - 1));
                } else if (e.key === 'Enter' && searchResults[searchHighlightIdx]) {
                  e.preventDefault();
                  onSelectSession(searchResults[searchHighlightIdx]!.id);
                  setQuery('');
                }
              }}
              placeholder="Search"
              aria-label="Search threads"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-slate-100 placeholder:text-slate-500 focus:outline-none"
            />
            {isSearching && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setQuery('');
                  searchInputRef.current?.focus();
                }}
                className="p-0.5 rounded text-slate-400 hover:text-white hover:bg-white/10"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <ProjectScopeMenu
              projects={projects}
              scopedProjectIds={activeScopedIds}
              onSetScopeIds={onSetScopedProjectIds}
              onToggleScopeId={(id) => {
                const has = activeScopedIds.includes(id);
                onSetScopedProjectIds(
                  has ? activeScopedIds.filter((x) => x !== id) : [...activeScopedIds, id]
                );
              }}
              onAddProject={onAddProject}
              onNewProject={onNewProject}
              onRenameProject={onRenameProject}
            />

            {onOpenHome && (
              <button
                type="button"
                onClick={onOpenHome}
                title="Home: roadmap dashboard (Ctrl+Shift+M)"
                aria-label="Home"
                className={`h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors ${
                  homeActive ? 'bg-white/[0.11] text-white' : 'text-slate-300 hover:bg-white/[0.08] hover:text-white'
                }`}
              >
                <House className="w-4 h-4" />
              </button>
            )}

            {onOpenPullRequests && (
              <button
                type="button"
                onClick={onOpenPullRequests}
                title="Pull Requests (Ctrl+Shift+G)"
                aria-label="Pull Requests"
                className={`h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors ${
                  pullRequestsActive ? 'bg-white/[0.11] text-white' : 'text-slate-300 hover:bg-white/[0.08] hover:text-white'
                }`}
              >
                <GitPullRequest className="w-4 h-4" />
              </button>
            )}

            <button
              type="button"
              onClick={handleNewThreadClick}
              title="New thread (Shift+click for current project)"
              aria-label="New thread"
              className="h-7 w-7 inline-flex items-center justify-center rounded-md text-slate-300 hover:bg-white/[0.08] hover:text-white transition-colors"
            >
              <SquarePen className="w-4 h-4" />
            </button>

            {onToggleRaiden && (
              <button
                type="button"
                onClick={onToggleRaiden}
                title={dotTitle}
                aria-label={dotLabel}
                aria-pressed={Boolean(dotsOpen)}
                className={`relative h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors ${
                  dotsOpen
                    ? 'bg-white/[0.12] text-white'
                    : dotCallActive
                      ? 'bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                      : 'text-slate-300 hover:bg-white/[0.08] hover:text-white'
                }`}
              >
                <DotIcon className="w-4 h-4" />
                {dotCallActive ? (
                  <span
                    className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-emerald-400"
                    title="Call active"
                  />
                ) : dotsMounted && !dotsOpen && !dotsEmbedFailed ? (
                  <span
                    style={{ backgroundColor: 'var(--accent)' }}
                    className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full opacity-85"
                    title={`${dotLabel} session active in background`}
                  />
                ) : null}
              </button>
            )}
          </div>
        </div>

        {/* Active project filter pill when scoped */}
        {activeScopedIds.length > 0 && (
          <div className="mt-1.5 flex items-center justify-between gap-1.5 px-1 text-[11px] text-slate-400">
            <span className="truncate">
              Showing{' '}
              <span className="text-slate-200 font-medium">
                {activeScopedIds.length === 1
                  ? projectNameOf(activeScopedIds[0]!)
                  : `${activeScopedIds.length} projects`}
              </span>
            </span>
            <button
              type="button"
              onClick={() => onSetScopedProjectIds([])}
              className="shrink-0 text-slate-400 hover:text-white underline decoration-white/20 underline-offset-2"
            >
              Show all
            </button>
          </div>
        )}
      </div>

      {/* Main scrollable list */}
      <div className="flex-1 overflow-y-auto composited-scroll px-1.5 pt-1.5 pb-2 flex flex-col">
        {isSearching ? (
          searchResults.length > 0 ? (
            <ul role="listbox" aria-label="Thread search results" className="flex flex-col gap-0.5">
              {searchResults.map((s, idx) => {
                const isSettled = s.settledOverride === 'settled';
                const highlighted = idx === searchHighlightIdx;
                const active = s.id === activeSessionId;
                const confirm = Boolean(pendingConfirmSessionIds?.has(s.id));
                const unread = unreadBySession[s.id];
                const searchTitleClass = confirm
                  ? 'session-title-confirm'
                  : isSessionActivelyWorking(s) || (runningKidsByParent.get(s.id) ?? 0) > 0
                    ? 'session-title-working'
                    : s.status === 'rate_limited'
                      ? 'text-amber-300 font-medium'
                      : unread === 'needs_input'
                        ? 'text-indigo-300 font-medium'
                        : unread === 'finished'
                          ? 'text-emerald-300 font-medium'
                          : s.status === 'error'
                            ? 'text-rose-300'
                            : '';
                return (
                  <React.Fragment key={s.id}>
                    {idx > 0 && (
                      <li
                        aria-hidden="true"
                        role="presentation"
                        className="list-none mx-2 h-px shrink-0 bg-white/[0.08]"
                      />
                    )}
                    <li className="list-none">
                      <button
                        type="button"
                        onMouseEnter={() => setSearchHighlightIdx((prev) => (prev === idx ? prev : idx))}
                        onClick={() => {
                          onSelectSession(s.id);
                          setQuery('');
                        }}
                        onContextMenu={(e) =>
                          handleRowContextMenu(e, s, isSettled ? 'settled' : 'active')
                        }
                        className={`group/row flex min-h-9 w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                          highlighted || active
                            ? 'bg-white/[0.10] text-white'
                            : confirm
                              ? 'bg-amber-500/10 text-amber-100 hover:bg-amber-500/15'
                              : 'text-slate-300/80 hover:bg-white/[0.05] hover:text-white'
                        }`}
                      >
                        <ProjectAvatar
                          projectId={s.projectId}
                          name={projectNameOf(s.projectId)}
                          dimmed={isSettled && !active && !highlighted && !isSessionActivelyWorking(s)}
                          className="w-4 h-4"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center leading-snug">
                            <span className={`max-w-full truncate ${searchTitleClass}`}>
                              {s.title}
                            </span>
                          </div>
                          <div className="truncate text-[11px] text-slate-500">
                            {projectNameOf(s.projectId)}
                            {isSettled ? ' · Settled' : ''}
                          </div>
                        </div>
                        <SubagentCountBadge count={runningSubagentsByThread.get(s.id) ?? 0} />
                        <ProviderIcon provider={s.provider} className="w-3.5 h-3.5 shrink-0 opacity-65" />
                      </button>
                    </li>
                  </React.Fragment>
                );
              })}
            </ul>
          ) : (
            <p className="px-2 py-8 text-center text-[12px] text-slate-500">No threads found</p>
          )
        ) : projects.length === 0 && partition.visibleThreads.length === 0 ? (
          <div className="mx-1 mt-4 p-3.5 rounded-lg border border-dashed border-white/15 bg-white/[0.02] text-center space-y-2">
            <Folder className="w-6 h-6 mx-auto text-slate-500" />
            <p className="text-[12.5px] text-slate-400 leading-relaxed">
              No projects yet. Add a project folder to start a thread.
            </p>
            <button
              type="button"
              onClick={onAddProject}
              style={{ backgroundColor: 'var(--accent)' }}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md text-[12.5px] font-medium text-primary-foreground hover:opacity-90 transition-opacity"
            >
              <Plus className="w-3.5 h-3.5" />
              Add project
            </button>
          </div>
        ) : (
          <ul
            ref={listRef}
            className={`relative flex flex-col gap-px flex-1 ${
              actionSweep !== null ? 'select-none' : ''
            }`}
          >
            {/* Pinned boundary (shown during drag, 1:1 with t3code) */}
            {dragState !== null && (
              <DragBoundaryLabel
                label="Pinned"
                isDropTarget={dragState.targetSection === 'pinned'}
                onDragOver={(e) => handleDragOverSection(e, 'pinned')}
                onDrop={(e) => {
                  e.preventDefault();
                  commitDrop('pinned', null, null);
                }}
              />
            )}

            {/* Pinned threads */}
            {partition.pinnedThreads.map((s, idx) => renderRow(s, 'pinned', idx > 0))}

            {/* Divider between Pinned and Active (shown during drag or distinct rule when both exist) */}
            {dragState !== null ? (
              <DragBoundaryLabel
                label="Active"
                isDropTarget={dragState.targetSection === 'active'}
                onDragOver={(e) => handleDragOverSection(e, 'active')}
                onDrop={(e) => {
                  e.preventDefault();
                  commitDrop('active', null, null);
                }}
              />
            ) : (
              partition.pinnedThreads.length > 0 &&
              partition.activeThreads.length > 0 && (
                <li
                  aria-hidden="true"
                  role="presentation"
                  className="list-none mx-1.5 my-1.5 h-px shrink-0 bg-white/[0.15]"
                />
              )
            )}

            {/* Active drop placeholder when dragging and Active is empty */}
            {dragState !== null && partition.activeThreads.length === 0 && (
              <SectionDropPlaceholder
                label="Active"
                isDropTarget={dragState.targetSection === 'active'}
                onDragOver={(e) => handleDragOverSection(e, 'active')}
                onDrop={(e) => {
                  e.preventDefault();
                  commitDrop('active', null, null);
                }}
              />
            )}

            {/* Active threads (the Inbox / Needs your attention top section!) */}
            {partition.activeThreads.map((s, idx) => renderRow(s, 'active', idx > 0))}

            {/* Empty / Inbox Zero state when no Pinned or Active threads */}
            {isTopEmpty && (
              <li className="list-none flex flex-col items-center gap-2 px-3 py-8 text-center text-[12px] text-slate-500">
                <span>
                  {activeScopedIds.length > 0
                    ? shelves.settledCount > 0 || shelves.workingCount > 0 || shelves.snoozedCount > 0
                      ? activeScopedIds.length > 1
                        ? 'No active threads in these projects'
                        : `No active threads in ${projectNameOf(activeScopedIds[0]!)}`
                      : 'No threads in this project yet'
                    : shelves.settledCount > 0 || shelves.workingCount > 0 || shelves.snoozedCount > 0
                      ? 'All caught up'
                      : 'No threads yet'}
                </span>
                {activeScopedIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => onSetScopedProjectIds([])}
                    className="inline-flex items-center gap-1 rounded-md border border-white/15 px-2.5 py-1 text-[11.5px] text-slate-300 hover:bg-white/[0.07] hover:text-white transition-colors"
                  >
                    Show all projects
                  </button>
                )}
              </li>
            )}

            {/* Working shelf (collapsed by default, mt-auto anchors bottom shelves cleanly) */}
            {hasWorkingShelf && (
              <>
                <CollapsibleShelfHeader
                  label="Working"
                  count={shelves.workingCount}
                  expanded={workingExpanded}
                  onToggle={toggleWorking}
                  working
                  className="mt-auto"
                />
                {shelves.visibleWorkingThreads.map((s, idx) => renderRow(s, 'working', idx > 0))}
              </>
            )}

            {/* Snoozed shelf (collapsed by default) */}
            {hasSnoozedShelf && (
              <>
                <CollapsibleShelfHeader
                  label="Snoozed"
                  count={shelves.snoozedCount}
                  expanded={snoozedExpanded}
                  onToggle={toggleSnoozed}
                  className={!hasWorkingShelf ? 'mt-auto' : ''}
                />
                {shelves.visibleSnoozedThreads.map((s, idx) => renderRow(s, 'snoozed', idx > 0))}
              </>
            )}

            {/* Settled shelf (collapsed by default, drop target during drag) */}
            {hasSettledShelf && (
              <>
                <CollapsibleShelfHeader
                  label="Settled"
                  count={shelves.settledCount}
                  expanded={settledExpanded}
                  onToggle={toggleSettled}
                  dragging={dragState !== null}
                  isDropTarget={dragState?.targetSection === 'settled'}
                  className={!hasWorkingShelf && !hasSnoozedShelf ? 'mt-auto' : ''}
                  onDragOver={(e) => handleDragOverSection(e, 'settled')}
                  onDrop={(e) => {
                    e.preventDefault();
                    commitDrop('settled', null, null);
                  }}
                />
                {dragState !== null && shelves.renderedSettledThreads.length === 0 && (
                  <SectionDropPlaceholder
                    label="Settle"
                    isDropTarget={dragState.targetSection === 'settled'}
                    onDragOver={(e) => handleDragOverSection(e, 'settled')}
                    onDrop={(e) => {
                      e.preventDefault();
                      commitDrop('settled', null, null);
                    }}
                  />
                )}
                {shelves.renderedSettledThreads.map((s, idx) => renderRow(s, 'settled', idx > 0))}
                {settledExpanded && shelves.hiddenSettledCount > 0 && (
                  <li className="list-none">
                    <button
                      type="button"
                      onClick={() => setSettledLimit((n) => n + THREAD_LIST_SETTLED_PAGE_COUNT)}
                      className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-[12px] text-slate-400 hover:bg-white/[0.05] hover:text-slate-100 transition-colors"
                    >
                      <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        Show {Math.min(shelves.hiddenSettledCount, THREAD_LIST_SETTLED_PAGE_COUNT)}{' '}
                        more
                      </span>
                    </button>
                  </li>
                )}
              </>
            )}
          </ul>
        )}
      </div>

      {/* 5-second Undo notice (1:1 with t3code SidebarThreadUndoNotice) */}
      {undoNotice && (
        <div className="px-2.5 py-1.5 border-t border-white/[0.06] bg-white/[0.02] flex items-center justify-between gap-2 text-[11.5px] text-slate-400">
          <span>
            {undoNotice.count === 1
              ? `${undoNotice.action},`
              : `${undoNotice.action} ${undoNotice.count},`}
          </span>
          <button
            type="button"
            onClick={performUndo}
            className="inline-flex items-center gap-1 font-medium text-brand-300 hover:text-brand-200 cursor-pointer"
          >
            <Undo2 className="w-3 h-3" />
            <span>Undo</span>
            <span className="text-[10px] text-slate-500 font-mono">(Ctrl+Z)</span>
          </button>
        </div>
      )}

      <GamingModeBar sessions={sessions} onSelectSession={onSelectSession} />

      {/* Right-click context menu */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          style={{
            left: contextMenu.x,
            top: contextMenu.y,
            backgroundColor: 'var(--sidebar-bg)',
          }}
          className="fixed z-50 w-52 rounded-lg border border-white/15 shadow-2xl py-1 text-[12.5px] text-slate-200"
        >
          {contextMenu.section === 'pinned' ? (
            <button
              type="button"
              onClick={() => {
                const id = contextMenu.session.id;
                setContextMenu(null);
                unpinId(id);
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
            >
              <PinOff className="w-3.5 h-3.5 text-slate-400" />
              <span>Unpin</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                const id = contextMenu.session.id;
                setContextMenu(null);
                pinId(id);
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
            >
              <Pin className="w-3.5 h-3.5 text-slate-400" />
              <span>Pin to top</span>
            </button>
          )}

          {contextMenu.section === 'settled' ? (
            <button
              type="button"
              onClick={() => {
                const id = contextMenu.session.id;
                setContextMenu(null);
                unsettleIds([id]);
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
            >
              <Undo2 className="w-3.5 h-3.5 text-slate-400" />
              <span>Un-settle</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                const id = contextMenu.session.id;
                setContextMenu(null);
                settleIds([id]);
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
            >
              <Check className="w-3.5 h-3.5 text-slate-400" />
              <span>Settle</span>
            </button>
          )}

          {contextMenu.section === 'snoozed' ? (
            <button
              type="button"
              onClick={() => {
                const id = contextMenu.session.id;
                setContextMenu(null);
                unsnoozeIds([id]);
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
            >
              <AlarmClockOff className="w-3.5 h-3.5 text-slate-400" />
              <span>Wake thread</span>
            </button>
          ) : (
            canSnooze(contextMenu.session, {
              hasPendingConfirm: pendingConfirmSessionIds?.has(contextMenu.session.id),
            }) && (
              <div>
                <button
                  type="button"
                  onClick={() =>
                    setContextMenu((cur) =>
                      cur ? { ...cur, showSnoozeSubmenu: !cur.showSnoozeSubmenu } : null
                    )
                  }
                  className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
                >
                  <span className="flex items-center gap-2">
                    <Clock className="w-3.5 h-3.5 text-slate-400" />
                    <span>Snooze</span>
                  </span>
                  <ChevronDown
                    className={`w-3 h-3 text-slate-500 transition-transform ${
                      contextMenu.showSnoozeSubmenu ? '' : '-rotate-90'
                    }`}
                  />
                </button>
                {contextMenu.showSnoozeSubmenu && (
                  <div className="bg-black/25 border-y border-white/[0.06] py-0.5">
                    {resolveSnoozePresets(new Date()).map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          const id = contextMenu.session.id;
                          setContextMenu(null);
                          snoozeIds([id], preset.snoozedUntil);
                        }}
                        className="w-full flex items-center justify-between pl-7 pr-2.5 py-1 text-[11.5px] text-slate-300 hover:bg-white/[0.08] hover:text-white"
                      >
                        <span>{preset.label}</span>
                        {preset.whenLabel && (
                          <span className="text-[10.5px] text-slate-500 tabular-nums">
                            {preset.whenLabel}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )
          )}

          {onMarkSessionUnread && contextMenu.session.status !== 'running' && (
            <button
              type="button"
              onClick={() => {
                const id = contextMenu.session.id;
                setContextMenu(null);
                onMarkSessionUnread(id);
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
            >
              <MailOpen className="w-3.5 h-3.5 text-slate-400" />
              <span>Mark unread</span>
            </button>
          )}

          <div className="my-1 border-t border-white/[0.08]" />

          {canSplit && onOpenSplitSession && (
            <button
              type="button"
              onClick={() => {
                const id = contextMenu.session.id;
                setContextMenu(null);
                onOpenSplitSession(id);
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
            >
              <Columns2 className="w-3.5 h-3.5 text-slate-400" />
              <span>Open in split view</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              const { projectId, id } = contextMenu.session;
              setContextMenu(null);
              onNewSession(projectId, id);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
          >
            <GitBranch className="w-3.5 h-3.5 text-slate-400" />
            <span>Spawn sub-session</span>
          </button>

          {canRename && (
            <button
              type="button"
              onClick={() => {
                const id = contextMenu.session.id;
                setContextMenu(null);
                setRenamingId(id);
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
            >
              <Pencil className="w-3.5 h-3.5 text-slate-400" />
              <span>Rename</span>
            </button>
          )}

          {onRenameProject && projectById.get(contextMenu.session.projectId) && (
            <button
              type="button"
              onClick={() => {
                const proj = projectById.get(contextMenu.session.projectId);
                setContextMenu(null);
                if (proj) onRenameProject(proj);
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
            >
              <Folder className="w-3.5 h-3.5 text-slate-400" />
              <span>Rename project…</span>
            </button>
          )}

          <div className="my-1 border-t border-white/[0.08]" />

          <button
            type="button"
            onClick={() => {
              const id = contextMenu.session.id;
              setContextMenu(null);
              onDeleteSession(id);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-rose-500/20 text-rose-300 text-left"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Delete</span>
          </button>
        </div>
      )}
    </div>
  );
};
