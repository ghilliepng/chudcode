// Chat links to bare file names / relative paths resolve to the real file: folders the message
// mentions, git-ignored folders (Saved/), newest match; nothing outside the allowed roots.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanLinkPath, clearLocalPathCache, resolveLocalPaths } from '../../electron/localPathResolver';
import { listGitWorktreePaths, listProjectFiles } from '../../electron/gitService';
import { collectHintDirs } from '../../src/components/MarkdownView';
import { tempDir } from '../helpers/tmp';

function put(file: string, mtimeSec?: number): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
  if (mtimeSec) fs.utimesSync(file, mtimeSec, mtimeSec);
  return file;
}

beforeEach(() => clearLocalPathCache());

test('a bare name in a git-ignored folder is found by the walk (the Saved/ case)', async () => {
  const root = tempDir('resolve-ignored');
  const img = put(path.join(root, 'Saved', 'renders', 'hero', 'preview_v2.png'));
  // the git list doesn't have it (ignored), like `git ls-files --exclude-standard`
  const [found] = await resolveLocalPaths(['preview_v2.png'], { roots: [root], listTracked: async () => ['README.md'] });
  assert.equal(found, img);
});

test('folders the message names are tried first, relative or absolute', async () => {
  const root = tempDir('resolve-hints');
  const inHint = put(path.join(root, 'Saved', 'hero', 'shot.png'));
  put(path.join(root, 'Other', 'shot.png'), 2_000_000_000); // newer, but not the one meant
  let walked = false;
  const opts = { roots: [root], listTracked: async () => { walked = true; return []; } };
  assert.deepEqual(await resolveLocalPaths(['shot.png'], { ...opts, hintDirs: ['Saved\\hero\\'] }), [inHint]);
  assert.deepEqual(await resolveLocalPaths(['shot.png'], { ...opts, hintDirs: [path.join(root, 'Saved', 'hero')] }), [inHint]);
  assert.equal(walked, false, 'no project search needed');
});

test('several matches: the newest wins; the git list is used before walking', async () => {
  const root = tempDir('resolve-newest');
  put(path.join(root, 'a', 'out.png'), 1_000_000_000);
  const newer = put(path.join(root, 'b', 'out.png'), 1_900_000_000);
  assert.deepEqual(await resolveLocalPaths(['out.png'], { roots: [root] }), [newer]);
  const tracked = put(path.join(root, 'src', 'Thing.ts'));
  assert.deepEqual(await resolveLocalPaths(['Thing.ts'], { roots: [root], listTracked: async () => ['src/Thing.ts'] }), [tracked]);
});

test('direct paths, partial paths and line suffixes', async () => {
  const root = tempDir('resolve-direct');
  const f = put(path.join(root, 'Docs', 'Design', 'Board.html'));
  const opts = { roots: [root] };
  assert.deepEqual(await resolveLocalPaths(['Docs/Design/Board.html'], opts), [f]);
  assert.deepEqual(await resolveLocalPaths(['./Docs/Design/Board.html#L3'], opts), [f]);
  assert.deepEqual(await resolveLocalPaths(['Design/Board.html:12'], opts), [f], 'partial path found by suffix');
  assert.deepEqual(await resolveLocalPaths([f, `file:///${f.replace(/\\/g, '/')}`], opts), [f, f]);
  assert.deepEqual(await resolveLocalPaths(['missing.png', ''], opts), [null, null]);
});

test('access checks: denied files, ../ climbing and skipped cache folders', async () => {
  const root = tempDir('resolve-deny');
  const secret = put(path.join(root, 'keys', 'secret.txt'));
  assert.deepEqual(await resolveLocalPaths(['secret.txt'], { roots: [root], isAllowed: (p) => p !== secret }), [null]);
  const outside = put(path.join(path.dirname(root), `${path.basename(root)}-sibling`, 'out.txt'));
  assert.deepEqual(
    await resolveLocalPaths([`../${path.basename(path.dirname(outside))}/out.txt`], { roots: [root], isAllowed: (p) => p.startsWith(root + path.sep) }),
    [null]
  );
  put(path.join(root, 'node_modules', 'pkg', 'dep.png'));
  put(path.join(root, 'Intermediate', 'cache.png'));
  assert.deepEqual(await resolveLocalPaths(['dep.png', 'cache.png'], { roots: [root] }), [null, null]);
});

test('the walk stops at its budget', async () => {
  const root = tempDir('resolve-budget');
  for (let i = 0; i < 30; i++) put(path.join(root, `d${i}`, 'f.txt'));
  put(path.join(root, 'zz', 'deep', 'target.png'));
  assert.deepEqual(await resolveLocalPaths(['target.png'], { roots: [root], walk: { maxEntries: 5 } }), [null]);
  clearLocalPathCache();
  assert.equal((await resolveLocalPaths(['target.png'], { roots: [root] }))[0]?.endsWith('target.png'), true);
});

test('cleanLinkPath', () => {
  assert.equal(cleanLinkPath('file:///C:/a%20b/c.png'), 'C:/a b/c.png');
  assert.equal(cleanLinkPath('src/x.ts:12:3'), 'src/x.ts');
  assert.equal(cleanLinkPath('C:'), 'C:');
});

