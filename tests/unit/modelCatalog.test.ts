import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseAgyModels, parseClaudeCatalog } from '../../shared/modelCatalog';

describe('parseAgyModels', () => {
  it('folds effort levels into one entry per model and skips non-Gemini rows', () => {
    const out = parseAgyModels(
      [
        'gemini-4-neon-high\tGemini Neon (High)',
        'gemini-4-neon-low\tGemini Neon (Low)',
        'gemini-helium-xhigh\tGemini Helium (XHigh)',
        'gemini-pro-orchestrator\tOrchestrator (Carbon)',
        'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
        'Fetching available models...',
      ].join('\n')
    );
    assert.deepEqual(out, [
      { id: 'gemini-4-neon', label: 'Gemini Neon' },
      { id: 'gemini-helium', label: 'Gemini Helium' },
    ]);
  });
});

describe('parseClaudeCatalog', () => {
  it('keeps only main-section claude models', () => {
    const out = parseClaudeCatalog({
      catalog: {
        config: {
          models: [
            { id: 'claude-opus-5-5', name: 'Opus 5.5', section: 'main' },
            { id: 'claude-opus-4-6', name: 'Opus 4.6', section: 'overflow' },
            { id: 'not-claude', name: 'x', section: 'main' },
          ],
        },
      },
    });
    assert.deepEqual(out, [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }]);
  });
  it('returns [] for junk', () => assert.deepEqual(parseClaudeCatalog(null), []));
});
