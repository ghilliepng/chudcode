import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readReviewTask, reviewStatusFor } from '../../src/components/roadmap/reviewStatus';

const task = { id: 'SPD-055', linkedThreadId: 'worker', verifier: 'claude-opus', phase: 'running' as const,
  report: { commit: 'head', criteria: [], remainingIssues: [] }, queueReason: 'Waiting for CPU' };
const status = (t: Parameters<typeof reviewStatusFor>[0], active = false) => reviewStatusFor(t, 'worker', true, active);
test('nothing before report, for wrong thread, or when worker is active or review disabled', () => {
  assert.equal(status(undefined), null);
  assert.equal(status({ ...task, report: undefined }), null);
  assert.equal(status({ ...task, linkedThreadId: 'old' }), null);
  assert.equal(status({ ...task, verifier: 'none' }), null);
  assert.equal(status(task, true), null);
});
test('review queue, reviewer running and passed use real roadmap evidence', () => {
  assert.deepEqual(status(task), { kind: 'waiting', detail: 'Waiting for CPU' });
  const reviewing = { ...task, phase: 'verifying' as const, reviewThreadId: 'review' };
  assert.deepEqual(status(reviewing), { kind: 'reviewing', reviewThreadId: 'review' });
  assert.equal(status({ ...reviewing, phase: 'ready to merge', reviewedCommit: 'wrong' }), null);
  assert.deepEqual(status({ ...reviewing, phase: 'ready to merge', reviewedCommit: 'head' }),
    { kind: 'passed', reviewThreadId: 'review', detail: 'Ready to create pull request' });
});
test('review issues and remote PR state remain distinct', () => {
  const reviewed = { ...task, queueReason: undefined, reviewThreadId: 'review' };
  assert.deepEqual(status({ ...reviewed, phase: 'changes requested', note: 'Fix issue' }),
    { kind: 'changes', reviewThreadId: 'review', detail: 'Fix issue' });
  assert.equal(status({ ...reviewed, phase: 'blocked' })?.kind, 'blocked');
  assert.equal(status({ ...reviewed, phase: 'awaiting remote review', reviewedCommit: 'head' })?.kind, 'passed');
  assert.equal(status({ ...reviewed, phase: 'changes requested', reviewedCommit: 'head' })?.kind, 'passed');
});
test('extract worker task from real roadmap shape; tolerate malformed files', () => {
  assert.deepEqual(readReviewTask(JSON.stringify({milestones:[{tasks:[task]}]}), task.id), task);
  assert.equal(readReviewTask('bad json', task.id), undefined);
  assert.equal(readReviewTask('{"milestones":[]}', task.id), undefined);
});

test('active reviewer overrides a stale missing-report blocker; no false owner attention', () => {
  const blocked = { ...task, phase: 'blocked' as const, reviewThreadId: 'review', note: 'Error: ENOENT opening t3-review.json' };
  assert.deepEqual(reviewStatusFor(blocked, 'worker', true, false, ['review']), { kind: 'reviewing', reviewThreadId: 'review' });
  assert.equal(reviewStatusFor(blocked, 'worker', true, false, ['old-review'])?.kind, 'blocked');
  assert.match(status(blocked)?.detail || '', /stopped without a review report/);
});

test('passed review explicitly shows confirmed PR delivery, not just the internal review', () => {
  const reviewed = { ...task, reviewThreadId: 'review', reviewedCommit: 'head', phase: 'awaiting remote review' as const };
  const pr = { url: 'https://github.com/example/repo/pull/3', commit: 'head', baseBranch: 'master', number: 3, state: 'open' as const };
  assert.equal(status({ ...reviewed, pullRequest: pr })?.detail, 'Pull request sent (#3)');
  assert.equal(status({ ...reviewed, pullRequest: { ...pr, state: 'merged' }, phase: 'done' })?.detail, 'Pull request merged (#3)');
  assert.equal(status({ ...reviewed, pullRequest: { ...pr, state: 'closed' } })?.detail, 'Pull request closed (#3)');
  assert.equal(status(reviewed)?.detail, undefined);
});

test('review repairs show a fixing state and pending fixes show the queue reason', () => {
  assert.deepEqual(status({...task, report: undefined, note: 'Fixing independent review findings'}, true), {kind:'fixing'});
  assert.equal(status({...task, phase:'changes requested', reviewThreadId:'review', queueReason:'Waiting for CPU'})?.detail, 'Waiting for CPU');
});
