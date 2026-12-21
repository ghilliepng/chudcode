// Create a new, empty project folder (optionally a git repo) for the "New project" dialog.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const execFileAsync = promisify(execFile);

const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** Why a folder name can't be used, or null when it's fine. */
export function validateProjectName(raw: unknown): string | null {
  if (typeof raw !== 'string') return 'Enter a name.';
  const name = raw.trim();
  if (!name) return 'Enter a name.';
  if (name.length > 100) return 'Use a shorter name (100 characters at most).';
  if (name === '.' || name === '..') return 'That name is not allowed.';
  // eslint-disable-next-line no-control-regex
  if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) return 'A name can\'t contain < > : " / \\ | ? * or control characters.';
  if (name.endsWith('.')) return 'A name can\'t end with a dot.';
  if (RESERVED_WIN_NAMES.test(name)) return 'Windows reserves that name; pick another.';
  return null;
}

export interface CreateProjectFolderResult {
  ok: boolean;
  path?: string;
  error?: string;
  /** Set when the folder was made but `git init` failed. */
  gitWarning?: string;
}

/** Make `<parentDir>/<name>` (must not exist yet) and optionally run `git init` in it. */
export async function createProjectFolder(
  parentDir: unknown,
  name: unknown,
  gitInit: boolean
): Promise<CreateProjectFolderResult> {
  const nameErr = validateProjectName(name);
  if (nameErr) return { ok: false, error: nameErr };
  if (typeof parentDir !== 'string' || !parentDir.trim() || !path.isAbsolute(parentDir.trim())) {
    return { ok: false, error: 'Choose where to create it.' };
  }
  const parent = path.resolve(parentDir.trim());
  let parentStat: fs.Stats;
  try {
    parentStat = fs.statSync(parent);
  } catch {
    return { ok: false, error: `${parent} doesn't exist.` };
  }
  if (!parentStat.isDirectory()) return { ok: false, error: `${parent} isn't a folder.` };

  const target = path.join(parent, (name as string).trim());
  if (path.dirname(target) !== parent) return { ok: false, error: 'That name is not allowed.' };
  if (fs.existsSync(target)) {
    return { ok: false, error: `${target} already exists. Use "Choose a folder to work in" to open it.` };
  }
  try {
    fs.mkdirSync(target); // not recursive: the parent must already exist
  } catch (err) {
    return { ok: false, error: `Couldn't create the folder: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (!gitInit) return { ok: true, path: target };
  try {
    await execFileAsync('git', ['init'], {
      cwd: target,
      windowsHide: true,
      shell: false,
      timeout: 30_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { ok: true, path: target };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: true, path: target, gitWarning: `The folder was created, but git init failed: ${msg.slice(0, 200)}` };
  }
}

/** Where the dialog suggests creating a project: last used, else the parent of the newest project, else home. */
export function defaultProjectParent(lastUsed: string | undefined, projectPaths: string[], home: string): string {
  const isDir = (p: string) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  if (lastUsed && path.isAbsolute(lastUsed) && isDir(lastUsed)) return lastUsed;
  for (const p of projectPaths) {
    const parent = path.dirname(p);
    if (parent && parent !== p && isDir(parent)) return parent;
  }
  return home;
}
