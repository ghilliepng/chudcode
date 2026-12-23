import type { Session } from './types';
import {
  earliestRunningBackgroundTaskStart,
  isSessionActivelyWorking,
  resolveRootThreadId,
  type UnreadBadgeState,
} from './threadList';

export type LineageAgentStatus = 'approval' | 'running' | 'rate_limited' | 'error' | 'done';

export interface LineageNode {
  readonly session: Session;
  readonly depth: number;
  readonly isReadOnly: boolean;
  readonly status: LineageAgentStatus;
  readonly isRunning: boolean;
  /** True when this node or any descendant is actively running or awaiting approval. */
  readonly hasActiveWork: boolean;
  /** Epoch ms when the current/last run started (best available timestamp). */
  readonly startedAt: number;
  /** Epoch ms when the run finished (undefined while running). */
  readonly endedAt?: number;
  /** Static duration in ms for completed runs (0 if unknown). */
  readonly completedDurationMs: number;
  readonly children: readonly LineageNode[];
}

export interface LineageTree {
  readonly rootSession: Session | null;
  /** True when the currently viewed main session is itself a descendant of `rootSession`. */
  readonly viewingDescendantInMain: boolean;
  /** Top-level branches under the root that have active work (running or awaiting approval). */
  readonly activeBranches: readonly LineageNode[];
  /** Top-level branches under the root whose entire subtree is completed/idle/error. */
  readonly previousBranches: readonly LineageNode[];
  /** Total count of currently running agents anywhere in the lineage tree. */
  readonly runningCount: number;
  /** Total count of agents awaiting approval anywhere in the lineage tree. */
  readonly approvalCount: number;
  /** Total count of completed/inactive agents inside `previousBranches` (including nested). */
  readonly previousCount: number;
  /** Total count of all descendant agents (active + previous, all nesting levels). */
  readonly totalCount: number;
}

/** Provider-native subagents (Claude Agent/Task, Gemini invoke_subagent) are read-only children. */
export function isProviderNativeSubagent(session: Pick<Session, 'originToolUseId'>): boolean {
  return Boolean(session.originToolUseId);
}

/** True when a session supports an interactive user composer and independent stop/send controls. */
export function isInteractiveAgentSession(session: Pick<Session, 'originToolUseId'>): boolean {
  return !session.originToolUseId;
}

export function resolveLineageAgentStatus(
  session: Session,
  ctx: { readonly hasPendingConfirm?: boolean } = {}
): LineageAgentStatus {
  if (ctx.hasPendingConfirm) return 'approval';
  if (isSessionActivelyWorking(session)) return 'running';
  if (session.status === 'rate_limited') return 'rate_limited';
  if (session.status === 'error') return 'error';
  return 'done';
}

export function resolveLineageTiming(session: Session): {
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly completedDurationMs: number;
} {
  const isRunning = isSessionActivelyWorking(session);
  const firstAssistant = session.messages?.find((m) => m.role === 'assistant');
  const lastMsg = session.messages?.length ? session.messages[session.messages.length - 1] : undefined;

  const startedAt = isRunning
    ? session.status === 'running'
      ? session.lastRunStartedAt || firstAssistant?.startedAt || firstAssistant?.timestamp || session.createdAt || 0
      : earliestRunningBackgroundTaskStart(session) ||
        session.lastRunStartedAt ||
        firstAssistant?.startedAt ||
        session.createdAt ||
        0
    : session.lastRunStartedAt || firstAssistant?.startedAt || firstAssistant?.timestamp || session.createdAt || 0;

  if (isRunning) {
    return { startedAt, completedDurationMs: 0 };
  }

  const endedAt =
    session.lastRunCompletedAt ||
    lastMsg?.completedAt ||
    session.lastMessageAt ||
    session.updatedAt ||
    startedAt;
  const completedDurationMs =
    startedAt > 0 && endedAt >= startedAt ? Math.max(0, endedAt - startedAt) : 0;

  return { startedAt, endedAt, completedDurationMs };
}

/**
 * T3 Code-style compact elapsed duration:
 * - `< 60s`: `14s`
 * - `< 60m`: `36m` (or `1m` etc.)
 * - `>= 60m`: `1h 10m`, `7h 03m`
 */
export function formatLineageDuration(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return '0s';
  const totalSec = Math.floor(elapsedMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMins = Math.floor(totalSec / 60);
  if (totalMins < 60) return `${totalMins}m`;
  const hours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  return `${hours}h ${String(remMins).padStart(2, '0')}m`;
}

export function collectDescendantSessions(
  sessions: readonly Session[],
  rootId: string | null
): Session[] {
  if (!rootId) return [];
  const childrenByParent = new Map<string, Session[]>();
  for (const s of sessions) {
    if (!s || s.archived || !s.parentId) continue;
    const list = childrenByParent.get(s.parentId);
    if (list) list.push(s);
    else childrenByParent.set(s.parentId, [s]);
  }
  const out: Session[] = [];
  const seen = new Set<string>([rootId]);
  const queue = [...(childrenByParent.get(rootId) || [])];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (seen.has(cur.id)) continue;
    seen.add(cur.id);
    out.push(cur);
    const kids = childrenByParent.get(cur.id);
    if (kids?.length) queue.push(...kids);
  }
  return out;
}

/**
 * Running subagents per root thread, for the sidebar's count badges. Each value equals
 * `buildLineageTree(...).runningCount` for that thread (same status rule, same archived-branch
 * cut-off), computed for every thread in one pass. Threads with none are absent.
 */
