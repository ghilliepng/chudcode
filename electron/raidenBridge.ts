import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { ChatFileAttachment, CreateSessionRequest, Project, Session } from '../shared/types';

// "Raiden" in this file's identifiers, the descriptor name and the CLI is the original name of the
// ChatGPT Dot local control bridge. They are a compatibility contract with existing clients: don't rename.
export const RAIDEN_BRIDGE_FILE = 'raiden-control.json';
export function raidenThreadPermissions(provider: CreateSessionRequest['provider'], ownerOptIn: boolean) {
  return { permissionMode: ownerOptIn ? 'auto' as const : 'manual' as const, codexFullAccess: ownerOptIn && provider === 'codex' };
}
type Reply = { ok: boolean; delivery?: 'delivered' | 'queued'; error?: string; messageId?: string };
type Deps = {
  dataDir: string;
  enabled: () => boolean;
  projects: () => Project[];
  sessions: () => Session[];
  getSession: (id: string) => Session | undefined;
  create: (req: CreateSessionRequest) => Session;
  send: (id: string, text: string, queue: boolean, attachments?: ChatFileAttachment[]) => Promise<Reply>;
  revokeQueued: () => void;
  models: (provider: CreateSessionRequest['provider']) => string[];
  log?: (message: string) => void;
};
type Result = { status: number; body: Record<string, unknown> };
const fail = (status: number, error: string): Result => ({ status, body: { ok: false, error } });
const ok = (body: Record<string, unknown> = {}, status = 200): Result => ({ status, body: { ok: true, ...body } });
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const maxBody = 256 * 1024;
const maxImageBytes = 12 * 1024 * 1024;
const maxSendBody = 17 * 1024 * 1024;
function imageExtension(b: Buffer): string | undefined {
  if (b.length >= 24 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && b.toString('ascii',12,16) === 'IHDR') return '.png';
  if (b.length >= 4 && b[0] === 255 && b[1] === 216 && b[2] === 255 && b[b.length-2] === 255 && b[b.length-1] === 217) return '.jpg';
  if (b.length >= 14 && ['GIF87a','GIF89a'].includes(b.toString('ascii',0,6))) return '.gif';
  if (b.length >= 16 && b.toString('ascii',0,4) === 'RIFF' && b.toString('ascii',8,12) === 'WEBP') return '.webp';
  return undefined;
}
function validateImages(raw: unknown): { name: string; bytes: Buffer }[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 4) throw new Error('Attach up to four images.');
  let total = 0;
  return raw.map(item => {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' || typeof item.base64Data !== 'string') throw new Error('Image attachments require a name and base64Data; paths are not accepted.');
    const data = item.base64Data;
    if (!data || data.length > Math.ceil(maxImageBytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) throw new Error('Invalid image encoding.');
    const bytes = Buffer.from(data, 'base64');
    const ext = imageExtension(bytes);
    total += bytes.length;
    if (!ext || total > maxImageBytes) throw new Error('Only PNG, JPEG, GIF, or WebP images, up to 12 MiB total, are supported.');
    const stem = item.name.replace(/\.[^.]*$/, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 70) || 'image';
    return { name: stem + ext, bytes };
  });
}
const thread = (s: Session) => ({
  id: s.id, title: s.title, projectId: s.projectId, provider: s.provider, model: s.model,
  permissionMode: s.codexFullAccess === true && s.provider === 'codex' ? 'fullAccess' : s.permissionMode,
  status: s.status, archived: !!s.archived, updatedAt: s.updatedAt,
  activeSubagents: (s.activeBackgroundTasks || []).filter(t => t.status === 'running' && t.taskType === 'local_agent').length,
});

/** Dedicated owner-enabled loopback capability, independent from mobile pairing and per-session MCP.
 * The discovery credential never enters renderer state, logs, CLI arguments, or remote API responses.
 * Local clients run as the same OS user; this is not an authorization boundary against that user. */
