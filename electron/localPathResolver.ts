import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isUncPath, isUnsafeFileUrl } from './mainSecurity';
import { normalizeLocalPathInput } from '../shared/imagePath';

/**
 * Finds the file a chat message means by a relative path or bare file name (`preview_v2.png`,
 * `Saved/shots/a.png`). In order:
 *   1. relative to each root (session folder, project folder);
 *   2. inside folders the same message mentions (`Saved\renders\`);
 *   3. directly inside git worktrees of those roots (newest match wins);
 *   4. the project's git file list, then its worktrees' git file lists (fast; tracked + untracked-not-ignored);
 *   5. a bounded walk of the project that also covers git-ignored folders such as `Saved/`
 *      (where agents write renders), newest match wins.
 * Nothing is read, only stat'ed; callers still apply their own access checks.
 */

export interface ResolveLocalOptions {
  /** Folders relative paths are tried against, in order. */
  roots: string[];
  /** Folders mentioned near the link: absolute, or relative to a root. */
  hintDirs?: string[];
  /** Fast file list for a root (relative, forward slashes), e.g. git ls-files. */
  listTracked?: (root: string) => Promise<string[]>;
  /** Extra checkout roots (e.g. git worktrees) to try when a relative path isn't in `roots`. */
  listWorktrees?: (root: string) => Promise<string[]>;
  /** Extra filter on results (access checks). */
  isAllowed?: (absPath: string) => boolean;
  /** Roots the slow walk (step 5) covers; default: all roots. */
  walkRoots?: string[];
  walk?: Partial<WalkLimits>;
}

export interface WalkLimits {
  maxEntries: number;
  maxDepth: number;
  timeBudgetMs: number;
  cacheMs: number;
}

const DEFAULT_WALK: WalkLimits = { maxEntries: 60_000, maxDepth: 10, timeBudgetMs: 2500, cacheMs: 15_000 };

/** Folders never worth walking: tool caches, dependencies, engine build output. */
const WALK_SKIP = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.vs',
  '.idea',
  '.gradle',
  'Intermediate',
  'DerivedDataCache',
  'Library',
  'Temp',
  'obj',
  'Obj',
]);

const ABS_RE = /^[a-zA-Z]:[\\/]/;

