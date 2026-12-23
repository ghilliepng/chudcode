import { T, Var } from "./i18n";
import { phaseOf, resetForNewChat, transition, recommendation, type Job } from "../../../shared/roadmap";
import type { ProjectRoadmapDocument, RoadmapTask } from "./roadmapDashboard.logic";
import { Button } from "./ui";

export function ReviewInbox({
  doc,
  activity,
  onSelect,
}: {
  doc: ProjectRoadmapDocument;
  activity: (t: RoadmapTask) => string;
  onSelect: (t: RoadmapTask) => void;
}) {
  const tasks = doc.milestones.flatMap((m) => m.tasks);
  const pending = tasks.filter(
    (t) =>
      ["blocked", "changes requested", "ready to merge"].includes(phaseOf(t)) ||
      (phaseOf(t) === "awaiting remote review" &&
        Boolean(
          t.pullRequest &&
            (t.pullRequest.mergeability === "conflicting" ||
              t.pullRequest.state === "changes_requested" ||
              t.pullRequest.state === "closed" ||
              t.pullRequest.conflictRepair?.status === "blocked"),
        )) ||
      (t.status === "done" && activity(t) === "active") ||
      (t.status === "in-progress" && phaseOf(t) !== "awaiting remote review" && !["active", "draft"].includes(activity(t))),
  );
  const h = doc.host;
  return (
    <div className="space-y-2 rounded-lg border border-border p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>
          <T>
            Review inbox · <Var>{pending.length}</Var>
          </T>
        </strong>
        <span className="text-muted-foreground">
          {h && Date.now() - Date.parse(h.at) < 120000 ? (
            <T>
              CPU <Var>{h.cpu}</Var>% · GPU <Var>{h.gpu ?? "—"}</Var> · RAM <Var>{h.ram}</Var>% ·{" "}
              <Var>{h.diskGB}</Var> GB free
            </T>
          ) : (
            <T>No recent scheduler heartbeat</T>
          )}
        </span>
      </div>
      {h && (
        <p className="text-muted-foreground">
          <T>
            Last sample <Var>{new Date(h.at).toLocaleTimeString()}</Var> · Free VRAM{" "}
            <Var>{h.vramMB ?? "—"}</Var> MB · <Var>{h.processes.join(", ")}</Var>
          </T>
        </p>
      )}
      {pending.map((t) => (
        <button
          key={t.id}
          type="button"
          onClick={() => onSelect(t)}
          className="flex w-full flex-wrap justify-between gap-2 text-start hover:underline"
        >
          <span>
            {t.id} · {t.title}
          </span>
          <span className="text-muted-foreground">
            {phaseOf(t)} · {activity(t)}
          </span>
        </button>
      ))}
    </div>
  );
}
export function WorkflowPanel({
  task: t,
  activity,
  hold,
  collaborativePr = false,
  change,
  all,
  quota,
}: {
  task: RoadmapTask;
  activity: string;
  hold: string | null;
  collaborativePr?: boolean;
  change: (fn: (job: Job) => void) => Promise<void>;
  all: RoadmapTask[];
  quota: Record<string, number>;
}) {
  const phase = phaseOf(t),
    live = activity === "active";
  const reset = (job: Job) => resetForNewChat(job, "Reopened for implementation");
  const list = (v: string) =>
    v
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  return (
    <details className="text-xs">
      <summary className="cursor-pointer text-muted-foreground">
        <span className="font-medium text-foreground">{phase}</span>
        {t.linkedThreadId && " · " + activity} {live && phase === "done" && <T>· Worker resumed</T>}{" "}
        {t.queueReason || hold ? " · " + (t.queueReason ?? hold) : null}
      </summary>
      <div className="my-2 space-y-2 border-s ps-3">
        {t.note && <p className="break-words">{t.note}</p>}
        <div className="flex flex-wrap gap-1">
          {t.status === "todo" && (
            <Button
              size="xs"
              disabled={live}
              onClick={() =>
                void change((j) =>
                  transition(
                    j,
                    phase === "queued" ? "ready" : "queued",
                    phase === "queued" ? "Removed from queue" : "Queued by user",
                  ),
                )
              }
            >
              {phase === "queued" ? <T>Unqueue</T> : <T>Queue for approval</T>}
            </Button>
          )}
          {!collaborativePr && !t.startApproval && phase === "ready to merge" && t.reviewedCommit && (
            <Button
              size="xs"
              disabled={live || t.approvedCommit === t.reviewedCommit}
              onClick={() =>
                void change((j) => {
                  if (j.reviewedCommit) j.approvedCommit = j.reviewedCommit;
                })
              }
            >
              <T>
                Approve <Var>{t.reviewedCommit.slice(0, 9)}</Var>
              </T>
            </Button>
          )}
          {!collaborativePr && t.approvedCommit && phase === "ready to merge" && (
            <Button
              size="xs"
              variant="outline"
              onClick={() =>
                void change((j) => {
                  delete j.approvedCommit;
                })
              }
            >
              <T>Revoke</T>
            </Button>
          )}
          {t.status !== "todo" && !live && (
            <Button size="xs" variant="outline" onClick={() => void change(reset)}>
              <T>Reopen for new worker</T>
            </Button>
          )}
          {live &&
            (["light", "medium", "heavy"] as const).map((p) => (
              <Button
                size="xs"
                variant="outline"
                key={p}
                onClick={() =>
                  void change((j) => {
                    j.requestedOperation = p;
                  })
                }
              >
                <T>
                  Request <Var>{p}</Var>
                </T>
              </Button>
            ))}
        </div>
        {t.operation && (
          <p>
            <T>
              Reserved <Var>{t.operation}</Var> until <Var>{t.reservedUntil}</Var>
            </T>
          </p>
        )}
        {t.report && (
          <div className="space-y-1 break-all">
            <code>{t.report.commit}</code>
            {t.report.criteria.map((c) => (
              <p key={c.criterion}>
                {c.passed ? "✓" : "×"} {c.criterion} · {c.evidence}
              </p>
            ))}
            {t.report.artifacts?.map((a) => (
              <p key={a}>
                {/^https:\/\//i.test(a) ? (
                  <a className="underline" href={a} target="_blank" rel="noreferrer">
                    {a}
                  </a>
                ) : (
                  a
                )}
              </p>
            ))}
            {t.report.remainingIssues.map((r) => (
              <p key={r}>{r}</p>
            ))}
          </div>
        )}
        <form
          key={JSON.stringify([
            t.feedback,
            t.dependsOn,
            t.priority,
            t.category,
            t.locks,
            t.conflicts,
            t.ownedPaths,
          ])}
          className="grid gap-2 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const value = (key: string) => String(data.get(key) ?? "");
            void change((j) => {
              j.feedback = value("feedback");
              j.defect = data.has("defect");
              if (j.status === "todo") {
                j.priority = Number(value("priority"));
                j.category = value("category");
                j.dependsOn = list(value("dependsOn"));
                j.locks = list(value("locks"));
                j.conflicts = list(value("conflicts"));
                j.ownedPaths = list(value("ownedPaths"));
              }
              if (data.get("decision") === "revise") {
                reset(j);
                j.acceptance = [
                  ...new Set([...j.acceptance, ...j.feedback.split("\n").filter(Boolean)]),
                ];
              }
            });
          }}
        >
          {t.status === "todo" && (
            <>
              {Object.entries({
                priority: t.priority ?? 0,
                category: t.category ?? "",
                dependsOn: t.dependsOn?.join(", "),
                conflicts: t.conflicts?.join(", "),
                locks: t.locks?.join(", "),
                ownedPaths: t.ownedPaths.join(", "),
              }).map(([name, v]) => (
                <label key={name}>
                  {
                    (
                      {
                        priority: "Priority",
                        category: "Category",
                        dependsOn: "Dependencies",
                        conflicts: "Conflicting tasks",
                        locks: "Shared locks",
                        ownedPaths: "Owned paths",
                      } as Record<string, string>
                    )[name]
                  }
                  <input
                    className="block w-full rounded border bg-transparent p-1"
                    name={name}
                    defaultValue={v ?? ""}
                    type={name === "priority" ? "number" : "text"}
                  />
                </label>
              ))}
            </>
          )}
          <label className="sm:col-span-2">
            <T>Review feedback · one requirement per line</T>
            <textarea
              className="block w-full rounded border bg-transparent p-1"
              name="feedback"
              defaultValue={t.feedback}
            />
          </label>
          <label>
            <input type="checkbox" name="defect" defaultChecked={t.defect} />{" "}
            <T>Regression found</T>
          </label>
          {!live && phase !== "queued" && (
            <label>
              <input type="checkbox" name="decision" value="revise" />{" "}
              <T>Reopen with these criteria</T>
            </label>
          )}
          <Button size="xs" type="submit" variant="secondary">
            <T>Save feedback & settings</T>
          </Button>
        </form>
        {recommendation(t, all, quota)
          .filter((r) => r.count > 0)
          .map((r) => (
            <p key={r.model}>
              <T>
                <Var>{r.model}</Var> · <Var>{r.count}</Var> samples ·{" "}
                <Var>{r.quota.toFixed(1)}</Var>% estimated · <Var>{Math.round(r.minutes)}</Var> min
                · <Var>{Math.round(r.firstPass * 100)}</Var>% first pass ·{" "}
                <Var>{r.reviews.toFixed(1)}</Var> reviews · <Var>{Math.round(100 * r.defects)}</Var>
                % defects
              </T>
            </p>
          ))}
        {t.history
          ?.slice()
          .reverse()
          .map((e, i) => (
            <p className="text-muted-foreground" key={i}>
              {new Date(e.at).toLocaleString()} · {e.phase} · {e.note}
            </p>
          ))}
      </div>
    </details>
  );
}
