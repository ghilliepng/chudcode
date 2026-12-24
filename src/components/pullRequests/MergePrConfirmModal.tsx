import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  GitBranch,
  GitCommit,
  GitMerge,
  GitPullRequest,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import {
  formatMergeMethodLabel,
  resolveMergeModalStateOnPreview,
  type MergeModalSelectionState,
  type MergeMethodRecommendationSource,
  type MergePrResult,
  type PreviewMergePrResult,
  type PullRequestItem,
  type PullRequestMergeMethod,
} from '../../../shared/pullRequests';

interface Props {
  pr: PullRequestItem;
  onClose: () => void;
  onMerged: (result: MergePrResult) => void;
}

function recommendationSourceBadgeClass(source: MergeMethodRecommendationSource): string {
  switch (source) {
    case 'repo_policy':
      return 'border-sky-500/35 bg-sky-500/12 text-sky-300';
    case 'heuristic':
      return 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300';
    case 'viewer_default':
    case 'fallback':
      return 'border-white/15 bg-white/[0.06] text-slate-300';
  }
}

export interface MergePrConfirmModalContentProps {
  pr: PullRequestItem;
  loading: boolean;
  preview: PreviewMergePrResult | null;
  selection: MergeModalSelectionState;
  submitting: boolean;
  error: string | null;
  onSelectMethod: (method: PullRequestMergeMethod) => void;
  onToggleFreshHeadAck: (acknowledged: boolean) => void;
  onRecheck: () => void;
  onClose: () => void;
  onConfirmMerge: () => void;
}

