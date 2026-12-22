import { test } from 'node:test';
import assert from 'node:assert/strict';
import { staleCodexConfigOverrides, staleCodexServerNames } from '../../electron/codexStaleConfig';

const toml = String.raw`notify = [ "C:\Old\codex-computer-use.exe", "turn-ended" ]
model = "x"

[mcp_servers.node_repl]
command = 'C:\Old\node_repl.exe'

[mcp_servers.alive]
command = 'C:\New\ok.exe'

[mcp_servers.npx_one]
command = "npx"
`;

test('disables servers and notify hooks whose program is gone', () => {
  const exists = (p: string) => p.includes('New');
  assert.deepEqual(staleCodexConfigOverrides(toml, exists), ['-c', 'notify=[]', '-c', 'mcp_servers.node_repl.enabled=false']);
});

test('nothing to do when everything exists', () => {
  assert.deepEqual(staleCodexConfigOverrides(toml, () => true), []);
});

test('server names come from the overrides', () => {
  const exists = (p: string) => p.includes('New');
  assert.deepEqual(staleCodexServerNames(staleCodexConfigOverrides(toml, exists)), ['node_repl']);
});
