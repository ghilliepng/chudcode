/**
 * PR delivery for roadmap tasks (ported from the fork's roadmapPullRequest.ts). The approval records
 * a hash of origin's URLs; at dispatch the host reads origin's default branch and fetches its tip for
 * an isolated task branch; after independent review it checks the clean worktree, pushes the
 * reviewed commit to the task branch and opens a PR with `gh`. Never merges and never force-pushes.
 */
import { createHash } from 'node:crypto';
import { isProtectedBranch, isValidPrUrl } from '../../shared/gitActions';
import {
  mapRemoteMergeability,
  mapStatusCheckRollup,
  type PullRequestChecksState,
  type PullRequestMergeability,
} from '../../shared/pullRequests';
import { git, run } from './host';

export interface Delivery {
  branch: string;
  baseBranch: string;
  baseCommit: string;
  review?: { thread: string; head: string };
  publishing?: string;
  url?: string;
}

export interface PublishRequest {
  projectId: string;
  threadId: string;
  cwd: string;
  branch: string;
  baseBranch: string;
  title: string;
  body: string;
  head: string;
}

export interface PullRequestState {
  state: 'open' | 'closed' | 'merged';
  baseBranch: string;
  headBranch: string;
  number?: number;
  title?: string;
  url?: string;
  isDraft?: boolean;
  reviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | '' | null;
  headOid?: string;
  updatedAt?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  mergeability?: PullRequestMergeability;
  checksState?: PullRequestChecksState;
  /** ISO timestamp when this snapshot fetch began (for stale-refresh race protection). */
  fetchedAt?: string;
}

/** Branch a PR-delivered task's worker commits on. */
export const deliveryBranch = (sessionId: string) => 'chud/roadmap-' + sessionId;

export async function originKey(root: string): Promise<string> {
  const urls = await Promise.all([
    git(root, 'remote', 'get-url', '--all', 'origin'),
    git(root, 'remote', 'get-url', '--push', '--all', 'origin'),
  ]).catch(() => {
    throw Error('Configure origin before approving a PR');
  });
  if (urls.some((url) => url.includes('\n'))) throw Error('Multiple origin URLs require manual publication');
  return createHash('sha256').update(JSON.stringify(urls)).digest('hex');
}

async function remoteHead(root: string, key: string) {
  if ((await originKey(root)) !== key) throw Error('Origin changed since approval');
  const refs = await git(root, 'ls-remote', '--symref', 'origin', 'HEAD').catch(() => {
    throw Error('Cannot reach origin. Check network and Git credentials.');
  });
  const baseBranch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(refs)?.[1];
  const baseCommit = /^([0-9a-f]{40,64})\s+HEAD$/m.exec(refs)?.[1];
  if (!baseBranch || !baseCommit) throw Error('Origin has no default branch');
  return { baseBranch, baseCommit };
}

export async function prepareDelivery(root: string, key: string, id: string): Promise<Delivery> {
  const base = await remoteHead(root, key);
  try {
    await git(root, 'fetch', '--no-tags', '--no-write-fetch-head', 'origin', 'refs/heads/' + base.baseBranch);
    await git(root, 'rev-parse', '--verify', base.baseCommit + '^{commit}');
  } catch {
    throw Error('Cannot fetch origin default branch');
  }
  return { ...base, branch: deliveryBranch(id) };
}

export async function checkDelivery(dir: string, key: string, d: Delivery, head: string): Promise<void> {
  if ((await remoteHead(dir, key)).baseBranch !== d.baseBranch) throw Error('Remote default branch changed. Reapprove this task.');
  for (const setting of ['branch.' + d.branch + '.pushRemote', 'branch.' + d.branch + '.remote', 'remote.pushDefault']) {
    const remote = await git(dir, 'config', '--get', setting).catch(() => '');
    if (remote && remote !== 'origin') throw Error('Unexpected push remote');
  }
  if (await git(dir, 'config', '--get-all', 'remote.origin.push').catch(() => ''))
    throw Error('Custom push refspec requires manual publication');
  if (
    (await git(dir, 'branch', '--show-current')) !== d.branch ||
    (await git(dir, 'status', '--porcelain')) ||
    (await git(dir, 'rev-parse', 'HEAD')) !== head
  )
    throw Error('Reviewed worktree changed');
  await git(dir, 'merge-base', '--is-ancestor', d.baseCommit, head);
  if (await git(dir, 'rev-list', '--merges', d.baseCommit + '..' + head)) throw Error('Unexpected merge commits');
  const paths = await git(dir, 'diff', '--name-only', '--no-renames', '-z', d.baseCommit, head);
  if (!paths || paths.split('\0').includes('ROADMAP.json')) throw Error('Empty diff or roadmap changes');
}

const SAFE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/**
 * Pushes the reviewed commit (exactly `head`) to origin's task branch and opens a PR with the GitHub
 * CLI. No force push: a push that is not a fast-forward fails and the task is held for a person.
 */
