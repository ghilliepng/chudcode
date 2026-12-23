// @timeout 180
// Isolated tests for per-project collaborative PR mode, awaiting-remote-review lifecycle,
// PR state tracking (draft/open/changes_requested/approved/merged/closed), and re-review / updated head.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LocalStore } from '../../electron/store';
import { phaseOf, type Job } from '../../shared/roadmap';
import { git as runGit } from '../../electron/roadmap/host';
import { reconcileTaskPullRequest, tick, type WorkerShell } from '../../electron/roadmap/runner';
import type { PullRequestState } from '../../electron/roadmap/pullRequest';
import { collectInboxEntries } from '../../src/components/roadmap/RoadmapInboxView';
import type { EnvironmentProject } from '../../src/components/roadmap/roadmapHost';
import type { ProjectRoadmapDocument } from '../../src/components/roadmap/roadmapDashboard.logic';
import { tempDir } from '../helpers/tmp';

const AUTHOR = ['-c', 'user.name=Test', '-c', 'user.email=test@example.org'];
const host = { cpu: 5, ram: 15, gpu: 0, diskGB: 80, vramMB: 4000, processes: [], at: '' };

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'SP-01',
    title: 'Add collaborative feature',
    summary: 'Implement feature on branch for PR review',
    acceptance: ['Works end-to-end'],
    ownedPaths: ['src/feature.ts'],
    resourceProfile: 'light',
    model: 'claude-sonnet',
    verifier: 'none',
    effort: 'high',
    estimatedQuotaPercent: 4,
    status: 'in-progress',
    phase: 'ready to merge',
    ...overrides,
  };
}

describe('per-project collaborative PR mode in LocalStore', () => {
  it('defaults projects to solo and persists collaborative-pr mode per project', () => {
    const dir = tempDir('store-collab');
    const soloDir = path.join(dir, 'personal');
    const spindleDir = path.join(dir, 'spindle');
    fs.mkdirSync(soloDir, { recursive: true });
    fs.mkdirSync(spindleDir, { recursive: true });

    const store = new LocalStore(dir);
    const solo = store.addProject(soloDir);
    const spindle = store.addProject(spindleDir);

    assert.equal(solo.gitWorkflowMode, undefined);
    const updated = store.setProjectWorkflowMode(spindle.id, 'collaborative-pr');
    assert.equal(updated?.gitWorkflowMode, 'collaborative-pr');
    assert.equal(store.getProject(solo.id)?.gitWorkflowMode, undefined);

    store.saveNow();
    const reloaded = new LocalStore(dir);
    assert.equal(reloaded.getProject(spindle.id)?.gitWorkflowMode, 'collaborative-pr');
    assert.equal(reloaded.getProject(solo.id)?.gitWorkflowMode, undefined);

    const reverted = reloaded.setProjectWorkflowMode(spindle.id, 'solo');
    assert.equal(reverted?.gitWorkflowMode, undefined);
  });
});

