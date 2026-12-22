import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskActions } from '../../src/components/roadmap/TaskActions';
import {
  buildTaskKickoffPrompt,
  formatPriority,
  withTaskSettings,
  withStartDecision,
  withTriageDecision,
  scheduled,
  autoStartIssue,
  quickActionInstruction,
  createEmptyRoadmapDocument,
  type RoadmapTask,
} from '../../src/components/roadmap/roadmapDashboard.logic';
import { ReviewInbox, WorkflowPanel } from '../../src/components/roadmap/WorkflowPanel';

// The suite is a .ts file (tests/run.mjs only picks up *.test.ts), so elements are built with createElement.
const h = React.createElement;

/** Tiny stand-in for vi.fn(): records calls. */
function spy<A extends unknown[], R>(impl: (...args: A) => R) {
  const calls: A[] = [];
  const fn = (...args: A): R => {
    calls.push(args);
    return impl(...args);
  };
  return Object.assign(fn, { calls });
}

const task: RoadmapTask = {
  id: 'R-1',
  title: 'Visual review',
  status: 'in-progress',
  phase: 'ready to merge',
  model: 'astra',
  effort: 'high',
  verifier: 'gemini',
  resourceProfile: 'medium',
  summary: 'Scene',
  acceptance: ['Frame captured'],
  ownedPaths: ['scene'],
  estimatedQuotaPercent: 8,
  reviewedCommit: 'a'.repeat(40),
  report: {
    commit: 'a'.repeat(40),
    criteria: [{ criterion: 'Frame captured', evidence: 'test passed', passed: true }],
    artifacts: ['https://example.org/frame.png', 'javascript:bad'],
    remainingIssues: [],
  },
};

test('renders the approved revision and evidence without unsafe artifact links', () => {
  const change = spy(async () => {});
  const html = renderToStaticMarkup(
    h(WorkflowPanel, { task, activity: 'completed', hold: null, change, all: [task], quota: { astra: 45 } })
  );
  assert.ok(html.includes('test passed'));
  assert.ok(html.includes('href="https://example.org/frame.png"'));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(html.includes('aaaaaaaaa'));
});

test('puts resumed work and missing workers in the inbox while leaving settled deliveries out', () => {
  const doc = createEmptyRoadmapDocument('demo');
  const tasks = [
    task,
    { ...task, id: 'resumed', status: 'done' as const, phase: 'done' as const },
    { ...task, id: 'settled', status: 'done' as const, phase: 'done' as const },
  ];
  const html = renderToStaticMarkup(
    h(ReviewInbox, {
      doc: { ...doc, milestones: [{ ...doc.milestones[0]!, tasks }] },
      activity: (t: RoadmapTask) => (t.id === 'resumed' ? 'active' : 'missing'),
      onSelect: spy(() => {}),
    })
  );
  assert.ok(html.includes('resumed'));
  assert.ok(html.includes('R-1'));
  assert.ok(!html.includes('settled'));
});

test('edits scheduled settings without extending the start window', () => {
  const ready = { ...task, status: 'todo' as const, phase: 'backlog' as const };
  assert.equal(autoStartIssue(ready), null);
  const first = withStartDecision(ready, 'first', 100);
  const changed = withTaskSettings(first, { model: 'gemini', effort: 'xhigh' }, 101, 'second');
  assert.equal(changed.startApproval?.pullRequest, undefined);
  assert.equal(changed.verifier, 'astra');
  assert.equal(changed.startApproval?.token, 'second');
  assert.equal(changed.startApproval?.expiresAt, first.startApproval?.expiresAt);
  assert.equal(scheduled(changed, 102), true);
  assert.equal(scheduled(withStartDecision(changed, null, 103), 104), false);
  const render = (item: RoadmapTask) =>
    renderToStaticMarkup(
      h(TaskActions, {
        task: item,
        now: 102,
        live: false,
        pending: false,
        hold: null,
        ask: spy(() => {}),
        remove: spy(() => {}),
        update: spy(async () => true),
        decide: spy(() => {}),
        kickOff: spy(() => {}),
      })
    );
  assert.ok(render(ready).includes('Auto-start'));
  assert.ok(render(ready).includes('Kick off'));
  assert.ok(render(ready).includes('Edit prompt'));
  const edited = withTaskSettings(changed, { prompt: 'Custom instructions' }, 102, 'third');
  assert.equal(edited.startApproval?.expiresAt, first.startApproval?.expiresAt);
  assert.equal(edited.startApproval?.token, 'third');
  assert.ok(buildTaskKickoffPrompt(edited).includes('Custom instructions'));
  assert.equal(withTaskSettings(edited, { prompt: edited.summary }, 103, 'fourth').prompt, undefined);
  assert.ok(render(changed).includes('Cancel auto-start'));
  assert.ok(quickActionInstruction('expand', 'demo', 30).includes('30 NEW tasks per project'));
  assert.ok(quickActionInstruction('expand', 'demo', 30).includes('Never create startApproval'));

  // Triage decisions (Approve / Defer / Reject) & priority ++ / --
  const staged = withTriageDecision(ready, 'approved', 105);
  assert.equal(staged.phase, 'approved');
  assert.equal(staged.startApproval, undefined);
  assert.equal(scheduled(staged, 106), false);
  const bumped = withTaskSettings(changed, { priority: 2 }, 105, 'fifth');
  assert.equal(bumped.priority, 2);
  assert.equal(formatPriority(bumped.priority), '++');
  assert.equal(formatPriority(1), '+');
  assert.equal(formatPriority(-1), '-');
  assert.equal(formatPriority(-2), '--');
  assert.equal(bumped.startApproval?.token, 'fifth');
  assert.equal(withTriageDecision(ready, 'deferred', 105).phase, 'deferred');
  assert.equal(withTriageDecision(ready, 'rejected', 105).phase, 'rejected');
  const triageHtml = renderToStaticMarkup(
    h(TaskActions, {
      task: ready,
      now: 102,
      live: false,
      pending: false,
      hold: null,
      ask: spy(() => {}),
      remove: spy(() => {}),
      update: spy(async () => true),
      triage: spy(() => {}),
      decide: spy(() => {}),
      kickOff: spy(() => {}),
    })
  );
  for (const word of ['Approve', 'Defer', 'Reject', '++', '--']) assert.ok(triageHtml.includes(word), word);
});
