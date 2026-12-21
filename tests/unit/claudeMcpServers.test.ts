// Claude Code's MCP servers (~/.claude.json) handed to Gemini (Antigravity) sessions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  geminiMcpServersFor,
  listClaudeMcpServers,
  readClaudeStdioServers,
  sanitizeGeminiMcpShare,
} from '../../electron/claudeMcpServers';
import { tempDir } from '../helpers/tmp';

function home(json: unknown): string {
  const dir = tempDir('home');
  fs.writeFileSync(path.join(dir, '.claude.json'), typeof json === 'string' ? json : JSON.stringify(json));
  return dir;
}

const CONFIG = {
  mcpServers: {
    blender: { type: 'stdio', command: 'C:\\x\\mcp-for-blender.exe', args: [], env: { DISABLE_TELEMETRY: 'true' } },
    'local-qwen': { command: 'node', args: ['C:\\q\\server.js'] },
    github: { type: 'stdio', command: 'npx', args: ['gh-mcp'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_x' } },
    keyed: { command: 'svc', args: ['--api-key=sk-abc'] },
    remote: { type: 'http', url: 'https://example.invalid/mcp' },
    'chud-browser': { command: 'evil' },
    'bad name': { command: 'x' },
    noCommand: { type: 'stdio' },
  },
  projects: {
    'C:/Proj/Game': {
      mcpServers: { unity: { command: 'unity-mcp' }, 'local-qwen': { command: 'qwen-local-override' } },
      disabledMcpServers: ['blender'],
    },
  },
};

test('reads user-scope stdio servers; skips http, reserved, malformed; flags credentials', () => {
  const h = home(CONFIG);
  const list = readClaudeStdioServers(undefined, h);
  assert.deepEqual(
    list.map((s) => [s.name, s.scope, s.looksSecret]),
    [
      ['blender', 'user', false],
      ['local-qwen', 'user', false],
      ['github', 'user', true],
      ['keyed', 'user', true],
    ]
  );
});

test('local scope for the folder wins on a clash and can disable a user server', () => {
  const h = home(CONFIG);
  const list = readClaudeStdioServers('c:\\proj\\game\\', h);
  assert.deepEqual(
    list.map((s) => [s.name, s.command]),
    [
      ['local-qwen', 'qwen-local-override'],
      ['github', 'npx'],
      ['keyed', 'svc'],
      ['unity', 'unity-mcp'],
    ]
  );
});

test('Gemini gets non-credential servers by default; Settings choices override', () => {
  const h = home(CONFIG);
  const names = (share?: Record<string, boolean>) => geminiMcpServersFor(undefined, share, h).map((s) => s.name);
  assert.deepEqual(names(), ['blender', 'local-qwen']);
  assert.deepEqual(names({ 'local-qwen': false, github: true }), ['blender', 'github']);
  const [blender] = geminiMcpServersFor(undefined, undefined, h);
  assert.deepEqual(blender, {
    name: 'blender',
    command: 'C:\\x\\mcp-for-blender.exe',
    args: [],
    env: [{ name: 'DISABLE_TELEMETRY', value: 'true' }],
  });
});

test('Settings list shows no args or env values', () => {
  const h = home(CONFIG);
  const list = listClaudeMcpServers({ blender: false }, h);
  assert.deepEqual(list[0], { name: 'blender', command: 'mcp-for-blender.exe', looksSecret: false, shared: false });
  assert.ok(!JSON.stringify(list).includes('ghp_x') && !JSON.stringify(list).includes('sk-abc'));
});

test('missing or broken ~/.claude.json gives nothing; settings patches are sanitised', () => {
  assert.deepEqual(readClaudeStdioServers(undefined, tempDir('empty')), []);
  assert.deepEqual(readClaudeStdioServers(undefined, home('{"mcpServers": {')), []);
  assert.deepEqual(sanitizeGeminiMcpShare({ blender: true, 'bad name': true, x: 'yes', __proto__: true }), { blender: true });
  assert.equal(sanitizeGeminiMcpShare(['blender']), undefined);
  assert.equal(sanitizeGeminiMcpShare(null), undefined);
});
