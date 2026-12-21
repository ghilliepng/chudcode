import { openDecisions, phaseOf } from "../../../shared/roadmap";

import {
  autoStartIssue,
  categoryAccentColor,
  inferTaskCategory,
  isModelAbovePaceTarget,
  scheduled,
  sortRoadmapTasks,
  type RoadmapMilestone,
  type RoadmapModelKey,
  type RoadmapTask,
  type TaskSortDirection,
  type TaskSortKey,
} from "./roadmapDashboard.logic";

export type DependencyEdgeState = "active" | "satisfied" | "blocked";
export type ConflictReason = "explicit" | "lock" | "path";
export type MapLaneAxis = "category" | "milestone";

export interface TaskDependencyEdge {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly state: DependencyEdgeState;
}

export interface TaskConflictEdge {
  readonly id: string;
  readonly aId: string;
  readonly bId: string;
  readonly reason: ConflictReason;
  readonly sharedLabels: readonly string[];
}

export interface ExternalDependencyRef {
  readonly id: string;
  readonly satisfied: boolean;
  readonly title?: string | undefined;
  readonly missing?: boolean | undefined;
}

export interface MapTaskItem {
  readonly task: RoadmapTask;
  readonly milestone: RoadmapMilestone;
  readonly category: string;
  readonly wave: number;
  readonly externalDeps: readonly ExternalDependencyRef[];
  readonly visibleDepIds: readonly string[];
  readonly downstreamIds: readonly string[];
  readonly conflictIds: readonly string[];
}

export interface DependencyMapLane {
  readonly id: string;
  readonly label: string;
  readonly categoryId?: string | undefined;
  readonly subtitle?: string | undefined;
  readonly targetDate?: string | undefined;
  readonly accent: string;
  readonly items: readonly MapTaskItem[];
  readonly hasMultiWave: boolean;
  readonly doneCount: number;
  readonly totalCount: number;
  readonly runningCount: number;
  readonly queuedCount: number;
  readonly decisionCount: number;
  readonly queueableTasks: readonly RoadmapTask[];
}

export interface ProjectDependencyGraph {
  readonly items: readonly MapTaskItem[];
  readonly itemById: ReadonlyMap<string, MapTaskItem>;
  readonly dependencyEdges: readonly TaskDependencyEdge[];
  readonly conflictEdges: readonly TaskConflictEdge[];
  readonly maxWave: number;
  readonly lanes: readonly DependencyMapLane[];
}

export interface TaskNeighborhood {
  readonly focusId: string;
  readonly upstreamIds: ReadonlySet<string>;
  readonly downstreamIds: ReadonlySet<string>;
  readonly conflictIds: ReadonlySet<string>;
  readonly highlightedDepEdgeIds: ReadonlySet<string>;
  readonly highlightedConflictEdgeIds: ReadonlySet<string>;
}

function normalizeOwnedPath(raw: string): string {
  return raw
    .replaceAll("\\", "/")
    .toLowerCase()
    .replace(/^\.\//, "")
    .split(/[*?[]/)[0]!
    .replace(/\/+$/, "")
    .trim();
}

function overlappingOwnedPaths(a: RoadmapTask, b: RoadmapTask): readonly string[] {
  if (a.ownedPaths.length === 0 || b.ownedPaths.length === 0) return [];
  const overlaps: string[] = [];
  for (const left of a.ownedPaths) {
    const x = normalizeOwnedPath(left);
    if (!x || x === ".") continue;
    for (const right of b.ownedPaths) {
      const y = normalizeOwnedPath(right);
      if (!y || y === ".") continue;
      if (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)) {
        overlaps.push(x.length <= y.length ? left : right);
      }
    }
  }
  return [...new Set(overlaps)];
}

export function detectTaskConflict(
  a: RoadmapTask,
  b: RoadmapTask,
): { readonly reason: ConflictReason; readonly sharedLabels: readonly string[] } | null {
  if (a.id === b.id) return null;
  if (a.conflicts?.includes(b.id) || b.conflicts?.includes(a.id)) {
    return { reason: "explicit", sharedLabels: [] };
  }
  const sharedLocks = (a.locks ?? []).filter((lock) => b.locks?.includes(lock));
  if (sharedLocks.length > 0) {
    return { reason: "lock", sharedLabels: sharedLocks };
  }
  const sharedPaths = overlappingOwnedPaths(a, b);
  if (sharedPaths.length > 0) {
    return { reason: "path", sharedLabels: sharedPaths };
  }
  return null;
}

/**
 * Assigns each visible task a cycle-safe topological wave index (0 = no visible prerequisites).
 */
export function computeDependencyWaves(
  visibleIds: readonly string[],
  dependencyEdges: readonly Pick<TaskDependencyEdge, "fromId" | "toId">[],
): ReadonlyMap<string, number> {
  const idSet = new Set(visibleIds);
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const id of visibleIds) {
    inDegree.set(id, 0);
    outgoing.set(id, []);
  }
  for (const edge of dependencyEdges) {
    if (!idSet.has(edge.fromId) || !idSet.has(edge.toId) || edge.fromId === edge.toId) continue;
    outgoing.get(edge.fromId)!.push(edge.toId);
    inDegree.set(edge.toId, (inDegree.get(edge.toId) ?? 0) + 1);
  }

  const waves = new Map<string, number>();
  const queue: string[] = [];
  for (const id of visibleIds) {
    if ((inDegree.get(id) ?? 0) === 0) {
      waves.set(id, 0);
      queue.push(id);
    }
  }

  let head = 0;
  let maxAssigned = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    const currentWave = waves.get(current) ?? 0;
    maxAssigned = Math.max(maxAssigned, currentWave);
    for (const nextId of outgoing.get(current) ?? []) {
      const candidateWave = currentWave + 1;
      waves.set(nextId, Math.max(waves.get(nextId) ?? 0, candidateWave));
      const remaining = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, remaining);
      if (remaining === 0) {
        queue.push(nextId);
      }
    }
  }

  // Cycle fallback: place any cyclic nodes cleanly after acyclic waves.
  for (const id of visibleIds) {
    if (!waves.has(id)) {
      waves.set(id, maxAssigned > 0 ? maxAssigned + 1 : 0);
    }
  }

  return waves;
}

