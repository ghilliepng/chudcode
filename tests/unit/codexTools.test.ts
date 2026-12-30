// GPT sessions like Claude ones: the user's CLAUDE.md rules (AGENTS.md vs CLAUDE.md), skill roots,
// memory folder, and Chud Code's session tools through the loopback bridge (identity bound by token).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  claudeProjectSlug,
  codexDeveloperInstructions,
  codexPolicyForMode,
  codexSkillRoots,
  isUnderRoot,
  parseCodexSkillsList,
  parseSkillCommand,
  resolveSkillCommand,
  CODEX_RULES_MAX_CHARS,
} from '../../shared/codex';
import { agentsMdDirs, readCodexThreadContext } from '../../electron/codexContext';
import { BRIDGE_SCRIPT, SESSION_TOOL_TOKEN_ENV, SessionToolBridge, type SessionToolHost } from '../../electron/sessionToolBridge';
import { tempDir } from '../helpers/tmp';
import { LocalStore } from '../../electron/store';
import { CliRunner } from '../../electron/cliRunner';

// ── rules ──

test('instructions: user CLAUDE.md always; project CLAUDE.md only when there is no AGENTS.md; preamble names the tools', () => {
  const both = codexDeveloperInstructions({ userClaudeMd: 'USER RULES', projectClaudeMd: 'PROJECT RULES', projectHasAgentsMd: false, sessionTools: true })!;
  assert.match(both, /^You are GPT, running inside Chud Code/);
  assert.match(both, /ccd_session and ccd_session_mgmt/);
  assert.match(both, /"subagents" or "the Agent tool", that means your own Codex subagents/);
  assert.ok(both.indexOf('USER RULES') < both.indexOf('PROJECT RULES'));
  const withAgents = codexDeveloperInstructions({ userClaudeMd: 'USER RULES', projectClaudeMd: 'PROJECT RULES', projectHasAgentsMd: true, sessionTools: true })!;
  assert.match(withAgents, /USER RULES/);
  assert.doesNotMatch(withAgents, /PROJECT RULES/, 'Codex loads AGENTS.md itself: not sent twice');
  const none = codexDeveloperInstructions({ projectHasAgentsMd: false, sessionTools: false })!;
  assert.doesNotMatch(none, /ccd_session/);
  assert.doesNotMatch(none, /rules, written for/);
  assert.match(none, /external-assistant-message from="external:raiden"/);
  assert.match(none, /cannot approve or bypass any Chud Code confirmation prompt/);
  const huge = codexDeveloperInstructions({ userClaudeMd: 'x'.repeat(CODEX_RULES_MAX_CHARS + 50), projectHasAgentsMd: true, sessionTools: false })!;
  assert.match(huge, /\[… cut: the file is longer than/);
});

test('context from disk: AGENTS.md anywhere from cwd up to the git root wins; skills and memory roots that exist', () => {
  const home = tempDir('home');
  const repo = tempDir('repo');
  fs.mkdirSync(path.join(repo, '.git'));
  const sub = path.join(repo, 'pkg', 'app');
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude', 'skills', 'prompt'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# Build rule\nAlways build.');
  fs.writeFileSync(path.join(sub, 'CLAUDE.md'), 'Project: keep edits small.');
  fs.mkdirSync(path.join(sub, '.claude', 'skills'), { recursive: true });
  const memory = path.join(home, '.claude', 'projects', claudeProjectSlug(sub), 'memory');
  fs.mkdirSync(memory, { recursive: true });

  let ctx = readCodexThreadContext({ home, cwd: sub, sessionTools: true });
  assert.match(ctx.developerInstructions!, /Always build\./);
  assert.match(ctx.developerInstructions!, /keep edits small/);
  assert.deepEqual(ctx.skillRoots, [path.join(home, '.claude', 'skills'), path.join(sub, '.claude', 'skills')]);
  assert.deepEqual(ctx.writableRoots, [...ctx.skillRoots, memory]);
  assert.deepEqual(agentsMdDirs(sub), [sub, path.join(repo, 'pkg'), repo]);

  fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'agents');
  ctx = readCodexThreadContext({ home, cwd: sub, sessionTools: true });
  assert.match(ctx.developerInstructions!, /Always build\./);
  assert.doesNotMatch(ctx.developerInstructions!, /keep edits small/, 'AGENTS.md at the git root: project CLAUDE.md not sent');

  // Builds and in-game tests go through chud-heavy (Gaming Mode)
  assert.doesNotMatch(ctx.developerInstructions!, /chud-heavy/);
  const heavy = readCodexThreadContext({ home, cwd: sub, sessionTools: true, heavyNames: ['Soak.ps1'] }).developerInstructions!;
  assert.match(heavy, /chud-heavy run --kind build -- /);
  assert.match(heavy, /RunLanes\.ps1, Soak\.ps1/);

  // Edits apply to the next thread (read fresh each time)
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'Never build.');
  assert.match(readCodexThreadContext({ home, cwd: sub, sessionTools: false }).developerInstructions!, /Never build\./);
});

