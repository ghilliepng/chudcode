// Settling the linked task chat after a confirmed Merge PR (GitHub fully mocked, real session store):
// only the task's exact original worker, only when idle, only after GitHub confirmed the merge.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeMergedTaskChat, type MergePrRequest } from '../../shared/pullRequests';
import { settledTriagePatch } from '../../shared/threadList';
import type { Project, Session } from '../../shared/types';
import { PullRequestsService } from '../../electron/pullRequests';
import { LocalStore } from '../../electron/store';
import { tempDir } from '../helpers/tmp';

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const BRANCH = 'feat/spd-025-shader-cache';
const PR_URL = 'https://github.com/team/spindle/pull/25';
const TITLE = 'SPD-025: Shader cache eviction';
const CONFIRMED = JSON.stringify({ merged: true, sha: MERGE_SHA });

interface Options {
  /** Changes to the worker before the merge starts. */
  worker?: Partial<Session>;
  /** Changes while GitHub is merging, i.e. after the readiness checks passed. */
  duringMerge?: (h: { worker: Session; store: LocalStore; busy: Set<string>; pending: Set<string> }) => void;
  task?: Record<string, unknown> | null;
  /** HEAD of the worker's worktree. */
  workerHead?: string;
  workerBranch?: string;
  mergeStdout?: string;
  mergeError?: string;
  postState?: string;
  livePr?: Record<string, unknown>;
}

function setup(opts: Options = {}) {
  const store = new LocalStore(tempDir('pr-merge-settle'));
  const project = store.addProject('C:/mock/spindle') as Project;
  const make = (title: string, patch: Partial<Session> = {}): Session => {
    const s = store.createSession({ projectId: project.id, title, provider: 'claude', model: 'claude-sonnet-5-6' });
    return Object.assign(s, { status: 'idle' as const }, patch);
  };
  const workerDir = 'C:/mock/spindle/.claude/worktrees/spd-025';
  const worker = make(TITLE, {
    cwd: workerDir,
    worktree: { path: workerDir, branch: BRANCH, baseRef: 'master', repoRoot: 'C:/mock/spindle' },
    roadmapTask: { id: 'SPD-025', role: 'worker' },
    ...opts.worker,
  });
  // Same title, same project: must never be touched.
  const lookalike = make(TITLE);
  const reviewer = make('Review SPD-025', { roadmapTask: { id: 'SPD-025', role: 'reviewer' } });

  const busy = new Set<string>();
  const pending = new Set<string>();
  const settleCalls: string[] = [];
  let mergeCalls = 0;
  let mergedOnGitHub = false;
  const tasks =
    opts.task === null
      ? []
      : [
          {
            id: 'SPD-025',
            title: 'Shader cache eviction',
            acceptance: ['Works'],
            status: 'in-progress',
            phase: 'awaiting remote review',
            linkedThreadId: worker.id,
            pullRequest: { url: PR_URL, number: 25, headBranch: BRANCH, baseBranch: 'master', state: 'approved' },
            ...opts.task,
          },
        ];

  const service = new PullRequestsService({
    getProjects: () => [project],
    getSessions: () => store.getSnapshot().sessions,
    isSessionBusy: (id) => busy.has(id),
    hasPendingConfirmation: (id) => pending.has(id),
    sendMessage: async () => assert.fail('a merge must never message a chat'),
    settleSession: (id) => {
      settleCalls.push(id);
      return store.updateSessionTriage([{ sessionId: id, patch: settledTriagePatch(1234) }]).length > 0;
    },
    pathExists: () => true,
    readFile: async () => JSON.stringify({ version: 1, milestones: [{ id: 'm1', title: 'M1', tasks }] }),
    runGit: async (_cwd, args) => {
      if (args[0] === 'remote') return { stdout: 'https://github.com/team/spindle.git\n', stderr: '' };
      if (args[0] === 'branch') return { stdout: `${opts.workerBranch ?? BRANCH}\n`, stderr: '' };
      if (args.includes('HEAD')) return { stdout: `${opts.workerHead ?? HEAD}\n`, stderr: '' };
      return { stdout: '.git\n', stderr: '' };
    },
    runGh: async (_cwd, args) => {
      if (args[0] === 'repo') {
        return {
          stdout: JSON.stringify({ squashMergeAllowed: true, viewerDefaultMergeMethod: 'SQUASH', viewerPermission: 'WRITE', isArchived: false }),
          stderr: '',
        };
      }
      if (args[1] === 'graphql') {
        return {
          stdout: JSON.stringify({
            data: { repository: { pullRequest: { isMergeQueueEnabled: false, isInMergeQueue: false, mergeQueue: null } } },
          }),
          stderr: '',
        };
      }
      if (args.includes('PUT')) {
        mergeCalls++;
        opts.duringMerge?.({ worker, store, busy, pending });
        if (opts.mergeError) throw Object.assign(new Error('gh failed'), { stderr: opts.mergeError });
        mergedOnGitHub = true;
        return { stdout: opts.mergeStdout ?? CONFIRMED, stderr: '' };
      }
      const state = mergeCalls === 0 ? 'OPEN' : (opts.postState ?? (mergedOnGitHub ? 'MERGED' : 'OPEN'));
      return {
        stdout: JSON.stringify({
          number: 25, url: PR_URL, title: TITLE, isDraft: false, reviewDecision: 'APPROVED',
          headRefName: BRANCH, baseRefName: 'master', headRefOid: HEAD, mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN', statusCheckRollup: [], state, ...opts.livePr,
        }),
        stderr: '',
      };
    },
  });

  const request: MergePrRequest = {
    projectId: project.id, prNumber: 25, prUrl: PR_URL, repoSlug: 'team/spindle',
    expectedHeadBranch: BRANCH, expectedHeadSha: HEAD, expectedBaseBranch: 'master',
    mergeMethod: 'squash', confirmed: true,
  };
  const others = [lookalike, reviewer].map((s) => ({ s, before: JSON.stringify(s) }));
  return {
    store, project, worker, service, request, settleCalls,
    mergeCalls: () => mergeCalls,
    merge: (patch: Partial<MergePrRequest> = {}) => service.mergePullRequest({ ...request, ...patch }),
    assertOthersUntouched: () => {
      for (const { s, before } of others) assert.equal(JSON.stringify(s), before, `${s.title} must be left alone`);
    },
  };
}

