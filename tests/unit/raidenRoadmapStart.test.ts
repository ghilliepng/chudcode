// @timeout 240
// Owner-opt-in ChatGPT Dot dashboard roadmap task start: opt-in gating, strict validation,
// normal dashboard start path (dependencies, conflicts, resource/quota/pause limits),
// explicit confirmation boundaries, idempotency, audit logging, and PM gate preservation.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { RaidenBridge, RAIDEN_BRIDGE_FILE, RAIDEN_ROADMAP_AUDIT_FILE } from '../../electron/raidenBridge';
import { RoadmapService } from '../../electron/roadmap/service';
import { readLedger } from '../../electron/roadmap/approvals';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import { LocalStore } from '../../electron/store';
import { DOT_SESSION_POLICY } from '../../shared/dotMessage';
import type { RoadmapStartsSettings } from '../../shared/roadmapIpc';
import { DEFAULT_LOAD_LIMITS, type LoadWindow } from '../../shared/roadmapLoad';
import type { Job, RoadmapProviderId } from '../../shared/roadmap';
import type { Session, StreamEventPayload } from '../../shared/types';
import { makeRepo, tempDir } from '../helpers/tmp';
import { fakeRunner } from '../helpers/fakeRunner';

const baseHost = { cpu: 5, ram: 20, gpu: 5, diskGB: 90, vramMB: 9000, processes: [] as string[], at: '' };
const makeLoad = (overrides: Partial<LoadWindow> = {}): LoadWindow => ({
  cpuPct: 5,
  cpuThreads: 64,
  ram: { typicalGB: 8, peakGB: 8, totalGB: 64 },
  commit: null,
  gpu: null,
  seconds: 300,
  at: Date.now(),
  ...overrides,
});

const defaultSettings: Omit<RoadmapStartsSettings, 'ids'> = {
  limits: DEFAULT_LOAD_LIMITS,
  windows: [],
  quota: {
    astra: 50,
    gemini: 50,
    'gemini-helium': 50,
    'claude-fable': 50,
    'claude-opus': 50,
    'claude-sonnet': 50,
  },
};

const job = (id: string, over: Partial<Job> = {}): Job => ({
  id,
  title: `Task ${id}`,
  summary: `Implement ${id}`,
  acceptance: ['passes verification'],
  ownedPaths: [`${id}.txt`],
  model: 'claude-sonnet',
  verifier: 'none',
  effort: 'medium',
  resourceProfile: 'light',
  estimatedQuotaPercent: 5,
  status: 'todo',
  phase: 'ready',
  ...over,
});

