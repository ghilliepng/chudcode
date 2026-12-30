/**
 * The Roadmap host in Chud Code's main process: the dashboard's ROADMAP.json reads and writes
 * (with one-use start approvals), the direct "Kick off" session, "Start now", and the background
 * scheduler that every 20 seconds runs one pass of ./runner over the registered projects.
 *
 * - Every worker is a top-level chat in its own worktree; its separate reviewer sits under it
 *   (shared/roadmapTaskChat.ts). The PM chat only plans and hears nothing about them.
 * - Passes and "Start now" run one at a time (`inLane`), so a task can't be started twice.
 * - Nothing starts without a valid approval: the runner only dispatches tasks whose token matches an
 *   unused, unexpired ticket in roadmap-approvals.json (outside every repository), or tasks an
 *   explicit host policy (CHUD_ROADMAP_CONFIG) allows.
 * - One host per workspace: each pass holds a heartbeat lock in the repository's git directory and
 *   skips projects another live host holds (a second Chud Code profile, a dev build).
 * - Answers to design decisions are saved here (`answer`). Typed ones go to the project's PM chat, and
 *   their task doesn't start until it has updated the plan (./planSync).
 * - stop() (app quit) clears the timer, refuses any launch still in flight and releases the locks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Project as ChudProject, Session, StreamEventPayload } from '../../shared/types';
import type {
  ExternalRoadmapStartRequest,
  ExternalRoadmapStartResult,
  ExternalRoadmapStartStatus,
  ExternalRoadmapTaskSummary,
  RoadmapAnswerRequest,
  RoadmapHostStatus,
  RoadmapKickoffRequest,
  RoadmapKickoffResult,
  RoadmapPlanStatus,
  RoadmapReadResult,
  RoadmapStartNowRequest,
  RoadmapStartNowResult,
  RoadmapStartsSettings,
  RoadmapTaskRef,
  RoadmapWriteRequest,
  RoadmapWriteResult,
} from '../../shared/roadmapIpc';
import {
  NO_VERIFIER,
  holdReason,
  isValidRoadmapEffortForModel,
  openDecisions,
  phaseOf,
  resetForNewChat,
  roadmapRoute,
  startable,
  startWarnings,
  transition,
  type Job,
  type RoadmapProviderId,
} from '../../shared/roadmap';
import { DEFAULT_LOAD_LIMITS } from '../../shared/roadmapLoad';
import { sessionActivityWithDescendants } from '../../shared/roadmapSession';
import type { RoadmapTaskLink } from '../../shared/roadmapTaskChat';
import { applyAnswer, type RawRoadmap } from './answer';
import {
  approvalPath,
  clearConflictRepairApproval,
  readLedger,
  registerConflictRepairApproval,
  registerStarts,
  revokeStartTicket,
  ticketMatches,
} from './approvals';
import { admission, git, telemetry, type Config, type Telemetry } from './host';
import { LoadSampler } from './loadSampler';
import { PlanSync, type PlanSyncDeps } from './planSync';
import { publishWithGh, pullRequestStateWithGh, type PublishRequest, type PullRequestState } from './pullRequest';
import { reconcileTaskPullRequest, tick, type LaunchInput, type WorkerShell } from './runner';
import type { GitPullRequestInfo } from '../../shared/gitActions';
import type { TaskPrContext } from '../gitActions';
import type { GateTurn } from '../heavyJobs';
import { readRoadmap, saveRoadmap } from './store';
import { RoadmapWatcher } from './watcher';

export const ROADMAP_FILE = 'ROADMAP.json';
const PASS_INTERVAL_MS = 20_000;
const LOCK_STALE_MS = 90_000;
/** An answer is written again this often when the PM chat or the scheduler wrote the file first. */
const ANSWER_ATTEMPTS = 6;
const ALREADY_RUNNING = 'This task already has a chat working on it.';

type RoadmapDoc = { version?: number; updatedAt?: string; queuePaused?: boolean; milestones: { tasks: Job[] }[] };
const DEFAULT_EXTERNAL_QUOTA: Record<string, number> = {
  astra: 100,
  gemini: 100,
  'gemini-helium': 100,
  'claude-fable': 100,
  'claude-opus': 100,
  'claude-sonnet': 100,
};
const tasksOf = (doc: RoadmapDoc): Job[] => doc.milestones.flatMap((m) => m.tasks);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface StoreLike {
  getSnapshot(): { projects: ChudProject[]; sessions?: Session[] };
  getProject(projectId: string): ChudProject | undefined;
  getSessionSummary(sessionId: string): Session | undefined;
  getSession(sessionId: string): Session | undefined;
  createSession(req: {
    id?: string;
    projectId: string;
    parentId?: string;
    title?: string;
    provider: Session['provider'];
    model: string;
    effort?: Session['effort'];
    codexEffort?: string;
    permissionMode?: Session['permissionMode'];
    claudeAccountId?: string | null;
  }): Session;
  scheduleSave(): void;
}

interface RunnerLike {
  sendMessage(
    req: { sessionId: string; prompt: string },
    internal?: { origin?: 'human' | 'peer' | 'side_event' | 'brief' | 'auto' }
  ): Promise<{ ok: boolean; error?: string }>;
  getPendingConfirmationForSession(sessionId: string): unknown;
  isSessionBusy(sessionId: string): boolean;
  getBackgroundTaskCount(sessionId: string): number;
}

interface WorktreeMaker {
  createRoadmapWorktree(
    baseCwd: string,
    nameSlug: string,
    opts: { baseCommit: string; branch?: string }
  ): Promise<{ path: string; branch: string; baseRef: string; repoRoot: string }>;
}

export interface RoadmapServiceDeps {
  store: StoreLike;
  runner: RunnerLike;
  worktrees: WorktreeMaker;
  emit: (event: StreamEventPayload) => void;
  /** News for the dashboard only; `emit` when unset. */
  notify?: (event: StreamEventPayload) => void;
  /** See PlanSyncDeps. */
  interrupted?: PlanSyncDeps['interrupted'];
  /** Chud Code's data folder (roadmap-approvals.json lives here). */
  stateDir: string;
  /** Absolute path of an optional host policy JSON (CHUD_ROADMAP_CONFIG). */
  policyPath?: string;
  /** Already-observed live provider remaining usage; never starts a model turn. */
  liveQuota?: () => Readonly<Record<string, number>>;
  /** True when the given provider is currently disconnected/unavailable in Chud Code. */
  isProviderDisconnected?: (provider: RoadmapProviderId) => boolean;
  /** Gaming Mode is on: tasks are judged as light work, because their heavy commands queue (heavyJobs.ts). */
  gamingMode?: () => boolean;
  /** A regression gate's turn as a build; null while it waits. */
  gateTurn?: (key: string, label: string) => GateTurn | null;
  /** Overrides for tests. */
  publish?: (req: PublishRequest) => Promise<string>;
  prState?: (url: string, cwd: string) => Promise<PullRequestState | null>;
  sampleHost?: (root: string) => Promise<Telemetry>;
  intervalMs?: number;
  planClock?: Pick<PlanSyncDeps, 'now' | 'setTimer' | 'clearTimer'>;
  log?: (line: string) => void;
}

/** The project's PM chat (`git config ch.pmChat`), as a bare session id. */
async function pmChatOf(root: string): Promise<string | null> {
  try {
    return (await git(root, 'config', '--get', 'ch.pmChat')).replace(/^local_/, '') || null;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return null; // not set
    throw error;
  }
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'task'
  );
}

export class RoadmapService {
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private passing: Promise<void> | null = null;
  /** Approvals or settings changed during a pass, which may have read the old ones: run another. */
  private again = false;
  private lastPassAt: number | null = null;
  private lastError: string | null = null;
  private lastTelemetry: Telemetry | null = null;
  private readonly sampler = new LoadSampler();
  private readonly hostId = randomUUID();
  private readonly heldLocks = new Set<string>();
  private lane: Promise<unknown> = Promise.resolve();
  private readonly prCache = new Map<string, { at: number; value: PullRequestState | null }>();

