import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  CircleDashed,
  Clock,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import type { Project } from '../../../shared/types';
import { formatPrStateLabel, type PullRequestDisplayState } from '../../../shared/gitActions';
import {
  PULL_REQUESTS_ALL_PROJECTS,
  countPullRequestStates,
  describeMergedTaskChat,
  filterPullRequests,
  formatMergeMethodLabel,
  readPullRequestsProjectFilter,
  readPullRequestsStateFilter,
  resolvePullRequestsProjectFilter,
  savePullRequestsProjectFilter,
  savePullRequestsStateFilter,
  type ProjectPullRequestSourceStatus,
  type PullRequestItem,
  type PullRequestStateFilter,
  type PullRequestsListResponse,
} from '../../../shared/pullRequests';
import { getProjectDisplayName } from '../../../shared/projectName';
import { Button, ScrollArea, Toggle, ToggleGroup, WorkspacePageContainer, cn } from '../roadmap/ui';
import type { GitActionConfirmTarget } from '../GitActionConfirmModal';
import { MergePrConfirmModal } from './MergePrConfirmModal';
import { ResolveConflictsModal } from './ResolveConflictsModal';

const POLL_INTERVAL_MS = 45_000;

interface Props {
  projects: readonly Project[];
  projectsHydrated: boolean;
  /** Optional externally requested project filter (e.g. jumping from Inbox to a specific project). */
  requestedProjectId?: { id: string; nonce: number } | null;
  /** Incremented by App whenever Update PR / Create PR completes so the list refreshes cleanly. */
  refreshNonce?: number;
  onOpenSession: (sessionId: string) => void;
  onOpenGitAction: (target: GitActionConfirmTarget) => void;
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString();
}

function PrStateIcon({ pr }: { pr: PullRequestItem }) {
  if (pr.state === 'merged') {
    return <GitMerge className="size-4 shrink-0 text-purple-400" aria-label="Merged" />;
  }
  if (pr.state === 'closed') {
    return <GitPullRequestClosed className="size-4 shrink-0 text-rose-400" aria-label="Closed" />;
  }
  if (pr.isDraft) {
    return <GitPullRequestDraft className="size-4 shrink-0 text-slate-400" aria-label="Draft" />;
  }
  if (pr.mergeability === 'conflicting') {
    return <GitPullRequest className="size-4 shrink-0 text-rose-400" aria-label="Open with conflicts" />;
  }
  if (pr.displayState === 'approved') {
    return <GitPullRequest className="size-4 shrink-0 text-emerald-400" aria-label="Approved" />;
  }
  if (pr.displayState === 'changes_requested') {
    return <GitPullRequest className="size-4 shrink-0 text-amber-400" aria-label="Changes requested" />;
  }
  return <GitPullRequest className="size-4 shrink-0 text-emerald-400/90" aria-label="Open" />;
}

function reviewBadgeClass(state: PullRequestDisplayState): string {
  switch (state) {
    case 'approved':
      return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300';
    case 'changes_requested':
      return 'border-amber-500/40 bg-amber-500/15 text-amber-300';
    case 'draft':
      return 'border-white/20 border-dashed bg-white/[0.04] text-slate-300';
    case 'merged':
      return 'border-purple-500/40 bg-purple-500/15 text-purple-300';
    case 'closed':
      return 'border-rose-500/40 bg-rose-500/15 text-rose-300';
    default:
      return 'border-sky-500/35 bg-sky-500/12 text-sky-300';
  }
}

function ChecksPill({ pr }: { pr: PullRequestItem }) {
  const { checks } = pr;
  if (checks.state === 'none') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 text-4xs text-muted-foreground">
        No checks
      </span>
    );
  }
  if (checks.state === 'unknown') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 text-4xs text-muted-foreground">
        Checks unknown
      </span>
    );
  }
  if (checks.state === 'failing') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 text-4xs font-medium text-rose-300">
        <XCircle className="size-3 shrink-0" />
        <span>
          Checks failing ({checks.failed}/{checks.total})
        </span>
      </span>
    );
  }
  if (checks.state === 'pending') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 text-4xs font-medium text-amber-300">
        <CircleDashed className="size-3 shrink-0 animate-spin" />
        <span>
          Checks running ({checks.pending}/{checks.total})
        </span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/12 px-1.5 py-0.5 text-4xs font-medium text-emerald-300">
      <CheckCircle2 className="size-3 shrink-0" />
      <span>
        Checks passing ({checks.passed}/{checks.total})
      </span>
    </span>
  );
}

