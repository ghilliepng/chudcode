/**
 * Shared types and pure logic for the dedicated Pull Requests view, remote PR status mapping,
 * persisted project filter selection, and conflict-resolution prompt/guardrails.
 */
import {
  derivePrDisplayState,
  isValidPrUrl,
  type PullRequestDisplayState,
  type ProjectGitWorkflowMode,
} from './gitActions';
import type { Phase, RemainingIssuesReviewRecord, RoadmapPrConflictRepair } from './roadmap';

export type PullRequestMergeability =
  | 'mergeable'
  | 'conflicting'
  | 'checking'
  | 'unknown'
  | 'not_applicable';

export type PullRequestChecksState = 'passing' | 'failing' | 'pending' | 'none' | 'unknown';

export interface PullRequestChecksSummary {
  state: PullRequestChecksState;
  total: number;
  passed: number;
  failed: number;
  pending: number;
}

export type PullRequestStateFilter = 'open' | 'merged' | 'closed' | 'all';

export type PullRequestSourceStatusKind =
  | 'ready'
  | 'no_git'
  | 'no_remote'
  | 'not_github'
  | 'gh_missing'
  | 'gh_unauthenticated'
  | 'error';

export interface ProjectPullRequestSourceStatus {
  projectId: string;
  projectName: string;
  projectPath: string;
  gitWorkflowMode: ProjectGitWorkflowMode;
  status: PullRequestSourceStatusKind;
  repoSlug?: string;
  remoteUrl?: string;
  error?: string;
  prCount: number;
  openCount: number;
  conflictingCount: number;
  fetchedAt?: string;
  fromCache?: boolean;
  backoffUntil?: string;
  /** Other configured project IDs pointing at the same GitHub repository slug. */
  sharedWithProjectIds?: string[];
}

export interface PullRequestWorkerMatch {
  /** True only when an exact original Chud Code worker exists on the PR head branch and is ready to receive dispatch. */
  canResolve: boolean;
  /** True when a valid original worker was found (even if currently busy or repair already in flight). */
  hasWorker: boolean;
  workerSessionId?: string;
  workerTitle?: string;
  workerProvider?: string;
  workerModel?: string;
  workerActivity?: string;
  workerCwd?: string;
  workerBranch?: string;
  workerHeadSha?: string;
  /** Clear human-readable reason whenever Resolve conflicts is disabled. */
  disabledReason?: string;
}

export interface PullRequestTaskLink {
  projectId: string;
  taskId: string;
  taskTitle: string;
  phase: Phase;
  note?: string;
  queueReason?: string;
  reviewThreadId?: string;
  previousReviewThreadId?: string;
  reviewedCommit?: string;
  localReviewFailedCommit?: string;
  /** True only when a fresh independent review has passed for a local commit different from the remote PR headOid. */
  hasFreshReviewedCommitForPr: boolean;
  conflictRepair?: RoadmapPrConflictRepair;
  /** Worker-reported remainingIssues notes preserved for visibility. */
  remainingIssues?: readonly string[];
  /** Commit-bound independent reviewer dispositions for remainingIssues notes. */
  remainingIssuesReview?: RemainingIssuesReviewRecord;
  reviewHistoryCount: number;
}

export type PullRequestMergeMethod = 'merge' | 'squash' | 'rebase';

export type PullRequestMergeBlockKind =
  | 'confirmation_required'
  | 'already_merged'
  | 'pr_closed'
  | 'draft'
  | 'conflicting'
  | 'behind_base'
  | 'branch_rules_blocked'
  | 'merge_queue_required'
  | 'review_required'
  | 'checks_not_satisfied'
  | 'unknown_state'
  | 'local_repair_active'
  | 'unpushed_local_commits'
  | 'unauthorized'
  | 'method_not_allowed'
  | 'head_changed'
  | 'target_changed'
  | 'duplicate_in_flight'
  | 'merge_unconfirmed'
  | 'gh_missing'
  | 'gh_unauthenticated'
  | 'network'
  | 'merge_failed'
  | 'unknown';

export interface PullRequestMergeQueueStatus {
  /** Server-verified boolean: true if the target branch has a merge queue enabled (direct merge disallowed). */
  mergeQueueRequired: boolean;
  /** Server-verified boolean: true if the PR is currently enqueued in a GitHub merge queue. */
  inMergeQueue: boolean;
}

export interface ParsedGhRestMergeResponse {
  merged: boolean;
  sha?: string;
  message?: string;
}

export interface RepoMergeCapabilities {
  viewerPermission: string;
  viewerCanMerge: boolean;
  isArchived: boolean;
  allowedMergeMethods: PullRequestMergeMethod[];
  /** Explicit GitHub viewer/repo default preference when returned by GitHub and allowed. */
  viewerDefaultMergeMethod?: PullRequestMergeMethod;
  defaultMergeMethod?: PullRequestMergeMethod;
}

export interface PullRequestCommitEvidence {
  oid: string;
  messageHeadline: string;
  messageBody?: string;
  parentCount: number;
  additions?: number;
  deletions?: number;
}

export interface PullRequestFileEvidence {
  path: string;
  additions?: number;
  deletions?: number;
}

export interface PullRequestMergeEvidence {
  /** Exact PR head SHA these commits/files were read for. */
  headRefOid: string;
  baseRefName?: string;
  commitCount: number;
  commits: PullRequestCommitEvidence[];
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  files?: PullRequestFileEvidence[];
  /** True only when the linked Chud Code task passed independent review for this exact PR head commit. */
  linkedTaskReviewedHead?: boolean;
  linkedTaskId?: string;
  reviewRoundCount?: number;
}

export type MergeMethodRecommendationSource =
  | 'repo_policy'
  | 'heuristic'
  | 'viewer_default'
  | 'fallback';

export interface MergeMethodRecommendation {
  /** Always one of the repository-allowed merge methods. */
  method: PullRequestMergeMethod;
  /** Distinguishes real repo policy / viewer preference vs deterministic commit-history heuristics vs neutral fallback. */
  source: MergeMethodRecommendationSource;
  /** Short UI label naming the basis (Repository policy, Commit history, Repo default, Available default). */
  sourceLabel: string;
  /** Short, concrete, honest explanation grounded in observed policy or exact-head evidence. */
  reason: string;
  /** Exact head SHA this recommendation was computed for. */
  headRefOid?: string;
  /** Set when commit-history heuristics favored a method disabled by repository policy. */
  preferredMethodDisallowed?: PullRequestMergeMethod;
}

export interface MergeModalSelectionState {
  selectedMethod: PullRequestMergeMethod | null;
  manualSelection: boolean;
  lastHeadSha: string | null;
  refreshedHeadChange: { fromSha: string; toSha: string } | null;
  freshHeadAcknowledged: boolean;
}

export interface PullRequestMergeEligibility {
  canMerge: boolean;
  blockKind?: PullRequestMergeBlockKind;
  blockReason?: string;
  allowedMergeMethods: PullRequestMergeMethod[];
  defaultMergeMethod?: PullRequestMergeMethod;
}

export interface PullRequestItem {
  /** Stable identifier `${repoSlug.toLowerCase()}#${number}` */
  id: string;
  projectId: string;
  projectName: string;
  matchedProjectIds: string[];
  repoSlug: string;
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
  authorLogin?: string;
  updatedAt?: string;
  createdAt?: string;
  mergedAt?: string;
  closedAt?: string;
  mergeableRaw?: string;
  mergeStateStatus?: string;
  mergeability: PullRequestMergeability;
  mergeabilityDetail?: string;
  checks: PullRequestChecksSummary;
  taskLink?: PullRequestTaskLink;
  workerMatch: PullRequestWorkerMatch;
  /** True when the existing Update PR confirmation flow should be surfaced (after fresh passed review on updated commit). */
  canUpdatePr: boolean;
  /** Explains why Update PR is held (e.g. awaiting fresh review of local commit). */
  updatePrBlockedReason?: string;
  /** Strict server-confirmed readiness for showing the contextual Merge PR button. Fails closed on any ambiguity. */
  canMerge?: boolean;
  mergeEligibility?: PullRequestMergeEligibility;
}