test('skill roots, project slug, path checks and writable roots', () => {
  const dirs = new Set(['H/.claude/skills', 'P/.claude/skills']);
  const join = (...p: string[]) => p.join('/');
  assert.deepEqual(codexSkillRoots('H', ['P', 'Q', 'P'], join, (p) => dirs.has(p)), ['H/.claude/skills', 'P/.claude/skills']);
  assert.deepEqual(codexSkillRoots('H', [], join, () => false), []);
  assert.equal(claudeProjectSlug('C:\\Users\\Dev\\projects\\chudcode'), 'C--Users-Dev-projects-chudcode');
  assert.equal(isUnderRoot('C:\\Users\\Dev\\.claude\\skills\\prompt\\SKILL.md', ['c:/users/dev/.claude/skills']), true);
  assert.equal(isUnderRoot('C:\\Users\\Dev\\.claude\\skills-old\\x.md', ['C:\\Users\\Dev\\.claude\\skills']), false);
  const p = codexPolicyForMode('acceptEdits', 'C:\\proj', ['C:\\h\\.claude\\skills', 'c:\\proj']);
  assert.deepEqual((p.sandboxPolicy as { writableRoots: string[] }).writableRoots, ['C:\\proj', 'C:\\h\\.claude\\skills']);
  assert.equal(codexPolicyForMode('manual', 'C:\\proj', ['C:\\x']).sandboxPolicy.type, 'readOnly', 'Ask mode stays read-only');
});

// ── session tools bridge ──

function fakeHost() {
  const calls: { sessionId: string; server: string; method: string }[] = [];
  const host: SessionToolHost = {
    serverNames: () => ['ccd_session', 'ccd_session_mgmt'],
    handleMcpMessage: async (sessionId, server, message) => {
      calls.push({ sessionId, server, method: String(message.method) });
      if (message.id === undefined) return null;
      if (message.method === 'tools/call') {
        return { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: `called by ${sessionId}` }] } };
      }
      return { jsonrpc: '2.0', id: message.id, result: { ok: true, server } };
    },
  };
  return { host, calls };
}

