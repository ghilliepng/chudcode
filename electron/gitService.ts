import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type {
  GitChangedFile,
  GitCommitInfo,
  GitInfo,
  GitWorktreeInfo,
  ProjectCommandItem,
  ProjectSkillItem,
  Session,
  TurnDiffSummary,
  TurnFileDiff,
} from '../shared/types';
import { isProtectedBranch, sanitizeGitOutput, sanitizeRemoteUrl } from '../shared/gitActions';

import { lowerChildPriority } from './lowPriority';

const execFileAsync = promisify(execFile);

/** No git call may hang a poll forever (e.g. a stuck credential helper or a dead network drive). */
const GIT_TIMEOUT_MS = 30_000;

/** Run `fn` over `items` with at most `limit` in flight; results keep the input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const UNTRACKED_LINES_CACHE_MAX = 2000;
const untrackedLinesCache = new Map<string, { mtimeMs: number; size: number; lines: number }>();

/** (mtime, size) of a file plus its line count when it is a small text file; cached per path. */
export async function statUntracked(full: string): Promise<{ mtimeMs: number; added: number } | null> {
  try {
    const st = await fsp.stat(full);
    let added = 0;
    if (st.isFile() && st.size <= 512 * 1024) {
      const hit = untrackedLinesCache.get(full);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        added = hit.lines;
      } else {
        try {
          added = (await fsp.readFile(full, 'utf8')).split(/\r?\n/).length;
          untrackedLinesCache.delete(full);
          untrackedLinesCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, lines: added });
          if (untrackedLinesCache.size > UNTRACKED_LINES_CACHE_MAX) {
            untrackedLinesCache.delete(untrackedLinesCache.keys().next().value as string);
          }
        } catch {
          // unreadable: counted as 0 lines, like before
        }
      }
    }
    return { mtimeMs: st.mtimeMs, added };
  } catch {
    return null;
  }
}

/**
 * Every git call runs automatically when a folder is opened, so a downloaded repo whose
 * `.git/config` sets `core.fsmonitor` (runs a program on `git status` / `diff`) or an external
 * diff / textconv driver could otherwise execute code just by being opened. Disable those here.
 */
const SAFE_GIT_PREFIX = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false'];

function hardenDiffArgs(args: string[]): string[] {
  if (args[0] !== 'diff') return args;
  return ['diff', '--no-ext-diff', '--no-textconv', ...args.slice(1)];
}

/**
 * A repo's own config can also name filter programs (`filter.<name>.clean/smudge/process`) that
 * `git status` / `diff` run on changed files matched by .gitattributes. Reading the config runs
 * nothing, so list the filters first and blank every one except the standard Git LFS commands
 * (an empty command means "no filter" to git). Cached briefly per folder.
 */
const LFS_FILTER_COMMANDS = new Set([
  'git-lfs clean -- %f',
  'git-lfs smudge -- %f',
  'git-lfs smudge --skip -- %f',
  'git-lfs filter-process',
  'git-lfs filter-process --skip',
]);
const FILTER_GUARD_TTL_MS = 3000;
const FILTER_GUARD_MTIME_TTL_MS = 60_000;
const filterGuardCache = new Map<string, { at: number; configStamp: string | null; args: string[] }>();

const filterGuardInflight = new Map<string, Promise<string[]>>();

/**
 * Cheaply stats `.git/config` (resolving worktree `.git` pointer files without spawning git).
 * Returns `"mtimeMs:size"` when found, or `null` when `.git` is elsewhere (falls back to 3s TTL).
 */
