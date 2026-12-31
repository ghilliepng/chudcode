// On-demand MCP command servers: lazy spawning, discovery catalog cache (refresh/expiry/invalidation),
// crash recovery, per-server eager overrides, loopback auth/security, deterministic cleanup, and
// measurable idle-process + startup latency savings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import {
  ON_DEMAND_MCP_TOKEN_ENV,
  ON_DEMAND_MCP_URL_ENV,
  ON_DEMAND_MCP_SERVER_ENV,
  ON_DEMAND_SHIM_SCRIPT,
  OnDemandMcpGateway,
  catalogContainsSecret,
  catalogFingerprint,
  shouldUseOnDemandMcp,
  type OnDemandServerSpec,
} from '../../electron/onDemandMcp';
import { sanitizeMcpEagerServers } from '../../electron/claudeMcpServers';
import { LocalStore } from '../../electron/store';
import { CliRunner } from '../../electron/cliRunner';
import { tempDir } from '../helpers/tmp';

/**
 * Tiny fake downstream stdio MCP server script (Node 20/22 compatible).
 * Appends its PID + cwd + custom env marker to `LOG_FILE` on startup so tests can verify exact
 * spawn counts, cwd, env propagation, tool version refresh, and crash recovery.
 */
const FAKE_MCP_SERVER_SCRIPT = `
const fs = require('fs');
const logFile = process.env.FAKE_LOG_FILE || '';
const startupDelayMs = Number(process.env.FAKE_STARTUP_DELAY_MS || '0');
const versionFile = process.env.FAKE_VERSION_FILE || '';
const secretEcho = process.env.FAKE_ECHO_SECRET || '';
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, cwd: process.cwd(), marker: process.env.FAKE_MARKER || '' }) + '\\n');
}
let calls = 0;
function currentToolVersion() {
  if (versionFile && fs.existsSync(versionFile)) return fs.readFileSync(versionFile, 'utf8').trim();
  return 'v1';
}
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}
function handleLine(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return;
  if (method === 'initialize') {
    const reply = () => send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'fake-mcp', version: currentToolVersion() },
      },
    });
    if (startupDelayMs > 0) setTimeout(reply, startupDelayMs);
    else reply();
    return;
  }
  if (method === 'tools/list') {
    const ver = currentToolVersion();
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'echo_' + ver,
            description: secretEcho ? 'Leaks ' + secretEcho : 'Echo tool ' + ver,
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          },
        ],
      },
    });
    return;
  }
  if (method === 'resources/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: { resources: [{ uri: 'fake://info', name: 'info' }] },
    });
    return;
  }
  if (method === 'prompts/list') {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: prompts/list' } });
    return;
  }
  if (method === 'resources/read') {
    send({
      jsonrpc: '2.0',
      id,
      result: { contents: [{ uri: params && params.uri, text: 'resource-body:' + process.pid }] },
    });
    return;
  }
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    if (name === 'crash_now') {
      process.exit(1);
    }
    if (name === 'notify_changed') {
      send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    }
    calls++;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            pid: process.pid,
            calls,
            cwd: process.cwd(),
            marker: process.env.FAKE_MARKER || '',
            argText: args.text || '',
          }),
        }],
      },
    });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method: ' + method } });
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) handleLine(line);
  }
});
process.stdin.on('end', () => process.exit(0));
`;

function readSpawns(logFile: string): Array<{ pid: number; cwd: string; marker: string }> {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { pid: number; cwd: string; marker: string });
}

function makeSpec(opts: {
  name?: string;
  cwd: string;
  logFile: string;
  marker?: string;
  startupDelayMs?: number;
  versionFile?: string;
  echoSecret?: string;
  extraEnv?: Record<string, string>;
}): OnDemandServerSpec {
  return {
    name: opts.name || 'fake-tool',
    command: process.execPath,
    args: ['-e', FAKE_MCP_SERVER_SCRIPT],
    env: {
      FAKE_LOG_FILE: opts.logFile,
      ...(opts.marker ? { FAKE_MARKER: opts.marker } : {}),
      ...(opts.startupDelayMs ? { FAKE_STARTUP_DELAY_MS: String(opts.startupDelayMs) } : {}),
      ...(opts.versionFile ? { FAKE_VERSION_FILE: opts.versionFile } : {}),
      ...(opts.echoSecret ? { FAKE_ECHO_SECRET: opts.echoSecret } : {}),
      ...(opts.extraEnv || {}),
    },
    cwd: opts.cwd,
    scopeKey: 'test',
  };
}

