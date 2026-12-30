import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

describe('Windows installer & release workflow invariants', () => {
  test('build-installer.mjs is valid plain Node ESM and verifies install layout', async () => {
    const scriptPath = path.join(ROOT, 'scripts', 'build-installer.mjs');
    execFileSync(process.execPath, ['--check', scriptPath], { stdio: 'pipe' });

    const mod = await import(pathToFileURL(scriptPath).href);
    assert.equal(mod.installerFilenameForVersion('2.3.2'), 'Chud-Code-v2.3.2-win-x64-Setup.exe');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chudcode-inst-unit-'));
    try {
      const files = [
        'Chud Code.exe',
        path.join('resources', 'app', 'package.json'),
        path.join('resources', 'app', 'build-info.json'),
        path.join('resources', 'app', 'dist', 'index.html'),
        path.join('resources', 'app', 'dist-electron', 'main.cjs'),
        path.join('resources', 'app', 'dist-electron', 'preload.cjs'),
        path.join('resources', 'app', 'dist-mobile', 'index.html'),
        path.join('resources', 'app', 'scripts', 'raiden-ctl.mjs'),
      ];
      for (const rel of files) {
        const full = path.join(tmpDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(
          full,
          rel.endsWith('build-info.json') ? JSON.stringify({ commit: 'abc1234' }) : 'ok',
          'utf8'
        );
      }

      mod.verifyInstalledDir(tmpDir, 'abc1234');
      assert.throws(() => mod.verifyInstalledDir(tmpDir, 'deadbeef'), /commit mismatch/);
      fs.unlinkSync(path.join(tmpDir, 'Chud Code.exe'));
      assert.throws(() => mod.verifyInstalledDir(tmpDir), /missing required file/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Inno Setup script configures per-user updater-compatible install layout', () => {
    const iss = fs.readFileSync(path.join(ROOT, 'scripts', 'chudcode-installer.iss'), 'utf8');
    // Per-user install so resources/ stays writable for AutoUpdaterService (electron/autoUpdater.ts)
    assert.match(iss, /^PrivilegesRequired=lowest$/m);
    assert.match(iss, /^DefaultDirName=\{localappdata\}\\Programs\\\{#MyAppName\}$/m);
    // Stable AppId for clean in-place upgrades
    assert.match(iss, /^AppId=\{\{[0-9A-F-]+\}$/m);
    // Clean up stale auto-update staging dirs on upgrade and uninstall
    assert.match(iss, /Name: "\{app\}\\resources\\app\.pending"/);
    assert.match(iss, /Name: "\{app\}\\resources\\app\.old"/);
    assert.match(iss, /Name: "\{app\}\\resources\\\.update-tmp"/);
    // Packages the full standalone release folder
    assert.match(iss, /Source: "\{#MyAppSourceDir\}\\\*"/);
  });

  test('release workflow runs typecheck, unit tests, builds & verifies installer, and publishes both Setup.exe and ZIP', () => {
    const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
    assert.match(yml, /npm run typecheck/);
    assert.match(yml, /npm test/);
    assert.match(yml, /npm run build:exe -- --full/);
    assert.match(yml, /node scripts\/build-installer\.mjs --verify/);
    assert.match(yml, /Chud-Code-\$TAG-win-x64-Setup\.exe/);
    assert.match(yml, /Chud-Code-\$TAG-win-x64\.zip/);
  });

  test('auto-release rolling workflow stages raiden-ctl.mjs and win32RestoreCloak.node alongside app bundles', () => {
    const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'auto-release.yml'), 'utf8');
    assert.match(yml, /raiden-ctl\.mjs/);
    assert.match(yml, /win32RestoreCloak\.node/);
    assert.match(yml, /app-bundle\.zip/);
    assert.match(yml, /update-manifest\.json/);
  });
});