export interface PullRequestsListRequest {
  /** Specific project ID, or 'all' / omitted for all configured projects. */
  projectId?: string;
  /** Bypass cache and backoff for an explicit user refresh. */
  force?: boolean;
}

export interface PullRequestsListResponse {
  ok: boolean;
  fetchedAt: string;
  projects: ProjectPullRequestSourceStatus[];
  pullRequests: PullRequestItem[];
  ghAvailable: boolean;
  ghAuthenticated: boolean;
  error?: string;
}

export interface ResolvePrConflictsRequest {
  projectId: string;
  prNumber: number;
  prUrl: string;
  headBranch: string;
  baseBranch: string;
  expectedHeadOid?: string;
  expectedWorkerSessionId: string;
  taskId?: string;
  confirmed: boolean;
}

export interface ResolvePrConflictsResult {
  ok: boolean;
  workerSessionId?: string;
  taskId?: string;
  alreadyInProgress?: boolean;
  error?: string;
  errorKind?:
    | 'confirmation_required'
    | 'not_conflicting'
    | 'pr_closed'
    | 'no_worker'
    | 'reviewer_rejected'
    | 'branch_mismatch'
    | 'protected_branch'
    | 'worker_busy'
    | 'duplicate_in_flight'
    | 'dispatch_failed'
    | 'unknown';
}

export interface PreviewMergePrRequest {
  projectId: string;
  prNumber: number;
  prUrl: string;
  repoSlug?: string;
  expectedHeadSha?: string;
  expectedHeadBranch?: string;
  expectedBaseBranch?: string;
  taskId?: string;
}

export interface PreviewMergePrResult {
  ok: boolean;
  canMerge: boolean;
  blockKind?: PullRequestMergeBlockKind;
  blockReason?: string;
  repoSlug: string;
  prNumber: number;
  prUrl: string;
  title: string;
  state: 'open' | 'closed' | 'merged';
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  mergeableRaw?: string;
  mergeStateStatus?: string;
  reviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | '' | null;
  checks: PullRequestChecksSummary;
  allowedMergeMethods: PullRequestMergeMethod[];
  viewerDefaultMergeMethod?: PullRequestMergeMethod;
  defaultMergeMethod?: PullRequestMergeMethod;
  mergeRecommendation?: MergeMethodRecommendation;
  commitCount?: number;
  viewerPermission?: string;
  taskId?: string;
  fetchedAt: string;
  error?: string;
}

export interface MergePrRequest {
  projectId: string;
  prNumber: number;
  prUrl: string;
  repoSlug?: string;
  expectedHeadBranch: string;
  expectedHeadSha: string;
  expectedBaseBranch: string;
  mergeMethod: PullRequestMergeMethod;
  taskId?: string;
  confirmed: boolean;
}

/**
 * What happened to the merged PR's linked task chat. Only ever set after GitHub confirmed the merge:
 * - `settled` / `already_settled`: the exact original worker chat is settled
 * - `busy`: it (or something it started) is still working, so it was left alone
 * - `needs_attention`: it is waiting on the user or stopped on an error, so it was left alone
 * - `unverified`: a task is linked, but its chat could not be proven to be this PR's worker
 * - `not_linked`: no task chat is linked to this PR
 */
export type MergedTaskChatOutcome =
  | 'settled'
  | 'already_settled'
  | 'busy'
  | 'needs_attention'
  | 'unverified'
  | 'not_linked';

/** Sentence for the merge success notice; empty when there is nothing worth telling the user. */
export function describeMergedTaskChat(outcome: MergedTaskChatOutcome | undefined): string {
  switch (outcome) {
    case 'settled':
      return 'Its task chat was settled.';
    case 'busy':
      return 'Its task chat is still working, so it was not settled.';
    case 'needs_attention':
      return 'Its task chat needs your attention, so it was not settled.';
    case 'unverified':
      return 'Its task chat could not be verified, so it was not settled.';
    default:
      return '';
  }
}

export interface MergePrResult {
  ok: boolean;
  merged?: boolean;
  prNumber?: number;
  prUrl?: string;
  headSha?: string;
  baseBranch?: string;
  mergeMethod?: PullRequestMergeMethod;
  mergeCommitSha?: string;
  taskId?: string;
  taskChat?: MergedTaskChatOutcome;
  alreadyInProgress?: boolean;
  errorKind?: PullRequestMergeBlockKind;
  error?: string;
}

// ── Remote mergeability & checks mapping ────────────────────────────────────────────────────────

/**
 * Maps GitHub's `mergeable` and `mergeStateStatus` into an explicit mergeability state.
 * NEVER treats UNKNOWN, checking, empty, or unrecognized values as a conflict.
 */
export function mapRemoteMergeability(input: {
  state: 'open' | 'closed' | 'merged';
  mergeable?: unknown;
  mergeStateStatus?: unknown;
}): { mergeability: PullRequestMergeability; detail?: string } {
  if (input.state !== 'open') {
    return { mergeability: 'not_applicable' };
  }
  const mergeable = typeof input.mergeable === 'string' ? input.mergeable.trim().toUpperCase() : '';
  const mergeState = typeof input.mergeStateStatus === 'string' ? input.mergeStateStatus.trim().toUpperCase() : '';

  // Only verified GitHub conflict states map to 'conflicting'.
  if (mergeable === 'CONFLICTING' || mergeState === 'DIRTY') {
    return { mergeability: 'conflicting', detail: 'Merge conflicts with base branch' };
  }

  // Explicitly distinguish GitHub's lazy UNKNOWN / computing state from conflict.
  if (mergeable === 'UNKNOWN' || mergeState === 'UNKNOWN') {
    return { mergeability: 'checking', detail: 'GitHub is checking mergeability' };
  }

  if (mergeable === 'MERGEABLE') {
    if (mergeState === 'BEHIND') {
      return { mergeability: 'mergeable', detail: 'Behind base branch (no conflicts reported)' };
    }
    if (mergeState === 'BLOCKED') {
      return { mergeability: 'mergeable', detail: 'Merge blocked by branch rules or required checks' };
    }
    if (mergeState === 'UNSTABLE') {
      return { mergeability: 'mergeable', detail: 'No conflicts (failing or unstable checks)' };
    }
    if (mergeState === 'DRAFT') {
      return { mergeability: 'mergeable', detail: 'Draft PR (no conflicts reported)' };
    }
    return { mergeability: 'mergeable', detail: 'No conflicts with base branch' };
  }

  if (mergeState === 'CLEAN' || mergeState === 'HAS_HOOKS') {
    return { mergeability: 'mergeable', detail: 'No conflicts with base branch' };
  }
  if (mergeState === 'BEHIND') {
    return { mergeability: 'mergeable', detail: 'Behind base branch (no conflicts reported)' };
  }
  if (mergeState === 'BLOCKED') {
    return { mergeability: 'mergeable', detail: 'Merge blocked by branch rules or required checks' };
  }
  if (mergeState === 'UNSTABLE') {
    return { mergeability: 'mergeable', detail: 'No conflicts (failing or unstable checks)' };
  }
  if (mergeState === 'DRAFT') {
    return { mergeability: 'unknown', detail: 'Draft PR — mergeability not reported' };
  }

  return { mergeability: 'unknown', detail: 'Mergeability status unknown' };
}

const FAILING_CHECK_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'CANCELLED',
  'STALE',
  'ERROR',
]);
const PASSING_CHECK_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const PENDING_CHECK_STATUSES = new Set(['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED', 'EXPECTED']);