describe('settling the linked task chat after a confirmed merge', () => {
  it('settles exactly the idle original worker and leaves every other chat alone', async () => {
    const h = setup({ worker: { pinnedAt: 5 } });
    const res = await h.merge();
    assert.equal(res.merged, true);
    assert.equal(res.taskChat, 'settled');
    assert.deepEqual(h.settleCalls, [h.worker.id]);
    assert.equal(h.worker.settledOverride, 'settled');
    assert.equal(h.worker.settledAt, 1234);
    assert.equal(h.worker.pinnedAt, undefined, 'same change as the sidebar Settle action');
    assert.ok(!h.worker.archived);
    assert.equal(h.worker.status, 'idle');
    h.assertOthersUntouched();
  });

  it('does nothing when the PR is only previewed or listed', async () => {
    const h = setup();
    const preview = await h.service.previewMergePullRequest(h.request);
    assert.equal(preview.canMerge, true);
    await h.service.listPullRequests({ force: true });
    assert.deepEqual(h.settleCalls, []);
    assert.equal(h.worker.settledOverride, undefined);
  });

  it('never settles unless GitHub confirmed this merge', async () => {
    const cases: Array<[string, Options, Partial<MergePrRequest>?]> = [
      ['not confirmed by the owner', {}, { confirmed: false }],
      ['stale head', {}, { expectedHeadSha: OTHER_HEAD }],
      ['merged:false', { mergeStdout: JSON.stringify({ merged: false, message: 'no' }) }],
      ['queued', { mergeStdout: 'added to merge queue', postState: 'OPEN' }],
      ['closed, not merged', { postState: 'CLOSED' }],
      ['unknown outcome', { mergeStdout: '', postState: '' }],
      ['rejected', { mergeError: 'HTTP 405: not mergeable' }],
      ['already merged by someone else', { mergeError: 'Pull request is already merged', postState: 'MERGED' }],
      ['already merged before the click', { livePr: { state: 'MERGED' } }],
      ['already closed before the click', { livePr: { state: 'CLOSED' } }],
    ];
    for (const [name, opts, patch] of cases) {
      const h = setup(opts);
      const res = await h.merge(patch);
      assert.equal(res.ok, false, name);
      assert.equal(res.taskChat, undefined, name);
      assert.deepEqual(h.settleCalls, [], name);
      assert.equal(h.worker.settledOverride, undefined, name);
    }
  });

  it('refuses to merge, so never settles, while the worker is running', async () => {
    const h = setup({ worker: { status: 'running' } });
    const res = await h.merge();
    assert.equal(res.errorKind, 'local_repair_active');
    assert.equal(h.mergeCalls(), 0);
    assert.deepEqual(h.settleCalls, []);
  });

  it('leaves a worker that became active, or has something running under it, alone', async () => {
    const cases: Array<[string, NonNullable<Options['duringMerge']>, string]> = [
      ['turn started', ({ worker }) => void (worker.status = 'running'), 'busy'],
      ['turn starting', ({ worker, busy }) => void busy.add(worker.id), 'busy'],
      ['reviewer running under it', ({ worker, store }) => {
        const s = store.createSession({ projectId: worker.projectId, title: 'r', provider: 'claude', model: 'claude-opus-5-6', parentId: worker.id });
        Object.assign(s, { status: 'running', roadmapTask: { id: 'SPD-025', role: 'reviewer' } });
      }, 'busy'],
      ['waiting for the user', ({ worker, pending }) => void pending.add(worker.id), 'needs_attention'],
      ['stopped on an error', ({ worker }) => void (worker.status = 'error'), 'needs_attention'],
    ];
    for (const [name, duringMerge, outcome] of cases) {
      const h = setup({ duringMerge });
      const res = await h.merge();
      assert.equal(res.merged, true, name);
      assert.equal(res.taskChat, outcome, name);
      assert.deepEqual(h.settleCalls, [], name);
      assert.equal(h.worker.settledOverride, undefined, name);
      h.assertOthersUntouched();
    }
  });

  it('does not settle an unlinked PR, even when a chat has the same title and branch', async () => {
    for (const task of [null, { linkedThreadId: undefined }]) {
      const h = setup({ task });
      const res = await h.merge();
      assert.equal(res.merged, true);
      assert.equal(res.taskChat, 'not_linked');
      assert.deepEqual(h.settleCalls, []);
    }
  });

  it('does not settle when ownership is uncertain', async () => {
    const cases: Array<[string, Options]> = [
      ['worktree is on another branch', { workerBranch: 'feat/other' }],
      ['task records another PR', { task: { pullRequest: { url: 'https://github.com/team/spindle/pull/99', number: 25 } } }],
      ['linked chat belongs to another task', { worker: { roadmapTask: { id: 'SPD-099', role: 'worker' } } }],
      ['linked chat is a reviewer', { worker: { roadmapTask: { id: 'SPD-025', role: 'reviewer' } } }],
      ['linked chat is in another project', { worker: { projectId: 'someone-else' } }],
      ['linked chat is gone', { task: { linkedThreadId: 'missing' } }],
      ['linked chat was archived', { worker: { archived: true } }],
    ];
    for (const [name, opts] of cases) {
      const h = setup(opts);
      const res = await h.merge();
      assert.equal(res.merged, true, name);
      assert.equal(res.taskChat, 'unverified', name);
      assert.deepEqual(h.settleCalls, [], name);
    }
  });

  it('runs once: an already settled chat is unchanged, and a manual unsettle sticks', async () => {
    const settled = setup({ worker: { settledOverride: 'settled', settledAt: 7 } });
    assert.equal((await settled.merge()).taskChat, 'already_settled');
    assert.equal(settled.worker.settledAt, 7);
    assert.deepEqual(settled.settleCalls, []);

    const h = setup();
    assert.equal((await h.merge()).taskChat, 'settled');
    h.store.updateSessionTriage([{ sessionId: h.worker.id, patch: { settledOverride: 'unsettled', settledAt: null, unsettledAt: 9 } }]);
    const again = await h.merge();
    assert.equal(again.errorKind, 'already_merged');
    assert.equal(h.worker.settledOverride, 'unsettled');
    assert.equal(h.settleCalls.length, 1);
    assert.equal(h.mergeCalls(), 1);
  });

  it('tells the user when a chat was settled or deliberately left alone', () => {
    assert.match(describeMergedTaskChat('settled'), /was settled/);
    assert.match(describeMergedTaskChat('busy'), /still working/);
    assert.match(describeMergedTaskChat('needs_attention'), /needs your attention/);
    assert.match(describeMergedTaskChat('unverified'), /could not be verified/);
    for (const quiet of ['already_settled', 'not_linked', undefined] as const) assert.equal(describeMergedTaskChat(quiet), '');
  });
});
