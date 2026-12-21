// Local Qwen OpenAI-compatible backend helpers (Unsloth Studio etc.).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOpenAiBase, parseOpenAiModels, DEFAULT_OPENAI_BASE_URL } from '../../shared/localBackend';

describe('localBackend', () => {
  test('normalises base URLs', () => {
    assert.equal(normalizeOpenAiBase(''), DEFAULT_OPENAI_BASE_URL);
    assert.equal(normalizeOpenAiBase('http://127.0.0.1:8888/'), 'http://127.0.0.1:8888/v1');
    assert.equal(normalizeOpenAiBase('http://h:1/v1/'), 'http://h:1/v1');
  });
  test('lists loaded models first and tolerates junk', () => {
    const body = { data: [{ id: 'b', loaded: false }, { id: 'a', status: { value: 'loaded' } }, {}, { id: 'c' }] };
    assert.deepEqual(parseOpenAiModels(body), ['a', 'b', 'c']);
    assert.deepEqual(parseOpenAiModels(null), []);
    assert.deepEqual(parseOpenAiModels({ data: 'x' }), []);
  });
});
