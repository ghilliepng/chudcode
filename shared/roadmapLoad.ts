/**
 * Whether the PC has room for one more roadmap task, from live measurements (electron/roadmap/loadSampler.ts).
 * Used by the scheduler (which starts tasks) and the dashboard (which explains why one is held).
 *
 * A live reading alone is not enough: a running task may be about to spike. So memory is judged on its
 * recent peak, or its usual level plus what running tasks may still grab, whichever is higher.
 */

export type LoadProfile = 'light' | 'medium' | 'heavy';
export type LoadResource = 'measuring' | 'ram' | 'commit' | 'vram' | 'gpu' | 'cpu';

export interface MemoryLoad {
  /** Usual level: median of the last minute. */
  readonly typicalGB: number;
  /** Highest reading of the last 5 minutes. */
  readonly peakGB: number;
  readonly totalGB: number;
}

export interface LoadWindow {
  /** Averages over the last 2 minutes. */
  readonly cpuPct: number;
  readonly cpuThreads: number;
  readonly ram: MemoryLoad;
  /** Windows' commit charge (RAM plus page file). Programs crash when this runs out. */
  readonly commit: MemoryLoad | null;
  readonly gpu: { readonly pct: number; readonly vram: MemoryLoad } | null;
  /** How much history the figures cover. */
  readonly seconds: number;
  readonly at: number;
}

/** Highest use to plan for, in percent. `gpu` covers both GPU time and VRAM. */
export interface LoadLimits {
  readonly cpu: number;
  readonly gpu: number;
  readonly ram: number;
}

export const DEFAULT_LOAD_LIMITS: LoadLimits = { cpu: 90, gpu: 95, ram: 94 };
export const LOAD_LIMIT_RANGE = { min: 50, max: 98 } as const;
const COMMIT_LIMIT_PCT = 90;

/** A task's memory and CPU don't show in the readings until it has been working this long. */
export const RAMP_MS = 5 * 60_000;

export interface ProfileNeed {
  readonly threads: number;
  readonly gpuPct: number;
  readonly ramGB: number;
  readonly vramGB: number;
}

/** What a task may add on top of the current load. Starting allowances, not measurements: tune freely. */
export const PROFILE_NEEDS: Readonly<Record<LoadProfile, ProfileNeed>> = {
  light: { threads: 0.25, gpuPct: 0, ramGB: 0.75, vramGB: 0 },
  medium: { threads: 2, gpuPct: 5, ramGB: 2, vramGB: 1 },
  heavy: { threads: 4, gpuPct: 25, ramGB: 5, vramGB: 6 },
};

export interface RunningWork {
  readonly profile: LoadProfile;
  /** When it started working (ms). Unknown counts as long ago. */
  readonly startedAt?: number;
}

export interface LoadHold {
  readonly resource: LoadResource;
  /** Fixed text, safe to store in ROADMAP.json (figures would rewrite the file on every pass). */
  readonly reason: string;
  /** The same with the current figures, for the dashboard. */
  readonly detail: string;
}

export function clampLimit(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(LOAD_LIMIT_RANGE.min, Math.min(LOAD_LIMIT_RANGE.max, Math.round(value)))
    : fallback;
}

/** Usable limits from stored or hand-written settings: missing values get the default, others are clamped. */
export function normalizeLoadLimits(value: unknown): LoadLimits {
  const v = (typeof value === 'object' && value !== null ? value : {}) as Partial<LoadLimits>;
  return {
    cpu: clampLimit(v.cpu, DEFAULT_LOAD_LIMITS.cpu),
    gpu: clampLimit(v.gpu, DEFAULT_LOAD_LIMITS.gpu),
    ram: clampLimit(v.ram, DEFAULT_LOAD_LIMITS.ram),
  };
}

/** Strict check for limits sent by the renderer. */
export function isLoadLimits(value: unknown): value is LoadLimits {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<LoadLimits>;
  return [v.cpu, v.gpu, v.ram].every(
    (n) => typeof n === 'number' && Number.isFinite(n) && n >= LOAD_LIMIT_RANGE.min && n <= LOAD_LIMIT_RANGE.max
  );
}

interface WorkLike {
  readonly resourceProfile: LoadProfile;
  readonly operation?: LoadProfile | undefined;
  readonly reservedUntil?: string | undefined;
  readonly startedAt?: string | undefined;
  readonly history?: readonly { readonly at: string; readonly phase: string }[] | undefined;
}

/** How long a granted heavier operation stays reserved (runner.ts sets `reservedUntil` this far ahead). */
export const OPERATION_MS = 600_000;

/** A running roadmap task as `evaluateLoad` sees it. */
export function runningWork(task: WorkLike, now: number): RunningWork {
  const started = task.history?.filter((e) => e.phase === 'running' || e.phase === 'verifying').at(-1)?.at ?? task.startedAt;
  const until = task.reservedUntil ? Date.parse(task.reservedUntil) : undefined;
  const operating = !!task.operation && (until === undefined || until > now);
  const times = [started ? Date.parse(started) : NaN, operating && until !== undefined ? until - OPERATION_MS : NaN].filter(
    Number.isFinite
  );
  return {
    profile: operating ? task.operation! : task.resourceProfile,
    ...(times.length ? { startedAt: Math.max(...times) } : {}),
  };
}

