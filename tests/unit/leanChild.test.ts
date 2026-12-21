// Lean sub-sessions: bundled skills and claude.ai connectors are left out of start_session children only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { applyLeanChildEnv, leanChildApplies, leanSubSessionsEnabled } from '../../shared/leanChild';
import { DEFAULT_SETTINGS } from '../../shared/pricing';

describe('lean sub-sessions', () => {
  test('on by default, also for settings saved before it existed', () => {
    assert.equal(DEFAULT_SETTINGS.leanSubSessions, true);
    assert.equal(leanSubSessionsEnabled({}), true);
    assert.equal(leanSubSessionsEnabled(undefined), true);
    assert.equal(leanSubSessionsEnabled({ leanSubSessions: false }), false);
  });

  test('applies to children only, and not when turned off', () => {
    assert.equal(leanChildApplies({ startedBy: 'local_parent' }, {}), true);
    assert.equal(leanChildApplies({}, {}), false, 'a top-level session is unchanged');
    assert.equal(leanChildApplies({ startedBy: 'local_parent' }, { leanSubSessions: false }), false);
    assert.equal(leanChildApplies({ startedBy: 'local_parent', detached: true }, {}), false, 'a detached child is top-level again');
  });

  test('sets both switches and keeps the rest of the env', () => {
    const env = applyLeanChildEnv({ PATH: 'x' });
    assert.equal(env.CLAUDE_CODE_DISABLE_BUNDLED_SKILLS, '1');
    assert.equal(env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
    assert.equal(env.PATH, 'x');
  });
});