async function readGitConfigStamp(cwd: string): Promise<string | null> {
  try {
    const dotGit = path.join(cwd, '.git');
    const st = await fsp.stat(dotGit);
    let configPath: string;
    if (st.isDirectory()) {
      configPath = path.join(dotGit, 'config');
    } else if (st.isFile() && st.size < 4096) {
      const raw = await fsp.readFile(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+)$/im.exec(raw);
      if (!m) return null;
      const gitDir = path.resolve(cwd, m[1].trim());
      // Worktrees share `<commonDir>/config` (indicated by `<gitDir>/commondir`).
      let commonDir = gitDir;
      try {
        const relCommon = (await fsp.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim();
        if (relCommon) commonDir = path.resolve(gitDir, relCommon);
      } catch {
        // single gitdir without commondir
      }
      configPath = path.join(commonDir, 'config');
    } else {
      return null;
    }
    const cst = await fsp.stat(configPath);
    return `${Math.trunc(cst.mtimeMs)}:${cst.size}`;
  } catch {
    return null;
  }
}

/** Concurrent callers for one folder share a single `git config` child instead of one each. */
export async function repoFilterGuardArgs(cwd: string): Promise<string[]> {
  const key = path.resolve(cwd).toLowerCase();
  const hit = filterGuardCache.get(key);
  const now = Date.now();
  if (hit) {
    if (hit.configStamp !== null && now - hit.at < FILTER_GUARD_MTIME_TTL_MS) {
      const currentStamp = await readGitConfigStamp(cwd);
      if (currentStamp !== null && currentStamp === hit.configStamp) {
        return hit.args;
      }
    } else if (hit.configStamp === null && now - hit.at < FILTER_GUARD_TTL_MS) {
      return hit.args;
    }
  }
  const pending = filterGuardInflight.get(key);
  if (pending) return pending;
  const job = computeRepoFilterGuardArgs(cwd, key).finally(() => filterGuardInflight.delete(key));
  filterGuardInflight.set(key, job);
  return job;
}

async function computeRepoFilterGuardArgs(cwd: string, key: string): Promise<string[]> {
  const configStamp = await readGitConfigStamp(cwd);
  let out = '';
  try {
    const res = await execFileAsync('git', [...SAFE_GIT_PREFIX, 'config', '-z', '--get-regexp', '^filter\.'], {
      cwd,
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    out = String(res.stdout);
  } catch (err) {
    // Exit code 1 = no filter.* keys at all. Anything else: refuse rather than run unguarded.
    if ((err as { code?: unknown }).code !== 1) throw new Error('could not read the repository git config');
  }
  const blank = new Set<string>();
  for (const entry of out.split('\0')) {
    if (!entry) continue;
    const nl = entry.indexOf('\n');
    const k = nl === -1 ? entry : entry.slice(0, nl);
    const value = nl === -1 ? '' : entry.slice(nl + 1).trim();
    if (!k.startsWith('filter.')) continue;
    const lastDot = k.lastIndexOf('.');
    if (lastDot <= 'filter.'.length) continue;
    const name = k.slice('filter.'.length, lastDot);
    const variable = k.slice(lastDot + 1).toLowerCase();
    if (!['clean', 'smudge', 'process'].includes(variable)) continue;
    if (name === 'lfs' && LFS_FILTER_COMMANDS.has(value)) continue;
    blank.add(name);
  }
  const args: string[] = [];
  for (const name of blank) {
    // `-c key=value` splits at the first '=': a name we cannot express safely means we don't run git.
    if (/[=\r\n\0]/.test(name)) throw new Error('repository config has a filter name that cannot be disabled safely');
    for (const v of ['clean', 'smudge', 'process']) args.push('-c', `filter.${name}.${v}=`);
    args.push('-c', `filter.${name}.required=false`);
  }
  filterGuardCache.set(key, { at: Date.now(), configStamp, args });
  if (filterGuardCache.size > 200) filterGuardCache.delete(filterGuardCache.keys().next().value as string);
  return args;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const guard = await repoFilterGuardArgs(cwd);
  const promise = execFileAsync('git', [...SAFE_GIT_PREFIX, ...guard, ...hardenDiffArgs(args)], {
    cwd,
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      // Read-only polling must not take index.lock and race with the agent's own git commands
      GIT_OPTIONAL_LOCKS: '0',
    },
  });
  // Background polling must not compete with a game or the foreground app.
  lowerChildPriority(promise.child);
  const { stdout } = await promise;
  return stdout;
}

/** Most changed files getGitInfo returns; a huge untracked tree must not flood the panel or the IPC. */
export const MAX_GIT_CHANGED_FILES = 1000;

/**
 * Parses `git status --porcelain=v2 --branch -z`. '.' (unchanged) maps to ' ', so the status shown is the
 * work-tree letter when set, else the index letter, exactly as with the old v1 output.
 */
export function parseStatusV2(out: string): {
  branch: string;
  oid: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  changedFiles: GitChangedFile[];
} {
  let branch = '';
  let oid = '';
  let upstream: string | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;
  const changedFiles: GitChangedFile[] = [];
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const kind = entry[0];
    if (kind === '#') {
      if (entry.startsWith('# branch.head ')) branch = entry.slice(14).trim();
      else if (entry.startsWith('# branch.oid ')) oid = entry.slice(13).trim();
      else if (entry.startsWith('# branch.upstream ')) upstream = entry.slice(18).trim() || undefined;
      else if (entry.startsWith('# branch.ab ')) {
        const m = /\+(\d+)\s+-(\d+)/.exec(entry.slice(12));
        if (m) {
          ahead = Number(m[1]);
          behind = Number(m[2]);
        }
      }
      continue;
    }
    let xy = '';
    let filePath = '';
    if (kind === '1') {
      // 1 XY sub mH mI mW hH hI path
      const f = entry.split(' ');
      xy = f[1] || '';
      filePath = f.slice(8).join(' ');
    } else if (kind === '2') {
      // 2 XY sub mH mI mW hH hI Xscore path   (the original path follows as its own NUL field)
      const f = entry.split(' ');
      xy = f[1] || '';
      filePath = f.slice(9).join(' ');
      i++;
    } else if (kind === 'u') {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const f = entry.split(' ');
      xy = f[1] || '';
      filePath = f.slice(10).join(' ');
    } else if (kind === '?') {
      xy = '??';
      filePath = entry.slice(2);
    } else {
      continue; // '!' ignored files
    }
    if (!filePath || changedFiles.length >= MAX_GIT_CHANGED_FILES) continue;
    const indexStatus = !xy[0] || xy[0] === '.' ? ' ' : xy[0];
    const workStatus = !xy[1] || xy[1] === '.' ? ' ' : xy[1];
    changedFiles.push({
      status: (workStatus !== ' ' ? workStatus : indexStatus).trim() || '?',
      path: filePath,
      staged: indexStatus !== ' ' && indexStatus !== '?',
    });
  }
  return { branch, oid, upstream, ahead, behind, changedFiles };
}

export function normalizeFsPathForCompare(p: string): string {
  try {
    return fs.realpathSync.native(p).replace(/\\/g, '/').toLowerCase();
  } catch {
    return p.replace(/\\/g, '/').toLowerCase();
  }
}

function parseWorktreeList(wtOut: string, projectPath: string): GitWorktreeInfo[] {
  const worktrees: GitWorktreeInfo[] = [];
  const blocks = wtOut.trim().split(/\r?\n\r?\n/);
  const normCurrent = normalizeFsPathForCompare(projectPath);
  for (const block of blocks) {
    if (!block.trim()) continue;
    let wtPath = '';
    let head = '';
    let branch = '(detached)';
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) wtPath = line.slice(9).trim();
      else if (line.startsWith('HEAD ')) head = line.slice(5, 12).trim();
      else if (line.startsWith('branch ')) branch = line.slice(7).replace('refs/heads/', '').trim();
    }
    if (wtPath) {
      worktrees.push({
        path: wtPath,
        branch,
        head,
        isCurrent: normalizeFsPathForCompare(wtPath) === normCurrent,
      });
    }
  }
  return worktrees;
}

async function detectLocalDefaultBranch(cwd: string): Promise<string | undefined> {
  // Single `for-each-ref` call replaces up to 5 sequential `symbolic-ref` / `rev-parse` spawns.
  const out = await runGit(cwd, [
    'for-each-ref',
    '--format=%(refname)\t%(symref:short)',
    'refs/remotes/origin/HEAD',
    'refs/remotes/origin/main',
    'refs/remotes/origin/master',
    'refs/heads/main',
    'refs/heads/master',
  ]).catch(() => '');
  if (!out.trim()) return undefined;
  const refs = new Map<string, string>();
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    const ref = tab === -1 ? line.trim() : line.slice(0, tab).trim();
    const sym = tab === -1 ? '' : line.slice(tab + 1).trim();
    if (ref) refs.set(ref, sym);
  }
  const originHeadSym = refs.get('refs/remotes/origin/HEAD');
  if (originHeadSym) return originHeadSym.replace(/^origin\//, '');
  if (refs.has('refs/remotes/origin/main')) return 'main';
  if (refs.has('refs/remotes/origin/master')) return 'master';
  if (refs.has('refs/heads/main')) return 'main';
  if (refs.has('refs/heads/master')) return 'master';
  return undefined;
}

const EMPTY_GIT_INFO: GitInfo = {
  isRepo: false,
  branch: '',
  headShort: '',
  worktrees: [],
  changedFiles: [],
  recentCommits: [],
};

