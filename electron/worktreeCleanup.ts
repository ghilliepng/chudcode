/**
 * Resilient & safe git worktree cleanup for Windows (adapted from MIT-licensed T3 Code PRs
 * #67274 and #67834).
 *
 * Handles:
 *  - Read-only files & directories (including nested `.git/objects` packs and Git LFS lockable files)
 *    without mutating permissions of shared hard-linked originals outside the worktree.
 *  - Symlinks and Windows NTFS directory junctions without ever traversing into or modifying targets.
 *  - Loaded DLLs / `.node` addons / locked files on Windows (`EBUSY` / `EPERM` / `EACCES`):
 *    unlinks hard-linked copies directly when possible, and parks truly locked remnants into a
 *    same-volume `.trash` staging directory so the original worktree path is immediately freed and
 *    git worktree metadata is pruned — without EVER killing any process.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Hardened git flags: never run repo fsmonitor hooks or GPG signature checks during cleanup. */
export const SAFE_WORKTREE_GIT_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false'] as const;

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

export interface WorktreeCleanupFsOps {
  existsSync(p: string): boolean;
  lstatSync(p: string): fs.Stats;
  readdirSync(p: string): string[];
  chmodSync(p: string, mode: number): void;
  unlinkSync(p: string): void;
  rmdirSync(p: string): void;
  rmSync(p: string, opts: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number }): void;
  mkdirSync(p: string, opts?: { recursive?: boolean }): void;
  renameSync(oldPath: string, newPath: string): void;
  realpathSync?(p: string): string;
}

export type WorktreeGitRunner = (cwd: string, args: string[]) => Promise<string>;

export interface RemoveWorktreeOptions {
  /** Main repository root (or any path inside the repository). */
  repoRoot: string;
  /** Target linked worktree directory to remove. */
  worktreePath: string;
  /**
   * Optional active session/process working directories.
   * Refuses removal if any active cwd equals or lies inside `worktreePath`.
   */
  activeCwds?: Iterable<string>;
  /**
   * When provided, verifies `worktreePath` HEAD is an ancestor of this ref
   * (e.g. `'refs/heads/main'` or `'main'`) before modifying anything on disk.
   */
  requireMergedInto?: string;
  /**
   * When provided, verifies `worktreePath` HEAD matches this exact commit SHA
   * before modifying anything on disk.
   */
  expectedHead?: string;
  /**
   * Allow removing a worktree with uncommitted or untracked changes.
   * Defaults to `false` (refuses dirty worktrees).
   */
  allowDirty?: boolean;
  /**
   * When `allowDirty` is false, also pass `--ignored` to `git status --porcelain`.
   * Defaults to `false` so gitignored artifacts (e.g. `.venv`, `node_modules`, ignored nested clones)
   * do not block cleanup of a clean merged worktree.
   */
  checkIgnored?: boolean;
  /**
   * Optional override for the same-volume trash staging directory used when locked files
   * must be parked for deferred cleanup.
   */
  trashDir?: string;
  /** Injectable fs operations for deterministic testing. */
  fsOps?: Partial<WorktreeCleanupFsOps>;
  /** Injectable git runner for deterministic testing. */
  gitRunner?: WorktreeGitRunner;
  /** Platform override for testing (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
}

export type WorktreeSkipReason =
  | 'not-found'
  | 'main-checkout'
  | 'not-a-worktree'
  | 'active-cwd'
  | 'head-mismatch'
  | 'dirty'
  | 'unmerged';

export interface RemoveWorktreeResult {
  /** True when `worktreePath` is no longer present at its original location (deleted or parked). */
  ok: boolean;
  /** True when every file in `worktreePath` was completely deleted (nothing parked in `.trash`). */
  removed: boolean;
  /** Path inside `.trash` holding locked remnants for deferred sweep, when parked. */
  parkedPath?: string;
  /** Set when cleanup was refused by a safety invariant. */
  skippedReason?: WorktreeSkipReason;
  /** Diagnostic message when skipped, parked, or partially failed. */
  warning?: string;
}

