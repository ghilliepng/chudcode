import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { WebSocketServer, WebSocket } from 'ws';
import QRCode from 'qrcode';
import { safeStorage } from 'electron';
import { DEFAULT_REMOTE_CONTROL, resolveThemeColors } from '../shared/pricing';
import { pickDraftModel } from '../shared/providerAvailability';
import { cleanSessionTitle } from '../shared/sessionTitle';
import { sessionOrderKey } from '../shared/sessionOrder';
import {
  E2E_MAX_SKEW_MS,
  E2E_NONCE_TTL_MS,
  PAIRING_TTL_MS,
  aad,
  b64uDecode,
  b64uEncode,
  bytesEqual,
  decodeText,
  deriveDeviceKeyBytes,
  exportPublicKey,
  generatePairingKeyPair,
  importDeviceKey,
  openEnvelope,
  pairingCode,
  pairingCommitment,
  randomBytes,
  randomId,
  encodeMeta,
  sealEnvelope,
  sealEnvelopeEncoded,
  type E2ERequestMeta,
  type E2EWsOpenMeta,
} from '../shared/e2e';
import type {
  ChatFileAttachment,
  ChudConnectAuthRequest,
  ChudConnectAuthResponse,
  ChudConnectSettings,
  ChudConnectStatus,
  ChudConnectTwoFactorEnableResponse,
  ChudConnectTwoFactorSetupResponse,
  ConfirmationDecision,
  CreateSessionRequest,
  RemoteClientInfo,
  RemoteControlMode,
  RemoteControlSettings,
  RemoteControlStatus,
  RemotePairedDevice,
  RemotePairRequestInfo,
  RemoteTunnelProvider,
  ProviderStatus,
  SendMessageRequest,
  Session,
  StreamEventPayload,
} from '../shared/types';
import type { LocalStore } from './store';
import type { CliRunner } from './cliRunner';
import type { UsageAnalyticsService } from './usageAnalytics';
import { getGitDiff, getGitInfo, listProjectCommands } from './gitService';
import { eventSessionId, sessionUpdateIntervalMs } from './sessionCoalescer';

/**
 * One session update shared by every phone: serialised (to the frame's meta bytes) the first time a
 * phone is ready to send it, then reused by the others. Each phone still seals it with its own key.
 */
interface SharedSessionFrame {
  session: Session;
  meta: Uint8Array | null;
}

const execFileAsync = promisify(execFile);

/** Stop writing to a phone's socket above this many unsent bytes (each frame may be a multi-MB session). */
const WS_HIGH_WATER_BYTES = 2 * 1024 * 1024;
/** Drop a phone whose socket stayed backed up this long; it reconnects and reloads its state. */
const WS_STALL_LIMIT_MS = 60_000;
/** Safety cap on queued non-session frames per phone. */
const MAX_OUTBOX_FRAMES = 500;

interface ConnectedClient {
  id: string;
  ws: WebSocket;
  deviceId: string;
  deviceLabel: string;
  ip: string;
  connectedAt: number;
  alive: boolean;
  key: CryptoKey;
  connNonce: string;
  sendSeq: number;
  recvSeq: number;
  sendChain: Promise<void>;
  recvChain: Promise<void>;
  /**
   * Outgoing frames, sent one at a time. A session appears at most once and is serialized with its
   * latest state when its turn comes, so a slow phone gets fewer, fresher updates instead of an
   * ever-growing backlog (each frame can carry a multi-MB session).
   */
  outbox: Array<{ kind: 'event'; payload: unknown } | { kind: 'session'; sessionId: string }>;
  latestSessions: Map<string, SharedSessionFrame>;
  pumping: boolean;
  /** When the socket buffer first stayed above the high-water mark (0 = not backed up). */
  backedUpSince: number;
}

interface PendingPair {
  pairId: string;
  deviceLabel: string;
  commit: Uint8Array;
  pcKeys: CryptoKeyPair;
  pcPub: Uint8Array;
  devicePub?: Uint8Array;
  deviceNonce?: Uint8Array;
  code?: string;
  status: 'awaiting_reveal' | 'pending' | 'approved' | 'denied';
  deviceId?: string;
  createdAt: number;
  expiresAt: number;
}

type ApiResult = {
  status: number;
  json?: unknown;
  binary?: { data: Buffer; mime: string };
};

const MAX_PENDING_PAIRS = 3;
const E2E_MAX_REQUEST_BYTES = 32 * 1024 * 1024;

// Allowlists for values the phone can pass through to the CLI runner (they end up as CLI argv).
const REMOTE_PROVIDERS = new Set(['claude', 'antigravity', 'gemini', 'ollama']);
const REMOTE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const REMOTE_PERMISSION_MODES = new Set(['auto', 'acceptEdits', 'manual', 'plan']);
// Model ids like "claude-opus-5-6[1m]", "qwen3:27b-q6_K", "hf.co/org/model:Q6". Never starts with "-"
// (would be parsed as a CLI flag) and never contains whitespace.
const REMOTE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+\-[\]]{0,159}$/;

function pickEnum<T extends string>(value: unknown, allowed: Set<string>): T | undefined {
  return typeof value === 'string' && allowed.has(value) ? (value as T) : undefined;
}

function pickModel(value: unknown): string | undefined {
  return typeof value === 'string' && REMOTE_MODEL_RE.test(value) ? value : undefined;
}

function cleanTitle(value: unknown): string | undefined {
  return cleanSessionTitle(value) || undefined;
}

/** Resolves symlinks/junctions so allowlist checks apply to the real target. */
function realPathOrNull(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);

/** Encrypts a device key at rest with Windows DPAPI (via Electron safeStorage) when available. */
function protectSecret(raw: Uint8Array): string {
  if (safeStorage.isEncryptionAvailable()) {
    return `dpapi:${safeStorage.encryptString(b64uEncode(raw)).toString('base64')}`;
  }
  if (process.platform === 'win32') {
    throw new Error('OS credential encryption (DPAPI) is unavailable; refusing to store device key in plaintext.');
  }
  return `raw:${b64uEncode(raw)}`;
}

function unprotectSecret(stored: string): Uint8Array | null {
  try {
    if (stored.startsWith('dpapi:')) {
      return b64uDecode(safeStorage.decryptString(Buffer.from(stored.slice(6), 'base64')));
    }
    if (stored.startsWith('raw:')) return b64uDecode(stored.slice(4));
  } catch {
    // ignore
  }
  return null;
}

/** Encrypts string tokens (Chud Connect auth token, pairing token) at rest via OS safeStorage. */
function protectStringSecret(plain: string): string {
  if (!plain) return '';
  if (plain.startsWith('dpapi:')) return plain;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return `dpapi:${safeStorage.encryptString(plain).toString('base64')}`;
    }
  } catch {
    // ignore
  }
  return plain;
}

function unprotectStringSecret(stored?: string): string {
  if (!stored) return '';
  if (!stored.startsWith('dpapi:')) return stored;
  try {
    return safeStorage.decryptString(Buffer.from(stored.slice(6), 'base64'));
  } catch {
    return '';
  }
}

