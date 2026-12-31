/**
 * GPT sessions through `codex app-server` (OpenAI's JSON-RPC stdio protocol for third-party
 * clients). Pure mapping between the Codex protocol and Chud Code's own shapes, shared by the main
 * process, the renderer and the unit tests. The protocol types come from the installed CLI
 * (`shared/codexProtocol/generated`, see regenerate.mjs); nothing here talks to a process.
 */
import type { AskForApproval } from './codexProtocol/generated/v2/AskForApproval';
import type { ApprovalsReviewer } from './codexProtocol/generated/v2/ApprovalsReviewer';
import type { SandboxMode } from './codexProtocol/generated/v2/SandboxMode';
import type { SandboxPolicy } from './codexProtocol/generated/v2/SandboxPolicy';
import type { ThreadItem } from './codexProtocol/generated/v2/ThreadItem';
import type { RateLimitSnapshot } from './codexProtocol/generated/v2/RateLimitSnapshot';
import type { RateLimitWindow } from './codexProtocol/generated/v2/RateLimitWindow';
import type { TokenUsageBreakdown } from './codexProtocol/generated/v2/TokenUsageBreakdown';
import type { CommandExecutionRequestApprovalParams } from './codexProtocol/generated/v2/CommandExecutionRequestApprovalParams';
import type { CommandExecutionRequestApprovalResponse } from './codexProtocol/generated/v2/CommandExecutionRequestApprovalResponse';
import type { FileChangeRequestApprovalParams } from './codexProtocol/generated/v2/FileChangeRequestApprovalParams';
import type { FileChangeRequestApprovalResponse } from './codexProtocol/generated/v2/FileChangeRequestApprovalResponse';
import type { PermissionsRequestApprovalParams } from './codexProtocol/generated/v2/PermissionsRequestApprovalParams';
import type { PermissionsRequestApprovalResponse } from './codexProtocol/generated/v2/PermissionsRequestApprovalResponse';
import type { ToolRequestUserInputParams } from './codexProtocol/generated/v2/ToolRequestUserInputParams';
import type { ToolRequestUserInputResponse } from './codexProtocol/generated/v2/ToolRequestUserInputResponse';
import type { McpServerElicitationRequestParams } from './codexProtocol/generated/v2/McpServerElicitationRequestParams';
import type { McpServerElicitationRequestResponse } from './codexProtocol/generated/v2/McpServerElicitationRequestResponse';
import { DOT_SESSION_POLICY } from './dotMessage';
import { CHUD_INLINE_IMAGE_NOTE } from './displayNote';
import type {
  ClaudeLimitWindow,
  ConfirmationDecision,
  ConfirmationQuestion,
  EffortLevel,
  PendingConfirmationRequest,
  PermissionMode,
  TokenUsage,
  TurnDiffSummary,
  UsageLimitBar,
} from './types';

/** GPT-6.3 Astra (2026-12-11) needs this Codex CLI or newer. */
export const CODEX_MIN_VERSION = '0.177.1';
export const CODEX_UPDATE_COMMAND = 'npm i -g @openai/codex@latest';
export const CODEX_LOGIN_COMMAND = 'codex login';
/** Picker label when model/list could not be read: the session then runs on Codex's own default model. */
export const CODEX_FALLBACK_LABEL = 'GPT (Codex default model)';

/** One model from `model/list`, trimmed to what Chud Code shows. */
export interface CodexModelInfo {
  id: string;
  displayName: string;
  description: string;
  /** Reasoning efforts the model takes, as Codex names them (may include levels Chud Code lacks). */
  efforts: string[];
  defaultEffort: string;
  isDefault: boolean;
  inputModalities: string[];
  /** Faster service tiers the model offers (e.g. { id: 'priority', name: 'Fast' }). */
  serviceTiers: CodexServiceTier[];
}

export interface CodexServiceTier {
  id: string;
  name: string;
  description: string;
}

export interface CodexRateWindow {
  /** 'five_hour' | 'weekly', or `w<minutes>` for any other window length. */
  id: string;
  label: string;
  usedPercent: number;
  windowMins: number | null;
  /** Epoch ms (Codex sends seconds). */
  resetsAt: number | null;
}

export interface CodexRateLimits {
  windows: CodexRateWindow[];
  planType: string | null;
  /** Codex says a limit was hit (e.g. 'rate_limit_reached'); null when not. */
  limitReached: string | null;
  fetchedAt: number;
}

export type CodexState = 'ok' | 'missing' | 'too_old' | 'signed_out' | 'error' | 'unknown';

/** What Settings and the model picker show about the Codex CLI. Never holds the account e-mail. */
export interface CodexStatus {
  state: CodexState;
  path?: string;
  version?: string;
  /** Problem in plain words, plus the command that fixes it (never run by Chud Code). */
  message?: string;
  fix?: string;
  /** 'chatgpt' | 'apiKey' | ... and the ChatGPT plan ('plus', 'pro', ...). */
  authMode?: string;
  planType?: string;
  models: CodexModelInfo[];
  modelsFetchedAt?: number;
  rateLimits?: CodexRateLimits;
  checkedAt: number;
}

// ---------------------------------------------------------------------------------------------
// Models and versions

/** GPT model ids as Codex names them (gpt-6.3-astra, o4-mini, codex-mini...). */
export function isCodexModel(model: string | undefined | null): boolean {
  return /^(gpt-|o\d|codex-)/i.test(String(model || '').trim());
}

