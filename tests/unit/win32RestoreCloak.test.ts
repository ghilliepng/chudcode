import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { resolveWin32RestoreCloakPath } from '../../electron/win32RestoreCloak';

test('resolveWin32RestoreCloakPath locates compiled addon from electron/ and dist-electron/', () => {
  const fromElectron = resolveWin32RestoreCloakPath(path.resolve('electron'));
  const fromDistElectron = resolveWin32RestoreCloakPath(path.resolve('dist-electron'));
  assert.ok(fromElectron && fromElectron.endsWith('win32RestoreCloak.node'));
  assert.equal(fromDistElectron, fromElectron);
});

test('win32RestoreCloak.node loads in-process on win32 x64 and rejects invalid HWND safely', () => {
  if (process.platform !== 'win32' || process.arch !== 'x64') return;
  const addonPath = resolveWin32RestoreCloakPath(path.resolve('electron'));
  assert.ok(addonPath);
  const req = createRequire(path.resolve('package.json'));
  const addon = req(addonPath) as {
    install: (buf: Buffer, ms?: number) => number;
    remove: (buf: Buffer) => number;
    getCloakCount: (buf: Buffer) => number;
  };
  assert.equal(typeof addon.install, 'function');
  assert.equal(typeof addon.remove, 'function');
  assert.equal(typeof addon.getCloakCount, 'function');

  const zeroHwnd = Buffer.alloc(8);
  assert.equal(addon.install(zeroHwnd, 60), 0);
  assert.equal(addon.remove(zeroHwnd), 0);
  assert.equal(addon.getCloakCount(zeroHwnd), 0);
});
