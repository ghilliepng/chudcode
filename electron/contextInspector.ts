import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ContextCategoryRow,
  ContextDetailItem,
  Session,
  SessionContextBreakdown,
  StreamEventPayload,
} from '../shared/types';
import { applyClaudeAppLabel, claudeAppLabelEnabled } from '../shared/claudeAppLabel';
import { claudeAccountEnv, claudeAccountProblem, findClaudeAccount } from '../shared/claudeAccounts';
import { discoverLocalConnectors } from './claudeImporter';
import { resolveCliLaunch, type CliLaunch } from './cliRunner';
import { mapLimit } from './gitService';
import type { LocalStore } from './store';
import { lowerChildPriority } from './lowPriority';
import { contextTurnMarkerOf } from '../shared/contextTurn';

interface CachedContext {
  key: string;
  at: number;
  data: SessionContextBreakdown;
}

interface PersistedContextCache {
  version: number;
  entries: CachedContext[];
}

const CONTEXT_CACHE_VERSION = 1;
const MAX_PERSISTED_CONTEXT_ENTRIES = 32;
const MAX_MEMORY_CONTEXT_ENTRIES = 200;

const ACTIVE_ORDER: ContextCategoryRow['id'][] = [
  'messages',
  'system_tools',
  'mcp_tools',
  'system_prompt',
  'memory_files',
  'skills',
  'mcp_instructions',
  'custom_agents',
  'other',
];

function parseTokenCount(raw: string): number {
  const clean = raw.replace(/[~,\s]/g, '').toLowerCase();
  const match = /^(\d+(?:\.\d+)?)([kmb])?$/i.exec(clean);
  if (!match) return 0;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return 0;
  const unit = (match[2] || '').toLowerCase();
  if (unit === 'b') return Math.round(num * 1_000_000_000);
  if (unit === 'm') return Math.round(num * 1_000_000);
  if (unit === 'k') return Math.round(num * 1_000);
  return Math.round(num);
}

function classifyCategory(rawLabel: string): {
  id: ContextCategoryRow['id'];
  label: string;
  group: ContextCategoryRow['group'];
  expandableGroup?: ContextCategoryRow['expandableGroup'];
} {
  const lower = rawLabel.trim().toLowerCase();
  if (lower.includes('deferred')) {
    if (lower.includes('mcp')) {
      return { id: 'mcp_tools_deferred', label: 'MCP tools (deferred)', group: 'deferred' };
    }
    return { id: 'system_tools_deferred', label: 'System tools (deferred)', group: 'deferred' };
  }
  if (lower.includes('autocompact') || lower.includes('auto-compact')) {
    return { id: 'autocompact_buffer', label: 'Autocompact buffer', group: 'reserve' };
  }
  if (lower.includes('free space')) {
    return { id: 'free_space', label: 'Free space', group: 'reserve' };
  }
  if (lower === 'messages' || lower.includes('conversation')) {
    return { id: 'messages', label: 'Messages', group: 'active' };
  }
  if (lower.includes('system tool')) {
    return { id: 'system_tools', label: 'System tools', group: 'active' };
  }
  if (lower.includes('mcp') && lower.includes('instruction')) {
    return { id: 'mcp_instructions', label: 'MCP server instructions', group: 'active' };
  }
  if (lower.includes('mcp')) {
    return { id: 'mcp_tools', label: 'MCP tools', group: 'active', expandableGroup: 'mcp_tools' };
  }
  if (lower.includes('system prompt')) {
    return { id: 'system_prompt', label: 'System prompt', group: 'active' };
  }
  if (lower.includes('memory')) {
    return {
      id: 'memory_files',
      label: 'Memory files',
      group: 'active',
      expandableGroup: 'memory_files',
    };
  }
  if (lower.includes('skill')) {
    return { id: 'skills', label: 'Skills', group: 'active', expandableGroup: 'skills' };
  }
  if (lower.includes('agent')) {
    return {
      id: 'custom_agents',
      label: 'Custom agents',
      group: 'active',
      expandableGroup: 'custom_agents',
    };
  }
  return { id: 'other', label: rawLabel.trim(), group: 'active' };
}

function estimateFileTokens(filePath: string): number {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return 0;
    return Math.max(1, Math.ceil(stat.size / 4));
  } catch {
    return 0;
  }
}

async function estimateFileTokensAsync(filePath: string): Promise<number> {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return 0;
    return Math.max(1, Math.ceil(stat.size / 4));
  } catch {
    return 0;
  }
}

const CONTEXT_SCAN_CONCURRENCY = 16;