export interface SweepTrashResult {
  /** Number of parked trash entries completely removed. */
  removed: number;
  /** Number of parked trash entries that remain locked on disk. */
  remaining: number;
  /** Non-fatal diagnostic warnings encountered during sweep. */
  warnings: string[];
}

interface ParsedWorktreeEntry {
  path: string;
  isMain: boolean;
  bare: boolean;
}

const defaultFsOps: WorktreeCleanupFsOps = {
  existsSync: (p) => fs.existsSync(p),
  lstatSync: (p) => fs.lstatSync(p),
  readdirSync: (p) => fs.readdirSync(p),
  chmodSync: (p, mode) => fs.chmodSync(p, mode),
  unlinkSync: (p) => fs.unlinkSync(p),
  rmdirSync: (p) => fs.rmdirSync(p),
  rmSync: (p, opts) => fs.rmSync(p, opts),
  mkdirSync: (p, opts) => fs.mkdirSync(p, opts),
  renameSync: (oldPath, newPath) => fs.renameSync(oldPath, newPath),
  realpathSync: (p) => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p)),
};

export async function runSafeWorktreeGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...SAFE_WORKTREE_GIT_ARGS, ...args], {
    cwd,
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return String(stdout).trim();
}

function getErrCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null | undefined)?.code;
}

function isEnoent(err: unknown): boolean {
  return getErrCode(err) === 'ENOENT';
}