const gitInfoInflight = new Map<string, Promise<GitInfo>>();
const gitTimeoutBackoff = new Map<string, { until: number; count: number }>();
const GIT_TIMEOUT_BACKOFF_INITIAL_MS = 15_000;
const GIT_TIMEOUT_BACKOFF_MAX_MS = 60_000;

function isGitTimeoutError(err: unknown): boolean {
  const e = err as { killed?: boolean; signal?: string; code?: string } | null;
  return Boolean(e && (e.killed || e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM'));
}

/**
 * Inspects local repository / worktree state with zero network calls.
 * Coalesces concurrent polls per folder and backs off briefly after a hung/timed-out drive.
 */
export function getGitInfo(projectPath: string): Promise<GitInfo> {
  const key = path.resolve(projectPath).toLowerCase();
  const backoff = gitTimeoutBackoff.get(key);
  if (backoff && Date.now() < backoff.until) {
    return Promise.resolve({ ...EMPTY_GIT_INFO, worktrees: [], changedFiles: [], recentCommits: [] });
  }
  const pending = gitInfoInflight.get(key);
  if (pending) return pending;
  const job = computeGitInfo(projectPath, key).finally(() => gitInfoInflight.delete(key));
  gitInfoInflight.set(key, job);
  return job;
}

async function computeGitInfo(projectPath: string, key: string): Promise<GitInfo> {
  try {
    const [statusOut, logOut, wtOut, originUrlOut, dirsOut, defaultBranch] = await Promise.all([
      runGit(projectPath, ['status', '--porcelain=v2', '--branch', '-z']),
      runGit(projectPath, ['log', '-n', '8', '--no-show-signature', '--pretty=format:%h\t%s\t%cr']).catch(() => ''),
      runGit(projectPath, ['worktree', 'list', '--porcelain']).catch(() => ''),
      runGit(projectPath, ['remote', 'get-url', 'origin']).catch(() => ''),
      runGit(projectPath, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']).catch(() => ''),
      detectLocalDefaultBranch(projectPath),
    ]);
    gitTimeoutBackoff.delete(key);

    const [gitDirOut = '', commonDirOut = ''] = dirsOut.trim().split(/\r?\n/);

    const { branch, oid, upstream, ahead, behind, changedFiles } = parseStatusV2(statusOut);

    const recentCommits: GitCommitInfo[] = logOut
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [hash, subject, relativeTime] = line.split('\t');
        return { hash: hash || '', subject: subject || '', relativeTime: relativeTime || '' };
      });

    const resolvedBranch = !branch || branch === '(detached)' ? 'HEAD' : branch;
    const remoteUrl = sanitizeRemoteUrl(originUrlOut);
    const hasRemote = Boolean(remoteUrl);
    const normGitDir = gitDirOut.trim().replace(/\\/g, '/').toLowerCase();
    const normCommonDir = commonDirOut.trim().replace(/\\/g, '/').toLowerCase();
    const isWorktree = Boolean(normGitDir && normCommonDir && normGitDir !== normCommonDir);
    const worktreeName = isWorktree ? path.basename(path.resolve(projectPath)) : undefined;

    let commitsAheadOfBase: number | undefined;
    if (defaultBranch && resolvedBranch !== 'HEAD' && resolvedBranch !== defaultBranch) {
      const baseRef = hasRemote
        ? await runGit(projectPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${defaultBranch}^{commit}`])
            .then(() => `refs/remotes/origin/${defaultBranch}`)
            .catch(() => `refs/heads/${defaultBranch}`)
        : `refs/heads/${defaultBranch}`;
      const countOut = await runGit(projectPath, ['rev-list', '--count', `${baseRef}..HEAD`]).catch(() => '');
      const parsedCount = Number.parseInt(countOut.trim(), 10);
      if (Number.isFinite(parsedCount)) commitsAheadOfBase = parsedCount;
    }

    return {
      isRepo: true,
      // A detached HEAD is reported as 'HEAD' (what `rev-parse --abbrev-ref` used to say).
      branch: resolvedBranch,
      headShort: recentCommits[0]?.hash || (oid && oid !== '(initial)' ? oid.slice(0, 7) : ''),
      ...(oid && oid !== '(initial)' ? { headFull: oid } : {}),
      cwd: path.resolve(projectPath),
      isWorktree,
      ...(worktreeName ? { worktreeName } : {}),
      ...(upstream ? { upstream } : {}),
      ...(hasRemote ? { remoteName: 'origin', remoteUrl } : {}),
      ...(defaultBranch ? { defaultBranch } : {}),
      isProtectedBranch: isProtectedBranch(resolvedBranch, defaultBranch),
      hasRemote,
      ...(commitsAheadOfBase !== undefined ? { commitsAheadOfBase } : {}),
      ahead,
      behind,
      worktrees: parseWorktreeList(wtOut, projectPath),
      changedFiles,
      recentCommits,
    };
  } catch (err) {
    if (isGitTimeoutError(err)) {
      const prev = gitTimeoutBackoff.get(key);
      const count = (prev?.count ?? 0) + 1;
      const delay = Math.min(GIT_TIMEOUT_BACKOFF_MAX_MS, GIT_TIMEOUT_BACKOFF_INITIAL_MS * 2 ** (count - 1));
      gitTimeoutBackoff.set(key, { until: Date.now() + delay, count });
    }
    return { isRepo: false, branch: '', headShort: '', worktrees: [], changedFiles: [], recentCommits: [] };
  }
}

/**
 * Lists existing directories for git worktrees associated with `projectPath` (including
 * `.claude/worktrees/*` checkouts created mid-chat). Used as a fast fallback when resolving
 * relative file paths that don't exist in the main checkout.
 */
export async function listGitWorktreePaths(projectPath: string): Promise<string[]> {
  if (!projectPath || !fs.existsSync(projectPath)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const addDir = (raw: string) => {
    const resolved = path.resolve(raw);
    const key = resolved.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) return;
    try {
      if (!fs.statSync(resolved).isDirectory()) return;
    } catch {
      return;
    }
    seen.add(key);
    out.push(resolved);
  };

  try {
    const wtOut = await runGit(projectPath, ['worktree', 'list', '--porcelain']);
    for (const line of wtOut.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        const wtPath = line.slice(9).trim();
        if (wtPath) addDir(wtPath);
      }
    }
  } catch {
    // Not a git repo or git unavailable; fall through to .claude/worktrees scan
  }

  const claudeWtRoot = path.join(projectPath, '.claude', 'worktrees');
  try {
    const entries = await fsp.readdir(claudeWtRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) addDir(path.join(claudeWtRoot, entry.name));
    }
  } catch {
    // No .claude/worktrees directory
  }

  return out;
}

export async function getGitDiff(projectPath: string, filePath?: string): Promise<string> {
  try {
    const args = filePath ? ['diff', 'HEAD', '--', filePath] : ['diff', 'HEAD'];
    const diff = await runGit(projectPath, args);
    if (diff.trim()) return diff.slice(0, 60_000);
    // Fallback for untracked / initial repo diff
    const fallback = await runGit(projectPath, filePath ? ['diff', '--', filePath] : ['diff']);
    return fallback.slice(0, 60_000) || '(No textual diff — file may be untracked or binary.)';
  } catch (err) {
    return `Unable to read diff: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function runGitWrite(cwd: string, args: string[], timeoutMs = 60_000): Promise<string> {
  // Preserve repository hooks (never pass --no-verify or override core.hooksPath).
  const { stdout } = await execFileAsync('git', [...SAFE_GIT_PREFIX, ...args], {
    cwd,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  return stdout;
}

export async function gitCommit(projectPath: string, message: string): Promise<{ ok: boolean; output: string }> {
  const clean = message.trim();
  if (!clean) return { ok: false, output: 'Commit message cannot be empty.' };
  try {
    await runGitWrite(projectPath, ['add', '-A']);
    const out = await runGitWrite(projectPath, ['commit', '-m', clean]);
    return { ok: true, output: sanitizeGitOutput(out) };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const detail = sanitizeGitOutput([e.stderr, e.stdout, e.message].filter(Boolean).join('\n'));
    return { ok: false, output: detail || 'Git commit failed.' };
  }
}

export async function buildHandoffPrompt(
  projectPath: string,
  fromSession: Session,
  extraNotes?: string
): Promise<string> {
  const git = await getGitInfo(projectPath);
  const recentMessages = fromSession.messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .slice(-6)
    .map((m) => `### ${m.role === 'user' ? 'User' : `Assistant (${m.provider || fromSession.provider})`}\n${m.content.slice(0, 1200)}`)
    .join('\n\n');

  const lines: string[] = [
    `# Context Handoff from "${fromSession.title}" (${fromSession.provider} / ${fromSession.model})`,
    '',
    'Please read `CLAUDE.md` (and any `HANDOFF.md` if present) in this workspace first to match existing architecture and conventions.',
    '',
  ];

  if (git.isRepo) {
    lines.push(`## Git State`);
    lines.push(`- Branch: \`${git.branch}\` (${git.headShort})`);
    if (git.recentCommits.length > 0) {
      lines.push(`- Recent commits:`);
      for (const c of git.recentCommits.slice(0, 5)) {
        lines.push(`  - \`${c.hash}\` ${c.subject} (${c.relativeTime})`);
      }
    }
    if (git.changedFiles.length > 0) {
      lines.push(`- Uncommitted changes (${git.changedFiles.length} files):`);
      for (const f of git.changedFiles.slice(0, 15)) {
        lines.push(`  - \`[${f.status}]\` ${f.path}`);
      }
    }
    lines.push('');
  }

  if (recentMessages) {
    lines.push('## Recent Thread Context');
    lines.push(recentMessages);
    lines.push('');
  }

  if (extraNotes?.trim()) {
    lines.push('## User Handoff Instructions');
    lines.push(extraNotes.trim());
    lines.push('');
  } else {
    lines.push('## Next Step');
    lines.push('Confirm you have reviewed the current repo state and summarize where we should pick up next.');
  }

  return lines.join('\n');
}

/** Most untracked files whose size and line count a turn snapshot reads. */
const MAX_UNTRACKED_SCAN = 500;

export interface GitFileStatEntry {
  added: number;
  deleted: number;
  mtimeMs: number;
}

export async function snapshotGitNumstat(projectPath: string): Promise<Map<string, GitFileStatEntry> | null> {
  try {
    // No separate rev-parse: outside a work tree both reads below fail, which is the "not a repo" answer.
    let failures = 0;
    const [numstatOut, untrackedOut] = await Promise.all([
      runGit(projectPath, ['diff', 'HEAD', '--numstat']).catch(() =>
        runGit(projectPath, ['diff', '--numstat']).catch(() => {
          failures++;
          return '';
        })
      ),
      runGit(projectPath, ['ls-files', '--others', '--exclude-standard']).catch(() => {
        failures++;
        return '';
      }),
    ]);
    if (failures >= 2) return null;

    const map = new Map<string, GitFileStatEntry>();
    const tracked: { added: number; deleted: number; rel: string }[] = [];
    for (const line of numstatOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const added = parts[0] === '-' ? 0 : parseInt(parts[0], 10) || 0;
      const deleted = parts[1] === '-' ? 0 : parseInt(parts[1], 10) || 0;
      const rel = parts.slice(2).join('\t').trim();
      tracked.push({ added, deleted, rel });
    }
    const trackedStats = await mapLimit(tracked, 8, async (t) => {
      try {
        return (await fsp.stat(path.join(projectPath, t.rel))).mtimeMs;
      } catch {
        return 0; // deleted file
      }
    });
    tracked.forEach((t, i) => map.set(t.rel, { added: t.added, deleted: t.deleted, mtimeMs: trackedStats[i] }));

    const untracked: string[] = [];
    for (const line of untrackedOut.split(/\r?\n/)) {
      const rel = line.trim();
      if (!rel || map.has(rel)) continue;
      // A huge untracked tree (build output, a vendored folder) would otherwise be stat'd and read file by
      // file on every turn; past the cap the per-turn diff just misses those files.
      if (untracked.length >= MAX_UNTRACKED_SCAN) break;
      untracked.push(rel);
    }
    const untrackedStats = await mapLimit(untracked, 8, (rel) => statUntracked(path.join(projectPath, rel)));
    untracked.forEach((rel, i) => {
      const r = untrackedStats[i];
      map.set(rel, { added: r ? r.added : 0, deleted: 0, mtimeMs: r ? r.mtimeMs : 0 });
    });
    return map;
  } catch {
    return null;
  }
}

export async function computeTurnDiff(
  projectPath: string,
  before: Map<string, GitFileStatEntry> | null
): Promise<TurnDiffSummary | undefined> {
  if (!before) return undefined;
  const after = await snapshotGitNumstat(projectPath);
  if (!after) return undefined;

  const files: TurnFileDiff[] = [];
  for (const [rel, cur] of after.entries()) {
    const prev = before.get(rel);
    if (!prev) {
      files.push({ path: rel, added: cur.added, deleted: cur.deleted });
    } else if (cur.added !== prev.added || cur.deleted !== prev.deleted || cur.mtimeMs !== prev.mtimeMs) {
      const dAdd = Math.max(0, cur.added - prev.added);
      const dDel = Math.max(0, cur.deleted - prev.deleted);
      files.push({
        path: rel,
        added: dAdd || cur.added,
        deleted: dDel || cur.deleted,
      });
    }
  }

  if (files.length === 0) return undefined;
  files.sort((a, b) => b.added + b.deleted - (a.added + a.deleted));
  const totalAdded = files.reduce((s, f) => s + f.added, 0);
  const totalDeleted = files.reduce((s, f) => s + f.deleted, 0);
  return { files: files.slice(0, 60), totalAdded, totalDeleted };
}

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-electron',
  'release',
  'build',
  '.next',
  '.cache',
  'Library',
  'Temp',
  'Obj',
  'obj',
  'bin',
  '__pycache__',
  '.venv',
  'venv',
]);

export async function listProjectFiles(projectPath: string): Promise<string[]> {
  if (!projectPath || !fs.existsSync(projectPath)) return [];
  try {
    const inside = (await runGit(projectPath, ['rev-parse', '--is-inside-work-tree'])).trim();
    if (inside === 'true') {
      const out = await runGit(projectPath, ['ls-files', '--cached', '--others', '--exclude-standard']);
      const files = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .filter((f) => !f.startsWith('release/') && !f.startsWith('node_modules/'));
      return files.slice(0, 4000);
    }
  } catch {
    // fallback to fs walk
  }

  const results: string[] = [];
  const walk = (dir: string, relBase: string, depth: number) => {
    if (depth > 6 || results.length >= 2500) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= 2500) break;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), relBase ? `${relBase}/${entry.name}` : entry.name, depth + 1);
      } else if (entry.isFile()) {
        results.push(relBase ? `${relBase}/${entry.name}` : entry.name);
      }
    }
  };
  walk(projectPath, '', 0);
  return results;
}

