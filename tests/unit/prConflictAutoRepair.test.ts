// @timeout 180
// Focused mocked tests for owner-confirmed PR conflict-repair auto-review-repair loop:
// - Automatic restart recovery of existing blocked states (SPD-024 PR #11 / SPD-033 PR #8 shapes)
//   without manually editing live ROADMAP.json or roadmap-approvals.json.
// - Transition of conflictRepair metadata: blocked -> in_progress -> reviewing -> ready_to_update,
//   surfacing Update PR for explicit owner confirmation with NO auto-push/merge/deploy.
// - Strict negative guards: expired/missing approval, remote CHANGES_REQUESTED, closed PR,
//   mismatched PR number/head/worker/scope/branch/HEAD/worktree, duplicate & uncertain dispatch,
//   no-new-source-changes guard, paused queue, quota, and admission/conflict controls.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { git } from '../../electron/roadmap/host';
import {
  claimReviewRepair,
  conflictRepairReviewApprovalMatches,
  readLedger,
  registerConflictRepairApproval,
  registerStarts,
  repairApprovalMatches,
  type ConflictRepairAuthorization,
  type Ledger,
} from '../../electron/roadmap/approvals';
import { tick, type LaunchInput, type WorkerShell } from '../../electron/roadmap/runner';
import { PullRequestsService } from '../../electron/pullRequests';
import { phaseOf, startScope, type Job, type Report } from '../../shared/roadmap';
import { DEFAULT_LOAD_LIMITS } from '../../shared/roadmapLoad';
import type { Project, Session } from '../../shared/types';

const AUTHOR = ['-c', 'user.name=Test', '-c', 'user.email=test@example.org'];

const IDLE_HOST = {
  cpu: 5,
  ram: 15,
  gpu: 0,
  diskGB: 100,
  vramMB: 4000,
  processes: [],
  at: '2026-12-23T23:55:00.000Z',
  load: {
    cpuPct: 5,
    cpuThreads: 16,
    ram: { typicalGB: 4, peakGB: 5, totalGB: 64 },
    commit: null,
    gpu: null,
    seconds: 300,
    at: 0,
  },
};

const scopeDigest = (job: Job) => createHash('sha256').update(startScope(job)).digest('hex');

async function putGitReport(dir: string, name: string, data: unknown): Promise<void> {
  const target = await git(dir, 'rev-parse', '--path-format=absolute', '--git-path', name);
  await writeFile(target, JSON.stringify(data, null, 2));
}

function makeReport(commit: string, acceptance: readonly string[], evidence = 'tests pass'): Report {
  return {
    commit,
    criteria: acceptance.map((criterion) => ({ criterion, evidence, passed: true })),
    remainingIssues: [],
  };
}

interface MockConflictTaskEnv {
  temp: string;
  root: string;
  roadmapFile: string;
  approvalsFile: string;
  baseTip: string;
  masterTip: string;
  workerDir: string;
  reviewDir: string;
  headBranch: string;
  oldPrHead: string;
  failedCommit: string;
  failedTree: string;
  task: Job;
  token: string;
  shells: Map<string, WorkerShell>;
  authKey: string;
  cleanup: () => Promise<void>;
}

