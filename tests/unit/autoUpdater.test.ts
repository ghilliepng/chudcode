import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AutoUpdaterService,
  BUILD_INFO_FILE,
  NO_AUTO_UPDATE_MARKER,
  PENDING_APP_DIR,
  encodePowerShellCommand,
  isAllowedUpdateUrl,
  isElectronMajorCompatible,
  isInsideSourceCheckout,
  isSafeZipEntryPath,
  shouldApplyUpdate,
  shouldSkipAutoUpdate,
  validateUpdateManifest,
  type UpdateManifest,
} from '../../electron/autoUpdater';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeAppLayout(dir: string, buildInfo?: Record<string, unknown>): void {
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist-electron'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'chudcode', version: '1.0.0' }));
  fs.writeFileSync(path.join(dir, 'dist', 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(dir, 'dist-electron', 'main.cjs'), '// main');
  if (buildInfo) {
    fs.writeFileSync(path.join(dir, BUILD_INFO_FILE), JSON.stringify(buildInfo));
  }
}

function makeManifest(overrides: Partial<UpdateManifest> = {}): UpdateManifest {
  const payload = Buffer.from('fake-bundle');
  return {
    schemaVersion: 1,
    version: '1.0.0',
    commit: 'b'.repeat(40),
    shortCommit: 'bbbbbbb',
    builtAt: '2026-12-21T05:00:00Z',
    electronVersion: '33.4.11',
    asset: 'app-bundle.zip',
    url: 'https://github.com/ghilliepng/chudcode/releases/download/rolling/app-bundle.zip',
    size: payload.length,
    sha256: crypto.createHash('sha256').update(payload).digest('hex'),
    notes: 'Test update',
    ...overrides,
  };
}

describe('autoUpdater', () => {
it('allowlist only permits HTTPS GitHub hosts', () => {
  assert.equal(isAllowedUpdateUrl('https://github.com/ghilliepng/chudcode/releases/download/rolling/app-bundle.zip'), true);
  assert.equal(isAllowedUpdateUrl('https://objects.githubusercontent.com/abc/def'), true);
  assert.equal(isAllowedUpdateUrl('https://release-assets.githubusercontent.com/abc'), true);
  assert.equal(isAllowedUpdateUrl('http://github.com/ghilliepng/chudcode/releases'), false);
  assert.equal(isAllowedUpdateUrl('https://github.com.evil.com/app-bundle.zip'), false);
  assert.equal(isAllowedUpdateUrl('https://example.com/app-bundle.zip'), false);
  assert.equal(isAllowedUpdateUrl('not-a-url'), false);
});

it('rejects unsafe zip entry paths (zip-slip)', () => {
  assert.equal(isSafeZipEntryPath('dist/index.html'), true);
  assert.equal(isSafeZipEntryPath('dist-electron/main.cjs'), true);
  assert.equal(isSafeZipEntryPath('../evil.exe'), false);
  assert.equal(isSafeZipEntryPath('dist/../../evil.exe'), false);
  assert.equal(isSafeZipEntryPath('/etc/passwd'), false);
  assert.equal(isSafeZipEntryPath('\\windows\\system32\\cmd.exe'), false);
  assert.equal(isSafeZipEntryPath('C:\\temp\\evil.exe'), false);
  assert.equal(isSafeZipEntryPath('dist/a\0b.js'), false);
});

it('skips dev, non-win32, flags, env, marker, and source checkouts', () => {
  const root = makeTempDir('chud-upd-skip-');
  try {
    const repoApp = path.join(root, 'repo', 'release', 'Chud Code', 'resources', 'app');
    const repoInstall = path.join(root, 'repo', 'release', 'Chud Code');
    fs.mkdirSync(path.join(root, 'repo', '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, 'repo', 'package.json'), '{}');
    fs.mkdirSync(repoApp, { recursive: true });

    const userInstall = path.join(root, 'Downloads', 'Chud Code');
    const userApp = path.join(userInstall, 'resources', 'app');
    fs.mkdirSync(userApp, { recursive: true });

    assert.equal(isInsideSourceCheckout(repoApp), true);
    assert.equal(isInsideSourceCheckout(userApp), false);

    // Author / source checkout is skipped automatically
    assert.deepEqual(
      shouldSkipAutoUpdate({
        isPackaged: true,
        platform: 'win32',
        appDir: repoApp,
        installDir: repoInstall,
        env: {},
        argv: [],
        settingEnabled: true,
      }),
      { skip: true, reason: 'source-checkout' }
    );

    // Regular downloaded release folder auto-updates
    assert.deepEqual(
      shouldSkipAutoUpdate({
        isPackaged: true,
        platform: 'win32',
        appDir: userApp,
        installDir: userInstall,
        env: {},
        argv: [],
        settingEnabled: true,
      }),
      { skip: false }
    );

    // Unpackaged dev run skipped
    assert.equal(
      shouldSkipAutoUpdate({
        isPackaged: false,
        platform: 'win32',
        appDir: userApp,
        installDir: userInstall,
        env: {},
        argv: [],
        settingEnabled: true,
      }).skip,
      true
    );

    // Env override, CLI flag, setting disabled
    assert.deepEqual(
      shouldSkipAutoUpdate({
        isPackaged: true,
        platform: 'win32',
        appDir: userApp,
        installDir: userInstall,
        env: { CHUD_DISABLE_AUTO_UPDATE: '1' },
        argv: [],
        settingEnabled: true,
      }),
      { skip: true, reason: 'env-disabled' }
    );
    assert.deepEqual(
      shouldSkipAutoUpdate({
        isPackaged: true,
        platform: 'win32',
        appDir: userApp,
        installDir: userInstall,
        env: {},
        argv: ['--no-auto-update'],
        settingEnabled: true,
      }),
      { skip: true, reason: 'flag-disabled' }
    );
    assert.deepEqual(
      shouldSkipAutoUpdate({
        isPackaged: true,
        platform: 'win32',
        appDir: userApp,
        installDir: userInstall,
        env: {},
        argv: [],
        settingEnabled: false,
      }),
      { skip: true, reason: 'setting-disabled' }
    );

    // Marker file opt-out
    fs.writeFileSync(path.join(userInstall, NO_AUTO_UPDATE_MARKER), '');
    assert.deepEqual(
      shouldSkipAutoUpdate({
        isPackaged: true,
        platform: 'win32',
        appDir: userApp,
        installDir: userInstall,
        env: {},
        argv: [],
        settingEnabled: true,
      }),
      { skip: true, reason: 'marker-file' }
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('validates manifest schema and Electron major version compatibility', () => {
  const valid = makeManifest();
  assert.ok(validateUpdateManifest(valid));
  assert.equal(validateUpdateManifest({ ...valid, schemaVersion: 2 }), null);
  assert.equal(validateUpdateManifest({ ...valid, url: 'https://evil.example/a.zip' }), null);
  assert.equal(validateUpdateManifest({ ...valid, sha256: 'short' }), null);
  assert.equal(validateUpdateManifest({ ...valid, commit: 'not-a-sha' }), null);
  assert.equal(validateUpdateManifest({ ...valid, size: 0 }), null);
  assert.equal(validateUpdateManifest({ ...valid, size: 999 * 1024 * 1024 }), null);

  assert.equal(isElectronMajorCompatible('33.4.11', '33.2.1'), true);
  assert.equal(isElectronMajorCompatible('33.4.11', '34.0.0'), false);
  assert.equal(isElectronMajorCompatible('', '33.4.11'), false);
});

it('enforces up-to-date, loop guard, and failure backoff', () => {
  const manifest = makeManifest();
  assert.deepEqual(
    shouldApplyUpdate({
      localBuild: { version: '1.0.0', commit: manifest.commit },
      manifest,
      argv: [],
      state: { failedAttempts: {} },
    }),
    { apply: false, reason: 'up-to-date' }
  );
  assert.deepEqual(
    shouldApplyUpdate({
      localBuild: { version: '1.0.0', commit: 'a'.repeat(40) },
      manifest,
      argv: [`--chud-updated-to=${manifest.commit}`],
      state: { failedAttempts: {} },
    }),
    { apply: false, reason: 'just-updated' }
  );
  assert.deepEqual(
    shouldApplyUpdate({
      localBuild: { version: '1.0.0', commit: 'a'.repeat(40) },
      manifest,
      argv: [],
      state: { failedAttempts: { [manifest.commit]: 2 } },
    }),
    { apply: false, reason: 'backoff' }
  );
  assert.deepEqual(
    shouldApplyUpdate({
      localBuild: { version: '1.0.0', commit: 'a'.repeat(40) },
      manifest,
      argv: [],
      state: { failedAttempts: { [manifest.commit]: 1 } },
    }),
    { apply: true }
  );
});

it('stages verified bundle, rejects bad sha256, flags runtime mismatch', async () => {
  const root = makeTempDir('chud-upd-svc-');
  try {
    const installDir = path.join(root, 'Chud Code');
    const resourcesDir = path.join(installDir, 'resources');
    const appDir = path.join(resourcesDir, 'app');
    const dataDir = path.join(root, 'data');
    const exePath = path.join(installDir, 'Chud Code.exe');
    writeAppLayout(appDir, { version: '1.0.0', commit: 'a'.repeat(40), shortCommit: 'aaaaaaa', electronVersion: '33.4.11' });
    fs.writeFileSync(exePath, '');

    const manifest = makeManifest();

    // 1. Electron major mismatch => runtime-update-required (no download attempted)
    let downloaded = false;
    const mismatchSvc = new AutoUpdaterService({
      isPackaged: true,
      appDir,
      exePath,
      dataDir,
      electronVersion: '33.4.11',
      getSettingEnabled: () => true,
      onStatus: () => {},
      fetchManifest: async () => ({ ...manifest, electronVersion: '34.0.0' }),
      downloadBundle: async () => {
        downloaded = true;
        return { size: manifest.size, sha256: manifest.sha256 };
      },
    });
    if (process.platform === 'win32') {
      const st = await mismatchSvc.checkAndStage(true);
      assert.equal(st.state, 'runtime-update-required');
      assert.equal(downloaded, false);
    }

    // 2. Bad sha256 => rejected and pending cleaned up
    const badHashSvc = new AutoUpdaterService({
      isPackaged: true,
      appDir,
      exePath,
      dataDir,
      electronVersion: '33.4.11',
      getSettingEnabled: () => true,
      onStatus: () => {},
      fetchManifest: async () => manifest,
      downloadBundle: async (_url, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, 'tampered');
        return { size: manifest.size, sha256: '0'.repeat(64) };
      },
    });
    if (process.platform === 'win32') {
      const st = await badHashSvc.checkAndStage(true);
      assert.equal(st.state, 'error');
      assert.equal(badHashSvc.hasPendingUpdate(), false);
    }

    // 3. Valid bundle => staged cleanly in app.pending and launchSwapAndRelaunch invokes helper
    let swapCalledWith: { relaunch: boolean; commit: string } | null = null;
    const okDataDir = path.join(root, 'data-ok');
    const okSvc = new AutoUpdaterService({
      isPackaged: true,
      appDir,
      exePath,
      dataDir: okDataDir,
      electronVersion: '33.4.11',
      getSettingEnabled: () => true,
      onStatus: () => {},
      fetchManifest: async () => manifest,
      downloadBundle: async (_url, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, 'fake-bundle');
        return { size: manifest.size, sha256: manifest.sha256 };
      },
      extractZip: async (_zip, destDir) => {
        writeAppLayout(destDir, {
          version: manifest.version,
          commit: manifest.commit,
          shortCommit: manifest.shortCommit,
          electronVersion: manifest.electronVersion,
        });
      },
      spawnSwapHelper: (opts) => {
        swapCalledWith = { relaunch: opts.relaunch, commit: opts.commit };
        return true;
      },
    });
    if (process.platform === 'win32') {
      const st = await okSvc.checkAndStage(false);
      assert.equal(st.state, 'ready');
      assert.equal(okSvc.hasPendingUpdate(), true);
      assert.equal(fs.existsSync(path.join(resourcesDir, PENDING_APP_DIR, 'dist-electron', 'main.cjs')), true);
      assert.equal(okSvc.launchSwapAndRelaunch(), true);
      assert.deepEqual(swapCalledWith, { relaunch: true, commit: manifest.commit });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('encodes PowerShell scripts as UTF-16LE base64 for -EncodedCommand', () => {
  const sample = 'Write-Output "ok"';
  const encoded = encodePowerShellCommand(sample);
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), sample);
});
});
