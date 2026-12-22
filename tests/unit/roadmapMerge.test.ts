// @timeout 300
// The scheduler with ROADMAP.json's `mergeBranches`, on throwaway repositories: work that landed on a
// milestone branch closes its task, and nothing half-merged or still running does.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mergeBranchEntries, type Job } from '../../shared/roadmap';
import { tick, type WorkerShell } from '../../electron/roadmap/runner';
import { git as run } from '../../electron/roadmap/host';
import { parseRoadmapDocument, serializeRoadmapDocument } from '../../src/components/roadmap/roadmapDashboard.logic';
import { tempDir } from '../helpers/tmp';

const who = ['-c', 'user.name=Test', '-c', 'user.email=test@example.org'];
const g = (cwd: string, ...args: string[]) => run(cwd, ...who, ...args);
const host = { cpu: 1, ram: 1, gpu: 0, diskGB: 100, vramMB: 1000, processes: [], at: '' };
const MILESTONE = 'claude/m4-flat';

/** master + a milestone branch that is ahead of it, and a worker worktree cut from master. */
async function fixture(setting: string[] | null = ['config:ch.gameBranch']) {
  const dir = tempDir('merge');
  const root = path.join(dir, 'repo');
  const worker = path.join(root, '.claude', 'worktrees', 'worker'); // where Chud Code puts them
  const milestone = path.join(dir, 'milestone');
  await run(dir, 'init', '-b', 'master', root);
  await g(root, 'commit', '--allow-empty', '-m', 'seed');
  const base = await g(root, 'rev-parse', 'HEAD');
  await g(root, 'config', 'ch.gameBranch', MILESTONE);
  await g(root, 'worktree', 'add', '-b', MILESTONE, milestone, base);
  await commit(milestone, 'milestone.txt');
  await g(root, 'worktree', 'add', '-b', 'worker/task', worker, base);

  const task = {
    id: 'her-head-v02', title: 't', summary: 's', acceptance: ['works'], ownedPaths: [], model: 'claude-opus',
    verifier: 'none', effort: 'high', resourceProfile: 'light', estimatedQuotaPercent: 4,
    status: 'in-progress', phase: 'blocked', linkedThreadId: 'w', reviewBase: base,
  } as unknown as Job;
  const file = path.join(root, 'ROADMAP.json');
  const policy = path.join(dir, 'policy.json');
  const shells: Record<string, WorkerShell> = {
    w: { projectId: 'p', activity: 'completed', provider: 'claude', worktreePath: worker, branch: 'worker/task' },
  };
  const pass = async (patch: Partial<Job> = {}) => {
    Object.assign(task, patch);
    fs.writeFileSync(file, JSON.stringify({ version: 1, ...(setting ? { mergeBranches: setting } : {}), milestones: [{ tasks: [task] }] }));
    fs.writeFileSync(policy, JSON.stringify({
      projects: { [root]: { target: 'master', priority: 1, mode: 'manual', allowedTasks: [task.id] } },
      capacity: [10, 10, 10], windows: [], quota: {}, expiresAt: '2099-01-01', minDiskGB: 0, maxCpu: 101, maxRam: 101,
    }));
    await tick(policy, [{ id: 'p', workspaceRoot: root }], async (id) => shells[id] ?? null, async () => {}, path.join(dir, 'approvals.json'), async () => host);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { doc, task: doc.milestones[0].tasks[0] as Job };
  };
  return { root, worker, milestone, base, shells, pass };
}

async function commit(cwd: string, name: string) {
  fs.writeFileSync(path.join(cwd, name), name);
  await g(cwd, 'add', name);
  await g(cwd, 'commit', '-m', name);
  return g(cwd, 'rev-parse', 'HEAD');
}
const pick = async (cwd: string, sha: string, ...flags: string[]) => {
  await g(cwd, 'cherry-pick', ...flags, sha);
  return g(cwd, 'rev-parse', 'HEAD');
};
const merge = (cwd: string, ref: string) => g(cwd, 'merge', '--no-ff', '-m', 'merge', ref);
const closed = (t: Job, on: string, sha: string) => {
  assert.equal(t.phase, 'done', t.note);
  assert.equal(t.note, `Auto-reconciled: merged on ${on} at ${sha.slice(0, 10)}`);
  assert.equal(t.integratedCommit, sha);
};
const open = (t: Job) => assert.notEqual(t.phase, 'done', t.note);

