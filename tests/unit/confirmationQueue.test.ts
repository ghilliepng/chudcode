// Desktop permission cards: a queue per session, oldest first, resolved by request id.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { addConfirmation, removeConfirmation, type ConfirmationQueues } from '../../shared/confirmationQueue';
import type { PendingConfirmationRequest } from '../../shared/types';

const req = (id: string, sessionId = 's1') => ({ id, sessionId }) as PendingConfirmationRequest;
const ids = (q: ConfirmationQueues, s = 's1') => (q[s] || []).map((c) => c.id);

describe('confirmation queue', () => {
  test('a second request waits behind the first instead of replacing it', () => {
    let q: ConfirmationQueues = {};
    q = addConfirmation(q, req('a'));
    q = addConfirmation(q, req('b'));
    assert.deepEqual(ids(q), ['a', 'b']);
    assert.equal(q.s1[0].id, 'a', 'the oldest is shown first');
    assert.equal(addConfirmation(q, req('b')), q, 'a repeated id is not queued twice');
  });

  test('only the matching request is removed; the next one comes up', () => {
    let q = addConfirmation(addConfirmation({}, req('a')), req('b'));
    q = removeConfirmation(q, 's1', 'a');
    assert.deepEqual(ids(q), ['b']);
    assert.equal(removeConfirmation(q, 's1', 'zzz'), q, 'unknown id: unchanged');
    assert.equal(removeConfirmation(q, 's2', 'b'), q, 'unknown session: unchanged');
    q = removeConfirmation(q, 's1', 'b');
    assert.equal('s1' in q, false, 'an empty queue is dropped');
  });

  test('other sessions are untouched, and no id clears the session', () => {
    let q = addConfirmation(addConfirmation(addConfirmation({}, req('a')), req('b')), req('c', 's2'));
    q = removeConfirmation(q, 's1');
    assert.deepEqual(ids(q), []);
    assert.deepEqual(ids(q, 's2'), ['c']);
  });
});
