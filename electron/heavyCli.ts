/**
 * `chud-heavy`: runs one build or in-game test when its turn comes (Gaming Mode, shared/heavyJobs.ts).
 *
 *   chud-heavy run --kind build|test [--label x] -- <command...>
 *   chud-heavy status      what runs and what waits
 *
 * Plain Node, run with Chud Code's own exe (ELECTRON_RUN_AS_NODE). It asks the app for a turn, waits,
 * runs the command itself (same folder, stdio and arguments) and returns its exit code. The app only
 * grants turns; it never runs anything. Its open connection is the turn: the app gives the turn to the
 * next one when the connection is closed and the command is gone.
 */
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { GAVE_UP_EXIT, WAIT_LIMIT_MS, heavyLabel, type HeavyJobView, type HeavyJobsStatus, type HeavyKind } from '../shared/heavyJobs';

const USAGE = 'Usage: chud-heavy run --kind build|test [--label name] -- <command> [arguments...]\n       chud-heavy status';
/** How long to look for an app that doesn't answer before running without a turn. */
const FIRST_CONTACT_MS = 5_000;
/** How long a place in the queue outlives the app. Then nothing is run: the others would start too. */
const LOST_CONTACT_MS = Number(process.env.CHUD_HEAVY_LOST_MS) || 60_000;
const RETRY_MS = 500;
const RUNNING_RETRY_MS = 2_000;
const REMIND_MS = 5 * 60_000;

/** Written at once (a pipe would lose it on exit). False when nobody reads it any more. */
function say(text: string): boolean {
  try {
    fs.writeSync(2, `chud-heavy: ${text}\n`);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EAGAIN';
  }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Options {
  kind: HeavyKind;
  label: string;
  command: string[];
}

function parseArgs(argv: string[]): Options | string {
  if (argv[0] !== 'run') return USAGE;
  let kind: string | undefined;
  let label = '';
  let i = 1;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      i++;
      break;
    }
    if (a === '--kind') kind = argv[++i];
    else if (a === '--label') label = argv[++i] ?? '';
    else if (a.startsWith('--')) return `Unknown option ${a}\n${USAGE}`;
    else break; // PowerShell drops the "--"
  }
  const command = argv.slice(i);
  if (kind !== 'build' && kind !== 'test') return USAGE;
  if (!command.length || !command[0]) return USAGE;
  return { kind, label: (label || heavyLabel(command)).slice(0, 80), command };
}

// ── Starting the command ────────────────────────────────────────────────────

const onWindows = process.platform === 'win32';
const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** The file a name stands for, as a shell would find it (PATH, and PATHEXT on Windows). */
function findProgram(name: string, skip: RegExp | null = null): string | null {
  if (!onWindows) return name;
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const tryAt = (p: string) => (path.extname(p) && isFile(p) ? p : (exts.map((e) => p + e).find(isFile) ?? (isFile(p) ? p : null)));
  if (/[\\/]/.test(name) || /^[a-z]:/i.test(name)) return tryAt(path.resolve(name));
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const clean = dir.replace(/^"|"$/g, '');
    if (!clean || skip?.test(clean)) continue;
    const hit = tryAt(path.join(clean, name));
    if (hit) return hit;
  }
  return null;
}

