/**
 * Shared types and pure safety/formatting helpers for native Git actions and GitHub PR workflows.
 */

export type ProjectGitWorkflowMode = 'solo' | 'collaborative-pr';

export type PullRequestDisplayState =
  | 'draft'
  | 'open'
  | 'changes_requested'
  | 'approved'
  | 'merged'
  | 'closed';

export type GitActionMode = 'push' | 'create-pr' | 'update-pr';

export type GitActionErrorKind =
  | 'protected_branch'
  | 'detached_head'
  | 'invalid_branch'
  | 'dirty_worktree'
  | 'non_fast_forward'
  | 'hook_rejected'
  | 'head_changed'
  | 'pr_not_found'
  | 'pr_mismatch'
  | 'no_remote'
  | 'not_github'
  | 'no_commits'
  | 'gh_missing'
  | 'gh_unauthenticated'
  | 'confirmation_required'
  | 'network'
  | 'unknown';

export interface GitPullRequestInfo {
  number: number;
  url: string;
  title: string;
  state: 'open' | 'closed' | 'merged';
  isDraft: boolean;
  reviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | '' | null;
  displayState: PullRequestDisplayState;
  headRefName: string;
  baseRefName: string;
  headRefOid?: string;
  mergeStateStatus?: string;
  updatedAt?: string;
}

export interface GitPrLookupResult {
  ok: boolean;
  ghAvailable: boolean;
  ghAuthenticated: boolean;
  repoSlug?: string;
  pr: GitPullRequestInfo | null;
  error?: string;
  errorKind?: GitActionErrorKind;
}

export interface GitActionPreviewRequest {
  cwd?: string;
  projectId?: string;
  taskId?: string;
  mode: GitActionMode;
  baseBranch?: string;
}

export interface GitActionPreviewResult {
  ok: boolean;
  mode: GitActionMode;
  workflowMode?: ProjectGitWorkflowMode;
  cwd: string;
  isWorktree: boolean;
  remoteName: string;
  remoteUrl?: string;
  repoSlug?: string;
  headBranch: string;
  headSha: string;
  headShort: string;
  baseBranch: string;
  defaultBranch?: string;
  isProtectedBranch: boolean;
  /** True when pushing directly to a default/main branch in Solo mode (requires explicit default-branch confirmation). */
  isDefaultBranchPush?: boolean;
  dirtyCount: number;
  hasUpstream: boolean;
  upstream?: string;
  aheadOfUpstream: number;
  behindUpstream: number;
  commitsAheadOfBase: number;
  needsPush: boolean;
  suggestedTitle: string;
  suggestedBody: string;
  existingPr: GitPullRequestInfo | null;
  ghAvailable: boolean;
  ghAuthenticated: boolean;
  canProceed: boolean;
  blockReason?: string;
  warnings: string[];
  error?: string;
  errorKind?: GitActionErrorKind;
}

export interface GitPushRequest {
  cwd: string;
  projectId?: string;
  taskId?: string;
  expectedHeadBranch: string;
  expectedHeadSha: string;
  /** Must be explicitly true when confirming a direct push to a default branch in Solo mode. */
  allowDefaultBranchPush?: boolean;
  /** Scoped PR update: verify an existing open PR for this exact head branch before pushing. */
  requireOpenPr?: boolean;
  expectedPrNumber?: number;
  expectedPrUrl?: string;
  confirmed: boolean;
}

export interface GitPushResult {
  ok: boolean;
  branch?: string;
  remote?: string;
  headSha?: string;
  upstream?: string;
  pr?: GitPullRequestInfo;
  output?: string;
  error?: string;
  errorKind?: GitActionErrorKind;
}

export interface GitCreatePrRequest {
  cwd: string;
  projectId?: string;
  taskId?: string;
  expectedHeadBranch: string;
  expectedHeadSha: string;
  baseBranch: string;
  title: string;
  body: string;
  draft?: boolean;
  confirmed: boolean;
}

export interface GitCreatePrResult {
  ok: boolean;
  pr?: GitPullRequestInfo;
  pushed?: boolean;
  alreadyExisted?: boolean;
  error?: string;
  errorKind?: GitActionErrorKind;
}

export const PROTECTED_BRANCH_NAMES = new Set(['main', 'master', 'production', 'prod']);

const SAFE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

export function normalizeWorkflowMode(value: unknown): ProjectGitWorkflowMode {
  return value === 'collaborative-pr' ? 'collaborative-pr' : 'solo';
}

export function isSafeGitBranchName(branch: string | undefined | null): branch is string {
  if (typeof branch !== 'string' || !branch) return false;
  if (!SAFE_BRANCH_RE.test(branch)) return false;
  if (branch.includes('..') || branch.includes('//') || branch.endsWith('/') || branch.endsWith('.lock') || branch.endsWith('.')) {
    return false;
  }
  return true;
}