describe('collaborative PR roadmap lifecycle & state tracking', () => {
  it('never auto-merges into master when project is in collaborative PR mode', async () => {
    const dir = tempDir('collab-nomerge');
    const root = path.join(dir, 'spindle');
    const worker = path.join(root, '.claude', 'worktrees', 'sp-01');
    await runGit(dir, 'init', '-b', 'master', root);
    await runGit(root, ...AUTHOR, 'commit', '--allow-empty', '-m', 'seed');
    const masterTip = await runGit(root, 'rev-parse', 'HEAD');

    await runGit(root, 'worktree', 'add', '-b', 'feat/sp-01', worker, masterTip);
    fs.writeFileSync(path.join(worker, 'feature.ts'), 'export const x = 1;\n');
    await runGit(worker, 'add', 'feature.ts');
    await runGit(worker, ...AUTHOR, 'commit', '-m', 'Implement SP-01');
    const head = await runGit(worker, 'rev-parse', 'HEAD');

    const reportPath = await runGit(worker, 'rev-parse', '--path-format=absolute', '--git-path', 't3-report.json');
    fs.writeFileSync(
      reportPath,
      JSON.stringify({
        commit: head,
        criteria: [{ criterion: 'Works end-to-end', passed: true, evidence: 'tested' }],
        remainingIssues: [],
      })
    );

    const task = makeJob({
      linkedThreadId: 'worker-1',
      reviewBase: masterTip,
      reviewedCommit: head,
      approvedCommit: head, // even if approvedCommit is set, collaborative PR must never merge into master
      report: {
        commit: head,
        criteria: [{ criterion: 'Works end-to-end', passed: true, evidence: 'tested' }],
        remainingIssues: [],
      },
    });
    const roadmapFile = path.join(root, 'ROADMAP.json');
    const policyFile = path.join(dir, 'policy.json');
    fs.writeFileSync(roadmapFile, JSON.stringify({ version: 1, milestones: [{ tasks: [task] }] }));
    fs.writeFileSync(
      policyFile,
      JSON.stringify({
        projects: {
          [root]: {
            target: 'master',
            priority: 1,
            mode: 'assisted',
            gate: [process.execPath, '-e', 'process.exit(0)'],
            allowedTasks: ['SP-01'],
          },
        },
        capacity: [10, 10, 10],
        windows: [],
        quota: {},
        expiresAt: '2099-01-01',
        minDiskGB: 0,
        maxCpu: 101,
        maxRam: 101,
      })
    );

    const shells: Record<string, WorkerShell> = {
      'worker-1': { projectId: 'p1', activity: 'completed', provider: 'claude', worktreePath: worker, branch: 'feat/sp-01' },
    };

    await tick(
      policyFile,
      [{ id: 'p1', workspaceRoot: root, collaborativePr: true }],
      async (id) => shells[id] ?? null,
      async () => {},
      path.join(dir, 'approvals.json'),
      async () => host
    );

    const after = JSON.parse(fs.readFileSync(roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;
    assert.equal(after.phase, 'ready to merge', 'must stay ready for owner-confirmed Create Pull Request');
    assert.equal(await runGit(root, 'rev-parse', 'HEAD'), masterTip, 'master must never be touched');
  });

  it('tracks draft -> open -> changes_requested -> updated head re-review -> approved -> merged accurately', () => {
    const sha1 = '1'.repeat(40);
    const sha2 = '2'.repeat(40);
    const task = makeJob({
      phase: 'awaiting remote review',
      pullRequest: {
        url: 'https://github.com/friend/spindle/pull/17',
        number: 17,
        title: 'SP-01: Add collaborative feature',
        commit: sha1,
        headOid: sha1,
        headBranch: 'feat/sp-01',
        baseBranch: 'master',
        state: 'draft',
      },
    });

    // 1. Draft PR stays in awaiting remote review (never done)
    reconcileTaskPullRequest(
      task,
      { state: 'open', isDraft: true, baseBranch: 'master', headBranch: 'feat/sp-01', number: 17, headOid: sha1 },
      { workerHead: sha1 }
    );
    assert.equal(phaseOf(task), 'awaiting remote review');
    assert.equal(task.status, 'in-progress');
    assert.equal(task.pullRequest?.state, 'draft');

    // 2. Ready for review (open) stays in awaiting remote review
    reconcileTaskPullRequest(
      task,
      { state: 'open', isDraft: false, reviewDecision: 'REVIEW_REQUIRED', baseBranch: 'master', headBranch: 'feat/sp-01', number: 17, headOid: sha1 },
      { workerHead: sha1 }
    );
    assert.equal(phaseOf(task), 'awaiting remote review');
    assert.equal(task.pullRequest?.state, 'open');

    // 3. Reviewer requests changes -> transitions to 'changes requested'
    reconcileTaskPullRequest(
      task,
      { state: 'open', isDraft: false, reviewDecision: 'CHANGES_REQUESTED', baseBranch: 'master', headBranch: 'feat/sp-01', number: 17, headOid: sha1 },
      { workerHead: sha1 }
    );
    assert.equal(phaseOf(task), 'changes requested');
    assert.equal(task.pullRequest?.state, 'changes_requested');

    // 4. Local worktree has a new fix commit (sha2) not yet pushed -> notes ready to push for re-review
    reconcileTaskPullRequest(
      task,
      { state: 'open', isDraft: false, reviewDecision: 'CHANGES_REQUESTED', baseBranch: 'master', headBranch: 'feat/sp-01', number: 17, headOid: sha1 },
      { workerHead: sha2 }
    );
    assert.equal(phaseOf(task), 'changes requested');
    assert.match(task.note || '', /ready to push/i);

    // 5. Fix pushed (remote headOid == sha2) and reviewer approves -> awaiting remote review (NOT done until merged!)
    reconcileTaskPullRequest(
      task,
      { state: 'open', isDraft: false, reviewDecision: 'APPROVED', baseBranch: 'master', headBranch: 'feat/sp-01', number: 17, headOid: sha2 },
      { workerHead: sha2 }
    );
    assert.equal(phaseOf(task), 'awaiting remote review');
    assert.equal(task.status, 'in-progress');
    assert.equal(task.pullRequest?.state, 'approved');
    assert.equal(task.pullRequest?.commit, sha2);
    assert.equal(task.pullRequest?.headOid, sha2);

    // 6. Friend merges PR into master -> task transitions to done!
    reconcileTaskPullRequest(
      task,
      { state: 'merged', isDraft: false, reviewDecision: 'APPROVED', baseBranch: 'master', headBranch: 'feat/sp-01', number: 17, headOid: sha2 },
      { workerHead: sha2 }
    );
    assert.equal(phaseOf(task), 'done');
    assert.equal(task.status, 'done');
    assert.equal(task.pullRequest?.state, 'merged');
    assert.equal(task.integratedCommit, sha2);
  });

  it('transitions closed-without-merge PRs to changes requested and reconciles standalone projects', async () => {
    const dir = tempDir('collab-closed');
    const root = path.join(dir, 'spindle');
    await runGit(dir, 'init', '-b', 'master', root);
    await runGit(root, ...AUTHOR, 'commit', '--allow-empty', '-m', 'seed');

    const sha = '3'.repeat(40);
    const task = makeJob({
      phase: 'awaiting remote review',
      pullRequest: {
        url: 'https://github.com/friend/spindle/pull/99',
        number: 99,
        commit: sha,
        headOid: sha,
        headBranch: 'feat/sp-01',
        baseBranch: 'master',
        state: 'open',
      },
    });
    const roadmapFile = path.join(root, 'ROADMAP.json');
    fs.writeFileSync(roadmapFile, JSON.stringify({ version: 1, milestones: [{ tasks: [task] }] }));

    let prSnap: PullRequestState = {
      state: 'closed',
      baseBranch: 'master',
      headBranch: 'feat/sp-01',
      number: 99,
      headOid: sha,
    };

    // Even with no approvals ledger, standalone reconciliation updates PR state
    await tick(
      undefined,
      [{ id: 'p1', workspaceRoot: root, collaborativePr: true }],
      async () => null,
      async () => {},
      path.join(dir, 'missing-approvals.json'),
      async () => host,
      undefined,
      async () => prSnap
    );

    const after = JSON.parse(fs.readFileSync(roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;
    assert.equal(after.phase, 'changes requested');
    assert.equal(after.pullRequest?.state, 'closed');
    assert.match(after.note || '', /closed without merging/i);
  });

  it('buckets awaiting remote review separately from ready to merge in Review Inbox', () => {
    const project: EnvironmentProject = {
      environmentId: 'local',
      id: 'spindle',
      title: 'Spindle',
      workspaceRoot: 'C:/spindle',
      gitWorkflowMode: 'collaborative-pr',
    };
    const doc = {
      version: 1,
      projectName: 'Spindle',
      vision: '',
      updatedAt: '2026-12-23T00:00:00Z',
      milestones: [
        {
          id: 'm1',
          title: 'M1',
          goal: '',
          tasks: [
            makeJob({ id: 'SP-01', phase: 'ready to merge' }),
            makeJob({
              id: 'SP-02',
              phase: 'awaiting remote review',
              pullRequest: {
                url: 'https://github.com/friend/spindle/pull/5',
                number: 5,
                commit: 'a'.repeat(40),
                baseBranch: 'master',
                state: 'open',
              },
            }),
          ],
        },
      ],
    } as unknown as ProjectRoadmapDocument;

    const entries = collectInboxEntries([project], { 'local:spindle': doc }, () => 'completed');
    assert.equal(entries.find((e) => e.task.id === 'SP-01')?.bucket, 'merge');
    assert.equal(entries.find((e) => e.task.id === 'SP-02')?.bucket, 'remote_review');
  });
});
