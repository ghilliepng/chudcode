import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { estimateCostUsd, formatTokens, formatUsd } from '../shared/pricing';
import { getDiscordProjectLabel } from '../shared/projectName';
import type {
  DiscordRpcActivityState,
  DiscordRpcSettings,
  DiscordRpcStatus,
  ProviderId,
  Session,
} from '../shared/types';
import type { LocalStore } from './store';

const OP_HANDSHAKE = 0;
const OP_FRAME = 1;
const OP_CLOSE = 2;
const OP_PING = 3;
const OP_PONG = 4;

export const DISCORD_RECONNECT_DELAYS_MS = [10_000, 30_000, 120_000, 300_000];

interface DiscordActivity {
  details?: string;
  state?: string;
  timestamps?: { start?: number };
  assets?: {
    large_image?: string;
    large_text?: string;
    small_image?: string;
    small_text?: string;
  };
  instance?: boolean;
}

function encodeFrame(op: number, payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(8);
  header.writeInt32LE(op, 0);
  header.writeInt32LE(json.length, 4);
  return Buffer.concat([header, json]);
}

function getIpcPipePath(index: number): string {
  if (process.platform === 'win32') {
    return `\\\\?\\pipe\\discord-ipc-${index}`;
  }
  const base =
    process.env.XDG_RUNTIME_DIR ||
    process.env.TMPDIR ||
    process.env.TMP ||
    process.env.TEMP ||
    os.tmpdir();
  return path.join(base, `discord-ipc-${index}`);
}

function prettifyModel(provider: ProviderId, model: string): string {
  const lower = (model || '').toLowerCase();
  if (provider === 'claude') {
    if (lower.includes('fable')) return 'Claude Fable';
    if (lower.includes('opus')) return 'Claude Opus';
    if (lower.includes('sonnet')) return 'Claude Sonnet';
    if (lower.includes('haiku')) return 'Claude Haiku';
    return model || 'Claude';
  }
  if (provider === 'antigravity' || provider === 'gemini') {
    if (lower.includes('neon')) return 'Gemini 4 Neon';
    if (lower.includes('carbon')) return 'Gemini 4 Carbon';
    if (lower.includes('hydrogen')) return 'Gemini 4 Hydrogen';
    if (lower.includes('helium')) return 'Gemini Helium';
    return model || 'Gemini';
  }
  // Ollama / Local Qwen — strip hf.co/author/ and any local folder path
  const short = (model || 'Local Qwen').split(/[\\/]/).pop() || 'Local Qwen';
  return `${short.slice(0, 28)} (Local)`;
}

function classifyToolAction(toolName: string): { label: string; activityState: DiscordRpcActivityState } {
  const n = toolName.toLowerCase();
  if (n.includes('bash') || n.includes('shell') || n.includes('powershell') || n === 'run_command') {
    return { label: 'Running commands', activityState: 'running' };
  }
  if (n.includes('edit') || n.includes('write') || n.includes('replace')) {
    return { label: 'Writing code', activityState: 'coding' };
  }
  if (n.includes('read') || n.includes('view_file')) {
    return { label: 'Reading files', activityState: 'reading' };
  }
  if (n.includes('grep') || n.includes('glob') || n.includes('search') || n.includes('find')) {
    return { label: 'Searching codebase', activityState: 'reading' };
  }
  if (n === 'agent' || n === 'task' || n.includes('subagent')) {
    return { label: 'Orchestrating subagents', activityState: 'subagents' };
  }
  return { label: 'Using tools', activityState: 'running' };
}

function getLatestRunningAction(
  session: Session
): { label: string; activityState: DiscordRpcActivityState } | null {
  if (session.status !== 'running') return null;
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const msg = session.messages[i];
    if (msg.role !== 'assistant') continue;
    const tools = msg.tools || [];
    for (let j = tools.length - 1; j >= 0; j--) {
      if (tools[j].status === 'running') {
        return classifyToolAction(tools[j].name);
      }
    }
    if (msg.thinking && !msg.content) return { label: 'Thinking...', activityState: 'thinking' };
    if (msg.content) return { label: 'Writing response', activityState: 'coding' };
    return { label: 'Thinking...', activityState: 'thinking' };
  }
  return { label: 'Thinking...', activityState: 'thinking' };
}

