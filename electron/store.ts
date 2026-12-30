import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { accountForNewSession } from '../shared/claudeAccounts';
import { detach } from '../shared/detach';
import { effortFor, ultracodeFor } from '../shared/effort';
import { normalizeProjectDisplayName, projectFolderBasename } from '../shared/projectName';
import { normalizeWorkflowMode, type ProjectGitWorkflowMode } from '../shared/gitActions';
import { cleanSessionTitle } from '../shared/sessionTitle';
import {
  computeDescendantRunSummary,
  DEFAULT_AUTO_SETTLE_DAYS,
  isAutoSettlementCandidate,
  isSessionActivelyWorking,
} from '../shared/threadList';
import { normalizeDiscordRpcSettings } from '../shared/discordRpc';
import { externalizeMessageImages } from './imageStorage';
import {
  DEFAULT_BUDGETS,
  DEFAULT_PRICING,
  DEFAULT_REMOTE_CONTROL,
  DEFAULT_SETTINGS,
  resolveModelPrice,
} from '../shared/pricing';
import type {
  AppSettings,
  AppStateSnapshot,
  ChatMessage,
  CreateSessionRequest,
  Project,
  Session,
  SessionConfigPatch,
  SessionTriagePatch,
  TokenUsage,
  UsageLedgerEntry,
} from '../shared/types';

/** A GPT effort or service-tier id as Codex's model/list names them. */
const CODEX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/** A new GPT session: the effort / Fast tier asked for, else the last ones picked. */
function codexDefaults(req: CreateSessionRequest, settings: AppSettings): Pick<Session, 'codexEffort' | 'codexServiceTier'> {
  const pick = (v: unknown) => (typeof v === 'string' && CODEX_ID_RE.test(v) ? v : undefined);
  return {
    codexEffort: pick(req.codexEffort) ?? pick(settings.lastUsedCodexEffort),
    codexServiceTier: 'codexServiceTier' in req ? pick(req.codexServiceTier) : pick(settings.lastUsedCodexServiceTier),
  };
}

function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

function writeAllSync(fd: number, text: string): void {
  const buf = Buffer.from(text, 'utf8');
  let off = 0;
  while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
}

/** Text is handed to the file in pieces of about this many characters. */
const SAVE_CHUNK_CHARS = 1 << 20;
/** Saves are at least this far apart, and further apart when a save takes long (see saveIntervalMs). */
const MIN_SAVE_INTERVAL_MS = 250;
const SAVE_INTERVAL_FACTOR = 8;
/** While a turn streams, session files are rewritten at most this often (saveNow on quit still writes at once). */
const RUNNING_MIN_SAVE_INTERVAL_MS = 3000;
/** Deleted sessions' CLI ids kept so an import never brings them back (newest kept). */
const MAX_IMPORT_TOMBSTONES = 20_000;
/** Removed legacy appearance keys safely ignored and stripped when loading or updating settings. */
const LEGACY_SETTING_KEYS = ['glassBlur', 'glassDarkness'] as const;

function stripLegacySettings(settings: Record<string, unknown>): void {
  for (const key of LEGACY_SETTING_KEYS) {
    delete settings[key];
  }
}

const STORAGE_VERSION = 2;

export const FAST_LOAD_MAX_MESSAGES = 44;
export const FAST_LOAD_MIN_MESSAGES = 8;
export const FAST_LOAD_MAX_TOOLS = 900;

/**
 * Slices a bounded recent tail of a large session for instant Phase-1 rendering on cold open.
 * Small/medium sessions pass through untouched (`partial: false`). Large sessions snap back to a
 * user-message boundary when possible so the top rendered turn is never split in half.
 */
export function sliceRecentTailMessages(
  messages: ChatMessage[],
  opts?: { maxMessages?: number; minMessages?: number; maxTools?: number }
): { messages: ChatMessage[]; partial: boolean } {
  if (!Array.isArray(messages) || messages.length === 0) return { messages: messages || [], partial: false };
  const maxMessages = opts?.maxMessages ?? FAST_LOAD_MAX_MESSAGES;
  const minMessages = opts?.minMessages ?? FAST_LOAD_MIN_MESSAGES;
  const maxTools = opts?.maxTools ?? FAST_LOAD_MAX_TOOLS;
  let totalTools = 0;
  for (let i = 0; i < messages.length; i++) totalTools += messages[i]?.tools?.length || 0;
  if (messages.length <= maxMessages && totalTools <= maxTools) {
    return { messages, partial: false };
  }
  let count = 0;
  let tools = 0;
  let start = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const mTools = m?.tools?.length || 0;
    if (count >= minMessages && (count >= maxMessages || tools + mTools > maxTools)) break;
    start = i;
    count++;
    tools += mTools;
  }
  if (start > 0 && messages[start]?.role !== 'user' && messages[start - 1]?.role === 'user') {
    start--;
  }
  if (start <= 0) return { messages, partial: false };
  return { messages: messages.slice(start), partial: true };
}

function safeSessionFilename(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (safe === sessionId && safe.length > 0 && safe.length <= 128) return `${safe}.json`;
  const hash = crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
  return `${safe.slice(0, 64) || 'session'}-${hash}.json`;
}

/** Updates lightweight header metadata on a session from its in-memory `messages`. */
function syncSessionMetadata(s: Session): void {
  const msgs = Array.isArray(s.messages) ? s.messages : [];
  s.messageCount = msgs.length;

  let lastUserAt: number | undefined;
  let lastMsgAt: number | undefined;
  let lastAssistantText: string | undefined;
  const attPaths = new Set<string>();

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (!m) continue;
    if (typeof m.timestamp === 'number' && m.timestamp > 0) {
      if (lastMsgAt === undefined || m.timestamp > lastMsgAt) lastMsgAt = m.timestamp;
      if (m.role === 'user' && !m.autoResume) {
        if (lastUserAt === undefined || m.timestamp > lastUserAt) lastUserAt = m.timestamp;
      }
    }
    if (m.role === 'assistant' && !m.isError && typeof m.content === 'string') {
      const trimmed = m.content.trim();
      if (trimmed) lastAssistantText = trimmed;
    }
    if (Array.isArray(m.attachments)) {
      for (const att of m.attachments) {
        if (att?.path) attPaths.add(att.path);
      }
    }
  }

  s.lastUserMessageAt = lastUserAt;
  s.lastMessageAt = lastMsgAt;
  const last = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
  s.lastMessagePreview = last
    ? {
        id: last.id,
        role: last.role,
        content: (last.content || '').slice(0, 280),
        timestamp: last.timestamp,
        ...(last.isError ? { isError: true } : {}),
      }
    : undefined;
  s.lastAssistantPreview = lastAssistantText
    ? detach(lastAssistantText.length > 360 ? lastAssistantText.slice(-360) : lastAssistantText)
    : undefined;
  s.attachmentPaths = attPaths.size > 0 ? [...attPaths] : undefined;
}

/** Fast O(1) signature for detecting changes in a loaded session's messages array. */
function sessionMessagesSignature(s: Session): string {
  const msgs = Array.isArray(s.messages) ? s.messages : [];
  const n = msgs.length;
  if (n === 0) return `0:${s.updatedAt || 0}`;
  const parts: string[] = [String(n), String(s.updatedAt || 0)];
  const sampleIndices = n <= 5 ? Array.from({ length: n }, (_, i) => i) : [0, n - 4, n - 3, n - 2, n - 1];
  for (const idx of sampleIndices) {
    const m = msgs[idx];
    if (!m) {
      parts.push('null');
      continue;
    }
    let toolSig = '';
    if (Array.isArray(m.tools) && m.tools.length > 0) {
      const lastTool = m.tools[m.tools.length - 1];
      let outSum = 0;
      for (const t of m.tools) outSum += (t?.outputPreview?.length || 0) + (t?.inputPreview?.length || 0);
      toolSig = `${m.tools.length}:${lastTool?.id || ''}:${lastTool?.status || ''}:${outSum}`;
    }
    parts.push(
      `${m.id}|${m.content?.length || 0}|${m.thinking?.length || 0}|${m.blocks?.length || 0}|${m.images?.length || 0}|${m.attachments?.length || 0}|${m.isError ? 1 : 0}|${m.timestamp}|${toolSig}`
    );
  }
  return parts.join(';');
}

/**
 * The text of JSON.stringify(state), produced piece by piece: top-level arrays element by element,
 * so the largest string held at once is one session rather than the whole multi-MB file. Callers
 * join the pieces in order; the result is byte-identical to JSON.stringify(state).
 */
export function* stateJsonPieces(state: object): Generator<string> {
  // A background save yields between pieces while the app keeps running: take the top-level arrays
  // as they are now (cheap reference copies), so a session added or removed mid-save can't shift
  // the indexes and write one item twice or skip one.
  const snapshot: Record<string, unknown> = {};
  for (const key of Object.keys(state)) {
    const v = (state as Record<string, unknown>)[key];
    snapshot[key] = Array.isArray(v) && typeof (v as { toJSON?: unknown }).toJSON !== 'function' ? v.slice() : v;
  }
  yield '{';
  let first = true;
  for (const key of Object.keys(snapshot)) {
    const value = snapshot[key];
    if (Array.isArray(value) && typeof (value as { toJSON?: unknown }).toJSON !== 'function') {
      yield `${first ? '' : ','}${JSON.stringify(key)}:[`;
      first = false;
      for (let i = 0; i < value.length; i++) {
        const item = JSON.stringify(value[i]) as string | undefined;
        yield (i > 0 ? ',' : '') + (item === undefined ? 'null' : item);
      }
      yield ']';
      continue;
    }
    const text = JSON.stringify(value) as string | undefined;
    if (text === undefined) continue; // JSON.stringify leaves out undefined / function values
    yield `${first ? '' : ','}${JSON.stringify(key)}:${text}`;
    first = false;
  }
  yield '}';
}

interface PersistedStateV2 extends AppStateSnapshot {
  storageVersion?: number;
  /** CLI session ids (and `<id>::<agent>` keys) of deleted sessions: the Claude import skips these. */
  deletedImportIds?: string[];
}