export const MergePrConfirmModalContent: React.FC<MergePrConfirmModalContentProps> = ({
  pr,
  loading,
  preview,
  selection,
  submitting,
  error,
  onSelectMethod,
  onToggleFreshHeadAck,
  onRecheck,
  onClose,
  onConfirmMerge,
}) => {
  const mergeMethod = selection.selectedMethod;
  const needsFreshHeadAck = Boolean(
    preview?.ok &&
      preview.canMerge &&
      selection.refreshedHeadChange &&
      !selection.freshHeadAcknowledged
  );
  const canConfirm = Boolean(
    !loading &&
      !submitting &&
      preview?.ok &&
      preview.canMerge &&
      preview.headRefOid &&
      mergeMethod &&
      preview.allowedMergeMethods.includes(mergeMethod) &&
      !needsFreshHeadAck
  );

  const targetBranch = preview?.baseRefName || pr.baseRefName;
  const headBranch = preview?.headRefName || pr.headRefName;
  const headSha = preview?.headRefOid || pr.headRefOid || '';
  const recommendation = preview?.mergeRecommendation;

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
        aria-label={`Confirm merge for PR #${pr.number} into ${targetBranch}`}
        className="floating-theme-card w-full max-w-lg rounded-2xl border border-white/15 shadow-2xl overflow-hidden text-[13px] text-slate-200"
      >
        <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-white/[0.08]">
          <div className="flex items-center gap-2 min-w-0">
            <GitMerge className="w-4 h-4 shrink-0 text-emerald-400" />
            <h2 className="font-semibold text-[14.5px] text-white truncate">
              Merge PR #{pr.number} → {targetBranch}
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
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-slate-400">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Revalidating live PR status, checks, reviews, and repo settings…</span>
            </div>
          ) : (
            <>
              <div className="rounded-xl bg-black/30 border border-white/[0.09] p-3 space-y-2 text-[12px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400 shrink-0">Repository</span>
                  <span className="font-mono text-slate-100 truncate">{preview?.repoSlug || pr.repoSlug}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
                    <GitPullRequest className="w-3.5 h-3.5" />
                    <span>Pull Request</span>
                  </span>
                  <span className="font-medium text-slate-100 truncate" title={preview?.title || pr.title}>
                    #{pr.number} · {preview?.title || pr.title}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
                    <GitBranch className="w-3.5 h-3.5" />
                    <span>Branches</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-slate-100 truncate">
                    <span className="truncate max-w-[180px]" title={headBranch}>{headBranch}</span>
                    <ArrowRight className="w-3 h-3 text-slate-400 shrink-0" />
                    <span className="font-semibold text-emerald-300">{targetBranch}</span>
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-slate-400 shrink-0">
                    <GitCommit className="w-3.5 h-3.5" />
                    <span>Exact head SHA</span>
                  </span>
                  <span className="font-mono text-[11px] text-slate-200 truncate" title={headSha}>
                    {headSha ? `${headSha.slice(0, 12)} (${headSha.slice(0, 40)})` : 'Unknown'}
                  </span>
                </div>
                {preview?.ok && (
                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-white/[0.06]">
                    <span className="text-slate-400 shrink-0">Server verification</span>
                    <span className="text-[11.5px] text-slate-200 text-right">
                      {typeof preview.commitCount === 'number' && preview.commitCount > 0
                        ? `${preview.commitCount} ${preview.commitCount === 1 ? 'commit' : 'commits'} · `
                        : ''}
                      {preview.mergeableRaw || 'UNKNOWN'} · {preview.mergeStateStatus || 'UNKNOWN'}
                      {preview.reviewDecision === 'APPROVED' ? ' · Approved' : ''}
                      {preview.checks.state === 'passing'
                        ? ` · Checks ${preview.checks.passed}/${preview.checks.total}`
                        : preview.checks.state === 'none'
                          ? ' · No checks'
                          : ''}
                    </span>
                  </div>
                )}
              </div>

              {/* Allowed Merge Methods from GitHub Repo Settings with deterministic Recommendation */}
              {preview?.ok && preview.allowedMergeMethods.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11.5px] font-medium text-slate-300">
                      Merge method (repository settings)
                    </span>
                    {recommendation && (
                      <span
                        className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium ${recommendationSourceBadgeClass(recommendation.source)}`}
                      >
                        {recommendation.sourceLabel}
                      </span>
                    )}
                  </div>
                  <div className="grid gap-1.5" role="radiogroup" aria-label="Merge method">
                    {preview.allowedMergeMethods.map((method) => {
                      const selected = mergeMethod === method;
                      const isRecommended = recommendation?.method === method;
                      return (
                        <button
                          key={method}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={submitting || !preview.canMerge}
                          onClick={() => onSelectMethod(method)}
                          className={`flex flex-col gap-1 rounded-lg border px-3 py-2 text-left text-[12px] transition-colors ${
                            selected
                              ? 'border-emerald-500/50 bg-emerald-500/12 text-white'
                              : 'border-white/10 bg-black/20 text-slate-300 hover:bg-white/[0.05]'
                          } disabled:opacity-50`}
                        >
                          <div className="flex items-center justify-between gap-2 w-full">
                            <span className="inline-flex items-center gap-1.5 font-medium min-w-0">
                              <span>{formatMergeMethodLabel(method)}</span>
                              {isRecommended && (
                                <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/45 bg-emerald-500/15 px-1.5 py-0.5 text-[10.5px] font-semibold text-emerald-300 shrink-0">
                                  <Sparkles className="w-2.5 h-2.5 shrink-0" />
                                  <span>Recommended</span>
                                </span>
                              )}
                            </span>
                            <span className="font-mono text-[11px] text-slate-400 shrink-0">{method}</span>
                          </div>
                          {isRecommended && recommendation?.reason && (
                            <p className="text-[11.5px] leading-snug text-slate-300/90">
                              {recommendation.reason}
                            </p>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Conscious confirmation notice when PR head SHA changed on refresh */}
              {preview?.ok && preview.canMerge && selection.refreshedHeadChange && (
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 space-y-2 text-[11.5px] text-amber-100">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                    <div className="space-y-0.5 min-w-0">
                      <div className="font-medium text-[12px] text-amber-200">
                        PR head updated ({selection.refreshedHeadChange.fromSha.slice(0, 7)} →{' '}
                        {selection.refreshedHeadChange.toSha.slice(0, 7)})
                      </div>
                      <p className="text-amber-200/90 leading-snug">
                        Live status and the recommended merge method were recomputed for commit{' '}
                        <code className="font-mono text-amber-100">
                          {selection.refreshedHeadChange.toSha.slice(0, 7)}
                        </code>
                        . Confirm the updated head and merge method before merging.
                      </p>
                    </div>
                  </div>
                  <label className="flex items-center gap-2 cursor-pointer select-none pt-0.5 text-[12px] text-amber-100">
                    <input
                      type="checkbox"
                      checked={selection.freshHeadAcknowledged}
                      disabled={submitting}
                      onChange={(e) => onToggleFreshHeadAck(e.target.checked)}
                      className="rounded border-amber-400/50 bg-black/30 accent-emerald-500"
                    />
                    <span>
                      I have reviewed updated commit{' '}
                      <code className="font-mono">{selection.refreshedHeadChange.toSha.slice(0, 7)}</code> and
                      selected merge method
                    </span>
                  </label>
                </div>
              )}

              {/* Guardrails summary */}
              {preview?.canMerge && (
                <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] p-3 space-y-1 text-[11.5px] text-slate-300">
                  <div className="flex items-center gap-1.5 font-medium text-emerald-300 text-[12px]">
                    <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                    <span>Direct GitHub merge</span>
                  </div>
                  <p className="leading-relaxed">
                    Executes GitHub&apos;s direct REST merge locked to exact head commit{' '}
                    <code className="font-mono text-slate-100">{headSha.slice(0, 7)}</code>. No merge queue, no
                    auto-merge, no admin bypass, no force-push, and the source branch will not be deleted.
                  </p>
                </div>
              )}

              {/* Block / Revalidation failure notice */}
              {preview && !preview.canMerge && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-[12px] text-amber-200">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="font-medium">Not ready to merge</div>
                    <p className="break-words text-amber-200/90">
                      {preview.blockReason || 'Pull request failed live merge readiness checks.'}
                    </p>
                  </div>
                </div>
              )}

              {error && (!preview || preview.canMerge) && (
                <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2.5 text-[12px] text-rose-200">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-400" />
                  <span className="break-words">{error}</span>
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 px-5 py-3 border-t border-white/[0.08] bg-black/20">
          <button
            type="button"
            disabled={loading || submitting}
            onClick={onRecheck}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[12px] text-slate-300 hover:bg-white/[0.08] transition-colors disabled:opacity-50"
            title="Re-fetch fresh PR status and merge recommendation from GitHub"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Re-check</span>
          </button>

          <div className="flex items-center gap-2">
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
              disabled={!canConfirm}
              onClick={onConfirmMerge}
              style={canConfirm ? { backgroundColor: 'var(--accent)' } : undefined}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[12.5px] font-medium bg-emerald-600 text-primary-foreground hover:opacity-90 transition-opacity disabled:opacity-45"
            >
              {submitting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Merging…</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Confirm Merge → {targetBranch}</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export const MergePrConfirmModal: React.FC<Props> = ({ pr, onClose, onMerged }) => {
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState<PreviewMergePrResult | null>(null);
  const [selection, setSelection] = useState<MergeModalSelectionState>(() => ({
    selectedMethod:
      pr.mergeEligibility?.defaultMergeMethod ?? pr.mergeEligibility?.allowedMergeMethods[0] ?? null,
    manualSelection: false,
    lastHeadSha: null,
    refreshedHeadChange: null,
    freshHeadAcknowledged: false,
  }));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPreview = useCallback(
    async (acceptFreshHead = false) => {
      setLoading(true);
      setError(null);
      try {
        const res = await window.commandDeck.pullRequestsPreviewMerge({
          projectId: pr.taskLink?.projectId ?? pr.projectId,
          prNumber: pr.number,
          prUrl: pr.url,
          repoSlug: pr.repoSlug,
          ...(!acceptFreshHead && pr.headRefOid ? { expectedHeadSha: pr.headRefOid } : {}),
          ...(!acceptFreshHead && pr.headRefName ? { expectedHeadBranch: pr.headRefName } : {}),
          ...(!acceptFreshHead && pr.baseRefName ? { expectedBaseBranch: pr.baseRefName } : {}),
          ...(pr.taskLink?.taskId ? { taskId: pr.taskLink.taskId } : {}),
        });
        setPreview(res);
        setSelection((prev) => resolveMergeModalStateOnPreview(prev, res, pr.headRefOid));
        if (!res.ok && res.error) {
          setError(res.error);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [pr]
  );

  useEffect(() => {
    void loadPreview(false);
  }, [loadPreview]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  const handleSelectMethod = useCallback((method: PullRequestMergeMethod) => {
    setSelection((prev) => ({
      ...prev,
      selectedMethod: method,
      manualSelection: true,
    }));
  }, []);

  const handleToggleFreshHeadAck = useCallback((acknowledged: boolean) => {
    setSelection((prev) => ({
      ...prev,
      freshHeadAcknowledged: acknowledged,
    }));
  }, []);

  const handleConfirmMerge = async () => {
    const mergeMethod = selection.selectedMethod;
    const needsFreshHeadAck = Boolean(
      selection.refreshedHeadChange && !selection.freshHeadAcknowledged
    );
    if (
      loading ||
      submitting ||
      !preview?.ok ||
      !preview.canMerge ||
      !preview.headRefOid ||
      !mergeMethod ||
      !preview.allowedMergeMethods.includes(mergeMethod) ||
      needsFreshHeadAck
    ) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await window.commandDeck.pullRequestsMerge({
        projectId: pr.taskLink?.projectId ?? pr.projectId,
        prNumber: preview.prNumber,
        prUrl: preview.prUrl,
        repoSlug: preview.repoSlug,
        expectedHeadBranch: preview.headRefName,
        expectedHeadSha: preview.headRefOid,
        expectedBaseBranch: preview.baseRefName,
        mergeMethod,
        ...(preview.taskId ?? pr.taskLink?.taskId ? { taskId: preview.taskId ?? pr.taskLink?.taskId } : {}),
        confirmed: true,
      });
      if (!res.ok || !res.merged) {
        setError(res.error || 'Pull request merge failed on GitHub.');
        return;
      }
      onMerged(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <MergePrConfirmModalContent
      pr={pr}
      loading={loading}
      preview={preview}
      selection={selection}
      submitting={submitting}
      error={error}
      onSelectMethod={handleSelectMethod}
      onToggleFreshHeadAck={handleToggleFreshHeadAck}
      onRecheck={() => void loadPreview(true)}
      onClose={onClose}
      onConfirmMerge={() => void handleConfirmMerge()}
    />
  );
};
