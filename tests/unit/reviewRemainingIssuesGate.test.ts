// @timeout 180
// Focused tests for separating pre-review evidence admissibility from final approval:
// - Exact SPD-033 (PR #8) blocked state recovery without manual ROADMAP/ledger edits
// - Structured commit-bound reviewer dispositions for worker-reported remainingIssues
// - Genuine blocking issue path (e.g. actual migration-number collision against target -> changes requested -> auto-repair)
// - Negative cases: NO_VERIFIER strict evidence, "low" wording never auto-waived, missing/partial/invalid/ambiguous
//   dispositions, commit mismatch, remote PR changes/closed/head moved, unrelated blocked reasons, expired/missing
//   approval, wrong branch, dedup claim guard, and no silent bypass/push/merge.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { git } from '../../electron/roadmap/host';
import { type Ledger } from '../../electron/roadmap/approvals';
import { tick, type LaunchInput, type WorkerShell } from '../../electron/roadmap/runner';
import { PullRequestsService } from '../../electron/pullRequests';
import {
  NO_VERIFIER,
  evidenceIssue,
  phaseOf,
  preReviewEvidenceIssue,
  startScope,
  validateRemainingIssueDispositions,
  type Job,
  type Report,
} from '../../shared/roadmap';
import { DEFAULT_LOAD_LIMITS } from '../../shared/roadmapLoad';
import type { Project, Session } from '../../shared/types';

const AUTHOR = ['-c', 'user.name=Test', '-c', 'user.email=test@example.org'];
const AVATAR_NOTE =
  'Low, already on master, not changed here: storage policies for avatar bucket allow authenticated read';
const MIGRATION_NOTE =
  'Low, cross-branch note: duplicate migration number 0042 may exist if another branch merged to master';

