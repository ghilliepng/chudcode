/**
 * Roadmap automation: the task model shared by the Home dashboard (renderer) and the scheduler
 * (electron/roadmap). Ported from a T3 Code fork's packages/shared/src/roadmap.ts; the ROADMAP.json
 * format is unchanged so files are interchangeable with that fork.
 *
 * Route keys ("astra", "gemini", "claude-*") are what ROADMAP.json stores. `instanceId` is the Chud
 * Code provider that runs the model (the fork's provider instance id), `effortOptionId` is kept for
 * format parity.
 */
export const roadmapRoutes = {
  astra: { instanceId: "codex", model: "gpt-6.3-astra", effortOptionId: "reasoningEffort" },
  gemini: { instanceId: "antigravity", model: "gemini-4-neon", effortOptionId: "thought_level" },
  "gemini-helium": { instanceId: "antigravity", model: "gemini-helium", effortOptionId: "thought_level" },
  "claude-fable": { instanceId: "claude", model: "claude-fable-5-2", effortOptionId: "effort" },
  "claude-opus": { instanceId: "claude", model: "claude-opus-5-6", effortOptionId: "effort" },
  "claude-sonnet": { instanceId: "claude", model: "claude-sonnet-5-6", effortOptionId: "effort" },
} as const;
export type RoadmapRouteKey = keyof typeof roadmapRoutes;
export type RoadmapProviderId = (typeof roadmapRoutes)[RoadmapRouteKey]["instanceId"];
export const NO_VERIFIER = "none";

/**
 * An entry of ROADMAP.json's optional `mergeBranches`: a branch name, or "config:<key>" to read the
 * name from the repository's git config. Work merged there counts as finished (electron/roadmap/merged.ts).
 */
export type MergeBranchEntry = { branch: string } | { configKey: string };

export function isBranchName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    /^[\p{L}\p{N}_][\p{L}\p{N}._/+#-]{0,199}$/u.test(name) &&
    !/\.\.|\/\/|[./]$|\.lock$/.test(name)
  );
}

/** The usable entries; anything else in the file is ignored. */
export function mergeBranchEntries(value: unknown): MergeBranchEntry[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 8).flatMap((entry): MergeBranchEntry[] => {
    if (typeof entry !== "string") return [];
    if (entry.startsWith("config:")) {
      const key = entry.slice("config:".length);
      return /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9_/-]+)*\.[A-Za-z][A-Za-z0-9-]*$/.test(key) ? [{ configKey: key }] : [];
    }
    return isBranchName(entry) ? [{ branch: entry }] : [];
  });
}

export function roadmapRoute(key: string) {
  return Object.prototype.hasOwnProperty.call(roadmapRoutes, key)
    ? roadmapRoutes[key as keyof typeof roadmapRoutes]
    : undefined;
}
export const phases = [
  "backlog",
  "ready",
  "approved",
  "queued",
  "running",
  "blocked",
  "verifying",
  "changes requested",
  "ready to merge",
  "awaiting remote review",
  "integrated",
  "done",
  "deferred",
  "rejected",
] as const;
export type Phase = (typeof phases)[number];
export type Profile = "light" | "medium" | "heavy";
export const costs = { light: [1, 0, 1], medium: [2, 1, 2], heavy: [4, 3, 4] } as const;
export interface Report {
  commit: string;
  criteria: { criterion: string; evidence: string; passed: boolean }[];
  artifacts?: string[];
  remainingIssues: string[];
  quota?: number;
  reviews?: number;
}
export interface DesignDecision {
  id: string;
  question: string;
  context?: string;
  options?: string[];
  recommendation?: string;
  answer?: string;
  answeredAt?: string;
}
export interface RoadmapPrConflictRepair {
  status: "in_progress" | "reviewing" | "ready_to_update" | "blocked";
  startedAt: string;
  updatedAt: string;
  workerId: string;
  prNumber: number;
  prUrl: string;
  headBranch: string;
  baseBranch: string;
  /** Remote PR head commit that had verified conflicts when repair began. */
  conflictHeadOid: string;
  /** Local worker commit before conflict repair began (old reviewed commit). */
  previousCommit?: string;
  /** Newly committed post-merge commit awaiting or having passed fresh independent review. */
  resolvedCommit?: string;
  /** Clear explanation when repair hit a genuine ambiguity, blocker, or failed review. */
  reason?: string;
}

