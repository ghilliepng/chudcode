import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { AutoUpdateStatus } from '../shared/types';

const execFileAsync = promisify(execFile);

export const AUTO_UPDATE_REPO = 'ghilliepng/chudcode';
export const AUTO_UPDATE_CHANNEL = 'rolling';
export const AUTO_UPDATE_MANIFEST_URL =
  `https://github.com/${AUTO_UPDATE_REPO}/releases/download/${AUTO_UPDATE_CHANNEL}/update-manifest.json`;
export const AUTO_UPDATE_RELEASES_URL = `https://github.com/${AUTO_UPDATE_REPO}/releases`;
export const NO_AUTO_UPDATE_MARKER = '.no-auto-update';
export const BUILD_INFO_FILE = 'build-info.json';
export const PENDING_APP_DIR = 'app.pending';
export const BACKUP_APP_DIR = 'app.old';
export const UPDATE_TMP_DIR = '.update-tmp';
export const UPDATE_STATE_FILE = 'auto-update-state.json';
export const UPDATED_FLAG_PREFIX = '--chud-updated-to=';

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_BUNDLE_BYTES = 200 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MANIFEST_TIMEOUT_MS = 8_000;
const BUNDLE_TIMEOUT_MS = 60_000;
const MAX_FAILED_ATTEMPTS_PER_COMMIT = 2;

export interface BuildInfo {
  version: string;
  commit: string;
  shortCommit?: string;
  builtAt?: string;
  electronVersion?: string;
  channel?: string;
}

export interface UpdateManifest {
  schemaVersion: 1;
  version: string;
  commit: string;
  shortCommit: string;
  builtAt: string;
  electronVersion: string;
  asset: string;
  url: string;
  size: number;
  sha256: string;
  notes?: string;
}

export interface AutoUpdateState {
  failedAttempts: Record<string, number>;
  lastCheckedAt?: number;
  lastError?: string;
}

export interface SkipCheckContext {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  appDir: string;
  installDir: string;
  env: NodeJS.ProcessEnv;
  argv: string[];
  settingEnabled?: boolean;
  existsSync?: (p: string) => boolean;
}

export type SkipCheckResult = { skip: false } | { skip: true; reason: string };

const COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export function isAllowedUpdateUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'github.com' || host.endsWith('.githubusercontent.com');
  } catch {
    return false;
  }
}

export function isSafeZipEntryPath(entryName: string): boolean {
  if (!entryName || entryName.includes('\0')) return false;
  if (/^[a-zA-Z]:/.test(entryName)) return false;
  if (entryName.startsWith('/') || entryName.startsWith('\\')) return false;
  const parts = entryName.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.some((p) => p === '..' || p === '.')) return false;
  return true;
}