export class RaidenBridge {
  private server: http.Server | null = null;
  private token = '';
  private port = 0;
  private desired = false;
  private syncing: Promise<void> = Promise.resolve();
  private requests = new Map<string, { hash: string; result: Promise<Result> }>();
  constructor(private readonly deps: Deps) {}
  private get file() { return path.join(this.deps.dataDir, RAIDEN_BRIDGE_FILE); }
  sync(enabled: boolean): Promise<void> {
    this.desired = enabled === true;
    if (!this.desired) this.deps.revokeQueued();
    this.syncing = this.syncing.catch(() => {}).then(async () => {
      if (!this.desired) { await this.stopServer(); return; }
      if (this.server) return;
      try { await this.startServer(); }
      catch { this.deps.log?.('Dot local control bridge failed to start'); await this.stopServer(); }
    });
    return this.syncing;
  }
  private async startServer(): Promise<void> {
    const server = http.createServer((req, res) => {
      void this.handle(req).then(result => {
        res.writeHead(result.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(JSON.stringify(result.body));
      }, () => {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'Bridge request failed; do not retry a mutation without checking the thread.' }));
      });
    });
    server.requestTimeout = 15_000;
    server.headersTimeout = 5_000;
    server.maxConnections = 12;
    this.server = server;
    this.token = crypto.randomBytes(32).toString('hex');
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Not listening');
    this.port = addr.port;
    if (!this.desired || !this.deps.enabled()) { await this.stopServer(); return; }
    // Same-user AppData directory inherits the owner's Windows ACL; on Unix also use mode 0600.
    fs.rmSync(this.file, { force: true });
    fs.writeFileSync(this.file, JSON.stringify({ version: 1, port: this.port, token: this.token }), { mode: 0o600, flag: 'wx' });
    this.deps.log?.('Dot local control bridge enabled');
  }
  private async stopServer(): Promise<void> {
    this.token = '';
    this.port = 0;
    this.requests.clear();
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    // The application data directory is exclusively held by the Chudcode instance lock.
    try { fs.rmSync(this.file, { force: true }); } catch { /* credential is invalid after stop */ }
  }
  private permitted(req: http.IncomingMessage): boolean {
    if (!this.desired || !this.deps.enabled() || !this.token || req.socket.remoteAddress !== '127.0.0.1') return false;
    if (req.headers.host !== '127.0.0.1:' + this.port || req.headers.origin !== undefined) return false;
    const actual = req.headers.authorization;
    const expected = 'Bearer ' + this.token;
    return typeof actual === 'string' && Buffer.byteLength(actual) === Buffer.byteLength(expected) &&
      crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
  }
  private async handle(req: http.IncomingMessage): Promise<Result> {
    if (!this.permitted(req)) return fail(403, 'ChatGPT Dot local control is disabled or not authorized.');
    const route = req.url;
    if (req.method === 'GET' && route === '/v1/projects') {
      return ok({ projects: this.deps.projects().map(p => ({ id: p.id, name: p.displayName || p.name })) });
    }
    if (req.method === 'GET' && route === '/v1/models') { return ok({ models: { claude: this.deps.models('claude'), codex: this.deps.models('codex'), antigravity: this.deps.models('antigravity') } }); }
    if (req.method === 'GET' && route === '/v1/threads') {
      return ok({ threads: this.deps.sessions().filter(s => s && !s.originToolUseId).map(thread) });
    }
    if (req.method === 'GET' && /^\/v1\/threads\/[A-Za-z0-9_-]+$/.test(route || '')) {
      const s = this.deps.getSession(route!.split('/').pop()!);
      return s && !s.originToolUseId ? ok({ thread: thread(s) }) : fail(404, 'Thread not found.');
    }
    if (req.method !== 'POST' || (route !== '/v1/threads' && route !== '/v1/send')) return fail(404, 'Unsupported operation.');
    if (req.headers['content-type'] !== 'application/json') return fail(415, 'Expected application/json.');
    let buffer = Buffer.alloc(0);
    for await (const chunk of req) {
      const part = Buffer.from(chunk);
      if (buffer.length + part.length > (route === '/v1/send' ? maxSendBody : maxBody)) return fail(413, 'Request too large.');
      buffer = Buffer.concat([buffer, part]);
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(buffer.toString('utf8'));
      if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'Expected an object.');
    } catch { return fail(400, 'Invalid JSON.'); }
    if (!this.permitted(req)) return fail(403, 'ChatGPT Dot local control is disabled.');
    const key = body.requestId;
    if (typeof key !== 'string' || !idPattern.test(key)) return fail(400, 'A unique requestId is required.');
    const hash = crypto.createHash('sha256').update(route + '\n' + buffer.toString('utf8')).digest('hex');
    const existing = this.requests.get(key);
    if (existing) return existing.hash === hash ? existing.result : fail(409, 'requestId already used for a different operation.');
    // Do not evict receipts during this bridge lifetime: a retry must not start another turn.
    if (this.requests.size >= 1000) return fail(429, 'Request receipt limit reached; turn the bridge off and on to renew it.');
    const result = Promise.resolve().then(() => {
      if (!this.desired || !this.deps.enabled()) return fail(403, 'ChatGPT Dot local control is disabled.');
      return route === '/v1/threads' ? this.create(body) : this.send(body);
    });
    this.requests.set(key, { hash, result });
    return result;
  }
  private create(body: Record<string, unknown>): Result {
    const { projectId, title, provider, model } = body;
    const effort = body.effort ?? 'medium';
    if (effort !== 'low' && effort !== 'medium' && effort !== 'high' && effort !== 'xhigh' && effort !== 'max') return fail(400, 'Invalid effort.');
    if (typeof projectId !== 'string' || (projectId !== '__no_folder__' && !this.deps.projects().some(p => p.id === projectId))) return fail(400, 'Select an existing project or __no_folder__.');
    if (typeof title !== 'string' || !title.trim() || title.length > 120 || /[\x00-\x1f\x7f]/.test(title)) return fail(400, 'A non-empty title up to 120 characters is required.');
    if (provider !== 'claude' && provider !== 'codex' && provider !== 'antigravity') return fail(400, 'Select Claude, Codex or Antigravity.');
    if (typeof model !== 'string' || !this.deps.models(provider).includes(model) || !/^[A-Za-z0-9][A-Za-z0-9._:/@[\]+=~-]{0,199}$/.test(model)) return fail(400, 'Select an available model for that provider.');
    const created = this.deps.create({ projectId, title: title.trim(), provider, model, permissionMode: 'manual', effort, codexServiceTier: undefined });
    return ok({ thread: thread(created) }, 201);
  }
  private async send(body: Record<string, unknown>): Promise<Result> {
    const { threadId, message, queueIfBusy } = body;
    if (typeof threadId !== 'string' || !idPattern.test(threadId)) return fail(400, 'An exact threadId is required.');
    if (typeof message !== 'string' || !message.trim() || message.length > 100_000) return fail(400, 'A non-empty message up to 100,000 characters is required.');
    if (queueIfBusy !== undefined && typeof queueIfBusy !== 'boolean') return fail(400, 'queueIfBusy must be boolean.');
    const target = this.deps.getSession(threadId);
    if (!target || target.archived || target.originToolUseId) return fail(404, 'Thread not found or archived; reopen it yourself first.');
    if (!['claude','codex','antigravity'].includes(target.provider)) return fail(400, 'Thread provider not supported by ChatGPT Dot local control.');
    let images: ReturnType<typeof validateImages>;
    try { images = validateImages(body.images); } catch (error) { return fail(400, (error as Error).message); }
    // For attachments use only an idle destination; never queue large files or interrupt active work.
    if (images.length && queueIfBusy === true) return fail(400, 'Image messages require an idle thread and queueIfBusy=false.');
    if (images.length && target.status !== 'idle') return fail(409, 'Thread must be idle to receive images.');
    const attachments: ChatFileAttachment[] = [];
    if (images.length) {
      const base = path.join(this.deps.dataDir, 'attachments');
      fs.mkdirSync(base, { recursive: true });
      if (fs.realpathSync(base) !== path.join(fs.realpathSync(this.deps.dataDir), 'attachments')) return fail(400, 'Attachment folder is not a normal application directory.');
      for (const image of images) {
        const file = path.join(base, 'raiden-' + crypto.randomUUID() + '-' + image.name);
        fs.writeFileSync(file, image.bytes, { flag: 'wx', mode: 0o600 });
        attachments.push({ path: file, name: image.name, size: image.bytes.length, isImage: true });
      }
    }
    const result = await this.deps.send(threadId, message, queueIfBusy === true, attachments.length ? attachments : undefined);
    // A definite refusal means no history references these generated files. On an uncertain
    // throw we keep them, since the runner may already have saved the message.
    if (!result.ok) for (const a of attachments) { try { fs.unlinkSync(a.path); } catch { /* leave private attachment */ } }
    return { status: result.ok ? 200 : 409, body: result };
  }
}
