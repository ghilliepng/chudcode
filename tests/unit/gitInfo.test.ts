// getGitInfo: parsing of `status --porcelain=v2 --branch -z`, one log/worktree call each, real repo round trip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getGitInfo, parseStatusV2, MAX_GIT_CHANGED_FILES } from '../../electron/gitService';

test('parseStatusV2 reads the branch, changes, renames, unmerged and untracked entries', () => {
  const out = [
    '# branch.oid 0123456789abcdef',
    '# branch.head main',
    '# branch.ab +3 -1',
    '1 .M N... 100644 100644 100644 aaa bbb src/a b.ts', // work-tree modification, path with a space
    '1 A. N... 000000 100644 100644 000 bbb new.ts', // staged add
    '1 MM N... 100644 100644 100644 aaa bbb both.ts', // staged + modified
    '2 R. N... 100644 100644 100644 aaa bbb R100 renamed.ts',
    'old-name.ts', // the original path of the rename is its own NUL field
    'u UU N... 100644 100644 100644 100644 a b c conflict.ts',
    '? untracked.txt',
    '! ignored.log',
    '',
  ].join('\0');
  const r = parseStatusV2(out);
  assert.equal(r.branch, 'main');
  assert.equal(r.oid, '0123456789abcdef');
  assert.equal(r.ahead, 3);
  assert.equal(r.behind, 1);
  assert.deepEqual(
    r.changedFiles.map((f) => [f.path, f.status, f.staged]),
    [
      ['src/a b.ts', 'M', false],
      ['new.ts', 'A', true],
      ['both.ts', 'M', true],
      ['renamed.ts', 'R', true],
      ['conflict.ts', 'U', true],
      ['untracked.txt', '?', false],
    ]
  );
});

test('parseStatusV2 caps the list', () => {
  const lines = ['# branch.head main'];
  for (let i = 0; i < MAX_GIT_CHANGED_FILES + 50; i++) lines.push(`? f${i}.txt`);
  assert.equal(parseStatusV2(lines.join('\0')).changedFiles.length, MAX_GIT_CHANGED_FILES);
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

test('getGitInfo on a real repo, a detached HEAD, and a folder that is not a repo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitinfo-'));
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'gitinfo-plain-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'first');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    fs.writeFileSync(path.join(dir, 'new file.txt'), 'x\n');

    const info = await getGitInfo(dir);
    assert.equal(info.isRepo, true);
    assert.equal(info.branch, 'main');
    assert.match(info.headShort, /^[0-9a-f]{7,}$/);
    assert.equal(info.recentCommits.length, 1);
    assert.equal(info.recentCommits[0].subject, 'first');
    assert.equal(info.recentCommits[0].hash, info.headShort);
    assert.equal(info.worktrees.length, 1);
    assert.equal(info.worktrees[0].isCurrent, true);
    const byPath = Object.fromEntries(info.changedFiles.map((f) => [f.path, f.status]));
    assert.equal(byPath['a.txt'], 'M');
    assert.equal(byPath['new file.txt'], '?');

    git(dir, 'checkout', '-q', '--detach');
    assert.equal((await getGitInfo(dir)).branch, 'HEAD');

    const none = await getGitInfo(plain);
    assert.equal(none.isRepo, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    try {
      fs.rmSync(plain, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // a straggling git child may still hold the folder on Windows; the OS temp cleaner gets it
    }
  }
});

test('a repo with no commits still reports its branch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitinfo-empty-'));
  try {
    git(dir, 'init', '-q', '-b', 'trunk');
    fs.writeFileSync(path.join(dir, 'x.txt'), 'x');
    const info = await getGitInfo(dir);
    assert.equal(info.isRepo, true);
    assert.equal(info.branch, 'trunk');
    assert.equal(info.headShort, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