test('collectHintDirs: folders a message mentions', () => {
  const msg = [
    'Here are three versions in `Saved\\renders\\hero\\`.',
    'Best: `preview_v2.png`. Also see `Docs/Design/Board.html` and [shots](Saved/shots/).',
    'Run `npm run build` and check `C:\\Users\\Me\\Proj\\Out\\`. Not a folder: `v2_303`.',
  ].join('\n');
  assert.deepEqual(collectHintDirs(msg), ['Saved\\renders\\hero', 'Docs/Design', 'C:\\Users\\Me\\Proj\\Out', 'Saved/shots']);
  assert.deepEqual(collectHintDirs('no paths here, `plain`'), []);
});

test('git worktrees: relative paths and bare names resolve without walking the whole project', async () => {
  const root = tempDir('resolve-worktrees');
  const wtOld = path.join(root, '.claude', 'worktrees', 'wt-old');
  const wtNew = path.join(root, '.claude', 'worktrees', 'wt-new');
  const mainFile = put(path.join(root, 'Docs', 'Design', 'Spec.md'), 1_000_000_000);
  put(path.join(wtNew, 'Docs', 'Design', 'Spec.md'), 2_000_000_000);
  put(path.join(wtOld, 'Docs', 'Design', 'Drafts', 'Feature_Draft.md'), 1_500_000_000);
  const newestDraft = put(path.join(wtNew, 'Docs', 'Design', 'Drafts', 'Feature_Draft.md'), 1_900_000_000);

  let listedTrackedRoots: string[] = [];
  const opts = {
    roots: [root],
    walkRoots: [], // ensure disk walk isn't needed
    listWorktrees: async () => [root, wtOld, wtNew],
    listTracked: async (r: string) => {
      listedTrackedRoots.push(r);
      if (r === wtNew) return ['Docs/Design/Drafts/Feature_Draft.md'];
      if (r === wtOld) return ['Docs/Design/Drafts/Feature_Draft.md'];
      return ['Docs/Design/Spec.md'];
    },
  };

  // Main root still wins when file exists there
  assert.deepEqual(await resolveLocalPaths(['Docs/Design/Spec.md'], opts), [mainFile]);
  assert.equal(listedTrackedRoots.length, 0, 'direct hit in main root skips tracked listing');

  // Relative path only in worktrees resolves directly (newest mtime wins) without listing tracked files
  assert.deepEqual(await resolveLocalPaths(['Docs/Design/Drafts/Feature_Draft.md'], opts), [newestDraft]);
  assert.equal(listedTrackedRoots.length, 0, 'direct hit in worktree skips tracked listing');

  // Bare filename only in worktrees resolves via worktree tracked list (newest mtime wins)
  assert.deepEqual(await resolveLocalPaths(['Feature_Draft.md'], opts), [newestDraft]);
  assert.ok(listedTrackedRoots.includes(wtNew));
});

test('real git worktree created via git worktree add is discovered and resolved', async () => {
  const repo = tempDir('resolve-real-git-wt');
  const git = (args: string[], cwd = repo) =>
    execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });

  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  put(path.join(repo, 'README.md'));
  git(['add', 'README.md']);
  git(['commit', '-m', 'init']);

  const wtRel = path.join('.claude', 'worktrees', 'feat-draft');
  git(['worktree', 'add', wtRel, '-b', 'feat/draft', 'main']);
  const draft = put(path.join(repo, wtRel, 'Docs', 'Design', 'Drafts', 'Feature_Draft.md'));

  const wts = await listGitWorktreePaths(repo);
  assert.ok(
    wts.some((p) => path.resolve(p).toLowerCase() === path.resolve(repo, wtRel).toLowerCase()),
    `expected worktree in ${JSON.stringify(wts)}`
  );

  const [foundRel, foundBare] = await resolveLocalPaths(
    ['Docs/Design/Drafts/Feature_Draft.md', 'Feature_Draft.md'],
    {
      roots: [repo],
      walkRoots: [],
      listWorktrees: listGitWorktreePaths,
      listTracked: listProjectFiles,
    }
  );
  assert.equal(foundRel?.toLowerCase(), draft.toLowerCase());
  assert.equal(foundBare?.toLowerCase(), draft.toLowerCase());
});

test('an absolute path into a removed worktree finds the merged file in the project', async () => {
  const project = tempDir('resolve-gone-wt');
  const merged = put(path.join(project, 'Docs', 'Reports', 'Box', 'Lineup.png'));
  // the worktree folder is left behind empty after its branch was merged
  const wt = path.join(project, '.claude', 'worktrees', 'box-ed3c1b');
  fs.mkdirSync(wt, { recursive: true });
  const gone = path.join(wt, 'Docs', 'Reports', 'Box', 'Lineup.png');
  // session folder (the dead worktree) first, then the project — as a chat link does it
  assert.deepEqual(await resolveLocalPaths([gone], { roots: [wt, project] }), [merged]);
  // the file viewer only knows the projects: the .claude/worktrees/<name>/ part is dropped
  assert.deepEqual(await resolveLocalPaths([gone], { roots: [project] }), [merged]);
  // an existing absolute path is returned as is; one with nothing to fall back on stays null
  assert.deepEqual(await resolveLocalPaths([merged], { roots: [project] }), [merged]);
  assert.deepEqual(await resolveLocalPaths([path.join(tempDir('elsewhere'), 'x.png')], { roots: [project] }), [null]);
});
