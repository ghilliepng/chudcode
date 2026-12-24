// @timeout 180
// Unit & UI tests for deterministic Pull Request merge-method recommendations in the Merge PR modal:
// - Repository-enforced single-method policy takes priority and is labeled honestly as policy
// - Spindle PR #10 fixture (two substantive implementation + migration-fix commits, clean checks)
// - Shared-history / merge commits, single-commit, iterative/WIP/fixup, and linear rebase fallbacks
// - No unsupported certainty from commit titles; unknown/head-mismatched evidence falls back neutrally
// - Re-check head refresh recomputes recommendation & requires conscious confirmation while preserving
//   manual selection on an unchanged head SHA
// - Rendered modal markup verification via renderToStaticMarkup (Recommended badge, reason, selectable alternatives).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  parseGhPrMergeEvidence,
  parseGhRepoCapabilities,
  recommendPrMergeMethod,
  resolveMergeModalStateOnPreview,
  type MergeModalSelectionState,
  type PreviewMergePrResult,
  type PullRequestItem,
  type PullRequestMergeEvidence,
} from '../../shared/pullRequests';
import type { Project } from '../../shared/types';
import { PullRequestsService } from '../../electron/pullRequests';
import { MergePrConfirmModalContent } from '../../src/components/pullRequests/MergePrConfirmModal';

const h = React.createElement;

const SHA_C1 = '1'.repeat(40);
const SHA_C2 = '2'.repeat(40);
const SHA_C3 = '3'.repeat(40);
const SHA_C4 = '4'.repeat(40);
const SHA_C5 = '5'.repeat(40);
const SHA_STALE = '9'.repeat(40);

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

function makeQueueGraphQl(opts: { isMergeQueueEnabled?: boolean; isInMergeQueue?: boolean } = {}) {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          isMergeQueueEnabled: opts.isMergeQueueEnabled ?? false,
          isInMergeQueue: opts.isInMergeQueue ?? false,
          mergeQueue: null,
        },
      },
    },
  });
}

function makeEvidenceGraphQl(input: {
  headRefOid: string;
  baseRefName?: string;
  commits: Array<{
    oid: string;
    messageHeadline: string;
    messageBody?: string;
    parentCount?: number;
    additions?: number;
    deletions?: number;
  }>;
  files?: Array<{ path: string; additions?: number; deletions?: number }>;
  totalCount?: number;
}) {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          headRefOid: input.headRefOid,
          baseRefName: input.baseRefName ?? 'master',
          additions: input.commits.reduce((acc, c) => acc + (c.additions ?? 0), 0),
          deletions: input.commits.reduce((acc, c) => acc + (c.deletions ?? 0), 0),
          changedFiles: input.files?.length ?? 0,
          commits: {
            totalCount: input.totalCount ?? input.commits.length,
            nodes: input.commits.map((c) => ({
              commit: {
                oid: c.oid,
                messageHeadline: c.messageHeadline,
                messageBody: c.messageBody ?? '',
                ...(c.additions !== undefined ? { additions: c.additions } : {}),
                ...(c.deletions !== undefined ? { deletions: c.deletions } : {}),
                parents: { totalCount: c.parentCount ?? 1 },
              },
            })),
          },
          files: {
            nodes: (input.files ?? []).map((f) => ({
              path: f.path,
              additions: f.additions ?? 10,
              deletions: f.deletions ?? 2,
            })),
          },
        },
      },
    },
  });
}

function makePrItem(overrides: Partial<PullRequestItem> = {}): PullRequestItem {
  return {
    id: 'team/spindle#10',
    projectId: 'proj-spindle',
    projectName: 'Spindle',
    matchedProjectIds: ['proj-spindle'],
    repoSlug: 'team/spindle',
    number: 10,
    url: 'https://github.com/team/spindle/pull/10',
    title: 'SPD-010: Account profile storage and migration',
    state: 'open',
    isDraft: false,
    reviewDecision: 'APPROVED',
    displayState: 'approved',
    headRefName: 'feat/spd-010-profile-storage',
    baseRefName: 'master',
    headRefOid: SHA_C2,
    mergeableRaw: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    mergeability: 'mergeable',
    checks: { state: 'passing', total: 3, passed: 3, failed: 0, pending: 0 },
    workerMatch: { canResolve: false, hasWorker: false },
    canUpdatePr: false,
    canMerge: true,
    mergeEligibility: {
      canMerge: true,
      allowedMergeMethods: ['merge', 'squash', 'rebase'],
      defaultMergeMethod: 'squash',
    },
    ...overrides,
  };
}

