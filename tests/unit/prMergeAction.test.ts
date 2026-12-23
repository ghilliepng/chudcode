// @timeout 180
// Isolated unit tests for the explicit host-only Merge PR action (strictly mocked GitHub only):
// - Fail-closed readiness matrix: clean, conflicts, behind/blocked, pending/failing checks,
//   review required / changes requested, draft, unknown/checking, unauthorized role, archived repo,
//   already merged, closed, active local repair, and newer unpushed local commits
// - Resolution of UNKNOWN PR status via read-only refresh (failing closed when still UNKNOWN)
// - Live preview & host-only execution guards: confirmation required, stale head SHA, target change,
//   disallowed merge method, duplicate in-flight lock, exact gh pr merge flags (no --admin/--auto/--delete-branch),
//   roadmap task reconciliation to done/merged on success, and honest error handling on failure.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluatePrMergeEligibility,
  parseGhListedPr,
  parseGhRepoCapabilities,
  type RepoMergeCapabilities,
} from '../../shared/pullRequests';
import { phaseOf, type Job } from '../../shared/roadmap';
import type { Project, Session } from '../../shared/types';
import { PullRequestsService } from '../../electron/pullRequests';
import { RoadmapService } from '../../electron/roadmap/service';
import { git as runGit } from '../../electron/roadmap/host';
import { tempDir } from '../helpers/tmp';

const HEAD_SHA = 'a'.repeat(40);
const NEW_HEAD_SHA = 'b'.repeat(40);
const MERGE_COMMIT_SHA = 'c'.repeat(40);
const AUTHOR = ['-c', 'user.name=Test', '-c', 'user.email=test@example.org'];

function makeCleanCapabilities(overrides: Partial<RepoMergeCapabilities> = {}): RepoMergeCapabilities {
  return {
    viewerPermission: 'WRITE',
    viewerCanMerge: true,
    isArchived: false,
    allowedMergeMethods: ['squash', 'merge'],
    defaultMergeMethod: 'squash',
    ...overrides,
  };
}

function makeRawPr(overrides: Record<string, unknown> = {}) {
  return {
    number: 25,
    url: 'https://github.com/team/spindle/pull/25',
    title: 'SPD-025: Shader cache eviction',
    state: 'OPEN',
    isDraft: false,
    reviewDecision: 'APPROVED',
    headRefName: 'feat/spd-025-shader-cache',
    baseRefName: 'master',
    headRefOid: HEAD_SHA,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    updatedAt: '2026-12-23T22:00:00Z',
    ...overrides,
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-spindle',
    name: 'spindle',
    displayName: 'Spindle',
    path: 'C:/mock/spindle',
    gitWorkflowMode: 'collaborative-pr',
    collapsed: false,
    addedAt: 1,
    ...overrides,
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'worker-spd-025',
    projectId: 'proj-spindle',
    title: 'SPD-025: Shader cache eviction',
    provider: 'claude',
    model: 'claude-sonnet-5-6',
    effort: 'high',
    permissionMode: 'auto',
    createdAt: 100,
    updatedAt: 200,
    status: 'idle',
    messages: [],
    totalCostUsd: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    cwd: 'C:/mock/spindle/.claude/worktrees/spd-025',
    worktree: {
      path: 'C:/mock/spindle/.claude/worktrees/spd-025',
      branch: 'feat/spd-025-shader-cache',
      baseRef: 'master',
      repoRoot: 'C:/mock/spindle',
    },
    roadmapTask: { id: 'SPD-025', role: 'worker' },
    ...overrides,
  };
}

