// @timeout 180
// Focused unit tests for the dedicated Pull Requests view:
// - Persisted project filter (All Projects vs specific project e.g. Spindle, restart & hydration safety)
// - Review Inbox classification & non-destructive Reopen (preserving original PR/review/worker links)
// - Remote PR status mapping, checks rollup, conflicting vs UNKNOWN/checking, duplicate repo mappings, errors/backoff
// - Exact original worker matching & conflict-resolution dispatch + duplicate/in-flight prevention
// - SPD-025-style end-to-end conflict repair lifecycle: stale approval invalidation, fresh independent review pass/fail,
//   no auto-push, Update PR readiness, and stale remote refresh race protection.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  PULL_REQUESTS_ALL_PROJECTS,
  buildConflictResolutionPrompt,
  countPullRequestStates,
  filterPullRequests,
  mapRemoteMergeability,
  mapStatusCheckRollup,
  parseGhListedPr,
  readPullRequestsProjectFilter,
  readPullRequestsStateFilter,
  resolvePullRequestsProjectFilter,
  savePullRequestsProjectFilter,
  savePullRequestsStateFilter,
} from '../../shared/pullRequests';
import { phaseOf, reopenPreservingLinks, type Job } from '../../shared/roadmap';
import type { Project, Session } from '../../shared/types';
import { PullRequestsService } from '../../electron/pullRequests';
import { git as runGit } from '../../electron/roadmap/host';
import { reconcileTaskPullRequest, tick, type LaunchInput, type WorkerShell } from '../../electron/roadmap/runner';
import { RoadmapService } from '../../electron/roadmap/service';
import { collectInboxEntries, reopenInboxTask } from '../../src/components/roadmap/RoadmapInboxView';
import type { EnvironmentProject } from '../../src/components/roadmap/roadmapHost';
import type { ProjectRoadmapDocument } from '../../src/components/roadmap/roadmapDashboard.logic';
import { tempDir } from '../helpers/tmp';

const AUTHOR = ['-c', 'user.name=Test', '-c', 'user.email=test@example.org'];
const HOST_SAMPLE = {
  cpu: 8,
  ram: 20,
  gpu: 0,
  diskGB: 90,
  vramMB: 4000,
  processes: [],
  at: '2026-12-23T22:00:00.000Z',
  load: {
    cpuPct: 8,
    cpuThreads: 16,
    ram: { typicalGB: 4, peakGB: 5, totalGB: 64 },
    commit: null,
    gpu: null,
    seconds: 300,
    at: 0,
  },
};

function makeMemoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem(k: string) {
      return data.has(k) ? data.get(k)! : null;
    },
    setItem(k: string, v: string) {
      data.set(k, v);
    },
  };
}

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'SPD-025',
    title: 'Add shader cache eviction',
    summary: 'Evict stale shader cache entries cleanly',
    acceptance: ['Stale cache entries are evicted safely', 'Unit tests pass'],
    ownedPaths: ['src/cache.ts'],
    resourceProfile: 'light',
    model: 'claude-sonnet',
    verifier: 'claude-opus',
    effort: 'high',
    estimatedQuotaPercent: 4,
    status: 'in-progress',
    phase: 'awaiting remote review',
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

describe('Pull Requests persisted project & state filter', () => {
  it('persists last selected project across navigation and restart without resetting to All during hydration', () => {
    const storage = makeMemoryStorage();
    assert.equal(readPullRequestsProjectFilter(storage), PULL_REQUESTS_ALL_PROJECTS);

    // User selects Spindle
    savePullRequestsProjectFilter('proj-spindle', storage);
    assert.equal(readPullRequestsProjectFilter(storage), 'proj-spindle');

    // Restart: projects not hydrated yet -> must NOT reset to All
    const saved = readPullRequestsProjectFilter(storage);
    assert.equal(resolvePullRequestsProjectFilter(saved, [], false), 'proj-spindle');
    assert.equal(resolvePullRequestsProjectFilter(saved, [], true), 'proj-spindle');

    // Projects hydrate with Spindle present -> stays Spindle
    const hydratedProjects = [{ id: 'proj-chud' }, { id: 'proj-spindle' }];
    assert.equal(resolvePullRequestsProjectFilter(saved, hydratedProjects, true), 'proj-spindle');

    // If Spindle is later removed from configured projects -> display falls back to All, storage untouched
    assert.equal(resolvePullRequestsProjectFilter(saved, [{ id: 'proj-chud' }], true), PULL_REQUESTS_ALL_PROJECTS);
    assert.equal(readPullRequestsProjectFilter(storage), 'proj-spindle');

    // Explicit state filter persistence
    assert.equal(readPullRequestsStateFilter(storage), 'open');
    savePullRequestsStateFilter('merged', storage);
    assert.equal(readPullRequestsStateFilter(storage), 'merged');
  });
});

