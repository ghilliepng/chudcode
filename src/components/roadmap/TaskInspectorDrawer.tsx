import { useState } from "react";
import { useOpenThread, useRoadmapHost, type EnvironmentProject } from "./roadmapHost";
import { holdReason, openDecisions, phaseOf, type Job } from "../../../shared/roadmap";
import { formatPrStateLabel } from "../../../shared/gitActions";
import { T, useGT, Var } from "./i18n";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  CircleDotIcon,
  CircleIcon,
  ExternalLinkIcon,
  FolderIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  Link2Icon,
  PlusIcon,
  RefreshCwIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";

import { cn, toastManager } from "./ui";
import { Button } from "./ui";
import { ScrollArea } from "./ui";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "./ui";
import { TaskDecisionsBlock } from "./DesignDecisionsPanel";
import { PlanUpdateNotice, planHoldText, usePlanStatusOf } from "./PlanUpdateNotice";
import {
  categoryAccentColor,
  formatPriority,
  inferTaskCategory,
  scheduled,
  type RoadmapMilestone,
  type RoadmapModelKey,
  type RoadmapTask,
  type TriageDecision,
} from "./roadmapDashboard.logic";
import { TaskActions, type RunSettings } from "./TaskActions";
import { detectTaskConflict, wouldCreateDependencyCycle } from "./taskDependencyGraph.logic";
import { WorkflowPanel } from "./WorkflowPanel";

function TaskStatusDot({
  status,
  live,
}: {
  readonly status: RoadmapTask["status"];
  readonly live: boolean;
}) {
  if (live || status === "in-progress") {
    return <CircleDotIcon className="size-3 shrink-0 text-info" />;
  }
  if (status === "done") {
    return <CheckCircle2Icon className="size-3 shrink-0 text-success" />;
  }
  return <CircleIcon className="size-3 shrink-0 text-muted-foreground" />;
}

