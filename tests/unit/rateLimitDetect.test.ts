// Usage-limit detection: real limit messages match; ordinary text that mentions limits doesn't
// (a false match would now schedule an automatic "continue").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectRateLimit } from '../../electron/cliRunner';

test('real limit messages are detected', () => {
  for (const t of [
    "You've hit your 5-hour limit · resets 3:30am (Europe/London)",
    "You've hit your weekly limit · resets Mon 9am",
    'Claude AI usage limit reached|1796000000',
    '5-hour limit reached ∙ resets 3pm',
    'API Error: 429 Too Many Requests',
    'Error: rate limit exceeded',
    'Quota exceeded for this model',
  ]) {
    assert.equal(detectRateLimit(t).limited, true, t);
  }
});

test('ordinary text is not mistaken for a limit', () => {
  for (const t of [
    'The counter resets when the page reloads.',
    'Fixed bug #429 in the parser.',
    'Process exited with code 1',
    'Line 429: unexpected token',
    'This resets everything to defaults.',
  ]) {
    assert.equal(detectRateLimit(t).limited, false, t);
  }
});
