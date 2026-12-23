/**
 * "Updating the plan…" on a task whose design decision the user answered in their own words: the PM
 * chat is working it into ROADMAP.json, and the task doesn't start until it is done
 * (electron/roadmap/planSync.ts). Shown wherever the task shows its state or its start buttons.
 */
import { AlertTriangleIcon, LoaderIcon, PlayIcon, RotateCcwIcon } from "lucide-react";
import { createContext, useContext } from "react";
import type { RoadmapPlanStatus } from "../../../shared/roadmapIpc";
import { T, useGT } from "./i18n";
import { startNowIssue, type RoadmapTask } from "./roadmapDashboard.logic";
import type { EnvironmentProject } from "./roadmapHost";
import { Button, cn } from "./ui";

export interface PlanUpdates {
  readonly statuses: readonly RoadmapPlanStatus[];
  /** Another start is on its way. */
  readonly launching: boolean;
  /** Whether the task could be started if the plan weren't being updated. */
  readonly canStart: (project: EnvironmentProject, task: RoadmapTask) => boolean;
  readonly startAnyway: (project: EnvironmentProject, task: RoadmapTask) => void;
  readonly tryAgain: (project: EnvironmentProject) => void;
}

const PlanUpdatesContext = createContext<PlanUpdates | null>(null);
export const PlanUpdatesProvider = PlanUpdatesContext.Provider;

export function planStatusOf(
  statuses: readonly RoadmapPlanStatus[],
  project: EnvironmentProject,
  task: RoadmapTask,
): RoadmapPlanStatus | null {
  return statuses.find((s) => s.projectId === project.id && s.taskId === task.id) ?? null;
}

/** Why the task's start buttons are off, or null when no plan update holds it. */
export function planHoldText(status: RoadmapPlanStatus | null): string | null {
  if (!status?.held) return null;
  return status.reason ? "Plan not updated" : "Updating the plan…";
}

/** Looks up a task's plan update, null when it has none. */
export function usePlanStatusOf(): (
  project: EnvironmentProject,
  task: RoadmapTask,
) => RoadmapPlanStatus | null {
  const statuses = useContext(PlanUpdatesContext)?.statuses ?? [];
  return (project, task) => planStatusOf(statuses, project, task);
}

export function PlanUpdateNotice({
  project,
  task,
  className,
}: {
  readonly project: EnvironmentProject;
  readonly task: RoadmapTask;
  readonly className?: string;
}) {
  const gt = useGT();
  const plan = useContext(PlanUpdatesContext);
  const status = plan ? planStatusOf(plan.statuses, project, task) : null;
  if (!plan || !status) return null;
  const issue = startNowIssue(task);
  return (
    <div
      role="status"
      className={cn("flex flex-wrap items-center justify-between gap-1.5 text-3xs", className)}
    >
      {status.reason ? (
        <span className="flex min-w-0 grow basis-52 items-start gap-1 text-warning">
          <AlertTriangleIcon className="mt-0.5 size-3 shrink-0" />
          <span className="min-w-0 break-words">
            <T>Plan not updated.</T> {status.reason}
          </span>
        </span>
      ) : (
        <span
          className="flex min-w-0 items-center gap-1 text-muted-foreground"
          title={gt`The PM chat gets your answer once you have answered nothing for a minute. The task waits until it is done.`}
        >
          <LoaderIcon className="size-3 shrink-0 animate-spin" />
          <T>Updating the plan…</T>
        </span>
      )}
      <span className="ms-auto flex shrink-0 items-center gap-1">
        {status.reason ? (
          <Button size="micro" variant="outline" onClick={() => plan.tryAgain(project)}>
            <RotateCcwIcon className="size-3" />
            <T>Try again</T>
          </Button>
        ) : null}
        {status.held && plan.canStart(project, task) ? (
          <Button
            size="micro"
            variant="ghost"
            disabled={plan.launching || !!issue}
            title={issue ?? gt`Don't wait for the plan. Your answer still goes to the PM chat.`}
            onClick={() => plan.startAnyway(project, task)}
          >
            <PlayIcon className="size-3" />
            <T>Start anyway</T>
          </Button>
        ) : null}
      </span>
    </div>
  );
}
