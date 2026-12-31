/**
 * Windows slow-disk-safe directory watcher running `fs.watch` on a dedicated unref'd Worker thread
 * (adapted from T3 Code PR #67004, MIT License).
 *
 * Loads the bundled `dist-electron/watchWorker.cjs` when present next to the main bundle, and
 * falls back automatically to an inline `eval: true` worker in unit tests / dev environments.
 * Lazily spawns on first watch, unrefs the worker so it never blocks shutdown, and auto-terminates
 * shortly after the last watch closes.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

export type WatchListener = (event: string, filename: string | null) => void;

export interface DirectoryWatcher {
  /** Resolves once the watch is registered and rejects when it cannot be (e.g. missing folder). */
  readonly ready: Promise<void>;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'close', listener: () => void): this;
  /** Resolves once the underlying watch (and OS directory handle) has been released. */
  close(): Promise<void>;
}

export interface WatchDirectoryOptions {
  recursive?: boolean;
  persistent?: boolean;
  /** Override platform default (`process.platform === 'win32'`). */
  useWorker?: boolean;
}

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

/** Inline CJS mirror of `electron/watchWorkerThread.ts` used when `watchWorker.cjs` isn't next to __dirname. */
const INLINE_WATCH_WORKER_SOURCE = `
"use strict";
const { parentPort } = require("node:worker_threads");
const { watch } = require("node:fs");
const watches = new Map();
const post = (message) => parentPort.postMessage(message);
const fail = (id, error) => {
  const entry = watches.get(id);
  if (entry) {
    watches.delete(id);
    try { entry.watcher.close(); } catch {}
  }
  post({
    type: "error",
    id,
    error: {
      message: String(error && error.message !== undefined ? error.message : error),
      code: error && typeof error.code === "string" ? error.code : undefined,
    },
  });
};
const flush = (id) => {
  const entry = watches.get(id);
  if (entry === undefined || entry.sending || entry.pending.size === 0) return;
  entry.sending = true;
  post({ type: "events", id, events: [...entry.pending.values()] });
  entry.pending.clear();
};
parentPort.on("message", ({ type, id, path: targetPath, recursive }) => {
  if (type === "close") {
    const entry = watches.get(id);
    watches.delete(id);
    try { entry && entry.watcher.close(); } catch {}
    post({ type: "close", id });
    return;
  }
  if (type === "taken") {
    const entry = watches.get(id);
    if (entry !== undefined) entry.sending = false;
    flush(id);
    return;
  }
  try {
    const pending = new Map();
    const watcher = watch(targetPath, { recursive: Boolean(recursive) }, (event, filename) => {
      const name = filename === null || filename === undefined ? null : String(filename);
      pending.set(event + ":" + (name || ""), { event, filename: name });
      flush(id);
    });
    watcher.on("error", (error) => fail(id, error));
    watches.set(id, { watcher, pending, sending: false });
    post({ type: "ready", id });
  } catch (error) {
    fail(id, error);
  }
});
`;

class WorkerWatchHandle extends EventEmitter implements DirectoryWatcher {
  readonly ready: Promise<void>;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private readySettled = false;
  readonly listener: WatchListener;
  private readonly doClose: () => Promise<void>;
  private closedPromise: Promise<void> | undefined;

  constructor(listener: WatchListener, doClose: () => Promise<void>) {
    super();
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // The same failure is emitted as 'error', so callers listening on 'error' don't trigger unhandledRejection.
    this.ready.catch(() => {});
    this.listener = listener;
    this.doClose = doClose;
  }

  markReady(): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.resolveReady();
  }

  fail(error: Error): void {
    if (!this.readySettled) {
      this.readySettled = true;
      this.rejectReady(error);
    }
    if (this.listenerCount('error') > 0) {
      this.emit('error', error);
    }
  }

  close(): Promise<void> {
    if (!this.closedPromise) {
      this.closedPromise = this.doClose();
    }
    return this.closedPromise;
  }
}

function spawnWatchWorker(): Worker {
  const bundledPath =
    typeof __dirname === 'string' ? path.join(__dirname, 'watchWorker.cjs') : '';
  const worker =
    bundledPath && fs.existsSync(bundledPath)
      ? new Worker(bundledPath)
      : new Worker(INLINE_WATCH_WORKER_SOURCE, { eval: true });
  // Never keep Electron / Node alive solely because of a background watch worker.
  worker.unref();
  return worker;
}

const IDLE_STOP_MS = 250;

export class WatchWorkerClient {
  private worker: Worker | null = null;
  private readonly watchers = new Map<number, WorkerWatchHandle>();
  private readonly closing = new Map<number, () => void>();
  private nextId = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly idleStopMs: number;

  constructor(opts?: { idleStopMs?: number }) {
    this.idleStopMs = opts?.idleStopMs ?? IDLE_STOP_MS;
  }

  get activeWatchCount(): number {
    return this.watchers.size;
  }

  get isWorkerRunning(): boolean {
    return this.worker !== null;
  }

