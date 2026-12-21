// Phone composer config after a state snapshot (reconnect or Sync): an open session keeps its own settings.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { composerConfigAfterSnapshot } from '../../shared/composerConfig';

const defaults = { provider: 'claude' as const, model: 'claude-opus-5-5', effort: 'high' as const, permissionMode: 'auto' as const };
const planned = { id: 's1', provider: 'claude' as const, model: 'claude-sonnet-5-5', effort: 'medium' as const, permissionMode: 'plan' as const };

describe('composerConfigAfterSnapshot', () => {
  test('an open session keeps its own model, effort and permission mode', () => {
    assert.deepEqual(composerConfigAfterSnapshot(defaults, [planned], 's1'), {
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      effort: 'medium',
      permissionMode: 'plan',
    });
  });

  test('a new chat (no open session, or one the snapshot no longer has) takes the desktop defaults', () => {
    const want = { provider: 'claude', model: 'claude-opus-5-5', effort: 'high', permissionMode: 'auto' };
    assert.deepEqual(composerConfigAfterSnapshot(defaults, [planned], null), want);
    assert.deepEqual(composerConfigAfterSnapshot(defaults, [planned], 'gone'), want);
    assert.deepEqual(composerConfigAfterSnapshot(undefined, [], undefined), want);
  });

  test('a session without an effort shows high', () => {
    const { effort: _e, ...noEffort } = planned;
    assert.equal(composerConfigAfterSnapshot(defaults, [noEffort], 's1').effort, 'high');
  });
});