/** "codex-cli 0.178.0" -> "0.178.0". */
export function parseCodexVersion(text: string | undefined | null): string | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''));
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number(n) || 0);
  const pb = b.split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function codexVersionOk(version: string | undefined | null): boolean {
  const v = parseCodexVersion(version);
  return !!v && compareVersions(v, CODEX_MIN_VERSION) >= 0;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** `model/list` result -> picker entries (hidden models dropped, default first is kept as listed). */
export function parseModelList(result: unknown): CodexModelInfo[] {
  const data = (result as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const out: CodexModelInfo[] = [];
  const seen = new Set<string>();
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue;
    const m = raw as Record<string, unknown>;
    const id = str(m.model) || str(m.id);
    if (!id || seen.has(id) || m.hidden === true || !/^[A-Za-z0-9._:-]{1,80}$/.test(id)) continue;
    seen.add(id);
    const efforts = Array.isArray(m.supportedReasoningEfforts)
      ? (m.supportedReasoningEfforts as unknown[])
          .map((e) => str((e as { reasoningEffort?: unknown })?.reasoningEffort))
          .filter(Boolean)
      : [];
    out.push({
      id,
      displayName: str(m.displayName) || id,
      description: str(m.description),
      efforts,
      defaultEffort: str(m.defaultReasoningEffort) || efforts[0] || '',
      isDefault: m.isDefault === true,
      inputModalities: Array.isArray(m.inputModalities) ? (m.inputModalities as unknown[]).map(str).filter(Boolean) : [],
      serviceTiers: Array.isArray(m.serviceTiers)
        ? (m.serviceTiers as unknown[])
            .map((t) => t as Record<string, unknown> | null)
            .filter((t): t is Record<string, unknown> => !!t && /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(str(t.id)))
            .map((t) => ({ id: str(t.id), name: str(t.name) || str(t.id), description: str(t.description) }))
        : [],
    });
  }
  return out;
}

/** Codex's "keeps working on long tasks" level: a toggle beside the effort steps, as in the Codex app. */
export const CODEX_PERSISTENT_EFFORT = 'persistent';

/** The GPT effort ids this app accepts from model/list or a session tool (plain ids only). */
export function isCodexEffortId(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(v);
}

/** A Codex effort id for the picker: "xhigh" -> "XHigh", "persistent" -> "Persistent". */
export function codexEffortLabel(effort: string): string {
  if (effort === 'xhigh') return 'XHigh';
  return effort ? effort.charAt(0).toUpperCase() + effort.slice(1) : 'Default';
}

/**
 * The effort to send on turn/start, verbatim from the model's own list (never clamped or mapped):
 *  - the session's GPT effort when the model lists it (or when the model's list is unknown),
 *  - else, for sessions with no GPT effort yet, its Chud effort when the model lists exactly that,
 *  - else the model's default. Undefined = let Codex decide.
 */
export function codexTurnEffort(
  session: { codexEffort?: string; effort?: EffortLevel },
  model: CodexModelInfo | undefined
): string | undefined {
  const own = isCodexEffortId(session.codexEffort) ? session.codexEffort : undefined;
  if (!model || model.efforts.length === 0) return own ?? session.effort;
  if (own && model.efforts.includes(own)) return own;
  if (!own && session.effort && model.efforts.includes(session.effort)) return session.effort;
  return model.defaultEffort || undefined;
}

/** The "Fast" tier to send: the session's tier when the model offers it (or its list is unknown). */
export function codexTurnServiceTier(session: { codexServiceTier?: string }, model: CodexModelInfo | undefined): string | undefined {
  const tier = isCodexEffortId(session.codexServiceTier) ? session.codexServiceTier : undefined;
  if (!tier) return undefined;
  if (!model) return tier;
  return (model.serviceTiers || []).some((t) => t.id === tier) ? tier : undefined;
}

/** The tier the Fast toggle turns on: "priority" when offered, else the first one. */
export function codexFastTier(model: CodexModelInfo | undefined): CodexServiceTier | undefined {
  if (!model || !model.serviceTiers?.length) return undefined;
  return model.serviceTiers.find((t) => t.id === 'priority') || model.serviceTiers[0];
}

// ---------------------------------------------------------------------------------------------
// Permission modes

export interface CodexPolicy {
  approvalPolicy: AskForApproval;
  sandbox: SandboxMode;
  sandboxPolicy: SandboxPolicy;
  approvalsReviewer: ApprovalsReviewer;
}

/**
 * Chud Code permission mode -> Codex approval policy + sandbox (as T3 Code maps them):
 *  - manual (Ask) and plan: `untrusted` + read-only sandbox, approvals go to the user.
 *  - acceptEdits: `on-request` + workspace-write, approvals go to the user.
 *  - auto: the same as acceptEdits. Codex's own auto-reviewer (`auto_review`) is not used: it runs
 *    a model call per escalation on the user's ChatGPT plan, and the user chose not to spend usage
 *    on it (2026-12-16). There is no Chud Code mode for full access
 *    (danger-full-access with no prompts); a GPT chat's own `codexFullAccess` flag picks it (see
 *    codexSessionPolicy).
 */
export function codexPolicyForMode(
  mode: PermissionMode | 'fullAccess' | undefined,
  cwd?: string,
  /** More folders the workspace-write sandbox may write to (skill roots, Claude memory). */
  extraWritableRoots: string[] = []
): CodexPolicy {
  if (mode === 'fullAccess') {
    return {
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
      approvalsReviewer: 'user',
    };
  }
  if (mode === 'acceptEdits' || mode === 'auto') {
    return {
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [...(cwd ? [cwd] : []), ...extraWritableRoots].filter(
          (p, i, all) => all.findIndex((q) => q.toLowerCase() === p.toLowerCase()) === i
        ),
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
      approvalsReviewer: 'user',
    };
  }
  return {
    approvalPolicy: 'untrusted',
    sandbox: 'read-only',
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
    approvalsReviewer: 'user',
  };
}

/** Whether a session runs with Full access: a GPT chat whose own flag is on (Plan still wins). */
export function codexFullAccessActive(session: {
  provider?: string;
  permissionMode?: PermissionMode;
  codexFullAccess?: boolean;
}): boolean {
  return session.provider === 'codex' && session.codexFullAccess === true && session.permissionMode !== 'plan';
}

/** The policy for a GPT session's thread start/resume and every turn. */
export function codexSessionPolicy(
  session: { provider?: string; permissionMode?: PermissionMode; codexFullAccess?: boolean },
  cwd?: string,
  extraWritableRoots: string[] = []
): CodexPolicy {
  return codexPolicyForMode(codexFullAccessActive(session) ? 'fullAccess' : session.permissionMode, cwd, extraWritableRoots);
}

/**
 * Prefixed to each turn in Plan mode only (Codex's own plan collaboration mode needs the experimental
 * API). No other instructions are added: Codex loads AGENTS.md and ~/.codex/config.toml itself.
 */
export const CODEX_PLAN_NOTE =
  '[Chud Code is in Plan mode: investigate and reply with a plan only. Do not edit files or run commands that change anything until the user switches modes.]';

// ---------------------------------------------------------------------------------------------
// Rate limits

const FIVE_HOURS_MINS = 300;
const WEEK_MINS = 7 * 24 * 60;

function windowFrom(w: RateLimitWindow | null | undefined): CodexRateWindow | null {
  if (!w || typeof w !== 'object') return null;
  const used = Number(w.usedPercent);
  if (!Number.isFinite(used)) return null;
  const mins = typeof w.windowDurationMins === 'number' && w.windowDurationMins > 0 ? w.windowDurationMins : null;
  const id = mins === FIVE_HOURS_MINS ? 'five_hour' : mins === WEEK_MINS ? 'weekly' : mins ? `w${mins}` : 'window';
  const label =
    id === 'five_hour'
      ? '5-hour'
      : id === 'weekly'
        ? 'Weekly'
        : mins
          ? mins % 1440 === 0
            ? `${mins / 1440}-day`
            : mins % 60 === 0
              ? `${mins / 60}-hour`
              : `${mins}-minute`
          : 'Limit';
  const resetsAt =
    typeof w.resetsAt === 'number' && w.resetsAt > 0
      ? // Codex sends seconds; tolerate milliseconds too.
        w.resetsAt < 1e12
        ? w.resetsAt * 1000
        : w.resetsAt
      : null;
  return { id, label, usedPercent: Math.max(0, Math.min(100, used)), windowMins: mins, resetsAt };
}

/** A `RateLimitSnapshot` (from `account/rateLimits/read` or its update notification) -> windows. */
export function parseRateLimitSnapshot(snapshot: unknown, now = Date.now()): CodexRateLimits | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const s = snapshot as Partial<RateLimitSnapshot>;
  const windows = [windowFrom(s.primary), windowFrom(s.secondary)].filter((w): w is CodexRateWindow => !!w);
  windows.sort((a, b) => (a.windowMins ?? Infinity) - (b.windowMins ?? Infinity));
  return {
    windows,
    planType: typeof s.planType === 'string' ? s.planType : null,
    limitReached: typeof s.rateLimitReachedType === 'string' ? s.rateLimitReachedType : null,
    fetchedAt: now,
  };
}