async function readDirSafeAsync(dir: string): Promise<fs.Dirent[]> {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Parallelized async scan of local memory files, custom agents, skills, and installed Claude
 * plugin skills so opening or inspecting a Claude session never blocks the main event loop on
 * sequential `fs.statSync` / `fs.readdirSync` walks.
 */
export async function scanLocalDetailsAsync(
  projectPath?: string,
  homeDir?: string
): Promise<{
  mcpTools: ContextDetailItem[];
  memoryFiles: ContextDetailItem[];
  skills: ContextDetailItem[];
  customAgents: ContextDetailItem[];
}> {
  const home = homeDir ?? os.homedir();
  const connectors = discoverLocalConnectors(projectPath);
  const mcpTools: ContextDetailItem[] = connectors.map((c) => ({
    name: c.name,
    detail: `${c.source} · ${c.transport}`,
    tokens: 0,
  }));

  const memCandidates: { filePath: string; detail: string }[] = [
    { filePath: path.join(home, '.claude', 'CLAUDE.md'), detail: 'User' },
  ];
  const autoMemDir = projectPath
    ? path.join(home, '.claude', 'projects', projectPath.replace(/[:\\/]/g, '-'), 'memory')
    : null;
  if (projectPath) {
    memCandidates.push(
      { filePath: path.join(projectPath, 'CLAUDE.md'), detail: 'Project' },
      { filePath: path.join(projectPath, 'CLAUDE.local.md'), detail: 'Local' },
      { filePath: path.join(projectPath, '.claude', 'CLAUDE.md'), detail: 'Project' },
      { filePath: path.join(projectPath, 'GEMINI.md'), detail: 'Project' }
    );
  }

  const userAgentsDir = path.join(home, '.claude', 'agents');
  const projectAgentsDir = projectPath ? path.join(projectPath, '.claude', 'agents') : null;
  const userSkillsDir = path.join(home, '.claude', 'skills');
  const projectSkillsDir = projectPath ? path.join(projectPath, '.claude', 'skills') : null;
  const pluginsJsonPath = path.join(home, '.claude', 'plugins', 'installed_plugins.json');

  const [autoMemEntries, userAgentEntries, projectAgentEntries, userSkillEntries, projectSkillEntries, pluginsRaw] =
    await Promise.all([
      autoMemDir ? readDirSafeAsync(autoMemDir) : Promise.resolve([]),
      readDirSafeAsync(userAgentsDir),
      projectAgentsDir ? readDirSafeAsync(projectAgentsDir) : Promise.resolve([]),
      readDirSafeAsync(userSkillsDir),
      projectSkillsDir ? readDirSafeAsync(projectSkillsDir) : Promise.resolve([]),
      fsp.readFile(pluginsJsonPath, 'utf8').catch(() => null),
    ]);

  if (autoMemDir) {
    for (const entry of autoMemEntries) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        memCandidates.push({ filePath: path.join(autoMemDir, entry.name), detail: 'Auto-memory' });
      }
    }
  }

  const agentCandidates: { name: string; detail: string; filePath: string }[] = [];
  for (const entry of userAgentEntries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      agentCandidates.push({
        name: entry.name.replace(/\.md$/i, ''),
        detail: 'User',
        filePath: path.join(userAgentsDir, entry.name),
      });
    }
  }
  if (projectAgentsDir) {
    for (const entry of projectAgentEntries) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        agentCandidates.push({
          name: entry.name.replace(/\.md$/i, ''),
          detail: 'Project',
          filePath: path.join(projectAgentsDir, entry.name),
        });
      }
    }
  }

  const skillCandidates: { name: string; detail: string; filePath: string }[] = [];
  for (const entry of userSkillEntries) {
    if (entry.isDirectory() && entry.name !== '.trash' && entry.name !== 'synced') {
      skillCandidates.push({
        name: entry.name,
        detail: 'User',
        filePath: path.join(userSkillsDir, entry.name, 'SKILL.md'),
      });
    }
  }
  if (projectSkillsDir) {
    for (const entry of projectSkillEntries) {
      if (entry.isDirectory() && entry.name !== '.trash' && entry.name !== 'synced') {
        skillCandidates.push({
          name: entry.name,
          detail: 'Project',
          filePath: path.join(projectSkillsDir, entry.name, 'SKILL.md'),
        });
      }
    }
  }

  // Also include installed Claude plugin skills in parallel.
  if (pluginsRaw) {
    try {
      const parsed = JSON.parse(pluginsRaw) as { plugins?: Record<string, Array<{ installPath?: string }>> };
      const pluginEntries = Object.entries(parsed?.plugins ?? {});
      const pluginSkillLists = await mapLimit(pluginEntries, CONTEXT_SCAN_CONCURRENCY, async ([key, records]) => {
        const installPath = Array.isArray(records) ? records[0]?.installPath : undefined;
        if (!installPath || typeof installPath !== 'string' || /^[\\/]{2}/.test(installPath.trim())) {
          return [] as { name: string; detail: string; filePath: string }[];
        }
        const prefix = key.split('@')[0] || key;
        const dir = path.join(installPath, 'skills');
        const entries = await readDirSafeAsync(dir);
        return entries
          .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
          .map((e) => ({
            name: `${prefix}:${e.name}`,
            detail: 'Plugin',
            filePath: path.join(dir, e.name, 'SKILL.md'),
          }));
      });
      for (const batch of pluginSkillLists) skillCandidates.push(...batch);
    } catch {
      // ignore malformed installed_plugins.json
    }
  }

  const [memTokens, agentTokens, skillTokens] = await Promise.all([
    mapLimit(memCandidates, CONTEXT_SCAN_CONCURRENCY, (m) => estimateFileTokensAsync(m.filePath)),
    mapLimit(agentCandidates, CONTEXT_SCAN_CONCURRENCY, (a) => estimateFileTokensAsync(a.filePath)),
    mapLimit(skillCandidates, CONTEXT_SCAN_CONCURRENCY, (s) => estimateFileTokensAsync(s.filePath)),
  ]);

  const memoryFiles: ContextDetailItem[] = [];
  const seenFiles = new Set<string>();
  for (let i = 0; i < memCandidates.length; i++) {
    const tokens = memTokens[i];
    if (tokens <= 0) continue;
    const norm = path.resolve(memCandidates[i].filePath).toLowerCase();
    if (seenFiles.has(norm)) continue;
    seenFiles.add(norm);
    memoryFiles.push({
      name: path.basename(memCandidates[i].filePath),
      detail: memCandidates[i].detail,
      tokens,
    });
  }

  const customAgents: ContextDetailItem[] = agentCandidates.map((a, i) => ({
    name: a.name,
    detail: a.detail,
    tokens: agentTokens[i],
  }));

  const skills: ContextDetailItem[] = [];
  for (let i = 0; i < skillCandidates.length; i++) {
    if (skillTokens[i] <= 0) continue;
    skills.push({
      name: skillCandidates[i].name,
      detail: skillCandidates[i].detail,
      tokens: skillTokens[i],
    });
  }

  return { mcpTools, memoryFiles, skills, customAgents };
}

