import { useOpenThread, type EnvironmentProject } from "./roadmapHost";
import { openDecisions, phaseOf, startable } from "../../../shared/roadmap";
import type { RoadmapPlanStatus } from "../../../shared/roadmapIpc";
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
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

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

interface NodeBox {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly cx: number;
  readonly cy: number;
}

interface CubicGeometry {
  readonly kind: "cubic";
  readonly x0: number;
  readonly y0: number;
  readonly cx1: number;
  readonly cy1: number;
  readonly cx2: number;
  readonly cy2: number;
  readonly x3: number;
  readonly y3: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

interface QuadGeometry {
  readonly kind: "quad";
  readonly x0: number;
  readonly y0: number;
  readonly cx: number;
  readonly cy: number;
  readonly x2: number;
  readonly y2: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

interface CanvasEdge {
  readonly id: string;
  readonly edgeKind: "dependency" | "conflict";
  readonly depState?: TaskDependencyEdge["state"];
  readonly geom: CubicGeometry | QuadGeometry;
  readonly highlighted: boolean;
  readonly dimmed: boolean;
}

function dependencyCurveGeometry(from: NodeBox, to: NodeBox): CubicGeometry {
  let x0: number;
  let y0: number;
  let cx1: number;
  let cy1: number;
  let cx2: number;
  let cy2: number;
  let x3: number;
  let y3: number;
  // Standard left-to-right topological flow between wave columns.
  if (from.right <= to.left - 8) {
    const dx = to.left - from.right;
    const cp = Math.max(24, Math.min(84, dx * 0.46));
    x0 = from.right;
    y0 = from.cy;
    cx1 = from.right + cp;
    cy1 = from.cy;
    cx2 = to.left - cp;
    cy2 = to.cy;
    x3 = to.left;
    y3 = to.cy;
  } else if (Math.abs(from.cx - to.cx) < 40) {
    // Vertical fallback when nodes share a column (e.g. cycle fallback or narrow layout).
    const startY = from.cy < to.cy ? from.bottom : from.top;
    const endY = from.cy < to.cy ? to.top : to.bottom;
    const midY = (startY + endY) * 0.5;
    x0 = from.cx;
    y0 = startY;
    cx1 = from.cx;
    cy1 = midY;
    cx2 = to.cx;
    cy2 = midY;
    x3 = to.cx;
    y3 = endY;
  } else {
    // Gentle curved fallback across arbitrary positions.
    const midX = (from.cx + to.cx) * 0.5;
    x0 = from.right;
    y0 = from.cy;
    cx1 = midX;
    cy1 = from.cy;
    cx2 = midX;
    cy2 = to.cy;
    x3 = to.left;
    y3 = to.cy;
  }
  return {
    kind: "cubic",
    x0,
    y0,
    cx1,
    cy1,
    cx2,
    cy2,
    x3,
    y3,
    minX: Math.min(x0, cx1, cx2, x3),
    maxX: Math.max(x0, cx1, cx2, x3),
    minY: Math.min(y0, cy1, cy2, y3),
    maxY: Math.max(y0, cy1, cy2, y3),
  };
}

function conflictArcGeometry(a: NodeBox, b: NodeBox): QuadGeometry {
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
  return {
    kind: "quad",
    x0: x1,
    y0: y1,
    cx,
    cy,
    x2,
    y2,
    minX: Math.min(x1, cx, x2),
    maxX: Math.max(x1, cx, x2),
    minY: Math.min(y1, cy, y2),
    maxY: Math.max(y1, cy, y2),
  };
}

function resolveCssColor(style: CSSStyleDeclaration, varName: string, fallback: string, isRgbTriplet = false): string {
  const raw = style.getPropertyValue(varName).trim();
  if (!raw) return fallback;
  return isRgbTriplet ? `rgb(${raw})` : raw;
}

function findScrollAncestors(el: HTMLElement | null): HTMLElement[] {
  const out: HTMLElement[] = [];
  let node = el?.parentElement ?? null;
  while (node && node !== document.documentElement) {
    const st = window.getComputedStyle(node);
    const ox = st.overflowX;
    const oy = st.overflowY;
    if (ox === "auto" || ox === "scroll" || oy === "auto" || oy === "scroll") {
      out.push(node);
    }
    node = node.parentElement;
  }
  return out;
}

function boxesEqual(a: ReadonlyMap<string, NodeBox>, b: ReadonlyMap<string, NodeBox>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, ba] of a.entries()) {
    const bb = b.get(id);
    if (!bb) return false;
    if (
      Math.abs(ba.left - bb.left) > 0.5 ||
      Math.abs(ba.top - bb.top) > 0.5 ||
      Math.abs(ba.right - bb.right) > 0.5 ||
      Math.abs(ba.bottom - bb.bottom) > 0.5
    ) {
      return false;
    }
  }
  return true;
}