/** `account/rateLimits/read` result: the `codex` bucket when listed, else the single-bucket view. */
export function parseRateLimitsResponse(result: unknown, now = Date.now()): CodexRateLimits | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as { rateLimits?: unknown; rateLimitsByLimitId?: Record<string, unknown> | null };
  const byId = r.rateLimitsByLimitId && typeof r.rateLimitsByLimitId === 'object' ? r.rateLimitsByLimitId : null;
  return parseRateLimitSnapshot(byId?.codex ?? r.rateLimits, now);
}

/**
 * `account/rateLimits/updated` is sparse: windows it carries replace the old ones of the same id,
 * the rest stay. Updates for another bucket than `codex` are ignored.
 */
export function mergeRateLimitUpdate(prev: CodexRateLimits | null, params: unknown, now = Date.now()): CodexRateLimits | null {
  const snap = (params as { rateLimits?: unknown } | null)?.rateLimits;
  const limitId = (snap as { limitId?: unknown } | null)?.limitId;
  if (typeof limitId === 'string' && limitId && limitId !== 'codex') return prev;
  const upd = parseRateLimitSnapshot(snap, now);
  if (!upd) return prev;
  if (!prev) return upd;
  const byId = new Map(prev.windows.map((w) => [w.id, w]));
  for (const w of upd.windows) byId.set(w.id, w);
  return {
    windows: [...byId.values()].sort((a, b) => (a.windowMins ?? Infinity) - (b.windowMins ?? Infinity)),
    planType: upd.planType ?? prev.planType,
    limitReached: upd.limitReached,
    fetchedAt: now,
  };
}

/** Bars for the usage panels, beside the Gemini ones. */
export function codexRateLimitBars(limits: CodexRateLimits | null | undefined, now = Date.now()): UsageLimitBar[] {
  if (!limits) return [];
  return limits.windows.map((w) => {
    const durationMs = (w.windowMins || 0) * 60_000;
    const resetInMs = w.resetsAt ? Math.max(0, w.resetsAt - now) : 0;
    return {
      id: `codex:${w.id}`,
      provider: 'codex' as const,
      label: `GPT · ${w.label}`,
      pctLeft: Math.max(0, Math.min(100, 100 - w.usedPercent)),
      paceLeftPct: durationMs > 0 && resetInMs > 0 ? Math.min(100, (resetInMs / durationMs) * 100) : 100,
      usedUsd: 0,
      capUsd: 0,
      usedTokens: 0,
      windowMins: w.windowMins || undefined,
      resetInMs,
      resetAt: w.resetsAt && w.resetsAt > now ? w.resetsAt : undefined,
      checkedAt: limits.fetchedAt,
      checkedSource: 'codex' as const,
    };
  });
}

/**
 * Codex's windows in the shape auto-resume reads (the Claude usage windows): a short window
 * (up to a day, normally 5 hours) is `five_hour`, a longer one (normally a week) `seven_day`.
 * Windows with no length are skipped; with two of the same kind the one that resets last wins.
 */
export function codexLimitsForAutoResume(limits: CodexRateLimits | null | undefined): ClaudeLimitWindow[] {
  const out = new Map<'five_hour' | 'seven_day', ClaudeLimitWindow>();
  for (const w of limits?.windows || []) {
    if (!w.windowMins || w.windowMins <= 0) continue;
    const id = w.windowMins <= 24 * 60 ? 'five_hour' : 'seven_day';
    const prev = out.get(id);
    if (prev && (!w.resetsAt || Date.parse(prev.resetsAt || '') >= w.resetsAt)) continue;
    out.set(id, {
      id,
      label: w.label,
      usedPct: w.usedPercent,
      leftPct: Math.max(0, 100 - w.usedPercent),
      resetsAt: w.resetsAt ? new Date(w.resetsAt).toISOString() : undefined,
    });
  }
  return [...out.values()];
}

/**
 * Tokens used in a limit window: the sum of [timestamp, tokens] events in [resetAt - window, now].
 * Zero without a known reset time or window length (the reading is stale, so the window is unknown).
 */
export function codexWindowTokens(
  events: readonly (readonly [number, number])[] | null | undefined,
  windowMins: number | undefined,
  resetAt: number | undefined,
  now = Date.now()
): number {
  if (!events || !windowMins || windowMins <= 0 || !resetAt || resetAt <= now) return 0;
  const from = resetAt - windowMins * 60_000;
  let sum = 0;
  for (const [ts, tok] of events) if (ts >= from && ts <= now) sum += tok;
  return sum;
}

// ---------------------------------------------------------------------------------------------
// Token usage

/** Codex counts cached input inside inputTokens; Chud Code keeps them apart. */
export function codexTokenUsage(b: Partial<TokenUsageBreakdown> | null | undefined): TokenUsage {
  const input = Math.max(0, Number(b?.inputTokens) || 0);
  const cached = Math.max(0, Math.min(input, Number(b?.cachedInputTokens) || 0));
  return {
    inputTokens: input - cached,
    outputTokens: Math.max(0, Number(b?.outputTokens) || 0),
    cacheReadTokens: cached,
    cacheWriteTokens: Math.max(0, Number(b?.cacheWriteInputTokens) || 0),
  };
}

/** Usage of one turn: thread totals at its end minus thread totals at its start. */
export function diffTokenUsage(end: TokenUsage, start: TokenUsage | null | undefined): TokenUsage {
  if (!start) return end;
  return {
    inputTokens: Math.max(0, end.inputTokens - start.inputTokens),
    outputTokens: Math.max(0, end.outputTokens - start.outputTokens),
    cacheReadTokens: Math.max(0, end.cacheReadTokens - start.cacheReadTokens),
    cacheWriteTokens: Math.max(0, end.cacheWriteTokens - start.cacheWriteTokens),
  };
}

// ---------------------------------------------------------------------------------------------
// Items -> tool rows

