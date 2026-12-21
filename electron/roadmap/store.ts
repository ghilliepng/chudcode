/**
 * ROADMAP.json reads and serialized compare-and-swap writes (ported from the fork's roadmapStore.ts).
 * Every dashboard and scheduler write in this process goes through saveRoadmap, which refuses to
 * replace a file that changed since the caller read it.
 */
import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';

export async function readRoadmap(path: string): Promise<string | null> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error('Expected a regular roadmap file');
    return (await readFile(path, 'utf8')).replace(/^\uFEFF/, '');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// All dashboard and scheduler writes in this host share this critical section.
const pending = new Map<string, Promise<void>>();
export async function saveRoadmap(path: string, expected: string | null, contents: string): Promise<void> {
  const key = process.platform === 'win32' ? path.toLowerCase() : path;
  const next = (pending.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const doc = JSON.parse(contents.replace(/^\uFEFF/, ''));
      if (doc.version !== 1 || !Array.isArray(doc.milestones)) throw new Error('Invalid roadmap');
      const tmp = path + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(tmp, contents, { flag: 'wx', mode: 0o600 });
        if ((await readRoadmap(path)) !== expected) throw new Error('Roadmap changed. Refresh before retrying.');
        await rename(tmp, path);
      } finally {
        await unlink(tmp).catch(() => {});
      }
    });
  pending.set(key, next);
  try {
    await next;
  } finally {
    if (pending.get(key) === next) pending.delete(key);
  }
}