describe('work merged on a listed branch', () => {
  it('closes on an ancestor merge', async () => {
    const f = await fixture();
    const sha = await commit(f.worker, 'a.txt');
    open((await f.pass()).task);
    await merge(f.milestone, 'worker/task');
    const { doc, task } = await f.pass();
    closed(task, MILESTONE, sha);
    assert.deepEqual(doc.mergeBranches, ['config:ch.gameBranch'], 'the runner keeps the setting');
  });

  it('closes on cherry-picks that name the commits, not on ones that do not', async () => {
    const f = await fixture();
    const a = await commit(f.worker, 'a.txt');
    const b = await commit(f.worker, 'b.txt');
    await pick(f.milestone, a, '-x');
    open((await f.pass()).task); // only part of the work
    await pick(f.milestone, b);
    open((await f.pass()).task); // no "cherry picked from" line
    await g(f.milestone, 'reset', '--hard', 'HEAD~1');
    const landed = await pick(f.milestone, b, '-x');
    closed((await f.pass()).task, MILESTONE, landed);
  });

  it('leaves a worker that made no commits, even after it pulled the milestone in', async () => {
    const f = await fixture();
    open((await f.pass()).task);
    await g(f.worker, 'merge', '--ff-only', MILESTONE);
    open((await f.pass()).task);
    await g(f.worker, 'reset', '--hard', f.base);
    await g(f.worker, 'reset', '--hard', MILESTONE);
    open((await f.pass()).task);
  });

  it('counts only the worker commits on top of a pulled-in milestone', async () => {
    const f = await fixture();
    await g(f.worker, 'merge', '--ff-only', MILESTONE);
    const sha = await commit(f.worker, 'a.txt');
    open((await f.pass()).task);
    const landed = await pick(f.milestone, sha, '-x');
    closed((await f.pass()).task, MILESTONE, landed);
  });

  it('follows a rebase made in the worktree', async () => {
    const f = await fixture();
    await commit(f.worker, 'a.txt');
    await g(f.worker, 'rebase', MILESTONE);
    const sha = await g(f.worker, 'rev-parse', 'HEAD');
    open((await f.pass()).task);
    await g(f.milestone, 'merge', '--ff-only', 'worker/task');
    closed((await f.pass()).task, MILESTONE, sha);
  });

  it('does not require the commits it pulled in from the target', async () => {
    const f = await fixture();
    const sha = await commit(f.worker, 'a.txt');
    await commit(f.root, 'on-master.txt');
    await merge(f.worker, 'master');
    open((await f.pass()).task);
    const landed = await pick(f.milestone, sha, '-x');
    closed((await f.pass({ phase: 'blocked' })).task, MILESTONE, landed);
  });

  it('requires a helper branch it merged in to land as well', async () => {
    const f = await fixture();
    await g(f.root, 'worktree', 'add', '-b', 'helper', path.join(f.root, '.claude', 'worktrees', 'helper'), f.base);
    const help = await commit(path.join(f.root, '.claude', 'worktrees', 'helper'), 'help.txt');
    const sha = await commit(f.worker, 'a.txt');
    await merge(f.worker, 'helper');
    const landed = await pick(f.milestone, sha, '-x');
    open((await f.pass()).task);
    await pick(f.milestone, help, '-x');
    closed((await f.pass({ phase: 'blocked' })).task, MILESTONE, landed);
  });

  it('does not take the main checkout for a removed worktree that left its folder behind', async () => {
    const f = await fixture();
    fs.rmSync(path.join(f.worker, '.git'));
    await commit(f.root, 'someone-elses.txt');
    open((await f.pass()).task);
  });

  it('leaves a dirty worktree, and a worker or reviewer that is still busy', async () => {
    const f = await fixture();
    const sha = await commit(f.worker, 'a.txt');
    await merge(f.milestone, 'worker/task');
    fs.writeFileSync(path.join(f.worker, 'unsaved.txt'), 'x');
    open((await f.pass()).task);
    fs.rmSync(path.join(f.worker, 'unsaved.txt'));
    for (const activity of ['active', 'waiting'] as const) {
      f.shells.w!.activity = activity;
      open((await f.pass({ phase: 'blocked' })).task);
      f.shells.w!.activity = 'completed';
      f.shells.r = { projectId: 'p', activity, provider: 'claude' };
      open((await f.pass({ phase: 'blocked', reviewThreadId: 'r' })).task);
      delete f.shells.r;
    }
    closed((await f.pass({ phase: 'blocked', reviewThreadId: undefined })).task, MILESTONE, sha);
  });

  it('still reads the branch after the worktree is removed', async () => {
    const f = await fixture();
    const sha = await commit(f.worker, 'a.txt');
    await g(f.root, 'worktree', 'remove', f.worker);
    open((await f.pass()).task);
    await merge(f.milestone, 'worker/task');
    closed((await f.pass({ phase: 'blocked' })).task, MILESTONE, sha);
  });

  it('leaves ready, backlog, deferred and rejected tasks alone', async () => {
    const f = await fixture();
    await commit(f.worker, 'a.txt');
    await merge(f.milestone, 'worker/task');
    for (const phase of ['ready', 'backlog', 'deferred', 'rejected'] as const) {
      assert.equal((await f.pass({ phase, status: 'todo' })).task.phase, phase);
    }
  });

  it('ignores a missing config key or branch, and still checks the target', async () => {
    for (const setting of [['config:ch.noSuchKey'], ['claude/no-such-branch']]) {
      const f = await fixture(setting);
      const sha = await commit(f.worker, 'a.txt');
      await merge(f.milestone, 'worker/task');
      open((await f.pass()).task);
      await merge(f.root, 'worker/task');
      closed((await f.pass({ phase: 'blocked' })).task, 'master', sha);
    }
  });

  it('accepts a plain branch name', async () => {
    const f = await fixture([MILESTONE]);
    const sha = await commit(f.worker, 'a.txt');
    await merge(f.milestone, 'worker/task');
    closed((await f.pass()).task, MILESTONE, sha);
  });
});

