import { useState } from "react";
import { useOpenThread, useRoadmapHost, type EnvironmentProject } from "./roadmapHost";
import { phaseOf, reopenPreservingLinks, transition, type Job } from "../../../shared/roadmap";
import { formatPrStateLabel, type PullRequestDisplayState } from "../../../shared/gitActions";
import { T, useGT, Var } from "./i18n";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  CheckIcon,
  ExternalLinkIcon,
  GitPullRequestIcon,
  InboxIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  UploadIcon,
} from "lucide-react";

import { Button, toastManager } from "./ui";
import { ScrollArea } from "./ui";
import { WorkspacePageContainer } from "./ui";
import type { ProjectRoadmapDocument, RoadmapTask } from "./roadmapDashboard.logic";

export interface InboxEntry {
  readonly project: EnvironmentProject;
  readonly doc: ProjectRoadmapDocument;
  readonly task: RoadmapTask;
  readonly activity: string;
  readonly bucket: "merge" | "blocked" | "finished";
}

/**
 * Classifies roadmap tasks for the dashboard Review Inbox.
 * Normal open/awaiting-remote-review PRs are passive waiting and live on the dedicated Pull Requests page,
 * NOT in the Review Inbox. Inbox only holds decisions / action-required items (ready to merge/open/update PR,
 * local review failures, blockers, changes requested, verified PR conflicts, or unreconciled finished threads).
 */
export function collectInboxEntries(
  projects: readonly EnvironmentProject[],
  docsByProject: Readonly<Record<string, ProjectRoadmapDocument>>,
  activityOf: (project: EnvironmentProject, task: RoadmapTask) => string,
): readonly InboxEntry[] {
  const entries: InboxEntry[] = [];
  for (const project of projects) {
    const doc = docsByProject[`${project.environmentId}:${project.id}`];
    if (!doc) continue;
    for (const ms of doc.milestones) {
      for (const task of ms.tasks) {
        const phase = phaseOf(task);
        const act = activityOf(project, task);
        if (phase === "ready to merge") {
          entries.push({ project, doc, task, activity: act, bucket: "merge" });
        } else if (phase === "awaiting remote review") {
          // Passive open/draft/approved/checking/unknown PRs belong on the dedicated Pull Requests page.
          // Only verified conflicting PRs or remote changes_requested/closed blockers stay actionable here.
          const pr = task.pullRequest;
          const isActionablePrBlocker = Boolean(
            pr &&
              (pr.mergeability === "conflicting" ||
                pr.state === "changes_requested" ||
                pr.state === "closed" ||
                pr.conflictRepair?.status === "blocked"),
          );
          if (isActionablePrBlocker) {
            entries.push({ project, doc, task, activity: act, bucket: "blocked" });
          }
        } else if (phase === "blocked" || phase === "changes requested") {
          entries.push({ project, doc, task, activity: act, bucket: "blocked" });
        } else if (
          (task.status === "done" && act === "active") ||
          (task.status === "in-progress" && !["active", "draft"].includes(act))
        ) {
          entries.push({ project, doc, task, activity: act, bucket: "finished" });
        }
      }
    }
  }
  return entries;
}

/** Counts passive awaiting-remote-review PR tasks across visible projects (for linking to the Pull Requests page). */
export function countPassiveRemoteReviewPrs(
  projects: readonly EnvironmentProject[],
  docsByProject: Readonly<Record<string, ProjectRoadmapDocument>>,
): number {
  let count = 0;
  for (const project of projects) {
    const doc = docsByProject[`${project.environmentId}:${project.id}`];
    if (!doc) continue;
    for (const ms of doc.milestones) {
      for (const task of ms.tasks) {
        if (phaseOf(task) === "awaiting remote review" && task.pullRequest?.url) {
          count++;
        }
      }
    }
  }
  return count;
}