/** Summarizes GitHub's `statusCheckRollup` array without inventing passing status for unknowns. */
export function mapStatusCheckRollup(raw: unknown): PullRequestChecksSummary {
  if (raw === undefined || raw === null) {
    return { state: 'unknown', total: 0, passed: 0, failed: 0, pending: 0 };
  }
  if (!Array.isArray(raw)) {
    return { state: 'unknown', total: 0, passed: 0, failed: 0, pending: 0 };
  }
  if (raw.length === 0) {
    return { state: 'none', total: 0, passed: 0, failed: 0, pending: 0 };
  }

  let passed = 0;
  let failed = 0;
  let pending = 0;
  let unrecognized = 0;

  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      unrecognized++;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const conclusion = typeof rec.conclusion === 'string' ? rec.conclusion.trim().toUpperCase() : '';
    const status = typeof rec.status === 'string' ? rec.status.trim().toUpperCase() : '';
    const state = typeof rec.state === 'string' ? rec.state.trim().toUpperCase() : '';

    if (FAILING_CHECK_CONCLUSIONS.has(conclusion) || FAILING_CHECK_CONCLUSIONS.has(state)) {
      failed++;
    } else if (PENDING_CHECK_STATUSES.has(status) || PENDING_CHECK_STATUSES.has(state)) {
      pending++;
    } else if (PASSING_CHECK_CONCLUSIONS.has(conclusion) || PASSING_CHECK_CONCLUSIONS.has(state)) {
      passed++;
    } else if (status === 'COMPLETED' && !conclusion) {
      unrecognized++;
    } else {
      unrecognized++;
    }
  }

  const total = raw.length;
  let rollupState: PullRequestChecksState;
  if (failed > 0) rollupState = 'failing';
  else if (pending > 0) rollupState = 'pending';
  else if (unrecognized > 0 && passed === 0) rollupState = 'unknown';
  else if (passed > 0 && unrecognized === 0) rollupState = 'passing';
  else rollupState = 'unknown';

  return { state: rollupState, total, passed, failed, pending };
}

export interface RawGhListedPr {
  number?: unknown;
  url?: unknown;
  title?: unknown;
  state?: unknown;
  isDraft?: unknown;
  reviewDecision?: unknown;
  headRefName?: unknown;
  baseRefName?: unknown;
  headRefOid?: unknown;
  mergeable?: unknown;
  mergeStateStatus?: unknown;
  statusCheckRollup?: unknown;
  author?: { login?: unknown } | null;
  updatedAt?: unknown;
  createdAt?: unknown;
  mergedAt?: unknown;
  closedAt?: unknown;
}

export interface ParsedGhListedPr {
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
  authorLogin?: string;
  updatedAt?: string;
  createdAt?: string;
  mergedAt?: string;
  closedAt?: string;
  mergeableRaw?: string;
  mergeStateStatus?: string;
  mergeability: PullRequestMergeability;
  mergeabilityDetail?: string;
  checks: PullRequestChecksSummary;
}