/**
 * Returns true if `branch` is detached, empty, equals the repository's default branch, or is a
 * well-known protected production branch (`main`, `master`, `production`, `prod`).
 */
export function isProtectedBranch(
  branch: string | undefined | null,
  defaultBranch?: string | null
): boolean {
  const clean = (branch || '').trim();
  if (!clean || clean === 'HEAD' || clean === '(detached)') return true;
  const lower = clean.toLowerCase();
  if (PROTECTED_BRANCH_NAMES.has(lower)) return true;
  if (defaultBranch && clean.toLowerCase() === defaultBranch.trim().toLowerCase()) return true;
  return false;
}

const ALWAYS_BLOCKED_DEPLOY_BRANCHES = new Set(['production', 'prod']);

export interface BranchPushPolicy {
  allowed: boolean;
  isDefaultBranchPush: boolean;
  errorKind?: GitActionErrorKind;
  reason?: string;
}

/**
 * Coherent project-specific push policy shared by frontend and backend:
 * - Detached HEAD and unsafe branch names are always blocked.
 * - Feature branches are pushable (with explicit confirmation, fast-forward only) in both modes.
 * - Collaborative PR mode blocks direct pushes to default/protected branches (e.g. master/main/production).
 * - Solo mode permits explicit owner-confirmed direct pushes to the project's default branch (`main`/`master`/defaultBranch),
 *   while still blocking explicit `production`/`prod` deploy branches unless they are the repo's default branch,
 *   never force-pushing, and preserving all Git hooks and remote branch protections.
 */
export function canPushBranchInMode(
  branch: string | undefined | null,
  defaultBranch: string | undefined | null,
  workflowMode: ProjectGitWorkflowMode
): BranchPushPolicy {
  const clean = (branch || '').trim();
  if (!clean || clean === 'HEAD' || clean === '(detached)') {
    return {
      allowed: false,
      isDefaultBranchPush: false,
      errorKind: 'detached_head',
      reason: 'Repository is in detached HEAD state. Check out a branch first.',
    };
  }
  if (!isSafeGitBranchName(clean)) {
    return {
      allowed: false,
      isDefaultBranchPush: false,
      errorKind: 'invalid_branch',
      reason: `Branch name "${clean}" is not a safe branch name.`,
    };
  }
  const protectedBr = isProtectedBranch(clean, defaultBranch);
  if (!protectedBr) {
    return { allowed: true, isDefaultBranchPush: false };
  }
  if (workflowMode === 'collaborative-pr') {
    return {
      allowed: false,
      isDefaultBranchPush: true,
      errorKind: 'protected_branch',
      reason: `Direct push to protected branch "${clean}" is blocked in Collaborative PR mode to protect production. Push a feature branch and open a Pull Request instead.`,
    };
  }
  const lower = clean.toLowerCase();
  const matchesDefault = Boolean(defaultBranch && lower === defaultBranch.trim().toLowerCase());
  if (ALWAYS_BLOCKED_DEPLOY_BRANCHES.has(lower) && !matchesDefault) {
    return {
      allowed: false,
      isDefaultBranchPush: true,
      errorKind: 'protected_branch',
      reason: `Direct push to protected branch "${clean}" is blocked.`,
    };
  }
  return { allowed: true, isDefaultBranchPush: true };
}

export interface GitActionControlsInput {
  workflowMode: ProjectGitWorkflowMode;
  gitInfo: {
    isRepo: boolean;
    branch: string;
    defaultBranch?: string;
    isProtectedBranch?: boolean;
    hasRemote?: boolean;
    upstream?: string;
    ahead?: number;
    behind?: number;
    commitsAheadOfBase?: number;
    headFull?: string;
    changedFiles: readonly unknown[];
  } | null;
  activePr: GitPullRequestInfo | null;
}

export interface GitActionControlsState {
  showCommit: boolean;
  showPush: boolean;
  showCreatePr: boolean;
  showUpdatePr: boolean;
  showPrBadge: boolean;
  showProtectedBadge: boolean;
  hasLocalCommitsAheadOfPr: boolean;
  pushPolicy: BranchPushPolicy | null;
}

/**
 * Resolves which compact Git action controls should be shown in the Environment card and Git drawer:
 * - Collaborative PR mode: Commit (only when dirty), Create PR (feature branch with no open PR),
 *   Update PR (open PR with local commits ahead of remote PR head), existing PR link/status, and
 *   Protected badge on default/protected branches. Never shows a generic standalone Push button.
 * - Solo mode: keeps separate explicit Commit and Push buttons (including confirmed default-branch push),
 *   plus Create PR / existing PR link on feature branches.
 */