/**
 * Shared file-descriptor semaphore across all concurrent skill/plugin discoveries
 * (adapted from T3 Code PR #65996, MIT License) so parallel session startups never exhaust
 * OS file descriptors and silently drop skills.
 */
const DISCOVERY_CONCURRENCY = 16;
const DISCOVERY_MAX_OPEN_FILES = 64;
let discoveryOpenFiles = 0;
const discoveryOpenWaiters: (() => void)[] = [];

async function withDiscoveryPermit<T>(fn: () => Promise<T>): Promise<T> {
  if (discoveryOpenFiles >= DISCOVERY_MAX_OPEN_FILES) {
    await new Promise<void>((resolve) => discoveryOpenWaiters.push(resolve));
  }
  discoveryOpenFiles++;
  try {
    return await fn();
  } finally {
    discoveryOpenFiles--;
    const next = discoveryOpenWaiters.shift();
    if (next) next();
  }
}

const SKILL_FILE_CACHE_MAX = 2000;
const skillFileCache = new Map<string, { mtimeMs: number; size: number; raw: string }>();

function cacheSkillFile(key: string, mtimeMs: number, size: number, raw: string): void {
  skillFileCache.delete(key);
  skillFileCache.set(key, { mtimeMs, size, raw });
  if (skillFileCache.size > SKILL_FILE_CACHE_MAX) {
    const oldest = skillFileCache.keys().next().value;
    if (oldest !== undefined) skillFileCache.delete(oldest);
  }
}