/** Arguments for a .cmd/.bat file, which only cmd.exe can run: quoted so that cmd changes nothing in them. */
function batchArgs(file: string, args: string[]): string[] {
  const meta = /([()\][%!^"`<>&|;, *?])/g;
  const quote = (a: string) =>
    `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`.replace(meta, '^$1');
  return ['/d', '/s', '/c', `"${[file.replace(meta, '^$1'), ...args.map(quote)].join(' ')}"`];
}

function launchOf(command: string[]): { file: string; args: string[]; verbatim?: boolean } | null {
  const [name, ...args] = command as [string, ...string[]];
  const file = findProgram(name);
  if (!file) return null;
  if (!onWindows) return { file, args };
  const ext = path.extname(file).toLowerCase();
  if (ext === '.cmd' || ext === '.bat') return { file: process.env.ComSpec || 'cmd.exe', args: batchArgs(file, args), verbatim: true };
  if (ext === '.ps1') return { file: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args] };
  if (ext !== '.exe' && ext !== '.com') {
    // A shell script (Git Bash). System32's bash.exe is WSL.
    const bash = findProgram('bash', /[\\/]system32[\\/]?$|[\\/]WindowsApps[\\/]?$/i);
    return bash ? { file: bash, args: [file, ...args] } : null;
  }
  return { file, args };
}

function stopTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  if (onWindows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else child.kill('SIGTERM');
}

// ── Talking to the app ──────────────────────────────────────────────────────

interface Endpoint {
  url: string;
  pass: string;
}

/** The running app's address: the file next to this script (rewritten at every app start), then the environment. */
function endpoints(): Endpoint[] {
  const out: Endpoint[] = [];
  try {
    const e = JSON.parse(fs.readFileSync(path.join(__dirname, 'endpoint.json'), 'utf8')) as Endpoint;
    if (typeof e.url === 'string' && typeof e.pass === 'string') out.push(e);
  } catch {
    // the app isn't running, or this is a copy elsewhere
  }
  const { CHUD_HEAVY_URL: url, CHUD_HEAVY_PASS: pass } = process.env;
  if (url && pass && !out.some((e) => e.url === url)) out.push({ url, pass });
  return out.filter((e) => /^http:\/\/127\.0\.0\.1:\d+$/.test(e.url));
}

function post(e: Endpoint, route: string, body: unknown, onResponse: (res: http.IncomingMessage) => void, onError: () => void): http.ClientRequest {
  const data = JSON.stringify(body);
  const url = new URL(e.url);
  const req = http.request(
    {
      hostname: url.hostname,
      port: url.port,
      path: route,
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: `Bearer ${e.pass}` },
    },
    onResponse
  );
  req.on('error', onError);
  req.end(data);
  return req;
}

/** `chud-heavy status`: for a chat that wonders why its build or test doesn't get on. */
async function status(): Promise<number> {
  for (const e of endpoints()) {
    const s = await new Promise<HeavyJobsStatus | null>((resolve) => {
      const req = post(
        e,
        '/status',
        {},
        (res) => {
          let text = '';
          res.setEncoding('utf8').on('data', (d: string) => (text += d));
          res.on('error', () => resolve(null));
          res.on('close', () => {
            try {
              resolve(res.statusCode === 200 ? (JSON.parse(text) as HeavyJobsStatus) : null);
            } catch {
              resolve(null);
            }
          });
        },
        () => resolve(null)
      );
      req.setTimeout(FIRST_CONTACT_MS, () => req.destroy());
    });
    if (!s) continue;
    const line = (j: HeavyJobView, i: number, waits: boolean) => {
      const min = Math.floor((Date.now() - j.since) / 60_000);
      const whose = j.sessionId ? (j.sessionId === process.env.CHUD_HEAVY_SESSION ? 'this chat' : 'another chat') : 'Chud Code';
      return `  ${waits ? `${i + 1}. ` : ''}${j.kind} ${j.label} (${whose}), ${waits ? 'waiting' : 'running'} for ${min < 1 ? 'less than a minute' : `${min} min`}`;
    };
    const list = (title: string, jobs: HeavyJobView[], waits: boolean) => [jobs.length ? `${title}:` : `${title}: nothing`, ...jobs.map((j, i) => line(j, i, waits))];
    const out = [
      s.gamingMode
        ? 'Gaming Mode is on: builds and automated in-game tests run one at a time. One that waits is paused, not stuck: it starts by itself when its turn comes.'
        : 'Gaming Mode is off: nothing waits.',
      ...list('Running', s.running, false),
      ...(s.gamingMode ? list('Waiting', s.waiting, true) : []),
      ...(s.unenforced ? [s.unenforced] : []),
    ];
    fs.writeSync(1, out.join('\n') + '\n');
    return 0;
  }
  say("Chud Code can't be reached.");
  return 69;
}

const LEASES_ENV = 'CHUD_HEAVY_LEASE';