export interface RoadmapPullRequest {
  url: string;
  commit: string;
  baseBranch: string;
  headBranch?: string;
  number?: number;
  title?: string;
  state?: "draft" | "open" | "changes_requested" | "approved" | "merged" | "closed";
  headOid?: string;
  checkedAt?: string;
  mergeability?: "mergeable" | "conflicting" | "checking" | "unknown" | "not_applicable";
  mergeStateStatus?: string;
  checksState?: "passing" | "failing" | "pending" | "none" | "unknown";
  conflictRepair?: RoadmapPrConflictRepair;
}
export interface Workflow {
  prompt?: string;
  source?: "playtest" | "discussion" | "pm" | "manual";
  decisions?: DesignDecision[];
  startApproval?: { token: string; expiresAt: string; pullRequest?: boolean };
  pullRequest?: RoadmapPullRequest;
  phase?: Phase;
  reviewThreadId?: string;
  /** Preserved link to the prior review thread when a fresh review cycle starts (e.g. PR conflict repair). */
  previousReviewThreadId?: string;
  /** Commit SHA whose local independent review failed; prevents remote PR refresh from overwriting local changes requested. */
  localReviewFailedCommit?: string;
  reviewBase?: string;
  requestedOperation?: Profile;
  routeAutomatically?: boolean;
  queueReason?: string;
  queueOrder?: number;
  priority?: number;
  dependsOn?: string[];
  conflicts?: string[];
  locks?: string[];
  category?: string;
  feedback?: string;
  report?: Report;
  reviewedCommit?: string;
  approvedCommit?: string;
  integratedCommit?: string;
  note?: string;
  history?: { at: string; phase: Phase; note: string }[];
  startedAt?: string;
  finishedAt?: string;
  defect?: boolean;
  operation?: Profile;
  reservedUntil?: string;
}
export interface Job extends Workflow {
  id: string;
  title: string;
  summary: string;
  acceptance: readonly string[];
  ownedPaths: readonly string[];
  resourceProfile: Profile;
  model: string;
  verifier: string;
  effort: string;
  estimatedQuotaPercent: number;
  status: "todo" | "in-progress" | "done";
  linkedThreadId?: string | null | undefined;
}
export function phaseOf(t: Job): Phase {
  return t.phase ?? (t.status === "done" ? "done" : t.status === "todo" ? "backlog" : "running");
}
export function transition(t: Job, phase: Phase, note: string, at = new Date().toISOString()) {
  t.phase = phase;
  t.status =
    phase === "done"
      ? "done"
      : ["backlog", "ready", "approved", "queued", "deferred", "rejected"].includes(phase)
        ? "todo"
        : "in-progress";
  t.note = note;
  t.history = [...(t.history ?? []).slice(-39), { phase, note, at }];
}
/** Clears what a task's last attempt left behind, so that a new chat can take it. */
export function resetForNewChat(t: Job, note: string) {
  delete t.startApproval;
  delete t.pullRequest;
  delete t.report;
  delete t.reviewedCommit;
  delete t.approvedCommit;
  delete t.integratedCommit;
  delete t.linkedThreadId;
  delete t.reviewThreadId;
  delete t.previousReviewThreadId;
  delete t.localReviewFailedCommit;
  delete t.startedAt;
  delete t.finishedAt;
  delete t.queueReason;
  delete t.operation;
  delete t.requestedOperation;
  delete t.reservedUntil;
  delete t.reviewBase;
  transition(t, "ready", note);
}

/**
 * Reopens a blocked/changes-requested task from generic UI actions WITHOUT wiping its existing PR,
 * original worker thread, or review history when any of those links exist.
 */
export function reopenPreservingLinks(t: Job, note: string, at = new Date().toISOString()) {
  const hasLinks = Boolean(
    t.pullRequest?.url || t.linkedThreadId || t.reviewThreadId || t.previousReviewThreadId || t.reviewedCommit,
  );
  if (!hasLinks) {
    resetForNewChat(t, note);
    return;
  }
  delete t.queueReason;
  if (t.pullRequest?.url) {
    const cr = t.pullRequest.conflictRepair;
    if (cr?.status === "blocked") {
      delete t.pullRequest.conflictRepair;
    }
    const hasFreshReviewedCommit = Boolean(
      t.reviewedCommit &&
        t.pullRequest.headOid &&
        t.reviewedCommit !== t.pullRequest.headOid &&
        t.localReviewFailedCommit !== t.reviewedCommit,
    );
    if (hasFreshReviewedCommit) {
      transition(t, "ready to merge", note, at);
    } else if (t.pullRequest.state === "merged") {
      transition(t, "done", note, at);
    } else if (t.pullRequest.state === "closed" || t.pullRequest.state === "changes_requested") {
      transition(t, "changes requested", note, at);
    } else {
      transition(t, "awaiting remote review", note, at);
    }
    return;
  }
  // Preserves linkedThreadId / reviewThreadId / report / reviewedCommit while clearing blocker state.
  if (t.reviewedCommit && t.report?.commit === t.reviewedCommit && t.localReviewFailedCommit !== t.reviewedCommit) {
    transition(t, "ready to merge", note, at);
  } else {
    transition(t, "changes requested", note, at);
  }
}
/**
 * Whether the user can queue or start this task now: "new" for one that never ran, "again" when its chat
 * was stopped, archived or deleted. `activity` is its chat's RoadmapActivity, or "missing".
 */