/** Runs the bridge script like Codex would and exchanges newline-delimited JSON-RPC with it. */
function runScript(env: Record<string, string>, lines: object[], expect: number): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', BRIDGE_SCRIPT], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Record<string, unknown>[] = [];
    let buf = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out; got ${JSON.stringify(out)}`));
    }, 10_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        out.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
      if (out.length >= expect) {
        clearTimeout(timer);
        child.stdin.end();
        resolve(out);
      }
    });
    for (const l of lines) child.stdin.write(JSON.stringify(l) + '\n');
  });
}

function post(port: number, headers: Record<string, string>, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', headers }, (res) => {
      res.resume();
      resolve(res.statusCode || 0);
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('bridge: the stdio script forwards MCP to the host; the caller is the token\'s session, never the request\'s', async () => {
  const { host, calls } = fakeHost();
  let allowed = new Set(['s1', 's2']);
  const bridge = new SessionToolBridge(host, (sid) => allowed.has(sid));
  await bridge.start();
  try {
    const servers = bridge.serversFor(process.execPath);
    assert.deepEqual(Object.keys(servers), ['ccd_session', 'ccd_session_mgmt']);
    const entry = servers.ccd_session_mgmt;
    assert.equal(entry.env.ELECTRON_RUN_AS_NODE, '1');
    // No secret in the server entry (it ends up in thread config on disk): the token comes by name.
    assert.equal(SESSION_TOOL_TOKEN_ENV in entry.env, false);
    assert.deepEqual(entry.env_vars, [SESSION_TOOL_TOKEN_ENV]);
    const t1 = bridge.issue('s1');
    assert.notEqual(bridge.issue('s1'), t1, 'a new token per process');
    assert.equal(bridge.tokenCount('s1'), 2);
    // What Codex gives the script: the entry's env plus the forwarded variable from its own env.
    const mgmt = { env: { ...entry.env, [SESSION_TOOL_TOKEN_ENV]: t1 } };

    const replies = await runScript(
      mgmt.env,
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        // a forged session id in the arguments changes nothing: identity comes from the token
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_sessions', arguments: { sessionId: 's2' } } },
      ],
      2
    );
    assert.deepEqual(replies.map((r) => r.id).sort(), [1, 2]);
    assert.equal((replies.find((r) => r.id === 2)!.result as { content: { text: string }[] }).content[0].text, 'called by s1');
    assert.ok(calls.every((c) => c.sessionId === 's1' && c.server === 'ccd_session_mgmt'));
    assert.ok(calls.some((c) => c.method === 'notifications/initialized'), 'notifications reach the host too');

    // a session that may no longer use the tools (switched off GPT) gets an error, not a call
    allowed = new Set();
    const n = calls.length;
    const denied = await runScript(mgmt.env, [{ jsonrpc: '2.0', id: 3, method: 'tools/list' }], 1);
    assert.match(String((denied[0].error as { message: string }).message), /cannot use Chud Code session tools/);
    assert.equal(calls.length, n);
    allowed = new Set(['s1']);

    // a wrong token or a revoked session: error reply from the script, nothing reaches the host
    const bad = await runScript({ ...mgmt.env, CHUD_SESSION_MCP_TOKEN: 'nope' }, [{ jsonrpc: '2.0', id: 4, method: 'tools/list' }], 1);
    assert.match(String((bad[0].error as { message: string }).message), /unavailable \(401\)/);
    bridge.revokeToken(t1);
    const revoked = await runScript(mgmt.env, [{ jsonrpc: '2.0', id: 5, method: 'tools/list' }], 1);
    assert.match(String((revoked[0].error as { message: string }).message), /401/);
    assert.equal(calls.length, n);
    assert.equal(bridge.tokenCount('s1'), 1, 'the other process keeps its token');
    bridge.revoke('s1');
    assert.equal(bridge.tokenCount('s1'), 0);

    // raw HTTP: browsers (Origin), other Host headers and unknown servers are refused
    const port = Number(new URL(bridge.url).port);
    const tok = bridge.issue('s2');
    const body = JSON.stringify({ server: 'ccd_session', message: { jsonrpc: '2.0', id: 9, method: 'tools/list' } });
    const base = { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` };
    assert.equal(await post(port, base, body), 200);
    assert.equal(await post(port, { ...base, Origin: 'https://evil.example' }, body), 403);
    assert.equal(await post(port, { ...base, Host: `evil.example:${port}` }, body), 403);
    assert.equal(await post(port, base, JSON.stringify({ server: 'chud-browser', message: { id: 1, method: 'x' } })), 400);
  } finally {
    bridge.stop();
  }
});

// ── addendum 4: role, synced skill buckets, memory, /name skills ──

test('preamble: main session or sub-session (with the parent id), skills and memory lines', () => {
  const main = codexDeveloperInstructions({ projectHasAgentsMd: false, sessionTools: true, role: { sessionId: 'local_me' } })!;
  assert.match(main, /Role: this is a MAIN SESSION \(session id local_me\)/);
  assert.match(main, /"main session only", that includes you/);
  assert.match(main, /nested under your thread in the sidebar/);
  const sub = codexDeveloperInstructions({ projectHasAgentsMd: false, sessionTools: true, role: { sessionId: 'local_kid', parentId: 'local_boss', parentTitle: 'Boss "main"\nchat' } })!;
  assert.match(sub, /Role: this is a SUB-SESSION \(session id local_kid\), started by session local_boss \("Boss main chat"\)/);
  assert.match(sub, /send_message with session_id local_boss/);
  assert.doesNotMatch(sub, /MAIN SESSION/);
  assert.doesNotMatch(sub, /nested under your thread in the sidebar/);

  const withSkills = codexDeveloperInstructions({
    userClaudeMd: 'RULES',
    projectHasAgentsMd: false,
    sessionTools: false,
    claudeSkills: true,
    memoryDir: 'C:/h/.claude/projects/C--p/memory',
    memoryIndex: '- [Build](build.md) — always build',
  })!;
  assert.match(withSkills, /\/name asks for the skill "name"/);
  assert.match(withSkills, /"anthropic-skills:skill-creator" means the skill "skill-creator" from ~\/.claude\/skills/);
  assert.match(withSkills, /memory is the folder C:\/h\/.claude\/projects\/C--p\/memory/);
  assert.ok(withSkills.indexOf('RULES') < withSkills.indexOf('# Memory index (MEMORY.md)'));
  assert.match(withSkills, /always build/);
  const noMemory = codexDeveloperInstructions({ projectHasAgentsMd: false, sessionTools: false })!;
  assert.doesNotMatch(noMemory, /Memory:|Skills:|Role:/);
});

