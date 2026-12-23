import { useOpenThread, type EnvironmentProject } from "./roadmapHost";
import { openDecisions, phaseOf, startable } from "../../../shared/roadmap";
import { T, useGT, useMessages, Var } from "./i18n";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  BotIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDotIcon,
  CircleIcon,
  CompassIcon,
  GitBranchIcon,
  NotebookPenIcon,
  PlayIcon,
  RotateCcwIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import { PlanUpdateNotice, planHoldText, usePlanStatusOf } from "./PlanUpdateNotice";
import { cn } from "./ui";
import { ProviderInstanceIcon } from "./ui";
import { Button } from "./ui";
import {
  roadmapEffortLabel,
  ROADMAP_MODELS,
  autoStartIssue,
  formatPriority,
  isModelAbovePaceTarget,
  scheduled,
  startNowIssue,
  type ProjectRoadmapDocument,
  type RoadmapMilestone,
  type RoadmapModelKey,
  type RoadmapTask,
  type TaskSortDirection,
  type TaskSortKey,
} from "./roadmapDashboard.logic";
import { RESOURCE_PROFILE_META, type ResourceProfile } from "./roadmapResources.logic";
import { selectionKey } from "./TaskActions";
import {
  buildProjectDependencyGraph,
  computeTaskNeighborhood,
  type MapLaneAxis,
  type MapTaskItem,
  type ProjectDependencyGraph,
  type TaskDependencyEdge,
} from "./taskDependencyGraph.logic";

interface MeasuredEdge {
  readonly id: string;
  readonly kind: "dependency" | "conflict";
  readonly path: string;
  readonly depState?: TaskDependencyEdge["state"];
  readonly highlighted: boolean;
  readonly dimmed: boolean;
}

interface NodeBox {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly cx: number;
  readonly cy: number;
}

function dependencyCurvePath(from: NodeBox, to: NodeBox): string {
  // Standard left-to-right topological flow between wave columns.
  if (from.right <= to.left - 8) {
    const dx = to.left - from.right;
    const cp = Math.max(24, Math.min(84, dx * 0.46));
    return `M${from.right.toFixed(1)},${from.cy.toFixed(1)} C${(from.right + cp).toFixed(1)},${from.cy.toFixed(1)} ${(to.left - cp).toFixed(1)},${to.cy.toFixed(1)} ${to.left.toFixed(1)},${to.cy.toFixed(1)}`;
  }
  // Vertical fallback when nodes share a column (e.g. cycle fallback or narrow layout).
  if (Math.abs(from.cx - to.cx) < 40) {
    const startY = from.cy < to.cy ? from.bottom : from.top;
    const endY = from.cy < to.cy ? to.top : to.bottom;
    const midY = (startY + endY) * 0.5;
    return `M${from.cx.toFixed(1)},${startY.toFixed(1)} C${from.cx.toFixed(1)},${midY.toFixed(1)} ${to.cx.toFixed(1)},${midY.toFixed(1)} ${to.cx.toFixed(1)},${endY.toFixed(1)}`;
  }
  // Gentle curved fallback across arbitrary positions.
  const midX = (from.cx + to.cx) * 0.5;
  return `M${from.right.toFixed(1)},${from.cy.toFixed(1)} C${midX.toFixed(1)},${from.cy.toFixed(1)} ${midX.toFixed(1)},${to.cy.toFixed(1)} ${to.left.toFixed(1)},${to.cy.toFixed(1)}`;
}

function conflictArcPath(a: NodeBox, b: NodeBox): string {
  const dx = b.cx - a.cx;
  const dy = b.cy - a.cy;
  const dist = Math.hypot(dx, dy) || 1;
  // Choose perimeter points facing each other.
  let x1 = a.cx;
  let y1 = a.cy;
  let x2 = b.cx;
  let y2 = b.cy;
  if (Math.abs(dx) >= Math.abs(dy)) {
    x1 = dx >= 0 ? a.right : a.left;
    x2 = dx >= 0 ? b.left : b.right;
  } else {
    y1 = dy >= 0 ? a.bottom : a.top;
    y2 = dy >= 0 ? b.top : b.bottom;
  }
  const mx = (x1 + x2) * 0.5;
  const my = (y1 + y2) * 0.5;
  const bend = Math.min(34, Math.max(14, dist * 0.12));
  const nx = -dy / dist;
  const ny = dx / dist;
  const cx = mx + nx * bend;
  const cy = my + ny * bend;
  return `M${x1.toFixed(1)},${y1.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`;
}

function StatusGlyph({ status }: { readonly status: RoadmapTask["status"] }) {
  if (status === "done") return <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />;
  if (status === "in-progress") return <CircleDotIcon className="size-3.5 shrink-0 text-info" />;
  return <CircleIcon className="size-3.5 shrink-0 text-muted-foreground" />;
}

