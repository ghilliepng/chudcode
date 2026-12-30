/**
 * GPT sessions: one persistent `codex app-server` per Chud Code session (like the Gemini ACP
 * process). The Codex thread id is stored as the session's cliSessionId, so a later process resumes
 * the same thread. Each user message is one `turn/start`; Stop sends `turn/interrupt`.
 *
 * CodexTranscript maps the server's notifications onto the assistant message (text, reasoning and
 * tool rows, in the same block layout the Gemini path writes) and is pure, so it is unit-tested with
 * fixtures. CodexSession owns the process and talks to CliRunner through CodexHost.
 */
import crypto from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { CodexAppServer, type CodexLaunch, type CodexRequestId } from './codexAppServer';
import { staleCodexOverrides, staleCodexServerNames } from './codexStaleConfig';
import {
  CODEX_PLAN_NOTE,
  codexApprovalCard,
  codexApprovalReply,
  codexCancelReply,
  codexErrorKind,
  codexErrorMessage,
  codexItemToTool,
  codexNotice,
  codexPlanView,
  codexSessionPolicy,
  codexTokenUsage,
  codexTurnEffort,
  codexTurnServiceTier,
  diffTokenUsage,
  isCodexApprovalMethod,
  isUnderRoot,
  parseCodexSkillsList,
  resolveSkillCommand,
  turnDiffFromUnified,
  type CodexApprovalMethod,
  type CodexModelInfo,
  type CodexToolView,
} from '../shared/codex';
import type { ThreadItem } from '../shared/codexProtocol/generated/v2/ThreadItem';
import type { ThreadStartParams } from '../shared/codexProtocol/generated/v2/ThreadStartParams';
import type { ThreadStartResponse } from '../shared/codexProtocol/generated/v2/ThreadStartResponse';
import type { ThreadResumeParams } from '../shared/codexProtocol/generated/v2/ThreadResumeParams';
import type { ThreadResumeResponse } from '../shared/codexProtocol/generated/v2/ThreadResumeResponse';
import type { TurnStartParams } from '../shared/codexProtocol/generated/v2/TurnStartParams';
import type { TurnStartResponse } from '../shared/codexProtocol/generated/v2/TurnStartResponse';
import type { UserInput } from '../shared/codexProtocol/generated/v2/UserInput';
import type { JsonValue } from '../shared/codexProtocol/generated/serde_json/JsonValue';
import type {
  ChatMessage,
  ConfirmationDecision,
  PendingConfirmationRequest,
  Session,
  StreamEventPayload,
  TokenUsage,
  ToolActivity,
  TurnDiffSummary,
} from '../shared/types';

// ---------------------------------------------------------------------------------------------
// Transcript mapping (pure)

export interface CodexTokenUpdate {
  total: TokenUsage;
  last: TokenUsage;
  /** Prompt + output of the latest model call: how full the context is. */
  contextTokens: number;
  contextWindow: number | null;
}

export interface CodexApplyResult {
  /** The assistant message changed: worth a session-updated event. */
  changed: boolean;
  turnStarted?: string;
  turnCompleted?: { status: string; error?: string; errorInfo?: unknown };
  /** A turn error Codex will not retry (turn/completed follows). */
  error?: string;
  errorInfo?: unknown;
  /** A transient error Codex is retrying. */
  retrying?: string;
  tokens?: CodexTokenUpdate;
}

const OUTPUT_TAIL_CHARS = 1500;

function tailClip(s: string, max: number): string {
  return s.length > max ? `…${s.slice(-max)}` : s;
}

type TextBlock = { type: 'text'; text: string };
type ThinkingBlock = { type: 'thinking'; text: string };

export class CodexTranscript {
  /** Every item seen this turn, by id (approval cards read file changes and commands from here). */
  readonly items = new Map<string, ThreadItem>();
  private readonly textBlocks = new Map<string, TextBlock>();
  private readonly thinkingBlocks = new Map<string, ThinkingBlock>();
  private readonly summaryItems = new Set<string>();
  private readonly outputs = new Map<string, string>();
  /** Once known, notifications for other turns are ignored. */
  turnId: string | null = null;
  /** Latest `turn/diff/updated` unified diff of the whole turn. */
  diff: string | null = null;

  constructor(readonly msg: ChatMessage) {}

  /** A warning or notice from Codex, shown in the reply as a quoted line. */
  appendNotice(text: string): void {
    const line = `> ⚠ ${text.replace(/\r?\n+/g, ' ').trim()}`;
    if (!text.trim() || (this.msg.content || '').includes(line)) return;
    this.blocks().push({ type: 'text', text: line });
    this.syncLegacy();
  }

  /** A skill attached to this turn (`/name`): one finished "Skill" row, like a Claude session's Skill tool. */
  skillRow(name: string, skillPath: string): void {
    const id = `skill:${crypto.randomUUID()}`;
    const now = Date.now();
    this.msg.tools = this.msg.tools || [];
    this.msg.tools.push({ id, name: 'Skill', summary: name, inputPreview: skillPath, status: 'done', startedAt: now, completedAt: now });
    this.blocks().push({ type: 'tool', toolId: id });
  }

