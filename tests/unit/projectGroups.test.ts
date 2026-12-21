// Project groups saved from the sidebar: cleaned, limited, and a project sits in one group only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeProjectGroups } from '../../shared/projectGroups';

test('keeps valid groups and trims names', () => {
  const out = sanitizeProjectGroups([{ id: 'g1', name: '  Game dev  ', collapsed: true, projectIds: ['a', 'b'] }]);
  assert.deepEqual(out, [{ id: 'g1', name: 'Game dev', collapsed: true, projectIds: ['a', 'b'] }]);
});

test('a project belongs to one group only (first wins)', () => {
  const out = sanitizeProjectGroups([
    { id: 'g1', name: 'A', projectIds: ['p1', 'p2'] },
    { id: 'g2', name: 'B', projectIds: ['p2', 'p3'] },
  ]);
  assert.deepEqual(out.map((g) => g.projectIds), [['p1', 'p2'], ['p3']]);
});

test('junk is dropped and limits apply', () => {
  const out = sanitizeProjectGroups([
    null,
    'x',
    { name: 'no id' },
    { id: 'g1', name: '', projectIds: [1, '', 'ok', { x: 1 }] },
    { id: 'g1', name: 'duplicate id' },
    { id: 'g2', name: 'x'.repeat(200), projectIds: 'not-an-array' },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].name, 'Group');
  assert.deepEqual(out[0].projectIds, ['ok']);
  assert.equal(out[1].name.length, 60);
  assert.deepEqual(out[1].projectIds, []);
  assert.equal(sanitizeProjectGroups(Array.from({ length: 80 }, (_, i) => ({ id: `g${i}`, name: 'n' }))).length, 50);
  assert.deepEqual(sanitizeProjectGroups(undefined), []);
});
