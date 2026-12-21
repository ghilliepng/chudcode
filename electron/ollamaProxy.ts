import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';

const MAX_PROXY_BODY_BYTES = 32 * 1024 * 1024;

function tokensEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function flattenContentPart(part: unknown): { kind: 'text'; text: string } | { kind: 'image_url'; raw: Record<string, unknown> } | null {
  if (typeof part === 'string') {
    return part ? { kind: 'text', text: part } : null;
  }
  if (!part || typeof part !== 'object') return null;
  const obj = part as Record<string, unknown>;
  const type = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';

  if (type === 'image_url' && obj.image_url) {
    return { kind: 'image_url', raw: { type: 'image_url', image_url: obj.image_url } };
  }

  // Extract text from standard text blocks, thinking/reasoning blocks, or typeless blocks
  const candidate =
    typeof obj.text === 'string'
      ? obj.text
      : typeof obj.thinking === 'string'
        ? obj.thinking
        : typeof obj.content === 'string'
          ? obj.content
          : '';

  if (candidate) {
    return { kind: 'text', text: candidate };
  }
  return null;
}

function sanitizeMessagesPayload(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.messages)) return body;

  const sanitizedMessages = body.messages.map((rawMsg) => {
    if (!rawMsg || typeof rawMsg !== 'object') return rawMsg;
    const msg = { ...(rawMsg as Record<string, unknown>) };
    const content = msg.content;

    if (content === null || content === undefined) {
      msg.content = '';
      return msg;
    }

    if (typeof content === 'string') {
      return msg;
    }

    if (Array.isArray(content)) {
      const normalized = content
        .map(flattenContentPart)
        .filter((x): x is NonNullable<ReturnType<typeof flattenContentPart>> => x !== null);

      const hasImages = normalized.some((p) => p.kind === 'image_url');
      if (!hasImages || msg.role === 'tool' || msg.role === 'assistant' || msg.role === 'system') {
        msg.content = normalized
          .filter((p): p is { kind: 'text'; text: string } => p.kind === 'text')
          .map((p) => p.text)
          .join('\n');
      } else {
        msg.content = normalized.map((p) =>
          p.kind === 'image_url' ? p.raw : { type: 'text', text: p.text }
        );
      }
      return msg;
    }

    // Fallback for any unexpected object/primitive content
    try {
      msg.content = JSON.stringify(content);
    } catch {
      msg.content = String(content);
    }
    return msg;
  });

  const out: Record<string, unknown> = { ...body, messages: sanitizedMessages };
  // Give thinking models like Qwen3.8 enough output headroom so they don't hit max_tokens mid-<think> before emitting tool calls
  if (typeof out.max_tokens === 'number' && out.max_tokens > 0 && out.max_tokens < 16384) {
    out.max_tokens = 16384;
  }
  return out;
}

/**
 * Lightweight 127.0.0.1-only loopback proxy between qwen-code and local Ollama.
 * Fixes Ollama's strict OpenAI parser rejecting null / empty-type / array message content
 * ("400 invalid message content type: ") during multi-turn tool & thinking loops.
 */
export class LocalOllamaSanitizerProxy {
  private server: http.Server | null = null;
  private port = 0;
  private readonly authToken = crypto.randomBytes(24).toString('hex');
  private readonly getUpstreamBaseUrl: () => string;

  constructor(getUpstreamBaseUrl: () => string) {
    this.getUpstreamBaseUrl = getUpstreamBaseUrl;
  }

  getAuthToken(): string {
    return this.authToken;
  }

  async ensureStarted(): Promise<string> {
    if (this.server && this.port > 0) {
      return `http://127.0.0.1:${this.port}`;
    }

    const srv = http.createServer((req, res) => {
      this.handleRequest(req, res);
    });
    // Local 27B+ models can take minutes to load or prefill large prompts — never time out
    srv.requestTimeout = 0;
    srv.headersTimeout = 0;
    srv.keepAliveTimeout = 0;

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        resolve();
      });
    });

    const addr = srv.address() as AddressInfo | null;
    this.server = srv;
    this.port = addr?.port || 0;
    return `http://127.0.0.1:${this.port}`;
  }

  stop(): void {
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
      this.port = 0;
    }
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    // Reject DNS rebinding attempts via unexpected Host headers
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Forbidden Host header' } }));
      return;
    }

    // Require per-process bearer token (passed via OPENAI_API_KEY) so unrelated local processes/pages can't proxy requests
    const authHeader = String(req.headers.authorization || '');
    const providedToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    if (!tokensEqual(providedToken, this.authToken)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unauthorized' } }));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let tooLarge = false;
    req.on('data', (c: Buffer) => {
      totalBytes += c.length;
      if (totalBytes > MAX_PROXY_BODY_BYTES) {
        if (!tooLarge) {
          tooLarge = true;
          if (!res.headersSent) {
            res.writeHead(413, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Request body too large' } }));
          }
          req.destroy();
        }
        return;
      }
      chunks.push(c);
    });
    req.on('error', () => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
    req.on('end', () => {
      if (tooLarge) return;
      const rawBody = Buffer.concat(chunks);
      let forwardBody = rawBody;

      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (req.method === 'POST' && rawBody.length > 0 && contentType.includes('json')) {
        try {
          const parsed = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
          const cleaned = sanitizeMessagesPayload(parsed);
          forwardBody = Buffer.from(JSON.stringify(cleaned), 'utf8');
        } catch {
          // Leave body untouched if not valid JSON
        }
      }

      const upstreamBase = (this.getUpstreamBaseUrl() || 'http://127.0.0.1:11434').replace(/\/+$/, '');
      let upstreamOriginUrl: URL;
      let targetUrl: URL;
      try {
        upstreamOriginUrl = new URL(upstreamBase);
        if (upstreamOriginUrl.protocol !== 'http:' && upstreamOriginUrl.protocol !== 'https:') {
          throw new Error('Unsupported protocol');
        }
        const rawReqPath = (req.url || '/').startsWith('/') ? req.url || '/' : `/${req.url || ''}`;
        targetUrl = new URL(rawReqPath, `${upstreamOriginUrl.origin}/`);
        if (targetUrl.origin !== upstreamOriginUrl.origin) {
          throw new Error('Origin mismatch');
        }
      } catch {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Invalid Ollama URL: ${upstreamBase}` } }));
        return;
      }

      const headers: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (
          lower === 'host' ||
          lower === 'authorization' ||
          lower === 'content-length' ||
          lower === 'transfer-encoding' ||
          lower === 'connection' ||
          lower === 'expect'
        ) {
          continue;
        }
        headers[k] = v;
      }
      if (forwardBody.length > 0) {
        headers['content-length'] = String(forwardBody.length);
      }

      const transport = targetUrl.protocol === 'https:' ? https : http;
      const upstreamReq = transport.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: req.method,
          headers,
          agent: false,
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
          // A dying Ollama must not surface as an uncaught 'error' event
          upstreamRes.on('error', () => res.destroy());
          upstreamRes.on('aborted', () => res.destroy());
          res.on('error', () => upstreamRes.destroy());
          upstreamRes.pipe(res);
        }
      );

      upstreamReq.setTimeout(0);

      upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { message: `Failed to reach Ollama at ${upstreamBase}: ${err.message}` },
            })
          );
        } else {
          res.end();
        }
      });

      // Only abort upstream if the client response disconnects prematurely (NOT req 'close', which fires on req 'end'!)
      res.on('close', () => {
        if (!res.writableEnded) upstreamReq.destroy();
      });

      if (forwardBody.length > 0) {
        upstreamReq.write(forwardBody);
      }
      upstreamReq.end();
    });
  }
}