  /** Codex's todo list for this turn: one "Plan" row, updated in place. */
  private planRow(view: CodexToolView): void {
    const id = `plan:${this.turnId || 'turn'}`;
    this.msg.tools = this.msg.tools || [];
    let t = this.msg.tools.find((x) => x.id === id);
    if (!t) {
      t = { id, name: view.name, summary: view.summary, status: 'running', startedAt: Date.now() };
      this.msg.tools.push(t);
      this.blocks().push({ type: 'tool', toolId: id });
    }
    t.summary = view.summary;
    t.inputPreview = view.inputPreview;
    t.status = view.status === 'done' ? 'done' : 'running';
    if (t.status === 'done' && !t.completedAt) t.completedAt = Date.now();
  }

  private blocks() {
    this.msg.blocks = this.msg.blocks || [];
    return this.msg.blocks;
  }

  private syncLegacy(): void {
    const blocks = this.msg.blocks || [];
    this.msg.content = blocks
      .filter((b): b is TextBlock => b.type === 'text')
      .map((b) => b.text)
      .filter((t) => t.trim())
      .join('\n\n');
    this.msg.thinking = blocks
      .filter((b): b is ThinkingBlock => b.type === 'thinking')
      .map((b) => b.text)
      .filter((t) => t.trim())
      .join('\n\n');
  }

  private textBlock(itemId: string): TextBlock {
    let b = this.textBlocks.get(itemId);
    if (!b) {
      b = { type: 'text', text: '' };
      this.textBlocks.set(itemId, b);
      this.blocks().push(b);
    }
    return b;
  }

  private thinkingBlock(itemId: string): ThinkingBlock {
    let b = this.thinkingBlocks.get(itemId);
    if (!b) {
      b = { type: 'thinking', text: '' };
      this.thinkingBlocks.set(itemId, b);
      this.blocks().push(b);
    }
    return b;
  }

  private tool(item: ThreadItem): ToolActivity | null {
    const view = codexItemToTool(item);
    if (!view) return null;
    this.msg.tools = this.msg.tools || [];
    let t = this.msg.tools.find((x) => x.id === item.id);
    if (!t) {
      t = {
        id: item.id,
        name: view.name,
        summary: view.summary,
        inputPreview: view.inputPreview,
        status: 'running',
        startedAt: typeof item.startedAtMs === 'number' ? item.startedAtMs : Date.now(),
      };
      this.msg.tools.push(t);
      const blocks = this.blocks();
      if (!blocks.some((b) => b.type === 'tool' && b.toolId === item.id)) blocks.push({ type: 'tool', toolId: item.id });
    }
    return t;
  }

  private forThisTurn(params: Record<string, unknown>): boolean {
    const tid = params.turnId;
    return !this.turnId || typeof tid !== 'string' || !tid || tid === this.turnId;
  }