/** Fast approximate character/byte weight of a loaded session's messages when file size isn't cached. */
function estimateMessagesApproxBytes(msgs: ChatMessage[] | undefined): number {
  if (!Array.isArray(msgs) || msgs.length === 0) return 0;
  let total = 0;
  for (const m of msgs) {
    if (!m) continue;
    total += 256 + (m.content?.length || 0) + (m.thinking?.length || 0);
    if (Array.isArray(m.tools)) {
      for (const t of m.tools) {
        total += 128 + (t?.inputPreview?.length || 0) + (t?.outputPreview?.length || 0);
      }
    }
    if (Array.isArray(m.blocks)) {
      for (const b of m.blocks) {
        if (b && 'text' in b && typeof b.text === 'string') total += b.text.length;
      }
    }
  }
  return total;
}

export interface EvictIdleSessionsOptions {
  /** Session IDs that must not be evicted (e.g. watched roots and their subtrees). */
  protectedIds?: ReadonlySet<string>;
  /** Maximum number of non-empty loaded sessions to retain in memory (default 16). */
  maxLoadedSessions?: number;
  /** Maximum approximate serialized byte footprint of retained sessions (default 48 MB). */
  maxLoadedBytes?: number;
  /** Minimum idle time since last access before a session can be evicted (default 2 min). */
  minIdleMs?: number;
  /** Clock override for deterministic tests. */
  nowMs?: number;
}

export interface EvictIdleSessionsResult {
  evictedIds: string[];
  freedBytes: number;
  retainedCount: number;
  retainedBytes: number;
}

const DEFAULT_MAX_LOADED_SESSIONS = 16;
const DEFAULT_MAX_LOADED_BYTES = 48 * 1024 * 1024;
const DEFAULT_EVICT_MIN_IDLE_MS = 2 * 60_000;

/** Outcome of reading `sessions/<id>.json`. Only unparseable JSON counts as corruption. */
type SessionFileRead =
  | { kind: 'ok'; messages: ChatMessage[]; rawLength: number }
  | { kind: 'missing' }
  | { kind: 'corrupt' }
  | { kind: 'ioerror'; error: unknown };

/**
 * Messages read from disk plus any that were added in memory before the read worked (e.g. after an
 * EBUSY read the runner appended a turn). Same id: the in-memory copy wins; new ones go at the end.
 */
export function mergeSessionMessages(disk: ChatMessage[], mem: ChatMessage[]): ChatMessage[] {
  if (mem.length === 0) return disk;
  const memById = new Map<string, ChatMessage>();
  for (const m of mem) if (m && typeof m.id === 'string') memById.set(m.id, m);
  const seen = new Set<string>();
  const out: ChatMessage[] = [];
  for (const m of disk) {
    const id = m && typeof m.id === 'string' ? m.id : undefined;
    if (id && memById.has(id)) {
      out.push(memById.get(id)!);
      seen.add(id);
    } else out.push(m);
  }
  for (const m of mem) {
    const id = m && typeof m.id === 'string' ? m.id : undefined;
    if (!id || !seen.has(id)) out.push(m);
  }
  return out;
}

export class LocalStore {
  private readonly dataDir: string;
  private readonly statePath: string;
  private readonly sessionsDir: string;
  private state: AppStateSnapshot;
  private saveTimer: NodeJS.Timeout | null = null;
  /** The background save in progress (null when idle). `aborted` is set when saveNow takes over. */
  private writing: { aborted: boolean } | null = null;
  /** A change arrived while a background save was writing: save again when it ends. */
  private dirtyWhileWriting = false;
  /** Main-thread time the last save took (drives the adaptive save interval). */
  private lastSaveBusyMs = 0;
  private sessionBusyCheck: ((sessionId: string) => boolean) | null = null;
  /** Session IDs whose `messages` are currently loaded in memory (others stay on disk until accessed). */
  private loadedMessageSessions = new Set<string>();
  /** Last access timestamp (ms) for LRU eviction of idle loaded sessions. */
  private sessionLastAccessedAt = new Map<string, number>();
  /** Approximate serialized byte size of loaded sessions (updated on disk read/write). */
  private sessionLoadedBytes = new Map<string, number>();
  /** Deduplicates concurrent async disk reads for the same session. */
  private loadingSessionPromises = new Map<string, Promise<Session>>();
  /** Session IDs explicitly marked dirty for per-session file persistence. */
  private dirtySessionIds = new Set<string>();
  /** Last saved messages signature per session ID so untouched sessions are never rewritten. */
  private savedMessageSig = new Map<string, string>();
  /**
   * Sessions whose `sessions/<id>.json` this run has read, written or explicitly cleared. Only these
   * may have their file deleted when their messages are empty: a session that merely *looks* empty
   * (a stale index after a crash, an older build, a failed read) must never lose its file.
   */
  private fileBackedSessions = new Set<string>();
  /**
   * Sessions taken as empty at startup without reading a file. Before their first write, the save
   * checks the disk once and merges anything found, so a stale index can't overwrite real history.
   */
  private unverifiedEmptySessions = new Set<string>();
  /** Deleted this run: an in-flight background write must not bring their file back. */
  private deletedSessionIds = new Set<string>();
  /** See PersistedStateV2.deletedImportIds. Insertion-ordered, oldest first. */
  private importTombstones = new Set<string>();
  /** Session files present at startup (read once while parsing the index; null afterwards). */
  private startupSessionFiles: Set<string> | null = null;
  /** Ids in state.ledger, for O(1) dedupe (rebuilt when the ledger array is replaced). */
  private ledgerIds: Set<string> | null = null;
  private ledgerIdsFor: UsageLedgerEntry[] | null = null;
  private ledgerIdsLen = 0;
  /** Sessions state.json still had as working when it was read: the app went down without closing. */
  runningOnDisk: string[] = [];
  /** Resolves once the startup copy of state.json to state.json.bak is done (or failed). */
  readonly startupBackup: Promise<void>;
  private startupBackupDone: () => void = () => {};

  /** The data folder used when no baseDir is given (%APPDATA%\ChudCode). */
  static defaultDataDir(): string {
    return path.join(os.homedir(), 'AppData', 'Roaming', 'ChudCode');
  }

  constructor(baseDir?: string) {
    this.dataDir = baseDir || LocalStore.defaultDataDir();
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.statePath = path.join(this.dataDir, 'state.json');
    this.sessionsDir = path.join(this.dataDir, 'sessions');
    this.startupBackup = new Promise<void>((resolve) => (this.startupBackupDone = resolve));
    this.state = this.load();
    this.applyPendingProjectRenames();
    this.startupSessionFiles = null;
    // A background save cut short by quitting leaves its partial temp file behind.
    fs.rm(`${this.statePath}.bg.tmp`, { force: true }, () => {});
    this.cleanupSessionTempFiles();
  }

  /** Lets imports leave sessions alone while a turn runs in them (set by main with the runner). */
  setSessionBusyCheck(check: ((sessionId: string) => boolean) | null): void {
    this.sessionBusyCheck = check;
  }

  private sessionFilePath(sessionId: string): string {
    return path.join(this.sessionsDir, safeSessionFilename(sessionId));
  }

  private cleanupSessionTempFiles(): void {
    fs.readdir(this.sessionsDir, (err, files) => {
      if (err || !files) return;
      for (const f of files) {
        if (f.endsWith('.bg.tmp')) {
          fs.rm(path.join(this.sessionsDir, f), { force: true }, () => {});
        }
      }
    });
  }

