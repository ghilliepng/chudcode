/**
 * What a GPT thread gets from the user's Claude setup, read fresh for every new Codex process (so
 * edits apply without restarting the app):
 *  - developer instructions: ~/.claude/CLAUDE.md, plus the project's CLAUDE.md unless the project has
 *    an AGENTS.md (Codex loads that itself), behind a short preamble (shared/codex.ts);
 *  - skill roots: ~/.claude/skills and the project's .claude/skills (the same files Claude uses);
 *  - extra writable roots for the workspace-write sandbox: those skill roots and the project's Claude
 *    memory folder (~/.claude/projects/<slug>/memory), so GPT can keep skills and memory like Claude.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  claudeProjectSlug,
  codexDeveloperInstructions,
  codexSkillRoots,
  isUnderRoot,
  CODEX_RULES_MAX_CHARS,
  type CodexSessionRole,
} from '../shared/codex';
import { heavyInstruction } from '../shared/heavyJobs';

export interface CodexThreadContext {
  developerInstructions: string | null;
  skillRoots: string[];
  writableRoots: string[];
}

const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const dirListCache = new Map<string, { mtimeMs: number; names: string[] }>();
const DIR_LIST_CACHE_MAX = 256;

const listDirs = (p: string): string[] => {
  try {
    const st = fs.statSync(p);
    if (!st.isDirectory()) return [];
    const key = p.toLowerCase();
    const hit = dirListCache.get(key);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.names;
    const names = fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    dirListCache.delete(key);
    dirListCache.set(key, { mtimeMs: st.mtimeMs, names });
    if (dirListCache.size > DIR_LIST_CACHE_MAX) {
      const oldest = dirListCache.keys().next().value;
      if (oldest !== undefined) dirListCache.delete(oldest);
    }
    return names;
  } catch {
    return [];
  }
};

async function isDirAsync(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function listDirsAsync(p: string): Promise<string[]> {
  try {
    const st = await fsp.stat(p);
    if (!st.isDirectory()) return [];
    const key = p.toLowerCase();
    const hit = dirListCache.get(key);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.names;
    const names = (await fsp.readdir(p, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    dirListCache.delete(key);
    dirListCache.set(key, { mtimeMs: st.mtimeMs, names });
    if (dirListCache.size > DIR_LIST_CACHE_MAX) {
      const oldest = dirListCache.keys().next().value;
      if (oldest !== undefined) dirListCache.delete(oldest);
    }
    return names;
  } catch {
    return [];
  }
}

async function existsAsync(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readTextAsync(p: string): Promise<string | null> {
  try {
    const st = await fsp.stat(p);
    if (!st.isFile()) return null;
    const fh = await fsp.open(p, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, CODEX_RULES_MAX_CHARS * 4 + 16));
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

const exists = (p: string): boolean => {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
};

function readText(p: string): string | null {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return null;
    const fd = fs.openSync(p, 'r');
    try {
      // A little over the cap, so the cut is marked (shared/codex.ts clips it).
      const buf = Buffer.alloc(Math.min(st.size, CODEX_RULES_MAX_CHARS * 4 + 16));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * The folders Codex reads project AGENTS.md from: cwd up to the git root (the folder holding .git);
 * just cwd when it isn't in a git repository.
 */