function prPillStyle(state: PullRequestDisplayState | undefined): string {
  switch (state) {
    case "draft":
      return "border-brand-400/30 border-dashed bg-brand-500/12 text-brand-200/85";
    case "changes_requested":
      return "border-warning/40 bg-warning-surface text-warning";
    case "approved":
      return "border-emerald-500/40 bg-emerald-500/15 text-emerald-400";
    case "merged":
      return "border-purple-500/40 bg-purple-500/15 text-purple-300";
    case "closed":
      return "border-destructive/40 bg-destructive/15 text-destructive";
    default:
      return "border-brand-400/40 bg-brand-500/18 text-brand-200";
  }
}

/** Non-destructive reopen: preserves original PR, worker thread, and review links whenever present. */
export const reopenInboxTask = (job: Job) => reopenPreservingLinks(job, "Reopened from Review Inbox");

function markTaskDone(job: Job) {
  delete job.queueReason;
  job.finishedAt = job.finishedAt ?? new Date().toISOString();
  transition(job, "done", "Marked done from Review Inbox");
}

export function RoadmapInboxView({
  entries,
  docs,
  saving,
  onBack,
  onChangeTask,
  onSelectTask,
}: {
  readonly entries: readonly InboxEntry[];
  readonly docs: readonly ProjectRoadmapDocument[];
  readonly saving: boolean;
  readonly onBack: () => void;
  readonly onChangeTask: (
    project: EnvironmentProject,
    task: RoadmapTask,
    fn: (job: Job) => void,
  ) => Promise<void>;
  readonly onSelectTask: (project: EnvironmentProject, task: RoadmapTask) => void;
}) {
  const gt = useGT();
  const host = useRoadmapHost();
  const openThreadById = useOpenThread();
  const [refreshingPrKey, setRefreshingPrKey] = useState<string | null>(null);

  const latestHost = docs
    .map((d) => d.host)
    .filter((h): h is NonNullable<ProjectRoadmapDocument["host"]> => Boolean(h))
    .toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];

  const mergeItems = entries.filter((e) => e.bucket === "merge");
  const blockedItems = entries.filter((e) => e.bucket === "blocked");
  const finishedItems = entries.filter((e) => e.bucket === "finished");
  const passivePrCount = docs.reduce(
    (sum, doc) =>
      sum +
      doc.milestones.reduce(
        (msSum, ms) =>
          msSum +
          ms.tasks.filter((t) => phaseOf(t) === "awaiting remote review" && Boolean(t.pullRequest?.url)).length,
        0,
      ),
    0,
  );

  const openThread = (project: EnvironmentProject, threadId: string) => {
    openThreadById(threadId);
  };

  const refreshTaskPr = async (project: EnvironmentProject, task: RoadmapTask) => {
    const key = `${project.id}:${task.id}`;
    setRefreshingPrKey(key);
    try {
      const res = await window.commandDeck.roadmapRefreshTaskPr({
        projectId: project.id,
        taskId: task.id,
      });
      if (!res.ok) {
        toastManager.add({ type: "warning", title: gt`PR refresh failed`, description: res.error });
      } else if (res.phase === "done") {
        toastManager.add({ type: "success", title: gt`${task.id} merged and marked done` });
      } else {
        toastManager.add({
          type: "info",
          title: gt`PR status updated`,
          description: res.pr ? `#${res.pr.number} · ${formatPrStateLabel(res.pr.displayState)}` : undefined,
        });
      }
    } finally {
      setRefreshingPrKey((cur) => (cur === key ? null : cur));
    }
  };

  const renderSection = (
    title: string,
    subtitle: string,
    icon: React.ReactNode,
    items: readonly InboxEntry[],
  ) => {
    if (items.length === 0) return null;
    return (
      <section className="space-y-2 rounded-xl border border-border bg-card/35 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {icon}
            <h2 className="text-xs font-semibold text-foreground">
              {title} · {items.length}
            </h2>
            <span className="text-3xs text-muted-foreground">{subtitle}</span>
          </div>
        </div>
        <div className="grid gap-2 md:grid-cols-2">
          {items.map((entry) => {
            const { project, task } = entry;
            return (
              <div
                key={`${project.id}:${task.id}`}
                className="flex flex-col justify-between gap-2 rounded-lg border border-border/80 bg-background/75 p-3 text-xs"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <button
                      type="button"
                      onClick={() => onSelectTask(project, task)}
                      className="flex min-w-0 items-center gap-1.5 text-left hover:underline"
                    >
                      <span className="rounded bg-muted px-1.5 py-0.5 text-4xs text-muted-foreground">
                        {project.title}
                      </span>
                      <span className="font-mono text-3xs font-semibold text-muted-foreground">
                        {task.id}
                      </span>
                      <span className="truncate font-medium text-foreground">{task.title}</span>
                    </button>
                    <span className="shrink-0 text-4xs text-muted-foreground">
                      {phaseOf(task)} · {entry.activity}
                    </span>
                  </div>
                  {task.note ? (
                    <p className="break-words text-3xs leading-relaxed text-muted-foreground">
                      {task.note}
                    </p>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  {task.pullRequest?.url?.startsWith("https://") ? (
                    <>
                      <button
                        type="button"
                        onClick={() => void window.commandDeck.openExternalUrl(task.pullRequest!.url)}
                        className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-3xs font-medium hover:brightness-110 transition-all ${prPillStyle(
                          task.pullRequest.state,
                        )}`}
                      >
                        <GitPullRequestIcon className="size-3" />
                        <span>
                          {task.pullRequest.number ? `#${task.pullRequest.number}` : "PR"}
                          {task.pullRequest.state
                            ? ` · ${formatPrStateLabel(task.pullRequest.state)}`
                            : ""}
                          {` → ${task.pullRequest.baseBranch}`}
                        </span>
                        <ExternalLinkIcon className="size-2.5 opacity-75" />
                      </button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={refreshingPrKey === `${project.id}:${task.id}`}
                        onClick={() => void refreshTaskPr(project, task)}
                        title={gt`Check live GitHub PR review and merge status`}
                      >
                        <RefreshCwIcon
                          className={`size-3 ${
                            refreshingPrKey === `${project.id}:${task.id}` ? "animate-spin" : ""
                          }`}
                        />
                        <T>Refresh PR</T>
                      </Button>
                      {task.pullRequest.mergeability === "conflicting" && host.openPullRequests ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => host.openPullRequests?.(project.id)}
                          title={gt`Open Pull Requests view to resolve verified merge conflicts`}
                        >
                          <GitPullRequestIcon className="size-3" />
                          <T>View in Pull Requests</T>
                        </Button>
                      ) : null}
                      {task.pullRequest.state !== "merged" &&
                      task.pullRequest.state !== "closed" &&
                      task.pullRequest.conflictRepair?.status !== "in_progress" &&
                      task.pullRequest.conflictRepair?.status !== "reviewing" &&
                      (entry.bucket === "merge" || !task.localReviewFailedCommit) ? (
                        <Button
                          size="xs"
                          variant={task.pullRequest.conflictRepair?.status === "ready_to_update" ? "default" : "outline"}
                          onClick={() =>
                            host.openTaskGitAction({
                              projectId: project.id,
                              taskId: task.id,
                              taskTitle: task.title,
                              mode: "update-pr",
                            })
                          }
                          title={gt`Review and push new local commits to the open PR branch`}
                        >
                          <UploadIcon className="size-3" />
                          <T>Update PR</T>
                        </Button>
                      ) : null}
                    </>
                  ) : project.gitWorkflowMode === "collaborative-pr" &&
                    entry.bucket === "merge" ? (
                    <Button
                      size="xs"
                      variant="default"
                      disabled={saving}
                      onClick={() =>
                        host.openTaskGitAction({
                          projectId: project.id,
                          taskId: task.id,
                          taskTitle: task.title,
                          mode: "create-pr",
                        })
                      }
                      title={gt`Review branch, commit, and base target before opening a GitHub Pull Request`}
                    >
                      <GitPullRequestIcon className="size-3" />
                      <T>Create Pull Request</T>
                    </Button>
                  ) : null}
                  {task.linkedThreadId ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => openThread(project, task.linkedThreadId!)}
                    >
                      <ArrowUpRightIcon className="size-3" />
                      <T>Open thread</T>
                    </Button>
                  ) : null}
                  {project.gitWorkflowMode !== "collaborative-pr" ? (
                    <Button
                      size="xs"
                      variant="secondary"
                      disabled={saving}
                      onClick={() => void onChangeTask(project, task, markTaskDone)}
                      title={gt`Mark this task done and clear it from the inbox`}
                    >
                      <CheckIcon className="size-3" />
                      <T>Mark done</T>
                    </Button>
                  ) : null}
                  {!task.pullRequest?.url ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={saving}
                      onClick={() => void onChangeTask(project, task, reopenInboxTask)}
                      title={
                        task.linkedThreadId || task.reviewThreadId
                          ? gt`Clear blocker state while preserving original worker and review links`
                          : gt`Clear error state and return task to Ready`
                      }
                    >
                      <RotateCcwIcon className="size-3" />
                      <T>Reopen</T>
                    </Button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  };

  return (
    <ScrollArea className="min-h-0 min-w-0 flex-1" observeContent>
      <WorkspacePageContainer width="full">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Button size="xs" variant="outline" onClick={onBack}>
                <ArrowLeftIcon className="size-3.5" />
                <T>Back to Home</T>
              </Button>
              <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                <InboxIcon className="size-4" />
                <T>
                  Review Inbox · <Var>{entries.length}</Var>
                </T>
              </div>
              {host.openPullRequests ? (
                <Button size="xs" variant="ghost" onClick={() => host.openPullRequests?.()}>
                  <GitPullRequestIcon className="size-3.5" />
                  <T>
                    Pull Requests{passivePrCount > 0 ? ` · ${passivePrCount} awaiting review` : ""}
                  </T>
                </Button>
              ) : null}
            </div>
            <div className="text-3xs text-muted-foreground tabular-nums">
              {latestHost && Date.now() - Date.parse(latestHost.at) < 120000 ? (
                <T>
                  Scheduler live · CPU <Var>{latestHost.cpu}</Var>% · GPU{" "}
                  <Var>{latestHost.gpu ?? "—"}</Var> · RAM <Var>{latestHost.ram}</Var>% ·{" "}
                  <Var>{latestHost.diskGB}</Var> GB free
                </T>
              ) : (
                <T>No recent scheduler heartbeat</T>
              )}
            </div>
          </div>

          {entries.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-border bg-card/25 py-14 text-center">
              <CheckCircle2Icon className="size-8 text-emerald-500/80" />
              <div className="text-sm font-medium text-foreground">
                <T>Inbox clear</T>
              </div>
              <p className="max-w-md text-xs text-muted-foreground">
                <T>
                  No blocked workers, open review handoffs, or unreconciled finished threads right
                  now.
                </T>
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {renderSection(
                gt`Ready to Merge / Open PR`,
                gt`Reviewed tasks ready for local merge (solo), Pull Request creation, or owner-confirmed Update PR`,
                <GitPullRequestIcon className="size-4 text-emerald-500" />,
                mergeItems,
              )}
              {renderSection(
                gt`Blocked & Changes Requested`,
                gt`Workers that hit an issue, failed local review, or have a verified PR blocker`,
                <AlertTriangleIcon className="size-4 text-destructive" />,
                blockedItems,
              )}
              {renderSection(
                gt`Finished Workers Awaiting Reconciliation`,
                gt`Threads that stopped running while still marked in-progress`,
                <CheckCircle2Icon className="size-4 text-primary" />,
                finishedItems,
              )}
            </div>
          )}
        </div>
      </WorkspacePageContainer>
    </ScrollArea>
  );
}
