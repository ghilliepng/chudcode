import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import {
  formatPrStateLabel,
  type GitActionMode,
  type GitActionPreviewResult,
  type GitCreatePrResult,
  type GitPushResult,
} from '../../shared/gitActions';

export interface GitActionConfirmTarget {
  mode: GitActionMode;
  cwd?: string;
  projectId?: string;
  taskId?: string;
  taskTitle?: string;
}

interface Props {
  target: GitActionConfirmTarget;
  onClose: () => void;
  onCompleted?: (
    result:
      | { kind: 'push' | 'update-pr'; res: GitPushResult }
      | { kind: 'create-pr'; res: GitCreatePrResult }
  ) => void;
}

export const GitActionConfirmModal: React.FC<Props> = ({ target, onClose, onCompleted }) => {
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState<GitActionPreviewResult | null>(null);
  const [baseBranch, setBaseBranch] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [draft, setDraft] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [successInfo, setSuccessInfo] = useState<{
    heading: string;
    detail: string;
    prUrl?: string;
  } | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setActionError(null);
    setSuccessInfo(null);
    void window.commandDeck
      .previewGitAction({
        cwd: target.cwd,
        projectId: target.projectId,
        taskId: target.taskId,
        mode: target.mode,
      })
      .then((res) => {
        if (!active) return;
        setPreview(res);
        setBaseBranch(res.baseBranch || res.defaultBranch || 'main');
        setTitle(res.suggestedTitle || target.taskTitle || '');
        setBody(res.suggestedBody || '');
      })
      .catch((err) => {
        if (!active) return;
        setActionError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [target.cwd, target.projectId, target.taskId, target.mode, target.taskTitle]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  const isPrMode = target.mode === 'create-pr';
  const isUpdatePrMode = target.mode === 'update-pr';
  const existingPr = preview?.existingPr ?? null;
  const canConfirm =
    !loading &&
    !submitting &&
    !successInfo &&
    Boolean(preview?.ok && preview.canProceed) &&
    (!isUpdatePrMode || Boolean(existingPr)) &&
    (!isPrMode || Boolean(existingPr) || (Boolean(title.trim()) && Boolean(baseBranch.trim())));

  const handleConfirm = async () => {
    if (!preview || !canConfirm) return;
    setSubmitting(true);
    setActionError(null);
    try {
      if (target.mode === 'push' || target.mode === 'update-pr') {
        const res = await window.commandDeck.gitPushBranch({
          cwd: preview.cwd,
          projectId: target.projectId,
          taskId: target.taskId,
          expectedHeadBranch: preview.headBranch,
          expectedHeadSha: preview.headSha,
          allowDefaultBranchPush: Boolean(preview.isDefaultBranchPush),
          ...(isUpdatePrMode && existingPr
            ? {
                requireOpenPr: true,
                expectedPrNumber: existingPr.number,
                expectedPrUrl: existingPr.url,
              }
            : {}),
          confirmed: true,
        });
        if (!res.ok) {
          setActionError(res.error || (isUpdatePrMode ? 'PR update failed.' : 'Push failed.'));
          return;
        }
        setSuccessInfo({
          heading: isUpdatePrMode
            ? `Updated PR #${existingPr?.number || res.pr?.number || ''}`
            : `Pushed ${preview.headBranch}`,
          detail: isUpdatePrMode && existingPr
            ? `Pushed ${preview.headShort} to ${preview.headBranch} → ${existingPr.baseRefName} (no force-push, not merged).`
            : `Updated ${res.upstream || `origin/${preview.headBranch}`} at ${preview.headShort}.`,
          prUrl: res.pr?.url || existingPr?.url,
        });
        onCompleted?.({ kind: target.mode, res });
      } else {
        const res = await window.commandDeck.gitCreatePullRequest({
          cwd: preview.cwd,
          projectId: target.projectId,
          taskId: target.taskId,
          expectedHeadBranch: preview.headBranch,
          expectedHeadSha: preview.headSha,
          baseBranch: existingPr?.baseRefName || baseBranch.trim(),
          title: existingPr?.title || title.trim(),
          body: body.trim(),
          draft,
          confirmed: true,
        });
        if (!res.ok) {
          setActionError(res.error || 'Pull request creation failed.');
          return;
        }
        const pr = res.pr;
        setSuccessInfo({
          heading: res.alreadyExisted
            ? `Updated existing PR #${pr?.number || ''}`
            : `${draft ? 'Created draft PR' : 'Created PR'} #${pr?.number || ''}`,
          detail: pr
            ? `${pr.headRefName} → ${pr.baseRefName} (${formatPrStateLabel(pr.displayState)})`
            : `${preview.headBranch} → ${baseBranch.trim()}`,
          prUrl: pr?.url,
        });
        onCompleted?.({ kind: 'create-pr', res });
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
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
        aria-label={isPrMode ? 'Confirm Pull Request' : isUpdatePrMode ? 'Confirm PR Update' : 'Confirm Git Push'}
        className="floating-theme-card w-full max-w-lg rounded-2xl border border-white/15 shadow-2xl overflow-hidden text-[13px] text-slate-200"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-white/[0.08]">
          <div className="flex items-center gap-2 min-w-0">
            {isPrMode || isUpdatePrMode ? (
              <GitPullRequest className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
            ) : (
              <Upload className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
            )}
            <h2 className="font-semibold text-[14.5px] text-white truncate">
              {isUpdatePrMode
                ? existingPr
                  ? `Update PR #${existingPr.number}`
                  : 'Update Pull Request'
                : isPrMode
                  ? existingPr
                    ? `Update PR #${existingPr.number}`
                    : 'Create Pull Request'
                  : preview?.isDefaultBranchPush
                    ? `Push Default Branch (${preview.headBranch})`
                    : 'Push Feature Branch'}
            </h2>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="p-1 rounded-md hover:bg-white/10 text-slate-400 hover:text-white transition-colors"
            aria-label="Close confirmation dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="px-5 py-4 space-y-3.5 max-h-[75vh] overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-slate-400">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Inspecting worktree, remote, and pull request status…</span>
            </div>
          ) : preview ? (
            <>
              {/* Resolved repo / worktree & branch target summary */}
              <div className="rounded-xl bg-black/30 border border-white/[0.09] p-3 space-y-2 text-[12px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400">Repository</span>
                  <span className="font-mono text-slate-100 truncate" title={preview.remoteUrl || preview.cwd}>
                    {preview.repoSlug || preview.remoteUrl || preview.remoteName}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
                    <FolderGit2 className="w-3.5 h-3.5" />
                    <span>{preview.isWorktree ? 'Worktree' : 'Folder'}</span>
                  </span>
                  <span className="font-mono text-[11px] text-slate-300 truncate" title={preview.cwd}>
                    {preview.cwd}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 pt-1 border-t border-white/[0.06]">
                  <span className="text-slate-400 shrink-0">
                    {isPrMode || isUpdatePrMode ? 'Head → Base' : 'Branch → Remote'}
                  </span>
                  <div className="flex items-center gap-1.5 font-mono text-[11.5px] min-w-0">
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.08] text-white truncate max-w-[175px]">
                      <GitBranch className="w-3 h-3 shrink-0" style={{ color: 'var(--accent)' }} />
                      <span className="truncate">{preview.headBranch || '(detached)'}</span>
                    </span>
                    <ArrowRight className="w-3 h-3 text-slate-500 shrink-0" />
                    {isPrMode && !existingPr ? (
                      <input
                        value={baseBranch}
                        onChange={(e) => setBaseBranch(e.target.value)}
                        disabled={submitting || Boolean(successInfo)}
                        aria-label="Base branch"
                        className="w-28 px-1.5 py-0.5 rounded bg-white/[0.07] border border-white/15 text-emerald-300 font-mono text-[11.5px] focus:outline-none focus:border-white/30"
                      />
                    ) : (
                      <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 truncate max-w-[140px]">
                        {isPrMode || isUpdatePrMode
                          ? existingPr?.baseRefName || baseBranch
                          : `${preview.remoteName}/${preview.headBranch}`}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 pt-1 border-t border-white/[0.06]">
                  <span className="font-mono">
                    HEAD <span className="text-slate-200">{preview.headShort || '—'}</span>
                    {isUpdatePrMode && existingPr?.headRefOid
                      ? ` (PR remote: ${existingPr.headRefOid.slice(0, 7)})`
                      : !isPrMode && preview.aheadOfUpstream > 0
                        ? ` · ${preview.aheadOfUpstream} commit${preview.aheadOfUpstream === 1 ? '' : 's'} ahead of ${preview.upstream || preview.remoteName}`
                        : preview.commitsAheadOfBase > 0
                          ? ` · ${preview.commitsAheadOfBase} commit${preview.commitsAheadOfBase === 1 ? '' : 's'} ahead of ${preview.baseBranch}`
                          : ''}
                  </span>
                  <span className="inline-flex items-center gap-1 text-emerald-400/90">
                    <ShieldCheck className="w-3 h-3" />
                    <span>
                      {isUpdatePrMode
                        ? 'No force-push · No merge · Hooks preserved'
                        : 'No force-push · Hooks preserved'}
                    </span>
                  </span>
                </div>
              </div>

              {/* Solo Default-Branch Push Notice */}
              {!isPrMode && preview.isDefaultBranchPush && preview.canProceed && !successInfo && (
                <div className="rounded-xl bg-amber-500/15 border border-amber-400/35 p-3 flex items-start gap-2 text-[12px] text-amber-100">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <div className="font-semibold text-amber-200">
                      Direct push to default branch <span className="font-mono">{preview.headBranch}</span> on{' '}
                      <span className="font-mono">{preview.remoteName}</span> (Solo project)
                    </div>
                    <p className="text-[11.5px] text-amber-100/85">
                      Confirm you want to push committed changes directly to{' '}
                      <span className="font-mono">{preview.repoSlug || preview.remoteUrl || preview.remoteName}</span>.
                      Existing Git hooks and remote branch protections remain active, and force-push is disabled.
                    </p>
                  </div>
                </div>
              )}

              {/* Block Reason */}
              {preview.blockReason && (
                <div className="rounded-xl bg-rose-500/15 border border-rose-400/35 p-3 flex items-start gap-2 text-[12px] text-rose-200">
                  <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span className="break-words">{preview.blockReason}</span>
                </div>
              )}

              {/* Existing PR notice (prevents duplicate PRs) */}
              {existingPr && (
                <div
                  className={`rounded-xl border p-3 space-y-1.5 text-[12px] ${
                    existingPr.displayState === 'changes_requested'
                      ? 'bg-amber-500/14 border-amber-400/35'
                      : existingPr.displayState === 'approved'
                        ? 'bg-emerald-500/14 border-emerald-400/35'
                        : existingPr.displayState === 'closed'
                          ? 'bg-rose-500/14 border-rose-400/35'
                          : existingPr.displayState === 'merged'
                            ? 'bg-purple-500/14 border-purple-400/35'
                            : existingPr.displayState === 'draft'
                              ? 'bg-brand-500/10 border-brand-400/30 border-dashed'
                              : 'bg-brand-500/14 border-brand-400/35'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`font-medium ${
                        existingPr.displayState === 'changes_requested'
                          ? 'text-amber-200'
                          : existingPr.displayState === 'approved'
                            ? 'text-emerald-200'
                            : existingPr.displayState === 'closed'
                              ? 'text-rose-200'
                              : existingPr.displayState === 'merged'
                                ? 'text-purple-200'
                                : 'text-brand-200'
                      }`}
                    >
                      Existing PR #{existingPr.number} ({formatPrStateLabel(existingPr.displayState)})
                    </span>
                    <button
                      type="button"
                      onClick={() => void window.commandDeck.openExternalUrl(existingPr.url)}
                      className={`inline-flex items-center gap-1 text-[11px] hover:text-white hover:underline shrink-0 ${
                        existingPr.displayState === 'changes_requested'
                          ? 'text-amber-300'
                          : existingPr.displayState === 'approved'
                            ? 'text-emerald-300'
                            : existingPr.displayState === 'closed'
                              ? 'text-rose-300'
                              : existingPr.displayState === 'merged'
                                ? 'text-purple-300'
                                : 'text-brand-300'
                      }`}
                    >
                      <span>Open on GitHub</span>
                      <ExternalLink className="w-3 h-3" />
                    </button>
                  </div>
                  <div className="text-slate-300 truncate">{existingPr.title}</div>
                </div>
              )}

              {/* Warnings */}
              {preview.warnings.length > 0 && !successInfo && (
                <div className="space-y-1.5">
                  {preview.warnings.map((w, idx) => (
                    <div
                      key={idx}
                      className="rounded-lg bg-amber-500/12 border border-amber-400/30 px-3 py-2 flex items-start gap-2 text-[11.5px] text-amber-200"
                    >
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* PR Title / Body inputs */}
              {isPrMode && !existingPr && !successInfo && (
                <div className="space-y-2.5">
                  <label className="block space-y-1">
                    <span className="text-[11.5px] font-medium text-slate-300">Pull request title</span>
                    <input
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      disabled={submitting || !preview.canProceed}
                      placeholder="Concise PR title..."
                      className="w-full rounded-lg bg-white/[0.06] border border-white/[0.12] px-3 py-1.5 text-[12.5px] text-white placeholder:text-slate-500 focus:outline-none focus:border-white/30"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11.5px] font-medium text-slate-300">Description</span>
                    <textarea
                      rows={5}
                      value={body}
                      onChange={(e) => setBody(e.target.value)}
                      disabled={submitting || !preview.canProceed}
                      placeholder="Summary of changes and verification..."
                      className="w-full resize-y rounded-lg bg-white/[0.06] border border-white/[0.12] px-3 py-2 text-[12px] text-slate-100 placeholder:text-slate-500 leading-relaxed focus:outline-none focus:border-white/30"
                    />
                  </label>
                  <label className="inline-flex items-center gap-2 text-[12px] text-slate-300 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={draft}
                      onChange={(e) => setDraft(e.target.checked)}
                      disabled={submitting || !preview.canProceed}
                      className="rounded border-white/20 bg-white/10"
                    />
                    <span>Open as Draft PR</span>
                  </label>
                </div>
              )}
            </>
          ) : null}

          {actionError && (
            <div className="rounded-xl bg-rose-500/15 border border-rose-400/35 p-3 text-[12px] text-rose-200 whitespace-pre-wrap break-words">
              {actionError}
            </div>
          )}

          {successInfo && (
            <div className="rounded-xl bg-emerald-500/15 border border-emerald-400/35 p-3.5 space-y-2 text-[12px]">
              <div className="flex items-center gap-2 text-emerald-200 font-semibold">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>{successInfo.heading}</span>
              </div>
              <div className="text-slate-200">{successInfo.detail}</div>
              {successInfo.prUrl && (
                <button
                  type="button"
                  onClick={() => void window.commandDeck.openExternalUrl(successInfo.prUrl!)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/10 hover:bg-white/15 text-emerald-200 text-[11.5px] font-medium transition-colors"
                >
                  <span>View Pull Request on GitHub</span>
                  <ExternalLink className="w-3 h-3" />
                </button>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-white/[0.08] bg-black/20">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.13] border border-white/[0.1] text-[12px] text-slate-200 transition-colors"
          >
            {successInfo ? 'Done' : 'Cancel'}
          </button>
          {!successInfo && (
            <button
              type="button"
              disabled={!canConfirm}
              onClick={() => void handleConfirm()}
              style={canConfirm ? { backgroundColor: 'var(--accent)' } : undefined}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[12px] font-semibold text-primary-foreground transition-opacity disabled:opacity-40 disabled:cursor-not-allowed bg-white/15"
            >
              {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>
                {isUpdatePrMode
                  ? existingPr
                    ? `Confirm & Update PR #${existingPr.number}`
                    : 'Confirm & Update PR'
                  : isPrMode
                    ? existingPr
                      ? `Confirm & Update PR #${existingPr.number}`
                      : preview?.needsPush
                        ? draft
                          ? 'Confirm & Push + Draft PR'
                          : 'Confirm & Push + Create PR'
                        : draft
                          ? 'Confirm & Create Draft PR'
                          : 'Confirm & Create PR'
                    : `Confirm & Push ${preview?.headBranch || 'Branch'} to ${preview?.remoteName || 'origin'}`}
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
