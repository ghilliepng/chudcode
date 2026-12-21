/**
 * Chud Code's session tools (ccd_session / ccd_session_mgmt) for GPT sessions.
 *
 * Claude sessions reach SessionMgmtService in-process (SDK MCP over the CLI's control channel).
 * Codex has no such channel for a client's own tools outside its experimental API (and its dynamic
 * tools are not carried over `thread/resume`), so each GPT thread gets two stdio MCP servers through
 * its per-thread `mcp_servers` config: a tiny Node script (BRIDGE_SCRIPT, run with Electron as Node)
 * that forwards every MCP message to this loopback server, which hands it to the same
 * `handleMcpMessage` Claude sessions use.
 *
 * The caller's identity is bound here, never taken from the request: every Codex app-server process
 * gets a new random token in its environment (never in thread config, which Codex writes to disk);
 * Codex forwards it to the bridge script by name (`env_vars`), the script sends it as a Bearer
 * header, and it maps to that session id until the process exits or the session is closed,
 * deleted, archived or moved off GPT. The server only listens on 127.0.0.1, checks the Host header
 * (no DNS rebinding) and refuses browsers (Origin).
 */
import http from 'node:http';
import crypto from 'node:crypto';

/** What the bridge calls into (SessionMgmtService implements it for Claude already). */
export interface SessionToolHost {
  serverNames(): string[];
  handleMcpMessage(sessionId: string, serverName: string, message: Record<string, unknown>): Promise<Record<string, unknown> | null>;
}

export interface SessionToolServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Variables Codex forwards from its own environment (the token, by name). */
  env_vars: string[];
}

/** The app-server process's environment variable that holds its bridge token. */
export const SESSION_TOOL_TOKEN_ENV = 'CHUD_SESSION_MCP_TOKEN';

const MAX_BODY = 1_000_000;

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/**
 * The stdio MCP server Codex starts (plain Node, no dependencies): newline-delimited JSON-RPC in,
 * each message POSTed to the bridge, the reply (if any) written back. No timeout on a call: a tool
 * may wait for the user's approval card.
 */
export const BRIDGE_SCRIPT = `
const http = require('http');
const url = new URL(process.env.CHUD_SESSION_MCP_URL || 'http://127.0.0.1:1');
const token = process.env.CHUD_SESSION_MCP_TOKEN || '';
const server = process.env.CHUD_SESSION_MCP_SERVER || '';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const fail = (id, text) => { if (id !== undefined && id !== null) out({ jsonrpc: '2.0', id, error: { code: -32000, message: text } }); };
function handle(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg !== 'object') return;
  const body = JSON.stringify({ server, message: msg });
  const req = http.request({
    hostname: url.hostname, port: url.port, path: '/mcp', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: 'Bearer ' + token },
  }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { text += c; });
    res.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      if (res.statusCode !== 200 || !parsed || typeof parsed !== 'object') return fail(msg.id, 'Chud Code session tools are unavailable (' + res.statusCode + ').');
      if (parsed.reply) out(parsed.reply);
    });
  });
  req.on('error', (e) => fail(msg.id, 'Chud Code is not reachable: ' + e.message));
  req.end(body);
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) handle(line);
  }
});
process.stdin.on('end', () => process.exit(0));
`;

export class SessionToolBridge {
  private server: http.Server | null = null;
  private starting: Promise<void> | null = null;
  private port = 0;
  /** sha256(token) -> session id. Only hashes are kept once a token is handed out. */
  private readonly sessions = new Map<string, string>();
  /** session id -> sha256 of each live token (one per running Codex process). */
  private readonly bySession = new Map<string, Set<string>>();

  constructor(
    private readonly host: SessionToolHost,
    /** May this session use the tools right now (exists, runs on GPT)? Checked on every call. */
    private readonly allowed: (sessionId: string) => boolean
  ) {}

  get url(): string {
    return this.port ? `http://127.0.0.1:${this.port}` : '';
  }

