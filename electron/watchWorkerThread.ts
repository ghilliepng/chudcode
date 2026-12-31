/**
 * Dedicated Node worker thread running `fs.watch` off the main thread on Windows
 * (adapted from T3 Code PR #67004, MIT License).
 *
 * On Windows, libuv calls GetLongPathNameW on the watching thread for every change in a watched
 * folder, and NTFS blocks that call while a file (e.g. a large SQLite DB or build output) is
 * being flushed. Running `fs.watch` inside this worker keeps the main Electron event loop
 * responsive even under heavy disk flushes.
 */
import { parentPort } from 'node:worker_threads';
import fs from 'node:fs';

type ToWorker =
  | { readonly type: 'watch'; readonly id: number; readonly path: string; readonly recursive: boolean }
  | { readonly type: 'close' | 'taken'; readonly id: number };

type FromWorker =
  | { readonly type: 'ready' | 'close'; readonly id: number }
  | {
      readonly type: 'events';
      readonly id: number;
      readonly events: ReadonlyArray<{ readonly event: string; readonly filename: string | null }>;
    }
  | {
      readonly type: 'error';
      readonly id: number;
      readonly error: { readonly message: string; readonly code?: string };
    };

interface WatchEntry {
  watcher: fs.FSWatcher;
  pending: Map<string, { event: string; filename: string | null }>;
  sending: boolean;
}

if (parentPort) {
  const port = parentPort;
  const watches = new Map<number, WatchEntry>();

  const post = (message: FromWorker) => port.postMessage(message);

  const fail = (id: number, error: unknown) => {
    const entry = watches.get(id);
    if (entry) {
      watches.delete(id);
      try {
        entry.watcher.close();
      } catch {
        // ignore close error during failure cleanup
      }
    }
    const err = error as { message?: unknown; code?: unknown } | null;
    post({
      type: 'error',
      id,
      error: {
        message: String(err && err.message !== undefined ? err.message : error),
        code: typeof err?.code === 'string' ? err.code : undefined,
      },
    });
  };

  // Windows can repeat an event tens of thousands of times per second once a watched folder is
  // deleted. Coalesce duplicates until the main thread confirms receipt of the previous batch.
  const flush = (id: number) => {
    const entry = watches.get(id);
    if (entry === undefined || entry.sending || entry.pending.size === 0) return;
    entry.sending = true;
    post({ type: 'events', id, events: [...entry.pending.values()] });
    entry.pending.clear();
  };

  port.on('message', (msg: ToWorker) => {
    if (msg.type === 'close') {
      const entry = watches.get(msg.id);
      watches.delete(msg.id);
      try {
        entry?.watcher.close();
      } catch {
        // ignore
      }
      post({ type: 'close', id: msg.id });
      return;
    }

    if (msg.type === 'taken') {
      const entry = watches.get(msg.id);
      if (entry !== undefined) entry.sending = false;
      flush(msg.id);
      return;
    }

    if (msg.type !== 'watch') return;

    try {
      const pending = new Map<string, { event: string; filename: string | null }>();
      const watcher = fs.watch(msg.path, { recursive: msg.recursive }, (event, filename) => {
        const name = filename === null || filename === undefined ? null : String(filename);
        pending.set(`${event}:${name ?? ''}`, { event, filename: name });
        flush(msg.id);
      });
      watcher.on('error', (error) => fail(msg.id, error));
      watches.set(msg.id, { watcher, pending, sending: false });
      post({ type: 'ready', id: msg.id });
    } catch (error) {
      fail(msg.id, error);
    }
  });
}