const VIEWPORT_OVERSCAN_PX = 160;
const VIEWPORT_CUSHION_MARGIN_PX = 20;
const EDGE_CULL_PAD_PX = 20;

interface DrawnWindow {
  vx: number;
  vy: number;
  vw: number;
  vh: number;
  edgesRef: readonly CanvasEdge[] | null;
}

function drawEdgeLayer(
  canvas: HTMLCanvasElement | null,
  edges: readonly CanvasEdge[],
  vx: number,
  vy: number,
  vw: number,
  vh: number,
  dpr: number,
  colors: { accent: string; primary: string; muted: string },
) {
  if (!canvas) return;
  if (edges.length === 0 || vw <= 0 || vh <= 0) {
    if (canvas.style.display !== "none") canvas.style.display = "none";
    if (canvas.width !== 0) canvas.width = 0;
    if (canvas.height !== 0) canvas.height = 0;
    return;
  }

  const pixelW = Math.max(1, Math.round(vw * dpr));
  const pixelH = Math.max(1, Math.round(vh * dpr));
  if (canvas.width !== pixelW) canvas.width = pixelW;
  if (canvas.height !== pixelH) canvas.height = pixelH;
  if (canvas.style.display !== "block") canvas.style.display = "block";
  const cssW = `${vw}px`;
  const cssH = `${vh}px`;
  if (canvas.style.width !== cssW) canvas.style.width = cssW;
  if (canvas.style.height !== cssH) canvas.style.height = cssH;
  const xform = `translate3d(${vx}px, ${vy}px, 0)`;
  if (canvas.style.transform !== xform) canvas.style.transform = xform;

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.setTransform(dpr, 0, 0, dpr, -vx * dpr, -vy * dpr);
  ctx.clearRect(vx, vy, vw, vh);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const cullLeft = vx - EDGE_CULL_PAD_PX;
  const cullTop = vy - EDGE_CULL_PAD_PX;
  const cullRight = vx + vw + EDGE_CULL_PAD_PX;
  const cullBottom = vy + vh + EDGE_CULL_PAD_PX;

  for (const edge of edges) {
    const g = edge.geom;
    if (g.maxX < cullLeft || g.minX > cullRight || g.maxY < cullTop || g.minY > cullBottom) {
      continue;
    }

    if (edge.edgeKind === "conflict") {
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = edge.highlighted ? 2.1 : 1.35;
      ctx.globalAlpha = edge.dimmed ? 0.06 : edge.highlighted ? 0.92 : 0.34;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      const q = g as QuadGeometry;
      ctx.moveTo(q.x0, q.y0);
      ctx.quadraticCurveTo(q.cx, q.cy, q.x2, q.y2);
      ctx.stroke();
      continue;
    }

    const color =
      edge.depState === "active"
        ? colors.accent
        : edge.depState === "satisfied"
          ? "#10b981"
          : edge.highlighted
            ? colors.primary
            : colors.muted;
    const width = edge.highlighted ? 2.35 : edge.depState === "active" ? 2 : 1.5;
    const alpha = edge.dimmed
      ? 0.08
      : edge.highlighted
        ? 0.95
        : edge.depState === "active"
          ? 0.8
          : edge.depState === "satisfied"
            ? 0.42
            : 0.36;

    const c = g as CubicGeometry;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width;
    ctx.globalAlpha = alpha;
    ctx.setLineDash(edge.depState === "active" ? [6, 4] : []);
    ctx.beginPath();
    ctx.moveTo(c.x0, c.y0);
    ctx.bezierCurveTo(c.cx1, c.cy1, c.cx2, c.cy2, c.x3, c.y3);
    ctx.stroke();

    // Arrowhead at (x3, y3) oriented along end tangent.
    let tx = c.x3 - c.cx2;
    let ty = c.y3 - c.cy2;
    if (Math.hypot(tx, ty) < 0.01) {
      tx = c.x3 - c.cx1;
      ty = c.y3 - c.cy1;
    }
    if (Math.hypot(tx, ty) < 0.01) {
      tx = c.x3 - c.x0;
      ty = c.y3 - c.y0;
    }
    const len = Math.hypot(tx, ty) || 1;
    const ux = tx / len;
    const uy = ty / len;
    const headLen = edge.highlighted || edge.depState === "active" ? 8.5 : 7.5;
    const headHalfW = headLen * 0.44;
    const bx = c.x3 - ux * headLen;
    const by = c.y3 - uy * headLen;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(c.x3, c.y3);
    ctx.lineTo(bx - uy * headHalfW, by + ux * headHalfW);
    ctx.lineTo(bx + uy * headHalfW, by - ux * headHalfW);
    ctx.closePath();
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
}

function StatusGlyph({ status }: { readonly status: RoadmapTask["status"] }) {
  if (status === "done") return <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />;
  if (status === "in-progress") return <CircleDotIcon className="size-3.5 shrink-0 text-info" />;
  return <CircleIcon className="size-3.5 shrink-0 text-muted-foreground" />;
}

interface MapTaskNodeProps {
  readonly item: MapTaskItem;
  readonly project: EnvironmentProject;
  readonly laneAccent: string;
  readonly checkKey: string;
  readonly live: boolean;
  readonly now: number;
  readonly saving: boolean;
  readonly launching: boolean;
  readonly checked: boolean;
  readonly selected: boolean;
  readonly relation: "focus" | "upstream" | "downstream" | "conflict" | null;
  readonly modelDelta: number;
  readonly abovePace: boolean;
  readonly hasLivePace: boolean;
  readonly paceOnly: boolean;
  readonly showCategoryBadge: boolean;
  readonly planStatus: RoadmapPlanStatus | null;
  readonly registerRef: (taskId: string, el: HTMLElement | null) => void;
  readonly onHover: (taskId: string | null) => void;
  readonly onSelectTask: (project: EnvironmentProject, task: RoadmapTask) => void;
  readonly onToggleCheck: (key: string) => void;
  readonly onDecideStart: (
    project: EnvironmentProject,
    task: RoadmapTask,
    approve: boolean,
  ) => void;
  /** What the task's own chat is doing ("missing" without one). */
  readonly activity: string;
  readonly onStartNow: (project: EnvironmentProject, task: RoadmapTask) => void;
  readonly onQueueAgain: (project: EnvironmentProject, task: RoadmapTask) => void;
}

const MapTaskNode = React.memo(function MapTaskNode({
  item,
  project,
  laneAccent,
  checkKey,
  live,
  now,
  saving,
  launching,
  checked,
  selected,
  relation,
  modelDelta,
  abovePace,
  hasLivePace,
  paceOnly,
  showCategoryBadge,
  planStatus,
  registerRef,
  onHover,
  onSelectTask,
  onToggleCheck,
  onDecideStart,
  activity,
  onStartNow,
  onQueueAgain,
}: MapTaskNodeProps) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThread();
  const { task } = item;

  const phase = phaseOf(task);
  const autoQueued = scheduled(task, now);
  const pendingDecisions = openDecisions(task);
  const editable = task.status === "todo" && !live;
  const issue = autoStartIssue(task);
  const startKind = startable(task, activity);
  const startIssue = startNowIssue(task);
  const planHold = planHoldText(planStatus);
  // Its chat stopped without the task moving on: it may be finished, so offer the chat, not a new start.
  const maybeFinished = phase === "running" && activity === "completed";
  const handleStartNow = () => onStartNow(project, task);
  const handleSelect = () => onSelectTask(project, task);
  const handleToggle = () => onToggleCheck(checkKey);
  const handleQueueAgain = () => onQueueAgain(project, task);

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
      onClick={handleStartNow}
      className="h-6 px-2"
    >
      <PlayIcon className="size-3" />
      <T>Start now</T>
    </Button>
  );
  const modelSpec = ROADMAP_MODELS[task.model];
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
  const setNodeRef = useCallback(
    (el: HTMLElement | null) => registerRef(task.id, el),
    [registerRef, task.id],
  );
  const handleMouseEnter = useCallback(() => onHover(task.id), [onHover, task.id]);
  const handleMouseLeave = useCallback(() => onHover(null), [onHover]);

  return (
    <div
      ref={setNodeRef}
      data-task-node-id={task.id}
      data-relation={relation ?? undefined}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      className={cn(
        "group relative z-10 flex flex-col justify-between gap-2 rounded-xl border bg-background p-2.5 shadow-2xs transition-[opacity,border-color,background-color] duration-150",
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
        task.status === "done" && !live && "opacity-60",
      )}
      style={{
        borderLeftWidth: "3px",
        borderLeftColor: pendingDecisions.length > 0 ? "#f59e0b" : live ? "var(--accent)" : laneAccent,
      }}
    >
      {/* Physical Left / Right Connection Ports for Arrows */}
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
              onChange={handleToggle}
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
        onClick={handleSelect}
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

      {planStatus ? <PlanUpdateNotice project={project} task={task} /> : null}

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
            <Button size="xs" variant="secondary" onClick={handleSelect} className="h-6 px-2">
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
                onClick={handleQueueAgain}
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
                  onClick={() => onDecideStart(project, task, false)}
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
                  onClick={() => onDecideStart(project, task, true)}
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
});

