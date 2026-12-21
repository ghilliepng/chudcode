// "New project" folder creation: name checks, no overwriting, stays inside the chosen parent, git init.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createProjectFolder, defaultProjectParent, validateProjectName } from '../../electron/projectCreate';
import { tempDir } from '../helpers/tmp';

test('ordinary names are accepted', () => {
  for (const n of ['my-app', 'My App 2', 'my.project', 'über_project']) assert.equal(validateProjectName(n), null, n);
});

test('unsafe or invalid names are refused', () => {
  for (const n of ['', '   ', '.', '..', '../evil', 'a/b', 'a\\b', 'C:', 'x:y', 'what?', 'star*', 'pipe|', 'q"', 'lt<', 'gt>', 'ends.', 'CON', 'nul', 'com1', 'LPT9.txt', 'tab\there', 'x'.repeat(101), 42]) {
    assert.notEqual(validateProjectName(n), null, JSON.stringify(n));
  }
});

test('creates the folder inside the chosen parent', async () => {
  const parent = tempDir('newproj');
  const res = await createProjectFolder(parent, '  hello-world  ', false);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.path, path.join(parent, 'hello-world'));
  assert.ok(fs.statSync(res.path!).isDirectory());
  assert.ok(!fs.existsSync(path.join(res.path!, '.git')));
});

test('never reuses or overwrites an existing folder', async () => {
  const parent = tempDir('newproj-exists');
  fs.mkdirSync(path.join(parent, 'taken'));
  fs.writeFileSync(path.join(parent, 'taken', 'keep.txt'), 'keep');
  const res = await createProjectFolder(parent, 'taken', true);
  assert.equal(res.ok, false);
  assert.match(res.error || '', /already exists/);
  assert.ok(!fs.existsSync(path.join(parent, 'taken', '.git')));
  assert.equal(fs.readFileSync(path.join(parent, 'taken', 'keep.txt'), 'utf8'), 'keep');
});

test('refuses a relative, missing or non-folder parent', async () => {
  const parent = tempDir('newproj-parent');
  const file = path.join(parent, 'file.txt');
  fs.writeFileSync(file, 'x');
  assert.equal((await createProjectFolder('relative\\dir', 'a', false)).ok, false);
  assert.equal((await createProjectFolder(path.join(parent, 'missing'), 'a', false)).ok, false);
  assert.equal((await createProjectFolder(file, 'a', false)).ok, false);
  assert.equal((await createProjectFolder(undefined, 'a', false)).ok, false);
  assert.ok(!fs.existsSync(path.join(parent, 'missing')), 'parent is never created');
});

test('traversal names never escape the parent', async () => {
  const root = tempDir('newproj-trav');
  const parent = path.join(root, 'inner');
  fs.mkdirSync(parent);
  for (const n of ['..\\escaped', '../escaped', '..']) {
    assert.equal((await createProjectFolder(parent, n, false)).ok, false, n);
  }
  assert.ok(!fs.existsSync(path.join(root, 'escaped')));
});

test('git init makes a repository', async () => {
  const parent = tempDir('newproj-git');
  const res = await createProjectFolder(parent, 'repo', true);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.gitWarning, undefined);
  assert.ok(fs.existsSync(path.join(res.path!, '.git')));
});

test('default location: last used, else parent of newest project, else home', () => {
  const a = tempDir('newproj-defaults');
  const projDir = path.join(a, 'proj');
  fs.mkdirSync(projDir);
  assert.equal(defaultProjectParent(a, [], 'H:\\home'), a);
  assert.equal(defaultProjectParent(path.join(a, 'gone'), [projDir], 'H:\\home'), a);
  assert.equal(defaultProjectParent(undefined, [], 'H:\\home'), 'H:\\home');
});
