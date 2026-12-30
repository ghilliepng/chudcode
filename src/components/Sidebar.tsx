import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Columns2,
  FolderPlus,
  GitBranch,
  GitPullRequest,
  GripVertical,
  Plus,
  Search,
  Trash2,
  Folder,
  FolderInput,
  FolderTree,
  Inbox,
  House,
  Pencil,
} from 'lucide-react';
import type { DotsState, Project, ProjectGroup, ProviderId, ProviderStatus, Session, SessionTriagePatch } from '../../shared/types';
import { getProjectDisplayName } from '../../shared/projectName';
import { ProviderIcon } from './ProviderIcon';
import { formatResumeTime, isResumeScheduled } from '../../shared/autoResume';
import { sessionOrderKey } from '../../shared/sessionOrder';
import { isSessionActivelyWorking, resolveRootThreadId } from '../../shared/threadList';
import { countRunningSubagentsByThread } from '../../shared/lineage';
import { InlineTitleInput } from './InlineTitleInput';
import { SubagentCountBadge } from './SubagentCountBadge';
import { ThreadsSidebar } from './sidebar/ThreadsSidebar';

const SIDEBAR_WIDTH_STORAGE_KEY = 'chudcode.sidebarWidthPx.v2';
const SIDEBAR_DEFAULT_WIDTH = 292;
const SIDEBAR_MIN_WIDTH = 248;
const SIDEBAR_MAX_WIDTH = 440;

function getInitialSidebarWidth(): number {
  try {
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY));
    if (Number.isFinite(saved) && saved >= SIDEBAR_MIN_WIDTH && saved <= SIDEBAR_MAX_WIDTH) {
      return saved;
    }
  } catch {
    // ignore
  }
  return SIDEBAR_DEFAULT_WIDTH;
}

