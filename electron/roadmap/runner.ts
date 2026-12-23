/**
 * One scheduler pass over every registered project's ROADMAP.json (ported from the fork's
 * roadmapRunner.ts). Each pass refreshes host telemetry, reconciles workers and reviewers with their
 * Chud Code sessions, checks implementation and review reports, advances phases, opens PRs for
 * PR-delivered tasks, and dispatches at most one approved worker, reviewer or integration.
 *
 * Differences from the fork are only where Chud Code differs: sessions replace T3 threads (see
 * WorkerShell), the launch callback starts a Chud Code session in its own git worktree, and a PR's
 * merge state is read through an injected `prState` (gh) instead of T3's PR snapshots.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { readFile } from 'node:fs/promises';
import {
  NO_VERIFIER,
  compareQueueItems,
  evidenceIssue,
  holdReason,
  mergeBranchEntries,
  openDecisions,
  phaseOf,
  queueDispatchScore,
  resolvedDecisions,
  roadmapRoute,
  transition,
  type Job,
  type Report,
} from '../../shared/roadmap';
import type { RoadmapActivity } from '../../shared/roadmapSession';
import {
  REVIEWER_CHAT_RULES,
  WORKER_CHAT_RULES,
  WORKER_REMAINING_ISSUES_RULE,
} from '../../shared/roadmapTaskChat';
import { OPERATION_MS } from '../../shared/roadmapLoad';
import { readRoadmap, saveRoadmap } from './store';
import { git, admission, integrate, telemetry, type Config } from './host';
import { commitLanding, mergeRefs, workerLanding, type Landing, type MergeRef } from './merged';
import { prepareDelivery, checkDelivery, type PublishRequest, type Delivery, type PullRequestState } from './pullRequest';
import { updateDelivery, consumeTicket, readLedger, ticketMatches } from './approvals';

export interface Project {
  id: string;
  workspaceRoot: string;
}

/** A Chud Code session as the scheduler sees it (the fork's thread shell). */
export interface WorkerShell {
  projectId: string;
  activity: RoadmapActivity;
  /** Provider that runs the session ("claude", "codex", "antigravity"): the fork's providerInstanceId. */
  provider: string;
  worktreePath?: string;
  /** The worktree's branch, which outlives the worktree. */
  branch?: string;
}

export interface LaunchInput {
  /** Session id the scheduler reserved in ROADMAP.json; the new session must use it. */
  threadId: string;
  projectId: string;
  title: string;
  provider: string;
  model: string;
  effort: string;
  /** Commit the worktree is cut from. */
  baseRef: string;
  /** Branch name for PR delivery; otherwise the launcher picks one. */
  branch?: string;
  role: 'worker' | 'reviewer';
  taskId: string;
  /** Reviewer: the worker session it checks. */
  workerId?: string;
  prompt: string;
}

type Document = {
  version: number;
  updatedAt: string;
  milestones: { tasks: Job[]; targetDate?: string }[];
  host?: Awaited<ReturnType<typeof telemetry>>;
  queuePaused?: boolean;
  mergeBranches?: unknown;
};

const active = (s: WorkerShell | null) => !!s && s.activity === 'active';