export function getElectronMajor(version?: string | null): number | null {
  if (!version) return null;
  const m = /^(\d+)/.exec(version.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function isElectronMajorCompatible(localVersion?: string | null, remoteVersion?: string | null): boolean {
  const localMajor = getElectronMajor(localVersion);
  const remoteMajor = getElectronMajor(remoteVersion);
  if (localMajor === null || remoteMajor === null) return false;
  return localMajor === remoteMajor;
}

export function isInsideSourceCheckout(
  appDir: string,
  existsSync: (p: string) => boolean = fs.existsSync
): boolean {
  let current = path.resolve(appDir);
  for (let i = 0; i < 6; i++) {
    if (existsSync(path.join(current, '.git')) && existsSync(path.join(current, 'package.json'))) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

export function shouldSkipAutoUpdate(ctx: SkipCheckContext): SkipCheckResult {
  const exists = ctx.existsSync ?? fs.existsSync;
  if (!ctx.isPackaged) return { skip: true, reason: 'not-packaged' };
  if (ctx.platform !== 'win32') return { skip: true, reason: 'unsupported-platform' };
  const envDisable = (ctx.env.CHUD_DISABLE_AUTO_UPDATE || '').trim().toLowerCase();
  if (envDisable === '1' || envDisable === 'true') {
    return { skip: true, reason: 'env-disabled' };
  }
  if (ctx.argv.includes('--no-auto-update')) {
    return { skip: true, reason: 'flag-disabled' };
  }
  if (ctx.settingEnabled === false) {
    return { skip: true, reason: 'setting-disabled' };
  }
  if (exists(path.join(ctx.installDir, NO_AUTO_UPDATE_MARKER))) {
    return { skip: true, reason: 'marker-file' };
  }
  if (isInsideSourceCheckout(ctx.appDir, exists)) {
    return { skip: true, reason: 'source-checkout' };
  }
  return { skip: false };
}

export function validateUpdateManifest(raw: unknown): UpdateManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  const version = typeof obj.version === 'string' ? obj.version.trim() : '';
  const commit = typeof obj.commit === 'string' ? obj.commit.trim().toLowerCase() : '';
  const shortCommit =
    typeof obj.shortCommit === 'string' && obj.shortCommit.trim()
      ? obj.shortCommit.trim().toLowerCase()
      : commit.slice(0, 7);
  const builtAt = typeof obj.builtAt === 'string' ? obj.builtAt.trim() : '';
  const electronVersion = typeof obj.electronVersion === 'string' ? obj.electronVersion.trim() : '';
  const asset = typeof obj.asset === 'string' ? obj.asset.trim() : '';
  const url = typeof obj.url === 'string' ? obj.url.trim() : '';
  const size = typeof obj.size === 'number' ? obj.size : NaN;
  const sha256 = typeof obj.sha256 === 'string' ? obj.sha256.trim().toLowerCase() : '';
  const notes = typeof obj.notes === 'string' ? obj.notes.trim().slice(0, 300) : undefined;

  if (!version || !COMMIT_RE.test(commit) || !electronVersion || !asset) return null;
  if (!SHA256_RE.test(sha256)) return null;
  if (!Number.isInteger(size) || size <= 0 || size > MAX_BUNDLE_BYTES) return null;
  if (!isAllowedUpdateUrl(url)) return null;

  return {
    schemaVersion: 1,
    version,
    commit,
    shortCommit,
    builtAt,
    electronVersion,
    asset,
    url,
    size,
    sha256,
    notes,
  };
}

export function getUpdatedFlagCommit(argv: string[]): string | null {
  for (const arg of argv) {
    if (arg.startsWith(UPDATED_FLAG_PREFIX)) {
      const value = arg.slice(UPDATED_FLAG_PREFIX.length).trim().toLowerCase();
      if (COMMIT_RE.test(value)) return value;
    }
  }
  return null;
}

export function shouldApplyUpdate(opts: {
  localBuild: BuildInfo | null;
  manifest: UpdateManifest;
  argv: string[];
  state: AutoUpdateState;
}): { apply: true } | { apply: false; reason: string } {
  const localCommit = opts.localBuild?.commit?.trim().toLowerCase() || '';
  if (localCommit && localCommit === opts.manifest.commit) {
    return { apply: false, reason: 'up-to-date' };
  }
  const justUpdatedTo = getUpdatedFlagCommit(opts.argv);
  if (justUpdatedTo && justUpdatedTo === opts.manifest.commit) {
    return { apply: false, reason: 'just-updated' };
  }
  const attempts = opts.state.failedAttempts[opts.manifest.commit] || 0;
  if (attempts >= MAX_FAILED_ATTEMPTS_PER_COMMIT) {
    return { apply: false, reason: 'backoff' };
  }
  return { apply: true };
}

export function readBuildInfo(appDir: string): BuildInfo | null {
  try {
    const raw = fs.readFileSync(path.join(appDir, BUILD_INFO_FILE), 'utf8');
    const parsed = JSON.parse(raw) as Partial<BuildInfo>;
    if (!parsed || typeof parsed !== 'object') return null;
    const commit = typeof parsed.commit === 'string' ? parsed.commit.trim().toLowerCase() : '';
    const version = typeof parsed.version === 'string' ? parsed.version.trim() : '';
    if (!commit && !version) return null;
    return {
      version: version || '0.0.0',
      commit,
      shortCommit: typeof parsed.shortCommit === 'string' ? parsed.shortCommit : commit.slice(0, 7),
      builtAt: typeof parsed.builtAt === 'string' ? parsed.builtAt : undefined,
      electronVersion: typeof parsed.electronVersion === 'string' ? parsed.electronVersion : undefined,
      channel: typeof parsed.channel === 'string' ? parsed.channel : undefined,
    };
  } catch {
    return null;
  }
}

export function hasValidAppLayout(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, 'package.json')) &&
    fs.existsSync(path.join(dir, 'dist', 'index.html')) &&
    fs.existsSync(path.join(dir, 'dist-electron', 'main.cjs'))
  );
}

