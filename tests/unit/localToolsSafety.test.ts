// Local Qwen tools hardening (AUDIT-PLAN 0.7, item 28): paths are checked as text before any fs call,
// search_files runs in a bounded worker that skips generated folders and honours Stop, and
// run_command output from Windows PowerShell 5.1 is decoded as UTF-8.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { executeLocalTool, lexicalToolPath, powershellArgs, resolveInRoot, searchFilesInWorker } from '../../electron/localTools';
import { tempDir } from '../helpers/tmp';

const sig = () => new AbortController().signal;
const BS = String.fromCharCode(92); // one backslash, spelled out so no tool or shell can eat it
const bs = (s: string) => s.replace(/~/g, BS); // '~' stands for a backslash below

test('UNC, device, rooted and drive-relative paths are refused without touching the disk', () => {
  const root = tempDir('lt-lex');
  const realExists = fs.existsSync;
  const touched: string[] = [];
  const bad = [
    bs('~~attacker~share~x.txt'),
    '//attacker/share/x.txt',
    bs('/~attacker~share'),
    bs('~/attacker/share'),
    bs('~~?~C:~Windows~win.ini'),
    bs('~~.~pipe~x'),
    bs('~~?~UNC~attacker~share'),
    bs('~Windows~win.ini'),
    '/etc/passwd',
    bs('C:Windows~win.ini'),
    bs('C:~Windows~win.ini'),
    'a\0b',
  ];
  for (const p of bad) {
    assert.throws(() => lexicalToolPath(root, p), /outside the project/, p);
  }
  try {
    (fs as { existsSync: unknown }).existsSync = (p: string) => (touched.push(String(p)), realExists(p));
    for (const p of bad) assert.throws(() => resolveInRoot(root, p), /outside the project/, p);
  } finally {
    (fs as { existsSync: unknown }).existsSync = realExists;
  }
  assert.deepEqual(touched, [], 'no fs existence probe for a refused path');
});

test('relative paths and absolute paths already inside the root are accepted', () => {
  const root = tempDir('lt-ok');
  assert.equal(lexicalToolPath(root, 'src/a.ts'), 'src/a.ts');
  assert.equal(lexicalToolPath(root, path.join(root, 'Src', 'b.ts')), path.join('Src', 'b.ts'));
  assert.equal(lexicalToolPath(root, root.toUpperCase()), '.');
  assert.equal(resolveInRoot(root, path.join(root, 'new', 'c.ts')), path.join(fs.realpathSync(root), 'new', 'c.ts'));
});

test('search_files skips Library/Temp/obj/Intermediate/Build(s)/Logs', async () => {
  const root = tempDir('lt-skip');
  for (const d of ['Assets', 'Library', 'Temp', 'obj', 'Intermediate', 'Build', 'Builds', 'Logs']) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, d, 'f.txt'), 'needle here\n');
  }
  const r = await executeLocalTool(root, 'search_files', { pattern: 'needle' }, sig());
  assert.ok(r.ok);
  assert.deepEqual(r.output.split('\n'), ['Assets/f.txt:1: needle here']);
});

test('search_files: a catastrophic regex is stopped by the time limit, not the main thread', async () => {
  const root = tempDir('lt-redos');
  fs.writeFileSync(path.join(root, 'x.txt'), `${'a'.repeat(40)}!\n`);
  const t0 = Date.now();
  let ticks = 0;
  const iv = setInterval(() => ticks++, 50);
  const r = await searchFilesInWorker(
    { start: root, rootReal: fs.realpathSync(root), isFile: false, pattern: '^(a+)+$', timeMs: 500 },
    sig()
  );
  clearInterval(iv);
  assert.ok(Date.now() - t0 < 5000, 'returned on its time limit');
  assert.ok(ticks >= 5, 'main thread kept running while the regex spun');
  assert.match(r.output, /time limit/);
});

test('search_files honours Stop', async () => {
  const root = tempDir('lt-abort');
  fs.writeFileSync(path.join(root, 'x.txt'), `${'a'.repeat(40)}!\n`);
  const ac = new AbortController();
  const p = searchFilesInWorker(
    { start: root, rootReal: fs.realpathSync(root), isFile: false, pattern: '^(a+)+$', timeMs: 30_000 },
    ac.signal
  );
  setTimeout(() => ac.abort(), 200);
  const t0 = Date.now();
  const r = await p;
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(r.ok, false);
  assert.match(r.output, /stopped by the user/);
});

test('search_files refuses overly long patterns', async () => {
  const root = tempDir('lt-long');
  const r = await executeLocalTool(root, 'search_files', { pattern: 'a'.repeat(5000) }, sig());
  assert.equal(r.ok, false);
});

test('run_command forces UTF-8 output before the command', () => {
  const args = powershellArgs('Get-Date');
  assert.equal(args[args.length - 1].endsWith('Get-Date'), true);
  assert.match(args[args.length - 1], /OutputEncoding = New-Object System\.Text\.UTF8Encoding \$false/);
});