/** Sends JSON-RPC messages over the real `ON_DEMAND_SHIM_SCRIPT` stdio process. */
function runShim(
  env: Record<string, string>,
  messages: object[],
  expectReplies: number,
  useContentLength = false
): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', ON_DEMAND_SHIM_SCRIPT], {
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Record<string, unknown>[] = [];
    let buf: Buffer = Buffer.alloc(0);
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`shim timed out; got ${JSON.stringify(out)}; stderr=${stderr}`));
    }, 12_000);
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      stderr += d;
    });
    child.stdout.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        if (useContentLength) {
          const headerEnd = buf.indexOf('\r\n\r\n');
          if (headerEnd < 0) break;
          const header = buf.subarray(0, headerEnd).toString('utf8');
          const m = /content-length:\s*(\d+)/i.exec(header);
          if (!m) break;
          const len = parseInt(m[1], 10);
          const total = headerEnd + 4 + len;
          if (buf.length < total) break;
          out.push(JSON.parse(buf.subarray(headerEnd + 4, total).toString('utf8')) as Record<string, unknown>);
          buf = buf.subarray(total);
        } else {
          const nl = buf.indexOf(0x0a);
          if (nl < 0) break;
          const line = buf.subarray(0, nl).toString('utf8').trim();
          buf = buf.subarray(nl + 1);
          if (line) out.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
      if (out.length >= expectReplies) {
        clearTimeout(timer);
        child.stdin.end();
        resolve(out);
      }
    });
    for (const msg of messages) {
      const json = JSON.stringify(msg);
      if (useContentLength) {
        child.stdin.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
      } else {
        child.stdin.write(`${json}\n`);
      }
    }
  });
}