function readUpdateState(dataDir: string): AutoUpdateState {
  try {
    const raw = fs.readFileSync(path.join(dataDir, UPDATE_STATE_FILE), 'utf8');
    const parsed = JSON.parse(raw) as Partial<AutoUpdateState>;
    const failedAttempts: Record<string, number> = {};
    if (parsed.failedAttempts && typeof parsed.failedAttempts === 'object') {
      for (const [k, v] of Object.entries(parsed.failedAttempts)) {
        if (COMMIT_RE.test(k) && typeof v === 'number' && Number.isFinite(v) && v > 0) {
          failedAttempts[k.toLowerCase()] = Math.floor(v);
        }
      }
    }
    return {
      failedAttempts,
      lastCheckedAt: typeof parsed.lastCheckedAt === 'number' ? parsed.lastCheckedAt : undefined,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : undefined,
    };
  } catch {
    return { failedAttempts: {} };
  }
}

function writeUpdateState(dataDir: string, state: AutoUpdateState): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    // Keep only the 10 most recent failed commit entries so state stays tiny.
    const entries = Object.entries(state.failedAttempts).slice(-10);
    const next: AutoUpdateState = {
      ...state,
      failedAttempts: Object.fromEntries(entries),
    };
    fs.writeFileSync(path.join(dataDir, UPDATE_STATE_FILE), JSON.stringify(next, null, 2), 'utf8');
  } catch {
    // Non-fatal
  }
}

function isDirWritable(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    const probe = path.join(dir, `.chud-write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function downloadHttpsBuffer(url: string, maxBytes: number, timeoutMs: number, redirects = 0): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (!isAllowedUpdateUrl(url)) {
      reject(new Error(`Disallowed update URL host: ${url}`));
      return;
    }
    if (redirects > MAX_REDIRECTS) {
      reject(new Error('Too many redirects while fetching update manifest'));
      return;
    }
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': 'ChudCode-AutoUpdater',
          'Cache-Control': 'no-cache',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          downloadHttpsBuffer(nextUrl, maxBytes, timeoutMs, redirects + 1).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status} fetching ${url}`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new Error('Update manifest exceeded max size'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('Update manifest request timed out')));
    req.on('error', reject);
  });
}