async function setupBlockedConflictTask(opts: {
  taskId?: string;
  prNumber?: number;
  headBranch?: string;
  ownedPath?: string;
  fileName?: string;
  includeAuthScope?: boolean;
  includeExpiredOriginalTicket?: boolean;
  conflictAuthOverrides?: Partial<ConflictRepairAuthorization>;
  taskOverrides?: Partial<Job>;
  paused?: boolean;
  quota?: Record<string, number>;
} = {}): Promise<MockConflictTaskEnv> {
  const temp = await mkdtemp(joinSafe(tmpdir(), 'chud-cr-repair-'));
  const root = path.join(temp, 'spindle');
  const taskId = opts.taskId ?? 'SPD-024';
  const prNumber = opts.prNumber ?? 11;
  const headBranch = opts.headBranch ?? `feat/${taskId.toLowerCase()}-branch`;
  const ownedPath = opts.ownedPath ?? 'src/feature.ts';
  const fileName = opts.fileName ?? 'feature.ts';
  const workerId = `worker-${taskId.toLowerCase()}`;
  const reviewerId = `review-${taskId.toLowerCase()}-1`;
  const workerDir = path.join(temp, `wt-${taskId.toLowerCase()}`);
  const reviewDir = path.join(temp, `rev-${taskId.toLowerCase()}-1`);
  const roadmapFile = path.join(root, 'ROADMAP.json');
  const approvalsFile = path.join(temp, 'roadmap-approvals.json');

  await git(temp, 'init', '-b', 'master', root);
  await git(root, 'remote', 'add', 'origin', 'https://github.com/team/spindle.git');
  await writeFile(path.join(root, fileName), 'export const v = 0;\n');
  await git(root, 'add', fileName);
  await git(root, ...AUTHOR, 'commit', '-m', 'seed');
  const baseTip = await git(root, 'rev-parse', 'HEAD');

  // Original feature branch commit (the old conflicting PR head on GitHub)
  await git(root, 'worktree', 'add', '-b', headBranch, workerDir, baseTip);
  await writeFile(path.join(workerDir, fileName), 'export const v = 1;\nexport const feat = true;\n');
  await git(workerDir, 'add', fileName);
  await git(workerDir, ...AUTHOR, 'commit', '-m', `${taskId}: initial feature`);
  const oldPrHead = await git(workerDir, 'rev-parse', 'HEAD');

  // Master moves ahead with a conflicting edit
  await writeFile(path.join(root, fileName), 'export const v = 2;\nexport const upstream = true;\n');
  await git(root, 'add', fileName);
  await git(root, ...AUTHOR, 'commit', '-m', 'master update');
  const masterTip = await git(root, 'rev-parse', 'HEAD');

  // Worker merges master and produces post-conflict commit (which then FAILS independent review)
  await git(workerDir, 'merge', '--no-commit', '--no-ff', masterTip).catch(() => {});
  await writeFile(
    path.join(workerDir, fileName),
    'export const v = 2;\nexport const upstream = true;\nexport const feat = true;\n'
  );
  await git(workerDir, 'add', fileName);
  await git(workerDir, ...AUTHOR, 'commit', '-m', `Merge master into ${headBranch}`);
  const failedCommit = await git(workerDir, 'rev-parse', 'HEAD');
  const failedTree = await git(workerDir, 'rev-parse', 'HEAD^{tree}');

  const acceptance = [`${taskId} preserves feature and upstream behavior`, 'Unit tests pass'];
  const report = makeReport(failedCommit, acceptance, 'post-merge tests pass');
  await putGitReport(workerDir, 't3-report.json', report);

  // Separate reviewer worktree at exact failedCommit with passed: false
  await git(root, 'worktree', 'add', '--detach', reviewDir, failedCommit);
  await putGitReport(reviewDir, 't3-review.json', {
    commit: failedCommit,
    passed: false,
    findings: [
      {
        severity: 'blocking',
        summary: `Fix post-merge edge case in ${fileName}`,
        detail: 'Null guard lost during conflict merge',
        fix: 'Restore null guard and add regression test',
      },
    ],
  });

  const token = randomUUID();
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  const prUrl = `https://github.com/team/spindle/pull/${prNumber}`;

  const task: Job = {
    id: taskId,
    title: `${taskId} conflict repair task`,
    summary: `Implement ${taskId} cleanly`,
    acceptance,
    ownedPaths: [ownedPath],
    resourceProfile: 'light',
    model: 'claude-sonnet',
    verifier: 'claude-opus',
    effort: 'high',
    estimatedQuotaPercent: 4,
    status: 'in-progress',
    phase: 'changes requested',
    note: `Fix post-merge edge case in ${fileName}`,
    linkedThreadId: workerId,
    reviewThreadId: reviewerId,
    previousReviewThreadId: `old-review-${taskId.toLowerCase()}`,
    reviewBase: baseTip,
    localReviewFailedCommit: failedCommit,
    report,
    ...(opts.includeExpiredOriginalTicket !== false
      ? { startApproval: { token, expiresAt: yesterday } }
      : {}),
    pullRequest: {
      url: prUrl,
      number: prNumber,
      title: `${taskId}: Feature PR`,
      commit: oldPrHead,
      headOid: oldPrHead,
      headBranch,
      baseBranch: 'master',
      state: 'open',
      mergeability: 'conflicting',
      conflictRepair: {
        status: 'blocked',
        startedAt: '2026-12-23T20:00:00.000Z',
        updatedAt: '2026-12-23T21:00:00.000Z',
        workerId,
        prNumber,
        prUrl,
        headBranch,
        baseBranch: 'master',
        conflictHeadOid: oldPrHead,
        previousCommit: oldPrHead,
        resolvedCommit: failedCommit,
        reason: `Fix post-merge edge case in ${fileName}`,
      },
    },
    ...(opts.taskOverrides ?? {}),
  };

  await writeFile(
    roadmapFile,
    JSON.stringify({ version: 1, updatedAt: '2026-12-23T21:00:00.000Z', milestones: [{ id: 'm1', title: 'M1', tasks: [task] }] }, null, 2)
  );

  const authKey = `${root}::${taskId}`;
  const auth: ConflictRepairAuthorization = {
    root,
    taskId,
    workerId,
    prNumber,
    prUrl,
    headBranch,
    baseBranch: 'master',
    conflictHeadOid: oldPrHead,
    expiresAt: tomorrow,
    ...(opts.includeAuthScope ? { scope: scopeDigest(task) } : {}),
    ...(opts.conflictAuthOverrides ?? {}),
  };

  const ledger: Ledger = {
    tickets:
      opts.includeExpiredOriginalTicket !== false
        ? {
            [token]: {
              root,
              id: taskId,
              scope: scopeDigest(task),
              expiresAt: yesterday,
              worker: workerId,
            },
          }
        : {},
    conflictRepairs: { [authKey]: auth },
    config: {
      projects: {
        [root]: {
          priority: 1,
          mode: 'manual',
          target: 'master',
          allowedTasks: [taskId],
        },
      },
      limits: DEFAULT_LOAD_LIMITS,
      windows: [],
      quota: opts.quota ?? { 'claude-sonnet': 90, 'claude-opus': 90 },
      ...(opts.paused !== undefined ? { paused: opts.paused } : {}),
      expiresAt: tomorrow,
    },
  };
  await writeFile(approvalsFile, JSON.stringify(ledger, null, 2));

  const shells = new Map<string, WorkerShell>([
    [
      workerId,
      {
        projectId: 'proj-spindle',
        provider: 'claude',
        activity: 'completed',
        worktreePath: workerDir,
        branch: headBranch,
        roadmapTask: { id: taskId, role: 'worker' },
      },
    ],
    [
      reviewerId,
      {
        projectId: 'proj-spindle',
        provider: 'claude',
        activity: 'completed',
        worktreePath: reviewDir,
        parentId: workerId,
        roadmapTask: { id: taskId, role: 'reviewer' },
      },
    ],
  ]);

  return {
    temp,
    root,
    roadmapFile,
    approvalsFile,
    baseTip,
    masterTip,
    workerDir,
    reviewDir,
    headBranch,
    oldPrHead,
    failedCommit,
    failedTree,
    task,
    token,
    shells,
    authKey,
    cleanup: () => rm(temp, { recursive: true, force: true }),
  };
}

function joinSafe(a: string, b: string): string {
  return path.join(a, b);
}