export interface CodexToolView {
  name: string;
  summary: string;
  inputPreview?: string;
  outputPreview?: string;
  status: 'running' | 'done' | 'error';
}

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}…` : s);

function preview(value: unknown, max = 1200): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return s && s !== '{}' && s !== '[]' && s !== 'null' ? clip(s, max) : undefined;
}

/**
 * The command Codex wraps in a shell for display: `"...\powershell.exe" -Command 'node -v'` -> `node -v`,
 * `bash -lc 'ls'` -> `ls`. Anything else comes back unchanged.
 */
export function unwrapShellCommand(command: string): string {
  const m = /^\s*"?[^"\s]*?(?:powershell|pwsh|bash|zsh|sh|cmd)(?:\.exe)?"?\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c|\/c)\s+([\s\S]+)$/i.exec(command);
  if (!m) return command;
  let inner = m[1].trim();
  if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) {
    inner = inner.slice(1, -1);
  }
  return inner.trim() || command;
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/**
 * A Codex thread item as a tool row, or null for items that are text (agent messages, reasoning,
 * the user's own message) or that Chud Code doesn't show.
 */
export function codexItemToTool(item: ThreadItem): CodexToolView | null {
  const it = item as ThreadItem & Record<string, unknown>;
  const status = (s: unknown, okValues: string[] = ['completed']): CodexToolView['status'] => {
    const v = String(s || '');
    if (v === 'inProgress' || v === 'in_progress' || v === 'pending' || v === '') return 'running';
    return okValues.includes(v) ? 'done' : 'error';
  };
  switch (it.type) {
    case 'commandExecution': {
      const cmd = str(it.command);
      const exit = typeof it.exitCode === 'number' ? it.exitCode : null;
      let st = status(it.status);
      if (st === 'done' && exit !== null && exit !== 0) st = 'error';
      return {
        name: 'Bash',
        summary: clip(unwrapShellCommand(cmd).replace(/\s+/g, ' ').trim() || 'Run command', 160),
        inputPreview: preview({ command: cmd, cwd: str(it.cwd) || undefined }),
        outputPreview: preview(it.aggregatedOutput, 1500),
        status: st,
      };
    }
    case 'fileChange': {
      const changes = Array.isArray(it.changes) ? (it.changes as { path?: string; kind?: { type?: string }; diff?: string }[]) : [];
      const first = changes[0];
      const verb = first?.kind?.type === 'add' ? 'Create' : first?.kind?.type === 'delete' ? 'Delete' : 'Edit';
      const summary =
        changes.length === 0
          ? 'Edit files'
          : changes.length === 1
            ? `${verb} ${baseName(String(first?.path || ''))}`
            : `Edit ${changes.length} files`;
      return {
        name: 'Edit',
        summary,
        inputPreview: preview(changes.map((c) => `${c.kind?.type || 'update'} ${c.path || ''}`).join('\n')),
        outputPreview: preview(changes.map((c) => c.diff || '').filter(Boolean).join('\n'), 1500),
        status: status(it.status, ['completed']),
      };
    }
    case 'mcpToolCall': {
      const server = str(it.server);
      const tool = str(it.tool);
      const err = it.error as { message?: string } | null;
      const result = it.result as { content?: unknown; structuredContent?: unknown } | null;
      const out = err?.message
        ? err.message
        : result
          ? Array.isArray(result.content)
            ? (result.content as { type?: string; text?: string }[])
                .map((c) => (c?.type === 'text' ? c.text || '' : `[${c?.type || 'content'}]`))
                .join('\n')
            : result.structuredContent
          : undefined;
      return {
        name: `mcp__${server}__${tool}`,
        summary: `${server} · ${tool}`,
        inputPreview: preview(it.arguments),
        outputPreview: preview(out, 1500),
        status: err ? 'error' : status(it.status),
      };
    }
    case 'dynamicToolCall': {
      return {
        name: str(it.tool) || 'Tool',
        summary: str(it.tool) || 'Tool',
        inputPreview: preview(it.arguments),
        outputPreview: preview(it.contentItems, 1500),
        status: it.success === false ? 'error' : status(it.status),
      };
    }
    case 'webSearch': {
      const q = str(it.query);
      const action = (it.action || null) as { type?: string; url?: string | null; pattern?: string | null; queries?: string[] | null } | null;
      const results = Array.isArray(it.results) ? it.results : null;
      let summary = q ? `Search: ${clip(q, 120)}` : 'Web search';
      if (action?.type === 'openPage' && action.url) summary = `Open ${clip(action.url, 120)}`;
      else if (action?.type === 'findInPage' && action.url) summary = `Find “${clip(action.pattern || '', 40)}” in ${clip(action.url, 90)}`;
      else if (action?.type === 'search' && !q && action.queries?.length) summary = `Search: ${clip(action.queries.join(' · '), 120)}`;
      return {
        name: 'WebSearch',
        summary,
        inputPreview: action?.queries && action.queries.length > 1 ? preview(action.queries.join('\n')) : undefined,
        outputPreview: results && results.length ? preview(results, 1500) : undefined,
        status: 'done',
      };
    }
    case 'imageGeneration': {
      const failure = it.failure as { message?: string } | null | undefined;
      const saved = str(it.savedPath);
      return {
        name: 'ImageGen',
        summary: saved ? `Generated ${baseName(saved)}` : 'Generate image',
        inputPreview: preview(str(it.revisedPrompt) || undefined),
        outputPreview: failure ? preview(failure.message || failure) : saved || undefined,
        status: failure ? 'error' : status(it.status, ['completed', 'generated', 'succeeded']),
      };
    }
    case 'enteredReviewMode':
      return { name: 'Review', summary: 'Started a code review', inputPreview: preview(str(it.review) || undefined), status: 'done' };
    case 'exitedReviewMode':
      return { name: 'Review', summary: 'Finished the code review', outputPreview: preview(str(it.review) || undefined, 4000), status: 'done' };
    case 'subAgentActivity':
      return { name: 'Agent', summary: 'Sub-agent activity', outputPreview: preview(it, 1200), status: 'done' };
    case 'imageView': {
      return { name: 'Read', summary: `View ${baseName(str(it.path))}`, inputPreview: preview(str(it.path)), status: 'done' };
    }
    case 'collabAgentToolCall': {
      return {
        name: 'Agent',
        summary: `Agent · ${str(it.tool) || 'task'}`,
        inputPreview: preview(it.prompt),
        status: status(it.status),
      };
    }
    case 'contextCompaction':
      return { name: 'Compact', summary: 'Compacted the conversation', status: 'done' };
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Server requests -> permission cards and replies

export type CodexApprovalMethod =
  | 'item/commandExecution/requestApproval'
  | 'item/fileChange/requestApproval'
  | 'item/permissions/requestApproval'
  | 'item/tool/requestUserInput'
  | 'mcpServer/elicitation/request';

export const CODEX_APPROVAL_METHODS: readonly CodexApprovalMethod[] = [
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
];

export function isCodexApprovalMethod(method: string): method is CodexApprovalMethod {
  return (CODEX_APPROVAL_METHODS as readonly string[]).includes(method);
}

/** The card part of a PendingConfirmationRequest (id, sessionId and createdAt are added by the runner). */
export type CodexCard = Omit<PendingConfirmationRequest, 'id' | 'sessionId' | 'createdAt'>;

interface ElicitField {
  key: string;
  type: string;
  title: string;
  question: string;
  options: { label: string; value: unknown }[];
  required: boolean;
}

function elicitFields(schema: unknown): ElicitField[] {
  const s = schema as { properties?: Record<string, Record<string, unknown>>; required?: unknown } | null;
  if (!s || typeof s !== 'object' || !s.properties || typeof s.properties !== 'object') return [];
  const required = Array.isArray(s.required) ? (s.required as unknown[]).map(String) : [];
  return Object.entries(s.properties).map(([key, p]) => {
    const type = str(p?.type) || 'string';
    const title = str(p?.title) || key;
    let options: { label: string; value: unknown }[] = [];
    if (Array.isArray(p?.enum)) {
      const names = Array.isArray(p?.enumNames) ? (p.enumNames as unknown[]).map(String) : [];
      options = (p.enum as unknown[]).map((v, i) => ({ label: names[i] || String(v), value: v }));
    } else if (Array.isArray(p?.oneOf)) {
      options = (p.oneOf as Record<string, unknown>[]).map((o) => ({ label: str(o.title) || String(o.const), value: o.const }));
    } else if (type === 'boolean') {
      options = [
        { label: 'Yes', value: true },
        { label: 'No', value: false },
      ];
    }
    return { key, type, title, question: str(p?.description) || title, options, required: required.includes(key) };
  });
}

/** A permission card for a Codex server request, or null when the method isn't an approval. */
export function codexApprovalCard(
  method: string,
  params: unknown,
  item?: ThreadItem | null
): CodexCard | null {
  const p = (params || {}) as Record<string, unknown>;
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const a = p as unknown as CommandExecutionRequestApprovalParams;
      const fromItem = item && item.type === 'commandExecution' ? item.command : '';
      const command = str(a.command) || fromItem;
      const network = a.networkApprovalContext;
      const stdin = a.kind === 'writeStdin';
      return {
        provider: 'codex',
        kind: 'tool',
        toolName: 'Bash',
        displayName: stdin ? 'Send input' : 'Run command',
        title: network
          ? `Allow network access to ${network.host}?`
          : stdin
            ? 'Send input to the running command?'
            : 'Run this command?',
        description: a.cwd ? `In ${a.cwd}` : undefined,
        decisionReason: str(a.reason) || undefined,
        command: command || undefined,
        hasAlwaysOption: true,
        alwaysLabel: 'Allow for this session',
      };
    }
    case 'item/fileChange/requestApproval': {
      const a = p as unknown as FileChangeRequestApprovalParams;
      const changes = item && item.type === 'fileChange' ? item.changes : [];
      const first = changes[0];
      return {
        provider: 'codex',
        kind: 'tool',
        toolName: 'Edit',
        displayName: 'Edit files',
        title:
          changes.length > 1
            ? `Apply changes to ${changes.length} files?`
            : first
              ? `Apply changes to ${baseName(first.path)}?`
              : a.grantRoot
                ? `Allow writes under ${a.grantRoot}?`
                : 'Apply file changes?',
        decisionReason: str(a.reason) || undefined,
        filePath: first?.path,
        inputPreview: changes.length ? clip(changes.map((c) => c.diff || `${c.kind.type} ${c.path}`).join('\n'), 4000) : undefined,
        hasAlwaysOption: true,
        alwaysLabel: 'Allow edits for this session',
      };
    }
    case 'item/permissions/requestApproval': {
      const a = p as unknown as PermissionsRequestApprovalParams;
      const wants: string[] = [];
      if (a.permissions?.network?.enabled) wants.push('network access');
      if (a.permissions?.fileSystem?.write?.length) wants.push(`write access to ${a.permissions.fileSystem.write.join(', ')}`);
      if (a.permissions?.fileSystem?.read?.length) wants.push(`read access to ${a.permissions.fileSystem.read.join(', ')}`);
      return {
        provider: 'codex',
        kind: 'tool',
        toolName: 'Permissions',
        displayName: 'Extra permissions',
        title: wants.length ? `Grant ${wants.join(' and ')}?` : 'Grant extra permissions?',
        decisionReason: str(a.reason) || undefined,
        inputPreview: preview(a.permissions),
        hasAlwaysOption: true,
        alwaysLabel: 'Grant for this session',
      };
    }
    case 'item/tool/requestUserInput': {
      const a = p as unknown as ToolRequestUserInputParams;
      const questions: ConfirmationQuestion[] = (a.questions || []).map((q) => ({
        question: q.question || q.header || q.id,
        header: q.header || undefined,
        options: (q.options || []).map((o) => ({ label: o.label, description: o.description || undefined })),
        multiSelect: false,
      }));
      if (questions.length === 0) return null;
      return {
        provider: 'codex',
        kind: 'question',
        toolName: 'AskUserQuestion',
        displayName: 'Question',
        title: questions.length === 1 ? questions[0].header || 'GPT has a question' : 'GPT has some questions',
        questions,
      };
    }
    case 'mcpServer/elicitation/request': {
      const a = p as unknown as McpServerElicitationRequestParams & Record<string, unknown>;
      const server = str(a.serverName) || 'MCP server';
      const message = str(a.message);
      if (a.mode === 'url') {
        return {
          provider: 'codex',
          kind: 'tool',
          toolName: 'McpElicitation',
          displayName: server,
          title: `${server} asks you to open a link`,
          description: message || undefined,
          inputPreview: str(a.url) || undefined,
        };
      }
      const fields = elicitFields(a.requestedSchema);
      if (fields.length > 0) {
        return {
          provider: 'codex',
          kind: 'question',
          toolName: 'McpElicitation',
          displayName: server,
          title: message ? clip(`${server}: ${message}`, 140) : `${server} needs some input`,
          questions: fields.map((f) => ({
            question: f.question,
            header: f.title !== f.question ? f.title : undefined,
            options: f.options.map((o) => ({ label: o.label })),
            multiSelect: false,
          })),
        };
      }
      return {
        provider: 'codex',
        kind: 'tool',
        toolName: 'McpElicitation',
        displayName: server,
        title: message ? clip(`${server}: ${message}`, 140) : `${server} asks to continue`,
        description: message || undefined,
      };
    }
    default:
      return null;
  }
}

function coerceElicitValue(field: ElicitField, answer: string): unknown {
  const opt = field.options.find((o) => o.label === answer);
  if (opt) return opt.value;
  if (field.type === 'number') return Number(answer);
  if (field.type === 'integer') return Math.trunc(Number(answer));
  if (field.type === 'boolean') return /^(y|yes|true|1)$/i.test(answer.trim());
  return answer;
}

export type CodexApprovalReply =
  | CommandExecutionRequestApprovalResponse
  | FileChangeRequestApprovalResponse
  | PermissionsRequestApprovalResponse
  | ToolRequestUserInputResponse
  | McpServerElicitationRequestResponse;

/** The JSON-RPC result for a Codex server request once the user decided on its card. */
export function codexApprovalReply(method: CodexApprovalMethod, params: unknown, decision: ConfirmationDecision): CodexApprovalReply {
  const p = (params || {}) as Record<string, unknown>;
  const action = decision.action;
  switch (method) {
    case 'item/commandExecution/requestApproval':
      return { decision: action === 'allow_always' ? 'acceptForSession' : action === 'allow' ? 'accept' : 'decline' };
    case 'item/fileChange/requestApproval':
      return { decision: action === 'allow_always' ? 'acceptForSession' : action === 'allow' ? 'accept' : 'decline' };
    case 'item/permissions/requestApproval': {
      const a = p as unknown as PermissionsRequestApprovalParams;
      if (action === 'deny') return { permissions: {}, scope: 'turn' };
      return {
        permissions: {
          ...(a.permissions?.network ? { network: a.permissions.network } : {}),
          ...(a.permissions?.fileSystem ? { fileSystem: a.permissions.fileSystem } : {}),
        },
        scope: action === 'allow_always' ? 'session' : 'turn',
      };
    }
    case 'item/tool/requestUserInput': {
      const a = p as unknown as ToolRequestUserInputParams;
      const answers: ToolRequestUserInputResponse['answers'] = {};
      if (action !== 'deny') {
        for (const q of a.questions || []) {
          const text = decision.answers?.[q.question || q.header || q.id];
          if (text) answers[q.id] = { answers: [text] };
        }
      }
      return { answers };
    }
    case 'mcpServer/elicitation/request': {
      if (action === 'deny') return { action: 'decline', content: null, _meta: null };
      const fields = elicitFields((p as { requestedSchema?: unknown }).requestedSchema);
      if (p.mode === 'url' || fields.length === 0) return { action: 'accept', content: p.mode === 'url' ? null : {}, _meta: null };
      const content: Record<string, unknown> = {};
      for (const f of fields) {
        const text = decision.answers?.[f.question];
        if (text !== undefined && text !== '') content[f.key] = coerceElicitValue(f, text);
      }
      return { action: 'accept', content: content as McpServerElicitationRequestResponse['content'], _meta: null };
    }
  }
}

/** Reply that ends a request nobody can answer any more (turn stopped, card dismissed). */
export function codexCancelReply(method: CodexApprovalMethod): CodexApprovalReply {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'cancel' };
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' };
    case 'item/tool/requestUserInput':
      return { answers: {} };
    case 'mcpServer/elicitation/request':
      return { action: 'cancel', content: null, _meta: null };
  }
}

// ---------------------------------------------------------------------------------------------
// Status text

export function codexStatusProblem(status: Pick<CodexStatus, 'state' | 'version' | 'message'>): { message: string; fix?: string } | null {
  switch (status.state) {
    case 'missing':
      return { message: 'Codex CLI was not found on this PC.', fix: CODEX_UPDATE_COMMAND };
    case 'too_old':
      return {
        message: `Codex CLI ${status.version || ''} is too old for GPT sessions (needs ${CODEX_MIN_VERSION} or newer).`.replace('  ', ' '),
        fix: CODEX_UPDATE_COMMAND,
      };
    case 'signed_out':
      return { message: 'Codex CLI is not signed in to ChatGPT.', fix: CODEX_LOGIN_COMMAND };
    case 'error':
      return { message: status.message || 'Codex CLI could not be started.' };
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Plan updates, errors, warnings and the turn diff

export type CodexPlanStepStatus = 'pending' | 'inProgress' | 'completed';

/** `turn/plan/updated` as the one "Plan" tool row of a turn (Codex's todo list), updated in place. */
export function codexPlanView(params: unknown): CodexToolView | null {
  const p = (params && typeof params === 'object' ? params : {}) as { plan?: unknown; explanation?: unknown };
  const steps = Array.isArray(p.plan)
    ? (p.plan as { step?: unknown; status?: unknown }[])
        .map((s) => ({ step: str(s?.step).trim(), status: str(s?.status) as CodexPlanStepStatus }))
        .filter((s) => s.step)
    : [];
  if (steps.length === 0) return null;
  const done = steps.filter((s) => s.status === 'completed').length;
  const current = steps.find((s) => s.status === 'inProgress');
  const mark = (s: CodexPlanStepStatus) => (s === 'completed' ? '[x]' : s === 'inProgress' ? '[>]' : '[ ]');
  const explanation = str(p.explanation).trim();
  const list = steps.map((s) => `${mark(s.status)} ${s.step}`).join('\n');
  return {
    name: 'TodoWrite',
    summary: `Plan ${done}/${steps.length}${current ? ` · ${clip(current.step, 100)}` : done === steps.length ? ' · done' : ''}`,
    inputPreview: clip(explanation ? `${explanation}\n\n${list}` : list, 4000),
    status: done === steps.length ? 'done' : 'running',
  };
}

/** The variant name of a CodexErrorInfo (`"usageLimitExceeded"` or `{ httpConnectionFailed: {...} }`). */
export function codexErrorKind(info: unknown): string {
  if (typeof info === 'string') return info;
  if (info && typeof info === 'object') return Object.keys(info)[0] || '';
  return '';
}

/**
 * A readable chat message for a failed Codex turn: what happened and what to do, followed by
 * Codex's own text when that adds something.
 */
export function codexErrorMessage(info: unknown, raw: string | undefined, model?: string): string {
  const kind = codexErrorKind(info);
  const m = model ? `“${model}”` : 'This model';
  let friendly = '';
  switch (kind) {
    case 'usageLimitExceeded':
      friendly = 'GPT usage limit reached on your ChatGPT plan. The GPT bars under Usage show when it resets.';
      break;
    case 'rateLimitExceeded':
      friendly = 'OpenAI is rate-limiting requests right now. Wait a moment and send again.';
      break;
    case 'sessionBudgetExceeded':
    case 'apiKeySpendLimitExceeded':
    case 'projectSpendLimitExceeded':
    case 'organizationSpendLimitExceeded':
    case 'gatewaySpendLimitExceeded':
      friendly = 'A spending limit on the OpenAI account was reached.';
      break;
    case 'modelNotFound':
      friendly = `${m} isn't available to your ChatGPT plan or this Codex version. Pick another GPT model, or update Codex: ${CODEX_UPDATE_COMMAND}`;
      break;
    case 'unauthorized':
      friendly = `Codex isn't signed in, or the sign-in expired. Run \`${CODEX_LOGIN_COMMAND}\` in a terminal, then send again.`;
      break;
    case 'contextWindowExceeded':
      friendly = 'The conversation no longer fits the model\'s context. Send /compact, or start a new chat.';
      break;
    case 'serverOverloaded':
    case 'internalServerError':
    case 'flexUnavailable':
    case 'policyCapacityUnavailable':
      friendly = 'OpenAI\'s servers are busy. Try again in a moment.';
      break;
    case 'httpConnectionFailed':
    case 'responseStreamConnectionFailed':
    case 'responseStreamDisconnected':
    case 'responseTooManyFailedAttempts':
      friendly = 'Couldn\'t reach OpenAI (connection failed). Check the network and send again.';
      break;
    case 'cyberPolicy':
    case 'bioPolicy':
    case 'misalignmentPolicyViolation':
      friendly = 'OpenAI\'s usage policy blocked this request.';
      break;
    case 'sandboxError':
      friendly = 'Codex\'s sandbox failed to run a command.';
      break;
    case 'tooManyDenials':
      friendly = 'The turn stopped after too many declined approvals.';
      break;
    case 'badRequest':
      if (raw && /model/i.test(raw) && /(not supported|not available|does not exist|unsupported|entitle|access)/i.test(raw)) {
        friendly = `${m} isn't available to your ChatGPT plan or this Codex version. Pick another GPT model, or update Codex: ${CODEX_UPDATE_COMMAND}`;
      }
      break;
    default:
      break;
  }
  const rawText = (raw || '').trim();
  if (!friendly && rawText && /model/i.test(rawText) && /(not supported|not available|does not exist|unsupported|entitle)/i.test(rawText)) {
    friendly = `${m} isn't available to your ChatGPT plan or this Codex version. Pick another GPT model, or update Codex: ${CODEX_UPDATE_COMMAND}`;
  }
  if (!friendly) return rawText || 'The GPT turn failed.';
  return rawText && !friendly.includes(rawText) ? `${friendly}\n\nCodex: ${clip(rawText, 600)}` : friendly;
}