describe('Review Inbox classification & non-destructive Reopen', () => {
  it('excludes normal open/draft/approved/checking/unknown awaiting remote review PRs from Review Inbox while keeping actionable items', () => {
    const project: EnvironmentProject = {
      environmentId: 'local',
      id: 'proj-spindle',
      title: 'Spindle',
      workspaceRoot: 'C:/mock/spindle',
      gitWorkflowMode: 'collaborative-pr',
    };
    const doc = {
      version: 1,
      projectName: 'Spindle',
      vision: '',
      updatedAt: '2026-12-23T22:00:00Z',
      milestones: [
        {
          id: 'm1',
          title: 'Milestone 1',
          goal: '',
          tasks: [
            makeJob({
              id: 'SPD-001',
              phase: 'awaiting remote review',
              pullRequest: { url: 'https://github.com/team/spindle/pull/1', number: 1, commit: '1'.repeat(40), baseBranch: 'master', state: 'open', mergeability: 'mergeable' },
            }),
            makeJob({
              id: 'SPD-002',
              phase: 'awaiting remote review',
              pullRequest: { url: 'https://github.com/team/spindle/pull/2', number: 2, commit: '2'.repeat(40), baseBranch: 'master', state: 'draft', mergeability: 'unknown' },
            }),
            makeJob({
              id: 'SPD-003',
              phase: 'awaiting remote review',
              pullRequest: { url: 'https://github.com/team/spindle/pull/3', number: 3, commit: '3'.repeat(40), baseBranch: 'master', state: 'approved', mergeability: 'checking' },
            }),
            makeJob({
              id: 'SPD-004',
              phase: 'ready to merge',
            }),
            makeJob({
              id: 'SPD-005',
              phase: 'changes requested',
              localReviewFailedCommit: '5'.repeat(40),
            }),
            makeJob({
              id: 'SPD-006',
              phase: 'blocked',
              note: 'Ambiguous conflict requires owner decision',
            }),
            makeJob({
              id: 'SPD-007',
              phase: 'awaiting remote review',
              pullRequest: { url: 'https://github.com/team/spindle/pull/7', number: 7, commit: '7'.repeat(40), baseBranch: 'master', state: 'open', mergeability: 'conflicting' },
            }),
          ],
        },
      ],
    } as unknown as ProjectRoadmapDocument;

    const entries = collectInboxEntries([project], { 'local:proj-spindle': doc }, () => 'completed');
    const byId = new Map(entries.map((e) => [e.task.id, e.bucket]));

    // Normal open / draft / approved / checking / unknown PRs are NOT in Review Inbox
    assert.equal(byId.has('SPD-001'), false);
    assert.equal(byId.has('SPD-002'), false);
    assert.equal(byId.has('SPD-003'), false);

    // Actionable decisions/blockers ARE in Review Inbox
    assert.equal(byId.get('SPD-004'), 'merge');
    assert.equal(byId.get('SPD-005'), 'blocked');
    assert.equal(byId.get('SPD-006'), 'blocked');
    assert.equal(byId.get('SPD-007'), 'blocked');
  });

  it('generic Reopen preserves original PR, worker thread, and review links instead of wiping them', () => {
    const oldSha = 'a'.repeat(40);
    const linkedPrTask = makeJob({
      id: 'SPD-025',
      phase: 'blocked',
      note: 'Transient error',
      linkedThreadId: 'worker-spd-025',
      reviewThreadId: 'review-old',
      reviewedCommit: oldSha,
      pullRequest: {
        url: 'https://github.com/team/spindle/pull/12',
        number: 12,
        commit: oldSha,
        headOid: oldSha,
        headBranch: 'feat/spd-025-shader-cache',
        baseBranch: 'master',
        state: 'open',
      },
    });

    reopenInboxTask(linkedPrTask);
    assert.equal(linkedPrTask.pullRequest?.url, 'https://github.com/team/spindle/pull/12');
    assert.equal(linkedPrTask.linkedThreadId, 'worker-spd-025');
    assert.equal(linkedPrTask.reviewThreadId, 'review-old');
    assert.equal(linkedPrTask.reviewedCommit, oldSha);
    assert.equal(phaseOf(linkedPrTask), 'awaiting remote review');

    // Unlinked task still cleanly resets to ready
    const freshTask = makeJob({ id: 'SPD-099', phase: 'blocked', linkedThreadId: undefined, pullRequest: undefined });
    reopenPreservingLinks(freshTask, 'Reopened');
    assert.equal(phaseOf(freshTask), 'ready');
    assert.equal(freshTask.status, 'todo');
  });
});