export function startable(t: Job, activity: string): "new" | "again" | null {
  const phase = phaseOf(t);
  if (activity === "active" || activity === "waiting") return null;
  if (t.status === "todo")
    return phase === "deferred" || phase === "rejected" ? null : t.linkedThreadId ? "again" : "new";
  return ["running", "blocked", "changes requested"].includes(phase) ? "again" : null;
}
export function openDecisions(t: Pick<Workflow, "decisions">): DesignDecision[] {
  return (t.decisions ?? []).filter((d) => !d.answer?.trim());
}
export function resolvedDecisions(t: Pick<Workflow, "decisions">): DesignDecision[] {
  return (t.decisions ?? []).filter((d) => Boolean(d.answer?.trim()));
}
export function evidenceIssue(t: Job, head: string) {
  const r = t.report;
  if (!r || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(head) || r.commit !== head)
    return "Missing or outdated implementation report";
  if (!Array.isArray(r.remainingIssues) || r.remainingIssues.length) {
    const detail = Array.isArray(r.remainingIssues)
      ? r.remainingIssues.slice(0, 2).join("; ").slice(0, 180)
      : "";
    return detail ? "Outstanding issues: " + detail : "Outstanding issues";
  }
  if (
    !t.acceptance.length ||
    !Array.isArray(r.criteria) ||
    t.acceptance.some(
      (c) =>
        !r.criteria.some(
          (item) =>
            item.criterion === c &&
            item.passed === true &&
            typeof item.evidence === "string" &&
            item.evidence.trim(),
        ),
    )
  )
    return "Missing acceptance evidence";
  if (t.verifier !== NO_VERIFIER && t.reviewedCommit !== head) return "Independent review required";
  return null;
}
function clean(p: string) {
  return p
    .replaceAll("\\", "/")
    .toLowerCase()
    .replace(/^\.\//, "")
    .split(/[*?[]/)[0]!
    .replace(/\/+$/, "");
}
export function conflict(a: Job, b: Job) {
  return (
    a.conflicts?.includes(b.id) ||
    b.conflicts?.includes(a.id) ||
    !a.ownedPaths.length ||
    !b.ownedPaths.length ||
    a.ownedPaths.some((left) =>
      b.ownedPaths.some((right) => {
        const x = clean(left),
          y = clean(right);
        return (
          !x ||
          !y ||
          x === "." ||
          y === "." ||
          x === y ||
          x.startsWith(y + "/") ||
          y.startsWith(x + "/")
        );
      }),
    )
  );
}
export function holdReason(t: Job, local: readonly Job[], busy: readonly Job[]) {
  const dep = t.dependsOn?.find(
    (id) => !local.some((j) => j.id === id && phaseOf(j) === "done" && !busy.includes(j)),
  );
  if (dep) return "Waiting for " + dep;
  const owner = busy.find(
    (b) =>
      b !== t &&
      (b.locks?.some((l) => t.locks?.includes(l)) || (local.includes(b) && conflict(t, b))),
  );
  return owner ? "Conflict with " + owner.id : null;
}
/** Everything holdReason would hold the task for, in words for the user. */
export function startWarnings(t: Job, local: readonly Job[], busy: readonly Job[]): string[] {
  const name = (j: Job) => `${j.id} (${j.title})`;
  const waits = (t.dependsOn ?? []).flatMap((id) => {
    const dep = local.find((j) => j.id === id);
    if (!dep) return [`It depends on ${id}, which is not in the roadmap.`];
    return phaseOf(dep) === "done" && !busy.includes(dep) ? [] : [`It waits for ${name(dep)}, which is not finished.`];
  });
  const clashes = busy.flatMap((b) => {
    if (b === t) return [];
    const lock = b.locks?.find((l) => t.locks?.includes(l));
    if (lock) return [`${name(b)} is running and uses the same lock: ${lock}.`];
    if (!local.includes(b) || !conflict(t, b)) return [];
    if (t.conflicts?.includes(b.id) || b.conflicts?.includes(t.id))
      return [`${name(b)} is running and is marked as conflicting with it.`];
    return t.ownedPaths.length && b.ownedPaths.length
      ? [`${name(b)} is running and works on the same files.`]
      : [`${name(b)} is running and may touch the same files: one of the two lists none.`];
  });
  return [...waits, ...clashes];
}
export function recommendation(t: Job, all: readonly Job[], available: Record<string, number>) {
  const models = new Set([t.model, ...all.map((j) => j.model)]);
  return [...models]
    .flatMap((model) => {
      const samples = all.filter(
        (j) =>
          j.model === model &&
          j.category === t.category &&
          j.startedAt &&
          j.finishedAt &&
          j.report &&
          phaseOf(j) === "done",
      );
      const avg = (f: (j: Job) => number) =>
        samples.reduce((s, j) => s + f(j), 0) / Math.max(1, samples.length);
      const quota =
        avg((j) => j.report?.quota ?? j.estimatedQuotaPercent) || t.estimatedQuotaPercent;
      const minutes = avg((j) => (Date.parse(j.finishedAt!) - Date.parse(j.startedAt!)) / 60000);
      const firstPass = avg((j) => Number(j.report?.reviews === 1));
      const defects = avg((j) => Number(j.defect === true));
      const reviews = avg((j) => j.report?.reviews ?? 1);
      const remaining = available[model] ?? 0;
      if (remaining < quota || (model !== t.model && samples.length < 3)) return [];
      return [
        {
          model,
          count: samples.length,
          quota,
          minutes,
          firstPass,
          reviews,
          defects,
          score:
            remaining * 0.2 - quota + firstPass * 20 - defects * 50 - reviews * 2 - minutes / 60,
        },
      ];
    })
    .toSorted((a, b) => b.score - a.score);
}

export interface QueueOrderContext {
  readonly policyPriority?: number;
  readonly targetDate?: string;
  readonly paceDelta?: Readonly<Record<string, number>>;
  readonly preferredModel?: string;
  readonly now?: number;
}
export function queueDispatchScore(
  t: Pick<Job, "model" | "priority" | "queueOrder">,
  ctx: QueueOrderContext = {},
): number {
  const now = ctx.now ?? Date.now();
  const days = ctx.targetDate ? (Date.parse(ctx.targetDate) - now) / 86400000 : 365;
  const paceBoost =
    ctx.paceDelta?.[t.model] !== undefined ? Math.round(ctx.paceDelta[t.model]! * 0.5) : 0;
  const preferredBoost = ctx.preferredModel === t.model ? 50 : 0;
  const priorityBoost = Math.round(t.priority ?? 0) * 100;
  return (
    (ctx.policyPriority ?? 1) * 100 +
    priorityBoost +
    preferredBoost +
    paceBoost +
    Math.max(0, 30 - days)
  );
}
export function compareQueueItems(
  a: {
    task: Pick<Job, "id" | "model" | "priority" | "queueOrder">;
    score: number;
    stageRank?: number;
  },
  b: {
    task: Pick<Job, "id" | "model" | "priority" | "queueOrder">;
    score: number;
    stageRank?: number;
  },
): number {
  const ar = a.stageRank ?? 0;
  const br = b.stageRank ?? 0;
  if (ar !== br) return br - ar;
  const ao =
    typeof a.task.queueOrder === "number" && Number.isFinite(a.task.queueOrder)
      ? a.task.queueOrder
      : null;
  const bo =
    typeof b.task.queueOrder === "number" && Number.isFinite(b.task.queueOrder)
      ? b.task.queueOrder
      : null;
  if (ao !== null && bo !== null && ao !== bo) return ao - bo;
  if (ao !== null && bo === null) return -1;
  if (ao === null && bo !== null) return 1;
  if (b.score !== a.score) return b.score - a.score;
  return a.task.id.localeCompare(b.task.id);
}

export function startScope(t: Job) {
  return JSON.stringify([
    t.id,
    t.title,
    t.summary,
    t.acceptance,
    t.ownedPaths,
    t.dependsOn ?? [],
    t.conflicts ?? [],
    t.locks ?? [],
    t.feedback ?? "",
    t.model,
    t.verifier,
    t.effort,
    t.resourceProfile,
    t.estimatedQuotaPercent,
    t.routeAutomatically ?? false,
    t.priority ?? 0,
    t.category ?? "",
    // Preserve existing approval digests for tasks without a custom prompt or decisions.
    ...(t.prompt ? [t.prompt] : []),
    ...(t.decisions?.length ? [t.decisions] : []),
  ]);
}
export interface StartIssueOptions {
  readonly requireOwnedPaths?: boolean;
  readonly requireCrossProviderVerifier?: boolean;
}

export function startIssue(t: Job, options?: StartIssueOptions) {
  if (t.status !== "todo" || phaseOf(t) !== "queued" || t.linkedThreadId)
    return "Queue an unstarted task";
  const pendingDecisions = openDecisions(t).length;
  if (pendingDecisions > 0)
    return `Answer ${pendingDecisions} design ${pendingDecisions === 1 ? "decision" : "decisions"} first`;
  if (!t.acceptance.length) return "Add acceptance criteria";
  if (options?.requireOwnedPaths && !t.ownedPaths.length) return "Add owned paths";
  if (
    options?.requireCrossProviderVerifier &&
    t.verifier !== NO_VERIFIER &&
    t.model.split("-")[0] === t.verifier.split("-")[0]
  )
    return "Choose a different verifier provider";
  return null;
}