function assembleLocalContextEstimate(
  session: Session | null,
  details: {
    mcpTools: ContextDetailItem[];
    memoryFiles: ContextDetailItem[];
    skills: ContextDetailItem[];
    customAgents: ContextDetailItem[];
  }
): SessionContextBreakdown {
  const maxTokens = session?.contextWindowTokens || 1_000_000;
  const u = session?.totalUsage || {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const last = session?.lastContextTokens || 0;
  const rawUsed = last > 0 && last <= maxTokens ? last : last > maxTokens ? 0 : u.inputTokens + u.outputTokens;
  const usedTokens = Math.min(maxTokens, Math.max(0, rawUsed));

  const memoryTokens = details.memoryFiles.reduce((s, i) => s + i.tokens, 0);
  const agentTokens = details.customAgents.reduce((s, i) => s + i.tokens, 0);
  const skillTokens = details.skills.reduce((s, i) => s + i.tokens, 0);
  const overheadTokens = memoryTokens + agentTokens + skillTokens;
  const messagesTokens = Math.max(0, usedTokens - Math.min(usedTokens, overheadTokens));

  const autocompactTokens = Math.min(Math.round(maxTokens * 0.055), 33_000);
  const freeTokens = Math.max(0, maxTokens - usedTokens - autocompactTokens);
  const pctOf = (t: number) => Number(((t / Math.max(1, maxTokens)) * 100).toFixed(1));

  const categories: ContextCategoryRow[] = [];
  categories.push({
    id: 'messages',
    label: 'Messages',
    tokens: messagesTokens,
    pct: pctOf(messagesTokens),
    group: 'active',
  });
  if (memoryTokens > 0) {
    categories.push({
      id: 'memory_files',
      label: 'Memory files',
      tokens: memoryTokens,
      pct: pctOf(memoryTokens),
      group: 'active',
      expandableGroup: 'memory_files',
    });
  }
  if (skillTokens > 0) {
    categories.push({
      id: 'skills',
      label: 'Skills',
      tokens: skillTokens,
      pct: pctOf(skillTokens),
      group: 'active',
      expandableGroup: 'skills',
    });
  }
  if (agentTokens > 0) {
    categories.push({
      id: 'custom_agents',
      label: 'Custom agents',
      tokens: agentTokens,
      pct: pctOf(agentTokens),
      group: 'active',
      expandableGroup: 'custom_agents',
    });
  }
  categories.push(
    {
      id: 'autocompact_buffer',
      label: 'Autocompact buffer',
      tokens: autocompactTokens,
      pct: pctOf(autocompactTokens),
      group: 'reserve',
    },
    {
      id: 'free_space',
      label: 'Free space',
      tokens: freeTokens,
      pct: pctOf(freeTokens),
      group: 'reserve',
    }
  );

  return {
    source: 'estimated',
    model: session?.model || 'claude',
    usedTokens,
    maxTokens,
    usedPct: Math.min(100, Math.round((usedTokens / Math.max(1, maxTokens)) * 100)),
    untilAutoCompactTokens: freeTokens,
    categories,
    details,
  };
}

export async function buildLocalContextEstimateAsync(
  session: Session | null,
  projectPath?: string,
  homeDir?: string
): Promise<SessionContextBreakdown> {
  const details = await scanLocalDetailsAsync(projectPath, homeDir);
  return assembleLocalContextEstimate(session, details);
}

function scanLocalDetails(projectPath?: string): {
  mcpTools: ContextDetailItem[];
  memoryFiles: ContextDetailItem[];
  skills: ContextDetailItem[];
  customAgents: ContextDetailItem[];
} {
  const home = os.homedir();
  const connectors = discoverLocalConnectors(projectPath);
  const mcpTools: ContextDetailItem[] = connectors.map((c) => ({
    name: c.name,
    detail: `${c.source} · ${c.transport}`,
    tokens: 0,
  }));

  const memoryFiles: ContextDetailItem[] = [];
  const seenFiles = new Set<string>();
  const addMemoryFile = (filePath: string, detail: string) => {
    const norm = path.resolve(filePath).toLowerCase();
    if (seenFiles.has(norm) || !fs.existsSync(filePath)) return;
    const tokens = estimateFileTokens(filePath);
    if (tokens <= 0) return;
    seenFiles.add(norm);
    memoryFiles.push({ name: path.basename(filePath), detail, tokens });
  };

  addMemoryFile(path.join(home, '.claude', 'CLAUDE.md'), 'User');
  if (projectPath) {
    addMemoryFile(path.join(projectPath, 'CLAUDE.md'), 'Project');
    addMemoryFile(path.join(projectPath, 'CLAUDE.local.md'), 'Local');
    addMemoryFile(path.join(projectPath, '.claude', 'CLAUDE.md'), 'Project');
    addMemoryFile(path.join(projectPath, 'GEMINI.md'), 'Project');

    // Claude auto-memory directory: ~/.claude/projects/<sanitized>/memory/*.md
    const sanitized = projectPath.replace(/[:\\/]/g, '-');
    const memDir = path.join(home, '.claude', 'projects', sanitized, 'memory');
    if (fs.existsSync(memDir)) {
      try {
        for (const entry of fs.readdirSync(memDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
            addMemoryFile(path.join(memDir, entry.name), 'Auto-memory');
          }
        }
      } catch {
        // ignore
      }
    }
  }

  const customAgents: ContextDetailItem[] = [];
  const scanAgentDir = (dir: string, detail: string) => {
    if (!fs.existsSync(dir)) return;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          const full = path.join(dir, entry.name);
          customAgents.push({
            name: entry.name.replace(/\.md$/i, ''),
            detail,
            tokens: estimateFileTokens(full),
          });
        }
      }
    } catch {
      // ignore
    }
  };
  scanAgentDir(path.join(home, '.claude', 'agents'), 'User');
  if (projectPath) scanAgentDir(path.join(projectPath, '.claude', 'agents'), 'Project');

  const skills: ContextDetailItem[] = [];
  const scanSkillsDir = (dir: string, detail: string) => {
    if (!fs.existsSync(dir)) return;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const skillMd = path.join(dir, entry.name, 'SKILL.md');
        if (fs.existsSync(skillMd)) {
          skills.push({
            name: entry.name,
            detail,
            tokens: estimateFileTokens(skillMd),
          });
        }
      }
    } catch {
      // ignore
    }
  };
  scanSkillsDir(path.join(home, '.claude', 'skills'), 'User');
  if (projectPath) scanSkillsDir(path.join(projectPath, '.claude', 'skills'), 'Project');

  return { mcpTools, memoryFiles, skills, customAgents };
}

