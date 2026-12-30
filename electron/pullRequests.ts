/**
 * Backend service for the dedicated Pull Requests view:
 * - Lists real GitHub Pull Requests across configured Chud Code projects via existing `gh` CLI auth (read-only).
 * - Deduplicates multiple configured projects pointing to the same GitHub repository slug.
 * - Caches per-repo PR reads with TTL, single-flight coalescing, and exponential backoff on failures.
 * - Links PRs to ROADMAP.json tasks and exact original Chud Code worker sessions (never reviewers or new workers).
 * - Validates and dispatches owner-confirmed conflict resolution to the exact original worker with duplicate/in-flight guards.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  isProtectedBranch,
  isSafeGitBranchName,
  normalizeWorkflowMode,
  parseGitHubRepoSlug,
  sanitizeGitOutput,
  sanitizeRemoteUrl,
} from '../shared/gitActions';
import {
  PULL_REQUESTS_ALL_PROJECTS,
  buildConflictResolutionPrompt,
  evaluatePrMergeEligibility,
  isPullRequestMergeMethod,
  parseGhListedPr,
  parseGhPrMergeEvidence,
  parseGhPrMergeQueueStatus,
  parseGhRepoCapabilities,
  parseGhRestPrMergeResponse,
  recommendPrMergeMethod,
  type MergePrRequest,
  type MergePrResult,
  type MergedTaskChatOutcome,
  type ParsedGhListedPr,
  type ParsedGhRestMergeResponse,
  type PreviewMergePrRequest,
  type PreviewMergePrResult,
  type ProjectPullRequestSourceStatus,
  type PullRequestItem,
  type PullRequestMergeBlockKind,
  type PullRequestMergeEvidence,
  type PullRequestMergeQueueStatus,
  type PullRequestTaskLink,
  type PullRequestWorkerMatch,
  type PullRequestsListRequest,
  type PullRequestsListResponse,
  type RawGhListedPr,
  type RepoMergeCapabilities,
  type ResolvePrConflictsRequest,
  type ResolvePrConflictsResult,
} from '../shared/pullRequests';
import { phaseOf, validateRemainingIssueDispositions, type Job } from '../shared/roadmap';
import { sessionActivityWithDescendants } from '../shared/roadmapSession';
import { computeDescendantRunSummary } from '../shared/threadList';
import type { Project, Session } from '../shared/types';
import { getProjectDisplayName } from '../shared/projectName';

const execFileAsync = promisify(execFile);

const SAFE_GIT_PREFIX = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false'];
const GIT_TIMEOUT_MS = 20_000;
const GH_TIMEOUT_MS = 45_000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const REPO_CAPABILITIES_TTL_MS = 5 * 60_000;
const REPO_INSPECTION_TTL_MS = 5 * 60_000;
const INITIAL_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 300_000;
const MAX_UNKNOWN_PROBES_PER_REPO = 5;

export const PR_LIST_JSON_FIELDS =
  'number,url,title,state,isDraft,reviewDecision,headRefName,baseRefName,headRefOid,mergeable,mergeStateStatus,statusCheckRollup,author,updatedAt,createdAt,mergedAt,closedAt';

export const REPO_CAPABILITIES_JSON_FIELDS =
  'mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed,viewerDefaultMergeMethod,viewerPermission,isArchived';

export const PR_MERGE_QUEUE_GRAPHQL_QUERY =
  'query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { isMergeQueueEnabled isInMergeQueue mergeQueue { id } } } }';

export const PR_MERGE_EVIDENCE_GRAPHQL_QUERY =
  'query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { headRefOid baseRefName additions deletions changedFiles commits(last: 50) { totalCount nodes { commit { oid messageHeadline messageBody additions deletions parents(first: 2) { totalCount } } } } files(first: 100) { nodes { path additions deletions } } } } }';

const REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

function splitGitHubRepoSlug(repoSlug: string): { owner: string; repo: string } | null {
  const parts = repoSlug.trim().split('/');
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!owner || !repo || !REPO_SEGMENT_RE.test(owner) || !REPO_SEGMENT_RE.test(repo)) return null;
  return { owner, repo };
}

export interface CommandOutput {
  stdout: string;
  stderr: string;
}

export interface RoadmapConflictCoordinator {
  beginPrConflictRepair(input: {
    projectId: string;
    taskId: string;
    workerId: string;
    prNumber: number;
    prUrl: string;
    headBranch: string;
    baseBranch: string;
    conflictHeadOid: string;
    previousCommit?: string;
  }): Promise<{ ok: boolean; alreadyInProgress?: boolean; error?: string }>;
  markPrConflictRepairBlocked(projectId: string, taskId: string, reason: string): Promise<void>;
  recordTaskPrMerged?(
    projectId: string,
    taskId: string,
    input: {
      prNumber: number;
      prUrl: string;
      headSha: string;
      baseBranch: string;
      headBranch: string;
      mergeCommitSha?: string;
    }
  ): Promise<{ ok: boolean; phase?: string; error?: string }>;
}

export interface PullRequestsServiceDeps {
  getProjects: () => readonly Project[];
  getSessions: () => readonly Session[];
  isSessionBusy: (sessionId: string) => boolean;
  hasPendingConfirmation: (sessionId: string) => boolean;
  sendMessage: (
    req: { sessionId: string; prompt: string },
    internal?: { origin?: 'human' | 'peer' | 'side_event' | 'brief' | 'auto' }
  ) => Promise<{ ok: boolean; error?: string }>;
  roadmap?: RoadmapConflictCoordinator | null;
  /**
   * Settles one idle chat through the same path as the sidebar's Settle action. Returns false when the
   * chat is busy after all. Only called after GitHub confirmed a merge the owner asked for.
   */
  settleSession?: (sessionId: string) => boolean;
  runGit?: (cwd: string, args: string[]) => Promise<CommandOutput>;
  runGh?: (cwd: string, args: string[]) => Promise<CommandOutput>;
  readFile?: (filePath: string) => Promise<string | null>;
  pathExists?: (targetPath: string) => boolean;
  now?: () => number;
  cacheTtlMs?: number;
}

interface RepoCacheEntry {
  fetchedAtMs: number;
  prs: ParsedGhListedPr[];
  ok: boolean;
  ghAvailable: boolean;
  ghAuthenticated: boolean;
  error?: string;
  errorKind?: 'gh_missing' | 'gh_unauthenticated' | 'error';
  consecutiveErrors: number;
  backoffUntilMs?: number;
}

interface ProjectRepoInspection {
  project: Project;
  projectName: string;
  status: ProjectPullRequestSourceStatus['status'];
  repoSlug?: string;
  remoteUrl?: string;
  error?: string;
}

interface RoadmapDocMinimal {
  version?: number;
  milestones?: Array<{ tasks?: Job[] }>;
}