  apply(method: string, rawParams: unknown): CodexApplyResult {
    const params = (rawParams && typeof rawParams === 'object' ? rawParams : {}) as Record<string, unknown>;
    switch (method) {
      case 'turn/started': {
        const id = (params.turn as { id?: unknown } | undefined)?.id;
        if (typeof id === 'string' && !this.turnId) this.turnId = id;
        return { changed: false, turnStarted: typeof id === 'string' ? id : undefined };
      }
      case 'turn/completed': {
        const turn = (params.turn || {}) as { id?: unknown; status?: unknown; error?: { message?: unknown; codexErrorInfo?: unknown } | null };
        if (this.turnId && typeof turn.id === 'string' && turn.id !== this.turnId) return { changed: false };
        return {
          changed: false,
          turnCompleted: {
            status: String(turn.status || 'completed'),
            error: turn.error && typeof turn.error.message === 'string' ? turn.error.message : undefined,
            errorInfo: turn.error?.codexErrorInfo ?? undefined,
          },
        };
      }
      case 'item/agentMessage/delta': {
        if (!this.forThisTurn(params)) return { changed: false };
        const delta = typeof params.delta === 'string' ? params.delta : '';
        const itemId = String(params.itemId || 'agent');
        if (!delta) return { changed: false };
        this.textBlock(itemId).text += delta;
        this.syncLegacy();
        return { changed: true };
      }
      case 'item/reasoning/summaryTextDelta': {
        if (!this.forThisTurn(params)) return { changed: false };
        const delta = typeof params.delta === 'string' ? params.delta : '';
        const itemId = String(params.itemId || 'reasoning');
        if (!delta) return { changed: false };
        this.summaryItems.add(itemId);
        this.thinkingBlock(itemId).text += delta;
        this.syncLegacy();
        return { changed: true };
      }
      case 'item/reasoning/summaryPartAdded': {
        if (!this.forThisTurn(params)) return { changed: false };
        const itemId = String(params.itemId || 'reasoning');
        const b = this.thinkingBlocks.get(itemId);
        if (b && b.text && !b.text.endsWith('\n\n')) b.text += '\n\n';
        return { changed: false };
      }
      case 'item/reasoning/textDelta': {
        // Raw reasoning text: shown only when the model sends no summary for that item.
        if (!this.forThisTurn(params)) return { changed: false };
        const delta = typeof params.delta === 'string' ? params.delta : '';
        const itemId = String(params.itemId || 'reasoning');
        if (!delta || this.summaryItems.has(itemId)) return { changed: false };
        this.thinkingBlock(itemId).text += delta;
        this.syncLegacy();
        return { changed: true };
      }
      case 'item/commandExecution/outputDelta': {
        if (!this.forThisTurn(params)) return { changed: false };
        const itemId = String(params.itemId || '');
        const delta = typeof params.delta === 'string' ? params.delta : '';
        const t = this.msg.tools?.find((x) => x.id === itemId);
        if (!t || !delta) return { changed: false };
        const out = tailClip((this.outputs.get(itemId) || '') + delta, OUTPUT_TAIL_CHARS * 4);
        this.outputs.set(itemId, out);
        t.outputPreview = tailClip(out, OUTPUT_TAIL_CHARS);
        return { changed: true };
      }
      case 'item/started':
      case 'item/completed': {
        if (!this.forThisTurn(params)) return { changed: false };
        const item = params.item as ThreadItem | undefined;
        if (!item || typeof item !== 'object' || typeof item.id !== 'string') return { changed: false };
        this.items.set(item.id, item);
        const done = method === 'item/completed';
        if (item.type === 'agentMessage') {
          if (done && typeof item.text === 'string') {
            const b = this.textBlock(item.id);
            if (item.text && b.text !== item.text) b.text = item.text;
            this.syncLegacy();
            return { changed: true };
          }
          return { changed: false };
        }
        if (item.type === 'plan') {
          // A proposed plan (plan collaboration mode): shown as reply text.
          if (done && typeof item.text === 'string' && item.text.trim()) {
            this.textBlock(item.id).text = item.text;
            this.syncLegacy();
            return { changed: true };
          }
          return { changed: false };
        }
        if (item.type === 'userMessage' || item.type === 'hookPrompt') return { changed: false };
        if (item.type === 'reasoning') {
          if (done) {
            const full = (item.summary?.length ? item.summary : item.content || []).join('\n\n');
            const existing = this.thinkingBlocks.get(item.id);
            if (full && (!existing || !existing.text.trim())) {
              this.thinkingBlock(item.id).text = full;
              this.syncLegacy();
              return { changed: true };
            }
          }
          return { changed: false };
        }
        const t = this.tool(item);
        if (!t) return { changed: false };
        const view = codexItemToTool(item)!;
        t.summary = view.summary || t.summary;
        if (view.inputPreview) t.inputPreview = view.inputPreview;
        if (view.outputPreview) t.outputPreview = view.outputPreview;
        if (done) {
          t.status = view.status === 'running' ? 'done' : view.status;
          t.completedAt = typeof item.completedAtMs === 'number' ? item.completedAtMs : Date.now();
        }
        return { changed: true };
      }
      case 'thread/tokenUsage/updated': {
        const u = params.tokenUsage as
          | { total?: Record<string, number>; last?: Record<string, number>; modelContextWindow?: number | null }
          | undefined;
        if (!u) return { changed: false };
        const last = codexTokenUsage(u.last);
        const lastRaw = u.last || {};
        return {
          changed: false,
          tokens: {
            total: codexTokenUsage(u.total),
            last,
            contextTokens: Math.max(0, Number(lastRaw.inputTokens) || 0) + Math.max(0, Number(lastRaw.outputTokens) || 0),
            contextWindow: typeof u.modelContextWindow === 'number' && u.modelContextWindow > 0 ? u.modelContextWindow : null,
          },
        };
      }
      case 'error': {
        if (!this.forThisTurn(params)) return { changed: false };
        const err = (params.error || {}) as { message?: unknown; codexErrorInfo?: unknown; additionalDetails?: unknown };
        let message = typeof err.message === 'string' ? err.message : 'Codex reported an error.';
        if (typeof err.additionalDetails === 'string' && err.additionalDetails.trim() && !message.includes(err.additionalDetails.trim())) {
          message = `${message} ${err.additionalDetails.trim()}`;
        }
        return params.willRetry === true
          ? { changed: false, retrying: message }
          : { changed: false, error: message, errorInfo: err.codexErrorInfo ?? undefined };
      }
      case 'turn/plan/updated': {
        if (!this.forThisTurn(params)) return { changed: false };
        const view = codexPlanView(params);
        if (!view) return { changed: false };
        this.planRow(view);
        return { changed: true };
      }
      case 'turn/diff/updated': {
        if (!this.forThisTurn(params)) return { changed: false };
        if (typeof params.diff === 'string') this.diff = params.diff;
        return { changed: false };
      }
      case 'item/fileChange/patchUpdated': {
        // Live patch for a file-change row (shown before the item completes).
        if (!this.forThisTurn(params)) return { changed: false };
        const itemId = String(params.itemId || '');
        const t = this.msg.tools?.find((x) => x.id === itemId);
        const changes = Array.isArray(params.changes) ? (params.changes as { diff?: string }[]) : null;
        if (!t || !changes) return { changed: false };
        const d = changes.map((c) => c?.diff || '').filter(Boolean).join('\n');
        if (!d) return { changed: false };
        t.outputPreview = d.length > OUTPUT_TAIL_CHARS ? `${d.slice(0, OUTPUT_TAIL_CHARS)}…` : d;
        return { changed: true };
      }
      default:
        return { changed: false };
    }
  }

  /** Ends whatever is still marked running (turn over). */
  settleTools(isError: boolean): void {
    for (const t of this.msg.tools || []) {
      if (t.status === 'running') {
        t.status = isError ? 'error' : 'done';
        t.completedAt = Date.now();
      }
    }
  }

  appendError(text: string): void {
    if (!text) return;
    if ((this.msg.content || '').includes(text.slice(0, 80))) return;
    this.blocks().push({ type: 'text', text });
    this.syncLegacy();
  }
}

// ---------------------------------------------------------------------------------------------
// Session process

export interface CodexMcpServer {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Variables Codex forwards from the app-server's own environment, by name (a secret never goes in `env`). */
  envVars?: string[];
  /**
   * Chud Code's own session tools: approved without a Codex prompt (they show their own approval
   * cards where one is due) and no call timeout (a call may wait for the user).
   */
  chudSessionTools?: boolean;
}