function MapTaskNode({
  item,
  project,
  laneAccent,
  busyTasks,
  now,
  saving,
  launching,
  checked,
  selected,
  relation,
  dimmed,
  paceDeltaMap,
  hasLivePace,
  paceOnly,
  showCategoryBadge,
  registerRef,
  onHover,
  onSelect,
  onToggleCheck,
  onDecideStart,
  activity,
  onStartNow,
  onQueueAgain,
}: {
  readonly item: MapTaskItem;
  readonly project: EnvironmentProject;
  readonly laneAccent: string;
  readonly busyTasks: readonly RoadmapTask[];
  readonly now: number;
  readonly saving: boolean;
  readonly launching: boolean;
  readonly checked: boolean;
  readonly selected: boolean;
  readonly relation: "focus" | "upstream" | "downstream" | "conflict" | null;
  readonly dimmed: boolean;
  readonly paceDeltaMap: Readonly<Record<string, number>>;
  readonly hasLivePace: boolean;
  readonly paceOnly: boolean;
  readonly showCategoryBadge: boolean;
  readonly registerRef: (taskId: string, el: HTMLElement | null) => void;
  readonly onHover: (taskId: string | null) => void;
  readonly onSelect: () => void;
  readonly onToggleCheck: () => void;
  readonly onDecideStart: (approve: boolean) => void;
  /** What the task's own chat is doing ("missing" without one). */
  readonly activity: string;
  readonly onStartNow: () => void;
  readonly onQueueAgain: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThread();
  const { task } = item;

  const live = busyTasks.includes(task);
  const phase = phaseOf(task);
  const autoQueued = scheduled(task, now);
  const pendingDecisions = openDecisions(task);
  const editable = task.status === "todo" && !live;
  const issue = autoStartIssue(task);
  const startKind = startable(task, activity);
  const startIssue = startNowIssue(task);
  const planHold = planHoldText(usePlanStatusOf()(project, task));
  // Its chat stopped without the task moving on: it may be finished, so offer the chat, not a new start.
  const maybeFinished = phase === "running" && activity === "completed";
  const startNowButton = (
    <Button
      size="xs"
      variant="outline"
      disabled={saving || launching || !!startIssue || !!planHold}
      title={
        planHold ??
        startIssue ??
        gt`Start it at once in its own chat, even if the queue is paused or full`
      }
      onClick={onStartNow}
      className="h-6 px-2"
    >
      <PlayIcon className="size-3" />
      <T>Start now</T>
    </Button>
  );
  const modelSpec = ROADMAP_MODELS[task.model];
  const abovePace = isModelAbovePaceTarget(task.model, paceDeltaMap, hasLivePace);
  const modelDelta = Math.round(paceDeltaMap[task.model] ?? 0);
  const prio = Math.round(task.priority ?? 0);
  const loadMeta = RESOURCE_PROFILE_META[task.resourceProfile as ResourceProfile];

  const openLinkedThread = () => {
    if (!task.linkedThreadId) return;
    openThread(task.linkedThreadId);
  };

  const statusPill = (() => {
    if (pendingDecisions.length > 0) {
      return {
        label: gt`${{ count: pendingDecisions.length }} decision`,
        cls: "border-warning/40 bg-warning-surface text-warning",
      };
    }
    if (autoQueued) {
      return {
        label: gt`Queued`,
        cls: "border-primary/35 bg-primary/15 text-primary",
      };
    }
    if (phase === "running" || live) {
      return {
        label: gt`Running`,
        cls: "border-info/35 bg-info/15 text-info",
      };
    }
    if (phase === "ready to merge") {
      return {
        label: gt`Ready to merge`,
        cls: "border-success/35 bg-success/15 text-success",
      };
    }
    if (phase === "awaiting remote review") {
      return {
        label: gt`Awaiting review`,
        cls: "border-info/35 bg-info/15 text-info",
      };
    }
    if (phase === "blocked" || phase === "changes requested") {
      return {
        label: phase === "blocked" ? gt`Blocked` : gt`Changes req`,
        cls: "border-destructive/35 bg-destructive/15 text-destructive",
      };
    }
    if (phase === "approved") {
      return {
        label: gt`Staged`,
        cls: "border-foreground/20 bg-foreground/10 text-foreground",
      };
    }
    return null;
  })();

  const hasIncomingPort = item.visibleDepIds.length > 0;
  const hasOutgoingPort = item.downstreamIds.length > 0;

  return (
    <div
      ref={(el) => registerRef(task.id, el)}
      data-task-node-id={task.id}
      onMouseEnter={() => onHover(task.id)}
      onMouseLeave={() => onHover(null)}
      className={cn(
        "group relative z-10 flex flex-col justify-between gap-2 rounded-xl border bg-background p-2.5 shadow-2xs transition-all duration-150",
        dimmed && "opacity-35",
        selected && "border-primary ring-2 ring-primary/35 shadow-sm",
        !selected && relation === "focus" && "border-foreground/40 shadow-sm",
        !selected && relation === "upstream" && "border-info/55 ring-1 ring-info/25",
        !selected && relation === "downstream" && "border-primary/55 ring-1 ring-primary/25",
        !selected && relation === "conflict" && "border-warning/60 ring-1 ring-warning/30",
        !selected &&
          relation === null &&
          (pendingDecisions.length > 0
            ? "border-warning/45 bg-warning-surface/35"
            : autoQueued
              ? "border-primary/45"
              : live
                ? "border-info/45 bg-info/[0.04]"
                : "border-border/85 hover:border-foreground/30 hover:bg-card/90"),
        checked && "bg-muted/50",
        task.status === "done" && !live && !dimmed && "opacity-60",
      )}
      style={{
        borderLeftWidth: "3px",
        borderLeftColor: pendingDecisions.length > 0 ? "#f59e0b" : live ? "var(--accent)" : laneAccent,
      }}
    >
      {/* Physical Left / Right Connection Ports for SVG Arrows */}
      {hasIncomingPort ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute top-1/2 -left-[5px] size-2 -translate-y-1/2 rounded-full border border-background transition-colors",
            relation === "focus" || relation === "downstream"
              ? "bg-primary"
              : "bg-muted-foreground/55",
          )}
        />
      ) : null}
      {hasOutgoingPort ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute top-1/2 -right-[5px] size-2 -translate-y-1/2 rounded-full border border-background transition-colors",
            live
              ? "bg-info"
              : relation === "focus" || relation === "upstream"
                ? "bg-primary"
                : "bg-muted-foreground/55",
          )}
        />
      ) : null}

      {/* Top Row: Checkbox/Status + Priority + ID + Status Pill */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {editable ? (
            <input
              type="checkbox"
              aria-label={gt`Select ${{ title: task.title }}`}
              checked={checked}
              disabled={saving || (!autoQueued && !!issue)}
              onChange={onToggleCheck}
              className="size-3 shrink-0 accent-foreground"
            />
          ) : (
            <StatusGlyph status={live ? "in-progress" : task.status} />
          )}
          <span
            className={cn(
              "shrink-0 rounded px-1 py-0.5 font-mono text-4xs font-semibold leading-none tabular-nums",
              prio >= 2
                ? "bg-warning-surface text-warning"
                : prio === 1
                  ? "bg-foreground/10 text-foreground"
                  : "text-muted-foreground",
            )}
          >
            {formatPriority(prio)}
          </span>
          <span className="shrink-0 font-mono text-4xs font-semibold text-muted-foreground">
            {task.id}
          </span>
          {task.source === "playtest" ? (
            <NotebookPenIcon
              className="size-3 shrink-0 text-primary"
              aria-label={gt`From session notes`}
            />
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {statusPill ? (
            <span
              className={cn(
                "rounded border px-1.5 py-0.5 text-4xs font-medium leading-none",
                statusPill.cls,
              )}
            >
              {statusPill.label}
            </span>
          ) : showCategoryBadge ? (
            <span
              className="max-w-20 truncate rounded-full px-1.5 py-0.5 text-4xs capitalize text-muted-foreground"
              style={{ backgroundColor: `color-mix(in oklab, ${laneAccent} 14%, transparent)` }}
            >
              {item.category}
            </span>
          ) : null}
        </div>
      </div>

      {/* Main Clickable Title (opens Task Inspector) */}
      <button
        type="button"
        onClick={onSelect}
        className="line-clamp-2 min-h-[2.2rem] text-left text-xs font-medium leading-snug text-foreground hover:underline"
        title={task.title}
      >
        {task.title}
      </button>

      {/* Subtle Dependency & Conflict Telemetry Chips */}
      {item.externalDeps.length > 0 ||
      item.downstreamIds.length > 0 ||
      item.conflictIds.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1 text-4xs tabular-nums">
          {item.externalDeps.map((dep) => (
            <span
              key={dep.id}
              title={dep.title ? `${dep.id}: ${dep.title}` : dep.id}
              className={cn(
                "inline-flex items-center gap-0.5 rounded px-1 py-0.5",
                dep.satisfied ? "bg-success/10 text-success" : "bg-muted text-muted-foreground",
              )}
            >
              <GitBranchIcon className="size-2.5" />
              {dep.satisfied ? "✓" : ""}
              {dep.id}
            </span>
          ))}
          {item.downstreamIds.length > 0 ? (
            <span
              title={gt`Unlocks: ${{ ids: item.downstreamIds.join(", ") }}`}
              className="inline-flex items-center gap-0.5 rounded bg-primary/10 px-1 py-0.5 text-primary"
            >
              <ArrowRightIcon className="size-2.5" />
              {item.downstreamIds.length}
            </span>
          ) : null}
          {item.conflictIds.length > 0 ? (
            <span
              title={gt`Conflicts with: ${{ ids: item.conflictIds.join(", ") }}`}
              className="inline-flex items-center gap-0.5 rounded bg-warning-surface px-1 py-0.5 text-warning"
            >
              <AlertTriangleIcon className="size-2.5" />
              {item.conflictIds.length}
            </span>
          ) : null}
        </div>
      ) : null}

      <PlanUpdateNotice project={project} task={task} />

      {/* Bottom Row: Model + Quota + Load + Direct 1-Click Action */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
        <div
          className="flex min-w-0 items-center gap-1.5 text-4xs text-muted-foreground tabular-nums"
          title={
            hasLivePace
              ? gt`${{ model: modelSpec.plainLabel }} (${{ delta: `${modelDelta >= 0 ? "+" : ""}${modelDelta}%` }}) · ${{ effort: m(roadmapEffortLabel(task.model, task.effort)) }} · ~${{ quota: task.estimatedQuotaPercent }}%`
              : modelSpec.plainLabel
          }
        >
          <span className="inline-flex items-center gap-1 text-foreground">
            <ProviderInstanceIcon
              driverKind={modelSpec.driverKind}
              displayName={m(modelSpec.shortLabel)}
              iconClassName="size-3"
            />
            <span className="truncate">{m(modelSpec.shortLabel)}</span>
            {hasLivePace ? (
              <span
                aria-hidden
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  abovePace ? "bg-success" : "bg-muted-foreground/35",
                )}
              />
            ) : null}
          </span>
          <span>·</span>
          <span>~{task.estimatedQuotaPercent}%</span>
          <span
            aria-hidden
            className="size-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: loadMeta.color }}
            title={m(loadMeta.label)}
          />
        </div>

        <div className="ms-auto flex shrink-0 items-center gap-1">
          {pendingDecisions.length > 0 ? (
            <Button size="xs" variant="secondary" onClick={onSelect} className="h-6 px-2">
              <CompassIcon className="size-3 text-warning" />
              <T>Decide</T>
            </Button>
          ) : live && task.linkedThreadId ? (
            <Button size="xs" variant="outline" onClick={openLinkedThread} className="h-6 px-2">
              <ArrowUpRightIcon className="size-3" />
              <T>Open</T>
            </Button>
          ) : startKind === "again" ? (
            <>
              <Button
                size="xs"
                variant="ghost"
                disabled={saving || launching || !!startIssue}
                onClick={onQueueAgain}
                className="h-6 px-1.5"
                aria-label={gt`Queue ${{ title: task.title }} again`}
                title={
                  startIssue ??
                  gt`Queue again with a new chat. The old chat and its branch stay as they are.`
                }
              >
                <RotateCcwIcon className="size-3" />
              </Button>
              {maybeFinished ? (
                <Button size="xs" variant="outline" onClick={openLinkedThread} className="h-6 px-2">
                  <ArrowUpRightIcon className="size-3" />
                  <T>Open</T>
                </Button>
              ) : (
                startNowButton
              )}
            </>
          ) : editable ? (
            autoQueued ? (
              <>
                {startNowButton}
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => onDecideStart(false)}
                  className="h-6 px-1.5"
                  title={gt`Remove from queue`}
                >
                  <XIcon className="size-3" />
                </Button>
              </>
            ) : (
              <>
                {startKind ? startNowButton : null}
                <Button
                  size="xs"
                  variant="outline"
                  disabled={saving || launching || !!issue}
                  title={
                    issue ??
                    (paceOnly && hasLivePace && !abovePace
                      ? gt`Queue now. It starts once ${{ model: modelSpec.plainLabel }} is above its pace target (now ${{ delta: `${modelDelta}%` }})`
                      : gt`Auto-queue immediately`)
                  }
                  onClick={() => onDecideStart(true)}
                  className="h-6 px-2"
                >
                  <ZapIcon className="size-3" />
                  <T>Queue</T>
                </Button>
              </>
            )
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ProjectDependencyCanvas({
  project,
  doc,
  graph,
  showProjectHeader,
  projectTitle,
  showConflicts,
  selectedTaskId,
  selectedTasks,
  busyTasks,
  now,
  saving,
  launching,
  paceDeltaMap,
  hasLivePace,
  paceOnly,
  axis,
  onSelectTask,
  onToggleCheck,
  onDecideStart,
  activityOf,
  onStartNow,
  onQueueAgain,
  onQuickQueueLane,
  onAskPmCategory,
  onSyncToPm,
}: {
  readonly project: EnvironmentProject;
  readonly doc: ProjectRoadmapDocument;
  readonly graph: ProjectDependencyGraph;
  readonly showProjectHeader: boolean;
  /** Chud Code display name; ROADMAP.json's own projectName may still be the old folder name. */
  readonly projectTitle: string;
  readonly showConflicts: boolean;
  readonly selectedTaskId: string | null;
  readonly selectedTasks: ReadonlySet<string>;
  readonly busyTasks: readonly RoadmapTask[];
  readonly now: number;
  readonly saving: boolean;
  readonly launching: boolean;
  readonly paceDeltaMap: Readonly<Record<string, number>>;
  readonly hasLivePace: boolean;
  readonly paceOnly: boolean;
  readonly axis: MapLaneAxis;
  readonly onSelectTask: (project: EnvironmentProject, task: RoadmapTask) => void;
  readonly onToggleCheck: (key: string) => void;
  readonly onDecideStart: (
    project: EnvironmentProject,
    task: RoadmapTask,
    approve: boolean,
  ) => void;
  readonly activityOf: (project: EnvironmentProject, task: RoadmapTask) => string;
  readonly onStartNow: (project: EnvironmentProject, task: RoadmapTask) => void;
  readonly onQueueAgain: (project: EnvironmentProject, task: RoadmapTask) => void;
  readonly onQuickQueueLane: (project: EnvironmentProject, tasks: RoadmapTask[]) => void;
  readonly onAskPmCategory: (project: EnvironmentProject, category: string) => void;
  readonly onSyncToPm: (project: EnvironmentProject, doc: ProjectRoadmapDocument) => void;
}) {
  const gt = useGT();
  const pKey = `${project.environmentId}:${project.id}`;
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const nodeRefs = useRef(new Map<string, HTMLElement>());
  const [hoveredTaskId, setHoveredTaskId] = useState<string | null>(null);
  const [collapsedLanes, setCollapsedLanes] = useState<ReadonlySet<string>>(() => new Set());
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  const [nodeBoxes, setNodeBoxes] = useState<ReadonlyMap<string, NodeBox>>(() => new Map());
  const [layoutTick, setLayoutTick] = useState(0);

  const registerRef = useCallback((taskId: string, el: HTMLElement | null) => {
    if (el) nodeRefs.current.set(taskId, el);
    else nodeRefs.current.delete(taskId);
  }, []);

  const toggleLane = (laneId: string) => {
    setCollapsedLanes((prev) => {
      const next = new Set(prev);
      if (next.has(laneId)) next.delete(laneId);
      else next.add(laneId);
      return next;
    });
  };

  const measurePositions = useCallback(() => {
    const container = canvasRef.current;
    if (!container) return;
    const containerRect = container.getBoundingClientRect();
    const nextBoxes = new Map<string, NodeBox>();
    for (const [id, el] of nodeRefs.current.entries()) {
      if (!el.isConnected) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const left = rect.left - containerRect.left;
      const top = rect.top - containerRect.top;
      const right = left + rect.width;
      const bottom = top + rect.height;
      nextBoxes.set(id, {
        left,
        right,
        top,
        bottom,
        cx: left + rect.width * 0.5,
        cy: top + rect.height * 0.5,
      });
    }
    setCanvasSize({ width: containerRect.width, height: containerRect.height });
    setNodeBoxes(nextBoxes);
  }, []);

  useLayoutEffect(() => {
    const container = canvasRef.current;
    if (!container) return;
    const rafId = window.requestAnimationFrame(measurePositions);
    const observer = new ResizeObserver(() => {
      setLayoutTick((t) => t + 1);
    });
    observer.observe(container);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [graph, collapsedLanes, axis, layoutTick, measurePositions]);

  const activeFocusId =
    hoveredTaskId ?? (selectedTaskId && graph.itemById.has(selectedTaskId) ? selectedTaskId : null);

  const neighborhood = useMemo(
    () =>
      activeFocusId
        ? computeTaskNeighborhood(activeFocusId, graph.dependencyEdges, graph.conflictEdges)
        : null,
    [activeFocusId, graph.dependencyEdges, graph.conflictEdges],
  );

  const measuredEdges = useMemo<readonly MeasuredEdge[]>(() => {
    const list: MeasuredEdge[] = [];
    for (const edge of graph.dependencyEdges) {
      const from = nodeBoxes.get(edge.fromId);
      const to = nodeBoxes.get(edge.toId);
      if (!from || !to) continue;
      const highlighted = neighborhood ? neighborhood.highlightedDepEdgeIds.has(edge.id) : false;
      const dimmed = neighborhood !== null && !highlighted;
      list.push({
        id: edge.id,
        kind: "dependency",
        path: dependencyCurvePath(from, to),
        depState: edge.state,
        highlighted,
        dimmed,
      });
    }

    for (const edge of graph.conflictEdges) {
      const highlighted = neighborhood
        ? neighborhood.highlightedConflictEdgeIds.has(edge.id)
        : false;
      if (!showConflicts && !highlighted) continue;
      const a = nodeBoxes.get(edge.aId);
      const b = nodeBoxes.get(edge.bId);
      if (!a || !b) continue;
      const dimmed = neighborhood !== null && !highlighted;
      list.push({
        id: edge.id,
        kind: "conflict",
        path: conflictArcPath(a, b),
        highlighted,
        dimmed,
      });
    }
    return list;
  }, [graph.dependencyEdges, graph.conflictEdges, nodeBoxes, neighborhood, showConflicts]);

  const waveIndices = useMemo(
    () => Array.from({ length: graph.maxWave + 1 }, (_, i) => i),
    [graph.maxWave],
  );

  const markerPrefix = `map-${project.id.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const restingEdges = useMemo(
    () => measuredEdges.filter((edge) => !edge.highlighted),
    [measuredEdges],
  );
  const highlightedEdges = useMemo(
    () => measuredEdges.filter((edge) => edge.highlighted),
    [measuredEdges],
  );

  const renderEdgePath = (edge: MeasuredEdge, suffix: "rest" | "focus") => {
    if (edge.kind === "conflict") {
      return (
        <path
          key={edge.id}
          d={edge.path}
          fill="none"
          stroke="#f59e0b"
          strokeWidth={edge.highlighted ? 2.1 : 1.35}
          strokeOpacity={edge.dimmed ? 0.06 : edge.highlighted ? 0.92 : 0.34}
          strokeDasharray="4 4"
          className="transition-opacity duration-150"
        />
      );
    }

    const strokeClass =
      edge.highlighted && edge.depState !== "active" ? "text-primary" : "text-muted-foreground";
    const strokeColor =
      edge.depState === "active"
        ? "var(--accent)"
        : edge.depState === "satisfied"
          ? "#10b981"
          : "currentColor";
    const markerEnd =
      edge.depState === "active"
        ? `url(#${markerPrefix}-${suffix}-dep-active)`
        : edge.depState === "satisfied"
          ? `url(#${markerPrefix}-${suffix}-dep-done)`
          : edge.highlighted
            ? `url(#${markerPrefix}-${suffix}-dep-primary)`
            : `url(#${markerPrefix}-${suffix}-dep)`;

    return (
      <path
        key={edge.id}
        d={edge.path}
        fill="none"
        stroke={strokeColor}
        className={cn(strokeClass, "transition-opacity duration-150")}
        strokeWidth={edge.highlighted ? 2.35 : edge.depState === "active" ? 2 : 1.5}
        strokeOpacity={
          edge.dimmed
            ? 0.08
            : edge.highlighted
              ? 0.95
              : edge.depState === "active"
                ? 0.8
                : edge.depState === "satisfied"
                  ? 0.42
                  : 0.36
        }
        strokeDasharray={edge.depState === "active" ? "6 4" : undefined}
        markerEnd={markerEnd}
      />
    );
  };

  const renderMarkerDefs = (suffix: string) => (
    <defs>
      <marker
        id={`${markerPrefix}-${suffix}-dep`}
        viewBox="0 0 10 10"
        refX="8"
        refY="5"
        markerWidth="5.5"
        markerHeight="5.5"
        orient="auto"
      >
        <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="currentColor" />
      </marker>
      <marker
        id={`${markerPrefix}-${suffix}-dep-primary`}
        viewBox="0 0 10 10"
        refX="8"
        refY="5"
        markerWidth="6"
        markerHeight="6"
        orient="auto"
      >
        <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" className="fill-primary" />
      </marker>
      <marker
        id={`${markerPrefix}-${suffix}-dep-active`}
        viewBox="0 0 10 10"
        refX="8"
        refY="5"
        markerWidth="6"
        markerHeight="6"
        orient="auto"
      >
        <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--accent)" />
      </marker>
      <marker
        id={`${markerPrefix}-${suffix}-dep-done`}
        viewBox="0 0 10 10"
        refX="8"
        refY="5"
        markerWidth="5.5"
        markerHeight="5.5"
        orient="auto"
      >
        <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#10b981" />
      </marker>
    </defs>
  );

  return (
    <section className="space-y-2.5">
      {showProjectHeader ? (
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">{projectTitle}</h2>
            <span className="text-3xs text-muted-foreground tabular-nums">
              <T>
                <Var>{graph.items.length}</Var> tasks · <Var>{graph.dependencyEdges.length}</Var>{" "}
                links
              </T>
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => onSyncToPm(project, doc)}>
              <BotIcon className="size-3" />
              <T>Sync to PM</T>
            </Button>
          </div>
        </div>
      ) : null}

      {/* Wave Progression Ruler (when dependency chains span multiple waves) */}
      {graph.maxWave > 0 ? (
        <div className="overflow-x-auto pb-0.5">
          <div
            className="grid min-w-fit gap-x-9 px-3 text-4xs font-medium uppercase tracking-wide text-muted-foreground"
            style={{
              gridTemplateColumns: `repeat(${graph.maxWave + 1}, minmax(225px, 1fr))`,
            }}
          >
            {waveIndices.map((wave) => (
              <div key={wave} className="flex items-center gap-1.5">
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 rounded-full",
                    wave === 0 ? "bg-success" : "bg-primary/60",
                  )}
                />
                <span>
                  {wave === 0 ? (
                    <T>Wave 1 · Ready now</T>
                  ) : (
                    <T>
                      Wave <Var>{wave + 1}</Var>
                    </T>
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Scrollable Interactive Dependency Canvas + Two-Layer Measured SVG Overlays */}
      <div className="overflow-x-auto pb-1">
        <div ref={canvasRef} className="relative min-w-fit space-y-3">
          {/* Resting Edges Layer (above lane surfaces, cleanly behind task cards) */}
          {canvasSize.width > 0 && canvasSize.height > 0 && restingEdges.length > 0 ? (
            <svg
              aria-hidden
              width={canvasSize.width}
              height={canvasSize.height}
              className="pointer-events-none absolute inset-0 z-[5] overflow-visible"
            >
              {renderMarkerDefs("rest")}
              {restingEdges.map((edge) => renderEdgePath(edge, "rest"))}
            </svg>
          ) : null}

          {/* Highlighted Focus Edges Layer (crisp foreground trace on hover/selection) */}
          {canvasSize.width > 0 && canvasSize.height > 0 && highlightedEdges.length > 0 ? (
            <svg
              aria-hidden
              width={canvasSize.width}
              height={canvasSize.height}
              className="pointer-events-none absolute inset-0 z-20 overflow-visible"
            >
              {renderMarkerDefs("focus")}
              {highlightedEdges.map((edge) => renderEdgePath(edge, "focus"))}
            </svg>
          ) : null}

          {/* Category / Milestone Swimlanes */}
          {graph.lanes.map((lane) => {
            const isCollapsed = collapsedLanes.has(lane.id);
            const pct =
              lane.totalCount > 0 ? Math.round((lane.doneCount / lane.totalCount) * 100) : 0;

            return (
              <div
                key={lane.id}
                className="rounded-xl border border-border/80 bg-card/30"
                style={{ borderTopWidth: "2px", borderTopColor: lane.accent }}
              >
                {/* Lane Header */}
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                  <button
                    type="button"
                    onClick={() => toggleLane(lane.id)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    {isCollapsed ? (
                      <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: lane.accent }}
                    />
                    <span className="truncate text-xs font-semibold capitalize text-foreground">
                      {lane.label}
                    </span>
                    <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-4xs text-muted-foreground tabular-nums">
                      {lane.doneCount}/{lane.totalCount}
                    </span>
                    <div className="hidden h-1 w-16 overflow-hidden rounded-full bg-muted sm:block">
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${pct}%`, backgroundColor: lane.accent }}
                      />
                    </div>
                    {lane.runningCount > 0 ? (
                      <span className="rounded bg-info/15 px-1.5 py-0.5 text-4xs font-medium text-info tabular-nums">
                        <T>
                          <Var>{lane.runningCount}</Var> active
                        </T>
                      </span>
                    ) : null}
                    {lane.queuedCount > 0 ? (
                      <span className="rounded bg-primary/15 px-1.5 py-0.5 text-4xs font-medium text-primary tabular-nums">
                        <T>
                          <Var>{lane.queuedCount}</Var> queued
                        </T>
                      </span>
                    ) : null}
                    {lane.decisionCount > 0 ? (
                      <span className="inline-flex items-center gap-0.5 rounded bg-warning-surface px-1.5 py-0.5 text-4xs font-medium text-warning tabular-nums">
                        <CompassIcon className="size-2.5" />
                        {lane.decisionCount}
                      </span>
                    ) : null}
                  </button>

                  <div className="flex shrink-0 items-center gap-1">
                    {lane.queueableTasks.length > 0 ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={saving}
                        onClick={() => onQuickQueueLane(project, [...lane.queueableTasks])}
                        title={gt`Auto-queue ${{ count: lane.queueableTasks.length }} ready tasks in this lane`}
                        className="h-6 px-1.5"
                      >
                        <ZapIcon className="size-3" />
                        <span className="tabular-nums">
                          <T>
                            Queue <Var>{lane.queueableTasks.length}</Var>
                          </T>
                        </span>
                      </Button>
                    ) : null}
                    {lane.categoryId ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        onClick={() => onAskPmCategory(project, lane.categoryId!)}
                        title={gt`Ask PM to review or split this category`}
                        aria-label={gt`Ask PM about ${{ category: lane.categoryId }}`}
                      >
                        <BotIcon className="size-3" />
                      </Button>
                    ) : null}
                  </div>
                </div>

                {/* Lane Body: Wave Columns (when dependencies flow here) OR Responsive Parallel Grid */}
                {!isCollapsed ? (
                  <div className="border-t border-border/60 p-3">
                    {lane.hasMultiWave && graph.maxWave > 0 ? (
                      <div
                        className="grid items-start gap-x-9 gap-y-2.5"
                        style={{
                          gridTemplateColumns: `repeat(${graph.maxWave + 1}, minmax(225px, 1fr))`,
                        }}
                      >
                        {waveIndices.map((wave) => {
                          const colItems = lane.items.filter((i) => i.wave === wave);
                          return (
                            <div key={wave} className="flex flex-col gap-2.5">
                              {colItems.map((item) => {
                                const task = item.task;
                                const relation = !neighborhood
                                  ? null
                                  : neighborhood.focusId === task.id
                                    ? "focus"
                                    : neighborhood.upstreamIds.has(task.id)
                                      ? "upstream"
                                      : neighborhood.downstreamIds.has(task.id)
                                        ? "downstream"
                                        : neighborhood.conflictIds.has(task.id)
                                          ? "conflict"
                                          : null;
                                const dimmed = neighborhood !== null && relation === null;
                                const checkKey = selectionKey(pKey, task);
                                return (
                                  <MapTaskNode
                                    key={task.id}
                                    item={item}
                                    project={project}
                                    laneAccent={lane.accent}
                                    busyTasks={busyTasks}
                                    now={now}
                                    saving={saving}
                                    launching={launching}
                                    checked={selectedTasks.has(checkKey)}
                                    selected={selectedTaskId === task.id}
                                    relation={relation}
                                    dimmed={dimmed}
                                    paceDeltaMap={paceDeltaMap}
                                    hasLivePace={hasLivePace}
                                    paceOnly={paceOnly}
                                    showCategoryBadge={axis !== "category"}
                                    registerRef={registerRef}
                                    onHover={setHoveredTaskId}
                                    onSelect={() => onSelectTask(project, task)}
                                    onToggleCheck={() => onToggleCheck(checkKey)}
                                    onDecideStart={(approve) =>
                                      onDecideStart(project, task, approve)
                                    }
                                    activity={activityOf(project, task)}
                                    onStartNow={() => onStartNow(project, task)}
                                    onQueueAgain={() => onQueueAgain(project, task)}
                                  />
                                );
                              })}
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
                        {lane.items.map((item) => {
                          const task = item.task;
                          const relation = !neighborhood
                            ? null
                            : neighborhood.focusId === task.id
                              ? "focus"
                              : neighborhood.upstreamIds.has(task.id)
                                ? "upstream"
                                : neighborhood.downstreamIds.has(task.id)
                                  ? "downstream"
                                  : neighborhood.conflictIds.has(task.id)
                                    ? "conflict"
                                    : null;
                          const dimmed = neighborhood !== null && relation === null;
                          const checkKey = selectionKey(pKey, task);
                          return (
                            <MapTaskNode
                              key={task.id}
                              item={item}
                              project={project}
                              laneAccent={lane.accent}
                              busyTasks={busyTasks}
                              now={now}
                              saving={saving}
                              launching={launching}
                              checked={selectedTasks.has(checkKey)}
                              selected={selectedTaskId === task.id}
                              relation={relation}
                              dimmed={dimmed}
                              paceDeltaMap={paceDeltaMap}
                              hasLivePace={hasLivePace}
                              paceOnly={paceOnly}
                              showCategoryBadge={axis !== "category"}
                              registerRef={registerRef}
                              onHover={setHoveredTaskId}
                              onSelect={() => onSelectTask(project, task)}
                              onToggleCheck={() => onToggleCheck(checkKey)}
                              onDecideStart={(approve) => onDecideStart(project, task, approve)}
                              activity={activityOf(project, task)}
                              onStartNow={() => onStartNow(project, task)}
                              onQueueAgain={() => onQueueAgain(project, task)}
                            />
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export function TaskDependencyMap({
  projects,
  docsByProject,
  matchesFilter,
  axis,
  sortKey,
  sortDir,
  showConflicts,
  selectedInspectorKey,
  selectedTasks,
  busyTasks,
  now,
  saving,
  launching,
  paceDeltaMap,
  hasLivePace,
  paceOnly,
  preferredModel,
  onSelectTask,
  onToggleCheck,
  onDecideStart,
  activityOf,
  onStartNow,
  onQueueAgain,
  onQuickQueueLane,
  onAskPmCategory,
  onSyncToPm,
}: {
  readonly projects: readonly EnvironmentProject[];
  readonly docsByProject: Readonly<Record<string, ProjectRoadmapDocument>>;
  readonly matchesFilter: (
    task: RoadmapTask,
    projectName: string,
    milestoneTitle: string,
  ) => boolean;
  readonly axis: MapLaneAxis;
  readonly sortKey: TaskSortKey;
  readonly sortDir: TaskSortDirection;
  readonly showConflicts: boolean;
  readonly selectedInspectorKey: string | null;
  readonly selectedTasks: ReadonlySet<string>;
  readonly busyTasks: readonly RoadmapTask[];
  readonly now: number;
  readonly saving: boolean;
  readonly launching: boolean;
  readonly paceDeltaMap: Readonly<Record<string, number>>;
  readonly hasLivePace: boolean;
  readonly paceOnly: boolean;
  readonly preferredModel: RoadmapModelKey | "auto";
  readonly onSelectTask: (project: EnvironmentProject, task: RoadmapTask) => void;
  readonly onToggleCheck: (key: string) => void;
  readonly onDecideStart: (
    project: EnvironmentProject,
    task: RoadmapTask,
    approve: boolean,
  ) => void;
  readonly activityOf: (project: EnvironmentProject, task: RoadmapTask) => string;
  readonly onStartNow: (project: EnvironmentProject, task: RoadmapTask) => void;
  readonly onQueueAgain: (project: EnvironmentProject, task: RoadmapTask) => void;
  readonly onQuickQueueLane: (project: EnvironmentProject, tasks: RoadmapTask[]) => void;
  readonly onAskPmCategory: (project: EnvironmentProject, category: string) => void;
  readonly onSyncToPm: (project: EnvironmentProject, doc: ProjectRoadmapDocument) => void;
}) {
  const projectGraphs = useMemo(() => {
    return projects
      .map((project) => {
        const pKey = `${project.environmentId}:${project.id}`;
        const doc = docsByProject[pKey];
        if (!doc) return null;
        const visibleEntries: {
          readonly task: RoadmapTask;
          readonly milestone: RoadmapMilestone;
        }[] = doc.milestones.flatMap((milestone) =>
          milestone.tasks
            .filter((t) => matchesFilter(t, `${project.title} ${doc.projectName}`, milestone.title))
            .map((task) => ({ task, milestone })),
        );
        if (visibleEntries.length === 0) return null;
        const graph = buildProjectDependencyGraph({
          milestones: doc.milestones,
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
        });
        return { project, pKey, doc, graph };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  }, [
    projects,
    docsByProject,
    matchesFilter,
    busyTasks,
    now,
    axis,
    sortKey,
    sortDir,
    paceDeltaMap,
    hasLivePace,
    paceOnly,
    preferredModel,
  ]);

  if (projectGraphs.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-border bg-card/20 py-14 text-center">
        <GitBranchIcon className="size-6 text-muted-foreground/60" />
        <div className="text-xs font-medium text-foreground">
          <T>No matching tasks</T>
        </div>
        <p className="max-w-sm text-3xs text-muted-foreground">
          <T>Try adjusting your status, model, or search filter above.</T>
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {projectGraphs.map(({ project, pKey, doc, graph }) => {
        const selectedTaskId = selectedInspectorKey?.startsWith(`${pKey}:`)
          ? selectedInspectorKey.slice(pKey.length + 1)
          : null;
        return (
          <ProjectDependencyCanvas
            key={pKey}
            project={project}
            doc={doc}
            graph={graph}
            showProjectHeader={projects.length > 1}
            projectTitle={project.title}
            showConflicts={showConflicts}
            selectedTaskId={selectedTaskId}
            selectedTasks={selectedTasks}
            busyTasks={busyTasks}
            now={now}
            saving={saving}
            launching={launching}
            paceDeltaMap={paceDeltaMap}
            hasLivePace={hasLivePace}
            paceOnly={paceOnly}
            axis={axis}
            onSelectTask={onSelectTask}
            onToggleCheck={onToggleCheck}
            onDecideStart={onDecideStart}
            activityOf={activityOf}
            onStartNow={onStartNow}
            onQueueAgain={onQueueAgain}
            onQuickQueueLane={onQuickQueueLane}
            onAskPmCategory={onAskPmCategory}
            onSyncToPm={onSyncToPm}
          />
        );
      })}
    </div>
  );
}