describe('deterministic PR merge-method recommendation engine', () => {
  it('distinguishes explicit viewerDefaultMergeMethod from arbitrary fallback in parseGhRepoCapabilities', () => {
    const withViewerDefault = parseGhRepoCapabilities({
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: true,
      viewerDefaultMergeMethod: 'SQUASH',
      viewerPermission: 'WRITE',
      isArchived: false,
    })!;
    assert.equal(withViewerDefault.viewerDefaultMergeMethod, 'squash');
    assert.equal(withViewerDefault.defaultMergeMethod, 'squash');

    const withoutViewerDefault = parseGhRepoCapabilities({
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: false,
      viewerDefaultMergeMethod: '',
      viewerPermission: 'WRITE',
      isArchived: false,
    })!;
    assert.equal(withoutViewerDefault.viewerDefaultMergeMethod, undefined);
    assert.equal(withoutViewerDefault.defaultMergeMethod, 'merge');

    // Disallowed viewerDefaultMergeMethod is ignored rather than returned
    const disallowedViewerDefault = parseGhRepoCapabilities({
      mergeCommitAllowed: false,
      squashMergeAllowed: true,
      rebaseMergeAllowed: true,
      viewerDefaultMergeMethod: 'MERGE',
      viewerPermission: 'WRITE',
      isArchived: false,
    })!;
    assert.equal(disallowedViewerDefault.viewerDefaultMergeMethod, undefined);
    assert.equal(disallowedViewerDefault.defaultMergeMethod, 'squash');
  });

  it('prefers repository-enforced single-method policy first and labels it as policy (never heuristic)', () => {
    const spindlePr10Evidence: PullRequestMergeEvidence = {
      headRefOid: SHA_C2,
      baseRefName: 'master',
      commitCount: 2,
      commits: [
        { oid: SHA_C1, messageHeadline: 'Implement profile storage API', parentCount: 1, additions: 210, deletions: 14 },
        { oid: SHA_C2, messageHeadline: 'Fix storage RLS migration policy', parentCount: 1, additions: 38, deletions: 9 },
      ],
      files: [{ path: 'supabase/migrations/20261224_profile_rls.sql', additions: 38, deletions: 9 }],
      linkedTaskReviewedHead: true,
      linkedTaskId: 'SPD-010',
    };

    const rec = recommendPrMergeMethod({
      allowedMergeMethods: ['squash'],
      viewerDefaultMergeMethod: 'squash',
      headRefOid: SHA_C2,
      baseRefName: 'master',
      evidence: spindlePr10Evidence,
    })!;
    assert.equal(rec.method, 'squash');
    assert.equal(rec.source, 'repo_policy');
    assert.equal(rec.sourceLabel, 'Repository policy');
    assert.match(rec.reason, /Only merge method enabled by repository settings/i);

    assert.equal(
      recommendPrMergeMethod({ allowedMergeMethods: [], headRefOid: SHA_C2 }),
      undefined
    );
  });

  it('recommends merge commit for Spindle PR #10 (two substantive implementation/migration-fix commits) and falls back cleanly when merge is disallowed', () => {
    const pr10Evidence: PullRequestMergeEvidence = {
      headRefOid: SHA_C2,
      baseRefName: 'master',
      commitCount: 2,
      commits: [
        { oid: SHA_C1, messageHeadline: 'Implement profile storage flow', parentCount: 1, additions: 245, deletions: 22 },
        { oid: SHA_C2, messageHeadline: 'Fix migration index and policy checks', parentCount: 1, additions: 42, deletions: 11 },
      ],
      files: [
        { path: 'src/profile/storage.ts', additions: 245, deletions: 22 },
        { path: 'supabase/migrations/2026122401_profile_storage.sql', additions: 42, deletions: 11 },
      ],
      linkedTaskReviewedHead: true,
      linkedTaskId: 'SPD-010',
    };

    // Even when viewerDefaultMergeMethod is squash, deterministic PR #10 evidence favors preserving ancestry via merge commit.
    const allAllowed = recommendPrMergeMethod({
      allowedMergeMethods: ['merge', 'squash', 'rebase'],
      viewerDefaultMergeMethod: 'squash',
      headRefOid: SHA_C2,
      baseRefName: 'master',
      evidence: pr10Evidence,
    })!;
    assert.equal(allAllowed.method, 'merge');
    assert.equal(allAllowed.source, 'heuristic');
    assert.equal(allAllowed.sourceLabel, 'Commit history');
    assert.match(allAllowed.reason, /2 substantive commits/i);
    assert.match(allAllowed.reason, /SPD-010/);
    assert.match(allAllowed.reason, /migration/i);
    assert.match(allAllowed.reason, /ancestry/i);

    // When repo disables merge commits but allows rebase + squash, linear substantive stack recommends rebase.
    const noMerge = recommendPrMergeMethod({
      allowedMergeMethods: ['squash', 'rebase'],
      viewerDefaultMergeMethod: 'squash',
      headRefOid: SHA_C2,
      baseRefName: 'master',
      evidence: pr10Evidence,
    })!;
    assert.equal(noMerge.method, 'rebase');
    assert.equal(noMerge.source, 'heuristic');
    assert.equal(noMerge.preferredMethodDisallowed, 'merge');
    assert.match(noMerge.reason, /merge commits are disabled/i);
    assert.match(noMerge.reason, /rebase/i);
  });

  it('handles shared-history merge commits, single-commit PRs, and clearly iterative PRs with allowed-method fallbacks', () => {
    // 1. PR containing a merge commit (e.g. post-conflict-resolution merge from origin/master)
    const mergeCommitEvidence: PullRequestMergeEvidence = {
      headRefOid: SHA_C2,
      baseRefName: 'master',
      commitCount: 2,
      commits: [
        { oid: SHA_C1, messageHeadline: 'Add shader eviction', parentCount: 1, additions: 90, deletions: 10 },
        { oid: SHA_C2, messageHeadline: "Merge branch 'master' into feat/shader", parentCount: 2, additions: 25, deletions: 5 },
      ],
    };
    const withMergeAllowed = recommendPrMergeMethod({
      allowedMergeMethods: ['merge', 'squash', 'rebase'],
      viewerDefaultMergeMethod: 'squash',
      headRefOid: SHA_C2,
      baseRefName: 'master',
      evidence: mergeCommitEvidence,
    })!;
    assert.equal(withMergeAllowed.method, 'merge');
    assert.equal(withMergeAllowed.source, 'heuristic');
    assert.match(withMergeAllowed.reason, /merge history/i);

    // When merge commits are disabled on a branch containing merge commits, avoid rebase replay -> recommend squash.
    const mergeDisallowed = recommendPrMergeMethod({
      allowedMergeMethods: ['squash', 'rebase'],
      viewerDefaultMergeMethod: 'rebase',
      headRefOid: SHA_C2,
      baseRefName: 'master',
      evidence: mergeCommitEvidence,
    })!;
    assert.equal(mergeDisallowed.method, 'squash');
    assert.equal(mergeDisallowed.preferredMethodDisallowed, 'merge');
    assert.match(mergeDisallowed.reason, /avoids replaying merge commits/i);

    // 2. Single linear commit -> squash if allowed, else rebase if allowed
    const singleCommitEvidence: PullRequestMergeEvidence = {
      headRefOid: SHA_C1,
      baseRefName: 'main',
      commitCount: 1,
      commits: [{ oid: SHA_C1, messageHeadline: 'Update README badge', parentCount: 1, additions: 4, deletions: 2 }],
    };
    const singleSquash = recommendPrMergeMethod({
      allowedMergeMethods: ['merge', 'squash', 'rebase'],
      viewerDefaultMergeMethod: 'merge',
      headRefOid: SHA_C1,
      baseRefName: 'main',
      evidence: singleCommitEvidence,
    })!;
    assert.equal(singleSquash.method, 'squash');
    assert.equal(singleSquash.source, 'heuristic');
    assert.match(singleSquash.reason, /Single commit/i);

    const singleNoSquash = recommendPrMergeMethod({
      allowedMergeMethods: ['merge', 'rebase'],
      viewerDefaultMergeMethod: 'merge',
      headRefOid: SHA_C1,
      baseRefName: 'main',
      evidence: singleCommitEvidence,
    })!;
    assert.equal(singleNoSquash.method, 'rebase');
    assert.equal(singleNoSquash.preferredMethodDisallowed, 'squash');

    // 3. Iterative WIP/fixup commits -> squash when allowed, else merge
    const wipEvidence: PullRequestMergeEvidence = {
      headRefOid: SHA_C3,
      baseRefName: 'main',
      commitCount: 3,
      commits: [
        { oid: SHA_C1, messageHeadline: 'Add button', parentCount: 1, additions: 80, deletions: 10 },
        { oid: SHA_C2, messageHeadline: 'WIP tweak spacing', parentCount: 1, additions: 4, deletions: 3 },
        { oid: SHA_C3, messageHeadline: 'fixup! Add button', parentCount: 1, additions: 2, deletions: 2 },
      ],
    };
    const wipSquash = recommendPrMergeMethod({
      allowedMergeMethods: ['merge', 'squash', 'rebase'],
      headRefOid: SHA_C3,
      baseRefName: 'main',
      evidence: wipEvidence,
    })!;
    assert.equal(wipSquash.method, 'squash');
    assert.match(wipSquash.reason, /WIP\/fixup/i);

    const wipNoSquash = recommendPrMergeMethod({
      allowedMergeMethods: ['merge', 'rebase'],
      headRefOid: SHA_C3,
      baseRefName: 'main',
      evidence: wipEvidence,
    })!;
    assert.equal(wipNoSquash.method, 'merge');
    assert.equal(wipNoSquash.preferredMethodDisallowed, 'squash');

    // 4. 1 main change + tiny (<10-line) follow-up tweak -> squash
    const tinyFollowupEvidence: PullRequestMergeEvidence = {
      headRefOid: SHA_C2,
      baseRefName: 'main',
      commitCount: 2,
      commits: [
        { oid: SHA_C1, messageHeadline: 'Add telemetry export', parentCount: 1, additions: 140, deletions: 12 },
        { oid: SHA_C2, messageHeadline: 'Adjust import order', parentCount: 1, additions: 2, deletions: 2 },
      ],
    };
    const tinyFollowup = recommendPrMergeMethod({
      allowedMergeMethods: ['merge', 'squash'],
      headRefOid: SHA_C2,
      baseRefName: 'main',
      evidence: tinyFollowupEvidence,
    })!;
    assert.equal(tinyFollowup.method, 'squash');
    assert.match(tinyFollowup.reason, /1 main change \+ 1 small follow-up/i);

    // 5. Many small iterative commits -> squash
    const manySmallEvidence: PullRequestMergeEvidence = {
      headRefOid: SHA_C5,
      baseRefName: 'main',
      commitCount: 5,
      commits: [
        { oid: SHA_C1, messageHeadline: 'Step 1', parentCount: 1, additions: 6, deletions: 1 },
        { oid: SHA_C2, messageHeadline: 'Step 2', parentCount: 1, additions: 4, deletions: 2 },
        { oid: SHA_C3, messageHeadline: 'Step 3', parentCount: 1, additions: 3, deletions: 1 },
        { oid: SHA_C4, messageHeadline: 'Step 4', parentCount: 1, additions: 5, deletions: 0 },
        { oid: SHA_C5, messageHeadline: 'Step 5', parentCount: 1, additions: 2, deletions: 2 },
      ],
    };
    const manySmall = recommendPrMergeMethod({
      allowedMergeMethods: ['merge', 'squash'],
      headRefOid: SHA_C5,
      baseRefName: 'main',
      evidence: manySmallEvidence,
    })!;
    assert.equal(manySmall.method, 'squash');
    assert.match(manySmall.reason, /small iterative commits/i);
  });

  it('never invents certainty from titles alone and falls back neutrally on unknown or head-mismatched evidence', () => {
    // Titles look dramatic ("Major architecture" + "Critical migration fix"), but no diff stats, no migration files, no linked task!
    const titleOnlyEvidence: PullRequestMergeEvidence = {
      headRefOid: SHA_C2,
      baseRefName: 'master',
      commitCount: 2,
      commits: [
        { oid: SHA_C1, messageHeadline: 'Major architecture rewrite', parentCount: 1 },
        { oid: SHA_C2, messageHeadline: 'Critical migration fix', parentCount: 1 },
      ],
    };

    const withViewerDefault = recommendPrMergeMethod({
      allowedMergeMethods: ['merge', 'squash', 'rebase'],
      viewerDefaultMergeMethod: 'rebase',
      headRefOid: SHA_C2,
      baseRefName: 'master',
      evidence: titleOnlyEvidence,
    })!;
    assert.equal(withViewerDefault.method, 'rebase');
    assert.equal(withViewerDefault.source, 'viewer_default');
    assert.equal(withViewerDefault.sourceLabel, 'Repo default');
    assert.match(withViewerDefault.reason, /no strong history signal/i);

    // Without viewerDefaultMergeMethod, falls back neutrally to first allowed method
    const withoutViewerDefault = recommendPrMergeMethod({
      allowedMergeMethods: ['merge', 'squash'],
      headRefOid: SHA_C2,
      baseRefName: 'master',
      evidence: titleOnlyEvidence,
    })!;
    assert.equal(withoutViewerDefault.method, 'merge');
    assert.equal(withoutViewerDefault.source, 'fallback');
    assert.equal(withoutViewerDefault.sourceLabel, 'Available default');

    // Missing evidence -> neutral viewer default
    const unknownEv = recommendPrMergeMethod({
      allowedMergeMethods: ['merge', 'squash'],
      viewerDefaultMergeMethod: 'squash',
      headRefOid: SHA_C2,
      evidence: null,
    })!;
    assert.equal(unknownEv.method, 'squash');
    assert.equal(unknownEv.source, 'viewer_default');
    assert.match(unknownEv.reason, /not available/i);

    // Mismatched head SHA -> evidence rejected, falls back neutrally
    const mismatched = recommendPrMergeMethod({
      allowedMergeMethods: ['merge', 'squash'],
      viewerDefaultMergeMethod: 'squash',
      headRefOid: SHA_C2,
      evidence: {
        headRefOid: SHA_STALE,
        commitCount: 2,
        commits: [
          { oid: SHA_C1, messageHeadline: 'Impl', parentCount: 1, additions: 100, deletions: 10 },
          { oid: SHA_STALE, messageHeadline: 'Fix', parentCount: 1, additions: 50, deletions: 5 },
        ],
      },
    })!;
    assert.equal(mismatched.method, 'squash');
    assert.equal(mismatched.source, 'viewer_default');
    assert.match(mismatched.reason, /did not match the current head SHA/i);
  });

  it('parses valid GraphQL PR evidence and returns null on errors or missing commits', () => {
    const parsed = parseGhPrMergeEvidence(
      JSON.parse(
        makeEvidenceGraphQl({
          headRefOid: SHA_C2,
          commits: [
            { oid: SHA_C1, messageHeadline: 'Impl', additions: 100, deletions: 5, parentCount: 1 },
            { oid: SHA_C2, messageHeadline: 'Migration fix', additions: 30, deletions: 4, parentCount: 1 },
          ],
          files: [{ path: 'migrations/001.sql', additions: 30, deletions: 4 }],
        })
      )
    );
    assert.ok(parsed);
    assert.equal(parsed.headRefOid, SHA_C2);
    assert.equal(parsed.commitCount, 2);
    assert.equal(parsed.commits.length, 2);
    assert.equal(parsed.files?.[0]?.path, 'migrations/001.sql');

    assert.equal(parseGhPrMergeEvidence(JSON.parse(makeQueueGraphQl())), null);
    assert.equal(parseGhPrMergeEvidence({ errors: [{ message: 'denied' }] }), null);
  });
});

