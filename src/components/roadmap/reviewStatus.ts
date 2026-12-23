import type { Job } from '../../../shared/roadmap';
import { NO_VERIFIER } from '../../../shared/roadmap';

export type ReviewStatus = { kind: 'waiting' | 'reviewing' | 'passed' | 'changes' | 'blocked' | 'fixing'; detail?: string; reviewThreadId?: string };

type ReviewTask = Pick<Job, 'id' | 'linkedThreadId' | 'verifier' | 'phase' | 'report' | 'reviewThreadId' | 'reviewedCommit' | 'pullRequest' | 'queueReason' | 'note'>;

/** Only the current worker's independent review, never a teammate's GitHub review. */
export function reviewStatusFor(task: ReviewTask | undefined, workerId: string, collaborative: boolean, workerRunning: boolean, activeReviewerIds: readonly string[] = []): ReviewStatus | null {
  if (!task || task.linkedThreadId !== workerId || !task.verifier || task.verifier === NO_VERIFIER) return null;
  const cr = task.pullRequest?.conflictRepair;
  if (cr?.status === 'in_progress') {
    return { kind: 'fixing', detail: `Resolving PR #${cr.prNumber} merge conflicts with ${cr.baseBranch}` };
  }
  if (cr?.status === 'reviewing') {
    return { kind: 'reviewing', reviewThreadId: task.reviewThreadId, detail: `Reviewing PR #${cr.prNumber} conflict resolution` };
  }
  if (cr?.status === 'ready_to_update' && task.reviewedCommit && task.report?.commit === task.reviewedCommit) {
    return {
      kind: 'passed',
      reviewThreadId: task.reviewThreadId,
      detail: `Conflict resolution passed — ready to Update PR (#${cr.prNumber})`,
    };
  }
  if (cr?.status === 'blocked' && task.phase !== 'changes requested') {
    return { kind: 'blocked', reviewThreadId: task.reviewThreadId, detail: cr.reason || task.note };
  }
  if (task.phase === 'running' && task.note === 'Fixing independent review findings') return { kind: 'fixing' };
  if (task.phase === 'blocked' && task.note?.startsWith('Review repair')) return { kind: 'blocked', detail: task.note };
  if (workerRunning || !task.report?.commit) return null;
  const reviewThreadId = task.reviewThreadId;
  const phase = task.phase;
  // The scheduler may have observed a temporary idle state before the review resumed.
  // A live reviewer takes precedence over a stale blocked status.
  if (reviewThreadId && activeReviewerIds.includes(reviewThreadId)) return { kind: 'reviewing', reviewThreadId };
  if (reviewThreadId && task.reviewedCommit === task.report.commit &&
      ['ready to merge', 'awaiting remote review', 'integrated', 'done', 'changes requested'].includes(phase || '')) {
    const pr = task.pullRequest;
    const prNumber = pr?.number ? ' (#' + pr.number + ')' : '';
    const detail = pr?.url
      ? (pr.state === 'merged' ? 'Pull request merged' : pr.state === 'closed' ? 'Pull request closed' :
          pr.state === 'changes_requested' ? 'Pull request sent — changes requested' :
          pr.state === 'approved' ? 'Pull request sent — approved' : 'Pull request sent') + prNumber
      : phase === 'ready to merge' && collaborative ? 'Ready to create pull request' : undefined;
    return { kind: 'passed', reviewThreadId, detail };
  }
  if (reviewThreadId && phase === 'changes requested') {
    return { kind: 'changes', reviewThreadId, detail: task.queueReason || task.note };
  }
  if (reviewThreadId && phase === 'blocked') {
    return { kind: 'blocked', reviewThreadId, detail: task.note?.includes('t3-review.json') && task.note.includes('ENOENT')
      ? 'The reviewer stopped without a review report. Open the review to check what happened.' : task.note };
  }
  if (reviewThreadId && phase === 'verifying') return { kind: 'reviewing', reviewThreadId };
  if (!reviewThreadId && ['running', 'verifying', 'blocked'].includes(phase || '')) {
    return { kind: 'waiting', detail: task.queueReason || (phase === 'blocked' ? task.note : undefined) };
  }
  return null;
}

export function readReviewTask(raw: string | null, taskId: string): ReviewTask | undefined {
  if (!raw) return;
  try {
    const doc = JSON.parse(raw);
    if (!Array.isArray(doc?.milestones)) return;
    for (const milestone of doc.milestones) {
      if (!Array.isArray(milestone?.tasks)) continue;
      const task = milestone.tasks.find((t: ReviewTask | null) => t?.id === taskId);
      if (task) return task;
    }
  } catch { /* malformed or transient document: no status */ }
}
