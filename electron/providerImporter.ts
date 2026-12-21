/**
 * Read-only local transcript importers for GPT (Codex), Gemini (Antigravity), and Gemini CLI.
 *
 * Privacy / safety rules:
 * - Never touches `~/.codex/auth.json` or any credential/token file; Codex reads only `sessions/`
 *   and `session_index.jsonl`.
 * - Never follows UNC / network paths (`\\server\...`) when resolving workspaces or images.
 * - Uses `store.upsertImportedSession(...)` so Chud Code's own sessions, busy sessions, and
 *   tombstoned (deleted) imports are never overwritten or revived.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { codexTokenUsage } from '../shared/codex';
import { estimateCostUsd, resolveModelPrice } from '../shared/pricing';
import { detach } from '../shared/detach';
import { forEachFileLine } from './lineReader';
import type {
  ChatMessage,
  ClaudeImportProjectPreview,
  ImportSourceProvider,
  ModelPriceEntry,
  Session,
  TokenUsage,
  ToolActivity,
} from '../shared/types';
import type { LocalStore } from './store';

export const ALL_IMPORT_SOURCES: readonly ImportSourceProvider[] = [
  'claude',
  'codex',
  'antigravity',
  'gemini',
];

export function isValidImportSource(value: unknown): value is ImportSourceProvider {
  return value === 'claude' || value === 'codex' || value === 'antigravity' || value === 'gemini';
}

export function normalizeImportSources(sources?: unknown): ImportSourceProvider[] {
  if (!Array.isArray(sources) || sources.length === 0) return [...ALL_IMPORT_SOURCES];
  const set = new Set<ImportSourceProvider>();
  for (const s of sources) {
    if (isValidImportSource(s)) set.add(s);
  }
  return set.size > 0 ? Array.from(set) : [...ALL_IMPORT_SOURCES];
}

export interface ProviderImportOptions {
  codexHome?: string;
  geminiHome?: string;
  knownProjectPaths?: string[];
}

export interface ProviderImportCounts {
  importedProjects: number;
  importedSessions: number;
  importedSubsessions: number;
  importedLedgerEntries: number;
  byProvider: Partial<Record<ImportSourceProvider, number>>;
}

interface ParsedProviderTranscript {
  sessionId: string;
  parentSessionId?: string;
  cwd?: string;
  title?: string;
  model: string;
  effort?: string;
  messages: ChatMessage[];
  totalUsage: TokenUsage;
  lastContextTokens: number;
  totalCostUsd: number;
  createdAt: number;
  updatedAt: number;
  ledgerCount: number;
}

const yieldToLoop = (): Promise<void> => new Promise((r) => setImmediate(r));

function getCodexHome(opts?: ProviderImportOptions): string {
  return opts?.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function getGeminiHome(opts?: ProviderImportOptions): string {
  return opts?.geminiHome || process.env.GEMINI_CLI_HOME || path.join(os.homedir(), '.gemini');
}

function isLocalAbsolutePath(raw: string): boolean {
  const p = raw.trim();
  if (!p) return false;
  if (/^[\\/]{2}/.test(p)) return false; // skip UNC paths
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('/');
}

function normalizeWorktreeCwd(rawCwd: string): { rootCwd: string; worktreeName?: string } {
  const cleaned = rawCwd.trim().replace(/[\\/]+$/, '');
  const wtMatch = /^(.*?)[\\/]\.(?:claude|git)[\\/]worktrees[\\/]([^\\/]+)$/i.exec(cleaned);
  if (wtMatch) {
    return { rootCwd: wtMatch[1], worktreeName: wtMatch[2] };
  }
  return { rootCwd: cleaned };
}

function cleanDirKey(prefix: ImportSourceProvider, groupKey: string): string {
  return `${prefix}:${groupKey}`;
}

function parseSelectedKeysFor(
  prefix: ImportSourceProvider,
  selectedDirKeys?: string[]
): Set<string> | null {
  if (!selectedDirKeys || selectedDirKeys.length === 0) return null;
  const tag = `${prefix}:`;
  const out = new Set<string>();
  for (const k of selectedDirKeys) {
    if (k.startsWith(tag)) out.add(k.slice(tag.length));
  }
  return out;
}

function safeStatSync(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function normalizeAntigravityModel(raw?: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/-(low|medium|high|xhigh)$/i, '');
  return cleaned || 'gemini-4-neon';
}

function summarizeToolArgs(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return name;
  const obj = input as Record<string, unknown>;
  const pick = (k: string): string | undefined => {
    const v = obj[k];
    if (typeof v !== 'string') return undefined;
    const unq = maybeUnquoteJsonString(v).trim();
    return unq || undefined;
  };
  const desc = pick('description') || pick('toolSummary');
  if (desc) return `${name}: ${desc.slice(0, 80)}`;
  const cmd = pick('command') || pick('CommandLine');
  if (cmd) return `Ran command: ${cmd.slice(0, 72)}`;
  const fp = pick('file_path') || pick('path') || pick('Path') || pick('TargetFile');
  if (fp) return `${name} ${path.basename(fp)}`;
  return name;
}

function maybeUnquoteJsonString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // fall through
    }
  }
  return raw;
}

function makeEmptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

function addUsage(target: TokenUsage, delta: TokenUsage): void {
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.cacheReadTokens += delta.cacheReadTokens;
  target.cacheWriteTokens += delta.cacheWriteTokens;
}

function safeTimestamp(val: unknown, fallback: number): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function trimTitle(text: string | undefined, max = 64): string | undefined {
  if (!text) return undefined;
  const single = text.replace(/\s+/g, ' ').trim();
  if (!single) return undefined;
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

// =============================================================================================
// Codex (GPT)
// =============================================================================================

function walkCodexRollouts(dir: string, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || !fs.existsSync(dir)) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkCodexRollouts(full, depth + 1, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

function readCodexSessionIndex(codexHome: string): Map<string, string> {
  const map = new Map<string, string>();
  const idxPath = path.join(codexHome, 'session_index.jsonl');
  if (!fs.existsSync(idxPath)) return map;
  try {
    const text = fs.readFileSync(idxPath, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line || line[0] !== '{') continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const id = typeof obj.id === 'string' ? obj.id.trim() : '';
        const name = typeof obj.thread_name === 'string' ? obj.thread_name.trim() : '';
        if (id && name) map.set(id, name);
      } catch {
        // skip bad line
      }
    }
  } catch {
    // ignore
  }
  return map;
}

interface CodexHeadMeta {
  id?: string;
  cwd?: string;
  parentThreadId?: string;
}

async function quickPeekCodexMeta(filePath: string): Promise<CodexHeadMeta> {
  const meta: CodexHeadMeta = {};
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(32 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const text = buf.toString('utf8', 0, bytesRead);
    for (const line of text.split(/\r?\n/)) {
      if (!line || line[0] !== '{') continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (obj.type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
          const p = obj.payload as Record<string, unknown>;
          if (typeof p.id === 'string' && p.id.trim()) meta.id = p.id.trim();
          if (typeof p.cwd === 'string' && p.cwd.trim()) meta.cwd = p.cwd.trim();
          if (typeof p.parent_thread_id === 'string' && p.parent_thread_id.trim()) {
            meta.parentThreadId = p.parent_thread_id.trim();
          }
          break;
        }
        if (obj.type === 'turn_context' && obj.payload && typeof obj.payload === 'object') {
          const p = obj.payload as Record<string, unknown>;
          if (!meta.cwd && typeof p.cwd === 'string' && p.cwd.trim()) meta.cwd = p.cwd.trim();
        }
      } catch {
        // likely truncated last line in head buffer
      }
    }
  } catch {
    // ignore
  } finally {
    await fh?.close().catch(() => {});
  }
  return meta;
}

export function cleanCodexUserText(text: string): string {
  return text
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '')
    .replace(/<permissions instructions>[\s\S]*?<\/permissions instructions>/gi, '')
    .replace(/<user_instructions>[\s\S]*?<\/user_instructions>/gi, '')
    .replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<turn_aborted>[\s\S]*?<\/turn_aborted>/gi, '')
    .trim();
}

function extractCodexMessageText(content: unknown, kinds: readonly string[]): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content as Record<string, unknown>[]) {
    if (!item || typeof item !== 'object') continue;
    const t = String(item.type || '');
    if (kinds.includes(t) && typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text);
    }
  }
  return parts.join('\n').trim();
}

export async function parseCodexRolloutTranscript(
  filePath: string,
  fallbackId: string,
  pricing: Record<string, ModelPriceEntry>
): Promise<ParsedProviderTranscript | null> {
  const stat = safeStatSync(filePath);
  if (!stat || stat.size < 20) return null;
  const mtimeMs = stat.mtimeMs;

  let sessionId = fallbackId;
  let parentSessionId: string | undefined;
  let cwd: string | undefined;
  let model = 'gpt-codex';
  let effort: string | undefined;
  let firstUserPrompt: string | undefined;
  let createdAt = mtimeMs;
  let updatedAt = mtimeMs;

  const messages: ChatMessage[] = [];
  const toolIndex = new Map<string, ToolActivity>();
  const totalUsage = makeEmptyUsage();
  let lastContextTokens = 0;
  let totalCostUsd = 0;
  let ledgerCount = 0;

  let pendingThinking: string[] = [];
  let pendingTools: ToolActivity[] = [];
  let pendingBlocks: NonNullable<ChatMessage['blocks']> = [];
  let pendingTs = mtimeMs;

  const flushPendingAssistant = () => {
    if (pendingThinking.length === 0 && pendingTools.length === 0) return;
    messages.push({
      id: `cx-act-${messages.length}`,
      role: 'assistant',
      content: '',
      thinking: pendingThinking.length > 0 ? pendingThinking.join('\n\n') : undefined,
      tools: pendingTools.length > 0 ? [...pendingTools] : undefined,
      blocks: [...pendingBlocks],
      timestamp: pendingTs,
    });
    pendingThinking = [];
    pendingTools = [];
    pendingBlocks = [];
  };

  await forEachFileLine(filePath, (line, idx) => {
    if (!line || line[0] !== '{') return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const ts = safeTimestamp(obj.timestamp, mtimeMs);
    if (ts < createdAt) createdAt = ts;
    if (ts > updatedAt) updatedAt = ts;

    const lineType = String(obj.type || '');
    const payload = obj.payload as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== 'object') return;

    if (lineType === 'session_meta') {
      if (typeof payload.id === 'string' && payload.id.trim()) sessionId = payload.id.trim();
      if (typeof payload.cwd === 'string' && payload.cwd.trim() && !cwd) cwd = payload.cwd.trim();
      if (typeof payload.parent_thread_id === 'string' && payload.parent_thread_id.trim()) {
        parentSessionId = payload.parent_thread_id.trim();
      }
      return;
    }

    if (lineType === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model.trim()) model = payload.model.trim();
      if (typeof payload.effort === 'string' && payload.effort.trim()) effort = payload.effort.trim();
      if (typeof payload.cwd === 'string' && payload.cwd.trim() && !cwd) cwd = payload.cwd.trim();
      return;
    }

    if (lineType === 'event_msg' && payload.type === 'token_count') {
      const info = payload.info as Record<string, unknown> | undefined;
      const rawLast = info?.last_token_usage as Record<string, unknown> | undefined;
      if (rawLast && typeof rawLast === 'object') {
        const u = codexTokenUsage({
          inputTokens: Number(rawLast.input_tokens || 0),
          cachedInputTokens: Number(rawLast.cached_input_tokens || 0),
          outputTokens: Number(rawLast.output_tokens || 0),
          reasoningOutputTokens: Number(rawLast.reasoning_output_tokens || 0),
          totalTokens: Number(rawLast.total_tokens || 0),
        });
        const sum = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
        if (sum > 0) {
          addUsage(totalUsage, u);
          lastContextTokens = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens;
          const cost = estimateCostUsd(u, model, 'codex', pricing);
          totalCostUsd = Number((totalCostUsd + cost).toFixed(6));
          ledgerCount++;
        }
      }
      return;
    }

    if (lineType !== 'response_item') return;
    const pType = String(payload.type || '');

    if (pType === 'message') {
      const role = String(payload.role || '');
      if (role === 'user') {
        flushPendingAssistant();
        const rawText = extractCodexMessageText(payload.content, ['input_text', 'text']);
        const text = cleanCodexUserText(rawText);
        if (!text) return;
        if (!firstUserPrompt) firstUserPrompt = text;
        messages.push({
          id: String(payload.id || `cx-u-${idx}`),
          role: 'user',
          content: text,
          timestamp: ts,
        });
      } else if (role === 'assistant') {
        const text = extractCodexMessageText(payload.content, ['output_text', 'text']);
        if (!text && pendingThinking.length === 0 && pendingTools.length === 0) return;
        const blocks: NonNullable<ChatMessage['blocks']> = [...pendingBlocks];
        if (text) blocks.push({ type: 'text', text });
        messages.push({
          id: String(payload.id || `cx-a-${idx}`),
          role: 'assistant',
          content: text,
          thinking: pendingThinking.length > 0 ? pendingThinking.join('\n\n') : undefined,
          tools: pendingTools.length > 0 ? [...pendingTools] : undefined,
          blocks,
          timestamp: ts,
        });
        pendingThinking = [];
        pendingTools = [];
        pendingBlocks = [];
      }
      return;
    }

    if (pType === 'reasoning') {
      const summary = payload.summary;
      if (Array.isArray(summary)) {
        const parts: string[] = [];
        for (const s of summary as Record<string, unknown>[]) {
          if (s && typeof s.text === 'string' && s.text.trim()) parts.push(s.text.trim());
        }
        const joined = parts.join('\n').trim();
        if (joined) {
          pendingThinking.push(joined);
          pendingBlocks.push({ type: 'thinking', text: joined });
          pendingTs = ts;
        }
      }
      return;
    }

    if (pType === 'function_call' || pType === 'custom_tool_call') {
      const toolId = String(payload.call_id || payload.id || `cx-t-${idx}`);
      const toolName = String(payload.name || 'Tool');
      const rawInput = pType === 'custom_tool_call' ? payload.input : payload.arguments;
      let parsedInput: unknown = rawInput;
      if (typeof rawInput === 'string') {
        try {
          parsedInput = JSON.parse(rawInput);
        } catch {
          parsedInput = { input: rawInput };
        }
      }
      const act: ToolActivity = {
        id: toolId,
        name: toolName,
        summary: summarizeToolArgs(toolName, parsedInput),
        inputPreview: detach(
          (typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? {}, null, 2)).slice(0, 1000)
        ),
        status: 'done',
        startedAt: ts,
        completedAt: ts,
      };
      toolIndex.set(toolId, act);
      pendingTools.push(act);
      pendingBlocks.push({ type: 'tool', toolId });
      pendingTs = ts;
      return;
    }

    if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
      const act = callId ? toolIndex.get(callId) : undefined;
      if (act) {
        const rawOut =
          typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output ?? '');
        act.outputPreview = detach(rawOut.slice(0, 1200));
        act.completedAt = ts;
      }
    }
  });

  flushPendingAssistant();
  if (messages.length === 0) return null;

  return {
    sessionId,
    parentSessionId,
    cwd,
    title: trimTitle(firstUserPrompt),
    model,
    effort,
    messages,
    totalUsage,
    lastContextTokens,
    totalCostUsd,
    createdAt,
    updatedAt,
    ledgerCount,
  };
}

export async function previewCodexChats(
  opts?: ProviderImportOptions
): Promise<{ projects: ClaudeImportProjectPreview[]; scannedDir: string; total: number }> {
  const codexHome = getCodexHome(opts);
  const sessionsDir = path.join(codexHome, 'sessions');
  if (!fs.existsSync(sessionsDir)) {
    return { projects: [], scannedDir: sessionsDir, total: 0 };
  }

  const files = walkCodexRollouts(sessionsDir);
  const grouped = new Map<string, ClaudeImportProjectPreview>();
  let total = 0;

  for (const file of files) {
    const stat = safeStatSync(file);
    if (!stat || stat.size < 20) continue;
    await yieldToLoop();
    const head = await quickPeekCodexMeta(file);
    const rawCwd = head.cwd && isLocalAbsolutePath(head.cwd) ? head.cwd : codexHome;
    const { rootCwd, worktreeName } = normalizeWorktreeCwd(rawCwd);
    const groupKey = rootCwd.toLowerCase();
    const isSub = Boolean(head.parentThreadId || worktreeName);
    total++;

    const existing = grouped.get(groupKey);
    if (existing) {
      if (isSub) existing.subsessionCount++;
      else existing.sessionCount++;
      if (worktreeName) existing.worktreeCount++;
      if (stat.mtimeMs > existing.lastModified) existing.lastModified = stat.mtimeMs;
      const bs = (existing.bySource ||= {});
      const entry = (bs.codex ||= { sessions: 0, subsessions: 0 });
      if (isSub) entry.subsessions++;
      else entry.sessions++;
    } else {
      grouped.set(groupKey, {
        dirKeys: [cleanDirKey('codex', groupKey)],
        name: path.basename(rootCwd) || 'Codex',
        cwd: rootCwd,
        sessionCount: isSub ? 0 : 1,
        subsessionCount: isSub ? 1 : 0,
        worktreeCount: worktreeName ? 1 : 0,
        lastModified: stat.mtimeMs,
        bySource: {
          codex: { sessions: isSub ? 0 : 1, subsessions: isSub ? 1 : 0 },
        },
      });
    }
  }

  return {
    projects: Array.from(grouped.values()).sort((a, b) => b.lastModified - a.lastModified),
    scannedDir: sessionsDir,
    total,
  };
}

export async function importCodexChats(
  store: LocalStore,
  selectedDirKeys?: string[],
  opts?: ProviderImportOptions
): Promise<ProviderImportCounts> {
  const codexHome = getCodexHome(opts);
  const sessionsDir = path.join(codexHome, 'sessions');
  const out: ProviderImportCounts = {
    importedProjects: 0,
    importedSessions: 0,
    importedSubsessions: 0,
    importedLedgerEntries: 0,
    byProvider: {},
  };
  if (!fs.existsSync(sessionsDir)) return out;

  const filterSet = parseSelectedKeysFor('codex', selectedDirKeys);
  if (filterSet && filterSet.size === 0 && selectedDirKeys && selectedDirKeys.length > 0) {
    // Caller specified explicit dirKeys and none belong to Codex.
    return out;
  }

  const indexTitles = readCodexSessionIndex(codexHome);
  const pricing = store.getSettings().pricing;
  const files = walkCodexRollouts(sessionsDir);

  const uuidToLocalId = new Map<string, string>();
  const pendingParents: { childLocalId: string; parentUuid: string }[] = [];

  for (const file of files) {
    await yieldToLoop();
    const head = await quickPeekCodexMeta(file);
    const rawCwd = head.cwd && isLocalAbsolutePath(head.cwd) ? head.cwd : codexHome;
    const { rootCwd, worktreeName } = normalizeWorktreeCwd(rawCwd);
    const groupKey = rootCwd.toLowerCase();
    if (filterSet && !filterSet.has(groupKey)) continue;

    const fallbackId = path.basename(file, '.jsonl');
    const parsed = await parseCodexRolloutTranscript(file, fallbackId, pricing);
    if (!parsed) continue;

    const resolvedRoot = path.resolve(rootCwd);
    const existingProj = store
      .getSnapshot()
      .projects.find((p) => p.path.toLowerCase() === resolvedRoot.toLowerCase());
    const project = store.addProject(resolvedRoot);
    if (!existingProj) out.importedProjects++;

    const price = resolveModelPrice(parsed.model, 'codex', pricing);
    const title =
      indexTitles.get(parsed.sessionId) ||
      parsed.title ||
      (worktreeName ? worktreeName : `GPT Session (${parsed.sessionId.slice(0, 8)})`);

    const sessionObj: Session = {
      id: crypto.randomUUID(),
      projectId: project.id,
      subagentRole: worktreeName ? `worktree · ${worktreeName}` : undefined,
      title,
      provider: 'codex',
      model: parsed.model,
      effort: 'high',
      codexEffort: parsed.effort || undefined,
      permissionMode: 'auto',
      cliSessionId: parsed.sessionId,
      status: 'idle',
      messages: parsed.messages,
      totalUsage: parsed.totalUsage,
      lastContextTokens: parsed.lastContextTokens,
      totalCostUsd: parsed.totalCostUsd,
      contextWindowTokens: price.contextWindow,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
      collapsed: false,
      importedFromClaude: true,
    };

    const { session: saved, skipped } = store.upsertImportedSession(sessionObj);
    if (skipped === 'deleted') continue;
    uuidToLocalId.set(parsed.sessionId, saved.id);
    out.importedLedgerEntries += parsed.ledgerCount;

    if (skipped !== 'kept') {
      const isChild = Boolean(parsed.parentSessionId && parsed.parentSessionId !== parsed.sessionId);
      if (isChild) {
        pendingParents.push({ childLocalId: saved.id, parentUuid: parsed.parentSessionId! });
        out.importedSubsessions++;
      } else {
        out.importedSessions++;
      }
      out.byProvider.codex = (out.byProvider.codex || 0) + 1;
    }
  }

  for (const link of pendingParents) {
    const parentLocalId = uuidToLocalId.get(link.parentUuid);
    if (!parentLocalId || parentLocalId === link.childLocalId) continue;
    const child = store.getSession(link.childLocalId);
    if (child && child.importedFromClaude && !child.parentId) {
      child.parentId = parentLocalId;
      if (!child.subagentRole) child.subagentRole = 'Sub-session';
    }
  }

  return out;
}

// =============================================================================================
// Antigravity (Gemini)
// =============================================================================================

interface AntigravitySourceFile {
  id: string;
  transcriptPath: string;
  annotationsDir: string;
  mtimeMs: number;
  size: number;
}

function discoverAntigravityTranscripts(geminiHome: string): AntigravitySourceFile[] {
  const byId = new Map<string, AntigravitySourceFile>();
  for (const sub of ['antigravity', 'antigravity-cli']) {
    const base = path.join(geminiHome, sub);
    const brainRoot = path.join(base, 'brain');
    if (!fs.existsSync(brainRoot)) continue;
    const annotationsDir = path.join(base, 'annotations');
    let dirs: fs.Dirent[];
    try {
      dirs = fs.readdirSync(brainRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const transcriptPath = path.join(
        brainRoot,
        d.name,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      );
      const stat = safeStatSync(transcriptPath);
      if (!stat || stat.size < 20) continue;
      const prev = byId.get(d.name);
      if (!prev || stat.mtimeMs > prev.mtimeMs || (stat.mtimeMs === prev.mtimeMs && stat.size > prev.size)) {
        byId.set(d.name, {
          id: d.name,
          transcriptPath,
          annotationsDir,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        });
      }
    }
  }
  return Array.from(byId.values());
}

export function parsePbtxtTitle(raw: string): string | undefined {
  const m = /(?:^|\r?\n)\s*title\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
  if (!m) return undefined;
  return m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim() || undefined;
}

function readAntigravityTitle(annotationsDir: string, id: string): string | undefined {
  const file = path.join(annotationsDir, `${id}.pbtxt`);
  if (!fs.existsSync(file)) return undefined;
  try {
    return parsePbtxtTitle(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

export function cleanAntigravityUserText(raw: string): string {
  const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  if (reqMatch) return reqMatch[1].trim();
  return raw
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .trim();
}

function isIgnoredWorkspacePath(p: string): boolean {
  const lower = p.toLowerCase().replace(/\//g, '\\');
  return (
    lower.includes('\\.gemini\\') ||
    lower.includes('\\appdata\\roaming\\chudcode\\')
  );
}

function findProjectRootForFile(filePath: string): string | undefined {
  let dir = filePath;
  const st = safeStatSync(filePath);
  if (!st || !st.isDirectory()) {
    dir = path.dirname(filePath);
  }
  const homeLower = os.homedir().toLowerCase();
  for (let i = 0; i < 6; i++) {
    if (!dir || dir.toLowerCase() === homeLower) return undefined;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    dir = parent;
  }
  return undefined;
}

export function extractAntigravityCwd(
  hints: { toolPaths: string[]; textHints: string[] },
  knownProjectPaths?: string[]
): string | undefined {
  // 1. Explicit workspace tags in transcript text
  for (const text of hints.textHints) {
    const cwdMatch = /Command Working Directory:\s*([^\r\n]+)/i.exec(text);
    if (cwdMatch) {
      const p = cwdMatch[1].trim();
      if (isLocalAbsolutePath(p) && !isIgnoredWorkspacePath(p)) return p;
    }
    const wsMatch = /Active Workspaces:\s*\r?\n\s*-\s*([^\r\n]+)/i.exec(text);
    if (wsMatch) {
      const p = wsMatch[1].trim();
      if (isLocalAbsolutePath(p) && !isIgnoredWorkspacePath(p)) return p;
    }
  }

  const cleanPaths = hints.toolPaths
    .map((p) => maybeUnquoteJsonString(p).trim())
    .filter((p) => isLocalAbsolutePath(p) && !isIgnoredWorkspacePath(p));

  if (cleanPaths.length === 0) return undefined;

  // 2. Match against existing Chud Code project paths (longest prefix wins)
  if (knownProjectPaths && knownProjectPaths.length > 0) {
    const counts = new Map<string, number>();
    const sortedKnown = [...knownProjectPaths].sort((a, b) => b.length - a.length);
    for (const rawP of cleanPaths) {
      const normP = path.resolve(rawP).toLowerCase();
      for (const kp of sortedKnown) {
        const normK = path.resolve(kp).toLowerCase().replace(/[\\/]+$/, '');
        if (normP === normK || normP.startsWith(normK + path.sep)) {
          counts.set(kp, (counts.get(kp) || 0) + 1);
          break;
        }
      }
    }
    if (counts.size > 0) {
      return Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0][0];
    }
  }

  // 3. Walk up from the most frequent tool paths looking for a repo root (.git / package.json)
  const rootCounts = new Map<string, number>();
  for (const rawP of cleanPaths.slice(0, 40)) {
    const root = findProjectRootForFile(rawP);
    if (root) {
      rootCounts.set(root, (rootCounts.get(root) || 0) + 1);
    }
  }
  if (rootCounts.size > 0) {
    return Array.from(rootCounts.entries()).sort((a, b) => b[1] - a[1])[0][0];
  }
  return undefined;
}

function collectAntigravityToolPaths(toolCalls: unknown, out: string[]): void {
  if (!Array.isArray(toolCalls)) return;
  for (const tc of toolCalls as Record<string, unknown>[]) {
    const args = tc?.args;
    if (!args || typeof args !== 'object') continue;
    const obj = args as Record<string, unknown>;
    for (const key of ['Path', 'TargetFile', 'DirectoryPath', 'SearchPath', 'Cwd', 'path', 'file_path']) {
      if (typeof obj[key] === 'string' && out.length < 80) {
        out.push(obj[key] as string);
      }
    }
  }
}

async function quickPeekAntigravityCwd(
  filePath: string,
  knownProjectPaths?: string[]
): Promise<string | undefined> {
  const toolPaths: string[] = [];
  const textHints: string[] = [];
  let lineCount = 0;
  await forEachFileLine(filePath, (line) => {
    if (lineCount++ > 120 || !line || line[0] !== '{') return;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.type === 'USER_INPUT' || obj.type === 'SYSTEM_MESSAGE') {
        if (typeof obj.content === 'string' && textHints.length < 5) textHints.push(obj.content);
      } else if (obj.type === 'PLANNER_RESPONSE' && obj.tool_calls) {
        collectAntigravityToolPaths(obj.tool_calls, toolPaths);
      }
    } catch {
      // ignore malformed lines
    }
  });
  return extractAntigravityCwd({ toolPaths, textHints }, knownProjectPaths);
}

export async function parseAntigravityTranscript(
  filePath: string,
  sessionId: string,
  pricing: Record<string, ModelPriceEntry>,
  knownProjectPaths?: string[]
): Promise<ParsedProviderTranscript | null> {
  const stat = safeStatSync(filePath);
  if (!stat || stat.size < 20) return null;
  const mtimeMs = stat.mtimeMs;

  let model = 'gemini-4-neon';
  let firstUserPrompt: string | undefined;
  let createdAt = mtimeMs;
  let updatedAt = mtimeMs;

  const toolPaths: string[] = [];
  const textHints: string[] = [];
  const messages: ChatMessage[] = [];
  const totalUsage = makeEmptyUsage();
  let lastContextTokens = 0;
  let totalCostUsd = 0;
  let ledgerCount = 0;

  let pendingThinking: string[] = [];
  let pendingTools: ToolActivity[] = [];
  let pendingBlocks: NonNullable<ChatMessage['blocks']> = [];
  let pendingTs = mtimeMs;

  const flushPendingAssistant = () => {
    if (pendingThinking.length === 0 && pendingTools.length === 0) return;
    messages.push({
      id: `agy-act-${messages.length}`,
      role: 'assistant',
      content: '',
      thinking: pendingThinking.length > 0 ? pendingThinking.join('\n\n') : undefined,
      tools: pendingTools.length > 0 ? [...pendingTools] : undefined,
      blocks: [...pendingBlocks],
      timestamp: pendingTs,
    });
    pendingThinking = [];
    pendingTools = [];
    pendingBlocks = [];
  };

  await forEachFileLine(filePath, (line, idx) => {
    if (!line || line[0] !== '{') return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const ts = safeTimestamp(obj.created_at ?? obj.timestamp, mtimeMs);
    if (ts < createdAt) createdAt = ts;
    if (ts > updatedAt) updatedAt = ts;

    const type = String(obj.type || '');
    if (type === 'SYSTEM_MESSAGE') {
      if (typeof obj.content === 'string' && textHints.length < 6) textHints.push(obj.content);
      return;
    }

    if (type === 'USER_INPUT') {
      flushPendingAssistant();
      const raw = typeof obj.content === 'string' ? obj.content : '';
      if (raw && textHints.length < 6) textHints.push(raw);
      const text = cleanAntigravityUserText(raw);
      if (!text) return;
      if (!firstUserPrompt) firstUserPrompt = text;
      messages.push({
        id: `agy-u-${obj.step_index ?? idx}`,
        role: 'user',
        content: text,
        timestamp: ts,
      });
      return;
    }

    if (type === 'PLANNER_RESPONSE') {
      if (typeof obj.model === 'string' && obj.model.trim()) {
        model = normalizeAntigravityModel(obj.model);
      }
      const inTok = Math.max(0, Number(obj.input_tokens || 0));
      const outTok = Math.max(0, Number(obj.output_tokens || 0));
      const crTok = Math.max(0, Number(obj.cache_read_tokens || 0));
      const cwTok = Math.max(0, Number(obj.cache_write_tokens || 0));
      if (inTok + outTok + crTok + cwTok > 0) {
        const u: TokenUsage = {
          inputTokens: inTok,
          outputTokens: outTok,
          cacheReadTokens: crTok,
          cacheWriteTokens: cwTok,
        };
        addUsage(totalUsage, u);
        lastContextTokens = inTok + crTok + cwTok + outTok;
        const cost = estimateCostUsd(u, model, 'antigravity', pricing);
        totalCostUsd = Number((totalCostUsd + cost).toFixed(6));
        ledgerCount++;
      }

      if (typeof obj.thinking === 'string' && obj.thinking.trim()) {
        const th = obj.thinking.trim();
        pendingThinking.push(th);
        pendingBlocks.push({ type: 'thinking', text: th });
        pendingTs = ts;
      }

      if (Array.isArray(obj.tool_calls)) {
        collectAntigravityToolPaths(obj.tool_calls, toolPaths);
        for (let ti = 0; ti < obj.tool_calls.length; ti++) {
          const tc = obj.tool_calls[ti] as Record<string, unknown>;
          const toolName = String(tc?.name || 'Tool');
          const toolId = `agy-t-${obj.step_index ?? idx}-${ti}`;
          const act: ToolActivity = {
            id: toolId,
            name: toolName,
            summary: summarizeToolArgs(toolName, tc?.args),
            inputPreview: detach(JSON.stringify(tc?.args ?? {}, null, 2).slice(0, 1000)),
            status: 'done',
            startedAt: ts,
            completedAt: ts,
          };
          pendingTools.push(act);
          pendingBlocks.push({ type: 'tool', toolId });
          pendingTs = ts;
        }
      }

      const content = typeof obj.content === 'string' ? obj.content.trim() : '';
      if (content) {
        const blocks: NonNullable<ChatMessage['blocks']> = [...pendingBlocks, { type: 'text', text: content }];
        messages.push({
          id: `agy-a-${obj.step_index ?? idx}`,
          role: 'assistant',
          content,
          thinking: pendingThinking.length > 0 ? pendingThinking.join('\n\n') : undefined,
          tools: pendingTools.length > 0 ? [...pendingTools] : undefined,
          blocks,
          timestamp: ts,
        });
        pendingThinking = [];
        pendingTools = [];
        pendingBlocks = [];
      }
    }
  });

  flushPendingAssistant();
  if (messages.length === 0) return null;

  return {
    sessionId,
    cwd: extractAntigravityCwd({ toolPaths, textHints }, knownProjectPaths),
    title: trimTitle(firstUserPrompt),
    model,
    messages,
    totalUsage,
    lastContextTokens,
    totalCostUsd,
    createdAt,
    updatedAt,
    ledgerCount,
  };
}

export async function previewAntigravityChats(
  opts?: ProviderImportOptions
): Promise<{ projects: ClaudeImportProjectPreview[]; scannedDir: string; total: number }> {
  const geminiHome = getGeminiHome(opts);
  const sources = discoverAntigravityTranscripts(geminiHome);
  const scannedDir = path.join(geminiHome, 'antigravity-cli', 'brain');
  if (sources.length === 0) return { projects: [], scannedDir, total: 0 };

  const fallbackDir = fs.existsSync(path.join(geminiHome, 'antigravity-cli'))
    ? path.join(geminiHome, 'antigravity-cli')
    : geminiHome;
  const grouped = new Map<string, ClaudeImportProjectPreview>();
  let total = 0;

  for (const src of sources) {
    await yieldToLoop();
    const detectedCwd = await quickPeekAntigravityCwd(src.transcriptPath, opts?.knownProjectPaths);
    const { rootCwd } = normalizeWorktreeCwd(detectedCwd || fallbackDir);
    const groupKey = detectedCwd ? rootCwd.toLowerCase() : '__unassigned__';
    total++;

    const existing = grouped.get(groupKey);
    if (existing) {
      existing.sessionCount++;
      if (src.mtimeMs > existing.lastModified) existing.lastModified = src.mtimeMs;
      const bs = (existing.bySource ||= {});
      const entry = (bs.antigravity ||= { sessions: 0, subsessions: 0 });
      entry.sessions++;
    } else {
      grouped.set(groupKey, {
        dirKeys: [cleanDirKey('antigravity', groupKey)],
        name: detectedCwd ? path.basename(rootCwd) || 'Gemini' : 'Gemini (Antigravity)',
        cwd: rootCwd,
        sessionCount: 1,
        subsessionCount: 0,
        worktreeCount: 0,
        lastModified: src.mtimeMs,
        bySource: { antigravity: { sessions: 1, subsessions: 0 } },
      });
    }
  }

  return {
    projects: Array.from(grouped.values()).sort((a, b) => b.lastModified - a.lastModified),
    scannedDir,
    total,
  };
}

export async function importAntigravityChats(
  store: LocalStore,
  selectedDirKeys?: string[],
  opts?: ProviderImportOptions
): Promise<ProviderImportCounts> {
  const geminiHome = getGeminiHome(opts);
  const out: ProviderImportCounts = {
    importedProjects: 0,
    importedSessions: 0,
    importedSubsessions: 0,
    importedLedgerEntries: 0,
    byProvider: {},
  };
  const sources = discoverAntigravityTranscripts(geminiHome);
  if (sources.length === 0) return out;

  const filterSet = parseSelectedKeysFor('antigravity', selectedDirKeys);
  if (filterSet && filterSet.size === 0 && selectedDirKeys && selectedDirKeys.length > 0) {
    return out;
  }

  const fallbackDir = fs.existsSync(path.join(geminiHome, 'antigravity-cli'))
    ? path.join(geminiHome, 'antigravity-cli')
    : geminiHome;
  const knownProjects =
    opts?.knownProjectPaths || store.getSnapshot().projects.map((p) => p.path);
  const pricing = store.getSettings().pricing;

  for (const src of sources) {
    await yieldToLoop();
    const detectedCwd = await quickPeekAntigravityCwd(src.transcriptPath, knownProjects);
    const { rootCwd } = normalizeWorktreeCwd(detectedCwd || fallbackDir);
    const groupKey = detectedCwd ? rootCwd.toLowerCase() : '__unassigned__';
    if (filterSet && !filterSet.has(groupKey)) continue;

    const parsed = await parseAntigravityTranscript(
      src.transcriptPath,
      src.id,
      pricing,
      knownProjects
    );
    if (!parsed) continue;

    const resolvedRoot = path.resolve(rootCwd);
    const existingProj = store
      .getSnapshot()
      .projects.find((p) => p.path.toLowerCase() === resolvedRoot.toLowerCase());
    const project = store.addProject(resolvedRoot);
    if (!existingProj) out.importedProjects++;

    const price = resolveModelPrice(parsed.model, 'antigravity', pricing);
    const title =
      readAntigravityTitle(src.annotationsDir, src.id) ||
      parsed.title ||
      `Gemini Session (${src.id.slice(0, 8)})`;

    const sessionObj: Session = {
      id: crypto.randomUUID(),
      projectId: project.id,
      title,
      provider: 'antigravity',
      model: parsed.model,
      effort: 'high',
      permissionMode: 'auto',
      cliSessionId: src.id,
      status: 'idle',
      messages: parsed.messages,
      totalUsage: parsed.totalUsage,
      lastContextTokens: parsed.lastContextTokens,
      totalCostUsd: parsed.totalCostUsd,
      contextWindowTokens: price.contextWindow,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
      collapsed: false,
      importedFromClaude: true,
    };

    const { skipped } = store.upsertImportedSession(sessionObj);
    if (skipped === 'deleted') continue;
    out.importedLedgerEntries += parsed.ledgerCount;
    if (skipped !== 'kept') {
      out.importedSessions++;
      out.byProvider.antigravity = (out.byProvider.antigravity || 0) + 1;
    }
  }

  return out;
}

// =============================================================================================
// Gemini CLI (~/.gemini/tmp/<project>/chats/session-*.{jsonl,json})
// =============================================================================================

interface GeminiCliChatFile {
  projectKey: string;
  filePath: string;
  mtimeMs: number;
}

function discoverGeminiCliChats(geminiHome: string): GeminiCliChatFile[] {
  const tmpDir = path.join(geminiHome, 'tmp');
  if (!fs.existsSync(tmpDir)) return [];
  const out: GeminiCliChatFile[] = [];
  let projects: fs.Dirent[];
  try {
    projects = fs.readdirSync(tmpDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const chatsDir = path.join(tmpDir, p.name, 'chats');
    if (!fs.existsSync(chatsDir)) continue;
    try {
      for (const f of fs.readdirSync(chatsDir, { withFileTypes: true })) {
        if (!f.isFile()) continue;
        if (!f.name.endsWith('.jsonl') && !f.name.endsWith('.json')) continue;
        const full = path.join(chatsDir, f.name);
        const st = safeStatSync(full);
        if (!st || st.size < 20) continue;
        out.push({ projectKey: p.name, filePath: full, mtimeMs: st.mtimeMs });
      }
    } catch {
      // ignore
    }
  }
  return out;
}

function extractGeminiCliContent(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) parts.push(item);
      else if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string') {
        parts.push((item as Record<string, unknown>).text as string);
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

export async function parseGeminiCliTranscript(
  filePath: string,
  fallbackId: string
): Promise<ParsedProviderTranscript | null> {
  const stat = safeStatSync(filePath);
  if (!stat || stat.size < 20) return null;
  const mtimeMs = stat.mtimeMs;

  let sessionId = fallbackId;
  let cwd: string | undefined;
  let model = 'gemini-2.5-pro';
  let firstUserPrompt: string | undefined;
  let createdAt = mtimeMs;
  let updatedAt = mtimeMs;
  const messages: ChatMessage[] = [];

  const handleEntry = (entry: Record<string, unknown>, idx: number) => {
    if (typeof entry.sessionId === 'string' && entry.sessionId.trim()) {
      sessionId = entry.sessionId.trim();
    }
    const maybeCwd = entry.cwd || entry.projectRoot || entry.workspaceRoot;
    if (typeof maybeCwd === 'string' && isLocalAbsolutePath(maybeCwd) && !cwd) {
      cwd = maybeCwd.trim();
    }
    if (typeof entry.model === 'string' && entry.model.trim()) model = entry.model.trim();

    const ts = safeTimestamp(entry.timestamp ?? entry.createdAt ?? entry.created_at, mtimeMs);
    if (ts < createdAt) createdAt = ts;
    if (ts > updatedAt) updatedAt = ts;

    const rawRole = String(entry.role || entry.type || '').toLowerCase();
    const role: 'user' | 'assistant' | null =
      rawRole === 'user' ? 'user' : rawRole === 'model' || rawRole === 'assistant' || rawRole === 'gemini' ? 'assistant' : null;
    if (!role) return;

    const content = extractGeminiCliContent(entry.content ?? entry.text ?? entry.parts);
    const tools: ToolActivity[] = [];
    if (Array.isArray(entry.toolCalls || entry.tool_calls)) {
      const list = (entry.toolCalls || entry.tool_calls) as Record<string, unknown>[];
      for (let ti = 0; ti < list.length; ti++) {
        const tc = list[ti];
        const name = String(tc?.name || 'Tool');
        tools.push({
          id: String(tc?.id || `gc-t-${idx}-${ti}`),
          name,
          summary: summarizeToolArgs(name, tc?.args ?? tc?.input),
          inputPreview: detach(JSON.stringify(tc?.args ?? tc?.input ?? {}, null, 2).slice(0, 1000)),
          status: 'done',
          startedAt: ts,
          completedAt: ts,
        });
      }
    }
    if (!content && tools.length === 0) return;
    if (role === 'user' && !firstUserPrompt && content) firstUserPrompt = content;

    messages.push({
      id: String(entry.id || `gc-${role[0]}-${idx}`),
      role,
      content,
      tools: tools.length > 0 ? tools : undefined,
      timestamp: ts,
    });
  };

  if (filePath.endsWith('.jsonl')) {
    await forEachFileLine(filePath, (line, idx) => {
      if (!line || line[0] !== '{') return;
      try {
        handleEntry(JSON.parse(line) as Record<string, unknown>, idx);
      } catch {
        // skip
      }
    });
  } else {
    try {
      const raw = JSON.parse(await fsp.readFile(filePath, 'utf8')) as unknown;
      if (Array.isArray(raw)) {
        raw.forEach((item, idx) => {
          if (item && typeof item === 'object') handleEntry(item as Record<string, unknown>, idx);
        });
      } else if (raw && typeof raw === 'object') {
        const obj = raw as Record<string, unknown>;
        if (typeof obj.sessionId === 'string' && obj.sessionId.trim()) {
          sessionId = obj.sessionId.trim();
        }
        const maybeCwd = obj.cwd || obj.projectRoot || obj.workspaceRoot;
        if (typeof maybeCwd === 'string' && isLocalAbsolutePath(maybeCwd)) {
          cwd = maybeCwd.trim();
        }
        const list = Array.isArray(obj.messages) ? obj.messages : [];
        list.forEach((item, idx) => {
          if (item && typeof item === 'object') handleEntry(item as Record<string, unknown>, idx);
        });
      }
    } catch {
      return null;
    }
  }

  if (messages.length === 0) return null;
  return {
    sessionId,
    cwd,
    title: trimTitle(firstUserPrompt),
    model,
    messages,
    totalUsage: makeEmptyUsage(),
    lastContextTokens: 0,
    totalCostUsd: 0,
    createdAt,
    updatedAt,
    ledgerCount: 0,
  };
}

export async function previewGeminiCliChats(
  opts?: ProviderImportOptions
): Promise<{ projects: ClaudeImportProjectPreview[]; scannedDir: string; total: number }> {
  const geminiHome = getGeminiHome(opts);
  const scannedDir = path.join(geminiHome, 'tmp');
  const files = discoverGeminiCliChats(geminiHome);
  if (files.length === 0) return { projects: [], scannedDir, total: 0 };

  const grouped = new Map<string, ClaudeImportProjectPreview>();
  let total = 0;

  for (const f of files) {
    await yieldToLoop();
    const parsed = await parseGeminiCliTranscript(f.filePath, path.basename(f.filePath, path.extname(f.filePath)));
    if (!parsed) continue;
    const rawCwd = parsed.cwd || path.join(geminiHome, 'tmp', f.projectKey);
    const { rootCwd } = normalizeWorktreeCwd(rawCwd);
    const groupKey = f.projectKey;
    total++;

    const existing = grouped.get(groupKey);
    if (existing) {
      existing.sessionCount++;
      if (f.mtimeMs > existing.lastModified) existing.lastModified = f.mtimeMs;
      const bs = (existing.bySource ||= {});
      const entry = (bs.gemini ||= { sessions: 0, subsessions: 0 });
      entry.sessions++;
    } else {
      grouped.set(groupKey, {
        dirKeys: [cleanDirKey('gemini', groupKey)],
        name: parsed.cwd ? path.basename(rootCwd) || f.projectKey : `Gemini CLI (${f.projectKey.slice(0, 12)})`,
        cwd: rootCwd,
        sessionCount: 1,
        subsessionCount: 0,
        worktreeCount: 0,
        lastModified: f.mtimeMs,
        bySource: { gemini: { sessions: 1, subsessions: 0 } },
      });
    }
  }

  return {
    projects: Array.from(grouped.values()).sort((a, b) => b.lastModified - a.lastModified),
    scannedDir,
    total,
  };
}

export async function importGeminiCliChats(
  store: LocalStore,
  selectedDirKeys?: string[],
  opts?: ProviderImportOptions
): Promise<ProviderImportCounts> {
  const geminiHome = getGeminiHome(opts);
  const out: ProviderImportCounts = {
    importedProjects: 0,
    importedSessions: 0,
    importedSubsessions: 0,
    importedLedgerEntries: 0,
    byProvider: {},
  };
  const files = discoverGeminiCliChats(geminiHome);
  if (files.length === 0) return out;

  const filterSet = parseSelectedKeysFor('gemini', selectedDirKeys);
  if (filterSet && filterSet.size === 0 && selectedDirKeys && selectedDirKeys.length > 0) {
    return out;
  }

  const pricing = store.getSettings().pricing;
  for (const f of files) {
    if (filterSet && !filterSet.has(f.projectKey)) continue;
    await yieldToLoop();
    const fallbackId = path.basename(f.filePath, path.extname(f.filePath));
    const parsed = await parseGeminiCliTranscript(f.filePath, fallbackId);
    if (!parsed) continue;

    const rawCwd = parsed.cwd || path.join(geminiHome, 'tmp', f.projectKey);
    const resolvedRoot = path.resolve(normalizeWorktreeCwd(rawCwd).rootCwd);
    const existingProj = store
      .getSnapshot()
      .projects.find((p) => p.path.toLowerCase() === resolvedRoot.toLowerCase());
    const project = store.addProject(resolvedRoot);
    if (!existingProj) out.importedProjects++;

    const price = resolveModelPrice(parsed.model, 'gemini', pricing);
    const sessionObj: Session = {
      id: crypto.randomUUID(),
      projectId: project.id,
      title: parsed.title || `Gemini CLI (${parsed.sessionId.slice(0, 8)})`,
      provider: 'gemini',
      model: parsed.model,
      effort: 'high',
      permissionMode: 'auto',
      cliSessionId: parsed.sessionId,
      status: 'idle',
      messages: parsed.messages,
      totalUsage: parsed.totalUsage,
      lastContextTokens: parsed.lastContextTokens,
      totalCostUsd: parsed.totalCostUsd,
      contextWindowTokens: price.contextWindow,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
      collapsed: false,
      importedFromClaude: true,
    };

    const { skipped } = store.upsertImportedSession(sessionObj);
    if (skipped === 'deleted') continue;
    if (skipped !== 'kept') {
      out.importedSessions++;
      out.byProvider.gemini = (out.byProvider.gemini || 0) + 1;
    }
  }

  return out;
}