async function main(): Promise<number> {
  let argv = process.argv.slice(2);
  if (process.env.CHUD_HEAVY_ARGS) {
    // From chud-heavy.ps1: the arguments as PowerShell has them, past its own and cmd's re-quoting.
    argv = JSON.parse(Buffer.from(process.env.CHUD_HEAVY_ARGS, 'base64').toString('utf8')) as string[];
  }
  if (argv.length === 1 && argv[0] === 'status') return status();
  const opts = parseArgs(argv);
  if (typeof opts === 'string') {
    say(opts);
    return 64;
  }

  const member = crypto.randomBytes(16).toString('hex');
  const lease = crypto.randomBytes(16).toString('hex');
  const parents = (process.env[LEASES_ENV] || '').split(',').filter((l) => /^[0-9a-f]{32}$/.test(l)).slice(-15);
  const startedAt = Date.now() - performance.now();
  const waitLimit = Number(process.env.CHUD_HEAVY_WAIT_MS) || WAIT_LIMIT_MS;
  const askedAt = Date.now();

  let phase: 'waiting' | 'running' | 'over' = 'waiting';
  let child: ChildProcess | null = null;
  let childStart = 0;
  let runningSince = 0;
  let live: Endpoint | null = null;
  let gaveUp = false;
  let appClosed = false;
  let stopSignal = 0;
  let wake: (() => void) | null = null;

  const hello = () => ({
    member,
    lease,
    parents,
    kind: opts.kind,
    label: opts.label,
    ...(process.env.CHUD_HEAVY_SESSION ? { session: process.env.CHUD_HEAVY_SESSION } : {}),
    ...(process.env.CHUD_HEAVY_OWNER ? { owner: process.env.CHUD_HEAVY_OWNER } : {}),
    pid: process.pid,
    startedAt,
    ...(phase === 'running'
      ? { running: { since: runningSince, ...(child?.pid ? { childPid: child.pid, childStart } : {}) } }
      : { waitedMs: Date.now() - askedAt }),
  });

  /** Opens the connection that holds the place or the turn. Resolves when it is gone; true if it was accepted. */
  const connect = (e: Endpoint, onLine: (msg: Record<string, unknown>) => void): Promise<boolean> =>
    new Promise((resolve) => {
      let accepted = false;
      const done = () => {
        if (live === e) live = null;
        resolve(accepted);
      };
      const req = post(
        e,
        '/turn',
        hello(),
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return done();
          }
          accepted = true;
          live = e;
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (d: string) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, i);
              buf = buf.slice(i + 1);
              try {
                onLine(JSON.parse(line) as Record<string, unknown>);
              } catch {
                // a keep-alive line
              }
            }
          });
          res.on('error', done);
          res.on('close', done);
        },
        done
      );
      wake = () => req.destroy();
    });

  // ── Waiting ──
  let shownAhead = -1;
  let shownAt = 0;
  let turn: { gaming: boolean } | null = null;
  const onLine = (msg: Record<string, unknown>) => {
    if (msg.t === 'stop') return stop(1); // the chat that started this was stopped
    if (msg.t === 'closing' && phase === 'waiting' && !turn) {
      appClosed = true;
      wake?.();
      return turnReady();
    }
    if (msg.t === 'go') {
      if (!gaveUp && !stopSignal) turn ??= { gaming: msg.gaming === true };
      return turnReady();
    }
    if (msg.t !== 'wait' || typeof msg.ahead !== 'number') return;
    if (msg.ahead === shownAhead && Date.now() - shownAt < REMIND_MS) return;
    shownAhead = msg.ahead;
    shownAt = Date.now();
    // Whoever asked for this was stopped: don't run it later for nobody.
    if (!say(`Gaming Mode is on: waiting to ${opts.kind}, ${msg.ahead} ahead.`)) stop(1);
  };
  let turnReady: () => void = () => {};

  const stop = (code: number) => {
    stopSignal ||= code;
    if (child) stopTree(child);
    else {
      wake?.();
      turnReady();
    }
  };
  for (const [sig, n] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1], ['SIGBREAK', 21]] as const) {
    try {
      process.on(sig, () => stop(128 + n));
    } catch {
      // not on this platform
    }
  }

  const waitTimer = setTimeout(() => {
    gaveUp = true;
    wake?.();
    turnReady();
  }, waitLimit);

  /** The connection in use; while running it is reopened until the command ends. */
  let connection: Promise<boolean> | null = null;
  let contactUntil = Date.now() + FIRST_CONTACT_MS;
  let queued = false;
  const settled = () => turn || gaveUp || stopSignal || appClosed;
  while (!settled()) {
    const all = endpoints();
    let reached = false;
    for (const e of all) {
      const ready = new Promise<'go'>((r) => {
        turnReady = () => r('go');
      });
      connection = connect(e, onLine);
      const first = await Promise.race([connection, ready]);
      if (first === 'go' || settled()) {
        reached = true;
        break;
      }
      if (first) {
        reached = queued = true;
        contactUntil = Date.now() + LOST_CONTACT_MS;
        break;
      }
      connection = null;
    }
    if (settled()) break;
    connection = null;
    if ((!all.length && !queued) || (!reached && Date.now() >= contactUntil)) break;
    await sleep(RETRY_MS);
  }
  clearTimeout(waitTimer);
  if (stopSignal) return stopSignal;
  if (gaveUp && !turn) {
    say(
      `No turn after ${Math.round(waitLimit / 60_000)} minutes, so nothing was run. Run the same command again within 2 minutes to keep the place in the queue.`
    );
    return GAVE_UP_EXIT;
  }
  const granted = turn as { gaming: boolean } | null;
  if (!granted && (queued || appClosed)) {
    say('Chud Code closed while this waited for its turn, so nothing was run.');
    return GAVE_UP_EXIT;
  }
  if (!granted) say("Chud Code can't be reached, so this runs without waiting for a turn.");
  else if (shownAhead >= 0) say(`it is this command's turn now (${opts.label}).`);

  // ── Running ──
  const launch = launchOf(opts.command);
  if (!launch) {
    say(`command not found: ${opts.command[0]}`);
    return 127;
  }
  const env: NodeJS.ProcessEnv = { ...process.env, [LEASES_ENV]: [...parents, lease].join(',') };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'CHUD_HEAVY_ARGS', 'CHUD_HEAVY_WAIT_MS', 'CHUD_HEAVY_LOST_MS', 'CHUD_GAMING_MODE']) delete env[key];
  if (granted?.gaming) env.CHUD_GAMING_MODE = '1';
  phase = 'running';
  runningSince = Date.now();
  const spawnOpts: SpawnOptions = { stdio: 'inherit', shell: false, windowsHide: true, env, windowsVerbatimArguments: launch.verbatim === true };

  return new Promise<number>((resolve) => {
    let finished = false;
    const finish = (code: number) => {
      if (finished) return;
      finished = true;
      phase = 'over';
      const at = live;
      // Stopped: the app looks whether really all of it is gone before it gives the turn on.
      if (!at || stopSignal) return resolve(code);
      // Told the command is gone, the app hands the turn on as soon as this process closes its connection.
      const timer = setTimeout(() => resolve(code), 2_000);
      const end = () => {
        clearTimeout(timer);
        resolve(code);
      };
      post(at, '/done', { member }, (res) => res.resume().on('end', end), end);
    };
    try {
      child = spawn(launch.file, launch.args, spawnOpts);
    } catch (err) {
      say(`could not start ${opts.command[0]}: ${err instanceof Error ? err.message : String(err)}`);
      return finish(126);
    }
    childStart = Date.now();
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (child?.pid) return; // it runs; only a signal could not be sent
      say(`could not start ${opts.command[0]}: ${err.message}`);
      finish(err.code === 'ENOENT' ? 127 : 126);
    });
    child.on('exit', (code, signal) => finish(stopSignal || (code !== null ? code | 0 : 128 + (signal === 'SIGKILL' ? 9 : 15))));
    if (live && child.pid) post(live, '/child', { member, childPid: child.pid, childStart }, (res) => res.resume(), () => {});
    if (stopSignal) stopTree(child);

    // Keep (or get back) the connection for as long as the command runs, also across an app restart.
    void (async () => {
      await connection;
      while (phase === 'running') {
        for (const e of endpoints()) {
          if (phase !== 'running') return;
          if (await connect(e, onLine)) break;
        }
        await sleep(RUNNING_RETRY_MS);
      }
    })();
  });
}

main().then(
  (code) => process.exit(code),
  (err) => {
    say(err instanceof Error ? err.message : String(err));
    process.exit(70);
  }
);