/** Strips file://, #L12, :12:3 and ./ from a link; '' when nothing is left or unsafe file:// URL. */
export function cleanLinkPath(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (/^file:/i.test(trimmed)) {
    if (isUnsafeFileUrl(trimmed)) return '';
    const normFile = normalizeLocalPathInput(trimmed);
    if (!normFile) return '';
    let s = normFile.replace(/#L\d+(?:-L\d+)?$/i, '');
    if (!(s.length <= 3 && /^[a-zA-Z]:/.test(s))) s = s.replace(/:\d+(?::\d+)?$/, '');
    return s.replace(/^\.[\\/]/, '').trim();
  }
  let s = trimmed.replace(/^\/([a-zA-Z]:)/, '$1');
  try {
    s = decodeURIComponent(s);
  } catch {
    // keep as written
  }
  s = s.replace(/#L\d+(?:-L\d+)?$/i, '');
  if (!(s.length <= 3 && /^[a-zA-Z]:/.test(s))) s = s.replace(/:\d+(?::\d+)?$/, '');
  return s.replace(/^\.[\\/]/, '').trim();
}

function isFile(p: string): boolean {
  // Every fs call here goes through isFile/isDir/mtime/walkFiles, and none may touch a network or
  // device path: links are URL-decoded above, so `%5C%5Chost` only becomes a UNC path in here.
  if (isUncPath(p)) return false;
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  if (isUncPath(p)) return false;
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function mtime(p: string): number {
  if (isUncPath(p)) return 0;
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

const norm = (rel: string) => rel.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();

/** Relative paths whose normalised form is `needle` or ends with `/needle`. */
function matchesIn(list: string[], needle: string): string[] {
  const out: string[] = [];
  for (const f of list) {
    const n = norm(f);
    if (n === needle || n.endsWith(`/${needle}`)) out.push(f);
  }
  return out;
}

const walkCache = new Map<string, { at: number; files: Promise<string[]> }>();

/** All files under root (relative, forward slashes), bounded; shared by concurrent callers for a few seconds. */
function walkFiles(root: string, limits: WalkLimits): Promise<string[]> {
  if (isUncPath(root)) return Promise.resolve([]);
  const key = path.resolve(root).toLowerCase();
  const hit = walkCache.get(key);
  if (hit && Date.now() - hit.at < limits.cacheMs) return hit.files;
  const files = (async () => {
    const out: string[] = [];
    const started = Date.now();
    let visited = 0;
    // Breadth first: shallow files are found even when the budget runs out deep down
    let level: Array<{ dir: string; rel: string }> = [{ dir: root, rel: '' }];
    for (let depth = 0; depth <= limits.maxDepth && level.length > 0; depth++) {
      const next: Array<{ dir: string; rel: string }> = [];
      for (const { dir, rel } of level) {
        if (visited >= limits.maxEntries || Date.now() - started > limits.timeBudgetMs) return out;
        let entries: fs.Dirent[];
        try {
          entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of entries) {
          visited++;
          const childRel = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) {
            if (!WALK_SKIP.has(e.name)) next.push({ dir: path.join(dir, e.name), rel: childRel });
          } else if (e.isFile()) {
            out.push(childRel);
          }
        }
      }
      level = next;
    }
    return out;
  })();
  walkCache.set(key, { at: Date.now(), files });
  // Keep the cache small
  if (walkCache.size > 8) {
    const oldest = [...walkCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) walkCache.delete(oldest[0]);
  }
  return files;
}

/** Test hook: forget walked file lists. */
export function clearLocalPathCache(): void {
  walkCache.clear();
}

const WORKTREE_RE = /[\\/]\.claude[\\/]worktrees[\\/][^\\/]+[\\/](.+)$/i;

/**
 * For an absolute path that no longer exists: the part after a Claude worktree folder
 * (`<repo>/.claude/worktrees/<name>/`) or after one of the roots, so it can be tried in the
 * project and its other checkouts. null when neither applies.
 */
export function projectRelativeTail(abs: string, roots: string[]): string | null {
  let tail: string | null = WORKTREE_RE.exec(abs)?.[1] ?? null;
  if (!tail) {
    const lower = abs.replace(/\\/g, '/').toLowerCase();
    for (const r of roots) {
      const root = path.resolve(r).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (lower.startsWith(`${root}/`)) {
        tail = abs.slice(root.length + 1);
        break;
      }
    }
  }
  if (!tail) return null;
  tail = tail.replace(/^[\\/]+/, '');
  return tail && !tail.split(/[\\/]/).includes('..') ? tail : null;
}

/** Resolves each link to an existing file's absolute path, or null. */
export async function resolveLocalPaths(rawPaths: string[], opts: ResolveLocalOptions): Promise<Array<string | null>> {
  const limits = { ...DEFAULT_WALK, ...(opts.walk || {}) };
  const allowed = (p: string) => (opts.isAllowed ? opts.isAllowed(p) : true);
  const roots = opts.roots.filter((r) => r && isDir(r));
  const hintAbs: string[] = [];
  const relHints: string[] = [];
  for (const h of opts.hintDirs || []) {
    const c = cleanLinkPath(h).replace(/[\\/]+$/, '');
    if (!c) continue;
    if (ABS_RE.test(c) || path.isAbsolute(c)) hintAbs.push(path.resolve(c));
    else {
      if (!c.split(/[\\/]/).includes('..')) relHints.push(c);
      for (const r of roots) hintAbs.push(path.resolve(r, c));
    }
  }
  const hints = [...new Set(hintAbs.map((h) => h.toLowerCase()))]
    .map((lower) => hintAbs.find((h) => h.toLowerCase() === lower)!)
    .filter(isDir);

  const results: Array<string | null> = rawPaths.map(() => null);
  const pending: Array<{ i: number; clean: string; needle: string }> = [];

  rawPaths.forEach((raw, i) => {
    let c = cleanLinkPath(raw);
    if (!c) return;
    if (ABS_RE.test(c) || path.isAbsolute(c)) {
      const abs = path.resolve(c);
      if (isFile(abs) && allowed(abs)) {
        results[i] = abs;
        return;
      }
      // Gone (e.g. a worktree removed after its branch was merged): look for the same
      // project-relative path in the other checkouts.
      const tail = projectRelativeTail(abs, roots);
      if (!tail) return;
      c = tail;
    }
    const candidates: string[] = [];
    for (const r of roots) candidates.push(path.resolve(r, c));
    const base = path.basename(c);
    for (const h of hints) {
      candidates.push(path.resolve(h, c));
      if (base !== c) candidates.push(path.resolve(h, base));
    }
    const found = candidates.find((p) => isFile(p) && allowed(p));
    if (found) {
      results[i] = found;
      return;
    }
    // Only plain relative paths are searched for (never ones climbing out with ..)
    if (!c.split(/[\\/]/).includes('..')) pending.push({ i, clean: c, needle: norm(c) });
  });

  if (pending.length === 0) return results;

  const pickNewest = (absPaths: string[]): string | null => {
    const seen = new Set<string>();
    const valid: string[] = [];
    for (const p of absPaths) {
      const key = p.replace(/\\/g, '/').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (isFile(p) && allowed(p)) valid.push(p);
    }
    if (valid.length <= 1) return valid[0] || null;
    // Several files share the name: the newest is almost always the one just written
    return valid.map((p) => ({ p, t: mtime(p) })).sort((a, b) => b.t - a.t)[0].p;
  };

  const pick = (root: string, matches: string[]): string | null =>
    pickNewest(matches.map((m) => path.resolve(root, m)));

  // Step 3: discover git worktrees and try direct joins there before any full file list or walk.
  const worktreeRoots: string[] = [];
  if (opts.listWorktrees) {
    const seenRoot = new Set(roots.map((r) => path.resolve(r).replace(/\\/g, '/').toLowerCase()));
    for (const root of roots) {
      let wts: string[];
      try {
        wts = await opts.listWorktrees(root);
      } catch {
        wts = [];
      }
      for (const wt of wts) {
        if (!wt) continue;
        const absWt = path.resolve(wt);
        const key = absWt.replace(/\\/g, '/').toLowerCase();
        if (seenRoot.has(key) || !isDir(absWt)) continue;
        seenRoot.add(key);
        worktreeRoots.push(absWt);
      }
    }
  }

  if (worktreeRoots.length > 0) {
    for (const x of pending) {
      if (results[x.i] !== null) continue;
      const direct = pickNewest(worktreeRoots.map((wt) => path.resolve(wt, x.clean)));
      if (direct) {
        results[x.i] = direct;
        continue;
      }
      if (relHints.length > 0) {
        const base = path.basename(x.clean);
        const hintCandidates: string[] = [];
        for (const wt of worktreeRoots) {
          for (const h of relHints) {
            const dir = path.resolve(wt, h);
            if (!isDir(dir)) continue;
            hintCandidates.push(path.resolve(dir, x.clean));
            if (base !== x.clean) hintCandidates.push(path.resolve(dir, base));
          }
        }
        results[x.i] = pickNewest(hintCandidates);
      }
    }
  }

  // Step 4: tracked file lists — primary roots first, then worktrees (newest match across worktrees).
  if (opts.listTracked) {
    for (const root of roots) {
      const open = pending.filter((x) => results[x.i] === null);
      if (open.length === 0) return results;
      let list: string[];
      try {
        list = await opts.listTracked(root);
      } catch {
        list = [];
      }
      for (const x of open) results[x.i] = pick(root, matchesIn(list, x.needle));
    }

    const openForWt = pending.filter((x) => results[x.i] === null);
    if (openForWt.length > 0 && worktreeRoots.length > 0) {
      const wtLists = await Promise.all(
        worktreeRoots.map(async (wt) => {
          try {
            return { wt, list: await opts.listTracked!(wt) };
          } catch {
            return { wt, list: [] as string[] };
          }
        })
      );
      for (const x of openForWt) {
        const candidates: string[] = [];
        for (const { wt, list } of wtLists) {
          for (const m of matchesIn(list, x.needle)) candidates.push(path.resolve(wt, m));
        }
        results[x.i] = pickNewest(candidates);
      }
    }
  }

  // Step 5: bounded disk walk (covers git-ignored folders like Saved/).
  const walkRoots = opts.walkRoots ? opts.walkRoots.filter((r) => r && isDir(r)) : roots;
  for (const root of walkRoots) {
    const open = pending.filter((x) => results[x.i] === null);
    if (open.length === 0) return results;
    let list: string[];
    try {
      list = await walkFiles(root, limits);
    } catch {
      list = [];
    }
    for (const x of open) results[x.i] = pick(root, matchesIn(list, x.needle));
  }
  return results;
}
