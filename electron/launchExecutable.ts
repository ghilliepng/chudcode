/**
 * Validation and detached launch for local Windows `.exe` files invoked from an explicit
 * user click + confirmation in the renderer (`shell:launch-executable`).
 *
 * Kept free of Electron and app state (callers inject `isAllowedPath`) so it can be unit tested.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeLocalPathInput } from '../shared/imagePath';
import type { LaunchExecutableResult } from '../shared/types';
import { isUncPath, isUnsafeFileUrl } from './mainSecurity';

export interface LaunchExecutableValidationOk {
  ok: true;
  resolvedPath: string;
}

export interface LaunchExecutableValidationErr {
  ok: false;
  error: string;
}

export type LaunchExecutableValidationResult =
  | LaunchExecutableValidationOk
  | LaunchExecutableValidationErr;

export interface ValidateExecutableOptions {
  /** Existing allowed-local-path check (e.g. `isAllowedLocalReadPath` in main.ts). */
  isAllowedPath: (absPath: string) => boolean;
  /** Platform override for unit tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

const WIN_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;
const NON_FILE_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;

function hasAlternateDataStream(p: string): boolean {
  // On Windows the only valid colon in a local path is the drive separator at index 1 (`C:`).
  return p.slice(2).includes(':');
}

function hasTrailingDotOrSpace(p: string): boolean {
  return /[. ]$/.test(p) || /[. ]$/.test(path.basename(p));
}

function formatSpawnError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES') {
      return `Windows refused to start this executable (access denied, blocked, or requires administrator approval): ${err.message}`;
    }
    if (code === 'ENOENT') {
      return `Executable could not be found: ${err.message}`;
    }
    if (code === 'ENOEXEC' || code === 'UNKNOWN') {
      return `Windows could not launch this executable (it may be blocked, corrupted, or require elevation): ${err.message}`;
    }
    return err.message;
  }
  return String(err);
}

/**
 * Validates that `rawPath` refers to an existing, allowed, regular local `.exe` file on Windows.
 * Rejects UNC/device paths, remote URLs, remote `file://` URLs, non-`.exe` extensions,
 * alternate data streams, trailing dot/space tricks, relative paths, missing targets,
 * directories, and symlinks/junctions that escape allowed paths or point at non-`.exe` targets.
 */
export function validateExecutableLaunchPath(
  rawPath: unknown,
  opts: ValidateExecutableOptions
): LaunchExecutableValidationResult {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return { ok: false, error: 'Launching .exe executables is only supported on Windows.' };
  }
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return { ok: false, error: 'No executable path was provided.' };
  }
  if (/[\0\r\n]/.test(rawPath)) {
    return { ok: false, error: 'Executable path contains invalid characters.' };
  }
  // Check trailing dot/space before any trimming/normalization can strip it.
  if (/[. ]$/.test(rawPath)) {
    return { ok: false, error: 'Executable path cannot end with a dot or space.' };
  }

  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, error: 'No executable path was provided.' };
  }

  // Reject http(s)://, ftp://, smb://, ms-*, javascript:, etc.
  if (NON_FILE_SCHEME_RE.test(trimmed) && !/^file:/i.test(trimmed)) {
    return { ok: false, error: 'Only local .exe file paths can be launched (URLs are not allowed).' };
  }
  if (/^file:/i.test(trimmed) && isUnsafeFileUrl(trimmed)) {
    return { ok: false, error: 'Remote or unsafe file URLs cannot be launched.' };
  }
  if (isUncPath(trimmed)) {
    return { ok: false, error: 'Network and UNC paths cannot be launched.' };
  }

  const normalized = normalizeLocalPathInput(trimmed);
  if (normalized === null || !normalized) {
    return { ok: false, error: 'Remote or invalid file paths cannot be launched.' };
  }

  // Re-check trailing dot/space and UNC after `file://` percent-decoding.
  if (/[. ]$/.test(normalized)) {
    return { ok: false, error: 'Executable path cannot end with a dot or space.' };
  }
  if (isUncPath(normalized)) {
    return { ok: false, error: 'Network and UNC paths cannot be launched.' };
  }
  if (!WIN_DRIVE_ABS_RE.test(normalized)) {
    return { ok: false, error: 'Executable path must be a local absolute path.' };
  }
  if (hasAlternateDataStream(normalized)) {
    return { ok: false, error: 'Alternate data streams are not allowed.' };
  }

  const resolved = path.resolve(normalized);
  if (isUncPath(resolved) || !WIN_DRIVE_ABS_RE.test(resolved)) {
    return { ok: false, error: 'Network and non-local paths cannot be launched.' };
  }
  if (hasAlternateDataStream(resolved) || hasTrailingDotOrSpace(resolved)) {
    return { ok: false, error: 'Invalid executable filename.' };
  }
  if (path.extname(resolved).toLowerCase() !== '.exe') {
    return { ok: false, error: 'Only .exe executables can be launched.' };
  }
  if (!opts.isAllowedPath(resolved)) {
    return { ok: false, error: 'Access denied: executable is outside allowed local paths.' };
  }

  // Resolve realpath so symlinks, junctions, and 8.3 aliases cannot escape allowed paths or
  // disguise a non-`.exe` target.
  let realPath: string;
  try {
    realPath = fs.realpathSync.native(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { ok: false, error: `Executable not found: ${resolved}` };
    }
    return {
      ok: false,
      error: `Cannot access executable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (isUncPath(realPath) || !WIN_DRIVE_ABS_RE.test(realPath)) {
    return { ok: false, error: 'Resolved executable path is not a local path.' };
  }
  if (hasAlternateDataStream(realPath) || hasTrailingDotOrSpace(realPath)) {
    return { ok: false, error: 'Resolved executable filename is invalid.' };
  }
  if (path.extname(realPath).toLowerCase() !== '.exe') {
    return { ok: false, error: 'Only .exe executables can be launched.' };
  }
  if (!opts.isAllowedPath(realPath)) {
    return { ok: false, error: 'Access denied: resolved executable target is outside allowed local paths.' };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch (err) {
    return {
      ok: false,
      error: `Cannot inspect executable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!stat.isFile()) {
    return { ok: false, error: 'Target is not a regular file.' };
  }

  return { ok: true, resolvedPath: realPath };
}

/**
 * Spawns an already-validated local `.exe` directly (no shell, no arguments, no elevation).
 * Waits for `'spawn'` or `'error'` so blocked/failed launches report back to the UI cleanly.
 */
export function launchValidatedExecutable(
  resolvedPath: string,
  spawnFn: typeof spawn = spawn
): Promise<LaunchExecutableResult> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: LaunchExecutableResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child: ChildProcess;
    try {
      child = spawnFn(resolvedPath, [], {
        cwd: path.dirname(resolvedPath),
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
    } catch (err) {
      done({
        ok: false,
        path: resolvedPath,
        error: formatSpawnError(err),
      });
      return;
    }

    child.on('error', (err) => {
      done({
        ok: false,
        path: resolvedPath,
        error: formatSpawnError(err),
      });
    });

    child.once('spawn', () => {
      try {
        child.unref();
      } catch {
        // ignore if already unref'd
      }
      done({
        ok: true,
        path: resolvedPath,
        launchedAt: new Date().toISOString(),
      });
    });
  });
}