async function reportFile(dir: string, name: string) {
  const file = await git(dir, "rev-parse", "--path-format=absolute", "--git-path", name);
  return JSON.parse(await readFile(file, "utf8"));
}
const TASK_COMMIT_PREFIX = /^([A-Z]{2,5}-\d+)(?:[:\s-]|$)/i;
type MergedCommits = { ref: string; local: string; byTask: Map<string, Landing> };
async function collectMergedCommits(root: string, target: string): Promise<MergedCommits> {
  const local = "refs/heads/" + target;
  const ref = await git(root, "rev-parse", "--verify", "refs/remotes/origin/" + target)
    .then(() => "origin/" + target)
    .catch(() => local);
  const byTask = new Map<string, Landing>();
  for (const scan of new Set([ref, local])) {
    const raw = await git(root, "log", "--no-merges", "-n100", "--format=%H\t%s", scan).catch(
      () => "",
    );
    for (const line of raw.split(/\r?\n/)) {
      const tab = line.indexOf("\t");
      if (tab <= 0) continue;
      const sha = line.slice(0, tab).trim();
      const subject = line.slice(tab + 1).trim();
      const match = TASK_COMMIT_PREFIX.exec(subject);
      if (match?.[1]) {
        const id = match[1].toUpperCase();
        if (!byTask.has(id)) byTask.set(id, { on: scan, sha });
      }
    }
  }
  return { ref, local, byTask };
}
async function isMergedOnTarget(
  root: string,
  merged: MergedCommits,
  t: Job,
) {
  const commit = t.report?.commit ?? t.reviewedCommit;
  // Finished work is often merged locally and not pushed, so the local branch counts as well as origin's.
  if (commit)
    for (const ref of new Set([merged.ref, merged.local])) {
      const ancestor = await git(root, "merge-base", "--is-ancestor", commit, ref).then(
        () => true,
        () => false,
      );
      if (ancestor) return { on: ref, sha: commit };
    }
  return merged.byTask.get(t.id.toUpperCase()) ?? null;
}
/** Where the task's work landed. `refs` is null unless the project lists `mergeBranches`. */
async function findMerge(
  root: string,
  merged: MergedCommits,
  refs: MergeRef[] | null,
  t: Job,
  worker: WorkerShell | null,
  review: WorkerShell | null,
): Promise<Landing | null> {
  const onTarget = () => isMergedOnTarget(root, merged, t);
  if (worker?.activity === "waiting" || review?.activity === "waiting") return null;
  if (!refs) {
    const direct = await onTarget();
    if (direct) return direct;
    const targetRefs: MergeRef[] = [];
    for (const name of new Set([merged.ref, merged.local])) {
      const full = name === merged.local ? merged.local : "refs/remotes/" + name;
      const ok = await git(root, "rev-parse", "--verify", "--quiet", full + "^{commit}").then(
        () => true,
        () => false,
      );
      if (ok) targetRefs.push({ name, ref: full });
    }
    if (!targetRefs.length) return null;
    const found = await workerLanding(
      root,
      targetRefs,
      { worktreePath: worker?.worktreePath, branch: worker?.branch, base: t.reviewBase },
      false,
    );
    return found !== "unknown" ? found : null;
  }
  const found = await workerLanding(root, refs, {
    worktreePath: worker?.worktreePath,
    branch: worker?.branch,
    base: t.reviewBase,
  });
  if (found !== "unknown") return found;
  return (await onTarget()) ?? commitLanding(root, refs, t.report?.commit ?? t.reviewedCommit);
}
export async function tick(
  configPath: string | undefined,
  projects: readonly Project[],
  shell: (id: string) => Promise<WorkerShell | null>,
  launch: (input: LaunchInput) => Promise<unknown>,
  approvalsPath: string,
  sampleHost: typeof telemetry = telemetry,
  publish?: (req: PublishRequest) => Promise<string>,
  prState?: (url: string, cwd: string) => Promise<PullRequestState | null>,
  /** The task waits for the PM chat to update the plan: its worker doesn't start. */
  held?: (projectId: string, taskId: string) => boolean,
): Promise<void> {
  if (configPath && !isAbsolute(configPath)) throw Error("Use an absolute host policy path");
  const ledger = await readLedger(approvalsPath);
  const cfg: Config | undefined = configPath
    ? JSON.parse(await readFile(configPath, "utf8"))
    : ledger?.config;
  // Dashboard approvals always run on live load; ledgers written before that still hold fixed units.
  if (!configPath && cfg) delete cfg.capacity;
  if (!cfg || (!configPath && Date.parse(cfg.expiresAt) <= Date.now())) return;
  const roots = projects.filter((p) => Object.hasOwn(cfg.projects, p.workspaceRoot));
  if (!roots.length) return;
  const busy: Job[] = [];
  const reservations: (() => void)[] = [];
  const flush: (() => Promise<void>)[] = [];
  const queued: {
    task: Job;
    score: number;
    stageRank: number;
    /** "held": waits for the PM chat (planSync), so the next one gets its turn. */
    run: () => Promise<void | "held">;
  }[] = [];
  const quota = { ...cfg.quota };
  const now = new Date().toISOString();
  const host = await sampleHost(roots[0]!.workspaceRoot);
  // The load window changes every pass, so it stays out of the file.
  const { load: _load, ...hostRecord } = host;
  for (const p of projects) {
    if (roots.includes(p)) continue;
    const raw = await readRoadmap(join(p.workspaceRoot, "ROADMAP.json")).catch(() => null);
    if (!raw) continue;
    let tracked: Job[];
    try {
      tracked = (JSON.parse(raw) as Document).milestones.flatMap((m) => m.tasks);
    } catch {
      continue;
    }
    for (const other of tracked) {
      if (!other?.linkedThreadId) continue;
      const thread = await shell(other.linkedThreadId);
      if (thread?.projectId === p.id && active(thread)) busy.push(other);
    }
  }
  for (const project of roots) {
    const root = project.workspaceRoot,
      policy = cfg.projects[root]!;
    const path = join(root, "ROADMAP.json");
    let raw = await readRoadmap(path);
    if (!raw) continue;
    const doc: Document = JSON.parse(raw);
    if (doc.version !== 1) continue;
    const local = doc.milestones.flatMap((m) => m.tasks);
    if (new Set(local.map((t) => t.id)).size !== local.length) throw Error("Duplicate roadmap IDs");
    const save = async () => {
      doc.updatedAt = new Date().toISOString();
      const next = JSON.stringify(doc, null, 2) + "\n";
      await saveRoadmap(path, raw, next);
      raw = next;
    };
    const before = JSON.stringify(doc);
    if (!doc.host || Date.parse(now) - Date.parse(doc.host.at) > 55000) doc.host = hostRecord;
    if (cfg.paused) doc.queuePaused = true;
    else delete doc.queuePaused;
    const merged = await collectMergedCommits(root, policy.target);
    const listed = mergeBranchEntries(doc.mergeBranches);
    const refs = listed.length ? await mergeRefs(root, policy.target, listed) : null;
    for (const m of doc.milestones)
      for (const t of m.tasks) {
        const get = async (id?: string | null) => {
          if (!id) return null;
          const s = await shell(id);
          return s?.projectId === project.id ? s : null;
        };
        const worker = await get(t.linkedThreadId),
          review = await get(t.reviewThreadId);
        const receipt = t.startApproval ? ledger?.tickets[t.startApproval.token] : undefined;
        const forced = receipt?.forced === true;
        const allowed =
          policy.allowedTasks.includes(t.id) &&
          (!!configPath ||
            (!!receipt &&
              receipt.root === root &&
              receipt.id === t.id &&
              !!receipt.worker &&
              receipt.worker === t.linkedThreadId));
        if (!cfg.paused && t.queueReason === "Queue paused") {
          delete t.queueReason;
        }
        const state = phaseOf(t);
        if (!configPath && !allowed && state !== "queued") {
          if (active(worker) || active(review)) busy.push(t);
          continue;
        }
        if (
          (configPath || receipt?.worker) &&
          t.reviewThreadId &&
          t.history?.some((e) => e.phase === "verifying" && e.at.slice(0, 10) === now.slice(0, 10))
        )
          quota[t.verifier] = (quota[t.verifier] ?? 0) - t.estimatedQuotaPercent;
        if ((configPath || receipt?.worker) && t.startedAt?.slice(0, 10) === now.slice(0, 10))
          quota[t.model] = (quota[t.model] ?? 0) - (t.report?.quota ?? t.estimatedQuotaPercent);
        if (t.reservedUntil && t.reservedUntil <= now) {
          delete t.operation;
          delete t.reservedUntil;
        }
        if (active(worker) || active(review)) {
          busy.push(t);
          if (active(worker) && state !== "running") {
            delete t.reviewThreadId;
            delete t.reviewedCommit;
            delete t.approvedCommit;
            delete t.report;
            transition(t, "running", "Worker resumed");
          }
          if (t.requestedOperation && allowed && Date.parse(cfg.expiresAt) > Date.now()) {
            reservations.push(() => {
              if (!t.requestedOperation) return;
              const reason = admission(
                cfg,
                host,
                busy.filter((j) => j !== t),
                t.requestedOperation,
              );
              if (reason) t.queueReason = reason;
              else {
                t.operation = t.requestedOperation;
                t.reservedUntil = new Date(Date.now() + OPERATION_MS).toISOString();
                delete t.requestedOperation;
                delete t.queueReason;
              }
            });
          }
          continue;
        }
        if (
          state === "done" ||
          state === "backlog" ||
          state === "ready" ||
          state === "approved" ||
          state === "deferred" ||
          state === "rejected" ||
          state === "changes requested"
        )
          continue;
        if (
          state !== "queued" &&
          (state === "blocked" ||
            !worker?.worktreePath ||
            !existsSync(worker.worktreePath) ||
            policy.mode === "manual") &&
          (t.linkedThreadId || state === "blocked" || state === "ready to merge")
        ) {
          const landed = await findMerge(root, merged, refs, t, worker, review);
          if (landed) {
            t.integratedCommit = landed.sha;
            t.finishedAt = t.finishedAt ?? now;
            transition(t, "done", "Auto-reconciled: merged on " + landed.on + " at " + landed.sha.slice(0, 10));
            continue;
          }
        }
        if (state === "blocked" && (!worker || worker.activity !== "completed" || !worker.worktreePath))
          continue;
        if (
          state !== "queued" &&
          (!worker?.worktreePath ||
            !existsSync(worker.worktreePath) ||
            worker.activity !== "completed")
        ) {
          if (state !== "blocked")
            transition(
              t,
              "blocked",
              worker?.worktreePath && !existsSync(worker.worktreePath)
                ? "Worktree removed before merge"
                : worker
                  ? "Worker needs attention"
                  : "Linked thread unavailable",
            );
          continue;
        }
        const published = receipt?.delivery;
        if (
          published?.url &&
          receipt?.worker === t.linkedThreadId &&
          receipt?.root === root &&
          receipt.id === t.id &&
          published.publishing
        ) {
          t.pullRequest = {
            url: published.url,
            baseBranch: published.baseBranch,
            commit: published.publishing,
          };
          const snapshot =
            prState && worker?.worktreePath ? await prState(published.url, worker.worktreePath) : null;
          if (
            snapshot?.baseBranch === published.baseBranch &&
            snapshot.headBranch === published.branch &&
            snapshot.state === "merged"
          ) {
            t.finishedAt = now;
            transition(t, "done", "PR merged into " + published.baseBranch);
          } else if (snapshot?.state === "closed")
            transition(t, "changes requested", "PR closed without merging");
          else if (state !== "ready to merge")
            transition(t, "ready to merge", "PR opened to " + published.baseBranch);
          continue;
        }
        let verify = false;
        if (state !== "queued" && worker?.worktreePath) {
          try {
            const dir = worker.worktreePath;
            const head = await git(dir, "rev-parse", "HEAD");
            if (t.reviewBase === head) throw Error("No implementation commit");
            if (t.report && t.report.commit !== head) {
              delete t.reviewedCommit;
              delete t.approvedCommit;
              delete t.reviewThreadId;
              delete t.report;
              transition(t, "changes requested", "Commit changed. Submit fresh evidence.");
              continue;
            }
            if (!t.report) {
              const data: Report = await reportFile(dir, "t3-report.json");
              const issue = evidenceIssue({ ...t, report: data, reviewedCommit: head }, head);
              if (issue) throw Error(issue);
              t.report = data;
            }
            if (!t.reviewThreadId && state !== "integrated") {
              const landed = await findMerge(root, merged, refs, t, worker, review);
              if (landed) {
                t.integratedCommit = landed.sha;
                t.finishedAt = t.finishedAt ?? now;
                transition(
                  t,
                  "done",
                  "Auto-reconciled: merged on " + landed.on + " at " + landed.sha.slice(0, 10),
                );
                continue;
              }
            }
            if (!allowed) {
              t.queueReason = "Not enabled by host policy";
              continue;
            }
            if (t.verifier !== NO_VERIFIER && !t.reviewThreadId) verify = true;
            else if (
              t.verifier !== NO_VERIFIER &&
              (!review?.worktreePath || review.activity !== "completed")
            )
              throw Error("Review needs attention");
            else {
              if (t.verifier !== NO_VERIFIER && review?.worktreePath) {
                if (
                  review.provider !== roadmapRoute(t.verifier)?.instanceId ||
                  review.worktreePath === dir
                )
                  throw Error("Configured verifier provider in a separate worktree required");
                const result = await reportFile(review.worktreePath, "t3-review.json");
                if (
                  result.commit !== head ||
                  result.passed !== true ||
                  (await git(review.worktreePath, "rev-parse", "HEAD")) !== head
                ) {
                  transition(t, "changes requested", String(result.findings ?? "Review failed"));
                  continue;
                }
              }
              t.reviewedCommit = head;
              const issue = evidenceIssue(t, head);
              if (issue) throw Error(issue);
              if (receipt?.delivery && receipt.origin) {
                const d = receipt.delivery;
                if (
                  !receipt.worker ||
                  receipt.worker !== t.linkedThreadId ||
                  (t.verifier !== NO_VERIFIER &&
                    (d.review?.head !== head || d.review.thread !== t.reviewThreadId))
                )
                  throw Error("Review does not match approval");
                if (!d.url) {
                  if (d.publishing)
                    throw Error(
                      "PR submission already attempted. Check the worker branch before retrying manually.",
                    );
                  if (!publish || !(Date.parse(cfg.expiresAt) > Date.now()))
                    throw Error("PR publisher unavailable or policy expired");
                  await checkDelivery(dir, receipt.origin, d, head);
                  if ((await readRoadmap(path)) !== raw) throw Error("Roadmap changed");
                  await updateDelivery(approvalsPath, root, t, (current) => {
                    if (
                      current.publishing ||
                      current.review?.head !== head ||
                      current.review.thread !== t.reviewThreadId
                    )
                      throw Error("PR approval changed");
                    current.publishing = head;
                  });
                  try {
                    d.url = await publish({
                      cwd: dir,
                      projectId: project.id,
                      threadId: receipt.worker,
                      branch: d.branch,
                      baseBranch: d.baseBranch,
                      head,
                      title: t.id + " " + t.title,
                      body:
                        "## Summary\n" +
                        t.summary +
                        "\n\n## Independently verified criteria\n" +
                        t.acceptance.map((c) => "- " + c).join("\n") +
                        "\n\nReviewed commit: " +
                        head,
                    });
                    await updateDelivery(approvalsPath, root, t, (current) => {
                      current.url = d.url!;
                    });
                  } catch (error) {
                    transition(
                      t,
                      "changes requested",
                      "Check PR submission on " + d.branch + ": " + String(error).slice(0, 300),
                    );
                    continue;
                  }
                }
                t.pullRequest = { url: d.url, commit: head, baseBranch: d.baseBranch };
                if (state !== "ready to merge")
                  transition(t, "ready to merge", "PR opened to " + d.baseBranch);
                continue;
              }
              if (state !== "ready to merge" && state !== "integrated") {
                transition(t, "ready to merge", "Review passed");
                continue;
              }
              if (state === "ready to merge") {
                const target = await git(root, "rev-parse", "refs/heads/" + policy.target);
                if (policy.mode === "manual") {
                  if (
                    !(await git(root, "merge-base", "--is-ancestor", head, target).then(
                      () => true,
                      () => false,
                    ))
                  )
                    continue;
                } else {
                  if (policy.mode === "assisted" && t.approvedCommit !== head) continue;
                  if (!["assisted", "autonomous"].includes(policy.mode) || !policy.gate?.length)
                    throw Error("Missing integration policy");
                  queued.push({
                    task: t,
                    score: 100000,
                    stageRank: 2,
                    run: async () => {
                      const reason = admission(cfg, host, busy, "heavy");
                      if (reason) {
                        if (t.queueReason !== reason) {
                          t.queueReason = reason;
                          await save();
                        }
                        return;
                      }
                      delete t.queueReason;
                      if ((await readRoadmap(path)) !== raw) throw Error("Roadmap changed");
                      try {
                        await integrate(root, dir, head, policy, async () => {
                          if (
                            (await readRoadmap(path)) !== raw ||
                            JSON.stringify(cfg) !==
                              JSON.stringify(
                                configPath
                                  ? JSON.parse(await readFile(configPath, "utf8"))
                                  : undefined,
                              ) ||
                            Date.parse(cfg.expiresAt) <= Date.now()
                          )
                            throw Error("Approval or policy changed during validation");
                        });
                        transition(t, "integrated", "Regression gate passed");
                      } catch (err) {
                        delete t.approvedCommit;
                        transition(t, "changes requested", String(err).slice(0, 500));
                      }
                      await save();
                    },
                  });
                  continue;
                }
                transition(t, "integrated", "Target contains reviewed commit");
                continue;
              }
              await git(root, "merge-base", "--is-ancestor", head, "refs/heads/" + policy.target);
              t.integratedCommit = head;
              t.finishedAt = now;
              transition(t, "done", "Verified on " + policy.target);
              if (policy.cleanup && Date.parse(cfg.expiresAt) > Date.now()) {
                await save();
                // The fork passed "--porcelain --ignored" as one argument (which git rejects) and
                // read review.worktreePath without a reviewer; both fixed here.
                for (const cwd of [dir, review?.worktreePath])
                  if (
                    cwd &&
                    cwd !== root &&
                    (await git(cwd, "rev-parse", "HEAD").catch(() => "")) === head &&
                    !(await git(cwd, "status", "--porcelain", "--ignored").catch(() => "dirty"))
                  )
                    await git(root, "worktree", "remove", cwd).catch(() => {});
              }
              continue;
            }
          } catch (err) {
            const msg = String(err).slice(0, 400);
            if (state !== "blocked" || t.note !== msg) transition(t, "blocked", msg);
            continue;
          }
        }
        if (!verify && !ticketMatches(ledger, root, t)) {
          if (t.startApproval && ledger?.tickets[t.startApproval.token]) {
            delete t.startApproval;
            t.queueReason = "Approval missing, expired or task changed";
          }
          continue;
        }
        if (!policy.allowedTasks.includes(t.id)) {
          t.queueReason = "Not enabled by host policy";
          continue;
        }
        const score = queueDispatchScore(t, {
          policyPriority: policy.priority,
          ...(m.targetDate ? { targetDate: m.targetDate } : {}),
          ...(cfg.paceDelta ? { paceDelta: cfg.paceDelta } : {}),
          ...(cfg.preferredModel ? { preferredModel: cfg.preferredModel } : {}),
        });
        queued.push({
          task: t,
          score,
          stageRank: forced ? 3 : verify ? 1 : 0,
          run: async () => {
            if (!verify && held?.(project.id, t.id)) return "held";
            if (cfg.paused && !forced) {
              if (t.queueReason !== "Queue paused") {
                t.queueReason = "Queue paused";
                await save();
              }
              return;
            }
            // No fixed number of tasks at once: the PC's live load (admission) decides.
            const reason = forced
              ? null
              : (holdReason(t, local, busy) ?? admission(cfg, host, busy, t.resourceProfile));
            const model = verify ? t.verifier : t.model;
            const route = roadmapRoute(model);
            const paceBlocked =
              !verify &&
              !forced &&
              cfg.paceOnly === true &&
              cfg.paceDelta !== undefined &&
              (cfg.paceDelta[model] ?? 0) <= 0;
            const why =
              reason ??
              (!verify && openDecisions(t).length > 0
                ? "Awaiting design decision"
                : paceBlocked
                  ? "Waiting for positive pace delta vs target"
                  : !model || !route || (!forced && !(quota[model]! >= t.estimatedQuotaPercent))
                    ? "Quota or model unavailable"
                    : !t.acceptance.length
                      ? "Define acceptance criteria"
                      : null);
            if (why || !route || !model) {
              if (t.queueReason !== why && why) {
                t.queueReason = why;
                await save();
              }
              return;
            }
            const approvedTask = { ...t };
            const id = randomUUID();
            let delivery: Delivery | undefined;
            if (!verify && receipt?.origin) {
              try {
                delivery = await prepareDelivery(root, receipt.origin, id);
              } catch (error) {
                const msg = String(error);
                if (t.queueReason !== msg) {
                  t.queueReason = msg;
                  await save();
                }
                return;
              }
            }
            const base = verify
              ? t.report!.commit
              : (delivery?.baseCommit ??
                (await git(root, "rev-parse", "refs/heads/" + policy.target)));
            if (!verify && held?.(project.id, t.id)) return "held"; // answered meanwhile
            if (verify) {
              t.reviewThreadId = id;
              if (t.report) t.report.reviews = (t.report.reviews ?? 0) + 1;
            } else {
              t.linkedThreadId = id;
              t.startedAt = now;

              t.reviewBase = base;
              delete t.queueOrder;
              delete t.report;
              delete t.reviewThreadId;
              delete t.reviewedCommit;
              delete t.approvedCommit;
            }
            delete t.queueReason;
            transition(t, verify ? "verifying" : "running", "Reserved worker");
            await save();
            const decisions = resolvedDecisions(t);
            const text =
              (t.prompt ? t.prompt + "\n\n" : "") +
              (decisions.length > 0
                ? "Owner Decisions:\n" +
                  decisions.map((d) => `- ${d.question} -> ${d.answer}`).join("\n") +
                  "\n\n"
                : "") +
              JSON.stringify({
                id: t.id,
                title: t.title,
                ...(!t.prompt && { summary: t.summary }),
                acceptance: t.acceptance,
                paths: t.ownedPaths,
                feedback: t.feedback,
              }) +
              "\n" +
              (verify
                ? REVIEWER_CHAT_RULES +
                  " Independently review this exact checkout against " +
                  t.reviewBase +
                  ". Test all acceptance criteria and inspect evidence " +
                  JSON.stringify(t.report) +
                  ". Leave source unchanged. Write JSON {commit,passed,findings} to the file returned by git rev-parse --git-path t3-review.json."
                : WORKER_CHAT_RULES +
                  " " +
                  (t.verifier === NO_VERIFIER
                    ? "Implement, test, self-review, and commit. Write JSON {commit,criteria:[{criterion,evidence,passed}],remainingIssues:[],artifacts:[]} to the file returned by git rev-parse --git-path t3-report.json. Use full HEAD, exact criterion text, actual test results and visual evidence where relevant. " +
                      WORKER_REMAINING_ISSUES_RULE
                    : "Implement, test and commit. Write JSON {commit,criteria:[{criterion,evidence,passed}],remainingIssues:[],artifacts:[]} to the file returned by git rev-parse --git-path t3-report.json. Use full HEAD, exact criterion text, actual test results and visual evidence where relevant. " +
                      WORKER_REMAINING_ISSUES_RULE +
                      " Unless this task or the project's rules have you get your own review and merge your own work, the server requests independent review."));
            try {
              if (!verify) await consumeTicket(approvalsPath, root, approvedTask, id, delivery);
              else if (receipt?.delivery)
                await updateDelivery(approvalsPath, root, t, (d) => {
                  if (d.publishing) throw Error("Already submitted");
                  d.review = { thread: id, head: base };
                });

              await launch({
                threadId: id,
                projectId: project.id,
                // The chat's sidebar name: the task links to it by session id, not by this.
                title: (verify ? "Review: " : "") + (t.title || t.id),
                provider: route.instanceId,
                model: route.model,
                effort: t.effort,
                baseRef: base,
                ...(delivery ? { branch: delivery.branch } : {}),
                role: verify ? "reviewer" : "worker",
                taskId: t.id,
                ...(verify && t.linkedThreadId ? { workerId: t.linkedThreadId } : {}),
                prompt: text,
              });
            } catch (err) {
              transition(t, "blocked", String(err).slice(0, 400));
              await save();
            }
          },
        });
      }
    flush.push(async () => {
      if (before !== JSON.stringify(doc)) await save();
    });
  }
  for (const reserve of reservations) reserve();
  for (const write of flush) await write();
  if (!(Date.parse(cfg.expiresAt) > Date.now())) return;
  for (const entry of queued.sort(compareQueueItems)) {
    if ((await entry.run()) === "held") continue;
    if (!entry.task.queueReason) break;
  }
}
