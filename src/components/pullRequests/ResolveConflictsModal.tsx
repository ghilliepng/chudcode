import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Loader2,
  ShieldCheck,
  UserCheck,
  X,
} from 'lucide-react';
import type { PullRequestItem, ResolvePrConflictsResult } from '../../../shared/pullRequests';

interface Props {
  pr: PullRequestItem;
  onClose: () => void;
  onDispatched: (result: ResolvePrConflictsResult) => void;
}

export const ResolveConflictsModal: React.FC<Props> = ({ pr, onClose, onDispatched }) => {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  const worker = pr.workerMatch;
  const canSubmit = !submitting && worker.canResolve && Boolean(worker.workerSessionId);

  const handleConfirm = async () => {
    if (!canSubmit || !worker.workerSessionId) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await window.commandDeck.pullRequestsResolveConflicts({
        projectId: pr.taskLink?.projectId ?? pr.projectId,
        prNumber: pr.number,
        prUrl: pr.url,
        headBranch: pr.headRefName,
        baseBranch: pr.baseRefName,
        ...(pr.headRefOid ? { expectedHeadOid: pr.headRefOid } : {}),
        expectedWorkerSessionId: worker.workerSessionId,
        ...(pr.taskLink?.taskId ? { taskId: pr.taskLink.taskId } : {}),
        confirmed: true,
      });
      if (!res.ok) {
        setError(res.error || 'Could not dispatch conflict resolution.');
        return;
      }
      onDispatched(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Resolve merge conflicts for PR #${pr.number}`}
        className="floating-theme-card w-full max-w-lg rounded-2xl border border-white/15 shadow-2xl overflow-hidden text-[13px] text-slate-200"
      >
        <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-white/[0.08]">
          <div className="flex items-center gap-2 min-w-0">
            <GitMerge className="w-4 h-4 shrink-0 text-amber-400" />
            <h2 className="font-semibold text-[14.5px] text-white truncate">
              Resolve Conflicts · PR #{pr.number}
            </h2>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="p-1 rounded-md hover:bg-white/10 text-slate-400 hover:text-white transition-colors"
            aria-label="Close dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-3.5 max-h-[75vh] overflow-y-auto">
          <div className="rounded-xl bg-black/30 border border-white/[0.09] p-3 space-y-2 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
                <GitPullRequest className="w-3.5 h-3.5" />
                <span>Pull Request</span>
              </span>
              <span className="font-medium text-slate-100 truncate" title={pr.title}>
                {pr.repoSlug}#{pr.number} · {pr.title}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
                <GitBranch className="w-3.5 h-3.5" />
                <span>Merge plan</span>
              </span>
              <span className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-slate-100 truncate">
                <span>origin/{pr.baseRefName}</span>
                <ArrowRight className="w-3 h-3 text-slate-400 shrink-0" />
                <span>{pr.headRefName}</span>
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
                <UserCheck className="w-3.5 h-3.5" />
                <span>Original worker</span>
              </span>
              <span className="text-slate-100 truncate" title={worker.workerTitle}>
                {worker.workerTitle || worker.workerSessionId}
                {worker.workerModel ? ` (${worker.workerModel})` : ''}
              </span>
            </div>
            {worker.workerCwd && (
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
                  <FolderGit2 className="w-3.5 h-3.5" />
                  <span>Worktree</span>
                </span>
                <span className="font-mono text-[11px] text-slate-300 truncate" title={worker.workerCwd}>
                  {worker.workerCwd}
                </span>
              </div>
            )}
            {pr.taskLink && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400 shrink-0">Roadmap task</span>
                <span className="font-mono text-[11.5px] text-slate-100 truncate">
                  {pr.taskLink.taskId} · {pr.taskLink.taskTitle}
                </span>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] p-3 space-y-1.5 text-[12px] text-slate-200">
            <div className="flex items-center gap-1.5 font-medium text-emerald-300">
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
              <span>What this will do (and will not do)</span>
            </div>
            <ul className="list-disc pl-4 space-y-1 text-[11.5px] text-slate-300 leading-relaxed">
              <li>
                Routes directly to the <strong className="text-slate-100">original worker</strong> on{' '}
                <code className="font-mono text-slate-100">{pr.headRefName}</code> (never a reviewer or new worker).
              </li>
              <li>
                Fetches <code className="font-mono text-slate-100">origin/{pr.baseRefName}</code> and performs a{' '}
                <strong className="text-slate-100">normal merge</strong> (no rebase, no force-push), preserving both intended behaviors.
              </li>
              <li>
                Runs tests/build, writes fresh implementation evidence, invalidates stale review approval on the old commit, and lets the host review loop independently verify the new commit.
              </li>
              <li>
                <strong className="text-slate-100">No automatic push, PR update, merge, or deploy.</strong> After fresh review passes, you can explicitly confirm <strong className="text-slate-100">Update PR</strong>.
              </li>
            </ul>
          </div>

          {error && (
            <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-400" />
              <span className="break-words">{error}</span>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-white/[0.08] bg-black/20">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg text-[12.5px] font-medium text-slate-300 hover:bg-white/[0.08] transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleConfirm()}
            style={{ backgroundColor: 'var(--accent)' }}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[12.5px] font-medium text-primary-foreground hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            {submitting ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Dispatching…</span>
              </>
            ) : (
              <>
                <GitMerge className="w-3.5 h-3.5" />
                <span>Confirm &amp; Resolve Conflicts</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