  /** Answers on their way to the PM chat, and the tasks waiting for them. */
  readonly plan: PlanSync;
  private readonly watcher: RoadmapWatcher;
  private readonly answering = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: RoadmapServiceDeps) {
    this.plan = new PlanSync({
      stateDir: deps.stateDir,
      store: deps.store,
      runner: deps.runner,
      pmChat: pmChatOf,
      readRoadmap: (root) => readRoadmap(path.join(root, ROADMAP_FILE)),
      roadmapFile: (root) => path.join(root, ROADMAP_FILE),
      interrupted: deps.interrupted,
      changed: (roadmapPlan) => this.notify({ type: 'roadmap-plan-status', roadmapPlan }),
      released: () => this.kick(),
      log: (line) => this.log(line),
      ...deps.planClock,
    });
    this.watcher = new RoadmapWatcher(ROADMAP_FILE, (projectId) => {
      this.notify({ type: 'roadmap-changed', projectId });
      this.plan.roadmapChanged(projectId);
    });
  }

  private notify(event: StreamEventPayload): void {
    (this.deps.notify ?? this.deps.emit)(event);
  }

  get approvalsFile(): string {
    return approvalPath(this.deps.stateDir);
  }

  private log(line: string): void {
    this.deps.log?.(line);
  }

  // ── Dashboard file access ──────────────────────────────────────────────────────────────────────

  private projectRoot(projectId: string): string | null {
    const project = this.deps.store.getProject(projectId);
    return project && path.isAbsolute(project.path) ? project.path : null;
  }

  async read(projectId: string): Promise<RoadmapReadResult> {
    const root = this.projectRoot(projectId);
    if (!root) throw new Error('Unknown project');
    this.watchProjects();
    const contents = await readRoadmap(path.join(root, ROADMAP_FILE));
    return { exists: contents !== null, contents };
  }

  /**
   * The fork's projects.writeFile with expectedRoadmap/roadmapStarts: a compare-and-swap write of
   * ROADMAP.json; with roadmapStarts it records the approvals and the host settings snapshot, and
   * puts the previous file back when that fails.
   */
  async write(req: RoadmapWriteRequest): Promise<RoadmapWriteResult> {
    const root = this.projectRoot(req.projectId);
    if (!root) return { ok: false, error: 'Unknown project' };
    const before = req.roadmapStarts && req.expectedRoadmap ? (JSON.parse(req.expectedRoadmap) as RoadmapDoc) : null;
    const again = before ? tasksOf(before).filter((t) => t.linkedThreadId && req.roadmapStarts!.ids.includes(t.id)) : [];
    if (!again.length) return this.writeFile(root, req);
    // Queueing a task again drops its old chat, which a pass may only just be creating: wait for that.
    return this.inLane(async () =>
      again.some((t) => this.taskActivity(req.projectId, t) === 'active')
        ? { ok: false, error: ALREADY_RUNNING }
        : this.writeFile(root, req)
    );
  }

  private async writeFile(root: string, req: RoadmapWriteRequest): Promise<RoadmapWriteResult> {
    const file = path.join(root, ROADMAP_FILE);
    try {
      if (req.roadmapStarts && !req.expectedRoadmap) {
        return { ok: false, error: 'Expected a registered roadmap' };
      }
      await saveRoadmap(file, req.expectedRoadmap, req.contents);
      if (req.roadmapStarts) {
        try {
          await registerStarts(this.approvalsFile, root, req.contents, req.roadmapStarts);
        } catch (error) {
          await saveRoadmap(file, req.contents, req.expectedRoadmap as string).catch(() => {});
          throw error;
        }
        this.kick();
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // ── Design decisions ───────────────────────────────────────────────────────────────────────────

  /** Saves one answer. Never fails because another write is going on: it is put into the newest file. */
  answer(req: RoadmapAnswerRequest): Promise<RoadmapWriteResult> {
    const run = (this.answering.get(req.projectId) ?? Promise.resolve()).then(() => this.saveAnswer(req));
    this.answering.set(
      req.projectId,
      run.catch(() => {})
    );
    return run.catch((error) => ({ ok: false as const, error: messageOf(error) }));
  }

  private async saveAnswer(req: RoadmapAnswerRequest): Promise<RoadmapWriteResult> {
    const root = this.projectRoot(req.projectId);
    if (!root) return { ok: false, error: 'Unknown project' };
    this.plan.touch();
    // The hold comes first: once the answer is in the file, nothing else keeps the task from starting.
    const sending = req.typed ? await this.plan.begin(req) : null;
    try {
      const changed = await this.writeAnswer(root, req);
      if (sending && changed) this.plan.commit(sending);
      else if (sending) this.plan.abort(sending);
      else if (changed || !req.typed) this.plan.supersede(req);
      return { ok: true };
    } catch (error) {
      if (sending) this.plan.abort(sending);
      throw error;
    } finally {
      this.plan.touch();
    }
  }

  /** False when the file already had this answer. */
  private async writeAnswer(root: string, req: RoadmapAnswerRequest): Promise<boolean> {
    const file = path.join(root, ROADMAP_FILE);
    for (let attempt = 1; ; attempt++) {
      let applied: ReturnType<typeof applyAnswer>;
      let raw: string | null;
      let next: string;
      try {
        raw = await readRoadmap(file);
        const doc = JSON.parse(raw ?? '{}') as RawRoadmap;
        applied = applyAnswer(doc, req, req.answer, new Date().toISOString());
        next = JSON.stringify(doc, null, 2) + '\n';
        if (typeof applied !== 'string' && applied.changed) await saveRoadmap(file, raw, next);
      } catch (error) {
        // Written by someone else in between, or caught half-written.
        if (attempt >= ANSWER_ATTEMPTS) throw error instanceof SyntaxError ? new Error('ROADMAP.json is not valid JSON right now.') : error;
        await new Promise((r) => setTimeout(r, 40 * attempt));
        continue;
      }
      if (raw === null) throw new Error('This project has no roadmap');
      if (typeof applied === 'string') throw new Error(applied);
      if (applied.revoked !== undefined) {
        try {
          await registerStarts(this.approvalsFile, root, next, { ...req.settings, ids: [applied.revoked] });
        } catch (error) {
          const undone = await saveRoadmap(file, next, raw).then(
            () => true,
            () => false
          );
          if (undone) throw error;
          // Changed again since, with the answer in it. The task has no approval in the file, so its old ticket is dead.
          this.log(`Could not record the withdrawn approval: ${messageOf(error)}`);
        }
        this.kick();
      }
      return applied.changed;
    }
  }

  planStatus(): RoadmapPlanStatus[] {
    return this.plan.status();
  }

  /** "Start anyway" on a task that waits for the PM chat. */
  releasePlanHold(ref: RoadmapTaskRef): void {
    this.plan.lift(ref.projectId, ref.taskId);
  }

  /** "Try again": sends the project's failed answers to the PM chat once more. */
  retryPlan(projectId: string): void {
    this.plan.retry(projectId);
  }

  /** Wired to the app's broadcast. */
  observe(event: StreamEventPayload): void {
    this.plan.observe(event);
  }

  /** The user is stopping this chat. */
  noteStop(sessionId: string): void {
    this.plan.noteStop(sessionId);
  }

  private watchProjects(): void {
    if (this.stopped) return;
    this.watcher.sync(this.deps.store.getSnapshot().projects.filter((p) => !!p));
  }

  // ── Starting tasks ─────────────────────────────────────────────────────────────────────────────

  /** Runs one thing at a time: scheduler passes, "Start now" and queueing a started task again. */
  private inLane<T>(work: () => Promise<T>): Promise<T> {
    const run = this.lane.then(work);
    this.lane = run.catch(() => {});
    return run;
  }

  /** What a task's chats are doing: "active" when either works, else its worker's, else "missing". */
  private taskActivity(projectId: string, t: Job): string {
    const of = (id?: string | null) => {
      const s = id ? this.shell(id) : null;
      return s?.projectId === projectId ? s.activity : 'missing';
    };
    return of(t.reviewThreadId) === 'active' ? 'active' : of(t.linkedThreadId);
  }

  /** The tasks being worked on in other projects, for shared locks. */
  private async busyElsewhere(projectId: string): Promise<Job[]> {
    const busy: Job[] = [];
    for (const p of this.deps.store.getSnapshot().projects) {
      if (!p || p.id === projectId || !path.isAbsolute(p.path)) continue;
      try {
        const raw = await readRoadmap(path.join(p.path, ROADMAP_FILE));
        if (raw) busy.push(...tasksOf(JSON.parse(raw)).filter((t) => this.taskActivity(p.id, t) === 'active'));
      } catch {
        // an unreadable roadmap elsewhere must not stop this start
      }
    }
    return busy;
  }

  /**
   * "Start now": approves one task past the queue's limits (PC budget, pace, plan usage, a
   * paused queue) and starts it straight away. Unfinished dependencies and clashes come back as
   * `confirm` until the request says the user confirmed them.
   */
  startNow(req: RoadmapStartNowRequest): Promise<RoadmapStartNowResult> {
    return this.inLane(() => this.startTask(req)).catch((error) => ({ ok: false as const, error: messageOf(error) }));
  }

  private async startTask(req: RoadmapStartNowRequest): Promise<RoadmapStartNowResult> {
    const root = this.projectRoot(req.projectId);
    if (!root) return { ok: false, error: 'Unknown project' };
    if (this.stopped) return { ok: false, error: 'Chud Code is shutting down' };
    const file = path.join(root, ROADMAP_FILE);
    const raw = await readRoadmap(file);
    if (!raw) return { ok: false, error: 'This project has no roadmap' };
    const doc = JSON.parse(raw) as RoadmapDoc;
    const tasks = tasksOf(doc);
    const t = tasks.find((j) => j.id === req.taskId);
    if (!t) return { ok: false, error: 'This task is no longer in the roadmap' };
    for (const j of tasks) {
      j.acceptance ??= [];
      j.ownedPaths ??= [];
    }

    const activity = this.taskActivity(req.projectId, t);
    const kind = startable(t, activity);
    if (!kind) {
      if (activity === 'active') return { ok: false, error: ALREADY_RUNNING };
      if (activity === 'waiting') return { ok: false, error: "This task's chat is waiting for you. Open it to carry on." };
      return { ok: false, error: `This task is ${phaseOf(t)}. Reopen or restore it first.` };
    }
    const hold = this.plan.holdText(req.projectId, t.id);
    if (hold) return { ok: false, error: hold };
    const open = openDecisions(t).length;
    if (open) return { ok: false, error: `Answer ${open} design ${open === 1 ? 'decision' : 'decisions'} first` };
    if (!t.acceptance.length) return { ok: false, error: 'Add acceptance criteria first' };
    if (!roadmapRoute(t.model)) return { ok: false, error: 'Pick a model for this task first' };
    if (t.verifier !== NO_VERIFIER && !roadmapRoute(t.verifier)) return { ok: false, error: 'Pick a reviewer for this task first' };
    if (!req.confirmed) {
      const busy = [
        ...tasks.filter((j) => this.taskActivity(req.projectId, j) === 'active'),
        ...(await this.busyElsewhere(req.projectId)),
      ];
      const confirm = startWarnings(t, tasks, busy);
      if (confirm.length) return { ok: false, confirm };
    }

    const pullRequest = t.startApproval?.pullRequest;
    if (kind === 'again') resetForNewChat(t, 'Started again by user');
    delete t.queueReason;
    delete t.routeAutomatically;
    transition(t, 'queued', 'Started now by user');
    t.startApproval = {
      token: randomUUID(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      ...(pullRequest ? { pullRequest } : {}),
    };
    doc.updatedAt = new Date().toISOString();
    const next = JSON.stringify(doc, null, 2) + '\n';
    await saveRoadmap(file, raw, next);
    try {
      await registerStarts(this.approvalsFile, root, next, { ...req.settings, ids: [t.id] }, true);
    } catch (error) {
      await saveRoadmap(file, next, raw).catch(() => {});
      throw error;
    }

    const failed = await this.pass(true).then(
      () => null,
      (error) => messageOf(error)
    );
    const after = tasksOf(JSON.parse((await readRoadmap(file)) ?? raw)).find((j) => j.id === t.id);
    const chat = after?.linkedThreadId ? this.deps.store.getSessionSummary(after.linkedThreadId) : undefined;
    if (after && chat && phaseOf(after) === 'running') return { ok: true, sessionId: chat.id };
    if (after && phaseOf(after) === 'blocked') return { ok: false, error: after.note ?? 'The chat could not be started' };
    const why = this.plan.holdText(req.projectId, t.id) ?? after?.queueReason ?? failed ?? 'the scheduler could not reach this project';
    return { ok: false, error: `Not started yet: ${why}. It is first in the queue and starts as soon as that clears.` };
  }

  /** Safe read-only task list for owner-enabled ChatGPT Dot local control (no tokens, paths, or prompts). */
  async listTasksForExternal(
    projectId: string
  ): Promise<{ ok: true; hasRoadmap: boolean; tasks: ExternalRoadmapTaskSummary[] } | { ok: false; error: string }> {
    const root = this.projectRoot(projectId);
    if (!root) return { ok: false, error: 'Unknown project.' };
    const raw = await readRoadmap(path.join(root, ROADMAP_FILE));
    if (raw === null) return { ok: true, hasRoadmap: false, tasks: [] };
    let doc: RoadmapDoc;
    try {
      doc = JSON.parse(raw) as RoadmapDoc;
    } catch {
      return { ok: false, error: 'ROADMAP.json is not valid JSON.' };
    }
    if (doc.version !== 1 || !Array.isArray(doc.milestones)) {
      return { ok: false, error: 'Invalid ROADMAP.json format.' };
    }
    const tasks = tasksOf(doc).map((t): ExternalRoadmapTaskSummary => ({
      id: t.id,
      title: t.title,
      phase: phaseOf(t),
      status: t.status,
      model: t.model,
      effort: t.effort,
      verifier: t.verifier,
      resourceProfile: t.resourceProfile,
      dependsOn: Array.isArray(t.dependsOn) ? [...t.dependsOn] : [],
      openDecisions: openDecisions(t).length,
      hasAcceptance: Array.isArray(t.acceptance) && t.acceptance.length > 0,
      linkedThreadId: t.linkedThreadId ?? null,
      hasPullRequest: Boolean(t.pullRequest?.url),
      queueReason: t.queueReason ?? null,
    }));
    return { ok: true, hasRoadmap: true, tasks };
  }

  async getTaskForExternal(
    projectId: string,
    taskId: string
  ): Promise<{ ok: true; task: ExternalRoadmapTaskSummary } | { ok: false; status: number; error: string }> {
    const list = await this.listTasksForExternal(projectId);
    if (!list.ok) return { ok: false, status: list.error === 'Unknown project.' ? 404 : 500, error: list.error };
    if (!list.hasRoadmap) return { ok: false, status: 404, error: 'This project has no ROADMAP.json.' };
    const task = list.tasks.find((t) => t.id === taskId);
    if (!task) return { ok: false, status: 404, error: `Task ${taskId} was not found in ROADMAP.json.` };
    return { ok: true, task };
  }

  /**
   * Owner-opt-in start path for the authenticated ChatGPT Dot local bridge.
   * Uses the normal dashboard queue/start path (`forced = false`) and honors every dependency,
   * conflict/lock, PC resource limit, schedule window, quota, pace, pause, open decision, plan hold,
   * acceptance criteria, and approval boundary. Never force-starts, never changes permission modes,
   * and never impersonates the human.
   */
  startTaskForExternal(req: ExternalRoadmapStartRequest): Promise<ExternalRoadmapStartResult> {
    return this.inLane(() => this.runExternalStart(req)).catch((error) => ({
      ok: false,
      status: 'blocked' as const,
      reason: 'internal_error',
      message: messageOf(error),
      error: messageOf(error),
      projectId: req.projectId,
      taskId: req.taskId,
      model: req.model,
      effort: req.effort,
    }));
  }

  private async runExternalStart(req: ExternalRoadmapStartRequest): Promise<ExternalRoadmapStartResult> {
    const route = roadmapRoute(req.model);
    const makeResult = (
      status: ExternalRoadmapStartStatus,
      ok: boolean,
      message: string,
      extra: Partial<ExternalRoadmapStartResult> = {}
    ): ExternalRoadmapStartResult => ({
      ok,
      status,
      message,
      ...(ok ? {} : { error: message }),
      projectId: req.projectId,
      taskId: req.taskId,
      ...(route ? { model: req.model, resolvedModel: route.model, provider: route.instanceId } : {}),
      effort: req.effort,
      ...extra,
    });

    if (!route || !isValidRoadmapEffortForModel(req.model, req.effort)) {
      return makeResult('blocked', false, 'Unsupported roadmap model or effort.', { reason: 'invalid_model_or_effort' });
    }
    const root = this.projectRoot(req.projectId);
    if (!root) {
      return makeResult('blocked', false, 'Unknown project.', { reason: 'unknown_project' });
    }
    if (this.stopped) {
      return makeResult('blocked', false, 'Chud Code is shutting down.', { reason: 'host_shutting_down' });
    }
    if (this.deps.isProviderDisconnected?.(route.instanceId)) {
      return makeResult(
        'blocked',
        false,
        `Provider ${route.instanceId} is currently disconnected. Reconnect it in Chud Code first.`,
        { reason: 'provider_disconnected' }
      );
    }

    const file = path.join(root, ROADMAP_FILE);
    const raw = await readRoadmap(file);
    if (!raw) {
      return makeResult('blocked', false, 'This project has no ROADMAP.json.', { reason: 'no_roadmap' });
    }
    let doc: RoadmapDoc;
    try {
      doc = JSON.parse(raw) as RoadmapDoc;
    } catch {
      return makeResult('blocked', false, 'ROADMAP.json is not valid JSON.', { reason: 'invalid_roadmap' });
    }
    if (doc.version !== 1 || !Array.isArray(doc.milestones)) {
      return makeResult('blocked', false, 'Invalid ROADMAP.json format.', { reason: 'invalid_roadmap' });
    }
    const tasks = tasksOf(doc);
    if (new Set(tasks.map((j) => j.id)).size !== tasks.length) {
      return makeResult('blocked', false, 'ROADMAP.json contains duplicate task IDs.', { reason: 'duplicate_task_ids' });
    }
    const t = tasks.find((j) => j.id === req.taskId);
    if (!t) {
      return makeResult('blocked', false, `Task ${req.taskId} was not found in ROADMAP.json.`, { reason: 'task_not_found' });
    }
    for (const j of tasks) {
      j.acceptance ??= [];
      j.ownedPaths ??= [];
    }

    const activity = this.taskActivity(req.projectId, t);
    const phase = phaseOf(t);

    if (activity === 'active') {
      return makeResult('blocked', false, ALREADY_RUNNING, {
        reason: 'already_running',
        phase,
        ...(t.linkedThreadId ? { sessionId: t.linkedThreadId } : {}),
      });
    }
    if (activity === 'waiting') {
      return makeResult(
        'confirmation_required',
        false,
        "This task's chat is waiting for direct owner confirmation in Chud Code. Open it to continue.",
        {
          reason: 'awaiting_owner_confirmation',
          phase,
          ...(t.linkedThreadId ? { sessionId: t.linkedThreadId } : {}),
        }
      );
    }
    if (phase === 'done' || phase === 'integrated') {
      return makeResult('blocked', false, `Task ${t.id} is already ${phase}.`, {
        reason: 'already_completed',
        phase,
        ...(t.linkedThreadId ? { sessionId: t.linkedThreadId } : {}),
      });
    }
    if (phase === 'ready to merge' || phase === 'awaiting remote review') {
      return makeResult('blocked', false, `Task ${t.id} is ${phase} and cannot be started again.`, {
        reason: 'awaiting_review_or_merge',
        phase,
        ...(t.linkedThreadId ? { sessionId: t.linkedThreadId } : {}),
      });
    }
    if (phase === 'verifying') {
      return makeResult('blocked', false, `Task ${t.id} is already verifying.`, {
        reason: 'already_verifying',
        phase,
        ...(t.linkedThreadId ? { sessionId: t.linkedThreadId } : {}),
      });
    }
    if (phase === 'deferred' || phase === 'rejected') {
      return makeResult(
        'confirmation_required',
        false,
        `Task ${t.id} is ${phase}. Restore or reopen it directly in the Chud Code dashboard first.`,
        { reason: 'task_requires_owner_reopen', phase }
      );
    }
    if (t.linkedThreadId || t.pullRequest?.url || phase === 'running' || phase === 'blocked' || phase === 'changes requested') {
      return makeResult(
        'confirmation_required',
        false,
        `Task ${t.id} already has a prior chat, pull request, or active lifecycle state (${phase}). Restarting it requires direct owner confirmation in the Chud Code dashboard.`,
        {
          reason: 'restart_requires_owner_confirmation',
          phase,
          ...(t.linkedThreadId ? { sessionId: t.linkedThreadId } : {}),
        }
      );
    }
    if (startable(t, activity) !== 'new') {
      return makeResult(
        'confirmation_required',
        false,
        `Task ${t.id} is in phase "${phase}" and requires direct owner review in Chud Code.`,
        { reason: 'not_startable', phase }
      );
    }

    const pendingDecisions = openDecisions(t);
    if (pendingDecisions.length > 0) {
      return makeResult(
        'confirmation_required',
        false,
        `Answer ${pendingDecisions.length} design ${pendingDecisions.length === 1 ? 'decision' : 'decisions'} directly in the Chud Code dashboard first.`,
        {
          reason: 'open_decisions',
          phase,
          openDecisions: pendingDecisions.length,
          warnings: pendingDecisions.map((d) => d.question),
        }
      );
    }

    const hold = this.plan.holdText(req.projectId, t.id);
    if (hold) {
      return makeResult('blocked', false, hold, { reason: 'plan_sync_hold', phase, queueReason: hold });
    }
    if (!t.acceptance.length) {
      return makeResult('blocked', false, 'Add acceptance criteria first.', {
        reason: 'missing_acceptance_criteria',
        phase,
      });
    }
    if (t.verifier !== NO_VERIFIER && !roadmapRoute(t.verifier)) {
      return makeResult('blocked', false, 'Pick a valid reviewer for this task first.', {
        reason: 'invalid_verifier',
        phase,
      });
    }

    const ledger = await readLedger(this.approvalsFile).catch(() => null);
    const hadMatchingApproval = Boolean(t.startApproval && ticketMatches(ledger, root, t));
    if (hadMatchingApproval && (t.model !== req.model || t.effort !== req.effort)) {
      return makeResult(
        'confirmation_required',
        false,
        `Task ${t.id} is already queued with an active approval for ${t.model} (${t.effort}). Changing an already-approved queued task requires direct owner confirmation in Chud Code.`,
        { reason: 'queued_with_different_settings', phase }
      );
    }

    let policyCfg: Config | null = null;
    if (this.deps.policyPath) {
      try {
        policyCfg = JSON.parse(fs.readFileSync(this.deps.policyPath, 'utf8')) as Config;
      } catch {
        return makeResult('blocked', false, 'Roadmap host policy could not be read.', {
          reason: 'host_policy_unavailable',
          phase,
        });
      }
      if (!policyCfg || !(Date.parse(policyCfg.expiresAt) > Date.now())) {
        return makeResult('blocked', false, 'Roadmap host policy has expired.', {
          reason: 'host_policy_expired',
          phase,
        });
      }
      if (!Object.hasOwn(policyCfg.projects, root) || !policyCfg.projects[root]!.allowedTasks.includes(t.id)) {
        return makeResult('blocked', false, `Task ${t.id} is not enabled by the host roadmap policy.`, {
          reason: 'host_policy_disallowed',
          phase,
        });
      }
    }

    const busy = [
      ...tasks.filter((j) => this.taskActivity(req.projectId, j) === 'active'),
      ...(await this.busyElsewhere(req.projectId)),
    ];
    const warnings = startWarnings(t, tasks, busy);
    if (warnings.length > 0) {
      const heldWhy = holdReason(t, tasks, busy) ?? warnings[0]!;
      return makeResult('blocked', false, `Task ${t.id} cannot start yet: ${warnings[0]}`, {
        reason: 'dependency_or_conflict_blocked',
        phase,
        warnings,
        queueReason: heldWhy,
      });
    }

    const effectiveLimits = policyCfg?.limits
      ? { ...policyCfg.limits }
      : ledger?.config?.limits
        ? { ...ledger.config.limits }
        : { ...DEFAULT_LOAD_LIMITS };
    const effectiveWindows = (policyCfg?.windows ?? ledger?.config?.windows ?? []).map((w) => ({
      days: [...w.days],
      start: w.start,
      end: w.end,
      mode: w.mode,
    }));
    const effectiveQuota = policyCfg
      ? { ...policyCfg.quota }
      : ledger?.config?.quota
        ? { ...ledger.config.quota }
        : { ...DEFAULT_EXTERNAL_QUOTA };
    const effectivePaused = policyCfg ? policyCfg.paused === true : ledger?.config?.paused === true || doc.queuePaused === true;
    const effectivePaceOnly = policyCfg ? policyCfg.paceOnly : ledger?.config?.paceOnly;
    const effectivePaceDelta = policyCfg?.paceDelta
      ? { ...policyCfg.paceDelta }
      : ledger?.config?.paceDelta
        ? { ...ledger.config.paceDelta }
        : undefined;
    const effectivePreferredModel = policyCfg?.preferredModel ?? ledger?.config?.preferredModel;

    const effectiveCfg: Config = policyCfg
      ? policyCfg
      : {
          projects: ledger?.config?.projects ?? {},
          limits: effectiveLimits,
          windows: effectiveWindows,
          quota: effectiveQuota,
          ...(effectivePaceOnly !== undefined ? { paceOnly: effectivePaceOnly } : {}),
          ...(effectivePaceDelta ? { paceDelta: effectivePaceDelta } : {}),
          ...(effectivePreferredModel ? { preferredModel: effectivePreferredModel } : {}),
          paused: effectivePaused,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        };

    if (effectivePaused) {
      return makeResult('blocked', false, 'Roadmap queue is paused. Resume it in Chud Code before starting tasks.', {
        reason: 'queue_paused',
        phase,
        queueReason: 'Queue paused',
      });
    }

    const sample = this.deps.sampleHost ?? telemetry;
    const sampled = await sample(root);
    this.lastTelemetry = sampled;
    const host = { load: this.sampler.window(), ...sampled };
    const gaming = this.deps.gamingMode?.() === true;
    const admissionReason = admission(effectiveCfg, host, busy, t.resourceProfile, new Date(), gaming);
    if (admissionReason) {
      const isWindow = admissionReason === 'exclusive' || admissionReason === 'light-only';
      return makeResult('blocked', false, `Task ${t.id} cannot start right now: ${admissionReason}.`, {
        reason: isWindow ? 'schedule_window' : 'resource_limit',
        phase,
        queueReason: admissionReason,
      });
    }

    if (effectivePaceOnly === true && effectivePaceDelta !== undefined && (effectivePaceDelta[req.model] ?? 0) <= 0) {
      return makeResult('blocked', false, 'Waiting for positive pace delta vs target.', {
        reason: 'pace_limit',
        phase,
        queueReason: 'Waiting for positive pace delta vs target',
      });
    }

    const live = this.deps.policyPath ? {} : (this.deps.liveQuota?.() ?? {});
    const quotaWithLive = { ...effectiveQuota, ...live };
    if (!(quotaWithLive[req.model]! >= t.estimatedQuotaPercent)) {
      const why = Object.hasOwn(live, req.model)
        ? 'Waiting for provider usage allowance'
        : 'Waiting for estimated quota budget';
      return makeResult('blocked', false, `${why}.`, {
        reason: 'quota_limit',
        phase,
        queueReason: why,
      });
    }

    const beforeTaskSnapshot = structuredClone(t);
    let issuedToken: string | null = null;

    if (!hadMatchingApproval) {
      const minQueueOrder = tasks.reduce<number | null>(
        (min, j) =>
          typeof j.queueOrder === 'number' && Number.isFinite(j.queueOrder)
            ? min === null
              ? j.queueOrder
              : Math.min(min, j.queueOrder)
            : min,
        null
      );
      const pullRequest = t.startApproval?.pullRequest;
      t.model = req.model;
      t.effort = req.effort;
      t.queueOrder = minQueueOrder !== null ? minQueueOrder - 1 : 0;
      delete t.queueReason;
      delete t.routeAutomatically;
      transition(
        t,
        'queued',
        `Queued via ChatGPT Dot (owner-authorized; model=${req.model}, effort=${req.effort}, requestId=${req.requestId})`
      );
      issuedToken = randomUUID();
      t.startApproval = {
        token: issuedToken,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        ...(pullRequest ? { pullRequest } : {}),
      };
      doc.updatedAt = new Date().toISOString();
      const next = JSON.stringify(doc, null, 2) + '\n';
      await saveRoadmap(file, raw, next);

      const startsSettings: RoadmapStartsSettings = {
        ids: [t.id],
        limits: effectiveLimits,
        windows: effectiveWindows,
        quota: effectiveQuota,
        ...(effectivePaceOnly !== undefined ? { paceOnly: effectivePaceOnly } : {}),
        ...(effectivePaceDelta ? { paceDelta: effectivePaceDelta } : {}),
        ...(effectivePreferredModel ? { preferredModel: effectivePreferredModel } : {}),
        paused: effectivePaused,
      };
      try {
        await registerStarts(this.approvalsFile, root, next, startsSettings, false);
      } catch (error) {
        await saveRoadmap(file, next, raw).catch(() => {});
        throw error;
      }
    }

    const runOnePass = () =>
      this.pass(true).then(
        () => null,
        (error) => messageOf(error)
      );

    let failed = await runOnePass();
    let afterRaw = (await readRoadmap(file)) ?? raw;
    let after = tasksOf(JSON.parse(afterRaw) as RoadmapDoc).find((j) => j.id === t.id);

    // If a higher-stage verifier or repair took the single dispatch slot on pass 1 and our task
    // still has no hold/queueReason, run one follow-up pass under live admission rules.
    if (!failed && after && phaseOf(after) === 'queued' && !after.queueReason && !after.linkedThreadId) {
      failed = await runOnePass();
      afterRaw = (await readRoadmap(file)) ?? afterRaw;
      after = tasksOf(JSON.parse(afterRaw) as RoadmapDoc).find((j) => j.id === t.id);
    }

    const chat = after?.linkedThreadId ? this.deps.store.getSessionSummary(after.linkedThreadId) : undefined;
    if (after && chat && phaseOf(after) === 'running') {
      this.notify({ type: 'roadmap-changed', projectId: req.projectId });
      this.log(
        `Roadmap: started task ${t.id} via ${req.actor} (session=${chat.id}, model=${req.model}, effort=${req.effort}, requestId=${req.requestId})`
      );
      return makeResult('started', true, `Started roadmap task ${t.id} on ${req.model} (${req.effort}).`, {
        phase: 'running',
        sessionId: chat.id,
      });
    }

    if (after && phaseOf(after) === 'blocked') {
      return makeResult('blocked', false, after.note ?? 'The task chat could not be started.', {
        reason: 'launch_failed',
        phase: 'blocked',
        ...(after.linkedThreadId ? { sessionId: after.linkedThreadId } : {}),
      });
    }

    // Do not leave a newly added unused approval ticket sitting in the queue if this call was blocked.
    if (issuedToken) {
      try {
        const latestRaw = await readRoadmap(file);
        if (latestRaw) {
          const latestDoc = JSON.parse(latestRaw) as RoadmapDoc;
          let restored = false;
          for (const m of latestDoc.milestones) {
            const idx = m.tasks.findIndex((j) => j.id === t.id);
            if (idx !== -1 && m.tasks[idx]!.startApproval?.token === issuedToken && !m.tasks[idx]!.linkedThreadId) {
              m.tasks[idx] = beforeTaskSnapshot;
              restored = true;
              break;
            }
          }
          if (restored) {
            latestDoc.updatedAt = new Date().toISOString();
            await saveRoadmap(file, latestRaw, JSON.stringify(latestDoc, null, 2) + '\n');
          }
        }
      } catch {
        // Best-effort restore; revoking the unused ticket below still prevents auto-start.
      }
      await revokeStartTicket(this.approvalsFile, root, t.id, issuedToken).catch(() => {});
    }

    const why =
      this.plan.holdText(req.projectId, t.id) ??
      after?.queueReason ??
      failed ??
      'the scheduler could not start this task right now';
    return makeResult('blocked', false, `Task ${t.id} was not started: ${why}.`, {
      reason: 'scheduler_blocked',
      phase: hadMatchingApproval ? (after ? phaseOf(after) : phase) : phase,
      queueReason: after?.queueReason ?? why,
    });
  }

  /** Direct "Kick off": a chat in a fresh worktree off the project's checked-out commit. Nothing is sent. */
  async kickoff(req: RoadmapKickoffRequest): Promise<RoadmapKickoffResult> {
    const project = this.deps.store.getProject(req.projectId);
    if (!project) return { ok: false, error: 'Unknown project' };
    const hold = this.plan.holdText(req.projectId, req.taskId);
    if (hold) return { ok: false, error: hold };
    try {
      const head = await git(project.path, 'rev-parse', 'HEAD');
      const wt = await this.deps.worktrees.createRoadmapWorktree(project.path, slug(req.title), { baseCommit: head });
      const session = this.createWorkerSession({
        project,
        link: { id: req.taskId, role: 'worker' },
        title: req.title,
        provider: req.provider,
        model: req.model,
        effort: req.effort,
        worktree: wt,
      });
      return { ok: true, sessionId: session.id };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private createWorkerSession(input: {
    id?: string;
    project: ChudProject;
    link: RoadmapTaskLink;
    /** Reviewer: the worker it sits under. */
    parentId?: string;
    title: string;
    provider: string;
    model: string;
    effort: string;
    worktree: { path: string; branch: string; baseRef: string; repoRoot: string };
  }): Session {
    const provider = input.provider as Session['provider'];
    const session = this.deps.store.createSession({
      ...(input.id ? { id: input.id } : {}),
      projectId: input.project.id,
      ...(input.parentId ? { parentId: input.parentId } : {}),
      title: input.title,
      provider,
      model: input.model,
      effort: input.effort as Session['effort'],
      // GPT takes its own effort id; the roadmap's low/medium/high/xhigh are valid Codex ids.
      ...(provider === 'codex' ? { codexEffort: input.effort } : {}),
      // The fork launches workers in full-access mode; Chud Code's highest offered mode is "auto",
      // and GPT sessions also get Full access (no sandbox) as the fork's Codex workers had.
      permissionMode: 'auto',
      // The roadmap's quota checks read this PC's Claude login, so its workers run on it too.
      claudeAccountId: null,
    });
    session.roadmapTask = input.link;
    session.cwd = input.worktree.path;
    session.worktree = input.worktree;
    if (provider === 'codex') session.codexFullAccess = true;
    this.deps.store.scheduleSave();
    this.deps.emit({ type: 'session-created', session });
    return session;
  }

  // ── Scheduler ──────────────────────────────────────────────────────────────────────────────────

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.sampler.start();
    this.plan.start();
    this.watchProjects();
    this.schedule(5_000);
  }

  stop(): void {
    this.stopped = true;
    this.plan.stop();
    this.watcher.close();
    this.sampler.stop();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const lock of this.heldLocks) {
      try {
        const held = JSON.parse(fs.readFileSync(lock, 'utf8')) as { hostId?: string };
        if (held.hostId === this.hostId) fs.unlinkSync(lock);
      } catch {
        // gone or unreadable: nothing to release
      }
    }
    this.heldLocks.clear();
  }

  /** Run a pass soon (after an approval), without waiting for the 20 s timer. */
  kick(): void {
    if (this.stopped) return;
    if (this.passing) this.again = true;
    else this.schedule(500);
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runPass().finally(() => this.schedule(this.again ? 500 : (this.deps.intervalMs ?? PASS_INTERVAL_MS)));
    }, delay);
  }

  /** One scheduler pass (also called directly by tests). */
  runPass(): Promise<void> {
    if (this.passing) return this.again ? this.passing.then(() => this.runPass()) : this.passing;
    this.again = false;
    this.watchProjects();
    this.passing = this.inLane(() => this.pass())
      .then(() => {
        this.lastError = null;
      })
      .catch((error) => {
        this.lastError = messageOf(error);
        this.log(`Roadmap scheduler: ${this.lastError}`);
      })
      .finally(() => {
        this.lastPassAt = Date.now();
        this.passing = null;
      });
    return this.passing;
  }

  /** `soon`: the user is waiting, so a PC sample up to a minute old will do. */
  private async pass(soon = false): Promise<void> {
    const policyPath = this.deps.policyPath;
    const ledger = await readLedger(this.approvalsFile).catch(() => null);
    const registered = policyPath
      ? null
      : new Set(Object.keys(ledger?.config.projects ?? {}).map((r) => this.norm(r)));
    const projects: { id: string; workspaceRoot: string; collaborativePr?: boolean }[] = [];
    for (const p of this.deps.store.getSnapshot().projects) {
      if (!p || !path.isAbsolute(p.path)) continue;
      const mine = registered === null || registered.has(this.norm(p.path)) ? await this.acquireLock(p.path) : true;
      if (mine) {
        projects.push({
          id: p.id,
          workspaceRoot: p.path,
          ...(p.gitWorkflowMode === 'collaborative-pr' ? { collaborativePr: true } : {}),
        });
      }
    }
    const sample = this.deps.sampleHost ?? telemetry;
    await tick(
      policyPath,
      projects,
      async (id) => this.shell(id),
      async (input) => this.launch(input),
      this.approvalsFile,
      async (root) => {
        const last = this.lastTelemetry;
        const recent = soon && last && Date.now() - Date.parse(last.at) < 60_000;
        const t = recent ? last : await sample(root);
        this.lastTelemetry = t;
        // Taken fresh on every pass, also when the slower readings above are reused.
        return { load: this.sampler.window(), ...t };
      },
      this.deps.publish ?? ((req) => publishWithGh(req)),
      (url, cwd) => this.cachedPrState(url, cwd),
      (projectId, taskId) => this.plan.held(projectId, taskId),
      this.deps.liveQuota?.(),
      (input) => this.resumeReviewRepair(input),
      this.deps.gateTurn && { gamingMode: this.deps.gamingMode?.() === true, gateTurn: this.deps.gateTurn }
    );
  }

  private norm(p: string): string {
    return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  }

  private shell(id: string): WorkerShell | null {
    const s = this.deps.store.getSessionSummary(id);
    if (!s) return null;
    const allSessions = this.deps.store.getSnapshot().sessions ?? [];
    return {
      projectId: s.projectId,
      activity: sessionActivityWithDescendants(s, allSessions, (sid) =>
        !!this.deps.runner.getPendingConfirmationForSession(sid)
      ),
      provider: s.provider,
      ...(s.roadmapTask ? { roadmapTask: s.roadmapTask } : {}),
      ...(s.parentId ? { parentId: s.parentId } : {}),
      ...(s.worktree ? { worktreePath: s.cwd || s.worktree.path, branch: s.worktree.branch } : {}),
    };
  }

  private async resumeReviewRepair(input: { projectId: string; taskId: string; workerId: string; provider: string; model: string; prompt: string }): Promise<void> {
    if (this.stopped) throw new Error('Chud Code is shutting down');
    const worker = this.deps.store.getSessionSummary(input.workerId);
    if (!worker || worker.archived || worker.projectId !== input.projectId ||
        worker.roadmapTask?.id !== input.taskId || worker.roadmapTask.role !== 'worker' ||
        worker.provider !== input.provider || worker.model !== input.model ||
        this.shell(worker.id)?.activity !== 'completed' || this.deps.runner.isSessionBusy(worker.id) ||
        this.deps.runner.getPendingConfirmationForSession(worker.id)) throw Error('Original worker is unavailable or busy');
    const res = await this.deps.runner.sendMessage({ sessionId: worker.id, prompt: input.prompt }, { origin: 'brief' });
    if (!res.ok) throw new Error(res.error || 'Could not resume the original worker');
    this.log('Roadmap: resumed worker ' + worker.id + ' with internal review findings');
  }

  private async launch(input: LaunchInput): Promise<void> {
    if (this.stopped) throw new Error('Chud Code is shutting down');
    const project = this.deps.store.getProject(input.projectId);
    if (!project) throw new Error('Project removed');
    const wt = await this.deps.worktrees.createRoadmapWorktree(project.path, slug(input.title), {
      baseCommit: input.baseRef,
      ...(input.branch ? { branch: input.branch } : {}),
    });
    if (this.stopped) throw new Error('Chud Code is shutting down');
    // Under its worker, but without `startedBy`: a turn-end note would set the worker going again, and
    // the scheduler would then drop the review it just got.
    const worker = input.workerId ? this.deps.store.getSessionSummary(input.workerId) : undefined;
    const session = this.createWorkerSession({
      id: input.threadId,
      project,
      link: { id: input.taskId, role: input.role },
      ...(worker && !worker.archived && !worker.parentId ? { parentId: worker.id } : {}),
      title: input.title,
      provider: input.provider,
      model: input.model,
      effort: input.effort,
      worktree: wt,
    });
    this.log(`Roadmap: started ${input.role} session ${session.id} (${input.model}) in ${wt.path}`);
    const res = await this.deps.runner.sendMessage({ sessionId: session.id, prompt: input.prompt }, { origin: 'brief' });
    if (!res.ok) throw new Error(res.error || 'Could not start the session');
  }

  private async cachedPrState(url: string, cwd: string): Promise<PullRequestState | null> {
    const hit = this.prCache.get(url);
    if (hit && Date.now() - hit.at < 60_000) return hit.value;
    const value = await (this.deps.prState ?? ((u, c) => pullRequestStateWithGh(u, c)))(url, cwd);
    this.prCache.set(url, { at: Date.now(), value });
    return value;
  }

  /**
   * Heartbeat lock in the repository's git directory. True when this host holds it (taken now,
   * refreshed, or the previous holder stopped beating for 90 s); false when another host does.
   * Folders that are not git repositories have nothing for the scheduler to do and are skipped.
   */
  private async acquireLock(root: string): Promise<boolean> {
    let gitDir: string;
    try {
      gitDir = await git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    } catch {
      return false;
    }
    const lock = path.join(gitDir, 'chud-roadmap-host.lock');
    const mine = JSON.stringify({ hostId: this.hostId, pid: process.pid, beatAt: Date.now() });
    try {
      const held = JSON.parse(fs.readFileSync(lock, 'utf8')) as { hostId?: string; beatAt?: number };
      if (held.hostId !== this.hostId && Date.now() - (held.beatAt ?? 0) < LOCK_STALE_MS) return false;
    } catch {
      // missing or unreadable: take it
    }
    try {
      const tmp = `${lock}.${this.hostId}.tmp`;
      fs.writeFileSync(tmp, mine);
      fs.renameSync(tmp, lock);
      const check = JSON.parse(fs.readFileSync(lock, 'utf8')) as { hostId?: string };
      if (check.hostId !== this.hostId) return false;
      this.heldLocks.add(lock);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Resolves the Git working tree (preferring the task's linked worker worktree) and task PR metadata
   * for owner-confirmed Git push / Create Pull Request dialogs.
   */
  async resolveTaskGitContext(
    projectId: string,
    taskId: string
  ): Promise<{ cwd: string; task: TaskPrContext; pullRequestUrl?: string } | { error: string }> {
    const root = this.projectRoot(projectId);
    if (!root) return { error: 'Unknown project.' };
    const raw = await readRoadmap(path.join(root, ROADMAP_FILE));
    if (!raw) return { error: 'This project has no ROADMAP.json.' };
    let doc: RoadmapDoc;
    try {
      doc = JSON.parse(raw) as RoadmapDoc;
    } catch {
      return { error: 'ROADMAP.json is not valid JSON.' };
    }
    const t = tasksOf(doc).find((j) => j.id === taskId);
    if (!t) return { error: `Task ${taskId} was not found in ROADMAP.json.` };
    const worker = t.linkedThreadId ? this.deps.store.getSessionSummary(t.linkedThreadId) : undefined;
    const wtPath = worker?.cwd || worker?.worktree?.path;
    const cwd = wtPath && fs.existsSync(wtPath) ? wtPath : root;
    return {
      cwd,
      task: {
        id: t.id,
        title: t.title,
        summary: t.summary || '',
        acceptance: Array.isArray(t.acceptance) ? t.acceptance : [],
        reviewedCommit: t.reviewedCommit || t.report?.commit,
      },
      pullRequestUrl: t.pullRequest?.url,
    };
  }

  /**
   * Records a newly created or updated GitHub PR on the roadmap task and transitions it to
   * `awaiting remote review` (or its live PR state) using compare-and-swap retries.
   */
  async recordTaskPullRequest(
    projectId: string,
    taskId: string,
    pr: GitPullRequestInfo,
    headSha: string
  ): Promise<{ ok: boolean; phase?: string; error?: string }> {
    const root = this.projectRoot(projectId);
    if (!root) return { ok: false, error: 'Unknown project.' };
    const file = path.join(root, ROADMAP_FILE);
    this.prCache.delete(pr.url);
    for (let attempt = 1; attempt <= ANSWER_ATTEMPTS; attempt++) {
      const raw = await readRoadmap(file);
      if (!raw) return { ok: false, error: 'This project has no ROADMAP.json.' };
      let doc: RoadmapDoc;
      try {
        doc = JSON.parse(raw) as RoadmapDoc;
      } catch {
        if (attempt >= ANSWER_ATTEMPTS) return { ok: false, error: 'ROADMAP.json is not valid JSON.' };
        await new Promise((r) => setTimeout(r, 40 * attempt));
        continue;
      }
      const t = tasksOf(doc).find((j) => j.id === taskId);
      if (!t) return { ok: false, error: `Task ${taskId} was not found in ROADMAP.json.` };
      const now = new Date().toISOString();
      t.pullRequest = {
        ...(t.pullRequest ?? {}),
        url: pr.url,
        number: pr.number,
        title: pr.title,
        commit: headSha,
        headOid: pr.headRefOid || headSha,
        headBranch: pr.headRefName,
        baseBranch: pr.baseRefName,
        state: pr.displayState,
        checkedAt: now,
      };
      delete t.pullRequest.conflictRepair;
      delete t.localReviewFailedCommit;
      await clearConflictRepairApproval(this.approvalsFile, root, taskId).catch(() => {});
      reconcileTaskPullRequest(
        t,
        {
          state: pr.state,
          baseBranch: pr.baseRefName,
          headBranch: pr.headRefName,
          number: pr.number,
          title: pr.title,
          url: pr.url,
          isDraft: pr.isDraft,
          reviewDecision: pr.reviewDecision,
          headOid: pr.headRefOid || headSha,
          updatedAt: pr.updatedAt,
        },
        { workerHead: headSha, now }
      );
      doc.updatedAt = now;
      const next = JSON.stringify(doc, null, 2) + '\n';
      try {
        await saveRoadmap(file, raw, next);
        this.notify({ type: 'roadmap-changed', projectId });
        return { ok: true, phase: phaseOf(t) };
      } catch {
        if (attempt >= ANSWER_ATTEMPTS) return { ok: false, error: 'ROADMAP.json changed while saving PR state.' };
        await new Promise((r) => setTimeout(r, 40 * attempt));
      }
    }
    return { ok: false, error: 'Could not update ROADMAP.json.' };
  }

  /**
   * Atomically marks PR conflict repair as in progress on the linked roadmap task before dispatching
   * the original worker: preserves original PR link and prior review thread reference, invalidates
   * stale review approval on the old conflicting commit, and registers host review-loop authorization.
   */
  async beginPrConflictRepair(input: {
    projectId: string;
    taskId: string;
    workerId: string;
    prNumber: number;
    prUrl: string;
    headBranch: string;
    baseBranch: string;
    conflictHeadOid: string;
    previousCommit?: string;
  }): Promise<{ ok: boolean; alreadyInProgress?: boolean; error?: string }> {
    const root = this.projectRoot(input.projectId);
    if (!root) return { ok: false, error: 'Unknown project.' };
    const file = path.join(root, ROADMAP_FILE);
    this.prCache.delete(input.prUrl);

    for (let attempt = 1; attempt <= ANSWER_ATTEMPTS; attempt++) {
      const raw = await readRoadmap(file);
      if (!raw) return { ok: false, error: 'This project has no ROADMAP.json.' };
      let doc: RoadmapDoc;
      try {
        doc = JSON.parse(raw) as RoadmapDoc;
      } catch {
        if (attempt >= ANSWER_ATTEMPTS) return { ok: false, error: 'ROADMAP.json is not valid JSON.' };
        await new Promise((r) => setTimeout(r, 40 * attempt));
        continue;
      }
      const t = tasksOf(doc).find((j) => j.id === input.taskId);
      if (!t) return { ok: false, error: `Task ${input.taskId} was not found in ROADMAP.json.` };
      if (t.linkedThreadId && t.linkedThreadId !== input.workerId) {
        return {
          ok: false,
          error: `Task ${input.taskId} is linked to a different worker session (${t.linkedThreadId}).`,
        };
      }
      const existingCr = t.pullRequest?.conflictRepair;
      if (
        existingCr &&
        (existingCr.status === 'in_progress' || existingCr.status === 'reviewing') &&
        existingCr.prNumber === input.prNumber
      ) {
        return { ok: false, alreadyInProgress: true, error: `Conflict resolution for PR #${input.prNumber} is already in progress.` };
      }

      const now = new Date().toISOString();
      t.linkedThreadId = input.workerId;
      if (t.reviewThreadId) {
        t.previousReviewThreadId = t.reviewThreadId;
      }
      // Invalidate stale review approval on the old conflicting commit so the host review loop
      // MUST run a fresh independent review against the new post-merge commit.
      delete t.reviewThreadId;
      delete t.reviewedCommit;
      delete t.approvedCommit;
      delete t.localReviewFailedCommit;
      delete t.report;
      delete t.remainingIssuesReview;
      delete t.queueReason;

      t.pullRequest = {
        ...(t.pullRequest ?? {
          url: input.prUrl,
          commit: input.conflictHeadOid || input.previousCommit || '',
          baseBranch: input.baseBranch,
        }),
        url: input.prUrl,
        number: input.prNumber,
        headBranch: input.headBranch,
        baseBranch: input.baseBranch,
        ...(input.conflictHeadOid ? { headOid: input.conflictHeadOid } : {}),
        mergeability: 'conflicting',
        conflictRepair: {
          status: 'in_progress',
          startedAt: now,
          updatedAt: now,
          workerId: input.workerId,
          prNumber: input.prNumber,
          prUrl: input.prUrl,
          headBranch: input.headBranch,
          baseBranch: input.baseBranch,
          conflictHeadOid: input.conflictHeadOid,
          ...(input.previousCommit ? { previousCommit: input.previousCommit } : {}),
        },
      };
      transition(t, 'running', `Resolving PR #${input.prNumber} merge conflicts with ${input.baseBranch}`, now);
      doc.updatedAt = now;
      const next = JSON.stringify(doc, null, 2) + '\n';
      try {
        await saveRoadmap(file, raw, next);
      } catch {
        if (attempt >= ANSWER_ATTEMPTS) return { ok: false, error: 'ROADMAP.json changed while starting conflict resolution.' };
        await new Promise((r) => setTimeout(r, 40 * attempt));
        continue;
      }

      try {
        await registerConflictRepairApproval(this.approvalsFile, root, {
          taskId: input.taskId,
          workerId: input.workerId,
          prNumber: input.prNumber,
          prUrl: input.prUrl,
          headBranch: input.headBranch,
          baseBranch: input.baseBranch,
          conflictHeadOid: input.conflictHeadOid,
          targetBranch: input.baseBranch,
          task: t,
        });
      } catch (err) {
        // Non-fatal if ledger cannot be written, though review loop relies on it when no policyPath is set.
        this.log(`Could not register conflict-repair review authorization: ${messageOf(err)}`);
      }
      this.notify({ type: 'roadmap-changed', projectId: input.projectId });
      this.kick();
      return { ok: true };
    }
    return { ok: false, error: 'Could not update ROADMAP.json for conflict resolution.' };
  }

  /** Marks conflict repair as blocked when worker dispatch itself fails, so the task never stays stuck in_progress. */
  async markPrConflictRepairBlocked(projectId: string, taskId: string, reason: string): Promise<void> {
    const root = this.projectRoot(projectId);
    if (!root) return;
    const file = path.join(root, ROADMAP_FILE);
    for (let attempt = 1; attempt <= ANSWER_ATTEMPTS; attempt++) {
      const raw = await readRoadmap(file);
      if (!raw) return;
      let doc: RoadmapDoc;
      try {
        doc = JSON.parse(raw) as RoadmapDoc;
      } catch {
        return;
      }
      const t = tasksOf(doc).find((j) => j.id === taskId);
      if (!t) return;
      const now = new Date().toISOString();
      if (t.pullRequest?.conflictRepair) {
        t.pullRequest.conflictRepair = {
          ...t.pullRequest.conflictRepair,
          status: 'blocked',
          reason,
          updatedAt: now,
        };
      }
      transition(t, 'blocked', `Conflict resolution dispatch failed: ${reason.slice(0, 300)}`, now);
      doc.updatedAt = now;
      try {
        await saveRoadmap(file, raw, JSON.stringify(doc, null, 2) + '\n');
        this.notify({ type: 'roadmap-changed', projectId });
        return;
      } catch {
        if (attempt >= ANSWER_ATTEMPTS) return;
        await new Promise((r) => setTimeout(r, 40 * attempt));
      }
    }
  }

  /**
   * Called immediately after owner-confirmed Update PR (`git:push` with `requireOpenPr`) succeeds.
   * Updates `headOid`/`commit`, clears `conflictRepair`, sets mergeability to `'checking'` until
   * GitHub finishes recalculating, and transitions back to `awaiting remote review`.
   */
  async recordTaskPrPushed(
    projectId: string,
    taskId: string,
    headSha: string,
    pr?: GitPullRequestInfo
  ): Promise<{ ok: boolean; phase?: string; error?: string }> {
    const root = this.projectRoot(projectId);
    if (!root) return { ok: false, error: 'Unknown project.' };
    const file = path.join(root, ROADMAP_FILE);
    if (pr?.url) this.prCache.delete(pr.url);
    await clearConflictRepairApproval(this.approvalsFile, root, taskId).catch(() => {});

    for (let attempt = 1; attempt <= ANSWER_ATTEMPTS; attempt++) {
      const raw = await readRoadmap(file);
      if (!raw) return { ok: false, error: 'This project has no ROADMAP.json.' };
      let doc: RoadmapDoc;
      try {
        doc = JSON.parse(raw) as RoadmapDoc;
      } catch {
        if (attempt >= ANSWER_ATTEMPTS) return { ok: false, error: 'ROADMAP.json is not valid JSON.' };
        await new Promise((r) => setTimeout(r, 40 * attempt));
        continue;
      }
      const t = tasksOf(doc).find((j) => j.id === taskId);
      if (!t || !t.pullRequest) return { ok: false, error: `Task ${taskId} PR was not found.` };
      const now = new Date().toISOString();
      t.pullRequest.commit = headSha;
      t.pullRequest.headOid = headSha;
      t.pullRequest.mergeability = 'checking';
      t.pullRequest.checkedAt = now;
      if (pr?.number) t.pullRequest.number = pr.number;
      if (pr?.title) t.pullRequest.title = pr.title;
      if (pr?.headRefName) t.pullRequest.headBranch = pr.headRefName;
      if (pr?.baseRefName) t.pullRequest.baseBranch = pr.baseRefName;
      delete t.pullRequest.conflictRepair;
      delete t.localReviewFailedCommit;
      const baseBranch = t.pullRequest.baseBranch || pr?.baseRefName || 'main';
      transition(t, 'awaiting remote review', `Updated PR pushed (${headSha.slice(0, 7)}) — awaiting remote review on ${baseBranch}`, now);
      doc.updatedAt = now;
      try {
        await saveRoadmap(file, raw, JSON.stringify(doc, null, 2) + '\n');
        this.notify({ type: 'roadmap-changed', projectId });
        return { ok: true, phase: phaseOf(t) };
      } catch {
        if (attempt >= ANSWER_ATTEMPTS) return { ok: false, error: 'ROADMAP.json changed while recording PR push.' };
        await new Promise((r) => setTimeout(r, 40 * attempt));
      }
    }
    return { ok: false, error: 'Could not record updated PR push.' };
  }

  /**
   * Called immediately after a host-executed GitHub PR merge succeeds (or when revalidation detects
   * the PR was already merged on GitHub). Updates PR metadata to `merged` and transitions the task to `done`.
   */
  async recordTaskPrMerged(
    projectId: string,
    taskId: string,
    input: {
      prNumber: number;
      prUrl: string;
      headSha: string;
      baseBranch: string;
      headBranch: string;
      mergeCommitSha?: string;
    }
  ): Promise<{ ok: boolean; phase?: string; error?: string }> {
    const root = this.projectRoot(projectId);
    if (!root) return { ok: false, error: 'Unknown project.' };
    const file = path.join(root, ROADMAP_FILE);
    this.prCache.delete(input.prUrl);
    await clearConflictRepairApproval(this.approvalsFile, root, taskId).catch(() => {});

    for (let attempt = 1; attempt <= ANSWER_ATTEMPTS; attempt++) {
      const raw = await readRoadmap(file);
      if (!raw) return { ok: false, error: 'This project has no ROADMAP.json.' };
      let doc: RoadmapDoc;
      try {
        doc = JSON.parse(raw) as RoadmapDoc;
      } catch {
        if (attempt >= ANSWER_ATTEMPTS) return { ok: false, error: 'ROADMAP.json is not valid JSON.' };
        await new Promise((r) => setTimeout(r, 40 * attempt));
        continue;
      }
      const t = tasksOf(doc).find((j) => j.id === taskId);
      if (!t) return { ok: false, error: `Task ${taskId} was not found in ROADMAP.json.` };
      const now = new Date().toISOString();
      t.pullRequest = {
        ...(t.pullRequest ?? {
          url: input.prUrl,
          commit: input.headSha,
          baseBranch: input.baseBranch,
        }),
        url: input.prUrl,
        number: input.prNumber,
        headBranch: input.headBranch,
        baseBranch: input.baseBranch,
        commit: input.headSha,
        headOid: input.headSha,
        state: 'merged',
        mergeability: 'not_applicable',
        checkedAt: now,
      };
      delete t.pullRequest.conflictRepair;
      delete t.localReviewFailedCommit;
      delete t.queueReason;
      t.finishedAt = t.finishedAt ?? now;
      t.integratedCommit = input.mergeCommitSha || input.headSha;
      transition(t, 'done', `PR #${input.prNumber} merged into ${input.baseBranch}`, now);
      doc.updatedAt = now;
      try {
        await saveRoadmap(file, raw, JSON.stringify(doc, null, 2) + '\n');
        this.notify({ type: 'roadmap-changed', projectId });
        return { ok: true, phase: phaseOf(t) };
      } catch {
        if (attempt >= ANSWER_ATTEMPTS) return { ok: false, error: 'ROADMAP.json changed while recording PR merge.' };
        await new Promise((r) => setTimeout(r, 40 * attempt));
      }
    }
    return { ok: false, error: 'Could not record merged PR state.' };
  }

  /** Refreshes a roadmap task's live GitHub PR state and reconciles its phase immediately. */
  async refreshTaskPr(
    projectId: string,
    taskId: string
  ): Promise<{ ok: boolean; pr?: GitPullRequestInfo | null; phase?: string; error?: string }> {
    const ctx = await this.resolveTaskGitContext(projectId, taskId);
    if ('error' in ctx) return { ok: false, error: ctx.error };
    if (!ctx.pullRequestUrl) return { ok: false, error: 'This task does not have a linked pull request yet.' };
    this.prCache.delete(ctx.pullRequestUrl);
    const snapshotStartedAt = new Date().toISOString();
    const snapshot = await (this.deps.prState ?? ((u, c) => pullRequestStateWithGh(u, c)))(ctx.pullRequestUrl, ctx.cwd);
    if (!snapshot) {
      return { ok: false, error: "Could not read PR status from GitHub CLI. Check 'gh auth status' and network access." };
    }
    const workerHead = await git(ctx.cwd, 'rev-parse', 'HEAD').catch(() => undefined);
    const root = this.projectRoot(projectId)!;
    const file = path.join(root, ROADMAP_FILE);
    for (let attempt = 1; attempt <= ANSWER_ATTEMPTS; attempt++) {
      const raw = await readRoadmap(file);
      if (!raw) return { ok: false, error: 'This project has no ROADMAP.json.' };
      let doc: RoadmapDoc;
      try {
        doc = JSON.parse(raw) as RoadmapDoc;
      } catch {
        if (attempt >= ANSWER_ATTEMPTS) return { ok: false, error: 'ROADMAP.json is not valid JSON.' };
        await new Promise((r) => setTimeout(r, 40 * attempt));
        continue;
      }
      const t = tasksOf(doc).find((j) => j.id === taskId);
      if (!t || !t.pullRequest) return { ok: false, error: `Task ${taskId} PR was not found.` };
      const now = new Date().toISOString();
      const changed = reconcileTaskPullRequest(t, snapshot, { workerHead, now, snapshotStartedAt });
      if (changed) {
        doc.updatedAt = now;
        try {
          await saveRoadmap(file, raw, JSON.stringify(doc, null, 2) + '\n');
          this.notify({ type: 'roadmap-changed', projectId });
        } catch {
          if (attempt >= ANSWER_ATTEMPTS) return { ok: false, error: 'ROADMAP.json changed while refreshing PR state.' };
          await new Promise((r) => setTimeout(r, 40 * attempt));
          continue;
        }
      }
      const prInfo: GitPullRequestInfo = {
        number: t.pullRequest.number || 0,
        url: t.pullRequest.url,
        title: t.pullRequest.title || ctx.task.title,
        state: snapshot.state,
        isDraft: Boolean(snapshot.isDraft),
        reviewDecision: snapshot.reviewDecision,
        displayState: t.pullRequest.state || 'open',
        headRefName: t.pullRequest.headBranch || snapshot.headBranch,
        baseRefName: t.pullRequest.baseBranch || snapshot.baseBranch,
        headRefOid: t.pullRequest.headOid || snapshot.headOid,
        mergeStateStatus: snapshot.mergeStateStatus,
        updatedAt: snapshot.updatedAt,
      };
      return { ok: true, pr: prInfo, phase: phaseOf(t) };
    }
    return { ok: false, error: 'Could not refresh task PR status.' };
  }

  async status(): Promise<RoadmapHostStatus> {
    if (!this.lastTelemetry || Date.now() - Date.parse(this.lastTelemetry.at) > 30_000) {
      const first = this.deps.store.getSnapshot().projects.find((p) => p && path.isAbsolute(p.path));
      if (first) this.lastTelemetry = await (this.deps.sampleHost ?? telemetry)(first.path).catch(() => this.lastTelemetry);
    }
    return {
      running: !this.stopped,
      lastPassAt: this.lastPassAt,
      lastError: this.lastError,
      policyPath: this.deps.policyPath ?? null,
      telemetry: this.lastTelemetry,
      load: this.sampler.window(),
    };
  }
}