describe('PR conflict-resolution auto-review-repair recovery & full loop', () => {
  it('recovers BOTH SPD-024 (PR #11) and SPD-033 (PR #8) blocked states on restart without manual ROADMAP/ledger edits, re-reviews fresh commits, and surfaces Update PR without auto-push/merge', async () => {
    const temp = await mkdtemp(path.join(tmpdir(), 'chud-spd-dual-recover-'));
    try {
      const root = path.join(temp, 'spindle');
      const roadmapFile = path.join(root, 'ROADMAP.json');
      const approvalsFile = path.join(temp, 'roadmap-approvals.json');

      await git(temp, 'init', '-b', 'master', root);
      await git(root, 'remote', 'add', 'origin', 'https://github.com/team/spindle.git');
      await writeFile(path.join(root, 'a.ts'), 'export const a = 0;\n');
      await writeFile(path.join(root, 'b.ts'), 'export const b = 0;\n');
      await git(root, 'add', 'a.ts', 'b.ts');
      await git(root, ...AUTHOR, 'commit', '-m', 'seed');
      const baseTip = await git(root, 'rev-parse', 'HEAD');

      // Worktrees for SPD-024 (PR #11) and SPD-033 (PR #8)
      const wt24 = path.join(temp, 'wt-spd-024');
      const wt33 = path.join(temp, 'wt-spd-033');
      const rev24Dir = path.join(temp, 'rev-spd-024-1');
      const rev33Dir = path.join(temp, 'rev-spd-033-1');
      const rev24PassDir = path.join(temp, 'rev-spd-024-2');
      const rev33PassDir = path.join(temp, 'rev-spd-033-2');

      await git(root, 'worktree', 'add', '-b', 'feat/spd-024-render', wt24, baseTip);
      await writeFile(path.join(wt24, 'a.ts'), 'export const a = 1;\nexport const feat24 = true;\n');
      await git(wt24, 'add', 'a.ts');
      await git(wt24, ...AUTHOR, 'commit', '-m', 'SPD-024: initial');
      const oldHead24 = await git(wt24, 'rev-parse', 'HEAD');

      await git(root, 'worktree', 'add', '-b', 'feat/spd-033-cache', wt33, baseTip);
      await writeFile(path.join(wt33, 'b.ts'), 'export const b = 1;\nexport const feat33 = true;\n');
      await git(wt33, 'add', 'b.ts');
      await git(wt33, ...AUTHOR, 'commit', '-m', 'SPD-033: initial');
      const oldHead33 = await git(wt33, 'rev-parse', 'HEAD');

      // Master moves ahead on both files
      await writeFile(path.join(root, 'a.ts'), 'export const a = 2;\nexport const upA = true;\n');
      await writeFile(path.join(root, 'b.ts'), 'export const b = 2;\nexport const upB = true;\n');
      await git(root, 'add', 'a.ts', 'b.ts');
      await git(root, ...AUTHOR, 'commit', '-m', 'master advances');
      const masterTip = await git(root, 'rev-parse', 'HEAD');

      // Both workers merged master and committed (simulating SPD-024 adcc94c and SPD-033 642395d)
      await git(wt24, 'merge', '--no-commit', '--no-ff', masterTip).catch(() => {});
      await writeFile(path.join(wt24, 'a.ts'), 'export const a = 2;\nexport const upA = true;\nexport const feat24 = true;\n');
      await git(wt24, 'add', 'a.ts');
      await git(wt24, ...AUTHOR, 'commit', '-m', 'SPD-024 merge master');
      const failSha24 = await git(wt24, 'rev-parse', 'HEAD');

      await git(wt33, 'merge', '--no-commit', '--no-ff', masterTip).catch(() => {});
      await writeFile(path.join(wt33, 'b.ts'), 'export const b = 2;\nexport const upB = true;\nexport const feat33 = true;\n');
      await git(wt33, 'add', 'b.ts');
      await git(wt33, ...AUTHOR, 'commit', '-m', 'SPD-033 merge master');
      const failSha33 = await git(wt33, 'rev-parse', 'HEAD');

      const acc24 = ['SPD-024 renders cleanly after merge'];
      const acc33 = ['SPD-033 cache invalidates cleanly after merge'];
      const rep24 = makeReport(failSha24, acc24);
      const rep33 = makeReport(failSha33, acc33);
      await putGitReport(wt24, 't3-report.json', rep24);
      await putGitReport(wt33, 't3-report.json', rep33);

      await git(root, 'worktree', 'add', '--detach', rev24Dir, failSha24);
      await putGitReport(rev24Dir, 't3-review.json', {
        commit: failSha24,
        passed: false,
        findings: [{ severity: 'blocking', summary: 'SPD-024 missing guard in a.ts' }],
      });

      await git(root, 'worktree', 'add', '--detach', rev33Dir, failSha33);
      await putGitReport(rev33Dir, 't3-review.json', {
        commit: failSha33,
        passed: false,
        findings: [{ severity: 'blocking', summary: 'SPD-033 missing eviction check in b.ts' }],
      });

      const yesterday = new Date(Date.now() - 86_400_000).toISOString();
      const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
      const tok24 = randomUUID();
      const tok33 = randomUUID();

      const task24: Job = {
        id: 'SPD-024',
        title: 'SPD-024 render fix',
        summary: 'Render fix for Spindle',
        acceptance: acc24,
        ownedPaths: ['a.ts'],
        resourceProfile: 'light',
        model: 'claude-sonnet',
        verifier: 'claude-opus',
        effort: 'high',
        estimatedQuotaPercent: 4,
        status: 'in-progress',
        phase: 'changes requested',
        note: 'SPD-024 missing guard in a.ts',
        linkedThreadId: 'worker-spd-024',
        reviewThreadId: 'review-spd-024-1',
        reviewBase: baseTip,
        localReviewFailedCommit: failSha24,
        report: rep24,
        startApproval: { token: tok24, expiresAt: yesterday },
        pullRequest: {
          url: 'https://github.com/team/spindle/pull/11',
          number: 11,
          title: 'SPD-024: Render fix',
          commit: oldHead24,
          headOid: oldHead24,
          headBranch: 'feat/spd-024-render',
          baseBranch: 'master',
          state: 'open',
          mergeability: 'conflicting',
          conflictRepair: {
            status: 'blocked',
            startedAt: '2026-12-23T19:00:00.000Z',
            updatedAt: '2026-12-23T20:00:00.000Z',
            workerId: 'worker-spd-024',
            prNumber: 11,
            prUrl: 'https://github.com/team/spindle/pull/11',
            headBranch: 'feat/spd-024-render',
            baseBranch: 'master',
            conflictHeadOid: oldHead24,
            previousCommit: oldHead24,
            resolvedCommit: failSha24,
            reason: 'SPD-024 missing guard in a.ts',
          },
        },
      };

      const task33: Job = {
        id: 'SPD-033',
        title: 'SPD-033 cache fix',
        summary: 'Cache fix for Spindle',
        acceptance: acc33,
        ownedPaths: ['b.ts'],
        resourceProfile: 'light',
        model: 'claude-sonnet',
        verifier: 'claude-opus',
        effort: 'high',
        estimatedQuotaPercent: 4,
        status: 'in-progress',
        phase: 'changes requested',
        note: 'SPD-033 missing eviction check in b.ts',
        linkedThreadId: 'worker-spd-033',
        reviewThreadId: 'review-spd-033-1',
        reviewBase: baseTip,
        localReviewFailedCommit: failSha33,
        report: rep33,
        startApproval: { token: tok33, expiresAt: yesterday },
        pullRequest: {
          url: 'https://github.com/team/spindle/pull/8',
          number: 8,
          title: 'SPD-033: Cache fix',
          commit: oldHead33,
          headOid: oldHead33,
          headBranch: 'feat/spd-033-cache',
          baseBranch: 'master',
          state: 'open',
          mergeability: 'conflicting',
          conflictRepair: {
            status: 'blocked',
            startedAt: '2026-12-23T19:05:00.000Z',
            updatedAt: '2026-12-23T20:05:00.000Z',
            workerId: 'worker-spd-033',
            prNumber: 8,
            prUrl: 'https://github.com/team/spindle/pull/8',
            headBranch: 'feat/spd-033-cache',
            baseBranch: 'master',
            conflictHeadOid: oldHead33,
            previousCommit: oldHead33,
            resolvedCommit: failSha33,
            reason: 'SPD-033 missing eviction check in b.ts',
          },
        },
      };

      await writeFile(
        roadmapFile,
        JSON.stringify({ version: 1, updatedAt: '2026-12-23T20:10:00.000Z', milestones: [{ id: 'm1', title: 'M1', tasks: [task24, task33] }] }, null, 2)
      );

      // Legacy ledger shape on disk right now: expired original start tickets, valid conflictRepairs WITHOUT `scope` or `repairs`
      const legacyLedger: Ledger = {
        tickets: {
          [tok24]: { root, id: 'SPD-024', scope: scopeDigest(task24), expiresAt: yesterday, worker: 'worker-spd-024' },
          [tok33]: { root, id: 'SPD-033', scope: scopeDigest(task33), expiresAt: yesterday, worker: 'worker-spd-033' },
        },
        conflictRepairs: {
          [`${root}::SPD-024`]: {
            root,
            taskId: 'SPD-024',
            workerId: 'worker-spd-024',
            prNumber: 11,
            prUrl: 'https://github.com/team/spindle/pull/11',
            headBranch: 'feat/spd-024-render',
            baseBranch: 'master',
            conflictHeadOid: oldHead24,
            expiresAt: tomorrow,
          },
          [`${root}::SPD-033`]: {
            root,
            taskId: 'SPD-033',
            workerId: 'worker-spd-033',
            prNumber: 8,
            prUrl: 'https://github.com/team/spindle/pull/8',
            headBranch: 'feat/spd-033-cache',
            baseBranch: 'master',
            conflictHeadOid: oldHead33,
            expiresAt: tomorrow,
          },
        },
        config: {
          projects: {
            [root]: { priority: 1, mode: 'manual', target: 'master', allowedTasks: ['SPD-024', 'SPD-033'] },
          },
          limits: DEFAULT_LOAD_LIMITS,
          windows: [],
          quota: { 'claude-sonnet': 90, 'claude-opus': 90 },
          expiresAt: tomorrow,
        },
      };
      await writeFile(approvalsFile, JSON.stringify(legacyLedger, null, 2));

      const shells = new Map<string, WorkerShell>([
        ['worker-spd-024', { projectId: 'proj-spindle', provider: 'claude', activity: 'completed', worktreePath: wt24, branch: 'feat/spd-024-render', roadmapTask: { id: 'SPD-024', role: 'worker' } }],
        ['review-spd-024-1', { projectId: 'proj-spindle', provider: 'claude', activity: 'completed', worktreePath: rev24Dir, parentId: 'worker-spd-024', roadmapTask: { id: 'SPD-024', role: 'reviewer' } }],
        ['worker-spd-033', { projectId: 'proj-spindle', provider: 'claude', activity: 'completed', worktreePath: wt33, branch: 'feat/spd-033-cache', roadmapTask: { id: 'SPD-033', role: 'worker' } }],
        ['review-spd-033-1', { projectId: 'proj-spindle', provider: 'claude', activity: 'completed', worktreePath: rev33Dir, parentId: 'worker-spd-033', roadmapTask: { id: 'SPD-033', role: 'reviewer' } }],
      ]);

      const launches: LaunchInput[] = [];
      const resumed: Array<{ taskId: string; workerId: string; prompt: string }> = [];

      const readTasks = async (): Promise<Record<string, Job>> => {
        const doc = JSON.parse(await readFile(roadmapFile, 'utf8'));
        return Object.fromEntries((doc.milestones[0].tasks as Job[]).map((t) => [t.id, t]));
      };

      const runTick = async () => {
        await tick(
          undefined,
          [{ id: 'proj-spindle', workspaceRoot: root, collaborativePr: true }],
          async (id) => shells.get(id) ?? null,
          async (input) => {
            launches.push(input);
          },
          approvalsFile,
          async () => IDLE_HOST,
          async () => {
            throw new Error('Must NEVER auto-push or auto-publish during conflict repair');
          },
          async () => ({
            state: 'open',
            baseBranch: 'master',
            headBranch: 'feat/spd-024-render',
            number: 11,
            headOid: oldHead24,
            mergeability: 'conflicting',
          }),
          undefined,
          { 'claude-sonnet': 90, 'claude-opus': 90 },
          async (input) => {
            resumed.push({ taskId: input.taskId, workerId: input.workerId, prompt: input.prompt });
            shells.get(input.workerId)!.activity = 'active';
          }
        );
        return readTasks();
      };

      // Pass 1 on restart: resumes SPD-024 automatically (dispatches at most 1 per pass)
      const after1 = await runTick();
      assert.equal(resumed.length, 1);
      assert.equal(resumed[0]?.taskId, 'SPD-024');
      assert.equal(resumed[0]?.workerId, 'worker-spd-024');
      assert.match(resumed[0]!.prompt, /PR #11/);
      assert.match(resumed[0]!.prompt, /feat\/spd-024-render/);
      assert.match(resumed[0]!.prompt, /SPD-024 missing guard in a\.ts/);
      assert.match(resumed[0]!.prompt, /Do not expand scope.*run git push/i);

      assert.equal(phaseOf(after1['SPD-024']!), 'running');
      assert.equal(after1['SPD-024']!.pullRequest?.conflictRepair?.status, 'in_progress');
      assert.equal(after1['SPD-024']!.pullRequest?.conflictRepair?.reason, undefined);
      assert.equal(after1['SPD-024']!.pullRequest?.conflictRepair?.prNumber, 11);
      assert.equal(after1['SPD-024']!.pullRequest?.conflictRepair?.conflictHeadOid, oldHead24);
      assert.equal(after1['SPD-024']!.previousReviewThreadId, 'review-spd-024-1');
      assert.equal(after1['SPD-024']!.reviewThreadId, undefined);
      assert.equal(after1['SPD-024']!.localReviewFailedCommit, undefined);
      assert.equal(after1['SPD-024']!.report, undefined);
      // SPD-033 still waiting for next pass
      assert.equal(phaseOf(after1['SPD-033']!), 'changes requested');

      // Pass 2: resumes SPD-033 automatically while SPD-024 runs (disjoint ownedPaths)
      const after2 = await runTick();
      assert.equal(resumed.length, 2);
      assert.equal(resumed[1]?.taskId, 'SPD-033');
      assert.equal(resumed[1]?.workerId, 'worker-spd-033');
      assert.match(resumed[1]!.prompt, /PR #8/);
      assert.match(resumed[1]!.prompt, /SPD-033 missing eviction check in b\.ts/);
      assert.equal(phaseOf(after2['SPD-033']!), 'running');
      assert.equal(after2['SPD-033']!.pullRequest?.conflictRepair?.status, 'in_progress');
      assert.equal(after2['SPD-033']!.previousReviewThreadId, 'review-spd-033-1');

      // Verify durable claims + pinned scope persisted in ledger for BOTH tasks
      const ledgerAfterClaims = await readLedger(approvalsFile);
      assert.equal(ledgerAfterClaims?.conflictRepairs?.[`${root}::SPD-024`]?.repairs?.length, 1);
      assert.equal(ledgerAfterClaims?.conflictRepairs?.[`${root}::SPD-024`]?.repairs?.[0]?.commit, failSha24);
      assert.equal(ledgerAfterClaims?.conflictRepairs?.[`${root}::SPD-024`]?.repairs?.[0]?.reviewThreadId, 'review-spd-024-1');
      assert.ok(ledgerAfterClaims?.conflictRepairs?.[`${root}::SPD-024`]?.scope);
      assert.equal(ledgerAfterClaims?.conflictRepairs?.[`${root}::SPD-033`]?.repairs?.length, 1);
      assert.equal(ledgerAfterClaims?.conflictRepairs?.[`${root}::SPD-033`]?.repairs?.[0]?.commit, failSha33);
      assert.ok(ledgerAfterClaims?.conflictRepairs?.[`${root}::SPD-033`]?.scope);

      // Guard test: if SPD-024 worker exits WITHOUT making any new source changes -> blocked cleanly, never re-reviewed!
      shells.get('worker-spd-024')!.activity = 'completed';
      const afterNoFix = await runTick();
      assert.equal(phaseOf(afterNoFix['SPD-024']!), 'blocked');
      assert.equal(afterNoFix['SPD-024']!.pullRequest?.conflictRepair?.status, 'blocked');
      assert.match(afterNoFix['SPD-024']!.note || '', /no new source changes/i);
      assert.equal(launches.length, 0);

      // Now SPD-033 commits a real fix & writes fresh report -> host launches fresh independent reviewer!
      await writeFile(
        path.join(wt33, 'b.ts'),
        'export const b = 2;\nexport const upB = true;\nexport const feat33 = true;\nexport const evictSafe = true;\n'
      );
      await git(wt33, 'add', 'b.ts');
      await git(wt33, ...AUTHOR, 'commit', '-m', 'SPD-033: add eviction guard');
      const fixedSha33 = await git(wt33, 'rev-parse', 'HEAD');
      await putGitReport(wt33, 't3-report.json', makeReport(fixedSha33, acc33, 'eviction regression tests pass'));
      shells.get('worker-spd-033')!.activity = 'completed';

      const afterVerify33 = await runTick();
      assert.equal(phaseOf(afterVerify33['SPD-033']!), 'verifying');
      assert.equal(afterVerify33['SPD-033']!.pullRequest?.conflictRepair?.status, 'reviewing');
      assert.equal(afterVerify33['SPD-033']!.pullRequest?.conflictRepair?.resolvedCommit, fixedSha33);
      assert.equal(launches.length, 1);
      assert.equal(launches[0]?.role, 'reviewer');
      assert.equal(launches[0]?.taskId, 'SPD-033');
      assert.equal(launches[0]?.baseRef, fixedSha33);

      // Fresh independent reviewer PASSES SPD-033 -> ready to merge / ready_to_update (NO auto-push/merge!)
      const rev33Id2 = afterVerify33['SPD-033']!.reviewThreadId!;
      await git(root, 'worktree', 'add', '--detach', rev33PassDir, fixedSha33);
      await putGitReport(rev33PassDir, 't3-review.json', { commit: fixedSha33, passed: true, findings: [] });
      shells.set(rev33Id2, {
        projectId: 'proj-spindle',
        provider: 'claude',
        activity: 'completed',
        worktreePath: rev33PassDir,
        parentId: 'worker-spd-033',
        roadmapTask: { id: 'SPD-033', role: 'reviewer' },
      });

      const afterPass33 = await runTick();
      assert.equal(phaseOf(afterPass33['SPD-033']!), 'ready to merge');
      assert.equal(afterPass33['SPD-033']!.reviewedCommit, fixedSha33);
      assert.equal(afterPass33['SPD-033']!.localReviewFailedCommit, undefined);
      assert.equal(afterPass33['SPD-033']!.pullRequest?.conflictRepair?.status, 'ready_to_update');
      assert.equal(afterPass33['SPD-033']!.pullRequest?.conflictRepair?.resolvedCommit, fixedSha33);
      assert.match(afterPass33['SPD-033']!.note || '', /ready to Update PR #8/i);
      assert.equal(await git(root, 'rev-parse', 'HEAD'), masterTip, 'master must never be modified');

      // Also verify SPD-024 recovers when worker actively resumes, commits fix, passes fresh review -> ready_to_update
      shells.get('worker-spd-024')!.activity = 'active';
      const afterManualResume24 = await runTick();
      assert.equal(phaseOf(afterManualResume24['SPD-024']!), 'running');
      assert.equal(afterManualResume24['SPD-024']!.pullRequest?.conflictRepair?.status, 'in_progress');

      await writeFile(
        path.join(wt24, 'a.ts'),
        'export const a = 2;\nexport const upA = true;\nexport const feat24 = true;\nexport const guard24 = true;\n'
      );
      await git(wt24, 'add', 'a.ts');
      await git(wt24, ...AUTHOR, 'commit', '-m', 'SPD-024: restore null guard');
      const fixedSha24 = await git(wt24, 'rev-parse', 'HEAD');
      await putGitReport(wt24, 't3-report.json', makeReport(fixedSha24, acc24, 'render regression tests pass'));
      shells.get('worker-spd-024')!.activity = 'completed';

      const afterVerify24 = await runTick();
      assert.equal(phaseOf(afterVerify24['SPD-024']!), 'verifying');
      assert.equal(afterVerify24['SPD-024']!.pullRequest?.conflictRepair?.status, 'reviewing');
      assert.equal(launches.length, 2);
      assert.equal(launches[1]?.baseRef, fixedSha24);

      const rev24Id2 = afterVerify24['SPD-024']!.reviewThreadId!;
      await git(root, 'worktree', 'add', '--detach', rev24PassDir, fixedSha24);
      await putGitReport(rev24PassDir, 't3-review.json', { commit: fixedSha24, passed: true, findings: [] });
      shells.set(rev24Id2, {
        projectId: 'proj-spindle',
        provider: 'claude',
        activity: 'completed',
        worktreePath: rev24PassDir,
        parentId: 'worker-spd-024',
        roadmapTask: { id: 'SPD-024', role: 'reviewer' },
      });

      const afterPass24 = await runTick();
      assert.equal(phaseOf(afterPass24['SPD-024']!), 'ready to merge');
      assert.equal(afterPass24['SPD-024']!.reviewedCommit, fixedSha24);
      assert.equal(afterPass24['SPD-024']!.pullRequest?.conflictRepair?.status, 'ready_to_update');
      assert.match(afterPass24['SPD-024']!.note || '', /ready to Update PR #11/i);

      // Verify PullRequestsService surfaces Update PR (canUpdatePr: true) for BOTH PR #11 and PR #8 for explicit owner confirmation
      const project: Project = {
        id: 'proj-spindle',
        name: 'spindle',
        displayName: 'Spindle',
        path: root,
        gitWorkflowMode: 'collaborative-pr',
        collapsed: false,
        addedAt: 1,
      };
      const mkSession = (id: string, taskId: string, cwd: string, branch: string): Session => ({
        id,
        projectId: project.id,
        title: taskId,
        provider: 'claude',
        model: 'claude-sonnet-5-6',
        effort: 'high',
        permissionMode: 'auto',
        createdAt: 1,
        updatedAt: 2,
        status: 'idle',
        messages: [],
        totalCostUsd: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        cwd,
        worktree: { path: cwd, branch, baseRef: baseTip, repoRoot: root },
        roadmapTask: { id: taskId, role: 'worker' },
      });
      const prService = new PullRequestsService({
        getProjects: () => [project],
        getSessions: () => [
          mkSession('worker-spd-024', 'SPD-024', wt24, 'feat/spd-024-render'),
          mkSession('worker-spd-033', 'SPD-033', wt33, 'feat/spd-033-cache'),
        ],
        isSessionBusy: () => false,
        hasPendingConfirmation: () => false,
        sendMessage: async () => ({ ok: true }),
        runGh: async (_cwd, args) => {
          if (args[0] === 'pr' && args[1] === 'list') {
            return {
              stdout: JSON.stringify([
                {
                  number: 11,
                  url: 'https://github.com/team/spindle/pull/11',
                  title: 'SPD-024: Render fix',
                  state: 'OPEN',
                  isDraft: false,
                  headRefName: 'feat/spd-024-render',
                  baseRefName: 'master',
                  headRefOid: oldHead24,
                  mergeable: 'CONFLICTING',
                  mergeStateStatus: 'DIRTY',
                },
                {
                  number: 8,
                  url: 'https://github.com/team/spindle/pull/8',
                  title: 'SPD-033: Cache fix',
                  state: 'OPEN',
                  isDraft: false,
                  headRefName: 'feat/spd-033-cache',
                  baseRefName: 'master',
                  headRefOid: oldHead33,
                  mergeable: 'CONFLICTING',
                  mergeStateStatus: 'DIRTY',
                },
              ]),
              stderr: '',
            };
          }
          return { stdout: '{}', stderr: '' };
        },
      });
      const listed = await prService.listPullRequests({ force: true });
      const pr11 = listed.pullRequests.find((p) => p.number === 11)!;
      const pr8 = listed.pullRequests.find((p) => p.number === 8)!;
      assert.equal(pr11.canUpdatePr, true);
      assert.equal(pr11.taskLink?.hasFreshReviewedCommitForPr, true);
      assert.equal(pr11.canMerge, false, 'must never allow merge before owner confirms Update PR');
      assert.equal(pr8.canUpdatePr, true);
      assert.equal(pr8.taskLink?.hasFreshReviewedCommitForPr, true);
      assert.equal(pr8.canMerge, false);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});

describe('PR conflict-resolution auto-review-repair negative & safety guards', () => {
  it('refuses auto-repair when conflictRepairAuthorization is expired or missing', async () => {
    const expiredEnv = await setupBlockedConflictTask({
      conflictAuthOverrides: { expiresAt: new Date(Date.now() - 60_000).toISOString() },
    });
    const missingEnv = await setupBlockedConflictTask();
    try {
      // Remove conflictRepairs entry in missingEnv
      const missingLedger = (await readLedger(missingEnv.approvalsFile))!;
      delete missingLedger.conflictRepairs![missingEnv.authKey];
      await writeFile(missingEnv.approvalsFile, JSON.stringify(missingLedger, null, 2));

      let resumedCount = 0;
      for (const env of [expiredEnv, missingEnv]) {
        const ledger = await readLedger(env.approvalsFile);
        assert.equal(repairApprovalMatches(ledger, env.root, env.task), false);
        assert.equal(conflictRepairReviewApprovalMatches(ledger, env.root, env.task), false);
        await tick(
          undefined,
          [{ id: 'proj-spindle', workspaceRoot: env.root, collaborativePr: true }],
          async (id) => env.shells.get(id) ?? null,
          async () => {
            throw new Error('Unexpected launch');
          },
          env.approvalsFile,
          async () => IDLE_HOST,
          undefined,
          async () => null,
          undefined,
          { 'claude-sonnet': 90, 'claude-opus': 90 },
          async () => {
            resumedCount++;
          }
        );
        const after = JSON.parse(await readFile(env.roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;
        assert.equal(phaseOf(after), 'changes requested');
        assert.equal(after.pullRequest?.conflictRepair?.status, 'blocked');
      }
      assert.equal(resumedCount, 0);
    } finally {
      await expiredEnv.cleanup();
      await missingEnv.cleanup();
    }
  });

  it('refuses auto-repair on remote PR CHANGES_REQUESTED or closed PR', async () => {
    // Case 1: Normal PR with remote CHANGES_REQUESTED (no conflictRepair, even with unexpired startApproval)
    const envRemote = await setupBlockedConflictTask();
    // Case 2: Conflict repair present, but localReviewFailedCommit absent (remote changes request)
    const envRemoteWithCr = await setupBlockedConflictTask({
      taskOverrides: { localReviewFailedCommit: undefined },
    });
    // Case 3: Closed PR
    const envClosed = await setupBlockedConflictTask();
    try {
      // Strip conflictRepair & localReviewFailedCommit and give unexpired start ticket on envRemote
      const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
      const docRemote = JSON.parse(await readFile(envRemote.roadmapFile, 'utf8'));
      const tRemote = docRemote.milestones[0].tasks[0] as Job;
      delete tRemote.pullRequest!.conflictRepair;
      delete tRemote.localReviewFailedCommit;
      tRemote.pullRequest!.state = 'changes_requested';
      tRemote.startApproval!.expiresAt = tomorrow;
      await writeFile(envRemote.roadmapFile, JSON.stringify(docRemote, null, 2));
      const lRemote = (await readLedger(envRemote.approvalsFile))!;
      lRemote.tickets[envRemote.token]!.expiresAt = tomorrow;
      await writeFile(envRemote.approvalsFile, JSON.stringify(lRemote, null, 2));

      // Mark envClosed PR closed
      const docClosed = JSON.parse(await readFile(envClosed.roadmapFile, 'utf8'));
      docClosed.milestones[0].tasks[0].pullRequest.state = 'closed';
      await writeFile(envClosed.roadmapFile, JSON.stringify(docClosed, null, 2));

      let resumed = 0;
      for (const env of [envRemote, envRemoteWithCr, envClosed]) {
        await tick(
          undefined,
          [{ id: 'proj-spindle', workspaceRoot: env.root, collaborativePr: true }],
          async (id) => env.shells.get(id) ?? null,
          async () => {
            throw new Error('Unexpected launch');
          },
          env.approvalsFile,
          async () => IDLE_HOST,
          undefined,
          async () => ({
            state: env === envClosed ? 'closed' : 'open',
            baseBranch: 'master',
            headBranch: env.headBranch,
            number: 11,
            headOid: env.oldPrHead,
            reviewDecision: 'CHANGES_REQUESTED',
          }),
          undefined,
          { 'claude-sonnet': 90, 'claude-opus': 90 },
          async () => {
            resumed++;
          }
        );
      }
      assert.equal(resumed, 0);
    } finally {
      await envRemote.cleanup();
      await envRemoteWithCr.cleanup();
      await envClosed.cleanup();
    }
  });

  it('refuses auto-repair when PR number, PR head OID, worker, scope/acceptance, HEAD, branch, or worktree mismatches', async () => {
    const env = await setupBlockedConflictTask({ includeAuthScope: true });
    try {
      const baseLedger = (await readLedger(env.approvalsFile))!;
      const baseTask = env.task;

      // Pure predicate checks for exact authorization fields
      assert.equal(repairApprovalMatches(baseLedger, env.root, baseTask), true);

      // Wrong root
      assert.equal(repairApprovalMatches(baseLedger, path.join(env.temp, 'other-root'), baseTask), false);
      // Wrong worker
      assert.equal(repairApprovalMatches(baseLedger, env.root, { ...baseTask, linkedThreadId: 'other-worker' }), false);
      // Wrong PR number
      assert.equal(
        repairApprovalMatches(baseLedger, env.root, {
          ...baseTask,
          pullRequest: {
            ...baseTask.pullRequest!,
            number: 99,
            conflictRepair: { ...baseTask.pullRequest!.conflictRepair!, prNumber: 99 },
          },
        }),
        false
      );
      // Remote PR headOid changed away from authorized conflictHeadOid
      assert.equal(
        repairApprovalMatches(baseLedger, env.root, {
          ...baseTask,
          pullRequest: { ...baseTask.pullRequest!, headOid: 'f'.repeat(40) },
        }),
        false
      );
      // Mutated scope / acceptance with auth.scope present
      assert.equal(
        repairApprovalMatches(baseLedger, env.root, {
          ...baseTask,
          acceptance: [...baseTask.acceptance, 'Unapproved extra scope'],
        }),
        false
      );

      // Mutated scope / acceptance on legacy auth (without auth.scope) caught by original expired ticket
      const legacyLedger: Ledger = JSON.parse(JSON.stringify(baseLedger));
      delete legacyLedger.conflictRepairs![env.authKey]!.scope;
      assert.equal(repairApprovalMatches(legacyLedger, env.root, baseTask), true);
      assert.equal(
        repairApprovalMatches(legacyLedger, env.root, {
          ...baseTask,
          prompt: 'Injected unapproved instructions',
        }),
        false
      );

      // Even without auth.scope or any original start ticket, mutated acceptance criteria are blocked by evidenceIssue in runner
      const noTicketLedger: Ledger = JSON.parse(JSON.stringify(legacyLedger));
      noTicketLedger.tickets = {};
      await writeFile(env.approvalsFile, JSON.stringify(noTicketLedger, null, 2));
      const mutatedDoc = JSON.parse(await readFile(env.roadmapFile, 'utf8'));
      mutatedDoc.milestones[0].tasks[0].acceptance = [...baseTask.acceptance, 'Unapproved extra criterion'];
      await writeFile(env.roadmapFile, JSON.stringify(mutatedDoc, null, 2));
      let resumedNoTicket = 0;
      await tick(
        undefined,
        [{ id: 'proj-spindle', workspaceRoot: env.root, collaborativePr: true }],
        async (id) => env.shells.get(id) ?? null,
        async () => {
          throw new Error('Unexpected launch');
        },
        env.approvalsFile,
        async () => IDLE_HOST,
        undefined,
        async () => null,
        undefined,
        { 'claude-sonnet': 90, 'claude-opus': 90 },
        async () => {
          resumedNoTicket++;
        }
      );
      assert.equal(resumedNoTicket, 0);
      // Restore original roadmap & ledger for remaining runner checks
      await writeFile(
        env.roadmapFile,
        JSON.stringify({ version: 1, updatedAt: '2026-12-23T21:00:00.000Z', milestones: [{ id: 'm1', title: 'M1', tasks: [baseTask] }] }, null, 2)
      );
      await writeFile(env.approvalsFile, JSON.stringify(baseLedger, null, 2));

      // Runner-level checks: shared worktree, mismatched HEAD, mismatched branch
      let resumed = 0;
      const runWithShells = async (shells: Map<string, WorkerShell>) => {
        await tick(
          undefined,
          [{ id: 'proj-spindle', workspaceRoot: env.root, collaborativePr: true }],
          async (id) => shells.get(id) ?? null,
          async () => {
            throw new Error('Unexpected launch');
          },
          env.approvalsFile,
          async () => IDLE_HOST,
          undefined,
          async () => null,
          undefined,
          { 'claude-sonnet': 90, 'claude-opus': 90 },
          async () => {
            resumed++;
          }
        );
      };

      // 1. Shared worktree (worker.worktreePath === review.worktreePath)
      const sharedShells = new Map(env.shells);
      sharedShells.set('review-spd-024-1', { ...env.shells.get('review-spd-024-1')!, worktreePath: env.workerDir });
      await runWithShells(sharedShells);
      assert.equal(resumed, 0);

      // 2. Worker worktree switched to a different branch (even at the same commit!)
      await git(env.workerDir, 'checkout', '-b', 'feat/wrong-branch');
      await runWithShells(env.shells);
      assert.equal(resumed, 0);

      // 3. Worker HEAD differs from reviewer HEAD
      await git(env.workerDir, 'checkout', env.headBranch);
      await writeFile(path.join(env.workerDir, 'extra.txt'), 'unreviewed\n');
      await git(env.workerDir, 'add', 'extra.txt');
      await git(env.workerDir, ...AUTHOR, 'commit', '-m', 'unreviewed commit');
      await runWithShells(env.shells);
      assert.equal(resumed, 0);
    } finally {
      await env.cleanup();
    }
  });

  it('prevents duplicate and uncertain dispatch retries via durable claim persistence', async () => {
    const env = await setupBlockedConflictTask({ includeAuthScope: true });
    try {
      let dispatchAttempts = 0;
      // Simulate uncertain/failing sendMessage AFTER claimReviewRepair succeeds
      await tick(
        undefined,
        [{ id: 'proj-spindle', workspaceRoot: env.root, collaborativePr: true }],
        async (id) => env.shells.get(id) ?? null,
        async () => {
          throw new Error('Unexpected launch');
        },
        env.approvalsFile,
        async () => IDLE_HOST,
        undefined,
        async () => null,
        undefined,
        { 'claude-sonnet': 90, 'claude-opus': 90 },
        async () => {
          dispatchAttempts++;
          throw new Error('IPC transport dropped after send');
        }
      );

      assert.equal(dispatchAttempts, 1);
      const afterFail = JSON.parse(await readFile(env.roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;
      assert.equal(phaseOf(afterFail), 'blocked');
      assert.equal(afterFail.pullRequest?.conflictRepair?.status, 'blocked');
      assert.match(afterFail.note || '', /IPC transport dropped/);

      // Durable claim MUST already be persisted in ledger
      const ledger = await readLedger(env.approvalsFile);
      assert.equal(ledger?.conflictRepairs?.[env.authKey]?.repairs?.length, 1);

      // Direct duplicate claim MUST reject (same commit / tree / reviewThreadId)
      await assert.rejects(
        claimReviewRepair(env.approvalsFile, env.root, env.task, env.failedCommit, env.failedTree),
        /already attempted/
      );

      // Even if ROADMAP.json is restored to 'changes requested' (e.g. crash before save), runner MUST NOT resend!
      await writeFile(
        env.roadmapFile,
        JSON.stringify({ version: 1, updatedAt: '2026-12-23T22:00:00.000Z', milestones: [{ id: 'm1', title: 'M1', tasks: [env.task] }] }, null, 2)
      );
      await tick(
        undefined,
        [{ id: 'proj-spindle', workspaceRoot: env.root, collaborativePr: true }],
        async (id) => env.shells.get(id) ?? null,
        async () => {
          throw new Error('Unexpected launch');
        },
        env.approvalsFile,
        async () => IDLE_HOST,
        undefined,
        async () => null,
        undefined,
        { 'claude-sonnet': 90, 'claude-opus': 90 },
        async () => {
          dispatchAttempts++;
        }
      );
      assert.equal(dispatchAttempts, 1, 'uncertain dispatch must never be duplicated automatically');
      const afterDup = JSON.parse(await readFile(env.roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;
      assert.match(afterDup.queueReason || '', /already attempted/i);
    } finally {
      await env.cleanup();
    }
  });

  it('respects paused queue, quota budget, and admission/conflict controls before resuming conflict repair', async () => {
    const env = await setupBlockedConflictTask({ includeAuthScope: true, paused: true });
    try {
      let resumed = 0;
      const step = async (
        liveQuota: Record<string, number> = { 'claude-sonnet': 90, 'claude-opus': 90 },
        hostSample = IDLE_HOST
      ) => {
        await tick(
          undefined,
          [{ id: 'proj-spindle', workspaceRoot: env.root, collaborativePr: true }],
          async (id) => env.shells.get(id) ?? null,
          async () => {
            throw new Error('Unexpected launch');
          },
          env.approvalsFile,
          async () => hostSample,
          undefined,
          async () => null,
          undefined,
          liveQuota,
          async (input) => {
            resumed++;
            env.shells.get(input.workerId)!.activity = 'active';
          }
        );
        return JSON.parse(await readFile(env.roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;
      };

      // 1. Paused queue blocks auto-repair
      const pausedTask = await step();
      assert.equal(resumed, 0);
      assert.equal(phaseOf(pausedTask), 'changes requested');
      assert.equal(pausedTask.queueReason, 'Queue paused');

      // 2. Unpause queue, but host admission CPU exceeds limit -> blocked by admission
      const ledger = (await readLedger(env.approvalsFile))!;
      ledger.config.paused = false;
      await writeFile(env.approvalsFile, JSON.stringify(ledger, null, 2));

      const highLoadHost = {
        ...IDLE_HOST,
        cpu: 99,
        load: { ...IDLE_HOST.load, cpuPct: 99 },
      };
      const admissionBlocked = await step({ 'claude-sonnet': 90, 'claude-opus': 90 }, highLoadHost);
      assert.equal(resumed, 0);
      assert.equal(phaseOf(admissionBlocked), 'changes requested');
      assert.ok(admissionBlocked.queueReason && admissionBlocked.queueReason !== 'Queue paused');

      // 3. Host load normal, but insufficient live provider quota -> blocked by quota
      const quotaBlocked = await step({ 'claude-sonnet': 1, 'claude-opus': 90 });
      assert.equal(resumed, 0);
      assert.equal(phaseOf(quotaBlocked), 'changes requested');
      assert.match(quotaBlocked.queueReason || '', /provider usage allowance/i);

      // 4. Quota & admission normal -> resumes cleanly!
      const resumedTask = await step({ 'claude-sonnet': 90, 'claude-opus': 90 });
      assert.equal(resumed, 1);
      assert.equal(phaseOf(resumedTask), 'running');
      assert.equal(resumedTask.pullRequest?.conflictRepair?.status, 'in_progress');
    } finally {
      await env.cleanup();
    }
  });

  it('persists scope on newly registered conflict repairs and preserves active conflict-repair project allowlist across registerStarts', async () => {
    const env = await setupBlockedConflictTask({ includeAuthScope: false });
    try {
      await registerConflictRepairApproval(env.approvalsFile, env.root, {
        taskId: env.task.id,
        workerId: env.task.linkedThreadId!,
        prNumber: 11,
        prUrl: 'https://github.com/team/spindle/pull/11',
        headBranch: env.headBranch,
        baseBranch: 'master',
        conflictHeadOid: env.oldPrHead,
        targetBranch: 'master',
        task: env.task,
      });
      const ledger1 = await readLedger(env.approvalsFile);
      assert.equal(ledger1?.conflictRepairs?.[env.authKey]?.scope, scopeDigest(env.task));

      // Now register starts with an empty ids list (e.g. user paused/unselected queued starts)
      await registerStarts(env.approvalsFile, env.root, await readFile(env.roadmapFile, 'utf8'), {
        ids: [],
        limits: DEFAULT_LOAD_LIMITS,
        windows: [],
        quota: { 'claude-sonnet': 90, 'claude-opus': 90 },
      });
      const ledger2 = await readLedger(env.approvalsFile);
      assert.ok(
        ledger2?.config.projects[env.root]?.allowedTasks.includes(env.task.id),
        'active conflict repair task must remain registered in project allowedTasks'
      );
      assert.equal(fs.existsSync(env.approvalsFile), true);
    } finally {
      await env.cleanup();
    }
  });
});
