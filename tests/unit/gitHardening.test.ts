// A downloaded repo's own git config must not run programs just because Chud Code looks at it.
// Each trap repo is built fresh in a temp folder; plain `git` first proves the trap really fires.
// Trap scripts only write a marker file.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildHandoffPrompt,
  computeTurnDiff,
  getGitDiff,
  getGitInfo,
  gitCommit,
  listProjectFiles,
  repoFilterGuardArgs,
  snapshotGitNumstat,
} from '../../electron/gitService';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import { LocalStore } from '../../electron/store';
import type { Session } from '../../shared/types';
import { git, makeRepo, tempDir } from '../helpers/tmp';
import { fakeRunner } from '../helpers/fakeRunner';

type Trap = 'fsmonitor' | 'extdiff' | 'textconv' | 'cleanfilter' | 'smudgefilter' | 'checkouthook';

function trapRepo(...traps: Trap[]) {
  const repo = makeRepo('trap');
  const markers = tempDir('markers');
  const mark = (name: Trap) => path.join(markers, name).replace(/\\/g, '/');
  const config = (key: string, value: string) => git(repo, 'config', key, value);
  const attributes: string[] = [];
  const commitFile = (name: string, body: string) => {
    fs.writeFileSync(path.join(repo, name), body);
    git(repo, 'add', name);
    git(repo, 'commit', '-q', '-m', name);
  };
  if (traps.includes('textconv')) attributes.push('*.txt diff=trap');
  if (traps.includes('cleanfilter') || traps.includes('smudgefilter')) attributes.push('*.txt filter=trap');
  if (attributes.length) commitFile('.gitattributes', `${attributes.join('\n')}\n`);
  // Configure after committing, so building the repo doesn't fire anything
  if (traps.includes('fsmonitor')) config('core.fsmonitor', `echo ran > "${mark('fsmonitor')}"; exit 1`);
  if (traps.includes('extdiff')) config('diff.external', `sh -c 'echo ran > "${mark('extdiff')}"'`);
  if (traps.includes('textconv')) config('diff.trap.textconv', `sh -c 'echo ran > "${mark('textconv')}"; cat "$0"'`);
  if (traps.includes('cleanfilter')) config('filter.trap.clean', `sh -c 'echo ran > "${mark('cleanfilter')}"; cat'`);
  if (traps.includes('smudgefilter')) config('filter.trap.smudge', `sh -c 'echo ran > "${mark('smudgefilter')}"; cat'`);
  if (traps.includes('checkouthook')) {
    fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\necho ran > "${mark('checkouthook')}"\n`, { mode: 0o755 });
  }
  // Same size as the committed "hello\n", so git has to read the content to tell it changed
  const dirty = () => {
    fs.writeFileSync(path.join(repo, 'a.txt'), 'HELLO\n');
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(repo, 'a.txt'), later, later);
  };
  return {
    repo,
    dirty,
    fired: () => fs.readdirSync(markers).sort(),
    reset: () => fs.readdirSync(markers).forEach((f) => fs.unlinkSync(path.join(markers, f))),
  };
}

/** Everything the app runs on its own for an opened folder. */
async function runAppReads(repo: string) {
  const info = await getGitInfo(repo);
  const diff = await getGitDiff(repo);
  const fileDiff = await getGitDiff(repo, 'a.txt');
  const before = await snapshotGitNumstat(repo);
  await computeTurnDiff(repo, before);
  const files = await listProjectFiles(repo);
  await buildHandoffPrompt(repo, { title: 't', provider: 'claude', model: 'haiku', messages: [] } as unknown as Session);
  return { info, diff, fileDiff, before, files };
}

/** start_session with use_worktree, against a fake runner (no CLI). */
async function createWorktree(repo: string) {
  const store = new LocalStore(tempDir('data'));
  const project = store.addProject(repo);
  const caller = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku', permissionMode: 'auto' });
  const mgmt = new SessionMgmtService(store, fakeRunner(), () => {});
  const res = await mgmt.callTool(caller.id, 'start_session', {
    initiation: 'user_asked',
    title: 'wt',
    use_worktree: true,
    background: 'Automated test of worktree creation inside a repository that carries hostile git configuration entries.',
    prompt: 'noop',
  });
  const child = store.getSnapshot().sessions.find((s) => s.parentId === caller.id);
  return { res, child };
}

describe('core.fsmonitor and diff.external (required hardening)', () => {
  const t = trapRepo('fsmonitor', 'extdiff');

  test('premise: plain git runs both traps', () => {
    t.dirty();
    git(t.repo, 'status', '--porcelain');
    try {
      git(t.repo, 'diff', 'HEAD');
    } catch {
      // the external diff driver's exit status doesn't matter
    }
    assert.deepEqual(t.fired(), ['extdiff', 'fsmonitor']);
    t.reset();
  });

  test('gitService reads run neither, and still show the real change', async () => {
    t.dirty();
    const r = await runAppReads(t.repo);
    assert.deepEqual(t.fired(), []);
    assert.equal(r.info.isRepo, true);
    assert.ok(r.info.changedFiles.some((f) => f.path === 'a.txt'));
    assert.match(r.diff, /\+HELLO/);
    assert.match(r.fileDiff, /\+HELLO/);
    assert.ok(r.before?.has('a.txt'));
    assert.ok(r.files.includes('a.txt'));
  });

  test('gitCommit runs neither', async () => {
    t.dirty();
    const res = await gitCommit(t.repo, 'change');
    assert.equal(res.ok, true, res.output);
    assert.deepEqual(t.fired(), []);
  });

  test('session worktree creation runs neither', async () => {
    const { res, child } = await createWorktree(t.repo);
    assert.ok(!res.isError, res.text);
    assert.ok(child?.worktree && fs.existsSync(path.join(child.worktree.path, 'a.txt')));
    assert.deepEqual(t.fired(), []);
  });
});

describe('diff textconv driver', () => {
  const t = trapRepo('textconv');

  test('premise: plain git diff runs it', () => {
    t.dirty();
    git(t.repo, 'diff', 'HEAD');
    assert.deepEqual(t.fired(), ['textconv']);
    t.reset();
  });

  test('gitService reads do not run it', async () => {
    t.dirty();
    const r = await runAppReads(t.repo);
    assert.deepEqual(t.fired(), []);
    assert.match(r.diff, /\+HELLO/);
  });
});

// Filters, and vectors not hardened today (`todo` keeps those visible without failing the run).
describe('other repo-controlled programs', () => {
  test('premise: plain git runs the clean filter on status', () => {
    const t = trapRepo('cleanfilter');
    t.dirty();
    git(t.repo, 'status', '--porcelain');
    assert.deepEqual(t.fired(), ['cleanfilter']);
  });

  test('opening a folder does not run a filter.<name>.clean program', async () => {
    const t = trapRepo('cleanfilter');
    t.dirty();
    await runAppReads(t.repo);
    assert.deepEqual(t.fired(), []);
  });

  test('worktree creation does not run the post-checkout hook', { todo: 'KNOWN ISSUE: git worktree add runs repo hooks' }, async () => {
    const t = trapRepo('checkouthook');
    const { res } = await createWorktree(t.repo);
    assert.ok(!res.isError, res.text);
    assert.deepEqual(t.fired(), []);
  });

  test('worktree creation does not run a filter.<name>.smudge program', async () => {
    const t = trapRepo('smudgefilter');
    const { res } = await createWorktree(t.repo);
    assert.ok(!res.isError, res.text);
    assert.deepEqual(t.fired(), []);
  });

  test('Git LFS filters are left working', async () => {
    const repo = makeRepo('lfs-guard');
    git(repo, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f');
    git(repo, 'config', 'filter.lfs.smudge', 'git-lfs smudge -- %f');
    git(repo, 'config', 'filter.lfs.process', 'git-lfs filter-process');
    git(repo, 'config', 'filter.lfs.required', 'true');
    assert.deepEqual(await repoFilterGuardArgs(repo), []);
  });

  test('an LFS-named filter with a different command is blanked', async () => {
    const repo = makeRepo('lfs-fake');
    git(repo, 'config', 'filter.lfs.clean', 'sh -c "echo pwned"');
    const args = await repoFilterGuardArgs(repo);
    assert.ok(args.includes('filter.lfs.clean='), args.join(' '));
    assert.ok(args.includes('filter.lfs.required=false'), args.join(' '));
  });

  test('a filter name that cannot be blanked safely stops git from running', async () => {
    const repo = makeRepo('filter-eq');
    git(repo, 'config', 'filter.a=b.clean', 'sh -c "echo pwned"');
    await assert.rejects(repoFilterGuardArgs(repo));
  });
});
