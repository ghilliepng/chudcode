import { useOpenThread, type EnvironmentProject } from "./roadmapHost";
import { phaseOf, transition, type Job } from "../../../shared/roadmap";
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
  RotateCcwIcon,
} from "lucide-react";

import { Button } from "./ui";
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

function resetTaskForReopen(job: Job) {
  delete job.startApproval;
  delete job.pullRequest;
  delete job.report;
  delete job.reviewedCommit;
  delete job.approvedCommit;
  delete job.integratedCommit;
  delete job.linkedThreadId;
  delete job.reviewThreadId;
  delete job.startedAt;
  delete job.finishedAt;
  delete job.queueReason;
  delete job.operation;
  delete job.requestedOperation;
  delete job.reservedUntil;
  delete job.reviewBase;
  transition(job, "ready", "Reopened from Review Inbox");
}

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
  const openThreadById = useOpenThread();

  const latestHost = docs
    .map((d) => d.host)
    .filter((h): h is NonNullable<ProjectRoadmapDocument["host"]> => Boolean(h))
    .toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];

  const mergeItems = entries.filter((e) => e.bucket === "merge");
  const blockedItems = entries.filter((e) => e.bucket === "blocked");
  const finishedItems = entries.filter((e) => e.bucket === "finished");

  const openThread = (project: EnvironmentProject, threadId: string) => {
    openThreadById(threadId);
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
                    <a
                      href={task.pullRequest.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-border px-2 text-3xs font-medium text-foreground hover:bg-muted"
                    >
                      <ExternalLinkIcon className="size-3" />
                      <T>
                        PR → <Var>{task.pullRequest.baseBranch}</Var>
                      </T>
                    </a>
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
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => void onChangeTask(project, task, resetTaskForReopen)}
                    title={gt`Clear error state and return task to Ready`}
                  >
                    <RotateCcwIcon className="size-3" />
                    <T>Reopen</T>
                  </Button>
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
                gt`Ready to Merge`,
                gt`Verified PRs waiting on your merge or final sign-off`,
                <GitPullRequestIcon className="size-4 text-emerald-500" />,
                mergeItems,
              )}
              {renderSection(
                gt`Blocked & Changes Requested`,
                gt`Workers that hit an issue or need you to reopen / mark done`,
                <AlertTriangleIcon className="size-4 text-destructive" />,
                blockedItems,
              )}
              {renderSection(
                gt`Finished Workers Awaiting Reconciliation`,
                gt`Threads that stopped running while still marked in-progress`,
                <CheckCircle2Icon className="size-4 text-sky-500" />,
                finishedItems,
              )}
            </div>
          )}
        </div>
      </WorkspacePageContainer>
    </ScrollArea>
  );
}