/**
 * Checks whether making `taskId` depend on `prereqId` would create a cycle in `allTasks`.
 */
export function wouldCreateDependencyCycle(
  taskId: string,
  prereqId: string,
  allTasks: readonly Pick<RoadmapTask, "id" | "dependsOn">[],
): boolean {
  if (taskId === prereqId) return true;
  const byId = new Map(allTasks.map((t) => [t.id, t]));
  const visited = new Set<string>();
  const stack = [prereqId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === taskId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    const task = byId.get(current);
    for (const dep of task?.dependsOn ?? []) {
      if (!visited.has(dep)) stack.push(dep);
    }
  }
  return false;
}

export function computeTaskNeighborhood(
  focusId: string,
  dependencyEdges: readonly TaskDependencyEdge[],
  conflictEdges: readonly TaskConflictEdge[],
): TaskNeighborhood {
  const parentsOf = new Map<string, string[]>();
  const childrenOf = new Map<string, string[]>();
  for (const edge of dependencyEdges) {
    const pList = parentsOf.get(edge.toId) ?? [];
    pList.push(edge.fromId);
    parentsOf.set(edge.toId, pList);

    const cList = childrenOf.get(edge.fromId) ?? [];
    cList.push(edge.toId);
    childrenOf.set(edge.fromId, cList);
  }

  const upstreamIds = new Set<string>();
  const upStack = [...(parentsOf.get(focusId) ?? [])];
  while (upStack.length > 0) {
    const cur = upStack.pop()!;
    if (cur === focusId || upstreamIds.has(cur)) continue;
    upstreamIds.add(cur);
    for (const p of parentsOf.get(cur) ?? []) {
      if (!upstreamIds.has(p)) upStack.push(p);
    }
  }

  const downstreamIds = new Set<string>();
  const downStack = [...(childrenOf.get(focusId) ?? [])];
  while (downStack.length > 0) {
    const cur = downStack.pop()!;
    if (cur === focusId || downstreamIds.has(cur)) continue;
    downstreamIds.add(cur);
    for (const c of childrenOf.get(cur) ?? []) {
      if (!downstreamIds.has(c)) downStack.push(c);
    }
  }

  const highlightedDepEdgeIds = new Set<string>();
  for (const edge of dependencyEdges) {
    const isUpstreamEdge =
      upstreamIds.has(edge.fromId) && (edge.toId === focusId || upstreamIds.has(edge.toId));
    const isDownstreamEdge =
      (edge.fromId === focusId || downstreamIds.has(edge.fromId)) && downstreamIds.has(edge.toId);
    if (isUpstreamEdge || isDownstreamEdge) {
      highlightedDepEdgeIds.add(edge.id);
    }
  }

  const conflictIds = new Set<string>();
  const highlightedConflictEdgeIds = new Set<string>();
  for (const edge of conflictEdges) {
    if (edge.aId === focusId) {
      conflictIds.add(edge.bId);
      highlightedConflictEdgeIds.add(edge.id);
    } else if (edge.bId === focusId) {
      conflictIds.add(edge.aId);
      highlightedConflictEdgeIds.add(edge.id);
    }
  }

  return {
    focusId,
    upstreamIds,
    downstreamIds,
    conflictIds,
    highlightedDepEdgeIds,
    highlightedConflictEdgeIds,
  };
}