export function parseGhListedPr(raw: RawGhListedPr | null | undefined): ParsedGhListedPr | null {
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

  const mergeableRaw = typeof raw.mergeable === 'string' && raw.mergeable.trim() ? raw.mergeable.trim() : undefined;
  const mergeStateStatus =
    typeof raw.mergeStateStatus === 'string' && raw.mergeStateStatus.trim() ? raw.mergeStateStatus.trim() : undefined;
  const { mergeability, detail: mergeabilityDetail } = mapRemoteMergeability({
    state: stateRaw,
    mergeable: mergeableRaw,
    mergeStateStatus,
  });

  const authorLogin =
    raw.author && typeof raw.author === 'object' && typeof raw.author.login === 'string' && raw.author.login.trim()
      ? raw.author.login.trim()
      : undefined;

  return {
    number: num,
    url,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : `PR #${num}`,
    state: stateRaw,
    isDraft,
    ...(reviewDecision !== undefined ? { reviewDecision } : {}),
    displayState: derivePrDisplayState({ state: stateRaw, isDraft, reviewDecision }),
    headRefName: typeof raw.headRefName === 'string' ? raw.headRefName.trim() : '',
    baseRefName: typeof raw.baseRefName === 'string' ? raw.baseRefName.trim() : '',
    ...(typeof raw.headRefOid === 'string' && raw.headRefOid.trim() ? { headRefOid: raw.headRefOid.trim() } : {}),
    ...(authorLogin ? { authorLogin } : {}),
    ...(typeof raw.updatedAt === 'string' && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
    ...(typeof raw.createdAt === 'string' && raw.createdAt ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.mergedAt === 'string' && raw.mergedAt ? { mergedAt: raw.mergedAt } : {}),
    ...(typeof raw.closedAt === 'string' && raw.closedAt ? { closedAt: raw.closedAt } : {}),
    ...(mergeableRaw ? { mergeableRaw } : {}),
    ...(mergeStateStatus ? { mergeStateStatus } : {}),
    mergeability,
    ...(mergeabilityDetail ? { mergeabilityDetail } : {}),
    checks: mapStatusCheckRollup(raw.statusCheckRollup),
  };
}

// ── Persisted project filter & view filtering ───────────────────────────────────────────────────

export const PULL_REQUESTS_ALL_PROJECTS = 'all';
export const PULL_REQUESTS_PROJECT_FILTER_STORAGE_KEY = 'chudcode:pull-requests-selected-project:v1';
export const PULL_REQUESTS_STATE_FILTER_STORAGE_KEY = 'chudcode:pull-requests-state-filter:v1';

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getDefaultStorage(): StorageLike | null {
  try {
    return (globalThis as { localStorage?: StorageLike }).localStorage ?? null;
  } catch {
    return null;
  }
}

export function readPullRequestsProjectFilter(storage: StorageLike | null = getDefaultStorage()): string {
  try {
    const saved = storage?.getItem(PULL_REQUESTS_PROJECT_FILTER_STORAGE_KEY)?.trim();
    return saved || PULL_REQUESTS_ALL_PROJECTS;
  } catch {
    return PULL_REQUESTS_ALL_PROJECTS;
  }
}

export function savePullRequestsProjectFilter(
  projectId: string,
  storage: StorageLike | null = getDefaultStorage()
): void {
  try {
    const clean = projectId.trim() || PULL_REQUESTS_ALL_PROJECTS;
    storage?.setItem(PULL_REQUESTS_PROJECT_FILTER_STORAGE_KEY, clean);
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/**
 * Resolves the active Pull Requests project filter without resetting a saved project back to "all"
 * while projects are still loading/hydrating at startup.
 */
export function resolvePullRequestsProjectFilter(
  savedProjectId: string,
  projects: readonly { id: string }[],
  hydrated = true
): string {
  if (!savedProjectId || savedProjectId === PULL_REQUESTS_ALL_PROJECTS) {
    return PULL_REQUESTS_ALL_PROJECTS;
  }
  if (!hydrated || projects.length === 0) {
    return savedProjectId;
  }
  return projects.some((p) => p.id === savedProjectId) ? savedProjectId : PULL_REQUESTS_ALL_PROJECTS;
}

export function readPullRequestsStateFilter(
  storage: StorageLike | null = getDefaultStorage()
): PullRequestStateFilter {
  try {
    const saved = storage?.getItem(PULL_REQUESTS_STATE_FILTER_STORAGE_KEY);
    if (saved === 'open' || saved === 'merged' || saved === 'closed' || saved === 'all') {
      return saved;
    }
  } catch {
    // ignore
  }
  return 'open';
}

export function savePullRequestsStateFilter(
  state: PullRequestStateFilter,
  storage: StorageLike | null = getDefaultStorage()
): void {
  try {
    storage?.setItem(PULL_REQUESTS_STATE_FILTER_STORAGE_KEY, state);
  } catch {
    // ignore
  }
}

export interface PullRequestFilterCounts {
  all: number;
  open: number;
  merged: number;
  closed: number;
  conflicting: number;
  needsAttention: number;
  readyToUpdate: number;
}

export function isPullRequestNeedsAttention(pr: PullRequestItem): boolean {
  if (pr.state !== 'open') return false;
  if (pr.mergeability === 'conflicting') return true;
  if (pr.displayState === 'changes_requested') return true;
  if (pr.checks.state === 'failing') return true;
  const repairStatus = pr.taskLink?.conflictRepair?.status;
  if (repairStatus === 'blocked' || repairStatus === 'ready_to_update') return true;
  if (pr.taskLink?.phase === 'blocked' || pr.taskLink?.phase === 'changes requested') return true;
  return false;
}

export function countPullRequestStates(items: readonly PullRequestItem[]): PullRequestFilterCounts {
  let open = 0;
  let merged = 0;
  let closed = 0;
  let conflicting = 0;
  let needsAttention = 0;
  let readyToUpdate = 0;
  for (const pr of items) {
    if (pr.state === 'open') {
      open++;
      if (pr.mergeability === 'conflicting') conflicting++;
      if (isPullRequestNeedsAttention(pr)) needsAttention++;
      if (pr.canUpdatePr) readyToUpdate++;
    } else if (pr.state === 'merged') {
      merged++;
    } else if (pr.state === 'closed') {
      closed++;
    }
  }
  return {
    all: items.length,
    open,
    merged,
    closed,
    conflicting,
    needsAttention,
    readyToUpdate,
  };
}

export function filterPullRequests(
  items: readonly PullRequestItem[],
  opts: {
    projectId: string;
    stateFilter: PullRequestStateFilter;
    onlyConflicting?: boolean;
    onlyNeedsAttention?: boolean;
    searchQuery?: string;
  }
): PullRequestItem[] {
  const q = (opts.searchQuery || '').trim().toLowerCase();
  const filtered = items.filter((pr) => {
    if (
      opts.projectId !== PULL_REQUESTS_ALL_PROJECTS &&
      pr.projectId !== opts.projectId &&
      !pr.matchedProjectIds.includes(opts.projectId)
    ) {
      return false;
    }
    if (opts.stateFilter !== 'all' && pr.state !== opts.stateFilter) return false;
    if (opts.onlyConflicting && !(pr.state === 'open' && pr.mergeability === 'conflicting')) return false;
    if (opts.onlyNeedsAttention && !isPullRequestNeedsAttention(pr)) return false;
    if (q) {
      const hay = [
        `#${pr.number}`,
        pr.title,
        pr.headRefName,
        pr.baseRefName,
        pr.repoSlug,
        pr.projectName,
        pr.authorLogin || '',
        pr.taskLink?.taskId || '',
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  // Sort: open actionable items first (ready to update / conflicts / changes requested / failing checks), then most recently updated.
  const priorityRank = (pr: PullRequestItem): number => {
    if (pr.state !== 'open') return pr.state === 'merged' ? 50 : 60;
    if (pr.canUpdatePr) return 1;
    if (pr.taskLink?.conflictRepair?.status === 'in_progress' || pr.taskLink?.conflictRepair?.status === 'reviewing') return 2;
    if (pr.mergeability === 'conflicting') return 3;
    if (pr.displayState === 'changes_requested' || pr.taskLink?.phase === 'changes requested') return 4;
    if (pr.checks.state === 'failing') return 5;
    if (pr.displayState === 'approved') return 6;
    if (pr.isDraft) return 8;
    return 7;
  };

  return [...filtered].sort((a, b) => {
    const rankDiff = priorityRank(a) - priorityRank(b);
    if (rankDiff !== 0) return rankDiff;
    const timeDiff = Date.parse(b.updatedAt || '') - Date.parse(a.updatedAt || '');
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return b.number - a.number;
  });
}

// ── Strict fail-closed PR merge readiness & repository merge capability parsing ─────────────────

const AUTHORIZED_MERGE_PERMISSIONS = new Set(['ADMIN', 'MAINTAIN', 'WRITE']);
const SHA_RE = /^[0-9a-f]{40,64}$/i;

export function isPullRequestMergeMethod(value: unknown): value is PullRequestMergeMethod {
  return value === 'merge' || value === 'squash' || value === 'rebase';
}

export function formatMergeMethodLabel(method: PullRequestMergeMethod): string {
  switch (method) {
    case 'merge':
      return 'Create a merge commit';
    case 'squash':
      return 'Squash and merge';
    case 'rebase':
      return 'Rebase and merge';
  }
}

/**
 * Parses `gh repo view --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed,viewerDefaultMergeMethod,viewerPermission,isArchived`.
 * Fails closed (returns null) if permissions or merge settings are missing or malformed.
 */
export function parseGhRepoCapabilities(raw: unknown): RepoMergeCapabilities | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.mergeCommitAllowed !== 'boolean' &&
    typeof rec.squashMergeAllowed !== 'boolean' &&
    typeof rec.rebaseMergeAllowed !== 'boolean'
  ) {
    return null;
  }
  const viewerPermission = typeof rec.viewerPermission === 'string' ? rec.viewerPermission.trim().toUpperCase() : '';
  if (!viewerPermission) return null;

  const isArchived = rec.isArchived === true;
  const allowedMergeMethods: PullRequestMergeMethod[] = [];
  if (rec.mergeCommitAllowed === true) allowedMergeMethods.push('merge');
  if (rec.squashMergeAllowed === true) allowedMergeMethods.push('squash');
  if (rec.rebaseMergeAllowed === true) allowedMergeMethods.push('rebase');

  const rawDefault =
    typeof rec.viewerDefaultMergeMethod === 'string' ? rec.viewerDefaultMergeMethod.trim().toUpperCase() : '';
  let viewerDefaultMergeMethod: PullRequestMergeMethod | undefined;
  if (rawDefault === 'MERGE' && allowedMergeMethods.includes('merge')) viewerDefaultMergeMethod = 'merge';
  else if (rawDefault === 'SQUASH' && allowedMergeMethods.includes('squash')) viewerDefaultMergeMethod = 'squash';
  else if (rawDefault === 'REBASE' && allowedMergeMethods.includes('rebase')) viewerDefaultMergeMethod = 'rebase';
  const defaultMergeMethod: PullRequestMergeMethod | undefined = viewerDefaultMergeMethod ?? allowedMergeMethods[0];

  const viewerCanMerge = !isArchived && AUTHORIZED_MERGE_PERMISSIONS.has(viewerPermission);

  return {
    viewerPermission,
    viewerCanMerge,
    isArchived,
    allowedMergeMethods,
    ...(viewerDefaultMergeMethod ? { viewerDefaultMergeMethod } : {}),
    ...(defaultMergeMethod ? { defaultMergeMethod } : {}),
  };
}

/**
 * Parses read-only GitHub GraphQL PR commit/file evidence bound to the exact PR head SHA.
 * Returns null whenever required head/commit fields are absent or malformed so callers degrade
 * honestly to neutral repo default rather than inventing certainty.
 */
export function parseGhPrMergeEvidence(raw: unknown): PullRequestMergeEvidence | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  if (Array.isArray(root.errors) && root.errors.length > 0) return null;

  let prNode: Record<string, unknown> | null = null;
  if (root.data && typeof root.data === 'object' && !Array.isArray(root.data)) {
    const repo = (root.data as Record<string, unknown>).repository;
    if (!repo || typeof repo !== 'object' || Array.isArray(repo)) return null;
    const pr = (repo as Record<string, unknown>).pullRequest;
    if (!pr || typeof pr !== 'object' || Array.isArray(pr)) return null;
    prNode = pr as Record<string, unknown>;
  } else if ('headRefOid' in root && 'commits' in root) {
    prNode = root;
  }
  if (!prNode) return null;

  const headRefOid = typeof prNode.headRefOid === 'string' ? prNode.headRefOid.trim() : '';
  if (!SHA_RE.test(headRefOid)) return null;

  const commitsConn = prNode.commits;
  if (!commitsConn || typeof commitsConn !== 'object' || Array.isArray(commitsConn)) return null;
  const commitsRec = commitsConn as Record<string, unknown>;
  const totalCount = typeof commitsRec.totalCount === 'number' ? commitsRec.totalCount : Number(commitsRec.totalCount);
  if (!Number.isInteger(totalCount) || totalCount <= 0) return null;
  if (!Array.isArray(commitsRec.nodes) || commitsRec.nodes.length === 0) return null;

  const commits: PullRequestCommitEvidence[] = [];
  for (const node of commitsRec.nodes) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
    const nodeRec = node as Record<string, unknown>;
    const commitObj =
      nodeRec.commit && typeof nodeRec.commit === 'object' && !Array.isArray(nodeRec.commit)
        ? (nodeRec.commit as Record<string, unknown>)
        : nodeRec;
    const oid = typeof commitObj.oid === 'string' ? commitObj.oid.trim() : '';
    if (!SHA_RE.test(oid)) continue;
    const messageHeadline =
      typeof commitObj.messageHeadline === 'string' ? commitObj.messageHeadline.trim() : '';
    const messageBody =
      typeof commitObj.messageBody === 'string' && commitObj.messageBody.trim()
        ? commitObj.messageBody.trim()
        : undefined;
    const parentsRec =
      commitObj.parents && typeof commitObj.parents === 'object' && !Array.isArray(commitObj.parents)
        ? (commitObj.parents as Record<string, unknown>)
        : null;
    const rawParentCount =
      typeof parentsRec?.totalCount === 'number'
        ? parentsRec.totalCount
        : typeof commitObj.parentCount === 'number'
          ? commitObj.parentCount
          : 1;
    const parentCount = Number.isInteger(rawParentCount) && rawParentCount >= 0 ? rawParentCount : 1;
    const additions =
      typeof commitObj.additions === 'number' && Number.isFinite(commitObj.additions) && commitObj.additions >= 0
        ? commitObj.additions
        : undefined;
    const deletions =
      typeof commitObj.deletions === 'number' && Number.isFinite(commitObj.deletions) && commitObj.deletions >= 0
        ? commitObj.deletions
        : undefined;
    commits.push({
      oid,
      messageHeadline,
      ...(messageBody ? { messageBody } : {}),
      parentCount,
      ...(additions !== undefined ? { additions } : {}),
      ...(deletions !== undefined ? { deletions } : {}),
    });
  }
  if (commits.length === 0) return null;

  let files: PullRequestFileEvidence[] | undefined;
  const filesConn = prNode.files;
  if (filesConn && typeof filesConn === 'object' && !Array.isArray(filesConn)) {
    const fileNodes = (filesConn as Record<string, unknown>).nodes;
    if (Array.isArray(fileNodes)) {
      const parsedFiles: PullRequestFileEvidence[] = [];
      for (const f of fileNodes) {
        if (!f || typeof f !== 'object' || Array.isArray(f)) continue;
        const fr = f as Record<string, unknown>;
        const filePath = typeof fr.path === 'string' ? fr.path.trim() : '';
        if (!filePath) continue;
        const additions =
          typeof fr.additions === 'number' && Number.isFinite(fr.additions) && fr.additions >= 0
            ? fr.additions
            : undefined;
        const deletions =
          typeof fr.deletions === 'number' && Number.isFinite(fr.deletions) && fr.deletions >= 0
            ? fr.deletions
            : undefined;
        parsedFiles.push({
          path: filePath,
          ...(additions !== undefined ? { additions } : {}),
          ...(deletions !== undefined ? { deletions } : {}),
        });
      }
      if (parsedFiles.length > 0) files = parsedFiles;
    }
  }

  const baseRefName =
    typeof prNode.baseRefName === 'string' && prNode.baseRefName.trim() ? prNode.baseRefName.trim() : undefined;
  const additions =
    typeof prNode.additions === 'number' && Number.isFinite(prNode.additions) && prNode.additions >= 0
      ? prNode.additions
      : undefined;
  const deletions =
    typeof prNode.deletions === 'number' && Number.isFinite(prNode.deletions) && prNode.deletions >= 0
      ? prNode.deletions
      : undefined;
  const changedFiles =
    typeof prNode.changedFiles === 'number' && Number.isFinite(prNode.changedFiles) && prNode.changedFiles >= 0
      ? prNode.changedFiles
      : undefined;

  return {
    headRefOid,
    ...(baseRefName ? { baseRefName } : {}),
    commitCount: totalCount,
    commits,
    ...(additions !== undefined ? { additions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
    ...(changedFiles !== undefined ? { changedFiles } : {}),
    ...(files ? { files } : {}),
  };
}

const MIGRATION_FILE_RE =
  /(?:^|\/)(?:migrations?|prisma\/migrations|supabase\/migrations|alembic\/versions|db\/migrate|flyway|liquibase)\/|\.sql$/i;
const EXPLICIT_ITERATIVE_COMMIT_RE = /^(?:fixup!|squash!|amend!|wip\b|\[wip\]|tmp\b|temp\b)/i;
const SUBSTANTIVE_CHURN_THRESHOLD = 15;
const TINY_CHURN_THRESHOLD = 10;

export interface RecommendPrMergeMethodInput {
  allowedMergeMethods: readonly PullRequestMergeMethod[];
  viewerDefaultMergeMethod?: PullRequestMergeMethod;
  headRefOid?: string;
  baseRefName?: string;
  evidence?: PullRequestMergeEvidence | null;
}

/**
 * Deterministically recommends a repository-allowed GitHub merge method using:
 * 1. Repository-enforced single-method policy first (distinct from viewer preference and heuristics).
 * 2. Read-only commit/file/task evidence bound to the exact fresh PR head SHA (no title-guessing).
 * 3. Honest neutral fallback to GitHub's viewer/repo default (or first allowed method) when evidence is missing or neutral.
 */
export function recommendPrMergeMethod(
  input: RecommendPrMergeMethodInput
): MergeMethodRecommendation | undefined {
  const allowedList = input.allowedMergeMethods.filter(isPullRequestMergeMethod);
  if (allowedList.length === 0) return undefined;
  const allowed = new Set<PullRequestMergeMethod>(allowedList);
  const headRefOid = input.headRefOid?.trim() || undefined;
  const baseLabel = input.baseRefName?.trim() || 'target branch';
  const viewerDefault =
    input.viewerDefaultMergeMethod && allowed.has(input.viewerDefaultMergeMethod)
      ? input.viewerDefaultMergeMethod
      : undefined;

  // 1. Repository-enforced single allowed method always wins and is labeled honestly as policy.
  if (allowedList.length === 1) {
    return {
      method: allowedList[0]!,
      source: 'repo_policy',
      sourceLabel: 'Repository policy',
      reason: 'Only merge method enabled by repository settings.',
      ...(headRefOid ? { headRefOid } : {}),
    };
  }

  const neutralFallback = (context?: string): MergeMethodRecommendation => {
    if (viewerDefault) {
      return {
        method: viewerDefault,
        source: 'viewer_default',
        sourceLabel: 'Repo default',
        reason: context
          ? `${context}; using repository default preference.`
          : 'Using repository default merge preference.',
        ...(headRefOid ? { headRefOid } : {}),
      };
    }
    return {
      method: allowedList[0]!,
      source: 'fallback',
      sourceLabel: 'Available default',
      reason: context
        ? `${context}; using the first repository-allowed method.`
        : 'Using the first repository-allowed merge method.',
      ...(headRefOid ? { headRefOid } : {}),
    };
  };

  // 2. Verify exact-head binding before applying any commit-history heuristic.
  const ev = input.evidence;
  if (!ev || ev.commitCount <= 0 || ev.commits.length === 0) {
    return neutralFallback('Commit history details were not available');
  }
  const tipCommit = ev.commits[ev.commits.length - 1];
  if (
    headRefOid &&
    (ev.headRefOid.toLowerCase() !== headRefOid.toLowerCase() ||
      !tipCommit ||
      tipCommit.oid.toLowerCase() !== headRefOid.toLowerCase())
  ) {
    return neutralFallback('Commit history did not match the current head SHA');
  }

  const commitCount = ev.commitCount;
  const commits = ev.commits;
  const hasMergeCommits = commits.some((c) => c.parentCount > 1);
  const hasExplicitIterative = commits.some((c) => EXPLICIT_ITERATIVE_COMMIT_RE.test(c.messageHeadline.trim()));
  const hasCommitDiffStats = commits.every(
    (c) => typeof c.additions === 'number' && typeof c.deletions === 'number'
  );
  const commitChurns = hasCommitDiffStats
    ? commits.map((c) => (c.additions ?? 0) + (c.deletions ?? 0))
    : [];
  const substantiveCount = hasCommitDiffStats
    ? commitChurns.filter((n) => n >= SUBSTANTIVE_CHURN_THRESHOLD).length
    : 0;
  const tinyCount = hasCommitDiffStats
    ? commitChurns.filter((n) => n < TINY_CHURN_THRESHOLD).length
    : 0;
  const hasMigrationFiles = Boolean(ev.files?.some((f) => MIGRATION_FILE_RE.test(f.path)));
  const linkedReviewed = ev.linkedTaskReviewedHead === true;
  const taskTag = linkedReviewed && ev.linkedTaskId ? ev.linkedTaskId : undefined;

  // Rule A: Shared history / merge commits inside PR branch -> preserve ancestry with merge commit if allowed.
  if (hasMergeCommits) {
    if (allowed.has('merge')) {
      return {
        method: 'merge',
        source: 'heuristic',
        sourceLabel: 'Commit history',
        reason: `${commitCount} ${commitCount === 1 ? 'commit includes' : 'commits include'} merge history; a merge commit preserves shared branch ancestry.`,
        ...(headRefOid ? { headRefOid } : {}),
      };
    }
    if (allowed.has('squash')) {
      return {
        method: 'squash',
        source: 'heuristic',
        sourceLabel: 'Commit history',
        reason: `${commitCount} commits include merge history and merge commits are disabled by repo policy; squash avoids replaying merge commits.`,
        preferredMethodDisallowed: 'merge',
        ...(headRefOid ? { headRefOid } : {}),
      };
    }
    return neutralFallback('Merge commits are disabled by repository settings');
  }

  // Rule B: Single linear commit -> squash if allowed, else rebase if allowed (avoids unnecessary merge bubble).
  if (commitCount === 1) {
    if (allowed.has('squash')) {
      return {
        method: 'squash',
        source: 'heuristic',
        sourceLabel: 'Commit history',
        reason: `Single commit on this PR; squash lands it as one clean commit on ${baseLabel}.`,
        ...(headRefOid ? { headRefOid } : {}),
      };
    }
    if (allowed.has('rebase')) {
      return {
        method: 'rebase',
        source: 'heuristic',
        sourceLabel: 'Commit history',
        reason: `Single linear commit and squash is disabled; rebase lands it cleanly on ${baseLabel}.`,
        preferredMethodDisallowed: 'squash',
        ...(headRefOid ? { headRefOid } : {}),
      };
    }
    return neutralFallback('Single commit on this PR');
  }

  // Rule C: Clearly iterative multi-commit PR (explicit WIP/fixup markers, 1 main + tiny <10-line tweaks, or many small commits).
  const oneMainPlusTinyFollowups =
    hasCommitDiffStats &&
    !(linkedReviewed && hasMigrationFiles) &&
    substantiveCount === 1 &&
    tinyCount === commits.length - 1;
  const manySmallIterative =
    hasCommitDiffStats && commitCount >= 5 && tinyCount >= Math.ceil(commits.length * 0.6);

  if (hasExplicitIterative || oneMainPlusTinyFollowups || manySmallIterative) {
    if (allowed.has('squash')) {
      const reason = hasExplicitIterative
        ? `${commitCount} commits include WIP/fixup commits; squash combines them into one clean commit.`
        : oneMainPlusTinyFollowups
          ? `${commitCount} commits (1 main change + ${tinyCount} small follow-up ${tinyCount === 1 ? 'commit' : 'commits'}); squash keeps ${baseLabel} history clean.`
          : `${commitCount} small iterative commits; squash combines them into one clean commit.`;
      return {
        method: 'squash',
        source: 'heuristic',
        sourceLabel: 'Commit history',
        reason,
        ...(headRefOid ? { headRefOid } : {}),
      };
    }
    if (allowed.has('merge')) {
      return {
        method: 'merge',
        source: 'heuristic',
        sourceLabel: 'Commit history',
        reason: `${commitCount} iterative commits and squash is disabled by repo policy; a merge commit keeps the PR grouped cleanly.`,
        preferredMethodDisallowed: 'squash',
        ...(headRefOid ? { headRefOid } : {}),
      };
    }
    return neutralFallback(`${commitCount} iterative commits and squash is disabled`);
  }

  // Rule D: Multiple substantive distinct commits / linked reviewed task / migration changes -> preserve ancestry.
  const hasDistinctSubstantiveCommits =
    (hasCommitDiffStats && substantiveCount >= 2) ||
    (linkedReviewed && commitCount <= 4 && (!hasCommitDiffStats || substantiveCount >= 2 || hasMigrationFiles));

  if (hasDistinctSubstantiveCommits) {
    const countPart =
      hasCommitDiffStats && substantiveCount >= 2
        ? substantiveCount === commitCount
          ? `${commitCount} substantive commits`
          : `${commitCount} commits (${substantiveCount} substantive)`
        : `${commitCount} commits`;
    const contextPart =
      taskTag && hasMigrationFiles
        ? ` on reviewed task ${taskTag} touching migration files`
        : taskTag
          ? ` on reviewed task ${taskTag}`
          : hasMigrationFiles
            ? ' touching migration files'
            : '';
    const fact = `${countPart}${contextPart}`;

    if (allowed.has('merge')) {
      return {
        method: 'merge',
        source: 'heuristic',
        sourceLabel: 'Commit history',
        reason: `${fact}; a merge commit preserves distinct commit ancestry.`,
        ...(headRefOid ? { headRefOid } : {}),
      };
    }
    if (allowed.has('rebase') && commitCount <= 6) {
      return {
        method: 'rebase',
        source: 'heuristic',
        sourceLabel: 'Commit history',
        reason: `${fact} and merge commits are disabled; rebase preserves each linear commit.`,
        preferredMethodDisallowed: 'merge',
        ...(headRefOid ? { headRefOid } : {}),
      };
    }
    return neutralFallback(`${fact} and ancestry-preserving merge is disabled`);
  }

  // Rule E: Ambiguous or insufficient diff evidence -> never guess from commit titles; fall back honestly.
  return neutralFallback(`${commitCount} commits with no strong history signal`);
}

/**
 * Computes the next Merge PR modal selection & head-refresh confirmation state when a fresh preview arrives:
 * - Preselects the recommended method on initial preview and whenever the PR head SHA changes.
 * - Preserves a manual method choice on an unchanged head SHA (as long as the method remains allowed).
 * - Requires conscious acknowledgment whenever the PR head SHA changes compared to the previously viewed/opened commit.
 */
export function resolveMergeModalStateOnPreview(
  prev: MergeModalSelectionState,
  preview: PreviewMergePrResult,
  initialPrHeadSha?: string
): MergeModalSelectionState {
  const recommended: PullRequestMergeMethod | null =
    (preview.mergeRecommendation?.method &&
    preview.allowedMergeMethods.includes(preview.mergeRecommendation.method)
      ? preview.mergeRecommendation.method
      : null) ??
    (preview.defaultMergeMethod && preview.allowedMergeMethods.includes(preview.defaultMergeMethod)
      ? preview.defaultMergeMethod
      : null) ??
    preview.allowedMergeMethods[0] ??
    null;

  const nextHead = preview.headRefOid?.trim() || null;
  const initialHead = initialPrHeadSha?.trim() || null;

  // First preview load in this modal lifecycle
  if (!prev.lastHeadSha) {
    const driftedFromRow = Boolean(
      initialHead && nextHead && initialHead.toLowerCase() !== nextHead.toLowerCase()
    );
    return {
      selectedMethod: recommended,
      manualSelection: false,
      lastHeadSha: nextHead,
      refreshedHeadChange: driftedFromRow ? { fromSha: initialHead!, toSha: nextHead! } : null,
      freshHeadAcknowledged: false,
    };
  }

  const headChanged = Boolean(nextHead && prev.lastHeadSha.toLowerCase() !== nextHead.toLowerCase());
  if (headChanged) {
    return {
      selectedMethod: recommended,
      manualSelection: false,
      lastHeadSha: nextHead,
      refreshedHeadChange: { fromSha: prev.lastHeadSha, toSha: nextHead! },
      freshHeadAcknowledged: false,
    };
  }

  // Unchanged head SHA: never override the user's explicit manual method choice if still allowed.
  const keepManual = Boolean(
    prev.manualSelection &&
      prev.selectedMethod &&
      preview.allowedMergeMethods.includes(prev.selectedMethod)
  );
  return {
    selectedMethod: keepManual ? prev.selectedMethod : recommended,
    manualSelection: keepManual,
    lastHeadSha: nextHead ?? prev.lastHeadSha,
    refreshedHeadChange: prev.refreshedHeadChange,
    freshHeadAcknowledged: prev.freshHeadAcknowledged,
  };
}

/**
 * Parses GitHub GraphQL pull request merge-queue policy response.
 * Fails closed (returns null) if GraphQL returned errors, repository/pullRequest is missing,
 * or explicit boolean `isMergeQueueEnabled` / `isInMergeQueue` fields are absent.
 */
export function parseGhPrMergeQueueStatus(raw: unknown): PullRequestMergeQueueStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  if (Array.isArray(root.errors) && root.errors.length > 0) return null;

  let prNode: Record<string, unknown> | null = null;
  if (root.data && typeof root.data === 'object' && !Array.isArray(root.data)) {
    const repo = (root.data as Record<string, unknown>).repository;
    if (!repo || typeof repo !== 'object' || Array.isArray(repo)) return null;
    const pr = (repo as Record<string, unknown>).pullRequest;
    if (!pr || typeof pr !== 'object' || Array.isArray(pr)) return null;
    prNode = pr as Record<string, unknown>;
  } else if ('isMergeQueueEnabled' in root || 'isInMergeQueue' in root) {
    prNode = root;
  }
  if (!prNode) return null;

  if (typeof prNode.isMergeQueueEnabled !== 'boolean' || typeof prNode.isInMergeQueue !== 'boolean') {
    return null;
  }

  const hasMergeQueueObj = prNode.mergeQueue !== null && prNode.mergeQueue !== undefined;
  return {
    mergeQueueRequired: prNode.isMergeQueueEnabled || hasMergeQueueObj,
    inMergeQueue: prNode.isInMergeQueue,
  };
}

/**
 * Parses GitHub REST `PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge` response JSON.
 * Strictly requires boolean `merged`; returns null for empty, plain-text, or malformed outputs
 * so callers never infer merge success from exit code 0.
 */
export function parseGhRestPrMergeResponse(raw: unknown): ParsedGhRestMergeResponse | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.merged !== 'boolean') return null;
  const sha = typeof rec.sha === 'string' && SHA_RE.test(rec.sha.trim()) ? rec.sha.trim() : undefined;
  const message = typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : undefined;
  return {
    merged: rec.merged,
    ...(sha ? { sha } : {}),
    ...(message ? { message } : {}),
  };
}

export interface EvaluatePrMergeEligibilityInput {
  pr: Pick<
    ParsedGhListedPr,
    | 'state'
    | 'isDraft'
    | 'headRefName'
    | 'baseRefName'
    | 'headRefOid'
    | 'mergeableRaw'
    | 'mergeStateStatus'
    | 'mergeability'
    | 'reviewDecision'
    | 'checks'
  >;
  repoCapabilities: RepoMergeCapabilities | null | undefined;
  /** Server-verified merge-queue status for this PR/target branch. Must confirm direct merge (fails closed when null/undefined). */
  mergeQueueStatus: PullRequestMergeQueueStatus | null | undefined;
  taskLink?: Pick<
    PullRequestTaskLink,
    'phase' | 'conflictRepair' | 'localReviewFailedCommit' | 'hasFreshReviewedCommitForPr'
  >;
  workerMatch?: Pick<PullRequestWorkerMatch, 'hasWorker' | 'workerActivity' | 'workerHeadSha'>;
  canUpdatePr?: boolean;
}

/**
 * Strictly determines whether a Pull Request is verified genuinely ready for direct manual merge via GitHub.
 * Fails closed on any missing, unknown, stale, conflicting, queued/queue-required, blocked, pending,
 * unapproved, unauthorized, or locally active/unpushed state.
 */
export function evaluatePrMergeEligibility(input: EvaluatePrMergeEligibilityInput): PullRequestMergeEligibility {
  const { pr, repoCapabilities, mergeQueueStatus, taskLink, workerMatch, canUpdatePr } = input;
  const allowedMethods = repoCapabilities?.allowedMergeMethods ?? [];
  const defaultMethod = repoCapabilities?.defaultMergeMethod;

  const blocked = (blockKind: PullRequestMergeBlockKind, blockReason: string): PullRequestMergeEligibility => ({
    canMerge: false,
    blockKind,
    blockReason,
    allowedMergeMethods: allowedMethods,
    ...(defaultMethod ? { defaultMergeMethod: defaultMethod } : {}),
  });

  if (pr.state === 'merged') {
    return blocked('already_merged', 'Pull request is already merged.');
  }
  if (pr.state === 'closed') {
    return blocked('pr_closed', 'Pull request is closed and cannot be merged.');
  }
  if (pr.isDraft) {
    return blocked('draft', 'Draft pull requests cannot be merged. Mark it ready for review first.');
  }
  if (!pr.headRefOid || !SHA_RE.test(pr.headRefOid)) {
    return blocked('unknown_state', 'PR head commit SHA is missing or invalid; refresh to verify.');
  }
  if (!pr.headRefName || !pr.baseRefName) {
    return blocked('unknown_state', 'PR head or target branch is missing; refresh to verify.');
  }

  // Local safety guards: never merge while local conflict repair/review/work is active or local commits are unpushed.
  if (taskLink?.conflictRepair) {
    return blocked(
      'local_repair_active',
      `Local conflict repair (${taskLink.conflictRepair.status.replace(/_/g, ' ')}) is active; finish and push updates before merging.`
    );
  }
  if (
    taskLink &&
    (taskLink.phase === 'running' ||
      taskLink.phase === 'verifying' ||
      taskLink.phase === 'blocked' ||
      taskLink.phase === 'changes requested')
  ) {
    return blocked(
      'local_repair_active',
      `Linked task is currently in "${taskLink.phase}" state and must be resolved before merging.`
    );
  }
  if (taskLink?.localReviewFailedCommit) {
    return blocked('local_repair_active', 'Linked task has an unresolved local independent review failure.');
  }
  if (workerMatch?.workerActivity === 'active' || workerMatch?.workerActivity === 'waiting') {
    return blocked('local_repair_active', 'Linked worker session is currently active or awaiting confirmation.');
  }
  if (
    canUpdatePr ||
    taskLink?.hasFreshReviewedCommitForPr ||
    (workerMatch?.hasWorker &&
      workerMatch.workerHeadSha &&
      workerMatch.workerHeadSha.toLowerCase() !== pr.headRefOid.toLowerCase())
  ) {
    const localShort = workerMatch?.workerHeadSha ? workerMatch.workerHeadSha.slice(0, 7) : 'local';
    const remoteShort = pr.headRefOid.slice(0, 7);
    return blocked(
      'unpushed_local_commits',
      `Local branch head (${localShort}) differs from remote PR head (${remoteShort}). Review and Update PR first.`
    );
  }

  // Server-confirmed mergeability & mergeStateStatus === CLEAN (strict fail-closed).
  const mergeableUpper = (pr.mergeableRaw || '').trim().toUpperCase();
  const mergeStateUpper = (pr.mergeStateStatus || '').trim().toUpperCase();

  if (pr.mergeability === 'conflicting' || mergeableUpper === 'CONFLICTING' || mergeStateUpper === 'DIRTY') {
    return blocked('conflicting', 'Pull request has merge conflicts with the target branch.');
  }

  // Known merge queue requirement or active queue entry disables direct manual merge immediately.
  if (mergeQueueStatus?.inMergeQueue) {
    return blocked(
      'merge_queue_required',
      'Pull request is currently in a GitHub merge queue; direct manual merge is disabled.'
    );
  }
  if (mergeQueueStatus?.mergeQueueRequired) {
    return blocked(
      'merge_queue_required',
      `Target branch "${pr.baseRefName}" requires a GitHub merge queue; direct manual merge is not supported here. Use GitHub to merge via the queue.`
    );
  }

  if (mergeableUpper !== 'MERGEABLE' || pr.mergeability !== 'mergeable') {
    return blocked('unknown_state', 'GitHub has not confirmed mergeability as MERGEABLE; refresh to check.');
  }
  if (mergeStateUpper !== 'CLEAN') {
    switch (mergeStateUpper) {
      case 'BEHIND':
        return blocked('behind_base', `Branch is behind ${pr.baseRefName} and must be updated before merging.`);
      case 'BLOCKED':
        return blocked('branch_rules_blocked', 'Merge is blocked by branch protection rules, required reviews, or required checks.');
      case 'UNSTABLE':
        return blocked('checks_not_satisfied', 'Required or reported status checks are failing or unstable.');
      case 'DRAFT':
        return blocked('draft', 'Draft pull requests cannot be merged.');
      case 'HAS_HOOKS':
        return blocked('branch_rules_blocked', 'Repository pre-receive hooks require merging directly on GitHub.');
      default:
        return blocked('unknown_state', 'GitHub merge state is not confirmed CLEAN; refresh to verify.');
    }
  }

  // Required review approval state (fail closed on CHANGES_REQUESTED, REVIEW_REQUIRED, or unexpected values).
  const reviewUpper = typeof pr.reviewDecision === 'string' ? pr.reviewDecision.trim().toUpperCase() : '';
  if (reviewUpper === 'CHANGES_REQUESTED') {
    return blocked('review_required', 'Changes have been requested by a reviewer.');
  }
  if (reviewUpper === 'REVIEW_REQUIRED') {
    return blocked('review_required', 'Required approving review is still pending.');
  }
  if (reviewUpper && reviewUpper !== 'APPROVED') {
    return blocked('review_required', `Review decision "${reviewUpper}" does not authorize merge.`);
  }

  // Status checks must be satisfied (passing or none when repo has no checks configured & CLEAN).
  if (pr.checks.state === 'failing') {
    return blocked('checks_not_satisfied', `Status checks are failing (${pr.checks.failed}/${pr.checks.total}).`);
  }
  if (pr.checks.state === 'pending') {
    return blocked('checks_not_satisfied', `Status checks are still running (${pr.checks.pending}/${pr.checks.total}).`);
  }
  if (pr.checks.state === 'unknown') {
    return blocked('unknown_state', 'Status check results are unknown; refresh to verify.');
  }

  // Repository merge settings & viewer authorization (fail closed if missing or unauthorized).
  if (!repoCapabilities) {
    return blocked('unknown_state', 'Repository merge settings and permissions could not be verified.');
  }
  if (repoCapabilities.isArchived) {
    return blocked('unauthorized', 'Repository is archived and read-only.');
  }
  if (!repoCapabilities.viewerCanMerge) {
    return blocked(
      'unauthorized',
      `Your GitHub role (${repoCapabilities.viewerPermission || 'unknown'}) does not have permission to merge PRs in this repository.`
    );
  }
  if (repoCapabilities.allowedMergeMethods.length === 0) {
    return blocked('method_not_allowed', 'No merge methods are allowed by repository settings.');
  }

  // Unknown merge-queue requirement fails closed: direct merge readiness cannot be assumed.
  if (!mergeQueueStatus) {
    return blocked(
      'unknown_state',
      `Could not verify whether target branch "${pr.baseRefName}" requires a GitHub merge queue; refresh to verify direct merge readiness.`
    );
  }

  return {
    canMerge: true,
    allowedMergeMethods: allowedMethods,
    ...(defaultMethod ? { defaultMergeMethod: defaultMethod } : {}),
  };
}

// ── Conflict-resolution worker prompt ───────────────────────────────────────────────────────────

export function buildConflictResolutionPrompt(input: {
  prNumber: number;
  prUrl: string;
  repoSlug?: string;
  headBranch: string;
  baseBranch: string;
  conflictHeadOid?: string;
  task?: {
    id: string;
    title: string;
    summary?: string;
    acceptance: readonly string[];
  };
}): string {
  const repoLabel = input.repoSlug ? ` in ${input.repoSlug}` : '';
  const headOidLine = input.conflictHeadOid
    ? `Current conflicting PR commit: \`${input.conflictHeadOid}\`.`
    : '';
  const lines: string[] = [
    `GitHub Pull Request #${input.prNumber}${repoLabel} (${input.prUrl}) has verified merge conflicts between feature branch \`${input.headBranch}\` and target branch \`${input.baseBranch}\`.`,
    headOidLine,
    '',
    'Resolve the conflicts in this exact worktree and branch by following every rule below:',
    `1. Confirm you are checked out on exact feature branch \`${input.headBranch}\`. Never check out or modify \`${input.baseBranch}\` or any protected branch.`,
    `2. Fetch the latest target branch: \`git fetch origin ${input.baseBranch}\`.`,
    `3. Merge the latest target branch into \`${input.headBranch}\` using a normal merge: \`git merge origin/${input.baseBranch}\`. Do NOT rebase, do NOT amend/rewrite commits, and do NOT force-push.`,
    `4. Resolve all merge conflicts carefully, preserving BOTH this PR's intended behavior and the latest \`${input.baseBranch}\` changes. If there is a genuine behavioral ambiguity or blocker that cannot be resolved safely without an owner decision, stop immediately, explain the exact conflict and decision needed, and do not guess.`,
    '5. Run the relevant tests and build checks on the merged code and confirm they pass.',
    `6. Commit the resolved merge on \`${input.headBranch}\` (do not modify ROADMAP.json).`,
  ];

  if (input.task) {
    lines.push(
      `7. Write fresh implementation evidence to the file returned by \`git rev-parse --git-path t3-report.json\` as JSON \`{"commit":"<full new HEAD>","criteria":[{"criterion":"...","evidence":"...","passed":true}],"remainingIssues":[],"artifacts":[]}\` using the exact new HEAD commit, exact original acceptance criteria for ${input.task.id} (${input.task.title}), and fresh post-merge test/build results. The Chud Code host review loop will automatically run an independent review on the new commit; do not start a separate reviewer yourself.`
    );
    if (input.task.acceptance.length > 0) {
      lines.push('', `Original acceptance criteria for ${input.task.id}:`);
      for (const criterion of input.task.acceptance) {
        lines.push(`- ${criterion}`);
      }
    }
  } else {
    lines.push(
      '7. Summarize the exact conflicts resolved, the new commit SHA, and the tests/build checks run so the owner can review and confirm Update PR.'
    );
  }

  lines.push(
    '',
    'STRICT PROHIBITIONS:',
    '- Do NOT run `git push` (no normal push and no force-push).',
    '- Do NOT create, update, or merge any Pull Request.',
    '- Do NOT deploy or modify any protected/target branch.',
    '- Updating the PR will happen only after fresh independent review passes and the owner explicitly confirms Update PR.'
  );

  return lines.filter((line, idx) => !(line === '' && lines[idx - 1] === '')).join('\n');
}