function downloadHttpsFileWithSha256(
  url: string,
  destPath: string,
  maxBytes: number,
  timeoutMs: number,
  redirects = 0
): Promise<{ size: number; sha256: string }> {
  return new Promise((resolve, reject) => {
    if (!isAllowedUpdateUrl(url)) {
      reject(new Error(`Disallowed update URL host: ${url}`));
      return;
    }
    if (redirects > MAX_REDIRECTS) {
      reject(new Error('Too many redirects while downloading update bundle'));
      return;
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': 'ChudCode-AutoUpdater',
          'Cache-Control': 'no-cache',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          downloadHttpsFileWithSha256(nextUrl, destPath, maxBytes, timeoutMs, redirects + 1).then(
            resolve,
            reject
          );
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status} downloading update bundle`));
          return;
        }
        const hash = crypto.createHash('sha256');
        const out = fs.createWriteStream(destPath);
        let total = 0;
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          out.destroy();
          try {
            fs.unlinkSync(destPath);
          } catch {
            // ignore
          }
          reject(err);
        };
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy();
            fail(new Error('Update bundle exceeded max allowed size'));
            return;
          }
          hash.update(chunk);
        });
        res.pipe(out);
        out.on('finish', () => {
          if (settled) return;
          settled = true;
          resolve({ size: total, sha256: hash.digest('hex') });
        });
        out.on('error', (err) => fail(err));
        res.on('error', (err) => fail(err));
      }
    );
    req.on('timeout', () => req.destroy(new Error('Update bundle download timed out')));
    req.on('error', reject);
  });
}

export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export async function extractZipSafelyOnWindows(zipPath: string, destDir: string): Promise<void> {
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '$zipPath = $env:CHUD_ZIP_PATH',
    '$destDir = [System.IO.Path]::GetFullPath($env:CHUD_DEST_DIR)',
    'if (Test-Path -LiteralPath $destDir) { Remove-Item -LiteralPath $destDir -Recurse -Force }',
    'New-Item -ItemType Directory -Path $destDir -Force | Out-Null',
    '$destPrefix = if ($destDir.EndsWith("\\")) { $destDir } else { $destDir + "\\" }',
    '$zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)',
    'try {',
    '  foreach ($entry in $zip.Entries) {',
    '    $name = $entry.FullName',
    '    if ([string]::IsNullOrEmpty($name)) { continue }',
    '    if ($name.Contains("`0") -or $name -match "^[a-zA-Z]:" -or $name.StartsWith("/") -or $name.StartsWith("\\")) {',
    '      throw "Unsafe zip entry path: $name"',
    '    }',
    '    $norm = $name -replace "/", "\\"',
    '    $target = [System.IO.Path]::GetFullPath((Join-Path $destDir $norm))',
    '    if (-not $target.StartsWith($destPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {',
    '      throw "Zip entry escapes destination: $name"',
    '    }',
    '    if ($name.EndsWith("/") -or $name.EndsWith("\\")) {',
    '      New-Item -ItemType Directory -Path $target -Force | Out-Null',
    '    } else {',
    '      $parent = Split-Path -Path $target -Parent',
    '      if (-not (Test-Path -LiteralPath $parent)) {',
    '        New-Item -ItemType Directory -Path $parent -Force | Out-Null',
    '      }',
    '      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)',
    '    }',
    '  }',
    '} finally {',
    '  $zip.Dispose()',
    '}',
  ].join('\n');

  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShellCommand(psScript)],
    {
      env: {
        ...process.env,
        CHUD_ZIP_PATH: zipPath,
        CHUD_DEST_DIR: destDir,
      },
      windowsHide: true,
      timeout: 60_000,
    }
  );
}

/**
 * Spawns a detached PowerShell helper that waits for the current Chud Code process to exit,
 * swaps resources/app.pending into resources/app (with rollback to app.old on failure),
 * cleans up temp directories, and optionally relaunches Chud Code.exe.
 */
export function spawnPendingSwapHelper(opts: {
  resourcesDir: string;
  exePath: string;
  commit: string;
  relaunch: boolean;
  pid?: number;
}): boolean {
  const pendingDir = path.join(opts.resourcesDir, PENDING_APP_DIR);
  if (!hasValidAppLayout(pendingDir)) return false;

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    '$pidToWait = [int]$env:CHUD_WAIT_PID',
    '$resDir = $env:CHUD_RES_DIR',
    '$exePath = $env:CHUD_EXE_PATH',
    '$commit = $env:CHUD_COMMIT',
    '$relaunch = ($env:CHUD_RELAUNCH -eq "1")',
    '$appDir = Join-Path $resDir "app"',
    '$pendingDir = Join-Path $resDir "app.pending"',
    '$oldDir = Join-Path $resDir "app.old"',
    '$tmpDir = Join-Path $resDir ".update-tmp"',
    'for ($i = 0; $i -lt 120; $i++) {',
    '  $p = Get-Process -Id $pidToWait -ErrorAction SilentlyContinue',
    '  if (-not $p) { break }',
    '  Start-Sleep -Milliseconds 250',
    '}',
    'Start-Sleep -Milliseconds 250',
    'if (-not (Test-Path -LiteralPath (Join-Path $pendingDir "dist-electron\\main.cjs"))) { exit 1 }',
    'if (Test-Path -LiteralPath $oldDir) { Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '$movedOld = $false',
    'try {',
    '  if (Test-Path -LiteralPath $appDir) {',
    '    Move-Item -LiteralPath $appDir -Destination $oldDir -Force',
    '    $movedOld = $true',
    '  }',
    '  Move-Item -LiteralPath $pendingDir -Destination $appDir -Force',
    '  if (Test-Path -LiteralPath $oldDir) { Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '  if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '} catch {',
    '  if ($movedOld -and -not (Test-Path -LiteralPath $appDir) -and (Test-Path -LiteralPath $oldDir)) {',
    '    Move-Item -LiteralPath $oldDir -Destination $appDir -Force -ErrorAction SilentlyContinue',
    '  }',
    '}',
    'if ($relaunch -and (Test-Path -LiteralPath $exePath)) {',
    '  $arg = if ($commit) { "--chud-updated-to=$commit" } else { "" }',
    '  $workDir = Split-Path -Path $exePath -Parent',
    '  if ($arg) { Start-Process -FilePath $exePath -ArgumentList $arg -WorkingDirectory $workDir | Out-Null }',
    '  else { Start-Process -FilePath $exePath -WorkingDirectory $workDir | Out-Null }',
    '}',
  ].join('\n');

  try {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShellCommand(psScript)],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          CHUD_WAIT_PID: String(opts.pid ?? process.pid),
          CHUD_RES_DIR: opts.resourcesDir,
          CHUD_EXE_PATH: opts.exePath,
          CHUD_COMMIT: opts.commit,
          CHUD_RELAUNCH: opts.relaunch ? '1' : '0',
        },
      }
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface AutoUpdaterOptions {
  isPackaged: boolean;
  appDir: string;
  exePath: string;
  dataDir: string;
  electronVersion: string;
  manifestUrl?: string;
  releasesUrl?: string;
  getSettingEnabled: () => boolean;
  onStatus: (status: AutoUpdateStatus) => void;
  log?: (msg: string) => void;
  fetchManifest?: (url: string) => Promise<unknown>;
  downloadBundle?: (url: string, destPath: string) => Promise<{ size: number; sha256: string }>;
  extractZip?: (zipPath: string, destDir: string) => Promise<void>;
  spawnSwapHelper?: typeof spawnPendingSwapHelper;
}