const gb = (n: number) => n.toFixed(1);
const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);

/** Null when a task of this profile may start now; otherwise what it waits for. */
export function evaluateLoad(input: {
  readonly load: LoadWindow | null | undefined;
  readonly limits: LoadLimits;
  readonly running: readonly RunningWork[];
  readonly profile: LoadProfile;
  readonly now: number;
  /** Gaming Mode: builds and in-game tests queue on their own, so what is left of any task is light work. */
  readonly gamingMode?: boolean;
}): LoadHold | null {
  const { load, limits, now } = input;
  const profile = input.gamingMode ? 'light' : input.profile;
  const running = input.gamingMode ? input.running.map((w): RunningWork => ({ ...w, profile: 'light' })) : input.running;
  if (!load) {
    return { resource: 'measuring', reason: 'Measuring PC load', detail: 'Measuring PC load (takes about 30 seconds)' };
  }
  const need = PROFILE_NEEDS[profile];
  const isNew = (w: RunningWork) => w.startedAt !== undefined && now - w.startedAt < RAMP_MS;
  const starting = running.filter(isNew).map((w) => PROFILE_NEEDS[w.profile]);
  const settled = running.filter((w) => !isNew(w)).map((w) => PROFILE_NEEDS[w.profile]);

  const memory = (
    resource: LoadResource,
    label: string,
    reason: string,
    mem: MemoryLoad,
    limitPct: number,
    spike: number,
    ramp: number,
    want: number
  ): LoadHold | null => {
    const base = Math.max(mem.peakGB, mem.typicalGB + spike);
    const cap = (mem.totalGB * limitPct) / 100;
    if (base + ramp + want <= cap) return null;
    const reserved = base - mem.typicalGB + ramp;
    return {
      resource,
      reason,
      detail: `${label}: ${gb(mem.typicalGB)} GB in use + ${gb(reserved)} GB kept for spikes + ${gb(want)} GB for this task is over the ${gb(cap)} GB limit`,
    };
  };

  const ram = memory(
    'ram',
    'RAM',
    'Waiting for free RAM',
    load.ram,
    limits.ram,
    Math.max(0, ...settled.map((n) => n.ramGB)),
    sum(starting.map((n) => n.ramGB)),
    need.ramGB
  );
  if (ram) return ram;

  // Running out of RAM only slows the PC (Windows pages); running out of commit crashes programs. So
  // this one assumes every running task spikes at the same moment.
  if (load.commit) {
    const commit = memory(
      'commit',
      'Total memory (RAM + page file)',
      'Waiting for free memory (RAM + page file)',
      load.commit,
      COMMIT_LIMIT_PCT,
      sum(settled.map((n) => n.ramGB)),
      sum(starting.map((n) => n.ramGB)),
      need.ramGB
    );
    if (commit) return commit;
  }

  if (load.gpu && need.vramGB > 0) {
    const vram = memory(
      'vram',
      'VRAM',
      'Waiting for free VRAM',
      load.gpu.vram,
      limits.gpu,
      Math.max(0, ...settled.map((n) => n.vramGB)),
      sum(starting.map((n) => n.vramGB)),
      need.vramGB
    );
    if (vram) return vram;
  }

  const percent = (resource: LoadResource, label: string, used: number, ramp: number, want: number, limit: number): LoadHold | null =>
    used + ramp + want <= limit
      ? null
      : {
          resource,
          reason: `Waiting for ${label}`,
          detail: `${label}: ${Math.round(used)}% in use${ramp > 0 ? ` + ${Math.round(ramp)}% for tasks just started` : ''} + ${Math.round(want)}% for this task is over the ${limit}% limit`,
        };

  if (load.gpu && need.gpuPct > 0) {
    const gpu = percent('gpu', 'GPU', load.gpu.pct, sum(starting.map((n) => n.gpuPct)), need.gpuPct, limits.gpu);
    if (gpu) return gpu;
  }
  // No spike allowance: a CPU spike slows things down for a moment, it doesn't crash them.
  const share = (threads: number) => (100 * threads) / Math.max(1, load.cpuThreads);
  return percent('cpu', 'CPU', load.cpuPct, share(sum(starting.map((n) => n.threads))), share(need.threads), limits.cpu);
}

/** RAM in use now, in percent of what the PC has. */
export function ramPercent(load: LoadWindow): number {
  return Math.round((100 * load.ram.typicalGB) / load.ram.totalGB);
}

/** "CPU 46%, GPU 49%, RAM 24.1/31.7 GB (5-min peak 25.0)" */
export function describeLoad(load: LoadWindow | null): string {
  if (!load) return 'load still being measured';
  return [
    `CPU ${Math.round(load.cpuPct)}%`,
    ...(load.gpu ? [`GPU ${Math.round(load.gpu.pct)}%`, `VRAM ${gb(load.gpu.vram.typicalGB)}/${gb(load.gpu.vram.totalGB)} GB`] : []),
    `RAM ${gb(load.ram.typicalGB)}/${gb(load.ram.totalGB)} GB (5-min peak ${gb(load.ram.peakGB)})`,
  ].join(', ');
}