export function TaskInspectorDrawer({
  open,
  onOpenChange,
  project,
  milestone,
  task,
  allProjectTasks,
  busyTasks,
  now,
  saving,
  launching,
  activityLabel,
  startKind,
  onStartNow,
  onQueueAgain,
  admissionReason,
  quotaMap,
  availableModels,
  onJumpToTask,
  onChangeTask,
  onAnswerDecision,
  onUpdateSettings,
  onTriage,
  onDecideStart,
  onKickOff,
  onAskPm,
  onRemove,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly project: EnvironmentProject | null;
  readonly milestone: RoadmapMilestone | null;
  readonly task: RoadmapTask | null;
  readonly allProjectTasks: readonly RoadmapTask[];
  readonly busyTasks: readonly RoadmapTask[];
  readonly now: number;
  readonly saving: boolean;
  readonly launching: boolean;
  readonly activityLabel: string;
  /** Whether it can be started or queued now ("again": its last chat is gone or stopped). */
  readonly startKind: "new" | "again" | null;
  readonly onStartNow: () => void;
  readonly onQueueAgain: () => void;
  readonly admissionReason: string | null;
  readonly quotaMap: Record<string, number>;
  readonly availableModels?: readonly RoadmapModelKey[];
  readonly onJumpToTask: (project: EnvironmentProject, task: RoadmapTask) => void;
  readonly onChangeTask: (fn: (job: Job) => void) => Promise<void>;
  readonly onAnswerDecision: (
    decisionId: string,
    answer: string,
    typed: boolean,
  ) => Promise<boolean>;
  readonly onUpdateSettings: (patch: RunSettings) => Promise<boolean>;
  readonly onTriage: (decision: TriageDecision) => void;
  readonly onDecideStart: (approve: boolean) => void;
  readonly onKickOff: () => void;
  readonly onAskPm: () => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const host = useRoadmapHost();
  const openThread = useOpenThread();
  const planStatusOf = usePlanStatusOf();
  const [refreshingPr, setRefreshingPr] = useState(false);

  if (!project || !milestone || !task) {
    return <Sheet open={false} onOpenChange={onOpenChange} />;
  }

  const live = busyTasks.includes(task);
  const phase = phaseOf(task);
  const collaborativePr = project.gitWorkflowMode === "collaborative-pr";
  const autoQueued = scheduled(task, now);
  const editable = task.status === "todo" && !live;
  const hold = holdReason(task, allProjectTasks, busyTasks);
  const planHold = planHoldText(planStatusOf(project, task));
  const category = inferTaskCategory(task, milestone.title);
  const catColor = categoryAccentColor(category);
  const pendingDecisions = openDecisions(task);
  const prio = Math.round(task.priority ?? 0);
  const byId = new Map(allProjectTasks.map((t) => [t.id, t]));
  const busyIdSet = new Set(busyTasks.map((t) => t.id));

  const upstreamIds = [...new Set((task.dependsOn ?? []).map((id) => id.trim()).filter(Boolean))];
  const downstreamTasks = allProjectTasks.filter((other) => other.dependsOn?.includes(task.id));

  const explicitConflicts = [
    ...new Set((task.conflicts ?? []).map((id) => id.trim()).filter(Boolean)),
  ];
  const inferredConflicts = allProjectTasks
    .filter((other) => other.id !== task.id && !explicitConflicts.includes(other.id))
    .map((other) => ({ other, info: detectTaskConflict(task, other) }))
    .filter(
      (
        item,
      ): item is {
        readonly other: RoadmapTask;
        readonly info: NonNullable<ReturnType<typeof detectTaskConflict>>;
      } => item.info !== null,
    );

  const availablePrereqCandidates = allProjectTasks.filter(
    (other) =>
      other.id !== task.id &&
      !upstreamIds.includes(other.id) &&
      phaseOf(other) !== "rejected" &&
      !wouldCreateDependencyCycle(task.id, other.id, allProjectTasks),
  );

  const availableConflictCandidates = allProjectTasks.filter(
    (other) =>
      other.id !== task.id &&
      !explicitConflicts.includes(other.id) &&
      phaseOf(other) !== "rejected" &&
      other.status !== "done",
  );

  const addDependency = (depId: string) => {
    if (!editable || saving) return;
    void onChangeTask((job) => {
      const next = [...new Set([...(job.dependsOn ?? []), depId])];
      job.dependsOn = next;
    });
  };

  const removeDependency = (depId: string) => {
    if (!editable || saving) return;
    void onChangeTask((job) => {
      const next = (job.dependsOn ?? []).filter((id) => id !== depId);
      if (next.length > 0) job.dependsOn = next;
      else delete job.dependsOn;
    });
  };

  const addConflict = (conflictId: string) => {
    if (!editable || saving) return;
    void onChangeTask((job) => {
      const next = [...new Set([...(job.conflicts ?? []), conflictId])];
      job.conflicts = next;
    });
  };

  const removeConflict = (conflictId: string) => {
    if (!editable || saving) return;
    void onChangeTask((job) => {
      const next = (job.conflicts ?? []).filter((id) => id !== conflictId);
      if (next.length > 0) job.conflicts = next;
      else delete job.conflicts;
    });
  };

  const openLinkedThread = () => {
    if (!task.linkedThreadId) return;
    openThread(task.linkedThreadId);
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup side="right" variant="inset" className="max-w-xl overflow-hidden">
        <div
          className="border-b border-border/80"
          style={{ borderLeftWidth: "3px", borderLeftColor: catColor }}
        >
          <SheetHeader>
            <div className="flex flex-wrap items-center gap-1.5 pr-8">
              <span className="rounded bg-muted px-1.5 py-0.5 text-4xs font-medium text-muted-foreground">
                {project.title}
              </span>
              <span
                className={cn(
                  "rounded px-1.5 py-0.5 font-mono text-4xs font-semibold tabular-nums",
                  prio >= 2
                    ? "bg-warning-surface text-warning"
                    : prio === 1
                      ? "bg-foreground/10 text-foreground"
                      : "bg-muted text-muted-foreground",
                )}
              >
                {formatPriority(prio)}
              </span>
              <span className="font-mono text-xs font-semibold text-muted-foreground">
                {task.id}
              </span>
              <span
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-4xs font-medium capitalize text-foreground"
                style={{ backgroundColor: `color-mix(in oklab, ${catColor} 16%, transparent)` }}
              >
                <span
                  aria-hidden
                  className="size-1.5 rounded-full"
                  style={{ backgroundColor: catColor }}
                />
                {category}
              </span>
              {autoQueued ? (
                <span className="rounded border border-primary/35 bg-primary/15 px-1.5 py-0.5 text-4xs font-medium text-primary">
                  <T>Auto-queued</T>
                </span>
              ) : live || phase === "running" ? (
                <span className="rounded border border-info/35 bg-info/15 px-1.5 py-0.5 text-4xs font-medium text-info">
                  <T>Running</T>
                </span>
              ) : pendingDecisions.length > 0 ? (
                <span className="rounded border border-warning/40 bg-warning-surface px-1.5 py-0.5 text-4xs font-medium text-warning">
                  <T>
                    <Var>{pendingDecisions.length}</Var> decision
                  </T>
                </span>
              ) : phase === "awaiting remote review" ? (
                <span className="rounded border border-info/35 bg-info/15 px-1.5 py-0.5 text-4xs font-medium text-info">
                  <T>Awaiting remote review</T>
                </span>
              ) : (
                <span className="rounded border border-border bg-muted/60 px-1.5 py-0.5 text-4xs capitalize text-muted-foreground">
                  {phase}
                </span>
              )}
            </div>
            <SheetTitle>{task.title}</SheetTitle>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SheetDescription>{milestone.title}</SheetDescription>
              {task.linkedThreadId ? (
                <Button size="xs" variant="outline" onClick={openLinkedThread}>
                  <ArrowUpRightIcon className="size-3" />
                  <T>Open thread</T>
                </Button>
              ) : null}
            </div>
          </SheetHeader>
        </div>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <div className="space-y-4 p-5">
            {/* Summary / Prompt */}
            {task.prompt || task.summary ? (
              <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
                {task.prompt || task.summary}
              </p>
            ) : null}

            {/* Creative Decisions */}
            <TaskDecisionsBlock
              project={project}
              task={task}
              onAnswerDecision={onAnswerDecision}
            />

            {/* Pull Request / Collaborative Delivery Bar */}
            {(task.pullRequest ||
              (collaborativePr &&
                (phase === "ready to merge" || phase === "awaiting remote review"))) && (
              <div className="rounded-xl border border-info/30 bg-info/5 p-3 space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                    <GitPullRequestIcon className="size-3.5 text-info" />
                    {task.pullRequest ? (
                      <span>
                        {task.pullRequest.number ? `PR #${task.pullRequest.number}` : "Pull Request"}
                        {task.pullRequest.state
                          ? ` · ${formatPrStateLabel(task.pullRequest.state)}`
                          : ""}
                      </span>
                    ) : (
                      <T>Ready for Pull Request</T>
                    )}
                  </span>
                  {task.pullRequest?.baseBranch ? (
                    <span className="font-mono text-3xs text-muted-foreground">
                      {task.pullRequest.headBranch ? `${task.pullRequest.headBranch} → ` : "→ "}
                      {task.pullRequest.baseBranch}
                    </span>
                  ) : null}
                </div>

                {task.pullRequest ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {task.pullRequest.url.startsWith("https://") && (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => void window.commandDeck.openExternalUrl(task.pullRequest!.url)}
                      >
                        <ExternalLinkIcon className="size-3" />
                        <T>Open on GitHub</T>
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={refreshingPr}
                      onClick={async () => {
                        setRefreshingPr(true);
                        try {
                          const res = await window.commandDeck.roadmapRefreshTaskPr({
                            projectId: project.id,
                            taskId: task.id,
                          });
                          if (!res.ok) {
                            toastManager.add({
                              type: "warning",
                              title: gt`PR refresh failed`,
                              description: res.error,
                            });
                          } else {
                            toastManager.add({
                              type: res.phase === "done" ? "success" : "info",
                              title:
                                res.phase === "done"
                                  ? gt`PR merged — task marked done`
                                  : gt`PR status refreshed`,
                            });
                          }
                        } finally {
                          setRefreshingPr(false);
                        }
                      }}
                    >
                      <RefreshCwIcon className={cn("size-3", refreshingPr && "animate-spin")} />
                      <T>Refresh PR status</T>
                    </Button>
                    {task.pullRequest.state !== "merged" && task.pullRequest.state !== "closed" && (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() =>
                          host.openTaskGitAction({
                            projectId: project.id,
                            taskId: task.id,
                            taskTitle: task.title,
                            mode: "update-pr",
                          })
                        }
                      >
                        <UploadIcon className="size-3" />
                        <T>Update PR</T>
                      </Button>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-3xs text-muted-foreground">
                      <T>
                        Collaborative PR mode: review branch, base, and PR details before pushing.
                      </T>
                    </span>
                    <Button
                      size="xs"
                      variant="default"
                      disabled={saving || live}
                      onClick={() =>
                        host.openTaskGitAction({
                          projectId: project.id,
                          taskId: task.id,
                          taskTitle: task.title,
                          mode: "create-pr",
                        })
                      }
                    >
                      <GitPullRequestIcon className="size-3" />
                      <T>Create Pull Request</T>
                    </Button>
                  </div>
                )}
              </div>
            )}

            {/* Primary Controls (Model, Effort, Load, Priority, Triage, Prompt Editor, Queue) */}
            <div className="rounded-xl border border-border/80 bg-card/40 p-3">
              <PlanUpdateNotice project={project} task={task} className="mb-2" />
              <TaskActions
                task={task}
                now={now}
                pending={saving || launching}
                live={live}
                hold={hold ?? admissionReason}
                planHold={planHold}
                {...(availableModels ? { availableModels } : {})}
                update={onUpdateSettings}
                triage={onTriage}
                decide={onDecideStart}
                kickOff={onKickOff}
                startKind={startKind}
                startNow={onStartNow}
                queueAgain={onQueueAgain}
                ask={onAskPm}
                remove={() => {
                  onRemove();
                  onOpenChange(false);
                }}
              />
            </div>

            {/* Interactive Dependencies & Links Panel */}
            <div className="space-y-3 rounded-xl border border-border/80 bg-card/30 p-3.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Link2Icon className="size-3.5 text-primary" />
                <T>Dependencies &amp; Links</T>
              </div>

              {/* Upstream prerequisites */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1 text-3xs font-medium text-muted-foreground">
                    <GitBranchIcon className="size-3" />
                    <T>Depends on</T>
                  </span>
                  {editable && availablePrereqCandidates.length > 0 ? (
                    <Select
                      disabled={saving}
                      value=""
                      onValueChange={(value) => {
                        if (value) addDependency(value);
                      }}
                    >
                      <SelectTrigger
                        size="xs"
                        variant="ghost"
                        aria-label={gt`Add prerequisite task`}
                        className="h-6 w-auto min-w-0 px-1.5 text-3xs"
                      >
                        <SelectValue>
                          <span className="inline-flex items-center gap-1">
                            <PlusIcon className="size-3" />
                            <T>Add dependency</T>
                          </span>
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        {availablePrereqCandidates.map((cand) => (
                          <SelectItem key={cand.id} value={cand.id}>
                            <span className="font-mono text-3xs text-muted-foreground">
                              {cand.id}
                            </span>{" "}
                            <span className="truncate">{cand.title}</span>
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  ) : null}
                </div>

                {upstreamIds.length === 0 ? (
                  <p className="text-3xs text-muted-foreground/80">
                    <T>No prerequisites. Ready to run independently.</T>
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {upstreamIds.map((depId) => {
                      const depTask = byId.get(depId);
                      const depLive = depTask ? busyIdSet.has(depTask.id) : false;
                      return (
                        <div
                          key={depId}
                          className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-background/80 px-2 py-1 text-3xs"
                        >
                          {depTask ? (
                            <button
                              type="button"
                              onClick={() => onJumpToTask(project, depTask)}
                              className="inline-flex min-w-0 items-center gap-1 text-left hover:underline"
                            >
                              <TaskStatusDot status={depTask.status} live={depLive} />
                              <span className="shrink-0 font-mono font-semibold text-muted-foreground">
                                {depTask.id}
                              </span>
                              <span className="max-w-44 truncate text-foreground">
                                {depTask.title}
                              </span>
                            </button>
                          ) : (
                            <span className="font-mono text-muted-foreground">{depId}</span>
                          )}
                          {editable ? (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => removeDependency(depId)}
                              aria-label={gt`Remove dependency ${{ id: depId }}`}
                              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              <XIcon className="size-2.5" />
                            </button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Downstream unlocked tasks */}
              {downstreamTasks.length > 0 ? (
                <div className="space-y-1.5 border-t border-border/60 pt-2.5">
                  <span className="inline-flex items-center gap-1 text-3xs font-medium text-muted-foreground">
                    <ArrowRightIcon className="size-3" />
                    <T>
                      Unlocks <Var>{downstreamTasks.length}</Var> task(s)
                    </T>
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {downstreamTasks.map((child) => (
                      <button
                        key={child.id}
                        type="button"
                        onClick={() => onJumpToTask(project, child)}
                        className="inline-flex max-w-full items-center gap-1 rounded-md border border-primary/25 bg-primary/5 px-2 py-1 text-3xs text-foreground transition-colors hover:border-primary/50"
                      >
                        <TaskStatusDot status={child.status} live={busyIdSet.has(child.id)} />
                        <span className="shrink-0 font-mono font-semibold text-primary">
                          {child.id}
                        </span>
                        <span className="max-w-44 truncate">{child.title}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Conflicts & Shared Locks */}
              <div className="space-y-1.5 border-t border-border/60 pt-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1 text-3xs font-medium text-muted-foreground">
                    <AlertTriangleIcon className="size-3 text-warning" />
                    <T>Parallel conflicts &amp; locks</T>
                  </span>
                  {editable && availableConflictCandidates.length > 0 ? (
                    <Select
                      disabled={saving}
                      value=""
                      onValueChange={(value) => {
                        if (value) addConflict(value);
                      }}
                    >
                      <SelectTrigger
                        size="xs"
                        variant="ghost"
                        aria-label={gt`Add conflicting task`}
                        className="h-6 w-auto min-w-0 px-1.5 text-3xs"
                      >
                        <SelectValue>
                          <span className="inline-flex items-center gap-1">
                            <PlusIcon className="size-3" />
                            <T>Add conflict</T>
                          </span>
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        {availableConflictCandidates.map((cand) => (
                          <SelectItem key={cand.id} value={cand.id}>
                            <span className="font-mono text-3xs text-muted-foreground">
                              {cand.id}
                            </span>{" "}
                            <span className="truncate">{cand.title}</span>
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  ) : null}
                </div>

                {explicitConflicts.length === 0 && inferredConflicts.length === 0 ? (
                  <p className="text-3xs text-muted-foreground/80">
                    <T>No parallel conflicts detected.</T>
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {explicitConflicts.map((cid) => {
                      const other = byId.get(cid);
                      return (
                        <div
                          key={`explicit:${cid}`}
                          className="inline-flex max-w-full items-center gap-1 rounded-md border border-warning/35 bg-warning-surface/60 px-2 py-1 text-3xs"
                        >
                          {other ? (
                            <button
                              type="button"
                              onClick={() => onJumpToTask(project, other)}
                              className="inline-flex min-w-0 items-center gap-1 text-left hover:underline"
                            >
                              <span className="shrink-0 font-mono font-semibold text-warning">
                                {other.id}
                              </span>
                              <span className="max-w-40 truncate text-foreground">
                                {other.title}
                              </span>
                            </button>
                          ) : (
                            <span className="font-mono text-warning">{cid}</span>
                          )}
                          {editable ? (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => removeConflict(cid)}
                              aria-label={gt`Remove conflict ${{ id: cid }}`}
                              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              <XIcon className="size-2.5" />
                            </button>
                          ) : null}
                        </div>
                      );
                    })}
                    {inferredConflicts.map(({ other, info }) => (
                      <button
                        key={`inferred:${other.id}`}
                        type="button"
                        onClick={() => onJumpToTask(project, other)}
                        title={
                          info.sharedLabels.length > 0
                            ? `${info.reason}: ${info.sharedLabels.join(", ")}`
                            : info.reason
                        }
                        className="inline-flex max-w-full items-center gap-1 rounded-md border border-dashed border-warning/35 bg-background/70 px-2 py-1 text-3xs text-muted-foreground transition-colors hover:border-warning/60 hover:text-foreground"
                      >
                        <span className="shrink-0 font-mono font-semibold text-warning">
                          {other.id}
                        </span>
                        <span className="max-w-36 truncate">{other.title}</span>
                        <span className="shrink-0 text-4xs uppercase opacity-75">
                          {info.reason}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Acceptance Criteria & Owned Paths */}
            {(task.acceptance.length > 0 || task.ownedPaths.length > 0) && (
              <div className="space-y-2 rounded-xl border border-border/70 bg-background/55 p-3">
                {task.acceptance.length > 0 ? (
                  <div className="space-y-1">
                    <div className="text-3xs font-semibold text-foreground">
                      <T>Acceptance criteria</T>
                    </div>
                    <ul className="space-y-1 text-3xs text-muted-foreground">
                      {task.acceptance.map((criterion) => (
                        <li key={criterion} className="flex items-start gap-1.5">
                          <span className="mt-1.5 size-1 shrink-0 rounded-full bg-muted-foreground/60" />
                          <span>{criterion}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {task.ownedPaths.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    {task.ownedPaths.map((owned) => (
                      <span
                        key={owned}
                        className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-4xs text-muted-foreground"
                      >
                        <FolderIcon className="size-2.5" />
                        {owned}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            )}

            {/* Advanced Workflow Panel & History */}
            <div className="rounded-xl border border-border/70 bg-card/20 p-3">
              <WorkflowPanel
                all={[...allProjectTasks]}
                quota={quotaMap}
                task={task}
                activity={activityLabel}
                hold={hold}
                collaborativePr={collaborativePr}
                change={onChangeTask}
              />
            </div>
          </div>
        </ScrollArea>
      </SheetPopup>
    </Sheet>
  );
}