export async function publishWithGh(req: PublishRequest, ghPath = 'gh'): Promise<string> {
  if (!SAFE_BRANCH_RE.test(req.branch) || !SAFE_BRANCH_RE.test(req.baseBranch) || req.branch.includes('..'))
    throw Error('Unsafe branch name');
  if (isProtectedBranch(req.branch, req.baseBranch) || req.branch === req.baseBranch)
    throw Error('Cannot push or publish from protected/default branch');
  if (!/^[0-9a-f]{40,64}$/.test(req.head)) throw Error('Invalid commit');
  await git(req.cwd, 'push', 'origin', req.head + ':refs/heads/' + req.branch);
  const out = await run(
    ghPath,
    ['pr', 'create', '--base', req.baseBranch, '--head', req.branch, '--title', req.title.slice(0, 250), '--body', req.body],
    { cwd: req.cwd, windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1' } }
  );
  const url = out.stdout
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reverse()
    .find((l) => isValidPrUrl(l));
  if (!url) throw Error('Check the published branch. No PR URL returned.');
  return url;
}

/**
 * Dry run for tests (CHUD_ROADMAP_PR_DRY_RUN=1): the same checks and push to origin as
 * `publishWithGh`, but no `gh`; returns a placeholder URL that no PR lookup resolves. Use only with
 * a local (bare) origin.
 */
export async function publishDryRun(req: PublishRequest, log: (line: string) => void): Promise<string> {
  if (!SAFE_BRANCH_RE.test(req.branch) || !SAFE_BRANCH_RE.test(req.baseBranch) || req.branch.includes('..'))
    throw Error('Unsafe branch name');
  if (!/^[0-9a-f]{40,64}$/.test(req.head)) throw Error('Invalid commit');
  await git(req.cwd, 'push', 'origin', req.head + ':refs/heads/' + req.branch);
  log(`Roadmap PR dry run: pushed ${req.head.slice(0, 12)} to ${req.branch}; would open "${req.title}" against ${req.baseBranch}`);
  return 'https://pr-dry-run.invalid/' + req.branch;
}

/** The PR's state as `gh pr view` reports it (open, closed or merged, plus draft/review/head/mergeability metadata). */
export async function pullRequestStateWithGh(url: string, cwd: string, ghPath = 'gh'): Promise<PullRequestState | null> {
  if (!isValidPrUrl(url)) return null;
  const fetchedAt = new Date().toISOString();
  try {
    const out = await run(
      ghPath,
      [
        'pr',
        'view',
        url,
        '--json',
        'number,title,url,state,isDraft,reviewDecision,baseRefName,headRefName,headRefOid,mergeable,mergeStateStatus,statusCheckRollup,updatedAt',
      ],
      {
        cwd,
        windowsHide: true,
        timeout: 30000,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      }
    );
    const data = JSON.parse(out.stdout) as {
      number?: number;
      title?: string;
      url?: string;
      state?: string;
      isDraft?: boolean;
      reviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | '' | null;
      baseRefName?: string;
      headRefName?: string;
      headRefOid?: string;
      mergeable?: string;
      mergeStateStatus?: string;
      statusCheckRollup?: unknown;
      updatedAt?: string;
    };
    const state = String(data.state || '').toLowerCase();
    if (state !== 'open' && state !== 'closed' && state !== 'merged') return null;
    const mergeabilityInfo = mapRemoteMergeability({
      state,
      mergeable: data.mergeable,
      mergeStateStatus: data.mergeStateStatus,
    });
    const checks = mapStatusCheckRollup(data.statusCheckRollup);
    return {
      state,
      baseBranch: String(data.baseRefName || ''),
      headBranch: String(data.headRefName || ''),
      ...(typeof data.number === 'number' ? { number: data.number } : {}),
      ...(typeof data.title === 'string' ? { title: data.title } : {}),
      ...(typeof data.url === 'string' ? { url: data.url } : {}),
      ...(typeof data.isDraft === 'boolean' ? { isDraft: data.isDraft } : {}),
      ...(data.reviewDecision !== undefined ? { reviewDecision: data.reviewDecision } : {}),
      ...(typeof data.headRefOid === 'string' && data.headRefOid ? { headOid: data.headRefOid } : {}),
      ...(typeof data.updatedAt === 'string' && data.updatedAt ? { updatedAt: data.updatedAt } : {}),
      ...(typeof data.mergeable === 'string' && data.mergeable ? { mergeable: data.mergeable } : {}),
      ...(typeof data.mergeStateStatus === 'string' && data.mergeStateStatus
        ? { mergeStateStatus: data.mergeStateStatus }
        : {}),
      mergeability: mergeabilityInfo.mergeability,
      checksState: checks.state,
      fetchedAt,
    };
  } catch {
    return null;
  }
}