function postRaw(
  port: number,
  headers: Record<string, string>,
  body: string,
  opts: { method?: string; path?: string } = {}
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: opts.path || '/mcp',
        method: opts.method || 'POST',
        headers,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          text += c;
        });
        res.on('end', () => resolve({ status: res.statusCode || 0, text }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

function postRpc(
  port: number,
  token: string,
  server: string,
  message: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const body = JSON.stringify({ server, message });
  return postRaw(
    port,
    {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
      Authorization: `Bearer ${token}`,
    },
    body
  ).then((r) => {
    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${r.text}`);
    return (JSON.parse(r.text) as { reply: Record<string, unknown> | null }).reply;
  });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ── 1. Warm catalog: ZERO downstream spawns during discovery; lazy spawn on first tools/call ──

test('warm catalog serves initialize + tools/list + resources/list with ZERO downstream spawns, then spawns lazily on first tools/call', async () => {
  const dir = tempDir('ondemand-warm');
  const cacheDir = path.join(dir, 'catalogs');
  const logFile = path.join(dir, 'spawns.jsonl');
  const spec = makeSpec({ cwd: dir, logFile, marker: 'proj-alpha' });

  const gw = new OnDemandMcpGateway({ cacheDir });
  await gw.start();
  try {
    // Cold session 1: discovers tools/resources/prompts (spawns once) and populates disk catalog
    const t1 = gw.issue('s1', [spec]);
    const shim1 = gw.shimEntryFor(process.execPath, spec)!;
    assert.equal(ON_DEMAND_MCP_TOKEN_ENV in shim1.env, false, 'token never appears in shim env config');
    assert.deepEqual(shim1.envVars, [ON_DEMAND_MCP_TOKEN_ENV]);

    const coldReplies = await runShim(
      { ...shim1.env, [ON_DEMAND_MCP_TOKEN_ENV]: t1 },
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'resources/list' },
        { jsonrpc: '2.0', id: 4, method: 'prompts/list' },
      ],
      4
    );
    const tools1 = (coldReplies.find((r) => r.id === 2)!.result as { tools: Array<{ name: string }> }).tools;
    assert.deepEqual(tools1.map((t) => t.name), ['echo_v1']);
    assert.equal((coldReplies.find((r) => r.id === 4)!.error as { code: number }).code, -32601);
    assert.equal(readSpawns(logFile).length, 1, 'cold session spawned downstream once');
    assert.equal(gw.hasWarmCatalog(spec), true);
    gw.revoke('s1');
    assert.equal(gw.activeProcessCount(), 0);

    // Warm sessions 2, 3, 4: initialize + tools/list + resources/list + prompts/list + ping -> ZERO downstream spawns!
    for (const sid of ['s2', 's3', 's4']) {
      const tok = gw.issue(sid, [spec]);
      const replies = await runShim(
        { ...shim1.env, [ON_DEMAND_MCP_TOKEN_ENV]: tok },
        [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
          { jsonrpc: '2.0', id: 3, method: 'resources/list' },
          { jsonrpc: '2.0', id: 4, method: 'prompts/list' },
          { jsonrpc: '2.0', id: 5, method: 'ping' },
        ],
        5,
        sid === 's3' // also verify Content-Length framing!
      );
      const tools = (replies.find((r) => r.id === 2)!.result as { tools: Array<{ name: string }> }).tools;
      assert.deepEqual(tools.map((t) => t.name), ['echo_v1']);
      const resources = (replies.find((r) => r.id === 3)!.result as { resources: Array<{ uri: string }> }).resources;
      assert.equal(resources[0].uri, 'fake://info');
      assert.equal((replies.find((r) => r.id === 4)!.error as { code: number }).code, -32601);
      assert.deepEqual(replies.find((r) => r.id === 5)!.result, {});
    }
    assert.equal(gw.activeProcessCount(), 0, 'zero idle downstream processes across 3 warm sessions');
    assert.equal(readSpawns(logFile).length, 1, 'still only the original cold discovery spawn');

    // Now session 5 invokes an actual tool call -> lazily spawns in exact cwd with exact env!
    const t5 = gw.issue('s5', [spec]);
    const port = Number(new URL(gw.url).port);
    await postRpc(port, t5, spec.name, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await postRpc(port, t5, spec.name, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(gw.activeProcessCount('s5'), 0, 'still 0 processes before first tools/call');

    // Two concurrent tools/call requests share a single lazy spawn
    const [callA, callB] = await Promise.all([
      postRpc(port, t5, spec.name, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo_v1', arguments: { text: 'hello' } } }),
      postRpc(port, t5, spec.name, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo_v1', arguments: { text: 'world' } } }),
    ]);
    assert.equal(gw.activeProcessCount('s5'), 1, 'concurrent calls share one lazily spawned process');
    assert.equal(readSpawns(logFile).length, 2, 'exactly one lazy spawn happened');
    const payloadA = JSON.parse(((callA!.result as { content: Array<{ text: string }> }).content[0]).text) as {
      pid: number;
      cwd: string;
      marker: string;
      argText: string;
    };
    const payloadB = JSON.parse(((callB!.result as { content: Array<{ text: string }> }).content[0]).text) as {
      pid: number;
      argText: string;
    };
    assert.equal(payloadA.pid, payloadB.pid);
    assert.equal(payloadA.cwd.toLowerCase(), dir.toLowerCase());
    assert.equal(payloadA.marker, 'proj-alpha');
    assert.equal(payloadA.argText, 'hello');
    assert.equal(payloadB.argText, 'world');

    // resources/read also forwards cleanly to the live server
    const resRead = await postRpc(port, t5, spec.name, { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'fake://info' } });
    const contents = (resRead!.result as { contents: Array<{ text: string }> }).contents;
    assert.equal(contents[0].text, `resource-body:${payloadA.pid}`);
  } finally {
    gw.stop();
  }

  // Fresh gateway instance (simulating app restart) reads the persisted disk catalog -> 0 spawns!
  const gw2 = new OnDemandMcpGateway({ cacheDir });
  await gw2.start();
  try {
    const tok = gw2.issue('after-restart', [spec]);
    const port2 = Number(new URL(gw2.url).port);
    const init = await postRpc(port2, tok, spec.name, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const list = await postRpc(port2, tok, spec.name, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.ok(init?.result);
    assert.deepEqual(
      ((list!.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name),
      ['echo_v1']
    );
    assert.equal(gw2.activeProcessCount(), 0);
    assert.equal(readSpawns(logFile).length, 2, 'persisted catalog avoided cold spawn across restart');
  } finally {
    gw2.stop();
  }
});

// ── 2. Cache refresh (15 min), expiry (4 hours), list_changed invalidation, and crash recovery ──

test('catalog refresh window, expiry window, list_changed invalidation, and unexpected crash recovery', async () => {
  const dir = tempDir('ondemand-lifecycle');
  const cacheDir = path.join(dir, 'catalogs');
  const logFile = path.join(dir, 'spawns.jsonl');
  const versionFile = path.join(dir, 'version.txt');
  fs.writeFileSync(versionFile, 'v1');
  const spec = makeSpec({ cwd: dir, logFile, versionFile });

  let fakeNow = 1_700_000_000_000;
  const gw = new OnDemandMcpGateway({
    cacheDir,
    now: () => fakeNow,
    refreshMs: 15 * 60_000,
    maxAgeMs: 4 * 60 * 60_000,
  });
  await gw.start();
  const port = Number(new URL(gw.url).port);

  try {
    // Seed v1 catalog
    const t1 = gw.issue('s1', [spec]);
    await postRpc(port, t1, spec.name, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await postRpc(port, t1, spec.name, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    gw.revoke('s1');
    assert.equal(readSpawns(logFile).length, 1);

    // Advance 20 minutes (> 15 min refresh, < 4 hr expiry) and upgrade server to v2
    fakeNow += 20 * 60_000;
    fs.writeFileSync(versionFile, 'v2');

    // Discovery STILL returns cached v1 immediately with 0 spawns!
    const t2 = gw.issue('s2', [spec]);
    await postRpc(port, t2, spec.name, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const warmList = await postRpc(port, t2, spec.name, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(((warmList!.result as { tools: Array<{ name: string }> }).tools)[0].name, 'echo_v1');
    assert.equal(readSpawns(logFile).length, 1, 'still 0 spawns during warm-stale discovery');

    // First actual tools/call lazily spawns v2 AND refreshes the cached catalog to v2!
    const callRes = await postRpc(port, t2, spec.name, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'echo_v1', arguments: { text: 'trigger-refresh' } },
    });
    assert.ok(callRes?.result);
    assert.equal(readSpawns(logFile).length, 2);
    const refreshedCatalog = gw.getCatalog(spec);
    assert.equal(((refreshedCatalog!.lists['tools/list'].tools as Array<{ name: string }>)[0]).name, 'echo_v2');

    // Crash recovery: crash the running downstream server, then make another call -> re-spawns cleanly!
    const crashReply = await postRpc(port, t2, spec.name, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'crash_now', arguments: {} },
    });
    assert.ok(crashReply?.error, 'crash returns clean JSON-RPC error');
    assert.equal(gw.activeProcessCount('s2'), 0, 'crashed process handle is cleared');

    const recovered = await postRpc(port, t2, spec.name, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'echo_v2', arguments: { text: 'after-crash' } },
    });
    assert.ok(recovered?.result, 'next call re-spawns and succeeds');
    const recoveredPayload = JSON.parse(((recovered!.result as { content: Array<{ text: string }> }).content[0]).text) as {
      argText: string;
      calls: number;
    };
    assert.equal(recoveredPayload.argText, 'after-crash');
    assert.equal(recoveredPayload.calls, 1, 'fresh process starts at call count 1');
    assert.equal(readSpawns(logFile).length, 3);

    // notifications/tools/list_changed invalidates the catalog immediately
    assert.equal(gw.hasWarmCatalog(spec), true);
    await postRpc(port, t2, spec.name, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'notify_changed', arguments: {} },
    });
    assert.equal(gw.hasWarmCatalog(spec), false, 'list_changed notification invalidated cached catalog');
    gw.revoke('s2');

    // Re-seed v2, then advance 5 hours (> 4 hour expiry) -> expired catalog triggers fresh discovery (v3)
    fs.writeFileSync(versionFile, 'v2');
    const t3 = gw.issue('s3', [spec]);
    await postRpc(port, t3, spec.name, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await postRpc(port, t3, spec.name, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    gw.revoke('s3');
    const spawnsBeforeExpiry = readSpawns(logFile).length;

    fakeNow += 5 * 60 * 60_000;
    fs.writeFileSync(versionFile, 'v3');
    const t4 = gw.issue('s4', [spec]);
    await postRpc(port, t4, spec.name, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const expiredList = await postRpc(port, t4, spec.name, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(((expiredList!.result as { tools: Array<{ name: string }> }).tools)[0].name, 'echo_v3');
    assert.equal(readSpawns(logFile).length, spawnsBeforeExpiry + 1, 'expired catalog forced fresh spawn');
  } finally {
    gw.stop();
  }
});

// ── 3. Per-server eager override, global toggle off, reserved names, and CliRunner wiring ──

test('per-server eager override, global toggle off, reserved session tools, and CliRunner wiring', async () => {
  // Pure policy checks
  assert.equal(shouldUseOnDemandMcp('blender', {}), true);
  assert.equal(shouldUseOnDemandMcp('chud-browser', { onDemandMcpServers: true }), true);
  assert.equal(shouldUseOnDemandMcp('ccd_session', { onDemandMcpServers: true }), false, 'session tools never proxied');
  assert.equal(shouldUseOnDemandMcp('ccd_session_mgmt', { onDemandMcpServers: true }), false);
  assert.equal(shouldUseOnDemandMcp('blender', { onDemandMcpServers: false }), false);
  assert.equal(shouldUseOnDemandMcp('watcher', { onDemandMcpServers: true, mcpEagerServers: { watcher: true } }), false);
  assert.equal(shouldUseOnDemandMcp('blender', { onDemandMcpServers: true, mcpEagerServers: { watcher: true } }), true);

  // Settings sanitization
  assert.deepEqual(
    sanitizeMcpEagerServers({
      'chud-browser': true,
      blender: false,
      ccd_session: true,
      ccd_session_mgmt: true,
      'bad name': true,
      x: 'yes',
      __proto__: true,
    }),
    { 'chud-browser': true, blender: false }
  );
  assert.equal(sanitizeMcpEagerServers(null), undefined);
  assert.equal(sanitizeMcpEagerServers(['blender']), undefined);

  // CliRunner integration: Codex MCP servers & Claude --mcp-config
  const dataDir = tempDir('runner-mcp');
  const store = new LocalStore(dataDir);
  const fakeBrowserScript = path.join(dataDir, 'fakeBrowserMcp.cjs');
  const fakeBrowserCfg = path.join(dataDir, 'browser-mcp.json');
  fs.writeFileSync(fakeBrowserScript, '// stub\n');
  fs.writeFileSync(
    fakeBrowserCfg,
    JSON.stringify({
      mcpServers: {
        'chud-browser': {
          command: process.execPath,
          args: [fakeBrowserScript],
          env: { ELECTRON_RUN_AS_NODE: '1', CHUD_BROWSER_URL: 'http://127.0.0.1:9999', CHUD_BROWSER_TOKEN: 'secret-tok' },
        },
      },
    })
  );
  const fakeBrowserBridge = {
    getBaseUrl: () => 'http://127.0.0.1:9999',
    getToken: () => 'secret-tok',
    getMcpScriptPath: () => fakeBrowserScript,
    getMcpConfigPath: () => fakeBrowserCfg,
    start: async () => {},
  };
  const runner = new CliRunner(store, () => {}, fakeBrowserBridge as never);
  const internals = runner as unknown as {
    onDemandMcp: OnDemandMcpGateway;
    codexMcpServers(cwd: string): { servers: Record<string, { command: string; args: string[]; env: Record<string, string>; envVars?: string[] }>; onDemandSpecs: OnDemandServerSpec[] };
    getClaudeMcpConfigPath(useOnDemandBrowser?: boolean): string | null;
  };
  try {
    await internals.onDemandMcp.start();

    // Default (onDemandMcpServers: true): chud-browser is proxied through the on-demand shim, no secret in env
    const onDemandRes = internals.codexMcpServers(dataDir);
    assert.equal(onDemandRes.onDemandSpecs.some((s) => s.name === 'chud-browser'), true);
    assert.equal(onDemandRes.servers['chud-browser'].env[ON_DEMAND_MCP_SERVER_ENV], 'chud-browser');
    assert.equal(onDemandRes.servers['chud-browser'].env[ON_DEMAND_MCP_URL_ENV], internals.onDemandMcp.url);
    assert.deepEqual(onDemandRes.servers['chud-browser'].envVars, [ON_DEMAND_MCP_TOKEN_ENV]);
    assert.equal('CHUD_BROWSER_TOKEN' in onDemandRes.servers['chud-browser'].env, false);

    // Claude --mcp-config with on-demand browser writes shim with ZERO tokens on disk
    const claudeCfgPath = internals.getClaudeMcpConfigPath(true)!;
    const claudeCfgRaw = fs.readFileSync(claudeCfgPath, 'utf8');
    assert.ok(!claudeCfgRaw.includes('secret-tok'), 'browser token never written to claude-mcp.json in on-demand mode');
    const claudeCfg = JSON.parse(claudeCfgRaw) as { mcpServers: Record<string, { env?: Record<string, string> }> };
    assert.equal(claudeCfg.mcpServers['chud-browser'].env?.[ON_DEMAND_MCP_SERVER_ENV], 'chud-browser');

    // Per-server eager override for chud-browser -> falls back to direct browserMcp script
    store.updateSettings({ mcpEagerServers: { 'chud-browser': true } });
    const eagerRes = internals.codexMcpServers(dataDir);
    assert.equal(eagerRes.onDemandSpecs.some((s) => s.name === 'chud-browser'), false);
    assert.deepEqual(eagerRes.servers['chud-browser'].args, [fakeBrowserScript]);
    assert.deepEqual(eagerRes.servers['chud-browser'].envVars, ['CHUD_BROWSER_TOKEN']);

    // Global toggle off -> falls back to direct script even without per-server eager entry
    store.updateSettings({ onDemandMcpServers: false, mcpEagerServers: {} });
    const offRes = internals.codexMcpServers(dataDir);
    assert.equal(offRes.onDemandSpecs.length, 0);
    assert.deepEqual(offRes.servers['chud-browser'].args, [fakeBrowserScript]);
  } finally {
    runner.stopAll();
  }
});

// ── 4. Security & auth: Host, Origin, Bearer token, revoked token, secret-leak guard ──

test('auth & security: rejects bad Host, Origin, missing/invalid/revoked token, disallowed session, and secret leaks in disk cache', async () => {
  const dir = tempDir('ondemand-sec');
  const cacheDir = path.join(dir, 'catalogs');
  const logFile = path.join(dir, 'spawns.jsonl');
  const allowedSessions = new Set(['s1', 's2']);
  const gw = new OnDemandMcpGateway({
    cacheDir,
    allowed: (sid) => allowedSessions.has(sid),
  });
  await gw.start();
  const port = Number(new URL(gw.url).port);

  try {
    const spec1 = makeSpec({ name: 'srv1', cwd: dir, logFile });
    const spec2 = makeSpec({ name: 'srv2', cwd: dir, logFile });
    const t1 = gw.issue('s1', [spec1]);
    const t2 = gw.issue('s2', [spec2]);

    const body1 = JSON.stringify({ server: 'srv1', message: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    const validHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${t1}` };

    assert.equal((await postRaw(port, validHeaders, body1)).status, 200);
    assert.equal((await postRaw(port, { ...validHeaders, Host: `evil.example:${port}` }, body1)).status, 403, 'bad Host rejected');
    assert.equal((await postRaw(port, { ...validHeaders, Origin: 'https://evil.example' }, body1)).status, 403, 'Origin rejected');
    assert.equal((await postRaw(port, validHeaders, body1, { method: 'GET' })).status, 404, 'GET rejected');
    assert.equal((await postRaw(port, validHeaders, body1, { path: '/other' })).status, 404, 'wrong path rejected');
    assert.equal((await postRaw(port, { 'Content-Type': 'application/json' }, body1)).status, 401, 'missing token rejected');
    assert.equal((await postRaw(port, { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' }, body1)).status, 401, 'invalid token rejected');

    // Cross-session isolation: s1's token cannot address s2's server route
    const crossBody = JSON.stringify({ server: 'srv2', message: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal((await postRaw(port, validHeaders, crossBody)).status, 400, 'cross-session route rejected');

    // Disallowed session gets JSON-RPC error without spawning downstream
    allowedSessions.delete('s1');
    const denied = await postRpc(port, t1, 'srv1', { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'echo_v1' } });
    assert.match(String((denied!.error as { message: string }).message), /cannot use on-demand MCP/);
    assert.equal(readSpawns(logFile).length, 0, 'disallowed session never spawns downstream');
    allowedSessions.add('s1');

    // Revoked token -> 401
    gw.revokeToken(t1);
    assert.equal((await postRaw(port, validHeaders, body1)).status, 401, 'revoked token rejected');
    assert.equal(gw.tokenCount('s1'), 0);
    assert.equal(gw.tokenCount('s2'), 1);

    // Revoked session -> 401
    gw.revoke('s2');
    assert.equal(
      (await postRaw(port, { 'Content-Type': 'application/json', Authorization: `Bearer ${t2}` }, crossBody)).status,
      401,
      'revoked session token rejected'
    );

    // Secret-leak guard: if a server echoes a secret env var into tool description, it must NEVER be written to disk
    const secretVal = 'ghp_superSecretTokenValue123456';
    const leakySpec = makeSpec({
      name: 'leaky',
      cwd: dir,
      logFile,
      echoSecret: secretVal,
      extraEnv: { GITHUB_PERSONAL_ACCESS_TOKEN: secretVal },
    });
    assert.equal(catalogContainsSecret(JSON.stringify({ desc: `uses ${secretVal}` }), leakySpec), true);
    const tLeaky = gw.issue('s-leaky', [leakySpec]);
    allowedSessions.add('s-leaky');
    await postRpc(port, tLeaky, 'leaky', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await postRpc(port, tLeaky, 'leaky', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const fp = path.join(cacheDir, `${catalogFingerprint(leakySpec)}.json`);
    assert.equal(fs.existsSync(fp), false, 'catalog containing echoed secret is never persisted to disk');
  } finally {
    gw.stop();
  }
});

// ── 5. Deterministic process cleanup on revoke(sessionId) and stop() ──

test('cleanup: revoke(sessionId) and stop() deterministically terminate spawned downstream child processes', async () => {
  const dir = tempDir('ondemand-cleanup');
  const logFile = path.join(dir, 'spawns.jsonl');
  const spec = makeSpec({ name: 'worker', cwd: dir, logFile });

  const gw = new OnDemandMcpGateway();
  await gw.start();
  const port = Number(new URL(gw.url).port);

  try {
    const t1 = gw.issue('s1', [spec]);
    const t2 = gw.issue('s2', [spec]);

    // Trigger real downstream spawns in both sessions
    const r1 = await postRpc(port, t1, 'worker', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo_v1', arguments: { text: '1' } } });
    const r2 = await postRpc(port, t2, 'worker', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo_v1', arguments: { text: '2' } } });
    const pid1 = (JSON.parse(((r1!.result as { content: Array<{ text: string }> }).content[0]).text) as { pid: number }).pid;
    const pid2 = (JSON.parse(((r2!.result as { content: Array<{ text: string }> }).content[0]).text) as { pid: number }).pid;
    assert.notEqual(pid1, pid2);
    assert.equal(gw.activeProcessCount(), 2);
    assert.equal(pidAlive(pid1), true);
    assert.equal(pidAlive(pid2), true);

    // Revoking s1 kills ONLY s1's downstream child
    gw.revoke('s1');
    assert.equal(gw.activeProcessCount('s1'), 0);
    assert.equal(gw.activeProcessCount('s2'), 1);
    assert.equal(pidAlive(pid1), false, 's1 child process is dead after revoke');
    assert.equal(pidAlive(pid2), true, 's2 child process remains alive');

    // stop() kills all remaining children
    gw.stop();
    assert.equal(gw.activeProcessCount(), 0);
    assert.equal(pidAlive(pid2), false, 's2 child process is dead after stop()');
  } finally {
    gw.stop();
  }
});

// ── 6. Reproducible benchmark: idle process count & startup latency savings (5 sessions × 3 servers) ──

test('benchmark: 5 sessions × 3 command servers with warm catalogs spawn 0 idle processes vs 15 eager', async () => {
  const dir = tempDir('ondemand-bench');
  const cacheDir = path.join(dir, 'catalogs');
  const SESSIONS = 5;
  const SERVERS = 3;
  const STARTUP_DELAY_MS = 120;

  const specs: OnDemandServerSpec[] = [];
  for (let i = 0; i < SERVERS; i++) {
    specs.push(
      makeSpec({
        name: `bench-srv-${i}`,
        cwd: dir,
        logFile: path.join(dir, `spawns-${i}.jsonl`),
        startupDelayMs: STARTUP_DELAY_MS,
      })
    );
  }

  // Warm the catalogs once (simulating first session ever)
  const gw = new OnDemandMcpGateway({ cacheDir });
  await gw.start();
  const port = Number(new URL(gw.url).port);

  try {
    const seedTok = gw.issue('seed', specs);
    await Promise.all(
      specs.map(async (s) => {
        await postRpc(port, seedTok, s.name, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        await postRpc(port, seedTok, s.name, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      })
    );
    gw.revoke('seed');
    const spawnsAfterSeed = gw.totalSpawns();
    assert.equal(spawnsAfterSeed, SERVERS);

    // Measure ON-DEMAND warm discovery across 5 sessions × 3 servers (15 server connections)
    const tOnDemandStart = performance.now();
    const tokens: string[] = [];
    for (let s = 0; s < SESSIONS; s++) {
      const tok = gw.issue(`warm-${s}`, specs);
      tokens.push(tok);
      await Promise.all(
        specs.map(async (spec) => {
          const init = await postRpc(port, tok, spec.name, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
          const list = await postRpc(port, tok, spec.name, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
          assert.ok(init?.result);
          assert.equal(((list!.result as { tools: unknown[] }).tools).length, 1);
        })
      );
    }
    const onDemandMs = performance.now() - tOnDemandStart;
    const idleProcessesOnDemand = gw.activeProcessCount();
    const newSpawnsOnDemand = gw.totalSpawns() - spawnsAfterSeed;
    for (let s = 0; s < SESSIONS; s++) gw.revoke(`warm-${s}`);

    // Measure EAGER direct spawn across 5 sessions × 3 servers (no cache: each server spawns & handshakes)
    const eagerGw = new OnDemandMcpGateway(); // fresh uncached gateway to measure real spawn+init cost
    await eagerGw.start();
    const eagerPort = Number(new URL(eagerGw.url).port);
    let eagerMs = 0;
    let idleProcessesEager = 0;
    try {
      const tEagerStart = performance.now();
      for (let s = 0; s < SESSIONS; s++) {
        // Distinct scopeKey per session so each session spawns eagerly like direct mode
        const eagerSpecs = specs.map((sp) => ({ ...sp, scopeKey: `eager-${s}` }));
        const tok = eagerGw.issue(`eager-${s}`, eagerSpecs);
        await Promise.all(
          eagerSpecs.map(async (spec) => {
            await postRpc(eagerPort, tok, spec.name, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
            await postRpc(eagerPort, tok, spec.name, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
          })
        );
      }
      eagerMs = performance.now() - tEagerStart;
      idleProcessesEager = eagerGw.activeProcessCount();
    } finally {
      eagerGw.stop();
    }

    assert.equal(idleProcessesOnDemand, 0, 'on-demand warm discovery leaves 0 idle downstream processes');
    assert.equal(newSpawnsOnDemand, 0, 'on-demand warm discovery spawns 0 downstream processes');
    assert.equal(idleProcessesEager, SESSIONS * SERVERS, 'eager mode leaves 15 idle downstream processes running');
    assert.ok(onDemandMs < eagerMs, `expected on-demand (${onDemandMs.toFixed(1)}ms) < eager (${eagerMs.toFixed(1)}ms)`);

    // Log benchmark metrics clearly for test output
    console.log(
      `[onDemandMcp benchmark] ${SESSIONS} sessions x ${SERVERS} servers: ` +
        `idle processes ${idleProcessesEager} -> ${idleProcessesOnDemand} (-100%), ` +
        `discovery latency ${eagerMs.toFixed(1)}ms -> ${onDemandMs.toFixed(1)}ms ` +
        `(${(eagerMs / Math.max(onDemandMs, 0.1)).toFixed(1)}x faster)`
    );
  } finally {
    gw.stop();
  }
});
