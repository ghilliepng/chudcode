import { app, crashReporter, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Lightweight crash / health logger.
 *
 * Writes to %APPDATA%\Chud Code\crash.log (rotated at ~1 MB → crash.log.old) and keeps a small
 * ring buffer of memory samples so that when something dies we can see what load looked like
 * in the minutes before it. Native crashes (OOM aborts, GPU/renderer segfaults) are captured as
 * local minidumps by Crashpad under %APPDATA%\Chud Code\Crashpad (never uploaded).
 */

const MAX_LOG_BYTES = 1_000_000;
const SAMPLE_INTERVAL_MS = 30_000;
const HIGH_MEMORY_MB = 1500;
const MAX_SAMPLES = 20; // ~10 minutes of history

interface MemorySample {
  t: string;
  mainRssMb: number;
  mainHeapMb: number;
  totalWorkingSetMb: number;
  procs: string;
}

const samples: MemorySample[] = [];
let logPath = '';
let started = false;
let extraContext: () => Record<string, unknown> = () => ({});

function mb(bytes: number): number {
  return Math.round(bytes / 1024 / 1024);
}

function takeSample(): MemorySample {
  const mem = process.memoryUsage();
  let totalKb = 0;
  const parts: string[] = [];
  try {
    for (const m of app.getAppMetrics()) {
      const ws = m.memory?.workingSetSize ?? 0; // KB
      totalKb += ws;
      parts.push(`${m.type}:${Math.round(ws / 1024)}MB/${Math.round(m.cpu?.percentCPUUsage ?? 0)}%`);
    }
  } catch {
    // app metrics unavailable before ready
  }
  return {
    t: new Date().toISOString(),
    mainRssMb: mb(mem.rss),
    mainHeapMb: mb(mem.heapUsed),
    totalWorkingSetMb: Math.round(totalKb / 1024),
    procs: parts.join(' '),
  };
}

function rotateIfNeeded(): void {
  try {
    const st = fs.statSync(logPath);
    if (st.size > MAX_LOG_BYTES) {
      fs.renameSync(logPath, `${logPath}.old`);
    }
  } catch {
    // file doesn't exist yet
  }
}

function formatError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}\n${err.stack ?? ''}`;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** One-line lifecycle entry (start, quit, relaunch, window closed) so a clean close is told apart from a crash. */
export function logEvent(kind: string, detail = ''): void {
  if (!logPath) return;
  try {
    rotateIfNeeded();
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${kind}${detail ? ` ${detail}` : ''} (pid ${process.pid})
`, 'utf8');
  } catch {
    // never throw from the crash logger
  }
}

export function logCrash(kind: string, detail: unknown, includeSamples = true): void {
  if (!logPath) return;
  try {
    rotateIfNeeded();
    const now = takeSample();
    let ctx = '';
    try {
      ctx = JSON.stringify(extraContext());
    } catch {
      ctx = '(context unavailable)';
    }
    const lines = [
      `==== ${new Date().toISOString()}  ${kind}  (v${app.getVersion()}, pid ${process.pid}, up ${Math.round(process.uptime())}s)`,
      typeof detail === 'string' ? detail : formatError(detail),
      `now: main rss ${now.mainRssMb}MB heap ${now.mainHeapMb}MB | all procs ${now.totalWorkingSetMb}MB | ${now.procs}`,
      `context: ${ctx}`,
    ];
    if (includeSamples && samples.length) {
      lines.push('recent samples (oldest first):');
      for (const s of samples) {
        lines.push(`  ${s.t} main rss ${s.mainRssMb}MB heap ${s.mainHeapMb}MB | all ${s.totalWorkingSetMb}MB`);
      }
    }
    // Sync write on purpose: the process may be about to die.
    fs.appendFileSync(logPath, lines.join('\n') + '\n\n', 'utf8');
  } catch {
    // never throw from the crash logger
  }
}

/** Call before app 'ready'. */
export function initCrashLogger(getContext?: () => Record<string, unknown>): void {
  if (started) return;
  started = true;
  if (getContext) extraContext = getContext;

  try {
    logPath = path.join(app.getPath('userData'), 'crash.log');
  } catch {
    return;
  }

  try {
    crashReporter.start({ uploadToServer: false, compress: true });
  } catch {
    // ignore
  }

  process.on('uncaughtException', (err) => logCrash('main:uncaughtException', err));
  process.on('unhandledRejection', (reason) => logCrash('main:unhandledRejection', reason, false));
  process.on('exit', (code) => {
    if (code !== 0) logCrash('main:exit', `process exiting with code ${code}`);
    else logEvent('app:exit', 'code 0 (clean)');
  });
  logEvent('app:start', `version ${app.getVersion()} exe ${process.execPath}`);
  app.on('before-quit', () => logEvent('app:before-quit'));
  app.on('window-all-closed', () => logEvent('app:window-all-closed'));

  app.on('render-process-gone', (_e, wc, details) => {
    logCrash(
      'renderer:gone',
      `reason=${details.reason} exitCode=${details.exitCode} url=${(() => {
        try {
          return wc.getURL().slice(0, 200);
        } catch {
          return '?';
        }
      })()}`
    );
  });
  app.on('child-process-gone', (_e, details) => {
    logCrash(
      'child:gone',
      `type=${details.type} reason=${details.reason} exitCode=${details.exitCode}${
        details.name ? ` name=${details.name}` : ''
      }${details.serviceName ? ` service=${details.serviceName}` : ''}`
    );
  });

  void app.whenReady().then(() => {
    samples.push(takeSample());
    const timer = setInterval(() => {
      samples.push(takeSample());
      if (samples.length > MAX_SAMPLES) samples.shift();
    }, SAMPLE_INTERVAL_MS);
    // Cheap fast check: an out-of-memory death leaves no log, so note big spikes while alive.
    let lastHighLog = 0;
    const memTimer = setInterval(() => {
      const mem = process.memoryUsage();
      const rssMb = Math.round(mem.rss / 1048576);
      if (rssMb > HIGH_MEMORY_MB && Date.now() - lastHighLog > 60_000) {
        lastHighLog = Date.now();
        logEvent('memory:high', `main rss ${rssMb}MB heap ${Math.round(mem.heapUsed / 1048576)}MB external ${Math.round(mem.external / 1048576)}MB arrayBuffers ${Math.round(mem.arrayBuffers / 1048576)}MB`);
      }
    }, 30000);
    memTimer.unref?.();
    timer.unref();
  });
}

/** Hook per-window events (hangs, crashes, auto-recovery). */
export function watchWindow(win: BrowserWindow): void {
  const wc = win.webContents;
  let unresponsiveSince = 0;
  win.on('unresponsive', () => {
    unresponsiveSince = Date.now();
    logCrash('window:unresponsive', 'renderer stopped responding');
  });
  win.on('responsive', () => {
    if (unresponsiveSince) {
      logCrash('window:responsive', `recovered after ${Date.now() - unresponsiveSince}ms`, false);
      unresponsiveSince = 0;
    }
  });
  wc.on('render-process-gone', (_e, details) => {
    // Session state lives in the main process, so reloading the UI loses nothing.
    if (details.reason !== 'clean-exit' && !win.isDestroyed()) {
      setTimeout(() => {
        if (!win.isDestroyed()) {
          logCrash('window:reload', 'reloading UI after renderer crash', false);
          wc.reload();
        }
      }, 500);
    }
  });
}