describe('Remote PR status mapping, conflicting vs unknown, duplicate repos, and error/backoff handling', () => {
  it('never treats UNKNOWN or checking mergeability as conflict and accurately maps checks and states', () => {
    assert.equal(mapRemoteMergeability({ state: 'open', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }).mergeability, 'conflicting');
    assert.equal(mapRemoteMergeability({ state: 'open', mergeable: 'UNKNOWN', mergeStateStatus: 'DIRTY' }).mergeability, 'conflicting');
    assert.equal(mapRemoteMergeability({ state: 'open', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }).mergeability, 'checking');
    assert.equal(mapRemoteMergeability({ state: 'open', mergeable: 'UNKNOWN' }).mergeability, 'checking');
    assert.equal(mapRemoteMergeability({ state: 'open', mergeable: undefined, mergeStateStatus: undefined }).mergeability, 'unknown');
    assert.equal(mapRemoteMergeability({ state: 'open', mergeable: 'MERGEABLE', mergeStateStatus: 'BEHIND' }).mergeability, 'mergeable');
    assert.equal(mapRemoteMergeability({ state: 'merged', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }).mergeability, 'not_applicable');
    assert.equal(mapRemoteMergeability({ state: 'closed', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }).mergeability, 'not_applicable');

    assert.equal(mapStatusCheckRollup([]).state, 'none');
    assert.equal(mapStatusCheckRollup(undefined).state, 'unknown');
    assert.deepEqual(
      mapStatusCheckRollup([
        { status: 'COMPLETED', conclusion: 'SUCCESS' },
        { status: 'COMPLETED', conclusion: 'FAILURE' },
      ]),
      { state: 'failing', total: 2, passed: 1, failed: 1, pending: 0 }
    );
    assert.deepEqual(
      mapStatusCheckRollup([
        { status: 'IN_PROGRESS', conclusion: '' },
        { status: 'COMPLETED', conclusion: 'SUCCESS' },
      ]),
      { state: 'pending', total: 2, passed: 1, failed: 0, pending: 1 }
    );
    assert.deepEqual(
      mapStatusCheckRollup([{ status: 'COMPLETED', conclusion: 'SUCCESS' }]),
      { state: 'passing', total: 1, passed: 1, failed: 0, pending: 0 }
    );

    const parsedUnknown = parseGhListedPr({
      number: 18,
      url: 'https://github.com/team/spindle/pull/18',
      title: 'Checking PR',
      state: 'OPEN',
      isDraft: false,
      headRefName: 'feat/check',
      baseRefName: 'master',
      mergeable: 'UNKNOWN',
      mergeStateStatus: 'UNKNOWN',
    });
    assert.equal(parsedUnknown?.mergeability, 'checking');
  });

  it('deduplicates duplicate repo mappings, handles missing/non-GitHub remotes, and caches with backoff', async () => {
    const spindleMain = makeProject({ id: 'p-spindle-1', displayName: 'Spindle', path: 'C:/mock/spindle' });
    const spindleClone = makeProject({ id: 'p-spindle-2', displayName: 'Spindle Alt', path: 'C:/mock/spindle-alt' });
    const noRemote = makeProject({ id: 'p-local', displayName: 'Local Sandbox', path: 'C:/mock/local' });
    const gitlabProj = makeProject({ id: 'p-gitlab', displayName: 'GitLab Repo', path: 'C:/mock/gitlab' });

    let ghCalls = 0;
    let nowMs = 1_700_000_000_000;
    const service = new PullRequestsService({
      getProjects: () => [spindleMain, spindleClone, noRemote, gitlabProj],
      getSessions: () => [],
      isSessionBusy: () => false,
      hasPendingConfirmation: () => false,
      sendMessage: async () => ({ ok: true }),
      pathExists: () => true,
      readFile: async () => null,
      now: () => nowMs,
      runGit: async (cwd, args) => {
        if (args[0] === 'rev-parse' && args[1] === '--git-dir') return { stdout: '.git\n', stderr: '' };
        if (args[0] === 'remote' && args[1] === 'get-url') {
          if (cwd.includes('spindle')) return { stdout: 'https://github.com/team/spindle.git\n', stderr: '' };
          if (cwd.includes('gitlab')) return { stdout: 'https://gitlab.com/team/app.git\n', stderr: '' };
          throw new Error('No such remote');
        }
        throw new Error('Unexpected git');
      },
      runGh: async (_cwd, args) => {
        ghCalls++;
        if (args[0] === 'pr' && args[1] === 'list') {
          return {
            stdout: JSON.stringify([
              {
                number: 12,
                url: 'https://github.com/team/spindle/pull/12',
                title: 'SPD-025: Shader cache eviction',
                state: 'OPEN',
                isDraft: false,
                reviewDecision: 'REVIEW_REQUIRED',
                headRefName: 'feat/spd-025-shader-cache',
                baseRefName: 'master',
                headRefOid: 'a'.repeat(40),
                mergeable: 'CONFLICTING',
                mergeStateStatus: 'DIRTY',
                updatedAt: '2026-12-23T21:00:00Z',
              },
              {
                number: 13,
                url: 'https://github.com/team/spindle/pull/13',
                title: 'Merged PR',
                state: 'MERGED',
                isDraft: false,
                headRefName: 'feat/merged',
                baseRefName: 'master',
                updatedAt: '2026-12-22T21:00:00Z',
              },
            ]),
            stderr: '',
          };
        }
        return { stdout: '{}', stderr: '' };
      },
    });

    const first = await service.listPullRequests();
    assert.equal(first.ok, true);
    // Duplicate repo mapping queried GitHub ONCE and deduplicated PRs
    assert.equal(ghCalls, 1);
    assert.equal(first.pullRequests.length, 2);
    assert.deepEqual(first.pullRequests[0]?.matchedProjectIds, ['p-spindle-1', 'p-spindle-2']);

    const byProject = new Map(first.projects.map((p) => [p.projectId, p]));
    assert.deepEqual(byProject.get('p-spindle-1')?.sharedWithProjectIds, ['p-spindle-2']);
    assert.equal(byProject.get('p-local')?.status, 'no_remote');
    assert.equal(byProject.get('p-gitlab')?.status, 'not_github');

    // Counts & filtering for specific project works for both mapped checkouts
    const counts = countPullRequestStates(first.pullRequests);
    assert.deepEqual({ open: counts.open, merged: counts.merged, conflicting: counts.conflicting }, { open: 1, merged: 1, conflicting: 1 });
    assert.equal(filterPullRequests(first.pullRequests, { projectId: 'p-spindle-2', stateFilter: 'open' }).length, 1);

    // Second call within TTL hits cache (no extra gh call)
    nowMs += 5_000;
    const second = await service.listPullRequests();
    assert.equal(ghCalls, 1);
    assert.equal(second.projects.find((p) => p.projectId === 'p-spindle-1')?.fromCache, true);
  });

  it('surfaces gh_unauthenticated honestly and backs off repeated background errors', async () => {
    const spindle = makeProject();
    let ghCalls = 0;
    let nowMs = 1_700_000_000_000;
    const service = new PullRequestsService({
      getProjects: () => [spindle],
      getSessions: () => [],
      isSessionBusy: () => false,
      hasPendingConfirmation: () => false,
      sendMessage: async () => ({ ok: true }),
      pathExists: () => true,
      readFile: async () => null,
      now: () => nowMs,
      runGit: async (_cwd, args) => {
        if (args[0] === 'rev-parse') return { stdout: '.git\n', stderr: '' };
        return { stdout: 'https://github.com/team/spindle.git\n', stderr: '' };
      },
      runGh: async () => {
        ghCalls++;
        throw Object.assign(new Error('not logged into any GitHub hosts. Run gh auth login'), {
          stderr: 'not logged into any GitHub hosts',
        });
      },
    });

    const res1 = await service.listPullRequests();
    assert.equal(res1.ghAuthenticated, false);
    assert.equal(res1.pullRequests.length, 0);
    assert.equal(res1.projects[0]?.status, 'gh_unauthenticated');
    assert.equal(ghCalls, 1);

    // Within backoff window, background poll does not re-hammer gh
    nowMs += 10_000;
    await service.listPullRequests({ force: false });
    assert.equal(ghCalls, 1);

    // Explicit manual refresh bypasses backoff
    await service.listPullRequests({ force: true });
    assert.equal(ghCalls, 2);
  });
});