describe('a project without the setting', () => {
  it('looks at the target only, as before', async () => {
    const f = await fixture(null);
    const sha = await commit(f.worker, 'a.txt');
    await merge(f.milestone, 'worker/task');
    await pick(f.root, sha, '-x');
    open((await f.pass()).task); // neither the milestone nor a cherry-pick on master counts
    await merge(f.root, 'worker/task');
    const report = { commit: sha, criteria: [], remainingIssues: [] };
    closed((await f.pass({ phase: 'blocked', report })).task, 'refs/heads/master', sha);
  });
});

describe('the setting', () => {
  it('drops unusable entries', () => {
    assert.deepEqual(mergeBranchEntries(['claude/m4-flat', 'config:ch.gameBranch']), [
      { branch: 'claude/m4-flat' },
      { configKey: 'ch.gameBranch' },
    ]);
    const bad = ['-x', '--all', 'a..b', 'a b', 'a~1', 'x.lock', '/x', 'x/', '@{-1}', 'config:', 'config:-e', 'config:nodot', 'config:a.b c', 7];
    for (const entry of bad) assert.deepEqual(mergeBranchEntries([entry]), [], String(entry));
    assert.deepEqual(mergeBranchEntries('claude/m4-flat'), []);
  });

  it('survives a dashboard save', () => {
    const doc = parseRoadmapDocument(JSON.stringify({ version: 1, mergeBranches: ['config:ch.gameBranch'], milestones: [] }), 'p')!;
    assert.deepEqual(JSON.parse(serializeRoadmapDocument(doc)).mergeBranches, ['config:ch.gameBranch']);
  });
});
