// @timeout 300
// Session-tools token hardening against the real `codex app-server` (ONE model turn on the cheapest
// Luna, low effort, Fast off; never Astra).
//  1. A GPT session calls list_sessions through the bridge: Codex forwards the per-process token
//     from the app-server's environment by name (`env_vars`), so the call works with no token in config.
//  2. The token string appears in no file Codex wrote during this run under ~/.codex (rollout files
//     in ~/.codex/sessions, state databases, logs). ~/.codex/auth.json is never opened.
//  3. After the session is stopped, the token is dead (401).
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { CliRunner, killProcessTree, resolveProviderBinary } from '../../electron/cliRunner';
import { CodexService } from '../../electron/codexService';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import type { SessionToolBridge } from '../../electron/sessionToolBridge';
import { LocalStore } from '../../electron/store';
import type { StreamEventPayload } from '../../shared/types';
import { checker, guardCodexTestTurn, pickCodexTestModel } from '../helpers/live';
import { tempDir } from '../helpers/tmp';

function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (cond()) return resolve(true);
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(tick, 250);
    };
    tick();
  });
}

/** Files under `dir` changed since `since` (auth.json skipped, never opened). */
function changedFiles(dir: string, since: number, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) changedFiles(p, since, out);
    else if (e.isFile() && e.name.toLowerCase() !== 'auth.json') {
      try {
        if (fs.statSync(p).mtimeMs >= since) out.push(p);
      } catch {
        // gone
      }
    }
  }
  return out;
}

test('live: session-tools token stays in the process env, never on disk', async (t) => {
  const check = checker(t);
  const started = Date.now() - 2000;
  const root = tempDir('codex-token');
  const store = new LocalStore(path.join(root, 'data'));
  const events: StreamEventPayload[] = [];
  const runner = new CliRunner(store, (ev) => events.push(ev));
  const service = new CodexService({
    resolveBinary: (force) => resolveProviderBinary('codex', undefined, force),
    killTree: (child) => killProcessTree(child),
  });
  runner.setCodexService(service);
  const mgmt = new SessionMgmtService(store, runner, (ev) => events.push(ev), {
    getCodexModels: () => service.getModels().map((m) => m.id),
    getCodexModelInfo: (id) => service.getModelInfo(id),
  });
  runner.setSdkMcpHost(mgmt);
  // Record the tokens the runner hands out (one per app-server spawn).
  const bridge = (runner as unknown as { sessionToolBridge: SessionToolBridge }).sessionToolBridge;
  const issued: string[] = [];
  const issue = bridge.issue.bind(bridge);
  bridge.issue = (sid: string) => {
    const tok = issue(sid);
    issued.push(tok);
    return tok;
  };
  t.after(() => {
    runner.stopAll();
    service.dispose();
  });

  const status = await service.getStatus(true);
  await check(status.state === 'ok', `Codex is installed and signed in (${status.message || 'ok'})`);
  const projDir = path.join(root, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  const project = store.addProject(projDir);
  // Always the cheapest Luna, low effort, Fast off (never Astra or Codex's default).
  const model = pickCodexTestModel(status.models);
  t.diagnostic(`live GPT model: ${model}`);
  const session = store.createSession({ projectId: project.id, provider: 'codex', model, effort: 'low', permissionMode: 'manual' });
  store.updateSessionConfig(session.id, { codexEffort: 'low', codexServiceTier: '' });
  const send = (req: Parameters<CliRunner['sendMessage']>[0]) => {
    guardCodexTestTurn(store.getSession(req.sessionId));
    return runner.sendMessage(req);
  };
  const other = store.createSession({ projectId: project.id, provider: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', permissionMode: 'acceptEdits', title: 'Other' });

  // 1. One turn through the bridge
  const res = await send({
    sessionId: session.id,
    prompt: 'Call the list_sessions tool of the ccd_session_mgmt MCP server once, then reply with just the number of sessions it listed.',
  });
  const done = await waitFor(() => events.some((e) => e.type === 'run-finished' && e.sessionId === session.id), 240_000);
  await check(res.ok && done, 'list_sessions turn finished');
  const reply = store.getSession(session.id)!.messages.at(-1)!;
  const row = reply.tools?.find((x) => /list_sessions/.test(x.name));
  t.diagnostic(`reply: ${JSON.stringify(reply.content.slice(0, 200))}; tool ${row?.name} ${row?.status}; tokens issued: ${issued.length}`);
  await check(!!row && row.status === 'done' && (row.outputPreview || '').includes(other.id), 'list_sessions worked with the token forwarded by name');
  await check(issued.length === 1, `one token for one app-server process (${issued.length})`);

  // 2. No token in anything Codex wrote during this run
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const files = changedFiles(codexHome, started);
  const hits = files.filter((f) => {
    try {
      return issued.some((tok) => fs.readFileSync(f).includes(tok));
    } catch {
      return false;
    }
  });
  const rollouts = files.filter((f) => f.includes(`${path.sep}sessions${path.sep}`));
  t.diagnostic(`scanned ${files.length} files Codex changed under ${codexHome} (rollouts: ${rollouts.map((f) => path.basename(f)).join(', ') || 'none'})`);
  await check(rollouts.length > 0, 'this run wrote a rollout file (so the scan covered it)');
  await check(hits.length === 0, `token in no file on disk (${hits.join(', ') || 'none'})`);

  // 3. Stopped session: the token is dead
  runner.stopSession(session.id);
  const port = Number(new URL(bridge.url).port);
  const code = await new Promise<number>((resolve) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${issued[0]}` } },
      (r) => {
        r.resume();
        resolve(r.statusCode || 0);
      }
    );
    req.on('error', () => resolve(0));
    req.end(JSON.stringify({ server: 'ccd_session_mgmt', message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }));
  });
  await check(code === 401, `token refused after the session was stopped (${code})`);
});