export function resolveGitActionControls(input: GitActionControlsInput): GitActionControlsState {
  const { workflowMode, gitInfo, activePr } = input;
  if (!gitInfo?.isRepo) {
    return {
      showCommit: false,
      showPush: false,
      showCreatePr: false,
      showUpdatePr: false,
      showPrBadge: false,
      showProtectedBadge: false,
      hasLocalCommitsAheadOfPr: false,
      pushPolicy: null,
    };
  }

  const changedCount = gitInfo.changedFiles.length;
  const aheadCount = gitInfo.ahead ?? 0;
  const behindCount = gitInfo.behind ?? 0;
  const commitsAheadOfBase = gitInfo.commitsAheadOfBase ?? 0;
  const isProtected = Boolean(gitInfo.isProtectedBranch ?? isProtectedBranch(gitInfo.branch, gitInfo.defaultBranch));
  const pushPolicy = canPushBranchInMode(gitInfo.branch, gitInfo.defaultBranch, workflowMode);
  const hasRemote = Boolean(gitInfo.hasRemote);
  const hasOpenPr = Boolean(activePr && activePr.state === 'open');

  const headDiffersFromPr = Boolean(
    hasOpenPr &&
      activePr?.headRefOid &&
      gitInfo.headFull &&
      gitInfo.headFull.toLowerCase() !== activePr.headRefOid.toLowerCase()
  );
  const hasLocalCommitsAheadOfPr =
    hasOpenPr &&
    (aheadCount > 0 ||
      (behindCount === 0 && headDiffersFromPr) ||
      (!gitInfo.upstream && (!activePr?.headRefOid || !gitInfo.headFull || headDiffersFromPr)));

  const showCommit = changedCount > 0;
  const showProtectedBadge = isProtected && !pushPolicy.allowed;
  const showPrBadge = Boolean(activePr && !isProtected);
  const canOfferCreatePr =
    !isProtected && hasRemote && !hasOpenPr && (commitsAheadOfBase > 0 || aheadCount > 0 || !gitInfo.upstream);

  if (workflowMode === 'collaborative-pr') {
    return {
      showCommit,
      showPush: false,
      showCreatePr: canOfferCreatePr,
      showUpdatePr: !isProtected && hasRemote && hasOpenPr && hasLocalCommitsAheadOfPr,
      showPrBadge,
      showProtectedBadge,
      hasLocalCommitsAheadOfPr,
      pushPolicy,
    };
  }

  return {
    showCommit,
    showPush: hasRemote && pushPolicy.allowed && (!gitInfo.upstream || aheadCount > 0),
    showCreatePr: canOfferCreatePr,
    showUpdatePr: false,
    showPrBadge,
    showProtectedBadge,
    hasLocalCommitsAheadOfPr,
    pushPolicy,
  };
}

/** Strips any embedded `user:pass@` or token credentials from a remote URL. */
export function sanitizeRemoteUrl(url: string): string {
  const trimmed = (url || '').trim();
  if (!trimmed) return '';
  return trimmed.replace(/(https?:\/\/)([^/@\s]+)@/gi, '$1');
}

/** Strips embedded credentials and GitHub token prefixes from CLI stdout/stderr before surfacing to UI. */
export function sanitizeGitOutput(text: string): string {
  if (!text) return '';
  return text
    .replace(/(https?:\/\/)([^/@\s]+)@/gi, '$1***@')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '[redacted-token]')
    .trim();
}

/** Extracts `owner/repo` from common GitHub HTTPS/SSH remote URLs, or null for non-GitHub remotes. */
export function parseGitHubRepoSlug(remoteUrl: string | undefined | null): string | null {
  const clean = sanitizeRemoteUrl(remoteUrl || '');
  if (!clean) return null;
  const ssh = /^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(clean);
  if (ssh?.[1]) return ssh[1];
  const https = /^(?:https?|ssh):\/\/(?:[^/@]+@)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(clean);
  if (https?.[1]) return https[1];
  return null;
}

export function derivePrDisplayState(input: {
  state?: string | null;
  isDraft?: boolean | null;
  reviewDecision?: string | null;
}): PullRequestDisplayState {
  const st = String(input.state || '').toLowerCase();
  if (st === 'merged') return 'merged';
  if (st === 'closed') return 'closed';
  if (input.isDraft) return 'draft';
  const decision = String(input.reviewDecision || '').toUpperCase();
  if (decision === 'CHANGES_REQUESTED') return 'changes_requested';
  if (decision === 'APPROVED') return 'approved';
  return 'open';
}

export function formatPrStateLabel(state: PullRequestDisplayState): string {
  switch (state) {
    case 'draft':
      return 'Draft';
    case 'open':
      return 'Open';
    case 'changes_requested':
      return 'Changes requested';
    case 'approved':
      return 'Approved';
    case 'merged':
      return 'Merged';
    case 'closed':
      return 'Closed';
  }
}

/** True when a GitHub PR URL is a valid HTTPS pull request URL. */
export function isValidPrUrl(url: string | undefined | null): url is string {
  return typeof url === 'string' && /^https:\/\/\S+\/pull\/\d+$/i.test(url.trim());
}