test('skill roots: each synced bucket found on disk (any id), plugin caches never', () => {
  const dirs = new Set(['H/.claude/skills', 'H/.claude/skills/synced/bucket-2', 'H/.claude/skills/synced/bucket-1', 'P/.claude/skills']);
  const join = (...p: string[]) => p.join('/');
  const listDirs = (p: string) => (p === 'H/.claude/skills/synced' ? ['bucket-2', '.trash', 'bucket-1'] : []);
  assert.deepEqual(codexSkillRoots('H', ['P'], join, (p) => dirs.has(p), listDirs), [
    'H/.claude/skills',
    'H/.claude/skills/synced/bucket-1',
    'H/.claude/skills/synced/bucket-2',
    'P/.claude/skills',
  ]);
});

test('context: synced buckets, role, memory index; writable roots skip folders inside another root', () => {
  const home = tempDir('home4');
  const proj = tempDir('proj4');
  const bucket = path.join(home, '.claude', 'skills', 'synced', 'b-123');
  fs.mkdirSync(path.join(bucket, 'skill-creator'), { recursive: true });
  fs.mkdirSync(path.join(proj, '.claude', 'skills', 'reflect'), { recursive: true });
  const memory = path.join(home, '.claude', 'projects', claudeProjectSlug(path.resolve(proj)), 'memory');
  fs.mkdirSync(memory, { recursive: true });
  fs.writeFileSync(path.join(memory, 'MEMORY.md'), '- [Rule](rule.md) — the memo line');
  const ctx = readCodexThreadContext({ home, cwd: proj, sessionTools: true, role: { sessionId: 'local_k', parentId: 'local_p' } });
  assert.deepEqual(ctx.skillRoots, [path.join(home, '.claude', 'skills'), bucket, path.join(proj, '.claude', 'skills')]);
  assert.deepEqual(ctx.writableRoots, [path.join(home, '.claude', 'skills'), path.join(proj, '.claude', 'skills'), memory]);
  assert.match(ctx.developerInstructions!, /SUB-SESSION \(session id local_k\), started by session local_p/);
  assert.match(ctx.developerInstructions!, /the memo line/);
  assert.ok(ctx.developerInstructions!.includes(memory));
});

test('/name parsing and which skill it means', () => {
  assert.deepEqual(parseSkillCommand('/reflect'), { name: 'reflect', rest: '' });
  assert.deepEqual(parseSkillCommand('  /prompt  make it clearer\nplease '), { name: 'prompt', rest: 'make it clearer\nplease' });
  assert.deepEqual(parseSkillCommand('/anthropic-skills:skill-creator x'), { name: 'anthropic-skills:skill-creator', rest: 'x' });
  assert.equal(parseSkillCommand('hello /reflect'), null);
  assert.equal(parseSkillCommand('/ nope'), null);
  assert.equal(parseSkillCommand('/path/to/file'), null);
  const skills = parseCodexSkillsList({
    data: [
      {
        skills: [
          { name: 'skill-creator', description: 'Codex', path: 'sys', scope: 'system', enabled: true },
          { name: 'skill-creator', description: 'Claude', path: 'mine', scope: 'user', enabled: true },
          { name: 'Off', description: '', path: 'off', scope: 'user', enabled: false },
          { bad: true },
        ],
      },
      { skills: [{ name: 'reflect', description: 'r', path: 'refl', scope: 'user' }] },
    ],
  });
  assert.equal(skills.length, 4);
  assert.equal(resolveSkillCommand('Skill-Creator', skills)?.path, 'mine', 'user skill beats the Codex system one');
  assert.equal(resolveSkillCommand('anthropic-skills:skill-creator', skills)?.path, 'mine');
  assert.equal(resolveSkillCommand('reflect', skills)?.path, 'refl');
  assert.equal(resolveSkillCommand('off', skills), null, 'disabled skills are not used');
  assert.equal(resolveSkillCommand('compact', skills), null);
  assert.deepEqual(parseCodexSkillsList(null), []);
});