interface Props {
  projects: Project[];
  sessions: Session[];
  activeSessionId: string | null;
  splitSessionId?: string | null;
  unreadBySession?: Record<string, 'finished' | 'needs_input'>;
  pendingConfirmSessionIds?: Set<string>;
  pendingConfirmKindBySession?: Record<string, 'tool' | 'plan' | 'question'>;
  providerStatuses: ProviderStatus[];
  sidebarMode?: 'threads' | 'projects';
  workingShelfEnabled?: boolean;
  scopedProjectIds?: string[];
  onSetSidebarMode?: (mode: 'threads' | 'projects') => void;
  onSetScopedProjectIds?: (ids: string[]) => void;
  onUpdateSessionTriage?: (updates: Array<{ sessionId: string; patch: SessionTriagePatch }>) => void;
  onMarkSessionUnread?: (sessionId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onPreloadSession?: (sessionId: string) => void;
  onOpenSplitSession?: (sessionId: string) => void;
  onAddProject: () => void;
  onNewProject?: () => void;
  onRenameProject?: (project: Project) => void;
  onSetProjectWorkflowMode?: (projectId: string, mode: 'solo' | 'collaborative-pr') => void;
  onRemoveProject: (projectId: string) => void;
  onToggleProject: (projectId: string, collapsed: boolean) => void;
  onReorderProjects?: (orderedProjectIds: string[]) => void;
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
  onOpenSettings: (tab?: 'themes' | 'clis' | 'discord' | 'remote') => void;
  projectGroups?: ProjectGroup[];
  onUpdateProjectGroups?: (groups: ProjectGroup[]) => void;
}

const PROVIDER_LABELS: Record<ProviderId, string> = {
  claude: 'Claude',
  antigravity: 'Gemini',
  gemini: 'Gemini',
  ollama: 'Local Qwen',
  codex: 'GPT',
};

interface SessionRowActions {
  select: (id: string) => void;
  preload: (id: string) => void;
  openSplit: (id: string) => void;
  newSub: (projectId: string, parentId: string) => void;
  remove: (id: string) => void;
  toggleCollapse: (id: string, collapsed: boolean) => void;
  startRename: (id: string) => void;
  commitRename: (id: string, title: string) => void;
  cancelRename: () => void;
}

const EMPTY_KIDS: Session[] = [];

/** One session row (without its children). Memoised: only rows whose session or state changed re-render. */
const SessionRow = React.memo<{
  s: Session;
  depth: number;
  isActive: boolean;
  isSplit: boolean;
  needsConfirm: boolean;
  hasRunningDescendant?: boolean;
  runningSubagentCount: number;
  unreadState?: 'finished' | 'needs_input';
  kidsCount: number;
  collapsedChildAttn: 'confirm' | 'needs_input' | 'finished' | null;
  canSplit: boolean;
  canRename: boolean;
  isRenaming: boolean;
  actions: SessionRowActions;
}>(function SessionRow({ s, depth, isActive, isSplit, needsConfirm, hasRunningDescendant = false, runningSubagentCount, unreadState, kidsCount, collapsedChildAttn, canSplit, canRename, isRenaming, actions }) {
  const workingVisual = isSessionActivelyWorking(s) || hasRunningDescendant;
  // Align depth-0 sessions flush with project headers; indent nested sub-sessions cleanly like Claude Code
  const leftPad = depth === 0 ? '10px' : `${10 + depth * 18}px`;
  return (
      <div
        data-session-row={s.id}
        onPointerDown={(e) => {
          if (e.button === 0 && !isRenaming) actions.preload(s.id);
        }}
        onClick={(e) => {
          if (isRenaming) return;
          if (e.shiftKey && canSplit) {
            actions.openSplit(s.id);
          } else {
            actions.select(s.id);
          }
        }}
        style={{
          paddingLeft: leftPad,
          backgroundColor: isActive
            ? 'rgba(255,255,255,0.10)'
            : needsConfirm
              ? 'rgba(245,158,11,0.10)'
              : isSplit
                ? 'rgb(var(--brand-400) / 0.10)'
                : undefined,
        }}
        className={`sidebar-session-row group relative flex items-center gap-1.5 pr-2 py-[6.5px] rounded-lg cursor-pointer text-[13.5px] transition-colors ${
          isActive
            ? 'text-white'
            : needsConfirm
              ? 'text-amber-100 hover:bg-amber-500/15'
              : depth >= 2
                ? 'text-slate-400 hover:bg-white/[0.05] hover:text-slate-200 text-[13px]'
                : depth === 1
                  ? 'text-slate-300/95 hover:bg-white/[0.05] hover:text-white'
                  : 'text-slate-200/95 hover:bg-white/[0.05] hover:text-white'
        }`}
      >
        {isRenaming ? (
          <InlineTitleInput
            initial={s.title}
            onCommit={(title) => actions.commitRename(s.id, title)}
            onCancel={actions.cancelRename}
          />
        ) : (
        <span
          onDoubleClick={(e) => {
            if (!canRename) return;
            e.stopPropagation();
            actions.startRename(s.id);
          }}
          className="flex-1 min-w-0 truncate leading-snug"
          title={
            needsConfirm
              ? `${s.title} — Waiting for your approval / input`
              : workingVisual
                ? `${s.title} — Working…`
                : s.status === 'rate_limited'
                  ? `${s.title} — Rate limited`
                  : unreadState === 'needs_input'
                    ? `${s.title} — Needs your input`
                    : unreadState === 'finished'
                      ? `${s.title} — Finished`
                      : s.title
          }
        >
          <span
            className={
              needsConfirm
                ? 'session-title-confirm'
                : workingVisual
                  ? 'session-title-working'
                  : s.status === 'rate_limited' || unreadState === 'needs_input'
                    ? 'text-amber-300 font-medium'
                    : unreadState === 'finished'
                      ? 'text-emerald-300 font-medium'
                      : s.status === 'error'
                        ? 'text-rose-300'
                        : undefined
            }
          >
            {s.title}
          </span>
        </span>
        )}

        {isResumeScheduled(s.autoResume) && (
          <span className="shrink-0 text-amber-300" title={`Auto-resumes at ${formatResumeTime(s.autoResume.at)}`}>
            <Clock className="w-3.5 h-3.5" />
          </span>
        )}

        {!isRenaming && <SubagentCountBadge count={runningSubagentCount} />}

        {/* Compact provider icon indicator (hides on hover when row actions appear) */}
        <span className="shrink-0 group-hover:hidden opacity-75">
          <ProviderIcon
            provider={s.provider}
            className="w-3.5 h-3.5"
            title={`${PROVIDER_LABELS[s.provider]} · ${s.model}`}
          />
        </span>

        {/* Hover Actions */}
        <div className={`${isRenaming ? 'hidden' : 'hidden group-hover:flex'} items-center gap-0.5 shrink-0`}>
          {canRename && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                actions.startRename(s.id);
              }}
              className="p-1 rounded hover:bg-white/15 text-slate-300 hover:text-white"
              title="Rename (or double-click the name, or F2)"
            >
              <Pencil className="w-3 h-3" />
            </button>
          )}
          {canSplit && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                actions.openSplit(s.id);
              }}
              className="p-1 rounded hover:bg-white/15 text-slate-300 hover:text-brand-300"
              title="Open in side-by-side split view (or Shift+Click)"
            >
              <Columns2 className="w-3 h-3" />
            </button>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              actions.newSub(s.projectId, s.id);
            }}
            className="p-1 rounded hover:bg-white/15 text-slate-300 hover:text-white"
            title="Spawn nested sub-session"
          >
            <GitBranch className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              actions.remove(s.id);
            }}
            className="p-1 rounded hover:bg-rose-500/20 text-slate-400 hover:text-rose-300"
            title="Delete session"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        </div>

        {/* Right-aligned expand/collapse chevron (matches Claude Code Desktop!) */}
        {kidsCount > 0 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              actions.toggleCollapse(s.id, !s.collapsed);
            }}
            className="relative p-0.5 rounded hover:bg-white/10 text-slate-400 hover:text-white shrink-0"
            title={s.collapsed ? `Expand ${kidsCount} sub-sessions` : 'Collapse sub-sessions'}
          >
            {collapsedChildAttn && (
              <span
                className={`absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full ${
                  collapsedChildAttn === 'finished' ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
            )}
            {s.collapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
        )}
      </div>
  );
});

const SidebarInner: React.FC<Props> = ({
  projects,
  sessions,
  activeSessionId,
  splitSessionId,
  unreadBySession = {},
  pendingConfirmSessionIds,
  pendingConfirmKindBySession,
  providerStatuses,
  sidebarMode = 'threads',
  workingShelfEnabled = true,
  scopedProjectIds = [],
  onSetSidebarMode,
  onSetScopedProjectIds,
  onUpdateSessionTriage,
  onMarkSessionUnread,
  onSelectSession,
  onPreloadSession,
  onOpenSplitSession,
  onAddProject,
  onNewProject,
  onRenameProject,
  onSetProjectWorkflowMode,
  onRemoveProject,
  onToggleProject,
  onReorderProjects,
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
  onOpenSettings,
  projectGroups = [],
  onUpdateProjectGroups,
}) => {
  const [widthPx, setWidthPx] = useState<number>(getInitialSidebarWidth);
  const [resizing, setResizing] = useState(false);
  const [projectContextMenu, setProjectContextMenu] = useState<{ x: number; y: number; project: Project } | null>(null);
  const projectContextMenuRef = useRef<HTMLDivElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  const dragStartRef = useRef<{ startX: number; startW: number } | null>(null);
  const didUserResizeRef = useRef(false);

  useEffect(() => {
    if (!resizing) return;
    const onPointerMove = (e: PointerEvent) => {
      const st = dragStartRef.current;
      if (!st) return;
      const maxAllowed = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.floor(window.innerWidth * 0.38)));
      const next = Math.max(SIDEBAR_MIN_WIDTH, Math.min(maxAllowed, st.startW + (e.clientX - st.startX)));
      didUserResizeRef.current = true;
      setWidthPx(next);
    };
    const onPointerUp = () => {
      setResizing(false);
      dragStartRef.current = null;
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, [resizing]);

  useEffect(() => {
    if (!resizing && didUserResizeRef.current) {
      didUserResizeRef.current = false;
      try {
        localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(Math.round(widthPx)));
      } catch {
        // ignore
      }
    }
  }, [resizing, widthPx]);

  const [query, setQuery] = useState('');
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [groupNameDraft, setGroupNameDraft] = useState('');
  const [moveMenuProjectId, setMoveMenuProjectId] = useState<string | null>(null);
  const [dragOverGroupId, setDragOverGroupId] = useState<string | null>(null);
  const moveMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!projectContextMenu) return;
    const onDown = (e: MouseEvent) => {
      if (projectContextMenuRef.current && !projectContextMenuRef.current.contains(e.target as Node)) {
        setProjectContextMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setProjectContextMenu(null);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [projectContextMenu]);

  useEffect(() => {
    if (!moveMenuProjectId) return;
    const close = (e: MouseEvent) => {
      if (moveMenuRef.current && !moveMenuRef.current.contains(e.target as Node)) setMoveMenuProjectId(null);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [moveMenuProjectId]);

  const groupsEnabled = Boolean(onUpdateProjectGroups);
  const groupOfProject = useMemo(() => {
    const m = new Map<string, string>();
    for (const g of projectGroups) for (const id of g.projectIds) if (!m.has(id)) m.set(id, g.id);
    return m;
  }, [projectGroups]);

  const saveGroups = (next: ProjectGroup[]) => onUpdateProjectGroups?.(next);

  const createGroup = (withProjectId?: string) => {
    const id = `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const base = projectGroups.map((g) =>
      withProjectId ? { ...g, projectIds: g.projectIds.filter((x) => x !== withProjectId) } : g
    );
    saveGroups([...base, { id, name: 'New group', projectIds: withProjectId ? [withProjectId] : [] }]);
    setEditingGroupId(id);
    setGroupNameDraft('New group');
  };

  const commitGroupName = (groupId: string) => {
    const name = groupNameDraft.trim();
    setEditingGroupId(null);
    if (!name) return;
    saveGroups(projectGroups.map((g) => (g.id === groupId ? { ...g, name } : g)));
  };

  const moveProjectToGroup = (projectId: string, groupId: string | null) => {
    setMoveMenuProjectId(null);
    saveGroups(
      projectGroups.map((g) => {
        const without = g.projectIds.filter((x) => x !== projectId);
        return g.id === groupId ? { ...g, projectIds: [...without, projectId] } : { ...g, projectIds: without };
      })
    );
  };

  const deleteGroup = (groupId: string) => saveGroups(projectGroups.filter((g) => g.id !== groupId));
  const toggleGroup = (groupId: string) =>
    saveGroups(projectGroups.map((g) => (g.id === groupId ? { ...g, collapsed: !g.collapsed } : g)));
  const [draggingProjectId, setDraggingProjectId] = useState<string | null>(null);
  const [dragOverProject, setDragOverProject] = useState<{
    id: string;
    position: 'before' | 'after';
  } | null>(null);

  const commitProjectDrop = (sourceId: string, targetId: string, position: 'before' | 'after') => {
    if (!onReorderProjects || sourceId === targetId) return;
    const ids = projects.map((p) => p.id);
    const fromIdx = ids.indexOf(sourceId);
    if (fromIdx < 0) return;
    ids.splice(fromIdx, 1);
    const targetIdx = ids.indexOf(targetId);
    if (targetIdx < 0) return;
    const insertIdx = position === 'after' ? targetIdx + 1 : targetIdx;
    ids.splice(insertIdx, 0, sourceId);
    onReorderProjects(ids);
    // Dropping next to a project in another group moves it into that group.
    const targetGroup = groupOfProject.get(targetId) ?? null;
    const sourceGroup = groupOfProject.get(sourceId) ?? null;
    if (targetGroup !== sourceGroup) moveProjectToGroup(sourceId, targetGroup);
  };

  const childrenByParent = useMemo(() => {
    const map = new Map<string, Session[]>();
    for (const s of sessions) {
      // Subagents (originToolUseId) render inline in the parent chat; archived sessions are hidden
      if (s.originToolUseId || (s as { archived?: boolean }).archived) continue;
      if (s.parentId) {
        const list = map.get(s.parentId) || [];
        list.push(s);
        map.set(s.parentId, list);
      }
    }
    for (const list of map.values()) {
      // Stable launch order: sorting by updatedAt made sub-sessions jump around on every streamed token
      list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    }
    return map;
  }, [sessions]);

  const lowerQuery = query.trim().toLowerCase();

  // Search matches, filtered children and sorted root lists, computed once per sessions/query change
  // (not once per row per render).
  const { filteredKidsByParent, rootsByProject } = useMemo(() => {
    const matchCache = new Map<string, boolean>();
    const matches = (s: Session): boolean => {
      if (!lowerQuery) return true;
      const cached = matchCache.get(s.id);
      if (cached !== undefined) return cached;
      matchCache.set(s.id, false); // guards against parent cycles
      let ok = s.title.toLowerCase().includes(lowerQuery) || Boolean(s.subagentRole?.toLowerCase().includes(lowerQuery));
      if (!ok) ok = (childrenByParent.get(s.id) || []).some(matches);
      matchCache.set(s.id, ok);
      return ok;
    };
    const kidsMap = new Map<string, Session[]>();
    for (const [parentId, list] of childrenByParent) kidsMap.set(parentId, list.filter(matches));
    const roots = new Map<string, Session[]>();
    for (const s of sessions) {
      if (s.originToolUseId || (s as { archived?: boolean }).archived) continue;
      if (s.parentId || !matches(s)) continue;
      const list = roots.get(s.projectId);
      if (list) list.push(s);
      else roots.set(s.projectId, [s]);
    }
    for (const list of roots.values()) list.sort((a, b) => sessionOrderKey(b) - sessionOrderKey(a));
    return { filteredKidsByParent: kidsMap, rootsByProject: roots };
  }, [sessions, childrenByParent, lowerQuery]);

  // Row handlers stay identical across renders so memoised rows can skip
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const handlersRef = useRef({ onSelectSession, onPreloadSession, onOpenSplitSession, onNewSession, onDeleteSession, onRenameSession, onToggleSessionCollapse });
  handlersRef.current = { onSelectSession, onPreloadSession, onOpenSplitSession, onNewSession, onDeleteSession, onRenameSession, onToggleSessionCollapse };
  const rowActions = useMemo<SessionRowActions>(
    () => ({
      select: (id) => handlersRef.current.onSelectSession(id),
      preload: (id) => handlersRef.current.onPreloadSession?.(id),
      openSplit: (id) => handlersRef.current.onOpenSplitSession?.(id),
      newSub: (projectId, parentId) => handlersRef.current.onNewSession(projectId, parentId),
      remove: (id) => handlersRef.current.onDeleteSession(id),
      toggleCollapse: (id, collapsed) => handlersRef.current.onToggleSessionCollapse(id, collapsed),
      startRename: (id) => setRenamingSessionId(id),
      commitRename: (id, title) => {
        setRenamingSessionId(null);
        handlersRef.current.onRenameSession?.(id, title);
      },
      cancelRename: () => setRenamingSessionId(null),
    }),
    []
  );
  const canSplit = Boolean(onOpenSplitSession);
  const canRename = Boolean(onRenameSession);

  // F2 renames the open session (when focus isn't in a text box)
  useEffect(() => {
    if (!canRename || !activeSessionId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'F2' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      // Only when its row is on screen (not inside a collapsed project/parent or filtered out)
      const row = document.querySelector(`[data-session-row="${CSS.escape(activeSessionId)}"]`);
      if (!row) return;
      e.preventDefault();
      row.scrollIntoView({ block: 'nearest' });
      setRenamingSessionId(activeSessionId);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canRename, activeSessionId]);

  const getDescendantAttention = (
    parentId: string
  ): 'confirm' | 'needs_input' | 'finished' | null => {
    const stack = [...(childrenByParent.get(parentId) || [])];
    let best: 'confirm' | 'needs_input' | 'finished' | null = null;
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (pendingConfirmSessionIds?.has(cur.id)) return 'confirm';
      const u = unreadBySession[cur.id];
      if (u === 'needs_input') best = 'needs_input';
      else if (u === 'finished' && !best) best = 'finished';
      const nested = childrenByParent.get(cur.id);
      if (nested?.length) stack.push(...nested);
    }
    return best;
  };

  const activeRootSessionId = useMemo(
    () => resolveRootThreadId(sessions, activeSessionId),
    [sessions, activeSessionId]
  );

  const runningSubagentsByThread = useMemo(
    () => countRunningSubagentsByThread(sessions, pendingConfirmSessionIds),
    [sessions, pendingConfirmSessionIds]
  );

  const renderSessionRow = (s: Session, depth: number) => {
    const childAttn = getDescendantAttention(s.id);
    const hasRunningDesc = (() => {
      const stack = [...(childrenByParent.get(s.id) || [])];
      const visited = new Set<string>();
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (visited.has(cur.id)) continue;
        visited.add(cur.id);
        if (isSessionActivelyWorking(cur)) return true;
        const nested = childrenByParent.get(cur.id);
        if (nested?.length) stack.push(...nested);
      }
      return false;
    })();
    const effectiveNeedsConfirm = Boolean(pendingConfirmSessionIds?.has(s.id)) || childAttn === 'confirm';
    const effectiveUnread =
      unreadBySession[s.id] ??
      (childAttn === 'needs_input' ? 'needs_input' : childAttn === 'finished' ? 'finished' : undefined);

    return (
      <div key={s.id}>
        <SessionRow
          s={s}
          depth={depth}
          isActive={s.id === activeRootSessionId}
          isSplit={Boolean(splitSessionId && s.id === splitSessionId)}
          needsConfirm={effectiveNeedsConfirm}
          hasRunningDescendant={hasRunningDesc}
          runningSubagentCount={runningSubagentsByThread.get(s.id) ?? 0}
          unreadState={effectiveUnread}
          kidsCount={0}
          collapsedChildAttn={null}
          canSplit={canSplit}
          canRename={canRename}
          isRenaming={renamingSessionId === s.id}
          actions={rowActions}
        />
      </div>
    );
  };

  const renderProject = (project: Project) => {
  const rootSessions = rootsByProject.get(project.id) || EMPTY_KIDS;

  const isDragging = draggingProjectId === project.id;
  const dropPos = dragOverProject?.id === project.id ? dragOverProject.position : null;

  return (
    <div
      key={project.id}
      onDragOver={(e) => {
        if (!draggingProjectId || draggingProjectId === project.id) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const rect = e.currentTarget.getBoundingClientRect();
        const position = e.clientY - rect.top > rect.height / 2 ? 'after' : 'before';
        if (dragOverProject?.id !== project.id || dragOverProject.position !== position) {
          setDragOverProject({ id: project.id, position });
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          if (dragOverProject?.id === project.id) setDragOverProject(null);
        }
      }}
      onDrop={(e) => {
        if (!draggingProjectId) return;
        e.preventDefault();
        const pos = dragOverProject?.id === project.id ? dragOverProject.position : 'before';
        commitProjectDrop(draggingProjectId, project.id, pos);
        setDraggingProjectId(null);
        setDragOverProject(null);
      }}
      className={`space-y-0.5 rounded-lg transition-opacity ${
        isDragging ? 'opacity-40' : ''
      } ${
        dropPos === 'before'
          ? 'border-t-2 border-brand-400 pt-0.5'
          : dropPos === 'after'
            ? 'border-b-2 border-brand-400 pb-0.5'
            : ''
      }`}
    >
      <div
        draggable={Boolean(onReorderProjects)}
        onDragStart={(e) => {
          setDraggingProjectId(project.id);
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/x-chud-project-id', project.id);
        }}
        onDragEnd={() => {
          setDraggingProjectId(null);
          setDragOverProject(null);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const menuW = 176;
          const menuH = 112;
          setProjectContextMenu({
            x: Math.min(e.clientX, window.innerWidth - menuW - 8),
            y: Math.min(e.clientY, window.innerHeight - menuH - 8),
            project,
          });
        }}
        className="group relative flex items-center gap-1 pl-[10px] pr-1.5 py-1 rounded text-[12px] text-slate-400/90 hover:text-slate-200 cursor-grab active:cursor-grabbing"
      >
        <GripVertical className="w-2.5 h-2.5 absolute left-0 text-slate-600 opacity-0 group-hover:opacity-80 transition-opacity pointer-events-none" />
        <button
          type="button"
          onClick={() => onToggleProject(project.id, !project.collapsed)}
          className="flex items-center gap-1 truncate flex-1 text-left"
          title={`${getProjectDisplayName(project)} (drag to reorder)`}
        >
          <span className="font-medium truncate">{getProjectDisplayName(project)}</span>
          {project.collapsed ? (
            <ChevronRight className="w-3.5 h-3.5 shrink-0 text-slate-500" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5 shrink-0 text-slate-500" />
          )}
        </button>
        <button
          type="button"
          onClick={() => onNewSession(project.id)}
          className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-white/10 text-slate-300"
          title="New session in this project"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
        {onRenameProject && (
          <button
            type="button"
            onClick={() => onRenameProject(project)}
            className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-white/10 text-slate-300"
            title="Rename project (display only)"
          >
            <Pencil className="w-3 h-3" />
          </button>
        )}
        {groupsEnabled && (
          <button
            type="button"
            onClick={() => setMoveMenuProjectId((cur) => (cur === project.id ? null : project.id))}
            className={`${moveMenuProjectId === project.id ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'} p-0.5 rounded hover:bg-white/10 text-slate-300`}
            title="Move to group"
          >
            <FolderInput className="w-3.5 h-3.5" />
          </button>
        )}
        {moveMenuProjectId === project.id && (
          <div
            ref={moveMenuRef}
            className="absolute right-1 top-full mt-1 z-40 w-52 rounded-lg border border-white/15 shadow-2xl py-1 text-[12.5px] normal-case"
            style={{ backgroundColor: 'var(--sidebar-bg)' }}
          >
            <div className="px-2.5 py-1 text-[11px] uppercase tracking-wider text-slate-500">Move to group</div>
            {projectGroups.map((g) => {
              const here = groupOfProject.get(project.id) === g.id;
              return (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => moveProjectToGroup(project.id, g.id)}
                  className={`w-full text-left px-2.5 py-1.5 flex items-center gap-2 hover:bg-white/[0.07] ${here ? 'text-white' : 'text-slate-300'}`}
                >
                  <Folder className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                  <span className="truncate flex-1">{g.name}</span>
                  {here && <span className="text-[11px] text-slate-500">current</span>}
                </button>
              );
            })}
            {groupOfProject.has(project.id) && (
              <button
                type="button"
                onClick={() => moveProjectToGroup(project.id, null)}
                className="w-full text-left px-2.5 py-1.5 text-slate-300 hover:bg-white/[0.07]"
              >
                Remove from group
              </button>
            )}
            <div className="my-1 border-t border-white/[0.08]" />
            <button
              type="button"
              onClick={() => {
                setMoveMenuProjectId(null);
                createGroup(project.id);
              }}
              className="w-full text-left px-2.5 py-1.5 flex items-center gap-2 text-slate-300 hover:bg-white/[0.07]"
            >
              <FolderTree className="w-3.5 h-3.5 shrink-0" />
              <span>New group…</span>
            </button>
          </div>
        )}
          <button
            type="button"
            onClick={() => onRemoveProject(project.id)}
            className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-rose-500/20 text-slate-400 hover:text-rose-300"
            title="Remove project from sidebar (keeps files on disk)"
          >
          <Trash2 className="w-3 h-3" />
        </button>
      </div>

      {!project.collapsed && (
        <div className="space-y-0.5">
          {rootSessions.length === 0 ? (
            <button
              type="button"
              onClick={() => onNewSession(project.id)}
              className="w-full text-left pl-[10px] pr-2 py-1 text-[12.5px] text-slate-500 hover:text-slate-300 italic"
            >
              + Start first session...
            </button>
          ) : (
            rootSessions.map((s) => renderSessionRow(s, 0))
          )}
        </div>
      )}
    </div>
  );
  };

  // Project-less chats. They live inside the user's "Other" group when there is one,
  // otherwise they sit at the top of the list on their own.
  const noFolderRoots = rootsByProject.get('__no_folder__') || EMPTY_KIDS;
  const otherGroupId =
    projects.length > 0
      ? projectGroups.find((g) => g.name.trim().toLowerCase() === 'other')?.id ?? null
      : null;
  const renderGeneralBlock = () => (
    <div className="space-y-0.5">
      <div className="px-2.5 py-1 text-[12px] font-medium text-slate-400/90">
        General · No folder
      </div>
      <div className="space-y-0.5">
        {noFolderRoots.map((s) => renderSessionRow(s, 0))}
      </div>
    </div>
  );

  return (
    <aside
      ref={asideRef}
      style={{
        width: `${widthPx}px`,
        maxWidth: 'min(440px, 38vw)',
        minWidth: `${SIDEBAR_MIN_WIDTH}px`,
      }}
      className="relative shrink-0 my-4 ml-4 select-none"
    >
      {/* The gap above the card still drags the window */}
      <div className="absolute -top-4 -left-4 right-0 h-4 titlebar-drag" />
      {/* Card surface, shared with the status card. Kept a sibling of the content: its backdrop-filter would
          otherwise become the containing block of the sidebar's position:fixed menus and clip them. */}
      <div aria-hidden className="floating-theme-card absolute inset-0 rounded-[16px] border pointer-events-none" />
      <div className="relative h-full flex flex-col overflow-hidden rounded-[16px]">
      {/* Integrated Chud Code branding at top of sidebar (draggable window region) */}
      <div className="h-10 shrink-0 flex items-center gap-2.5 px-3.5 titlebar-drag select-none">
        <img src="./logo.png" alt="Chud Code" className="w-[22px] h-[22px] object-contain shrink-0" />
        <span className="min-w-0 flex-1 pr-1 text-[14.5px] font-semibold tracking-tight text-slate-100 truncate">
          Chud Code
        </span>
      </div>

      {sidebarMode !== 'projects' && onUpdateSessionTriage ? (
        <ThreadsSidebar
          projects={projects}
          sessions={sessions}
          activeSessionId={activeSessionId}
          splitSessionId={splitSessionId}
          unreadBySession={unreadBySession}
          pendingConfirmSessionIds={pendingConfirmSessionIds}
          pendingConfirmKindBySession={pendingConfirmKindBySession}
          workingShelfEnabled={workingShelfEnabled}
          scopedProjectIds={scopedProjectIds}
          onSetScopedProjectIds={(ids) => onSetScopedProjectIds?.(ids)}
          onSelectSession={onSelectSession}
          onPreloadSession={onPreloadSession}
          onOpenSplitSession={onOpenSplitSession}
          onOpenNewSessionScreen={onOpenNewSessionScreen}
          onOpenHome={onOpenHome}
          homeActive={homeActive}
          onOpenPullRequests={onOpenPullRequests}
          pullRequestsActive={pullRequestsActive}
          onToggleRaiden={onToggleRaiden}
          dotsOpen={dotsOpen}
          dotsCallStatus={dotsCallStatus}
          dotsMounted={dotsMounted}
          dotsEmbedFailed={dotsEmbedFailed}
          dotsDotName={dotsDotName}
          dotsTimerText={dotsTimerText}
          onNewSession={onNewSession}
          onDeleteSession={onDeleteSession}
          onRenameSession={onRenameSession}
          onToggleSessionCollapse={onToggleSessionCollapse}
          onUpdateSessionTriage={onUpdateSessionTriage}
          onMarkSessionUnread={onMarkSessionUnread}
          onAddProject={onAddProject}
          onNewProject={onNewProject}
          onRenameProject={onRenameProject}
        />
      ) : (
        <>
      {/* Top Action Nav */}
      <div className="px-2.5 pt-2.5 pb-2 space-y-1">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onOpenNewSessionScreen}
            className={`flex-1 flex items-center gap-2 px-2.5 py-1.5 rounded-md text-[14px] transition-colors ${
              activeSessionId === null && !homeActive && !pullRequestsActive
                ? 'bg-white/[0.11] text-white font-medium'
                : 'text-slate-200 hover:bg-white/[0.07]'
            }`}
          >
            <Plus className="w-4 h-4 text-slate-300" />
            <span>New</span>
          </button>
          {onOpenHome && (
            <button
              type="button"
              onClick={onOpenHome}
              title="Home: roadmap dashboard (Ctrl+Shift+M)"
              aria-label="Home"
              className={`p-1.5 rounded-md transition-colors ${
                homeActive ? 'bg-white/[0.11] text-white' : 'text-slate-400 hover:bg-white/[0.07] hover:text-white'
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
              className={`p-1.5 rounded-md transition-colors ${
                pullRequestsActive ? 'bg-white/[0.11] text-white' : 'text-slate-400 hover:bg-white/[0.07] hover:text-white'
              }`}
            >
              <GitPullRequest className="w-4 h-4" />
            </button>
          )}
          {onSetSidebarMode && (
            <button
              type="button"
              onClick={() => onSetSidebarMode('threads')}
              title="Switch to Threads inbox view"
              aria-label="Switch to Threads inbox view"
              className="p-1.5 rounded-md text-slate-400 hover:bg-white/[0.07] hover:text-white transition-colors"
            >
              <Inbox className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search"
            className="w-full bg-white/[0.04] border border-white/[0.07] rounded-md pl-8 pr-2.5 py-1.5 text-[13.5px] text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-white/20"
          />
        </div>
      </div>

      <div className="px-[18px] py-1.5 flex items-center justify-between text-[11px] uppercase tracking-wider text-slate-500 border-t border-white/[0.06]">
        <span>Projects</span>
        <div className="flex items-center gap-0.5">
        {groupsEnabled && (
          <button
            type="button"
            onClick={() => createGroup()}
            className="flex items-center gap-1 text-slate-400 hover:text-white normal-case tracking-normal text-[12px] px-1.5 py-0.5 rounded hover:bg-white/[0.07]"
            title="New group to organise projects (e.g. Game dev, Software)"
          >
            <FolderTree className="w-3.5 h-3.5" />
            <span>Group</span>
          </button>
        )}
        {onNewProject && (
          <button
            type="button"
            onClick={onNewProject}
            className="flex items-center gap-1 text-slate-400 hover:text-white normal-case tracking-normal text-[12px] px-1.5 py-0.5 rounded hover:bg-white/[0.07]"
            title="Create a new project folder"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New</span>
          </button>
        )}
        <button
          type="button"
          onClick={onAddProject}
          className="flex items-center gap-1 text-slate-400 hover:text-white normal-case tracking-normal text-[12px] px-1.5 py-0.5 rounded hover:bg-white/[0.07]"
          title="Add project folder"
        >
          <FolderPlus className="w-3.5 h-3.5" />
          <span>Add</span>
        </button>
        </div>
      </div>

      {/* Scrollable General (No folder) + Project -> Parent Session -> Sub-sessions Tree */}
      <div className="flex-1 overflow-y-auto composited-scroll px-2 pt-1 pb-3 space-y-3.5">
        {noFolderRoots.length > 0 && !otherGroupId && renderGeneralBlock()}

        {projects.length === 0 ? (
          <div className="mx-1 mt-4 p-3.5 rounded-lg border border-dashed border-white/15 bg-white/[0.02] text-center space-y-2">
            <Folder className="w-6 h-6 mx-auto text-slate-500" />
            <p className="text-[13px] text-slate-400 leading-relaxed">
              Add your project folder or import existing Claude Code chats from <span className="text-slate-200 font-medium">Settings</span>.
            </p>
            <button
              type="button"
              onClick={onAddProject}
              style={{ backgroundColor: 'var(--accent)' }}
              className="px-3 py-1.5 rounded-md text-[13px] font-medium text-primary-foreground hover:opacity-90 transition-opacity"
            >
              Add Project Folder
            </button>
          </div>
        ) : (
          <>
            {projectGroups.map((group) => {
              const members = projects.filter((p) => group.projectIds.includes(p.id));
              const isEditing = editingGroupId === group.id;
              const isDropTarget = dragOverGroupId === group.id;
              return (
                <div key={group.id} className="space-y-1">
                  <div
                    onDragOver={(e) => {
                      if (!draggingProjectId) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dragOverGroupId !== group.id) setDragOverGroupId(group.id);
                    }}
                    onDragLeave={() => dragOverGroupId === group.id && setDragOverGroupId(null)}
                    onDrop={(e) => {
                      if (!draggingProjectId) return;
                      e.preventDefault();
                      moveProjectToGroup(draggingProjectId, group.id);
                      setDraggingProjectId(null);
                      setDragOverProject(null);
                      setDragOverGroupId(null);
                    }}
                    className={`group flex items-center gap-1.5 px-1.5 py-1 rounded-md text-[12.5px] ${
                      isDropTarget ? 'bg-brand-500/15 ring-1 ring-brand-400/60' : 'hover:bg-white/[0.04]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => toggleGroup(group.id)}
                      className="flex items-center gap-1.5 min-w-0 flex-1 text-left text-slate-200"
                      title={group.collapsed ? 'Expand group' : 'Collapse group'}
                    >
                      {group.collapsed ? (
                        <ChevronRight className="w-3.5 h-3.5 shrink-0 text-slate-500" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5 shrink-0 text-slate-500" />
                      )}
                      <Folder className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                      {isEditing ? null : <span className="font-semibold truncate">{group.name}</span>}
                    </button>
                    {isEditing && (
                      <input
                        autoFocus
                        value={groupNameDraft}
                        onChange={(e) => setGroupNameDraft(e.target.value)}
                        onFocus={(e) => e.currentTarget.select()}
                        onBlur={() => commitGroupName(group.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitGroupName(group.id);
                          if (e.key === 'Escape') setEditingGroupId(null);
                        }}
                        maxLength={60}
                        className="flex-1 min-w-0 bg-white/[0.06] border border-white/20 rounded px-1.5 py-0.5 text-[12.5px] text-slate-100 focus:outline-none"
                      />
                    )}
                    {!isEditing && <span className="text-[11px] text-slate-500 shrink-0">{members.length}</span>}
                    {!isEditing && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingGroupId(group.id);
                            setGroupNameDraft(group.name);
                          }}
                          className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-white/10 text-slate-400 hover:text-slate-200"
                          title="Rename group"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => deleteGroup(group.id)}
                          className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-rose-500/20 text-slate-400 hover:text-rose-300"
                          title="Delete group (its projects stay, ungrouped)"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </>
                    )}
                  </div>
                  {!group.collapsed && (
                    <div className="ml-2 pl-1.5 border-l border-white/[0.08] space-y-3">
                      {group.id === otherGroupId && noFolderRoots.length > 0 && renderGeneralBlock()}
                      {members.length === 0 ? (
                        group.id === otherGroupId && noFolderRoots.length > 0 ? null : (
                          <div className="px-2 py-1 text-[12px] text-slate-500 italic">
                            Drag a project here, or use its move button.
                          </div>
                        )
                      ) : (
                        members.map((p) => renderProject(p))
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {(() => {
              const ungrouped = projects.filter((p) => !groupOfProject.has(p.id));
              if (ungrouped.length === 0) return null;
              return (
                <div className="space-y-3.5">
                  {projectGroups.length > 0 && (
                    <div
                      onDragOver={(e) => {
                        if (!draggingProjectId || !groupOfProject.has(draggingProjectId)) return;
                        e.preventDefault();
                        if (dragOverGroupId !== '__none__') setDragOverGroupId('__none__');
                      }}
                      onDragLeave={() => dragOverGroupId === '__none__' && setDragOverGroupId(null)}
                      onDrop={(e) => {
                        if (!draggingProjectId) return;
                        e.preventDefault();
                        moveProjectToGroup(draggingProjectId, null);
                        setDraggingProjectId(null);
                        setDragOverGroupId(null);
                      }}
                      className={`px-1.5 pt-1 text-[11px] uppercase tracking-wider text-slate-500 rounded ${
                        dragOverGroupId === '__none__' ? 'bg-brand-500/15 ring-1 ring-brand-400/60' : ''
                      }`}
                    >
                      Other projects
                    </div>
                  )}
                  {ungrouped.map((p) => renderProject(p))}
                </div>
              );
            })()}
          </>
        )}
      </div>
        </>
      )}
      </div>

      {/* Right-Edge Drag Resize Handle (stops short of the rounded corners) */}
      <div
        onPointerDown={(e) => {
          e.preventDefault();
          const renderedW = asideRef.current?.getBoundingClientRect().width || widthPx;
          dragStartRef.current = { startX: e.clientX, startW: renderedW };
          setResizing(true);
        }}
        onDoubleClick={() => {
          didUserResizeRef.current = false;
          setWidthPx(SIDEBAR_DEFAULT_WIDTH);
          try {
            localStorage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
          } catch {
            // ignore
          }
        }}
        title="Drag edge to resize sidebar (double-click to reset)"
        className={`absolute right-0 inset-y-4 w-[5px] -mr-[2px] z-30 cursor-col-resize transition-colors ${
          resizing ? 'bg-white/25' : 'hover:bg-white/15 bg-transparent'
        }`}
      />

      {projectContextMenu && (
        <div
          ref={projectContextMenuRef}
          style={{
            left: projectContextMenu.x,
            top: projectContextMenu.y,
            backgroundColor: 'var(--sidebar-bg)',
          }}
          className="fixed z-50 w-44 rounded-lg border border-white/15 shadow-2xl py-1 text-[12.5px] text-slate-200"
        >
          {onRenameProject && (
            <button
              type="button"
              onClick={() => {
                const target = projectContextMenu.project;
                setProjectContextMenu(null);
                onRenameProject(target);
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
            >
              <Pencil className="w-3.5 h-3.5 text-slate-400" />
              <span>Rename project</span>
            </button>
          )}
          {onSetProjectWorkflowMode && (
            <button
              type="button"
              onClick={() => {
                const target = projectContextMenu.project;
                const next = target.gitWorkflowMode === 'collaborative-pr' ? 'solo' : 'collaborative-pr';
                setProjectContextMenu(null);
                onSetProjectWorkflowMode(target.id, next);
              }}
              className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
              title="Collaborative PR mode uses GitHub Pull Requests instead of direct local merges"
            >
              <span className="flex items-center gap-2 min-w-0">
                <GitPullRequest className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <span className="truncate">Collaborative PR</span>
              </span>
              <span
                className={`text-[10px] font-semibold px-1.5 py-0.5 rounded shrink-0 ${
                  projectContextMenu.project.gitWorkflowMode === 'collaborative-pr'
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'bg-white/[0.06] text-slate-400'
                }`}
              >
                {projectContextMenu.project.gitWorkflowMode === 'collaborative-pr' ? 'ON' : 'OFF'}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              const id = projectContextMenu.project.id;
              setProjectContextMenu(null);
              onNewSession(id);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.08] text-left"
          >
            <Plus className="w-3.5 h-3.5 text-slate-400" />
            <span>New session</span>
          </button>
          <div className="my-1 border-t border-white/[0.08]" />
          <button
            type="button"
            onClick={() => {
              const id = projectContextMenu.project.id;
              setProjectContextMenu(null);
              onRemoveProject(id);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 hover:bg-rose-500/20 text-rose-300 text-left"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Remove project</span>
          </button>
        </div>
      )}
    </aside>
  );
};

/**
 * Memoised: App passes a session list that only changes when something the sidebar shows changes
 * (useSidebarSessions) and stable handlers, so streamed frames in the open chat don't re-render it.
 */
export const Sidebar = React.memo(SidebarInner);