const ProjectDependencyCanvas = React.memo(function ProjectDependencyCanvas({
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
  const planStatusLookup = usePlanStatusOf();
  const pKey = `${project.environmentId}:${project.id}`;
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const restCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const focusCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const nodeRefs = useRef(new Map<string, HTMLElement>());
  const nodeBoxesRef = useRef<Map<string, NodeBox>>(new Map());
  const canvasSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const colorsRef = useRef<{ accent: string; primary: string; muted: string } | null>(null);
  const drawnRestRef = useRef<DrawnWindow>({ vx: 0, vy: 0, vw: 0, vh: 0, edgesRef: null });
  const drawnFocusRef = useRef<DrawnWindow>({ vx: 0, vy: 0, vw: 0, vh: 0, edgesRef: null });
  const scrollAncestorsRef = useRef<HTMLElement[]>([]);
  const drawRafRef = useRef<number | null>(null);
  const measureRafRef = useRef<number | null>(null);

  const [hoveredTaskId, setHoveredTaskId] = useState<string | null>(null);
  const [collapsedLanes, setCollapsedLanes] = useState<ReadonlySet<string>>(() => new Set());

  const busySet = useMemo(() => new Set(busyTasks), [busyTasks]);

  const registerRef = useCallback((taskId: string, el: HTMLElement | null) => {
    if (el) nodeRefs.current.set(taskId, el);
    else nodeRefs.current.delete(taskId);
  }, []);

  const toggleLane = useCallback((laneId: string) => {
    setCollapsedLanes((prev) => {
      const next = new Set(prev);
      if (next.has(laneId)) next.delete(laneId);
      else next.add(laneId);
      return next;
    });
  }, []);

  const activeFocusId =
    hoveredTaskId ?? (selectedTaskId && graph.itemById.has(selectedTaskId) ? selectedTaskId : null);

  const neighborhood = useMemo(
    () =>
      activeFocusId
        ? computeTaskNeighborhood(activeFocusId, graph.dependencyEdges, graph.conflictEdges)
        : null,
    [activeFocusId, graph.dependencyEdges, graph.conflictEdges],
  );

  // Latest render parameters kept in a ref so scroll/resize rAF draws never capture stale state.
  const drawStateRef = useRef({
    graph,
    neighborhood,
    showConflicts,
  });
  drawStateRef.current = { graph, neighborhood, showConflicts };

  const cachedEdgesRef = useRef<{
    boxes: Map<string, NodeBox>;
    graph: ProjectDependencyGraph;
    neighborhood: ReturnType<typeof computeTaskNeighborhood> | null;
    showConflicts: boolean;
    resting: CanvasEdge[];
    highlighted: CanvasEdge[];
  } | null>(null);

  const computeEdgesIfNeeded = useCallback(() => {
    const boxes = nodeBoxesRef.current;
    const { graph: g, neighborhood: hood, showConflicts: conflicts } = drawStateRef.current;
    const prev = cachedEdgesRef.current;
    if (
      prev &&
      prev.boxes === boxes &&
      prev.graph === g &&
      prev.neighborhood === hood &&
      prev.showConflicts === conflicts
    ) {
      return prev;
    }

    const resting: CanvasEdge[] = [];
    const highlighted: CanvasEdge[] = [];

    for (const edge of g.dependencyEdges) {
      const from = boxes.get(edge.fromId);
      const to = boxes.get(edge.toId);
      if (!from || !to) continue;
      const isHighlighted = hood ? hood.highlightedDepEdgeIds.has(edge.id) : false;
      const item: CanvasEdge = {
        id: edge.id,
        edgeKind: "dependency",
        depState: edge.state,
        geom: dependencyCurveGeometry(from, to),
        highlighted: isHighlighted,
        dimmed: hood !== null && !isHighlighted,
      };
      if (isHighlighted) highlighted.push(item);
      else resting.push(item);
    }

    for (const edge of g.conflictEdges) {
      const isHighlighted = hood ? hood.highlightedConflictEdgeIds.has(edge.id) : false;
      if (!conflicts && !isHighlighted) continue;
      const a = boxes.get(edge.aId);
      const b = boxes.get(edge.bId);
      if (!a || !b) continue;
      const item: CanvasEdge = {
        id: edge.id,
        edgeKind: "conflict",
        geom: conflictArcGeometry(a, b),
        highlighted: isHighlighted,
        dimmed: hood !== null && !isHighlighted,
      };
      if (isHighlighted) highlighted.push(item);
      else resting.push(item);
    }

    const next = { boxes, graph: g, neighborhood: hood, showConflicts: conflicts, resting, highlighted };
    cachedEdgesRef.current = next;
    return next;
  }, []);

  const refreshColors = useCallback((container: HTMLElement) => {
    const style = window.getComputedStyle(container);
    colorsRef.current = {
      accent: resolveCssColor(style, "--accent", "#38bdf8"),
      primary: resolveCssColor(style, "--rm-primary", "#38bdf8", true),
      muted: resolveCssColor(style, "--rm-muted-foreground", "#94a3b8", true),
    };
  }, []);

  const drawEdgesNow = useCallback(
    (forceRedraw = false) => {
      const container = canvasRef.current;
      if (!container) return;
      const size = canvasSizeRef.current;
      if (size.width <= 0 || size.height <= 0) {
        drawEdgeLayer(restCanvasRef.current, [], 0, 0, 0, 0, 1, { accent: "", primary: "", muted: "" });
        drawEdgeLayer(focusCanvasRef.current, [], 0, 0, 0, 0, 1, { accent: "", primary: "", muted: "" });
        drawnRestRef.current.edgesRef = null;
        drawnFocusRef.current.edgesRef = null;
        return;
      }

      const { resting, highlighted } = computeEdgesIfNeeded();
      if (resting.length === 0 && highlighted.length === 0) {
        drawEdgeLayer(restCanvasRef.current, [], 0, 0, 0, 0, 1, { accent: "", primary: "", muted: "" });
        drawEdgeLayer(focusCanvasRef.current, [], 0, 0, 0, 0, 1, { accent: "", primary: "", muted: "" });
        drawnRestRef.current.edgesRef = null;
        drawnFocusRef.current.edgesRef = null;
        return;
      }

      // Compute visible viewport of `container` clipped by all scroll ancestors + window.
      const cRect = container.getBoundingClientRect();
      let visLeft = 0;
      let visTop = 0;
      let visRight = window.innerWidth;
      let visBottom = window.innerHeight;
      for (const scroller of scrollAncestorsRef.current) {
        if (!scroller.isConnected) continue;
        const sRect = scroller.getBoundingClientRect();
        if (sRect.left > visLeft) visLeft = sRect.left;
        if (sRect.top > visTop) visTop = sRect.top;
        if (sRect.right < visRight) visRight = sRect.right;
        if (sRect.bottom < visBottom) visBottom = sRect.bottom;
      }

      const localLeft = Math.max(0, visLeft - cRect.left);
      const localTop = Math.max(0, visTop - cRect.top);
      const localRight = Math.min(size.width, visRight - cRect.left);
      const localBottom = Math.min(size.height, visBottom - cRect.top);

      if (localRight <= localLeft || localBottom <= localTop) {
        // Entire project canvas is scrolled offscreen: hide without reallocating unless needed.
        if (drawnRestRef.current.vw !== 0) {
          drawEdgeLayer(restCanvasRef.current, [], 0, 0, 0, 0, 1, { accent: "", primary: "", muted: "" });
          drawnRestRef.current = { vx: 0, vy: 0, vw: 0, vh: 0, edgesRef: null };
        }
        if (drawnFocusRef.current.vw !== 0) {
          drawEdgeLayer(focusCanvasRef.current, [], 0, 0, 0, 0, 1, { accent: "", primary: "", muted: "" });
          drawnFocusRef.current = { vx: 0, vy: 0, vw: 0, vh: 0, edgesRef: null };
        }
        return;
      }

      const coversViewport = (d: DrawnWindow, edgesArr: readonly CanvasEdge[]): boolean => {
        if (d.edgesRef !== edgesArr || d.vw <= 0 || d.vh <= 0) return false;
        const needLeft = Math.max(0, localLeft - VIEWPORT_CUSHION_MARGIN_PX);
        const needTop = Math.max(0, localTop - VIEWPORT_CUSHION_MARGIN_PX);
        const needRight = Math.min(size.width, localRight + VIEWPORT_CUSHION_MARGIN_PX);
        const needBottom = Math.min(size.height, localBottom + VIEWPORT_CUSHION_MARGIN_PX);
        return (
          d.vx <= needLeft &&
          d.vy <= needTop &&
          d.vx + d.vw >= needRight &&
          d.vy + d.vh >= needBottom
        );
      };

      const restOk = !forceRedraw && (resting.length === 0 ? drawnRestRef.current.vw === 0 : coversViewport(drawnRestRef.current, resting));
      const focusOk = !forceRedraw && (highlighted.length === 0 ? drawnFocusRef.current.vw === 0 : coversViewport(drawnFocusRef.current, highlighted));
      if (restOk && focusOk) return;

      // Keep canvas buffer size constant across scrolling by clamping window size to
      // viewport + 2*overscan (bounded by total container size) and sliding (vx, vy) inside bounds.
      const availW = Math.ceil(size.width);
      const availH = Math.ceil(size.height);
      const visibleW = Math.ceil(visRight - visLeft);
      const visibleH = Math.ceil(visBottom - visTop);
      const vw = Math.max(0, Math.min(availW, visibleW + VIEWPORT_OVERSCAN_PX * 2));
      const vh = Math.max(0, Math.min(availH, visibleH + VIEWPORT_OVERSCAN_PX * 2));
      const vx = Math.max(0, Math.min(availW - vw, Math.floor(localLeft - VIEWPORT_OVERSCAN_PX)));
      const vy = Math.max(0, Math.min(availH - vh, Math.floor(localTop - VIEWPORT_OVERSCAN_PX)));

      if (!colorsRef.current) refreshColors(container);
      const colors = colorsRef.current!;
      const dpr = Math.min(2, window.devicePixelRatio || 1);

      if (!restOk) {
        drawEdgeLayer(restCanvasRef.current, resting, vx, vy, vw, vh, dpr, colors);
        drawnRestRef.current =
          resting.length > 0 ? { vx, vy, vw, vh, edgesRef: resting } : { vx: 0, vy: 0, vw: 0, vh: 0, edgesRef: null };
      }
      if (!focusOk) {
        drawEdgeLayer(focusCanvasRef.current, highlighted, vx, vy, vw, vh, dpr, colors);
        drawnFocusRef.current =
          highlighted.length > 0
            ? { vx, vy, vw, vh, edgesRef: highlighted }
            : { vx: 0, vy: 0, vw: 0, vh: 0, edgesRef: null };
      }
    },
    [computeEdgesIfNeeded, refreshColors],
  );

  const scheduleDraw = useCallback(() => {
    if (drawRafRef.current !== null) return;
    drawRafRef.current = window.requestAnimationFrame(() => {
      drawRafRef.current = null;
      drawEdgesNow(false);
    });
  }, [drawEdgesNow]);

  const measurePositions = useCallback(() => {
    const container = canvasRef.current;
    if (!container) return;
    refreshColors(container);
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

    const prevSize = canvasSizeRef.current;
    const sizeChanged =
      Math.abs(prevSize.width - containerRect.width) > 0.5 ||
      Math.abs(prevSize.height - containerRect.height) > 0.5;
    const boxesChanged = !boxesEqual(nodeBoxesRef.current, nextBoxes);

    if (sizeChanged) {
      canvasSizeRef.current = { width: containerRect.width, height: containerRect.height };
    }
    if (boxesChanged) {
      nodeBoxesRef.current = nextBoxes;
      cachedEdgesRef.current = null;
    }
    if (sizeChanged || boxesChanged || drawnRestRef.current.edgesRef === null) {
      drawEdgesNow(true);
    }
  }, [drawEdgesNow, refreshColors]);

  // Mount-only ResizeObserver & scroll listeners: never recreated in a state loop.
  useEffect(() => {
    const container = canvasRef.current;
    if (!container) return;

    const ancestors = findScrollAncestors(container);
    scrollAncestorsRef.current = ancestors;

    const onScroll = () => scheduleDraw();
    for (const scroller of ancestors) {
      scroller.addEventListener("scroll", onScroll, { passive: true });
    }
    window.addEventListener("resize", onScroll, { passive: true });

    let lastW = container.offsetWidth;
    let lastH = container.offsetHeight;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const w = entry ? entry.contentRect.width : container.offsetWidth;
      const h = entry ? entry.contentRect.height : container.offsetHeight;
      if (Math.abs(w - lastW) <= 0.5 && Math.abs(h - lastH) <= 0.5) return;
      lastW = w;
      lastH = h;
      if (measureRafRef.current !== null) return;
      measureRafRef.current = window.requestAnimationFrame(() => {
        measureRafRef.current = null;
        measurePositions();
      });
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      for (const scroller of ancestors) {
        scroller.removeEventListener("scroll", onScroll);
      }
      window.removeEventListener("resize", onScroll);
      if (drawRafRef.current !== null) {
        window.cancelAnimationFrame(drawRafRef.current);
        drawRafRef.current = null;
      }
      if (measureRafRef.current !== null) {
        window.cancelAnimationFrame(measureRafRef.current);
        measureRafRef.current = null;
      }
    };
  }, [measurePositions, scheduleDraw]);

  // Measure node positions only when graph topology, collapsed lanes, or lane axis changes.
  useLayoutEffect(() => {
    if (measureRafRef.current !== null) {
      window.cancelAnimationFrame(measureRafRef.current);
    }
    measureRafRef.current = window.requestAnimationFrame(() => {
      measureRafRef.current = null;
      measurePositions();
    });
  }, [graph, collapsedLanes, axis, measurePositions]);

  // Redraw canvas layers immediately when hover/selection/conflicts toggle changes (no layout read!).
  useLayoutEffect(() => {
    drawEdgesNow(false);
  }, [neighborhood, showConflicts, drawEdgesNow]);

  const waveIndices = useMemo(
    () => Array.from({ length: graph.maxWave + 1 }, (_, i) => i),
    [graph.maxWave],
  );

  // Pre-group each multi-wave lane's items by wave index once per graph change.
  const laneColumnsByLaneId = useMemo(() => {
    const out = new Map<string, readonly (readonly MapTaskItem[])[]>();
    if (graph.maxWave <= 0) return out;
    for (const lane of graph.lanes) {
      if (!lane.hasMultiWave) continue;
      const cols: MapTaskItem[][] = Array.from({ length: graph.maxWave + 1 }, () => []);
      for (const item of lane.items) {
        const bucket = cols[item.wave];
        if (bucket) bucket.push(item);
      }
      out.set(lane.id, cols);
    }
    return out;
  }, [graph]);

  const hasFocus = neighborhood !== null;

  const renderNode = (item: MapTaskItem, laneAccent: string) => {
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
    const checkKey = selectionKey(pKey, task);
    const modelDelta = Math.round(paceDeltaMap[task.model] ?? 0);
    const abovePace = isModelAbovePaceTarget(task.model, paceDeltaMap, hasLivePace);
    return (
      <MapTaskNode
        key={task.id}
        item={item}
        project={project}
        laneAccent={laneAccent}
        checkKey={checkKey}
        live={busySet.has(task)}
        now={now}
        saving={saving}
        launching={launching}
        checked={selectedTasks.has(checkKey)}
        selected={selectedTaskId === task.id}
        relation={relation}
        modelDelta={modelDelta}
        abovePace={abovePace}
        hasLivePace={hasLivePace}
        paceOnly={paceOnly}
        showCategoryBadge={axis !== "category"}
        planStatus={planStatusLookup(project, task)}
        registerRef={registerRef}
        onHover={setHoveredTaskId}
        onSelectTask={onSelectTask}
        onToggleCheck={onToggleCheck}
        onDecideStart={onDecideStart}
        activity={activityOf(project, task)}
        onStartNow={onStartNow}
        onQueueAgain={onQueueAgain}
      />
    );
  };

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
        <div className="overflow-x-auto composited-scroll pb-0.5">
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

      {/* Scrollable Interactive Dependency Canvas + Viewport-Culled Canvas Edge Layers */}
      <div className="overflow-x-auto composited-scroll pb-1">
        <div
          ref={canvasRef}
          data-has-focus={hasFocus ? "true" : undefined}
          className="roadmap-canvas relative min-w-fit space-y-3"
        >
          {/* Resting Edges Layer (viewport-sized canvas above lane surfaces, behind task cards) */}
          <canvas
            ref={restCanvasRef}
            aria-hidden
            className="pointer-events-none absolute top-0 left-0 z-[5]"
            style={{ display: "none" }}
          />

          {/* Highlighted Focus Edges Layer (viewport-sized canvas above cards on hover/selection) */}
          <canvas
            ref={focusCanvasRef}
            aria-hidden
            className="pointer-events-none absolute top-0 left-0 z-20"
            style={{ display: "none" }}
          />

          {/* Category / Milestone Swimlanes */}
          {graph.lanes.map((lane) => {
            const isCollapsed = collapsedLanes.has(lane.id);
            const pct =
              lane.totalCount > 0 ? Math.round((lane.doneCount / lane.totalCount) * 100) : 0;
            const waveCols = laneColumnsByLaneId.get(lane.id);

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
                    {waveCols ? (
                      <div
                        className="grid items-start gap-x-9 gap-y-2.5"
                        style={{
                          gridTemplateColumns: `repeat(${graph.maxWave + 1}, minmax(225px, 1fr))`,
                        }}
                      >
                        {waveCols.map((colItems, wave) => (
                          <div key={wave} className="flex flex-col gap-2.5">
                            {colItems.map((item) => renderNode(item, lane.accent))}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
                        {lane.items.map((item) => renderNode(item, lane.accent))}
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
});

export const TaskDependencyMap = React.memo(function TaskDependencyMap({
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
});
