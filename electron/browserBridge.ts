import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { session as electronSession, webContents, type WebContents } from 'electron';
import { DOTS_PARTITION } from './dotsPolicy';
import type { ChatFileAttachment, StreamEventPayload } from '../shared/types';

function tokensEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function isBlockedPrivateHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').trim().toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '0.0.0.0') {
    return true;
  }
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    const parts = h.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
    if (a === 169 && b === 254) return true; // link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
    return false;
  }
  if (ipVer === 6) {
    if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) {
      return true;
    }
    if (h.startsWith('::ffff:')) {
      return isBlockedPrivateHost(h.slice(7));
    }
    return false;
  }
  return false;
}

export class BrowserBridgeService {
  private readonly dataDir: string;
  private readonly broadcast: (ev: StreamEventPayload) => void;
  private readonly token: string;
  private server: http.Server | null = null;
  private port = 0;
  private guestWebContentsId: number | null = null;
  private guestWaiters: Array<(wc: WebContents) => void> = [];
  private mcpConfigPath: string | null = null;

  constructor(dataDir: string, broadcast: (ev: StreamEventPayload) => void) {
    this.dataDir = dataDir;
    this.broadcast = broadcast;
    this.token = crypto.randomBytes(24).toString('hex');
  }

  async start(): Promise<void> {
    if (this.server) return;

    await new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        this.server = srv;
        resolve();
      });
    });

    this.writeMcpConfig();
  }

  stop(): void {
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
    }
  }

  getBaseUrl(): string {
    return this.port ? `http://127.0.0.1:${this.port}` : '';
  }

  getToken(): string {
    return this.token;
  }

  getMcpConfigPath(): string | null {
    return this.mcpConfigPath && fs.existsSync(this.mcpConfigPath) ? this.mcpConfigPath : null;
  }

  getMcpScriptPath(): string {
    return path.join(__dirname, 'browserMcp.cjs');
  }

  private writeMcpConfig(): void {
    const scriptPath = this.getMcpScriptPath();
    if (!fs.existsSync(scriptPath) || !this.port) return;
    const cfg = {
      mcpServers: {
        'chud-browser': {
          command: process.execPath,
          args: [scriptPath],
          env: {
            ELECTRON_RUN_AS_NODE: '1',
            CHUD_BROWSER_URL: this.getBaseUrl(),
            CHUD_BROWSER_TOKEN: this.token,
          },
        },
      },
    };
    const outPath = path.join(this.dataDir, 'browser-mcp.json');
    try {
      fs.writeFileSync(outPath, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
      this.mcpConfigPath = outPath;
    } catch {
      this.mcpConfigPath = null;
    }
  }

  registerGuest(webContentsId: number | null): void {
    if (webContentsId !== null) {
      // Only an actual <webview> guest may be driven by agent tools (never the app window or Dots view).
      try {
        const cand = typeof webContentsId === 'number' ? webContents.fromId(webContentsId) : null;
        if (!cand || cand.isDestroyed() || cand.getType() !== 'webview') return;
        if (cand.session === electronSession.fromPartition(DOTS_PARTITION)) return;
      } catch {
        return;
      }
    }
    this.guestWebContentsId = webContentsId;
    if (webContentsId !== null) {
      const wc = this.getGuest();
      if (wc) {
        const waiters = this.guestWaiters.splice(0);
        for (const w of waiters) w(wc);
      }
    }
  }

  private getGuest(): WebContents | null {
    if (this.guestWebContentsId === null) return null;
    try {
      const wc = webContents.fromId(this.guestWebContentsId);
      if (wc && !wc.isDestroyed()) return wc;
    } catch {
      // ignore
    }
    this.guestWebContentsId = null;
    return null;
  }

  private async ensureGuest(openUrl?: string): Promise<WebContents> {
    const existing = this.getGuest();
    if (existing) {
      this.broadcast({ type: 'browser-open', browserUrl: openUrl });
      return existing;
    }
    this.broadcast({ type: 'browser-open', browserUrl: openUrl });
    return new Promise<WebContents>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.guestWaiters = this.guestWaiters.filter((w) => w !== onReady);
        reject(new Error('In-app browser did not initialize in time.'));
      }, 6000);
      const onReady = (wc: WebContents) => {
        clearTimeout(timer);
        resolve(wc);
      };
      this.guestWaiters.push(onReady);
    });
  }

  async navigate(rawUrl: string): Promise<{ url: string; title: string }> {
    let url = (rawUrl || '').trim();
    if (!url) throw new Error('URL is required.');
    if (!/^https?:\/\//i.test(url)) {
      url = `https://${url}`;
    }
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Only http:// and https:// URLs are allowed.');
    }
    if (isBlockedPrivateHost(parsed.hostname)) {
      throw new Error('Navigation to local or private network addresses is blocked for agent tools.');
    }

    this.broadcast({ type: 'browser-activity', browserAction: `Navigating to ${parsed.hostname}...`, browserUrl: url });
    const guest = await this.ensureGuest(url);

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        guest.removeListener('did-finish-load', finish);
        guest.removeListener('did-fail-load', finish);
        resolve();
      };
      const timer = setTimeout(finish, 14_000);
      guest.once('did-finish-load', finish);
      guest.once('did-fail-load', finish);
      void guest.loadURL(url).catch(finish);
    });

    // Small settle delay for SPAs to paint initial content
    await new Promise((r) => setTimeout(r, 450));
    this.broadcast({ type: 'browser-activity', browserAction: '' });
    return {
      url: guest.getURL(),
      title: guest.getTitle(),
    };
  }

  async readPage(maxChars = 14_000): Promise<{
    url: string;
    title: string;
    text: string;
    links: { text: string; href: string }[];
  }> {
    const guest = this.getGuest();
    if (!guest) {
      throw new Error('In-app browser is not open yet. Call chud_browser_navigate first.');
    }
    this.broadcast({ type: 'browser-activity', browserAction: 'Reading page content...' });
    try {
      const cap = Math.max(1000, Math.min(40_000, Number(maxChars) || 14_000));
      const result = (await guest.executeJavaScript(
        `(() => {
          const text = (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${cap});
          const links = Array.from(document.querySelectorAll('a[href]'))
            .map(a => ({ text: (a.innerText || a.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 90), href: a.href }))
            .filter(l => l.href && (l.href.startsWith('http://') || l.href.startsWith('https://')) && l.text)
            .slice(0, 60);
          return { url: location.href, title: document.title, text, links };
        })()`,
        true
      )) as { url: string; title: string; text: string; links: { text: string; href: string }[] };
      return result;
    } finally {
      this.broadcast({ type: 'browser-activity', browserAction: '' });
    }
  }

  async click(selector?: string, text?: string): Promise<{ ok: boolean; clicked?: string; url: string }> {
    const guest = this.getGuest();
    if (!guest) throw new Error('In-app browser is not open yet.');
    this.broadcast({ type: 'browser-activity', browserAction: `Clicking ${text || selector || 'element'}...` });
    try {
      const res = (await guest.executeJavaScript(
        `((sel, txt) => {
          let el = null;
          if (sel) {
            try { el = document.querySelector(sel); } catch {}
          }
          if (!el && txt) {
            const needle = txt.trim().toLowerCase();
            const candidates = Array.from(document.querySelectorAll('a, button, [role="button"], input[type="submit"], input[type="button"]'));
            el = candidates.find(c => ((c.innerText || c.value || c.getAttribute('aria-label') || '').trim().toLowerCase()) === needle)
              || candidates.find(c => ((c.innerText || c.value || c.getAttribute('aria-label') || '').trim().toLowerCase()).includes(needle));
          }
          if (!el) return { ok: false };
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          el.click();
          return { ok: true, clicked: (el.innerText || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 80) };
        })(${JSON.stringify(selector || '')}, ${JSON.stringify(text || '')})`,
        true
      )) as { ok: boolean; clicked?: string };
      await new Promise((r) => setTimeout(r, 400));
      return { ...res, url: guest.getURL() };
    } finally {
      this.broadcast({ type: 'browser-activity', browserAction: '' });
    }
  }

  async type(text: string, selector?: string, submit = false): Promise<{ ok: boolean; url: string }> {
    const guest = this.getGuest();
    if (!guest) throw new Error('In-app browser is not open yet.');
    this.broadcast({ type: 'browser-activity', browserAction: 'Typing into page...' });
    try {
      const res = (await guest.executeJavaScript(
        `((sel, val, doSubmit) => {
          let el = sel ? document.querySelector(sel) : null;
          if (!el) el = document.activeElement;
          if (!el || !('value' in el)) {
            el = document.querySelector('input[type="search"], input[type="text"], input:not([type]), textarea');
          }
          if (!el) return { ok: false };
          el.focus();
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, val);
          else el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          if (doSubmit) {
            if (el.form && typeof el.form.requestSubmit === 'function') {
              el.form.requestSubmit();
            } else {
              el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
              el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
            }
          }
          return { ok: true };
        })(${JSON.stringify(selector || '')}, ${JSON.stringify(text || '')}, ${JSON.stringify(Boolean(submit))})`,
        true
      )) as { ok: boolean };
      if (submit) await new Promise((r) => setTimeout(r, 600));
      return { ...res, url: guest.getURL() };
    } finally {
      this.broadcast({ type: 'browser-activity', browserAction: '' });
    }
  }

  async scroll(direction: 'up' | 'down' | 'top' | 'bottom', amount = 650): Promise<{ ok: boolean; y: number }> {
    const guest = this.getGuest();
    if (!guest) throw new Error('In-app browser is not open yet.');
    const px = Math.max(100, Math.min(5000, Number(amount) || 650));
    const y = (await guest.executeJavaScript(
      `(() => {
        const dir = ${JSON.stringify(direction)};
        if (dir === 'top') window.scrollTo(0, 0);
        else if (dir === 'bottom') window.scrollTo(0, document.body.scrollHeight);
        else if (dir === 'up') window.scrollBy(0, -${px});
        else window.scrollBy(0, ${px});
        return Math.round(window.scrollY);
      })()`,
      true
    )) as number;
    return { ok: true, y };
  }

  async captureScreenshot(withDataUrl = false): Promise<{
    path: string;
    name: string;
    url: string;
    title: string;
    size: number;
    dataUrl?: string;
  }> {
    const guest = this.getGuest();
    if (!guest) throw new Error('In-app browser is not open yet.');
    this.broadcast({ type: 'browser-activity', browserAction: 'Capturing screenshot...' });
    try {
      const img = await guest.capturePage();
      const png = img.toPNG();
      const dir = path.join(this.dataDir, 'attachments');
      fs.mkdirSync(dir, { recursive: true });
      const name = `browser-${Date.now()}.png`;
      const fullPath = path.join(dir, name);
      fs.writeFileSync(fullPath, png);
      return {
        path: fullPath,
        name,
        url: guest.getURL(),
        title: guest.getTitle(),
        size: png.length,
        dataUrl: withDataUrl ? `data:image/png;base64,${png.toString('base64')}` : undefined,
      };
    } finally {
      this.broadcast({ type: 'browser-activity', browserAction: '' });
    }
  }

  async captureToAttachment(): Promise<ChatFileAttachment | null> {
    try {
      const snap = await this.captureScreenshot(true);
      return {
        path: snap.path,
        name: snap.name,
        size: snap.size,
        isImage: true,
        previewDataUrl: snap.dataUrl,
      };
    } catch {
      return null;
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden Host header' }));
      return;
    }

    const auth = req.headers.authorization || '';
    const providedToken = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    if (!tokensEqual(providedToken, this.token)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
      return;
    }

    let rawBody = '';
    for await (const chunk of req) {
      rawBody += chunk.toString('utf8');
      if (rawBody.length > 256_000) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Request body too large' }));
        req.destroy();
        return;
      }
    }

    let body: Record<string, unknown> = {};
    try {
      body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
      return;
    }

    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    try {
      const route = req.url || '';
      if (route === '/navigate') {
        const result = await this.navigate(String(body.url || ''));
        return send(200, { ok: true, ...result });
      }
      if (route === '/read') {
        const result = await this.readPage(Number(body.maxChars || 14_000));
        return send(200, { ok: true, ...result });
      }
      if (route === '/click') {
        const result = await this.click(
          typeof body.selector === 'string' ? body.selector : undefined,
          typeof body.text === 'string' ? body.text : undefined
        );
        return send(200, result);
      }
      if (route === '/type') {
        const result = await this.type(
          String(body.text || ''),
          typeof body.selector === 'string' ? body.selector : undefined,
          Boolean(body.submit)
        );
        return send(200, result);
      }
      if (route === '/scroll') {
        const dir = (body.direction as 'up' | 'down' | 'top' | 'bottom') || 'down';
        const result = await this.scroll(dir, Number(body.amount || 650));
        return send(200, result);
      }
      if (route === '/screenshot') {
        const snap = await this.captureScreenshot();
        return send(200, {
          ok: true,
          path: snap.path,
          url: snap.url,
          title: snap.title,
          size: snap.size,
        });
      }
      return send(404, { ok: false, error: `Unknown route: ${route}` });
    } catch (err) {
      return send(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
}