async function setup(opts: {
  roadmapTaskStartEnabled?: boolean;
  load?: LoadWindow;
  disconnectedProviders?: RoadmapProviderId[];
} = {}) {
  const dataDir = tempDir('raiden-roadmap-data');
  const stateDir = tempDir('raiden-roadmap-state');
  const store = new LocalStore(dataDir);
  const project = store.addProject(makeRepo());
  const base = fakeRunner();
  const runner = Object.assign(base, {
    sendMessage: async (req: { sessionId: string; prompt: string }, internal: { origin?: never } = {}) => {
      base.state.sent.push({ sessionId: req.sessionId, prompt: req.prompt, origin: internal.origin });
      const s = store.getSession(req.sessionId);
      if (s) s.status = 'running';
      return { ok: true } as { ok: boolean; error?: string };
    },
  });
  const events: StreamEventPayload[] = [];
  const logs: string[] = [];
  const mgmt = new SessionMgmtService(store, runner, (ev) => void events.push(ev), { approvalTimeoutMs: 300 });
  let currentLoad: LoadWindow | null = opts.load ?? makeLoad();
  const disconnected = new Set<RoadmapProviderId>(opts.disconnectedProviders ?? []);

  const service = new RoadmapService({
    store,
    runner,
    worktrees: mgmt,
    emit: (ev) => void events.push(ev),
    stateDir,
    isProviderDisconnected: (p) => disconnected.has(p),
    sampleHost: async () => ({ ...baseHost, at: new Date().toISOString(), load: currentLoad }),
    log: (line) => logs.push(`roadmap: ${line}`),
  });
  (service as unknown as { stopped: boolean }).stopped = false;

  let bridgeEnabled = true;
  let taskStartEnabled = opts.roadmapTaskStartEnabled ?? false;
  const bridge = new RaidenBridge({
    dataDir,
    enabled: () => bridgeEnabled,
    roadmapTaskStartEnabled: () => bridgeEnabled && taskStartEnabled,
    projects: () => store.getSnapshot().projects,
    sessions: () => store.getSnapshot().sessions,
    getSession: (id) => store.getSessionSummary(id),
    create: (req) => store.createSession(req),
    send: (id, message, queue, attachments) => mgmt.sendRaidenMessage(id, message, queue, attachments),
    revokeQueued: () => mgmt.revokeRaidenQueue(),
    models: () => [],
    isProviderDisconnected: (p) => disconnected.has(p),
    listRoadmapTasks: (projectId) => service.listTasksForExternal(projectId),
    getRoadmapTask: (projectId, taskId) => service.getTaskForExternal(projectId, taskId),
    startRoadmapTask: (req) => service.startTaskForExternal(req),
    log: (line) => logs.push(`raiden: ${line}`),
  });
  await bridge.sync(true);

  const roadmapFile = path.join(project.path, 'ROADMAP.json');
  const writeTasks = (tasks: Job[]) => {
    fs.writeFileSync(
      roadmapFile,
      JSON.stringify({ version: 1, milestones: [{ id: 'm1', title: 'M1', tasks }] }, null, 2) + '\n'
    );
  };
  const planTasks = async (tasks: Job[], over: Partial<RoadmapStartsSettings> = {}) => {
    const before = JSON.stringify({ version: 1, milestones: [] });
    fs.writeFileSync(roadmapFile, before);
    const res = await service.write({
      projectId: project.id,
      contents: JSON.stringify({ version: 1, milestones: [{ id: 'm1', title: 'M1', tasks }] }, null, 2) + '\n',
      expectedRoadmap: before,
      roadmapStarts: { ...defaultSettings, ...over, ids: tasks.filter((t) => t.startApproval).map((t) => t.id) },
    });
    assert.deepEqual(res, { ok: true });
  };
  const readTask = (id: string): Job =>
    (JSON.parse(fs.readFileSync(roadmapFile, 'utf8')).milestones[0].tasks as Job[]).find((t) => t.id === id)!;

  const cli = (cmd: string[], input?: unknown) =>
    new Promise<{ code: number | null; body: Record<string, any> }>((resolve, reject) => {
      const proc = spawn(process.execPath, [path.resolve(process.cwd(), 'scripts/raiden-ctl.mjs'), ...cmd], {
        env: { ...process.env, CHUD_RAIDEN_DATA_DIR: dataDir },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      proc.stdout.on('data', (c) => {
        out += c.toString();
      });
      proc.on('error', reject);
      proc.on('exit', (code) => {
        try {
          resolve({ code, body: JSON.parse(out) });
        } catch {
          reject(new Error(`Invalid client output: ${out}`));
        }
      });
      proc.stdin.end(input === undefined ? undefined : JSON.stringify(input));
    });

  const postRaw = (route: string, payload: Record<string, unknown>) =>
    new Promise<{ status: number; body: Record<string, any> }>((resolve, reject) => {
      const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, RAIDEN_BRIDGE_FILE), 'utf8'));
      const raw = JSON.stringify(payload);
      const req = http.request(
        `http://127.0.0.1:${cfg.port}${route}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.token}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(raw),
          },
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode || 0, body: JSON.parse(data) }));
        }
      );
      req.on('error', reject);
      req.end(raw);
    });

  const readAudit = () => {
    const file = path.join(dataDir, RAIDEN_ROADMAP_AUDIT_FILE);
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  const cleanup = async () => {
    service.stop();
    bridgeEnabled = false;
    await bridge.sync(false);
  };

  return {
    dataDir,
    stateDir,
    store,
    project,
    runner,
    mgmt,
    service,
    bridge,
    logs,
    roadmapFile,
    writeTasks,
    planTasks,
    readTask,
    cli,
    postRaw,
    readAudit,
    setTaskStartEnabled: (v: boolean) => {
      taskStartEnabled = v;
    },
    setLoad: (load: LoadWindow | null) => {
      currentLoad = load;
    },
    setDisconnected: (p: RoadmapProviderId, off: boolean) => {
      if (off) disconnected.add(p);
      else disconnected.delete(p);
    },
    byRole: (role: string) => store.getSnapshot().sessions.filter((s) => s.roadmapTask?.role === role),
    cleanup,
  };
}

describe('ChatGPT Dot dashboard roadmap task start', () => {
  test('owner opt-in is default off and blocks roadmap-start until explicitly enabled', async () => {
    const t = await setup({ roadmapTaskStartEnabled: false });
    try {
      t.writeTasks([job('T-1')]);
      const beforeRaw = fs.readFileSync(t.roadmapFile, 'utf8');

      const listed = await t.cli(['roadmap-tasks', t.project.id]);
      assert.equal(listed.code, 0);
      assert.equal(listed.body.ok, true);
      assert.equal(listed.body.roadmapTaskStartEnabled, false);
      assert.equal(listed.body.tasks.length, 1);
      assert.equal(listed.body.tasks[0].id, 'T-1');
      assert.equal('startApproval' in listed.body.tasks[0], false);

      const denied = await t.postRaw('/v1/roadmap/start', {
        requestId: 'req-disabled-1',
        projectId: t.project.id,
        taskId: 'T-1',
        model: 'claude-sonnet',
        effort: 'high',
      });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.ok, false);
      assert.equal(denied.body.status, 'blocked');
      assert.equal(denied.body.reason, 'roadmap_task_start_disabled');
      assert.equal(t.byRole('worker').length, 0);
      assert.equal(fs.readFileSync(t.roadmapFile, 'utf8'), beforeRaw);

      const audit = t.readAudit();
      assert.equal(audit.length, 1);
      assert.equal(audit[0].actor, 'external:raiden');
      assert.equal(audit[0].status, 'blocked');
      assert.equal(audit[0].reason, 'roadmap_task_start_disabled');
    } finally {
      await t.cleanup();
    }
  });

  test('validates exact project/task ID, model/effort, and rejects force or permission overrides', async () => {
    const t = await setup({ roadmapTaskStartEnabled: true });
    try {
      t.writeTasks([job('T-1')]);

      const modelsRes = await t.cli(['models']);
      assert.equal(modelsRes.body.ok, true);
      assert.deepEqual(modelsRes.body.roadmapModels['claude-opus'].efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
      assert.deepEqual(modelsRes.body.roadmapModels.gemini.efforts, ['low', 'medium', 'high', 'xhigh']);

      const badCases: Array<[Record<string, unknown>, number, string]> = [
        [{ requestId: 'bad-1', projectId: '__no_folder__', taskId: 'T-1', model: 'claude-sonnet', effort: 'high' }, 400, 'invalid_project_id'],
        [{ requestId: 'bad-2', projectId: 'missing-proj', taskId: 'T-1', model: 'claude-sonnet', effort: 'high' }, 404, 'unknown_project'],
        [{ requestId: 'bad-3', projectId: t.project.id, taskId: '../T-1', model: 'claude-sonnet', effort: 'high' }, 400, 'invalid_task_id'],
        [{ requestId: 'bad-4', projectId: t.project.id, taskId: 'T-999', model: 'claude-sonnet', effort: 'high' }, 404, 'task_not_found'],
        [{ requestId: 'bad-5', projectId: t.project.id, taskId: 'T-1', model: 'opus', effort: 'high' }, 400, 'invalid_model'],
        [{ requestId: 'bad-6', projectId: t.project.id, taskId: 'T-1', model: 'gemini', effort: 'max' }, 400, 'invalid_effort'],
        [{ requestId: 'bad-7', projectId: t.project.id, taskId: 'T-1', model: 'claude-opus', effort: 'ultra' }, 400, 'invalid_effort'],
        [{ requestId: 'bad-8', projectId: t.project.id, taskId: 'T-1', model: 'claude-sonnet', effort: 'high', force: true }, 400, 'disallowed_override_field'],
        [{ requestId: 'bad-9', projectId: t.project.id, taskId: 'T-1', model: 'claude-sonnet', effort: 'high', confirmed: true }, 400, 'disallowed_override_field'],
        [{ requestId: 'bad-10', projectId: t.project.id, taskId: 'T-1', model: 'claude-sonnet', effort: 'high', permissionMode: 'auto' }, 400, 'disallowed_override_field'],
        [{ requestId: 'bad-11', projectId: t.project.id, taskId: 'T-1', model: 'claude-sonnet', effort: 'high', codexFullAccess: true }, 400, 'disallowed_override_field'],
        [{ requestId: 'bad-12', projectId: t.project.id, taskId: 'T-1', model: 'claude-sonnet', effort: 'high', extraField: 1 }, 400, 'unsupported_field'],
      ];

      for (const [payload, expectedStatus, expectedReason] of badCases) {
        const res = await t.postRaw('/v1/roadmap/start', payload);
        assert.equal(res.status, expectedStatus, `Expected ${expectedStatus} for ${payload.requestId}`);
        assert.equal(res.body.ok, false);
        assert.equal(res.body.reason, expectedReason);
      }
      assert.equal(t.byRole('worker').length, 0);
    } finally {
      await t.cleanup();
    }
  });

  test('starts exact task with requested model/effort via normal path, is idempotent, auditable, and never impersonates user', async () => {
    const t = await setup({ roadmapTaskStartEnabled: true });
    try {
      t.writeTasks([job('T-1', { model: 'claude-sonnet', effort: 'medium' })]);

      const payload = {
        requestId: 'start-t1-req',
        projectId: t.project.id,
        taskId: 'T-1',
        model: 'claude-opus-5-6',
        effort: 'xhigh',
      };
      const first = await t.cli(['roadmap-start'], payload);
      assert.equal(first.code, 0);
      assert.equal(first.body.ok, true);
      assert.equal(first.body.status, 'started');
      assert.equal(first.body.model, 'claude-opus');
      assert.equal(first.body.resolvedModel, 'claude-opus-5-6');
      assert.equal(first.body.provider, 'claude');
      assert.equal(first.body.effort, 'xhigh');
      assert.equal(first.body.phase, 'running');
      assert.ok(typeof first.body.sessionId === 'string' && first.body.sessionId.length > 0);

      const workers = t.byRole('worker');
      assert.equal(workers.length, 1);
      assert.equal(workers[0].id, first.body.sessionId);
      assert.equal(workers[0].model, 'claude-opus-5-6');
      assert.equal(workers[0].effort, 'xhigh');
      assert.equal(workers[0].parentId, undefined);
      assert.ok(workers[0].worktree && fs.existsSync(workers[0].worktree.path));
      assert.equal(t.runner.state.sent.filter((m) => m.sessionId === workers[0].id).length, 1);

      // Verify non-impersonating roadmap history & non-forced approval ticket.
      const taskAfter = t.readTask('T-1');
      assert.equal(taskAfter.model, 'claude-opus');
      assert.equal(taskAfter.effort, 'xhigh');
      assert.ok(taskAfter.history?.some((h) => h.note.includes('ChatGPT Dot') && h.note.includes('start-t1-req')));
      assert.equal(taskAfter.history?.some((h) => /by user/i.test(h.note)), false);
      const ledger = await readLedger(t.service.approvalsFile);
      const ticket = taskAfter.startApproval?.token ? ledger?.tickets[taskAfter.startApproval.token] : undefined;
      assert.ok(ticket);
      assert.equal(ticket.forced, undefined);
      assert.equal(ticket.worker, workers[0].id);

      // Idempotent replay with exact same requestId + payload returns same sessionId and starts no second worker.
      const replay = await t.cli(['roadmap-start'], payload);
      assert.equal(replay.code, 0);
      assert.equal(replay.body.ok, true);
      assert.equal(replay.body.status, 'started');
      assert.equal(replay.body.sessionId, first.body.sessionId);
      assert.equal(t.byRole('worker').length, 1);

      // Reusing requestId with different payload fails with 409.
      const conflict = await t.postRaw('/v1/roadmap/start', { ...payload, effort: 'high' });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.ok, false);

      // New requestId for already-running task returns blocked (already_running).
      const already = await t.cli(['roadmap-start'], { ...payload, requestId: 'start-t1-second' });
      assert.equal(already.code, 1);
      assert.equal(already.body.ok, false);
      assert.equal(already.body.status, 'blocked');
      assert.equal(already.body.reason, 'already_running');
      assert.equal(already.body.sessionId, first.body.sessionId);

      // Verify durable audit log captured original start, replay, conflict, and blocked attempt.
      const audit = t.readAudit();
      assert.equal(audit.length, 4);
      assert.equal(audit[0].status, 'started');
      assert.equal(audit[0].replayed, false);
      assert.equal(audit[0].sessionId, first.body.sessionId);
      assert.equal(audit[1].status, 'started');
      assert.equal(audit[1].replayed, true);
      assert.equal(audit[2].status, 'rejected');
      assert.equal(audit[2].reason, 'request_id_conflict');
      assert.equal(audit[3].status, 'blocked');
      assert.equal(audit[3].reason, 'already_running');

      // Single-task inspection reflects live running state.
      const inspected = await t.cli(['roadmap-task', t.project.id, 'T-1']);
      assert.equal(inspected.code, 0);
      assert.equal(inspected.body.task.phase, 'running');
      assert.equal(inspected.body.task.linkedThreadId, first.body.sessionId);
    } finally {
      await t.cleanup();
    }
  });

  test('honors dependencies, conflicts/locks, PC resource limits, paused queue, quota, and provider availability', async () => {
    const t = await setup({ roadmapTaskStartEnabled: true });
    try {
      await t.planTasks([
        job('T-1', { ownedPaths: ['shared.ts'], locks: ['unity'] }),
        job('T-2', { dependsOn: ['T-1'], ownedPaths: ['b.ts'] }),
        job('T-3', { ownedPaths: ['shared.ts'], locks: ['unity'] }),
        job('T-4', { ownedPaths: ['d.ts'], model: 'astra', effort: 'high' }),
      ]);

      // Dependency not done -> blocked, no approval ticket left behind.
      const depBlocked = await t.cli(['roadmap-start'], {
        requestId: 'dep-block',
        projectId: t.project.id,
        taskId: 'T-2',
        model: 'claude-sonnet',
        effort: 'high',
      });
      assert.equal(depBlocked.body.ok, false);
      assert.equal(depBlocked.body.status, 'blocked');
      assert.equal(depBlocked.body.reason, 'dependency_or_conflict_blocked');
      assert.match(depBlocked.body.warnings[0], /waits for T-1/);
      assert.equal(t.readTask('T-2').startApproval, undefined);

      // Start T-1 first, then T-3 conflicts on ownedPaths/lock -> blocked.
      const startedT1 = await t.cli(['roadmap-start'], {
        requestId: 'start-t1',
        projectId: t.project.id,
        taskId: 'T-1',
        model: 'claude-sonnet',
        effort: 'high',
      });
      assert.equal(startedT1.body.status, 'started');

      const conflictBlocked = await t.cli(['roadmap-start'], {
        requestId: 'conflict-t3',
        projectId: t.project.id,
        taskId: 'T-3',
        model: 'claude-sonnet',
        effort: 'high',
      });
      assert.equal(conflictBlocked.body.status, 'blocked');
      assert.equal(conflictBlocked.body.reason, 'dependency_or_conflict_blocked');
      assert.equal(t.readTask('T-3').startApproval, undefined);

      // Disconnected provider -> blocked.
      t.setDisconnected('codex', true);
      const discBlocked = await t.cli(['roadmap-start'], {
        requestId: 'disc-t4',
        projectId: t.project.id,
        taskId: 'T-4',
        model: 'astra',
        effort: 'high',
      });
      assert.equal(discBlocked.body.status, 'blocked');
      assert.equal(discBlocked.body.reason, 'provider_disconnected');
      t.setDisconnected('codex', false);

      // PC resource limit exceeded (RAM near 100%) -> blocked.
      t.setLoad(makeLoad({ ram: { typicalGB: 62, peakGB: 63, totalGB: 64 } }));
      const ramBlocked = await t.cli(['roadmap-start'], {
        requestId: 'ram-t4',
        projectId: t.project.id,
        taskId: 'T-4',
        model: 'astra',
        effort: 'high',
      });
      assert.equal(ramBlocked.body.status, 'blocked');
      assert.equal(ramBlocked.body.reason, 'resource_limit');
      assert.equal(t.readTask('T-4').startApproval, undefined);
      t.setLoad(makeLoad());

      // Queue paused -> blocked.
      await t.planTasks([job('T-5', { ownedPaths: ['e.ts'] })], { paused: true });
      const pausedBlocked = await t.cli(['roadmap-start'], {
        requestId: 'paused-t5',
        projectId: t.project.id,
        taskId: 'T-5',
        model: 'claude-sonnet',
        effort: 'high',
      });
      assert.equal(pausedBlocked.body.status, 'blocked');
      assert.equal(pausedBlocked.body.reason, 'queue_paused');

      // Quota exhausted -> blocked.
      await t.planTasks([job('T-6', { ownedPaths: ['f.ts'], estimatedQuotaPercent: 10 })], {
        paused: false,
        quota: { ...defaultSettings.quota, 'claude-sonnet': 2 },
      });
      const quotaBlocked = await t.cli(['roadmap-start'], {
        requestId: 'quota-t6',
        projectId: t.project.id,
        taskId: 'T-6',
        model: 'claude-sonnet',
        effort: 'high',
      });
      assert.equal(quotaBlocked.body.status, 'blocked');
      assert.equal(quotaBlocked.body.reason, 'quota_limit');
      assert.equal(t.byRole('worker').length, 1); // Only T-1 ever started.
    } finally {
      await t.cleanup();
    }
  });

  test('returns confirmation_required for explicit owner approval boundaries', async () => {
    const t = await setup({ roadmapTaskStartEnabled: true });
    try {
      const priorApproval = { token: randomUUID(), expiresAt: new Date(Date.now() + 86_000_000).toISOString() };
      await t.planTasks(
        [
          job('T-DEC', { decisions: [{ id: 'd1', question: 'Which storage format?' }] }),
          job('T-DEF', { phase: 'deferred' }),
          job('T-REJ', { phase: 'rejected' }),
          job('T-OLD', { phase: 'blocked', status: 'in-progress', linkedThreadId: 'old-thread' }),
          job('T-QUEUED', { phase: 'queued', model: 'claude-sonnet', effort: 'high', startApproval: priorApproval }),
          job('T-NOACC', { acceptance: [] }),
        ],
        { paused: true }
      );

      const dec = await t.cli(['roadmap-start'], {
        requestId: 'cf-dec',
        projectId: t.project.id,
        taskId: 'T-DEC',
        model: 'claude-sonnet',
        effort: 'high',
      });
      assert.equal(dec.body.status, 'confirmation_required');
      assert.equal(dec.body.reason, 'open_decisions');
      assert.equal(dec.body.openDecisions, 1);

      const def = await t.cli(['roadmap-start'], {
        requestId: 'cf-def',
        projectId: t.project.id,
        taskId: 'T-DEF',
        model: 'claude-sonnet',
        effort: 'high',
      });
      assert.equal(def.body.status, 'confirmation_required');
      assert.equal(def.body.reason, 'task_requires_owner_reopen');

      const rej = await t.cli(['roadmap-start'], {
        requestId: 'cf-rej',
        projectId: t.project.id,
        taskId: 'T-REJ',
        model: 'claude-sonnet',
        effort: 'high',
      });
      assert.equal(rej.body.status, 'confirmation_required');
      assert.equal(rej.body.reason, 'task_requires_owner_reopen');

      const old = await t.cli(['roadmap-start'], {
        requestId: 'cf-old',
        projectId: t.project.id,
        taskId: 'T-OLD',
        model: 'claude-sonnet',
        effort: 'high',
      });
      assert.equal(old.body.status, 'confirmation_required');
      assert.equal(old.body.reason, 'restart_requires_owner_confirmation');

      // Already queued by owner with claude-sonnet/high; Dot asking for claude-opus/high must require confirmation.
      const queuedDiff = await t.cli(['roadmap-start'], {
        requestId: 'cf-queued',
        projectId: t.project.id,
        taskId: 'T-QUEUED',
        model: 'claude-opus',
        effort: 'high',
      });
      assert.equal(queuedDiff.body.status, 'confirmation_required');
      assert.equal(queuedDiff.body.reason, 'queued_with_different_settings');
      assert.equal(t.readTask('T-QUEUED').model, 'claude-sonnet');
      assert.equal(t.readTask('T-QUEUED').startApproval?.token, priorApproval.token);

      // Missing acceptance criteria -> blocked.
      const noAcc = await t.cli(['roadmap-start'], {
        requestId: 'blk-noacc',
        projectId: t.project.id,
        taskId: 'T-NOACC',
        model: 'claude-sonnet',
        effort: 'high',
      });
      assert.equal(noAcc.body.status, 'blocked');
      assert.equal(noAcc.body.reason, 'missing_acceptance_criteria');
      assert.equal(t.byRole('worker').length, 0);

      // Chat waiting for owner confirmation (rate_limited without autoResume) -> confirmation_required.
      const waitingSession = t.store.createSession({
        projectId: t.project.id,
        title: 'Task T-WAIT',
        provider: 'claude',
        model: 'claude-sonnet-5-6',
        permissionMode: 'auto',
      });
      waitingSession.status = 'rate_limited';
      waitingSession.roadmapTask = { id: 'T-WAIT', role: 'worker' };
      t.writeTasks([job('T-WAIT', { status: 'in-progress', phase: 'running', linkedThreadId: waitingSession.id })]);
      const waitRes = await t.cli(['roadmap-start'], {
        requestId: 'cf-wait',
        projectId: t.project.id,
        taskId: 'T-WAIT',
        model: 'claude-sonnet',
        effort: 'high',
      });
      assert.equal(waitRes.body.status, 'confirmation_required');
      assert.equal(waitRes.body.reason, 'awaiting_owner_confirmation');
      assert.equal(waitRes.body.sessionId, waitingSession.id);
    } finally {
      await t.cleanup();
    }
  });

  test('serializes concurrent start requests with distinct requestIds and preserves PM agent gates', async () => {
    const t = await setup({ roadmapTaskStartEnabled: true });
    try {
      t.writeTasks([job('T-RACE')]);

      const [r1, r2] = await Promise.all([
        t.postRaw('/v1/roadmap/start', {
          requestId: 'race-1',
          projectId: t.project.id,
          taskId: 'T-RACE',
          model: 'claude-sonnet',
          effort: 'high',
        }),
        t.postRaw('/v1/roadmap/start', {
          requestId: 'race-2',
          projectId: t.project.id,
          taskId: 'T-RACE',
          model: 'claude-sonnet',
          effort: 'high',
        }),
      ]);

      const statuses = [r1.body.status, r2.body.status].sort();
      assert.deepEqual(statuses, ['blocked', 'started']);
      assert.equal(t.byRole('worker').length, 1);

      // PM chat relayed messages via external:raiden carry the compact authenticated provenance marker
      // and peer origin, while the non-delegated hard boundary lives in trusted session-level context.
      t.store.updateSettings({ raidenControlEnabled: true, raidenPreferredPermissions: true });
      const pm = t.store.createSession({
        projectId: t.project.id,
        title: 'PM',
        provider: 'claude',
        model: 'claude-opus-5-6',
        permissionMode: 'auto',
      }) as Session;
      const sendRes = await t.mgmt.sendRaidenMessage(pm.id, 'Start T-RACE please', false);
      assert.equal(sendRes.ok, true);
      const sentToPm = t.runner.state.sent.find((m) => m.sessionId === pm.id);
      assert.ok(sentToPm);
      assert.equal(sentToPm.origin, 'peer');
      assert.match(sentToPm.prompt, /^<external-assistant-message from="external:raiden" via="ChatGPT Dot"/);
      assert.doesNotMatch(sentToPm.prompt, /cannot approve or bypass/);
      assert.match(DOT_SESSION_POLICY, /cannot approve or bypass any Chud Code confirmation prompt.*session-start\/escalation request/i);
    } finally {
      await t.cleanup();
    }
  });
});