// ── token hardening: per-process tokens, revoked when the process ends or the session goes ──

test('runner: an old session-tools token gets 401 after its process ends, the session is closed/deleted, archived or moved off GPT', async () => {
  const store = new LocalStore(tempDir('tok-store'));
  const project = store.addProject(tempDir('tok-proj'));
  const runner = new CliRunner(store, () => {});
  const { host } = fakeHost();
  runner.setSdkMcpHost(host as unknown as Parameters<CliRunner['setSdkMcpHost']>[0]);
  const internals = runner as unknown as {
    sessionToolBridge: SessionToolBridge;
    sessionToolGrant(id: string): { env: Record<string, string>; release: () => void };
  };
  const bridge = internals.sessionToolBridge;
  await bridge.start();
  const port = Number(new URL(bridge.url).port);
  const call = (token: string) =>
    post(
      port,
      { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      JSON.stringify({ server: 'ccd_session_mgmt', message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })
    );
  const gpt = () => store.createSession({ projectId: project.id, provider: 'codex', model: 'gpt-x', effort: 'low', permissionMode: 'manual' });
  try {
    // respawn: process 1 ends (idle close), process 2 gets a new token; the old one is dead
    const a = gpt();
    const g1 = internals.sessionToolGrant(a.id);
    const t1 = g1.env[SESSION_TOOL_TOKEN_ENV];
    assert.ok(t1 && t1.length >= 64);
    assert.equal(await call(t1), 200);
    g1.release();
    const t2 = internals.sessionToolGrant(a.id).env[SESSION_TOOL_TOKEN_ENV];
    assert.notEqual(t2, t1);
    assert.equal(await call(t1), 401, 'old token after a respawn');
    assert.equal(await call(t2), 200);
    // closed and deleted (main.ts session:delete: stopSession, then deleteSession)
    runner.stopSession(a.id);
    store.deleteSession(a.id);
    assert.equal(await call(t2), 401, 'token after the session was deleted');

    // archived from the sidebar (session:update-triage)
    const b = gpt();
    const tb = internals.sessionToolGrant(b.id).env[SESSION_TOOL_TOKEN_ENV];
    assert.equal(await call(tb), 200);
    store.updateSessionTriage([{ sessionId: b.id, patch: { archived: true } }]);
    runner.releaseCodexIfOff(b.id);
    assert.equal(await call(tb), 401, 'token after archive');

    // moved to Claude (session:update-config)
    const c = gpt();
    const tc = internals.sessionToolGrant(c.id).env[SESSION_TOOL_TOKEN_ENV];
    store.updateSessionConfig(c.id, { provider: 'claude', model: 'claude-sonnet-5-5' });
    runner.releaseCodexIfOff(c.id);
    assert.equal(await call(tc), 401, 'token after a provider switch');

    // still on GPT and open: releaseCodexIfOff leaves its token alone
    const d = gpt();
    const td = internals.sessionToolGrant(d.id).env[SESSION_TOOL_TOKEN_ENV];
    runner.releaseCodexIfOff(d.id);
    assert.equal(await call(td), 200);

    // Gemini (Antigravity) session: allowed while open, revoked on archive or provider change
    const g = store.createSession({ projectId: project.id, provider: 'antigravity', model: 'gemini-helium', effort: 'high', permissionMode: 'manual' });
    const tg = internals.sessionToolGrant(g.id).env[SESSION_TOOL_TOKEN_ENV];
    assert.equal(await call(tg), 200, 'open Gemini session uses session tools');
    runner.releaseCodexIfOff(g.id);
    assert.equal(await call(tg), 200, 'still on Gemini and open: token stays valid');
    store.updateSessionConfig(g.id, { provider: 'codex', model: 'gpt-6.3-astra' });
    runner.releaseCodexIfOff(g.id, true);
    assert.equal(await call(tg), 401, 'old Gemini token revoked on provider switch to GPT');

    const g2 = store.createSession({ projectId: project.id, provider: 'antigravity', model: 'gemini-4-neon', effort: 'high', permissionMode: 'manual' });
    const tg2 = internals.sessionToolGrant(g2.id).env[SESSION_TOOL_TOKEN_ENV];
    assert.equal(await call(tg2), 200);
    store.updateSessionTriage([{ sessionId: g2.id, patch: { archived: true } }]);
    runner.releaseCodexIfOff(g2.id);
    assert.equal(await call(tg2), 401, 'Gemini token revoked after archive');
  } finally {
    runner.stopAll();
  }
});