/** Read fresh for every new Codex process: rules, skill roots, extra writable roots. */
export interface CodexThreadContext {
  developerInstructions: string | null;
  skillRoots: string[];
  writableRoots: string[];
}

const NO_CONTEXT: CodexThreadContext = { developerInstructions: null, skillRoots: [], writableRoots: [] };

export interface CodexTurnInput {
  assistantMsg: ChatMessage;
  preTurnGit: unknown;
  turnNo: number;
  /** Prompt when the Codex thread already holds the conversation. */
  text: string;
  /** Prompt when a new thread is opened for a chat that already has messages (carries the history). */
  textWithHistory: string;
  /** Local image attachments (sent as `localImage` input). */
  imagePaths: string[];
  /** `/compact`: compact the Codex thread (`thread/compact/start`) instead of sending a message. */
  compact?: boolean;
  /**
   * A leading `/name`: when a loaded skill has that name it goes out as Codex's `skill` input, followed
   * by these texts (the prompt without `/name`); otherwise the prompt goes out unchanged.
   */
  skillCommand?: { name: string; text: string; textWithHistory: string };
}

export interface CodexHost {
  getSession(sessionId: string): Session | undefined;
  scheduleSave(): void;
  emit(event: StreamEventPayload): void;
  /** False once a newer turn (another provider, a new process) owns the session. */
  isTurnCurrent(sessionId: string, turnNo: number): boolean;
  setActiveProcess(sessionId: string, child: ChildProcessWithoutNullStreams | null, onlyIf?: ChildProcessWithoutNullStreams | null): void;
  /** Shows a permission card; resolve runs once with the user's decision. */
  requestConfirmation(meta: PendingConfirmationRequest, resolve: (decision: ConfirmationDecision) => void): void;
  /** Removes one card without calling its resolve (the server withdrew the request). */
  dismissConfirmation(requestId: string): void;
  clearConfirmations(sessionId: string): void;
  recordUsage(session: Session, msg: ChatMessage, usage: TokenUsage): void;
  /** Turn over: diff, run-finished, rate-limit notice, follow-up work. */
  turnEnded(
    session: Session,
    msg: ChatMessage,
    info: { preTurnGit: unknown; cwd: string; isError: boolean; errorText?: string; usageLimit: boolean; codexDiff?: TurnDiffSummary | null }
  ): void;
  modelInfo(model: string): CodexModelInfo | undefined;
  onRateLimitsUpdated(params: unknown): void;
  killTree(child: ChildProcessWithoutNullStreams): void;
}

export interface CodexSessionConfig {
  sessionId: string;
  launch: CodexLaunch;
  env: NodeJS.ProcessEnv;
  cwd: string;
  mcpServers: Record<string, CodexMcpServer>;
  /** Changes in the shared MCP servers need a new process (they are fixed per thread). */
  mcpKey: string;
  idleShutdownMs?: number;
  clientVersion?: string;
  /** The user's Claude rules, skills and memory for this thread (see codexContext.ts). */
  context?: () => CodexThreadContext;
  /**
   * Per-process secrets: called on every spawn; `env` goes into that app-server's environment only,
   * and `release` runs once when the process exits or is closed (e.g. the session-tools token).
   */
  /** `entered` is told the process's pid the moment it was started. */
  processGrant?: () => { env: Record<string, string>; entered?: (pid: number | undefined) => void; release: () => void };
  /** Tests: fake process. */
  spawnFn?: ConstructorParameters<typeof CodexAppServer>[0]['spawnFn'];
}

interface ActiveTurn {
  input: CodexTurnInput;
  transcript: CodexTranscript;
  finished: boolean;
  stopRequested: boolean;
  startTotal: TokenUsage | null;
  lastSum: TokenUsage;
  sawUsage: boolean;
  errorText?: string;
  errorInfo?: unknown;
}

const ZERO: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
const addUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
});

const IDLE_SHUTDOWN_MS = 5 * 60_000;
const INTERRUPT_GRACE_MS = 8_000;
const USAGE_LIMIT_INFOS = new Set(['usageLimitExceeded', 'rateLimitExceeded']);

export class CodexSession {
  private rpc: CodexAppServer | null = null;
  private booting: Promise<void> | null = null;
  private threadId: string | null = null;
  /** The thread was opened new for a chat that already had messages: its first turn carries the history. */
  private threadNeedsHistory = false;
  private turn: ActiveTurn | null = null;
  private lastTotal: TokenUsage | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private interruptTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  /** Server requests shown as cards and not answered yet: request id -> card id + method. */
  private readonly openRequests = new Map<CodexRequestId, { cardId: string; method: CodexApprovalMethod }>();
  /** Notices already shown by this process (Codex repeats some on every start). */
  private readonly seenNotices = new Set<string>();
  /** Notices that arrived between turns: shown at the start of the next one. */
  private pendingNotices: string[] = [];
  private ctx: CodexThreadContext = NO_CONTEXT;
  /** Releases this process's grant (session-tools token); runs once. */
  private releaseGrant: (() => void) | null = null;
  private skillsReloadPending = false;
  private skillsReloadAgain = false;
  /** MCP servers the user's own Codex config defines (shared Claude servers never override them). */
  private ownMcpNames: Set<string> | null = null;

  constructor(
    readonly cfg: CodexSessionConfig,
    private readonly host: CodexHost
  ) {}

  get cwd(): string {
    return this.cfg.cwd;
  }