/** Same rule as mainSecurity.isUncPath (kept local so this file has no main-process imports). */
function isUncPath(raw: string): boolean {
  const s = (raw || '').trim();
  if (/^[\\/]{2}/.test(s)) return true;
  if (process.platform === 'win32') {
    try {
      if (/^[\\/]{2}/.test(path.resolve(s))) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function isWithinRoot(candidate: string, root: string): boolean {
  const norm = (p: string) => {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const rel = path.relative(norm(root), norm(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function toNodeBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

function generateSecureToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function tokensEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseDeviceLabel(ua?: string): string {
  const s = (ua || '').trim();
  if (!s) return 'Mobile Device';
  const osLabel = /iPhone/i.test(s)
    ? 'iPhone'
    : /iPad/i.test(s)
      ? 'iPad'
      : /Android/i.test(s)
        ? 'Android'
        : /Windows/i.test(s)
          ? 'Windows'
          : /Macintosh|Mac OS/i.test(s)
            ? 'Mac'
            : /Linux/i.test(s)
              ? 'Linux'
              : 'Device';
  const browser = /Edg\//i.test(s)
    ? 'Edge'
    : /CriOS|Chrome\//i.test(s)
      ? 'Chrome'
      : /Firefox\//i.test(s)
        ? 'Firefox'
        : /Safari\//i.test(s)
          ? 'Safari'
          : '';
  return browser ? `${osLabel} · ${browser}` : osLabel;
}

function detectLanIpv4(): string | null {
  const nets = os.networkInterfaces();
  const scored: { ip: string; score: number }[] = [];

  for (const [ifaceName, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    const lower = ifaceName.toLowerCase();
    const isVirtual =
      lower.includes('vethernet') ||
      lower.includes('wsl') ||
      lower.includes('hyper-v') ||
      lower.includes('virtualbox') ||
      lower.includes('vmware') ||
      lower.includes('docker') ||
      lower.includes('tailscale') ||
      lower.includes('zerotier') ||
      lower.includes('loopback');

    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const ip = addr.address;
      if (ip.startsWith('169.254.')) continue; // link-local

      let score = 0;
      if (!isVirtual) score += 100;
      if (lower.includes('wi-fi') || lower.includes('wifi') || lower.includes('wlan')) score += 40;
      else if (lower.includes('ethernet') || lower.includes('eth')) score += 30;

      if (ip.startsWith('192.168.')) score += 25;
      else if (ip.startsWith('10.')) score += 20;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) score += 15;

      scored.push({ ip, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.ip || null;
}

function findExecutable(names: string[], extraPaths: string[]): string | null {
  for (const p of extraPaths) {
    if (p && fs.existsSync(p)) return p;
  }
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function detectTunnelTools(): { cloudflared: string | null; tailscale: string | null } {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

  const cloudflared = findExecutable(
    ['cloudflared.exe', 'cloudflared'],
    [
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
      path.join(home, '.local', 'bin', 'cloudflared.exe'),
    ]
  );

  const tailscale = findExecutable(
    ['tailscale.exe', 'tailscale'],
    [
      'C:\\Program Files\\Tailscale\\tailscale.exe',
      path.join(localAppData, 'Tailscale', 'tailscale.exe'),
    ]
  );

  return { cloudflared, tailscale };
}

function trimSessionForList(s: Session, includeFullMessages: boolean): Session {
  if (includeFullMessages) return s;
  if (s.messages.length === 0 && s.lastMessagePreview) {
    return {
      ...s,
      messages: [
        {
          id: s.lastMessagePreview.id,
          role: s.lastMessagePreview.role,
          content: s.lastMessagePreview.content,
          timestamp: s.lastMessagePreview.timestamp,
          ...(s.lastMessagePreview.isError ? { isError: true } : {}),
        },
      ],
    };
  }
  const tail = s.messages.slice(-1);
  return {
    ...s,
    messages: tail.map((m) => ({
      ...m,
      content: (m.content || '').slice(0, 280),
      thinking: undefined,
      tools: undefined,
      blocks: undefined,
    })),
  };
}

export class RemoteControlService {
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private tunnelProc: ChildProcess | null = null;
  private activeTailscaleFunnelPort: number | null = null;
  private clients = new Map<string, ConnectedClient>();
  private boundPort = 0;
  private boundHost = '127.0.0.1';
  private lanIp: string | null = null;
  private tunnelUrl: string | null = null;
  private tunnelState: RemoteControlStatus['tunnelState'] = 'off';
  private tunnelMessage: string | undefined;
  private lastError: string | undefined;
  private qrCache: { url: string; dataUrl: string } | null = null;
  private syncChain: Promise<void> = Promise.resolve();
  /** Session updates waiting for phones, coalesced like the window's (same size-based interval). */
  private sessionThrottle = new Map<string, { timer: NodeJS.Timeout | null; latest: Session }>();
  private connectHeartbeatTimer: NodeJS.Timeout | null = null;
  private connectSynced = false;
  private connectLastSyncedAt: number | undefined;
  private connectError: string | undefined;
  private pendingPairs = new Map<string, PendingPair>();
  private deviceKeyCache = new Map<string, CryptoKey>();
  private seenNonces = new Map<string, number>();
  private lastSeenPersisted = new Map<string, number>();

  constructor(
    private readonly store: LocalStore,
    private readonly runner: CliRunner,
    private readonly emitDesktop: (event: StreamEventPayload) => void,
    private readonly staticDirOverride?: string,
    private readonly analytics?: UsageAnalyticsService,
    private readonly providers?: { getStatuses: () => Promise<ProviderStatus[]> }
  ) {}

  private getConfig(): RemoteControlSettings {
    const raw = this.store.getSettings().remoteControl;
    return {
      ...DEFAULT_REMOTE_CONTROL,
      ...(raw || {}),
    };
  }

  private getPlainToken(): string {
    return unprotectStringSecret(this.getConfig().token);
  }

  private getPlainConnectAuthToken(): string {
    return unprotectStringSecret(this.getConfig().connect?.authToken);
  }

  /** Upgrades any legacy plaintext tokens in state.json to DPAPI-encrypted storage. */
  private migratePlaintextTokens(): void {
    if (!safeStorage.isEncryptionAvailable()) return;
    const cfg = this.getConfig();
    let changed = false;
    const nextCfg: RemoteControlSettings = { ...cfg };
    if (cfg.token && !cfg.token.startsWith('dpapi:')) {
      nextCfg.token = protectStringSecret(cfg.token);
      changed = true;
    }
    if (cfg.connect?.authToken && !cfg.connect.authToken.startsWith('dpapi:')) {
      nextCfg.connect = {
        ...cfg.connect,
        authToken: protectStringSecret(cfg.connect.authToken),
      };
      changed = true;
    }
    if (changed) {
      this.store.updateSettings({ remoteControl: nextCfg });
    }
  }

  private ensureToken(): string {
    const cfg = this.getConfig();
    const existing = unprotectStringSecret(cfg.token);
    if (existing && existing.length >= 24) {
      if (cfg.token && !cfg.token.startsWith('dpapi:')) {
        this.migratePlaintextTokens();
      }
      return existing;
    }
    const token = generateSecureToken();
    this.store.updateSettings({
      remoteControl: {
        ...cfg,
        token: protectStringSecret(token),
      },
    });
    return token;
  }

  private resolveMobileDistDir(): string {
    if (this.staticDirOverride) return this.staticDirOverride;
    const candidates = [
      path.join(__dirname, '..', 'dist-mobile'),
      path.join(process.cwd(), 'dist-mobile'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(path.join(c, 'index.html'))) return c;
    }
    return candidates[0];
  }

  syncConfig(): Promise<RemoteControlStatus> {
    this.syncChain = this.syncChain
      .then(() => this.applyConfigInternal())
      .catch((err) => {
        this.lastError = err instanceof Error ? err.message : String(err);
      });
    return this.syncChain.then(() => this.getStatus());
  }

  private async applyConfigInternal(): Promise<void> {
    this.migratePlaintextTokens();
    const cfg = this.getConfig();
    this.lastError = undefined;

    if (!cfg.enabled) {
      await this.stopInternal();
      await this.notifyStatusChanged();
      return;
    }

    this.ensureToken();
    // Chud Connect-only mode: bind strictly to localhost and expose only via authenticated Cloudflare tunnel
    const desiredHost = '127.0.0.1';
    const desiredPort = cfg.port || DEFAULT_REMOTE_CONTROL.port;

    const needsRestart =
      !this.server ||
      this.boundHost !== desiredHost ||
      (this.boundPort !== desiredPort && Math.abs(this.boundPort - desiredPort) > 10);

    if (needsRestart) {
      await this.stopHttpServer();
      await this.startHttpServer(desiredHost, desiredPort);
    }

    this.lanIp = detectLanIpv4();

    if (!this.tunnelProc || this.tunnelState === 'off' || this.tunnelState === 'error' || this.tunnelState === 'missing_binary') {
      await this.startTunnel('cloudflared', this.boundPort);
    } else if (this.tunnelUrl) {
      this.ensureConnectHeartbeat();
      void this.pushConnectHeartbeat();
    }

    await this.notifyStatusChanged();
  }

  private async startHttpServer(host: string, basePort: number): Promise<void> {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    const server = http.createServer((req, res) => {
      this.handleHttpRequest(req, res).catch(() => {
        try {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          }
          res.end();
        } catch {
          // ignore
        }
      });
    });

    server.on('upgrade', (req, socket, head) => {
      const reject = (line: string) => {
        try {
          socket.write(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`);
        } catch {
          // ignore
        }
        socket.destroy();
      };
      socket.on('error', () => socket.destroy());
      let urlObj: URL;
      try {
        // Fixed base: a malformed Host header must not throw inside this listener (would crash main).
        urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        reject('400 Bad Request');
        return;
      }
      if (!this.isAllowedHost(req)) {
        reject('421 Misdirected Request');
        return;
      }
      if (urlObj.pathname !== '/ws') {
        reject('404 Not Found');
        return;
      }
      void (async () => {
        const auth = await this.authorizeWsUpgrade(urlObj);
        if (!auth) {
          reject('401 Unauthorized');
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          this.handleWsConnection(ws, req, auth);
        });
      })().catch(() => reject('500 Internal Server Error'));
    });

    let boundPort = 0;
    for (let offset = 0; offset <= 10; offset++) {
      const tryPort = basePort + offset;
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: NodeJS.ErrnoException) => {
            server.off('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            server.off('error', onError);
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(tryPort, host);
        });
        boundPort = tryPort;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EADDRINUSE' || offset === 10) {
          throw err;
        }
      }
    }

    this.server = server;
    this.wss = wss;
    this.boundPort = boundPort;
    this.boundHost = host;

    this.heartbeatTimer = setInterval(() => {
      for (const client of Array.from(this.clients.values())) {
        if (!client.alive) {
          try {
            client.ws.terminate();
          } catch {
            // ignore
          }
          this.clients.delete(client.id);
          void this.notifyStatusChanged();
          continue;
        }
        client.alive = false;
        try {
          client.ws.ping();
        } catch {
          // ignore
        }
      }
    }, 25_000);
  }

  private async stopHttpServer(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const pending of this.sessionThrottle.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    this.sessionThrottle.clear();

    for (const client of Array.from(this.clients.values())) {
      try {
        client.ws.close(1001, 'Remote Control stopped');
      } catch {
        // ignore
      }
    }
    this.clients.clear();

    if (this.wss) {
      try {
        this.wss.close();
      } catch {
        // ignore
      }
      this.wss = null;
    }

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
    this.boundPort = 0;
  }

  private async stopTunnel(): Promise<void> {
    if (this.tunnelProc) {
      const proc = this.tunnelProc;
      this.tunnelProc = null;
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    if (this.activeTailscaleFunnelPort) {
      const portToReset = this.activeTailscaleFunnelPort;
      this.activeTailscaleFunnelPort = null;
      const tools = detectTunnelTools();
      if (tools.tailscale) {
        await execFileAsync(tools.tailscale, ['funnel', `--https=443`, 'off'], {
          windowsHide: true,
          timeout: 5000,
        }).catch(() => {});
        void portToReset;
      }
    }
    this.tunnelUrl = null;
    this.tunnelState = 'off';
    this.tunnelMessage = undefined;
  }

  private async startTunnel(preferred: RemoteTunnelProvider, port: number): Promise<void> {
    await this.stopTunnel();
    const tools = detectTunnelTools();

    const useCloudflared =
      preferred === 'cloudflared' || (preferred === 'auto' && Boolean(tools.cloudflared));
    const useTailscale =
      !useCloudflared &&
      (preferred === 'tailscale' || (preferred === 'auto' && Boolean(tools.tailscale)));

    if (useCloudflared && tools.cloudflared) {
      this.tunnelState = 'starting';
      this.tunnelMessage = 'Starting Cloudflare quick tunnel...';
      void this.notifyStatusChanged();

      const proc = spawn(
        tools.cloudflared,
        ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      this.tunnelProc = proc;

      let settled = false;
      const onChunk = (buf: Buffer) => {
        const text = buf.toString('utf8');
        const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(text);
        if (match && this.tunnelProc === proc) {
          this.tunnelUrl = match[0];
          this.tunnelState = 'connected';
          this.tunnelMessage = 'Cloudflare Tunnel active (works over mobile data)';
          settled = true;
          this.ensureConnectHeartbeat();
          void this.pushConnectHeartbeat();
          void this.notifyStatusChanged();
        }
      };

      proc.stdout.on('data', onChunk);
      proc.stderr.on('data', onChunk);
      proc.on('error', (err) => {
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          this.tunnelUrl = null;
          this.tunnelState = 'error';
          this.tunnelMessage = `cloudflared failed: ${err.message}`;
          void this.notifyStatusChanged();
        }
      });
      proc.on('exit', (code) => {
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          this.tunnelUrl = null;
          if (!settled) {
            this.tunnelState = 'error';
            this.tunnelMessage = `cloudflared exited unexpectedly (code ${code ?? 'unknown'}).`;
          } else {
            this.tunnelState = 'off';
            this.tunnelMessage = 'Cloudflare tunnel disconnected.';
          }
          void this.notifyStatusChanged();
        }
      });
      return;
    }

    if (useTailscale && tools.tailscale) {
      this.tunnelState = 'starting';
      this.tunnelMessage = 'Checking Tailscale status...';
      void this.notifyStatusChanged();

      try {
        const { stdout } = await execFileAsync(tools.tailscale, ['status', '--json'], {
          windowsHide: true,
          timeout: 6000,
        });
        const status = JSON.parse(stdout) as {
          BackendState?: string;
          Self?: { DNSName?: string; TailscaleIPs?: string[] };
        };
        if (status.BackendState !== 'Running') {
          this.tunnelState = 'error';
          this.tunnelMessage = `Tailscale is installed but not running (${status.BackendState || 'stopped'}).`;
          return;
        }
        const dnsName = (status.Self?.DNSName || '').replace(/\.$/, '');
        const tsIp = (status.Self?.TailscaleIPs || []).find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip));

        if (dnsName) {
          try {
            await execFileAsync(tools.tailscale, ['funnel', '--bg', `http://127.0.0.1:${port}`], {
              windowsHide: true,
              timeout: 8000,
            });
            this.activeTailscaleFunnelPort = port;
            this.tunnelUrl = `https://${dnsName}`;
            this.tunnelState = 'connected';
            this.tunnelMessage = 'Tailscale Funnel active (HTTPS over mobile data)';
            return;
          } catch {
            // Fall back to private Tailnet address when Funnel isn't enabled on the tailnet
          }
        }

        if (tsIp) {
          // Bind only to the Tailscale interface (not 0.0.0.0, which would also expose the server on
          // the LAN / public Wi-Fi).
          await this.stopHttpServer();
          await this.startHttpServer(tsIp, port);
          this.tunnelUrl = `http://${tsIp}:${this.boundPort}`;
          this.tunnelState = 'connected';
          this.tunnelMessage = 'Tailscale private mesh active (keep Tailscale on your phone)';
          return;
        }

        this.tunnelState = 'error';
        this.tunnelMessage = 'Could not read Tailscale address. Ensure Tailscale is signed in.';
      } catch (err) {
        this.tunnelState = 'error';
        this.tunnelMessage = `Tailscale error: ${err instanceof Error ? err.message : String(err)}`;
      }
      return;
    }

    this.tunnelState = 'missing_binary';
    this.tunnelMessage =
      preferred === 'tailscale'
        ? 'Tailscale not found. Install via: winget install Tailscale.Tailscale'
        : 'No tunnel tool found. Install Cloudflare Tunnel: winget install Cloudflare.cloudflared';
  }

  private async stopInternal(): Promise<void> {
    this.stopConnectHeartbeat();
    await this.pushConnectOffline();
    await this.stopTunnel();
    await this.stopHttpServer();
  }

  async stop(): Promise<void> {
    await this.stopInternal();
  }

  private extractRequestToken(req: http.IncomingMessage, urlObj: URL): string {
    const auth = req.headers.authorization || '';
    if (auth.toLowerCase().startsWith('bearer ')) {
      return auth.slice(7).trim();
    }
    const headerToken = req.headers['x-chud-token'];
    if (typeof headerToken === 'string' && headerToken.trim()) {
      return headerToken.trim();
    }
    void urlObj;
    return '';
  }

  private isAuthorized(req: http.IncomingMessage, urlObj: URL): boolean {
    const expected = this.getPlainToken();
    if (!expected) return false;
    const provided = this.extractRequestToken(req, urlObj);
    return tokensEqual(provided, expected);
  }

  /**
   * DNS-rebinding guard: only answer requests addressed to this server's real names (loopback, the
   * live tunnel hostname, the Tailscale address). A rebinding page's Host is the attacker's domain.
   */
  private isAllowedHost(req: http.IncomingMessage): boolean {
    const raw = String(req.headers.host || '').trim().toLowerCase();
    if (!raw) return false;
    let hostname: string;
    try {
      hostname = new URL(`http://${raw}`).hostname;
    } catch {
      return false;
    }
    if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]') return true;
    // Quick-tunnel names rotate on every cloudflared restart; requests can arrive before we've parsed
    // the new URL from cloudflared's output, so accept the whole (Cloudflare-controlled) namespace.
    if (hostname.endsWith('.trycloudflare.com')) return true;
    if (hostname.endsWith('.ts.net')) return true;
    if (this.tunnelUrl) {
      try {
        if (new URL(this.tunnelUrl).hostname.toLowerCase() === hostname) return true;
      } catch {
        // ignore
      }
    }
    if (this.boundHost !== '127.0.0.1' && hostname === this.boundHost) return true;
    return false;
  }

  private isAllowedCorsOrigin(origin: string): boolean {
    try {
      const parsed = new URL(origin);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
      ) {
        return true;
      }
      const configuredConnect = this.normalizeServerUrl(this.getConfig().connect?.serverUrl || '');
      if (configuredConnect) {
        const connOrigin = new URL(configuredConnect).origin;
        if (parsed.origin === connOrigin) return true;
      }
      if (this.tunnelUrl) {
        const tOrigin = new URL(this.tunnelUrl).origin;
        if (parsed.origin === tOrigin) return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  private getCorsHeaders(req?: http.IncomingMessage): Record<string, string> {
    const origin = req?.headers.origin;
    if (!origin || !this.isAllowedCorsOrigin(origin)) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Chud-Token, X-Chud-Device',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    req?: http.IncomingMessage
  ): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...this.getCorsHeaders(req),
    });
    res.end(body);
  }

  private async readJsonBody(
    req: http.IncomingMessage,
    maxBytes = 2 * 1024 * 1024
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          reject(new Error('Request body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (chunks.length === 0) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        } catch {
          reject(new Error('Invalid JSON body'));
        }
      });
      req.on('error', reject);
    });
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let urlObj: URL;
    let pathname: string;
    try {
      urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      pathname = decodeURIComponent(urlObj.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    if (!this.isAllowedHost(req)) {
      req.resume();
      res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Misdirected Request');
      return;
    }
    const method = (req.method || 'GET').toUpperCase();

    // API endpoints. Plain bearer-token access is limited to pairing; everything else must be
    // end-to-end encrypted with a key only paired phones hold.
    if (pathname.startsWith('/api/')) {
      for (const [k, v] of Object.entries(this.getCorsHeaders(req))) {
        res.setHeader(k, v);
      }
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (pathname === '/api/e2e' && method === 'POST') {
        await this.handleE2ERequest(req, res);
        return;
      }
      if (pathname.startsWith('/api/pair/')) {
        if (!this.isAuthorized(req, urlObj)) {
          this.sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid or missing pairing token' });
          return;
        }
        await this.handlePairingRequest(req, res, method, pathname);
        return;
      }
      this.sendJson(res, 401, {
        ok: false,
        code: 'e2e_required',
        error: 'This PC only accepts end-to-end encrypted requests from paired phones.',
      });
      return;
    }

    // Serve Mobile PWA static assets
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }

    const mobileDir = this.resolveMobileDistDir();
    const mobileRoot = path.resolve(mobileDir);
    const cleanRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const resolved = path.resolve(mobileRoot, cleanRel);

    // Prevent path traversal (including sibling prefix bypasses) outside dist-mobile/
    if (!isWithinRoot(resolved, mobileRoot)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    let fileToServe = resolved;
    if (!fs.existsSync(fileToServe) || !fs.statSync(fileToServe).isFile()) {
      // SPA fallback to index.html for client routes
      fileToServe = path.join(mobileRoot, 'index.html');
    }

    if (!fs.existsSync(fileToServe)) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Chud Code Mobile PWA bundle not built yet. Run npm run build.');
      return;
    }

    const ext = path.extname(fileToServe).toLowerCase();
    const mime = STATIC_MIME[ext] || 'application/octet-stream';
    const isImmutable = pathname.startsWith('/assets/');
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': isImmutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    if (method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(fileToServe).pipe(res);
  }

  /**
   * Phones can only attach files they uploaded through /api/attachments. Without this, a phone could
   * reference any path on the PC, which then lands in session history and unlocks it for /api/image.
   */
  private sanitizeRemoteAttachments(raw: unknown): ChatFileAttachment[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const dir = path.resolve(this.store.getDataDir(), 'attachments');
    const realDir = realPathOrNull(dir) || dir;
    const out: ChatFileAttachment[] = [];
    for (const item of raw.slice(0, 20)) {
      if (!item || typeof item !== 'object') continue;
      const p = (item as { path?: unknown }).path;
      if (typeof p !== 'string' || !p || isUncPath(p)) continue;
      const resolved = path.resolve(p);
      const real = realPathOrNull(resolved);
      if (!real || !isWithinRoot(resolved, dir) || !isWithinRoot(real, realDir)) continue;
      let size = 0;
      try {
        const st = fs.statSync(real);
        if (!st.isFile()) continue;
        size = st.size;
      } catch {
        continue;
      }
      out.push({
        path: resolved,
        name: path.basename(resolved),
        size,
        isImage: IMAGE_EXTS.has(path.extname(resolved).toLowerCase()),
      });
    }
    return out.length > 0 ? out : undefined;
  }

  /** Dispatches a decrypted API call. Only reachable through the end-to-end encrypted channel. */
  private async routeApi(
    method: string,
    pathname: string,
    urlObj: URL,
    reqBody: Record<string, unknown>
  ): Promise<ApiResult> {
    const json = (status: number, payload: unknown): ApiResult => ({ status, json: payload });
    try {
      if (method === 'GET' && pathname === '/api/health') {
        return json(200, {
          ok: true,
          mode: this.getConfig().mode,
          port: this.boundPort,
        });
      }

      if (method === 'GET' && pathname === '/api/state') {
        const snap = this.store.getSnapshot();
        const sortedSessions = [...snap.sessions].sort((a, b) => sessionOrderKey(b) - sessionOrderKey(a));
        const recentIds = new Set(sortedSessions.slice(0, 6).map((s) => s.id));
        const [providerStatuses, ollamaModels] = await Promise.all([
          (this.providers ? this.providers.getStatuses() : this.runner.getProviderStatuses()).catch(() => [] as ProviderStatus[]),
          this.runner.getOllamaModels().catch(() => []),
        ]);
        const themeColors = resolveThemeColors(snap.settings);
        const draftModel = pickDraftModel({
          statuses: providerStatuses,
          lastUsed: { provider: snap.settings.lastUsedProvider || 'claude', model: snap.settings.lastUsedModel || 'claude-opus-5-6' },
          recent: [],
        });
        return json(200, {
          ok: true,
          projects: snap.projects,
          sessions: sortedSessions.map((s) => {
            const full = recentIds.has(s.id) || s.status === 'running';
            const target = full ? this.store.getSession(s.id) || s : s;
            return trimSessionForList(target, full);
          }),
          providerStatuses,
          ollamaModels,
          pendingConfirmations: this.runner.getPendingConfirmations(),
          theme: themeColors,
          defaults: {
            provider: draftModel.provider,
            model: draftModel.model,
            effort: snap.settings.lastUsedEffort || 'high',
            permissionMode: snap.settings.lastUsedPermissionMode || 'auto',
          },
        });
      }

      if (method === 'GET' && pathname === '/api/usage') {
        const usage = this.analytics
          ? await this.analytics
              .getAnalytics({
                timeframe: '90d',
                providerFilter: 'all',
                projectFilter: 'all',
              })
              .catch(() => null)
          : null;
        return json(200, { ok: true, usage });
      }

      if (method === 'GET' && pathname === '/api/commands') {
        const projectId = urlObj.searchParams.get('projectId') || '';
        const proj = projectId ? this.store.getProject(projectId) : undefined;
        const commands = listProjectCommands(proj?.path);
        return json(200, { ok: true, commands });
      }

      if (method === 'POST' && pathname === '/api/attachments') {
        const body = reqBody;
        const rawName = String(body.name || 'mobile-upload.png');
        const rawBase64 = String(body.base64Data || '').replace(/^data:[^;]+;base64,/i, '');
        if (!rawBase64) {
          return json(400, { ok: false, error: 'Missing attachment data' });
        }
        const buf = Buffer.from(rawBase64, 'base64');
        if (buf.length === 0 || buf.length > 15 * 1024 * 1024) {
          return json(400, { ok: false, error: 'Attachment must be between 1 B and 15 MB' });
        }
        const dir = path.join(this.store.getDataDir(), 'attachments');
        fs.mkdirSync(dir, { recursive: true });
        const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'upload.png';
        const finalPath = path.join(
          dir,
          `${Date.now()}-${crypto.randomUUID().slice(0, 6)}-${safeName}`
        );
        fs.writeFileSync(finalPath, buf);
        const ext = path.extname(finalPath).toLowerCase();
        const isImage = IMAGE_EXTS.has(ext);
        const attachment: ChatFileAttachment = {
          path: finalPath,
          name: path.basename(finalPath),
          size: buf.length,
          isImage,
        };
        return json(201, { ok: true, attachment });
      }

      if (method === 'GET' && pathname === '/api/image') {
        const targetPath = (urlObj.searchParams.get('path') || '').trim();
        if (!targetPath || isUncPath(targetPath)) {
          return json(404, { ok: false, error: 'Image not found' });
        }
        // Check the real target so a symlink/junction inside a project can't point elsewhere on disk.
        const resolvedImg = realPathOrNull(path.resolve(targetPath));
        if (!resolvedImg || isUncPath(resolvedImg)) {
          return json(404, { ok: false, error: 'Image not found' });
        }
        const snap = this.store.getSnapshot();
        const withinRealRoot = (root: string) => {
          const r = path.resolve(root);
          return isWithinRoot(resolvedImg, realPathOrNull(r) || r);
        };
        const allowedImage =
          withinRealRoot(path.join(this.store.getDataDir(), 'attachments')) ||
          withinRealRoot(path.join(os.homedir(), '.gemini')) ||
          snap.projects.some((p) => p.path && withinRealRoot(p.path)) ||
          snap.sessions.some((s) => {
            const want = path.resolve(targetPath).toLowerCase();
            if (s.messagesLoaded === false) {
              return (s.attachmentPaths || []).some((p) => path.resolve(p).toLowerCase() === want);
            }
            return s.messages.some((m) =>
              m.attachments?.some((a) => a.path && path.resolve(a.path).toLowerCase() === want)
            );
          });
        if (!allowedImage) {
          return json(403, { ok: false, error: 'Image outside workspace is not accessible' });
        }
        const ext = path.extname(resolvedImg).toLowerCase();
        const imageMime: Record<string, string> = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.gif': 'image/gif',
          '.bmp': 'image/bmp',
          '.svg': 'image/svg+xml',
        };
        const mime = imageMime[ext];
        if (!mime || !fs.existsSync(resolvedImg)) {
          return json(404, { ok: false, error: 'Image not found' });
        }
        const stat = fs.statSync(resolvedImg);
        if (!stat.isFile() || stat.size > 20 * 1024 * 1024) {
          return json(400, { ok: false, error: 'Image unavailable or too large' });
        }
        return { status: 200, binary: { data: fs.readFileSync(resolvedImg), mime } };
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && sessionMatch) {
        const session = this.store.getSession(sessionMatch[1]);
        if (!session) {
          return json(404, { ok: false, error: 'Session not found' });
        }
        return json(200, {
          ok: true,
          session,
          pendingConfirmation: this.runner.getPendingConfirmationForSession(session.id),
        });
      }

      if (method === 'PATCH' && sessionMatch) {
        const sid = sessionMatch[1];
        const body = reqBody;
        let updated: Session | null = this.store.getSession(sid) || null;
        if (!updated) {
          return json(404, { ok: false, error: 'Session not found' });
        }
        const title = cleanTitle(body.title);
        if (title) {
          updated = this.store.renameSession(sid, title) || updated;
        }
        const cfgPatch: Partial<Pick<Session, 'provider' | 'model' | 'effort' | 'permissionMode'>> = {};
        const provider = pickEnum<Session['provider']>(body.provider, REMOTE_PROVIDERS);
        const model = pickModel(body.model);
        const effort = pickEnum<Session['effort']>(body.effort, REMOTE_EFFORTS);
        const permissionMode = pickEnum<Session['permissionMode']>(body.permissionMode, REMOTE_PERMISSION_MODES);
        if (provider) cfgPatch.provider = provider;
        if (model) cfgPatch.model = model;
        if (effort) cfgPatch.effort = effort;
        if (permissionMode) cfgPatch.permissionMode = permissionMode;
        if (Object.keys(cfgPatch).length > 0) {
          updated = this.store.updateSessionConfig(sid, cfgPatch) || updated;
        }
        this.emitDesktop({ type: 'session-updated', session: updated });
        return json(200, { ok: true, session: updated });
      }

      if (method === 'DELETE' && sessionMatch) {
        const sid = sessionMatch[1];
        // Stop every session the delete cascades to, not only the root (AUDIT-PLAN 0.9).
        for (const id of this.store.getDeleteCascade(sid)) this.runner.stopSession(id);
        this.store.deleteSession(sid);
        return json(200, { ok: true });
      }

      if (method === 'POST' && pathname === '/api/sessions') {
        const body = reqBody as Partial<Record<keyof CreateSessionRequest, unknown>>;
        const projectId =
          typeof body.projectId === 'string' && body.projectId ? body.projectId.slice(0, 128) : '__no_folder__';
        const created = this.store.createSession({
          projectId,
          parentId: typeof body.parentId === 'string' ? body.parentId.slice(0, 128) : undefined,
          title: cleanTitle(body.title),
          provider: pickEnum<Session['provider']>(body.provider, REMOTE_PROVIDERS) || 'claude',
          model: pickModel(body.model) || 'claude-opus-5-6',
          effort: pickEnum<Session['effort']>(body.effort, REMOTE_EFFORTS) || 'high',
          permissionMode:
            pickEnum<Session['permissionMode']>(body.permissionMode, REMOTE_PERMISSION_MODES) || 'auto',
          subagentRole: cleanTitle(body.subagentRole),
        });
        this.emitDesktop({ type: 'session-created', session: created });
        return json(201, { ok: true, session: created });
      }

      const sendMatch = /^\/api\/sessions\/([^/]+)\/send$/.exec(pathname);
      if (method === 'POST' && sendMatch) {
        const body = reqBody;
        const sendReq: SendMessageRequest = {
          sessionId: sendMatch[1],
          prompt: typeof body.prompt === 'string' ? body.prompt : '',
          attachments: this.sanitizeRemoteAttachments(body.attachments),
          provider: pickEnum<Session['provider']>(body.provider, REMOTE_PROVIDERS),
          model: pickModel(body.model),
          effort: pickEnum<Session['effort']>(body.effort, REMOTE_EFFORTS),
          permissionMode: pickEnum<Session['permissionMode']>(
            body.permissionMode,
            REMOTE_PERMISSION_MODES
          ),
        };
        const result = await this.runner.sendMessage(sendReq);
        return json(result.ok ? 200 : 400, result);
      }

      const stopMatch = /^\/api\/sessions\/([^/]+)\/stop$/.exec(pathname);
      if (method === 'POST' && stopMatch) {
        this.runner.interruptSession(stopMatch[1]);
        return json(200, { ok: true });
      }

      const compactMatch = /^\/api\/sessions\/([^/]+)\/compact$/.exec(pathname);
      if (method === 'POST' && compactMatch) {
        const sess = this.store.getSession(compactMatch[1]);
        if (!sess) {
          return json(404, { ok: false, error: 'Session not found' });
        }
        const cmd = sess.provider === 'ollama' ? '/compress' : '/compact';
        const result = await this.runner.sendMessage({ sessionId: sess.id, prompt: cmd });
        return json(result.ok ? 200 : 400, result);
      }

      const clearMatch = /^\/api\/sessions\/([^/]+)\/clear$/.exec(pathname);
      if (method === 'POST' && clearMatch) {
        const sid = clearMatch[1];
        this.runner.stopSession(sid);
        const updated = this.store.clearSessionMessages(sid);
        if (!updated) {
          return json(404, { ok: false, error: 'Session not found' });
        }
        this.emitDesktop({ type: 'session-updated', session: updated });
        return json(200, { ok: true, session: updated });
      }

      const confirmMatch = /^\/api\/sessions\/([^/]+)\/confirm$/.exec(pathname);
      if (method === 'POST' && confirmMatch) {
        const body = reqBody;
        const decision: ConfirmationDecision = {
          requestId: String(body.requestId || ''),
          sessionId: confirmMatch[1],
          action: (body.action as ConfirmationDecision['action']) || 'deny',
          feedback: typeof body.feedback === 'string' ? body.feedback : undefined,
          answers:
            body.answers && typeof body.answers === 'object'
              ? (body.answers as Record<string, string>)
              : undefined,
          acpOptionId: typeof body.acpOptionId === 'string' ? body.acpOptionId : undefined,
        };
        const result = this.runner.respondConfirmation(decision);
        return json(result.ok ? 200 : 404, result);
      }

      if (method === 'GET' && pathname === '/api/git/info') {
        const projectId = urlObj.searchParams.get('projectId') || '';
        const proj = this.store.getProject(projectId);
        if (!proj) {
          return json(404, { ok: false, error: 'Project not found' });
        }
        const git = await getGitInfo(proj.path);
        return json(200, { ok: true, git });
      }

      if (method === 'GET' && pathname === '/api/git/diff') {
        const projectId = urlObj.searchParams.get('projectId') || '';
        const file = urlObj.searchParams.get('file') || undefined;
        const proj = this.store.getProject(projectId);
        if (!proj) {
          return json(404, { ok: false, error: 'Project not found' });
        }
        const diff = await getGitDiff(proj.path, file);
        return json(200, { ok: true, diff });
      }

      return json(404, { ok: false, error: 'Not found' });
    } catch (err) {
      return json(500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          reject(new Error('Request body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  // -------------------------------------------------------------------------------------------
  // End-to-end encryption: paired devices, replay protection, encrypted request handling
  // -------------------------------------------------------------------------------------------

  private ensurePcId(): string {
    const cfg = this.getConfig();
    if (cfg.pcId) return cfg.pcId;
    const pcId = randomId(12);
    this.store.updateSettings({ remoteControl: { ...cfg, pcId } });
    return pcId;
  }

  private getPairedDevices(): RemotePairedDevice[] {
    return this.getConfig().pairedDevices || [];
  }

  private async getDeviceKey(deviceId: string): Promise<CryptoKey | null> {
    const cached = this.deviceKeyCache.get(deviceId);
    if (cached) return cached;
    const dev = this.getPairedDevices().find((d) => d.id === deviceId);
    if (!dev) return null;
    const raw = unprotectSecret(dev.key);
    if (!raw || raw.length !== 32) return null;
    const key = await importDeviceKey(raw);
    raw.fill(0);
    this.deviceKeyCache.set(deviceId, key);
    return key;
  }

  /** Rejects stale timestamps and any nonce seen before (prevents replaying captured requests). */
  private checkFreshness(deviceId: string, ts: unknown, nonce: unknown): 'ok' | 'skew' | 'replay' | 'bad' {
    if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 64) return 'bad';
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return 'bad';
    const now = Date.now();
    if (Math.abs(now - ts) > E2E_MAX_SKEW_MS) return 'skew';
    if (this.seenNonces.size > 20_000) {
      for (const [k, exp] of this.seenNonces) if (exp < now) this.seenNonces.delete(k);
    }
    const k = `${deviceId}:${nonce}`;
    const exp = this.seenNonces.get(k);
    if (exp && exp > now) return 'replay';
    this.seenNonces.set(k, now + E2E_NONCE_TTL_MS);
    return 'ok';
  }

  private touchDevice(deviceId: string): void {
    const now = Date.now();
    const last = this.lastSeenPersisted.get(deviceId) || 0;
    if (now - last < 5 * 60 * 1000) return;
    this.lastSeenPersisted.set(deviceId, now);
    const cfg = this.getConfig();
    const devices = (cfg.pairedDevices || []).map((d) => (d.id === deviceId ? { ...d, lastSeenAt: now } : d));
    this.store.updateSettings({ remoteControl: { ...cfg, pairedDevices: devices } });
  }

  private async handleE2ERequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const deviceId = String(req.headers['x-chud-device'] || '').trim();
    const key = deviceId && deviceId.length <= 64 ? await this.getDeviceKey(deviceId) : null;
    if (!key) {
      req.resume();
      this.sendJson(res, 401, { ok: false, code: 'unpaired', error: 'This phone is not paired with this PC.' });
      return;
    }

    let raw: Buffer;
    try {
      raw = await this.readRawBody(req, E2E_MAX_REQUEST_BYTES);
    } catch {
      this.sendJson(res, 413, { ok: false, error: 'Request too large' });
      return;
    }

    let opened: { meta: E2ERequestMeta; body: Uint8Array };
    try {
      opened = await openEnvelope<E2ERequestMeta>(key, aad.request(deviceId), raw);
    } catch {
      // Wrong key (e.g. phone kept a key from an old pairing) or tampered ciphertext.
      this.sendJson(res, 401, { ok: false, code: 'unpaired', error: 'Could not decrypt request. Pair this phone again.' });
      return;
    }

    const meta = opened.meta;
    let result: ApiResult;
    const fresh = this.checkFreshness(deviceId, meta?.ts, meta?.n);
    if (fresh === 'bad' || typeof meta.m !== 'string' || typeof meta.p !== 'string' || !meta.p.startsWith('/api/')) {
      this.sendJson(res, 400, { ok: false, error: 'Malformed encrypted request' });
      return;
    } else if (fresh === 'skew') {
      result = {
        status: 409,
        json: { ok: false, code: 'clock_skew', error: 'Phone and PC clocks differ by more than 5 minutes.' },
      };
    } else if (fresh === 'replay') {
      result = { status: 409, json: { ok: false, code: 'replay', error: 'Duplicate request rejected.' } };
    } else {
      let innerUrl: URL | null = null;
      let innerPath = '';
      try {
        innerUrl = new URL(meta.p, 'http://e2e.local');
        innerPath = decodeURIComponent(innerUrl.pathname);
      } catch {
        innerUrl = null;
      }
      let body: Record<string, unknown> = {};
      let badBody = false;
      if (opened.body.length > 0) {
        try {
          const parsed = JSON.parse(decodeText(opened.body)) as unknown;
          if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
        } catch {
          badBody = true;
        }
      }
      if (!innerUrl) {
        result = { status: 400, json: { ok: false, error: 'Malformed request path' } };
      } else if (badBody) {
        result = { status: 400, json: { ok: false, error: 'Invalid JSON body' } };
      } else if (innerPath.startsWith('/api/pair/') || innerPath === '/api/e2e') {
        result = { status: 404, json: { ok: false, error: 'Not found' } };
      } else {
        result = await this.routeApi(meta.m.toUpperCase(), innerPath, innerUrl, body);
      }
      this.touchDevice(deviceId);
    }

    const respBody = result.binary
      ? result.binary.data
      : Buffer.from(JSON.stringify(result.json ?? {}), 'utf8');
    const sealed = await sealEnvelope(
      key,
      aad.response(deviceId, meta.n),
      {
        s: result.status,
        t: result.binary ? result.binary.mime : 'application/json',
        serverTime: Date.now(),
      },
      respBody
    );
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(toNodeBuffer(sealed));
  }

  private async authorizeWsUpgrade(
    urlObj: URL
  ): Promise<{ deviceId: string; key: CryptoKey; connNonce: string } | null> {
    const deviceId = (urlObj.searchParams.get('d') || '').trim();
    const blob = (urlObj.searchParams.get('a') || '').trim();
    if (!deviceId || deviceId.length > 64 || !blob || blob.length > 4096) return null;
    const key = await this.getDeviceKey(deviceId);
    if (!key) return null;
    try {
      const { meta } = await openEnvelope<E2EWsOpenMeta>(key, aad.wsOpen(deviceId), b64uDecode(blob));
      if (this.checkFreshness(deviceId, meta.ts, meta.n) !== 'ok') return null;
      this.touchDevice(deviceId);
      return { deviceId, key, connNonce: meta.n };
    } catch {
      return null;
    }
  }

  private sendToClient(client: ConnectedClient, payload: unknown): void {
    if (client.ws.readyState !== WebSocket.OPEN) return; // closing/dropped: nothing more to queue
    if (client.outbox.length >= MAX_OUTBOX_FRAMES) {
      // A phone this far behind is not reading; drop it (it reconnects and reloads /api/state).
      this.dropBackedUpClient(client, 'outbox full');
      return;
    }
    client.outbox.push({ kind: 'event', payload });
    void this.pumpClient(client);
  }

  /** Queue a session update for one phone; replaces an unsent update for the same session. */
  private sendSessionToClient(client: ConnectedClient, frame: SharedSessionFrame): void {
    if (client.ws.readyState !== WebSocket.OPEN) return;
    if (!client.latestSessions.has(frame.session.id)) client.outbox.push({ kind: 'session', sessionId: frame.session.id });
    client.latestSessions.set(frame.session.id, frame);
    void this.pumpClient(client);
  }

  /** Hand a session's latest state to every connected phone (one shared frame). */
  private sendSessionToAll(session: Session): void {
    const frame: SharedSessionFrame = { session, meta: null };
    for (const client of Array.from(this.clients.values())) this.sendSessionToClient(client, frame);
  }

  /** Send a session's coalesced update now (before an event about that session). */
  private flushSessionThrottle(sessionId: string): void {
    const pending = this.sessionThrottle.get(sessionId);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.sessionThrottle.delete(sessionId);
    this.sendSessionToAll(pending.latest);
  }

  private dropBackedUpClient(client: ConnectedClient, why: string): void {
    client.outbox = [];
    client.latestSessions.clear();
    try {
      client.ws.terminate();
    } catch {
      // ignore
    }
    console.warn(`[remote] dropped phone connection ${client.id} (${why})`);
  }

  /** Send queued frames one by one, waiting while the socket is backed up. Sole writer of sendSeq. */
  private async pumpClient(client: ConnectedClient): Promise<void> {
    if (client.pumping) return;
    client.pumping = true;
    try {
      while (client.outbox.length > 0) {
        if (client.ws.readyState !== WebSocket.OPEN) {
          client.outbox = [];
          client.latestSessions.clear();
          return;
        }
        if (client.ws.bufferedAmount > WS_HIGH_WATER_BYTES) {
          if (!client.backedUpSince) client.backedUpSince = Date.now();
          if (Date.now() - client.backedUpSince > WS_STALL_LIMIT_MS) {
            this.dropBackedUpClient(client, 'connection stalled');
            return;
          }
          await new Promise((r) => setTimeout(r, 100));
          continue;
        }
        client.backedUpSince = 0;
        const item = client.outbox.shift()!;
        let meta: Uint8Array;
        try {
          if (item.kind === 'session') {
            const frame = client.latestSessions.get(item.sessionId);
            client.latestSessions.delete(item.sessionId);
            if (!frame) continue;
            frame.meta ??= encodeMeta({ type: 'stream', event: { type: 'session-updated', session: frame.session } });
            meta = frame.meta;
          } else {
            meta = encodeMeta(item.payload);
          }
        } catch {
          continue; // can't be serialised: skip it; the next state update supersedes it
        }
        try {
          const seq = client.sendSeq++;
          const sealed = await sealEnvelopeEncoded(
            client.key,
            aad.wsFrame(client.deviceId, client.connNonce, 'down', seq),
            meta
          );
          if (client.ws.readyState !== WebSocket.OPEN) continue;
          await new Promise<void>((resolve) => client.ws.send(toNodeBuffer(sealed), () => resolve()));
        } catch {
          // a frame that fails to seal/send is skipped; the next state update supersedes it
        }
      }
    } finally {
      client.pumping = false;
    }
  }

  // -------------------------------------------------------------------------------------------
  // Pairing (gated by the Chud Connect pairing token AND an approval with matching codes on this PC)
  // -------------------------------------------------------------------------------------------

  private prunePairs(): void {
    const now = Date.now();
    for (const [id, p] of this.pendingPairs) {
      if (p.expiresAt < now) this.pendingPairs.delete(id);
    }
  }

  private async handlePairingRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    pathname: string
  ): Promise<void> {
    this.prunePairs();
    try {
      if (method === 'GET' && pathname === '/api/pair/info') {
        this.sendJson(res, 200, { ok: true, e2e: 1, pcId: this.ensurePcId(), name: os.hostname() });
        return;
      }

      if (method !== 'POST') {
        this.sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
      }
      const body = await this.readJsonBody(req, 16 * 1024);

      if (pathname === '/api/pair/start') {
        const active = Array.from(this.pendingPairs.values()).filter(
          (p) => p.status === 'awaiting_reveal' || p.status === 'pending'
        );
        if (active.length >= MAX_PENDING_PAIRS) {
          this.sendJson(res, 429, { ok: false, error: 'Too many pairing requests in progress. Try again shortly.' });
          return;
        }
        const commit = b64uDecode(String(body.commit || ''));
        if (commit.length !== 32) {
          this.sendJson(res, 400, { ok: false, error: 'Invalid pairing request' });
          return;
        }
        const label = String(body.label || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) ||
          parseDeviceLabel(req.headers['user-agent']);
        const pcKeys = await generatePairingKeyPair();
        const pcPub = await exportPublicKey(pcKeys.publicKey);
        const now = Date.now();
        const pair: PendingPair = {
          pairId: randomId(16),
          deviceLabel: label,
          commit,
          pcKeys,
          pcPub,
          status: 'awaiting_reveal',
          createdAt: now,
          expiresAt: now + PAIRING_TTL_MS,
        };
        this.pendingPairs.set(pair.pairId, pair);
        this.sendJson(res, 200, { ok: true, pairId: pair.pairId, pcPub: b64uEncode(pcPub) });
        return;
      }

      const pair = this.pendingPairs.get(String(body.pairId || ''));
      if (!pair) {
        this.sendJson(res, 404, { ok: false, status: 'expired', error: 'Pairing request expired. Start again.' });
        return;
      }

      if (pathname === '/api/pair/reveal') {
        if (pair.status !== 'awaiting_reveal') {
          this.sendJson(res, 409, { ok: false, error: 'Pairing request already revealed' });
          return;
        }
        const devicePub = b64uDecode(String(body.devicePub || ''));
        const deviceNonce = b64uDecode(String(body.deviceNonce || ''));
        const expected = await pairingCommitment(devicePub, deviceNonce);
        if (devicePub.length !== 65 || deviceNonce.length !== 32 || !bytesEqual(expected, pair.commit)) {
          this.pendingPairs.delete(pair.pairId);
          this.sendJson(res, 400, { ok: false, error: 'Pairing commitment mismatch' });
          return;
        }
        pair.devicePub = devicePub;
        pair.deviceNonce = deviceNonce;
        pair.code = await pairingCode(pair.pairId, pair.pcPub, devicePub, deviceNonce);
        pair.status = 'pending';
        this.sendJson(res, 200, { ok: true });
        await this.notifyStatusChanged();
        return;
      }

      if (pathname === '/api/pair/status') {
        this.sendJson(res, 200, {
          ok: true,
          status: pair.status,
          deviceId: pair.status === 'approved' ? pair.deviceId : undefined,
        });
        return;
      }

      this.sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      this.sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : 'Bad request' });
    }
  }

  async respondPairing(pairId: string, approve: boolean): Promise<RemoteControlStatus> {
    this.prunePairs();
    const pair = this.pendingPairs.get(pairId);
    if (pair && pair.status === 'pending' && pair.devicePub) {
      if (!approve) {
        pair.status = 'denied';
      } else {
        const keyBytes = await deriveDeviceKeyBytes(pair.pcKeys.privateKey, pair.devicePub, pair.pairId);
        const deviceId = randomId(12);
        const cfg = this.getConfig();
        const device: RemotePairedDevice = {
          id: deviceId,
          label: pair.deviceLabel,
          key: protectSecret(keyBytes),
          createdAt: Date.now(),
          lastSeenAt: Date.now(),
        };
        keyBytes.fill(0);
        this.store.updateSettings({
          remoteControl: { ...cfg, pairedDevices: [...(cfg.pairedDevices || []), device] },
        });
        pair.status = 'approved';
        pair.deviceId = deviceId;
        // Keep the approved entry briefly so the phone can collect its device id, then expire.
        pair.expiresAt = Math.min(pair.expiresAt, Date.now() + 60_000);
      }
    }
    const status = await this.getStatus();
    this.emitDesktop({ type: 'remote-status-changed', remoteStatus: status });
    return status;
  }

  async removePairedDevice(deviceId: string): Promise<RemoteControlStatus> {
    const cfg = this.getConfig();
    this.store.updateSettings({
      remoteControl: {
        ...cfg,
        pairedDevices: (cfg.pairedDevices || []).filter((d) => d.id !== deviceId),
      },
    });
    this.deviceKeyCache.delete(deviceId);
    for (const client of Array.from(this.clients.values())) {
      if (client.deviceId === deviceId) {
        try {
          client.ws.close(4003, 'Device removed');
        } catch {
          // ignore
        }
        this.clients.delete(client.id);
      }
    }
    const status = await this.getStatus();
    this.emitDesktop({ type: 'remote-status-changed', remoteStatus: status });
    return status;
  }

  private handleWsConnection(
    ws: WebSocket,
    req: http.IncomingMessage,
    auth: { deviceId: string; key: CryptoKey; connNonce: string }
  ): void {
    const id = crypto.randomUUID().slice(0, 8);
    const forwarded = req.headers['x-forwarded-for'];
    const rawIp =
      typeof forwarded === 'string' && forwarded.trim()
        ? forwarded.split(',')[0].trim()
        : req.socket.remoteAddress || 'unknown';
    const ip = rawIp.replace(/^::ffff:/, '');
    const paired = this.getPairedDevices().find((d) => d.id === auth.deviceId);
    const client: ConnectedClient = {
      id,
      ws,
      deviceId: auth.deviceId,
      deviceLabel: paired?.label || parseDeviceLabel(req.headers['user-agent']),
      ip,
      connectedAt: Date.now(),
      alive: true,
      key: auth.key,
      connNonce: auth.connNonce,
      sendSeq: 0,
      recvSeq: 0,
      sendChain: Promise.resolve(),
      recvChain: Promise.resolve(),
      outbox: [],
      latestSessions: new Map(),
      pumping: false,
      backedUpSince: 0,
    };

    this.clients.set(id, client);
    void this.notifyStatusChanged();

    this.sendToClient(client, {
      type: 'welcome',
      clientId: id,
      pendingConfirmations: this.runner.getPendingConfirmations(),
    });

    ws.on('pong', () => {
      client.alive = true;
    });

    ws.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
      client.alive = true;
      const data = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
      client.recvChain = client.recvChain.then(async () => {
        try {
          const seq = client.recvSeq++;
          const { meta } = await openEnvelope<{ type?: string }>(
            client.key,
            aad.wsFrame(client.deviceId, client.connNonce, 'up', seq),
            data
          );
          if (meta.type === 'ping') {
            this.sendToClient(client, { type: 'pong', ts: Date.now() });
          }
        } catch {
          // Unencrypted, tampered, replayed or reordered frame: drop the connection.
          try {
            ws.close(4004, 'Invalid encrypted frame');
          } catch {
            // ignore
          }
        }
      });
    });

    const cleanup = () => {
      if (this.clients.delete(id)) {
        void this.notifyStatusChanged();
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  private broadcastWs(payload: unknown): void {
    if (this.clients.size === 0) return;
    for (const client of Array.from(this.clients.values())) {
      this.sendToClient(client, payload);
    }
  }

  /**
   * Forward desktop stream events to connected mobile clients in real time.
   * High-frequency `session-updated` streaming bursts are coalesced per session, with the same
   * size-based interval as the window (50-300 ms).
   */
  forwardStreamEvent(event: StreamEventPayload): void {
    if (this.clients.size === 0) return;
    if (
      event.type === 'usage-updated' ||
      event.type === 'context-updated' ||
      event.type === 'browser-open' ||
      event.type === 'browser-activity' ||
      event.type === 'remote-status-changed' ||
      event.type === 'idle-compact-status' ||
      event.type === 'interrupted-chats'
    ) {
      return;
    }

    if (event.type === 'session-updated' && event.session) {
      const sid = event.session.id;
      const existing = this.sessionThrottle.get(sid);
      if (existing) {
        existing.latest = event.session;
        return;
      }
      const entry: { timer: NodeJS.Timeout | null; latest: Session } = {
        latest: event.session,
        timer: setTimeout(() => {
          this.sessionThrottle.delete(sid);
          this.sendSessionToAll(entry.latest);
        }, sessionUpdateIntervalMs(event.session)),
      };
      this.sessionThrottle.set(sid, entry);
      return;
    }

    // Send that session's queued update first, so the phone sees e.g. the final text before run-finished
    const sid = eventSessionId(event);
    if (sid) this.flushSessionThrottle(sid);

    this.broadcastWs({ type: 'stream', event });
  }

  async rotateToken(): Promise<RemoteControlStatus> {
    const cfg = this.getConfig();
    const nextToken = generateSecureToken();
    this.store.updateSettings({
      remoteControl: {
        ...cfg,
        token: protectStringSecret(nextToken),
      },
    });
    this.qrCache = null;
    // The token only gates new pairing requests; already-paired phones keep their own keys.

    const status = await this.getStatus();
    void this.pushConnectHeartbeat();
    this.emitDesktop({ type: 'remote-status-changed', remoteStatus: status });
    return status;
  }

  async disconnectClient(clientId: string): Promise<RemoteControlStatus> {
    const client = this.clients.get(clientId);
    if (client) {
      this.clients.delete(clientId);
      try {
        client.ws.close(4002, 'Disconnected by desktop');
      } catch {
        // ignore
      }
    }
    const status = await this.getStatus();
    this.emitDesktop({ type: 'remote-status-changed', remoteStatus: status });
    return status;
  }

  async disconnectAllClients(): Promise<RemoteControlStatus> {
    for (const client of Array.from(this.clients.values())) {
      try {
        client.ws.close(4002, 'Disconnected by desktop');
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    const status = await this.getStatus();
    this.emitDesktop({ type: 'remote-status-changed', remoteStatus: status });
    return status;
  }

  private normalizeServerUrl(raw: string): string {
    let cleaned = (raw || '').trim().replace(/\/+$/, '');
    if (cleaned && !/^https?:\/\//i.test(cleaned)) {
      cleaned = `https://${cleaned}`;
    }
    // Account tokens and the pairing token are sent to this server: refuse plain http except for a
    // local `wrangler dev` instance.
    if (/^http:\/\//i.test(cleaned)) {
      try {
        const host = new URL(cleaned).hostname;
        if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]') return '';
      } catch {
        return '';
      }
    }
    return cleaned;
  }

  private ensureConnectHeartbeat(): void {
    const conn = this.getConfig().connect;
    if (!this.getPlainConnectAuthToken() || !conn?.serverUrl) return;
    if (this.connectHeartbeatTimer) return;
    this.connectHeartbeatTimer = setInterval(() => {
      void this.pushConnectHeartbeat();
    }, 35_000);
  }

  private stopConnectHeartbeat(): void {
    if (this.connectHeartbeatTimer) {
      clearInterval(this.connectHeartbeatTimer);
      this.connectHeartbeatTimer = null;
    }
  }

  private async pushConnectHeartbeat(): Promise<void> {
    const cfg = this.getConfig();
    const conn = cfg.connect;
    const authToken = this.getPlainConnectAuthToken();
    if (!authToken || !conn?.serverUrl) return;
    const serverUrl = this.normalizeServerUrl(conn.serverUrl);
    if (!serverUrl) return;
    const machineId = conn.machineId || crypto.randomUUID();
    const machineName = conn.machineName || os.hostname() || 'My PC';
    if (!conn.machineId) {
      this.store.updateSettings({
        remoteControl: {
          ...cfg,
          connect: { ...conn, machineId, machineName },
        },
      });
    }

    const token = this.ensureToken();
    const liveUrl = this.tunnelUrl || '';
    try {
      const res = await fetch(`${serverUrl}/connect/machines/heartbeat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          machineId,
          name: machineName,
          platform: process.platform,
          tunnelUrl: liveUrl,
          remoteToken: token,
          online: Boolean(cfg.enabled && liveUrl),
        }),
      });
      if (res.status === 401) {
        this.connectSynced = false;
        this.connectError = 'Session expired. Sign in to Chud Connect again.';
        return;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        this.connectSynced = false;
        this.connectError = `Sync failed (${res.status})${text ? `: ${text.slice(0, 120)}` : ''}`;
        return;
      }
      this.connectSynced = Boolean(liveUrl);
      this.connectLastSyncedAt = Date.now();
      this.connectError = undefined;
    } catch (err) {
      this.connectSynced = false;
      this.connectError = err instanceof Error ? err.message : 'Chud Connect unreachable';
    }
  }

  private async pushConnectOffline(): Promise<void> {
    const conn = this.getConfig().connect;
    const authToken = this.getPlainConnectAuthToken();
    if (!authToken || !conn?.serverUrl || !conn.machineId) return;
    const serverUrl = this.normalizeServerUrl(conn.serverUrl);
    try {
      await fetch(`${serverUrl}/connect/machines/offline`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ machineId: conn.machineId }),
      });
    } catch {
      // ignore offline notify failure
    } finally {
      this.connectSynced = false;
    }
  }

  private async finalizeConnectSession(
    serverUrl: string,
    token: string,
    user: { email: string; displayName: string; totpEnabled?: boolean },
    machineNameHint?: string
  ): Promise<ChudConnectAuthResponse> {
    const cfg = this.getConfig();
    const machineId = cfg.connect?.machineId || crypto.randomUUID();
    const machineName = (machineNameHint || cfg.connect?.machineName || os.hostname() || 'My PC').trim();
    const nextConnect: ChudConnectSettings = {
      serverUrl,
      authToken: protectStringSecret(token),
      userEmail: user.email,
      displayName: user.displayName,
      totpEnabled: Boolean(user.totpEnabled),
      machineId,
      machineName,
    };
    this.store.updateSettings({
      remoteControl: {
        ...cfg,
        connect: nextConnect,
      },
    });
    this.qrCache = null;
    this.connectError = undefined;
    this.ensureConnectHeartbeat();
    await this.pushConnectHeartbeat();
    const status = await this.getStatus();
    this.emitDesktop({ type: 'remote-status-changed', remoteStatus: status });
    return { ok: true, status };
  }

  private async authenticateConnect(
    endpoint: '/connect/register' | '/connect/login',
    req: ChudConnectAuthRequest
  ): Promise<ChudConnectAuthResponse> {
    const serverUrl = this.normalizeServerUrl(req.serverUrl);
    if (!serverUrl) {
      return {
        ok: false,
        error: 'Enter your Chud Connect Worker URL using https:// (e.g. https://chud-connect.<you>.workers.dev).',
      };
    }
    try {
      const res = await fetch(`${serverUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: req.email.trim(),
          password: req.password,
          displayName: req.displayName?.trim() || undefined,
          inviteCode: req.inviteCode?.trim() || undefined,
          deviceLabel: `Desktop · ${os.hostname()}`,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        requiresTwoFactor?: boolean;
        challengeToken?: string;
        token?: string;
        user?: { email: string; displayName: string; totpEnabled?: boolean };
        error?: string;
      };
      if (res.ok && data.ok && data.requiresTwoFactor && data.challengeToken) {
        return {
          ok: true,
          requiresTwoFactor: true,
          challengeToken: data.challengeToken,
        };
      }
      if (!res.ok || !data.ok || !data.token || !data.user) {
        return { ok: false, error: data.error || `Request failed (${res.status})` };
      }

      return this.finalizeConnectSession(serverUrl, data.token, data.user, req.machineName);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not reach Chud Connect server.' };
    }
  }

  connectRegister(req: ChudConnectAuthRequest) {
    return this.authenticateConnect('/connect/register', req);
  }

  connectLogin(req: ChudConnectAuthRequest) {
    return this.authenticateConnect('/connect/login', req);
  }

  async connectVerify2fa(req: {
    serverUrl: string;
    challengeToken: string;
    code: string;
    machineName?: string;
  }): Promise<ChudConnectAuthResponse> {
    const serverUrl = this.normalizeServerUrl(req.serverUrl);
    if (!serverUrl) return { ok: false, error: 'Missing server URL.' };
    try {
      const res = await fetch(`${serverUrl}/connect/login/2fa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeToken: req.challengeToken,
          code: req.code.trim(),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        token?: string;
        user?: { email: string; displayName: string; totpEnabled?: boolean };
        error?: string;
      };
      if (!res.ok || !data.ok || !data.token || !data.user) {
        return { ok: false, error: data.error || `2FA verification failed (${res.status})` };
      }
      return this.finalizeConnectSession(serverUrl, data.token, data.user, req.machineName);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not reach Chud Connect server.' };
    }
  }

  async connectRevokeOtherSessions(): Promise<{ ok: boolean; revoked?: number; error?: string }> {
    const conn = this.getConfig().connect;
    const authToken = this.getPlainConnectAuthToken();
    if (!authToken || !conn?.serverUrl) return { ok: false, error: 'Sign in to Chud Connect first.' };
    try {
      const res = await fetch(`${this.normalizeServerUrl(conn.serverUrl)}/connect/sessions/revoke-others`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; revoked?: number; error?: string };
      if (!res.ok || !data.ok) return { ok: false, error: data.error || `Request failed (${res.status})` };
      return { ok: true, revoked: data.revoked ?? 0 };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not reach Chud Connect server.' };
    }
  }

  async connectSetup2fa(password: string, code?: string): Promise<ChudConnectTwoFactorSetupResponse> {
    const conn = this.getConfig().connect;
    const authToken = this.getPlainConnectAuthToken();
    if (!authToken || !conn?.serverUrl) {
      return { ok: false, error: 'Sign in to Chud Connect first.' };
    }
    const serverUrl = this.normalizeServerUrl(conn.serverUrl);
    try {
      const res = await fetch(`${serverUrl}/connect/2fa/setup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ password, code: code?.trim() || undefined }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        secret?: string;
        otpauthUri?: string;
        error?: string;
      };
      if (!res.ok || !data.ok || !data.secret || !data.otpauthUri) {
        return { ok: false, error: data.error || `2FA setup failed (${res.status})` };
      }
      let qrDataUrl: string | undefined;
      try {
        qrDataUrl = await QRCode.toDataURL(data.otpauthUri, {
          width: 220,
          margin: 1,
          color: { dark: '#f8fafc', light: '#0f131c' },
        });
      } catch {
        // ignore QR failure; secret still usable manually
      }
      return {
        ok: true,
        secret: data.secret,
        otpauthUri: data.otpauthUri,
        qrDataUrl,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not reach Chud Connect server.' };
    }
  }

  async connectEnable2fa(code: string): Promise<ChudConnectTwoFactorEnableResponse> {
    const cfg = this.getConfig();
    const conn = cfg.connect;
    const authToken = this.getPlainConnectAuthToken();
    if (!authToken || !conn?.serverUrl) {
      return { ok: false, error: 'Sign in to Chud Connect first.' };
    }
    const serverUrl = this.normalizeServerUrl(conn.serverUrl);
    try {
      const res = await fetch(`${serverUrl}/connect/2fa/enable`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ code: code.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        recoveryCodes?: string[];
        error?: string;
      };
      if (!res.ok || !data.ok) {
        return { ok: false, error: data.error || `Failed to enable 2FA (${res.status})` };
      }
      this.store.updateSettings({
        remoteControl: {
          ...cfg,
          connect: { ...conn, totpEnabled: true },
        },
      });
      const status = await this.getStatus();
      this.emitDesktop({ type: 'remote-status-changed', remoteStatus: status });
      return { ok: true, recoveryCodes: data.recoveryCodes || [], status };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not reach Chud Connect server.' };
    }
  }

  async connectDisable2fa(
    password: string,
    code: string
  ): Promise<{ ok: boolean; error?: string; status?: RemoteControlStatus }> {
    const cfg = this.getConfig();
    const conn = cfg.connect;
    const authToken = this.getPlainConnectAuthToken();
    if (!authToken || !conn?.serverUrl) {
      return { ok: false, error: 'Sign in to Chud Connect first.' };
    }
    const serverUrl = this.normalizeServerUrl(conn.serverUrl);
    try {
      const res = await fetch(`${serverUrl}/connect/2fa/disable`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ password, code: code.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        return { ok: false, error: data.error || `Failed to disable 2FA (${res.status})` };
      }
      this.store.updateSettings({
        remoteControl: {
          ...cfg,
          connect: { ...conn, totpEnabled: false },
        },
      });
      const status = await this.getStatus();
      this.emitDesktop({ type: 'remote-status-changed', remoteStatus: status });
      return { ok: true, status };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not reach Chud Connect server.' };
    }
  }

  async connectLogout(): Promise<RemoteControlStatus> {
    const cfg = this.getConfig();
    const conn = cfg.connect;
    const authToken = this.getPlainConnectAuthToken();
    this.stopConnectHeartbeat();
    await this.pushConnectOffline();
    if (authToken && conn?.serverUrl) {
      const serverUrl = this.normalizeServerUrl(conn.serverUrl);
      await fetch(`${serverUrl}/connect/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
      }).catch(() => {});
    }
    this.store.updateSettings({
      remoteControl: {
        ...cfg,
        connect: conn
          ? {
              serverUrl: conn.serverUrl,
              machineId: conn.machineId,
              machineName: conn.machineName,
            }
          : undefined,
      },
    });
    this.qrCache = null;
    this.connectSynced = false;
    this.connectLastSyncedAt = undefined;
    this.connectError = undefined;
    const status = await this.getStatus();
    this.emitDesktop({ type: 'remote-status-changed', remoteStatus: status });
    return status;
  }

  async connectSyncNow(): Promise<RemoteControlStatus> {
    this.ensureConnectHeartbeat();
    await this.pushConnectHeartbeat();
    const status = await this.getStatus();
    this.emitDesktop({ type: 'remote-status-changed', remoteStatus: status });
    return status;
  }

  private async notifyStatusChanged(): Promise<void> {
    const status = await this.getStatus();
    this.emitDesktop({ type: 'remote-status-changed', remoteStatus: status });
  }

  async getStatus(): Promise<RemoteControlStatus> {
    const cfg = this.getConfig();
    const running = Boolean(this.server && this.boundPort > 0);
    const localUrl = running ? `http://127.0.0.1:${this.boundPort}` : null;
    if (running && !this.lanIp) this.lanIp = detectLanIpv4();
    const lanUrl = running && this.lanIp ? `http://${this.lanIp}:${this.boundPort}` : null;
    const conn = cfg.connect;
    const signedInConnect = Boolean(this.getPlainConnectAuthToken() && conn?.serverUrl);
    const permanentConnectUrl = signedInConnect ? this.normalizeServerUrl(conn!.serverUrl) : null;
    const plainToken = this.getPlainToken();

    const activeUrl =
      permanentConnectUrl ||
      (cfg.mode === 'tunnel' && this.tunnelUrl ? this.tunnelUrl : lanUrl || localUrl);
    const pairingUrl = permanentConnectUrl
      ? permanentConnectUrl
      : running && activeUrl && plainToken
        ? `${activeUrl}/#token=${encodeURIComponent(plainToken)}`
        : null;

    let qrDataUrl: string | null = null;
    if (pairingUrl) {
      if (this.qrCache && this.qrCache.url === pairingUrl) {
        qrDataUrl = this.qrCache.dataUrl;
      } else {
        try {
          qrDataUrl = await QRCode.toDataURL(pairingUrl, {
            width: 240,
            margin: 1,
            color: { dark: '#f8fafc', light: '#0f131c' },
          });
          this.qrCache = { url: pairingUrl, dataUrl: qrDataUrl };
        } catch {
          qrDataUrl = null;
        }
      }
    }

    const clients: RemoteClientInfo[] = Array.from(this.clients.values())
      .map((c) => ({
        id: c.id,
        deviceId: c.deviceId,
        deviceLabel: c.deviceLabel,
        ip: c.ip,
        connectedAt: c.connectedAt,
      }))
      .sort((a, b) => b.connectedAt - a.connectedAt);

    this.prunePairs();
    const pairRequests: RemotePairRequestInfo[] = Array.from(this.pendingPairs.values())
      .filter((p) => p.status === 'pending' && p.code)
      .map((p) => ({
        pairId: p.pairId,
        deviceLabel: p.deviceLabel,
        code: p.code!,
        createdAt: p.createdAt,
        expiresAt: p.expiresAt,
      }));
    const pairedDevices = (cfg.pairedDevices || []).map((d) => ({
      id: d.id,
      label: d.label,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
    }));

    const connectStatus: ChudConnectStatus | undefined = conn
      ? {
          signedIn: signedInConnect,
          serverUrl: conn.serverUrl || '',
          userEmail: conn.userEmail,
          displayName: conn.displayName,
          totpEnabled: Boolean(conn.totpEnabled),
          machineId: conn.machineId,
          machineName: conn.machineName,
          synced: this.connectSynced && Boolean(this.tunnelUrl),
          lastSyncedAt: this.connectLastSyncedAt,
          error: this.connectError,
        }
      : undefined;

    return {
      enabled: cfg.enabled,
      running,
      mode: cfg.mode as RemoteControlMode,
      tunnelProvider: cfg.tunnelProvider,
      port: this.boundPort || cfg.port || DEFAULT_REMOTE_CONTROL.port,
      localUrl,
      lanUrl,
      tunnelUrl: this.tunnelUrl,
      activeUrl,
      pairingUrl,
      qrDataUrl,
      token: '',
      tunnelState: this.tunnelState,
      tunnelMessage: this.tunnelMessage,
      detectedTools: detectTunnelTools(),
      clients,
      pairedDevices,
      pairRequests,
      connect: connectStatus,
      error: this.lastError,
    };
  }
}