function truncate128(text: string): string {
  const clean = text.trim();
  if (clean.length <= 128) return clean;
  return `${clean.slice(0, 125)}...`;
}

export class DiscordRpcService {
  private readonly store: LocalStore;
  private socket: net.Socket | null = null;
  private ready = false;
  private connecting = false;
  private activeClientId = '';
  private activeSessionId: string | null = null;
  private readonly appStartSec = Math.floor(Date.now() / 1000);
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private recvBuffer = Buffer.alloc(0);
  private lastSentHash = '';
  private lastError = '';
  private discordUsername = '';

  constructor(store: LocalStore) {
    this.store = store;
  }

  private getConfig(): DiscordRpcSettings {
    const cfg = this.store.getSettings().discordRpc;
    return {
      enabled: Boolean(cfg?.enabled),
      clientId: (cfg?.clientId || '').trim(),
      largeImageKey: (cfg?.largeImageKey || 'chudcode').trim() || 'chudcode',
      stateImages: cfg?.stateImages || {},
      showProjectName: cfg?.showProjectName !== false,
      showModel: cfg?.showModel !== false,
      showLiveActivity: cfg?.showLiveActivity !== false,
      showTokens: cfg?.showTokens !== false,
    };
  }

  start(): void {
    this.syncConfig();
  }

  setActiveSession(sessionId: string | null): void {
    if (this.activeSessionId === sessionId) return;
    this.activeSessionId = sessionId;
    this.schedulePresenceUpdate(true);
  }

  notifyStateChanged(): void {
    this.schedulePresenceUpdate(false);
  }

  notifyProjectRenamed(): void {
    this.schedulePresenceUpdate(true);
  }

  syncConfig(): void {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.clientId) {
      this.disconnect(true);
      this.lastError = '';
      return;
    }

    if (this.activeClientId && this.activeClientId !== cfg.clientId) {
      this.disconnect(true);
    }