describe('PullRequestsService.previewMergePullRequest recommendation integration (Spindle PR #10 fixture)', () => {
  it('computes exact-head Spindle PR #10 recommendation via read-only GraphQL without mutating GitHub and recomputes when head changes', async () => {
    const project = makeProject();
    let currentHead = SHA_C2;
    let currentEvidence = makeEvidenceGraphQl({
      headRefOid: SHA_C2,
      baseRefName: 'master',
      commits: [
        { oid: SHA_C1, messageHeadline: 'SPD-010: Implement profile storage', additions: 220, deletions: 18, parentCount: 1 },
        { oid: SHA_C2, messageHeadline: 'SPD-010: Fix profile migration policy', additions: 48, deletions: 12, parentCount: 1 },
      ],
      files: [
        { path: 'src/profile/storage.ts', additions: 220, deletions: 18 },
        { path: 'supabase/migrations/20261224_profile_policy.sql', additions: 48, deletions: 12 },
      ],
    });
    const ghCalls: string[][] = [];

    const roadmapJson = JSON.stringify({
      version: 1,
      updatedAt: '2026-12-24T00:00:00Z',
      milestones: [
        {
          id: 'm1',
          title: 'M1',
          tasks: [
            {
              id: 'SPD-010',
              title: 'Account profile storage and migration',
              summary: 'Add profile storage and RLS migration',
              acceptance: ['Storage works'],
              ownedPaths: ['src/profile/storage.ts'],
              resourceProfile: 'light',
              model: 'claude-sonnet',
              verifier: 'claude-opus',
              effort: 'high',
              estimatedQuotaPercent: 4,
              status: 'in-progress',
              phase: 'awaiting remote review',
              reviewedCommit: SHA_C2,
              pullRequest: {
                url: 'https://github.com/team/spindle/pull/10',
                number: 10,
                commit: SHA_C2,
                headOid: SHA_C2,
                headBranch: 'feat/spd-010-profile-storage',
                baseBranch: 'master',
                state: 'approved',
                mergeability: 'mergeable',
              },
            },
          ],
        },
      ],
    });

    const service = new PullRequestsService({
      getProjects: () => [project],
      getSessions: () => [],
      isSessionBusy: () => false,
      hasPendingConfirmation: () => false,
      sendMessage: async () => ({ ok: true }),
      pathExists: () => true,
      readFile: async () => roadmapJson,
      runGit: async (_cwd, args) => {
        if (args[0] === 'rev-parse') return { stdout: '.git\n', stderr: '' };
        return { stdout: 'https://github.com/team/spindle.git\n', stderr: '' };
      },
      runGh: async (_cwd, args) => {
        ghCalls.push([...args]);
        assert.equal(args.includes('PUT'), false, 'preview must never mutate GitHub');
        assert.equal(args.includes('POST'), false, 'preview must never mutate GitHub');
        if (args[0] === 'pr' && args[1] === 'view') {
          return {
            stdout: JSON.stringify({
              number: 10,
              url: 'https://github.com/team/spindle/pull/10',
              title: 'SPD-010: Account profile storage and migration',
              state: 'OPEN',
              isDraft: false,
              reviewDecision: 'APPROVED',
              headRefName: 'feat/spd-010-profile-storage',
              baseRefName: 'master',
              headRefOid: currentHead,
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              statusCheckRollup: [
                { status: 'COMPLETED', conclusion: 'SUCCESS' },
                { status: 'COMPLETED', conclusion: 'SUCCESS' },
              ],
            }),
            stderr: '',
          };
        }
        if (args[0] === 'repo' && args[1] === 'view') {
          return {
            stdout: JSON.stringify({
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: true,
              viewerDefaultMergeMethod: 'SQUASH',
              viewerPermission: 'WRITE',
              isArchived: false,
            }),
            stderr: '',
          };
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          const queryArg = args.find((a) => a.startsWith('query=')) || '';
          if (queryArg.includes('isMergeQueueEnabled')) {
            return { stdout: makeQueueGraphQl(), stderr: '' };
          }
          if (queryArg.includes('commits(last: 50)')) {
            return { stdout: currentEvidence, stderr: '' };
          }
        }
        throw new Error('Unexpected gh call: ' + args.join(' '));
      },
    });

    const preview1 = await service.previewMergePullRequest({
      projectId: project.id,
      prNumber: 10,
      prUrl: 'https://github.com/team/spindle/pull/10',
      repoSlug: 'team/spindle',
      expectedHeadSha: SHA_C2,
      expectedHeadBranch: 'feat/spd-010-profile-storage',
      expectedBaseBranch: 'master',
      taskId: 'SPD-010',
    });

    assert.equal(preview1.ok, true);
    assert.equal(preview1.canMerge, true);
    assert.equal(preview1.commitCount, 2);
    assert.equal(preview1.viewerDefaultMergeMethod, 'squash');
    assert.equal(preview1.mergeRecommendation?.method, 'merge');
    assert.equal(preview1.mergeRecommendation?.source, 'heuristic');
    assert.equal(preview1.mergeRecommendation?.headRefOid, SHA_C2);
    assert.match(preview1.mergeRecommendation?.reason || '', /2 substantive commits/i);
    assert.match(preview1.mergeRecommendation?.reason || '', /SPD-010/);
    assert.match(preview1.mergeRecommendation?.reason || '', /migration/i);

    // Now suppose PR #10 is force-squashed/updated on GitHub to a new single commit SHA_C3:
    // Re-checking without stale expectedHeadSha recomputes recommendation for SHA_C3!
    currentHead = SHA_C3;
    currentEvidence = makeEvidenceGraphQl({
      headRefOid: SHA_C3,
      baseRefName: 'master',
      commits: [{ oid: SHA_C3, messageHeadline: 'SPD-010: Combined commit', additions: 250, deletions: 25, parentCount: 1 }],
    });

    const preview2 = await service.previewMergePullRequest({
      projectId: project.id,
      prNumber: 10,
      prUrl: 'https://github.com/team/spindle/pull/10',
      repoSlug: 'team/spindle',
      taskId: 'SPD-010',
    });

    assert.equal(preview2.ok, true);
    // The linked task's review covered SHA_C2 only, so the unreviewed new head stays blocked while the
    // recommendation is still recomputed for it.
    assert.equal(preview2.canMerge, false);
    assert.equal(preview2.blockKind, 'unpushed_local_commits');
    assert.equal(preview2.headRefOid, SHA_C3);
    assert.equal(preview2.commitCount, 1);
    assert.equal(preview2.mergeRecommendation?.method, 'squash');
    assert.equal(preview2.mergeRecommendation?.headRefOid, SHA_C3);
  });
});