export function buildLocalContextEstimate(
  session: Session | null,
  projectPath?: string
): SessionContextBreakdown {
  return assembleLocalContextEstimate(session, scanLocalDetails(projectPath));
}

export function parseClaudeContextMarkdown(
  markdown: string,
  projectPath?: string
): SessionContextBreakdown | null {
  if (!markdown || !markdown.includes('Context Usage')) return null;

  const modelMatch = /\*\*Model:\*\*\s*([^\r\n]+)/i.exec(markdown);
  const tokensMatch =
    /\*\*Tokens:\*\*\s*([\d.,]+[kmb]?)\s*\/\s*([\d.,]+[kmb]?)\s*\((\d+(?:\.\d+)?)%\)/i.exec(
      markdown
    );
  if (!tokensMatch) return null;

  const usedTokens = parseTokenCount(tokensMatch[1]);
  const maxTokens = Math.max(1, parseTokenCount(tokensMatch[2]));
  const usedPct = Math.min(100, Math.round(Number(tokensMatch[3]) || (usedTokens / maxTokens) * 100));

  const sections = markdown.split(/^###\s+/m);
  const categories: ContextCategoryRow[] = [];
  const details: SessionContextBreakdown['details'] = {
    mcpTools: [],
    memoryFiles: [],
    skills: [],
    customAgents: [],
  };

  for (let i = 1; i < sections.length; i++) {
    const block = sections[i];
    const lines = block.split(/\r?\n/);
    const heading = (lines[0] || '').trim().toLowerCase();
    const tableRows = lines
      .slice(1)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('|') && l.endsWith('|'));
    if (tableRows.length < 3) continue;

    // Skip header (0) and separator (1)
    for (let r = 2; r < tableRows.length; r++) {
      const cells = tableRows[r]
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim());
      if (cells.length < 2) continue;

      if (heading.includes('estimated usage') || heading.includes('category')) {
        const cls = classifyCategory(cells[0]);
        const tokens = parseTokenCount(cells[1]);
        const pctRaw = (cells[2] || '').replace('%', '').trim();
        const parsedPct = Number(pctRaw);
        const pct =
          cls.group === 'deferred'
            ? null
            : Number.isFinite(parsedPct)
              ? parsedPct
              : Number(((tokens / maxTokens) * 100).toFixed(1));
        categories.push({
          id: cls.id,
          label: cls.label,
          tokens,
          pct,
          group: cls.group,
          expandableGroup: cls.expandableGroup,
        });
      } else if (heading.includes('mcp')) {
        const tokens = parseTokenCount(cells[cells.length - 1]);
        details.mcpTools.push({
          name: cells[0],
          detail: cells.length >= 3 ? cells[1] : undefined,
          tokens,
        });
      } else if (heading.includes('memory')) {
        const tokens = parseTokenCount(cells[cells.length - 1]);
        details.memoryFiles.push({
          name: cells[0],
          detail: cells.length >= 3 ? cells[1] : undefined,
          tokens,
        });
      } else if (heading.includes('skill')) {
        const tokens = parseTokenCount(cells[cells.length - 1]);
        details.skills.push({
          name: cells[0],
          detail: cells.length >= 3 ? cells[1] : undefined,
          tokens,
        });
      } else if (heading.includes('agent')) {
        const tokens = parseTokenCount(cells[cells.length - 1]);
        details.customAgents.push({
          name: cells[0],
          detail: cells.length >= 3 ? cells[1] : undefined,
          tokens,
        });
      }
    }
  }

  // Sort active categories into canonical order, keep reserve + deferred after
  const active = categories
    .filter((c) => c.group === 'active')
    .sort((a, b) => ACTIVE_ORDER.indexOf(a.id) - ACTIVE_ORDER.indexOf(b.id));
  const reserve = categories.filter((c) => c.group === 'reserve');
  const deferred = categories.filter((c) => c.group === 'deferred');

  // Order reserve: Autocompact buffer first, then Free space
  reserve.sort((a, b) => {
    if (a.id === 'autocompact_buffer' && b.id !== 'autocompact_buffer') return -1;
    if (b.id === 'autocompact_buffer' && a.id !== 'autocompact_buffer') return 1;
    return 0;
  });

  // Order deferred: MCP tools (deferred) first, then System tools (deferred)
  deferred.sort((a, b) => {
    if (a.id === 'mcp_tools_deferred' && b.id !== 'mcp_tools_deferred') return -1;
    if (b.id === 'mcp_tools_deferred' && a.id !== 'mcp_tools_deferred') return 1;
    return 0;
  });

  const freeRow = reserve.find((c) => c.id === 'free_space');
  const autocompactRow = reserve.find((c) => c.id === 'autocompact_buffer');
  const untilAutoCompactTokens =
    freeRow?.tokens ?? Math.max(0, maxTokens - usedTokens - (autocompactRow?.tokens || 0));

  // If Claude CLI didn't emit detail tables for a category that has local files, fill from local disk
  if (
    details.memoryFiles.length === 0 &&
    details.customAgents.length === 0 &&
    details.mcpTools.length === 0 &&
    projectPath
  ) {
    const local = scanLocalDetails(projectPath);
    if (details.mcpTools.length === 0) details.mcpTools = local.mcpTools;
    if (details.memoryFiles.length === 0) details.memoryFiles = local.memoryFiles;
    if (details.customAgents.length === 0) details.customAgents = local.customAgents;
  }

  return {
    source: 'claude-cli',
    model: (modelMatch?.[1] || 'claude').trim(),
    usedTokens,
    maxTokens,
    usedPct,
    untilAutoCompactTokens,
    categories: [...active, ...reserve, ...deferred],
    details,
  };
}