  start(): Promise<void> {
    if (this.server) return Promise.resolve();
    this.starting ??= new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handle(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'internal error' }));
        });
      });
      // A tool call may wait for the user's approval card: no request timeout.
      srv.requestTimeout = 0;
      srv.timeout = 0;
      srv.headersTimeout = 30_000;
      srv.on('error', (err) => {
        this.starting = null;
        reject(err);
      });
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        this.port = addr && typeof addr === 'object' ? addr.port : 0;
        this.server = srv;
        srv.unref();
        resolve();
      });
    });
    return this.starting;
  }

  stop(): void {
    this.server?.close();
    this.server = null;
    this.starting = null;
    this.port = 0;
  }

  /**
   * A new token for one Codex app-server process of this session: it goes into that process's
   * environment only (never into thread config, which Codex stores on disk), and Codex hands it to
   * the bridge script by name (`env_vars`). Revoke it when the process exits.
   */
  issue(sessionId: string): string {
    const token = crypto.randomBytes(32).toString('hex');
    const h = sha(token);
    this.sessions.set(h, sessionId);
    let set = this.bySession.get(sessionId);
    if (!set) this.bySession.set(sessionId, (set = new Set()));
    set.add(h);
    return token;
  }

  /** Revoke one token (its Codex process exited or was closed). */
  revokeToken(token: string): void {
    const h = sha(token);
    const sid = this.sessions.get(h);
    this.sessions.delete(h);
    if (sid) {
      const set = this.bySession.get(sid);
      set?.delete(h);
      if (set && set.size === 0) this.bySession.delete(sid);
    }
  }

  /** Revoke every token of a session (closed, deleted, archived, moved off GPT). */
  revoke(sessionId: string): void {
    const set = this.bySession.get(sessionId);
    if (!set) return;
    for (const h of set) this.sessions.delete(h);
    this.bySession.delete(sessionId);
  }

  /** Live tokens of a session (tests, diagnostics). */
  tokenCount(sessionId: string): number {
    return this.bySession.get(sessionId)?.size || 0;
  }

  /**
   * `mcp_servers` entries for GPT threads (empty until the bridge listens). No secret in them: the
   * token is forwarded from the app-server's environment by name (`env_vars`).
   */
  serversFor(nodeExe: string): Record<string, SessionToolServerEntry> {
    if (!this.port) return {};
    const out: Record<string, SessionToolServerEntry> = {};
    for (const name of this.host.serverNames()) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) continue;
      out[name] = {
        command: nodeExe,
        args: ['-e', BRIDGE_SCRIPT],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          CHUD_SESSION_MCP_URL: this.url,
          CHUD_SESSION_MCP_SERVER: name,
        },
        env_vars: [SESSION_TOOL_TOKEN_ENV],
      };
    }
    return out;
  }

  private send(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return this.send(res, 403, { error: 'Forbidden Host header' });
    if (req.headers.origin) return this.send(res, 403, { error: 'Forbidden' });
    if (req.method !== 'POST' || req.url !== '/mcp') return this.send(res, 404, { error: 'Not found' });
    const auth = String(req.headers.authorization || '');
    const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    const sessionId = token ? this.sessions.get(sha(token)) : undefined;
    if (!sessionId) return this.send(res, 401, { error: 'Unauthorized' });
    let raw = '';
    for await (const chunk of req) {
      raw += chunk.toString('utf8');
      if (raw.length > MAX_BODY) return this.send(res, 413, { error: 'Too large' });
    }
    let body: { server?: unknown; message?: unknown };
    try {
      body = JSON.parse(raw);
    } catch {
      return this.send(res, 400, { error: 'Bad JSON' });
    }
    const server = typeof body.server === 'string' ? body.server : '';
    const message = body.message && typeof body.message === 'object' && !Array.isArray(body.message) ? (body.message as Record<string, unknown>) : null;
    if (!message || !this.host.serverNames().includes(server)) return this.send(res, 400, { error: 'Bad request' });
    const id = message.id;
    if (!this.allowed(sessionId)) {
      const reply = id === undefined || id === null ? null : { jsonrpc: '2.0', id, error: { code: -32000, message: 'This session cannot use Chud Code session tools now.' } };
      return this.send(res, 200, { reply });
    }
    const reply = await this.host.handleMcpMessage(sessionId, server, message);
    this.send(res, 200, { reply });
  }
}
