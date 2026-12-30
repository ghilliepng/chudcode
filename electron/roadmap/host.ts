/**
 * Host policy, PC telemetry, admission control and local integration for the roadmap scheduler
 * (ported from the fork's roadmapHost.ts). Git runs with the same hardening as the rest of Chud Code:
 * a repository's own config cannot start a program (core.fsmonitor off, no terminal prompts).
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { cpus, freemem, totalmem } from 'node:os';
import { statfs } from 'node:fs/promises';
import { type Job, costs, type Profile } from '../../shared/roadmap';
import { DEFAULT_LOAD_LIMITS, evaluateLoad, normalizeLoadLimits, runningWork, type LoadLimits, type LoadWindow } from '../../shared/roadmapLoad';
import type { GateTurn } from '../heavyJobs';

export const run = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
  return (
    await run('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd,
      windowsHide: true,
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
  ).stdout.trim();
}

const GATE_TIMEOUT_MS = 3600000;

/**
 * Runs the regression gate; rejects unless it exits with 0. Settles only when its output has closed, so
 * not while something it started still writes there. After an hour the whole tree is stopped.
 */
function runGate(command: readonly string[], cwd: string, turn?: Pick<GateTurn, 'env' | 'started'>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: turn?.env ?? process.env });
    turn?.started(child.pid);
    let errors = '';
    child.stdout.resume();
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      if (errors.length < 4000) errors += d;
    });
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      const letGo = () => {
        child.stdout.destroy();
        child.stderr.destroy();
      };
      if (process.platform === 'win32' && child.pid) execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, letGo);
      else {
        child.kill();
        letGo();
      }
    }, GATE_TIMEOUT_MS);
    child.on('error', (err) => {
      if (child.pid) return;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && !late) resolve();
      else reject(Error(`Command failed${late ? ' (stopped after an hour)' : ''}: ${command.join(' ')}\n${errors}`));
    });
  });
}

export interface Policy {
  target: string;
  priority: number;
  mode: 'manual' | 'assisted' | 'autonomous';
  gate?: string[];
  push?: boolean;
  cleanup?: boolean;
  allowedTasks: string[];
}

export interface Config {
  projects: Record<string, Policy>;
  /**
   * Fixed CPU, GPU and RAM units, for a host policy file that wants them. Without it (or with
   * `limits`) tasks are admitted on the PC's live load.
   */
  capacity?: [number, number, number];
  limits?: LoadLimits;
  windows: { days: number[]; start: string; end: string; mode: 'exclusive' | 'light-only' }[];
  quota: Record<string, number>;
  paceOnly?: boolean;
  paceDelta?: Record<string, number>;
  preferredModel?: string;
  paused?: boolean;
  expiresAt: string;
  maxCpu?: number;
  maxGpu?: number;
  maxRam?: number;
  minDiskGB?: number;
  minFreeVramMB?: number;
}

export interface Telemetry {
  cpu: number;
  ram: number;
  diskGB: number;
  gpu: number | null;
  vramMB: number | null;
  processes: string[];
  at: string;
  /** The last minutes of load, for admission. Never written to ROADMAP.json. */
  load?: LoadWindow | null;
}

function sample() {
  return cpus().reduce(
    (a, c) => ({
      idle: a.idle + c.times.idle,
      total: a.total + Object.values(c.times).reduce((m, n) => m + n, 0),
    }),
    { idle: 0, total: 0 }
  );
}
let last = sample();
let nvidiaSmiMissing = false;
const TELEMETRY_COALESCE_MS = 2000;
const telemetryInFlight = new Map<string, Promise<Telemetry>>();
const telemetryCache = new Map<string, { atMs: number; value: Telemetry }>();

export function telemetry(root: string): Promise<Telemetry> {
  const key = root.toLowerCase();
  const cached = telemetryCache.get(key);
  if (cached && Date.now() - cached.atMs < TELEMETRY_COALESCE_MS) {
    return Promise.resolve(cached.value);
  }
  const pending = telemetryInFlight.get(key);
  if (pending) return pending;
  const job = sampleTelemetry(root)
    .then((value) => {
      telemetryCache.set(key, { atMs: Date.now(), value });
      return value;
    })
    .finally(() => telemetryInFlight.delete(key));
  telemetryInFlight.set(key, job);
  return job;
}

