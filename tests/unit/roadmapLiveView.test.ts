// What the dashboard shows after a read of ROADMAP.json: never an empty or an older document.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { planHoldText } from '../../src/components/roadmap/PlanUpdateNotice';
import { documentAfterRead, RoadmapReadOrder } from '../../src/components/roadmap/roadmapDashboard.logic';

const file = (...ids: string[]) =>
  JSON.stringify({ version: 1, milestones: [{ title: 'M1', tasks: ids.map((id) => ({ id, title: id })) }] });
const read = (contents: string | null) => ({ exists: contents !== null, contents });
const ids = (r: ReturnType<typeof documentAfterRead>) => r?.doc.milestones.flatMap((m) => m.tasks.map((t) => t.id));

describe('a read', () => {
  test('shows a changed file and keeps the document of an unchanged one', () => {
    assert.deepEqual(ids(documentAfterRead(null, read(file('A')), 'p')), ['A']);
    assert.deepEqual(ids(documentAfterRead({ raw: file('A') }, read(file('A', 'B')), 'p')), ['A', 'B']);
    assert.equal(documentAfterRead({ raw: file('A') }, read(file('A')), 'p'), null);
  });

  test('that is half-written, empty, missing or failed keeps the last good document', () => {
    const shown = { raw: file('A') };
    for (const bad of [read(file('A', 'B').slice(0, 40)), read(''), read(null), read('{"version":2}'), null]) {
      assert.equal(documentAfterRead(shown, bad, 'p'), null);
    }
  });

  test('of a project without a roadmap shows the empty one, which only a known missing file may replace', () => {
    const missing = documentAfterRead(null, read(null), 'p')!;
    assert.deepEqual([ids(missing), missing.raw], [[], null]);
    assert.equal(documentAfterRead(null, null, 'p')!.raw, undefined);
    assert.equal(documentAfterRead({ raw: undefined }, read(null), 'p')!.raw, null);
    assert.equal(documentAfterRead({ raw: null }, read(null), 'p'), null);
    assert.deepEqual(ids(documentAfterRead({ raw: null }, read(file('A')), 'p')), ['A']);
  });
});

test('a slow earlier read never replaces a newer one, or what the dashboard wrote since', () => {
  const order = new RoadmapReadOrder();
  const slow = order.begin('p');
  const fast = order.begin('p');
  assert.equal(order.accept('p', fast), true);
  assert.equal(order.accept('p', slow), false);
  assert.equal(order.accept('q', order.begin('q')), true); // projects don't wait for each other
  const before = order.begin('p');
  order.supersede('p');
  assert.equal(order.accept('p', before), false);
  assert.equal(order.accept('p', order.begin('p')), true);
});

test('the start buttons are off only while the task is held', () => {
  const ref = { projectId: 'p', taskId: 'T-1' };
  assert.equal(planHoldText(null), null);
  assert.equal(planHoldText({ ...ref, held: false, reason: 'no' }), null);
  assert.equal(planHoldText({ ...ref, held: true }), 'Updating the plan…');
  assert.equal(planHoldText({ ...ref, held: true, reason: 'no' }), 'Plan not updated');
});