export function buildProjectDependencyGraph(input: {
  readonly milestones: readonly RoadmapMilestone[];
  readonly visibleEntries: readonly {
    readonly task: RoadmapTask;
    readonly milestone: RoadmapMilestone;
  }[];
  readonly busyTasks: readonly RoadmapTask[];
  readonly now: number;
  readonly axis: MapLaneAxis;
  readonly sortKey: TaskSortKey;
  readonly sortDir: TaskSortDirection;
  readonly paceDeltaMap: Readonly<Record<string, number>>;
  readonly hasLivePace: boolean;
  readonly paceOnly: boolean;
  readonly preferredModel: RoadmapModelKey | "auto";
}): ProjectDependencyGraph {
  const {
    milestones,
    visibleEntries,
    busyTasks,
    now,
    axis,
    sortKey,
    sortDir,
    paceDeltaMap,
    hasLivePace,
    paceOnly,
    preferredModel,
  } = input;

  const allTasks = milestones.flatMap((m) => m.tasks);
  const allTaskById = new Map(allTasks.map((t) => [t.id, t]));
  const busySet = new Set(busyTasks.map((t) => t.id));
  const visibleEntryById = new Map(visibleEntries.map((e) => [e.task.id, e]));
  const visibleIds = visibleEntries.map((e) => e.task.id);
  const milestoneTitleByTaskId = new Map(visibleEntries.map((e) => [e.task.id, e.milestone.title]));

  // Build visible dependency edges and external dependency summaries.
  const dependencyEdges: TaskDependencyEdge[] = [];
  const seenDepEdges = new Set<string>();
  const externalDepsByTaskId = new Map<string, ExternalDependencyRef[]>();
  const visibleDepsByTaskId = new Map<string, string[]>();
  const downstreamByTaskId = new Map<string, string[]>();

  for (const { task } of visibleEntries) {
    const extList: ExternalDependencyRef[] = [];
    const visList: string[] = [];
    for (const rawDepId of task.dependsOn ?? []) {
      const depId = rawDepId.trim();
      if (!depId || depId === task.id) continue;
      if (visibleEntryById.has(depId)) {
        const edgeId = `dep:${depId}->${task.id}`;
        if (!seenDepEdges.has(edgeId)) {
          seenDepEdges.add(edgeId);
          const fromTask = visibleEntryById.get(depId)!.task;
          const fromPhase = phaseOf(fromTask);
          const state: DependencyEdgeState =
            busySet.has(depId) || fromPhase === "running" || fromPhase === "verifying"
              ? "active"
              : fromTask.status === "done"
                ? "satisfied"
                : "blocked";
          dependencyEdges.push({ id: edgeId, fromId: depId, toId: task.id, state });
          visList.push(depId);
          const down = downstreamByTaskId.get(depId) ?? [];
          down.push(task.id);
          downstreamByTaskId.set(depId, down);
        }
      } else {
        const external = allTaskById.get(depId);
        extList.push({
          id: depId,
          satisfied: Boolean(external && external.status === "done" && !busySet.has(depId)),
          ...(external ? { title: external.title } : { missing: true }),
        });
      }
    }
    externalDepsByTaskId.set(task.id, extList);
    visibleDepsByTaskId.set(task.id, visList);
  }

  // Build deduplicated visible conflict edges.
  const conflictEdges: TaskConflictEdge[] = [];
  const conflictsByTaskId = new Map<string, string[]>();
  for (let i = 0; i < visibleEntries.length; i += 1) {
    const a = visibleEntries[i]!.task;
    for (let j = i + 1; j < visibleEntries.length; j += 1) {
      const b = visibleEntries[j]!.task;
      const found = detectTaskConflict(a, b);
      if (!found) continue;
      const [first, second] = a.id < b.id ? [a.id, b.id] : [b.id, a.id];
      conflictEdges.push({
        id: `conflict:${first}<->${second}`,
        aId: first,
        bId: second,
        reason: found.reason,
        sharedLabels: found.sharedLabels,
      });
      const listA = conflictsByTaskId.get(a.id) ?? [];
      listA.push(b.id);
      conflictsByTaskId.set(a.id, listA);
      const listB = conflictsByTaskId.get(b.id) ?? [];
      listB.push(a.id);
      conflictsByTaskId.set(b.id, listB);
    }
  }

  // Compute global topological waves across the project so dependencies always flow left -> right.
  const waveById = computeDependencyWaves(visibleIds, dependencyEdges);
  let maxWave = 0;
  for (const w of waveById.values()) {
    if (w > maxWave) maxWave = w;
  }

  const items: MapTaskItem[] = visibleEntries.map(({ task, milestone }) => ({
    task,
    milestone,
    category: inferTaskCategory(task, milestone.title),
    wave: waveById.get(task.id) ?? 0,
    externalDeps: externalDepsByTaskId.get(task.id) ?? [],
    visibleDepIds: visibleDepsByTaskId.get(task.id) ?? [],
    downstreamIds: downstreamByTaskId.get(task.id) ?? [],
    conflictIds: conflictsByTaskId.get(task.id) ?? [],
  }));
  const itemById = new Map(items.map((item) => [item.task.id, item]));

  const buildLane = (meta: {
    readonly id: string;
    readonly label: string;
    readonly categoryId?: string | undefined;
    readonly subtitle?: string | undefined;
    readonly targetDate?: string | undefined;
    readonly accent: string;
    readonly laneItems: readonly MapTaskItem[];
    readonly totalOverride?: number | undefined;
    readonly doneOverride?: number | undefined;
  }): DependencyMapLane => {
    const sortedTasks = sortRoadmapTasks(
      meta.laneItems.map((i) => i.task),
      sortKey,
      sortDir,
      paceDeltaMap,
      preferredModel,
      milestoneTitleByTaskId,
    );
    const sortedItems = sortedTasks
      .map((t) => itemById.get(t.id))
      .filter((i): i is MapTaskItem => Boolean(i));

    const hasMultiWave = sortedItems.some((i) => i.wave > 0);
    const doneCount =
      meta.doneOverride ??
      sortedItems.filter((i) => i.task.status === "done" && !busySet.has(i.task.id)).length;
    const totalCount = meta.totalOverride ?? sortedItems.length;
    const runningCount = sortedItems.filter(
      (i) => busySet.has(i.task.id) || i.task.status === "in-progress",
    ).length;
    const queuedCount = sortedItems.filter((i) => scheduled(i.task, now)).length;
    const decisionCount = sortedItems.reduce((sum, i) => sum + openDecisions(i.task).length, 0);
    const queueableTasks = sortedItems
      .map((i) => i.task)
      .filter(
        (t) =>
          t.status === "todo" &&
          !busySet.has(t.id) &&
          !scheduled(t, now) &&
          !autoStartIssue(t) &&
          (!paceOnly || isModelAbovePaceTarget(t.model, paceDeltaMap, hasLivePace)),
      );

    return {
      id: meta.id,
      label: meta.label,
      ...(meta.categoryId ? { categoryId: meta.categoryId } : {}),
      ...(meta.subtitle ? { subtitle: meta.subtitle } : {}),
      ...(meta.targetDate ? { targetDate: meta.targetDate } : {}),
      accent: meta.accent,
      items: sortedItems,
      hasMultiWave,
      doneCount,
      totalCount,
      runningCount,
      queuedCount,
      decisionCount,
      queueableTasks,
    };
  };

  const lanes: DependencyMapLane[] = [];
  if (axis === "milestone") {
    for (const ms of milestones) {
      const laneItems = items.filter((i) => i.milestone.id === ms.id);
      if (laneItems.length === 0) continue;
      lanes.push(
        buildLane({
          id: ms.id,
          label: ms.title,
          subtitle: ms.goal || undefined,
          targetDate: ms.targetDate,
          accent: categoryAccentColor(ms.title),
          laneItems,
          totalOverride: ms.tasks.length,
          doneOverride: ms.tasks.filter((t) => t.status === "done" && !busySet.has(t.id)).length,
        }),
      );
    }
  } else {
    const byCategory = new Map<string, MapTaskItem[]>();
    for (const item of items) {
      const list = byCategory.get(item.category) ?? [];
      list.push(item);
      byCategory.set(item.category, list);
    }
    const sortedBuckets = [...byCategory.entries()].toSorted((a, b) => {
      // Put lanes with active dependency chains or active work first, then by task count.
      const aWaves = a[1].some((i) => i.wave > 0) ? 1 : 0;
      const bWaves = b[1].some((i) => i.wave > 0) ? 1 : 0;
      if (aWaves !== bWaves) return bWaves - aWaves;
      return b[1].length - a[1].length || a[0].localeCompare(b[0]);
    });
    for (const [cat, laneItems] of sortedBuckets) {
      lanes.push(
        buildLane({
          id: cat,
          label: cat,
          categoryId: cat,
          accent: categoryAccentColor(cat),
          laneItems,
        }),
      );
    }
  }

  return {
    items,
    itemById,
    dependencyEdges,
    conflictEdges,
    maxWave,
    lanes,
  };
}