export class AutoUpdaterService {
  private readonly resourcesDir: string;
  private readonly installDir: string;
  private readonly pendingDir: string;
  private readonly tmpDir: string;
  private readonly manifestUrl: string;
  private readonly releasesUrl: string;
  private status: AutoUpdateStatus = { state: 'idle' };
  private checkPromise: Promise<AutoUpdateStatus> | null = null;
  private pendingCommit: string | null = null;
  private swapLaunched = false;

  constructor(private readonly opts: AutoUpdaterOptions) {
    this.resourcesDir = path.dirname(opts.appDir);
    this.installDir = path.dirname(this.resourcesDir);
    this.pendingDir = path.join(this.resourcesDir, PENDING_APP_DIR);
    this.tmpDir = path.join(this.resourcesDir, UPDATE_TMP_DIR);
    this.manifestUrl = opts.manifestUrl || AUTO_UPDATE_MANIFEST_URL;
    this.releasesUrl = opts.releasesUrl || AUTO_UPDATE_RELEASES_URL;
  }

  getStatus(): AutoUpdateStatus {
    return { ...this.status };
  }

  hasPendingUpdate(): boolean {
    return !!this.pendingCommit && hasValidAppLayout(this.pendingDir);
  }

  private setStatus(next: AutoUpdateStatus): AutoUpdateStatus {
    this.status = next;
    this.opts.onStatus(this.getStatus());
    return this.getStatus();
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  /**
   * Call on launch before creating windows/services.
   * If a verified resources/app.pending bundle is already waiting from a prior launch,
   * triggers the detached swap-and-relaunch helper and returns true so the caller exits immediately.
   */
  applyPendingOnLaunchIfNeeded(argv: string[] = process.argv): boolean {
    const skip = shouldSkipAutoUpdate({
      isPackaged: this.opts.isPackaged,
      platform: process.platform,
      appDir: this.opts.appDir,
      installDir: this.installDir,
      env: process.env,
      argv,
      settingEnabled: this.opts.getSettingEnabled(),
    });
    if (skip.skip) return false;
    if (!hasValidAppLayout(this.pendingDir)) return false;

    const pendingInfo = readBuildInfo(this.pendingDir);
    const localInfo = readBuildInfo(this.opts.appDir);
    if (!pendingInfo?.commit) return false;

    if (localInfo?.commit && localInfo.commit === pendingInfo.commit) {
      this.cleanupPending();
      return false;
    }
    const justUpdatedTo = getUpdatedFlagCommit(argv);
    if (justUpdatedTo && justUpdatedTo === pendingInfo.commit) {
      this.cleanupPending();
      return false;
    }
    if (
      pendingInfo.electronVersion &&
      !isElectronMajorCompatible(this.opts.electronVersion, pendingInfo.electronVersion)
    ) {
      this.cleanupPending();
      return false;
    }

    const helper = this.opts.spawnSwapHelper ?? spawnPendingSwapHelper;
    const launched = helper({
      resourcesDir: this.resourcesDir,
      exePath: this.opts.exePath,
      commit: pendingInfo.commit,
      relaunch: true,
    });
    if (launched) {
      this.swapLaunched = true;
      this.log(`applying pending update ${pendingInfo.shortCommit || pendingInfo.commit.slice(0, 7)} on launch`);
    }
    return launched;
  }

  /**
   * Call from app.on('before-quit'). If an update finished downloading while the user was working,
   * swap it in silently after exit (no relaunch) so next launch opens straight into the new version.
   */
  applyPendingOnQuit(): boolean {
    if (this.swapLaunched) return false;
    if (!this.pendingCommit || !hasValidAppLayout(this.pendingDir)) return false;
    const helper = this.opts.spawnSwapHelper ?? spawnPendingSwapHelper;
    const launched = helper({
      resourcesDir: this.resourcesDir,
      exePath: this.opts.exePath,
      commit: this.pendingCommit,
      relaunch: false,
    });
    if (launched) {
      this.swapLaunched = true;
      this.log(`scheduled pending update ${this.pendingCommit.slice(0, 7)} to apply after exit`);
    }
    return launched;
  }

  /**
   * Triggered by the user clicking "Restart & Update". Returns true if the swap-and-relaunch
   * helper was started (caller should then cleanly shut down and call app.exit(0)).
   */
  launchSwapAndRelaunch(): boolean {
    if (this.swapLaunched) return true;
    const commit = this.pendingCommit || readBuildInfo(this.pendingDir)?.commit || '';
    if (!commit || !hasValidAppLayout(this.pendingDir)) return false;
    const helper = this.opts.spawnSwapHelper ?? spawnPendingSwapHelper;
    const launched = helper({
      resourcesDir: this.resourcesDir,
      exePath: this.opts.exePath,
      commit,
      relaunch: true,
    });
    if (launched) {
      this.swapLaunched = true;
      this.log(`restarting to apply update ${commit.slice(0, 7)}`);
    }
    return launched;
  }

  checkAndStage(manual = false): Promise<AutoUpdateStatus> {
    if (this.checkPromise) return this.checkPromise;
    this.checkPromise = this.runCheckAndStage(manual).finally(() => {
      this.checkPromise = null;
    });
    return this.checkPromise;
  }

  private cleanupPending(): void {
    try {
      fs.rmSync(this.pendingDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    try {
      fs.rmSync(this.tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    this.pendingCommit = null;
  }

  private async runCheckAndStage(manual: boolean): Promise<AutoUpdateStatus> {
    const skip = shouldSkipAutoUpdate({
      isPackaged: this.opts.isPackaged,
      platform: process.platform,
      appDir: this.opts.appDir,
      installDir: this.installDir,
      env: process.env,
      argv: process.argv,
      settingEnabled: manual ? true : this.opts.getSettingEnabled(),
    });
    if (skip.skip) {
      return this.setStatus({ state: 'disabled', reason: skip.reason });
    }
    if (!isDirWritable(this.resourcesDir)) {
      this.log('resources folder is not writable; skipping auto-update');
      return this.setStatus({ state: 'disabled', reason: 'resources-not-writable' });
    }

    const localBuild = readBuildInfo(this.opts.appDir);
    const state = readUpdateState(this.opts.dataDir);
    state.lastCheckedAt = Date.now();
    this.setStatus({ state: 'checking', currentCommit: localBuild?.shortCommit });

    let manifest: UpdateManifest | null;
    try {
      const raw = this.opts.fetchManifest
        ? await this.opts.fetchManifest(this.manifestUrl)
        : JSON.parse(
            (await downloadHttpsBuffer(this.manifestUrl, MAX_MANIFEST_BYTES, MANIFEST_TIMEOUT_MS)).toString('utf8')
          );
      manifest = validateUpdateManifest(raw);
      if (!manifest) throw new Error('Invalid update manifest');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Fail quietly when repo is private (404), offline, or unreachable.
      this.log(`update check skipped: ${message}`);
      state.lastError = message;
      writeUpdateState(this.opts.dataDir, state);
      return this.setStatus({
        state: manual ? 'error' : 'idle',
        currentCommit: localBuild?.shortCommit,
        error: manual ? message : undefined,
      });
    }

    const applyCheck = shouldApplyUpdate({
      localBuild,
      manifest,
      argv: process.argv,
      state,
    });
    if (!applyCheck.apply) {
      writeUpdateState(this.opts.dataDir, state);
      return this.setStatus({
        state: 'up-to-date',
        currentCommit: localBuild?.shortCommit,
        targetVersion: manifest.version,
        targetCommit: manifest.shortCommit,
      });
    }

    if (!isElectronMajorCompatible(this.opts.electronVersion, manifest.electronVersion)) {
      this.log(
        `update ${manifest.shortCommit} requires Electron ${manifest.electronVersion} (have ${this.opts.electronVersion})`
      );
      return this.setStatus({
        state: 'runtime-update-required',
        currentCommit: localBuild?.shortCommit,
        targetVersion: manifest.version,
        targetCommit: manifest.shortCommit,
        notes: manifest.notes,
        releasesUrl: this.releasesUrl,
      });
    }

    // Reuse an already-staged matching pending folder if present.
    if (hasValidAppLayout(this.pendingDir)) {
      const pendingInfo = readBuildInfo(this.pendingDir);
      if (pendingInfo?.commit === manifest.commit) {
        this.pendingCommit = manifest.commit;
        return this.setStatus({
          state: 'ready',
          currentCommit: localBuild?.shortCommit,
          targetVersion: manifest.version,
          targetCommit: manifest.shortCommit,
          notes: manifest.notes,
          releasesUrl: this.releasesUrl,
        });
      }
    }

    this.setStatus({
      state: 'downloading',
      currentCommit: localBuild?.shortCommit,
      targetVersion: manifest.version,
      targetCommit: manifest.shortCommit,
      notes: manifest.notes,
    });

    const zipPath = path.join(this.tmpDir, 'app-bundle.zip');
    try {
      const dl = this.opts.downloadBundle
        ? await this.opts.downloadBundle(manifest.url, zipPath)
        : await downloadHttpsFileWithSha256(manifest.url, zipPath, MAX_BUNDLE_BYTES, BUNDLE_TIMEOUT_MS);

      if (dl.size !== manifest.size) {
        throw new Error(`Size mismatch: expected ${manifest.size}, got ${dl.size}`);
      }
      if (dl.sha256.toLowerCase() !== manifest.sha256) {
        throw new Error(`SHA-256 mismatch for update ${manifest.shortCommit}`);
      }

      const extractor = this.opts.extractZip ?? extractZipSafelyOnWindows;
      await extractor(zipPath, this.pendingDir);

      if (!hasValidAppLayout(this.pendingDir)) {
        throw new Error('Extracted update bundle is missing required app files');
      }
      const extractedInfo = readBuildInfo(this.pendingDir);
      if (!extractedInfo?.commit || extractedInfo.commit !== manifest.commit) {
        throw new Error('Extracted update build-info commit does not match manifest');
      }

      // Clean up the zip immediately; keep only app.pending.
      fs.rmSync(this.tmpDir, { recursive: true, force: true });
      delete state.failedAttempts[manifest.commit];
      state.lastError = undefined;
      writeUpdateState(this.opts.dataDir, state);

      this.pendingCommit = manifest.commit;
      this.log(`staged update ${manifest.shortCommit} (${manifest.version})`);
      return this.setStatus({
        state: 'ready',
        currentCommit: localBuild?.shortCommit,
        targetVersion: manifest.version,
        targetCommit: manifest.shortCommit,
        notes: manifest.notes,
        releasesUrl: this.releasesUrl,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`update failed for ${manifest.shortCommit}: ${message}`);
      this.cleanupPending();
      state.failedAttempts[manifest.commit] = (state.failedAttempts[manifest.commit] || 0) + 1;
      state.lastError = message;
      writeUpdateState(this.opts.dataDir, state);
      return this.setStatus({
        state: manual ? 'error' : 'idle',
        currentCommit: localBuild?.shortCommit,
        targetVersion: manifest.version,
        targetCommit: manifest.shortCommit,
        error: manual ? message : undefined,
      });
    }
  }
}
