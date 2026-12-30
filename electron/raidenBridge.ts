import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { ChatFileAttachment, CreateSessionRequest, Project, Session } from '../shared/types';
import {
  isValidRoadmapEffortForModel,
  resolveRoadmapRouteKey,
  roadmapEffortLevels,
  roadmapRoutes,
  type RoadmapProviderId,
  type RoadmapRouteKey,
} from '../shared/roadmap';
import type {
  ExternalRoadmapStartRequest,
  ExternalRoadmapStartResult,
  ExternalRoadmapTaskSummary,
} from '../shared/roadmapIpc';

// "Raiden" in this file's identifiers, the descriptor name and the CLI is the original name of the
// ChatGPT Dot local control bridge. They are a compatibility contract with existing clients: don't rename.
export const RAIDEN_BRIDGE_FILE = 'raiden-control.json';
export const RAIDEN_ROADMAP_AUDIT_FILE = 'raiden-roadmap-audit.jsonl';
export function raidenThreadPermissions(provider: CreateSessionRequest['provider'], ownerOptIn: boolean) {
  return { permissionMode: ownerOptIn ? 'auto' as const : 'manual' as const, codexFullAccess: ownerOptIn && provider === 'codex' };
}
type Reply = { ok: boolean; delivery?: 'delivered' | 'queued'; error?: string; messageId?: string };
type Deps = {
  dataDir: string;
  enabled: () => boolean;
  roadmapTaskStartEnabled?: () => boolean;
  projects: () => Project[];
  sessions: () => Session[];
  getSession: (id: string) => Session | undefined;
  create: (req: CreateSessionRequest) => Session;
  send: (id: string, text: string, queue: boolean, attachments?: ChatFileAttachment[]) => Promise<Reply>;
  revokeQueued: () => void;
  models: (provider: CreateSessionRequest['provider']) => string[];
  isProviderDisconnected?: (provider: RoadmapProviderId) => boolean;
  listRoadmapTasks?: (
    projectId: string
  ) => Promise<{ ok: true; hasRoadmap: boolean; tasks: ExternalRoadmapTaskSummary[] } | { ok: false; error: string }>;
  getRoadmapTask?: (
    projectId: string,
    taskId: string
  ) => Promise<{ ok: true; task: ExternalRoadmapTaskSummary } | { ok: false; status: number; error: string }>;
  startRoadmapTask?: (req: ExternalRoadmapStartRequest) => Promise<ExternalRoadmapStartResult>;
  log?: (message: string) => void;
};
type Result = { status: number; body: Record<string, unknown> };
const fail = (status: number, error: string): Result => ({ status, body: { ok: false, error } });
const ok = (body: Record<string, unknown> = {}, status = 200): Result => ({ status, body: { ok: true, ...body } });
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const roadmapTaskIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const ROADMAP_START_ALLOWED_KEYS = new Set(['requestId', 'projectId', 'taskId', 'model', 'effort']);
const ROADMAP_START_FORBIDDEN_OVERRIDE_KEYS = new Set([
  'force',
  'forced',
  'confirmed',
  'confirm',
  'bypass',
  'bypassLimits',
  'skipDependencies',
  'skipResourceLimits',
  'startNow',
  'permissionMode',
  'codexFullAccess',
  'approve',
  'approvalToken',
]);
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
  private get roadmapAuditFile() { return path.join(this.deps.dataDir, RAIDEN_ROADMAP_AUDIT_FILE); }
  private isRoadmapTaskStartEnabled(): boolean {
    return this.desired && this.deps.enabled() && this.deps.roadmapTaskStartEnabled?.() === true;
  }
  private auditRoadmapStart(entry: {
    requestId?: string;
    projectId?: string;
    taskId?: string;
    model?: string;
    effort?: string;
    status: 'started' | 'blocked' | 'confirmation_required' | 'rejected';
    reason?: string;
    sessionId?: string;
    replayed?: boolean;
  }): void {
    const record = {
      at: new Date().toISOString(),
      actor: 'external:raiden',
      action: 'roadmap_task_start',
      requestId: entry.requestId ?? null,
      projectId: entry.projectId ?? null,
      taskId: entry.taskId ?? null,
      model: entry.model ?? null,
      effort: entry.effort ?? null,
      status: entry.status,
      reason: entry.reason ?? null,
      sessionId: entry.sessionId ?? null,
      replayed: entry.replayed === true,
    };
    this.deps.log?.(
      `roadmap-start actor=external:raiden status=${record.status}` +
        (record.reason ? ` reason=${record.reason}` : '') +
        (record.requestId ? ` requestId=${record.requestId}` : '') +
        (record.projectId ? ` projectId=${record.projectId}` : '') +
        (record.taskId ? ` taskId=${record.taskId}` : '') +
        (record.model ? ` model=${record.model}` : '') +
        (record.effort ? ` effort=${record.effort}` : '') +
        (record.sessionId ? ` sessionId=${record.sessionId}` : '') +
        (record.replayed ? ' replayed=true' : '')
    );
    try {
      const target = this.roadmapAuditFile;
      if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) return;
      fs.appendFileSync(target, JSON.stringify(record) + '\n', { mode: 0o600 });
    } catch {
      /* never fail a bridge response on audit file write error */
    }
  }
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
    if (req.method === 'GET' && route === '/v1/models') {
      const roadmapModels = Object.fromEntries(
        (Object.entries(roadmapRoutes) as [RoadmapRouteKey, (typeof roadmapRoutes)[RoadmapRouteKey]][]).map(
          ([key, spec]) => [
            key,
            {
              provider: spec.instanceId,
              model: spec.model,
              efforts: [...roadmapEffortLevels[key]],
              available: !(this.deps.isProviderDisconnected?.(spec.instanceId) === true),
            },
          ]
        )
      );
      return ok({
        models: { claude: this.deps.models('claude'), codex: this.deps.models('codex'), antigravity: this.deps.models('antigravity') },
        roadmapModels,
      });
    }
    if (req.method === 'GET' && route === '/v1/threads') {
      return ok({ threads: this.deps.sessions().filter(s => s && !s.originToolUseId).map(thread) });
    }
    if (req.method === 'GET' && /^\/v1\/threads\/[A-Za-z0-9_-]+$/.test(route || '')) {
      const s = this.deps.getSession(route!.split('/').pop()!);
      return s && !s.originToolUseId ? ok({ thread: thread(s) }) : fail(404, 'Thread not found.');
    }
    if (req.method === 'GET' && route && /^\/v1\/roadmap\/projects\/[A-Za-z0-9_-]{1,128}\/tasks$/.test(route)) {
      const projectId = route.split('/')[4]!;
      if (!this.deps.projects().some(p => p.id === projectId)) return fail(404, 'Project not found.');
      if (!this.deps.listRoadmapTasks) return fail(503, 'Roadmap host is unavailable.');
      const listed = await this.deps.listRoadmapTasks(projectId);
      if (!listed.ok) return fail(500, listed.error);
      return ok({
        projectId,
        roadmapTaskStartEnabled: this.isRoadmapTaskStartEnabled(),
        hasRoadmap: listed.hasRoadmap,
        tasks: listed.tasks,
      });
    }
    if (req.method === 'GET' && route && /^\/v1\/roadmap\/projects\/[A-Za-z0-9_-]{1,128}\/tasks\/[^/]+$/.test(route)) {
      const parts = route.split('/');
      const projectId = parts[4]!;
      let taskId: string;
      try { taskId = decodeURIComponent(parts[6]!); } catch { return fail(400, 'Invalid taskId.'); }
      if (!roadmapTaskIdPattern.test(taskId)) return fail(400, 'Invalid taskId.');
      if (!this.deps.projects().some(p => p.id === projectId)) return fail(404, 'Project not found.');
      if (!this.deps.getRoadmapTask) return fail(503, 'Roadmap host is unavailable.');
      const found = await this.deps.getRoadmapTask(projectId, taskId);
      if (!found.ok) return fail(found.status, found.error);
      return ok({
        projectId,
        roadmapTaskStartEnabled: this.isRoadmapTaskStartEnabled(),
        task: found.task,
      });
    }
    if (req.method !== 'POST' || (route !== '/v1/threads' && route !== '/v1/send' && route !== '/v1/roadmap/start')) {
      return fail(404, 'Unsupported operation.');
    }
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
    if (route === '/v1/roadmap/start' && !this.isRoadmapTaskStartEnabled()) {
      const msg = 'ChatGPT Dot dashboard roadmap task start is disabled. Enable it in Chudcode Settings > Remote Control.';
      this.auditRoadmapStart({
        requestId: typeof body.requestId === 'string' ? body.requestId.slice(0, 128) : undefined,
        projectId: typeof body.projectId === 'string' ? body.projectId.slice(0, 128) : undefined,
        taskId: typeof body.taskId === 'string' ? body.taskId.slice(0, 80) : undefined,
        model: typeof body.model === 'string' ? body.model.slice(0, 80) : undefined,
        effort: typeof body.effort === 'string' ? body.effort.slice(0, 40) : undefined,
        status: 'blocked',
        reason: 'roadmap_task_start_disabled',
      });
      return { status: 403, body: { ok: false, status: 'blocked', reason: 'roadmap_task_start_disabled', message: msg, error: msg } };
    }
    const key = body.requestId;
    if (typeof key !== 'string' || !idPattern.test(key)) return fail(400, 'A unique requestId is required.');
    const hash = crypto.createHash('sha256').update(route + '\n' + buffer.toString('utf8')).digest('hex');
    const existing = this.requests.get(key);
    if (existing) {
      if (existing.hash !== hash) {
        if (route === '/v1/roadmap/start') {
          this.auditRoadmapStart({
            requestId: key,
            projectId: typeof body.projectId === 'string' ? body.projectId.slice(0, 128) : undefined,
            taskId: typeof body.taskId === 'string' ? body.taskId.slice(0, 80) : undefined,
            status: 'rejected',
            reason: 'request_id_conflict',
          });
        }
        return fail(409, 'requestId already used for a different operation.');
      }
      const cached = await existing.result;
      if (route === '/v1/roadmap/start') {
        const cachedStatus = cached.body.status;
        this.auditRoadmapStart({
          requestId: key,
          projectId: typeof cached.body.projectId === 'string' ? cached.body.projectId : undefined,
          taskId: typeof cached.body.taskId === 'string' ? cached.body.taskId : undefined,
          model: typeof cached.body.model === 'string' ? cached.body.model : undefined,
          effort: typeof cached.body.effort === 'string' ? cached.body.effort : undefined,
          status:
            cachedStatus === 'started' || cachedStatus === 'blocked' || cachedStatus === 'confirmation_required'
              ? cachedStatus
              : 'rejected',
          reason: typeof cached.body.reason === 'string' ? cached.body.reason : undefined,
          sessionId: typeof cached.body.sessionId === 'string' ? cached.body.sessionId : undefined,
          replayed: true,
        });
      }
      return cached;
    }
    // Do not evict receipts during this bridge lifetime: a retry must not start another turn.
    if (this.requests.size >= 1000) return fail(429, 'Request receipt limit reached; turn the bridge off and on to renew it.');
    const result = Promise.resolve().then(() => {
      if (!this.desired || !this.deps.enabled()) return fail(403, 'ChatGPT Dot local control is disabled.');
      if (route === '/v1/threads') return this.create(body);
      if (route === '/v1/send') return this.send(body);
      return this.startRoadmapTask(body, key);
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
  private async startRoadmapTask(body: Record<string, unknown>, requestId: string): Promise<Result> {
    const reject = (status: number, reason: string, message: string, extra: Record<string, unknown> = {}): Result => {
      this.auditRoadmapStart({
        requestId,
        projectId: typeof body.projectId === 'string' ? body.projectId.slice(0, 128) : undefined,
        taskId: typeof body.taskId === 'string' ? body.taskId.slice(0, 80) : undefined,
        model: typeof body.model === 'string' ? body.model.slice(0, 80) : undefined,
        effort: typeof body.effort === 'string' ? body.effort.slice(0, 40) : undefined,
        status: status === 403 ? 'blocked' : 'rejected',
        reason,
      });
      return {
        status,
        body: { ok: false, status: 'blocked', reason, message, error: message, ...extra },
      };
    };

    if (!this.isRoadmapTaskStartEnabled()) {
      return reject(
        403,
        'roadmap_task_start_disabled',
        'ChatGPT Dot dashboard roadmap task start is disabled. Enable it in Chudcode Settings > Remote Control.'
      );
    }
    if (!this.deps.startRoadmapTask) {
      return reject(503, 'roadmap_unavailable', 'Roadmap host is unavailable.');
    }

    for (const field of Object.keys(body)) {
      if (!ROADMAP_START_ALLOWED_KEYS.has(field)) {
        if (ROADMAP_START_FORBIDDEN_OVERRIDE_KEYS.has(field)) {
          return reject(
            400,
            'disallowed_override_field',
            `Field "${field}" is not allowed: force starts, confirmation overrides, and permission-mode changes are prohibited.`
          );
        }
        return reject(400, 'unsupported_field', `Unsupported field "${field}" in roadmap task start request.`);
      }
    }

    const { projectId, taskId, model, effort } = body;
    if (typeof projectId !== 'string' || !idPattern.test(projectId) || projectId === '__no_folder__') {
      return reject(400, 'invalid_project_id', 'An exact existing projectId is required.');
    }
    if (!this.deps.projects().some(p => p.id === projectId)) {
      return reject(404, 'unknown_project', 'Project not found.', { projectId });
    }
    if (typeof taskId !== 'string' || !roadmapTaskIdPattern.test(taskId)) {
      return reject(400, 'invalid_task_id', 'An exact roadmap taskId is required.', { projectId });
    }
    const resolvedModel = resolveRoadmapRouteKey(model);
    if (!resolvedModel) {
      return reject(
        400,
        'invalid_model',
        `Select a valid roadmap model (${Object.keys(roadmapRoutes).join(', ')}).`,
        { projectId, taskId }
      );
    }
    if (!isValidRoadmapEffortForModel(resolvedModel, effort)) {
      return reject(
        400,
        'invalid_effort',
        `Select a valid effort for ${resolvedModel} (${roadmapEffortLevels[resolvedModel].join(', ')}).`,
        { projectId, taskId, model: resolvedModel }
      );
    }

    const outcome = await this.deps.startRoadmapTask({
      requestId,
      projectId,
      taskId,
      model: resolvedModel,
      effort,
      actor: 'external:raiden',
    });

    this.auditRoadmapStart({
      requestId,
      projectId,
      taskId,
      model: outcome.model ?? resolvedModel,
      effort: outcome.effort ?? effort,
      status: outcome.status,
      reason: outcome.reason,
      sessionId: outcome.sessionId,
      replayed: false,
    });

    const httpStatus =
      outcome.ok && outcome.status === 'started'
        ? 200
        : outcome.reason === 'unknown_project' || outcome.reason === 'no_roadmap' || outcome.reason === 'task_not_found'
          ? 404
          : outcome.reason === 'invalid_model_or_effort'
            ? 400
            : 409;
    return { status: httpStatus, body: { ...outcome } };
  }
}