  get mcpKey(): string {
    return this.cfg.mcpKey;
  }

  /** The process is usable for another turn. */
  get alive(): boolean {
    return !this.disposed && (this.rpc === null || this.rpc.alive);
  }

  isTurnActive(): boolean {
    return !!this.turn && !this.turn.finished;
  }

  getThreadId(): string | null {
    return this.threadId;
  }

  /** Starts a turn; the result arrives as session updates. */
  startTurn(input: CodexTurnInput): void {
    if (this.disposed) return;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const turn: ActiveTurn = {
      input,
      transcript: new CodexTranscript(input.assistantMsg),
      finished: false,
      stopRequested: false,
      startTotal: this.lastTotal,
      lastSum: { ...ZERO },
      sawUsage: false,
    };
    this.turn = turn;
    void this.runTurn(turn);
  }

  /** Stop button: interrupts the running turn (the process stays). False when nothing runs. */
  interrupt(): boolean {
    const turn = this.turn;
    if (!turn || turn.finished) return false;
    turn.stopRequested = true;
    this.cancelOpenRequests();
    const turnId = turn.transcript.turnId;
    if (this.rpc?.alive && this.threadId && turnId) {
      this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId }, 10_000).catch(() => {});
    }
    // Codex answers with turn/completed (status "interrupted"); if it doesn't, end it here.
    if (this.interruptTimer) clearTimeout(this.interruptTimer);
    this.interruptTimer = setTimeout(() => {
      this.interruptTimer = null;
      if (this.turn === turn && !turn.finished) {
        this.finishTurn(turn, false);
        this.dispose();
      }
    }, INTERRUPT_GRACE_MS);
    this.interruptTimer.unref?.();
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.interruptTimer) clearTimeout(this.interruptTimer);
    this.idleTimer = null;
    this.interruptTimer = null;
    this.cancelOpenRequests();
    const turn = this.turn;
    if (turn && !turn.finished) this.finishTurn(turn, false);
    const child = this.rpc?.process;
    this.rpc?.dispose();
    this.releaseGrant?.();
    if (child) this.host.setActiveProcess(this.cfg.sessionId, null, child);
  }

  // -------------------------------------------------------------------------------------------

  private session(): Session | undefined {
    return this.host.getSession(this.cfg.sessionId);
  }

  private current(turn: ActiveTurn): boolean {
    return this.turn === turn && !turn.finished && this.host.isTurnCurrent(this.cfg.sessionId, turn.input.turnNo);
  }

  /** `-c` switches for stale MCP servers / notify hooks in the user's config (see codexStaleConfig.ts). */
  private staleOverrides: string[] = [];

  private async boot(): Promise<void> {
    if (this.rpc) return;
    this.staleOverrides = staleCodexOverrides(this.cfg.env);
    if (this.booting) return this.booting;
    let grant: ReturnType<NonNullable<CodexSessionConfig['processGrant']>> | null = null;
    try {
      grant = this.cfg.processGrant?.() ?? null;
    } catch {
      grant = null;
    }
    this.releaseGrant = grant ? once(grant.release) : null;
    const rpc = new CodexAppServer({
      launch: this.cfg.launch,
      cwd: this.cfg.cwd,
      env: grant ? { ...this.cfg.env, ...grant.env } : this.cfg.env,
      // Threads stay loaded while the process lives (as T3 Code runs it).
      // Plus: MCP servers / notify hooks in ~/.codex/config.toml that point at a deleted Store folder.
      extraArgs: ['-c', 'thread_unload_delay_secs=0', ...this.staleOverrides],
      label: `codex ${this.cfg.sessionId}`,
      clientVersion: this.cfg.clientVersion,
      spawnFn: this.cfg.spawnFn,
      killFn: (child) => this.host.killTree(child),
      onNotification: (method, params) => this.onNotification(method, params),
      onServerRequest: (id, method, params) => this.onServerRequest(id, method, params),
      onExit: (code, stderr) => this.onExit(code, stderr),
    });
    this.rpc = rpc;
    this.booting = rpc
      .start()
      .then(async () => {
        if (rpc.process) this.host.setActiveProcess(this.cfg.sessionId, rpc.process);
        try {
          this.ctx = this.cfg.context?.() ?? NO_CONTEXT;
        } catch {
          this.ctx = NO_CONTEXT;
        }
        // The user's Claude skills (the same files, not copies): edits by either model show for both.
        if (this.ctx.skillRoots.length > 0) {
          await rpc.request('skills/extraRoots/set', { extraRoots: this.ctx.skillRoots }, 15_000).catch(() => {});
        }
      })
      .finally(() => {
        this.booting = null;
      });
    grant?.entered?.(rpc.pid);
    return this.booting;
  }

  /**
   * The shared Claude servers as a per-thread config override. Codex merges it into the user's own
   * `mcp_servers` table (checked live), so a server the user's Codex config already defines under the
   * same name is left out and theirs wins.
   */
  private mcpConfig(withMcp: boolean): { [key in string]?: JsonValue } | null {
    if (!withMcp) return null;
    const servers: Record<string, JsonValue> = {};
    for (const [name, s] of Object.entries(this.cfg.mcpServers)) {
      if (this.ownMcpNames?.has(name.toLowerCase())) continue;
      servers[name] = {
        command: s.command,
        args: s.args,
        ...(Object.keys(s.env).length ? { env: s.env } : {}),
        ...(s.envVars?.length ? { env_vars: s.envVars } : {}),
        ...(s.chudSessionTools ? { default_tools_approval_mode: 'approve', tool_timeout_sec: 7 * 24 * 3600 } : {}),
      };
    }
    if (Object.keys(servers).length === 0) return null;
    // A thread's own `mcp_servers` table replaces the `-c` switches, so the stale servers are switched off here too.
    for (const name of staleCodexServerNames(this.staleOverrides)) servers[name] = { enabled: false };
    return { mcp_servers: servers };
  }

  /** Names of the MCP servers in the user's own Codex config (`config/read`), lower-cased. */
  private async readOwnMcpNames(): Promise<void> {
    if (this.ownMcpNames || Object.keys(this.cfg.mcpServers).length === 0) return;
    try {
      const res = await this.rpc!.request<{ config?: { mcp_servers?: unknown } }>('config/read', { cwd: this.cfg.cwd }, 15_000);
      const table = res?.config?.mcp_servers;
      this.ownMcpNames = new Set(table && typeof table === 'object' ? Object.keys(table).map((n) => n.toLowerCase()) : []);
    } catch {
      this.ownMcpNames = new Set();
    }
  }

  private async openThread(session: Session): Promise<void> {
    const rpc = this.rpc!;
    await this.readOwnMcpNames();
    const policy = codexSessionPolicy(session, this.cfg.cwd, this.ctx.writableRoots);
    const model = (session.model || '').trim() || null;
    // The user's Claude rules (Codex loads AGENTS.md and ~/.codex/config.toml itself).
    const developerInstructions = this.ctx.developerInstructions;
    const common = {
      cwd: this.cfg.cwd,
      approvalPolicy: policy.approvalPolicy,
      approvalsReviewer: policy.approvalsReviewer,
      sandbox: policy.sandbox,
      ...(developerInstructions ? { developerInstructions } : {}),
      ...(model ? { model } : {}),
    };
    const prior = session.cliSessionId;
    if (prior) {
      for (const withMcp of [true, false]) {
        const params: ThreadResumeParams = { threadId: prior, ...common, config: this.mcpConfig(withMcp), excludeTurns: true };
        try {
          const res = await rpc.request<ThreadResumeResponse>('thread/resume', params, 60_000);
          this.threadId = res.thread.id;
          this.threadNeedsHistory = false;
          return;
        } catch {
          if (!rpc.alive) throw new Error(rpc.getStderrTail().trim() || 'Codex app-server stopped.');
          if (!this.mcpConfig(true)) break;
        }
      }
    }
    let lastErr: unknown = null;
    for (const withMcp of [true, false]) {
      const params: ThreadStartParams = { ...common, config: this.mcpConfig(withMcp) };
      try {
        const res = await rpc.request<ThreadStartResponse>('thread/start', params, 60_000);
        this.threadId = res.thread.id;
        // A chat with earlier messages (another model, or an expired thread) gets them as context.
        this.threadNeedsHistory = session.messages.filter((m) => m.role === 'user').length > 1;
        session.cliSessionId = res.thread.id;
        this.host.scheduleSave();
        return;
      } catch (err) {
        lastErr = err;
        if (!rpc.alive || !this.mcpConfig(true)) break;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Codex could not start a thread.');
  }

  private async runTurn(turn: ActiveTurn): Promise<void> {
    try {
      await this.boot();
      if (!this.current(turn) || turn.stopRequested) {
        if (!turn.finished) this.finishTurn(turn, false);
        return;
      }
      const session = this.session();
      if (!session) {
        this.finishTurn(turn, false);
        return;
      }
      if (turn.input.compact && !this.threadId && !session.cliSessionId) {
        turn.transcript.appendNotice('Nothing to compact yet: this chat has no GPT conversation.');
        this.finishTurn(turn, false);
        return;
      }
      if (!this.threadId) await this.openThread(session);
      if (!this.current(turn) || turn.stopRequested) {
        if (!turn.finished) this.finishTurn(turn, false);
        return;
      }
      this.flushNotices(turn);
      if (turn.input.compact) {
        // Codex runs the compaction as a turn of its own (turn/started … contextCompaction … turn/completed).
        turn.startTotal = this.lastTotal;
        await this.rpc!.request('thread/compact/start', { threadId: this.threadId! }, 120_000);
        return;
      }
      const policy = codexSessionPolicy(session, this.cfg.cwd, this.ctx.writableRoots);
      const model = (session.model || '').trim();
      const info = model ? this.host.modelInfo(model) : undefined;
      // The model's own effort id, verbatim (e.g. "ultra", "persistent"); Fast as a per-turn tier, so
      // switching it off falls back to the thread's tier (Codex config default) by itself.
      const effort = codexTurnEffort(session, info);
      const tier = codexTurnServiceTier(session, info);
      // `/name` for a loaded skill: Codex's skill input (it reads the SKILL.md itself), then the rest.
      const cmd = turn.input.skillCommand;
      const skill = cmd ? await this.findSkill(cmd.name) : null;
      if (!this.current(turn) || turn.stopRequested) {
        if (!turn.finished) this.finishTurn(turn, false);
        return;
      }
      const texts = skill && cmd ? cmd : turn.input;
      let text = this.threadNeedsHistory ? texts.textWithHistory : texts.text;
      this.threadNeedsHistory = false;
      if (session.permissionMode === 'plan') text = `${CODEX_PLAN_NOTE}\n\n${text}`;
      const input: UserInput[] = [];
      if (skill) {
        input.push({ type: 'skill', name: skill.name, path: skill.path });
        turn.transcript.skillRow(skill.name, skill.path);
        this.host.emit({ type: 'session-updated', session });
      }
      input.push({ type: 'text', text, text_elements: [] });
      for (const p of turn.input.imagePaths) input.push({ type: 'localImage', path: p });
      const params: TurnStartParams = {
        threadId: this.threadId!,
        input,
        cwd: this.cfg.cwd,
        approvalPolicy: policy.approvalPolicy,
        approvalsReviewer: policy.approvalsReviewer,
        sandboxPolicy: policy.sandboxPolicy,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(tier ? { serviceTierForTurn: tier } : {}),
      };
      turn.startTotal = this.lastTotal;
      const res = await this.rpc!.request<TurnStartResponse>('turn/start', params, 120_000);
      const id = res?.turn?.id;
      if (typeof id === 'string' && !turn.transcript.turnId) turn.transcript.turnId = id;
      // Stop pressed before the turn had an id: interrupt it now.
      if (turn.stopRequested && !turn.finished && this.threadId && id) {
        this.rpc?.request('turn/interrupt', { threadId: this.threadId, turnId: id }, 10_000).catch(() => {});
      }
    } catch (err) {
      if (turn.finished) return;
      const message = err instanceof Error ? err.message : String(err);
      this.finishTurn(turn, !turn.stopRequested, turn.stopRequested ? undefined : `Codex: ${message}`);
      if (!this.rpc?.alive) this.dispose();
    }
  }

  private flushNotices(turn: ActiveTurn): void {
    if (this.pendingNotices.length === 0) return;
    for (const text of this.pendingNotices) turn.transcript.appendNotice(text);
    this.pendingNotices = [];
    const session = this.session();
    if (session) this.host.emit({ type: 'session-updated', session });
  }

  private onNotification(method: string, params: unknown): void {
    if (this.disposed) return;
    const notice = codexNotice(method, params);
    if (notice) {
      if (this.seenNotices.has(notice.key)) return;
      this.seenNotices.add(notice.key);
      const t = this.turn;
      if (t && !t.finished && this.current(t)) {
        t.transcript.appendNotice(notice.text);
        const session = this.session();
        if (session) this.host.emit({ type: 'session-updated', session });
      } else {
        this.pendingNotices.push(notice.text);
      }
      return;
    }
    if (method === 'account/rateLimits/updated') {
      this.host.onRateLimitsUpdated(params);
      return;
    }
    if (method === 'skills/changed') {
      this.reloadSkills();
      return;
    }
    if (method === 'serverRequest/resolved') {
      const reqId = (params as { requestId?: CodexRequestId } | null)?.requestId;
      if (reqId !== undefined && reqId !== null) {
        const open = this.openRequests.get(reqId);
        if (open) {
          this.openRequests.delete(reqId);
          this.host.dismissConfirmation(open.cardId);
        }
      }
      return;
    }
    const turn = this.turn;
    if (!turn || turn.finished || !this.current(turn)) {
      // Keep thread totals right even between turns.
      if (method === 'thread/tokenUsage/updated') {
        const r = new CodexTranscript({ id: '', role: 'assistant', content: '', timestamp: 0 }).apply(method, params);
        if (r.tokens) this.lastTotal = r.tokens.total;
      }
      return;
    }
    const session = this.session();
    if (!session) return;
    const r = turn.transcript.apply(method, params);
    if (r.tokens) {
      this.lastTotal = r.tokens.total;
      turn.sawUsage = true;
      turn.lastSum = addUsage(turn.lastSum, r.tokens.last);
      if (r.tokens.contextTokens > 0) session.lastContextTokens = r.tokens.contextTokens;
      if (r.tokens.contextWindow) session.contextWindowTokens = r.tokens.contextWindow;
      this.host.emit({ type: 'session-updated', session });
    }
    if (r.retrying) {
      session.stateDetail = `Retrying: ${r.retrying.slice(0, 100)}`;
      this.host.emit({ type: 'session-updated', session });
    }
    if (r.error) {
      turn.errorText = r.error;
      if (r.errorInfo !== undefined) turn.errorInfo = r.errorInfo;
    }
    if (r.changed) {
      if (session.stateDetail?.startsWith('Retrying:')) session.stateDetail = undefined;
      session.updatedAt = Date.now();
      this.host.emit({ type: 'session-updated', session });
    }
    if (r.turnCompleted) {
      if (r.turnCompleted.errorInfo !== undefined && r.turnCompleted.errorInfo !== null) turn.errorInfo = r.turnCompleted.errorInfo;
      const status = r.turnCompleted.status;
      const failed = status === 'failed' || (status === 'completed' && !!turn.errorText && !turn.transcript.msg.content.trim());
      const raw = r.turnCompleted.error || turn.errorText;
      const errorText = failed ? codexErrorMessage(turn.errorInfo, raw || 'The turn failed.', session.model) : undefined;
      // Codex ended the turn itself (not the Stop button): say so rather than stopping silently.
      if (status === 'interrupted' && !turn.stopRequested) {
        turn.transcript.appendNotice(raw ? `Codex stopped the turn: ${raw}` : 'Codex stopped the turn.');
      }
      this.finishTurn(turn, failed, errorText);
    }
  }

  private onServerRequest(id: CodexRequestId, method: string, params: unknown): boolean {
    if (this.disposed || !isCodexApprovalMethod(method)) return false;
    const rpc = this.rpc;
    if (!rpc) return false;
    const turn = this.turn;
    const itemId = (params as { itemId?: unknown } | null)?.itemId;
    const item = typeof itemId === 'string' ? turn?.transcript.items.get(itemId) : undefined;
    const card = codexApprovalCard(method, params, item);
    if (!card || !turn || turn.finished || turn.stopRequested) {
      rpc.respond(id, codexCancelReply(method));
      return true;
    }
    const cardId = `codex:${this.cfg.sessionId}:${String(id)}`;
    this.openRequests.set(id, { cardId, method });
    const meta: PendingConfirmationRequest = { ...card, id: cardId, sessionId: this.cfg.sessionId, createdAt: Date.now() };
    this.host.requestConfirmation(meta, (decision) => {
      if (!this.openRequests.has(id)) return;
      this.openRequests.delete(id);
      rpc.respond(id, codexApprovalReply(method, params, decision));
    });
    return true;
  }

  private cancelOpenRequests(): void {
    if (this.openRequests.size === 0) return;
    for (const [id, open] of this.openRequests) {
      this.rpc?.respond(id, codexCancelReply(open.method));
      this.host.dismissConfirmation(open.cardId);
    }
    this.openRequests.clear();
  }

  private onExit(code: number | null, stderr: string): void {
    const child = this.rpc?.process || null;
    const endedByApp = this.disposed;
    this.disposed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.interruptTimer) clearTimeout(this.interruptTimer);
    this.openRequests.clear();
    this.releaseGrant?.();
    this.host.clearConfirmations(this.cfg.sessionId);
    if (child) this.host.setActiveProcess(this.cfg.sessionId, null, child);
    const turn = this.turn;
    if (turn && !turn.finished && this.host.isTurnCurrent(this.cfg.sessionId, turn.input.turnNo)) {
      if (endedByApp || turn.stopRequested) this.finishTurn(turn, false);
      else {
        const detail = stderr.trim().split(/\r?\n/).slice(-6).join('\n');
        this.finishTurn(turn, true, detail || `Codex app-server exited${code !== null ? ` with code ${code}` : ''}.`);
      }
    }
  }

  private finishTurn(turn: ActiveTurn, isError: boolean, errorText?: string): void {
    if (turn.finished) return;
    turn.finished = true;
    if (this.interruptTimer) {
      clearTimeout(this.interruptTimer);
      this.interruptTimer = null;
    }
    this.cancelOpenRequests();
    const msg = turn.input.assistantMsg;
    const session = this.session();
    turn.transcript.settleTools(isError);
    if (isError && errorText) {
      msg.isError = true;
      turn.transcript.appendError(errorText);
    }
    if (session && this.host.isTurnCurrent(this.cfg.sessionId, turn.input.turnNo)) {
      const usage = turn.startTotal && this.lastTotal && turn.sawUsage ? diffTokenUsage(this.lastTotal, turn.startTotal) : turn.lastSum;
      this.host.recordUsage(session, msg, usage);
      if (session.stateDetail?.startsWith('Retrying:')) session.stateDetail = undefined;
      const info = codexErrorKind(turn.errorInfo);
      this.host.turnEnded(session, msg, {
        preTurnGit: turn.input.preTurnGit,
        cwd: this.cfg.cwd,
        isError,
        errorText,
        usageLimit: isError && USAGE_LIMIT_INFOS.has(info),
        codexDiff: turnDiffFromUnified(turn.transcript.diff),
      });
    }
    // A turn that wrote under a skill root: have Codex re-read its skills.
    if (this.ctx.skillRoots.length > 0) {
      const wroteSkill = [...turn.transcript.items.values()].some(
        (it) =>
          it.type === 'fileChange' &&
          Array.isArray(it.changes) &&
          it.changes.some((c) => typeof c?.path === 'string' && isUnderRoot(c.path, this.ctx.skillRoots))
      );
      if (wroteSkill) this.reloadSkills();
    }
    this.scheduleIdleShutdown();
  }

  /** The loaded skill `/name` asks for (skills/list for this cwd), or null. */
  private async findSkill(name: string): Promise<{ name: string; path: string } | null> {
    try {
      const res = await this.rpc!.request('skills/list', { cwds: [this.cfg.cwd] }, 30_000);
      return resolveSkillCommand(name, parseCodexSkillsList(res));
    } catch {
      return null;
    }
  }

  /** skills/list with forceReload: one at a time; a request meanwhile runs once more after it. */
  private reloadSkills(): void {
    if (!this.rpc?.alive) return;
    if (this.skillsReloadPending) {
      this.skillsReloadAgain = true;
      return;
    }
    this.skillsReloadPending = true;
    this.rpc
      .request('skills/list', { cwds: [this.cfg.cwd], forceReload: true }, 30_000)
      .catch(() => {})
      .finally(() => {
        this.skillsReloadPending = false;
        if (this.skillsReloadAgain) {
          this.skillsReloadAgain = false;
          this.reloadSkills();
        }
      });
  }

  private scheduleIdleShutdown(): void {
    if (this.disposed) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.isTurnActive()) this.dispose();
    }, this.cfg.idleShutdownMs ?? IDLE_SHUTDOWN_MS);
    this.idleTimer.unref?.();
  }
}

/** Stable key for "same MCP servers" (a change needs a new process). */
/** Runs `fn` at most once. */
function once(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    try {
      fn();
    } catch {
      // ignore
    }
  };
}

export function codexMcpKey(servers: Record<string, CodexMcpServer>): string {
  return crypto.createHash('sha256').update(JSON.stringify(servers)).digest('hex').slice(0, 16);
}
