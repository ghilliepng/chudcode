/**
 * Native Git actions (safe feature-branch push, pre-flight preview, GitHub PR lookup & creation).
 *
 * Security & safety guarantees:
 * - Resolves repo/branch from the actual working tree (including linked worktrees).
 * - Hard-blocks pushes and PR creation from protected/default branches (e.g. master, main, production).
 * - Never force-pushes (no --force, --force-with-lease, -f, or '+' refspec).
 * - Preserves Git hooks (never passes --no-verify or overrides core.hooksPath).
 * - Requires explicit owner confirmation (`confirmed === true`) and verifies HEAD branch + SHA match
 *   what was confirmed before pushing or creating a PR.
 * - Prevents duplicate PRs by checking existing open PRs for the head branch and serializing concurrent
 *   PR creations per (repo, branch).
 * - Uses existing GitHub CLI (`gh`) auth without exposing or storing tokens, sanitizing all output.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import {
  canPushBranchInMode,
  derivePrDisplayState,
  isProtectedBranch,
  isSafeGitBranchName,
  isValidPrUrl,
  parseGitHubRepoSlug,
  sanitizeGitOutput,
  sanitizeRemoteUrl,
  type GitActionErrorKind,
  type GitActionPreviewRequest,
  type GitActionPreviewResult,
  type GitCreatePrRequest,
  type GitCreatePrResult,
  type GitPrLookupResult,
  type GitPullRequestInfo,
  type GitPushRequest,
  type GitPushResult,
  type ProjectGitWorkflowMode,
} from '../shared/gitActions';
import { getGitInfo } from './gitService';

const execFileAsync = promisify(execFile);

const SAFE_GIT_PREFIX = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false'];
const GIT_TIMEOUT_MS = 60_000;
const GH_TIMEOUT_MS = 45_000;

export interface CommandOutput {
  stdout: string;
  stderr: string;
}

export interface GitActionsRunnerDeps {
  runGit: (cwd: string, args: string[]) => Promise<CommandOutput>;
  runGh: (cwd: string, args: string[]) => Promise<CommandOutput>;
}

export interface TaskPrContext {
  id: string;
  title: string;
  summary: string;
  acceptance: readonly string[];
  reviewedCommit?: string;
}

const defaultDeps: GitActionsRunnerDeps = {
  async runGit(cwd, args) {
    const res = await execFileAsync('git', [...SAFE_GIT_PREFIX, ...args], {
      cwd,
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
  },
  async runGh(cwd, args) {
    const res = await execFileAsync('gh', args, {
      cwd,
      windowsHide: true,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
    });
    return { stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
  },
};

function errorText(err: unknown): string {
  const e = err as { stderr?: string; stdout?: string; message?: string; code?: unknown };
  const combined = [e?.stderr, e?.stdout, e?.message].filter(Boolean).join('\n');
  return sanitizeGitOutput(combined);
}

function classifyGhError(err: unknown): { kind: GitActionErrorKind; message: string; ghAvailable: boolean; ghAuthenticated: boolean } {
  const e = err as { code?: unknown };
  const raw = errorText(err);
  const lower = raw.toLowerCase();
  if (e?.code === 'ENOENT' || lower.includes('enoent') || lower.includes('not recognized as an internal or external command')) {
    return {
      kind: 'gh_missing',
      message: "GitHub CLI ('gh') is not installed or not in PATH. Install it and run 'gh auth login'.",
      ghAvailable: false,
      ghAuthenticated: false,
    };
  }
  if (
    lower.includes('not logged into') ||
    lower.includes('gh auth login') ||
    lower.includes('authentication failed') ||
    lower.includes('http 401') ||
    lower.includes('bad credentials') ||
    lower.includes('to get started with github cli')
  ) {
    return {
      kind: 'gh_unauthenticated',
      message: "GitHub CLI is not authenticated. Run 'gh auth login' in your terminal and retry.",
      ghAvailable: true,
      ghAuthenticated: false,
    };
  }
  if (lower.includes('no git remotes found') || lower.includes('none of the git remotes')) {
    return {
      kind: 'no_remote',
      message: 'No GitHub remote is configured for this repository.',
      ghAvailable: true,
      ghAuthenticated: true,
    };
  }
  if (lower.includes('could not resolve host') || lower.includes('network') || lower.includes('timed out') || lower.includes('dial tcp')) {
    return {
      kind: 'network',
      message: raw || 'Could not reach GitHub. Check your network connection and retry.',
      ghAvailable: true,
      ghAuthenticated: true,
    };
  }
  return {
    kind: 'unknown',
    message: raw || 'GitHub CLI command failed.',
    ghAvailable: true,
    ghAuthenticated: true,
  };
}

function classifyPushError(err: unknown): { kind: GitActionErrorKind; message: string } {
  const raw = errorText(err);
  const lower = raw.toLowerCase();
  if (
    lower.includes('non-fast-forward') ||
    lower.includes('[rejected]') ||
    lower.includes('fetch first') ||
    lower.includes('updates were rejected')
  ) {
    return {
      kind: 'non_fast_forward',
      message:
        'Push rejected (non-fast-forward). Force-push is disabled in Chud Code — pull/rebase the remote branch locally and retry.',
    };
  }
  if (lower.includes('hook declined') || lower.includes('pre-push') || lower.includes('remote rejected')) {
    return {
      kind: 'hook_rejected',
      message: raw || 'Push was rejected by a Git hook.',
    };
  }
  if (lower.includes('authentication failed') || lower.includes('could not read username') || lower.includes('permission denied')) {
    return {
      kind: 'gh_unauthenticated',
      message: raw || 'Git authentication failed. Verify your Git/GitHub CLI credentials and retry.',
    };
  }
  if (lower.includes('could not resolve host') || lower.includes('timed out')) {
    return {
      kind: 'network',
      message: raw || 'Could not reach remote origin.',
    };
  }
  return { kind: 'unknown', message: raw || 'Git push failed.' };
}

interface RawGhPr {
  number?: unknown;
  url?: unknown;
  title?: unknown;
  state?: unknown;
  isDraft?: unknown;
  reviewDecision?: unknown;
  headRefName?: unknown;
  baseRefName?: unknown;
  headRefOid?: unknown;
  mergeStateStatus?: unknown;
  updatedAt?: unknown;
}

const PR_JSON_FIELDS = 'number,url,title,state,isDraft,reviewDecision,headRefName,baseRefName,headRefOid,mergeStateStatus,updatedAt';

export function parseGhPrRecord(raw: RawGhPr | null | undefined): GitPullRequestInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const num = typeof raw.number === 'number' ? raw.number : Number(raw.number);
  const url = typeof raw.url === 'string' ? raw.url.trim() : '';
  const stateRaw = String(raw.state || '').toLowerCase();
  if (!Number.isFinite(num) || num <= 0 || !isValidPrUrl(url)) return null;
  if (stateRaw !== 'open' && stateRaw !== 'closed' && stateRaw !== 'merged') return null;
  const isDraft = raw.isDraft === true;
  const reviewDecision =
    raw.reviewDecision === 'APPROVED' ||
    raw.reviewDecision === 'CHANGES_REQUESTED' ||
    raw.reviewDecision === 'REVIEW_REQUIRED'
      ? raw.reviewDecision
      : raw.reviewDecision === '' || raw.reviewDecision === null
        ? raw.reviewDecision
        : undefined;
  return {
    number: num,
    url,
    title: typeof raw.title === 'string' ? raw.title : `PR #${num}`,
    state: stateRaw,
    isDraft,
    ...(reviewDecision !== undefined ? { reviewDecision } : {}),
    displayState: derivePrDisplayState({ state: stateRaw, isDraft, reviewDecision }),
    headRefName: typeof raw.headRefName === 'string' ? raw.headRefName : '',
    baseRefName: typeof raw.baseRefName === 'string' ? raw.baseRefName : '',
    ...(typeof raw.headRefOid === 'string' && raw.headRefOid ? { headRefOid: raw.headRefOid } : {}),
    ...(typeof raw.mergeStateStatus === 'string' && raw.mergeStateStatus
      ? { mergeStateStatus: raw.mergeStateStatus }
      : {}),
    ...(typeof raw.updatedAt === 'string' && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  };
}

/** Picks the most relevant PR for a branch: any open PR first, else the most recently updated merged/closed PR. */
function selectBestPr(list: GitPullRequestInfo[]): GitPullRequestInfo | null {
  if (list.length === 0) return null;
  const open = list.find((p) => p.state === 'open');
  if (open) return open;
  return [...list].sort((a, b) => Date.parse(b.updatedAt || '') - Date.parse(a.updatedAt || ''))[0] || null;
}