export function findClaudeExecutable(customPath?: string): CliLaunch | null {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const candidates = [
    customPath?.trim(),
    path.join(home, '.local', 'bin', 'claude.exe'),
    path.join(appData, 'npm', 'claude.cmd'),
    'claude.exe',
    'claude',
  ].filter((c): c is string => Boolean(c));

  // Resolve to an absolute, shell-free launch (bare names are looked up on PATH ourselves so the
  // project cwd is never searched; unknown .cmd wrappers are refused rather than run via cmd.exe).
  for (const c of candidates) {
    if (path.isAbsolute(c) && !fs.existsSync(c)) continue;
    const launch = resolveCliLaunch(c);
    if (launch && !('error' in launch)) return launch;
  }
  return null;
}

const MAX_CONTEXT_STDOUT_CHARS = 8 * 1024 * 1024;

/** The cwd we run `claude` in: must be an existing local folder (no UNC shares, no files). */
function isLocalDirectory(p: string): boolean {
  if (typeof p !== 'string' || !path.isAbsolute(p) || /^[\\/]{2}/.test(p)) return false;
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export interface ContextRunResult {
  text: string | null;
  /** True only when the child exited quickly with a non-zero code (e.g. an old CLI rejecting a flag). */
  failedFast: boolean;
}

/** Every live `claude -p /context` child, so they can be killed on quit. */
const activeContextChildren = new Set<ReturnType<typeof spawn>>();

/** Kill every in-flight `/context` child process (call on app quit). */
export function killAllContextChildren(): void {
  for (const c of activeContextChildren) {
    try {
      c.kill();
    } catch {
      // ignore
    }
  }
  activeContextChildren.clear();
}

const CONTEXT_TIMEOUT_MS = 20_000;
const CONTEXT_FAST_FAIL_MS = 10_000;

function extractResult(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as { result?: unknown; is_error?: boolean };
    if (typeof parsed.result === 'string' && !parsed.is_error) return parsed.result;
  } catch {
    // Check last JSON line if stdout had preamble
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line.trim()) as { result?: unknown; is_error?: boolean };
        if (typeof parsed.result === 'string' && !parsed.is_error) return parsed.result;
      } catch {
        // keep scanning
      }
    }
  }
  return null;
}