function isPermOrBusy(err: unknown): boolean {
  const code = getErrCode(err);
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Normalizes a filesystem path for reliable cross-slash and (on Windows) case-insensitive
 * comparison, stripping `\\?\` extended-length prefixes and non-root trailing separators.
 */
export function normalizePathForCompare(rawPath: string, platform: NodeJS.Platform = process.platform): string {
  let resolved = path.resolve(rawPath);
  if (platform === 'win32') {
    if (resolved.startsWith('\\\\?\\UNC\\')) {
      resolved = '\\\\' + resolved.slice(8);
    } else if (resolved.startsWith('\\\\?\\')) {
      resolved = resolved.slice(4);
    }
    resolved = resolved.replace(/\//g, '\\');
    // Strip trailing backslashes except for drive roots like C:\ or UNC root
    while (resolved.length > 3 && resolved.endsWith('\\')) {
      resolved = resolved.slice(0, -1);
    }
    return resolved.toLowerCase();
  }
  while (resolved.length > 1 && resolved.endsWith('/')) {
    resolved = resolved.slice(0, -1);
  }
  return resolved;
}

function canonicalPathForCompare(
  rawPath: string,
  fsOps: WorktreeCleanupFsOps,
  platform: NodeJS.Platform
): string {
  const resolved = path.resolve(rawPath);
  let target = resolved;
  if (fsOps.realpathSync) {
    try {
      target = fsOps.realpathSync(resolved);
    } catch {
      target = resolved;
    }
  }
  return normalizePathForCompare(target, platform);
}

function normalizedEqualOrInside(candidate: string, ancestor: string, platform: NodeJS.Platform): boolean {
  if (candidate === ancestor) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = ancestor.endsWith(sep) ? ancestor : ancestor + sep;
  return candidate.startsWith(prefix);
}

function isPathEqualOrInside(
  candidate: string,
  ancestor: string,
  fsOps: WorktreeCleanupFsOps,
  platform: NodeJS.Platform
): boolean {
  const rawC = normalizePathForCompare(candidate, platform);
  const rawA = normalizePathForCompare(ancestor, platform);
  if (normalizedEqualOrInside(rawC, rawA, platform)) return true;
  const realC = canonicalPathForCompare(candidate, fsOps, platform);
  const realA = canonicalPathForCompare(ancestor, fsOps, platform);
  return normalizedEqualOrInside(realC, realA, platform);
}

function pathsEqual(
  a: string,
  b: string,
  fsOps: WorktreeCleanupFsOps,
  platform: NodeJS.Platform
): boolean {
  if (normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform)) return true;
  return canonicalPathForCompare(a, fsOps, platform) === canonicalPathForCompare(b, fsOps, platform);
}

function parseWorktreeListPorcelain(output: string): ParsedWorktreeEntry[] {
  const entries: ParsedWorktreeEntry[] = [];
  const blocks = output.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    let wtPath = '';
    let bare = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        wtPath = line.slice(9).trim();
      } else if (line.trim() === 'bare') {
        bare = true;
      }
    }
    if (wtPath) {
      entries.push({ path: wtPath, isMain: entries.length === 0, bare });
    }
  }
  return entries;
}

/**
 * Unlinks a symbolic link or Windows NTFS directory junction without ever recursing into or
 * modifying its target.
 */
function unlinkSymlinkOrJunction(
  targetPath: string,
  fsOps: WorktreeCleanupFsOps,
  platform: NodeJS.Platform
): void {
  try {
    fsOps.unlinkSync(targetPath);
  } catch (err) {
    if (isEnoent(err)) return;
    const code = getErrCode(err);
    // Some Windows / Node environments require rmdirSync to remove a directory junction.
    if (platform === 'win32' && (code === 'EPERM' || code === 'EISDIR')) {
      try {
        fsOps.rmdirSync(targetPath);
        return;
      } catch (rmdirErr) {
        if (isEnoent(rmdirErr)) return;
        throw rmdirErr;
      }
    }
    throw err;
  }
}

/**
 * Recursively deletes a directory tree bottom-up while enforcing:
 *  - NEVER follows symlinks or Windows directory junctions (`lstatSync` + `isSymbolicLink()`).
 *  - Unlinks files first before clearing read-only attributes so shared hard-linked originals
 *    (e.g. local git clones or uv/pnpm caches) keep their original permissions (PR #67274 & #67834).
 *  - Clears read-only attributes (`0o666` for non-hard-linked files, `0o777` for dirs) on retry.
 *  - Continues deleting unlocked siblings even if a locked file fails with `EBUSY`/`EPERM`/`EACCES`,
 *    returning the first unremovable error so the caller can park remaining locked files.
 */
function tryRemoveNode(
  targetPath: string,
  fsOps: WorktreeCleanupFsOps,
  platform: NodeJS.Platform
): NodeJS.ErrnoException | null {
  let stat: fs.Stats;
  try {
    stat = fsOps.lstatSync(targetPath);
  } catch (err) {
    if (isEnoent(err)) return null;
    return err as NodeJS.ErrnoException;
  }

  // CRITICAL SAFETY: Never chmod, readdir, or recurse into symlinks or Windows junctions.
  if (stat.isSymbolicLink()) {
    try {
      unlinkSymlinkOrJunction(targetPath, fsOps, platform);
      return null;
    } catch (err) {
      if (isEnoent(err)) return null;
      return err as NodeJS.ErrnoException;
    }
  }

  if (stat.isDirectory()) {
    if ((stat.mode & 0o700) !== 0o700) {
      try {
        fsOps.chmodSync(targetPath, 0o777);
      } catch {
        // Best-effort; readdirSync/rmdirSync below will report if still blocked.
      }
    }

    let entries: string[];
    try {
      entries = fsOps.readdirSync(targetPath);
    } catch (err) {
      if (isEnoent(err)) return null;
      if (isPermOrBusy(err)) {
        try {
          fsOps.chmodSync(targetPath, 0o777);
          entries = fsOps.readdirSync(targetPath);
        } catch (retryErr) {
          if (isEnoent(retryErr)) return null;
          return retryErr as NodeJS.ErrnoException;
        }
      } else {
        return err as NodeJS.ErrnoException;
      }
    }

    let firstErr: NodeJS.ErrnoException | null = null;
    for (const name of entries) {
      const childErr = tryRemoveNode(path.join(targetPath, name), fsOps, platform);
      if (childErr && !firstErr) firstErr = childErr;
    }

    try {
      fsOps.rmdirSync(targetPath);
      return null;
    } catch (err) {
      if (isEnoent(err)) return null;
      if (isPermOrBusy(err)) {
        try {
          fsOps.chmodSync(targetPath, 0o777);
          fsOps.rmdirSync(targetPath);
          return null;
        } catch (retryErr) {
          if (isEnoent(retryErr)) return null;
          return firstErr ?? (retryErr as NodeJS.ErrnoException);
        }
      }
      return firstErr ?? (err as NodeJS.ErrnoException);
    }
  }

  // Regular file (or non-dir/non-symlink entry): try unlink first without chmod so hard-linked
  // files outside the worktree are never mutated.
  try {
    fsOps.unlinkSync(targetPath);
    return null;
  } catch (err) {
    if (isEnoent(err)) return null;
    if (isPermOrBusy(err)) {
      const isSharedHardLink = typeof stat.nlink === 'number' && stat.nlink > 1;
      if (!isSharedHardLink) {
        try {
          fsOps.chmodSync(targetPath, 0o666);
          fsOps.unlinkSync(targetPath);
          return null;
        } catch (retryErr) {
          if (isEnoent(retryErr)) return null;
          return retryErr as NodeJS.ErrnoException;
        }
      }
    }
    return err as NodeJS.ErrnoException;
  }
}

/**
 * Deletes a tree using fast `rmSync` first (with `maxRetries: 0` to avoid multi-second hangs on
 * locked trees), falling back to `tryRemoveNode` on `EPERM`/`EACCES`/`EBUSY` or when Electron's
 * `rmSync` leaves remnants behind (e.g. read-only files, hard-linked loaded libraries, or
 * dangling junctions).
 */
function safeDeleteTree(
  targetPath: string,
  fsOps: WorktreeCleanupFsOps,
  platform: NodeJS.Platform
): NodeJS.ErrnoException | null {
  try {
    // Double-check target itself is not a symlink/junction before rmSync.
    const st = fsOps.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      unlinkSymlinkOrJunction(targetPath, fsOps, platform);
      return null;
    }
  } catch (err) {
    if (isEnoent(err)) return null;
    return err as NodeJS.ErrnoException;
  }

  let rmErr: NodeJS.ErrnoException | null = null;
  try {
    fsOps.rmSync(targetPath, { recursive: true, force: true, maxRetries: 0 });
  } catch (err) {
    if (!isEnoent(err)) {
      rmErr = err as NodeJS.ErrnoException;
    }
  }

  if (!fsOps.existsSync(targetPath)) return null;

  // Fallback: bottom-up symlink-safe removal with read-only clearing & direct unlinkSync.
  const walkErr = tryRemoveNode(targetPath, fsOps, platform);
  if (!fsOps.existsSync(targetPath)) return null;
  return walkErr ?? rmErr;
}

/** Default per-repo staging directory for locked worktree remnants awaiting deferred cleanup. */
export function getWorktreeTrashDir(repoRoot: string): string {
  return path.join(path.resolve(repoRoot), '.claude', 'worktrees', '.trash');
}

function sameVolumeRoot(a: string, b: string, platform: NodeJS.Platform): boolean {
  const rootA = path.parse(path.resolve(a)).root;
  const rootB = path.parse(path.resolve(b)).root;
  return platform === 'win32'
    ? rootA.toLowerCase() === rootB.toLowerCase()
    : rootA === rootB;
}

function makeTrashEntryName(worktreePath: string): string {
  const base = path
    .basename(path.resolve(worktreePath))
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'worktree';
  return `${base}-${Date.now()}-${randomBytes(4).toString('hex')}`;
}

/**
 * Fallback when renaming the worktree directory itself fails (e.g. a directory handle is held),
 * but individual locked files inside it can still be renamed on the same volume.
 */
function parkRemainingFiles(
  sourceRoot: string,
  destRoot: string,
  fsOps: WorktreeCleanupFsOps,
  platform: NodeJS.Platform
): boolean {
  let movedAny = false;
  const walk = (srcDir: string, relDir: string): void => {
    let entries: string[];
    try {
      entries = fsOps.readdirSync(srcDir);
    } catch {
      return;
    }
    for (const name of entries) {
      const srcPath = path.join(srcDir, name);
      const relPath = relDir ? path.join(relDir, name) : name;
      let st: fs.Stats;
      try {
        st = fsOps.lstatSync(srcPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        try {
          unlinkSymlinkOrJunction(srcPath, fsOps, platform);
        } catch {
          // ignore
        }
        continue;
      }
      if (st.isDirectory()) {
        walk(srcPath, relPath);
        try {
          fsOps.rmdirSync(srcPath);
        } catch {
          // leave if non-empty
        }
      } else {
        const destPath = path.join(destRoot, relPath);
        try {
          fsOps.mkdirSync(path.dirname(destPath), { recursive: true });
          fsOps.renameSync(srcPath, destPath);
          movedAny = true;
        } catch {
          // Still locked against rename too.
        }
      }
    }
  };
  walk(sourceRoot, '');
  if (movedAny) {
    tryRemoveNode(sourceRoot, fsOps, platform);
  } else if (fsOps.existsSync(destRoot)) {
    // Nothing could be moved (e.g. FileShare.None lock); clean up empty staging dir.
    safeDeleteTree(destRoot, fsOps, platform);
  }
  return movedAny;
}

/**
 * Safely and resiliently removes a linked git worktree.
 *
 * Enforces all safety invariants BEFORE touching anything on disk:
 *  - Never kills any process.
 *  - Never removes the main repository checkout or any ancestor of it.
 *  - Never removes a non-worktree directory.
 *  - Never removes a worktree in use by `activeCwds` or `process.cwd()`.
 *  - Never removes a dirty worktree (unless `allowDirty: true`) or unmerged worktree
 *    (when `requireMergedInto` is set).
 */
export async function removeWorktreeSafely(opts: RemoveWorktreeOptions): Promise<RemoveWorktreeResult> {
  const platform = opts.platform ?? process.platform;
  const fsOps: WorktreeCleanupFsOps = { ...defaultFsOps, ...opts.fsOps };
  const runGit: WorktreeGitRunner = opts.gitRunner ?? runSafeWorktreeGit;

  const resolvedRepo = path.resolve(opts.repoRoot);
  const resolvedWt = path.resolve(opts.worktreePath);

  if (!fsOps.existsSync(resolvedWt)) {
    return {
      ok: false,
      removed: false,
      skippedReason: 'not-found',
      warning: `Worktree path does not exist: ${resolvedWt}`,
    };
  }

  // Invariant: target cannot be the repoRoot or an ancestor of repoRoot.
  if (isPathEqualOrInside(resolvedRepo, resolvedWt, fsOps, platform)) {
    return {
      ok: false,
      removed: false,
      skippedReason: 'main-checkout',
      warning: `Refused to remove main repository checkout or its ancestor: ${resolvedWt}`,
    };
  }

  // Invariant: a linked worktree has a `.git` pointer FILE, never a `.git` directory.
  const dotGitPath = path.join(resolvedWt, '.git');
  try {
    const dotGitStat = fsOps.lstatSync(dotGitPath);
    if (dotGitStat.isDirectory()) {
      return {
        ok: false,
        removed: false,
        skippedReason: 'main-checkout',
        warning: `Refused to remove main git checkout (.git is a directory): ${resolvedWt}`,
      };
    }
    if (!dotGitStat.isFile()) {
      return {
        ok: false,
        removed: false,
        skippedReason: 'not-a-worktree',
        warning: `Target .git entry is not a linked worktree pointer file: ${resolvedWt}`,
      };
    }
  } catch {
    return {
      ok: false,
      removed: false,
      skippedReason: 'not-a-worktree',
      warning: `Target is not a git worktree (missing .git file): ${resolvedWt}`,
    };
  }

  // Verify repository identity & that target is a registered linked worktree (never the main checkout).
  let mainCheckout = resolvedRepo;
  try {
    const commonDir = await runGit(resolvedRepo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (path.basename(commonDir).toLowerCase() === '.git') {
      mainCheckout = path.dirname(commonDir);
      if (isPathEqualOrInside(mainCheckout, resolvedWt, fsOps, platform)) {
        return {
          ok: false,
          removed: false,
          skippedReason: 'main-checkout',
          warning: `Refused to remove main checkout: ${resolvedWt}`,
        };
      }
    }
  } catch (err) {
    return {
      ok: false,
      removed: false,
      skippedReason: 'not-a-worktree',
      warning: `Unable to verify git common dir for ${resolvedRepo}: ${errorMessage(err)}`,
    };
  }

  try {
    const porcelain = await runGit(resolvedRepo, ['worktree', 'list', '--porcelain']);
    const entries = parseWorktreeListPorcelain(porcelain);
    for (const entry of entries) {
      if (entry.isMain && isPathEqualOrInside(entry.path, resolvedWt, fsOps, platform)) {
        return {
          ok: false,
          removed: false,
          skippedReason: 'main-checkout',
          warning: `Refused to remove main worktree checkout: ${resolvedWt}`,
        };
      }
    }
    const matchedLinked = entries.some(
      (entry) => !entry.isMain && pathsEqual(entry.path, resolvedWt, fsOps, platform)
    );
    if (!matchedLinked) {
      return {
        ok: false,
        removed: false,
        skippedReason: 'not-a-worktree',
        warning: `Target is not a registered linked worktree of ${resolvedRepo}: ${resolvedWt}`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      removed: false,
      skippedReason: 'not-a-worktree',
      warning: `Unable to list git worktrees for ${resolvedRepo}: ${errorMessage(err)}`,
    };
  }

  // Invariant: never remove a worktree in use by an active session/cwd or our own process cwd.
  const cwdsToProtect: string[] = [];
  if (opts.activeCwds) {
    for (const cwd of opts.activeCwds) {
      if (cwd && cwd.trim()) cwdsToProtect.push(cwd);
    }
  }
  try {
    cwdsToProtect.push(process.cwd());
  } catch {
    // ignore if process.cwd() unavailable
  }
  for (const activeCwd of cwdsToProtect) {
    if (isPathEqualOrInside(activeCwd, resolvedWt, fsOps, platform)) {
      return {
        ok: false,
        removed: false,
        skippedReason: 'active-cwd',
        warning: `Refused to remove active worktree in use by: ${activeCwd}`,
      };
    }
  }

  // Invariant: inspect HEAD, dirty status, and merge ancestry BEFORE touching anything on disk.
  const allowDirty = opts.allowDirty === true;
  let head = '';
  if (opts.expectedHead || opts.requireMergedInto || !allowDirty) {
    try {
      head = await runGit(resolvedWt, ['rev-parse', 'HEAD']);
    } catch (err) {
      if (opts.expectedHead) {
        return {
          ok: false,
          removed: false,
          skippedReason: 'head-mismatch',
          warning: `Unable to read worktree HEAD: ${errorMessage(err)}`,
        };
      }
      if (opts.requireMergedInto) {
        return {
          ok: false,
          removed: false,
          skippedReason: 'unmerged',
          warning: `Unable to verify merge status (HEAD unreadable): ${errorMessage(err)}`,
        };
      }
      if (!allowDirty) {
        return {
          ok: false,
          removed: false,
          skippedReason: 'dirty',
          warning: `Unable to inspect worktree HEAD: ${errorMessage(err)}`,
        };
      }
    }
  }

  if (opts.expectedHead && head !== opts.expectedHead) {
    return {
      ok: false,
      removed: false,
      skippedReason: 'head-mismatch',
      warning: `Worktree HEAD (${head.slice(0, 10)}) does not match expected commit (${opts.expectedHead.slice(0, 10)}).`,
    };
  }

  if (!allowDirty) {
    const statusArgs = opts.checkIgnored
      ? ['status', '--porcelain', '--ignored']
      : ['status', '--porcelain'];
    try {
      const statusOut = await runGit(resolvedWt, statusArgs);
      if (statusOut.length > 0) {
        return {
          ok: false,
          removed: false,
          skippedReason: 'dirty',
          warning: 'Refused to remove worktree with uncommitted or untracked changes.',
        };
      }
    } catch (err) {
      return {
        ok: false,
        removed: false,
        skippedReason: 'dirty',
        warning: `Refused to remove worktree (git status failed): ${errorMessage(err)}`,
      };
    }
  }

  if (opts.requireMergedInto) {
    try {
      await runGit(resolvedRepo, ['merge-base', '--is-ancestor', head, opts.requireMergedInto]);
    } catch {
      return {
        ok: false,
        removed: false,
        skippedReason: 'unmerged',
        warning: `Refused to remove worktree: commit ${head.slice(0, 10)} is not merged into ${opts.requireMergedInto}.`,
      };
    }
  }

  // Phase A: Fast path — standard `git worktree remove`.
  // Note: On Windows, `git worktree remove` can exit 0 while leaving behind a directory holding an
  // ignored junction or read-only nested repo, so we always verify `!existsSync(resolvedWt)`.
  let gitRemoveWarning = '';
  try {
    await runGit(resolvedRepo, ['worktree', 'remove', resolvedWt]);
  } catch (err) {
    gitRemoveWarning = errorMessage(err);
  }

  if (!fsOps.existsSync(resolvedWt)) {
    return { ok: true, removed: true };
  }

  // Phase B: Resilient filesystem deletion (read-only files/dirs, nested repos, hard-linked loaded
  // libraries, and symlink/junction-safe traversal).
  const deleteErr = safeDeleteTree(resolvedWt, fsOps, platform);
  if (!fsOps.existsSync(resolvedWt)) {
    await runGit(resolvedRepo, ['worktree', 'prune']).catch(() => '');
    return { ok: true, removed: true };
  }

  // Phase C: Locked remnants remain (e.g. a loaded DLL / `.node` or exclusively open file on Windows).
  // Park the remaining directory or files into a same-volume `.trash` staging directory so the
  // original worktree path is immediately freed and git worktree metadata can be pruned.
  const entryName = makeTrashEntryName(resolvedWt);
  const candidateTrashDirs: string[] = [];
  if (opts.trashDir) {
    candidateTrashDirs.push(path.resolve(opts.trashDir));
  } else {
    const repoTrash = getWorktreeTrashDir(mainCheckout);
    const siblingTrash = path.join(path.dirname(resolvedWt), '.worktree-trash');
    if (sameVolumeRoot(mainCheckout, resolvedWt, platform)) {
      candidateTrashDirs.push(repoTrash);
      if (normalizePathForCompare(siblingTrash, platform) !== normalizePathForCompare(repoTrash, platform)) {
        candidateTrashDirs.push(siblingTrash);
      }
    } else {
      candidateTrashDirs.push(siblingTrash);
    }
  }

  let parkedPath: string | undefined;
  let parkError = '';

  for (const trashDir of candidateTrashDirs) {
    const destPath = path.join(trashDir, entryName);
    try {
      fsOps.mkdirSync(trashDir, { recursive: true });
      fsOps.renameSync(resolvedWt, destPath);
      if (!fsOps.existsSync(resolvedWt)) {
        parkedPath = destPath;
        break;
      }
    } catch (err) {
      parkError = errorMessage(err);
      if (getErrCode(err) === 'EXDEV') {
        continue;
      }
      // Fallback: try moving individual locked files out of resolvedWt into destPath.
      try {
        const moved = parkRemainingFiles(resolvedWt, destPath, fsOps, platform);
        if (moved && !fsOps.existsSync(resolvedWt)) {
          parkedPath = destPath;
          break;
        }
      } catch (fileParkErr) {
        parkError = errorMessage(fileParkErr);
      }
    }
  }

  if (parkedPath && !fsOps.existsSync(resolvedWt)) {
    await runGit(resolvedRepo, ['worktree', 'prune']).catch(() => '');
    const reason = deleteErr ? `${deleteErr.code ?? 'LOCKED'}: ${deleteErr.message}` : gitRemoveWarning || 'locked files';
    return {
      ok: true,
      removed: false,
      parkedPath,
      warning: `Worktree had locked files (${reason}); parked remnants at ${parkedPath} for deferred cleanup.`,
    };
  }

  // If the `.git` pointer file was already deleted during Phase B, prune git metadata best-effort.
  if (!fsOps.existsSync(dotGitPath)) {
    await runGit(resolvedRepo, ['worktree', 'prune']).catch(() => '');
  }

  const detail = [gitRemoveWarning, deleteErr ? errorMessage(deleteErr) : '', parkError]
    .filter(Boolean)
    .join('; ');
  return {
    ok: false,
    removed: false,
    warning: `Failed to remove or park worktree ${resolvedWt}: ${detail || 'unknown error'}`,
  };
}

/**
 * Best-effort deferred sweep of previously parked `.trash` worktree remnants for a repository.
 * Never throws, never kills processes, and never follows symlinks or Windows directory junctions.
 */
export function sweepParkedWorktreeTrash(
  repoRoot: string,
  opts?: {
    trashDir?: string;
    fsOps?: Partial<WorktreeCleanupFsOps>;
    platform?: NodeJS.Platform;
  }
): SweepTrashResult {
  const result: SweepTrashResult = { removed: 0, remaining: 0, warnings: [] };
  if (!repoRoot && !opts?.trashDir) return result;

  const platform = opts?.platform ?? process.platform;
  const fsOps: WorktreeCleanupFsOps = { ...defaultFsOps, ...opts?.fsOps };
  const trashDir = opts?.trashDir ? path.resolve(opts.trashDir) : getWorktreeTrashDir(repoRoot);

  try {
    if (!fsOps.existsSync(trashDir)) return result;
    const dirStat = fsOps.lstatSync(trashDir);
    // CRITICAL SAFETY: Never traverse into a symlinked/junctioned trash directory.
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      result.warnings.push(`Refused to sweep non-directory or symlinked trash path: ${trashDir}`);
      return result;
    }

    const entries = fsOps.readdirSync(trashDir);
    for (const entry of entries) {
      const entryPath = path.join(trashDir, entry);
      try {
        const err = safeDeleteTree(entryPath, fsOps, platform);
        if (!fsOps.existsSync(entryPath)) {
          result.removed++;
        } else {
          result.remaining++;
          result.warnings.push(
            `Parked worktree remnant still locked (${entry}): ${err ? errorMessage(err) : 'still present'}`
          );
        }
      } catch (err) {
        result.remaining++;
        result.warnings.push(`Error sweeping parked remnant (${entry}): ${errorMessage(err)}`);
      }
    }

    if (result.remaining === 0) {
      try {
        fsOps.rmdirSync(trashDir);
      } catch {
        // Leave empty .trash dir if concurrently recreated or busy.
      }
    }
  } catch (err) {
    result.warnings.push(`Unable to sweep worktree trash at ${trashDir}: ${errorMessage(err)}`);
  }

  return result;
}