const defaultRunGit = async (cwd: string, args: string[]): Promise<CommandOutput> => {
  const res = await execFileAsync('git', [...SAFE_GIT_PREFIX, ...args], {
    cwd,
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  return { stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
};

const defaultRunGh = async (cwd: string, args: string[]): Promise<CommandOutput> => {
  const res = await execFileAsync('gh', args, {
    cwd,
    windowsHide: true,
    timeout: GH_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
  });
  return { stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
};

const defaultReadFile = async (filePath: string): Promise<string | null> => {
  try {
    return await fs.promises.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
};

function errorText(err: unknown): string {
  const e = err as { stderr?: string; stdout?: string; message?: string };
  return sanitizeGitOutput([e?.stderr, e?.stdout, e?.message].filter(Boolean).join('\n'));
}

function classifyGhListError(err: unknown): {
  kind: 'gh_missing' | 'gh_unauthenticated' | 'error';
  ghAvailable: boolean;
  ghAuthenticated: boolean;
  message: string;
} {
  const e = err as { code?: unknown };
  const raw = errorText(err);
  const lower = raw.toLowerCase();
  if (
    e?.code === 'ENOENT' ||
    lower.includes('enoent') ||
    lower.includes('not recognized as an internal or external command')
  ) {
    return {
      kind: 'gh_missing',
      ghAvailable: false,
      ghAuthenticated: false,
      message: "GitHub CLI ('gh') is not installed or not in PATH. Install it and run 'gh auth login'.",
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
      ghAvailable: true,
      ghAuthenticated: false,
      message: "GitHub CLI is not authenticated. Run 'gh auth login' in your terminal and refresh.",
    };
  }
  if (lower.includes('rate limit') || lower.includes('http 403') || lower.includes('secondary rate limit')) {
    return {
      kind: 'error',
      ghAvailable: true,
      ghAuthenticated: true,
      message: 'GitHub API rate limit reached; polling backed off automatically.',
    };
  }
  if (lower.includes('could not resolve host') || lower.includes('timed out') || lower.includes('dial tcp')) {
    return {
      kind: 'error',
      ghAvailable: true,
      ghAuthenticated: true,
      message: 'Could not reach GitHub. Check your network connection and retry.',
    };
  }
  return {
    kind: 'error',
    ghAvailable: true,
    ghAuthenticated: true,
    message: raw || 'Could not load Pull Requests from GitHub CLI.',
  };
}

function classifyGhMergeError(err: unknown): { kind: PullRequestMergeBlockKind; message: string } {
  const base = classifyGhListError(err);
  if (base.kind === 'gh_missing') return { kind: 'gh_missing', message: base.message };
  if (base.kind === 'gh_unauthenticated') return { kind: 'gh_unauthenticated', message: base.message };
  const raw = errorText(err);
  const lower = raw.toLowerCase();
  if (lower.includes('already merged') || lower.includes('pull request is already merged')) {
    return { kind: 'already_merged', message: 'Pull request was already merged on GitHub.' };
  }
  if (
    lower.includes('head branch was modified') ||
    lower.includes('match-head-commit') ||
    lower.includes('head commit') ||
    lower.includes('expected head sha') ||
    lower.includes('http 409')
  ) {
    return {
      kind: 'head_changed',
      message: 'Pull request head commit changed on GitHub since confirmation. Refresh and review the latest commit.',
    };
  }
  if (
    lower.includes('must have write') ||
    lower.includes('resource not accessible') ||
    lower.includes('permission') ||
    lower.includes('not authorized') ||
    lower.includes('forbidden') ||
    lower.includes('http 403')
  ) {
    return { kind: 'unauthorized', message: raw || 'Your GitHub account is not authorized to merge this pull request.' };
  }
  if (
    lower.includes('merge method') ||
    lower.includes('squash merges are not allowed') ||
    lower.includes('rebase merges are not allowed') ||
    lower.includes('merge commits are not allowed')
  ) {
    return { kind: 'method_not_allowed', message: raw || 'Selected merge method is not allowed by repository settings.' };
  }
  if (lower.includes('merge queue') || lower.includes('merge_queue')) {
    return {
      kind: 'merge_queue_required',
      message: raw || 'Target branch requires a GitHub merge queue; direct manual merge was rejected by GitHub.',
    };
  }
  if (
    lower.includes('required status check') ||
    lower.includes('checks') ||
    lower.includes('protected branch') ||
    lower.includes('branch protection') ||
    lower.includes('review') ||
    lower.includes('not mergeable') ||
    lower.includes('base branch policy') ||
    lower.includes('http 405')
  ) {
    return { kind: 'branch_rules_blocked', message: raw || 'GitHub blocked the merge due to branch rules, reviews, or checks.' };
  }
  if (lower.includes('could not resolve host') || lower.includes('timed out') || lower.includes('dial tcp')) {
    return { kind: 'network', message: raw || 'Could not reach GitHub. Check your network connection and retry.' };
  }
  return { kind: 'merge_failed', message: raw || 'GitHub rejected the pull request merge.' };
}

interface RepoCapabilitiesCacheEntry {
  fetchedAtMs: number;
  capabilities: RepoMergeCapabilities | null;
}

interface PrMergeQueueCacheEntry {
  fetchedAtMs: number;
  status: PullRequestMergeQueueStatus | null;
}

interface RepoInspectionCacheEntry {
  fetchedAtMs: number;
  status: ProjectPullRequestSourceStatus['status'];
  repoSlug?: string;
  remoteUrl?: string;
  error?: string;
}

export class PullRequestsService {
  private readonly repoCache = new Map<string, RepoCacheEntry>();
  private readonly repoInspectionCache = new Map<string, RepoInspectionCacheEntry>();
  private readonly repoCapabilitiesCache = new Map<string, RepoCapabilitiesCacheEntry>();
  private readonly prMergeQueueCache = new Map<string, PrMergeQueueCacheEntry>();
  private readonly inFlightBySlug = new Map<string, Promise<RepoCacheEntry>>();
  private readonly inFlightCapabilitiesBySlug = new Map<string, Promise<RepoMergeCapabilities | null>>();
  private readonly inFlightMergeQueueByPr = new Map<string, Promise<PullRequestMergeQueueStatus | null>>();
  private readonly inFlightConflictDispatches = new Set<string>();
  private readonly inFlightMerges = new Set<string>();
  /** Tracks active conflict dispatches for non-roadmap PRs while the worker is still running on the same head OID. */
  private readonly manualConflictRepairs = new Map<string, { workerId: string; headOid: string; startedAt: number }>();

  constructor(private readonly deps: PullRequestsServiceDeps) {}

  private get runGit() {
    return this.deps.runGit ?? defaultRunGit;
  }

  private get runGh() {
    return this.deps.runGh ?? defaultRunGh;
  }

  private get readFile() {
    return this.deps.readFile ?? defaultReadFile;
  }

  private get pathExists() {
    return this.deps.pathExists ?? ((p: string) => fs.existsSync(p));
  }

  private get now() {
    return this.deps.now ?? (() => Date.now());
  }

  private get cacheTtlMs() {
    return this.deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  clearCache(repoSlug?: string): void {
    if (repoSlug) {
      const prefix = `${repoSlug.toLowerCase()}#`;
      this.repoCache.delete(repoSlug.toLowerCase());
      this.repoCapabilitiesCache.delete(repoSlug.toLowerCase());
      for (const key of this.prMergeQueueCache.keys()) {
        if (key.startsWith(prefix)) this.prMergeQueueCache.delete(key);
      }
    } else {
      this.repoCache.clear();
      this.repoCapabilitiesCache.clear();
      this.prMergeQueueCache.clear();
    }
  }

  private async fetchPrMergeQueueStatus(
    repoSlug: string,
    prNumber: number,
    cwd: string,
    force: boolean
  ): Promise<PullRequestMergeQueueStatus | null> {
    if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
    const slugParts = splitGitHubRepoSlug(repoSlug);
    if (!slugParts) return null;

    const key = `${repoSlug.toLowerCase()}#${prNumber}`;
    const nowMs = this.now();
    const cached = this.prMergeQueueCache.get(key);
    if (!force && cached && nowMs - cached.fetchedAtMs < this.cacheTtlMs) {
      return cached.status;
    }

    const inFlight = this.inFlightMergeQueueByPr.get(key);
    if (inFlight && !force) {
      return inFlight;
    }

    const work = (async (): Promise<PullRequestMergeQueueStatus | null> => {
      try {
        const out = await this.runGh(cwd, [
          'api',
          'graphql',
          '-f',
          `query=${PR_MERGE_QUEUE_GRAPHQL_QUERY}`,
          '-f',
          `owner=${slugParts.owner}`,
          '-f',
          `repo=${slugParts.repo}`,
          '-F',
          `number=${prNumber}`,
        ]);
        const status = parseGhPrMergeQueueStatus(JSON.parse(out.stdout || '{}'));
        this.prMergeQueueCache.set(key, { fetchedAtMs: this.now(), status });
        return status;
      } catch {
        // Fail closed: never assume direct merge is allowed when merge-queue status cannot be verified.
        return null;
      } finally {
        this.inFlightMergeQueueByPr.delete(key);
      }
    })();

    this.inFlightMergeQueueByPr.set(key, work);
    return work;
  }

  private async fetchRepoCapabilities(
    repoSlug: string,
    cwd: string,
    force: boolean
  ): Promise<RepoMergeCapabilities | null> {
    const slugKey = repoSlug.toLowerCase();
    const nowMs = this.now();
    const cached = this.repoCapabilitiesCache.get(slugKey);
    if (!force && cached && nowMs - cached.fetchedAtMs < REPO_CAPABILITIES_TTL_MS) {
      return cached.capabilities;
    }

    const inFlight = this.inFlightCapabilitiesBySlug.get(slugKey);
    if (inFlight && !force) {
      return inFlight;
    }

    const work = (async (): Promise<RepoMergeCapabilities | null> => {
      try {
        const out = await this.runGh(cwd, [
          'repo',
          'view',
          repoSlug,
          '--json',
          REPO_CAPABILITIES_JSON_FIELDS,
        ]);
        const capabilities = parseGhRepoCapabilities(JSON.parse(out.stdout || '{}'));
        this.repoCapabilitiesCache.set(slugKey, { fetchedAtMs: this.now(), capabilities });
        return capabilities;
      } catch {
        // Fail closed: do NOT guess permissions or merge methods if gh repo view fails.
        return null;
      } finally {
        this.inFlightCapabilitiesBySlug.delete(slugKey);
      }
    })();

    this.inFlightCapabilitiesBySlug.set(slugKey, work);
    return work;
  }

  private async inspectProjectRepo(project: Project, force = false): Promise<ProjectRepoInspection> {
    const projectName = getProjectDisplayName(project);
    if (!project.path || !this.pathExists(project.path)) {
      return {
        project,
        projectName,
        status: 'no_git',
        error: 'Project folder does not exist on disk.',
      };
    }

    const cacheKey = project.path.toLowerCase();
    const nowMs = this.now();
    const cached = this.repoInspectionCache.get(cacheKey);
    if (!force && cached && nowMs - cached.fetchedAtMs < REPO_INSPECTION_TTL_MS) {
      return {
        project,
        projectName,
        status: cached.status,
        ...(cached.repoSlug ? { repoSlug: cached.repoSlug } : {}),
        ...(cached.remoteUrl ? { remoteUrl: cached.remoteUrl } : {}),
        ...(cached.error ? { error: cached.error } : {}),
      };
    }

    const storeAndReturn = (
      entry: Omit<RepoInspectionCacheEntry, 'fetchedAtMs'>
    ): ProjectRepoInspection => {
      this.repoInspectionCache.set(cacheKey, { fetchedAtMs: this.now(), ...entry });
      return { project, projectName, ...entry };
    };

    try {
      await this.runGit(project.path, ['rev-parse', '--git-dir']);
    } catch {
      return storeAndReturn({
        status: 'no_git',
        error: 'Folder is not a Git repository.',
      });
    }

    let remoteRaw = '';
    try {
      remoteRaw = (await this.runGit(project.path, ['remote', 'get-url', 'origin'])).stdout.trim();
    } catch {
      return storeAndReturn({
        status: 'no_remote',
        error: 'No `origin` remote configured.',
      });
    }

    const remoteUrl = sanitizeRemoteUrl(remoteRaw.split(/\r?\n/)[0] || '');
    if (!remoteUrl) {
      return storeAndReturn({
        status: 'no_remote',
        error: 'No `origin` remote URL configured.',
      });
    }

    const repoSlug = parseGitHubRepoSlug(remoteUrl);
    if (!repoSlug) {
      return storeAndReturn({
        status: 'not_github',
        remoteUrl,
        error: 'Remote `origin` is not a GitHub repository.',
      });
    }

    return storeAndReturn({
      status: 'ready',
      repoSlug,
      remoteUrl,
    });
  }

  private async fetchRepoPullRequests(
    repoSlug: string,
    cwd: string,
    force: boolean
  ): Promise<{ entry: RepoCacheEntry; fromCache: boolean }> {
    const slugKey = repoSlug.toLowerCase();
    const nowMs = this.now();
    const cached = this.repoCache.get(slugKey);

    if (!force && cached) {
      if (cached.ok && nowMs - cached.fetchedAtMs < this.cacheTtlMs) {
        return { entry: cached, fromCache: true };
      }
      if (!cached.ok && cached.backoffUntilMs && nowMs < cached.backoffUntilMs) {
        return { entry: cached, fromCache: true };
      }
    }

    const existingFlight = this.inFlightBySlug.get(slugKey);
    if (existingFlight) {
      const entry = await existingFlight;
      return { entry, fromCache: false };
    }

    const fetchPromise = (async (): Promise<RepoCacheEntry> => {
      try {
        const out = await this.runGh(cwd, [
          'pr',
          'list',
          '--repo',
          repoSlug,
          '--state',
          'all',
          '--limit',
          '50',
          '--json',
          PR_LIST_JSON_FIELDS,
        ]);
        const rawList = JSON.parse(out.stdout || '[]') as RawGhListedPr[];
        const prs = (Array.isArray(rawList) ? rawList : [])
          .map(parseGhListedPr)
          .filter((p): p is ParsedGhListedPr => p !== null);

        // When GitHub hasn't lazily computed mergeability/mergeStateStatus yet ("UNKNOWN"), probe up to a small cap
        // of open PRs via read-only `gh pr view`. If still UNKNOWN, keep 'checking' (NEVER conflict, NEVER mergeable).
        const unknownOpenPrs = prs
          .filter(
            (p) =>
              p.state === 'open' &&
              (p.mergeability === 'checking' ||
                p.mergeability === 'unknown' ||
                !p.mergeStateStatus ||
                p.mergeStateStatus.toUpperCase() === 'UNKNOWN')
          )
          .slice(0, MAX_UNKNOWN_PROBES_PER_REPO);
        if (unknownOpenPrs.length > 0) {
          await Promise.all(
            unknownOpenPrs.map(async (pr) => {
              try {
                const viewOut = await this.runGh(cwd, [
                  'pr',
                  'view',
                  String(pr.number),
                  '--repo',
                  repoSlug,
                  '--json',
                  PR_LIST_JSON_FIELDS,
                ]);
                const refreshed = parseGhListedPr(JSON.parse(viewOut.stdout || '{}') as RawGhListedPr);
                if (refreshed) {
                  Object.assign(pr, refreshed);
                }
              } catch {
                // Keep honest 'checking' / 'unknown' state on probe error.
              }
            })
          );
        }

        const next: RepoCacheEntry = {
          fetchedAtMs: this.now(),
          prs,
          ok: true,
          ghAvailable: true,
          ghAuthenticated: true,
          consecutiveErrors: 0,
        };
        this.repoCache.set(slugKey, next);
        return next;
      } catch (err) {
        const classified = classifyGhListError(err);
        const consecutiveErrors = (cached?.consecutiveErrors ?? 0) + 1;
        const backoffMs = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * Math.pow(2, consecutiveErrors - 1));
        const next: RepoCacheEntry = {
          fetchedAtMs: this.now(),
          prs: [],
          ok: false,
          ghAvailable: classified.ghAvailable,
          ghAuthenticated: classified.ghAuthenticated,
          error: classified.message,
          errorKind: classified.kind,
          consecutiveErrors,
          backoffUntilMs: this.now() + backoffMs,
        };
        this.repoCache.set(slugKey, next);
        return next;
      } finally {
        this.inFlightBySlug.delete(slugKey);
      }
    })();

    this.inFlightBySlug.set(slugKey, fetchPromise);
    const entry = await fetchPromise;
    return { entry, fromCache: false };
  }

  private async readProjectTasks(project: Project): Promise<Job[]> {
    const raw = await this.readFile(path.join(project.path, 'ROADMAP.json'));
    if (!raw) return [];
    try {
      const doc = JSON.parse(raw.replace(/^\uFEFF/, '')) as RoadmapDocMinimal;
      if (doc.version !== 1 || !Array.isArray(doc.milestones)) return [];
      return doc.milestones.flatMap((m) => (Array.isArray(m?.tasks) ? m.tasks : []));
    } catch {
      return [];
    }
  }

  private async inspectSessionBranchAndHead(
    session: Session,
    memo: Map<string, Promise<{ exists: boolean; branch?: string; headSha?: string }>>
  ): Promise<{ exists: boolean; branch?: string; headSha?: string }> {
    const cwd = session.cwd || session.worktree?.path || '';
    if (!cwd) return { exists: false };
    const key = cwd.toLowerCase();
    const hit = memo.get(key);
    if (hit) return hit;

    const task = (async () => {
      if (!this.pathExists(cwd)) return { exists: false };
      try {
        const [branchRes, headRes] = await Promise.all([
          this.runGit(cwd, ['branch', '--show-current']).catch(() => ({ stdout: '', stderr: '' })),
          this.runGit(cwd, ['rev-parse', 'HEAD']).catch(() => ({ stdout: '', stderr: '' })),
        ]);
        const branch = branchRes.stdout.trim() || session.worktree?.branch || undefined;
        const headSha = headRes.stdout.trim() || undefined;
        return { exists: true, branch, headSha };
      } catch {
        return { exists: true, branch: session.worktree?.branch };
      }
    })();

    memo.set(key, task);
    return task;
  }

  private matchTaskForPr(
    pr: ParsedGhListedPr,
    matchedProjects: readonly Project[],
    tasksByProject: ReadonlyMap<string, readonly Job[]>,
    sessionsById: ReadonlyMap<string, Session>
  ): { project: Project; task: Job } | null {
    const normalizedPrUrl = pr.url.trim().toLowerCase();
    // Pass 1: exact PR URL match
    for (const proj of matchedProjects) {
      const tasks = tasksByProject.get(proj.id) ?? [];
      for (const task of tasks) {
        if (task.pullRequest?.url && task.pullRequest.url.trim().toLowerCase() === normalizedPrUrl) {
          return { project: proj, task };
        }
      }
    }
    // Pass 2: PR number match within the same repository
    for (const proj of matchedProjects) {
      const tasks = tasksByProject.get(proj.id) ?? [];
      for (const task of tasks) {
        if (task.pullRequest?.number && task.pullRequest.number === pr.number) {
          return { project: proj, task };
        }
      }
    }
    // Pass 3: exact head branch match on task PR metadata or linked worker worktree branch
    if (pr.headRefName) {
      for (const proj of matchedProjects) {
        const tasks = tasksByProject.get(proj.id) ?? [];
        for (const task of tasks) {
          if (task.pullRequest?.headBranch && task.pullRequest.headBranch === pr.headRefName) {
            return { project: proj, task };
          }
          if (task.linkedThreadId) {
            const linked = sessionsById.get(task.linkedThreadId);
            if (
              linked &&
              !linked.archived &&
              linked.roadmapTask?.role !== 'reviewer' &&
              linked.worktree?.branch === pr.headRefName
            ) {
              return { project: proj, task };
            }
          }
        }
      }
    }
    return null;
  }

  private async matchOriginalWorkerForPr(input: {
    pr: ParsedGhListedPr;
    matchedProjectIds: readonly string[];
    matchedTask: { project: Project; task: Job } | null;
    allSessions: readonly Session[];
    sessionsById: ReadonlyMap<string, Session>;
    gitMemo: Map<string, Promise<{ exists: boolean; branch?: string; headSha?: string }>>;
  }): Promise<PullRequestWorkerMatch> {
    const { pr, matchedProjectIds, matchedTask, allSessions, sessionsById, gitMemo } = input;
    const projectIdSet = new Set(matchedProjectIds);

    const buildBlockedResult = (
      reason: string,
      worker?: Session,
      extra?: { activity?: string; branch?: string; headSha?: string; cwd?: string }
    ): PullRequestWorkerMatch => ({
      canResolve: false,
      hasWorker: Boolean(worker),
      ...(worker
        ? {
            workerSessionId: worker.id,
            workerTitle: worker.title,
            workerProvider: worker.provider,
            workerModel: worker.model,
            workerCwd: extra?.cwd ?? worker.cwd ?? worker.worktree?.path,
          }
        : {}),
      ...(extra?.activity ? { workerActivity: extra.activity } : {}),
      ...(extra?.branch ? { workerBranch: extra.branch } : {}),
      ...(extra?.headSha ? { workerHeadSha: extra.headSha } : {}),
      disabledReason: reason,
    });

    const finalizeWorker = async (worker: Session): Promise<PullRequestWorkerMatch> => {
      if (worker.archived) {
        return buildBlockedResult('Original worker session is archived.', undefined);
      }
      if (worker.originToolUseId) {
        return buildBlockedResult('Matched session is an internal subagent, not a worker thread.');
      }
      if (worker.roadmapTask?.role === 'reviewer') {
        return buildBlockedResult(
          'Only a reviewer session was found; conflict resolution must route to the original implementation worker.'
        );
      }
      const cwd = worker.cwd || worker.worktree?.path;
      const gitState = await this.inspectSessionBranchAndHead(worker, gitMemo);
      if (!cwd || !gitState.exists) {
        return buildBlockedResult('Original worker worktree is no longer on disk.', worker, { cwd });
      }
      const actualBranch = gitState.branch || worker.worktree?.branch;
      if (!pr.headRefName || actualBranch !== pr.headRefName) {
        return buildBlockedResult(
          actualBranch
            ? `Original worker is checked out on "${actualBranch}", not PR branch "${pr.headRefName}".`
            : `Could not verify PR branch "${pr.headRefName}" in the original worker worktree.`,
          worker,
          { cwd, branch: actualBranch, headSha: gitState.headSha }
        );
      }

      const activity = sessionActivityWithDescendants(worker, allSessions, (sid) =>
        this.deps.hasPendingConfirmation(sid)
      );
      const isBusy = activity === 'active' || this.deps.isSessionBusy(worker.id);
      const isWaiting = activity === 'waiting' || this.deps.hasPendingConfirmation(worker.id);
      const crStatus = matchedTask?.task.pullRequest?.conflictRepair?.status;
      const manualKey = pr.url.trim().toLowerCase();
      const manualRepair = this.manualConflictRepairs.get(manualKey);
      const manualInProgress = Boolean(
        manualRepair && manualRepair.workerId === worker.id && manualRepair.headOid === (pr.headRefOid || '') && isBusy
      );

      let disabledReason: string | undefined;
      if (pr.state !== 'open') {
        disabledReason = `Pull request is ${pr.state}.`;
      } else if (isProtectedBranch(pr.headRefName, pr.baseRefName)) {
        disabledReason = `Branch "${pr.headRefName}" is protected and cannot be modified by conflict repair.`;
      } else if (crStatus === 'in_progress' || manualInProgress) {
        disabledReason = 'Conflict resolution is already in progress in the original worker.';
      } else if (crStatus === 'reviewing') {
        disabledReason = 'Independent review of the conflict-resolution commit is in progress.';
      } else if (this.inFlightConflictDispatches.has(`worker:${worker.id}`) || this.inFlightConflictDispatches.has(`url:${manualKey}`)) {
        disabledReason = 'Conflict resolution dispatch is already in flight.';
      } else if (isBusy) {
        disabledReason = 'Original worker session is currently running.';
      } else if (isWaiting) {
        disabledReason = 'Original worker session is waiting for your confirmation.';
      } else if (pr.mergeability !== 'conflicting') {
        disabledReason =
          pr.mergeability === 'checking' || pr.mergeability === 'unknown'
            ? 'GitHub mergeability is still being checked; conflicts are not verified.'
            : 'No merge conflicts reported for this pull request.';
      }

      return {
        canResolve: !disabledReason,
        hasWorker: true,
        workerSessionId: worker.id,
        workerTitle: worker.title,
        workerProvider: worker.provider,
        workerModel: worker.model,
        workerActivity: activity,
        workerCwd: cwd,
        workerBranch: actualBranch,
        ...(gitState.headSha ? { workerHeadSha: gitState.headSha } : {}),
        ...(disabledReason ? { disabledReason } : {}),
      };
    };

    // Priority 1: Exact original worker linked on the roadmap task.
    if (matchedTask?.task.linkedThreadId) {
      const linked = sessionsById.get(matchedTask.task.linkedThreadId);
      if (!linked) {
        return buildBlockedResult(
          `Original Chud Code worker session for ${matchedTask.task.id} was not found.`
        );
      }
      return finalizeWorker(linked);
    }

    // Priority 2: Direct Chud Code worker session checked out on this exact PR head branch.
    const projectSessions = allSessions.filter(
      (s) => !s.archived && !s.originToolUseId && projectIdSet.has(s.projectId)
    );
    const matchingWorkers: Session[] = [];
    let foundReviewerOnly = false;

    for (const s of projectSessions) {
      const branchHint = s.worktree?.branch;
      if (branchHint && branchHint !== pr.headRefName) {
        continue;
      }
      if (!branchHint && !s.worktree?.path) {
        continue;
      }
      const gitState = await this.inspectSessionBranchAndHead(s, gitMemo);
      const actualBranch = gitState.branch || branchHint;
      if (actualBranch !== pr.headRefName) continue;
      if (s.roadmapTask?.role === 'reviewer') {
        foundReviewerOnly = true;
        continue;
      }
      matchingWorkers.push(s);
    }

    if (matchingWorkers.length === 1) {
      return finalizeWorker(matchingWorkers[0]!);
    }
    if (matchingWorkers.length > 1) {
      return buildBlockedResult(
        `Multiple Chud Code worker sessions match branch "${pr.headRefName}"; open the intended thread directly.`
      );
    }
    if (foundReviewerOnly) {
      return buildBlockedResult(
        `Only a reviewer session exists for branch "${pr.headRefName}"; conflict resolution requires the original worker.`
      );
    }
    return buildBlockedResult(
      pr.headRefName
        ? `No Chud Code worker session found for branch "${pr.headRefName}".`
        : 'No Chud Code worker session found for this pull request.'
    );
  }

  async listPullRequests(req: PullRequestsListRequest = {}): Promise<PullRequestsListResponse> {
    const force = req.force === true;
    const requestedProjectId =
      req.projectId && req.projectId !== PULL_REQUESTS_ALL_PROJECTS ? req.projectId : undefined;

    const allProjects = [...this.deps.getProjects()];
    const allSessions = [...this.deps.getSessions()];
    const sessionsById = new Map(allSessions.map((s) => [s.id, s]));

    const inspections = await Promise.all(allProjects.map((p) => this.inspectProjectRepo(p, force)));

    // Group ready projects by normalized GitHub repoSlug to detect duplicate repo mappings and
    // avoid double-querying GitHub for the same repository.
    const projectsBySlug = new Map<string, ProjectRepoInspection[]>();
    for (const insp of inspections) {
      if (insp.status === 'ready' && insp.repoSlug) {
        const key = insp.repoSlug.toLowerCase();
        const list = projectsBySlug.get(key) ?? [];
        list.push(insp);
        projectsBySlug.set(key, list);
      }
    }

    const relevantInspections = requestedProjectId
      ? inspections.filter((i) => i.project.id === requestedProjectId)
      : inspections;

    // Collect unique slugs we actually need to query for this request.
    const slugsToQuery = new Map<string, { repoSlug: string; cwd: string; group: ProjectRepoInspection[] }>();
    for (const insp of relevantInspections) {
      if (insp.status === 'ready' && insp.repoSlug) {
        const key = insp.repoSlug.toLowerCase();
        if (!slugsToQuery.has(key)) {
          const group = projectsBySlug.get(key) ?? [insp];
          slugsToQuery.set(key, { repoSlug: insp.repoSlug, cwd: insp.project.path, group });
        }
      }
    }

    // Read ROADMAP.json once per relevant project (and sibling projects sharing the same repoSlug).
    const projectsForRoadmaps = new Map<string, Project>();
    for (const { group } of slugsToQuery.values()) {
      for (const insp of group) {
        projectsForRoadmaps.set(insp.project.id, insp.project);
      }
    }
    const tasksByProject = new Map<string, Job[]>();
    await Promise.all(
      [...projectsForRoadmaps.values()].map(async (proj) => {
        tasksByProject.set(proj.id, await this.readProjectTasks(proj));
      })
    );

    const repoResults = new Map<string, { entry: RepoCacheEntry; fromCache: boolean }>();
    const repoCapabilitiesBySlug = new Map<string, RepoMergeCapabilities | null>();
    const mergeQueueByPrId = new Map<string, PullRequestMergeQueueStatus | null>();
    await Promise.all(
      [...slugsToQuery.entries()].map(async ([slugKey, target]) => {
        const res = await this.fetchRepoPullRequests(target.repoSlug, target.cwd, force);
        repoResults.set(slugKey, res);
        // Only query repo merge settings & merge-queue policy when there is at least one open non-draft CLEAN PR.
        const candidatePrs = res.entry.ok
          ? res.entry.prs.filter(
              (p) =>
                p.state === 'open' &&
                !p.isDraft &&
                p.mergeability === 'mergeable' &&
                (p.mergeStateStatus || '').toUpperCase() === 'CLEAN'
            )
          : [];
        if (candidatePrs.length > 0) {
          const [caps] = await Promise.all([
            this.fetchRepoCapabilities(target.repoSlug, target.cwd, force),
            ...candidatePrs.map(async (pr) => {
              const qStatus = await this.fetchPrMergeQueueStatus(target.repoSlug, pr.number, target.cwd, force);
              mergeQueueByPrId.set(`${slugKey}#${pr.number}`, qStatus);
            }),
          ]);
          repoCapabilitiesBySlug.set(slugKey, caps);
        } else {
          repoCapabilitiesBySlug.set(slugKey, this.repoCapabilitiesCache.get(slugKey)?.capabilities ?? null);
        }
      })
    );

    const gitMemo = new Map<string, Promise<{ exists: boolean; branch?: string; headSha?: string }>>();
    const pullRequests: PullRequestItem[] = [];
    const seenPrIds = new Set<string>();

    let ghAvailable = true;
    let ghAuthenticated = true;

    for (const [slugKey, target] of slugsToQuery.entries()) {
      const result = repoResults.get(slugKey);
      if (!result) continue;
      const { entry } = result;
      if (!entry.ghAvailable) ghAvailable = false;
      if (!entry.ghAuthenticated) ghAuthenticated = false;
      if (!entry.ok) continue;

      const matchedProjects = target.group.map((g) => g.project);
      const matchedProjectIds = matchedProjects.map((p) => p.id);

      for (const pr of entry.prs) {
        const prId = `${slugKey}#${pr.number}`;
        if (seenPrIds.has(prId)) continue;
        seenPrIds.add(prId);

        const matchedTask = this.matchTaskForPr(pr, matchedProjects, tasksByProject, sessionsById);
        const workerMatch = await this.matchOriginalWorkerForPr({
          pr,
          matchedProjectIds,
          matchedTask,
          allSessions,
          sessionsById,
          gitMemo,
        });

        // Pick primary owning project: prefer requested project when scoped, else matched task's project,
        // else matched worker's project, else first project in the repo group.
        const workerProject = workerMatch.workerSessionId
          ? matchedProjects.find((p) => p.id === sessionsById.get(workerMatch.workerSessionId!)?.projectId)
          : undefined;
        const primaryProject =
          (requestedProjectId ? matchedProjects.find((p) => p.id === requestedProjectId) : undefined) ??
          matchedTask?.project ??
          workerProject ??
          matchedProjects[0]!;

        let taskLink: PullRequestTaskLink | undefined;
        if (matchedTask) {
          const t = matchedTask.task;
          const workerHead = workerMatch.workerHeadSha;
          const remainingIssuesVerified =
            !t.report?.remainingIssues?.length ||
            Boolean(
              t.reviewedCommit &&
                validateRemainingIssueDispositions(
                  t.report.remainingIssues,
                  t.remainingIssuesReview,
                  t.reviewedCommit,
                  t.reviewThreadId
                ).ok
            );
          const hasFreshReviewedCommitForPr = Boolean(
            pr.state === 'open' &&
              t.reviewedCommit &&
              pr.headRefOid &&
              t.reviewedCommit.toLowerCase() !== pr.headRefOid.toLowerCase() &&
              (!workerHead || t.reviewedCommit.toLowerCase() === workerHead.toLowerCase()) &&
              t.localReviewFailedCommit?.toLowerCase() !== t.reviewedCommit.toLowerCase() &&
              t.pullRequest?.conflictRepair?.status !== 'in_progress' &&
              t.pullRequest?.conflictRepair?.status !== 'reviewing' &&
              t.pullRequest?.conflictRepair?.status !== 'blocked' &&
              remainingIssuesVerified
          );
          taskLink = {
            projectId: matchedTask.project.id,
            taskId: t.id,
            taskTitle: t.title,
            phase: phaseOf(t),
            ...(t.note ? { note: t.note } : {}),
            ...(t.queueReason ? { queueReason: t.queueReason } : {}),
            ...(t.reviewThreadId ? { reviewThreadId: t.reviewThreadId } : {}),
            ...(t.previousReviewThreadId ? { previousReviewThreadId: t.previousReviewThreadId } : {}),
            ...(t.reviewedCommit ? { reviewedCommit: t.reviewedCommit } : {}),
            ...(t.localReviewFailedCommit ? { localReviewFailedCommit: t.localReviewFailedCommit } : {}),
            hasFreshReviewedCommitForPr,
            ...(t.pullRequest?.conflictRepair ? { conflictRepair: t.pullRequest.conflictRepair } : {}),
            ...(t.report?.remainingIssues?.length ? { remainingIssues: [...t.report.remainingIssues] } : {}),
            ...(t.remainingIssuesReview ? { remainingIssuesReview: t.remainingIssuesReview } : {}),
            reviewHistoryCount: (t.history ?? []).filter((h) => h.phase === 'verifying').length,
          };
        }

        // Determine whether existing Update PR flow should be surfaced.
        let canUpdatePr = false;
        let updatePrBlockedReason: string | undefined;
        const hasLocalAheadCommit = Boolean(
          pr.state === 'open' &&
            workerMatch.hasWorker &&
            workerMatch.workerHeadSha &&
            pr.headRefOid &&
            workerMatch.workerHeadSha.toLowerCase() !== pr.headRefOid.toLowerCase()
        );
        if (hasLocalAheadCommit) {
          if (taskLink) {
            if (taskLink.conflictRepair?.status === 'in_progress') {
              updatePrBlockedReason = 'Conflict resolution is still running in the original worker.';
            } else if (taskLink.conflictRepair?.status === 'reviewing') {
              updatePrBlockedReason = 'Awaiting fresh independent review of the updated commit.';
            } else if (taskLink.hasFreshReviewedCommitForPr) {
              canUpdatePr = true;
            } else if (taskLink.localReviewFailedCommit?.toLowerCase() === workerMatch.workerHeadSha?.toLowerCase()) {
              updatePrBlockedReason = 'Independent review requested changes on the updated local commit.';
            } else {
              updatePrBlockedReason = 'Updated local commit requires a fresh passed independent review before updating PR.';
            }
          } else if (workerMatch.workerActivity !== 'active') {
            canUpdatePr = true;
          }
        }

        const mergeEligibility = evaluatePrMergeEligibility({
          pr,
          repoCapabilities: repoCapabilitiesBySlug.get(slugKey) ?? null,
          mergeQueueStatus: mergeQueueByPrId.get(prId) ?? null,
          taskLink,
          workerMatch,
          canUpdatePr,
        });

        pullRequests.push({
          id: prId,
          projectId: primaryProject.id,
          projectName: getProjectDisplayName(primaryProject),
          matchedProjectIds,
          repoSlug: target.repoSlug,
          number: pr.number,
          url: pr.url,
          title: pr.title,
          state: pr.state,
          isDraft: pr.isDraft,
          ...(pr.reviewDecision !== undefined ? { reviewDecision: pr.reviewDecision } : {}),
          displayState: pr.displayState,
          headRefName: pr.headRefName,
          baseRefName: pr.baseRefName,
          ...(pr.headRefOid ? { headRefOid: pr.headRefOid } : {}),
          ...(pr.authorLogin ? { authorLogin: pr.authorLogin } : {}),
          ...(pr.updatedAt ? { updatedAt: pr.updatedAt } : {}),
          ...(pr.createdAt ? { createdAt: pr.createdAt } : {}),
          ...(pr.mergedAt ? { mergedAt: pr.mergedAt } : {}),
          ...(pr.closedAt ? { closedAt: pr.closedAt } : {}),
          ...(pr.mergeableRaw ? { mergeableRaw: pr.mergeableRaw } : {}),
          ...(pr.mergeStateStatus ? { mergeStateStatus: pr.mergeStateStatus } : {}),
          mergeability: pr.mergeability,
          ...(pr.mergeabilityDetail ? { mergeabilityDetail: pr.mergeabilityDetail } : {}),
          checks: pr.checks,
          ...(taskLink ? { taskLink } : {}),
          workerMatch,
          canUpdatePr,
          ...(updatePrBlockedReason ? { updatePrBlockedReason } : {}),
          canMerge: mergeEligibility.canMerge,
          mergeEligibility,
        });
      }
    }

    // Build per-project status summaries for all configured projects so the UI can show
    // accurate per-project badges, missing remotes, auth errors, and duplicate repo notices.
    const projectStatuses: ProjectPullRequestSourceStatus[] = inspections.map((insp) => {
      const workflowMode = normalizeWorkflowMode(insp.project.gitWorkflowMode);
      if (insp.status !== 'ready' || !insp.repoSlug) {
        return {
          projectId: insp.project.id,
          projectName: insp.projectName,
          projectPath: insp.project.path,
          gitWorkflowMode: workflowMode,
          status: insp.status,
          ...(insp.remoteUrl ? { remoteUrl: insp.remoteUrl } : {}),
          ...(insp.error ? { error: insp.error } : {}),
          prCount: 0,
          openCount: 0,
          conflictingCount: 0,
        };
      }
      const slugKey = insp.repoSlug.toLowerCase();
      const group = projectsBySlug.get(slugKey) ?? [];
      const sharedWithProjectIds = group
        .map((g) => g.project.id)
        .filter((id) => id !== insp.project.id);
      const res = repoResults.get(slugKey);
      const entry = res?.entry ?? this.repoCache.get(slugKey);
      const prs = entry?.ok ? entry.prs : [];
      const openCount = prs.filter((p) => p.state === 'open').length;
      const conflictingCount = prs.filter((p) => p.state === 'open' && p.mergeability === 'conflicting').length;

      return {
        projectId: insp.project.id,
        projectName: insp.projectName,
        projectPath: insp.project.path,
        gitWorkflowMode: workflowMode,
        status: !entry ? 'ready' : entry.ok ? 'ready' : (entry.errorKind ?? 'error'),
        repoSlug: insp.repoSlug,
        remoteUrl: insp.remoteUrl,
        ...(entry && !entry.ok && entry.error ? { error: entry.error } : {}),
        prCount: prs.length,
        openCount,
        conflictingCount,
        ...(entry ? { fetchedAt: new Date(entry.fetchedAtMs).toISOString() } : {}),
        ...(res ? { fromCache: res.fromCache } : {}),
        ...(entry?.backoffUntilMs && entry.backoffUntilMs > this.now()
          ? { backoffUntil: new Date(entry.backoffUntilMs).toISOString() }
          : {}),
        ...(sharedWithProjectIds.length > 0 ? { sharedWithProjectIds } : {}),
      };
    });

    return {
      ok: true,
      fetchedAt: new Date(this.now()).toISOString(),
      projects: projectStatuses,
      pullRequests,
      ghAvailable,
      ghAuthenticated,
    };
  }

  /**
   * Dispatches owner-confirmed merge-conflict resolution to the EXACT original Chud Code worker
   * for a verified conflicting PR. Never routes to a reviewer, never creates a new worker, and
   * prevents duplicate or concurrent dispatches.
   */
  async resolveConflicts(req: ResolvePrConflictsRequest): Promise<ResolvePrConflictsResult> {
    if (req.confirmed !== true) {
      return {
        ok: false,
        errorKind: 'confirmation_required',
        error: 'Explicit owner confirmation is required before dispatching conflict resolution.',
      };
    }

    const headBranch = (req.headBranch || '').trim();
    const baseBranch = (req.baseBranch || '').trim();
    const prUrl = (req.prUrl || '').trim();
    const workerId = (req.expectedWorkerSessionId || '').trim();

    if (!isSafeGitBranchName(headBranch) || !isSafeGitBranchName(baseBranch)) {
      return {
        ok: false,
        errorKind: 'branch_mismatch',
        error: 'Unsafe or missing PR branch names.',
      };
    }
    if (isProtectedBranch(headBranch, baseBranch) || headBranch === baseBranch) {
      return {
        ok: false,
        errorKind: 'protected_branch',
        error: `Cannot run conflict resolution on protected branch "${headBranch}".`,
      };
    }
    if (!workerId) {
      return {
        ok: false,
        errorKind: 'no_worker',
        error: `No Chud Code worker session is linked to branch "${headBranch}".`,
      };
    }

    const prLockKey = `pr:${req.projectId}:${req.prNumber}`;
    const workerLockKey = `worker:${workerId}`;
    const urlLockKey = `url:${prUrl.toLowerCase()}`;
    if (
      this.inFlightConflictDispatches.has(prLockKey) ||
      this.inFlightConflictDispatches.has(workerLockKey) ||
      this.inFlightConflictDispatches.has(urlLockKey)
    ) {
      return {
        ok: false,
        alreadyInProgress: true,
        errorKind: 'duplicate_in_flight',
        error: `Conflict resolution for PR #${req.prNumber} is already being dispatched.`,
      };
    }

    this.inFlightConflictDispatches.add(prLockKey);
    this.inFlightConflictDispatches.add(workerLockKey);
    this.inFlightConflictDispatches.add(urlLockKey);

    try {
      const allProjects = [...this.deps.getProjects()];
      const allSessions = [...this.deps.getSessions()];
      const project = allProjects.find((p) => p.id === req.projectId);
      if (!project) {
        return { ok: false, errorKind: 'unknown', error: 'Project was not found.' };
      }

      const worker = allSessions.find((s) => s.id === workerId);
      if (!worker || worker.archived) {
        return {
          ok: false,
          errorKind: 'no_worker',
          error: 'Original worker session is missing or archived.',
        };
      }
      if (worker.originToolUseId || worker.roadmapTask?.role === 'reviewer') {
        return {
          ok: false,
          errorKind: 'reviewer_rejected',
          error: 'Conflict resolution cannot be dispatched to a reviewer or subagent session.',
        };
      }

      // Verify project / repository ownership
      const projectInsp = await this.inspectProjectRepo(project);
      const workerProject = allProjects.find((p) => p.id === worker.projectId);
      const workerProjectInsp =
        workerProject && workerProject.id !== project.id
          ? await this.inspectProjectRepo(workerProject)
          : projectInsp;
      const sameRepo =
        worker.projectId === project.id ||
        Boolean(
          projectInsp.repoSlug &&
            workerProjectInsp.repoSlug &&
            projectInsp.repoSlug.toLowerCase() === workerProjectInsp.repoSlug.toLowerCase()
        );
      if (!sameRepo) {
        return {
          ok: false,
          errorKind: 'no_worker',
          error: 'Selected worker session belongs to a different repository.',
        };
      }

      const workerCwd = worker.cwd || worker.worktree?.path || '';
      if (!workerCwd || !this.pathExists(workerCwd)) {
        return {
          ok: false,
          errorKind: 'no_worker',
          error: 'Original worker worktree does not exist on disk.',
        };
      }

      // Verify exact live checked-out branch matches PR headBranch
      let liveBranch = '';
      let liveHeadSha = '';
      try {
        liveBranch = (await this.runGit(workerCwd, ['branch', '--show-current'])).stdout.trim();
        liveHeadSha = (await this.runGit(workerCwd, ['rev-parse', 'HEAD'])).stdout.trim();
      } catch {
        return {
          ok: false,
          errorKind: 'branch_mismatch',
          error: 'Could not inspect the original worker Git worktree.',
        };
      }
      if (liveBranch !== headBranch) {
        return {
          ok: false,
          errorKind: 'branch_mismatch',
          error: `Original worker is checked out on "${liveBranch || '(detached)'}", not PR branch "${headBranch}".`,
        };
      }

      // Prevent dispatch while worker is already running or waiting on confirmation
      const activity = sessionActivityWithDescendants(worker, allSessions, (sid) =>
        this.deps.hasPendingConfirmation(sid)
      );
      if (
        activity === 'active' ||
        this.deps.isSessionBusy(worker.id) ||
        activity === 'waiting' ||
        this.deps.hasPendingConfirmation(worker.id)
      ) {
        return {
          ok: false,
          alreadyInProgress: true,
          errorKind: 'worker_busy',
          error: 'Original worker session is already busy or waiting for confirmation.',
        };
      }

      // Re-verify live GitHub PR is open and genuinely conflicting (NEVER dispatch on UNKNOWN/checking/MERGEABLE)
      let livePr: ParsedGhListedPr | null = null;
      try {
        const viewArgs = [
          'pr',
          'view',
          prUrl || String(req.prNumber),
          ...(projectInsp.repoSlug ? ['--repo', projectInsp.repoSlug] : []),
          '--json',
          PR_LIST_JSON_FIELDS,
        ];
        const out = await this.runGh(workerCwd, viewArgs);
        livePr = parseGhListedPr(JSON.parse(out.stdout) as RawGhListedPr);
      } catch (err) {
        const classified = classifyGhListError(err);
        return {
          ok: false,
          errorKind: 'unknown',
          error: `Could not verify PR #${req.prNumber} conflict status on GitHub: ${classified.message}`,
        };
      }

      if (!livePr) {
        return {
          ok: false,
          errorKind: 'unknown',
          error: `Could not parse live GitHub metadata for PR #${req.prNumber}.`,
        };
      }
      if (livePr.state !== 'open') {
        return {
          ok: false,
          errorKind: 'pr_closed',
          error: `PR #${livePr.number} is ${livePr.state} and cannot have conflicts resolved.`,
        };
      }
      if (livePr.headRefName !== headBranch || livePr.baseRefName !== baseBranch) {
        return {
          ok: false,
          errorKind: 'branch_mismatch',
          error: `PR #${livePr.number} branches changed on GitHub (${livePr.headRefName} -> ${livePr.baseRefName}). Refresh and retry.`,
        };
      }
      if (livePr.mergeability !== 'conflicting') {
        return {
          ok: false,
          errorKind: 'not_conflicting',
          error:
            livePr.mergeability === 'checking' || livePr.mergeability === 'unknown'
              ? `GitHub is still checking mergeability for PR #${livePr.number}; wait until conflicts are verified.`
              : `PR #${livePr.number} is no longer reported as conflicting on GitHub.`,
        };
      }

      const conflictHeadOid = livePr.headRefOid || req.expectedHeadOid || liveHeadSha;

      // Resolve linked roadmap task (if any) and verify worker matches task.linkedThreadId
      const tasks = await this.readProjectTasks(workerProject ?? project);
      let matchedTask: Job | undefined;
      if (req.taskId) {
        matchedTask = tasks.find((t) => t.id === req.taskId);
      }
      if (!matchedTask) {
        const byUrl = tasks.find(
          (t) => t.pullRequest?.url && t.pullRequest.url.trim().toLowerCase() === livePr!.url.toLowerCase()
        );
        const byNumber = tasks.find((t) => t.pullRequest?.number === livePr!.number);
        const byWorker = tasks.find((t) => t.linkedThreadId === worker.id);
        matchedTask = byUrl ?? byNumber ?? byWorker;
      }
      if (matchedTask?.linkedThreadId && matchedTask.linkedThreadId !== worker.id) {
        return {
          ok: false,
          errorKind: 'no_worker',
          error: `Task ${matchedTask.id} belongs to a different original worker session.`,
        };
      }

      const taskProjectId = matchedTask ? (workerProject ?? project).id : undefined;

      // Atomically mark repair in progress & invalidate stale approval BEFORE sending message
      if (matchedTask && taskProjectId && this.deps.roadmap) {
        const begin = await this.deps.roadmap.beginPrConflictRepair({
          projectId: taskProjectId,
          taskId: matchedTask.id,
          workerId: worker.id,
          prNumber: livePr.number,
          prUrl: livePr.url,
          headBranch,
          baseBranch,
          conflictHeadOid,
          previousCommit: liveHeadSha || undefined,
        });
        if (!begin.ok) {
          return {
            ok: false,
            ...(begin.alreadyInProgress ? { alreadyInProgress: true } : {}),
            errorKind: begin.alreadyInProgress ? 'duplicate_in_flight' : 'unknown',
            error: begin.error || 'Could not start conflict repair on roadmap task.',
          };
        }
      }

      const prompt = buildConflictResolutionPrompt({
        prNumber: livePr.number,
        prUrl: livePr.url,
        repoSlug: projectInsp.repoSlug,
        headBranch,
        baseBranch,
        conflictHeadOid,
        ...(matchedTask
          ? {
              task: {
                id: matchedTask.id,
                title: matchedTask.title,
                summary: matchedTask.summary,
                acceptance: matchedTask.acceptance,
              },
            }
          : {}),
      });

      const sendRes = await this.deps.sendMessage({ sessionId: worker.id, prompt }, { origin: 'human' });
      if (!sendRes.ok) {
        const errMsg = sendRes.error || 'Could not dispatch conflict resolution to original worker.';
        if (matchedTask && taskProjectId && this.deps.roadmap) {
          await this.deps.roadmap.markPrConflictRepairBlocked(taskProjectId, matchedTask.id, errMsg).catch(() => {});
        }
        return {
          ok: false,
          errorKind: 'dispatch_failed',
          error: errMsg,
        };
      }

      this.manualConflictRepairs.set(livePr.url.toLowerCase(), {
        workerId: worker.id,
        headOid: conflictHeadOid,
        startedAt: this.now(),
      });
      if (projectInsp.repoSlug) {
        this.clearCache(projectInsp.repoSlug);
      }

      return {
        ok: true,
        workerSessionId: worker.id,
        ...(matchedTask ? { taskId: matchedTask.id } : {}),
      };
    } finally {
      this.inFlightConflictDispatches.delete(prLockKey);
      this.inFlightConflictDispatches.delete(workerLockKey);
      this.inFlightConflictDispatches.delete(urlLockKey);
    }
  }

  /**
   * Shared fresh-state loader for merge preview & merge execution.
   * Always reads fresh GitHub PR metadata, fresh repository merge settings/permissions,
   * fresh merge-queue policy, and fresh local roadmap/worker HEAD state without using stale caches.
   */
  private async loadFreshPrMergeContext(req: {
    projectId: string;
    prNumber: number;
    prUrl: string;
    repoSlug?: string;
    taskId?: string;
  }): Promise<
    | {
        ok: true;
        project: Project;
        repoSlug: string;
        livePr: ParsedGhListedPr;
        repoCapabilities: RepoMergeCapabilities | null;
        mergeQueueStatus: PullRequestMergeQueueStatus | null;
        matchedProjectIds: string[];
        matchedTask: { project: Project; task: Job } | null;
        taskLink?: PullRequestTaskLink;
        workerMatch: PullRequestWorkerMatch;
        canUpdatePr: boolean;
      }
    | { ok: false; errorKind: PullRequestMergeBlockKind; error: string }
  > {
    const allProjects = [...this.deps.getProjects()];
    const allSessions = [...this.deps.getSessions()];
    const sessionsById = new Map(allSessions.map((s) => [s.id, s]));
    const project = allProjects.find((p) => p.id === req.projectId);
    if (!project) {
      return { ok: false, errorKind: 'unknown', error: 'Project was not found.' };
    }

    const projectInsp = await this.inspectProjectRepo(project);
    if (projectInsp.status !== 'ready' || !projectInsp.repoSlug) {
      return {
        ok: false,
        errorKind: 'unknown',
        error: projectInsp.error || 'Project does not have a GitHub origin remote.',
      };
    }
    const repoSlug = projectInsp.repoSlug;
    if (req.repoSlug && req.repoSlug.trim().toLowerCase() !== repoSlug.toLowerCase()) {
      return {
        ok: false,
        errorKind: 'target_changed',
        error: `Repository mismatch (${req.repoSlug} vs ${repoSlug}).`,
      };
    }

    // Fetch FRESH live PR state, FRESH repository merge settings/permissions, and FRESH merge-queue policy in parallel.
    let livePr: ParsedGhListedPr | null = null;
    let ghViewError: { kind: PullRequestMergeBlockKind; message: string } | null = null;
    const [prViewRes, repoCapabilities, mergeQueueStatus] = await Promise.all([
      this.runGh(project.path, [
        'pr',
        'view',
        String(req.prNumber),
        '--repo',
        repoSlug,
        '--json',
        PR_LIST_JSON_FIELDS,
      ])
        .then((out) => parseGhListedPr(JSON.parse(out.stdout || '{}') as RawGhListedPr))
        .catch((err) => {
          const classified = classifyGhMergeError(err);
          ghViewError = classified;
          return null;
        }),
      this.fetchRepoCapabilities(repoSlug, project.path, true),
      this.fetchPrMergeQueueStatus(repoSlug, req.prNumber, project.path, true),
    ]);
    livePr = prViewRes;

    if (ghViewError) {
      const errInfo = ghViewError as { kind: PullRequestMergeBlockKind; message: string };
      return { ok: false, errorKind: errInfo.kind, error: errInfo.message };
    }
    if (!livePr) {
      return {
        ok: false,
        errorKind: 'unknown_state',
        error: `Could not read live metadata for PR #${req.prNumber} from GitHub.`,
      };
    }

    // Collect all configured projects mapped to this same repoSlug to detect local tasks/workers accurately.
    const inspections = await Promise.all(allProjects.map((p) => this.inspectProjectRepo(p)));
    const matchedProjects = inspections
      .filter((i) => i.status === 'ready' && i.repoSlug?.toLowerCase() === repoSlug.toLowerCase())
      .map((i) => i.project);
    const matchedProjectIds = matchedProjects.map((p) => p.id);

    const tasksByProject = new Map<string, Job[]>();
    await Promise.all(
      matchedProjects.map(async (proj) => {
        tasksByProject.set(proj.id, await this.readProjectTasks(proj));
      })
    );

    let matchedTask = this.matchTaskForPr(livePr, matchedProjects, tasksByProject, sessionsById);
    if (!matchedTask && req.taskId) {
      for (const proj of matchedProjects) {
        const found = (tasksByProject.get(proj.id) ?? []).find((t) => t.id === req.taskId);
        if (found) {
          matchedTask = { project: proj, task: found };
          break;
        }
      }
    }

    const gitMemo = new Map<string, Promise<{ exists: boolean; branch?: string; headSha?: string }>>();
    const workerMatch = await this.matchOriginalWorkerForPr({
      pr: livePr,
      matchedProjectIds,
      matchedTask,
      allSessions,
      sessionsById,
      gitMemo,
    });

    let taskLink: PullRequestTaskLink | undefined;
    if (matchedTask) {
      const t = matchedTask.task;
      const workerHead = workerMatch.workerHeadSha;
      const remainingIssuesVerified =
        !t.report?.remainingIssues?.length ||
        Boolean(
          t.reviewedCommit &&
            validateRemainingIssueDispositions(
              t.report.remainingIssues,
              t.remainingIssuesReview,
              t.reviewedCommit,
              t.reviewThreadId
            ).ok
        );
      const hasFreshReviewedCommitForPr = Boolean(
        livePr.state === 'open' &&
          t.reviewedCommit &&
          livePr.headRefOid &&
          t.reviewedCommit.toLowerCase() !== livePr.headRefOid.toLowerCase() &&
          (!workerHead || t.reviewedCommit.toLowerCase() === workerHead.toLowerCase()) &&
          t.localReviewFailedCommit?.toLowerCase() !== t.reviewedCommit.toLowerCase() &&
          t.pullRequest?.conflictRepair?.status !== 'in_progress' &&
          t.pullRequest?.conflictRepair?.status !== 'reviewing' &&
          t.pullRequest?.conflictRepair?.status !== 'blocked' &&
          remainingIssuesVerified
      );
      taskLink = {
        projectId: matchedTask.project.id,
        taskId: t.id,
        taskTitle: t.title,
        phase: phaseOf(t),
        ...(t.note ? { note: t.note } : {}),
        ...(t.queueReason ? { queueReason: t.queueReason } : {}),
        ...(t.reviewThreadId ? { reviewThreadId: t.reviewThreadId } : {}),
        ...(t.previousReviewThreadId ? { previousReviewThreadId: t.previousReviewThreadId } : {}),
        ...(t.reviewedCommit ? { reviewedCommit: t.reviewedCommit } : {}),
        ...(t.localReviewFailedCommit ? { localReviewFailedCommit: t.localReviewFailedCommit } : {}),
        hasFreshReviewedCommitForPr,
        ...(t.pullRequest?.conflictRepair ? { conflictRepair: t.pullRequest.conflictRepair } : {}),
        ...(t.report?.remainingIssues?.length ? { remainingIssues: [...t.report.remainingIssues] } : {}),
        ...(t.remainingIssuesReview ? { remainingIssuesReview: t.remainingIssuesReview } : {}),
        reviewHistoryCount: (t.history ?? []).filter((h) => h.phase === 'verifying').length,
      };
    }

    const hasLocalAheadCommit = Boolean(
      livePr.state === 'open' &&
        workerMatch.hasWorker &&
        workerMatch.workerHeadSha &&
        livePr.headRefOid &&
        workerMatch.workerHeadSha.toLowerCase() !== livePr.headRefOid.toLowerCase()
    );
    const canUpdatePr = Boolean(
      hasLocalAheadCommit && (taskLink ? taskLink.hasFreshReviewedCommitForPr : workerMatch.workerActivity !== 'active')
    );

    return {
      ok: true,
      project,
      repoSlug,
      livePr,
      repoCapabilities,
      mergeQueueStatus,
      matchedProjectIds,
      matchedTask,
      ...(taskLink ? { taskLink } : {}),
      workerMatch,
      canUpdatePr,
    };
  }

  private async fetchPrMergeEvidence(
    repoSlug: string,
    prNumber: number,
    cwd: string
  ): Promise<PullRequestMergeEvidence | null> {
    if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
    const slugParts = splitGitHubRepoSlug(repoSlug);
    if (!slugParts) return null;
    try {
      const out = await this.runGh(cwd, [
        'api',
        'graphql',
        '-f',
        `query=${PR_MERGE_EVIDENCE_GRAPHQL_QUERY}`,
        '-f',
        `owner=${slugParts.owner}`,
        '-f',
        `repo=${slugParts.repo}`,
        '-F',
        `number=${prNumber}`,
      ]);
      return parseGhPrMergeEvidence(JSON.parse(out.stdout || '{}'));
    } catch {
      // Never block merging or invent certainty when commit/file history cannot be read.
      return null;
    }
  }

  /**
   * Read-only pre-flight merge preview shown in the explicit owner confirmation dialog.
   * Re-fetches fresh GitHub PR status, repository merge settings/permissions, merge-queue policy,
   * exact-head commit/file evidence for deterministic merge-method recommendation, and local worker HEAD.
   */
  async previewMergePullRequest(req: PreviewMergePrRequest): Promise<PreviewMergePrResult> {
    const fetchedAt = new Date(this.now()).toISOString();
    const failResult = (errorKind: PullRequestMergeBlockKind, error: string): PreviewMergePrResult => ({
      ok: false,
      canMerge: false,
      blockKind: errorKind,
      blockReason: error,
      repoSlug: req.repoSlug || '',
      prNumber: req.prNumber,
      prUrl: req.prUrl,
      title: `PR #${req.prNumber}`,
      state: 'open',
      isDraft: false,
      headRefName: req.expectedHeadBranch || '',
      baseRefName: req.expectedBaseBranch || '',
      headRefOid: req.expectedHeadSha || '',
      checks: { state: 'unknown', total: 0, passed: 0, failed: 0, pending: 0 },
      allowedMergeMethods: [],
      fetchedAt,
      error,
    });

    if (!Number.isFinite(req.prNumber) || req.prNumber <= 0) {
      return failResult('unknown', 'Invalid pull request number.');
    }

    const ctx = await this.loadFreshPrMergeContext(req);
    if (!ctx.ok) {
      return failResult(ctx.errorKind, ctx.error);
    }

    const { project, livePr, repoSlug, repoCapabilities, mergeQueueStatus, matchedTask, taskLink, workerMatch, canUpdatePr } = ctx;
    let eligibility = evaluatePrMergeEligibility({
      pr: livePr,
      repoCapabilities,
      mergeQueueStatus,
      taskLink,
      workerMatch,
      canUpdatePr,
    });

    // Surface head/target drift since the list row was rendered as an explicit warning/block until re-reviewed.
    if (
      eligibility.canMerge &&
      req.expectedHeadSha &&
      livePr.headRefOid &&
      req.expectedHeadSha.toLowerCase() !== livePr.headRefOid.toLowerCase()
    ) {
      eligibility = {
        ...eligibility,
        canMerge: false,
        blockKind: 'head_changed',
        blockReason: `PR head commit changed on GitHub (${req.expectedHeadSha.slice(0, 7)} → ${livePr.headRefOid.slice(0, 7)}). Close and inspect the latest commit before merging.`,
      };
    } else if (
      eligibility.canMerge &&
      req.expectedBaseBranch &&
      livePr.baseRefName &&
      req.expectedBaseBranch !== livePr.baseRefName
    ) {
      eligibility = {
        ...eligibility,
        canMerge: false,
        blockKind: 'target_changed',
        blockReason: `PR target branch changed on GitHub (${req.expectedBaseBranch} → ${livePr.baseRefName}). Refresh and review before merging.`,
      };
    }

    // Gather fresh read-only commit/file evidence bound to the exact live head SHA when multiple
    // repository merge methods are allowed (single-method repos are decided directly by repo policy).
    let mergeEvidence: PullRequestMergeEvidence | null = null;
    if (livePr.state === 'open' && eligibility.allowedMergeMethods.length >= 2) {
      const rawEvidence = await this.fetchPrMergeEvidence(repoSlug, livePr.number, project.path);
      if (
        rawEvidence &&
        livePr.headRefOid &&
        rawEvidence.headRefOid.toLowerCase() === livePr.headRefOid.toLowerCase()
      ) {
        const linkedTaskReviewedHead = Boolean(
          taskLink?.reviewedCommit &&
            taskLink.reviewedCommit.toLowerCase() === livePr.headRefOid.toLowerCase() &&
            taskLink.localReviewFailedCommit?.toLowerCase() !== livePr.headRefOid.toLowerCase()
        );
        mergeEvidence = {
          ...rawEvidence,
          ...(linkedTaskReviewedHead ? { linkedTaskReviewedHead: true } : {}),
          ...(linkedTaskReviewedHead && taskLink?.taskId ? { linkedTaskId: taskLink.taskId } : {}),
          ...(linkedTaskReviewedHead && taskLink ? { reviewRoundCount: taskLink.reviewHistoryCount } : {}),
        };
      }
    }

    const mergeRecommendation = recommendPrMergeMethod({
      allowedMergeMethods: eligibility.allowedMergeMethods,
      viewerDefaultMergeMethod: repoCapabilities?.viewerDefaultMergeMethod,
      headRefOid: livePr.headRefOid,
      baseRefName: livePr.baseRefName,
      evidence: mergeEvidence,
    });

    return {
      ok: true,
      canMerge: eligibility.canMerge,
      ...(eligibility.blockKind ? { blockKind: eligibility.blockKind } : {}),
      ...(eligibility.blockReason ? { blockReason: eligibility.blockReason } : {}),
      repoSlug,
      prNumber: livePr.number,
      prUrl: livePr.url,
      title: livePr.title,
      state: livePr.state,
      isDraft: livePr.isDraft,
      headRefName: livePr.headRefName,
      baseRefName: livePr.baseRefName,
      headRefOid: livePr.headRefOid || '',
      ...(livePr.mergeableRaw ? { mergeableRaw: livePr.mergeableRaw } : {}),
      ...(livePr.mergeStateStatus ? { mergeStateStatus: livePr.mergeStateStatus } : {}),
      ...(livePr.reviewDecision !== undefined ? { reviewDecision: livePr.reviewDecision } : {}),
      checks: livePr.checks,
      allowedMergeMethods: eligibility.allowedMergeMethods,
      ...(repoCapabilities?.viewerDefaultMergeMethod
        ? { viewerDefaultMergeMethod: repoCapabilities.viewerDefaultMergeMethod }
        : {}),
      ...(eligibility.defaultMergeMethod ? { defaultMergeMethod: eligibility.defaultMergeMethod } : {}),
      ...(mergeRecommendation ? { mergeRecommendation } : {}),
      ...(mergeEvidence ? { commitCount: mergeEvidence.commitCount } : {}),
      ...(repoCapabilities?.viewerPermission ? { viewerPermission: repoCapabilities.viewerPermission } : {}),
      ...(matchedTask ? { taskId: matchedTask.task.id } : {}),
      fetchedAt: new Date(this.now()).toISOString(),
    };
  }

  /**
   * After a confirmed merge: settles the task's original worker chat, and nothing else.
   * The chat must be the one linked on the task, in this repository, and checked out on the PR's branch
   * at the exact merged head; titles are never compared. Its state is read again here, because the merge
   * took a few seconds. Never throws: a merge that happened is reported as merged whatever comes of this.
   */
  private settleMergedTaskChat(input: {
    livePr: ParsedGhListedPr;
    mergedHeadSha: string;
    matchedProjectIds: readonly string[];
    matchedTask: { project: Project; task: Job } | null;
    workerMatch: PullRequestWorkerMatch;
  }): MergedTaskChatOutcome {
    const { livePr, mergedHeadSha, matchedProjectIds, matchedTask, workerMatch } = input;
    const workerId = matchedTask?.task.linkedThreadId;
    if (!matchedTask || !workerId) return 'not_linked';
    try {
      const taskPrUrl = matchedTask.task.pullRequest?.url?.trim().toLowerCase();
      if (
        (taskPrUrl && taskPrUrl !== livePr.url.trim().toLowerCase()) ||
        workerMatch.workerSessionId !== workerId ||
        workerMatch.workerBranch !== livePr.headRefName ||
        workerMatch.workerHeadSha?.toLowerCase() !== mergedHeadSha.toLowerCase()
      ) {
        return 'unverified';
      }

      const sessions = this.deps.getSessions();
      const worker = sessions.find((s) => s.id === workerId);
      if (
        !worker ||
        worker.archived ||
        worker.originToolUseId ||
        worker.parentId ||
        !matchedProjectIds.includes(worker.projectId) ||
        (worker.roadmapTask &&
          (worker.roadmapTask.role === 'reviewer' || worker.roadmapTask.id !== matchedTask.task.id))
      ) {
        return 'unverified';
      }
      if (worker.settledOverride === 'settled') return 'already_settled';

      const activity = sessionActivityWithDescendants(worker, sessions, (sid) =>
        this.deps.hasPendingConfirmation(sid)
      );
      if (
        activity === 'active' ||
        this.deps.isSessionBusy(worker.id) ||
        // Covers a running reviewer, which the activity above leaves out.
        computeDescendantRunSummary(sessions).runningAncestors.has(worker.id)
      ) {
        return 'busy';
      }
      if (activity !== 'completed' && activity !== 'draft') return 'needs_attention';
      return this.deps.settleSession?.(worker.id) ? 'settled' : 'busy';
    } catch {
      return 'unverified';
    }
  }

  /**
   * Host-only explicit Pull Request merge via GitHub's direct-only REST API
   * (`gh api --method PUT repos/{owner}/{repo}/pulls/{number}/merge` with exact `sha` and `merge_method`).
   * Never uses `gh pr merge` (which can enqueue into a merge queue or enable auto-merge),
   * never auto-merges, never bypasses branch rules, never deletes branches, never retries mutations,
   * and ONLY marks merged/roadmap done after authenticated confirmation (`merged: true` or verified `MERGED` state).
   */
  async mergePullRequest(req: MergePrRequest): Promise<MergePrResult> {
    if (req.confirmed !== true) {
      return {
        ok: false,
        errorKind: 'confirmation_required',
        error: 'Explicit owner confirmation is required before merging a pull request.',
      };
    }
    if (!Number.isInteger(req.prNumber) || req.prNumber <= 0) {
      return { ok: false, errorKind: 'unknown', error: 'Invalid pull request number.' };
    }
    if (!isPullRequestMergeMethod(req.mergeMethod)) {
      return {
        ok: false,
        errorKind: 'method_not_allowed',
        error: 'Invalid merge method selected.',
      };
    }
    const expectedHeadSha = (req.expectedHeadSha || '').trim();
    const expectedHeadBranch = (req.expectedHeadBranch || '').trim();
    const expectedBaseBranch = (req.expectedBaseBranch || '').trim();
    const prUrl = (req.prUrl || '').trim();

    if (!/^[0-9a-f]{40,64}$/i.test(expectedHeadSha)) {
      return {
        ok: false,
        errorKind: 'head_changed',
        error: 'Expected head commit SHA is missing or invalid.',
      };
    }
    if (!isSafeGitBranchName(expectedHeadBranch) || !isSafeGitBranchName(expectedBaseBranch)) {
      return {
        ok: false,
        errorKind: 'target_changed',
        error: 'Invalid pull request head or target branch.',
      };
    }

    const prLockKey = `merge:${req.projectId}:${req.prNumber}`;
    const urlLockKey = prUrl ? `merge-url:${prUrl.toLowerCase()}` : '';
    if (this.inFlightMerges.has(prLockKey) || (urlLockKey && this.inFlightMerges.has(urlLockKey))) {
      return {
        ok: false,
        alreadyInProgress: true,
        errorKind: 'duplicate_in_flight',
        error: `Merge for PR #${req.prNumber} is already in progress.`,
      };
    }

    this.inFlightMerges.add(prLockKey);
    if (urlLockKey) this.inFlightMerges.add(urlLockKey);

    try {
      const ctx = await this.loadFreshPrMergeContext({
        projectId: req.projectId,
        prNumber: req.prNumber,
        prUrl,
        repoSlug: req.repoSlug,
        taskId: req.taskId,
      });
      if (!ctx.ok) {
        return { ok: false, errorKind: ctx.errorKind, error: ctx.error };
      }

      const {
        project,
        repoSlug,
        livePr,
        repoCapabilities,
        mergeQueueStatus,
        matchedProjectIds,
        matchedTask,
        taskLink,
        workerMatch,
        canUpdatePr,
      } = ctx;

      // If GitHub reports already merged, refresh cache/task honestly and return already_merged (not ok: true).
      if (livePr.state === 'merged') {
        this.clearCache(repoSlug);
        if (matchedTask && this.deps.roadmap?.recordTaskPrMerged) {
          await this.deps.roadmap
            .recordTaskPrMerged(matchedTask.project.id, matchedTask.task.id, {
              prNumber: livePr.number,
              prUrl: livePr.url,
              headSha: livePr.headRefOid || expectedHeadSha,
              baseBranch: livePr.baseRefName || expectedBaseBranch,
              headBranch: livePr.headRefName || expectedHeadBranch,
            })
            .catch(() => {});
        }
        return {
          ok: false,
          errorKind: 'already_merged',
          error: `PR #${livePr.number} is already merged on GitHub.`,
        };
      }

      if (livePr.state === 'closed') {
        this.clearCache(repoSlug);
        return {
          ok: false,
          errorKind: 'pr_closed',
          error: `PR #${livePr.number} is closed and cannot be merged.`,
        };
      }

      // Guard against head commit or target/head branch changes since preview/confirmation.
      if (!livePr.headRefOid || livePr.headRefOid.toLowerCase() !== expectedHeadSha.toLowerCase()) {
        return {
          ok: false,
          errorKind: 'head_changed',
          error: `PR #${livePr.number} head commit changed on GitHub (${expectedHeadSha.slice(0, 7)} → ${(livePr.headRefOid || 'unknown').slice(0, 7)}). Re-open confirmation and review before merging.`,
        };
      }
      if (livePr.baseRefName !== expectedBaseBranch) {
        return {
          ok: false,
          errorKind: 'target_changed',
          error: `PR #${livePr.number} target branch changed on GitHub (${expectedBaseBranch} → ${livePr.baseRefName}). Re-open confirmation before merging.`,
        };
      }
      if (livePr.headRefName !== expectedHeadBranch) {
        return {
          ok: false,
          errorKind: 'target_changed',
          error: `PR #${livePr.number} head branch changed on GitHub (${expectedHeadBranch} → ${livePr.headRefName}).`,
        };
      }

      // Re-run full strict fail-closed eligibility (including merge-queue policy) right before executing direct merge.
      const eligibility = evaluatePrMergeEligibility({
        pr: livePr,
        repoCapabilities,
        mergeQueueStatus,
        taskLink,
        workerMatch,
        canUpdatePr,
      });
      if (!eligibility.canMerge) {
        return {
          ok: false,
          errorKind: eligibility.blockKind || 'unknown_state',
          error: eligibility.blockReason || `PR #${livePr.number} is not verified ready to merge.`,
        };
      }
      if (!eligibility.allowedMergeMethods.includes(req.mergeMethod)) {
        return {
          ok: false,
          errorKind: 'method_not_allowed',
          error: `Merge method "${req.mergeMethod}" is not enabled in repository settings for ${repoSlug}.`,
        };
      }

      const slugParts = splitGitHubRepoSlug(repoSlug);
      if (!slugParts) {
        return {
          ok: false,
          errorKind: 'target_changed',
          error: `Invalid GitHub repository slug "${repoSlug}".`,
        };
      }

      const readPostMergeState = async (): Promise<{ state: string; mergeCommitSha?: string } | null> => {
        try {
          const postView = await this.runGh(project.path, [
            'pr',
            'view',
            String(livePr.number),
            '--repo',
            repoSlug,
            '--json',
            'state,mergeCommit,mergedAt',
          ]);
          const postData = JSON.parse(postView.stdout || '{}') as {
            state?: unknown;
            mergeCommit?: { oid?: unknown } | null;
          };
          const state = typeof postData?.state === 'string' ? postData.state.trim().toUpperCase() : '';
          const sha =
            postData?.mergeCommit &&
            typeof postData.mergeCommit.oid === 'string' &&
            /^[0-9a-f]{40,64}$/i.test(postData.mergeCommit.oid.trim())
              ? postData.mergeCommit.oid.trim()
              : undefined;
          return { state, ...(sha ? { mergeCommitSha: sha } : {}) };
        } catch {
          return null;
        }
      };

      // Execute direct-only server-enforced GitHub REST merge locked to exact head SHA.
      // Single mutation attempt only (never auto-retried); no merge queue, no auto-merge, no admin bypass, no branch deletion.
      const mergeEndpoint = `repos/${encodeURIComponent(slugParts.owner)}/${encodeURIComponent(slugParts.repo)}/pulls/${livePr.number}/merge`;
      let mergeStdout = '';
      try {
        const res = await this.runGh(project.path, [
          'api',
          '--method',
          'PUT',
          '-H',
          'Accept: application/vnd.github+json',
          '-H',
          'X-GitHub-Api-Version: 2022-11-28',
          mergeEndpoint,
          '-f',
          `sha=${expectedHeadSha}`,
          '-f',
          `merge_method=${req.mergeMethod}`,
        ]);
        mergeStdout = res.stdout || '';
      } catch (err) {
        const classified = classifyGhMergeError(err);
        if (classified.kind === 'already_merged') {
          this.clearCache(repoSlug);
          // Only reconcile linked task as merged if a read-only check confirms verified MERGED state.
          const verified = await readPostMergeState();
          if (verified?.state === 'MERGED' && matchedTask && this.deps.roadmap?.recordTaskPrMerged) {
            await this.deps.roadmap
              .recordTaskPrMerged(matchedTask.project.id, matchedTask.task.id, {
                prNumber: livePr.number,
                prUrl: livePr.url,
                headSha: expectedHeadSha,
                baseBranch: livePr.baseRefName,
                headBranch: livePr.headRefName,
                ...(verified.mergeCommitSha ? { mergeCommitSha: verified.mergeCommitSha } : {}),
              })
              .catch(() => {});
          }
        }
        return {
          ok: false,
          errorKind: classified.kind,
          error: classified.message,
        };
      }

      // Always invalidate cached PR listing after a merge request, regardless of confirmation outcome.
      this.clearCache(repoSlug);

      let parsedMergeResponse: ParsedGhRestMergeResponse | null = null;
      try {
        parsedMergeResponse = parseGhRestPrMergeResponse(JSON.parse(mergeStdout));
      } catch {
        parsedMergeResponse = null;
      }

      // Explicit merged:false response -> fail closed immediately; never mark merged or retry.
      if (parsedMergeResponse && parsedMergeResponse.merged === false) {
        return {
          ok: false,
          merged: false,
          errorKind: 'merge_unconfirmed',
          error: parsedMergeResponse.message
            ? `GitHub did not merge PR #${livePr.number}: ${parsedMergeResponse.message}`
            : `GitHub returned merged=false for PR #${livePr.number}. Refresh to inspect current PR state.`,
        };
      }

      // Read-only post-check to verify remote state and obtain mergeCommitSha if needed.
      const postState = await readPostMergeState();

      // If GitHub explicitly still reports OPEN or CLOSED, NEVER mark merged or roadmap done.
      if (postState && (postState.state === 'OPEN' || postState.state === 'CLOSED')) {
        return {
          ok: false,
          merged: false,
          errorKind: 'merge_unconfirmed',
          error: `PR #${livePr.number} is still ${postState.state} on GitHub (not merged; it may be pending or queued). Refresh to inspect current PR state.`,
        };
      }

      // Never infer success from exit code 0: require authenticated `merged: true` OR verified `MERGED` state.
      const confirmedByApi = parsedMergeResponse?.merged === true;
      const confirmedByPostView = postState?.state === 'MERGED';
      if (!confirmedByApi && !confirmedByPostView) {
        return {
          ok: false,
          merged: false,
          errorKind: 'merge_unconfirmed',
          error: `GitHub merge response for PR #${livePr.number} did not confirm merged=true and post-merge state could not be verified as MERGED. Refresh to check PR status before taking action.`,
        };
      }

      const mergeCommitSha = parsedMergeResponse?.sha || postState?.mergeCommitSha;

      if (matchedTask && this.deps.roadmap?.recordTaskPrMerged) {
        await this.deps.roadmap
          .recordTaskPrMerged(matchedTask.project.id, matchedTask.task.id, {
            prNumber: livePr.number,
            prUrl: livePr.url,
            headSha: expectedHeadSha,
            baseBranch: livePr.baseRefName,
            headBranch: livePr.headRefName,
            ...(mergeCommitSha ? { mergeCommitSha } : {}),
          })
          .catch(() => {});
      }

      const taskChat = this.settleMergedTaskChat({
        livePr,
        mergedHeadSha: expectedHeadSha,
        matchedProjectIds,
        matchedTask,
        workerMatch,
      });

      return {
        ok: true,
        merged: true,
        prNumber: livePr.number,
        prUrl: livePr.url,
        headSha: expectedHeadSha,
        baseBranch: livePr.baseRefName,
        mergeMethod: req.mergeMethod,
        ...(mergeCommitSha ? { mergeCommitSha } : {}),
        ...(matchedTask ? { taskId: matchedTask.task.id } : {}),
        taskChat,
      };
    } finally {
      this.inFlightMerges.delete(prLockKey);
      if (urlLockKey) this.inFlightMerges.delete(urlLockKey);
    }
  }
}