async function resolveOriginInfo(
  cwd: string,
  deps: GitActionsRunnerDeps
): Promise<{
  ok: boolean;
  remoteName: string;
  remoteUrl?: string;
  repoSlug?: string;
  defaultBranch?: string;
  error?: string;
  errorKind?: GitActionErrorKind;
}> {
  let fetchUrls: string;
  let pushUrls: string;
  try {
    fetchUrls = (await deps.runGit(cwd, ['remote', 'get-url', '--all', 'origin'])).stdout.trim();
    pushUrls = (await deps.runGit(cwd, ['remote', 'get-url', '--push', '--all', 'origin'])).stdout.trim();
  } catch {
    return { ok: false, remoteName: 'origin', error: 'No `origin` remote is configured for this repository.', errorKind: 'no_remote' };
  }
  const fetchList = fetchUrls.split(/\r?\n/).filter(Boolean);
  const pushList = pushUrls.split(/\r?\n/).filter(Boolean);
  if (fetchList.length === 0 || pushList.length === 0) {
    return { ok: false, remoteName: 'origin', error: 'No `origin` remote URL is configured.', errorKind: 'no_remote' };
  }
  if (fetchList.length > 1 || pushList.length > 1) {
    return {
      ok: false,
      remoteName: 'origin',
      error: 'Multiple `origin` remote URLs are configured; push/PR requires manual handling.',
      errorKind: 'no_remote',
    };
  }
  const remoteUrl = sanitizeRemoteUrl(fetchList[0]!);
  const repoSlug = parseGitHubRepoSlug(remoteUrl) || undefined;

  let defaultBranch: string | undefined;
  try {
    const sym = (await deps.runGit(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim();
    if (sym) defaultBranch = sym.replace(/^origin\//, '');
  } catch {
    // Fallback to checking origin/master or origin/main or ls-remote HEAD
  }
  if (!defaultBranch) {
    for (const candidate of ['main', 'master']) {
      const has = await deps
        .runGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${candidate}^{commit}`])
        .then(() => true)
        .catch(() => false);
      if (has) {
        defaultBranch = candidate;
        break;
      }
    }
  }
  if (!defaultBranch) {
    for (const candidate of ['main', 'master']) {
      const has = await deps
        .runGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}^{commit}`])
        .then(() => true)
        .catch(() => false);
      if (has) {
        defaultBranch = candidate;
        break;
      }
    }
  }

  return { ok: true, remoteName: 'origin', remoteUrl, repoSlug, defaultBranch };
}

/** Lists open (or all) PRs for a specific head branch using existing `gh` CLI auth. */
export async function lookupPrForBranch(
  cwd: string,
  headBranch: string,
  options?: { state?: 'open' | 'all'; deps?: GitActionsRunnerDeps }
): Promise<GitPrLookupResult> {
  const deps = options?.deps ?? defaultDeps;
  const origin = await resolveOriginInfo(cwd, deps);
  if (!origin.ok) {
    return {
      ok: false,
      ghAvailable: true,
      ghAuthenticated: true,
      pr: null,
      error: origin.error,
      errorKind: origin.errorKind,
    };
  }
  if (!isSafeGitBranchName(headBranch)) {
    return { ok: true, ghAvailable: true, ghAuthenticated: true, repoSlug: origin.repoSlug, pr: null };
  }

  const state = options?.state ?? 'all';
  try {
    const out = await deps.runGh(cwd, [
      'pr',
      'list',
      '--head',
      headBranch,
      '--state',
      state,
      '--limit',
      '10',
      '--json',
      PR_JSON_FIELDS,
    ]);
    const parsed = JSON.parse(out.stdout || '[]') as RawGhPr[];
    const list = (Array.isArray(parsed) ? parsed : [])
      .map(parseGhPrRecord)
      .filter((p): p is GitPullRequestInfo => p !== null && (!p.headRefName || p.headRefName === headBranch));
    return {
      ok: true,
      ghAvailable: true,
      ghAuthenticated: true,
      repoSlug: origin.repoSlug,
      pr: selectBestPr(list),
    };
  } catch (err) {
    const info = classifyGhError(err);
    return {
      ok: false,
      ghAvailable: info.ghAvailable,
      ghAuthenticated: info.ghAuthenticated,
      repoSlug: origin.repoSlug,
      pr: null,
      error: info.message,
      errorKind: info.kind,
    };
  }
}

/** Looks up the PR for the current branch checked out in `cwd`. */
export async function getBranchPrStatus(
  cwd: string,
  deps: GitActionsRunnerDeps = defaultDeps
): Promise<GitPrLookupResult> {
  let branch = '';
  try {
    branch = (await deps.runGit(cwd, ['branch', '--show-current'])).stdout.trim();
  } catch {
    return { ok: false, ghAvailable: true, ghAuthenticated: true, pr: null, error: 'Not a Git repository.' };
  }
  if (!branch) {
    return { ok: true, ghAvailable: true, ghAuthenticated: true, pr: null };
  }
  const origin = await resolveOriginInfo(cwd, deps);
  if (!origin.ok) {
    return {
      ok: false,
      ghAvailable: true,
      ghAuthenticated: true,
      pr: null,
      error: origin.error,
      errorKind: origin.errorKind,
    };
  }
  if (isProtectedBranch(branch, origin.defaultBranch)) {
    return { ok: true, ghAvailable: true, ghAuthenticated: true, repoSlug: origin.repoSlug, pr: null };
  }
  return lookupPrForBranch(cwd, branch, { state: 'all', deps });
}

function buildDefaultPrTitleAndBody(opts: {
  branch: string;
  baseBranch: string;
  headSha: string;
  recentSubjects: string[];
  task?: TaskPrContext;
}): { title: string; body: string } {
  if (opts.task) {
    const title = `${opts.task.id}: ${opts.task.title}`.slice(0, 200);
    const parts: string[] = [];
    if (opts.task.summary.trim()) {
      parts.push(`## Summary\n${opts.task.summary.trim()}`);
    }
    if (opts.task.acceptance.length > 0) {
      parts.push(`## Acceptance Criteria\n${opts.task.acceptance.map((c) => `- ${c}`).join('\n')}`);
    }
    parts.push(`Reviewed commit: \`${opts.task.reviewedCommit || opts.headSha}\``);
    return { title, body: parts.join('\n\n') };
  }
  const firstSubject = opts.recentSubjects[0]?.trim();
  const title = (firstSubject || opts.branch.replace(/^.*\//, '').replace(/[-_]+/g, ' ')).slice(0, 200);
  const bodyLines =
    opts.recentSubjects.length > 0
      ? ['## Changes', ...opts.recentSubjects.slice(0, 12).map((s) => `- ${s}`)]
      : [`Pull request from \`${opts.branch}\` into \`${opts.baseBranch}\`.`];
  return { title, body: bodyLines.join('\n') };
}

/**
 * Builds the exact pre-flight preview shown to the owner for confirmation before pushing a feature
 * branch or creating a pull request. Performs zero writes or pushes.
 */
export async function previewGitAction(
  req: GitActionPreviewRequest & { cwd: string; workflowMode?: ProjectGitWorkflowMode; task?: TaskPrContext },
  deps: GitActionsRunnerDeps = defaultDeps
): Promise<GitActionPreviewResult> {
  const cwd = path.resolve(req.cwd);
  // Fail-safe default: require explicit 'solo' project mode before permitting default-branch pushes.
  const workflowMode: ProjectGitWorkflowMode = req.workflowMode === 'solo' ? 'solo' : 'collaborative-pr';
  const gitInfo = await getGitInfo(cwd);
  if (!gitInfo.isRepo) {
    return {
      ok: false,
      mode: req.mode,
      workflowMode,
      cwd,
      isWorktree: false,
      remoteName: 'origin',
      headBranch: '',
      headSha: '',
      headShort: '',
      baseBranch: req.baseBranch || '',
      isProtectedBranch: true,
      isDefaultBranchPush: false,
      dirtyCount: 0,
      hasUpstream: false,
      aheadOfUpstream: 0,
      behindUpstream: 0,
      commitsAheadOfBase: 0,
      needsPush: false,
      suggestedTitle: '',
      suggestedBody: '',
      existingPr: null,
      ghAvailable: true,
      ghAuthenticated: true,
      canProceed: false,
      blockReason: 'Selected folder is not a Git repository.',
      warnings: [],
      error: 'Selected folder is not a Git repository.',
    };
  }

  const origin = await resolveOriginInfo(cwd, deps);
  const headBranch = gitInfo.branch;
  const headSha =
    gitInfo.headFull ||
    (await deps
      .runGit(cwd, ['rev-parse', 'HEAD'])
      .then((r) => r.stdout.trim())
      .catch(() => ''));
  const headShort = gitInfo.headShort || headSha.slice(0, 7);
  const defaultBranch = origin.defaultBranch || gitInfo.defaultBranch || 'main';
  const baseBranch = (req.baseBranch || defaultBranch).trim();
  const protectedBranch = isProtectedBranch(headBranch, defaultBranch);
  const pushPolicy = canPushBranchInMode(headBranch, defaultBranch, workflowMode);
  const isDefaultBranchPush = req.mode === 'push' && pushPolicy.allowed && pushPolicy.isDefaultBranchPush;
  const dirtyCount = gitInfo.changedFiles.length;
  const hasUpstream = Boolean(gitInfo.upstream);
  const aheadOfUpstream = gitInfo.ahead ?? 0;
  const behindUpstream = gitInfo.behind ?? 0;

  // Commits between base and HEAD (for PR summary & commitsAheadOfBase)
  let commitsAheadOfBase = gitInfo.commitsAheadOfBase ?? 0;
  let commitSubjects: string[] = [];
  if (headSha && baseBranch && headBranch !== baseBranch) {
    const baseRef = await deps
      .runGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${baseBranch}^{commit}`])
      .then(() => `refs/remotes/origin/${baseBranch}`)
      .catch(() => `refs/heads/${baseBranch}`);
    const logOut = await deps
      .runGit(cwd, ['log', '--no-merges', '--pretty=format:%s', `${baseRef}..HEAD`])
      .then((r) => r.stdout)
      .catch(() => '');
    commitSubjects = logOut
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (commitSubjects.length > 0) commitsAheadOfBase = commitSubjects.length;
  }
  if (commitSubjects.length === 0) {
    commitSubjects = gitInfo.recentCommits.slice(0, 5).map((c) => c.subject).filter(Boolean);
  }

  // Check if remote branch tip already matches headSha
  let remoteBranchSha = '';
  if (origin.ok && isSafeGitBranchName(headBranch)) {
    remoteBranchSha = await deps
      .runGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${headBranch}^{commit}`])
      .then((r) => r.stdout.trim())
      .catch(() => '');
  }
  const needsPush = !hasUpstream || aheadOfUpstream > 0 || (Boolean(headSha) && remoteBranchSha !== headSha);

  // Check existing PR via gh (only for feature branches; never look up PRs for main/default)
  let prLookup: GitPrLookupResult = {
    ok: true,
    ghAvailable: true,
    ghAuthenticated: true,
    repoSlug: origin.repoSlug,
    pr: null,
  };
  if (origin.ok && !protectedBranch && isSafeGitBranchName(headBranch)) {
    prLookup = await lookupPrForBranch(cwd, headBranch, { state: 'open', deps });
  }

  const warnings: string[] = [];
  let blockReason: string | undefined;
  let errorKind: GitActionErrorKind | undefined;

  if (!origin.ok) {
    blockReason = origin.error;
    errorKind = origin.errorKind;
  } else if (headBranch === 'HEAD' || !headBranch) {
    blockReason = 'Repository is in detached HEAD state. Check out a branch first.';
    errorKind = 'detached_head';
  } else if (!isSafeGitBranchName(headBranch)) {
    blockReason = `Branch name "${headBranch}" is not a safe branch name.`;
    errorKind = 'invalid_branch';
  } else if (!headSha) {
    blockReason = 'Repository has no commits yet. Make a commit first.';
    errorKind = 'no_commits';
  } else if (req.mode === 'push') {
    if (!pushPolicy.allowed) {
      blockReason = pushPolicy.reason;
      errorKind = pushPolicy.errorKind;
    } else if (workflowMode === 'collaborative-pr') {
      blockReason = prLookup.pr
        ? `Collaborative PR mode uses Update PR (#${prLookup.pr.number}) rather than standalone Push.`
        : 'Collaborative PR mode uses Create PR rather than standalone Push.';
      errorKind = 'pr_not_found';
    } else if (!needsPush && hasUpstream) {
      warnings.push(`Branch "${headBranch}" already matches ${gitInfo.upstream} (0 commits ahead).`);
    }
  } else if (req.mode === 'update-pr') {
    if (protectedBranch) {
      blockReason = `Direct push to protected branch "${headBranch}" is blocked in Collaborative PR mode.`;
      errorKind = 'protected_branch';
    } else if (!prLookup.ok && (prLookup.errorKind === 'gh_missing' || prLookup.errorKind === 'gh_unauthenticated')) {
      blockReason = prLookup.error;
      errorKind = prLookup.errorKind;
    } else if (!prLookup.ok) {
      blockReason = prLookup.error || 'Could not verify existing Pull Request on GitHub.';
      errorKind = prLookup.errorKind || 'unknown';
    } else if (!prLookup.pr || prLookup.pr.state !== 'open') {
      blockReason = `No open Pull Request was found for branch "${headBranch}". Use Create PR instead.`;
      errorKind = 'pr_not_found';
    } else if (prLookup.pr.headRefName && prLookup.pr.headRefName !== headBranch) {
      blockReason = `Open PR #${prLookup.pr.number} tracks "${prLookup.pr.headRefName}", not "${headBranch}".`;
      errorKind = 'pr_mismatch';
    } else if (
      prLookup.pr.headRefOid &&
      headSha.toLowerCase() === prLookup.pr.headRefOid.toLowerCase() &&
      aheadOfUpstream === 0
    ) {
      warnings.push(`PR #${prLookup.pr.number} is already at commit ${headShort}.`);
    }
  } else if (req.mode === 'create-pr') {
    if (protectedBranch) {
      blockReason = `Cannot open a Pull Request from default/protected branch "${headBranch}". Switch to a feature branch first.`;
      errorKind = 'protected_branch';
    } else if (!isSafeGitBranchName(baseBranch)) {
      blockReason = `Invalid base branch "${baseBranch}".`;
      errorKind = 'invalid_branch';
    } else if (headBranch === baseBranch) {
      blockReason = `Head branch "${headBranch}" cannot match base branch "${baseBranch}".`;
      errorKind = 'protected_branch';
    } else if (!prLookup.ok && (prLookup.errorKind === 'gh_missing' || prLookup.errorKind === 'gh_unauthenticated')) {
      blockReason = prLookup.error;
      errorKind = prLookup.errorKind;
    } else if (commitsAheadOfBase === 0 && !prLookup.pr) {
      warnings.push(`No commits detected ahead of ${baseBranch} locally; GitHub may reject an empty PR.`);
    }
  }

  if (dirtyCount > 0) {
    warnings.push(
      `${dirtyCount} uncommitted change${dirtyCount === 1 ? '' : 's'} in this worktree will stay local and will not be pushed unless committed first.`
    );
  }
  if (behindUpstream > 0) {
    warnings.push(
      `Branch is ${behindUpstream} commit${behindUpstream === 1 ? '' : 's'} behind ${gitInfo.upstream || 'origin'}; push will fail if non-fast-forward (force-push is disabled).`
    );
  }
  if (prLookup.pr && req.mode === 'create-pr') {
    warnings.push(
      `Open PR #${prLookup.pr.number} already exists for "${headBranch}" → "${prLookup.pr.baseRefName}". Confirming will push updates without creating a duplicate PR.`
    );
  }

  const { title: suggestedTitle, body: suggestedBody } = buildDefaultPrTitleAndBody({
    branch: headBranch,
    baseBranch,
    headSha,
    recentSubjects: commitSubjects,
    task: req.task,
  });

  return {
    ok: true,
    mode: req.mode,
    workflowMode,
    cwd,
    isWorktree: Boolean(gitInfo.isWorktree),
    remoteName: origin.remoteName,
    remoteUrl: origin.remoteUrl,
    repoSlug: origin.repoSlug,
    headBranch,
    headSha,
    headShort,
    baseBranch,
    defaultBranch,
    isProtectedBranch: protectedBranch,
    isDefaultBranchPush,
    dirtyCount,
    hasUpstream,
    upstream: gitInfo.upstream,
    aheadOfUpstream,
    behindUpstream,
    commitsAheadOfBase,
    needsPush,
    suggestedTitle,
    suggestedBody,
    existingPr: prLookup.pr,
    ghAvailable: prLookup.ghAvailable,
    ghAuthenticated: prLookup.ghAuthenticated,
    canProceed: !blockReason,
    ...(blockReason ? { blockReason } : {}),
    ...(errorKind ? { errorKind } : {}),
    warnings,
  };
}

const inFlightActions = new Set<string>();

/**
 * Safely pushes a branch to `origin` after explicit owner confirmation.
 * - Collaborative PR mode: hard-blocks default/protected branches (e.g. master/main/production).
 * - Solo mode: permits explicit owner-confirmed default-branch push (`allowDefaultBranchPush: true`).
 * - Never force-pushes, never skips Git hooks, never overrides remote branch protections.
 */
export async function pushFeatureBranch(
  req: GitPushRequest & { workflowMode?: ProjectGitWorkflowMode },
  deps: GitActionsRunnerDeps = defaultDeps
): Promise<GitPushResult> {
  if (req.confirmed !== true) {
    return { ok: false, error: 'Explicit owner confirmation is required before pushing.', errorKind: 'confirmation_required' };
  }
  // Fail-safe: require explicit 'solo' mode from authoritative project config to allow default-branch pushes.
  const workflowMode: ProjectGitWorkflowMode = req.workflowMode === 'solo' ? 'solo' : 'collaborative-pr';
  const cwd = path.resolve(req.cwd);
  if (!isSafeGitBranchName(req.expectedHeadBranch)) {
    return { ok: false, error: `Invalid branch name "${req.expectedHeadBranch}".`, errorKind: 'invalid_branch' };
  }
  if (!/^[0-9a-f]{40,64}$/i.test(req.expectedHeadSha)) {
    return { ok: false, error: 'Invalid commit SHA.', errorKind: 'head_changed' };
  }

  const origin = await resolveOriginInfo(cwd, deps);
  if (!origin.ok) {
    return { ok: false, error: origin.error, errorKind: origin.errorKind };
  }

  let currentBranch = '';
  let currentHead = '';
  try {
    currentBranch = (await deps.runGit(cwd, ['branch', '--show-current'])).stdout.trim();
    currentHead = (await deps.runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim();
  } catch (err) {
    return { ok: false, error: errorText(err) || 'Could not inspect repository HEAD.', errorKind: 'unknown' };
  }

  const pushPolicy = canPushBranchInMode(currentBranch, origin.defaultBranch, workflowMode);
  if (!pushPolicy.allowed) {
    return {
      ok: false,
      error: pushPolicy.reason || `Blocked: direct push to "${currentBranch}" is not allowed.`,
      errorKind: pushPolicy.errorKind || 'protected_branch',
    };
  }
  if (pushPolicy.isDefaultBranchPush && req.allowDefaultBranchPush !== true) {
    return {
      ok: false,
      error: `Explicit confirmation is required before pushing directly to default branch "${currentBranch}".`,
      errorKind: 'confirmation_required',
    };
  }
  if (currentBranch !== req.expectedHeadBranch || currentHead !== req.expectedHeadSha) {
    return {
      ok: false,
      error: `Branch or HEAD changed since confirmation (now ${currentBranch}@${currentHead.slice(0, 7)}). Re-open confirmation and review before pushing.`,
      errorKind: 'head_changed',
    };
  }

  // Scoped PR update: verify the exact open PR, head branch, and remote before pushing.
  let verifiedPr: GitPullRequestInfo | undefined;
  if (req.requireOpenPr || req.expectedPrNumber !== undefined || req.expectedPrUrl !== undefined) {
    const prLookup = await lookupPrForBranch(cwd, currentBranch, { state: 'open', deps });
    if (!prLookup.ok) {
      return { ok: false, error: prLookup.error, errorKind: prLookup.errorKind };
    }
    const openPr = prLookup.pr;
    if (!openPr || openPr.state !== 'open') {
      return {
        ok: false,
        error: `No open Pull Request found for branch "${currentBranch}". Use Create PR instead.`,
        errorKind: 'pr_not_found',
      };
    }
    if (openPr.headRefName && openPr.headRefName !== currentBranch) {
      return {
        ok: false,
        error: `Open PR #${openPr.number} targets head branch "${openPr.headRefName}", not "${currentBranch}".`,
        errorKind: 'pr_mismatch',
      };
    }
    if (req.expectedPrNumber !== undefined && openPr.number !== req.expectedPrNumber) {
      return {
        ok: false,
        error: `Expected PR #${req.expectedPrNumber}, but found PR #${openPr.number} for "${currentBranch}".`,
        errorKind: 'pr_mismatch',
      };
    }
    if (req.expectedPrUrl !== undefined && openPr.url !== req.expectedPrUrl) {
      return {
        ok: false,
        error: `Open PR URL changed since confirmation (${openPr.url}). Re-open confirmation and review.`,
        errorKind: 'pr_mismatch',
      };
    }
    verifiedPr = openPr;
  }

  // Also check git push refspec / pushRemote overrides that could silently redirect a push
  for (const setting of [`branch.${currentBranch}.pushRemote`, `branch.${currentBranch}.remote`, 'remote.pushDefault']) {
    const val = await deps
      .runGit(cwd, ['config', '--get', setting])
      .then((r) => r.stdout.trim())
      .catch(() => '');
    if (val && val !== 'origin') {
      return {
        ok: false,
        error: `Unexpected push remote configured (${setting}=${val}). Push manually or reset remote to origin.`,
        errorKind: 'no_remote',
      };
    }
  }
  const customPushRefspec = await deps
    .runGit(cwd, ['config', '--get-all', 'remote.origin.push'])
    .then((r) => r.stdout.trim())
    .catch(() => '');
  if (customPushRefspec) {
    return {
      ok: false,
      error: 'Custom remote.origin.push refspec is configured; push manually to avoid unintended branch updates.',
      errorKind: 'no_remote',
    };
  }

  const lockKey = `push:${cwd.toLowerCase()}:${currentBranch}`;
  if (inFlightActions.has(lockKey)) {
    return { ok: false, error: `A push for "${currentBranch}" is already in progress.`, errorKind: 'unknown' };
  }
  inFlightActions.add(lockKey);
  try {
    // Explicit non-force fast-forward push with upstream tracking; hooks are preserved (no --no-verify).
    const res = await deps.runGit(cwd, [
      'push',
      '--set-upstream',
      'origin',
      `${currentHead}:refs/heads/${currentBranch}`,
    ]);
    const output = sanitizeGitOutput([res.stdout, res.stderr].filter(Boolean).join('\n'));
    return {
      ok: true,
      branch: currentBranch,
      remote: 'origin',
      headSha: currentHead,
      upstream: `origin/${currentBranch}`,
      ...(verifiedPr ? { pr: { ...verifiedPr, headRefOid: currentHead } } : {}),
      output,
    };
  } catch (err) {
    const classified = classifyPushError(err);
    return { ok: false, error: classified.message, errorKind: classified.kind };
  } finally {
    inFlightActions.delete(lockKey);
  }
}

/**
 * Safely pushes the confirmed feature branch (if needed) and opens a GitHub pull request via `gh`.
 * Checks for existing open PRs first so duplicate PRs are never created.
 */
export async function createPullRequest(
  req: GitCreatePrRequest,
  deps: GitActionsRunnerDeps = defaultDeps
): Promise<GitCreatePrResult> {
  if (req.confirmed !== true) {
    return {
      ok: false,
      error: 'Explicit owner confirmation is required before creating a pull request.',
      errorKind: 'confirmation_required',
    };
  }
  const cwd = path.resolve(req.cwd);
  const baseBranch = req.baseBranch.trim();
  const title = req.title.trim().slice(0, 250);
  const body = req.body.trim();

  if (!isSafeGitBranchName(req.expectedHeadBranch)) {
    return { ok: false, error: `Invalid head branch "${req.expectedHeadBranch}".`, errorKind: 'invalid_branch' };
  }
  if (!isSafeGitBranchName(baseBranch)) {
    return { ok: false, error: `Invalid base branch "${baseBranch}".`, errorKind: 'invalid_branch' };
  }
  if (req.expectedHeadBranch === baseBranch) {
    return {
      ok: false,
      error: `Head branch "${req.expectedHeadBranch}" cannot equal base branch "${baseBranch}".`,
      errorKind: 'protected_branch',
    };
  }
  if (!title) {
    return { ok: false, error: 'Pull request title cannot be empty.', errorKind: 'unknown' };
  }

  const origin = await resolveOriginInfo(cwd, deps);
  if (!origin.ok) {
    return { ok: false, error: origin.error, errorKind: origin.errorKind };
  }
  if (isProtectedBranch(req.expectedHeadBranch, origin.defaultBranch)) {
    return {
      ok: false,
      error: `Blocked: cannot push or open a PR from protected branch "${req.expectedHeadBranch}".`,
      errorKind: 'protected_branch',
    };
  }

  const lockKey = `pr:${cwd.toLowerCase()}:${req.expectedHeadBranch}`;
  if (inFlightActions.has(lockKey)) {
    return { ok: false, error: `A pull request operation for "${req.expectedHeadBranch}" is already in progress.` };
  }
  inFlightActions.add(lockKey);

  try {
    // 1. Check for existing open PR first to avoid duplicates
    const existingLookup = await lookupPrForBranch(cwd, req.expectedHeadBranch, { state: 'open', deps });
    if (!existingLookup.ok) {
      return { ok: false, error: existingLookup.error, errorKind: existingLookup.errorKind };
    }

    // 2. Push the confirmed commit to the feature branch (fast-forward only, hooks preserved)
    const pushRes = await pushFeatureBranch(
      {
        cwd,
        expectedHeadBranch: req.expectedHeadBranch,
        expectedHeadSha: req.expectedHeadSha,
        confirmed: true,
      },
      deps
    );
    if (!pushRes.ok) {
      return { ok: false, error: pushRes.error, errorKind: pushRes.errorKind };
    }

    if (existingLookup.pr) {
      // Refresh the existing PR so headRefOid reflects the newly pushed commit
      const refreshed = await lookupPrForBranch(cwd, req.expectedHeadBranch, { state: 'open', deps });
      return {
        ok: true,
        alreadyExisted: true,
        pushed: true,
        pr: refreshed.pr ?? { ...existingLookup.pr, headRefOid: req.expectedHeadSha },
      };
    }

    // 3. Create PR using existing GitHub CLI auth (never touches tokens directly)
    const args = [
      'pr',
      'create',
      '--base',
      baseBranch,
      '--head',
      req.expectedHeadBranch,
      '--title',
      title,
      '--body',
      body,
    ];
    if (req.draft) args.push('--draft');

    let createOut: CommandOutput;
    try {
      createOut = await deps.runGh(cwd, args);
    } catch (err) {
      const classified = classifyGhError(err);
      return { ok: false, pushed: true, error: classified.message, errorKind: classified.kind };
    }

    const url = createOut.stdout
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .reverse()
      .find((l) => isValidPrUrl(l));

    if (!url) {
      // Fallback: check if PR was created anyway
      const afterLookup = await lookupPrForBranch(cwd, req.expectedHeadBranch, { state: 'open', deps });
      if (afterLookup.pr) {
        return { ok: true, pushed: true, pr: afterLookup.pr };
      }
      return {
        ok: false,
        pushed: true,
        error: 'Branch was pushed, but GitHub CLI did not return a pull request URL.',
        errorKind: 'unknown',
      };
    }

    // Fetch full structured PR metadata from gh pr view
    try {
      const viewOut = await deps.runGh(cwd, ['pr', 'view', url, '--json', PR_JSON_FIELDS]);
      const parsed = parseGhPrRecord(JSON.parse(viewOut.stdout) as RawGhPr);
      if (parsed) {
        return { ok: true, pushed: true, pr: parsed };
      }
    } catch {
      // Fallback to constructing from returned URL if immediate view fails
    }

    const numMatch = /\/pull\/(\d+)$/.exec(url);
    const num = numMatch ? Number(numMatch[1]) : 0;
    const displayState = derivePrDisplayState({ state: 'open', isDraft: Boolean(req.draft) });
    return {
      ok: true,
      pushed: true,
      pr: {
        number: num,
        url,
        title,
        state: 'open',
        isDraft: Boolean(req.draft),
        displayState,
        headRefName: req.expectedHeadBranch,
        baseRefName: baseBranch,
        headRefOid: req.expectedHeadSha,
      },
    };
  } finally {
    inFlightActions.delete(lockKey);
  }
}