function readCachedTextSync(filePath: string): string | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    const key = filePath.toLowerCase();
    const hit = skillFileCache.get(key);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      skillFileCache.delete(key);
      skillFileCache.set(key, hit);
      return hit.raw;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    cacheSkillFile(key, st.mtimeMs, st.size, raw);
    return raw;
  } catch {
    return null;
  }
}

async function readCachedTextAsync(filePath: string): Promise<string | null> {
  return withDiscoveryPermit(async () => {
    try {
      const st = await fsp.stat(filePath);
      if (!st.isFile()) return null;
      const key = filePath.toLowerCase();
      const hit = skillFileCache.get(key);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        skillFileCache.delete(key);
        skillFileCache.set(key, hit);
        return hit.raw;
      }
      const raw = await fsp.readFile(filePath, 'utf8');
      cacheSkillFile(key, st.mtimeMs, st.size, raw);
      return raw;
    } catch {
      return null;
    }
  });
}

async function readDirEntriesAsync(dir: string): Promise<fs.Dirent[]> {
  return withDiscoveryPermit(async () => {
    try {
      return await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  });
}

/** Clears the skill/command stat-mtime file cache (useful in unit tests and benchmarks). */
export function clearSkillDiscoveryCache(): void {
  skillFileCache.clear();
}

function parseFrontmatterField(raw: string, field: string): string | undefined {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!fm) return undefined;
  const re = new RegExp(`^${field}\\s*:\\s*(.+)$`, 'mi');
  const m = re.exec(fm[1]);
  if (!m) return undefined;
  return m[1].trim().replace(/^["']|["']$/g, '');
}

function extractSkillDescription(raw: string, fallback: string): string {
  return (
    parseFrontmatterField(raw, 'description') ||
    raw
      .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, '').trim())
      .find(Boolean) ||
    fallback
  ).slice(0, 120);
}

interface SkillRootSpec {
  readonly dir: string;
  readonly source: string;
  readonly descendSynced?: boolean;
  readonly prefix?: string;
}

interface InstalledPluginRecord {
  installPath?: unknown;
  projectPath?: unknown;
  scope?: unknown;
}

interface PluginManifestData {
  name?: unknown;
  skills?: unknown;
}

/**
 * Discovers installed Claude plugin skill roots in parallel from `~/.claude/plugins/installed_plugins.json`
 * and any local plugin directories under `~/.claude/plugins` / `<project>/.claude/plugins`.
 */
