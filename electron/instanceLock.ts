// One Chud Code per data folder (AUDIT-PLAN 0.3). Electron's single-instance lock is per app name,
// so a dev build (electron.exe) and the packaged build ("Chud Code.exe") don't see each other, yet
// both use %APPDATA%\ChudCode: the last one to save wins and sessions are lost. This lockfile in the
// data folder covers that case. It records the owner's pid and executable name; a lock whose pid is
// gone, or now belongs to a different program (Windows reuses pids), is stale and taken over.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const LOCK_FILE_NAME = 'chudcode.lock';

interface LockInfo {
  pid: number;
  exe: string;
  startedAt: number;
}

export type DataDirLock =
  | { ok: true; lockPath: string; release: () => void }
  | { ok: false; lockPath: string; owner: LockInfo };

export interface LockDeps {
  pid: number;
  exe: string;
  /** Image name of a running process, or null when no process has that pid. */
  processImageName: (pid: number) => string | null;
}

function defaultImageName(pid: number): string | null {
  try {
    process.kill(pid, 0);
  } catch (err) {
    // EPERM: it exists but belongs to someone else
    if ((err as NodeJS.ErrnoException)?.code !== 'EPERM') return null;
  }
  if (process.platform !== 'win32') return ''; // alive; no cheap name check, treat as a match
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    const m = /^"([^"]+)","(\d+)"/m.exec(out);
    return m && Number(m[2]) === pid ? m[1] : null;
  } catch {
    return ''; // could not check: assume it is still the owner (safer than sharing the folder)
  }
}

function readLock(lockPath: string): LockInfo | null {
  try {
    const info = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<LockInfo>;
    if (typeof info.pid === 'number' && info.pid > 0) {
      return { pid: info.pid, exe: String(info.exe || ''), startedAt: Number(info.startedAt) || 0 };
    }
  } catch {
    // unreadable or half-written: treated as stale below
  }
  return null;
}

function justCreated(lockPath: string): boolean {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs < 5000;
  } catch {
    return false;
  }
}

function ownerAlive(owner: LockInfo, deps: LockDeps): boolean {
  if (owner.pid === deps.pid) return false; // our own leftover (pid reused by us): stale
  const name = deps.processImageName(owner.pid);
  if (name === null) return false;
  if (name === '' || !owner.exe) return true;
  return name.toLowerCase() === owner.exe.toLowerCase();
}

/** Takes the data-folder lock, or reports who holds it. Never throws. */
export function acquireDataDirLock(dataDir: string, deps?: Partial<LockDeps>): DataDirLock {
  const d: LockDeps = {
    pid: deps?.pid ?? process.pid,
    exe: deps?.exe ?? path.basename(process.execPath),
    processImageName: deps?.processImageName ?? defaultImageName,
  };
  const lockPath = path.join(dataDir, LOCK_FILE_NAME);
  const mine: LockInfo = { pid: d.pid, exe: d.exe, startedAt: Date.now() };
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch {
    // the write below reports the real problem
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(lockPath, JSON.stringify(mine), { flag: 'wx' });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        // Only remove it if it is still ours.
        const now = readLock(lockPath);
        if (now && now.pid === mine.pid && now.startedAt === mine.startedAt) {
          try {
            fs.rmSync(lockPath, { force: true });
          } catch {
            // ignore
          }
        }
      };
      return { ok: true, lockPath, release };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        // Can't create a lockfile at all (read-only folder?): don't block startup over it.
        return { ok: true, lockPath, release: () => {} };
      }
    }
    const owner = readLock(lockPath);
    if (owner && ownerAlive(owner, d)) return { ok: false, lockPath, owner };
    // Unreadable but brand new: another instance is writing it right now.
    if (!owner && justCreated(lockPath)) return { ok: false, lockPath, owner: { pid: 0, exe: '', startedAt: 0 } };
    // Stale (crash, or a half-written file): remove and retry the exclusive create.
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // retry anyway
    }
  }
  const owner = readLock(lockPath);
  return owner ? { ok: false, lockPath, owner } : { ok: true, lockPath, release: () => {} };
}
