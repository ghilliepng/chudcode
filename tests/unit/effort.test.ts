// The "max" effort level: which chats offer it, and that it never travels to a model without it.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeSupportsMax, composerEffortLevels, effortFor } from '../../shared/effort';
import { LocalStore } from '../../electron/store';
import { tempDir } from '../helpers/tmp';

describe('menu options', () => {
  test('Claude models that run at max offer it, below Extra High', () => {
    for (const model of [
      'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2',
      'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-5', 'claude-opus-5-6[1m]', 'opus', 'sonnet',
    ]) {
      assert.deepEqual(composerEffortLevels('claude', model), ['low', 'medium', 'high', 'xhigh', 'max'], model);
    }
  });

  test('older Claude models do not', () => {
    for (const model of [
      'claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-5-20251101', 'claude-sonnet-4-5',
      'claude-sonnet-4-20250514', 'claude-3-5-sonnet-20241022', 'qwen3:27b',
    ]) {
      assert.equal(claudeSupportsMax(model), false, model);
      assert.deepEqual(composerEffortLevels('claude', model), ['low', 'medium', 'high', 'xhigh'], model);
    }
  });

  test('Gemini and local chats never offer it', () => {
    for (const provider of ['antigravity', 'gemini', 'ollama'] as const) {
      assert.ok(!composerEffortLevels(provider, 'gemini-4-neon').includes('max'), provider);
      assert.equal(effortFor(provider, 'gemini-4-neon', 'max'), 'xhigh', provider);
    }
  });

  test('GPT keeps its own levels', () => {
    assert.equal(effortFor('codex', 'gpt-6.3-astra', 'max'), 'max');
  });
});

describe('a chat on max', () => {
  const open = () => {
    const dir = tempDir('effort');
    const store = new LocalStore(dir);
    const s = store.createSession({ projectId: 'p', provider: 'claude', model: 'claude-opus-5-6', effort: 'max' });
    return { dir, store, s };
  };

  test('keeps it, and the last used effort, across a restart', () => {
    const { dir, store, s } = open();
    store.updateSettings({ lastUsedEffort: 'max' });
    store.saveNow();
    const again = new LocalStore(dir);
    assert.equal(again.getSession(s.id)!.effort, 'max');
    assert.equal(again.getSnapshot().settings.lastUsedEffort, 'max');
  });

  test('switching to Gemini lands on xhigh', () => {
    const { store, s } = open();
    store.updateSessionConfig(s.id, { provider: 'antigravity', model: 'gemini-4-neon' });
    assert.equal(store.getSession(s.id)!.effort, 'xhigh');
  });

  test('switching to a Claude model without max lands on high; one with max keeps it', () => {
    const { store, s } = open();
    store.updateSessionConfig(s.id, { model: 'claude-sonnet-5-6' });
    assert.equal(store.getSession(s.id)!.effort, 'max');
    store.updateSessionConfig(s.id, { model: 'claude-haiku-4-5' });
    assert.equal(store.getSession(s.id)!.effort, 'high');
  });

  test('a new chat on a model that cannot take it is created lower', () => {
    const { store } = open();
    const g = store.createSession({ projectId: 'p', provider: 'antigravity', model: 'gemini-4-neon', effort: 'max' });
    assert.equal(g.effort, 'xhigh');
  });
});