/**
 * A notice to show in the chat for a Codex warning notification, or null for other methods.
 * `key` dedupes notices that Codex repeats on every process start.
 */
export function codexNotice(method: string, params: unknown): { text: string; key: string } | null {
  const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
  const withDetails = (summary: string, details: unknown) => {
    const d = str(details).trim();
    return d ? `${summary} ${d}` : summary;
  };
  switch (method) {
    case 'warning': {
      const msg = str(p.message).trim();
      return msg ? { text: msg, key: `${method}:${msg}` } : null;
    }
    case 'guardianWarning': {
      // Auto mode's approval reviewer reports every decision here. Approvals are routine (one per
      // command), so they stay out of the chat; denials, timeouts and anything else still show.
      const msg = str(p.message).trim();
      if (!msg || /^automatic approval review approved\b/i.test(msg)) return null;
      return { text: msg, key: `${method}:${msg}` };
    }
    case 'configWarning': {
      const summary = str(p.summary).trim();
      if (!summary) return null;
      const where = str(p.path) ? ` (${str(p.path)})` : '';
      return { text: `Config: ${withDetails(summary, p.details)}${where}`, key: `config:${summary}:${str(p.path)}` };
    }
    case 'deprecationNotice': {
      const summary = str(p.summary).trim();
      return summary ? { text: `Deprecated: ${withDetails(summary, p.details)}`, key: `deprecation:${summary}` } : null;
    }
    case 'model/rerouted': {
      const from = str(p.fromModel);
      const to = str(p.toModel);
      if (!to) return null;
      const reason = str(p.reason);
      return { text: `Codex moved this turn from ${from || 'the chosen model'} to ${to}${reason ? ` (${reason})` : ''}.`, key: `reroute:${from}:${to}:${str(p.turnId)}` };
    }
    case 'mcpServer/startupStatus/updated': {
      if (str(p.status) !== 'failed') return null;
      const name = str(p.name) || 'an MCP server';
      const why = p.failureReason === 'reauthenticationRequired' ? 'it needs signing in again' : str(p.error).trim() || 'it failed to start';
      return { text: `MCP server ${name} is unavailable: ${clip(why, 300)}`, key: `mcp:${name}:${why}` };
    }
    case 'windows/worldWritableWarning': {
      const paths = Array.isArray(p.samplePaths) ? (p.samplePaths as unknown[]).map(str).filter(Boolean) : [];
      const extra = typeof p.extraCount === 'number' && p.extraCount > 0 ? ` and ${p.extraCount} more` : '';
      return paths.length
        ? { text: `Codex sandbox: world-writable folders weaken it: ${paths.slice(0, 3).join(', ')}${extra}.`, key: 'worldWritable' }
        : null;
    }
    default:
      return null;
  }
}