    if (!this.socket && !this.connecting) {
      void this.connect();
    } else if (this.ready) {
      this.schedulePresenceUpdate(true);
    }
  }

  forceRefresh(): void {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.clientId) {
      this.disconnect(true);
      return;
    }
    this.lastSentHash = '';
    if (!this.socket && !this.connecting) {
      void this.connect();
    } else if (this.ready) {
      this.sendActivityNow();
    }
  }

  buildPreview(): {
    activityState: DiscordRpcActivityState;
    details: string;
    state: string;
    largeImage: string;
    largeText: string;
  } {
    const cfg = this.getConfig();
    const snap = this.store.getSnapshot();
    const runningSessions = snap.sessions.filter((s) => s.status === 'running' && !s.parentId);
    const activeSession =
      (this.activeSessionId ? snap.sessions.find((s) => s.id === this.activeSessionId) : undefined) ||
      runningSessions[0] ||
      null;

    const focusSession = runningSessions.length === 1 ? runningSessions[0] : activeSession;
    const project = focusSession
      ? snap.projects.find((p) => p.id === focusSession.projectId) || null
      : null;
    // Privacy: only ever expose the user's explicit Chud Code display name (never folder basename, path, branch, or title).
    const projectLabel = project ? getDiscordProjectLabel(project) : null;

    let activityState: DiscordRpcActivityState = 'idle';
    let details = 'Idle in Chud Code';
    const stateParts: string[] = [];

    if (runningSessions.length >= 3) {
      activityState = 'subagents';
      details = `Juggling ${runningSessions.length} sessions (RAM crying)`;
    } else if (runningSessions.length === 2) {
      activityState = 'subagents';
      details = 'Dual-wielding 2 sessions';
    } else if (focusSession) {
      const targetSession =
        focusSession.status === 'running' ? this.store.getSession(focusSession.id) || focusSession : focusSession;
      const action = getLatestRunningAction(targetSession);
      if (action) {
        activityState = action.activityState;
        if (cfg.showLiveActivity) {
          details =
            cfg.showProjectName && projectLabel
              ? `${action.label} · ${projectLabel}`
              : action.label;
        } else if (cfg.showProjectName && projectLabel) {
          details = `Working on ${projectLabel}`;
        } else {
          details = 'Coding in Chud Code';
        }
      } else if (cfg.showProjectName && projectLabel) {
        details = `Idle · ${projectLabel}`;
      } else {
        details = 'Idle in Chud Code';
      }
    }

    if (focusSession) {
      if (cfg.showModel) {
        stateParts.push(prettifyModel(focusSession.provider, focusSession.model));
      }
      if (cfg.showTokens) {
        const u = focusSession.totalUsage;
        const tok = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
        if (tok > 0) stateParts.push(`${formatTokens(tok)} tok`);
        const costUsd =
          focusSession.totalCostUsd > 0
            ? focusSession.totalCostUsd
            : tok > 0
              ? estimateCostUsd(u, focusSession.model, focusSession.provider, snap.settings.pricing)
              : 0;
        if (costUsd > 0 || (tok > 0 && focusSession.provider === 'ollama')) {
          stateParts.push(formatUsd(costUsd));
        }
      }
      if (runningSessions.length >= 2 && cfg.showProjectName && projectLabel) {
        stateParts.push(projectLabel);
      }
    }

    const state =
      stateParts.length > 0
        ? stateParts.join(' · ')
        : runningSessions.length > 0
          ? 'Agent active'
          : 'Nothing Ever compiles';

    const stateOverride = (cfg.stateImages?.[activityState] || '').trim();
    const largeImage = stateOverride || cfg.largeImageKey || 'chudcode';

    return {
      activityState,
      details: truncate128(details),
      state: truncate128(state),
      largeImage,
      largeText: 'Chud Code · Nothing Ever compiles',
    };
  }

  getStatus(): DiscordRpcStatus {
    const cfg = this.getConfig();
    const preview = this.buildPreview();

    if (!cfg.enabled) {
      return {
        enabled: false,
        connected: false,
        state: 'disabled',
        message: 'Disabled',
        preview,
      };
    }
    if (!cfg.clientId) {
      return {
        enabled: true,
        connected: false,
        state: 'needs_client_id',
        message: 'Enter a Discord Application Client ID to connect',
        preview,
      };
    }
    if (this.ready && this.socket) {
      return {
        enabled: true,
        connected: true,
        state: 'connected',
        message: this.discordUsername
          ? `Connected to Discord (${this.discordUsername})`
          : 'Connected to Discord',
        preview,
      };
    }
    return {
      enabled: true,
      connected: false,
      state: 'waiting',
      message: this.lastError || 'Waiting for Discord desktop app...',
      preview,
    };
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.clientId) return;
    const delay =
      DISCORD_RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, DISCORD_RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.socket && !this.connecting) {
        void this.connect();
      }
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async tryConnectPipe(index: number): Promise<net.Socket | null> {
    return new Promise((resolve) => {
      const sock = net.createConnection(getIpcPipePath(index));
      const timeout = setTimeout(() => {
        sock.destroy();
        resolve(null);
      }, 1200);

      sock.once('connect', () => {
        clearTimeout(timeout);
        resolve(sock);
      });
      sock.once('error', () => {
        clearTimeout(timeout);
        sock.destroy();
        resolve(null);
      });
    });
  }

  private async connect(): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.clientId || this.connecting || this.socket) return;

    this.connecting = true;
    this.clearReconnect();

    let connectedSock: net.Socket | null = null;
    for (let i = 0; i < 10; i++) {
      connectedSock = await this.tryConnectPipe(i);
      if (connectedSock) break;
    }

    this.connecting = false;

    // Re-check config in case user toggled off during probe
    const latestCfg = this.getConfig();
    if (!latestCfg.enabled || !latestCfg.clientId) {
      connectedSock?.destroy();
      return;
    }

    if (!connectedSock) {
      this.lastError = 'Discord desktop app not detected (will keep retrying)';
      this.scheduleReconnect();
      return;
    }

    this.socket = connectedSock;
    this.ready = false;
    this.activeClientId = latestCfg.clientId;
    this.recvBuffer = Buffer.alloc(0);
    this.lastError = '';

    connectedSock.on('data', (chunk) => this.handleIncomingData(chunk));
    connectedSock.on('error', (err) => {
      this.lastError = err.message || 'Discord IPC error';
      this.cleanupSocket();
      this.scheduleReconnect();
    });
    connectedSock.on('close', () => {
      this.cleanupSocket();
      this.scheduleReconnect();
    });

    try {
      connectedSock.write(
        encodeFrame(OP_HANDSHAKE, {
          v: 1,
          client_id: latestCfg.clientId,
        })
      );
    } catch {
      this.cleanupSocket();
      this.scheduleReconnect();
    }
  }

  private handleIncomingData(chunk: Buffer): void {
    this.recvBuffer = Buffer.concat([this.recvBuffer, chunk]);
    while (this.recvBuffer.length >= 8) {
      const op = this.recvBuffer.readInt32LE(0);
      const len = this.recvBuffer.readInt32LE(4);
      if (len < 0 || len > 4 * 1024 * 1024) {
        this.cleanupSocket();
        this.scheduleReconnect();
        return;
      }
      if (this.recvBuffer.length < 8 + len) return;

      const body = this.recvBuffer.subarray(8, 8 + len).toString('utf8');
      this.recvBuffer = this.recvBuffer.subarray(8 + len);

      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(body) as Record<string, unknown>;
      } catch {
        parsed = null;
      }

      if (op === OP_PING && this.socket && !this.socket.destroyed) {
        this.socket.write(encodeFrame(OP_PONG, parsed || {}));
        continue;
      }

      if (op === OP_CLOSE) {
        const closeMsg =
          typeof parsed?.message === 'string' ? parsed.message : 'Discord closed IPC connection';
        this.lastError = closeMsg;
        this.cleanupSocket();
        this.scheduleReconnect();
        return;
      }

      if (op === OP_FRAME && parsed) {
        if (parsed.cmd === 'DISPATCH' && parsed.evt === 'READY') {
          this.ready = true;
          this.reconnectAttempt = 0;
          this.lastError = '';
          this.lastSentHash = '';
          const data = parsed.data as Record<string, unknown> | undefined;
          const user = data?.user as Record<string, unknown> | undefined;
          if (typeof user?.username === 'string') {
            this.discordUsername = user.username;
          }
          this.sendActivityNow();
        } else if (parsed.evt === 'ERROR') {
          const data = parsed.data as Record<string, unknown> | undefined;
          if (typeof data?.message === 'string') {
            this.lastError = data.message;
          }
        }
      }
    }
  }

  private schedulePresenceUpdate(immediate: boolean): void {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.clientId || !this.ready || !this.socket) return;
    if (immediate) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      this.sendActivityNow();
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.sendActivityNow();
    }, 1500);
  }

  private sendActivityNow(): void {
    if (!this.ready || !this.socket || this.socket.destroyed) return;
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.clientId) return;

    const preview = this.buildPreview();
    const activity: DiscordActivity = {
      details: preview.details,
      state: preview.state,
      timestamps: { start: this.appStartSec },
      assets: {
        large_image: preview.largeImage,
        large_text: preview.largeText,
      },
      instance: false,
    };

    const hash = JSON.stringify(activity);
    if (hash === this.lastSentHash) return;
    this.lastSentHash = hash;

    try {
      this.socket.write(
        encodeFrame(OP_FRAME, {
          cmd: 'SET_ACTIVITY',
          args: {
            pid: process.pid,
            activity,
          },
          nonce: crypto.randomUUID(),
        })
      );
    } catch {
      this.cleanupSocket();
      this.scheduleReconnect();
    }
  }

  private cleanupSocket(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.ready = false;
    this.lastSentHash = '';
    if (this.socket) {
      try {
        this.socket.removeAllListeners();
        this.socket.destroy();
      } catch {
        // ignore
      }
      this.socket = null;
    }
  }

  disconnect(clearActivity = true): void {
    this.clearReconnect();
    this.reconnectAttempt = 0;
    if (clearActivity && this.ready && this.socket && !this.socket.destroyed) {
      try {
        this.socket.write(
          encodeFrame(OP_FRAME, {
            cmd: 'SET_ACTIVITY',
            args: { pid: process.pid, activity: null },
            nonce: crypto.randomUUID(),
          })
        );
      } catch {
        // ignore
      }
    }
    this.cleanupSocket();
    this.activeClientId = '';
    this.discordUsername = '';
  }
}
