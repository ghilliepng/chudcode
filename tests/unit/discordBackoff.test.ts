// Discord RPC reconnect backoff schedule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DISCORD_RECONNECT_DELAYS_MS } from '../../electron/discordRpc';

test('reconnect delays escalate 10 s, 30 s, 2 min, 5 min', () => {
  assert.deepEqual(DISCORD_RECONNECT_DELAYS_MS, [10000, 30000, 120000, 300000]);
});