async function discoverPluginSkillRootsAsync(
  home: string,
  projectPath?: string
): Promise<SkillRootSpec[]> {
  const roots: SkillRootSpec[] = [];
  const seenDirs = new Set<string>();
  const addRoot = (spec: SkillRootSpec) => {
    const key = `${path.resolve(spec.dir).toLowerCase()}\u0000${spec.prefix ?? ''}`;
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    roots.push(spec);
  };

  const isUncPathLike = (p: string) => /^[\\/]{2}/.test(p.trim());
  const resolveConfinedSkillDir = (baseDir: string, candidate: string): string | null => {
    const trimmed = candidate.trim();
    if (!trimmed || isUncPathLike(trimmed)) return null;
    const baseResolved = path.resolve(baseDir);
    const resolved = path.resolve(baseResolved, trimmed);
    if (isUncPathLike(resolved)) return null;
    const relCheck = path.relative(baseResolved, resolved);
    if (relCheck === '..' || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
      return null;
    }
    return resolved;
  };

  const pluginsDir = path.join(home, '.claude', 'plugins');
  const installedRaw = await readCachedTextAsync(path.join(pluginsDir, 'installed_plugins.json'));
  const resolvedProject = projectPath ? path.resolve(projectPath).toLowerCase() : undefined;

  if (installedRaw) {
    try {
      const parsed = JSON.parse(installedRaw) as { plugins?: Record<string, unknown> };
      const entries = Object.entries(parsed?.plugins ?? {}).sort(([a], [b]) => a.localeCompare(b));
      const pluginRootsList = await mapLimit(entries, DISCOVERY_CONCURRENCY, async ([key, rawRecords]) => {
        if (!Array.isArray(rawRecords)) return [] as SkillRootSpec[];
        const applicable = (rawRecords as InstalledPluginRecord[]).filter((r) => {
          if (!r || typeof r.installPath !== 'string' || !r.installPath.trim()) return false;
          if (isUncPathLike(r.installPath)) return false;
          if (r.scope === 'project' && typeof r.projectPath === 'string') {
            return resolvedProject !== undefined && path.resolve(r.projectPath).toLowerCase() === resolvedProject;
          }
          return true;
        });
        const install = applicable[0];
        if (!install || typeof install.installPath !== 'string' || isUncPathLike(install.installPath)) {
          return [] as SkillRootSpec[];
        }
        const installPath = path.resolve(projectPath ?? home, install.installPath);
        if (isUncPathLike(installPath)) return [] as SkillRootSpec[];
        const manifestRaw = await readCachedTextAsync(path.join(installPath, '.claude-plugin', 'plugin.json'));
        let manifest: PluginManifestData | undefined;
        if (manifestRaw) {
          try {
            manifest = JSON.parse(manifestRaw) as PluginManifestData;
          } catch {
            // ignore malformed plugin manifest
          }
        }
        const prefix =
          typeof manifest?.name === 'string' && manifest.name.trim()
            ? manifest.name.trim()
            : key.split('@')[0]?.trim() || undefined;
        if (!prefix) return [] as SkillRootSpec[];

        const out: SkillRootSpec[] = [];
        const declaredSkills = Array.isArray(manifest?.skills)
          ? manifest.skills.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : [];
        if (declaredSkills.length > 0) {
          for (const rel of declaredSkills) {
            const safeDir = resolveConfinedSkillDir(installPath, rel);
            if (safeDir) out.push({ dir: safeDir, source: 'plugin', prefix });
          }
        } else {
          out.push({ dir: path.join(installPath, 'skills'), source: 'plugin', prefix });
          out.push({ dir: installPath, source: 'plugin', prefix });
        }
        return out;
      });
      for (const batch of pluginRootsList) {
        for (const r of batch) addRoot(r);
      }
    } catch {
      // ignore malformed installed_plugins.json
    }
  }

  // Also scan any direct plugin folders in `<project>/.claude/plugins` (e.g. unpacked local plugins).
  if (projectPath && !isUncPathLike(projectPath)) {
    const projectPluginsDir = path.join(projectPath, '.claude', 'plugins');
    const entries = await readDirEntriesAsync(projectPluginsDir);
    const dirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));
    const localPluginRoots = await mapLimit(dirs, DISCOVERY_CONCURRENCY, async (entry) => {
      const pluginPath = path.join(projectPluginsDir, entry.name);
      const manifestRaw = await readCachedTextAsync(path.join(pluginPath, '.claude-plugin', 'plugin.json'));
      let prefix = entry.name;
      let declaredSkills: string[] = [];
      if (manifestRaw) {
        try {
          const manifest = JSON.parse(manifestRaw) as PluginManifestData;
          if (typeof manifest.name === 'string' && manifest.name.trim()) prefix = manifest.name.trim();
          if (Array.isArray(manifest.skills)) {
            declaredSkills = manifest.skills.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
          }
        } catch {
          // ignore
        }
      }
      if (declaredSkills.length > 0) {
        const safeRoots: SkillRootSpec[] = [];
        for (const rel of declaredSkills) {
          const safeDir = resolveConfinedSkillDir(pluginPath, rel);
          if (safeDir) safeRoots.push({ dir: safeDir, source: 'plugin', prefix });
        }
        return safeRoots;
      }
      return [{ dir: path.join(pluginPath, 'skills'), source: 'plugin', prefix }];
    });
    for (const batch of localPluginRoots) {
      for (const r of batch) addRoot(r);
    }
  }

  return roots;
}

export function listProjectCommands(projectPath?: string): ProjectCommandItem[] {
  const results: ProjectCommandItem[] = [];
  const seen = new Set<string>();
  const home = os.homedir();

  const scanCommandsDir = (baseDir: string, source: 'project' | 'user') => {
    if (!fs.existsSync(baseDir)) return;
    const walk = (dir: string, prefix: string, depth: number) => {
      if (depth > 3) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name === '.trash') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, prefix ? `${prefix}:${entry.name}` : entry.name, depth + 1);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          const base = entry.name.replace(/\.md$/i, '');
          const name = prefix ? `${prefix}:${base}` : base;
          if (seen.has(name.toLowerCase())) continue;
          seen.add(name.toLowerCase());
          const raw = readCachedTextSync(full);
          if (raw === null) continue;
          const fmDesc = parseFrontmatterField(raw, 'description');
          const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
          const firstLine =
            fmDesc ||
            body
              .split(/\r?\n/)
              .map((l) => l.replace(/^#+\s*/, '').trim())
              .find(Boolean) ||
            'Custom slash command';
          results.push({
            name,
            description: firstLine.slice(0, 120),
            source,
            content: body.slice(0, 20_000),
          });
        }
      }
    };
    walk(baseDir, '', 0);
  };

  // Claude Code also exposes skills (SKILL.md) as /slash commands (e.g. /prompt, /next, /playtest)
  const scanSkillCommandsDir = (baseDir: string, source: 'project' | 'user', descendSynced = false) => {
    if (!fs.existsSync(baseDir)) return;
    const readSkillFolder = (folderPath: string, fallbackName: string) => {
      const skillFile = path.join(folderPath, 'SKILL.md');
      const raw = readCachedTextSync(skillFile);
      if (raw === null) return;
      const name = (parseFrontmatterField(raw, 'name') || fallbackName).trim();
      if (!name || seen.has(name.toLowerCase())) return;
      seen.add(name.toLowerCase());
      const fmDesc = parseFrontmatterField(raw, 'description');
      const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
      const firstLine =
        fmDesc ||
        body
          .split(/\r?\n/)
          .map((l) => l.replace(/^#+\s*/, '').trim())
          .find(Boolean) ||
        'Claude Code skill command';
      results.push({
        name,
        description: firstLine.slice(0, 120),
        source,
        content: body.slice(0, 20_000),
      });
    };

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.trash' || entry.name === 'synced') continue;
      readSkillFolder(path.join(baseDir, entry.name), entry.name);
    }
    if (descendSynced) {
      const syncedDir = path.join(baseDir, 'synced');
      if (fs.existsSync(syncedDir)) {
        try {
          for (const bucket of fs.readdirSync(syncedDir, { withFileTypes: true })) {
            if (!bucket.isDirectory() || bucket.name.startsWith('.')) continue;
            const bucketPath = path.join(syncedDir, bucket.name);
            for (const sk of fs.readdirSync(bucketPath, { withFileTypes: true })) {
              if (!sk.isDirectory() || sk.name.startsWith('.')) continue;
              readSkillFolder(path.join(bucketPath, sk.name), sk.name);
            }
          }
        } catch {
          // ignore
        }
      }
    }
  };

  if (projectPath) {
    scanCommandsDir(path.join(projectPath, '.claude', 'commands'), 'project');
    scanSkillCommandsDir(path.join(projectPath, '.claude', 'skills'), 'project');
  }
  scanCommandsDir(path.join(home, '.claude', 'commands'), 'user');
  scanSkillCommandsDir(path.join(home, '.claude', 'skills'), 'user', true);
  return results;
}