  private writeSessionMessagesSync(sessionId: string, messages: ChatMessage[]): void {
    const target = this.sessionFilePath(sessionId);
    if (messages.length === 0) {
      // Only a file this run read, wrote or was told to clear may go (see fileBackedSessions).
      if (!this.fileBackedSessions.has(sessionId)) return;
      try {
        fs.rmSync(target, { force: true });
        this.fileBackedSessions.delete(sessionId);
      } catch {
        // ignore
      }
      return;
    }
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    const tmp = `${target}.tmp`;
    let fd: number | null = null;
    try {
      const text = JSON.stringify(messages);
      fd = fs.openSync(tmp, 'w');
      writeAllSync(fd, text);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, target);
      this.fileBackedSessions.add(sessionId);
      this.sessionLoadedBytes.set(sessionId, text.length);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  private async writeSessionMessagesAsync(
    sessionId: string,
    messages: ChatMessage[],
    job: { aborted: boolean }
  ): Promise<number> {
    const target = this.sessionFilePath(sessionId);
    if (messages.length === 0) {
      if (!this.fileBackedSessions.has(sessionId) || this.deletedSessionIds.has(sessionId)) return 0;
      await fs.promises.rm(target, { force: true }).then(
        () => {
          // Written again while the rm was in flight: keep it marked.
          if (this.sessionFileIsEmptyInMemory(sessionId)) this.fileBackedSessions.delete(sessionId);
        },
        () => {}
      );
      return 0;
    }
    await fs.promises.mkdir(this.sessionsDir, { recursive: true });
    const tmp = `${target}.bg.tmp`;
    let handle: fs.promises.FileHandle | null = null;
    let busy = 0;
    try {
      const t0 = performance.now();
      const text = JSON.stringify(messages);
      busy += performance.now() - t0;
      if (job.aborted) return busy;
      handle = await fs.promises.open(tmp, 'w');
      await handle.writeFile(text, 'utf8');
      await handle.close();
      handle = null;
      // No await between this check and the rename: a delete (sync, main thread) either happened
      // before (skip, so the deleted file isn't re-created) or happens after (its rm removes it).
      if (!job.aborted && !this.deletedSessionIds.has(sessionId)) {
        const t1 = performance.now();
        fs.renameSync(tmp, target);
        this.fileBackedSessions.add(sessionId);
        this.sessionLoadedBytes.set(sessionId, text.length);
        busy += performance.now() - t1;
      } else {
        fs.rmSync(tmp, { force: true });
      }
      return busy;
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  private load(): AppStateSnapshot {
    const backupPath = `${this.statePath}.bak`;
    if (fs.existsSync(this.statePath)) {
      try {
        const { snap, isLegacyV1 } = this.parseState(fs.readFileSync(this.statePath, 'utf8'));
        // Last-known-good copy, refreshed on every successful start. Copied off the main thread (it
        // is tens of MB on legacy v1) into a temp name first, so a half-written copy never replaces a good .bak.
        this.refreshBackup(backupPath);
        if (isLegacyV1) this.migrateLegacyV1Sessions(snap);
        return snap;
      } catch (err) {
        // Never let the next save overwrite a damaged file: move it aside, then try the backup.
        this.keepCorruptState(err);
        try {
          if (fs.existsSync(backupPath)) {
            const { snap, isLegacyV1 } = this.parseState(fs.readFileSync(backupPath, 'utf8'));
            console.error('[store] state.json was unreadable; restored the last good copy (state.json.bak).');
            if (isLegacyV1) this.migrateLegacyV1Sessions(snap);
            this.startupBackupDone();
            return snap;
          }
        } catch {
          // backup unreadable too: start clean (both damaged files are kept)
        }
      }
    }
    this.startupBackupDone();
    return {
      projects: [],
      sessions: [],
      ledger: [],
      settings: structuredClone(DEFAULT_SETTINGS),
    };
  }

  /**
   * One-time upgrade from monolithic v1 state.json: externalizes inline base64 images to
   * `<dataDir>/attachments/`, writes each session's messages to `<dataDir>/sessions/<id>.json`,
   * frees those message arrays from startup RAM, and schedules rewriting compact v2 state.json
   * once the startup backup of the original file completes.
   */
  private migrateLegacyV1Sessions(snap: AppStateSnapshot): void {
    let migratedAny = false;
    for (const s of snap.sessions) {
      if (!s || !s.id) continue;
      const msgs = Array.isArray(s.messages) ? s.messages : [];
      externalizeMessageImages(this.dataDir, msgs);
      syncSessionMetadata(s);
      if (msgs.length > 0) {
        try {
          this.writeSessionMessagesSync(s.id, msgs);
          this.savedMessageSig.set(s.id, sessionMessagesSignature(s));
          // Release from RAM immediately; getSession(id) reloads on demand.
          s.messages = [];
          s.messagesLoaded = false;
          migratedAny = true;
        } catch (err) {
          // If writing the sidecar failed, keep messages in memory so nothing is lost.
          console.error(`[store] migrating session ${s.id} failed:`, err);
          this.loadedMessageSessions.add(s.id);
    this.sessionLastAccessedAt.set(s.id, Date.now());
    this.sessionLoadedBytes.delete(s.id);
          this.dirtySessionIds.add(s.id);
          s.messagesLoaded = true;
        }
      } else if (this.sessionFileExistsAtStartup(s.id)) {
        // An older build wrote this index without messages, but the session has a file: leave it
        // unloaded so it is read on demand (and never deleted).
        s.messages = [];
        s.messagesLoaded = false;
      } else {
        this.loadedMessageSessions.add(s.id);
    this.sessionLastAccessedAt.set(s.id, Date.now());
    this.sessionLoadedBytes.delete(s.id);
        this.unverifiedEmptySessions.add(s.id);
        s.messagesLoaded = true;
      }
    }
    if (migratedAny) {
      // Wait for startupBackup to finish copying the original v1 file to state.json.bak before
      // replacing state.json with the compact v2 index.
      void this.startupBackup.then(() => this.scheduleSave());
    }
  }

  private refreshBackup(backupPath: string): void {
    const tmp = `${backupPath}.tmp`;
    fs.copyFile(this.statePath, tmp, (copyErr) => {
      if (copyErr) {
        fs.rm(tmp, { force: true }, () => this.startupBackupDone());
        return;
      }
      fs.rename(tmp, backupPath, (renameErr) => {
        if (renameErr) fs.rm(tmp, { force: true }, () => this.startupBackupDone());
        else this.startupBackupDone();
      });
    });
  }

  /** Move an unreadable state.json aside as state.corrupt-<time>.json (keeps the newest 3). */
  private keepCorruptState(err: unknown): void {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const kept = path.join(this.dataDir, `state.corrupt-${stamp}.json`);
      fs.renameSync(this.statePath, kept);
      console.error(`[store] state.json could not be read (${err instanceof Error ? err.message : String(err)}); kept it as ${kept}`);
      const old = fs
        .readdirSync(this.dataDir)
        .filter((f) => /^state\.corrupt-.*\.json$/.test(f))
        .sort()
        .slice(0, -3);
      for (const f of old) {
        try {
          fs.unlinkSync(path.join(this.dataDir, f));
        } catch {
          // ignore
        }
      }
    } catch {
      // could not move it; the save path still writes via tmp + rename
    }
  }

  /** Parse and clean a saved snapshot. Throws when the text is not a usable state file. */
  private parseState(raw: string): { snap: AppStateSnapshot; isLegacyV1: boolean } {
    const parsed = JSON.parse(raw) as Partial<PersistedStateV2>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a state object');
    const isLegacyV1 = parsed.storageVersion !== STORAGE_VERSION;
    const mergedSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      ...(parsed.settings || {}),
      customTheme: {
        ...DEFAULT_SETTINGS.customTheme,
        ...(parsed.settings?.customTheme || {}),
      },
      discordRpc: normalizeDiscordRpcSettings(parsed.settings?.discordRpc),
      remoteControl: {
        ...DEFAULT_REMOTE_CONTROL,
        ...(parsed.settings?.remoteControl || {}),
      },
      customCliPaths: {
        ...(parsed.settings?.customCliPaths || {}),
      },
      budgets: {
        claude: {
          ...DEFAULT_BUDGETS.claude,
          ...(parsed.settings?.budgets?.claude || {}),
          // Older versions saved "Claude Max" at $100 for everyone
          planName: DEFAULT_BUDGETS.claude.planName,
          monthlyFeeUsd: DEFAULT_BUDGETS.claude.monthlyFeeUsd,
          // Migrate old v1 $120 default cap to realistic weekly API-equivalent cap
          budgetCapUsd:
            parsed.settings?.budgets?.claude?.budgetCapUsd === 120
              ? DEFAULT_BUDGETS.claude.budgetCapUsd
              : parsed.settings?.budgets?.claude?.budgetCapUsd || DEFAULT_BUDGETS.claude.budgetCapUsd,
        },
        antigravity: (() => {
          const savedAgy = parsed.settings?.budgets?.antigravity;
          // Antigravity's limits are a 5-hour and a weekly window; a saved monthly window is
          // always a leftover default from an older version (Settings has no way to pick it),
          // whatever caps it carries (seen: 20, 80, 100).
          const isOldDefaultMonthly = Boolean(savedAgy && savedAgy.windowType === 'monthly');
          const merged = {
            ...DEFAULT_BUDGETS.antigravity,
            ...(savedAgy || {}),
            ...(isOldDefaultMonthly
              ? {
                  windowType: DEFAULT_BUDGETS.antigravity.windowType,
                  resetDayOfWeek: DEFAULT_BUDGETS.antigravity.resetDayOfWeek,
                  resetHourLocal: DEFAULT_BUDGETS.antigravity.resetHourLocal,
                  budgetCapUsd: DEFAULT_BUDGETS.antigravity.budgetCapUsd,
                  sessionCapUsd: DEFAULT_BUDGETS.antigravity.sessionCapUsd,
                }
              : {}),
          };
          merged.label =
            !merged.label || merged.label.startsWith('Antigravity') ? 'Gemini' : merged.label;
          return merged;
        })(),
        gemini: { ...DEFAULT_BUDGETS.gemini, ...(parsed.settings?.budgets?.gemini || {}) },
        ollama: { ...DEFAULT_BUDGETS.ollama, ...(parsed.settings?.budgets?.ollama || {}) },
        codex: { ...DEFAULT_BUDGETS.codex, ...(parsed.settings?.budgets?.codex || {}) },
      },
      // Always pick up latest corrected default pricing rates
      pricing: {
        ...(parsed.settings?.pricing || {}),
        ...DEFAULT_PRICING,
      },
    };
    stripLegacySettings(mergedSettings as unknown as Record<string, unknown>);

    const savedSessions = (parsed.sessions || []).filter((s): s is Session => Boolean(s && typeof s === 'object'));
    this.runningOnDisk = savedSessions.filter((s) => isSessionActivelyWorking(s)).map((s) => s.id);
    const sessions = savedSessions
      .map((s) => {
        // "Empty" per the index is only trusted when there is no session file: session files are
        // written before state.json, so a crash between the two leaves messageCount 0 next to a
        // file that holds the first turns. Such a session stays unloaded and is read on demand.
        const emptyPerIndex = !isLegacyV1 && s.messageCount === 0 && !this.sessionFileExistsAtStartup(s.id);
        const cleaned: Session = {
          ...s,
          messages: isLegacyV1 ? (Array.isArray(s.messages) ? s.messages : []) : [],
          messagesLoaded: isLegacyV1 ? true : emptyPerIndex,
          status: s.status === 'running' ? ('idle' as const) : s.status,
          stateDetail: undefined,
          activeBackgroundTasks: undefined,
          totalUsage: s.totalUsage || emptyUsage(),
          // Older builds stored a whole turn's summed usage here, which can exceed the window: drop it.
          lastContextTokens:
            s.lastContextTokens && s.contextWindowTokens && s.lastContextTokens > s.contextWindowTokens ? 0 : s.lastContextTokens || 0,
        };
        // Full access is for GPT chats and only a literal true; a damaged or hand-edited file can't widen it.
        if (cleaned.codexFullAccess !== undefined && !(cleaned.codexFullAccess === true && cleaned.provider === 'codex')) {
          delete cleaned.codexFullAccess;
        }
        if (!isLegacyV1 && cleaned.messagesLoaded) {
          this.loadedMessageSessions.add(cleaned.id);
          this.unverifiedEmptySessions.add(cleaned.id);
        }
        return cleaned;
      });

    if (Array.isArray(parsed.deletedImportIds)) {
      this.importTombstones = new Set(parsed.deletedImportIds.filter((x): x is string => typeof x === 'string' && x.length > 0));
    }

    // Keep only live Chud Code runs in state.json; historical Claude JSONL is scanned & cached off-thread
    const liveLedger = (parsed.ledger || []).filter((e) => e.source === 'live');
    const projects: Project[] = (Array.isArray(parsed.projects) ? parsed.projects : [])
      .filter((p): p is Project => Boolean(p && typeof p === 'object' && typeof p.id === 'string' && typeof p.path === 'string'))
      .map((p) => {
        const explicit = typeof p.displayName === 'string' ? normalizeProjectDisplayName(p.displayName) : '';
        const folderName = projectFolderBasename(p.path) || p.path;
        if (explicit) {
          return { ...p, displayName: explicit, name: explicit };
        }
        const cleaned: Project = { ...p, name: (typeof p.name === 'string' && p.name.trim()) || folderName };
        delete cleaned.displayName;
        return cleaned;
      });

    return {
      isLegacyV1,
      snap: {
        projects,
        sessions,
        ledger: liveLedger,
        settings: mergedSettings,
      },
    };
  }

  /** Whether `sessions/<id>.json` existed when the store started (one directory listing). */
  private sessionFileExistsAtStartup(sessionId: string): boolean {
    if (!this.startupSessionFiles) {
      try {
        this.startupSessionFiles = new Set(fs.readdirSync(this.sessionsDir));
      } catch {
        this.startupSessionFiles = new Set();
      }
    }
    return this.startupSessionFiles.has(safeSessionFilename(sessionId));
  }

  private sessionFileIsEmptyInMemory(sessionId: string): boolean {
    const s = this.state?.sessions.find((x) => x && x.id === sessionId);
    return !s || !Array.isArray(s.messages) || s.messages.length === 0;
  }

  /**
   * Reads `sessions/<id>.json`. Only a JSON SyntaxError (or a non-array) is corruption, and then the
   * file is moved aside first; any I/O error (EBUSY/EPERM from antivirus, etc.) is reported as such
   * and the file is left exactly as it is.
   */
  private readSessionFile(sessionId: string): SessionFileRead {
    const file = this.sessionFilePath(sessionId);
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' };
      console.error(`[store] session file ${file} could not be read (will retry):`, err);
      return { kind: 'ioerror', error: err };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      if (!(err instanceof SyntaxError)) return { kind: 'ioerror', error: err };
      parsed = undefined;
    }
    if (Array.isArray(parsed)) return { kind: 'ok', messages: parsed as ChatMessage[], rawLength: raw.length };
    // Corrupt: keep the bytes somewhere before anything can overwrite them.
    const kept = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      fs.renameSync(file, kept);
    } catch {
      try {
        fs.copyFileSync(file, kept);
        fs.rmSync(file, { force: true });
      } catch (err) {
        // Could not set it aside: treat it like an I/O error so nothing writes over it.
        console.error(`[store] session file ${file} is unreadable and could not be moved aside:`, err);
        return { kind: 'ioerror', error: err };
      }
    }
    console.error(`[store] session file ${file} was not valid JSON; kept it as ${kept}`);
    return { kind: 'corrupt' };
  }

  /** Ensures a session's messages have been loaded from `<dataDir>/sessions/<id>.json`. */
  ensureSessionMessages(session: Session): Session {
    if (!session || !session.id) return session;
    if (this.loadedMessageSessions.has(session.id)) {
      if (session.messagesLoaded === false) session.messagesLoaded = true;
      this.sessionLastAccessedAt.set(session.id, Date.now());
      return session;
    }
    // Messages may already be in memory (pushed onto the snapshot, or added after a failed read):
    // they are merged with the file, never written over it.
    const pending = Array.isArray(session.messages) ? session.messages : [];
    const read = this.readSessionFile(session.id);
    if (read.kind === 'ioerror') {
      // Leave it unloaded: messageCount and the file stay as they are, and the next access retries.
      session.messagesLoaded = false;
      if (pending.length > 0) this.retrySaveLater(session.id);
      return session;
    }
    this.loadedMessageSessions.add(session.id);
    this.sessionLastAccessedAt.set(session.id, Date.now());
    this.unverifiedEmptySessions.delete(session.id);
    if (read.kind === 'ok') {
      this.fileBackedSessions.add(session.id);
      this.sessionLoadedBytes.set(session.id, read.rawLength);
      const msgs = mergeSessionMessages(read.messages, pending);
      const externalized = externalizeMessageImages(this.dataDir, msgs);
      session.messages = msgs;
      session.messagesLoaded = true;
      syncSessionMetadata(session);
      if (externalized || pending.length > 0) {
        this.dirtySessionIds.add(session.id);
        this.scheduleSave();
      } else {
        this.savedMessageSig.set(session.id, sessionMessagesSignature(session));
      }
      return session;
    }
    // missing, or corrupt and moved aside
    session.messages = pending;
    session.messagesLoaded = true;
    syncSessionMetadata(session);
    if (pending.length > 0) this.dirtySessionIds.add(session.id);
    else this.savedMessageSig.set(session.id, sessionMessagesSignature(session));
    return session;
  }

  /** Async counterpart to `readSessionFile` so cold opens never stall the main thread on disk I/O. */
  private async readSessionFileAsync(sessionId: string): Promise<SessionFileRead> {
    const file = this.sessionFilePath(sessionId);
    let raw: string;
    try {
      raw = await fs.promises.readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' };
      console.error(`[store] session file ${file} could not be read (will retry):`, err);
      return { kind: 'ioerror', error: err };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      if (!(err instanceof SyntaxError)) return { kind: 'ioerror', error: err };
      parsed = undefined;
    }
    if (Array.isArray(parsed)) return { kind: 'ok', messages: parsed as ChatMessage[], rawLength: raw.length };
    const kept = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      await fs.promises.rename(file, kept);
    } catch {
      try {
        await fs.promises.copyFile(file, kept);
        await fs.promises.rm(file, { force: true });
      } catch (err) {
        console.error(`[store] session file ${file} is unreadable and could not be moved aside:`, err);
        return { kind: 'ioerror', error: err };
      }
    }
    console.error(`[store] session file ${file} was not valid JSON; kept it as ${kept}`);
    return { kind: 'corrupt' };
  }

  /** Non-blocking counterpart to `ensureSessionMessages`, with in-flight read deduplication. */
  async ensureSessionMessagesAsync(session: Session): Promise<Session> {
    if (!session || !session.id) return session;
    if (this.loadedMessageSessions.has(session.id)) {
      if (session.messagesLoaded === false) session.messagesLoaded = true;
      this.sessionLastAccessedAt.set(session.id, Date.now());
      return session;
    }
    const existing = this.loadingSessionPromises.get(session.id);
    if (existing) return existing;
    const p = (async () => {
      const read = await this.readSessionFileAsync(session.id);
      // An intervening synchronous load/send may have already populated this session.
      if (this.loadedMessageSessions.has(session.id)) {
        if (session.messagesLoaded === false) session.messagesLoaded = true;
        this.sessionLastAccessedAt.set(session.id, Date.now());
        return session;
      }
      const pending = Array.isArray(session.messages) ? session.messages : [];
      if (read.kind === 'ioerror') {
        session.messagesLoaded = false;
        if (pending.length > 0) this.retrySaveLater(session.id);
        return session;
      }
      this.loadedMessageSessions.add(session.id);
      this.sessionLastAccessedAt.set(session.id, Date.now());
      this.unverifiedEmptySessions.delete(session.id);
      if (read.kind === 'ok') {
        this.fileBackedSessions.add(session.id);
        this.sessionLoadedBytes.set(session.id, read.rawLength);
        const msgs = mergeSessionMessages(read.messages, pending);
        const externalized = externalizeMessageImages(this.dataDir, msgs);
        session.messages = msgs;
        session.messagesLoaded = true;
        syncSessionMetadata(session);
        if (externalized || pending.length > 0) {
          this.dirtySessionIds.add(session.id);
          this.scheduleSave();
        } else {
          this.savedMessageSig.set(session.id, sessionMessagesSignature(session));
        }
        return session;
      }
      session.messages = pending;
      session.messagesLoaded = true;
      syncSessionMetadata(session);
      if (pending.length > 0) this.dirtySessionIds.add(session.id);
      else this.savedMessageSig.set(session.id, sessionMessagesSignature(session));
      return session;
    })().finally(() => {
      if (this.loadingSessionPromises.get(session.id) === p) {
        this.loadingSessionPromises.delete(session.id);
      }
    });
    this.loadingSessionPromises.set(session.id, p);
    return p;
  }

  private retryTimer: NodeJS.Timeout | null = null;
  /** A session couldn't be read but has unsaved messages: try again in a few seconds. */
  private retrySaveLater(sessionId: string): void {
    this.dirtySessionIds.add(sessionId);
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.scheduleSave();
    }, 3000);
    this.retryTimer.unref?.();
  }

  /** Returns true if this session's messages are currently loaded in memory. */
  isSessionLoaded(sessionId: string): boolean {
    return this.loadedMessageSessions.has(sessionId);
  }

  /** Explicitly mark a session as needing its per-session messages file persisted on next save. */
  markSessionDirty(sessionId: string): void {
    if (!sessionId) return;
    this.dirtySessionIds.add(sessionId);
    this.sessionLastAccessedAt.set(sessionId, Date.now());
  }

  /** Updates the LRU access timestamp for one or more sessions without loading them from disk. */
  touchSessions(sessionIds: Iterable<string>, nowMs = Date.now()): void {
    for (const id of sessionIds) {
      if (id && this.loadedMessageSessions.has(id)) {
        this.sessionLastAccessedAt.set(id, nowMs);
      }
    }
  }

  /** Expands a set of session IDs to include all of their descendants (header-only, no disk reads). */
  collectSubtreeIds(rootIds: Iterable<string>): Set<string> {
    const out = new Set<string>();
    for (const id of rootIds) if (id) out.add(id);
    if (out.size === 0) return out;
    let added = true;
    while (added) {
      added = false;
      for (const s of this.state.sessions) {
        if (s && s.parentId && out.has(s.parentId) && !out.has(s.id)) {
          out.add(s.id);
          added = true;
        }
      }
    }
    return out;
  }

  /**
   * Losslessly evicts idle, clean, file-backed session message arrays from main-process RAM once the
   * loaded set exceeds `maxLoadedSessions` or `maxLoadedBytes`. Evicted sessions keep all header
   * metadata and reload transparently from `sessions/<id>.json` on next access.
   */
  evictIdleSessions(opts?: EvictIdleSessionsOptions): EvictIdleSessionsResult {
    const maxLoadedSessions = opts?.maxLoadedSessions ?? DEFAULT_MAX_LOADED_SESSIONS;
    const maxLoadedBytes = opts?.maxLoadedBytes ?? DEFAULT_MAX_LOADED_BYTES;
    const minIdleMs = opts?.minIdleMs ?? DEFAULT_EVICT_MIN_IDLE_MS;
    const nowMs = opts?.nowMs ?? Date.now();

    const loadedNonEmpty: Array<{ session: Session; bytes: number }> = [];
    let retainedBytes = 0;
    for (const s of this.state.sessions) {
      if (!s || !s.id || !this.loadedMessageSessions.has(s.id)) continue;
      if (!Array.isArray(s.messages) || s.messages.length === 0) continue;
      const bytes = this.sessionLoadedBytes.get(s.id) ?? estimateMessagesApproxBytes(s.messages);
      loadedNonEmpty.push({ session: s, bytes });
      retainedBytes += bytes;
    }
    let retainedCount = loadedNonEmpty.length;
    if (this.writing || (retainedCount <= maxLoadedSessions && retainedBytes <= maxLoadedBytes)) {
      return { evictedIds: [], freedBytes: 0, retainedCount, retainedBytes };
    }

    // Protect caller-pinned IDs plus every running/busy session and its ancestors & descendants.
    const protectedSet = new Set<string>(opts?.protectedIds ?? []);
    const byId = new Map<string, Session>();
    for (const s of this.state.sessions) if (s?.id) byId.set(s.id, s);
    const activeSeeds: string[] = [];
    for (const s of this.state.sessions) {
      if (!s?.id) continue;
      if (s.status === 'running' || this.sessionBusyCheck?.(s.id)) {
        activeSeeds.push(s.id);
        let cur: Session | undefined = s;
        let depth = 0;
        while (cur?.parentId && depth++ < 32) {
          protectedSet.add(cur.parentId);
          cur = byId.get(cur.parentId);
        }
      }
    }
    for (const id of this.collectSubtreeIds(activeSeeds)) protectedSet.add(id);

    const candidates: Array<{ session: Session; bytes: number; lastAccessedAt: number }> = [];
    for (const { session: s, bytes } of loadedNonEmpty) {
      if (protectedSet.has(s.id)) continue;
      if (!this.fileBackedSessions.has(s.id)) continue;
      if (this.unverifiedEmptySessions.has(s.id)) continue;
      if (this.dirtySessionIds.has(s.id)) continue;
      if (this.loadingSessionPromises.has(s.id)) continue;
      // Signature check guarantees zero direct in-memory mutations since the last verified save.
      if (this.savedMessageSig.get(s.id) !== sessionMessagesSignature(s)) continue;
      const lastAccessedAt = this.sessionLastAccessedAt.get(s.id) ?? 0;
      if (nowMs - lastAccessedAt < minIdleMs) continue;
      candidates.push({ session: s, bytes, lastAccessedAt });
    }

    // Oldest-accessed first; tie-break by largest footprint so heavy idle chats free RAM first.
    candidates.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt || b.bytes - a.bytes);

    const evictedIds: string[] = [];
    let freedBytes = 0;
    for (const c of candidates) {
      if (retainedCount <= maxLoadedSessions && retainedBytes <= maxLoadedBytes) break;
      const s = c.session;
      syncSessionMetadata(s);
      s.messages = [];
      s.messagesLoaded = false;
      this.loadedMessageSessions.delete(s.id);
      this.savedMessageSig.delete(s.id);
      this.sessionLastAccessedAt.delete(s.id);
      this.sessionLoadedBytes.delete(s.id);
      retainedCount--;
      retainedBytes -= c.bytes;
      freedBytes += c.bytes;
      evictedIds.push(s.id);
    }

    return { evictedIds, freedBytes, retainedCount, retainedBytes };
  }

  /** Builds a lightweight session header (messages stripped) for disk index or renderer summaries. */
  toSessionSummary(s: Session, includeMessagesLoadedFlag: boolean): Session {
    if (!s || typeof s !== 'object') return s;
    if (this.loadedMessageSessions.has(s.id) || (Array.isArray(s.messages) && s.messages.length > 0)) {
      syncSessionMetadata(s);
    }
    const summary: Session = {
      ...s,
      messages: [],
    };
    delete summary.messagesStale;
    delete summary.messagesPartial;
    if (includeMessagesLoadedFlag) {
      // Only a loaded session can be reported as loaded-and-empty; anything else the renderer loads.
      summary.messagesLoaded = s.messageCount === 0 && this.loadedMessageSessions.has(s.id);
    } else {
      delete summary.messagesLoaded;
    }
    return summary;
  }

  /** Builds the compact v2 state object written to state.json (session messages stored separately). */
  private buildIndexForDisk(): PersistedStateV2 {
    return {
      storageVersion: STORAGE_VERSION,
      projects: this.state.projects,
      sessions: this.state.sessions.map((s) => this.toSessionSummary(s, false)),
      ledger: this.state.ledger,
      settings: this.state.settings,
      ...(this.importTombstones.size > 0 ? { deletedImportIds: [...this.importTombstones] } : {}),
    };
  }

  /** Finds loaded sessions whose messages need to be written to `sessions/<id>.json`. */
  private collectDirtySessions(): { session: Session; sig: string }[] {
    const dirty: { session: Session; sig: string }[] = [];
    for (const s of this.state.sessions) {
      if (!s || !s.id) continue;
      // Support callers/tests that push a populated Session directly onto `getSnapshot().sessions`,
      // and sessions that got messages after a failed read: merge with the file first.
      if (!this.loadedMessageSessions.has(s.id) && Array.isArray(s.messages) && s.messages.length > 0) {
        this.ensureSessionMessages(s);
        if (this.loadedMessageSessions.has(s.id)) this.dirtySessionIds.add(s.id);
      }
      if (!this.loadedMessageSessions.has(s.id)) continue;
      // Cheap signature first: untouched sessions skip the full walks (image externalizing and
      // metadata; the index build re-syncs metadata for loaded sessions anyway).
      let sig = sessionMessagesSignature(s);
      if (!this.dirtySessionIds.has(s.id) && this.savedMessageSig.get(s.id) === sig) continue;
      if (this.unverifiedEmptySessions.has(s.id) && !this.verifyEmptySession(s)) continue;
      if (externalizeMessageImages(this.dataDir, s.messages)) {
        this.dirtySessionIds.add(s.id);
      }
      syncSessionMetadata(s);
      sig = sessionMessagesSignature(s);
      dirty.push({ session: s, sig });
    }
    return dirty;
  }

  /**
   * Before the first write of a session that was taken as empty at startup: if a file turned up
   * after all (e.g. the startup listing failed), merge its messages in. False = can't tell yet
   * (I/O error), so this session isn't written this round.
   */
  private verifyEmptySession(s: Session): boolean {
    const read = this.readSessionFile(s.id);
    if (read.kind === 'ioerror') {
      this.retrySaveLater(s.id);
      return false;
    }
    this.unverifiedEmptySessions.delete(s.id);
    if (read.kind === 'ok') {
      this.fileBackedSessions.add(s.id);
      s.messages = mergeSessionMessages(read.messages, Array.isArray(s.messages) ? s.messages : []);
      this.dirtySessionIds.add(s.id);
    }
    return true;
  }

  /**
   * Minimum gap before the next throttled save: 250 ms, or 8x what the last save cost the main thread
   * (a 36 MB state that takes ~100 ms to write is saved at most about once a second).
   */
  saveIntervalMs(): number {
    const base = Math.max(MIN_SAVE_INTERVAL_MS, Math.round(this.lastSaveBusyMs * SAVE_INTERVAL_FACTOR));
    // A streaming turn changes its session many times a second; rewriting a multi-MB session file
    // that often is wasted work (quit still saves at once via saveNow).
    return this.hasRunningSession() ? Math.max(base, RUNNING_MIN_SAVE_INTERVAL_MS) : base;
  }

  private hasRunningSession(): boolean {
    for (const s of this.state.sessions) if (s && s.status === 'running') return true;
    return false;
  }

  scheduleSave(dirtySessionId?: string): void {
    if (dirtySessionId) this.dirtySessionIds.add(dirtySessionId);
    // Throttle, not debounce: a steady stream of changes must not postpone the save forever.
    if (this.saveTimer) return;
    if (this.writing) {
      this.dirtyWhileWriting = true;
      return;
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.saveInBackground();
    }, this.saveIntervalMs());
  }

  /**
   * Save right now, synchronously (quit, relaunch, or before something that must find the file
   * current). Takes over from a background save in progress. Compact JSON, written piece by piece
   * into state.json.tmp and renamed over state.json. Never throws: a transient EPERM/EBUSY
   * (antivirus/indexer holding the file) must not take down the main process — retry shortly instead.
   */
  saveNow(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    // A background save in flight stops at its next piece and never renames (it stays registered
    // in `writing` until it has closed its file, so no new background save can reuse that file).
    if (this.writing) this.writing.aborted = true;
    this.dirtyWhileWriting = false;
    const tmp = `${this.statePath}.tmp`;
    const started = performance.now();
    let fd: number | null = null;
    try {
      const dirty = this.collectDirtySessions();
      for (const { session, sig } of dirty) {
        this.writeSessionMessagesSync(session.id, session.messages);
        this.dirtySessionIds.delete(session.id);
        this.savedMessageSig.set(session.id, sig);
      }
      const indexForDisk = this.buildIndexForDisk();
      fd = fs.openSync(tmp, 'w');
      let pending: string[] = [];
      let pendingChars = 0;
      for (const piece of stateJsonPieces(indexForDisk)) {
        pending.push(piece);
        pendingChars += piece.length;
        if (pendingChars >= SAVE_CHUNK_CHARS) {
          writeAllSync(fd, pending.join(''));
          pending = [];
          pendingChars = 0;
        }
      }
      if (pending.length) writeAllSync(fd, pending.join(''));
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, this.statePath);
      this.saveFailures = 0;
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      this.onSaveFailed(err, () => this.saveNow());
    } finally {
      this.lastSaveBusyMs = performance.now() - started;
    }
  }

  /**
   * The throttled save: same bytes as saveNow, but the file is written asynchronously between pieces,
   * so the main thread is only busy while one batch of sessions is turned into JSON.
   */
  private async saveInBackground(): Promise<void> {
    if (this.writing) {
      this.dirtyWhileWriting = true;
      return;
    }
    const job = { aborted: false };
    this.writing = job;
    this.dirtyWhileWriting = false;
    // Its own temp name: a saveNow that takes over must never share a file with a write still in flight.
    const tmp = `${this.statePath}.bg.tmp`;
    let busy = 0;
    let handle: fs.promises.FileHandle | null = null;
    let failed: unknown = null;
    try {
      const tCollect = performance.now();
      const dirty = this.collectDirtySessions();
      busy += performance.now() - tCollect;

      for (const { session, sig } of dirty) {
        if (job.aborted) break;
        if (this.deletedSessionIds.has(session.id)) continue;
        // Take a shallow snapshot of the message array so appends during await don't corrupt the write
        const msgCopy = session.messages.slice();
        busy += await this.writeSessionMessagesAsync(session.id, msgCopy, job);
        if (!job.aborted && !this.deletedSessionIds.has(session.id)) {
          // Only clear dirty flag if the session didn't mutate again while awaiting disk I/O
          if (sessionMessagesSignature(session) === sig) {
            this.dirtySessionIds.delete(session.id);
            this.savedMessageSig.set(session.id, sig);
          } else {
            this.dirtyWhileWriting = true;
          }
        }
      }

      if (!job.aborted) {
        const indexForDisk = this.buildIndexForDisk();
        handle = await fs.promises.open(tmp, 'w');
        let t0 = performance.now();
        let pending: string[] = [];
        let pendingChars = 0;
        for (const piece of stateJsonPieces(indexForDisk)) {
          pending.push(piece);
          pendingChars += piece.length;
          if (pendingChars >= SAVE_CHUNK_CHARS) {
            const text = pending.join('');
            pending = [];
            pendingChars = 0;
            busy += performance.now() - t0;
            await handle.writeFile(text, 'utf8');
            if (job.aborted) break;
            t0 = performance.now();
          }
        }
        if (!job.aborted) {
          if (pending.length) {
            const text = pending.join('');
            busy += performance.now() - t0;
            await handle.writeFile(text, 'utf8');
          } else {
            busy += performance.now() - t0;
          }
        }
        await handle.close();
        handle = null;
        // No await between this check and the rename: a saveNow can't slip in between.
        if (!job.aborted) {
          const t1 = performance.now();
          fs.renameSync(tmp, this.statePath);
          busy += performance.now() - t1;
          this.saveFailures = 0;
        }
      }
    } catch (err) {
      failed = err;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
    if (this.writing === job) this.writing = null;
    if (job.aborted || failed) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
    if (job.aborted) {
      // saveNow wrote the state itself; only changes made after it still need a save.
      if (this.dirtyWhileWriting) {
        this.dirtyWhileWriting = false;
        this.scheduleSave();
      }
      return;
    }
    this.lastSaveBusyMs = busy;
    if (failed) {
      this.onSaveFailed(failed, () => void this.saveInBackground());
      return;
    }
    if (this.dirtyWhileWriting) {
      this.dirtyWhileWriting = false;
      this.scheduleSave();
    }
  }

  private onSaveFailed(err: unknown, retry: () => void): void {
    this.saveFailures++;
    console.error(`[store] saving state.json failed (attempt ${this.saveFailures}):`, err);
    if (this.saveFailures <= 5 && !this.saveTimer) {
      this.saveTimer = setTimeout(() => {
        this.saveTimer = null;
        retry();
      }, 500 * this.saveFailures);
    }
  }

  /** Resolves when no background save is writing (tests and shutdown paths). */
  async whenSaved(): Promise<void> {
    while (this.writing || this.saveTimer) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  private saveFailures = 0;

  getDataDir(): string {
    return this.dataDir;
  }

  getSnapshot(): AppStateSnapshot {
    return this.state;
  }

  /**
   * Snapshot for the renderer (`state:get`): sends lightweight session headers for idle chats
   * (`messages: []`, `messagesLoaded: false`) and full messages only for actively running sessions
   * (so a mid-turn reload shows live output right away without shipping 100+ MB of inactive chats).
   */
  getRendererStateSnapshot(): AppStateSnapshot {
    const runningIds = new Set<string>();
    for (const s of this.state.sessions) {
      if (s && s.status === 'running') runningIds.add(s.id);
    }
    return {
      projects: this.state.projects,
      sessions: this.state.sessions.map((s) => {
        if (!s) return s;
        if (runningIds.has(s.id) || (s.parentId && runningIds.has(s.parentId))) {
          return this.ensureSessionMessages(s);
        }
        return this.toSessionSummary(s, true);
      }),
      ledger: this.state.ledger,
      settings: this.state.settings,
    };
  }

  /** Loads and returns a session together with all of its descendant subagent sessions. */
  getSessionWithDescendants(sessionId: string): Session[] {
    const root = this.getSession(sessionId);
    if (!root) return [];
    const out: Session[] = [root];
    const seen = new Set<string>([root.id]);
    let added = true;
    while (added) {
      added = false;
      for (const s of this.state.sessions) {
        if (s && s.parentId && seen.has(s.parentId) && !seen.has(s.id)) {
          seen.add(s.id);
          out.push(this.ensureSessionMessages(s));
          added = true;
        }
      }
    }
    return out;
  }

  /** Collects a session and all descendant session objects without loading their message files yet. */
  private collectSubtreeSummaries(sessionId: string): Session[] {
    const root = this.getSessionSummary(sessionId);
    if (!root) return [];
    const out: Session[] = [root];
    const seen = new Set<string>([root.id]);
    let added = true;
    while (added) {
      added = false;
      for (const s of this.state.sessions) {
        if (s && s.parentId && seen.has(s.parentId) && !seen.has(s.id)) {
          seen.add(s.id);
          out.push(s);
          added = true;
        }
      }
    }
    return out;
  }

  /**
   * Fast Phase-1 cold open: asynchronously loads ONLY the root session and, when huge, returns a
   * recent tail slice (`messagesPartial: true`) so the renderer shows the latest messages right
   * away while Phase 2 hydrates the full root history and descendant subagents in the background.
   */
  async getSessionFastAsync(sessionId: string): Promise<{ sessions: Session[]; complete: boolean }> {
    const subtree = this.collectSubtreeSummaries(sessionId);
    if (subtree.length === 0) return { sessions: [], complete: true };
    const root = await this.ensureSessionMessagesAsync(subtree[0]!);
    if (root.messagesLoaded === false) return { sessions: [root], complete: true };
    const hasUnloadedDescendant = subtree.slice(1).some((s) => !this.loadedMessageSessions.has(s.id));
    const tail = sliceRecentTailMessages(root.messages);
    if (!tail.partial && !hasUnloadedDescendant) {
      return { sessions: subtree, complete: true };
    }
    const fastRoot: Session = tail.partial
      ? { ...root, messages: tail.messages, messagesLoaded: true, messagesPartial: true }
      : root;
    return { sessions: [fastRoot], complete: false };
  }

  /** Async version of `getSessionWithDescendants` with bounded disk concurrency and event-loop yields. */
  async getSessionWithDescendantsAsync(sessionId: string, concurrency = 4): Promise<Session[]> {
    const subtree = this.collectSubtreeSummaries(sessionId);
    if (subtree.length === 0) return [];
    await this.ensureSessionMessagesAsync(subtree[0]!);
    const descendants = subtree.slice(1).filter((s) => !this.loadedMessageSessions.has(s.id));
    const batchSize = Math.max(1, concurrency);
    for (let i = 0; i < descendants.length; i += batchSize) {
      const batch = descendants.slice(i, i + batchSize);
      await Promise.all(batch.map((s) => this.ensureSessionMessagesAsync(s)));
      if (i + batchSize < descendants.length) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }
    return subtree;
  }

  /**
   * Bounded cold-start prefetch: warms the top N most recently active root sessions into main-process
   * memory asynchronously right after startup so the user's first click hits RAM (0 ms disk/parse).
   */
  async prefetchRecentSessions(opts?: { maxSessions?: number; maxTotalBytes?: number }): Promise<number> {
    const maxSessions = opts?.maxSessions ?? 5;
    const maxTotalBytes = opts?.maxTotalBytes ?? 24 * 1024 * 1024;
    if (maxSessions <= 0 || maxTotalBytes <= 0) return 0;
    const candidates = this.state.sessions
      .filter((s) => s && !s.parentId && !s.archived && !this.loadedMessageSessions.has(s.id))
      .sort(
        (a, b) =>
          Math.max(b.lastMessageAt || 0, b.updatedAt || 0, b.createdAt || 0) -
          Math.max(a.lastMessageAt || 0, a.updatedAt || 0, a.createdAt || 0)
      );
    let loaded = 0;
    let totalBytes = 0;
    for (const s of candidates) {
      if (loaded >= maxSessions) break;
      if (this.loadedMessageSessions.has(s.id)) continue;
      let size = 0;
      try {
        const st = await fs.promises.stat(this.sessionFilePath(s.id));
        if (!st.isFile()) continue;
        size = st.size;
      } catch {
        continue;
      }
      if (size > maxTotalBytes || (loaded > 0 && totalBytes + size > maxTotalBytes)) continue;
      await this.ensureSessionMessagesAsync(s);
      totalBytes += size;
      loaded++;
      await new Promise<void>((r) => setImmediate(r));
    }
    return loaded;
  }

  getSettings(): AppSettings {
    return this.state.settings;
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const cleanPatch = { ...(patch as Record<string, unknown>) };
    stripLegacySettings(cleanPatch);
    this.state.settings = {
      ...this.state.settings,
      ...(cleanPatch as Partial<AppSettings>),
      customTheme: patch.customTheme
        ? { ...this.state.settings.customTheme, ...patch.customTheme }
        : this.state.settings.customTheme,
      discordRpc: patch.discordRpc
        ? normalizeDiscordRpcSettings({ ...this.state.settings.discordRpc, ...patch.discordRpc })
        : this.state.settings.discordRpc,
      remoteControl: patch.remoteControl
        ? {
            ...DEFAULT_REMOTE_CONTROL,
            ...(this.state.settings.remoteControl || {}),
            ...patch.remoteControl,
          }
        : this.state.settings.remoteControl,
      customCliPaths: patch.customCliPaths
        ? { ...this.state.settings.customCliPaths, ...patch.customCliPaths }
        : this.state.settings.customCliPaths,
      budgets: patch.budgets
        ? {
            claude: { ...this.state.settings.budgets.claude, ...(patch.budgets.claude || {}) },
            antigravity: { ...this.state.settings.budgets.antigravity, ...(patch.budgets.antigravity || {}) },
            gemini: { ...this.state.settings.budgets.gemini, ...(patch.budgets.gemini || {}) },
            ollama: { ...this.state.settings.budgets.ollama, ...(patch.budgets.ollama || {}) },
            codex: { ...DEFAULT_BUDGETS.codex, ...this.state.settings.budgets.codex, ...(patch.budgets.codex || {}) },
          }
        : this.state.settings.budgets,
      pricing: patch.pricing ? { ...this.state.settings.pricing, ...patch.pricing } : this.state.settings.pricing,
    };
    stripLegacySettings(this.state.settings as unknown as Record<string, unknown>);
    this.scheduleSave();
    return this.state.settings;
  }

  addProject(folderPath: string): Project {
    const normalized = path.resolve(folderPath);
    const existing = this.state.projects.find((p) => p.path.toLowerCase() === normalized.toLowerCase());
    if (existing) return existing;

    const project: Project = {
      id: crypto.randomUUID(),
      name: path.basename(normalized) || normalized,
      path: normalized,
      createdAt: Date.now(),
      collapsed: false,
    };
    this.state.projects.unshift(project);
    this.scheduleSave();
    return project;
  }

  removeProject(projectId: string): void {
    const removed = this.state.sessions.filter((s) => s && s.projectId === projectId);
    this.state.projects = this.state.projects.filter((p) => p.id !== projectId);
    this.state.sessions = this.state.sessions.filter((s) => s.projectId !== projectId);
    // Not tombstoned: removing a project is not deleting its chats, and a later import may bring them back.
    for (const s of removed) this.forgetSession(s, false);
    this.scheduleSave();
  }

  /**
   * Display-only rename stored against the existing project id without altering `path`,
   * sessions, git repositories, branches, or worktrees.
   */
  renameProject(projectId: string, displayName: string): Project | null {
    const proj = this.state.projects.find((p) => p.id === projectId);
    if (!proj) return null;
    const clean = normalizeProjectDisplayName(displayName);
    if (!clean) return null;
    proj.displayName = clean;
    proj.name = clean;
    this.scheduleSave();
    return { ...proj };
  }

  /** Sets a project's delivery workflow mode ('solo' or 'collaborative-pr'). */
  setProjectWorkflowMode(projectId: string, mode: ProjectGitWorkflowMode): Project | null {
    const proj = this.state.projects.find((p) => p.id === projectId);
    if (!proj) return null;
    const normalized = normalizeWorkflowMode(mode);
    if (normalized === 'solo') delete proj.gitWorkflowMode;
    else proj.gitWorkflowMode = normalized;
    this.scheduleSave();
    return { ...proj };
  }

  /**
   * Consumes an optional one-shot `<dataDir>/pending-project-renames.json` map
   * (`{ [projectId]: displayName }`) at startup, persists the updated display names into
   * `state.json`, and removes the pending file so future UI renames always win.
   */
  private applyPendingProjectRenames(): void {
    const pendingPath = path.join(this.dataDir, 'pending-project-renames.json');
    if (!fs.existsSync(pendingPath)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
    } catch {
      try {
        fs.rmSync(pendingPath, { force: true });
      } catch {
        // ignore
      }
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      try {
        fs.rmSync(pendingPath, { force: true });
      } catch {
        // ignore
      }
      return;
    }
    let changed = false;
    for (const [projectId, rawName] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof rawName !== 'string') continue;
      const clean = normalizeProjectDisplayName(rawName);
      if (!clean) continue;
      const proj = this.state.projects.find((p) => p.id === projectId);
      if (!proj) continue;
      if (proj.displayName !== clean || proj.name !== clean) {
        proj.displayName = clean;
        proj.name = clean;
        changed = true;
      }
    }
    const consume = () => fs.rm(pendingPath, { force: true }, () => {});
    if (!changed) {
      consume();
      return;
    }
    // Consumed only once saved, so a crash in between just applies it again.
    void this.startupBackup.then(() => {
      this.saveNow();
      consume();
    });
  }

  /** Drops a removed session's bookkeeping and file (and, for a delete, tombstones it against re-import). */
  private forgetSession(s: Session, tombstone: boolean): void {
    const id = s.id;
    this.loadedMessageSessions.delete(id);
    this.sessionLastAccessedAt.delete(id);
    this.sessionLoadedBytes.delete(id);
    this.dirtySessionIds.delete(id);
    this.savedMessageSig.delete(id);
    this.unverifiedEmptySessions.delete(id);
    this.fileBackedSessions.delete(id);
    this.deletedSessionIds.add(id);
    if (tombstone && s.cliSessionId) this.addImportTombstone(s.cliSessionId);
    fs.rm(this.sessionFilePath(id), { force: true }, () => {});
  }

  private addImportTombstone(key: string): void {
    this.importTombstones.delete(key);
    this.importTombstones.add(key);
    if (this.importTombstones.size > MAX_IMPORT_TOMBSTONES) {
      const drop = this.importTombstones.size - MAX_IMPORT_TOMBSTONES;
      let i = 0;
      for (const k of this.importTombstones) {
        if (i++ >= drop) break;
        this.importTombstones.delete(k);
      }
    }
  }

  /** True when the Claude import must skip this CLI session (it was deleted in Chud Code). */
  isImportTombstoned(cliSessionId: string | undefined): boolean {
    return Boolean(cliSessionId && this.importTombstones.has(cliSessionId));
  }

  toggleProjectCollapsed(projectId: string, collapsed: boolean): void {
    const proj = this.state.projects.find((p) => p.id === projectId);
    if (proj) {
      proj.collapsed = collapsed;
      this.scheduleSave();
    }
  }

  reorderProjects(orderedProjectIds: string[]): Project[] {
    if (!Array.isArray(orderedProjectIds) || orderedProjectIds.length === 0) {
      return this.state.projects;
    }
    const byId = new Map(this.state.projects.map((p) => [p.id, p]));
    const next: Project[] = [];
    const seen = new Set<string>();
    for (const id of orderedProjectIds) {
      const p = byId.get(id);
      if (p && !seen.has(id)) {
        seen.add(id);
        next.push(p);
      }
    }
    for (const p of this.state.projects) {
      if (!seen.has(p.id)) next.push(p);
    }
    this.state.projects = next;
    this.scheduleSave();
    return this.state.projects;
  }

  getProject(projectId: string): Project | undefined {
    return this.state.projects.find((p) => p.id === projectId);
  }

  /** Header-only lookup (does not read `sessions/<id>.json` from disk). */
  getSessionSummary(sessionId: string): Session | undefined {
    return this.state.sessions.find((s) => s && s.id === sessionId);
  }

  /** Full session lookup: transparently loads `messages` from disk if not yet loaded. */
  getSession(sessionId: string): Session | undefined {
    const s = this.state.sessions.find((x) => x && x.id === sessionId);
    return s ? this.ensureSessionMessages(s) : undefined;
  }

  findChildByOriginTool(parentId: string, originToolUseId: string): Session | undefined {
    const s = this.state.sessions.find((x) => x && x.parentId === parentId && x.originToolUseId === originToolUseId);
    return s ? this.ensureSessionMessages(s) : undefined;
  }

  createSession(req: CreateSessionRequest & { originToolUseId?: string; id?: string }): Session {
    const claudeAccountId = accountForNewSession(
      this.state.settings,
      req.parentId ? this.getSessionSummary(req.parentId) ?? undefined : undefined,
      req.claudeAccountId
    );
    const price = resolveModelPrice(req.model, req.provider, this.state.settings.pricing);
    const now = Date.now();
    const session: Session = {
      // The roadmap scheduler reserves a session id in ROADMAP.json before it starts the session.
      id: req.id && !this.state.sessions.some((x) => x && x.id === req.id) ? req.id : crypto.randomUUID(),
      projectId: req.projectId,
      parentId: req.parentId,
      originToolUseId: req.originToolUseId,
      subagentRole: req.subagentRole,
      title: detach(req.title?.trim() || (req.parentId ? req.subagentRole || 'Subagent session' : 'New session')),
      provider: req.provider,
      model: req.model,
      effort: effortFor(req.provider, req.model, req.effort || 'high'),
      ...(ultracodeFor(req.provider, req.model, req.ultracode) ? { ultracode: true } : {}),
      ...(req.provider === 'codex' ? codexDefaults(req, this.state.settings) : {}),
      permissionMode: req.permissionMode || 'auto',
      ...(claudeAccountId ? { claudeAccountId } : {}),
      status: 'idle',
      messages: [],
      messagesLoaded: true,
      messageCount: 0,
      totalUsage: emptyUsage(),
      lastContextTokens: 0,
      totalCostUsd: 0,
      contextWindowTokens: price.contextWindow,
      createdAt: now,
      updatedAt: now,
      collapsed: false,
    };
    this.state.sessions.unshift(session);
    this.loadedMessageSessions.add(session.id);
    this.sessionLastAccessedAt.set(session.id, now);
    this.savedMessageSig.set(session.id, sessionMessagesSignature(session));
    this.scheduleSave();
    return session;
  }

  deleteSession(sessionId: string): void {
    const toDelete = new Set<string>(this.getDeleteCascade(sessionId));
    toDelete.add(sessionId);
    const removed = this.state.sessions.filter((s) => s && toDelete.has(s.id));
    this.state.sessions = this.state.sessions.filter((s) => !s || !toDelete.has(s.id));
    for (const s of removed) this.forgetSession(s, true);
    this.scheduleSave();
  }

  /** The ids deleteSession(sessionId) removes: the session and all its descendants (root first). */
  getDeleteCascade(sessionId: string): string[] {
    const toDelete = new Set<string>();
    if (!this.state.sessions.some((s) => s && s.id === sessionId)) return [];
    toDelete.add(sessionId);
    let added = true;
    while (added) {
      added = false;
      for (const s of this.state.sessions) {
        if (s && s.parentId && toDelete.has(s.parentId) && !toDelete.has(s.id)) {
          toDelete.add(s.id);
          added = true;
        }
      }
    }
    return [...toDelete];
  }

  renameSession(sessionId: string, title: string): Session | null {
    const s = this.getSessionSummary(sessionId);
    if (!s) return null;
    const clean = cleanSessionTitle(title);
    if (!clean) return s;
    s.title = clean;
    s.titleRenamed = true;
    s.updatedAt = Date.now();
    this.scheduleSave();
    return s;
  }

  clearSessionMessages(sessionId: string): Session | null {
    const s = this.getSessionSummary(sessionId);
    if (!s) return null;
    this.loadedMessageSessions.add(s.id);
    this.sessionLastAccessedAt.set(s.id, Date.now());
    this.sessionLoadedBytes.delete(s.id);
    // An explicit clear: the file may go, whatever this run knows about it.
    this.fileBackedSessions.add(s.id);
    this.unverifiedEmptySessions.delete(s.id);
    s.messages = [];
    s.messagesLoaded = true;
    s.cliSessionId = undefined;
    s.lastContextTokens = 0;
    s.status = 'idle';
    s.stateDetail = undefined;
    s.activeBackgroundTasks = undefined;
    s.autoResume = undefined;
    s.updatedAt = Date.now();
    syncSessionMetadata(s);
    this.dirtySessionIds.add(s.id);
    this.scheduleSave();
    return s;
  }

  updateSessionConfig(sessionId: string, patchIn: SessionConfigPatch): Session | null {
    const s = this.getSessionSummary(sessionId);
    if (!s) return null;
    const patch: SessionConfigPatch = { ...patchIn };
    // A chat's Claude account only changes through ClaudeAccountsService.setSessionAccount.
    delete (patch as { claudeAccountId?: unknown }).claudeAccountId;
    // GPT effort / tier ids come from Codex's model/list: plain ids only; '' or null clears them.
    for (const key of ['codexEffort', 'codexServiceTier'] as const) {
      if (!(key in patch)) continue;
      const v = patch[key] as unknown;
      if (v === null || v === '') patch[key] = undefined;
      else if (typeof v !== 'string' || !CODEX_ID_RE.test(v)) delete patch[key];
    }
    // Full access (GPT chats only): only a literal `true` turns it on; anything else turns it off.
    // Picking a permission mode (any caller) or leaving GPT also turns it off, so it never lingers.
    const wantsFullAccess = patch.codexFullAccess === true;
    if ('codexFullAccess' in patch) patch.codexFullAccess = wantsFullAccess ? true : undefined;
    else if ('permissionMode' in patch || (patch.provider && patch.provider !== 'codex')) patch.codexFullAccess = undefined;
    if ((patch.provider ?? s.provider) !== 'codex') patch.codexFullAccess = undefined;
    if (wantsFullAccess && 'permissionMode' in patch && patch.permissionMode === 'plan') patch.codexFullAccess = undefined;
    const providerChanged = patch.provider && patch.provider !== s.provider;
    Object.assign(s, patch);
    if (s.codexFullAccess === undefined) delete s.codexFullAccess;
    if (providerChanged) {
      // Switching provider resets the CLI resume session ID cleanly
      s.cliSessionId = undefined;
    }
    // A switch to Gemini, or to a Claude model without "max", must not carry "max" across.
    if (patch.effort || patch.model || patch.provider) s.effort = effortFor(s.provider, s.model, s.effort);
    if (!ultracodeFor(s.provider, s.model, s.ultracode)) delete s.ultracode;
    if (patch.model || patch.provider) {
      const price = resolveModelPrice(s.model, s.provider, this.state.settings.pricing);
      s.contextWindowTokens = price.contextWindow;
    }
    s.updatedAt = Date.now();
    this.scheduleSave();
    return s;
  }

  /**
   * Batch-updates Threads sidebar triage fields (pin, settle, snooze, order keys, lastVisitedAt)
   * without touching message files or bumping `updatedAt`.
   */
  updateSessionTriage(updates: Array<{ sessionId: string; patch: SessionTriagePatch }>): Session[] {
    if (!Array.isArray(updates) || updates.length === 0) return [];
    const allowed: ReadonlyArray<keyof SessionTriagePatch> = [
      'pinnedAt',
      'pinOrderKey',
      'activeOrderKey',
      'activeOrderAt',
      'settledOverride',
      'settledAt',
      'unsettledAt',
      'snoozedAt',
      'snoozedUntil',
      'lastVisitedAt',
      'archived',
      'archivedAt',
    ];
    const changed: Session[] = [];
    for (const item of updates) {
      if (!item || typeof item.sessionId !== 'string' || !item.patch || typeof item.patch !== 'object') {
        continue;
      }
      const s = this.getSessionSummary(item.sessionId);
      if (!s) continue;
      let dirty = false;
      for (const key of allowed) {
        if (!(key in item.patch)) continue;
        const val = item.patch[key];
        const nextVal = val === null ? undefined : val;
        if ((s as unknown as Record<string, unknown>)[key] !== nextVal) {
          if (nextVal === undefined) {
            delete (s as unknown as Record<string, unknown>)[key];
          } else {
            (s as unknown as Record<string, unknown>)[key] = nextVal;
          }
          dirty = true;
        }
      }
      if (dirty) {
        changed.push(this.isSessionLoaded(s.id) ? s : this.toSessionSummary(s, true));
      }
    }
    if (changed.length > 0) this.scheduleSave();
    return changed;
  }

  /**
   * Auto-settles inactive threads older than `settings.autoSettleAfterDays` (default 7 days),
   * matching t3code's ThreadSettlementService inactivity rule.
   */
  runAutoSettle(nowMs = Date.now(), pendingConfirmIds?: ReadonlySet<string>): Session[] {
    const rawDays = this.state.settings.autoSettleAfterDays;
    const autoSettleAfterDays = rawDays === undefined ? DEFAULT_AUTO_SETTLE_DAYS : rawDays;
    if (autoSettleAfterDays === null || !Number.isFinite(autoSettleAfterDays) || autoSettleAfterDays <= 0) {
      return [];
    }
    const descendantRuns = computeDescendantRunSummary(this.state.sessions);
    const settled: Session[] = [];
    for (const s of this.state.sessions) {
      if (!s) continue;
      if (s.parentId) continue;
      const res = isAutoSettlementCandidate(s, nowMs, {
        autoSettleAfterDays,
        hasPendingConfirm: pendingConfirmIds?.has(s.id),
        hasRunningDescendant: descendantRuns.runningAncestors.has(s.id),
      });
      if (res.settle) {
        s.settledOverride = 'settled';
        s.settledAt = res.settledAt ?? nowMs;
        settled.push(this.isSessionLoaded(s.id) ? s : this.toSessionSummary(s, true));
      }
    }
    if (settled.length > 0) this.scheduleSave();
    return settled;
  }

  findSessionByCliId(cliSessionId: string): Session | undefined {
    const s = this.state.sessions.find((x) => x && x.cliSessionId === cliSessionId);
    return s ? this.ensureSessionMessages(s) : undefined;
  }

  /**
   * Adds or refreshes a session from the Claude-chat import. Only sessions the import itself created
   * (`importedFromClaude`) are ever updated, and then without touching what the user set in Chud Code
   * (permission mode, effort, hierarchy, who started it, a rename, collapsed). Chud Code's own sessions,
   * busy sessions and deleted (tombstoned) ones are left alone: `skipped` says why, and the returned
   * session is a copy the caller may change freely.
   */
  upsertImportedSession(session: Session): { session: Session; created: boolean; skipped?: 'deleted' | 'kept' } {
    if (this.isImportTombstoned(session.cliSessionId)) {
      return { session: { ...session }, created: false, skipped: 'deleted' };
    }
    const existingIdx = this.state.sessions.findIndex(
      (s) =>
        s &&
        ((session.cliSessionId && s.cliSessionId === session.cliSessionId) ||
          s.id === session.id)
    );
    if (existingIdx >= 0) {
      const existing = this.state.sessions[existingIdx];
      if (!existing.importedFromClaude || existing.status === 'running' || this.sessionBusyCheck?.(existing.id)) {
        // Chud Code's own session (the CLI transcript is its own history), or a turn is running in it
        // (the runner holds this object). Leave it alone; the caller gets a copy.
        return { session: { ...existing }, created: false, skipped: 'kept' };
      }
      externalizeMessageImages(this.dataDir, session.messages);
      syncSessionMetadata(session);
      // Update in place: anything holding the session object (runner, tailers) keeps seeing it.
      const {
        collapsed,
        title,
        titleRenamed,
        permissionMode,
        effort,
        parentId,
        startedBy,
        subagentRole,
        pinnedAt,
        pinOrderKey,
        activeOrderKey,
        activeOrderAt,
        settledOverride,
        settledAt,
        unsettledAt,
        snoozedAt,
        snoozedUntil,
        lastVisitedAt,
        lastRunStartedAt,
        lastRunCompletedAt,
      } = existing;
      Object.assign(existing, session, {
        id: existing.id,
        collapsed,
        permissionMode,
        effort,
        parentId,
        startedBy,
        subagentRole,
        pinnedAt,
        pinOrderKey,
        activeOrderKey,
        activeOrderAt,
        settledOverride,
        settledAt,
        unsettledAt,
        snoozedAt,
        snoozedUntil,
        lastVisitedAt,
        lastRunStartedAt,
        lastRunCompletedAt,
        importedFromClaude: true,
        messagesLoaded: true,
      });
      // A name the user gave it survives re-imports
      if (titleRenamed) Object.assign(existing, { title, titleRenamed });
      this.loadedMessageSessions.add(existing.id);
      this.sessionLastAccessedAt.set(existing.id, Date.now());
      this.sessionLoadedBytes.delete(existing.id);
      this.unverifiedEmptySessions.delete(existing.id);
      this.dirtySessionIds.add(existing.id);
      return { session: existing, created: false };
    }
    externalizeMessageImages(this.dataDir, session.messages);
    syncSessionMetadata(session);
    session.messagesLoaded = true;
    this.deletedSessionIds.delete(session.id);
    this.state.sessions.push(session);
    this.loadedMessageSessions.add(session.id);
    this.sessionLastAccessedAt.set(session.id, Date.now());
    this.dirtySessionIds.add(session.id);
    return { session, created: true };
  }

  addLedgerEntry(entry: UsageLedgerEntry): boolean {
    const ledger = this.state.ledger;
    // The id set is rebuilt if anything replaced or edited the array behind the store's back.
    if (!this.ledgerIds || this.ledgerIdsFor !== ledger || this.ledgerIdsLen !== ledger.length) {
      this.ledgerIds = new Set(ledger.map((e) => e.id));
      this.ledgerIdsFor = ledger;
    }
    if (this.ledgerIds.has(entry.id)) {
      this.ledgerIdsLen = ledger.length;
      return false;
    }
    ledger.push(entry);
    this.ledgerIds.add(entry.id);
    this.ledgerIdsLen = ledger.length;
    // Keep up to 25,000 entries locally
    if (ledger.length > 25_000) {
      this.state.ledger = ledger.slice(-25_000);
      this.ledgerIds = null;
    }
    this.scheduleSave();
    return true;
  }
}