function runClaudeContextCommand(
  launch: CliLaunch,
  args: string[],
  cwd: string,
  autoCompactPct?: number | null,
  appLabel = true,
  configDir?: string
): Promise<ContextRunResult> {
  return new Promise((resolve) => {
    const chunks: string[] = [];
    let size = 0;
    let settled = false;
    const startedAt = Date.now();
    // Same label as the sessions, so /context counts the same tools they get.
    const childEnv = applyClaudeAppLabel(configDir ? claudeAccountEnv(process.env, configDir) : { ...process.env }, appLabel);
    if (autoCompactPct === 0) {
      childEnv.DISABLE_AUTO_COMPACT = '1';
      delete childEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
      delete childEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    } else if (typeof autoCompactPct === 'number' && autoCompactPct >= 20 && autoCompactPct <= 95) {
      // No window here: /context then reports the full window, and the panel draws the slider's cap on it.
      delete childEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
      delete childEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
      delete childEnv.DISABLE_AUTO_COMPACT;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(launch.exe, [...launch.prefixArgs, ...args], {
        cwd,
        windowsHide: true,
        shell: false,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      // e.g. EINVAL for a batch file: fall back to the local estimate
      resolve({ text: null, failedFast: false });
      return;
    }
    activeContextChildren.add(child);
    lowerChildPriority(child);

    const finish = (r: ContextRunResult, kill: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (kill) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
      activeContextChildren.delete(child);
      resolve(r);
    };

    const timer = setTimeout(() => finish({ text: null, failedFast: false }, true), CONTEXT_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (size > MAX_CONTEXT_STDOUT_CHARS) {
        finish({ text: null, failedFast: false }, true);
        return;
      }
      const t = chunk.toString('utf8');
      size += t.length;
      chunks.push(t);
    });

    child.on('error', () => finish({ text: null, failedFast: false }, false));

    child.on('close', (code) => {
      const text = extractResult(chunks.join(''));
      const failedFast =
        text === null && typeof code === 'number' && code !== 0 && Date.now() - startedAt < CONTEXT_FAST_FAIL_MS;
      finish({ text, failedFast }, false);
    });
  });
}

interface QueuedJob {
  force: boolean;
  task: () => Promise<unknown>;
  resolve: (v: any) => void;
  reject: (e: unknown) => void;
}

/**
 * At most one `/context` child at a time. A newer non-forced request replaces a queued non-forced one
 * (the replaced job rejects with 'superseded'); forced requests jump ahead of queued non-forced ones.
 */
export class ContextRunQueue {
  private running = false;
  private disposed = false;
  private queue: QueuedJob[] = [];

  enqueue<T>(task: () => Promise<T>, force: boolean): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('disposed'));
    return new Promise<T>((resolve, reject) => {
      const entry: QueuedJob = { force, task, resolve, reject };
      if (!force) {
        const idx = this.queue.findIndex((j) => !j.force);
        if (idx >= 0) {
          const [old] = this.queue.splice(idx, 1);
          old.reject(new Error('superseded'));
        }
        this.queue.push(entry);
      } else {
        const firstNon = this.queue.findIndex((j) => !j.force);
        if (firstNon < 0) this.queue.push(entry);
        else this.queue.splice(firstNon, 0, entry);
      }
      void this.pump();
    });
  }

  dispose(): void {
    this.disposed = true;
    const q = this.queue;
    this.queue = [];
    for (const j of q) j.reject(new Error('disposed'));
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    const job = this.queue.shift();
    if (!job) return;
    this.running = true;
    try {
      job.resolve(await job.task());
    } catch (e) {
      job.reject(e);
    } finally {
      this.running = false;
      void this.pump();
    }
  }
}

