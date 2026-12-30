// Validation and detached spawning for explicit local .exe launches (shell:launch-executable).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChildProcess, spawn } from 'node:child_process';
import {
  launchValidatedExecutable,
  validateExecutableLaunchPath,
} from '../../electron/launchExecutable';
import { isWithinRoot } from '../../electron/mainSecurity';
import { tempDir } from '../helpers/tmp';

const BS = String.fromCharCode(92);
const bs = (s: string) => s.replace(/~/g, BS);
const winOnly = { skip: process.platform !== 'win32' ? 'Windows local .exe validation' : false };

describe('validateExecutableLaunchPath', () => {
  const root = tempDir('launch-exe-allowed');
  const outside = tempDir('launch-exe-outside');
  const isAllowedPath = (p: string) => isWithinRoot(p, root);

  const gameExe = path.join(root, 'Game.exe');
  const spacedExe = path.join(root, 'My Game Build.EXE');
  const outsideExe = path.join(outside, 'Outside.exe');
  fs.writeFileSync(gameExe, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  fs.writeFileSync(spacedExe, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  fs.writeFileSync(outsideExe, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));

  test('accepts a normal local .exe path (including uppercase extension and spaces)', winOnly, () => {
    const res1 = validateExecutableLaunchPath(gameExe, { isAllowedPath });
    assert.deepEqual(res1, { ok: true, resolvedPath: fs.realpathSync.native(gameExe) });

    const res2 = validateExecutableLaunchPath(spacedExe, { isAllowedPath });
    assert.deepEqual(res2, { ok: true, resolvedPath: fs.realpathSync.native(spacedExe) });
  });

  test('accepts local file:/// and file://localhost/ URLs for an allowed .exe', winOnly, () => {
    const localUrl = pathToFileURL(spacedExe).toString();
    const res1 = validateExecutableLaunchPath(localUrl, { isAllowedPath });
    assert.deepEqual(res1, { ok: true, resolvedPath: fs.realpathSync.native(spacedExe) });

    const localhostUrl = localUrl.replace(/^file:\/\/\//i, 'file://localhost/');
    const res2 = validateExecutableLaunchPath(localhostUrl, { isAllowedPath });
    assert.deepEqual(res2, { ok: true, resolvedPath: fs.realpathSync.native(spacedExe) });
  });

  test('rejects UNC and device paths in every spelling', winOnly, () => {
    const badUnc = [
      '~~server~share~game.exe',
      '//server/share/game.exe',
      '/~server~share~game.exe',
      '~/server/share/game.exe',
      '~~?~C:~Windows~notepad.exe',
      '~~.~pipe~game.exe',
      '~~?~UNC~server~share~game.exe',
    ].map(bs);
    for (const p of badUnc) {
      const res = validateExecutableLaunchPath(p, { isAllowedPath: () => true });
      assert.equal(res.ok, false, `expected reject for UNC path: ${p}`);
    }
  });

  test('rejects http(s), other URL schemes, and remote file:// URLs', winOnly, () => {
    const badUrls = [
      'http://example.com/game.exe',
      'https://example.com/game.exe',
      'ftp://example.com/game.exe',
      'smb://host/share/game.exe',
      'javascript:alert(1)',
      'ms-msdt:/id%20PCWDiagnostic',
      'file://evilhost/share/game.exe',
      'file:////evilhost/share/game.exe',
      'file:///%5C%5Cevilhost/share/game.exe',
      'file:///%2F%2Fevilhost/share/game.exe',
      bs('file:///~~evilhost~share~game.exe'),
    ];
    for (const u of badUrls) {
      const res = validateExecutableLaunchPath(u, { isAllowedPath: () => true });
      assert.equal(res.ok, false, `expected reject for URL: ${u}`);
    }
  });

  test('rejects non-.exe file types even when they exist in an allowed folder', winOnly, () => {
    const nonExes = [
      'script.bat',
      'script.cmd',
      'script.ps1',
      'installer.msi',
      'shortcut.lnk',
      'saver.scr',
      'legacy.com',
      'macro.vbs',
      'code.js',
      'lib.dll',
      'readme.txt',
      'disguised.exe.lnk',
      'noext',
    ];
    for (const name of nonExes) {
      const file = path.join(root, name);
      fs.writeFileSync(file, 'dummy');
      const res = validateExecutableLaunchPath(file, { isAllowedPath });
      assert.equal(res.ok, false, `expected reject for non-exe: ${name}`);
    }
  });

  test('rejects missing files and directories named *.exe', winOnly, () => {
    const missing = path.join(root, 'DoesNotExist.exe');
    const resMissing = validateExecutableLaunchPath(missing, { isAllowedPath });
    assert.equal(resMissing.ok, false);
    assert.match(resMissing.error, /not found/i);

    const dirNamedExe = path.join(root, 'Folder.exe');
    fs.mkdirSync(dirNamedExe, { recursive: true });
    const resDir = validateExecutableLaunchPath(dirNamedExe, { isAllowedPath });
    assert.equal(resDir.ok, false);
    assert.match(resDir.error, /not a regular file/i);
  });

  test('rejects relative, root-relative, drive-relative, empty, and non-string inputs', winOnly, () => {
    for (const bad of [
      '',
      '   ',
      'Game.exe',
      'sub\\Game.exe',
      '.\\Game.exe',
      '\\Windows\\notepad.exe',
      '/Windows/notepad.exe',
      'C:Game.exe',
      `${gameExe}\0.txt`,
      `${gameExe}\n`,
    ]) {
      const res = validateExecutableLaunchPath(bad, { isAllowedPath: () => true });
      assert.equal(res.ok, false, `expected reject for: ${JSON.stringify(bad)}`);
    }
    assert.equal(validateExecutableLaunchPath(null, { isAllowedPath: () => true }).ok, false);
    assert.equal(validateExecutableLaunchPath(123, { isAllowedPath: () => true }).ok, false);
  });

  test('rejects NTFS alternate data streams (ADS)', winOnly, () => {
    for (const ads of [
      `${gameExe}::$DATA`,
      `${gameExe}:hidden`,
      path.join(root, 'doc.txt:evil.exe'),
    ]) {
      const res = validateExecutableLaunchPath(ads, { isAllowedPath });
      assert.equal(res.ok, false, `expected reject for ADS: ${ads}`);
    }
  });

  test('rejects trailing dot and trailing space tricks', winOnly, () => {
    const localUrl = pathToFileURL(gameExe).toString();
    for (const tricky of [
      `${gameExe}.`,
      `${gameExe} `,
      `${gameExe}..`,
      `${gameExe}. `,
      `${localUrl}.`,
      `${localUrl}%20`,
    ]) {
      const res = validateExecutableLaunchPath(tricky, { isAllowedPath });
      assert.equal(res.ok, false, `expected reject for trailing trick: ${JSON.stringify(tricky)}`);
    }
  });

  test('rejects an .exe outside the allowed local paths', winOnly, () => {
    const res = validateExecutableLaunchPath(outsideExe, { isAllowedPath });
    assert.equal(res.ok, false);
    assert.match(res.error, /outside allowed/i);
  });

  test('rejects a junction inside an allowed folder that escapes to an outside .exe', winOnly, () => {
    const escapeJunction = path.join(root, 'linked-outside');
    fs.symlinkSync(outside, escapeJunction, 'junction');
    const escapedTarget = path.join(escapeJunction, 'Outside.exe');
    const res = validateExecutableLaunchPath(escapedTarget, { isAllowedPath });
    assert.equal(res.ok, false);
    assert.match(res.error, /outside allowed/i);
  });

  test('rejects non-Windows platforms', () => {
    const res = validateExecutableLaunchPath(gameExe, {
      isAllowedPath: () => true,
      platform: 'linux',
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /Windows/i);
  });
});

describe('launchValidatedExecutable', () => {
  test('spawns detached with no args, no shell, cwd=dirname, windowsHide=false, and calls unref()', async () => {
    const target = 'C:\\Games\\MyGame\\MyGame.exe';
    const calls: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
    let unrefCalled = false;

    const fakeSpawn = ((cmd: string, args: readonly string[], opts: Record<string, unknown>) => {
      calls.push({ cmd, args, opts });
      const child = new EventEmitter() as ChildProcess;
      child.unref = () => {
        unrefCalled = true;
        return child;
      };
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }) as unknown as typeof spawn;

    const res = await launchValidatedExecutable(target, fakeSpawn);
    assert.equal(res.ok, true);
    assert.equal(res.path, target);
    assert.ok(res.launchedAt);
    assert.equal(unrefCalled, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, target);
    assert.deepEqual(calls[0].args, []);
    assert.deepEqual(calls[0].opts, {
      cwd: path.dirname(target),
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    assert.equal('shell' in calls[0].opts, false);
  });

  test('returns a clear error when spawn emits an error event (e.g. blocked/EACCES)', async () => {
    const target = 'C:\\Games\\MyGame\\Blocked.exe';
    const fakeSpawn = (() => {
      const child = new EventEmitter() as ChildProcess;
      child.unref = () => child;
      const err = Object.assign(new Error('spawn EACCES'), { code: 'EACCES' });
      queueMicrotask(() => child.emit('error', err));
      return child;
    }) as unknown as typeof spawn;

    const res = await launchValidatedExecutable(target, fakeSpawn);
    assert.equal(res.ok, false);
    assert.equal(res.path, target);
    assert.match(res.error || '', /refused|access denied|blocked/i);
  });

  test('returns a clear error when spawn throws synchronously', async () => {
    const target = 'C:\\Games\\MyGame\\Bad.exe';
    const fakeSpawn = (() => {
      throw new Error('boom');
    }) as unknown as typeof spawn;

    const res = await launchValidatedExecutable(target, fakeSpawn);
    assert.equal(res.ok, false);
    assert.equal(res.path, target);
    assert.match(res.error || '', /boom/);
  });
});
