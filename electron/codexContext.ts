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

const listDirs = (p: string): string[] => {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
};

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