/** `turn/diff/updated` (a unified diff of the whole turn) as Chud Code's per-file +/- summary. */
export function turnDiffFromUnified(diff: string | null | undefined): TurnDiffSummary | null {
  if (!diff || !diff.trim()) return null;
  const files: { path: string; added: number; deleted: number }[] = [];
  let cur: { path: string; added: number; deleted: number } | null = null;
  let inHunk = false;
  const clean = (p: string) => p.trim().replace(/^"|"$/g, '').replace(/^[ab]\//, '');
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(line);
      cur = { path: m ? m[2] : clean(line.slice(11).split(' ').pop() || ''), added: 0, deleted: 0 };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (line.startsWith('--- ') && !inHunk) {
      if (!cur) {
        cur = { path: '', added: 0, deleted: 0 };
        files.push(cur);
      }
      continue;
    }
    if (line.startsWith('+++ ') && !inHunk) {
      const p = clean(line.slice(4));
      if (cur && p !== '/dev/null' && p) cur.path = p;
      continue;
    }
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!cur || !inHunk) continue;
    if (line.startsWith('+')) cur.added++;
    else if (line.startsWith('-')) cur.deleted++;
  }
  const out = files.filter((f) => f.path && f.path !== '/dev/null');
  if (out.length === 0) return null;
  return {
    files: out,
    totalAdded: out.reduce((n, f) => n + f.added, 0),
    totalDeleted: out.reduce((n, f) => n + f.deleted, 0),
  };
}