/**
 * Parallelized async slash-command & skill-command discovery using bounded concurrent reads and
 * the shared stat-mtime cache. Applies results in the same precedence order as `listProjectCommands`.
 */
export async function listProjectCommandsAsync(
  projectPath?: string,
  opts?: { homeDir?: string }
): Promise<ProjectCommandItem[]> {
  const home = opts?.homeDir ?? os.homedir();
  interface CandidateFile {
    kind: 'command' | 'skill';
    filePath: string;
    fallbackName: string;
    source: 'project' | 'user';
  }

  const walkCommandsAsync = async (
    baseDir: string,
    source: 'project' | 'user'
  ): Promise<CandidateFile[]> => {
    const out: CandidateFile[] = [];
    const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
      if (depth > 3) return;
      const entries = (await readDirEntriesAsync(dir)).sort((a, b) => a.name.localeCompare(b.name));
      const subdirs: Promise<CandidateFile[]>[] = [];
      for (const entry of entries) {
        if (entry.name === '.trash') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const nextPrefix = prefix ? `${prefix}:${entry.name}` : entry.name;
          subdirs.push(
            (async () => {
              const nested: CandidateFile[] = [];
              const collect = async (d: string, p: string, dp: number) => {
                if (dp > 3) return;
                const es = (await readDirEntriesAsync(d)).sort((a, b) => a.name.localeCompare(b.name));
                for (const e of es) {
                  if (e.name === '.trash') continue;
                  const f = path.join(d, e.name);
                  if (e.isDirectory()) await collect(f, `${p}:${e.name}`, dp + 1);
                  else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) {
                    nested.push({
                      kind: 'command',
                      filePath: f,
                      fallbackName: `${p}:${e.name.replace(/\.md$/i, '')}`,
                      source,
                    });
                  }
                }
              };
              await collect(full, nextPrefix, depth + 1);
              return nested;
            })()
          );
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          const base = entry.name.replace(/\.md$/i, '');
          out.push({
            kind: 'command',
            filePath: full,
            fallbackName: prefix ? `${prefix}:${base}` : base,
            source,
          });
        }
      }
      const nestedBatches = await Promise.all(subdirs);
      for (const b of nestedBatches) out.push(...b);
    };
    await walk(baseDir, '', 0);
    return out;
  };

  const listSkillCandidatesAsync = async (
    baseDir: string,
    source: 'project' | 'user',
    descendSynced = false
  ): Promise<CandidateFile[]> => {
    const entries = (await readDirEntriesAsync(baseDir)).sort((a, b) => a.name.localeCompare(b.name));
    const out: CandidateFile[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.trash' || entry.name === 'synced') continue;
      out.push({
        kind: 'skill',
        filePath: path.join(baseDir, entry.name, 'SKILL.md'),
        fallbackName: entry.name,
        source,
      });
    }
    if (descendSynced) {
      const syncedDir = path.join(baseDir, 'synced');
      const buckets = (await readDirEntriesAsync(syncedDir))
        .filter((b) => b.isDirectory() && !b.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name));
      const bucketListings = await mapLimit(buckets, DISCOVERY_CONCURRENCY, async (bucket) => {
        const bucketPath = path.join(syncedDir, bucket.name);
        const skills = (await readDirEntriesAsync(bucketPath))
          .filter((sk) => sk.isDirectory() && !sk.name.startsWith('.'))
          .sort((a, b) => a.name.localeCompare(b.name));
        return skills.map(
          (sk): CandidateFile => ({
            kind: 'skill',
            filePath: path.join(bucketPath, sk.name, 'SKILL.md'),
            fallbackName: sk.name,
            source,
          })
        );
      });
      for (const batch of bucketListings) out.push(...batch);
    }
    return out;
  };

  const batches = await Promise.all([
    projectPath ? walkCommandsAsync(path.join(projectPath, '.claude', 'commands'), 'project') : Promise.resolve([]),
    projectPath ? listSkillCandidatesAsync(path.join(projectPath, '.claude', 'skills'), 'project') : Promise.resolve([]),
    walkCommandsAsync(path.join(home, '.claude', 'commands'), 'user'),
    listSkillCandidatesAsync(path.join(home, '.claude', 'skills'), 'user', true),
  ]);
  const candidates = batches.flat();
  const raws = await mapLimit(candidates, DISCOVERY_CONCURRENCY, (c) => readCachedTextAsync(c.filePath));

  const results: ProjectCommandItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < candidates.length; i++) {
    const raw = raws[i];
    if (raw === null) continue;
    const c = candidates[i];
    const name =
      c.kind === 'skill'
        ? (parseFrontmatterField(raw, 'name') || c.fallbackName).trim()
        : c.fallbackName;
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
    results.push({
      name,
      description: extractSkillDescription(
        raw,
        c.kind === 'skill' ? 'Claude Code skill command' : 'Custom slash command'
      ),
      source: c.source,
      content: body.slice(0, 20_000),
    });
  }
  return results;
}