describe('MergePrConfirmModal selection transitions and rendered UI markup', () => {
  const basePreview = (overrides: Partial<PreviewMergePrResult> = {}): PreviewMergePrResult => ({
    ok: true,
    canMerge: true,
    repoSlug: 'team/spindle',
    prNumber: 10,
    prUrl: 'https://github.com/team/spindle/pull/10',
    title: 'SPD-010: Account profile storage and migration',
    state: 'open',
    isDraft: false,
    headRefName: 'feat/spd-010-profile-storage',
    baseRefName: 'master',
    headRefOid: SHA_C2,
    mergeableRaw: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED',
    checks: { state: 'passing', total: 3, passed: 3, failed: 0, pending: 0 },
    allowedMergeMethods: ['merge', 'squash', 'rebase'],
    viewerDefaultMergeMethod: 'squash',
    defaultMergeMethod: 'squash',
    commitCount: 2,
    mergeRecommendation: {
      method: 'merge',
      source: 'heuristic',
      sourceLabel: 'Commit history',
      reason: '2 substantive commits on reviewed task SPD-010 touching migration files; a merge commit preserves distinct commit ancestry.',
      headRefOid: SHA_C2,
    },
    fetchedAt: '2026-12-24T00:00:00Z',
    ...overrides,
  });

  it('preselects recommendation on fresh preview, preserves manual choice on unchanged head, and resets + requires conscious ack on head change', () => {
    const initial: MergeModalSelectionState = {
      selectedMethod: 'squash',
      manualSelection: false,
      lastHeadSha: null,
      refreshedHeadChange: null,
      freshHeadAcknowledged: false,
    };

    // 1. Fresh preview loads -> preselects recommended 'merge', no refreshedHeadChange needed
    const p1 = basePreview();
    const s1 = resolveMergeModalStateOnPreview(initial, p1, SHA_C2);
    assert.equal(s1.selectedMethod, 'merge');
    assert.equal(s1.manualSelection, false);
    assert.equal(s1.lastHeadSha, SHA_C2);
    assert.equal(s1.refreshedHeadChange, null);

    // 2. User manually selects 'squash'; Re-check returns same head SHA_C2 -> manual selection MUST NOT be overridden
    const sManual: MergeModalSelectionState = { ...s1, selectedMethod: 'squash', manualSelection: true };
    const sSameHead = resolveMergeModalStateOnPreview(sManual, p1, SHA_C2);
    assert.equal(sSameHead.selectedMethod, 'squash');
    assert.equal(sSameHead.manualSelection, true);
    assert.equal(sSameHead.refreshedHeadChange, null);

    // 3. Re-check discovers new head SHA_C3 with new recommendation ('rebase') -> recomputes selection, clears manual pick, requires conscious ack
    const pNewHead = basePreview({
      headRefOid: SHA_C3,
      commitCount: 1,
      mergeRecommendation: {
        method: 'rebase',
        source: 'heuristic',
        sourceLabel: 'Commit history',
        reason: 'Single linear commit and squash is disabled; rebase lands it cleanly on master.',
        headRefOid: SHA_C3,
      },
    });
    const sHeadChanged = resolveMergeModalStateOnPreview(sManual, pNewHead, SHA_C2);
    assert.equal(sHeadChanged.selectedMethod, 'rebase');
    assert.equal(sHeadChanged.manualSelection, false);
    assert.equal(sHeadChanged.lastHeadSha, SHA_C3);
    assert.deepEqual(sHeadChanged.refreshedHeadChange, { fromSha: SHA_C2, toSha: SHA_C3 });
    assert.equal(sHeadChanged.freshHeadAcknowledged, false);

    // 4. Initial open detected drift from list row (SHA_C2 -> SHA_C3, blocked as head_changed), then user clicks Re-check accepting SHA_C3:
    //    refreshedHeadChange MUST persist unacknowledged until user explicitly checks confirmation box.
    const pBlockedDrift = basePreview({
      canMerge: false,
      blockKind: 'head_changed',
      blockReason: 'PR head commit changed on GitHub.',
      headRefOid: SHA_C3,
      mergeRecommendation: {
        method: 'squash',
        source: 'heuristic',
        sourceLabel: 'Commit history',
        reason: 'Single commit on this PR; squash lands it as one clean commit on master.',
        headRefOid: SHA_C3,
      },
    });
    const sDriftOpen = resolveMergeModalStateOnPreview(initial, pBlockedDrift, SHA_C2);
    assert.deepEqual(sDriftOpen.refreshedHeadChange, { fromSha: SHA_C2, toSha: SHA_C3 });
    assert.equal(sDriftOpen.freshHeadAcknowledged, false);

    const pAcceptedDrift = basePreview({
      canMerge: true,
      headRefOid: SHA_C3,
      mergeRecommendation: pBlockedDrift.mergeRecommendation,
    });
    const sDriftAccepted = resolveMergeModalStateOnPreview(sDriftOpen, pAcceptedDrift, SHA_C2);
    assert.equal(sDriftAccepted.selectedMethod, 'squash');
    assert.deepEqual(sDriftAccepted.refreshedHeadChange, { fromSha: SHA_C2, toSha: SHA_C3 });
    assert.equal(sDriftAccepted.freshHeadAcknowledged, false);

    // 5. If repo policy removes the user's previously selected method on unchanged head, fall back cleanly to recommended
    const pRestricted = basePreview({
      allowedMergeMethods: ['merge'],
      mergeRecommendation: {
        method: 'merge',
        source: 'repo_policy',
        sourceLabel: 'Repository policy',
        reason: 'Only merge method enabled by repository settings.',
        headRefOid: SHA_C2,
      },
    });
    const sRestricted = resolveMergeModalStateOnPreview(sManual, pRestricted, SHA_C2);
    assert.equal(sRestricted.selectedMethod, 'merge');
    assert.equal(sRestricted.manualSelection, false);
  });

  it('renders Recommended badge, source label, concrete reason, selectable allowed alternatives, and refreshed-head confirmation gate', () => {
    const pr = makePrItem();
    const preview = basePreview();
    const noop = () => {};

    // 1. Fresh PR #10 preview: Create a merge commit marked Recommended & checked, alternatives selectable, Confirm Merge enabled
    const freshHtml = renderToStaticMarkup(
      h(MergePrConfirmModalContent, {
        pr,
        loading: false,
        preview,
        selection: {
          selectedMethod: 'merge',
          manualSelection: false,
          lastHeadSha: SHA_C2,
          refreshedHeadChange: null,
          freshHeadAcknowledged: false,
        },
        submitting: false,
        error: null,
        onSelectMethod: noop,
        onToggleFreshHeadAck: noop,
        onRecheck: noop,
        onClose: noop,
        onConfirmMerge: noop,
      })
    );
    assert.match(freshHtml, /Recommended/);
    assert.match(freshHtml, /Commit history/);
    assert.match(freshHtml, /2 substantive commits on reviewed task SPD-010 touching migration files/);
    assert.match(freshHtml, /Create a merge commit/);
    assert.match(freshHtml, /Squash and merge/);
    assert.match(freshHtml, /Rebase and merge/);
    assert.match(freshHtml, /role="radio" aria-checked="true"[^>]*>.*?Create a merge commit/);
    assert.match(freshHtml, /role="radio" aria-checked="false"[^>]*>.*?Squash and merge/);
    assert.match(freshHtml, /2 commits · MERGEABLE · CLEAN/);
    assert.doesNotMatch(freshHtml, /disabled=""[^>]*>.*?Confirm Merge → master/);

    // 2. Single-method repository policy renders Repository policy label and omits disallowed methods
    const policyPreview = basePreview({
      allowedMergeMethods: ['squash'],
      mergeRecommendation: {
        method: 'squash',
        source: 'repo_policy',
        sourceLabel: 'Repository policy',
        reason: 'Only merge method enabled by repository settings.',
        headRefOid: SHA_C2,
      },
    });
    const policyHtml = renderToStaticMarkup(
      h(MergePrConfirmModalContent, {
        pr,
        loading: false,
        preview: policyPreview,
        selection: {
          selectedMethod: 'squash',
          manualSelection: false,
          lastHeadSha: SHA_C2,
          refreshedHeadChange: null,
          freshHeadAcknowledged: false,
        },
        submitting: false,
        error: null,
        onSelectMethod: noop,
        onToggleFreshHeadAck: noop,
        onRecheck: noop,
        onClose: noop,
        onConfirmMerge: noop,
      })
    );
    assert.match(policyHtml, /Repository policy/);
    assert.match(policyHtml, /Only merge method enabled by repository settings/);
    assert.match(policyHtml, /Squash and merge/);
    assert.doesNotMatch(policyHtml, /Create a merge commit/);
    assert.doesNotMatch(policyHtml, /Rebase and merge/);

    // 3. Refreshed head change disables Confirm Merge until Cam consciously acknowledges updated commit
    const unackedHtml = renderToStaticMarkup(
      h(MergePrConfirmModalContent, {
        pr,
        loading: false,
        preview: basePreview({ headRefOid: SHA_C3 }),
        selection: {
          selectedMethod: 'merge',
          manualSelection: false,
          lastHeadSha: SHA_C3,
          refreshedHeadChange: { fromSha: SHA_C2, toSha: SHA_C3 },
          freshHeadAcknowledged: false,
        },
        submitting: false,
        error: null,
        onSelectMethod: noop,
        onToggleFreshHeadAck: noop,
        onRecheck: noop,
        onClose: noop,
        onConfirmMerge: noop,
      })
    );
    assert.match(unackedHtml, /PR head updated/);
    assert.match(unackedHtml, /I have reviewed updated commit/);
    assert.match(unackedHtml, /<button type="button" disabled=""[^>]*>.*?Confirm Merge → master/);

    const ackedHtml = renderToStaticMarkup(
      h(MergePrConfirmModalContent, {
        pr,
        loading: false,
        preview: basePreview({ headRefOid: SHA_C3 }),
        selection: {
          selectedMethod: 'merge',
          manualSelection: false,
          lastHeadSha: SHA_C3,
          refreshedHeadChange: { fromSha: SHA_C2, toSha: SHA_C3 },
          freshHeadAcknowledged: true,
        },
        submitting: false,
        error: null,
        onSelectMethod: noop,
        onToggleFreshHeadAck: noop,
        onRecheck: noop,
        onClose: noop,
        onConfirmMerge: noop,
      })
    );
    assert.doesNotMatch(ackedHtml, /<button type="button" disabled=""[^>]*>.*?Confirm Merge → master/);
  });
});