async function sampleTelemetry(root: string): Promise<Telemetry> {
  const s = sample(),
    cpu = Math.round(100 * (1 - (s.idle - last.idle) / Math.max(1, s.total - last.total)));
  last = s;
  const probe = (cmd: string, args: string[], markMissing?: () => void) =>
    run(cmd, args, { windowsHide: true, timeout: 4000 })
      .then((r) => r.stdout)
      .catch((err) => {
        if (markMissing && (err as NodeJS.ErrnoException | null)?.code === 'ENOENT') markMissing();
        return '';
      });
  // Run disk stat, GPU query (skipped permanently after ENOENT), and process list in parallel.
  const [disk, gpuOut, procOut] = await Promise.all([
    statfs(root),
    nvidiaSmiMissing
      ? Promise.resolve('')
      : probe('nvidia-smi', ['--query-gpu=utilization.gpu,memory.free', '--format=csv,noheader,nounits'], () => {
          nvidiaSmiMissing = true;
        }),
    process.platform === 'win32'
      ? probe('tasklist', ['/fo', 'csv', '/nh'])
      : probe('ps', ['-A', '-o', 'comm=']),
  ]);
  const gpu = gpuOut
    .trim()
    .split(/\r?\n/)
    .map((row) => row.split(',').map(Number))
    .filter((row) => row.length === 2 && row.every(Number.isFinite));
  const processes = procOut
    .split(/\r?\n/)
    .map((line) => line.split(',')[0]?.replaceAll('"', '') ?? '')
    .filter((n) => /^(unity|unrealeditor|blender|cl|clang|shadercompileworker|dotnet)(\.exe)?$/i.test(n));
  return {
    cpu,
    ram: Math.round(100 * (1 - freemem() / totalmem())),
    diskGB: Math.floor((disk.bavail * disk.bsize) / 1e9),
    gpu: gpu.length ? Math.max(...gpu.map((r) => r[0]!)) : null,
    vramMB: gpu.length ? Math.min(...gpu.map((r) => r[1]!)) : null,
    processes: [...new Set(processes)],
    at: new Date().toISOString(),
  };
}

/**
 * `gamingMode`: the task's builds and in-game tests wait for their own turn (electron/heavyJobs.ts), so
 * its load is judged as light work. The user's schedule windows still go by the task's own profile.
 */
export function admission(cfg: Config, host: Telemetry, busy: Job[], profile: Profile, now = new Date(), gamingMode = false): string | null {
  const time = now.toTimeString().slice(0, 5);
  for (const w of cfg.windows) {
    const overnight = w.start >= w.end;
    const day = (now.getDay() + (overnight && time < w.end ? 6 : 0)) % 7;
    if (
      w.days.includes(day) &&
      (overnight ? time >= w.start || time < w.end : time >= w.start && time < w.end) &&
      (w.mode === 'exclusive' || profile !== 'light')
    )
      return w.mode;
  }
  const limits = cfg.limits ? normalizeLoadLimits(cfg.limits) : cfg.capacity ? null : DEFAULT_LOAD_LIMITS;
  // Live mode judges CPU, RAM and GPU below; the one-off readings here only count if the policy sets them.
  const unset = limits ? Infinity : undefined;
  if (
    host.cpu >= (cfg.maxCpu ?? unset ?? 95) ||
    host.ram >= (cfg.maxRam ?? unset ?? 90) ||
    host.diskGB < (cfg.minDiskGB ?? 10)
  )
    return 'Host under pressure';
  const load: Profile = gamingMode ? 'light' : profile;
  if (
    load !== 'light' &&
    ((host.gpu ?? (cfg.maxGpu === undefined ? 0 : 100)) >= (cfg.maxGpu ?? unset ?? 95) || (host.vramMB ?? 0) < (cfg.minFreeVramMB ?? 0))
  )
    return 'GPU budget';
  if (limits) {
    const at = now.getTime();
    return evaluateLoad({ load: host.load, limits, running: busy.map((t) => runningWork(t, at)), profile, now: at, gamingMode })?.reason ?? null;
  }
  const cost = costs[load];
  if (
    !cost ||
    cost.some(
      (v, i) => !(busy.reduce<number>((n, t) => n + costs[gamingMode ? 'light' : (t.operation ?? t.resourceProfile)][i]!, v) <= cfg.capacity![i]!)
    )
  )
    return 'Capacity reserved';
  return null;
}

export async function integrate(
  root: string,
  worker: string,
  head: string,
  policy: Policy,
  revalidate: () => Promise<void>,
  /** The turn the gate holds (Gaming Mode). */
  turn?: Pick<GateTurn, 'env' | 'started'>
): Promise<void> {
  if (!policy.gate?.length) throw Error('Configure a regression gate');
  const check = async () => {
    if ((await git(root, 'branch', '--show-current')) !== policy.target) throw Error('Check out the target branch first');
    if (
      (await git(worker, 'rev-parse', 'HEAD')) !== head ||
      (await git(worker, 'status', '--porcelain')) ||
      (await git(root, 'status', '--porcelain', '--', ':(exclude)ROADMAP.json'))
    )
      throw Error('Changed worktree or target');
    await git(root, 'merge-base', '--is-ancestor', 'HEAD', head);
    if (await git(root, 'diff', '--name-only', 'HEAD', head, '--', 'ROADMAP.json')) throw Error('Worker changed the shared roadmap');
  };
  await check();
  await runGate(policy.gate, worker, turn);
  await check();
  await revalidate();
  await git(root, 'merge', '--ff-only', head);
  if ((await git(root, 'rev-parse', 'HEAD')) !== head) throw Error('Target moved');
  if (policy.push) await git(root, 'push', 'origin', head + ':refs/heads/' + policy.target);
}