export function agentsMdDirs(cwd: string): string[] {
  const dirs: string[] = [];
  let dir = path.resolve(cwd);
  for (let i = 0; i < 64; i++) {
    dirs.push(dir);
    if (exists(path.join(dir, '.git'))) return dirs;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [path.resolve(cwd)];
}

export function projectHasAgentsMd(cwd: string): boolean {
  return agentsMdDirs(cwd).some((d) => exists(path.join(d, 'AGENTS.md')) || exists(path.join(d, 'AGENTS.override.md')));
}

export function readCodexThreadContext(opts: {
  home: string;
  cwd: string;
  /** The Chud Code project folder (the main checkout when the session runs in a worktree). */
  projectPath?: string;
  sessionTools: boolean;
  /** Main session or sub-session (the preamble says which; rules and skills branch on it). */
  role?: CodexSessionRole;
  /** Set when `chud-heavy` is there: the user's extra heavy command names (Gaming Mode). */
  heavyNames?: readonly string[];
}): CodexThreadContext {
  const { home, cwd } = opts;
  const projectDirs = [cwd, ...(opts.projectPath ? [opts.projectPath] : [])];
  // A worktree has its own copy of the project's skills: use that one, not both (same names twice).
  const skillDirs = isDir(path.join(cwd, '.claude', 'skills')) ? [cwd] : projectDirs;
  const skillRoots = codexSkillRoots(home, skillDirs, path.join, isDir, listDirs);
  const memoryDirs = projectDirs
    .map((d) => path.join(home, '.claude', 'projects', claudeProjectSlug(path.resolve(d)), 'memory'))
    .filter(isDir);
  // Notes go to the project's own memory (the main checkout's when this runs in a worktree).
  const memoryDir = memoryDirs.at(-1) || null;
  const projectClaudeMd = [path.join(cwd, 'CLAUDE.md'), path.join(cwd, '.claude', 'CLAUDE.md')]
    .map(readText)
    .filter((t): t is string => !!t && !!t.trim())
    .join('\n\n');
  const developerInstructions = codexDeveloperInstructions({
    userClaudeMd: readText(path.join(home, '.claude', 'CLAUDE.md')),
    projectClaudeMd,
    projectHasAgentsMd: projectHasAgentsMd(cwd),
    sessionTools: opts.sessionTools,
    role: opts.role,
    heavyInstruction: opts.heavyNames && heavyInstruction(opts.heavyNames),
    claudeSkills: skillRoots.length > 0,
    memoryDir,
    memoryIndex: memoryDir ? readText(path.join(memoryDir, 'MEMORY.md')) : null,
  });
  // Writable: the skill roots and memory folders, without folders already inside another one.
  const candidates = [...skillRoots, ...memoryDirs].filter(
    (p, i, all) => all.findIndex((q) => q.toLowerCase() === p.toLowerCase()) === i
  );
  const writableRoots = candidates.filter((p) => !isUnderRoot(p, candidates.filter((q) => q.toLowerCase() !== p.toLowerCase())));
  return { developerInstructions, skillRoots, writableRoots };
}

/**
 * Parallelized async version of `readCodexThreadContext` that reads developer instructions,
 * skill folders, and memory folders concurrently without blocking the event loop.
 */
export async function readCodexThreadContextAsync(opts: {
  home: string;
  cwd: string;
  projectPath?: string;
  sessionTools: boolean;
  role?: CodexSessionRole;
  heavyNames?: readonly string[];
}): Promise<CodexThreadContext> {
  const { home, cwd } = opts;
  const projectDirs = [cwd, ...(opts.projectPath ? [opts.projectPath] : [])];
  const cwdSkillsDir = path.join(cwd, '.claude', 'skills');

  const [
    cwdHasSkills,
    userClaudeMd,
    projRootClaudeMd,
    projDotClaudeMd,
    memoryChecks,
    agentsCheck,
  ] = await Promise.all([
    isDirAsync(cwdSkillsDir),
    readTextAsync(path.join(home, '.claude', 'CLAUDE.md')),
    readTextAsync(path.join(cwd, 'CLAUDE.md')),
    readTextAsync(path.join(cwd, '.claude', 'CLAUDE.md')),
    Promise.all(
      projectDirs.map(async (d) => {
        const dir = path.join(home, '.claude', 'projects', claudeProjectSlug(path.resolve(d)), 'memory');
        return (await isDirAsync(dir)) ? dir : null;
      })
    ),
    Promise.all(
      agentsMdDirs(cwd).map(async (d) =>
        (await existsAsync(path.join(d, 'AGENTS.md'))) || (await existsAsync(path.join(d, 'AGENTS.override.md')))
      )
    ),
  ]);

  const skillDirs = cwdHasSkills ? [cwd] : projectDirs;
  const syncedDir = path.join(home, '.claude', 'skills', 'synced');
  const candidateSkillRoots = [
    path.join(home, '.claude', 'skills'),
    syncedDir,
    ...skillDirs.map((d) => path.join(d, '.claude', 'skills')),
  ];
  const [dirFlags, syncedBuckets] = await Promise.all([
    Promise.all(candidateSkillRoots.map(isDirAsync)),
    listDirsAsync(syncedDir),
  ]);
  const dirSet = new Set<string>();
  candidateSkillRoots.forEach((p, i) => {
    if (dirFlags[i]) dirSet.add(p.toLowerCase());
  });
  for (const bucket of syncedBuckets) {
    dirSet.add(path.join(syncedDir, bucket).toLowerCase());
  }
  const syncedKey = syncedDir.toLowerCase();
  const skillRoots = codexSkillRoots(
    home,
    skillDirs,
    path.join,
    (p) => dirSet.has(p.toLowerCase()),
    (p) => (p.toLowerCase() === syncedKey ? syncedBuckets : [])
  );

  const memoryDirs = memoryChecks.filter((d): d is string => d !== null);
  const memoryDir = memoryDirs.at(-1) || null;
  const memoryIndex = memoryDir ? await readTextAsync(path.join(memoryDir, 'MEMORY.md')) : null;
  const projectClaudeMd = [projRootClaudeMd, projDotClaudeMd]
    .filter((t): t is string => !!t && !!t.trim())
    .join('\n\n');

  const developerInstructions = codexDeveloperInstructions({
    userClaudeMd,
    projectClaudeMd,
    projectHasAgentsMd: agentsCheck.some(Boolean),
    sessionTools: opts.sessionTools,
    role: opts.role,
    heavyInstruction: opts.heavyNames && heavyInstruction(opts.heavyNames),
    claudeSkills: skillRoots.length > 0,
    memoryDir,
    memoryIndex,
  });

  const candidates = [...skillRoots, ...memoryDirs].filter(
    (p, i, all) => all.findIndex((q) => q.toLowerCase() === p.toLowerCase()) === i
  );
  const writableRoots = candidates.filter(
    (p) => !isUnderRoot(p, candidates.filter((q) => q.toLowerCase() !== p.toLowerCase()))
  );
  return { developerInstructions, skillRoots, writableRoots };
}
