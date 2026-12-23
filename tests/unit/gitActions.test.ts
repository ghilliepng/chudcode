// @timeout 180
// Isolated tests for native Git actions & GitHub PR workflow (local bare repos + mocked gh only).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  canPushBranchInMode,
  derivePrDisplayState,
  isProtectedBranch,
  parseGitHubRepoSlug,
  resolveGitActionControls,
  sanitizeGitOutput,
  sanitizeRemoteUrl,
  type GitPullRequestInfo,
} from '../../shared/gitActions';
import { getGitInfo, gitCommit } from '../../electron/gitService';
import {
  createPullRequest,
  getBranchPrStatus,
  previewGitAction,
  pushFeatureBranch,
  type CommandOutput,
  type GitActionsRunnerDeps,
} from '../../electron/gitActions';
import { tempDir } from '../helpers/tmp';

const execFileAsync = promisify(execFile);
const AUTHOR = ['-c', 'user.name=Test User', '-c', 'user.email=test@example.org'];

async function runRealGit(cwd: string, args: string[]): Promise<CommandOutput> {
  const res = await execFileAsync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    windowsHide: true,
    timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
}

async function setupRepoWithBareOrigin(defaultBranch = 'master') {
  const dir = tempDir('git-actions');
  const bare = path.join(dir, 'origin.git');
  const repo = path.join(dir, 'repo');
  const wt = path.join(repo, '.claude', 'worktrees', 'feat-task');

  await runRealGit(dir, ['init', '--bare', '-b', defaultBranch, bare]);
  await runRealGit(dir, ['init', '-b', defaultBranch, repo]);
  await runRealGit(repo, ['config', 'user.name', 'Test User']);
  await runRealGit(repo, ['config', 'user.email', 'test@example.org']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n');
  await runRealGit(repo, [...AUTHOR, 'add', 'README.md']);
  await runRealGit(repo, [...AUTHOR, 'commit', '-m', 'initial commit']);
  await runRealGit(repo, ['remote', 'add', 'origin', bare]);
  await runRealGit(repo, ['push', '-u', 'origin', defaultBranch]);
  await runRealGit(repo, ['remote', 'set-head', 'origin', defaultBranch]);

  const baseSha = (await runRealGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();
  await runRealGit(repo, ['worktree', 'add', '-b', 'feat/spindle-widget', wt, baseSha]);
  fs.writeFileSync(path.join(wt, 'widget.ts'), 'export const widget = 1;\n');
  await runRealGit(wt, [...AUTHOR, 'add', 'widget.ts']);
  await runRealGit(wt, [...AUTHOR, 'commit', '-m', 'Add spindle widget']);
  const featureSha = (await runRealGit(wt, ['rev-parse', 'HEAD'])).stdout.trim();

  return { dir, bare, repo, wt, baseSha, featureSha };
}

describe('shared/gitActions safety & sanitization helpers', () => {
  it('detects protected and default branches reliably', () => {
    assert.equal(isProtectedBranch('master', 'master'), true);
    assert.equal(isProtectedBranch('main', 'master'), true);
    assert.equal(isProtectedBranch('production', 'master'), true);
    assert.equal(isProtectedBranch('HEAD', 'master'), true);
    assert.equal(isProtectedBranch('', 'master'), true);
    assert.equal(isProtectedBranch('trunk', 'trunk'), true);
    assert.equal(isProtectedBranch('feat/spindle-widget', 'master'), false);
    assert.equal(isProtectedBranch('chud/roadmap-123', 'master'), false);
  });

  it('distinguishes Solo vs Collaborative PR push policy for default/protected branches', () => {
    // Collaborative PR mode (e.g. Spindle): blocks master, main, production, custom default branch
    assert.equal(canPushBranchInMode('master', 'master', 'collaborative-pr').allowed, false);
    assert.equal(canPushBranchInMode('main', 'main', 'collaborative-pr').allowed, false);
    assert.equal(canPushBranchInMode('trunk', 'trunk', 'collaborative-pr').allowed, false);
    assert.equal(canPushBranchInMode('feat/spindle-widget', 'master', 'collaborative-pr').allowed, true);

    // Solo mode (e.g. personal Chud Code): permits default branch with explicit warning flag, still blocks detached/non-default production
    const soloMain = canPushBranchInMode('main', 'main', 'solo');
    assert.equal(soloMain.allowed, true);
    assert.equal(soloMain.isDefaultBranchPush, true);
    assert.equal(canPushBranchInMode('master', 'master', 'solo').allowed, true);
    assert.equal(canPushBranchInMode('production', 'main', 'solo').allowed, false);
    assert.equal(canPushBranchInMode('HEAD', 'main', 'solo').allowed, false);
    const soloFeat = canPushBranchInMode('feat/ui', 'main', 'solo');
    assert.equal(soloFeat.allowed, true);
    assert.equal(soloFeat.isDefaultBranchPush, false);
  });

  it('resolves compact Environment Git controls cleanly for Collaborative PR vs Solo mode', () => {
    const sha1 = '1'.repeat(40);
    const sha2 = '2'.repeat(40);
    const openPr: GitPullRequestInfo = {
      number: 42,
      url: 'https://github.com/friend/spindle/pull/42',
      title: 'Add spindle widget',
      state: 'open',
      isDraft: false,
      displayState: 'open',
      headRefName: 'feat/spindle-widget',
      baseRefName: 'master',
      headRefOid: sha1,
    };

    // Collaborative PR: feature branch with commits, no open PR, clean -> Create PR only (no generic Push, no Commit)
    const prNoOpen = resolveGitActionControls({
      workflowMode: 'collaborative-pr',
      gitInfo: {
        isRepo: true,
        branch: 'feat/spindle-widget',
        defaultBranch: 'master',
        isProtectedBranch: false,
        hasRemote: true,
        commitsAheadOfBase: 2,
        headFull: sha1,
        changedFiles: [],
      },
      activePr: null,
    });
    assert.equal(prNoOpen.showPush, false);
    assert.equal(prNoOpen.showCommit, false);
    assert.equal(prNoOpen.showCreatePr, true);
    assert.equal(prNoOpen.showUpdatePr, false);
    assert.equal(prNoOpen.showPrBadge, false);

    // Collaborative PR: open PR already synced with remote head -> PR badge only (no Push, no Update PR, no Create PR)
    const prSynced = resolveGitActionControls({
      workflowMode: 'collaborative-pr',
      gitInfo: {
        isRepo: true,
        branch: 'feat/spindle-widget',
        defaultBranch: 'master',
        isProtectedBranch: false,
        hasRemote: true,
        upstream: 'origin/feat/spindle-widget',
        ahead: 0,
        behind: 0,
        commitsAheadOfBase: 1,
        headFull: sha1,
        changedFiles: [],
      },
      activePr: openPr,
    });
    assert.equal(prSynced.showPrBadge, true);
    assert.equal(prSynced.showPush, false);
    assert.equal(prSynced.showUpdatePr, false);
    assert.equal(prSynced.showCreatePr, false);
    assert.equal(prSynced.showCommit, false);

    // Collaborative PR: open PR with new local commits ahead of remote PR head + dirty file -> Commit + PR badge + Update PR (no generic Push)
    const prAhead = resolveGitActionControls({
      workflowMode: 'collaborative-pr',
      gitInfo: {
        isRepo: true,
        branch: 'feat/spindle-widget',
        defaultBranch: 'master',
        isProtectedBranch: false,
        hasRemote: true,
        upstream: 'origin/feat/spindle-widget',
        ahead: 1,
        behind: 0,
        commitsAheadOfBase: 2,
        headFull: sha2,
        changedFiles: [{ path: 'a.ts', status: 'M', staged: false }],
      },
      activePr: openPr,
    });
    assert.equal(prAhead.showCommit, true);
    assert.equal(prAhead.showPrBadge, true);
    assert.equal(prAhead.showUpdatePr, true);
    assert.equal(prAhead.showPush, false);
    assert.equal(prAhead.showCreatePr, false);

    // Collaborative PR: open PR only behind remote -> do not offer Update PR
    const prBehindOnly = resolveGitActionControls({
      workflowMode: 'collaborative-pr',
      gitInfo: {
        isRepo: true,
        branch: 'feat/spindle-widget',
        defaultBranch: 'master',
        isProtectedBranch: false,
        hasRemote: true,
        upstream: 'origin/feat/spindle-widget',
        ahead: 0,
        behind: 2,
        headFull: sha2,
        changedFiles: [],
      },
      activePr: openPr,
    });
    assert.equal(prBehindOnly.showUpdatePr, false);
    assert.equal(prBehindOnly.showPush, false);

    // Collaborative PR: master with dirty files -> Commit + Protected badge, never Push/Create PR/Update PR
    const prMaster = resolveGitActionControls({
      workflowMode: 'collaborative-pr',
      gitInfo: {
        isRepo: true,
        branch: 'master',
        defaultBranch: 'master',
        isProtectedBranch: true,
        hasRemote: true,
        upstream: 'origin/master',
        ahead: 1,
        changedFiles: [{ path: 'a.ts', status: 'M', staged: false }],
      },
      activePr: null,
    });
    assert.equal(prMaster.showCommit, true);
    assert.equal(prMaster.showProtectedBadge, true);
    assert.equal(prMaster.showPush, false);
    assert.equal(prMaster.showCreatePr, false);
    assert.equal(prMaster.showUpdatePr, false);

    // Solo mode: main with 6 ahead + uncommitted files -> separate Commit and Push, no Protected badge, no self-PR
    const soloMain = resolveGitActionControls({
      workflowMode: 'solo',
      gitInfo: {
        isRepo: true,
        branch: 'main',
        defaultBranch: 'main',
        isProtectedBranch: true,
        hasRemote: true,
        upstream: 'origin/main',
        ahead: 6,
        changedFiles: [{ path: 'a.ts', status: 'M', staged: false }],
      },
      activePr: null,
    });
    assert.equal(soloMain.showCommit, true);
    assert.equal(soloMain.showPush, true);
    assert.equal(soloMain.showProtectedBadge, false);
    assert.equal(soloMain.showCreatePr, false);
    assert.equal(soloMain.showUpdatePr, false);
  });

  it('sanitizes embedded credentials and GitHub tokens from URLs and CLI output', () => {
    assert.equal(
      sanitizeRemoteUrl('https://alice:ghp_secret1234567890@github.com/org/spindle.git'),
      'https://github.com/org/spindle.git'
    );
    const cleaned = sanitizeGitOutput(
      'fatal: https://x-access-token:ghp_1234567890abcdef@github.com/org/repo.git failed with github_pat_abcdef1234567890'
    );
    assert.ok(!cleaned.includes('ghp_1234567890abcdef'));
    assert.ok(!cleaned.includes('github_pat_abcdef1234567890'));
    assert.match(cleaned, /\[redacted-token\]/);
  });

  it('parses GitHub repo slugs and derives PR display states', () => {
    assert.equal(parseGitHubRepoSlug('https://github.com/friend/spindle.git'), 'friend/spindle');
    assert.equal(parseGitHubRepoSlug('git@github.com:friend/spindle.git'), 'friend/spindle');
    assert.equal(parseGitHubRepoSlug('https://gitlab.com/friend/spindle.git'), null);

    assert.equal(derivePrDisplayState({ state: 'OPEN', isDraft: true }), 'draft');
    assert.equal(derivePrDisplayState({ state: 'OPEN', isDraft: false, reviewDecision: 'REVIEW_REQUIRED' }), 'open');
    assert.equal(derivePrDisplayState({ state: 'OPEN', isDraft: false, reviewDecision: 'CHANGES_REQUESTED' }), 'changes_requested');
    assert.equal(derivePrDisplayState({ state: 'OPEN', isDraft: false, reviewDecision: 'APPROVED' }), 'approved');
    assert.equal(derivePrDisplayState({ state: 'MERGED', isDraft: false }), 'merged');
    assert.equal(derivePrDisplayState({ state: 'CLOSED', isDraft: false }), 'closed');
  });
});

describe('getGitInfo & gitCommit on worktrees and hooks', () => {
  it('resolves worktree branch, default branch, protected flag, and ahead count', async () => {
    const { repo, wt, featureSha } = await setupRepoWithBareOrigin('master');

    const mainInfo = await getGitInfo(repo);
    assert.equal(mainInfo.isRepo, true);
    assert.equal(mainInfo.branch, 'master');
    assert.equal(mainInfo.isWorktree, false);
    assert.equal(mainInfo.defaultBranch, 'master');
    assert.equal(mainInfo.isProtectedBranch, true);
    assert.equal(mainInfo.upstream, 'origin/master');

    const wtInfo = await getGitInfo(wt);
    assert.equal(wtInfo.isRepo, true);
    assert.equal(wtInfo.branch, 'feat/spindle-widget');
    assert.equal(wtInfo.headFull, featureSha);
    assert.equal(wtInfo.isWorktree, true);
    assert.equal(wtInfo.defaultBranch, 'master');
    assert.equal(wtInfo.isProtectedBranch, false);
    assert.equal(wtInfo.commitsAheadOfBase, 1);
  });

  it('preserves repository pre-commit hooks instead of bypassing with --no-verify', async () => {
    const { repo, wt } = await setupRepoWithBareOrigin('master');
    const hooksDir = path.join(repo, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookFile = path.join(hooksDir, 'pre-commit');
    fs.writeFileSync(hookFile, '#!/bin/sh\necho "pre-commit blocked by test hook" >&2\nexit 1\n', { mode: 0o755 });

    fs.writeFileSync(path.join(wt, 'widget.ts'), 'export const widget = 2;\n');
    const res = await gitCommit(wt, 'Should fail pre-commit hook');
    assert.equal(res.ok, false);
    assert.match(res.output, /pre-commit blocked by test hook/i);
  });

  it('preserves repository pre-push hooks when pushing a feature branch', async () => {
    const { repo, wt, featureSha } = await setupRepoWithBareOrigin('master');
    const hooksDir = path.join(repo, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookFile = path.join(hooksDir, 'pre-push');
    fs.writeFileSync(hookFile, '#!/bin/sh\necho "pre-push blocked by test hook" >&2\nexit 1\n', { mode: 0o755 });

    const res = await pushFeatureBranch(
      { cwd: wt, expectedHeadBranch: 'feat/spindle-widget', expectedHeadSha: featureSha, confirmed: true },
      { runGit: runRealGit, runGh: async () => ({ stdout: '[]', stderr: '' }) }
    );
    assert.equal(res.ok, false);
    assert.equal(res.errorKind, 'hook_rejected');
    assert.match(res.error || '', /pre-push blocked by test hook/i);
  });
});

describe('pushFeatureBranch & createPullRequest safety invariants', () => {
  it('blocks pushing or creating a PR from protected/default branch (master) in Collaborative PR mode', async () => {
    const { bare, repo, baseSha } = await setupRepoWithBareOrigin('master');
    const ghCalls: string[][] = [];
    const deps: GitActionsRunnerDeps = {
      runGit: runRealGit,
      runGh: async (_cwd, args) => {
        ghCalls.push(args);
        return { stdout: '[]', stderr: '' };
      },
    };

    // Add a local commit on master so it is ahead of origin/master
    fs.writeFileSync(path.join(repo, 'README.md'), 'local change on master\n');
    await runRealGit(repo, [...AUTHOR, 'add', 'README.md']);
    await runRealGit(repo, [...AUTHOR, 'commit', '-m', 'Unpushed master commit']);
    const aheadSha = (await runRealGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();

    const pushPreview = await previewGitAction({ cwd: repo, mode: 'push', workflowMode: 'collaborative-pr' }, deps);
    assert.equal(pushPreview.ok, true);
    assert.equal(pushPreview.isProtectedBranch, true);
    assert.equal(pushPreview.canProceed, false);
    assert.equal(pushPreview.errorKind, 'protected_branch');

    const prPreview = await previewGitAction({ cwd: repo, mode: 'create-pr', workflowMode: 'collaborative-pr' }, deps);
    assert.equal(prPreview.canProceed, false);
    assert.equal(prPreview.errorKind, 'protected_branch');

    // Even with confirmed + allowDefaultBranchPush, Collaborative PR mode hard-blocks master push
    const pushRes = await pushFeatureBranch(
      {
        cwd: repo,
        expectedHeadBranch: 'master',
        expectedHeadSha: aheadSha,
        allowDefaultBranchPush: true,
        workflowMode: 'collaborative-pr',
        confirmed: true,
      },
      deps
    );
    assert.equal(pushRes.ok, false);
    assert.equal(pushRes.errorKind, 'protected_branch');
    assert.equal((await runRealGit(bare, ['rev-parse', 'refs/heads/master'])).stdout.trim(), baseSha);

    const prRes = await createPullRequest(
      {
        cwd: repo,
        expectedHeadBranch: 'master',
        expectedHeadSha: aheadSha,
        baseBranch: 'master',
        title: 'Do not allow',
        body: '',
        confirmed: true,
      },
      deps
    );
    assert.equal(prRes.ok, false);
    assert.equal(prRes.errorKind, 'protected_branch');
    assert.equal(ghCalls.length, 0);
  });

  it('permits explicit confirmed fast-forward push to main in Solo mode while keeping Commit local-only and blocking self-PR', async () => {
    const { bare, repo, baseSha } = await setupRepoWithBareOrigin('main');
    const gitCalls: string[][] = [];
    const deps: GitActionsRunnerDeps = {
      runGit: async (cwd, args) => {
        gitCalls.push(args);
        return runRealGit(cwd, args);
      },
      runGh: async () => ({ stdout: '[]', stderr: '' }),
    };

    // Local commit stays local-only and does NOT touch origin/main
    fs.writeFileSync(path.join(repo, 'local.txt'), 'committed locally\n');
    const commitRes = await gitCommit(repo, 'Local solo commit on main');
    assert.equal(commitRes.ok, true);
    const localMainSha = (await runRealGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();
    assert.equal(
      (await runRealGit(bare, ['rev-parse', 'refs/heads/main'])).stdout.trim(),
      baseSha,
      'gitCommit must stay local-only and never auto-push'
    );

    // Also leave an uncommitted dirty file in the worktree
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'still editing\n');

    // Solo push preview succeeds with default-branch flag and dirty-files warning
    const pushPreview = await previewGitAction({ cwd: repo, mode: 'push', workflowMode: 'solo' }, deps);
    assert.equal(pushPreview.ok, true);
    assert.equal(pushPreview.canProceed, true);
    assert.equal(pushPreview.isDefaultBranchPush, true);
    assert.equal(pushPreview.aheadOfUpstream, 1);
    assert.equal(pushPreview.dirtyCount, 1);
    assert.ok(pushPreview.warnings.some((w) => /uncommitted/i.test(w)));

    // Solo Create PR from main into itself is still blocked
    const prPreview = await previewGitAction({ cwd: repo, mode: 'create-pr', workflowMode: 'solo' }, deps);
    assert.equal(prPreview.canProceed, false);
    assert.equal(prPreview.errorKind, 'protected_branch');

    // Pushing main without allowDefaultBranchPush is rejected
    const missingFlag = await pushFeatureBranch(
      { cwd: repo, expectedHeadBranch: 'main', expectedHeadSha: localMainSha, workflowMode: 'solo', confirmed: true },
      deps
    );
    assert.equal(missingFlag.ok, false);
    assert.equal(missingFlag.errorKind, 'confirmation_required');

    // Explicit confirmed push in Solo mode succeeds fast-forward and never uses force flags or --no-verify
    const pushed = await pushFeatureBranch(
      {
        cwd: repo,
        expectedHeadBranch: 'main',
        expectedHeadSha: localMainSha,
        allowDefaultBranchPush: true,
        workflowMode: 'solo',
        confirmed: true,
      },
      deps
    );
    assert.equal(pushed.ok, true);
    assert.equal(pushed.branch, 'main');
    assert.equal((await runRealGit(bare, ['rev-parse', 'refs/heads/main'])).stdout.trim(), localMainSha);
    assert.equal(fs.readFileSync(path.join(repo, 'dirty.txt'), 'utf8'), 'still editing\n');
    for (const args of gitCalls) {
      assert.ok(!args.includes('--force') && !args.includes('-f') && !args.includes('--force-with-lease') && !args.includes('--no-verify'));
    }

    // Even in Solo mode, non-fast-forward divergence on main is rejected cleanly (no force push)
    const otherDir = tempDir('solo-diverge');
    await runRealGit(otherDir, ['clone', bare, 'clone']);
    const clone = path.join(otherDir, 'clone');
    await runRealGit(clone, ['config', 'user.name', 'Other']);
    await runRealGit(clone, ['config', 'user.email', 'other@example.org']);
    fs.writeFileSync(path.join(clone, 'remote.txt'), 'remote\n');
    await runRealGit(clone, ['add', 'remote.txt']);
    await runRealGit(clone, ['commit', '-m', 'Remote main commit']);
    await runRealGit(clone, ['push', 'origin', 'main']);

    fs.writeFileSync(path.join(repo, 'local2.txt'), 'local2\n');
    await runRealGit(repo, ['add', 'local2.txt']);
    await runRealGit(repo, ['commit', '-m', 'Diverged local main commit']);
    const divergedSha = (await runRealGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();

    const rejected = await pushFeatureBranch(
      {
        cwd: repo,
        expectedHeadBranch: 'main',
        expectedHeadSha: divergedSha,
        allowDefaultBranchPush: true,
        workflowMode: 'solo',
        confirmed: true,
      },
      deps
    );
    assert.equal(rejected.ok, false);
    assert.equal(rejected.errorKind, 'non_fast_forward');
  });

  it('requires explicit confirmation and rejects stale HEAD SHA', async () => {
    const { wt, featureSha } = await setupRepoWithBareOrigin('master');
    const deps: GitActionsRunnerDeps = {
      runGit: runRealGit,
      runGh: async () => ({ stdout: '[]', stderr: '' }),
    };

    const unconfirmed = await pushFeatureBranch(
      { cwd: wt, expectedHeadBranch: 'feat/spindle-widget', expectedHeadSha: featureSha, confirmed: false },
      deps
    );
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.errorKind, 'confirmation_required');

    const stale = await pushFeatureBranch(
      { cwd: wt, expectedHeadBranch: 'feat/spindle-widget', expectedHeadSha: 'a'.repeat(40), confirmed: true },
      deps
    );
    assert.equal(stale.ok, false);
    assert.equal(stale.errorKind, 'head_changed');
  });

  it('never force-pushes when remote diverged (rejects non-fast-forward cleanly)', async () => {
    const { bare, wt, baseSha, featureSha } = await setupRepoWithBareOrigin('master');
    const gitCalls: string[][] = [];
    const deps: GitActionsRunnerDeps = {
      runGit: async (cwd, args) => {
        gitCalls.push(args);
        return runRealGit(cwd, args);
      },
      runGh: async () => ({ stdout: '[]', stderr: '' }),
    };

    // Simulate another commit already pushed to origin/feat/spindle-widget
    const otherDir = tempDir('other-clone');
    await runRealGit(otherDir, ['clone', bare, 'clone']);
    const clone = path.join(otherDir, 'clone');
    await runRealGit(clone, ['checkout', '-b', 'feat/spindle-widget', baseSha]);
    fs.writeFileSync(path.join(clone, 'conflict.txt'), 'remote commit\n');
    await runRealGit(clone, [...AUTHOR, 'add', 'conflict.txt']);
    await runRealGit(clone, [...AUTHOR, 'commit', '-m', 'remote diverged commit']);
    await runRealGit(clone, ['push', 'origin', 'feat/spindle-widget']);

    const pushRes = await pushFeatureBranch(
      { cwd: wt, expectedHeadBranch: 'feat/spindle-widget', expectedHeadSha: featureSha, confirmed: true },
      deps
    );
    assert.equal(pushRes.ok, false);
    assert.equal(pushRes.errorKind, 'non_fast_forward');
    assert.match(pushRes.error || '', /force-push is disabled/i);
    // Verify no git push call ever passed force flags or --no-verify
    for (const args of gitCalls) {
      assert.ok(!args.includes('--force') && !args.includes('-f') && !args.includes('--force-with-lease') && !args.includes('--no-verify'));
    }
  });

  it('pushes feature branch, creates PR once, and avoids duplicate PRs on subsequent calls', async () => {
    const { bare, wt, featureSha } = await setupRepoWithBareOrigin('master');
    let createdCount = 0;
    let existingPr: Record<string, unknown> | null = null;

    const deps: GitActionsRunnerDeps = {
      runGit: runRealGit,
      runGh: async (_cwd, args) => {
        if (args[0] === 'pr' && args[1] === 'list') {
          return { stdout: JSON.stringify(existingPr ? [existingPr] : []), stderr: '' };
        }
        if (args[0] === 'pr' && args[1] === 'create') {
          createdCount++;
          const isDraft = args.includes('--draft');
          existingPr = {
            number: 42,
            url: 'https://github.com/friend/spindle/pull/42',
            title: 'Add spindle widget',
            state: 'OPEN',
            isDraft,
            reviewDecision: 'REVIEW_REQUIRED',
            headRefName: 'feat/spindle-widget',
            baseRefName: 'master',
            headRefOid: featureSha,
            updatedAt: '2026-12-23T18:00:00Z',
          };
          return { stdout: 'https://github.com/friend/spindle/pull/42\n', stderr: '' };
        }
        if (args[0] === 'pr' && args[1] === 'view') {
          return { stdout: JSON.stringify(existingPr), stderr: '' };
        }
        throw new Error('Unexpected gh call: ' + args.join(' '));
      },
    };

    const preview = await previewGitAction({ cwd: wt, mode: 'create-pr' }, deps);
    assert.equal(preview.canProceed, true);
    assert.equal(preview.headBranch, 'feat/spindle-widget');
    assert.equal(preview.baseBranch, 'master');
    assert.equal(preview.existingPr, null);

    const first = await createPullRequest(
      {
        cwd: wt,
        expectedHeadBranch: 'feat/spindle-widget',
        expectedHeadSha: featureSha,
        baseBranch: 'master',
        title: 'Add spindle widget',
        body: 'Summary of changes',
        draft: true,
        confirmed: true,
      },
      deps
    );
    assert.equal(first.ok, true);
    assert.equal(first.pushed, true);
    assert.equal(first.alreadyExisted, undefined);
    assert.equal(first.pr?.number, 42);
    assert.equal(first.pr?.displayState, 'draft');
    assert.equal(createdCount, 1);

    // Verify commit landed on bare origin's feature branch, NOT on master
    const remoteFeature = (await runRealGit(bare, ['rev-parse', 'refs/heads/feat/spindle-widget'])).stdout.trim();
    const remoteMaster = (await runRealGit(bare, ['rev-parse', 'refs/heads/master'])).stdout.trim();
    assert.equal(remoteFeature, featureSha);
    assert.notEqual(remoteMaster, featureSha);

    // Make a second commit on the feature branch and call createPullRequest again: must push without duplicating PR
    fs.writeFileSync(path.join(wt, 'widget.ts'), 'export const widget = 2;\n');
    await runRealGit(wt, [...AUTHOR, 'add', 'widget.ts']);
    await runRealGit(wt, [...AUTHOR, 'commit', '-m', 'Address review comment']);
    const secondSha = (await runRealGit(wt, ['rev-parse', 'HEAD'])).stdout.trim();
    if (existingPr) existingPr.headRefOid = secondSha;

    const second = await createPullRequest(
      {
        cwd: wt,
        expectedHeadBranch: 'feat/spindle-widget',
        expectedHeadSha: secondSha,
        baseBranch: 'master',
        title: 'Add spindle widget',
        body: 'Summary of changes',
        confirmed: true,
      },
      deps
    );
    assert.equal(second.ok, true);
    assert.equal(second.alreadyExisted, true);
    assert.equal(second.pushed, true);
    assert.equal(second.pr?.number, 42);
    assert.equal(createdCount, 1, 'must never call gh pr create a second time for an open PR');
  });

  it('classifies missing gh binary and unauthenticated gh sessions clearly', async () => {
    const { wt } = await setupRepoWithBareOrigin('master');

    const missingRes = await getBranchPrStatus(wt, {
      runGit: runRealGit,
      runGh: async () => {
        const err = new Error('spawn gh ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      },
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.ghAvailable, false);
    assert.equal(missingRes.errorKind, 'gh_missing');

    const unauthRes = await getBranchPrStatus(wt, {
      runGit: runRealGit,
      runGh: async () => {
        throw { stderr: 'To get started with GitHub CLI, please run:  gh auth login' };
      },
    });
    assert.equal(unauthRes.ok, false);
    assert.equal(unauthRes.ghAvailable, true);
    assert.equal(unauthRes.ghAuthenticated, false);
    assert.equal(unauthRes.errorKind, 'gh_unauthenticated');
    assert.match(unauthRes.error || '', /gh auth login/i);
  });

  it('enforces scoped verified Update PR in Collaborative PR mode and blocks standalone generic Push', async () => {
    const { bare, wt, baseSha, featureSha } = await setupRepoWithBareOrigin('master');
    let openPr: Record<string, unknown> | null = null;
    const gitCalls: string[][] = [];

    const deps: GitActionsRunnerDeps = {
      runGit: async (cwd, args) => {
        gitCalls.push(args);
        return runRealGit(cwd, args);
      },
      runGh: async (_cwd, args) => {
        if (args[0] === 'pr' && args[1] === 'list') {
          return { stdout: JSON.stringify(openPr ? [openPr] : []), stderr: '' };
        }
        throw new Error('Unexpected gh call: ' + args.join(' '));
      },
    };

    // Collaborative PR mode blocks generic standalone Push preview and Update PR when no open PR exists
    const standalonePushPreview = await previewGitAction(
      { cwd: wt, mode: 'push', workflowMode: 'collaborative-pr' },
      deps
    );
    assert.equal(standalonePushPreview.canProceed, false);
    assert.equal(standalonePushPreview.errorKind, 'pr_not_found');

    const missingPrPreview = await previewGitAction(
      { cwd: wt, mode: 'update-pr', workflowMode: 'collaborative-pr' },
      deps
    );
    assert.equal(missingPrPreview.canProceed, false);
    assert.equal(missingPrPreview.errorKind, 'pr_not_found');

    const missingPrPush = await pushFeatureBranch(
      {
        cwd: wt,
        expectedHeadBranch: 'feat/spindle-widget',
        expectedHeadSha: featureSha,
        requireOpenPr: true,
        workflowMode: 'collaborative-pr',
        confirmed: true,
      },
      deps
    );
    assert.equal(missingPrPush.ok, false);
    assert.equal(missingPrPush.errorKind, 'pr_not_found');

    // Now simulate existing open PR #42 at featureSha and a new local commit ahead of it
    await runRealGit(wt, ['push', '-u', 'origin', 'feat/spindle-widget']);
    openPr = {
      number: 42,
      url: 'https://github.com/friend/spindle/pull/42',
      title: 'Add spindle widget',
      state: 'OPEN',
      isDraft: false,
      reviewDecision: 'REVIEW_REQUIRED',
      headRefName: 'feat/spindle-widget',
      baseRefName: 'master',
      headRefOid: featureSha,
      updatedAt: '2026-12-23T18:30:00Z',
    };

    fs.writeFileSync(path.join(wt, 'widget.ts'), 'export const widget = 99;\n');
    await runRealGit(wt, ['add', 'widget.ts']);
    await runRealGit(wt, ['commit', '-m', 'Update widget for PR review']);
    const updatedSha = (await runRealGit(wt, ['rev-parse', 'HEAD'])).stdout.trim();

    const updatePreview = await previewGitAction(
      { cwd: wt, mode: 'update-pr', workflowMode: 'collaborative-pr' },
      deps
    );
    assert.equal(updatePreview.canProceed, true);
    assert.equal(updatePreview.existingPr?.number, 42);
    assert.equal(updatePreview.aheadOfUpstream, 1);

    // Mismatched PR number is rejected before pushing
    const wrongPr = await pushFeatureBranch(
      {
        cwd: wt,
        expectedHeadBranch: 'feat/spindle-widget',
        expectedHeadSha: updatedSha,
        requireOpenPr: true,
        expectedPrNumber: 999,
        expectedPrUrl: 'https://github.com/friend/spindle/pull/42',
        workflowMode: 'collaborative-pr',
        confirmed: true,
      },
      deps
    );
    assert.equal(wrongPr.ok, false);
    assert.equal(wrongPr.errorKind, 'pr_mismatch');
    assert.equal((await runRealGit(bare, ['rev-parse', 'refs/heads/feat/spindle-widget'])).stdout.trim(), featureSha);

    // Exact verified Update PR succeeds fast-forward without touching master or force-pushing
    const updated = await pushFeatureBranch(
      {
        cwd: wt,
        expectedHeadBranch: 'feat/spindle-widget',
        expectedHeadSha: updatedSha,
        requireOpenPr: true,
        expectedPrNumber: 42,
        expectedPrUrl: 'https://github.com/friend/spindle/pull/42',
        workflowMode: 'collaborative-pr',
        confirmed: true,
      },
      deps
    );
    assert.equal(updated.ok, true);
    assert.equal(updated.pr?.number, 42);
    assert.equal(updated.pr?.headRefOid, updatedSha);
    assert.equal((await runRealGit(bare, ['rev-parse', 'refs/heads/feat/spindle-widget'])).stdout.trim(), updatedSha);
    assert.equal((await runRealGit(bare, ['rev-parse', 'refs/heads/master'])).stdout.trim(), baseSha);
    for (const args of gitCalls) {
      assert.ok(!args.includes('--force') && !args.includes('-f') && !args.includes('--force-with-lease') && !args.includes('--no-verify'));
    }
  });
});
