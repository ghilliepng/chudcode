/**
 * Watches every project's ROADMAP.json for the dashboard. The project's folder is watched rather than
 * the file, because most writers replace the file and a watch on it would go with the old one.
 * On Windows, directory watches run inside an unref'd worker thread (electron/watchWorker.ts) so
 * slow disk/SQLite flushes never stall the main Electron event loop.
 */
import path from 'node:path';
import { watchDirectory, type DirectoryWatcher } from '../watchWorker';

const DEBOUNCE_MS = 120;

export type RoadmapWatchFn = typeof watchDirectory;

export class RoadmapWatcher {
  private readonly watched = new Map<string, { dir: string; watcher: DirectoryWatcher; timer: NodeJS.Timeout | null }>();
  private readonly watchFn: RoadmapWatchFn;

  constructor(
    private readonly fileName: string,
    private readonly onChange: (projectId: string) => void,
    watchFn: RoadmapWatchFn = watchDirectory
  ) {
    this.watchFn = watchFn;
  }

  /** Follows the project list. A folder that can't be watched is tried again next time. */
  sync(projects: readonly { id: string; path: string }[]): void {
    // A network folder can block for seconds when its server is away; the dashboard's poll covers those.
    const wanted = new Map(projects.filter((p) => path.isAbsolute(p.path) && !/^[\\/]{2}/.test(p.path)).map((p) => [p.id, p.path]));
    for (const [id, entry] of this.watched) if (wanted.get(id) !== entry.dir) this.drop(id);
    for (const [id, dir] of wanted) if (!this.watched.has(id)) this.watch(id, dir);
  }

  close(): void {
    for (const id of [...this.watched.keys()]) this.drop(id);
  }

  /** Closes every watch and resolves once the OS handles (and worker watches) have been released. */
  async closeAsync(): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const id of [...this.watched.keys()]) {
      closing.push(this.drop(id));
    }
    await Promise.all(closing);
  }

  private watch(id: string, dir: string): void {
    try {
      const watcher = this.watchFn(dir, { persistent: false }, (_event, name) => {
        if (name === null || name.toLowerCase() === this.fileName.toLowerCase()) this.changed(id);
      });
      watcher.on('error', () => {
        void this.drop(id);
      });
      this.watched.set(id, { dir, watcher, timer: null });
    } catch {
      // the folder is missing
    }
  }

  private changed(id: string): void {
    const entry = this.watched.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this.onChange(id);
    }, DEBOUNCE_MS);
  }

  private drop(id: string): Promise<void> {
    const entry = this.watched.get(id);
    if (!entry) return Promise.resolve();
    this.watched.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    return entry.watcher.close();
  }
}