describe('Exact original worker matching, conflict dispatch guards & duplicate prevention', () => {
  it('routes conflict resolution ONLY to original worker, refuses reviewer/unknown/missing worker, and blocks duplicate in-flight dispatch', async () => {
    const spindle = makeProject();
    const oldSha = 'a'.repeat(40);
    const workerSession = makeSession({ id: 'worker-spd-025' });
    const reviewerSession = makeSession({
      id: 'reviewer-spd-025',
      parentId: 'worker-spd-025',
      title: 'Review: SPD-025',
      roadmapTask: { id: 'SPD-025', role: 'reviewer' },
    });

    let prMergeable: 'CONFLICTING' | 'UNKNOWN' | 'MERGEABLE' = 'CONFLICTING';
    let workerBranch = 'feat/spd-025-shader-cache';
    let releaseSend: (() => void) | null = null;
    const sent: Array<{ sessionId: string; prompt: string }> = [];

    const service = new PullRequestsService({
      getProjects: () => [spindle],
      getSessions: () => [workerSession, reviewerSession],
      isSessionBusy: () => false,
      hasPendingConfirmation: () => false,
      pathExists: () => true,
      readFile: async () => null,
      sendMessage: async (req) => {
        sent.push(req);
        if (releaseSend === null) {
          await new Promise<void>((resolve) => {
            releaseSend = resolve;
          });
        }
        return { ok: true };
      },
      runGit: async (_cwd, args) => {
        if (args[0] === 'rev-parse' && args[1] === '--git-dir') return { stdout: '.git\n', stderr: '' };
        if (args[0] === 'remote') return { stdout: 'https://github.com/team/spindle.git\n', stderr: '' };
        if (args[0] === 'branch') return { stdout: `${workerBranch}\n`, stderr: '' };
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${oldSha}\n`, stderr: '' };
        throw new Error('Unexpected git ' + args.join(' '));
      },
      runGh: async () => ({
        stdout: JSON.stringify({
          number: 12,
          url: 'https://github.com/team/spindle/pull/12',
          title: 'SPD-025: Shader cache eviction',
          state: 'OPEN',
          isDraft: false,
          headRefName: 'feat/spd-025-shader-cache',
          baseRefName: 'master',
          headRefOid: oldSha,
          mergeable: prMergeable,
          mergeStateStatus: prMergeable === 'CONFLICTING' ? 'DIRTY' : prMergeable === 'UNKNOWN' ? 'UNKNOWN' : 'CLEAN',
        }),
        stderr: '',
      }),
    });

    // 1. Requires explicit confirmation
    const unconfirmed = await service.resolveConflicts({
      projectId: spindle.id,
      prNumber: 12,
      prUrl: 'https://github.com/team/spindle/pull/12',
      headBranch: 'feat/spd-025-shader-cache',
      baseBranch: 'master',
      expectedHeadOid: oldSha,
      expectedWorkerSessionId: workerSession.id,
      confirmed: false,
    });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.errorKind, 'confirmation_required');

    // 2. Rejects reviewer session explicitly
    const reviewerAttempt = await service.resolveConflicts({
      projectId: spindle.id,
      prNumber: 12,
      prUrl: 'https://github.com/team/spindle/pull/12',
      headBranch: 'feat/spd-025-shader-cache',
      baseBranch: 'master',
      expectedHeadOid: oldSha,
      expectedWorkerSessionId: reviewerSession.id,
      confirmed: true,
    });
    assert.equal(reviewerAttempt.ok, false);
    assert.equal(reviewerAttempt.errorKind, 'reviewer_rejected');

    // 3. Rejects UNKNOWN / checking mergeability (never treats UNKNOWN as conflict)
    prMergeable = 'UNKNOWN';
    const unknownAttempt = await service.resolveConflicts({
      projectId: spindle.id,
      prNumber: 12,
      prUrl: 'https://github.com/team/spindle/pull/12',
      headBranch: 'feat/spd-025-shader-cache',
      baseBranch: 'master',
      expectedHeadOid: oldSha,
      expectedWorkerSessionId: workerSession.id,
      confirmed: true,
    });
    assert.equal(unknownAttempt.ok, false);
    assert.equal(unknownAttempt.errorKind, 'not_conflicting');

    // 4. Rejects wrong branch checked out in worker
    prMergeable = 'CONFLICTING';
    workerBranch = 'feat/other-branch';
    const wrongBranch = await service.resolveConflicts({
      projectId: spindle.id,
      prNumber: 12,
      prUrl: 'https://github.com/team/spindle/pull/12',
      headBranch: 'feat/spd-025-shader-cache',
      baseBranch: 'master',
      expectedHeadOid: oldSha,
      expectedWorkerSessionId: workerSession.id,
      confirmed: true,
    });
    assert.equal(wrongBranch.ok, false);
    assert.equal(wrongBranch.errorKind, 'branch_mismatch');

    // 5. Concurrent duplicate click prevented while first dispatch is in flight
    workerBranch = 'feat/spd-025-shader-cache';
    const req = {
      projectId: spindle.id,
      prNumber: 12,
      prUrl: 'https://github.com/team/spindle/pull/12',
      headBranch: 'feat/spd-025-shader-cache',
      baseBranch: 'master',
      expectedHeadOid: oldSha,
      expectedWorkerSessionId: workerSession.id,
      confirmed: true,
    };
    const firstPromise = service.resolveConflicts(req);
    // Allow first call to enter sendMessage
    await new Promise((r) => setTimeout(r, 20));
    const dup = await service.resolveConflicts(req);
    assert.equal(dup.ok, false);
    assert.equal(dup.alreadyInProgress, true);
    assert.equal(dup.errorKind, 'duplicate_in_flight');

    releaseSend!();
    const first = await firstPromise;
    assert.equal(first.ok, true);
    assert.equal(first.workerSessionId, 'worker-spd-025');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.sessionId, 'worker-spd-025');

    // Verify prompt includes every required merge/safety instruction
    const prompt = buildConflictResolutionPrompt({
      prNumber: 12,
      prUrl: 'https://github.com/team/spindle/pull/12',
      repoSlug: 'team/spindle',
      headBranch: 'feat/spd-025-shader-cache',
      baseBranch: 'master',
      conflictHeadOid: oldSha,
      task: { id: 'SPD-025', title: 'Shader cache eviction', acceptance: ['Stale cache entries are evicted safely'] },
    });
    assert.match(prompt, /git fetch origin master/);
    assert.match(prompt, /git merge origin\/master/);
    assert.match(prompt, /Do NOT rebase/i);
    assert.match(prompt, /Do NOT force-push/i);
    assert.match(prompt, /preserving BOTH/i);
    assert.match(prompt, /t3-report\.json/);
    assert.match(prompt, /Do NOT run `git push`/);
    assert.match(prompt, /Do NOT create, update, or merge any Pull Request/i);
    assert.match(prompt, /Do NOT deploy or modify any protected\/target branch/i);
  });

  it('disables Resolve conflicts with clear explanation when no Chud Code worker matches or only a reviewer exists', async () => {
    const spindle = makeProject();
    const reviewerOnly = makeSession({
      id: 'rev-only',
      roadmapTask: { id: 'SPD-025', role: 'reviewer' },
    });

    const service = new PullRequestsService({
      getProjects: () => [spindle],
      getSessions: () => [reviewerOnly],
      isSessionBusy: () => false,
      hasPendingConfirmation: () => false,
      sendMessage: async () => ({ ok: true }),
      pathExists: () => true,
      readFile: async () => null,
      runGit: async (_cwd, args) => {
        if (args[0] === 'rev-parse' && args[1] === '--git-dir') return { stdout: '.git\n', stderr: '' };
        if (args[0] === 'remote') return { stdout: 'https://github.com/team/spindle.git\n', stderr: '' };
        if (args[0] === 'branch') return { stdout: 'feat/spd-025-shader-cache\n', stderr: '' };
        return { stdout: `${'a'.repeat(40)}\n`, stderr: '' };
      },
      runGh: async () => ({
        stdout: JSON.stringify([
          {
            number: 12,
            url: 'https://github.com/team/spindle/pull/12',
            title: 'Reviewer-only PR',
            state: 'OPEN',
            isDraft: false,
            headRefName: 'feat/spd-025-shader-cache',
            baseRefName: 'master',
            headRefOid: 'a'.repeat(40),
            mergeable: 'CONFLICTING',
            mergeStateStatus: 'DIRTY',
          },
          {
            number: 14,
            url: 'https://github.com/team/spindle/pull/14',
            title: 'External PR with no Chud Code worker',
            state: 'OPEN',
            isDraft: false,
            headRefName: 'teammate/other-branch',
            baseRefName: 'master',
            headRefOid: 'b'.repeat(40),
            mergeable: 'CONFLICTING',
            mergeStateStatus: 'DIRTY',
          },
        ]),
        stderr: '',
      }),
    });

    const list = await service.listPullRequests({ force: true });
    const pr12 = list.pullRequests.find((p) => p.number === 12)!;
    const pr14 = list.pullRequests.find((p) => p.number === 14)!;
    assert.equal(pr12.workerMatch.canResolve, false);
    assert.match(pr12.workerMatch.disabledReason || '', /reviewer/i);
    assert.equal(pr14.workerMatch.canResolve, false);
    assert.match(pr14.workerMatch.disabledReason || '', /No Chud Code worker session found/i);
  });
});

describe('SPD-025 conflict repair lifecycle, fresh review guard, and stale refresh race', () => {
  it('invalidates stale review approval on old commit, runs fresh independent review (fail -> protected -> pass), never auto-pushes, and guards stale refresh races', async () => {
    const dir = tempDir('spd025-conflict-loop');
    const root = path.join(dir, 'spindle');
    const workerDir = path.join(root, '.claude', 'worktrees', 'spd-025');
    const reviewFailDir = path.join(dir, 'review-fail');
    const reviewPassDir = path.join(dir, 'review-pass');
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });

    // Set up mock local git repo with conflicting base & feature branch
    await runGit(dir, 'init', '-b', 'master', root);
    await runGit(root, 'remote', 'add', 'origin', 'https://github.com/team/spindle.git');
    fs.writeFileSync(path.join(root, 'cache.ts'), 'export const ttl = 10;\n');
    await runGit(root, 'add', 'cache.ts');
    await runGit(root, ...AUTHOR, 'commit', '-m', 'initial');
    const baseTip = await runGit(root, 'rev-parse', 'HEAD');

    await runGit(root, 'worktree', 'add', '-b', 'feat/spd-025-shader-cache', workerDir, baseTip);
    fs.writeFileSync(path.join(workerDir, 'cache.ts'), 'export const ttl = 30;\nexport const evict = true;\n');
    await runGit(workerDir, 'add', 'cache.ts');
    await runGit(workerDir, ...AUTHOR, 'commit', '-m', 'SPD-025: shader cache eviction');
    const oldCommit = await runGit(workerDir, 'rev-parse', 'HEAD');

    // Advance master with a competing change (simulating remote master moving ahead)
    fs.writeFileSync(path.join(root, 'cache.ts'), 'export const ttl = 20;\nexport const maxItems = 100;\n');
    await runGit(root, 'add', 'cache.ts');
    await runGit(root, ...AUTHOR, 'commit', '-m', 'master: add maxItems');
    const newMasterTip = await runGit(root, 'rev-parse', 'HEAD');

    const roadmapFile = path.join(root, 'ROADMAP.json');
    const initialTask = makeJob({
      id: 'SPD-025',
      phase: 'awaiting remote review',
      linkedThreadId: 'worker-spd-025',
      reviewThreadId: 'review-old-commit',
      reviewBase: baseTip,
      reviewedCommit: oldCommit, // old review passed ONLY oldCommit!
      report: {
        commit: oldCommit,
        criteria: [
          { criterion: 'Stale cache entries are evicted safely', passed: true, evidence: 'old test' },
          { criterion: 'Unit tests pass', passed: true, evidence: 'old test' },
        ],
        remainingIssues: [],
      },
      pullRequest: {
        url: 'https://github.com/team/spindle/pull/12',
        number: 12,
        title: 'SPD-025: Shader cache eviction',
        commit: oldCommit,
        headOid: oldCommit,
        headBranch: 'feat/spd-025-shader-cache',
        baseBranch: 'master',
        state: 'open',
        mergeability: 'conflicting',
      },
    });
    fs.writeFileSync(
      roadmapFile,
      JSON.stringify({ version: 1, updatedAt: '2026-12-23T20:00:00.000Z', milestones: [{ id: 'm1', title: 'M1', tasks: [initialTask] }] }, null, 2)
    );

    const project = makeProject({ id: 'proj-spindle', path: root });
    const workerSession = makeSession({
      id: 'worker-spd-025',
      projectId: project.id,
      cwd: workerDir,
      worktree: { path: workerDir, branch: 'feat/spd-025-shader-cache', baseRef: baseTip, repoRoot: root },
    });
    const sessions: Session[] = [workerSession];
    const busySet = new Set<string>();
    const sentPrompts: string[] = [];

    const storeLike = {
      getSnapshot: () => ({ projects: [project], sessions }),
      getProject: (id: string) => (id === project.id ? project : undefined),
      getSessionSummary: (id: string) => sessions.find((s) => s.id === id),
      getSession: (id: string) => sessions.find((s) => s.id === id),
      createSession: () => {
        throw new Error('Must not create a new worker during conflict dispatch');
      },
      scheduleSave: () => {},
    };

    const runnerLike = {
      sendMessage: async (req: { sessionId: string; prompt: string }) => {
        sentPrompts.push(req.prompt);
        busySet.add(req.sessionId);
        return { ok: true };
      },
      getPendingConfirmationForSession: () => null,
      isSessionBusy: (id: string) => busySet.has(id),
      getBackgroundTaskCount: () => 0,
    };

    const roadmapService = new RoadmapService({
      store: storeLike,
      runner: runnerLike,
      worktrees: {
        createRoadmapWorktree: async () => {
          throw new Error('unused');
        },
      },
      emit: () => {},
      stateDir,
    });

    const prService = new PullRequestsService({
      getProjects: () => [project],
      getSessions: () => sessions,
      isSessionBusy: (id) => busySet.has(id),
      hasPendingConfirmation: () => false,
      sendMessage: (req) => runnerLike.sendMessage(req),
      roadmap: roadmapService,
      runGh: async () => ({
        stdout: JSON.stringify({
          number: 12,
          url: 'https://github.com/team/spindle/pull/12',
          title: 'SPD-025: Shader cache eviction',
          state: 'OPEN',
          isDraft: false,
          headRefName: 'feat/spd-025-shader-cache',
          baseRefName: 'master',
          headRefOid: oldCommit,
          mergeable: 'CONFLICTING',
          mergeStateStatus: 'DIRTY',
        }),
        stderr: '',
      }),
    });

    // Capture a pre-repair timestamp to simulate a slow remote refresh that started BEFORE repair
    const preRepairRefreshStartedAt = new Date(Date.now() - 5_000).toISOString();

    // 1. User clicks Resolve conflicts -> routes to exact original worker, invalidates old review approval, preserves PR link & prior review
    const dispatched = await prService.resolveConflicts({
      projectId: project.id,
      prNumber: 12,
      prUrl: 'https://github.com/team/spindle/pull/12',
      headBranch: 'feat/spd-025-shader-cache',
      baseBranch: 'master',
      expectedHeadOid: oldCommit,
      expectedWorkerSessionId: workerSession.id,
      taskId: 'SPD-025',
      confirmed: true,
    });
    assert.equal(dispatched.ok, true);
    assert.equal(dispatched.workerSessionId, 'worker-spd-025');
    assert.equal(sentPrompts.length, 1);

    const readTask = (): Job => JSON.parse(fs.readFileSync(roadmapFile, 'utf8')).milestones[0].tasks[0] as Job;
    const afterBegin = readTask();
    assert.equal(phaseOf(afterBegin), 'running');
    assert.equal(afterBegin.pullRequest?.url, 'https://github.com/team/spindle/pull/12');
    assert.equal(afterBegin.pullRequest?.conflictRepair?.status, 'in_progress');
    assert.equal(afterBegin.reviewedCommit, undefined, 'stale reviewedCommit for oldCommit must be cleared');
    assert.equal(afterBegin.report, undefined, 'stale report for oldCommit must be cleared');
    assert.equal(afterBegin.previousReviewThreadId, 'review-old-commit', 'prior review thread link must be preserved');

    // 2. Stale remote refresh race: refresh that started BEFORE repair finishes now -> MUST NOT overwrite running/in_progress!
    const staleChanged = reconcileTaskPullRequest(
      afterBegin,
      {
        state: 'open',
        baseBranch: 'master',
        headBranch: 'feat/spd-025-shader-cache',
        number: 12,
        headOid: oldCommit,
        mergeability: 'conflicting',
      },
      { snapshotStartedAt: preRepairRefreshStartedAt, workerHead: oldCommit }
    );
    assert.equal(staleChanged, false);
    assert.equal(phaseOf(afterBegin), 'running');
    assert.equal(afterBegin.pullRequest?.conflictRepair?.status, 'in_progress');

    // 3. Even a FRESH remote refresh while conflict repair is in progress MUST NOT overwrite phase/status
    reconcileTaskPullRequest(
      afterBegin,
      {
        state: 'open',
        baseBranch: 'master',
        headBranch: 'feat/spd-025-shader-cache',
        number: 12,
        headOid: oldCommit,
        mergeability: 'conflicting',
      },
      { snapshotStartedAt: new Date(Date.now() + 5_000).toISOString(), workerHead: oldCommit }
    );
    assert.equal(phaseOf(afterBegin), 'running');
    assert.equal(afterBegin.pullRequest?.conflictRepair?.status, 'in_progress');

    // 4. Worker finishes WITHOUT producing a new commit -> blocked (cannot reuse oldCommit!)
    busySet.delete(workerSession.id);
    const shells = new Map<string, WorkerShell>([
      [
        'worker-spd-025',
        {
          projectId: project.id,
          provider: 'claude',
          activity: 'completed',
          worktreePath: workerDir,
          branch: 'feat/spd-025-shader-cache',
          roadmapTask: { id: 'SPD-025', role: 'worker' },
        },
      ],
    ]);
    const launches: LaunchInput[] = [];
    const runTick = async () => {
      await tick(
        undefined,
        [{ id: project.id, workspaceRoot: root, collaborativePr: true }],
        async (id) => shells.get(id) ?? null,
        async (input) => {
          launches.push(input);
        },
        roadmapService.approvalsFile,
        async () => HOST_SAMPLE,
        async () => {
          throw new Error('Must NEVER auto-publish or auto-push during conflict repair');
        },
        async () => ({
          state: 'open',
          baseBranch: 'master',
          headBranch: 'feat/spd-025-shader-cache',
          number: 12,
          headOid: oldCommit,
          mergeability: 'conflicting',
        }),
        undefined,
        { 'claude-sonnet': 90, 'claude-opus': 90 }
      );
      return readTask();
    };

    const noCommitTask = await runTick();
    assert.equal(phaseOf(noCommitTask), 'blocked');
    assert.equal(noCommitTask.pullRequest?.conflictRepair?.status, 'blocked');
    assert.match(noCommitTask.note || '', /no new commit/i);
    assert.equal(launches.length, 0);

    // 5. Now worker performs a normal merge with master, resolves conflicts preserving both behaviors, commits mergedSha1, writes fresh report
    const mergedSha1 = await (async () => {
      // Simulate normal merge commit resolving conflict in cache.ts
      await runGit(workerDir, 'merge', '--no-commit', '--no-ff', newMasterTip).catch(() => {});
      fs.writeFileSync(
        path.join(workerDir, 'cache.ts'),
        'export const ttl = 30;\nexport const maxItems = 100;\nexport const evict = true;\n'
      );
      await runGit(workerDir, 'add', 'cache.ts');
      await runGit(workerDir, ...AUTHOR, 'commit', '-m', 'Merge master into feat/spd-025-shader-cache');
      return runGit(workerDir, 'rev-parse', 'HEAD');
    })();
    assert.notEqual(mergedSha1, oldCommit);

    const writeWorkerReport = async (commit: string) => {
      const reportPath = await runGit(workerDir, 'rev-parse', '--path-format=absolute', '--git-path', 't3-report.json');
      fs.writeFileSync(
        reportPath,
        JSON.stringify({
          commit,
          criteria: [
            { criterion: 'Stale cache entries are evicted safely', passed: true, evidence: 'post-merge test passed' },
            { criterion: 'Unit tests pass', passed: true, evidence: 'npm test passed' },
          ],
          remainingIssues: [],
        })
      );
    };
    await writeWorkerReport(mergedSha1);

    // Restore repair to in_progress (worker resumed and committed) and run host review loop
    const docForVerify = JSON.parse(fs.readFileSync(roadmapFile, 'utf8'));
    docForVerify.milestones[0].tasks[0].phase = 'running';
    docForVerify.milestones[0].tasks[0].pullRequest.conflictRepair.status = 'in_progress';
    delete docForVerify.milestones[0].tasks[0].pullRequest.conflictRepair.reason;
    fs.writeFileSync(roadmapFile, JSON.stringify(docForVerify, null, 2));

    const verifyingTask = await runTick();
    assert.equal(phaseOf(verifyingTask), 'verifying');
    assert.equal(verifyingTask.pullRequest?.conflictRepair?.status, 'reviewing');
    assert.equal(verifyingTask.pullRequest?.conflictRepair?.resolvedCommit, mergedSha1);
    assert.equal(launches.length, 1);
    assert.equal(launches[0]?.role, 'reviewer');
    assert.equal(launches[0]?.baseRef, mergedSha1);

    // 6. Independent reviewer FAILS mergedSha1 -> transitions to changes requested & remote PR refresh CANNOT overwrite it!
    const failReviewId = verifyingTask.reviewThreadId!;
    await runGit(root, 'worktree', 'add', '--detach', reviewFailDir, mergedSha1);
    const failReviewPath = await runGit(reviewFailDir, 'rev-parse', '--path-format=absolute', '--git-path', 't3-review.json');
    fs.writeFileSync(
      failReviewPath,
      JSON.stringify({ commit: mergedSha1, passed: false, findings: ['Missing eviction boundary check after merge'] })
    );
    shells.set(failReviewId, {
      projectId: project.id,
      provider: 'claude',
      activity: 'completed',
      worktreePath: reviewFailDir,
      parentId: 'worker-spd-025',
      roadmapTask: { id: 'SPD-025', role: 'reviewer' },
    });

    const failedReviewTask = await runTick();
    assert.equal(phaseOf(failedReviewTask), 'changes requested');
    assert.equal(failedReviewTask.localReviewFailedCommit, mergedSha1);
    assert.equal(failedReviewTask.pullRequest?.conflictRepair?.status, 'blocked');
    assert.match(failedReviewTask.note || '', /Missing eviction boundary check/);

    // Remote PR refresh runs while GitHub still shows PR #12 OPEN (no remote changes requested) -> MUST NOT overwrite local failed review!
    const afterRemoteRefresh = await runTick();
    assert.equal(phaseOf(afterRemoteRefresh), 'changes requested');
    assert.equal(afterRemoteRefresh.localReviewFailedCommit, mergedSha1);
    assert.match(afterRemoteRefresh.note || '', /Missing eviction boundary check/);

    // 7. Worker fixes finding in mergedSha2, writes fresh report -> fresh independent review PASSES -> ready to merge / Update PR (NO auto-push!)
    fs.writeFileSync(
      path.join(workerDir, 'cache.ts'),
      'export const ttl = 30;\nexport const maxItems = 100;\nexport const evict = true;\nexport const checkBounds = true;\n'
    );
    await runGit(workerDir, 'add', 'cache.ts');
    await runGit(workerDir, ...AUTHOR, 'commit', '-m', 'Fix eviction boundary check');
    const mergedSha2 = await runGit(workerDir, 'rev-parse', 'HEAD');
    await writeWorkerReport(mergedSha2);

    // Simulate worker running then completing on mergedSha2
    shells.get('worker-spd-025')!.activity = 'active';
    await runTick();
    shells.get('worker-spd-025')!.activity = 'completed';
    const docBeforeReverify = JSON.parse(fs.readFileSync(roadmapFile, 'utf8'));
    docBeforeReverify.milestones[0].tasks[0].pullRequest.conflictRepair.status = 'in_progress';
    fs.writeFileSync(roadmapFile, JSON.stringify(docBeforeReverify, null, 2));

    const verifying2 = await runTick();
    assert.equal(phaseOf(verifying2), 'verifying');
    assert.equal(launches.length, 2);
    assert.equal(launches[1]?.baseRef, mergedSha2);

    const passReviewId = verifying2.reviewThreadId!;
    await runGit(root, 'worktree', 'add', '--detach', reviewPassDir, mergedSha2);
    const passReviewPath = await runGit(reviewPassDir, 'rev-parse', '--path-format=absolute', '--git-path', 't3-review.json');
    fs.writeFileSync(passReviewPath, JSON.stringify({ commit: mergedSha2, passed: true, findings: [] }));
    shells.set(passReviewId, {
      projectId: project.id,
      provider: 'claude',
      activity: 'completed',
      worktreePath: reviewPassDir,
      parentId: 'worker-spd-025',
      roadmapTask: { id: 'SPD-025', role: 'reviewer' },
    });

    const passedTask = await runTick();
    assert.equal(phaseOf(passedTask), 'ready to merge');
    assert.equal(passedTask.reviewedCommit, mergedSha2);
    assert.equal(passedTask.localReviewFailedCommit, undefined);
    assert.equal(passedTask.pullRequest?.conflictRepair?.status, 'ready_to_update');
    assert.equal(passedTask.pullRequest?.conflictRepair?.resolvedCommit, mergedSha2);
    assert.equal(await runGit(root, 'rev-parse', 'HEAD'), newMasterTip, 'master must never be modified');

    // Remote refresh while awaiting user Update PR confirmation MUST NOT overwrite 'ready to merge'
    reconcileTaskPullRequest(
      passedTask,
      {
        state: 'open',
        baseBranch: 'master',
        headBranch: 'feat/spd-025-shader-cache',
        number: 12,
        headOid: oldCommit,
        mergeability: 'conflicting',
      },
      { workerHead: mergedSha2 }
    );
    assert.equal(phaseOf(passedTask), 'ready to merge');
    assert.equal(passedTask.pullRequest?.conflictRepair?.status, 'ready_to_update');

    // PullRequestsService surfaces Update PR button (canUpdatePr === true) after fresh passed review!
    const prListReady = await new PullRequestsService({
      getProjects: () => [project],
      getSessions: () => sessions,
      isSessionBusy: () => false,
      hasPendingConfirmation: () => false,
      sendMessage: async () => ({ ok: true }),
      runGh: async () => ({
        stdout: JSON.stringify([
          {
            number: 12,
            url: 'https://github.com/team/spindle/pull/12',
            title: 'SPD-025: Shader cache eviction',
            state: 'OPEN',
            isDraft: false,
            headRefName: 'feat/spd-025-shader-cache',
            baseRefName: 'master',
            headRefOid: oldCommit,
            mergeable: 'CONFLICTING',
            mergeStateStatus: 'DIRTY',
          },
        ]),
        stderr: '',
      }),
    }).listPullRequests({ force: true });
    assert.equal(prListReady.pullRequests[0]?.canUpdatePr, true);
    assert.equal(prListReady.pullRequests[0]?.taskLink?.hasFreshReviewedCommitForPr, true);

    // 8. Owner explicitly confirms Update PR -> recordTaskPrPushed transitions cleanly back to awaiting remote review with checking mergeability
    const pushed = await roadmapService.recordTaskPrPushed(project.id, 'SPD-025', mergedSha2, {
      number: 12,
      url: 'https://github.com/team/spindle/pull/12',
      title: 'SPD-025: Shader cache eviction',
      state: 'open',
      isDraft: false,
      displayState: 'open',
      headRefName: 'feat/spd-025-shader-cache',
      baseRefName: 'master',
      headRefOid: mergedSha2,
    });
    assert.equal(pushed.ok, true);
    const finalTask = readTask();
    assert.equal(phaseOf(finalTask), 'awaiting remote review');
    assert.equal(finalTask.pullRequest?.headOid, mergedSha2);
    assert.equal(finalTask.pullRequest?.mergeability, 'checking');
    assert.equal(finalTask.pullRequest?.conflictRepair, undefined);
  });
});
