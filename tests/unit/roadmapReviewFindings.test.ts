import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeReviewFindings } from '../../electron/roadmap/reviewFindings';
test('structured and plain reviewer findings are both readable', () => {
  const result = normalizeReviewFindings(['first', {severity:'blocking',file:'a.ts',line:7,summary:'second',detail:'why',fix:'correct it'}]);
  assert.equal(result.length,2);assert.equal(result[0],'first');assert.match(result[1]!,/summary: second/);assert.match(result[1]!,/fix: correct it/);
  assert.equal(normalizeReviewFindings([null, {}, 3]).length,0);
  assert.deepEqual(normalizeReviewFindings('failure'),['failure']);
});