function MergeabilityPill({ pr }: { pr: PullRequestItem }) {
  if (pr.state !== 'open') return null;
  if (pr.mergeability === 'conflicting') {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-md border border-rose-500/45 bg-rose-500/18 px-1.5 py-0.5 text-4xs font-semibold text-rose-200"
        title={pr.mergeabilityDetail || 'Verified merge conflicts with base branch'}
      >
        <AlertTriangle className="size-3 shrink-0 text-rose-400" />
        <span>Merge conflicts</span>
      </span>
    );
  }
  if (pr.mergeability === 'checking') {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 text-4xs text-muted-foreground"
        title={pr.mergeabilityDetail || 'GitHub is still calculating mergeability (not a verified conflict)'}
      >
        <Clock className="size-3 shrink-0 opacity-75" />
        <span>Checking mergeability</span>
      </span>
    );
  }
  if (pr.mergeability === 'unknown') {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 text-4xs text-muted-foreground"
        title={pr.mergeabilityDetail || 'Mergeability unknown (not treated as conflict)'}
      >
        <span>Mergeability unknown</span>
      </span>
    );
  }
  if (pr.mergeStateStatus === 'BEHIND') {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-4xs text-sky-300"
        title={pr.mergeabilityDetail}
      >
        <span>Behind {pr.baseRefName}</span>
      </span>
    );
  }
  if (pr.mergeStateStatus === 'BLOCKED') {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-4xs text-amber-300"
        title={pr.mergeabilityDetail}
      >
        <span>Merge blocked</span>
      </span>
    );
  }
  return (
    <span
      className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-4xs text-emerald-300/90"
      title={pr.mergeabilityDetail}
    >
      <span>No conflicts</span>
    </span>
  );
}

function sourceStatusLabel(status: ProjectPullRequestSourceStatus): string {
  switch (status.status) {
    case 'no_git':
      return 'Not a Git repository';
    case 'no_remote':
      return 'No origin remote';
    case 'not_github':
      return 'Non-GitHub remote';
    case 'gh_missing':
      return 'GitHub CLI missing';
    case 'gh_unauthenticated':
      return 'GitHub CLI not signed in';
    case 'error':
      return status.error || 'Error loading PRs';
    default:
      return status.repoSlug || 'Ready';
  }
}

