// Data-folder lockfile (AUDIT-PLAN 0.3): a dev build and the packaged build can't share %APPDATA%\ChudCode.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { acquireDataDirLock, LOCK_FILE_NAME } from '../../electron/instanceLock';
import { tempDir } from '../helpers/tmp';

const alive = (names: Record<number, string>) => (pid: number) => names[pid] ?? null;

test('the first instance gets the lock; a live second build is refused', () => {
  const dir = tempDir('lock');
  const a = acquireDataDirLock(dir, { pid: 100, exe: 'Chud Code.exe', processImageName: alive({ 100: 'Chud Code.exe' }) });
  assert.equal(a.ok, true);
  const b = acquireDataDirLock(dir, { pid: 200, exe: 'electron.exe', processImageName: alive({ 100: 'Chud Code.exe', 200: 'electron.exe' }) });
  assert.equal(b.ok, false);
  if (!b.ok) assert.equal(b.owner.pid, 100);
  if (a.ok) a.release();
  assert.equal(fs.existsSync(path.join(dir, LOCK_FILE_NAME)), false);
  const c = acquireDataDirLock(dir, { pid: 200, exe: 'electron.exe', processImageName: alive({ 200: 'electron.exe' }) });
  assert.equal(c.ok, true);
});

test('a lock left by a crashed instance is taken over', () => {
  const dir = tempDir('lock-stale');
  fs.writeFileSync(path.join(dir, LOCK_FILE_NAME), JSON.stringify({ pid: 4242, exe: 'Chud Code.exe', startedAt: 1 }));
  const r = acquireDataDirLock(dir, { pid: 1, exe: 'electron.exe', processImageName: alive({}) });
  assert.equal(r.ok, true);
});

test('a reused pid that now belongs to another program is stale', () => {
  const dir = tempDir('lock-reuse');
  fs.writeFileSync(path.join(dir, LOCK_FILE_NAME), JSON.stringify({ pid: 4242, exe: 'Chud Code.exe', startedAt: 1 }));
  const r = acquireDataDirLock(dir, { pid: 1, exe: 'electron.exe', processImageName: alive({ 4242: 'notepad.exe' }) });
  assert.equal(r.ok, true);
});

test('release only removes the lock while it is still ours', () => {
  const dir = tempDir('lock-release');
  const a = acquireDataDirLock(dir, { pid: 5, exe: 'x.exe', processImageName: alive({}) });
  assert.ok(a.ok);
  fs.writeFileSync(path.join(dir, LOCK_FILE_NAME), JSON.stringify({ pid: 6, exe: 'y.exe', startedAt: 2 }));
  if (a.ok) a.release();
  assert.equal(fs.existsSync(path.join(dir, LOCK_FILE_NAME)), true);
});

test('a brand-new unreadable lock (being written) is respected', () => {
  const dir = tempDir('lock-fresh');
  fs.writeFileSync(path.join(dir, LOCK_FILE_NAME), '');
  const r = acquireDataDirLock(dir, { pid: 1, exe: 'e.exe', processImageName: alive({}) });
  assert.equal(r.ok, false);
});