  private ensureWorker(): Worker {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.worker) return this.worker;
    const w = spawnWatchWorker();
    w.on('message', (message: FromWorker) => this.onMessage(w, message));
    w.on('error', (error) => this.failWorker(w, error));
    w.on('exit', (code) => {
      if (this.worker === w) {
        this.failWorker(w, new Error(`Watch worker exited (${code})`));
      }
    });
    this.worker = w;
    return w;
  }

  watch(targetPath: string, recursive: boolean, listener: WatchListener): DirectoryWatcher {
    const id = ++this.nextId;
    const handle = new WorkerWatchHandle(listener, () => this.closeWatch(id));
    this.watchers.set(id, handle);
    const worker = this.ensureWorker();
    this.post(worker, { type: 'watch', id, path: targetPath, recursive });
    return handle;
  }

  private closeWatch(id: number): Promise<void> {
    const handle = this.watchers.get(id);
    if (!handle) return Promise.resolve();
    this.watchers.delete(id);
    const worker = this.worker;
    if (!worker) {
      handle.emit('close');
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.closing.set(id, () => {
        handle.emit('close');
        resolve();
        this.scheduleIdleStop();
      });
      this.post(worker, { type: 'close', id });
    });
  }

  private onMessage(source: Worker, message: FromWorker): void {
    if (this.worker !== source) return;
    if (message.type === 'close') {
      const done = this.closing.get(message.id);
      this.closing.delete(message.id);
      done?.();
      return;
    }
    const handle = this.watchers.get(message.id);
    if (!handle) return;
    switch (message.type) {
      case 'ready':
        handle.markReady();
        break;
      case 'events':
        for (const { event, filename } of message.events) {
          handle.listener(event, filename);
        }
        if (this.worker === source && this.watchers.has(message.id)) {
          this.post(source, { type: 'taken', id: message.id });
        }
        break;
      case 'error': {
        this.watchers.delete(message.id);
        const err = Object.assign(new Error(message.error.message), {
          ...(message.error.code ? { code: message.error.code } : {}),
        });
        handle.fail(err);
        this.scheduleIdleStop();
        break;
      }
    }
  }

  private scheduleIdleStop(): void {
    if (this.watchers.size > 0 || this.closing.size > 0 || !this.worker) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleStopMs <= 0) {
      this.terminate();
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.watchers.size === 0 && this.closing.size === 0 && this.worker) {
        this.terminate();
      }
    }, this.idleStopMs);
    this.idleTimer.unref();
  }

  private failWorker(source: Worker, error: Error): void {
    if (this.worker !== source) return;
    this.worker = null;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const closingCallbacks = [...this.closing.values()];
    this.closing.clear();
    for (const done of closingCallbacks) done();

    const active = [...this.watchers.values()];
    this.watchers.clear();
    for (const handle of active) handle.fail(error);
  }

  private post(worker: Worker, message: ToWorker): void {
    worker.postMessage(message);
  }

  terminate(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const w = this.worker;
    if (!w) return;
    this.failWorker(w, new Error('Watch worker stopped'));
    void w.terminate().catch(() => {});
  }
}

class NativeWatchHandle extends EventEmitter implements DirectoryWatcher {
  readonly ready: Promise<void>;
  private readonly watcher: fs.FSWatcher | null;
  private closed = false;

  constructor(dir: string, recursive: boolean, persistent: boolean, listener: WatchListener) {
    super();
    try {
      const w = fs.watch(dir, { recursive, persistent }, (event, filename) => {
        listener(event, filename === null || filename === undefined ? null : String(filename));
      });
      w.on('error', (err) => {
        if (this.listenerCount('error') > 0) this.emit('error', err);
      });
      this.watcher = w;
      this.ready = Promise.resolve();
    } catch (err) {
      this.watcher = null;
      const error = err instanceof Error ? err : new Error(String(err));
      this.ready = Promise.reject(error);
      this.ready.catch(() => {});
      queueMicrotask(() => {
        if (this.listenerCount('error') > 0) this.emit('error', error);
      });
    }
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      try {
        this.watcher?.close();
      } catch {
        // ignore
      }
      this.emit('close');
    }
    return Promise.resolve();
  }
}

let sharedClient: WatchWorkerClient | null = null;

function getSharedClient(): WatchWorkerClient {
  if (!sharedClient) {
    sharedClient = new WatchWorkerClient();
  }
  return sharedClient;
}

export function createWatchWorkerClient(opts?: { idleStopMs?: number }): WatchWorkerClient {
  return new WatchWorkerClient(opts);
}

/** Terminates the shared worker immediately (mostly useful in tests). */
export function disposeSharedWatchWorker(): void {
  sharedClient?.terminate();
  sharedClient = null;
}

/**
 * Watches `dir` for filesystem changes. On Windows (`process.platform === 'win32'` by default),
 * runs `fs.watch` inside the shared unref'd Worker thread so slow disk flushes cannot freeze the
 * main event loop.
 */
export function watchDirectory(
  dir: string,
  options: WatchDirectoryOptions,
  listener: WatchListener
): DirectoryWatcher {
  const useWorker = options.useWorker ?? process.platform === 'win32';
  const recursive = options.recursive ?? false;
  if (useWorker) {
    return getSharedClient().watch(dir, recursive, listener);
  }
  return new NativeWatchHandle(dir, recursive, options.persistent ?? false, listener);
}
