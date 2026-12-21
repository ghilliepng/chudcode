// Live GPT tests run on the cheapest Luna at low effort with Fast off, never Astra (the user's rule).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardCodexTestTurn, pickCodexTestModel } from '../helpers/live';

test('live GPT test model: gpt-5.6-luna, else the lowest Luna; never Astra or the default', () => {
  const m = (...ids: string[]) => ids.map((id) => ({ id }));
  assert.equal(pickCodexTestModel(m('gpt-6.3-astra', 'gpt-6.1-luna', 'gpt-5.6-luna')), 'gpt-5.6-luna');
  assert.equal(pickCodexTestModel(m('gpt-6.3-astra', 'gpt-6.1-luna', 'gpt-5.9-luna')), 'gpt-5.9-luna');
  assert.throws(() => pickCodexTestModel(m('gpt-6.3-astra', 'gpt-6.3')), /No Luna model/);
  assert.throws(() => pickCodexTestModel(m('gpt-6.3-astra-luna')), /Astra/);
});

test('guard before a live GPT send: explicit non-Astra model, low effort, Fast off', () => {
  const ok = { provider: 'codex', model: 'gpt-5.6-luna', effort: 'low', codexEffort: 'low', codexServiceTier: '' };
  assert.doesNotThrow(() => guardCodexTestTurn(ok));
  assert.throws(() => guardCodexTestTurn({ ...ok, model: 'gpt-6.3-astra' }), /Astra/);
  assert.throws(() => guardCodexTestTurn({ ...ok, model: '' }), /Codex default/);
  assert.throws(() => guardCodexTestTurn({ ...ok, codexEffort: 'persistent' }), /low effort/);
  assert.throws(() => guardCodexTestTurn({ ...ok, codexEffort: 'medium' }), /low effort/);
  assert.throws(() => guardCodexTestTurn({ ...ok, codexServiceTier: 'priority' }), /Fast off/);
  assert.doesNotThrow(() => guardCodexTestTurn({ provider: 'claude', model: 'haiku' }), 'other providers are not affected');
});
