import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const ISS_PATH = path.join(ROOT, 'scripts', 'chudcode-installer.iss');
const APP_DIR = path.join(ROOT, 'release', 'Chud Code');
const ICON_PATH = path.join(ROOT, 'build', 'icon.ico');
const OUT_DIR = path.join(ROOT, 'release');

export function findIsccExecutable(env = process.env) {
  const candidates = [
    env.INNO_ISCC,
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Inno Setup 6', 'ISCC.exe'),
    path.join(env.ProgramFiles || 'C:\\Program Files', 'Inno Setup 6', 'ISCC.exe'),
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'Inno Setup 6', 'ISCC.exe') : '',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  try {
    const out = execFileSync('where.exe', ['ISCC.exe'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim()
      .split(/\r?\n/)[0];
    if (out && fs.existsSync(out)) return out;
  } catch {
    // not on PATH
  }
  return null;
}

export function installerFilenameForVersion(version) {
  return `Chud-Code-v${version}-win-x64-Setup.exe`;
}

export function verifyInstalledDir(installDir, expectedCommit) {
  const required = [
    'Chud Code.exe',
    path.join('resources', 'app', 'package.json'),
    path.join('resources', 'app', 'build-info.json'),
    path.join('resources', 'app', 'dist', 'index.html'),
    path.join('resources', 'app', 'dist-electron', 'main.cjs'),
    path.join('resources', 'app', 'dist-electron', 'preload.cjs'),
    path.join('resources', 'app', 'dist-mobile', 'index.html'),
    path.join('resources', 'app', 'scripts', 'raiden-ctl.mjs'),
  ];
  for (const rel of required) {
    const full = path.join(installDir, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Installed app missing required file: ${rel}`);
    }
  }

  // Verify resources/ is user-writable so Chud Code's built-in auto-updater works without UAC.
  const resourcesDir = path.join(installDir, 'resources');
  const probe = path.join(resourcesDir, `.chud-updater-probe-${process.pid}`);
  fs.writeFileSync(probe, 'ok', 'utf8');
  fs.unlinkSync(probe);

  const info = JSON.parse(fs.readFileSync(path.join(installDir, 'resources', 'app', 'build-info.json'), 'utf8'));
  if (expectedCommit && info.commit !== expectedCommit) {
    throw new Error(`Installed build-info.json commit mismatch: got ${info.commit}, expected ${expectedCommit}`);
  }
}

async function main() {
  if (process.platform !== 'win32') {
    console.error('Windows installer compilation requires Windows with Inno Setup 6 (ISCC.exe).');
    process.exit(1);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = String(pkg.version || '').trim();
  if (!version) throw new Error('Missing version in package.json');

  if (!fs.existsSync(path.join(APP_DIR, 'Chud Code.exe'))) {
    throw new Error(`Missing packaged app at ${APP_DIR}. Run "npm run build:exe -- --full" first.`);
  }
  if (!fs.existsSync(ICON_PATH)) {
    throw new Error(`Missing icon at ${ICON_PATH}. Run "npm run build:exe -- --full" first.`);
  }

  const iscc = findIsccExecutable();
  if (!iscc) {
    throw new Error(
      'Inno Setup 6 (ISCC.exe) was not found. Install Inno Setup 6 or set INNO_ISCC to the full path of ISCC.exe.'
    );
  }

  const baseName = installerFilenameForVersion(version).replace(/\.exe$/i, '');
  const installerPath = path.join(OUT_DIR, `${baseName}.exe`);
  console.log(`Compiling Windows installer with ${iscc}...`);
  execFileSync(
    iscc,
    [
      '/Q',
      `/DMyAppVersion=${version}`,
      `/DMyAppSourceDir=${APP_DIR}`,
      `/DMyOutputDir=${OUT_DIR}`,
      `/DMyOutputBaseFilename=${baseName}`,
      `/DMyIconPath=${ICON_PATH}`,
      ISS_PATH,
    ],
    { stdio: 'inherit' }
  );

  if (!fs.existsSync(installerPath)) {
    throw new Error(`Expected installer output was not created: ${installerPath}`);
  }
  const sizeMb = (fs.statSync(installerPath).size / 1048576).toFixed(1);
  console.log(`Built installer: ${installerPath} (${sizeMb} MB)`);

  if (process.argv.includes('--verify')) {
    const tmpInstall = fs.mkdtempSync(path.join(os.tmpdir(), 'chudcode-installer-verify-'));
    const expectedCommit = process.env.GITHUB_SHA || undefined;
    try {
      console.log(`Verifying silent install into ${tmpInstall}...`);
      execFileSync(
        installerPath,
        ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/DIR=${tmpInstall}`, '/TASKS='],
        { stdio: 'inherit', timeout: 180_000 }
      );
      verifyInstalledDir(tmpInstall, expectedCommit);
      const uninstaller = path.join(tmpInstall, 'unins000.exe');
      if (!fs.existsSync(uninstaller)) {
        throw new Error(`Uninstaller was not generated at ${uninstaller}`);
      }
      console.log('Install layout and auto-updater writability verified; verifying silent uninstall...');
      execFileSync(uninstaller, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], {
        stdio: 'inherit',
        timeout: 120_000,
      });
      // Inno Setup's unins000.exe spawns a temp copy and returns immediately while uninstalling asynchronously.
      const exePath = path.join(tmpInstall, 'Chud Code.exe');
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && (fs.existsSync(exePath) || fs.existsSync(uninstaller))) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (fs.existsSync(exePath)) {
        throw new Error('Chud Code.exe remained after silent uninstall');
      }
      console.log('Installer silent install & uninstall verification passed.');
    } finally {
      try {
        fs.rmSync(tmpInstall, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
      } catch {
        // best-effort cleanup
      }
    }
  }
}

const isDirectRun = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