export const PullRequestsPage: React.FC<Props> = ({
  projects,
  projectsHydrated,
  requestedProjectId,
  refreshNonce = 0,
  onOpenSession,
  onOpenGitAction,
}) => {
  // Persisted filter: NEVER clobber saved project id before projects finish hydrating.
  const [savedProjectId, setSavedProjectId] = useState<string>(() => readPullRequestsProjectFilter());
  const selectedProjectId = resolvePullRequestsProjectFilter(savedProjectId, projects, projectsHydrated);

  const selectProject = useCallback((projectId: string) => {
    setSavedProjectId(projectId);
    savePullRequestsProjectFilter(projectId);
  }, []);

  useEffect(() => {
    if (requestedProjectId?.id) {
      selectProject(requestedProjectId.id);
    }
  }, [requestedProjectId, selectProject]);

  const [stateFilter, setStateFilter] = useState<PullRequestStateFilter>(() => readPullRequestsStateFilter());
  const updateStateFilter = useCallback((next: PullRequestStateFilter) => {
    setStateFilter(next);
    savePullRequestsStateFilter(next);
  }, []);

  const [onlyConflicting, setOnlyConflicting] = useState(false);
  const [onlyNeedsAttention, setOnlyNeedsAttention] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [data, setData] = useState<PullRequestsListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [resolveTarget, setResolveTarget] = useState<PullRequestItem | null>(null);
  const [mergeTarget, setMergeTarget] = useState<PullRequestItem | null>(null);
  const [dispatchNotice, setDispatchNotice] = useState<{ kind: 'success' | 'info'; text: string } | null>(null);
  const [inFlightUiIds, setInFlightUiIds] = useState<ReadonlySet<string>>(() => new Set());
  const reqSeqRef = useRef(0);

  const loadPullRequests = useCallback(async (force = false) => {
    const seq = ++reqSeqRef.current;
    if (force) setRefreshing(true);
    else if (!data) setLoading(true);
    try {
      const res = await window.commandDeck.pullRequestsList({
        projectId: PULL_REQUESTS_ALL_PROJECTS,
        force,
      });
      if (seq !== reqSeqRef.current) return;
      setData(res);
      setFetchError(res.ok ? null : res.error || 'Could not load Pull Requests.');
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setFetchError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  const projectsKey = useMemo(() => projects.map((p) => `${p.id}:${p.path}`).join('|'), [projects]);

  useEffect(() => {
    void loadPullRequests(false);
  }, [loadPullRequests, projectsKey, refreshNonce]);

  // Gentle background polling while visible (respects backend cache + exponential backoff).
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadPullRequests(false);
      }
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [loadPullRequests]);

  // Refresh local task/worker linkage when ROADMAP.json updates (uses cached GitHub data unless expired).
  useEffect(() => {
    let debounce: number | null = null;
    const unsub = window.commandDeck.onStreamEvent((evt) => {
      if (evt.type === 'roadmap-changed') {
        if (debounce) window.clearTimeout(debounce);
        debounce = window.setTimeout(() => {
          void loadPullRequests(false);
        }, 400);
      }
    });
    return () => {
      if (debounce) window.clearTimeout(debounce);
      unsub();
    };
  }, [loadPullRequests]);

  const projectStatuses = data?.projects ?? [];
  const statusByProjectId = useMemo(
    () => new Map(projectStatuses.map((s) => [s.projectId, s])),
    [projectStatuses]
  );

  // Scope PRs to the selected project (or All Projects) for state counts.
  const projectScopedPrs = useMemo(() => {
    const all = data?.pullRequests ?? [];
    if (selectedProjectId === PULL_REQUESTS_ALL_PROJECTS) return all;
    return all.filter(
      (pr) => pr.projectId === selectedProjectId || pr.matchedProjectIds.includes(selectedProjectId)
    );
  }, [data?.pullRequests, selectedProjectId]);

  const counts = useMemo(() => countPullRequestStates(projectScopedPrs), [projectScopedPrs]);

  const visiblePrs = useMemo(
    () =>
      filterPullRequests(data?.pullRequests ?? [], {
        projectId: selectedProjectId,
        stateFilter,
        onlyConflicting,
        onlyNeedsAttention,
        searchQuery,
      }),
    [data?.pullRequests, selectedProjectId, stateFilter, onlyConflicting, onlyNeedsAttention, searchQuery]
  );

  // Deduplicated open PR count across All Projects.
  const allOpenPrCount = useMemo(
    () => (data?.pullRequests ?? []).filter((p) => p.state === 'open').length,
    [data?.pullRequests]
  );

  // Group visible PRs by primary project when viewing All Projects.
  const groupedPrs = useMemo(() => {
    if (selectedProjectId !== PULL_REQUESTS_ALL_PROJECTS) {
      return [{ projectId: selectedProjectId, projectName: '', repoSlug: visiblePrs[0]?.repoSlug || '', items: visiblePrs }];
    }
    const groups = new Map<string, { projectId: string; projectName: string; repoSlug: string; items: PullRequestItem[] }>();
    for (const pr of visiblePrs) {
      const existing = groups.get(pr.projectId);
      if (existing) existing.items.push(pr);
      else groups.set(pr.projectId, { projectId: pr.projectId, projectName: pr.projectName, repoSlug: pr.repoSlug, items: [pr] });
    }
    return [...groups.values()];
  }, [selectedProjectId, visiblePrs]);

  const selectedProjectStatus =
    selectedProjectId !== PULL_REQUESTS_ALL_PROJECTS ? statusByProjectId.get(selectedProjectId) : undefined;

  const nonReadyProjects = useMemo(
    () => projectStatuses.filter((s) => s.status !== 'ready'),
    [projectStatuses]
  );
  const sharedRepoGroups = useMemo(() => {
    const seen = new Set<string>();
    const out: { repoSlug: string; names: string[] }[] = [];
    for (const s of projectStatuses) {
      if (!s.repoSlug || !s.sharedWithProjectIds?.length) continue;
      const key = s.repoSlug.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const members = projectStatuses.filter((p) => p.repoSlug?.toLowerCase() === key);
      out.push({ repoSlug: s.repoSlug, names: members.map((m) => m.projectName) });
    }
    return out;
  }, [projectStatuses]);

  const openUpdatePrModal = (pr: PullRequestItem) => {
    onOpenGitAction({
      mode: 'update-pr',
      cwd: pr.workerMatch.workerCwd,
      projectId: pr.taskLink?.projectId ?? pr.projectId,
      taskId: pr.taskLink?.taskId,
      taskTitle: pr.taskLink?.taskTitle ?? pr.title,
    });
  };

  const renderPrCard = (pr: PullRequestItem) => {
    const cr = pr.taskLink?.conflictRepair;
    const isRepairRunning = cr?.status === 'in_progress' || inFlightUiIds.has(pr.id);
    const isRepairReviewing = cr?.status === 'reviewing';
    const isRepairReady = cr?.status === 'ready_to_update' && pr.canUpdatePr;
    const isRepairBlocked =
      cr?.status === 'blocked' ||
      Boolean(pr.taskLink?.localReviewFailedCommit && pr.taskLink.phase === 'changes requested');
    const reviewThreadId = pr.taskLink?.reviewThreadId || pr.taskLink?.previousReviewThreadId;

    return (
      <article
        key={pr.id}
        className={cn(
          'rounded-xl border bg-background/75 p-3.5 transition-colors',
          isRepairReady
            ? 'border-emerald-500/45 bg-emerald-500/[0.04]'
            : pr.state === 'open' && pr.mergeability === 'conflicting'
              ? 'border-rose-500/35'
              : 'border-border/80 hover:border-border'
        )}
      >
        <div className="flex flex-col gap-2.5">
          {/* Top row: State icon, number, title, project/task badges, timestamp */}
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <div className="mt-0.5">
                <PrStateIcon pr={pr} />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-xs font-semibold text-muted-foreground tabular-nums">
                    #{pr.number}
                  </span>
                  <button
                    type="button"
                    onClick={() => void window.commandDeck.openExternalUrl(pr.url)}
                    className="min-w-0 text-left text-[13px] font-semibold text-foreground hover:underline break-words"
                    title={`Open ${pr.repoSlug}#${pr.number} on GitHub`}
                  >
                    {pr.title}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-3xs text-muted-foreground">
                  {selectedProjectId === PULL_REQUESTS_ALL_PROJECTS && (
                    <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-4xs font-medium text-foreground/90">
                      <FolderGit2 className="size-2.5 opacity-75" />
                      {pr.projectName}
                    </span>
                  )}
                  {pr.taskLink && (
                    <span
                      className="inline-flex items-center gap-1 rounded border border-border/80 bg-card/70 px-1.5 py-0.5 font-mono text-4xs font-medium text-foreground/90"
                      title={`${pr.taskLink.taskId}: ${pr.taskLink.taskTitle} (${pr.taskLink.phase})`}
                    >
                      <span>{pr.taskLink.taskId}</span>
                      <span className="font-sans text-muted-foreground">· {pr.taskLink.phase}</span>
                    </span>
                  )}
                  <span
                    className="inline-flex max-w-full items-center gap-1 font-mono text-4xs text-muted-foreground"
                    title={`${pr.headRefName} → ${pr.baseRefName}`}
                  >
                    <GitBranch className="size-2.5 shrink-0 opacity-75" />
                    <span className="truncate max-w-[240px]">{pr.headRefName}</span>
                    <span className="opacity-60">→</span>
                    <span className="truncate max-w-[140px]">{pr.baseRefName}</span>
                  </span>
                  {pr.authorLogin && <span>by {pr.authorLogin}</span>}
                  {pr.updatedAt && (
                    <span className="tabular-nums" title={new Date(pr.updatedAt).toLocaleString()}>
                      updated {formatRelativeTime(pr.updatedAt)}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Status pills */}
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <span
                className={cn(
                  'inline-flex items-center rounded-md border px-1.5 py-0.5 text-4xs font-medium',
                  reviewBadgeClass(pr.displayState)
                )}
              >
                {formatPrStateLabel(pr.displayState)}
              </span>
              <ChecksPill pr={pr} />
              <MergeabilityPill pr={pr} />
            </div>
          </div>

          {/* Conflict-repair / local review status banner */}
          {isRepairRunning && (
            <div className="flex items-center gap-2 rounded-lg border border-sky-500/35 bg-sky-500/10 px-2.5 py-1.5 text-3xs text-sky-200">
              <Loader2 className="size-3.5 shrink-0 animate-spin text-sky-300" />
              <span>
                Conflict resolution in progress in original worker (merging{' '}
                <code className="font-mono">origin/{pr.baseRefName}</code> into{' '}
                <code className="font-mono">{pr.headRefName}</code>).
              </span>
            </div>
          )}

          {isRepairReviewing && (
            <div className="flex items-center gap-2 rounded-lg border border-sky-500/35 bg-sky-500/10 px-2.5 py-1.5 text-3xs text-sky-200">
              <Loader2 className="size-3.5 shrink-0 animate-spin text-sky-300" />
              <span>
                Running fresh independent review on updated commit{' '}
                {cr?.resolvedCommit ? (
                  <code className="font-mono">{cr.resolvedCommit.slice(0, 7)}</code>
                ) : null}
                .
              </span>
            </div>
          )}

          {isRepairReady && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/12 px-2.5 py-1.5 text-3xs text-emerald-200">
              <span className="flex items-center gap-1.5">
                <CheckCircle2 className="size-3.5 shrink-0 text-emerald-400" />
                <span>
                  Fresh independent review passed on{' '}
                  <code className="font-mono">{cr?.resolvedCommit?.slice(0, 7)}</code>. Confirm{' '}
                  <strong>Update PR</strong> to push.
                </span>
              </span>
            </div>
          )}

          {isRepairBlocked && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-3xs text-amber-200">
              <AlertTriangle className="size-3.5 shrink-0 mt-0.5 text-amber-400" />
              <span className="break-words">
                {cr?.reason || pr.taskLink?.note || 'Conflict repair or local review requires attention.'}
              </span>
            </div>
          )}

          {!isRepairRunning && !isRepairReviewing && !isRepairReady && pr.updatePrBlockedReason && (
            <div className="flex items-center gap-1.5 text-4xs text-muted-foreground">
              <Clock className="size-3 shrink-0 opacity-75" />
              <span>{pr.updatePrBlockedReason}</span>
            </div>
          )}

          {/* Action bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                onClick={() => void window.commandDeck.openExternalUrl(pr.url)}
              >
                <ExternalLink className="size-3" />
                <span>Open on GitHub</span>
              </Button>

              {pr.workerMatch.workerSessionId ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => onOpenSession(pr.workerMatch.workerSessionId!)}
                  title={`Open original worker thread: ${pr.workerMatch.workerTitle || pr.workerMatch.workerSessionId}`}
                >
                  <ArrowUpRight className="size-3" />
                  <span>Open Thread</span>
                </Button>
              ) : null}

              {reviewThreadId ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => onOpenSession(reviewThreadId)}
                  title={
                    pr.taskLink?.reviewThreadId
                      ? 'Open independent review thread'
                      : 'Open previous independent review thread'
                  }
                >
                  <ArrowUpRight className="size-3" />
                  <span>{pr.taskLink?.reviewThreadId ? 'Open Review' : 'Prior Review'}</span>
                </Button>
              ) : null}

              {/* Resolve conflicts button: ONLY on verified conflicting open PRs */}
              {pr.state === 'open' && pr.mergeability === 'conflicting' && !isRepairReady ? (
                <span title={pr.workerMatch.disabledReason || 'Resolve merge conflicts in original worker'}>
                  <Button
                    size="xs"
                    variant={pr.workerMatch.canResolve && !isRepairRunning ? 'default' : 'outline'}
                    disabled={!pr.workerMatch.canResolve || isRepairRunning || isRepairReviewing}
                    onClick={() => setResolveTarget(pr)}
                  >
                    <GitMerge className="size-3" />
                    <span>
                      {isRepairRunning
                        ? 'Resolving conflicts…'
                        : isRepairReviewing
                          ? 'Reviewing fix…'
                          : 'Resolve conflicts'}
                    </span>
                  </Button>
                </span>
              ) : null}

              {/* Update PR button: surfaces existing confirmation flow when ready (after fresh review for roadmap tasks) */}
              {pr.canUpdatePr ? (
                <Button
                  size="xs"
                  variant={isRepairReady ? 'default' : 'outline'}
                  onClick={() => openUpdatePrModal(pr)}
                  title="Review branch and commit before pushing updates to this Pull Request"
                >
                  <Upload className="size-3" />
                  <span>Update PR</span>
                </Button>
              ) : null}

              {/* Contextual Merge PR button: ONLY shown when server-verified genuinely ready to merge (CLEAN, approved/reviews & checks satisfied, authorized, no local repair or unpushed commits) */}
              {pr.canMerge ? (
                <Button
                  size="xs"
                  variant="default"
                  onClick={() => setMergeTarget(pr)}
                  title={`Review head SHA and merge method before merging PR #${pr.number} into ${pr.baseRefName}`}
                >
                  <GitMerge className="size-3" />
                  <span>Merge PR → {pr.baseRefName}</span>
                </Button>
              ) : null}
            </div>

            {/* Disabled reason hint for verified conflicting PRs without an eligible original worker */}
            {pr.state === 'open' &&
              pr.mergeability === 'conflicting' &&
              !pr.workerMatch.canResolve &&
              !isRepairRunning &&
              !isRepairReviewing &&
              !isRepairReady &&
              pr.workerMatch.disabledReason && (
                <span className="text-4xs text-muted-foreground">
                  {pr.workerMatch.disabledReason}
                </span>
              )}

            {/* Meaningful fail-closed reason when target branch requires a GitHub merge queue */}
            {pr.state === 'open' &&
              !pr.canMerge &&
              pr.mergeEligibility?.blockKind === 'merge_queue_required' &&
              pr.mergeEligibility.blockReason && (
                <span className="text-4xs text-muted-foreground">
                  {pr.mergeEligibility.blockReason}
                </span>
              )}
          </div>
        </div>
      </article>
    );
  };

  return (
    <div className="roadmap-root relative flex min-h-0 min-w-0 flex-1 flex-col">
      <ScrollArea className="min-h-0 min-w-0 flex-1" observeContent>
        <WorkspacePageContainer width="full">
          <div className="space-y-4 pb-8">
            {/* Top Header Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-card/60"
                  style={{ color: 'var(--accent)' }}
                >
                  <GitPullRequest className="size-4" />
                </div>
                <div className="min-w-0">
                  <h1 className="text-sm font-semibold text-foreground leading-tight">Pull Requests</h1>
                  <p className="text-3xs text-muted-foreground">
                    Live GitHub pull requests across your configured projects
                    {data?.fetchedAt ? ` · synced ${formatRelativeTime(data.fetchedAt)}` : ''}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={refreshing || loading}
                  onClick={() => void loadPullRequests(true)}
                  title="Refresh Pull Requests from GitHub (bypasses cache)"
                >
                  <RefreshCw className={cn('size-3.5', (refreshing || loading) && 'animate-spin')} />
                  <span>Refresh</span>
                </Button>
              </div>
            </div>

            {/* Project Filter Bar (persisted across navigation and restarts) */}
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border/70 pb-3">
              <Button
                size="xs"
                variant={selectedProjectId === PULL_REQUESTS_ALL_PROJECTS ? 'secondary' : 'ghost'}
                onClick={() => selectProject(PULL_REQUESTS_ALL_PROJECTS)}
                aria-pressed={selectedProjectId === PULL_REQUESTS_ALL_PROJECTS}
              >
                <span>All Projects</span>
                <span className="ms-1 text-3xs text-muted-foreground tabular-nums">
                  {allOpenPrCount}
                </span>
              </Button>

              {projects.map((project) => {
                const st = statusByProjectId.get(project.id);
                const active = selectedProjectId === project.id;
                const hasIssue = st && st.status !== 'ready';
                return (
                  <Button
                    key={project.id}
                    size="xs"
                    variant={active ? 'secondary' : 'ghost'}
                    onClick={() => selectProject(project.id)}
                    aria-pressed={active}
                    title={st ? `${getProjectDisplayName(project)} · ${sourceStatusLabel(st)}` : getProjectDisplayName(project)}
                  >
                    <span>{getProjectDisplayName(project)}</span>
                    {hasIssue ? (
                      <span className="ms-1 size-1.5 rounded-full bg-amber-400/80" aria-label={sourceStatusLabel(st)} />
                    ) : st ? (
                      <span className="ms-1 text-3xs text-muted-foreground tabular-nums">
                        {st.openCount}
                        {st.conflictingCount > 0 ? (
                          <span className="ms-1 text-rose-400">· {st.conflictingCount}!</span>
                        ) : null}
                      </span>
                    ) : null}
                  </Button>
                );
              })}
            </div>

            {/* State Tabs, Quick Filters & Search */}
            <div className="flex flex-wrap items-center gap-2">
              <ToggleGroup
                aria-label="Pull request state filter"
                variant="segmented"
                value={[stateFilter]}
                onValueChange={(vals) => {
                  const v = vals[0];
                  if (v === 'open' || v === 'merged' || v === 'closed' || v === 'all') {
                    updateStateFilter(v);
                  }
                }}
              >
                <Toggle value="open">
                  <span>Open</span>
                  <span className="ms-1 text-4xs text-muted-foreground tabular-nums">{counts.open}</span>
                </Toggle>
                <Toggle value="merged">
                  <span>Merged</span>
                  <span className="ms-1 text-4xs text-muted-foreground tabular-nums">{counts.merged}</span>
                </Toggle>
                <Toggle value="closed">
                  <span>Closed</span>
                  <span className="ms-1 text-4xs text-muted-foreground tabular-nums">{counts.closed}</span>
                </Toggle>
                <Toggle value="all">
                  <span>All</span>
                  <span className="ms-1 text-4xs text-muted-foreground tabular-nums">{counts.all}</span>
                </Toggle>
              </ToggleGroup>

              <Button
                size="xs"
                variant={onlyConflicting ? 'secondary' : 'outline'}
                onClick={() => setOnlyConflicting((v) => !v)}
                aria-pressed={onlyConflicting}
                className={onlyConflicting ? 'border-rose-500/45 text-rose-300' : ''}
              >
                <AlertTriangle className="size-3" />
                <span>Conflicts</span>
                <span className="ms-0.5 text-4xs tabular-nums">{counts.conflicting}</span>
              </Button>

              <Button
                size="xs"
                variant={onlyNeedsAttention ? 'secondary' : 'outline'}
                onClick={() => setOnlyNeedsAttention((v) => !v)}
                aria-pressed={onlyNeedsAttention}
              >
                <ShieldAlert className="size-3" />
                <span>Needs attention</span>
                <span className="ms-0.5 text-4xs tabular-nums">{counts.needsAttention}</span>
              </Button>

              <div className="relative min-w-[200px] flex-1 sm:max-w-xs ms-auto">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="text"
                  role="searchbox"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter by #PR, title, branch, task…"
                  aria-label="Filter pull requests"
                  className="h-7 w-full rounded-md border border-input bg-background/60 pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring/50"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Clear search"
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
            </div>

            {/* Dispatch notification banner */}
            {dispatchNotice && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-200">
                <span className="flex items-center gap-2">
                  <CheckCircle2 className="size-4 shrink-0 text-emerald-400" />
                  <span>{dispatchNotice.text}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setDispatchNotice(null)}
                  className="p-0.5 rounded hover:bg-white/10 text-emerald-200/80 hover:text-white"
                  aria-label="Dismiss notice"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            )}

            {/* Global GitHub CLI / Auth / Fetch Error Banner */}
            {data && (!data.ghAvailable || !data.ghAuthenticated) && (
              <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-200">
                <AlertCircle className="size-4 shrink-0 mt-0.5 text-amber-400" />
                <div className="space-y-1">
                  <div className="font-semibold">
                    {!data.ghAvailable
                      ? "GitHub CLI ('gh') is not installed or not in PATH"
                      : 'GitHub CLI is not authenticated'}
                  </div>
                  <p className="text-3xs text-amber-200/85">
                    {!data.ghAvailable
                      ? "Install GitHub CLI ('gh') and sign in with 'gh auth login', then click Refresh."
                      : "Run 'gh auth login' in your terminal and click Refresh. No fake statuses are shown while disconnected."}
                  </p>
                </div>
              </div>
            )}

            {fetchError && (
              <div className="flex items-start gap-2.5 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3.5 text-xs text-rose-200">
                <AlertTriangle className="size-4 shrink-0 mt-0.5 text-rose-400" />
                <div className="min-w-0 flex-1 break-words">{fetchError}</div>
              </div>
            )}

            {/* Selected project specific warning (no remote / non-GitHub / error / backoff) */}
            {selectedProjectStatus && selectedProjectStatus.status !== 'ready' && (
              <div className="flex items-start gap-2.5 rounded-xl border border-border bg-card/40 p-3.5 text-xs text-muted-foreground">
                <AlertCircle className="size-4 shrink-0 mt-0.5 text-amber-400" />
                <div className="space-y-0.5">
                  <div className="font-medium text-foreground">
                    {selectedProjectStatus.projectName}: {sourceStatusLabel(selectedProjectStatus)}
                  </div>
                  {selectedProjectStatus.error && (
                    <p className="text-3xs text-muted-foreground">{selectedProjectStatus.error}</p>
                  )}
                  {selectedProjectStatus.backoffUntil && (
                    <p className="text-4xs text-muted-foreground">
                      Automatic retry paused until {new Date(selectedProjectStatus.backoffUntil).toLocaleTimeString()} (click Refresh to retry now).
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* Compact per-project status & duplicate repo notice in All Projects view */}
            {selectedProjectId === PULL_REQUESTS_ALL_PROJECTS &&
              (nonReadyProjects.length > 0 || sharedRepoGroups.length > 0) && (
                <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-card/30 px-3 py-2 text-3xs text-muted-foreground">
                  {sharedRepoGroups.map((g) => (
                    <span
                      key={g.repoSlug}
                      className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/50 px-2 py-0.5"
                      title={`Multiple configured folders point to ${g.repoSlug}; PRs are deduplicated.`}
                    >
                      <FolderGit2 className="size-3 opacity-75" />
                      <span>
                        {g.names.join(' + ')} share <code className="font-mono">{g.repoSlug}</code> (deduplicated)
                      </span>
                    </span>
                  ))}
                  {nonReadyProjects.map((s) => (
                    <span
                      key={s.projectId}
                      className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-200/90"
                      title={s.error || sourceStatusLabel(s)}
                    >
                      <span>
                        {s.projectName}: {sourceStatusLabel(s)}
                      </span>
                    </span>
                  ))}
                </div>
              )}

            {/* Main Content: Loading / Empty / Grouped PR List */}
            {loading && !data ? (
              <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-border bg-card/25 py-16 text-xs text-muted-foreground">
                <Loader2 className="size-6 animate-spin opacity-75" />
                <span>Loading GitHub Pull Requests…</span>
              </div>
            ) : projects.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-border bg-card/25 py-16 text-center">
                <FolderGit2 className="size-7 text-muted-foreground/70" />
                <div className="text-sm font-medium text-foreground">No projects configured</div>
                <p className="max-w-md text-xs text-muted-foreground">
                  Add a Git repository project from the sidebar to inspect its GitHub Pull Requests here.
                </p>
              </div>
            ) : visiblePrs.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-border bg-card/25 py-14 text-center">
                <GitPullRequest className="size-7 text-muted-foreground/70" />
                <div className="text-sm font-medium text-foreground">
                  {onlyConflicting
                    ? 'No verified conflicting pull requests'
                    : onlyNeedsAttention
                      ? 'No pull requests need attention'
                      : searchQuery
                        ? 'No pull requests match your search'
                        : stateFilter === 'open'
                          ? 'No open pull requests'
                          : `No ${stateFilter === 'all' ? '' : stateFilter + ' '}pull requests`}
                </div>
                <p className="max-w-md text-xs text-muted-foreground">
                  {selectedProjectStatus && selectedProjectStatus.status !== 'ready'
                    ? selectedProjectStatus.error || sourceStatusLabel(selectedProjectStatus)
                    : 'Switch filters or click Refresh to check GitHub for updates.'}
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                {groupedPrs.map((group) => (
                  <section
                    key={group.projectId}
                    className="space-y-2 rounded-xl border border-border/80 bg-card/30 p-3.5"
                  >
                    {selectedProjectId === PULL_REQUESTS_ALL_PROJECTS && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
                        <div className="flex items-center gap-2">
                          <FolderGit2 className="size-3.5 text-muted-foreground" />
                          <button
                            type="button"
                            onClick={() => selectProject(group.projectId)}
                            className="text-xs font-semibold text-foreground hover:underline"
                          >
                            {group.projectName}
                          </button>
                          <span className="font-mono text-4xs text-muted-foreground">{group.repoSlug}</span>
                          <span className="rounded-full bg-muted px-1.5 py-0.5 text-4xs text-muted-foreground tabular-nums">
                            {group.items.length}
                          </span>
                        </div>
                      </div>
                    )}
                    <div className="space-y-2">{group.items.map(renderPrCard)}</div>
                  </section>
                ))}
              </div>
            )}
          </div>
        </WorkspacePageContainer>
      </ScrollArea>

      {resolveTarget && (
        <ResolveConflictsModal
          pr={resolveTarget}
          onClose={() => setResolveTarget(null)}
          onDispatched={(res) => {
            const target = resolveTarget;
            setResolveTarget(null);
            setInFlightUiIds((prev) => new Set([...prev, target.id]));
            setDispatchNotice({
              kind: 'success',
              text: `Dispatched conflict resolution for PR #${target.number} to original worker${target.workerMatch.workerTitle ? ` (${target.workerMatch.workerTitle})` : ''}.`,
            });
            void loadPullRequests(true).finally(() => {
              setInFlightUiIds((prev) => {
                const next = new Set(prev);
                next.delete(target.id);
                return next;
              });
            });
            if (res.workerSessionId) {
              // Keep user on Pull Requests page with clear live status and Open Thread button available.
            }
          }}
        />
      )}

      {mergeTarget && (
        <MergePrConfirmModal
          pr={mergeTarget}
          onClose={() => setMergeTarget(null)}
          onMerged={(res) => {
            const target = mergeTarget;
            const chatNote = describeMergedTaskChat(res.taskChat);
            setMergeTarget(null);
            setDispatchNotice({
              kind: 'success',
              text: `Merged PR #${target.number} into ${res.baseBranch || target.baseRefName}${res.mergeMethod ? ` (${formatMergeMethodLabel(res.mergeMethod)})` : ''}.${chatNote ? ` ${chatNote}` : ''}`,
            });
            void loadPullRequests(true);
          }}
        />
      )}
    </div>
  );
};
