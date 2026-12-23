/**
 * Merge detection for projects that list `mergeBranches` in ROADMAP.json: a task's work also counts
 * when it landed on one of those branches (a milestone branch), not only on the target.
 * Detection only: where work starts from, is reviewed against and is published stays with the target.
 */
import { existsSync } from 'node:fs';
import { isBranchName, type MergeBranchEntry } from '../../shared/roadmap';
import { repoFilterGuardArgs } from '../gitService';
import { git } from './host';

export interface MergeRef {
  /** Branch name as written in the history note. */
  name: string;
  ref: string;
}

export interface Landing {
  on: string;
  sha: string;
}

/** Reflog entries for a commit made in that worktree or on that branch (not pulled or reset into it). */
const CREATED = /^(?:commit(?: \([^)]*\))?|cherry-pick|revert|am|rebase(?: -i)?(?: \((?:pick|reword|edit|squash|fixup|continue)\))?):/;
const PICKED = /^\(cherry picked from commit ([0-9a-f]{40}(?:[0-9a-f]{24})?)\)\s*$/gm;

const exists = (root: string, ref: string) =>
  git(root, 'rev-parse', '--verify', '--quiet', ref + '^{commit}').then(
    () => true,
    () => false
  );
const lines = (text: string) => text.split(/\r?\n/).filter(Boolean);

/** The target and the listed branches that exist here (local first, then origin). Missing ones are skipped. */
export async function mergeRefs(root: string, target: string, entries: readonly MergeBranchEntry[]): Promise<MergeRef[]> {
  const names = [target];
  for (const entry of entries) {
    const name = 'branch' in entry ? entry.branch : await git(root, 'config', '--get', entry.configKey).catch(() => '');
    if (isBranchName(name) && !names.includes(name)) names.push(name);
  }
  const refs: MergeRef[] = [];
  for (const name of names) {
    if (await exists(root, 'refs/heads/' + name)) refs.push({ name, ref: 'refs/heads/' + name });
    if (await exists(root, 'refs/remotes/origin/' + name)) refs.push({ name: 'origin/' + name, ref: 'refs/remotes/origin/' + name });
  }
  return refs;
}

/** Original commit -> the commit on `ref` whose message says "(cherry picked from commit <original>)". */
async function picks(root: string, base: string, ref: string) {
  const out = new Map<string, string>();
  const raw = await git(
    root, 'log', '--no-show-signature', '--fixed-strings', '--grep=(cherry picked from commit ', '--format=%H%x00%B%x01', base + '..' + ref
  );
  for (const record of raw.split('\x01')) {
    const [sha, body] = record.trim().split('\x00');
    if (!sha || !body) continue;
    for (const match of body.matchAll(PICKED)) out.set(match[1]!, sha);
  }
  return out;
}

/** False for a removed worktree's leftover folder inside the repository, where git answers for the main checkout. */
async function isLinkedWorktree(root: string, dir: string) {
  const gitDir = (cwd: string) => git(cwd, 'rev-parse', '--absolute-git-dir').catch(() => '');
  const own = await gitDir(dir);
  return !!own && own !== (await gitDir(root));
}

/**
 * Where all of the worker's commits since `base` have landed, as ancestors or full-SHA cherry-picks.
 * null: not (yet) merged, so leave the task open. 'unknown': there is nothing to read the worker's
 * commits from (no base, or worktree and branch gone), so the caller's older checks apply.
 */
export async function workerLanding(
  root: string,
  refs: readonly MergeRef[],
  work: { worktreePath?: string | undefined; branch?: string | undefined; base?: string | undefined },
  allowCherryPick = true
): Promise<Landing | null | 'unknown'> {
  const { base, worktreePath } = work;
  if (!base || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(base)) return 'unknown';
  const inTree = !!worktreePath && existsSync(worktreePath) && (await isLinkedWorktree(root, worktreePath));
  const branch = isBranchName(work.branch) && (await exists(root, 'refs/heads/' + work.branch)) ? 'refs/heads/' + work.branch : null;
  if (!inTree && !branch) return 'unknown';
  const cwd = inTree ? worktreePath : root;
  try {
    if (inTree) {
      const guard = await repoFilterGuardArgs(cwd);
      if (await git(cwd, '--no-optional-locks', ...guard, 'status', '--porcelain', '--untracked-files=normal')) return null;
    }
    const reflog = lines(await git(cwd, 'log', '-g', '--no-show-signature', '--format=%H%x09%gs', inTree ? 'HEAD' : branch!)).map(
      (line) => line.split('\t') as [string, string]
    );
    // A branch reflog records a rebase as one move, so the rewritten commits can't be told apart there.
    if (!reflog.length || (!inTree && reflog.some(([, note]) => note.startsWith('rebase')))) return 'unknown';
    const made = new Set(reflog.filter(([, note]) => CREATED.test(note) && !/fast-forward$/i.test(note)).map(([sha]) => sha));
    const tips = inTree ? ['HEAD', ...(branch ? [branch] : [])] : [branch!];
    const since = async (...not: string[]) => lines(await git(cwd, 'rev-list', '--no-merges', ...tips, '^' + base, ...not));
    // Newest first. None made here = a worker that did nothing, or only pulled another branch in.
    const all = await since();
    const own = all.filter((sha) => made.has(sha));
    if (!own.length) return null;
    // Commits it pulled in from the target or a listed branch are not its work. Anything else it
    // carries (a helper's branch merged in) must land too.
    const unlisted = new Set(await since(...refs.map((r) => '^' + r.ref)));
    const required = all.filter((sha) => made.has(sha) || unlisted.has(sha));
    for (const { name, ref } of refs) {
      const absent = new Set(await since('^' + ref));
      const missing = required.filter((sha) => absent.has(sha));
      if (!missing.length) return { on: name, sha: own[0]! };
      if (!allowCherryPick) continue;
      const picked = await picks(root, base, ref);
      if (missing.every((sha) => picked.has(sha))) return { on: name, sha: picked.get(own[0]!) ?? own[0]! };
    }
    return null;
  } catch {
    return null;
  }
}

/** The first listed branch that contains `commit` (a reported commit whose branch is gone). */
export async function commitLanding(root: string, refs: readonly MergeRef[], commit: string | undefined): Promise<Landing | null> {
  if (!commit || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(commit)) return null;
  for (const { name, ref } of refs) {
    const there = await git(root, 'merge-base', '--is-ancestor', commit, ref).then(
      () => true,
      () => false
    );
    if (there) return { on: name, sha: commit };
  }
  return null;
}