// ---------------------------------------------------------------------------------------------
// The user's Claude rules, skills and memory for GPT threads

/** Rules files are capped so one huge file can't crowd out the model's context. */
export const CODEX_RULES_MAX_CHARS = 60_000;

export interface CodexRulesSources {
  /** ~/.claude/CLAUDE.md, when it exists. */
  userClaudeMd?: string | null;
  /** The project's CLAUDE.md (and .claude/CLAUDE.md), when it exists. */
  projectClaudeMd?: string | null;
  /** Codex loads AGENTS.md itself: the project's CLAUDE.md is then not sent again. */
  projectHasAgentsMd: boolean;
  /** The Chud Code session tools (ccd_session / ccd_session_mgmt) are wired into this thread. */
  sessionTools: boolean;
  /** Which Chud Code session this is, and the session that started it (a sub-session) if any. */
  role?: CodexSessionRole;
  /** The Claude skills (~/.claude/skills, the project's .claude/skills) are loaded into Codex. */
  claudeSkills?: boolean;
  /** The project's Claude memory folder (~/.claude/projects/<slug>/memory), when it exists. */
  memoryDir?: string | null;
  /** That folder's MEMORY.md index. */
  memoryIndex?: string | null;
  /** How to run builds and in-game tests (shared/heavyJobs.ts). */
  heavyInstruction?: string;
}

export interface CodexSessionRole {
  sessionId: string;
  /** Set for a sub-session: the session that started it (its main session). */
  parentId?: string;
  parentTitle?: string;
}

/** The memory index is shorter than a rules file: it is an index, one line per note. */
export const CODEX_MEMORY_INDEX_MAX_CHARS = 20_000;

const clipText = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n\n[… cut: the file is longer than ${max} characters]` : s);
const clipRules = (s: string) => clipText(s, CODEX_RULES_MAX_CHARS);

/** The preamble line that says whether this is a main session or a sub-session (rules and skills branch on it). */
export function codexRoleLine(role: CodexSessionRole): string {
  if (role.parentId) {
    const title = role.parentTitle ? ` ("${role.parentTitle.replace(/["\s]+/g, ' ').trim()}")` : '';
    return (
      `Role: this is a SUB-SESSION (session id ${role.sessionId}), started by session ${role.parentId}${title}, which is its main session. ` +
      'Where the rules or a skill say "main session only", that is not you: leave it to the main session and put it in your report instead. ' +
      `Your turn-end notes reach the main session; to message it, use send_message with session_id ${role.parentId}.`
    );
  }
  return (
    `Role: this is a MAIN SESSION (session id ${role.sessionId}): no session started it, and the user talks to you directly. ` +
    'Where the rules or a skill say "main session only", that includes you.'
  );
}

/**
 * Developer instructions for a GPT thread: a short preamble, then the user's own Claude rules
 * (~/.claude/CLAUDE.md) and the project's CLAUDE.md, unless the project has an AGENTS.md (which Codex
 * already loads, so it isn't sent twice). Null when there is nothing to add.
 */