/**
 * Parallelized async discovery for project, user, Claude plugin, Antigravity, and built-in skills
 * (adapted from T3 Code PR #65996, MIT License). Reads up to 16 directories/files concurrently
 * under a shared 64-FD semaphore with stat-mtime caching, preserving exact precedence order.
 */
export async function listProjectSkillsAsync(
  projectPath?: string,
  opts?: { homeDir?: string }
): Promise<ProjectSkillItem[]> {
  const home = opts?.homeDir ?? os.homedir();
  const pluginRoots = await discoverPluginSkillRootsAsync(home, projectPath);

  const roots: SkillRootSpec[] = [];
  if (projectPath) {
    roots.push(
      { dir: path.join(projectPath, '.claude', 'skills'), source: 'project' },
      { dir: path.join(projectPath, '.gemini', 'skills'), source: 'project' }
    );
  }
  roots.push(
    { dir: path.join(home, '.claude', 'skills'), source: 'claude', descendSynced: true },
    ...pluginRoots,
    { dir: path.join(home, '.gemini', 'antigravity', 'skills'), source: 'antigravity' },
    { dir: path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills'), source: 'builtin' }
  );

  interface SkillCandidate {
    filePath: string;
    fallbackName: string;
    source: string;
    prefix?: string;
    singleSkill?: boolean;
  }

  const rootListings = await mapLimit(roots, DISCOVERY_CONCURRENCY, async (root): Promise<SkillCandidate[]> => {
    const out: SkillCandidate[] = [];
    // Plugin roots can either contain a single SKILL.md directly or subdirectories of skills.
    if (root.prefix) {
      const directSkill = path.join(root.dir, 'SKILL.md');
      const hasDirect = await withDiscoveryPermit(async () => {
        try {
          return (await fsp.stat(directSkill)).isFile();
        } catch {
          return false;
        }
      });
      if (hasDirect) {
        return [
          {
            filePath: directSkill,
            fallbackName: path.basename(root.dir),
            source: root.source,
            prefix: root.prefix,
            singleSkill: true,
          },
        ];
      }
    }

    const entries = (await readDirEntriesAsync(root.dir)).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.trash' || entry.name === 'synced') continue;
      out.push({
        filePath: path.join(root.dir, entry.name, 'SKILL.md'),
        fallbackName: entry.name,
        source: root.source,
        prefix: root.prefix,
      });
    }

    if (root.descendSynced) {
      const syncedDir = path.join(root.dir, 'synced');
      const buckets = (await readDirEntriesAsync(syncedDir))
        .filter((b) => b.isDirectory() && !b.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name));
      const bucketListings = await mapLimit(buckets, DISCOVERY_CONCURRENCY, async (bucket) => {
        const bucketPath = path.join(syncedDir, bucket.name);
        const skills = (await readDirEntriesAsync(bucketPath))
          .filter((sk) => sk.isDirectory() && !sk.name.startsWith('.'))
          .sort((a, b) => a.name.localeCompare(b.name));
        return skills.map(
          (sk): SkillCandidate => ({
            filePath: path.join(bucketPath, sk.name, 'SKILL.md'),
            fallbackName: sk.name,
            source: root.source,
          })
        );
      });
      for (const batch of bucketListings) out.push(...batch);
    }

    return out;
  });

  const candidates = rootListings.flat();
  const raws = await mapLimit(candidates, DISCOVERY_CONCURRENCY, (c) => readCachedTextAsync(c.filePath));

  const results: ProjectSkillItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < candidates.length; i++) {
    const raw = raws[i];
    if (raw === null) continue;
    const c = candidates[i];
    const declaredName = parseFrontmatterField(raw, 'name');
    let name: string;
    if (c.prefix) {
      const base = (c.singleSkill && declaredName ? declaredName : c.fallbackName).trim();
      const unprefixed = base.startsWith(`${c.prefix}:`) ? base.slice(c.prefix.length + 1) : base;
      name = `${c.prefix}:${unprefixed}`;
    } else {
      name = (declaredName || c.fallbackName).trim();
    }
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    results.push({
      name,
      description: extractSkillDescription(raw, 'Local skill'),
      source: c.source,
    });
  }
  return results;
}

/** Synchronous skill discovery kept for callers/tests requiring synchronous results. */
export function listProjectSkillsSync(
  projectPath?: string,
  opts?: { homeDir?: string }
): ProjectSkillItem[] {
  const results: ProjectSkillItem[] = [];
  const seen = new Set<string>();
  const home = opts?.homeDir ?? os.homedir();

  const roots: { dir: string; source: string; descendSynced?: boolean }[] = [];
  if (projectPath) {
    roots.push(
      { dir: path.join(projectPath, '.claude', 'skills'), source: 'project' },
      { dir: path.join(projectPath, '.gemini', 'skills'), source: 'project' }
    );
  }
  roots.push(
    { dir: path.join(home, '.claude', 'skills'), source: 'claude', descendSynced: true },
    { dir: path.join(home, '.gemini', 'antigravity', 'skills'), source: 'antigravity' },
    { dir: path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills'), source: 'builtin' }
  );

  const readSkill = (folderPath: string, fallbackName: string, source: string) => {
    const skillFile = path.join(folderPath, 'SKILL.md');
    const raw = readCachedTextSync(skillFile);
    if (raw === null) return;
    const name = (parseFrontmatterField(raw, 'name') || fallbackName).trim();
    if (!name || seen.has(name.toLowerCase())) return;
    seen.add(name.toLowerCase());
    results.push({ name, description: extractSkillDescription(raw, 'Local skill'), source });
  };

  for (const { dir, source, descendSynced } of roots) {
    if (!fs.existsSync(dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.trash' || entry.name === 'synced') continue;
      readSkill(path.join(dir, entry.name), entry.name, source);
    }
    if (descendSynced) {
      const syncedDir = path.join(dir, 'synced');
      if (fs.existsSync(syncedDir)) {
        try {
          for (const bucket of fs.readdirSync(syncedDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (!bucket.isDirectory() || bucket.name.startsWith('.')) continue;
            const bucketPath = path.join(syncedDir, bucket.name);
            for (const sk of fs.readdirSync(bucketPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
              if (!sk.isDirectory() || sk.name.startsWith('.')) continue;
              readSkill(path.join(bucketPath, sk.name), sk.name, source);
            }
          }
        } catch {
          // ignore
        }
      }
    }
  }
  return results;
}

/** Async entry point used by `ipcMain.handle('project:list-skills', ...)` in `electron/main.ts`. */
export function listProjectSkills(projectPath?: string): Promise<ProjectSkillItem[]> {
  return listProjectSkillsAsync(projectPath);
}