/** Run the command; retry with plain --resume only when the first run failed fast with a non-zero exit. */
export async function runContextWithRetry(
  exec: (args: string[]) => Promise<ContextRunResult>,
  args: string[],
  resumeId: string | undefined
): Promise<string | null> {
  const first = await exec(args);
  if (first.text) return first.text;
  if (resumeId && first.failedFast) {
    const second = await exec(['-p', '/context', '--output-format', 'json', '--resume', resumeId]);
    return second.text;
  }
  return null;
}

/**
 * Cache key for a `/context` breakdown. It changes only when a turn completes (the last finished
 * assistant message's id + completedAt), when the CLI session, model or cwd changes. It deliberately
 * leaves out `messages.length` and `status`: both change on every send and every status flip, which
 * used to miss the cache and spawn a `claude` child each time.
 */
export function contextCacheKey(session: Session | null, resolvedCwd: string): string {
  return `${session?.id || 'draft'}:${session?.cliSessionId || ''}:${contextTurnMarkerOf(session)}:${session?.model || ''}:${resolvedCwd}`;
}

export class ContextInspectorService {
  private readonly cache = new Map<string, CachedContext>();
  private readonly inflight = new Map<string, Promise<SessionContextBreakdown>>();
  private readonly runQueue = new ContextRunQueue();
  private readonly cacheFilePath: string;

  constructor(
    private readonly store: LocalStore,
    private readonly emit?: (event: StreamEventPayload) => void
  ) {
    this.cacheFilePath = path.join(this.store.getDataDir(), 'context-cache.json');
    this.loadDiskCache();
  }

  private loadDiskCache(): void {
    try {
      if (!fs.existsSync(this.cacheFilePath)) return;
      const parsed = JSON.parse(
        fs.readFileSync(this.cacheFilePath, 'utf8')
      ) as PersistedContextCache;
      if (!parsed || parsed.version !== CONTEXT_CACHE_VERSION || !Array.isArray(parsed.entries)) {
        return;
      }
      for (const entry of parsed.entries) {
        if (entry?.key && entry?.data) {
          this.cacheSet(entry.key, entry);
        }
      }
    } catch {
      // ignore corrupted cache
    }
  }

  /** Stop all work: reject queued runs and kill in-flight `/context` children. Call on app quit. */
  dispose(): void {
    this.runQueue.dispose();
    killAllContextChildren();
  }

