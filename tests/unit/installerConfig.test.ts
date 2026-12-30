import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

describe('Windows installer & release workflow invariants', () => {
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
