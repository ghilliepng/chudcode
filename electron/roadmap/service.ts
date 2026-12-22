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
 * - stop() (app quit) clears the timer, refuses any launch still in flight and releases the locks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Project as ChudProject, Session, StreamEventPayload } from '../../shared/types';
import type {
  RoadmapHostStatus,
  RoadmapKickoffRequest,
  RoadmapKickoffResult,
  RoadmapReadResult,
  RoadmapStartNowRequest,
  RoadmapStartNowResult,
  RoadmapWriteRequest,
  RoadmapWriteResult,
} from '../../shared/roadmapIpc';
import {
  NO_VERIFIER,
  openDecisions,
  phaseOf,
  resetForNewChat,
  roadmapRoute,
  startable,
  startWarnings,
  transition,
  type Job,
} from '../../shared/roadmap';
import { sessionActivityWithDescendants } from '../../shared/roadmapSession';
import type { RoadmapTaskLink } from '../../shared/roadmapTaskChat';
import { approvalPath, readLedger, registerStarts } from './approvals';
import { git, telemetry, type Telemetry } from './host';
import { LoadSampler } from './loadSampler';
import { publishWithGh, pullRequestStateWithGh, type PublishRequest, type PullRequestState } from './pullRequest';
import { tick, type LaunchInput, type WorkerShell } from './runner';
import { readRoadmap, saveRoadmap } from './store';

export const ROADMAP_FILE = 'ROADMAP.json';
const PASS_INTERVAL_MS = 20_000;
const LOCK_STALE_MS = 90_000;
const ALREADY_RUNNING = 'This task already has a chat working on it.';

type RoadmapDoc = { updatedAt?: string; milestones: { tasks: Job[] }[] };
const tasksOf = (doc: RoadmapDoc): Job[] => doc.milestones.flatMap((m) => m.tasks);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface StoreLike {
  getSnapshot(): { projects: ChudProject[]; sessions?: Session[] };
  getProject(projectId: string): ChudProject | undefined;
  getSessionSummary(sessionId: string): Session | undefined;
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
  }): Session;
  scheduleSave(): void;
}

interface RunnerLike {
  sendMessage(
    req: { sessionId: string; prompt: string },
    internal?: { origin?: 'human' | 'peer' | 'side_event' | 'brief' | 'auto' }
  ): Promise<{ ok: boolean; error?: string }>;
  getPendingConfirmationForSession(sessionId: string): unknown;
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
  /** Chud Code's data folder (roadmap-approvals.json lives here). */
  stateDir: string;
  /** Absolute path of an optional host policy JSON (CHUD_ROADMAP_CONFIG). */
  policyPath?: string;
  /** Overrides for tests. */
  publish?: (req: PublishRequest) => Promise<string>;
  prState?: (url: string, cwd: string) => Promise<PullRequestState | null>;
  sampleHost?: (root: string) => Promise<Telemetry>;
  intervalMs?: number;
  log?: (line: string) => void;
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

  constructor(private readonly deps: RoadmapServiceDeps) {}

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
    const why = after?.queueReason ?? failed ?? 'the scheduler could not reach this project';
    return { ok: false, error: `Not started yet: ${why}. It is first in the queue and starts as soon as that clears.` };
  }

  /** Direct "Kick off": a chat in a fresh worktree off the project's checked-out commit. Nothing is sent. */
  async kickoff(req: RoadmapKickoffRequest): Promise<RoadmapKickoffResult> {
    const project = this.deps.store.getProject(req.projectId);
    if (!project) return { ok: false, error: 'Unknown project' };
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
    this.schedule(5_000);
  }

  stop(): void {
    this.stopped = true;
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
    const projects: { id: string; workspaceRoot: string }[] = [];
    for (const p of this.deps.store.getSnapshot().projects) {
      if (!p || !path.isAbsolute(p.path)) continue;
      const mine = registered === null || registered.has(this.norm(p.path)) ? await this.acquireLock(p.path) : true;
      if (mine) projects.push({ id: p.id, workspaceRoot: p.path });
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
      (url, cwd) => this.cachedPrState(url, cwd)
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
      ...(s.worktree ? { worktreePath: s.cwd || s.worktree.path, branch: s.worktree.branch } : {}),
    };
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
