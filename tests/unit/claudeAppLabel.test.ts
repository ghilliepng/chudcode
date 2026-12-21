// The "chud-code" label (CLAUDE_CODE_ENTRYPOINT) set on Claude process environments.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { applyClaudeAppLabel, claudeAppLabelEnabled, CHUD_CODE_ENTRYPOINT } from '../../shared/claudeAppLabel';
import { DEFAULT_SETTINGS } from '../../shared/pricing';

describe('claude app label', () => {
  test('is on by default and for settings saved before it existed', () => {
    assert.equal(DEFAULT_SETTINGS.claudeAppLabel, true);
    assert.equal(claudeAppLabelEnabled({}), true);
    assert.equal(claudeAppLabelEnabled(undefined), true);
    assert.equal(claudeAppLabelEnabled({ claudeAppLabel: false }), false);
  });

  test('on: sets chud-code and turns off the Artifact tool, replacing an inherited label', () => {
    const env = applyClaudeAppLabel({ PATH: 'x', CLAUDE_CODE_ENTRYPOINT: 'cli' }, true);
    assert.equal(CHUD_CODE_ENTRYPOINT, 'chud-code');
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, 'chud-code');
    assert.equal(env.CLAUDE_CODE_DISABLE_ARTIFACT, '1');
    assert.equal(env.PATH, 'x');
  });

  test('off: removes any inherited label so the CLI uses its default', () => {
    const env = applyClaudeAppLabel({ CLAUDE_CODE_ENTRYPOINT: 'chud-code' }, false);
    assert.equal('CLAUDE_CODE_ENTRYPOINT' in env, false);
  });
});