export function countRunningSubagentsByThread(
  sessions: readonly Session[],
  pendingConfirmSessionIds?: ReadonlySet<string>
): Map<string, number> {
  const byId = new Map<string, Session>();
  for (const s of sessions) {
    if (s) byId.set(s.id, s);
  }
  const counts = new Map<string, number>();
  for (const s of byId.values()) {
    if (!s.parentId) continue;
    const hasPendingConfirm = Boolean(pendingConfirmSessionIds?.has(s.id));
    if (resolveLineageAgentStatus(s, { hasPendingConfirm }) !== 'running') continue;

    let cur = s;
    let hidden = false;
    const visited = new Set<string>([s.id]);
    while (cur.parentId && !visited.has(cur.parentId)) {
      const parent = byId.get(cur.parentId);
      if (!parent) break;
      // An archived subagent hides its whole branch; an archived root does not.
      if (cur.archived) hidden = true;
      visited.add(parent.id);
      cur = parent;
    }
    if (hidden || cur.id === s.id) continue;
    counts.set(cur.id, (counts.get(cur.id) ?? 0) + 1);
  }
  return counts;
}

/**
 * Builds the Lineage tree for the root conversation of `selectedSessionId`.
 * Every non-archived descendant (both interactive sub-sessions and read-only provider-native
 * subagents) appears in its exact parent-child hierarchy, partitioned into `activeBranches`
 * (running / awaiting approval / containing active nested work) and `previousBranches`
 * (completed subtrees, collapsed by default in the UI).
 */
export function buildLineageTree(input: {
  readonly sessions: readonly Session[];
  readonly selectedSessionId: string | null;
  readonly pendingConfirmSessionIds?: ReadonlySet<string>;
  readonly unreadBySession?: Record<string, UnreadBadgeState>;
}): LineageTree {
  const empty: LineageTree = {
    rootSession: null,
    viewingDescendantInMain: false,
    activeBranches: [],
    previousBranches: [],
    runningCount: 0,
    approvalCount: 0,
    previousCount: 0,
    totalCount: 0,
  };
  if (!input.selectedSessionId) return empty;

  const byId = new Map<string, Session>();
  for (const s of input.sessions) {
    if (s) byId.set(s.id, s);
  }
  const selected = byId.get(input.selectedSessionId);
  if (!selected) return empty;

  const rootId = resolveRootThreadId(input.sessions, selected.id) ?? selected.id;
  const rootSession = byId.get(rootId) ?? selected;
  const viewingDescendantInMain = rootSession.id !== selected.id;

  const childrenByParent = new Map<string, Session[]>();
  for (const s of input.sessions) {
    if (!s || s.archived || !s.parentId) continue;
    const list = childrenByParent.get(s.parentId);
    if (list) list.push(s);
    else childrenByParent.set(s.parentId, [s]);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.id.localeCompare(b.id));
  }

  let runningCount = 0;
  let approvalCount = 0;
  let totalCount = 0;

  const visited = new Set<string>([rootSession.id]);

  const buildNode = (session: Session, depth: number): LineageNode => {
    visited.add(session.id);
    totalCount += 1;
    const hasPendingConfirm = Boolean(input.pendingConfirmSessionIds?.has(session.id));
    const status = resolveLineageAgentStatus(session, { hasPendingConfirm });
    const isRunning = status === 'running';
    if (isRunning) runningCount += 1;
    if (status === 'approval') approvalCount += 1;

    const timing = resolveLineageTiming(session);
    const rawKids = childrenByParent.get(session.id) || [];
    const children: LineageNode[] = [];
    for (const kid of rawKids) {
      if (visited.has(kid.id)) continue;
      children.push(buildNode(kid, depth + 1));
    }

    // Active children first, then chronological within each group
    children.sort((a, b) => {
      if (a.hasActiveWork !== b.hasActiveWork) return a.hasActiveWork ? -1 : 1;
      return (a.session.createdAt || 0) - (b.session.createdAt || 0) || a.session.id.localeCompare(b.session.id);
    });

    const hasActiveWork =
      isRunning || status === 'approval' || children.some((c) => c.hasActiveWork);

    return {
      session,
      depth,
      isReadOnly: isProviderNativeSubagent(session),
      status,
      isRunning,
      hasActiveWork,
      startedAt: timing.startedAt,
      endedAt: timing.endedAt,
      completedDurationMs: timing.completedDurationMs,
      children,
    };
  };

  const countSubtree = (node: LineageNode): number =>
    1 + node.children.reduce((sum, c) => sum + countSubtree(c), 0);

  const directChildren = childrenByParent.get(rootSession.id) || [];
  const activeBranches: LineageNode[] = [];
  const previousBranches: LineageNode[] = [];

  for (const child of directChildren) {
    if (visited.has(child.id)) continue;
    const node = buildNode(child, 0);
    if (node.hasActiveWork) activeBranches.push(node);
    else previousBranches.push(node);
  }

  // Most recently completed previous agents first
  previousBranches.sort((a, b) => {
    const ea = a.endedAt ?? a.session.updatedAt ?? a.session.createdAt ?? 0;
    const eb = b.endedAt ?? b.session.updatedAt ?? b.session.createdAt ?? 0;
    return eb - ea || a.session.id.localeCompare(b.session.id);
  });

  const previousCount = previousBranches.reduce((sum, n) => sum + countSubtree(n), 0);

  return {
    rootSession,
    viewingDescendantInMain,
    activeBranches,
    previousBranches,
    runningCount,
    approvalCount,
    previousCount,
    totalCount,
  };
}