describe('strict fail-closed PR merge eligibility matrix', () => {
  it('allows merge ONLY when open, non-draft, MERGEABLE, CLEAN, reviews & checks satisfied, authorized, and locally clean', () => {
    const cleanPr = parseGhListedPr(makeRawPr())!;
    const ok = evaluatePrMergeEligibility({
      pr: cleanPr,
      repoCapabilities: makeCleanCapabilities(),
    });
    assert.equal(ok.canMerge, true);
    assert.deepEqual(ok.allowedMergeMethods, ['squash', 'merge']);
    assert.equal(ok.defaultMergeMethod, 'squash');

    // Clean PR on repo with no status checks configured and no required-review decision
    const cleanNoChecksPr = parseGhListedPr(
      makeRawPr({ reviewDecision: '', statusCheckRollup: [] })
    )!;
    assert.equal(
      evaluatePrMergeEligibility({ pr: cleanNoChecksPr, repoCapabilities: makeCleanCapabilities() }).canMerge,
      true
    );
  });

  it('fails closed on conflicts, pending/failing checks, review required/changes requested, draft, unknown, unauthorized, already merged, and local repair/unpushed commits', () => {
    const caps = makeCleanCapabilities();

    // Conflicts
    const conflicting = evaluatePrMergeEligibility({
      pr: parseGhListedPr(makeRawPr({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }))!,
      repoCapabilities: caps,
    });
    assert.equal(conflicting.canMerge, false);
    assert.equal(conflicting.blockKind, 'conflicting');

    // Mergeable without CLEAN (BEHIND, BLOCKED, UNSTABLE, HAS_HOOKS)
    for (const [mergeStateStatus, expectedKind] of [
      ['BEHIND', 'behind_base'],
      ['BLOCKED', 'branch_rules_blocked'],
      ['UNSTABLE', 'checks_not_satisfied'],
      ['HAS_HOOKS', 'branch_rules_blocked'],
      ['UNKNOWN', 'unknown_state'],
    ] as const) {
      const res = evaluatePrMergeEligibility({
        pr: parseGhListedPr(makeRawPr({ mergeable: 'MERGEABLE', mergeStateStatus }))!,
        repoCapabilities: caps,
      });
      assert.equal(res.canMerge, false, `must block when mergeStateStatus=${mergeStateStatus}`);
      assert.equal(res.blockKind, expectedKind);
    }

    // Pending checks
    const pendingChecks = evaluatePrMergeEligibility({
      pr: parseGhListedPr(
        makeRawPr({ statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: '' }] })
      )!,
      repoCapabilities: caps,
    });
    assert.equal(pendingChecks.canMerge, false);
    assert.equal(pendingChecks.blockKind, 'checks_not_satisfied');

    // Review required & changes requested
    const reviewReq = evaluatePrMergeEligibility({
      pr: parseGhListedPr(makeRawPr({ reviewDecision: 'REVIEW_REQUIRED' }))!,
      repoCapabilities: caps,
    });
    assert.equal(reviewReq.canMerge, false);
    assert.equal(reviewReq.blockKind, 'review_required');

    const changesReq = evaluatePrMergeEligibility({
      pr: parseGhListedPr(makeRawPr({ reviewDecision: 'CHANGES_REQUESTED' }))!,
      repoCapabilities: caps,
    });
    assert.equal(changesReq.canMerge, false);
    assert.equal(changesReq.blockKind, 'review_required');

    // Draft
    const draft = evaluatePrMergeEligibility({
      pr: parseGhListedPr(makeRawPr({ isDraft: true }))!,
      repoCapabilities: caps,
    });
    assert.equal(draft.canMerge, false);
    assert.equal(draft.blockKind, 'draft');

    // Unknown mergeability & missing repo capabilities
    const unknownMergeable = evaluatePrMergeEligibility({
      pr: parseGhListedPr(makeRawPr({ mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }))!,
      repoCapabilities: caps,
    });
    assert.equal(unknownMergeable.canMerge, false);
    assert.equal(unknownMergeable.blockKind, 'unknown_state');

    const missingCaps = evaluatePrMergeEligibility({
      pr: parseGhListedPr(makeRawPr())!,
      repoCapabilities: null,
    });
    assert.equal(missingCaps.canMerge, false);
    assert.equal(missingCaps.blockKind, 'unknown_state');

    // Unauthorized role (READ / TRIAGE) and archived repo
    const readOnlyCaps = parseGhRepoCapabilities({
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: false,
      viewerDefaultMergeMethod: 'SQUASH',
      viewerPermission: 'READ',
      isArchived: false,
    })!;
    const unauthorized = evaluatePrMergeEligibility({
      pr: parseGhListedPr(makeRawPr())!,
      repoCapabilities: readOnlyCaps,
    });
    assert.equal(unauthorized.canMerge, false);
    assert.equal(unauthorized.blockKind, 'unauthorized');

    const archivedCaps = parseGhRepoCapabilities({
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: false,
      viewerPermission: 'ADMIN',
      isArchived: true,
    })!;
    assert.equal(
      evaluatePrMergeEligibility({ pr: parseGhListedPr(makeRawPr())!, repoCapabilities: archivedCaps }).blockKind,
      'unauthorized'
    );

    // Already merged & closed
    assert.equal(
      evaluatePrMergeEligibility({ pr: parseGhListedPr(makeRawPr({ state: 'MERGED' }))!, repoCapabilities: caps }).blockKind,
      'already_merged'
    );
    assert.equal(
      evaluatePrMergeEligibility({ pr: parseGhListedPr(makeRawPr({ state: 'CLOSED' }))!, repoCapabilities: caps }).blockKind,
      'pr_closed'
    );

    // Active local repair blocks merge even if GitHub says CLEAN
    const localRepair = evaluatePrMergeEligibility({
      pr: parseGhListedPr(makeRawPr())!,
      repoCapabilities: caps,
      taskLink: {
        phase: 'running',
        hasFreshReviewedCommitForPr: false,
        conflictRepair: {
          status: 'in_progress',
          startedAt: '2026-12-23T22:00:00Z',
          updatedAt: '2026-12-23T22:00:00Z',
          workerId: 'worker-spd-025',
          prNumber: 25,
          prUrl: 'https://github.com/team/spindle/pull/25',
          headBranch: 'feat/spd-025-shader-cache',
          baseBranch: 'master',
          conflictHeadOid: HEAD_SHA,
        },
      },
    });
    assert.equal(localRepair.canMerge, false);
    assert.equal(localRepair.blockKind, 'local_repair_active');

    // Newer unpushed local commit blocks merge
    const unpushed = evaluatePrMergeEligibility({
      pr: parseGhListedPr(makeRawPr())!,
      repoCapabilities: caps,
      workerMatch: { hasWorker: true, workerActivity: 'completed', workerHeadSha: NEW_HEAD_SHA },
      canUpdatePr: true,
    });
    assert.equal(unpushed.canMerge, false);
    assert.equal(unpushed.blockKind, 'unpushed_local_commits');
  });
});