const IDLE_HOST = {
  cpu: 6,
  ram: 18,
  gpu: 0,
  diskGB: 100,
  vramMB: 4000,
  processes: [],
  at: '2026-12-24T00:35:00.000Z',
  load: {
    cpuPct: 6,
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

function makeReport(
  commit: string,
  acceptance: readonly string[],
  remainingIssues: string[] = [],
  evidence = '163 units, 30 browser, 11 mocked checks passed'
): Report {
  return {
    commit,
    criteria: acceptance.map((criterion) => ({ criterion, evidence, passed: true })),
    remainingIssues,
  };
}

interface Spd033BlockedFixture {
  temp: string;
  root: string;
  roadmapFile: string;
  approvalsFile: string;
  workerDir: string;
  baseTip: string;
  masterTip: string;
  oldPrHead: string;
  priorFailedCommit: string;
  priorFailedTree: string;
  fixedHead: string;
  headBranch: string;
  acceptance: string[];
  task: Job;
  shells: Map<string, WorkerShell>;
  authKey: string;
  cleanup: () => Promise<void>;
}

async function setupSpd033BlockedFixture(opts: {
  note?: string;
  conflictReason?: string;
  remainingIssues?: string[];
  verifier?: string;
  expiredAuth?: boolean;
  missingAuth?: boolean;
  prState?: 'open' | 'closed' | 'changes_requested';
  remoteHeadMoved?: boolean;
  includePriorClaimOnFixedHead?: boolean;
} = {}): Promise<Spd033BlockedFixture> {
  const temp = await mkdtemp(path.join(tmpdir(), 'chud-spd033-rem-'));
  const root = path.join(temp, 'spindle');
  const workerDir = path.join(temp, 'wt-spd-033');
  const roadmapFile = path.join(root, 'ROADMAP.json');
  const approvalsFile = path.join(temp, 'roadmap-approvals.json');
  const headBranch = 'feat/spd-033-storage';

  await git(temp, 'init', '-b', 'master', root);
  await git(root, 'remote', 'add', 'origin', 'https://github.com/team/spindle.git');
  await writeFile(path.join(root, 'storage.ts'), 'export const v = 0;\n');
  await git(root, 'add', 'storage.ts');
  await git(root, ...AUTHOR, 'commit', '-m', 'seed');
  const baseTip = await git(root, 'rev-parse', 'HEAD');

  // Initial PR head commit (conflicting)
  await git(root, 'worktree', 'add', '-b', headBranch, workerDir, baseTip);
  await writeFile(path.join(workerDir, 'storage.ts'), 'export const v = 1;\nexport const feat = true;\n');
  await git(workerDir, 'add', 'storage.ts');
  await git(workerDir, ...AUTHOR, 'commit', '-m', 'SPD-033: initial storage work');
  const oldPrHead = await git(workerDir, 'rev-parse', 'HEAD');

  // Master moves ahead
  await writeFile(path.join(root, 'storage.ts'), 'export const v = 2;\nexport const masterFix = true;\n');
  await git(root, 'add', 'storage.ts');
  await git(root, ...AUTHOR, 'commit', '-m', 'master update');
  const masterTip = await git(root, 'rev-parse', 'HEAD');

  // First post-conflict merge commit (simulating 642395d which failed review and was auto-repaired)
  await git(workerDir, 'merge', '--no-commit', '--no-ff', masterTip).catch(() => {});
  await writeFile(
    path.join(workerDir, 'storage.ts'),
    'export const v = 2;\nexport const masterFix = true;\nexport const feat = true;\n'
  );
  await git(workerDir, 'add', 'storage.ts');
  await git(workerDir, ...AUTHOR, 'commit', '-m', 'SPD-033: merge master');
  const priorFailedCommit = await git(workerDir, 'rev-parse', 'HEAD');
  const priorFailedTree = await git(workerDir, 'rev-parse', 'HEAD^{tree}');

  // Second commit after auto-repair fixed the real high issue (simulating e5c4b482...)
  await writeFile(
    path.join(workerDir, 'storage.ts'),
    'export const v = 2;\nexport const masterFix = true;\nexport const feat = true;\nexport const highIssueFixed = true;\n'
  );
  await git(workerDir, 'add', 'storage.ts');
  await git(workerDir, ...AUTHOR, 'commit', '-m', 'SPD-033: fix high storage issue');
  const fixedHead = await git(workerDir, 'rev-parse', 'HEAD');
  const fixedTree = await git(workerDir, 'rev-parse', 'HEAD^{tree}');

  const acceptance = ['Storage policy changes are scoped safely', 'All unit and browser checks pass'];
  const remainingIssues = opts.remainingIssues ?? [AVATAR_NOTE, MIGRATION_NOTE];
  await putGitReport(workerDir, 't3-report.json', makeReport(fixedHead, acceptance, remainingIssues));

  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  const token = randomUUID();
  const blockedNote =
    opts.note ?? `Error: Outstanding issues: ${AVATAR_NOTE}; ${MIGRATION_NOTE}`.slice(0, 220);

  const task: Job = {
    id: 'SPD-033',
    title: 'SPD-033 storage security & migrations',
    summary: 'Fix storage policies and merge cleanly with master',
    acceptance,
    ownedPaths: ['storage.ts'],
    resourceProfile: 'light',
    model: 'claude-sonnet',
    verifier: opts.verifier ?? 'claude-opus',
    effort: 'high',
    estimatedQuotaPercent: 4,
    status: 'in-progress',
    phase: 'blocked',
    note: blockedNote,
    linkedThreadId: 'worker-spd-033',
    previousReviewThreadId: 'review-spd-033-1',
    reviewBase: baseTip,
    startApproval: { token, expiresAt: yesterday },
    pullRequest: {
      url: 'https://github.com/team/spindle/pull/8',
      number: 8,
      title: 'SPD-033: storage security',
      commit: oldPrHead,
      headOid: opts.remoteHeadMoved ? 'f'.repeat(40) : oldPrHead,
      headBranch,
      baseBranch: 'master',
      state: opts.prState ?? 'open',
      mergeability: 'conflicting',
      conflictRepair: {
        status: 'blocked',
        startedAt: '2026-12-23T20:00:00.000Z',
        updatedAt: '2026-12-24T00:30:00.000Z',
        workerId: 'worker-spd-033',
        prNumber: 8,
        prUrl: 'https://github.com/team/spindle/pull/8',
        headBranch,
        baseBranch: 'master',
        conflictHeadOid: oldPrHead,
        previousCommit: oldPrHead,
        resolvedCommit: priorFailedCommit,
        reason: opts.conflictReason ?? blockedNote,
      },
    },
  };

  await writeFile(
    roadmapFile,
    JSON.stringify({ version: 1, updatedAt: '2026-12-24T00:30:00.000Z', milestones: [{ id: 'm1', title: 'M1', tasks: [task] }] }, null, 2)
  );

  const authKey = `${root}::SPD-033`;
  const repairs = [
    { reviewThreadId: 'review-spd-033-1', commit: priorFailedCommit, tree: priorFailedTree },
    ...(opts.includePriorClaimOnFixedHead
      ? [{ reviewThreadId: 'review-spd-033-dup', commit: fixedHead, tree: fixedTree }]
      : []),
  ];
  const ledger: Ledger = {
    tickets: {
      [token]: {
        root,
        id: 'SPD-033',
        scope: scopeDigest(task),
        expiresAt: yesterday,
        worker: 'worker-spd-033',
      },
    },
    conflictRepairs: opts.missingAuth
      ? {}
      : {
          [authKey]: {
            root,
            taskId: 'SPD-033',
            workerId: 'worker-spd-033',
            prNumber: 8,
            prUrl: 'https://github.com/team/spindle/pull/8',
            headBranch,
            baseBranch: 'master',
            conflictHeadOid: oldPrHead,
            expiresAt: opts.expiredAuth ? yesterday : tomorrow,
            scope: scopeDigest(task),
            repairs,
          },
        },
    config: {
      projects: {
        [root]: { priority: 1, mode: 'manual', target: 'master', allowedTasks: ['SPD-033'] },
      },
      limits: DEFAULT_LOAD_LIMITS,
      windows: [],
      quota: { 'claude-sonnet': 90, 'claude-opus': 90 },
      expiresAt: tomorrow,
    },
  };
  await writeFile(approvalsFile, JSON.stringify(ledger, null, 2));

  const shells = new Map<string, WorkerShell>([
    [
      'worker-spd-033',
      {
        projectId: 'proj-spindle',
        provider: 'claude',
        activity: 'completed',
        worktreePath: workerDir,
        branch: headBranch,
        roadmapTask: { id: 'SPD-033', role: 'worker' },
      },
    ],
  ]);

  return {
    temp,
    root,
    roadmapFile,
    approvalsFile,
    workerDir,
    baseTip,
    masterTip,
    oldPrHead,
    priorFailedCommit,
    priorFailedTree,
    fixedHead,
    headBranch,
    acceptance,
    task,
    shells,
    authKey,
    cleanup: () => rm(temp, { recursive: true, force: true }),
  };
}

describe('pre-review admissibility vs final approval evidence gate', () => {
  const head = 'e'.repeat(40);
  const otherHead = 'd'.repeat(40);
  const baseTask: Job = {
    id: 'SPD-033',
    title: 'Test task',
    summary: 'Summary',
    acceptance: ['Criterion 1'],
    ownedPaths: ['src/a.ts'],
    resourceProfile: 'light',
    model: 'claude-sonnet',
    verifier: 'claude-opus',
    effort: 'high',
    estimatedQuotaPercent: 4,
    status: 'in-progress',
    phase: 'verifying',
    reviewThreadId: 'rev-1',
    reviewedCommit: head,
    report: makeReport(head, ['Criterion 1'], [AVATAR_NOTE, MIGRATION_NOTE]),
  };

  it('keeps strict evidence unchanged when verifier === NO_VERIFIER (never allows remainingIssues)', () => {
    const noVerifierTask: Job = { ...baseTask, verifier: NO_VERIFIER };
    assert.match(preReviewEvidenceIssue(noVerifierTask, head) || '', /Outstanding issues/i);
    assert.match(evidenceIssue(noVerifierTask, head) || '', /Outstanding issues/i);
  });

  it('admits structurally valid reports with remainingIssues before verifier, but NEVER auto-waives "low" wording at final approval', () => {
    assert.equal(preReviewEvidenceIssue(baseTask, head), null);
    // Final approval without structured reviewer dispositions MUST fail closed despite "Low, already on master" wording
    const finalErr = evidenceIssue(baseTask, head);
    assert.ok(finalErr);
    assert.match(finalErr, /verify|dispose|disposition/i);
  });

  it('validates commit-bound structured dispositions strictly and fails closed on every ambiguous/invalid case', () => {
    const validDispositions = [
      {
        issue: AVATAR_NOTE,
        disposition: 'non_blocking_preexisting' as const,
        rationale: 'Verified avatar bucket storage policy is identical on origin/master and untouched in PR diff.',
        verifiedAgainst: 'git diff origin/master...HEAD -- supabase/',
      },
      {
        issue: MIGRATION_NOTE,
        disposition: 'non_blocking_out_of_scope' as const,
        rationale: 'Verified current origin/master migrations list has no 0042 collision; no conflict on current target.',
        verifiedAgainst: 'git ls-tree origin/master supabase/migrations',
      },
    ];

    // Valid 1-to-1 verified dispositions pass
    assert.equal(
      evidenceIssue(
        {
          ...baseTask,
          remainingIssuesReview: {
            commit: head,
            reviewThreadId: 'rev-1',
            reviewedAt: '2026-12-24T00:35:00.000Z',
            dispositions: validDispositions,
          },
        },
        head
      ),
      null
    );

    // Commit mismatch fails closed
    assert.equal(
      validateRemainingIssueDispositions(
        [AVATAR_NOTE, MIGRATION_NOTE],
        { commit: otherHead, reviewThreadId: 'rev-1', dispositions: validDispositions },
        head,
        'rev-1'
      ).ok,
      false
    );

    // Reviewer thread mismatch fails closed
    assert.equal(
      validateRemainingIssueDispositions(
        [AVATAR_NOTE, MIGRATION_NOTE],
        { commit: head, reviewThreadId: 'rev-other', dispositions: validDispositions },
        head,
        'rev-1'
      ).ok,
      false
    );

    // Missing one of two notes fails closed
    assert.equal(
      validateRemainingIssueDispositions(
        [AVATAR_NOTE, MIGRATION_NOTE],
        { commit: head, reviewThreadId: 'rev-1', dispositions: [validDispositions[0]] },
        head,
        'rev-1'
      ).ok,
      false
    );

    // Invalid disposition label ("low" / "waived") fails closed
    assert.equal(
      validateRemainingIssueDispositions(
        [AVATAR_NOTE],
        {
          commit: head,
          reviewThreadId: 'rev-1',
          dispositions: [
            { issue: AVATAR_NOTE, disposition: 'low', rationale: 'Worker called it low severity', verifiedAgainst: 'report' },
          ],
        },
        head,
        'rev-1'
      ).ok,
      false
    );

    // Short / empty rationale or missing verifiedAgainst fails closed
    assert.equal(
      validateRemainingIssueDispositions(
        [AVATAR_NOTE],
        {
          commit: head,
          reviewThreadId: 'rev-1',
          dispositions: [
            { issue: AVATAR_NOTE, disposition: 'non_blocking_preexisting', rationale: 'ok', verifiedAgainst: 'master' },
          ],
        },
        head,
        'rev-1'
      ).ok,
      false
    );
    assert.equal(
      validateRemainingIssueDispositions(
        [AVATAR_NOTE],
        {
          commit: head,
          reviewThreadId: 'rev-1',
          dispositions: [
            {
              issue: AVATAR_NOTE,
              disposition: 'non_blocking_preexisting',
              rationale: 'Verified pre-existing on master',
              verifiedAgainst: '',
            },
          ],
        },
        head,
        'rev-1'
      ).ok,
      false
    );

    // Unknown extra issue not present in worker report fails closed
    assert.equal(
      validateRemainingIssueDispositions(
        [AVATAR_NOTE],
        {
          commit: head,
          reviewThreadId: 'rev-1',
          dispositions: [
            validDispositions[0],
            {
              issue: 'Fabricated issue not in report',
              disposition: 'non_blocking_out_of_scope',
              rationale: 'Not in worker report at all',
              verifiedAgainst: 'diff',
            },
          ],
        },
        head,
        'rev-1'
      ).ok,
      false
    );

    // Duplicate disposition for same note fails closed
    assert.equal(
      validateRemainingIssueDispositions(
        [AVATAR_NOTE],
        {
          commit: head,
          reviewThreadId: 'rev-1',
          dispositions: [validDispositions[0], validDispositions[0]],
        },
        head,
        'rev-1'
      ).ok,
      false
    );

    // Blocking disposition returns ok: false, hasBlocking: true
    const blockingRes = validateRemainingIssueDispositions(
      [AVATAR_NOTE, MIGRATION_NOTE],
      {
        commit: head,
        reviewThreadId: 'rev-1',
        dispositions: [
          validDispositions[0],
          {
            issue: MIGRATION_NOTE,
            disposition: 'blocking',
            rationale: 'Current master already contains 0042_existing.sql; renumber required.',
            verifiedAgainst: 'git ls-tree origin/master supabase/migrations',
          },
        ],
      },
      head,
      'rev-1'
    );
    assert.equal(blockingRes.ok, false);
    assert.equal(blockingRes.hasBlocking, true);
    assert.equal(blockingRes.blockingFindings?.length, 1);
  });
});

describe('SPD-033 blocked state recovery & end-to-end remainingIssues verification loop', () => {
  it('recovers SPD-033 blocked Outstanding issues state without manual edits, requires verified reviewer dispositions, preserves notes visibly, and surfaces Update PR without auto-push/merge', async () => {
    const env = await setupSpd033BlockedFixture();
    const reviewDir = path.join(env.temp, 'rev-spd-033-2');
    try {
      const launches: LaunchInput[] = [];
      const readTask = async (): Promise<Job> =>
        JSON.parse(await readFile(env.roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;

      const runTick = async () => {
        await tick(
          undefined,
          [{ id: 'proj-spindle', workspaceRoot: env.root, collaborativePr: true }],
          async (id) => env.shells.get(id) ?? null,
          async (input) => {
            launches.push(input);
          },
          env.approvalsFile,
          async () => IDLE_HOST,
          async () => {
            throw new Error('Must NEVER auto-push or auto-publish');
          },
          async () => ({
            state: 'open',
            baseBranch: 'master',
            headBranch: env.headBranch,
            number: 8,
            headOid: env.oldPrHead,
            mergeability: 'conflicting',
          }),
          undefined,
          { 'claude-sonnet': 90, 'claude-opus': 90 }
        );
        return readTask();
      };

      // Tick 1: automatically recovers SPD-033 blocked state and dispatches independent verifier on exact fixedHead
      const verifying = await runTick();
      assert.equal(phaseOf(verifying), 'verifying');
      assert.equal(verifying.pullRequest?.conflictRepair?.status, 'reviewing');
      assert.equal(verifying.pullRequest?.conflictRepair?.resolvedCommit, env.fixedHead);
      assert.deepEqual(verifying.report?.remainingIssues, [AVATAR_NOTE, MIGRATION_NOTE]);
      assert.equal(launches.length, 1);
      assert.equal(launches[0]?.role, 'reviewer');
      assert.equal(launches[0]?.baseRef, env.fixedHead);
      assert.match(launches[0]!.prompt, /remainingIssueDispositions/);
      assert.match(launches[0]!.prompt, /current target branch "master"/);
      assert.match(launches[0]!.prompt, /Never waive any note solely based on worker wording/i);

      // Tick 2: independent reviewer verifies BOTH notes against current master and passes
      const reviewId = verifying.reviewThreadId!;
      await git(env.root, 'worktree', 'add', '--detach', reviewDir, env.fixedHead);
      await putGitReport(reviewDir, 't3-review.json', {
        commit: env.fixedHead,
        passed: true,
        findings: [],
        remainingIssueDispositions: [
          {
            issue: AVATAR_NOTE,
            disposition: 'non_blocking_preexisting',
            rationale: 'Verified pre-existing avatar bucket policy is already on master and untouched by this PR.',
            verifiedAgainst: 'git diff origin/master...HEAD -- storage.ts',
          },
          {
            issue: MIGRATION_NOTE,
            disposition: 'non_blocking_out_of_scope',
            rationale: 'Verified current master has no 0042 migration collision; safe against current target branch.',
            verifiedAgainst: 'git ls-tree master',
          },
        ],
      });
      env.shells.set(reviewId, {
        projectId: 'proj-spindle',
        provider: 'claude',
        activity: 'completed',
        worktreePath: reviewDir,
        parentId: 'worker-spd-033',
        roadmapTask: { id: 'SPD-033', role: 'reviewer' },
      });

      const passed = await runTick();
      assert.equal(phaseOf(passed), 'ready to merge');
      assert.equal(passed.reviewedCommit, env.fixedHead);
      assert.equal(passed.pullRequest?.conflictRepair?.status, 'ready_to_update');
      assert.match(passed.note || '', /2 non-blocking notes verified/i);
      assert.match(passed.note || '', /ready to Update PR #8/i);
      // Visibility of worker notes AND commit-bound reviewer rationale preserved!
      assert.deepEqual(passed.report?.remainingIssues, [AVATAR_NOTE, MIGRATION_NOTE]);
      assert.equal(passed.remainingIssuesReview?.commit, env.fixedHead);
      assert.equal(passed.remainingIssuesReview?.reviewThreadId, reviewId);
      assert.equal(passed.remainingIssuesReview?.dispositions.length, 2);
      assert.equal(await git(env.root, 'rev-parse', 'HEAD'), env.masterTip, 'master must never be modified');

      // PullRequestsService surfaces Update PR (canUpdatePr: true), keeps canMerge: false, and exposes notes + dispositions
      const project: Project = {
        id: 'proj-spindle',
        name: 'spindle',
        displayName: 'Spindle',
        path: env.root,
        gitWorkflowMode: 'collaborative-pr',
        collapsed: false,
        addedAt: 1,
      };
      const workerSession: Session = {
        id: 'worker-spd-033',
        projectId: project.id,
        title: 'SPD-033',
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
        cwd: env.workerDir,
        worktree: { path: env.workerDir, branch: env.headBranch, baseRef: env.baseTip, repoRoot: env.root },
        roadmapTask: { id: 'SPD-033', role: 'worker' },
      };
      const listed = await new PullRequestsService({
        getProjects: () => [project],
        getSessions: () => [workerSession],
        isSessionBusy: () => false,
        hasPendingConfirmation: () => false,
        sendMessage: async () => ({ ok: true }),
        runGh: async () => ({
          stdout: JSON.stringify([
            {
              number: 8,
              url: 'https://github.com/team/spindle/pull/8',
              title: 'SPD-033: storage security',
              state: 'OPEN',
              isDraft: false,
              headRefName: env.headBranch,
              baseRefName: 'master',
              headRefOid: env.oldPrHead,
              mergeable: 'CONFLICTING',
              mergeStateStatus: 'DIRTY',
            },
          ]),
          stderr: '',
        }),
      }).listPullRequests({ force: true });

      const pr8 = listed.pullRequests[0]!;
      assert.equal(pr8.canUpdatePr, true);
      assert.equal(pr8.canMerge, false);
      assert.equal(pr8.taskLink?.hasFreshReviewedCommitForPr, true);
      assert.deepEqual(pr8.taskLink?.remainingIssues, [AVATAR_NOTE, MIGRATION_NOTE]);
      assert.equal(pr8.taskLink?.remainingIssuesReview?.dispositions.length, 2);
    } finally {
      await env.cleanup();
    }
  });

  it('routes a genuine blocking migration-number collision back to the original worker via auto-review-repair and blocks Update PR until fixed and re-verified', async () => {
    const env = await setupSpd033BlockedFixture();
    const reviewFailDir = path.join(env.temp, 'rev-fail');
    const reviewPassDir = path.join(env.temp, 'rev-pass');
    try {
      const launches: LaunchInput[] = [];
      const resumed: Array<{ workerId: string; prompt: string }> = [];
      const readTask = async (): Promise<Job> =>
        JSON.parse(await readFile(env.roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;

      const runTick = async () => {
        await tick(
          undefined,
          [{ id: 'proj-spindle', workspaceRoot: env.root, collaborativePr: true }],
          async (id) => env.shells.get(id) ?? null,
          async (input) => {
            launches.push(input);
          },
          env.approvalsFile,
          async () => IDLE_HOST,
          async () => {
            throw new Error('Must NEVER auto-push or auto-publish');
          },
          async () => null,
          undefined,
          { 'claude-sonnet': 90, 'claude-opus': 90 },
          async (input) => {
            resumed.push({ workerId: input.workerId, prompt: input.prompt });
            env.shells.get(input.workerId)!.activity = 'active';
          }
        );
        return readTask();
      };

      // 1. Recover SPD-033 and launch independent reviewer
      const verifying = await runTick();
      assert.equal(phaseOf(verifying), 'verifying');
      const revId1 = verifying.reviewThreadId!;
      await git(env.root, 'worktree', 'add', '--detach', reviewFailDir, env.fixedHead);
      // Reviewer finds actual migration collision on master -> passed: false, disposition: blocking (even with empty findings!)
      await putGitReport(reviewFailDir, 't3-review.json', {
        commit: env.fixedHead,
        passed: false,
        findings: [],
        remainingIssueDispositions: [
          {
            issue: AVATAR_NOTE,
            disposition: 'non_blocking_preexisting',
            rationale: 'Verified avatar bucket policy already exists on master and is untouched.',
            verifiedAgainst: 'git diff master...HEAD',
          },
          {
            issue: MIGRATION_NOTE,
            disposition: 'blocking',
            rationale: 'Current master already has 0042_existing.sql; renumber this migration to 0043.',
            verifiedAgainst: 'git ls-tree master supabase/migrations',
          },
        ],
      });
      env.shells.set(revId1, {
        projectId: 'proj-spindle',
        provider: 'claude',
        activity: 'completed',
        worktreePath: reviewFailDir,
        parentId: 'worker-spd-033',
        roadmapTask: { id: 'SPD-033', role: 'reviewer' },
      });

      // 2. Reviewer fails -> changes requested (localReviewFailedCommit = fixedHead)
      const failed = await runTick();
      assert.equal(phaseOf(failed), 'changes requested');
      assert.equal(failed.localReviewFailedCommit, env.fixedHead);
      assert.equal(failed.reviewedCommit, undefined);
      assert.equal(failed.pullRequest?.conflictRepair?.status, 'blocked');
      assert.match(failed.note || '', /renumber this migration to 0043/i);

      // 3. Auto-review-repair resumes the exact original worker with the blocking migration collision finding!
      const repairing = await runTick();
      assert.equal(phaseOf(repairing), 'running');
      assert.equal(repairing.pullRequest?.conflictRepair?.status, 'in_progress');
      assert.equal(resumed.length, 1);
      assert.equal(resumed[0]?.workerId, 'worker-spd-033');
      assert.match(resumed[0]!.prompt, /renumber this migration to 0043/i);

      // 4. Worker fixes the migration collision in a new commit & keeps only the pre-existing avatar note
      await writeFile(
        path.join(env.workerDir, 'storage.ts'),
        'export const v = 2;\nexport const masterFix = true;\nexport const feat = true;\nexport const highIssueFixed = true;\nexport const migration = 43;\n'
      );
      await git(env.workerDir, 'add', 'storage.ts');
      await git(env.workerDir, ...AUTHOR, 'commit', '-m', 'SPD-033: renumber migration to 0043');
      const finalHead = await git(env.workerDir, 'rev-parse', 'HEAD');
      await putGitReport(env.workerDir, 't3-report.json', makeReport(finalHead, env.acceptance, [AVATAR_NOTE]));
      env.shells.get('worker-spd-033')!.activity = 'completed';

      const verifying2 = await runTick();
      assert.equal(phaseOf(verifying2), 'verifying');
      assert.equal(launches.length, 2);
      assert.equal(launches[1]?.baseRef, finalHead);

      const revId2 = verifying2.reviewThreadId!;
      await git(env.root, 'worktree', 'add', '--detach', reviewPassDir, finalHead);
      await putGitReport(reviewPassDir, 't3-review.json', {
        commit: finalHead,
        passed: true,
        findings: [],
        remainingIssueDispositions: [
          {
            issue: AVATAR_NOTE,
            disposition: 'non_blocking_preexisting',
            rationale: 'Verified avatar bucket policy is pre-existing on master and untouched by this PR.',
            verifiedAgainst: 'git diff master...HEAD',
          },
        ],
      });
      env.shells.set(revId2, {
        projectId: 'proj-spindle',
        provider: 'claude',
        activity: 'completed',
        worktreePath: reviewPassDir,
        parentId: 'worker-spd-033',
        roadmapTask: { id: 'SPD-033', role: 'reviewer' },
      });

      const passed = await runTick();
      assert.equal(phaseOf(passed), 'ready to merge');
      assert.equal(passed.reviewedCommit, finalHead);
      assert.equal(passed.pullRequest?.conflictRepair?.status, 'ready_to_update');
      assert.match(passed.note || '', /1 non-blocking note verified/i);
    } finally {
      await env.cleanup();
    }
  });
});

describe('Fail-closed negative cases for reviewer approval, commit mismatch, and recovery guards', () => {
  it('fails closed when reviewer returns passed:true with missing, invalid, or contradictory blocking dispositions (no silent bypass)', async () => {
    const cases: Array<{ label: string; reviewJson: (head: string) => unknown }> = [
      {
        label: 'missing dispositions despite "Low" wording',
        reviewJson: (head) => ({ commit: head, passed: true, findings: [] }),
      },
      {
        label: 'invalid "low" disposition string',
        reviewJson: (head) => ({
          commit: head,
          passed: true,
          findings: [],
          remainingIssueDispositions: [
            { issue: AVATAR_NOTE, disposition: 'low', rationale: 'Seems low priority', verifiedAgainst: 'diff' },
            { issue: MIGRATION_NOTE, disposition: 'low', rationale: 'Seems low priority', verifiedAgainst: 'diff' },
          ],
        }),
      },
      {
        label: 'contradictory passed:true with blocking disposition',
        reviewJson: (head) => ({
          commit: head,
          passed: true,
          findings: [],
          remainingIssueDispositions: [
            {
              issue: AVATAR_NOTE,
              disposition: 'non_blocking_preexisting',
              rationale: 'Verified pre-existing on master and untouched in PR diff.',
              verifiedAgainst: 'git diff master...HEAD',
            },
            {
              issue: MIGRATION_NOTE,
              disposition: 'blocking',
              rationale: 'Collides with 0042 on master.',
              verifiedAgainst: 'git ls-tree master',
            },
          ],
        }),
      },
    ];

    for (const testCase of cases) {
      const env = await setupSpd033BlockedFixture();
      const reviewDir = path.join(env.temp, 'rev-ambiguous');
      try {
        const readTask = async (): Promise<Job> =>
          JSON.parse(await readFile(env.roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;
        const runTick = async () => {
          await tick(
            undefined,
            [{ id: 'proj-spindle', workspaceRoot: env.root, collaborativePr: true }],
            async (id) => env.shells.get(id) ?? null,
            async () => {},
            env.approvalsFile,
            async () => IDLE_HOST,
            async () => {
              throw new Error('Unexpected publish');
            },
            async () => null,
            undefined,
            { 'claude-sonnet': 90, 'claude-opus': 90 }
          );
          return readTask();
        };

        const verifying = await runTick();
        assert.equal(phaseOf(verifying), 'verifying', testCase.label);
        const revId = verifying.reviewThreadId!;
        await git(env.root, 'worktree', 'add', '--detach', reviewDir, env.fixedHead);
        await putGitReport(reviewDir, 't3-review.json', testCase.reviewJson(env.fixedHead));
        env.shells.set(revId, {
          projectId: 'proj-spindle',
          provider: 'claude',
          activity: 'completed',
          worktreePath: reviewDir,
          parentId: 'worker-spd-033',
          roadmapTask: { id: 'SPD-033', role: 'reviewer' },
        });

        const rejected = await runTick();
        assert.equal(phaseOf(rejected), 'blocked', testCase.label);
        assert.equal(rejected.reviewedCommit, undefined, testCase.label);
        assert.equal(rejected.remainingIssuesReview, undefined, testCase.label);
        assert.equal(rejected.pullRequest?.conflictRepair?.status, 'blocked', testCase.label);
        assert.match(rejected.note || '', /unverified outstanding issues/i, testCase.label);

        // Subsequent tick MUST stay blocked (never silently recover or approve)
        const afterNextTick = await runTick();
        assert.equal(phaseOf(afterNextTick), 'blocked', testCase.label);
        assert.equal(afterNextTick.reviewedCommit, undefined, testCase.label);
      } finally {
        await env.cleanup();
      }
    }
  });

  it('fails closed on exact commit mismatch between reviewer report, reviewer worktree, and worker HEAD', async () => {
    const env = await setupSpd033BlockedFixture();
    const reviewDir = path.join(env.temp, 'rev-mismatch');
    try {
      const readTask = async (): Promise<Job> =>
        JSON.parse(await readFile(env.roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;
      const runTick = async () => {
        await tick(
          undefined,
          [{ id: 'proj-spindle', workspaceRoot: env.root, collaborativePr: true }],
          async (id) => env.shells.get(id) ?? null,
          async () => {},
          env.approvalsFile,
          async () => IDLE_HOST,
          undefined,
          async () => null,
          undefined,
          { 'claude-sonnet': 90, 'claude-opus': 90 }
        );
        return readTask();
      };

      const verifying = await runTick();
      const revId = verifying.reviewThreadId!;
      await git(env.root, 'worktree', 'add', '--detach', reviewDir, env.fixedHead);
      // Reviewer writes stale commit SHA in t3-review.json!
      await putGitReport(reviewDir, 't3-review.json', {
        commit: env.priorFailedCommit,
        passed: true,
        findings: [],
        remainingIssueDispositions: [
          {
            issue: AVATAR_NOTE,
            disposition: 'non_blocking_preexisting',
            rationale: 'Verified pre-existing on master and untouched in PR diff.',
            verifiedAgainst: 'git diff master...HEAD',
          },
          {
            issue: MIGRATION_NOTE,
            disposition: 'non_blocking_out_of_scope',
            rationale: 'Verified current master has no 0042 migration collision.',
            verifiedAgainst: 'git ls-tree master',
          },
        ],
      });
      env.shells.set(revId, {
        projectId: 'proj-spindle',
        provider: 'claude',
        activity: 'completed',
        worktreePath: reviewDir,
        parentId: 'worker-spd-033',
        roadmapTask: { id: 'SPD-033', role: 'reviewer' },
      });

      const failed = await runTick();
      assert.equal(phaseOf(failed), 'changes requested');
      assert.equal(failed.reviewedCommit, undefined);
      assert.equal(failed.remainingIssuesReview, undefined);
      assert.equal(failed.pullRequest?.conflictRepair?.status, 'blocked');
    } finally {
      await env.cleanup();
    }
  });

  it('refuses SPD-033 blocked recovery when approval is expired/missing, PR is closed/moved, block reason is unrelated, verifier is NO_VERIFIER, branch mismatches, or commit already claimed', async () => {
    const configs: Array<{ label: string; opts: Parameters<typeof setupSpd033BlockedFixture>[0]; switchBranch?: boolean }> = [
      { label: 'expired approval', opts: { expiredAuth: true } },
      { label: 'missing approval', opts: { missingAuth: true } },
      { label: 'closed PR', opts: { prState: 'closed' } },
      { label: 'remote PR head moved', opts: { remoteHeadMoved: true } },
      { label: 'unrelated block reason (dispatch failed)', opts: { note: 'Conflict resolution dispatch failed: timeout', conflictReason: 'timeout' } },
      { label: 'NO_VERIFIER strict evidence', opts: { verifier: NO_VERIFIER } },
      { label: 'fixedHead already claimed in priorRepairs', opts: { includePriorClaimOnFixedHead: true } },
      { label: 'worker on wrong branch', opts: {}, switchBranch: true },
    ];

    for (const c of configs) {
      const env = await setupSpd033BlockedFixture(c.opts);
      try {
        if (c.switchBranch) {
          await git(env.workerDir, 'checkout', '-b', 'feat/wrong-branch');
        }
        const launches: LaunchInput[] = [];
        await tick(
          undefined,
          [{ id: 'proj-spindle', workspaceRoot: env.root, collaborativePr: true }],
          async (id) => env.shells.get(id) ?? null,
          async (input) => {
            launches.push(input);
          },
          env.approvalsFile,
          async () => IDLE_HOST,
          undefined,
          async () => null,
          undefined,
          { 'claude-sonnet': 90, 'claude-opus': 90 }
        );
        const after = JSON.parse(await readFile(env.roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;
        assert.equal(launches.length, 0, c.label);
        assert.equal(phaseOf(after), 'blocked', c.label);
        assert.equal(after.pullRequest?.conflictRepair?.status, 'blocked', c.label);
      } finally {
        await env.cleanup();
      }
    }
  });
});