export function codexDeveloperInstructions(src: CodexRulesSources): string | null {
  const user = (src.userClaudeMd || '').trim();
  const project = src.projectHasAgentsMd ? '' : (src.projectClaudeMd || '').trim();
  const parts: string[] = [];
  const isSubSession = !!src.role?.parentId;
  parts.push(
    [
      'You are GPT, running inside Chud Code (a desktop app for coding agents) through the Codex CLI, on the user\'s ChatGPT plan.',
      user || project
        ? 'Below are the user\'s own rules, written for their Claude sessions: follow them as your own. Where they name a Claude model, tier or tool, use the nearest equivalent you have.'
        : '',
      src.sessionTools
        ? isSubSession
          ? 'Chud Code\'s session tools are available to you as the MCP servers ccd_session and ccd_session_mgmt (start_session, send_message, list_sessions, get_session, set_session_model, archive_session and the rest): use them only as your brief and the rules allow. Sessions you start can run on Claude, Gemini or GPT, and their turn-end notes reach you here.'
          : 'Chud Code\'s session tools are available to you as the MCP servers ccd_session and ccd_session_mgmt (start_session, send_message, list_sessions, get_session, set_session_model, archive_session and the rest): use start_session for sub-sessions (they appear nested under your thread in the sidebar) exactly as the rules describe, orchestrating self-contained work just like a Claude main session does. Sessions you start can run on Claude, Gemini or GPT, and their turn-end notes reach you here.'
        : '',
      src.sessionTools && !isSubSession
        ? 'Where the rules say "subagents" or "the Agent tool", that means your own Codex subagents (use those for quick read-only lookups or reviews; use start_session for substantial sub-sessions so they appear in the sidebar).'
        : 'Where the rules say "subagents" or "the Agent tool", that means your own Codex subagents.',
    ]
      .filter(Boolean)
      .join(' ')
  );
  if (src.role) parts.push(codexRoleLine(src.role));
  if (src.heavyInstruction) parts.push(src.heavyInstruction);
  parts.push(CHUD_INLINE_IMAGE_NOTE);
  parts.push(DOT_SESSION_POLICY);
  if (src.claudeSkills) {
    parts.push(
      'Skills: the user\'s Claude skills (~/.claude/skills, including the synced ones under ~/.claude/skills/synced/, and this project\'s .claude/skills) are loaded as your skills. ' +
        'A message starting with /name asks for the skill "name" (Chud Code attaches it). ' +
        'A skill named like "anthropic-skills:skill-creator" means the skill "skill-creator" from ~/.claude/skills, not a built-in Codex skill of the same name. ' +
        'A new skill goes in a folder of its own with a SKILL.md (name and description frontmatter): <project>/.claude/skills/<name>/ for one project, ~/.claude/skills/<name>/ for every project.'
    );
  }
  const memoryIndex = (src.memoryIndex || '').trim();
  if (src.memoryDir) {
    parts.push(
      `Memory: this project's Claude memory is the folder ${src.memoryDir}. Each note is one file holding one fact, with frontmatter (name: a short kebab-case slug; description: one line; metadata: type: user | feedback | project | reference), and MEMORY.md holds a one-line pointer per note ("- [Title](file.md) — hook"). ` +
        'Write memory notes there in that format, update a note rather than adding a duplicate, and keep MEMORY.md in step.' +
        (memoryIndex ? ' Its current MEMORY.md follows.' : '')
    );
  }
  if (user) parts.push(`# The user's rules (~/.claude/CLAUDE.md)\n\n${clipRules(user)}`);
  if (project) parts.push(`# This project's rules (CLAUDE.md)\n\n${clipRules(project)}`);
  if (src.memoryDir && memoryIndex) parts.push(`# Memory index (MEMORY.md)\n\n${clipText(memoryIndex, CODEX_MEMORY_INDEX_MAX_CHARS)}`);
  return parts.join('\n\n');
}

/** A Codex skill as `skills/list` reports it (the fields Chud Code uses). */
export interface CodexSkillInfo {
  name: string;
  description: string;
  path: string;
  scope: string;
  enabled: boolean;
}

export function parseCodexSkillsList(res: unknown): CodexSkillInfo[] {
  const data = (res as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const out: CodexSkillInfo[] = [];
  for (const entry of data) {
    const skills = (entry as { skills?: unknown })?.skills;
    if (!Array.isArray(skills)) continue;
    for (const s of skills as Record<string, unknown>[]) {
      if (!s || typeof s.name !== 'string' || typeof s.path !== 'string') continue;
      out.push({
        name: s.name,
        description: typeof s.description === 'string' ? s.description : '',
        path: s.path,
        scope: typeof s.scope === 'string' ? s.scope : '',
        enabled: s.enabled !== false,
      });
    }
  }
  return out;
}

/** The skill a leading `/name` in a GPT prompt asks for, and the rest of the prompt. */
export function parseSkillCommand(prompt: string): { name: string; rest: string } | null {
  const m = /^\/([A-Za-z0-9][\w.:-]*)(?:\s+([\s\S]*))?$/.exec(prompt.trim());
  return m ? { name: m[1], rest: (m[2] || '').trim() } : null;
}

/**
 * Which skill `/name` means: an enabled skill with that name (case-insensitive), the user's own
 * before a Codex system skill of the same name (e.g. skill-creator). `plugin:name` falls back to `name`.
 */
export function resolveSkillCommand(name: string, skills: CodexSkillInfo[]): CodexSkillInfo | null {
  const pick = (n: string) => {
    const hits = skills.filter((s) => s.enabled && s.name.toLowerCase() === n.toLowerCase());
    return hits.find((s) => s.scope !== 'system') || hits[0] || null;
  };
  const exact = pick(name);
  if (exact) return exact;
  const colon = name.lastIndexOf(':');
  return colon > 0 ? pick(name.slice(colon + 1)) : null;
}

/** Claude Code's folder name for a project under ~/.claude/projects (every non-alphanumeric -> '-'). */
export function claudeProjectSlug(projectPath: string): string {
  return projectPath.replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * Skill folders Codex should load: the user's ~/.claude/skills, each synced claude.ai bucket under
 * ~/.claude/skills/synced/<bucket-id>/ (found on disk: the id can change), then the project's
 * .claude/skills (the same files Claude uses, not copies), only those that exist, no duplicates.
 * Plugin caches (~/.claude/plugins/...) are left out on purpose.
 */
export function codexSkillRoots(
  home: string,
  projectDirs: string[],
  join: (...p: string[]) => string,
  isDir: (p: string) => boolean,
  listDirs: (p: string) => string[] = () => []
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const userRoot = join(home, '.claude', 'skills');
  const synced = join(userRoot, 'synced');
  const buckets = listDirs(synced)
    .filter((n) => !n.startsWith('.'))
    .sort()
    .map((n) => join(synced, n));
  for (const p of [userRoot, ...buckets, ...projectDirs.filter(Boolean).map((d) => join(d, '.claude', 'skills'))]) {
    const key = p.toLowerCase();
    if (seen.has(key) || !isDir(p)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/** Whether `file` lies inside one of `roots` (case-insensitive, either slash). */
export function isUnderRoot(file: string, roots: string[]): boolean {
  const norm = (p: string) => p.split('\\').join('/').replace(/\/+$/, '').toLowerCase();
  const f = norm(file);
  return roots.some((r) => {
    const root = norm(r);
    return !!root && (f === root || f.startsWith(`${root}/`));
  });
}