describe('host-only PR merge preview, execution, revalidation, and roadmap sync (mocked GitHub)', () => {
  it('resolves UNKNOWN PRs by read-only refresh, fails closed when still UNKNOWN, and surfaces Merge PR when verified CLEAN', async () => {
    const project = makeProject();
    let pr26Mergeable = 'MERGEABLE';
    let pr26StateStatus = 'CLEAN';

    const service = new PullRequestsService({
      getProjects: () => [project],
      getSessions: () => [],
      isSessionBusy: () => false,
      hasPendingConfirmation: () => false,
      sendMessage: async () => ({ ok: true }),
      pathExists: () => true,
      readFile: async () => null,
      runGit: async (_cwd, args) => {
        if (args[0] === 'rev-parse') return { stdout: '.git\n', stderr: '' };
        return { stdout: 'https://github.com/team/spindle.git\n', stderr: '' };
      },
      runGh: async (_cwd, args) => {
        if (args[0] === 'pr' && args[1] === 'list') {
          return {
            stdout: JSON.stringify([
              makeRawPr({ number: 26, url: 'https://github.com/team/spindle/pull/26', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }),
              makeRawPr({ number: 27, url: 'https://github.com/team/spindle/pull/27', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }),
            ]),
            stderr: '',
          };
        }
        if (args[0] === 'pr' && args[1] === 'view' && args[2] === '26') {
          return {
            stdout: JSON.stringify(
              makeRawPr({ number: 26, url: 'https://github.com/team/spindle/pull/26', mergeable: pr26Mergeable, mergeStateStatus: pr26StateStatus })
            ),
            stderr: '',
          };
        }
        if (args[0] === 'pr' && args[1] === 'view' && args[2] === '27') {
          return {
            stdout: JSON.stringify(
              makeRawPr({ number: 27, url: 'https://github.com/team/spindle/pull/27', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' })
            ),
            stderr: '',
          };
        }
        if (args[0] === 'repo' && args[1] === 'view') {
          return {
            stdout: JSON.stringify({
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: false,
              viewerDefaultMergeMethod: 'SQUASH',
              viewerPermission: 'MAINTAIN',
              isArchived: false,
            }),
            stderr: '',
          };
        }
        throw new Error('Unexpected gh call: ' + args.join(' '));
      },
    });

    const list = await service.listPullRequests({ force: true });
    const pr26 = list.pullRequests.find((p) => p.number === 26)!;
    const pr27 = list.pullRequests.find((p) => p.number === 27)!;
    assert.equal(pr26.canMerge, true);
    assert.equal(pr27.canMerge, false);
    assert.equal(pr27.mergeEligibility?.blockKind, 'unknown_state');
  });

  it('executes confirmed merge with exact --match-head-commit and no --admin/--auto/--delete-branch, and marks linked roadmap task merged/done', async () => {
    const dir = tempDir('pr-merge-happy');
    const root = path.join(dir, 'spindle');
    const workerDir = path.join(root, '.claude', 'worktrees', 'spd-025');
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });

    await runGit(dir, 'init', '-b', 'master', root);
    await runGit(root, 'remote', 'add', 'origin', 'https://github.com/team/spindle.git');
    fs.writeFileSync(path.join(root, 'cache.ts'), 'export const a = 1;\n');
    await runGit(root, 'add', 'cache.ts');
    await runGit(root, ...AUTHOR, 'commit', '-m', 'seed');
    const baseTip = await runGit(root, 'rev-parse', 'HEAD');

    await runGit(root, 'worktree', 'add', '-b', 'feat/spd-025-shader-cache', workerDir, baseTip);
    fs.writeFileSync(path.join(workerDir, 'cache.ts'), 'export const a = 2;\n');
    await runGit(workerDir, 'add', 'cache.ts');
    await runGit(workerDir, ...AUTHOR, 'commit', '-m', 'SPD-025');
    const exactSha = await runGit(workerDir, 'rev-parse', 'HEAD');

    const roadmapFile = path.join(root, 'ROADMAP.json');
    const task: Job = {
      id: 'SPD-025',
      title: 'Shader cache eviction',
      summary: 'Evict stale cache entries',
      acceptance: ['Works'],
      ownedPaths: ['cache.ts'],
      resourceProfile: 'light',
      model: 'claude-sonnet',
      verifier: 'claude-opus',
      effort: 'high',
      estimatedQuotaPercent: 4,
      status: 'in-progress',
      phase: 'awaiting remote review',
      linkedThreadId: 'worker-spd-025',
      reviewedCommit: exactSha,
      pullRequest: {
        url: 'https://github.com/team/spindle/pull/25',
        number: 25,
        title: 'SPD-025: Shader cache eviction',
        commit: exactSha,
        headOid: exactSha,
        headBranch: 'feat/spd-025-shader-cache',
        baseBranch: 'master',
        state: 'approved',
        mergeability: 'mergeable',
      },
    };
    fs.writeFileSync(
      roadmapFile,
      JSON.stringify({ version: 1, updatedAt: '2026-12-23T22:00:00Z', milestones: [{ id: 'm1', title: 'M1', tasks: [task] }] }, null, 2)
    );

    const project = makeProject({ path: root });
    const worker = makeSession({
      projectId: project.id,
      cwd: workerDir,
      worktree: { path: workerDir, branch: 'feat/spd-025-shader-cache', baseRef: baseTip, repoRoot: root },
    });
    const roadmapService = new RoadmapService({
      store: {
        getSnapshot: () => ({ projects: [project], sessions: [worker] }),
        getProject: (id) => (id === project.id ? project : undefined),
        getSessionSummary: (id) => (id === worker.id ? worker : undefined),
        getSession: (id) => (id === worker.id ? worker : undefined),
        createSession: () => {
          throw new Error('unused');
        },
        scheduleSave: () => {},
      },
      runner: {
        sendMessage: async () => ({ ok: true }),
        getPendingConfirmationForSession: () => null,
        isSessionBusy: () => false,
        getBackgroundTaskCount: () => 0,
      },
      worktrees: {
        createRoadmapWorktree: async () => {
          throw new Error('unused');
        },
      },
      emit: () => {},
      stateDir,
    });

    const ghMergeCalls: string[][] = [];
    let mergedOnRemote = false;

    const service = new PullRequestsService({
      getProjects: () => [project],
      getSessions: () => [worker],
      isSessionBusy: () => false,
      hasPendingConfirmation: () => false,
      sendMessage: async () => ({ ok: true }),
      roadmap: roadmapService,
      runGh: async (_cwd, args) => {
        if (args[0] === 'repo' && args[1] === 'view') {
          return {
            stdout: JSON.stringify({
              mergeCommitAllowed: false,
              squashMergeAllowed: true,
              rebaseMergeAllowed: true,
              viewerDefaultMergeMethod: 'SQUASH',
              viewerPermission: 'WRITE',
              isArchived: false,
            }),
            stderr: '',
          };
        }
        if (args[0] === 'pr' && args[1] === 'view') {
          if (mergedOnRemote) {
            return {
              stdout: JSON.stringify({
                ...makeRawPr({ state: 'MERGED', headRefOid: exactSha }),
                mergeCommit: { oid: MERGE_COMMIT_SHA },
              }),
              stderr: '',
            };
          }
          return { stdout: JSON.stringify(makeRawPr({ headRefOid: exactSha })), stderr: '' };
        }
        if (args[0] === 'pr' && args[1] === 'merge') {
          ghMergeCalls.push([...args]);
          mergedOnRemote = true;
          return { stdout: 'Merged pull request #25\n', stderr: '' };
        }
        throw new Error('Unexpected gh call: ' + args.join(' '));
      },
    });

    // 1. Live preview verifies repo settings, exact head SHA, and allowed methods
    const preview = await service.previewMergePullRequest({
      projectId: project.id,
      prNumber: 25,
      prUrl: 'https://github.com/team/spindle/pull/25',
      repoSlug: 'team/spindle',
      expectedHeadSha: exactSha,
      expectedHeadBranch: 'feat/spd-025-shader-cache',
      expectedBaseBranch: 'master',
      taskId: 'SPD-025',
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.canMerge, true);
    assert.equal(preview.headRefOid, exactSha);
    assert.equal(preview.baseRefName, 'master');
    assert.deepEqual(preview.allowedMergeMethods, ['squash', 'rebase']);
    assert.equal(preview.defaultMergeMethod, 'squash');
    assert.equal(ghMergeCalls.length, 0);

    // 2. Disallowed merge method (merge commit disabled in repo settings) is rejected
    const badMethod = await service.mergePullRequest({
      projectId: project.id,
      prNumber: 25,
      prUrl: 'https://github.com/team/spindle/pull/25',
      repoSlug: 'team/spindle',
      expectedHeadBranch: 'feat/spd-025-shader-cache',
      expectedHeadSha: exactSha,
      expectedBaseBranch: 'master',
      mergeMethod: 'merge',
      taskId: 'SPD-025',
      confirmed: true,
    });
    assert.equal(badMethod.ok, false);
    assert.equal(badMethod.errorKind, 'method_not_allowed');
    assert.equal(ghMergeCalls.length, 0);

    // 3. Confirmed squash merge executes cleanly with strict flags
    const res = await service.mergePullRequest({
      projectId: project.id,
      prNumber: 25,
      prUrl: 'https://github.com/team/spindle/pull/25',
      repoSlug: 'team/spindle',
      expectedHeadBranch: 'feat/spd-025-shader-cache',
      expectedHeadSha: exactSha,
      expectedBaseBranch: 'master',
      mergeMethod: 'squash',
      taskId: 'SPD-025',
      confirmed: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.merged, true);
    assert.equal(res.mergeCommitSha, MERGE_COMMIT_SHA);
    assert.equal(ghMergeCalls.length, 1);

    const mergeArgs = ghMergeCalls[0]!;
    assert.deepEqual(mergeArgs, [
      'pr',
      'merge',
      '25',
      '--repo',
      'team/spindle',
      '--squash',
      '--match-head-commit',
      exactSha,
    ]);
    assert.equal(mergeArgs.includes('--admin'), false);
    assert.equal(mergeArgs.includes('--auto'), false);
    assert.equal(mergeArgs.includes('--delete-branch'), false);
    assert.equal(mergeArgs.includes('-d'), false);

    // 4. Linked roadmap task is reconciled to done + merged
    const afterTask = JSON.parse(fs.readFileSync(roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;
    assert.equal(phaseOf(afterTask), 'done');
    assert.equal(afterTask.status, 'done');
    assert.equal(afterTask.pullRequest?.state, 'merged');
    assert.equal(afterTask.integratedCommit, MERGE_COMMIT_SHA);
    assert.equal(await runGit(root, 'rev-parse', 'HEAD'), baseTip, 'local master must never be modified');

    // 5. Attempting to merge again sees already_merged honestly
    const secondAttempt = await service.mergePullRequest({
      projectId: project.id,
      prNumber: 25,
      prUrl: 'https://github.com/team/spindle/pull/25',
      repoSlug: 'team/spindle',
      expectedHeadBranch: 'feat/spd-025-shader-cache',
      expectedHeadSha: exactSha,
      expectedBaseBranch: 'master',
      mergeMethod: 'squash',
      taskId: 'SPD-025',
      confirmed: true,
    });
    assert.equal(secondAttempt.ok, false);
    assert.equal(secondAttempt.errorKind, 'already_merged');
    assert.equal(ghMergeCalls.length, 1);
  });

  it('guards against unconfirmed call, stale head SHA, target change, unauthorized role, local repair, duplicate in-flight merge, and honest GitHub rejection', async () => {
    const project = makeProject();
    let livePrRaw = makeRawPr();
    let viewerPermission = 'WRITE';
    let ghMergeErr: Error | null = null;
    let releaseMerge: (() => void) | null = null;
    let ghMergeCalls = 0;

    const service = new PullRequestsService({
      getProjects: () => [project],
      getSessions: () => [],
      isSessionBusy: () => false,
      hasPendingConfirmation: () => false,
      sendMessage: async () => ({ ok: true }),
      pathExists: () => true,
      readFile: async () => null,
      runGit: async (_cwd, args) => {
        if (args[0] === 'rev-parse') return { stdout: '.git\n', stderr: '' };
        return { stdout: 'https://github.com/team/spindle.git\n', stderr: '' };
      },
      runGh: async (_cwd, args) => {
        if (args[0] === 'repo' && args[1] === 'view') {
          return {
            stdout: JSON.stringify({
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: false,
              viewerDefaultMergeMethod: 'SQUASH',
              viewerPermission,
              isArchived: false,
            }),
            stderr: '',
          };
        }
        if (args[0] === 'pr' && args[1] === 'view') {
          return { stdout: JSON.stringify(livePrRaw), stderr: '' };
        }
        if (args[0] === 'pr' && args[1] === 'merge') {
          ghMergeCalls++;
          if (releaseMerge !== null) {
            await new Promise<void>((resolve) => {
              const fn = releaseMerge!;
              releaseMerge = () => {
                fn();
                resolve();
              };
            });
          }
          if (ghMergeErr) throw ghMergeErr;
          return { stdout: 'Merged\n', stderr: '' };
        }
        throw new Error('Unexpected gh call');
      },
    });

    const baseReq = {
      projectId: project.id,
      prNumber: 25,
      prUrl: 'https://github.com/team/spindle/pull/25',
      repoSlug: 'team/spindle',
      expectedHeadBranch: 'feat/spd-025-shader-cache',
      expectedHeadSha: HEAD_SHA,
      expectedBaseBranch: 'master',
      mergeMethod: 'squash' as const,
      confirmed: true,
    };

    // Unconfirmed
    const unconf = await service.mergePullRequest({ ...baseReq, confirmed: false });
    assert.equal(unconf.ok, false);
    assert.equal(unconf.errorKind, 'confirmation_required');

    // Stale head SHA (GitHub head moved to NEW_HEAD_SHA)
    livePrRaw = makeRawPr({ headRefOid: NEW_HEAD_SHA });
    const stalePreview = await service.previewMergePullRequest({
      projectId: project.id,
      prNumber: 25,
      prUrl: baseReq.prUrl,
      expectedHeadSha: HEAD_SHA,
    });
    assert.equal(stalePreview.canMerge, false);
    assert.equal(stalePreview.blockKind, 'head_changed');
    const staleMerge = await service.mergePullRequest(baseReq);
    assert.equal(staleMerge.ok, false);
    assert.equal(staleMerge.errorKind, 'head_changed');

    // Target branch changed
    livePrRaw = makeRawPr({ baseRefName: 'release-v2' });
    const targetChanged = await service.mergePullRequest(baseReq);
    assert.equal(targetChanged.ok, false);
    assert.equal(targetChanged.errorKind, 'target_changed');

    // Unauthorized role
    livePrRaw = makeRawPr();
    viewerPermission = 'READ';
    const unauth = await service.mergePullRequest(baseReq);
    assert.equal(unauth.ok, false);
    assert.equal(unauth.errorKind, 'unauthorized');
    assert.equal(ghMergeCalls, 0);

    // GitHub 405 branch protection rejection stays honest
    viewerPermission = 'WRITE';
    ghMergeErr = Object.assign(new Error('HTTP 405: Base branch policy prohibits the merge (required status check missing)'), {
      stderr: 'HTTP 405: Base branch policy prohibits the merge',
    });
    const rejected = await service.mergePullRequest(baseReq);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.merged, undefined);
    assert.equal(rejected.errorKind, 'branch_rules_blocked');
    assert.equal(ghMergeCalls, 1);

    // Duplicate concurrent in-flight merge blocked
    ghMergeErr = null;
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const concurrentService = new PullRequestsService({
      getProjects: () => [project],
      getSessions: () => [],
      isSessionBusy: () => false,
      hasPendingConfirmation: () => false,
      sendMessage: async () => ({ ok: true }),
      pathExists: () => true,
      readFile: async () => null,
      runGit: async (_cwd, args) => {
        if (args[0] === 'rev-parse') return { stdout: '.git\n', stderr: '' };
        return { stdout: 'https://github.com/team/spindle.git\n', stderr: '' };
      },
      runGh: async (_cwd, args) => {
        if (args[0] === 'repo' && args[1] === 'view') {
          return {
            stdout: JSON.stringify({
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: false,
              viewerDefaultMergeMethod: 'SQUASH',
              viewerPermission: 'WRITE',
              isArchived: false,
            }),
            stderr: '',
          };
        }
        if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify(makeRawPr()), stderr: '' };
        if (args[0] === 'pr' && args[1] === 'merge') {
          ghMergeCalls++;
          await gate;
          return { stdout: 'Merged\n', stderr: '' };
        }
        throw new Error('Unexpected gh call');
      },
    });

    const p1 = concurrentService.mergePullRequest(baseReq);
    await new Promise((r) => setTimeout(r, 20));
    const p2 = await concurrentService.mergePullRequest(baseReq);
    assert.equal(p2.ok, false);
    assert.equal(p2.alreadyInProgress, true);
    assert.equal(p2.errorKind, 'duplicate_in_flight');
    unblock();
    const r1 = await p1;
    assert.equal(r1.ok, true);
    assert.equal(ghMergeCalls, 2);
  });

  it('never exposes privileged pull-requests:merge to worker tools, Raiden bridge, or remote server', () => {
    const repoRoot = path.resolve(process.cwd());
    for (const rel of ['electron/sessionTools.ts', 'electron/raidenBridge.ts', 'electron/remoteServer.ts']) {
      const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      assert.equal(
        content.includes('pull-requests:merge') || content.includes('mergePullRequest'),
        false,
        `${rel} must never expose privileged PR merge`
      );
    }
  });
});