  private cacheGet(key: string): CachedContext | undefined {
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
    }
    return hit;
  }

  private cacheSet(key: string, entry: CachedContext): void {
    this.cache.delete(key);
    this.cache.set(key, entry);
    while (this.cache.size > MAX_MEMORY_CONTEXT_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private saveDiskCache(): void {
    const entries = Array.from(this.cache.values())
      .sort((a, b) => b.at - a.at)
      .slice(0, MAX_PERSISTED_CONTEXT_ENTRIES);
    const payload: PersistedContextCache = {
      version: CONTEXT_CACHE_VERSION,
      entries,
    };
    const tmp = `${this.cacheFilePath}.tmp`;
    void fsp
      .writeFile(tmp, JSON.stringify(payload), 'utf8')
      .then(() => fsp.rename(tmp, this.cacheFilePath))
      .catch(() => {});
  }

  private findFallbackCached(sessionPrefix: string): CachedContext | null {
    let best: CachedContext | null = null;
    for (const entry of this.cache.values()) {
      if (entry.key.startsWith(sessionPrefix) && entry.data.source === 'claude-cli') {
        if (!best || entry.at > best.at) best = entry;
      }
    }
    return best;
  }

  private runAndCache(
    cacheKey: string,
    session: Session | null,
    resolvedCwd: string,
    sessionId: string | null,
    broadcastResult: boolean
  ): Promise<SessionContextBreakdown> {
    const existing = this.inflight.get(cacheKey);
    if (existing) return existing;

    const job = this.compute(session, resolvedCwd, !broadcastResult)
      .then((res) => {
        this.cacheSet(cacheKey, { key: cacheKey, at: Date.now(), data: res });
        this.saveDiskCache();
        if (broadcastResult) {
          this.emit?.({
            type: 'context-updated',
            sessionId: sessionId || undefined,
            projectPath: resolvedCwd,
            contextBreakdown: res,
          });
        }
        return res;
      })
      .finally(() => {
        this.inflight.delete(cacheKey);
      });

    this.inflight.set(cacheKey, job);
    return job;
  }

  async inspect(
    sessionId: string | null,
    projectPath?: string,
    forceRefresh = false
  ): Promise<SessionContextBreakdown> {
    const session = sessionId ? this.store.getSession(sessionId) || null : null;
    const resolvedCwd =
      projectPath && isLocalDirectory(projectPath)
        ? projectPath
        : session?.projectId
          ? this.store.getProject(session.projectId)?.path || os.homedir()
          : os.homedir();

    const cacheKey = contextCacheKey(session, resolvedCwd);
    const isClaude = !session || session.provider === 'claude';

    if (!forceRefresh) {
      const hit = this.cacheGet(cacheKey);
      if (hit) {
        const ttlMs = session ? 10 * 60_000 : 5 * 60_000;
        if (isClaude && (hit.data.source !== 'claude-cli' || Date.now() - hit.at >= ttlMs)) {
          // Stale-while-revalidate: return persisted breakdown immediately and refresh live in background
          void this.runAndCache(cacheKey, session, resolvedCwd, sessionId, true).catch(() => {});
        }
        return hit.data;
      }

      if (!isClaude) {
        const estimate = await buildLocalContextEstimateAsync(session, resolvedCwd);
        this.cacheSet(cacheKey, { key: cacheKey, at: Date.now(), data: estimate });
        return estimate;
      }

      // First-time or updated Claude session: show the latest real `/context` result for this session
      // (or the prior draft snapshot) right away while `claude -p /context` refreshes in the background;
      // the local estimate is only for sessions that were never measured.
      void this.runAndCache(cacheKey, session, resolvedCwd, sessionId, true).catch(() => {});
      const prior = this.findFallbackCached(session ? `${session.id}:` : 'draft:');
      if (prior) return prior.data;
      return buildLocalContextEstimateAsync(session, resolvedCwd);
    }

    return this.runAndCache(cacheKey, session, resolvedCwd, sessionId, false);
  }

  private async compute(
    session: Session | null,
    cwd: string,
    background = false
  ): Promise<SessionContextBreakdown> {
    // Use official local `claude -p /context --output-format json` for Claude sessions (0 tokens, 0 cost)
    const isClaude = !session || session.provider === 'claude';
    if (isClaude) {
      const settings = this.store.getSettings();
      // A chat's conversation is in its own account's folder; an unusable account only gets the estimate.
      const accountId = session ? session.claudeAccountId : settings.defaultClaudeAccountId;
      const configDir = findClaudeAccount(settings, accountId)?.configDir;
      const exe = claudeAccountProblem(settings, accountId) ? null : findClaudeExecutable(settings.customCliPaths.claude);
      if (exe) {
        const args = ['-p', '/context', '--output-format', 'json', '--no-session-persistence'];
        // Never pass values that could be read as extra flags (they may come from imports / the phone)
        const resumeId =
          session?.cliSessionId && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(session.cliSessionId)
            ? session.cliSessionId
            : undefined;
        const model =
          session?.model && /^[A-Za-z0-9][A-Za-z0-9._:/@[\]+=~-]{0,199}$/.test(session.model)
            ? session.model
            : undefined;
        if (resumeId) {
          args.push('--resume', resumeId);
        } else if (model) {
          args.push('--model', model);
        }

        const autoCompactPct = this.store.getSettings().autoCompactPct;
        const appLabel = claudeAppLabelEnabled(this.store.getSettings());
        const rawMd = await this.runQueue.enqueue(
          () =>
            runContextWithRetry(
              (a) => runClaudeContextCommand(exe, a, cwd, autoCompactPct, appLabel, configDir),
              args,
              resumeId
            ),
          !background
        );
        if (rawMd) {
          const parsed = parseClaudeContextMarkdown(rawMd, cwd);
          if (parsed) return parsed;
        }
      }
    }

    return buildLocalContextEstimateAsync(session, cwd);
  }
}
