import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { estimateCostUsd, resolveModelPrice } from '../shared/pricing';
import { detach } from '../shared/detach';
import { forEachFileLine, READ_CHUNK_BYTES, scanFileForNeedles } from './lineReader';
import type {
  ChatImageAttachment,
  ChatMessage,
  ClaudeImportPreview,
  ClaudeImportProjectPreview,
  ConnectorInfo,
  ImportClaudeChatsResult,
  ImportSourceProvider,
  ModelPriceEntry,
  Session,
  TokenUsage,
  ToolActivity,
} from '../shared/types';
import type { LocalStore } from './store';
import {
  importAntigravityChats,
  importCodexChats,
  importGeminiCliChats,
  normalizeImportSources,
  previewAntigravityChats,
  previewCodexChats,
  previewGeminiCliChats,
} from './providerImporter';

function safeReadJson(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function getClaudeProjectsRoot(): string {
  const custom = process.env.CLAUDE_CONFIG_DIR;
  if (custom) return path.join(custom, 'projects');
  return path.join(os.homedir(), '.claude', 'projects');
}

/**
 * Normalizes a Claude worktree path like
 *   C:\Users\You\my-project\.claude\worktrees\feature-branch-abc123
 * back to its canonical parent project root:
 *   { rootCwd: 'C:\\Users\\You\\my-project', worktreeName: 'feature-branch-abc123' }
 */
function normalizeWorktreeCwd(rawCwd: string): { rootCwd: string; worktreeName?: string } {
  const cleaned = rawCwd.trim().replace(/[\\/]+$/, '');
  const wtMatch = /^(.*?)[\\/]\.(?:claude|git)[\\/]worktrees[\\/]([^\\/]+)$/i.exec(cleaned);
  if (wtMatch) {
    return {
      rootCwd: wtMatch[1],
      worktreeName: wtMatch[2],
    };
  }
  return { rootCwd: cleaned };
}

function isScratchWorkspacePath(cwd: string): boolean {
  const lower = cwd.toLowerCase();
  return (
    lower.includes('\\claude-data\\') ||
    lower.includes('/claude-data/') ||
    lower.includes('scratch-workspace')
  );
}

/**
 * Discovers MCP connector names only (never reads or exposes tokens/env secrets).
 */
export function discoverLocalConnectors(projectPath?: string): ConnectorInfo[] {
  const results: ConnectorInfo[] = [];
  const seen = new Set<string>();
  const home = os.homedir();

  const extractServers = (filePath: string, source: ConnectorInfo['source']) => {
    const json = safeReadJson(filePath);
    if (!json) return;
    const map = json.mcpServers as Record<string, Record<string, unknown>> | undefined;
    if (!map || typeof map !== 'object') return;
    for (const [name, cfg] of Object.entries(map)) {
      const key = `${source}:${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const transport = cfg && typeof cfg === 'object' && cfg.url ? 'http' : 'stdio';
      results.push({ name, source, transport });
    }
  };

  extractServers(path.join(home, '.claude.json'), 'claude');
  if (projectPath) {
    extractServers(path.join(projectPath, '.mcp.json'), 'claude');
  }

  extractServers(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'antigravity');
  extractServers(path.join(home, '.gemini', 'settings.json'), 'gemini');

  return results;
}

interface DesktopSessionMeta {
  cliSessionId: string;
  title?: string;
  parentSessionId?: string;
  cwd?: string;
  createdAt?: number;
  updatedAt?: number;
  model?: string;
  isArchived?: boolean;
}

/**
 * Scans Claude Desktop's local claude-code-sessions metadata JSONs (Windows AppData/LocalAppData)
 * so imported chats keep their exact Claude Desktop titles and parent/child hierarchy.
 */
function scanDesktopSessionMetadata(): Map<string, DesktopSessionMeta> {
  const map = new Map<string, DesktopSessionMeta>();
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

  const roots: string[] = [
    path.join(appData, 'Claude', 'claude-code-sessions'),
    path.join(localAppData, 'Claude', 'claude-code-sessions'),
  ];

  const claudeDataDir = path.join(localAppData, 'Claude-Data');
  if (fs.existsSync(claudeDataDir)) {
    try {
      for (const entry of fs.readdirSync(claudeDataDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const candidate = path.join(claudeDataDir, entry.name, 'claude-code-sessions');
          if (fs.existsSync(candidate)) roots.push(candidate);
        }
      }
    } catch {
      // ignore
    }
  }

  const walkJson = (dir: string, depth = 0) => {
    if (depth > 4 || !fs.existsSync(dir)) return;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walkJson(full, depth + 1);
        } else if (entry.isFile() && entry.name.endsWith('.json')) {
          const obj = safeReadJson(full);
          if (!obj) continue;
          const cliId = String(obj.cliSessionId || obj.sessionId || obj.id || '').trim();
          if (!cliId) continue;
          const existing = map.get(cliId);
          const title =
            (typeof obj.title === 'string' && obj.title.trim()) ||
            (typeof obj.name === 'string' && obj.name.trim()) ||
            existing?.title;
          const parentSessionId =
            (typeof obj.parentSessionId === 'string' && obj.parentSessionId.trim()) ||
            (typeof obj.parentCliSessionId === 'string' && obj.parentCliSessionId.trim()) ||
            (typeof obj.parentLocalSessionId === 'string' && obj.parentLocalSessionId.trim()) ||
            (typeof obj.parentId === 'string' && obj.parentId.trim()) ||
            (typeof obj.originSessionId === 'string' && obj.originSessionId.trim()) ||
            (typeof obj.spawnedBySessionId === 'string' && obj.spawnedBySessionId.trim()) ||
            existing?.parentSessionId;
          const cwd =
            (typeof obj.cwd === 'string' && obj.cwd.trim()) ||
            (typeof obj.projectPath === 'string' && obj.projectPath.trim()) ||
            (Array.isArray(obj.userSelectedFolders) && typeof obj.userSelectedFolders[0] === 'string'
              ? obj.userSelectedFolders[0]
              : undefined) ||
            existing?.cwd;
          const record: DesktopSessionMeta = {
            cliSessionId: cliId,
            title,
            parentSessionId,
            cwd,
            createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : existing?.createdAt,
            updatedAt:
              typeof obj.lastActivityAt === 'number'
                ? obj.lastActivityAt
                : typeof obj.updatedAt === 'number'
                  ? obj.updatedAt
                  : existing?.updatedAt,
            model: typeof obj.model === 'string' ? obj.model : existing?.model,
            isArchived: Boolean(obj.isArchived ?? existing?.isArchived),
          };
          map.set(cliId, record);
          if (typeof obj.sessionId === 'string' && obj.sessionId.trim() && obj.sessionId !== cliId) {
            map.set(obj.sessionId.trim(), record);
          }
          // Also capture parent -> child arrays if present on parent metadata
          const childLists = [obj.childSessionIds, obj.subSessionIds, obj.children];
          for (const list of childLists) {
            if (!Array.isArray(list)) continue;
            for (const item of list) {
              const cid =
                typeof item === 'string'
                  ? item.trim()
                  : item && typeof item === 'object'
                    ? String((item as Record<string, unknown>).cliSessionId || (item as Record<string, unknown>).sessionId || (item as Record<string, unknown>).id || '').trim()
                    : '';
              if (!cid) continue;
              const prevChild = map.get(cid) || { cliSessionId: cid };
              if (!prevChild.parentSessionId) prevChild.parentSessionId = cliId;
              map.set(cid, prevChild);
            }
          }
        }
      }
    } catch {
      // ignore
    }
  };

  for (const r of roots) walkJson(r);
  return map;
}

interface SessionIndexEntry {
  sessionId: string;
  summary?: string;
  firstPrompt?: string;
  projectPath?: string;
  created?: string;
  modified?: string;
  isSidechain?: boolean;
}

function readSessionsIndex(projectDir: string): Map<string, SessionIndexEntry> {
  const map = new Map<string, SessionIndexEntry>();
  const idx = safeReadJson(path.join(projectDir, 'sessions-index.json'));
  if (!idx) return map;
  const entries = Array.isArray(idx.entries)
    ? (idx.entries as Record<string, unknown>[])
    : Array.isArray(idx)
      ? (idx as Record<string, unknown>[])
      : [];
  for (const e of entries) {
    const sid = String(e.sessionId || '').trim();
    if (!sid) continue;
    map.set(sid, {
      sessionId: sid,
      summary: typeof e.summary === 'string' ? e.summary : undefined,
      firstPrompt: typeof e.firstPrompt === 'string' ? e.firstPrompt : undefined,
      projectPath: typeof e.projectPath === 'string' ? e.projectPath : undefined,
      created: typeof e.created === 'string' ? e.created : undefined,
      modified: typeof e.modified === 'string' ? e.modified : undefined,
      isSidechain: Boolean(e.isSidechain),
    });
  }
  return map;
}

function summarizeBlockTool(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return name;
  const obj = input as Record<string, unknown>;
  if (typeof obj.description === 'string' && obj.description.trim()) {
    return `${name}: ${obj.description.trim().slice(0, 80)}`;
  }
  if (typeof obj.command === 'string') return `Ran command: ${obj.command.slice(0, 72)}`;
  if (typeof obj.file_path === 'string') return `${name} ${path.basename(obj.file_path)}`;
  if (typeof obj.path === 'string') return `${name} ${path.basename(obj.path)}`;
  return name;
}

function extractTextFromUserContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content as Record<string, unknown>[]) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

function cleanUserPrompt(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<side-sessions-event>[\s\S]*?<\/side-sessions-event>/gi, '')
    .replace(/<task-notification>[\s\S]*?<\/task-notification>/gi, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, '')
    .replace(/<command-name>(.*?)<\/command-name>/gi, '$1')
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, '')
    .replace(/<command-args>(.*?)<\/command-args>/gi, '$1')
    .trim();
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;

function resolveImagePath(rawPath: string, baseCwd?: string): string {
  let p = rawPath.trim().replace(/^file:\/\/\/?/i, '');
  // Convert git-bash /c/Users/... style paths to C:\Users\...
  const msys = /^\/([a-zA-Z])\/(.*)$/.exec(p);
  if (msys) p = `${msys[1].toUpperCase()}:\\${msys[2].replace(/\//g, '\\')}`;
  if (baseCwd && !path.isAbsolute(p)) {
    return path.resolve(baseCwd, p);
  }
  return p;
}

function extractImagesFromToolInput(
  toolName: string,
  input: unknown,
  baseCwd?: string
): ChatImageAttachment[] {
  const lower = toolName.toLowerCase();
  if (
    !lower.includes('senduserfile') &&
    !lower.includes('send_user_file') &&
    !lower.includes('send_file') &&
    !lower.includes('showimage') &&
    !lower.includes('show_image')
  ) {
    return [];
  }
  if (!input || typeof input !== 'object') return [];
  const obj = input as Record<string, unknown>;
  const caption =
    typeof obj.caption === 'string'
      ? obj.caption
      : typeof obj.message === 'string'
        ? obj.message
        : typeof obj.description === 'string'
          ? obj.description
          : undefined;

  const found: ChatImageAttachment[] = [];
  // Paths come from model-written tool input in the transcript: skip UNC / network paths, since
  // rendering them later would make Windows send NTLM credentials to that host.
  const isLocalPath = (p: string) => !/^[\\/]{2}/.test(p);
  const pushIfImage = (val: unknown, itemCaption?: string) => {
    if (typeof val === 'string' && IMAGE_EXT_RE.test(val.trim())) {
      const p = resolveImagePath(val, baseCwd);
      if (isLocalPath(p)) found.push({ path: p, caption: itemCaption || caption });
    } else if (val && typeof val === 'object') {
      const o = val as Record<string, unknown>;
      const fp = o.file_path || o.filePath || o.path || o.src;
      const cap = typeof o.caption === 'string' ? o.caption : typeof o.label === 'string' ? o.label : itemCaption;
      if (typeof fp === 'string' && IMAGE_EXT_RE.test(fp.trim())) {
        const p = resolveImagePath(fp, baseCwd);
        if (isLocalPath(p)) found.push({ path: p, caption: cap || caption });
      }
    }
  };

  for (const key of ['file_path', 'filePath', 'path', 'file', 'image_path', 'imagePath', 'src']) {
    if (obj[key]) pushIfImage(obj[key]);
  }
  for (const key of ['files', 'paths', 'file_paths', 'filePaths', 'attachments', 'images']) {
    if (Array.isArray(obj[key])) {
      for (const item of obj[key] as unknown[]) pushIfImage(item);
    }
  }
  return found;
}

function extractInlineImageBlocks(content: unknown): ChatImageAttachment[] {
  if (!Array.isArray(content)) return [];
  const out: ChatImageAttachment[] = [];
  for (const b of content as Record<string, unknown>[]) {
    if (b?.type === 'image' && b.source && typeof b.source === 'object') {
      const src = b.source as Record<string, unknown>;
      if (
        src.type === 'base64' &&
        typeof src.data === 'string' &&
        typeof src.media_type === 'string' &&
        // Only raster image types: no image/svg+xml, no `;`/`,` injection into the data: URL
        /^image\/(?:png|jpeg|jpg|gif|webp|bmp)$/i.test(src.media_type)
      ) {
        out.push({ dataUrl: `data:${src.media_type};base64,${src.data}` });
      }
    }
  }
  return out;
}

function guessProjectPathFromDirKey(dirKey: string): string {
  const trimmed = dirKey.replace(/^-+/, '');
  const driveMatch = /^([A-Za-z])--(.*)$/.exec(trimmed) || /^([A-Za-z])-(.*)$/.exec(trimmed);
  if (driveMatch) {
    const drive = driveMatch[1].toUpperCase();
    const rest = driveMatch[2].replace(/-/g, '\\');
    return `${drive}:\\${rest}`;
  }
  return dirKey;
}

interface ParsedTranscript {
  sessionId: string;
  parentSessionId?: string;
  cwd?: string;
  title?: string;
  model: string;
  messages: ChatMessage[];
  totalUsage: TokenUsage;
  lastContextTokens: number;
  totalCostUsd: number;
  createdAt: number;
  updatedAt: number;
  ledgerItems: {
    id: string;
    timestamp: number;
    model: string;
    usage: TokenUsage;
    costUsd: number;
  }[];
}

/** Let the event loop (IPC, window painting) run between heavy steps. */
const yieldToLoop = (): Promise<void> => new Promise((r) => setImmediate(r));
const MAX_IMPORT_LINE_BYTES = 32 * 1024 * 1024;
const RE_LINE_TIMESTAMP = /"timestamp"\s*:\s*(?:"([^"]+)"|(\d+))/;
const RE_LINE_SESSION_ID = /"sessionId"\s*:\s*"([^"]+)"/;

export async function parseClaudeJsonlTranscript(
  filePath: string,
  fallbackSessionId: string,
  pricing: Record<string, ModelPriceEntry>
): Promise<ParsedTranscript | null> {
  let mtimeMs = Date.now();
  try {
    mtimeMs = (await fsp.stat(filePath)).mtimeMs;
  } catch {
    return null;
  }

  let sessionId = fallbackSessionId;
  // (cast: these are assigned inside the per-line callback, which TS flow analysis cannot see)
  let parentSessionId = undefined as string | undefined;
  let cwd = undefined as string | undefined;
  let customTitle = undefined as string | undefined;
  let summaryTitle = undefined as string | undefined;
  let aiTitle = undefined as string | undefined;
  let firstUserPrompt = undefined as string | undefined;
  let model = 'claude-sonnet-4-6';
  let createdAt = mtimeMs;
  let updatedAt = mtimeMs;

  const messages: ChatMessage[] = [];
  const toolIndex = new Map<string, ToolActivity>();
  const totalUsage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let lastContextTokens = 0;
  let totalCostUsd = 0;
  const ledgerItems: ParsedTranscript['ledgerItems'] = [];

  const handleLine = (line: string, i: number): void => {
    if (!line || line[0] !== '{') return;

    // Fast pre-filter: skip JSON.parse on progress / file-history-snapshot / system lines that carry
    // neither conversation messages nor titles (typically 60-80% of multi-hundred-MB transcripts).
    const needsFullParse =
      line.includes('"message"') ||
      line.includes('"customTitle"') ||
      line.includes('"custom-title"') ||
      line.includes('"ai-title"') ||
      line.includes('"summary"') ||
      (!cwd && line.includes('"cwd"')) ||
      (!parentSessionId && line.includes('"parentSessionId"'));
    if (!needsFullParse) {
      const end = line.length;
      const probe = end <= 1200 ? line : `${line.slice(0, 600)}\n${line.slice(end - 600)}`;
      const sidM = RE_LINE_SESSION_ID.exec(probe);
      if (sidM && sidM[1]) sessionId = sidM[1];
      const tsM = RE_LINE_TIMESTAMP.exec(probe);
      if (tsM) {
        const ts = tsM[1] ? Date.parse(tsM[1]) || mtimeMs : Number(tsM[2]) || mtimeMs;
        if (ts < createdAt) createdAt = ts;
        if (ts > updatedAt) updatedAt = ts;
      }
      return;
    }

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof obj.sessionId === 'string' && obj.sessionId) sessionId = obj.sessionId;
    if (typeof obj.cwd === 'string' && obj.cwd && !cwd) cwd = obj.cwd;
    if (typeof obj.parentSessionId === 'string' && obj.parentSessionId && !parentSessionId) {
      parentSessionId = obj.parentSessionId;
    }

    const ts =
      typeof obj.timestamp === 'string'
        ? Date.parse(obj.timestamp) || mtimeMs
        : typeof obj.timestamp === 'number'
          ? obj.timestamp
          : mtimeMs;
    if (ts < createdAt) createdAt = ts;
    if (ts > updatedAt) updatedAt = ts;

    const lineType = String(obj.type || '');
    if (lineType === 'custom-title' && typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
      customTitle = obj.customTitle.trim();
      return;
    }
    if (typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
      customTitle = obj.customTitle.trim();
    }
    if (lineType === 'ai-title') {
      // Claude Code's generated session name (the latest one wins)
      if (typeof obj.aiTitle === 'string' && obj.aiTitle.trim()) aiTitle = obj.aiTitle.trim();
      return;
    }
    if (lineType === 'summary' && typeof obj.summary === 'string' && obj.summary.trim()) {
      summaryTitle = obj.summary.trim();
      return;
    }

    const msg = obj.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object') return;

    const role = String(msg.role || lineType);

    if (role === 'user') {
      if (Array.isArray(msg.content)) {
        for (const b of msg.content as Record<string, unknown>[]) {
          if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') {
            const t = toolIndex.get(b.tool_use_id);
            if (t) {
              t.status = b.is_error ? 'error' : 'done';
              t.completedAt = ts;
              const rawOut =
                typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
              t.outputPreview = detach(rawOut.slice(0, 1200));
            }
          }
        }
      }

      if (obj.isMeta) return;
      const text = cleanUserPrompt(extractTextFromUserContent(msg.content));
      const userImages = extractInlineImageBlocks(msg.content);
      if (!text && userImages.length === 0) return;
      if (!firstUserPrompt && text) firstUserPrompt = text;
      messages.push({
        id: String(obj.uuid || `u-${i}`),
        role: 'user',
        content: text,
        images: userImages.length > 0 ? userImages : undefined,
        timestamp: ts,
      });
      return;
    }

    if (role === 'assistant') {
      if (typeof msg.model === 'string' && msg.model) model = msg.model;
      let textOut = '';
      let thinkingOut = '';
      const tools: ToolActivity[] = [];
      const images: ChatImageAttachment[] = extractInlineImageBlocks(msg.content);
      const blocks: NonNullable<ChatMessage['blocks']> = [];

      if (typeof msg.content === 'string') {
        textOut = msg.content;
        if (msg.content.trim()) blocks.push({ type: 'text', text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const b of msg.content as Record<string, unknown>[]) {
          if (b?.type === 'text' && typeof b.text === 'string') {
            textOut += (textOut ? '\n' : '') + b.text;
            if (b.text.trim()) blocks.push({ type: 'text', text: b.text });
          } else if (b?.type === 'thinking' && typeof b.thinking === 'string') {
            thinkingOut += (thinkingOut ? '\n' : '') + b.thinking;
            if (b.thinking.trim()) blocks.push({ type: 'thinking', text: b.thinking });
          } else if (b?.type === 'tool_use') {
            const toolId = String(b.id || `tool-${i}-${tools.length}`);
            const toolName = String(b.name || 'Tool');
            const act: ToolActivity = {
              id: toolId,
              name: toolName,
              summary: summarizeBlockTool(toolName, b.input),
              inputPreview: detach(JSON.stringify(b.input ?? {}, null, 2).slice(0, 1000)),
              status: 'done',
              startedAt: ts,
              completedAt: ts,
            };
            tools.push(act);
            toolIndex.set(toolId, act);
            blocks.push({ type: 'tool', toolId });
            const toolImgs = extractImagesFromToolInput(toolName, b.input, cwd);
            if (toolImgs.length > 0) {
              images.push(...toolImgs);
              for (const im of toolImgs) blocks.push({ type: 'image', image: im });
            }
          } else if (b?.type === 'image' && b.source && typeof b.source === 'object') {
            const src = b.source as Record<string, unknown>;
            if (
              src.type === 'base64' &&
              typeof src.data === 'string' &&
              typeof src.media_type === 'string' &&
              /^image\/(?:png|jpeg|jpg|gif|webp|bmp)$/i.test(src.media_type)
            ) {
              blocks.push({
                type: 'image',
                image: { dataUrl: `data:${src.media_type};base64,${src.data}` },
              });
            }
          }
        }
      }

      const usageObj = (msg.usage || obj.usage) as Record<string, number> | undefined;
      let msgUsage: TokenUsage | undefined;
      let msgCost: number | undefined;
      if (usageObj && typeof usageObj === 'object') {
        const u: TokenUsage = {
          inputTokens: Number(usageObj.input_tokens || 0),
          outputTokens: Number(usageObj.output_tokens || 0),
          cacheReadTokens: Number(usageObj.cache_read_input_tokens || 0),
          cacheWriteTokens: Number(usageObj.cache_creation_input_tokens || 0),
        };
        const sumTok = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
        if (sumTok > 0) {
          msgUsage = u;
          msgCost =
            typeof obj.costUSD === 'number'
              ? obj.costUSD
              : estimateCostUsd(u, model, 'claude', pricing);
          totalUsage.inputTokens += u.inputTokens;
          totalUsage.outputTokens += u.outputTokens;
          totalUsage.cacheReadTokens += u.cacheReadTokens;
          totalUsage.cacheWriteTokens += u.cacheWriteTokens;
          lastContextTokens = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens;
          totalCostUsd = Number((totalCostUsd + msgCost).toFixed(6));
          ledgerItems.push({
            id: `claude-import:${String(obj.uuid || `${path.basename(filePath)}:${i}`)}`,
            timestamp: ts,
            model,
            usage: u,
            costUsd: msgCost,
          });
        }
      }

      if (!textOut.trim() && !thinkingOut.trim() && tools.length === 0 && images.length === 0) return;

      const prev = messages[messages.length - 1];
      if (prev && prev.role === 'assistant' && !textOut.trim() && (tools.length > 0 || images.length > 0)) {
        prev.tools = [...(prev.tools || []), ...tools];
        if (images.length > 0) prev.images = [...(prev.images || []), ...images];
        if (blocks.length > 0) prev.blocks = [...(prev.blocks || []), ...blocks];
        if (thinkingOut) prev.thinking = [prev.thinking, thinkingOut].filter(Boolean).join('\n');
        if (msgCost) prev.costUsd = Number(((prev.costUsd || 0) + msgCost).toFixed(6));
      } else {
        messages.push({
          id: String(obj.uuid || `a-${i}`),
          role: 'assistant',
          content: textOut.trim(),
          thinking: thinkingOut.trim() || undefined,
          tools: tools.length > 0 ? tools : undefined,
          images: images.length > 0 ? images : undefined,
          blocks: blocks.length > 0 ? blocks : undefined,
          usage: msgUsage,
          costUsd: msgCost,
          timestamp: ts,
          provider: 'claude',
          model,
        });
      }
    }
  };

  try {
    await forEachFileLine(filePath, handleLine, READ_CHUNK_BYTES, MAX_IMPORT_LINE_BYTES);
  } catch {
    return null;
  }

  if (messages.length === 0) return null;

  const title =
    customTitle ||
    aiTitle ||
    summaryTitle ||
    (firstUserPrompt ? firstUserPrompt.split(/\r?\n/)[0].slice(0, 64) : undefined);

  return {
    sessionId,
    parentSessionId,
    cwd,
    title,
    model,
    messages,
    totalUsage,
    lastContextTokens,
    totalCostUsd,
    createdAt,
    updatedAt,
    ledgerItems,
  };
}

function quickPeekCwdFromJsonl(filePath: string): string | undefined {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16 * 1024);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const chunk = buf.slice(0, bytes).toString('utf8');
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.includes('"cwd"')) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (typeof obj.cwd === 'string' && obj.cwd.trim()) return obj.cwd.trim();
      } catch {
        // ignore partial last line
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

function findSubagentJsonls(
  projectDir: string,
  sessionId: string
): { filePath: string; meta?: Record<string, unknown> }[] {
  const subDir = path.join(projectDir, sessionId, 'subagents');
  if (!fs.existsSync(subDir)) return [];
  const results: { filePath: string; meta?: Record<string, unknown> }[] = [];
  try {
    for (const entry of fs.readdirSync(subDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const full = path.join(subDir, entry.name);
      const base = entry.name.replace(/\.jsonl$/, '');
      const meta =
        safeReadJson(path.join(subDir, `${base}.meta.json`)) ||
        safeReadJson(path.join(subDir, `${base}.json`)) ||
        undefined;
      results.push({ filePath: full, meta });
    }
  } catch {
    // ignore
  }
  return results;
}

function mergeProjectPreviews(
  target: Map<string, ClaudeImportProjectPreview>,
  incoming: ClaudeImportProjectPreview[]
): void {
  for (const item of incoming) {
    const key = item.cwd.toLowerCase();
    const existing = target.get(key);
    if (!existing) {
      target.set(key, {
        ...item,
        dirKeys: [...item.dirKeys],
        bySource: item.bySource ? { ...item.bySource } : undefined,
      });
      continue;
    }
    for (const dk of item.dirKeys) {
      if (!existing.dirKeys.includes(dk)) existing.dirKeys.push(dk);
    }
    existing.sessionCount += item.sessionCount;
    existing.subsessionCount += item.subsessionCount;
    existing.worktreeCount += item.worktreeCount;
    if (item.lastModified > existing.lastModified) existing.lastModified = item.lastModified;
    if (item.bySource) {
      const bs = (existing.bySource ||= {});
      for (const [prov, counts] of Object.entries(item.bySource)) {
        const p = prov as ImportSourceProvider;
        const cur = (bs[p] ||= { sessions: 0, subsessions: 0 });
        cur.sessions += counts.sessions;
        cur.subsessions += counts.subsessions;
      }
    }
  }
}

/**
 * Groups local Claude Code, GPT (Codex), Gemini (Antigravity), and Gemini CLI chats by their
 * canonical root project path so everything rolls up under one checkbox per project.
 */
export async function previewClaudeChats(
  knownProjectPaths?: string[]
): Promise<ClaudeImportPreview> {
  const root = getClaudeProjectsRoot();
  const grouped = new Map<string, ClaudeImportProjectPreview>();
  let claudeTotal = 0;

  if (fs.existsSync(root)) {
    const desktopMeta = scanDesktopSessionMetadata();
    try {
      for (const dir of await fsp.readdir(root, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        const projDir = path.join(root, dir.name);
        await yieldToLoop();
        const indexMap = readSessionsIndex(projDir);
        let sessionCount = 0;
        let subsessionCount = 0;
        let lastModified = 0;
        let rawCwd: string | undefined;

        for (const entry of await fsp.readdir(projDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
          const full = path.join(projDir, entry.name);
          const sid = entry.name.replace(/\.jsonl$/, '');
          try {
            const stat = await fsp.stat(full);
            if (stat.size < 20) continue;
            if (stat.mtimeMs > lastModified) lastModified = stat.mtimeMs;
          } catch {
            continue;
          }

          const dMeta = desktopMeta.get(sid);
          const iMeta = indexMap.get(sid);
          if (!rawCwd) {
            rawCwd = dMeta?.cwd || iMeta?.projectPath || quickPeekCwdFromJsonl(full);
          }

          if (dMeta?.parentSessionId || iMeta?.isSidechain) {
            subsessionCount++;
          } else {
            sessionCount++;
          }

          const subs = findSubagentJsonls(projDir, sid);
          subsessionCount += subs.length;
        }

        if (sessionCount + subsessionCount === 0) continue;

        const resolvedRaw = rawCwd || guessProjectPathFromDirKey(dir.name);
        const { rootCwd, worktreeName } = normalizeWorktreeCwd(resolvedRaw);
        const groupKey = rootCwd.toLowerCase();
        const addSessions = worktreeName ? 0 : sessionCount;
        const addSubs = worktreeName ? sessionCount + subsessionCount : subsessionCount;
        claudeTotal += sessionCount + subsessionCount;

        const existing = grouped.get(groupKey);
        if (existing) {
          existing.dirKeys.push(dir.name);
          if (worktreeName) existing.worktreeCount += 1;
          existing.sessionCount += addSessions;
          existing.subsessionCount += addSubs;
          if (lastModified > existing.lastModified) existing.lastModified = lastModified;
          const bs = (existing.bySource ||= {});
          const entry = (bs.claude ||= { sessions: 0, subsessions: 0 });
          entry.sessions += addSessions;
          entry.subsessions += addSubs;
        } else {
          grouped.set(groupKey, {
            dirKeys: [dir.name],
            name: path.basename(rootCwd) || dir.name,
            cwd: rootCwd,
            sessionCount: addSessions,
            subsessionCount: addSubs,
            worktreeCount: worktreeName ? 1 : 0,
            isScratch: isScratchWorkspacePath(rootCwd),
            lastModified,
            bySource: {
              claude: { sessions: addSessions, subsessions: addSubs },
            },
          });
        }
      }
    } catch {
      // ignore
    }
  }

  const [codexPreview, agyPreview, geminiPreview] = await Promise.all([
    previewCodexChats({ knownProjectPaths }),
    previewAntigravityChats({ knownProjectPaths }),
    previewGeminiCliChats({ knownProjectPaths }),
  ]);
  mergeProjectPreviews(grouped, codexPreview.projects);
  mergeProjectPreviews(grouped, agyPreview.projects);
  mergeProjectPreviews(grouped, geminiPreview.projects);

  const projects = Array.from(grouped.values()).sort((a, b) => b.lastModified - a.lastModified);
  return {
    projects,
    scannedDir: root,
    scannedDirs: {
      claude: root,
      codex: codexPreview.scannedDir,
      antigravity: agyPreview.scannedDir,
      gemini: geminiPreview.scannedDir,
    },
    sourceTotals: {
      claude: claudeTotal,
      codex: codexPreview.total,
      antigravity: agyPreview.total,
      gemini: geminiPreview.total,
    },
  };
}

export async function importClaudeChats(
  store: LocalStore,
  selectedProjectDirKeys?: string[],
  selectedSources?: ImportSourceProvider[]
): Promise<ImportClaudeChatsResult> {
  const sourceSet = new Set(normalizeImportSources(selectedSources));
  const root = getClaudeProjectsRoot();

  const filterSet =
    selectedProjectDirKeys && selectedProjectDirKeys.length > 0
      ? new Set(selectedProjectDirKeys)
      : null;

  const desktopMeta = sourceSet.has('claude') && fs.existsSync(root) ? scanDesktopSessionMetadata() : new Map<string, DesktopSessionMeta>();
  const pricing = store.getSettings().pricing;

  let importedProjects = 0;
  let importedSessions = 0;
  let importedSubsessions = 0;
  let importedLedgerEntries = 0;
  const byProvider: Partial<Record<ImportSourceProvider, number>> = {};

  const claudeUuidToLocalId = new Map<string, string>();
  const pendingParentLinks: { childLocalId: string; parentClaudeUuid: string }[] = [];

  // Track main (non-worktree) sessions per project so we can match worktree subchats to their spawning parent!
  const mainSessionSearchCorpus = new Map<
    string,
    { localId: string; createdAt: number; updatedAt: number; filePath: string }[]
  >();
  const pendingWorktreeSessions: {
    projectId: string;
    localId: string;
    worktreeName: string;
    claudeSessionId: string;
    createdAt: number;
  }[] = [];

  const claudeDirs = sourceSet.has('claude') && fs.existsSync(root)
    ? await fsp.readdir(root, { withFileTypes: true })
    : [];

  for (const dir of claudeDirs) {
    if (!dir.isDirectory()) continue;
    if (filterSet && !filterSet.has(dir.name)) continue;

    const projDir = path.join(root, dir.name);
    const indexMap = readSessionsIndex(projDir);
    const jsonlFiles: string[] = [];

    try {
      for (const entry of fs.readdirSync(projDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          jsonlFiles.push(path.join(projDir, entry.name));
        }
      }
    } catch {
      continue;
    }

    if (jsonlFiles.length === 0) continue;

    let rawCwd: string | undefined;
    for (const f of jsonlFiles) {
      const sid = path.basename(f, '.jsonl');
      rawCwd =
        desktopMeta.get(sid)?.cwd ||
        indexMap.get(sid)?.projectPath ||
        quickPeekCwdFromJsonl(f);
      if (rawCwd) break;
    }

    const { rootCwd, worktreeName } = normalizeWorktreeCwd(
      rawCwd || guessProjectPathFromDirKey(dir.name)
    );
    const resolvedRoot = path.resolve(rootCwd);
    const existingProject = store
      .getSnapshot()
      .projects.find((p) => p.path.toLowerCase() === resolvedRoot.toLowerCase());
    const project = store.addProject(resolvedRoot);
    if (!existingProject) importedProjects++;

    for (const filePath of jsonlFiles) {
      const fileSid = path.basename(filePath, '.jsonl');
      await yieldToLoop();
      const parsed = await parseClaudeJsonlTranscript(filePath, fileSid, pricing);
      if (!parsed) continue;

      const dMeta = desktopMeta.get(parsed.sessionId) || desktopMeta.get(fileSid);
      const iMeta = indexMap.get(parsed.sessionId) || indexMap.get(fileSid);
      const price = resolveModelPrice(parsed.model, 'claude', pricing);
      const parentUuid = dMeta?.parentSessionId || parsed.parentSessionId;

      const title =
        dMeta?.title ||
        parsed.title ||
        iMeta?.summary ||
        iMeta?.firstPrompt?.slice(0, 64) ||
        (worktreeName ? worktreeName : `Claude Session (${parsed.sessionId.slice(0, 8)})`);

      const sessionObj: Session = {
        id: crypto.randomUUID(),
        projectId: project.id,
        parentId: undefined,
        subagentRole: worktreeName ? `worktree · ${worktreeName}` : undefined,
        title,
        provider: 'claude',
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
        createdAt: dMeta?.createdAt || parsed.createdAt,
        updatedAt: dMeta?.updatedAt || parsed.updatedAt,
        collapsed: false,
        importedFromClaude: true,
      };

      const { session: saved, skipped } = store.upsertImportedSession(sessionObj);
      // Deleted in Chud Code: never bring it (or its subagents) back.
      if (skipped === 'deleted') continue;
      // A re-import keeps the hierarchy it already has (Passes 2 & 3 only fill in a missing parent).
      claudeUuidToLocalId.set(parsed.sessionId, saved.id);
      claudeUuidToLocalId.set(fileSid, saved.id);

      const isChild = Boolean(parentUuid && parentUuid !== parsed.sessionId);
      if (skipped === 'kept') {
        // Chud Code's own (or busy) session: the import never re-links or re-collapses it, but a
        // top-level one can still be found as the parent of an imported worktree session.
        if (!isChild && !worktreeName) {
          const list = mainSessionSearchCorpus.get(project.id) || [];
          list.push({ localId: saved.id, createdAt: saved.createdAt, updatedAt: saved.updatedAt, filePath });
          mainSessionSearchCorpus.set(project.id, list);
        }
      } else if (isChild) {
        pendingParentLinks.push({ childLocalId: saved.id, parentClaudeUuid: parentUuid! });
        importedSubsessions++;
      } else if (worktreeName) {
        pendingWorktreeSessions.push({
          projectId: project.id,
          localId: saved.id,
          worktreeName,
          claudeSessionId: parsed.sessionId,
          createdAt: saved.createdAt,
        });
        importedSubsessions++;
      } else {
        importedSessions++;
        const list = mainSessionSearchCorpus.get(project.id) || [];
        list.push({
          localId: saved.id,
          createdAt: saved.createdAt,
          updatedAt: saved.updatedAt,
          filePath,
        });
        mainSessionSearchCorpus.set(project.id, list);
      }

      // Historical Claude usage is now scanned & deduplicated off-thread in usageWorker.ts
      // (keeps state.json lean and prevents multi-block double-counting)
      importedLedgerEntries += parsed.ledgerItems.length;

      // Import nested <session-id>/subagents/agent-*.jsonl sidechains
      const subagents = findSubagentJsonls(projDir, fileSid);
      if (subagents.length > 0 && worktreeName && !skipped) {
        // Keep deep internal research sidechains collapsed by default under worktree sub-sessions
        saved.collapsed = true;
      }
      for (const sub of subagents) {
        const agentFileId = path.basename(sub.filePath, '.jsonl');
        const subKey = `${parsed.sessionId}::${agentFileId}`;
        const subParsed = await parseClaudeJsonlTranscript(sub.filePath, subKey, pricing);
        if (!subParsed) continue;

        const metaObj = sub.meta || {};
        const subRole = String(
          metaObj.agentType || metaObj.subagentType || metaObj.role || 'Subagent'
        );
        const subTitle =
          (typeof metaObj.description === 'string' && metaObj.description.trim()) ||
          (typeof metaObj.name === 'string' && metaObj.name.trim()) ||
          subParsed.title ||
          `${subRole} (${agentFileId})`;
        const subPrice = resolveModelPrice(subParsed.model, 'claude', pricing);

        const subSessionObj: Session = {
          id: crypto.randomUUID(),
          projectId: project.id,
          parentId: saved.id,
          subagentRole: subRole,
          title: subTitle.slice(0, 68),
          provider: 'claude',
          model: subParsed.model,
          effort: 'high',
          permissionMode: 'auto',
          cliSessionId: subKey,
          status: 'idle',
          messages: subParsed.messages,
          totalUsage: subParsed.totalUsage,
          lastContextTokens: subParsed.lastContextTokens,
          totalCostUsd: subParsed.totalCostUsd,
          contextWindowTokens: subPrice.contextWindow,
          createdAt: subParsed.createdAt,
          updatedAt: subParsed.updatedAt,
          collapsed: false,
          importedFromClaude: true,
        };

        const { skipped: subSkipped } = store.upsertImportedSession(subSessionObj);
        if (!subSkipped) importedSubsessions++;

        importedLedgerEntries += subParsed.ledgerItems.length;
      }
    }
  }

  // Pass 2: explicit parentSessionId links from Desktop metadata / JSONL
  for (const link of pendingParentLinks) {
    const parentLocalId = claudeUuidToLocalId.get(link.parentClaudeUuid);
    if (!parentLocalId || parentLocalId === link.childLocalId) continue;
    const child = store.getSession(link.childLocalId);
    // Only imported sessions get linked, and only when they have no parent yet (never re-parent).
    if (child && child.importedFromClaude && !child.parentId) {
      child.parentId = parentLocalId;
      if (!child.subagentRole) child.subagentRole = 'Sub-session';
    }
  }

  // Pass 3: match Claude worktree subchats to the parent session that ACTUALLY spawned them!
  // Crucial rules:
  //   1. A parent MUST exist before the child worktree was created (parent.createdAt <= child.createdAt + 2min).
  //   2. Prefer a parent that was actively running during child.createdAt (parent.createdAt <= child.createdAt <= parent.updatedAt).
  //   3. Among valid matches, pick the earliest/closest-active creator—never a later session that merely ran `git worktree list`.
  // First work out which needles each candidate transcript must be searched for, then scan every
  // candidate file once (chunked) instead of holding all transcripts in memory.
  const candidateFiles = new Map<string, string>();
  for (const list of mainSessionSearchCorpus.values()) for (const c of list) candidateFiles.set(c.localId, c.filePath);
  const needlesByCandidate = new Map<string, Set<string>>();
  const wtStemOf = (name: string): string => name.replace(/-[a-f0-9]{5,8}$/i, '');
  for (const wt of pendingWorktreeSessions) {
    const child = store.getSession(wt.localId);
    if (!child || child.parentId) continue;
    const stem = wtStemOf(wt.worktreeName);
    for (const c of mainSessionSearchCorpus.get(wt.projectId) || []) {
      if (c.localId === wt.localId || c.createdAt > wt.createdAt + 120_000) continue;
      let set = needlesByCandidate.get(c.localId);
      if (!set) needlesByCandidate.set(c.localId, (set = new Set()));
      set.add(wt.claudeSessionId);
      set.add(wt.worktreeName);
      if (stem.length >= 4) set.add(stem);
    }
  }
  const foundByCandidate = new Map<string, Set<string>>();
  for (const [localId, needles] of needlesByCandidate) {
    await yieldToLoop();
    const file = candidateFiles.get(localId);
    foundByCandidate.set(localId, file ? await scanFileForNeedles(file, Array.from(needles)) : new Set());
  }

  for (const wt of pendingWorktreeSessions) {
    const child = store.getSession(wt.localId);
    if (!child || child.parentId) continue;

    const allCandidates = (mainSessionSearchCorpus.get(wt.projectId) || []).filter(
      (c) => c.localId !== wt.localId
    );
    const wtStem = wtStemOf(wt.worktreeName);
    const childTitleLower = child.title.toLowerCase();

    // Only consider sessions created BEFORE (or within 2 min of) this worktree session
    const chronological = allCandidates
      .filter((c) => c.createdAt <= wt.createdAt + 120_000)
      .sort((a, b) => b.createdAt - a.createdAt); // closest predecessor first

    const scoreCandidate = (c: (typeof allCandidates)[number]): number => {
      let score = 0;
      const activeDuringSpawn =
        c.createdAt <= wt.createdAt + 120_000 && c.updatedAt >= wt.createdAt - 300_000;

      const found = foundByCandidate.get(c.localId);
      if (found?.has(wt.claudeSessionId)) score += 100;
      if (found?.has(wt.worktreeName)) score += 60;
      else if (wtStem.length >= 4 && found?.has(wtStem)) score += 30;

      if (score > 0 && activeDuringSpawn) score += 80;

      // Smart tie-breaker: match module feedback/number prefixes (e.g. M3Fa -> Module 3 feedback, M2Fh -> Module 2 feedback, M3d -> Module 3:)
      const parentSess = store.getSession(c.localId);
      const pTitle = (parentSess?.title || '').toLowerCase();
      const modFeedbackMatch = /^m(\d+)f[a-z0-9]*/i.exec(childTitleLower);
      const modPlainMatch = /^m(\d+)[a-z0-9]*/i.exec(childTitleLower);
      if (modFeedbackMatch) {
        const n = modFeedbackMatch[1];
        if (pTitle.includes(`module ${n} feedback`)) score += 70;
      } else if (modPlainMatch) {
        const n = modPlainMatch[1];
        if (pTitle.includes(`module ${n}:`) || pTitle.startsWith(`module ${n} `)) {
          if (!pTitle.includes('feedback')) score += 50;
        }
      }

      // If still active during spawn and nothing else matched, give a mild proximity score
      if (score === 0 && activeDuringSpawn) score += 10;

      return score;
    };

    let bestId: string | undefined;
    let bestScore = 0;
    for (const c of chronological) {
      const s = scoreCandidate(c);
      if (s > bestScore) {
        bestScore = s;
        bestId = c.localId;
      }
    }

    if (bestId && bestScore >= 25) {
      child.parentId = bestId;
    }
  }

  const claudeImportedTotal = importedSessions + importedSubsessions;
  if (claudeImportedTotal > 0) byProvider.claude = claudeImportedTotal;

  const knownProjectPaths = store.getSnapshot().projects.map((p) => p.path);
  const mergeExtra = (res: {
    importedProjects: number;
    importedSessions: number;
    importedSubsessions: number;
    importedLedgerEntries: number;
    byProvider: Partial<Record<ImportSourceProvider, number>>;
  }) => {
    importedProjects += res.importedProjects;
    importedSessions += res.importedSessions;
    importedSubsessions += res.importedSubsessions;
    importedLedgerEntries += res.importedLedgerEntries;
    for (const [k, v] of Object.entries(res.byProvider)) {
      const p = k as ImportSourceProvider;
      byProvider[p] = (byProvider[p] || 0) + (v || 0);
    }
  };

  if (sourceSet.has('codex')) {
    mergeExtra(await importCodexChats(store, selectedProjectDirKeys, { knownProjectPaths }));
  }
  if (sourceSet.has('antigravity')) {
    mergeExtra(await importAntigravityChats(store, selectedProjectDirKeys, { knownProjectPaths }));
  }
  if (sourceSet.has('gemini')) {
    mergeExtra(await importGeminiCliChats(store, selectedProjectDirKeys, { knownProjectPaths }));
  }

  store.saveNow();
  return {
    importedProjects,
    importedSessions,
    importedSubsessions,
    importedLedgerEntries,
    byProvider,
  };
}

/**
 * Scans local ~/.claude/projects JSONL transcripts to import real historical
 * Claude token usage & estimated USD costs into the local budget ledger.
 */
export async function importClaudeLocalHistory(store: LocalStore): Promise<{
  importedEntries: number;
  importedSessions: number;
}> {
  const projectsRoot = getClaudeProjectsRoot();
  if (!fs.existsSync(projectsRoot)) {
    return { importedEntries: 0, importedSessions: 0 };
  }

  let importedEntries = 0;
  const importedSessionFiles = new Set<string>();
  const pricing = store.getSettings().pricing;

  const walkJsonl = (dir: string, depth = 0): string[] => {
    if (depth > 3) return [];
    const out: string[] = [];
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          out.push(...walkJsonl(full, depth + 1));
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          out.push(full);
        }
      }
    } catch {
      // ignore
    }
    return out;
  };

  const files = walkJsonl(projectsRoot);
  const cutoff = Date.now() - 45 * 24 * 60 * 60 * 1000;

  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs < cutoff) continue;
      await forEachFileLine(file, (line, i) => {
        if (!line || !line.includes('"usage"')) return;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }

        const msg = obj.message as Record<string, unknown> | undefined;
        const usageObj = (msg?.usage || obj.usage) as Record<string, number> | undefined;
        if (!usageObj || typeof usageObj !== 'object') return;

        const usage: TokenUsage = {
          inputTokens: Number(usageObj.input_tokens || 0),
          outputTokens: Number(usageObj.output_tokens || 0),
          cacheReadTokens: Number(usageObj.cache_read_input_tokens || 0),
          cacheWriteTokens: Number(usageObj.cache_creation_input_tokens || 0),
        };
        const total =
          usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
        if (total <= 0) return;

        const model = String(msg?.model || obj.model || 'claude-sonnet-4-6');
        const tsRaw = obj.timestamp;
        const timestamp =
          typeof tsRaw === 'string'
            ? Date.parse(tsRaw) || stat.mtimeMs
            : typeof tsRaw === 'number'
              ? tsRaw
              : stat.mtimeMs;

        const entryId = `claude-import:${String(obj.uuid || `${path.basename(file)}:${i}`)}`;
        const costUsd =
          typeof obj.costUSD === 'number'
            ? obj.costUSD
            : estimateCostUsd(usage, model, 'claude', pricing);

        const added = store.addLedgerEntry({
          id: entryId,
          timestamp,
          provider: 'claude',
          model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          costUsd,
          source: 'claude-import',
        });

        if (added) {
          importedEntries++;
          importedSessionFiles.add(file);
        }
      });
    } catch {
      // skip
    }
  }

  store.saveNow();
  return {
    importedEntries,
    importedSessions: importedSessionFiles.size,
  };
}
