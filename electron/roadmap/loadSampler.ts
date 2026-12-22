/**
 * Keeps the last 5 minutes of this PC's load for the roadmap scheduler: CPU and memory every second
 * (cheap in-process calls, often enough to catch a one-second RAM spike), the NVIDIA GPU every 10 s.
 */
import { execFile } from 'node:child_process';
import { cpus, freemem, totalmem } from 'node:os';
import type { LoadWindow, MemoryLoad } from '../../shared/roadmapLoad';

const GB = 1024 ** 3;
const SAMPLE_MS = 1_000;
const GPU_MS = 10_000;
const KEEP_MS = 5 * 60_000;
const AVERAGE_MS = 2 * 60_000;
const TYPICAL_MS = 60_000;
const MIN_COVER_MS = 30_000;
/** A longer silence than this means the PC slept (or the app hung): older readings say nothing about now. */
const GAP_MS = 15_000;

export interface MemoryReading {
  usedGB: number;
  totalGB: number;
}
export interface GpuReading {
  pct: number;
  vram: MemoryReading;
}
export interface LoadReaders {
  /** Running totals of idle and all CPU time. */
  cpuTimes(): { idle: number; total: number };
  cpuThreads(): number;
  ram(): MemoryReading;
  commit(): MemoryReading | null;
  /** Null = no reading this time; 'missing' = no such GPU tool on this PC. */
  gpu(): Promise<GpuReading | null | 'missing'>;
  now(): number;
}

/**
 * On Windows, Electron's swapTotal/swapFree are the commit limit and what is left of it (RAM plus page
 * file), in KB. Elsewhere they are plain swap, which is not the same thing, and plain Node has neither.
 */
function readCommit(): MemoryReading | null {
  if (process.platform !== 'win32' || typeof process.getSystemMemoryInfo !== 'function') return null;
  const m = process.getSystemMemoryInfo();
  if (!(m.swapTotal > 0)) return null;
  return { usedGB: (m.swapTotal - m.swapFree) / 1024 ** 2, totalGB: m.swapTotal / 1024 ** 2 };
}

export function parseNvidiaSmi(stdout: string): GpuReading | null {
  const rows = stdout
    .trim()
    .split(/\r?\n/)
    .map((row) => row.split(',').map((v) => Number.parseFloat(v)))
    .filter((r) => r.length === 3 && r.every(Number.isFinite) && r[2]! > 0);
  // With several cards, plan for the biggest one.
  const best = rows.sort((a, b) => b[2]! - a[2]!)[0];
  return best ? { pct: best[0]!, vram: { usedGB: best[1]! / 1024, totalGB: best[2]! / 1024 } } : null;
}

const systemReaders: LoadReaders = {
  cpuTimes: () => {
    let idle = 0;
    let total = 0;
    for (const c of cpus()) {
      idle += c.times.idle;
      total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
    }
    return { idle, total };
  },
  cpuThreads: () => cpus().length,
  ram: () => ({ usedGB: (totalmem() - freemem()) / GB, totalGB: totalmem() / GB }),
  commit: readCommit,
  gpu: () =>
    new Promise((resolve) => {
      execFile(
        'nvidia-smi',
        ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'],
        { windowsHide: true, timeout: 4000 },
        (error, stdout) => {
          if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') resolve('missing');
          else resolve(error ? null : parseNvidiaSmi(stdout));
        }
      );
    }),
  now: () => Date.now(),
};

interface Sample {
  at: number;
  cpuPct: number | null;
  ram: MemoryReading;
  commit: MemoryReading | null;
}

const mean = (list: readonly number[]) => list.reduce((a, b) => a + b, 0) / list.length;

function median(list: readonly number[]): number {
  const s = [...list].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Last minute's median and the whole window's peak. GPU readings are sparse, so the latest stands in if needed. */
function memoryLoad(list: readonly { at: number; m: MemoryReading }[], now: number): MemoryLoad | null {
  const last = list.at(-1);
  if (!last) return null;
  const recent = list.filter((s) => now - s.at <= TYPICAL_MS);
  return {
    typicalGB: median((recent.length ? recent : [last]).map((s) => s.m.usedGB)),
    peakGB: Math.max(...list.map((s) => s.m.usedGB)),
    totalGB: last.m.totalGB,
  };
}

export class LoadSampler {
  private samples: Sample[] = [];
  private gpuSamples: { at: number; reading: GpuReading }[] = [];
  private lastCpu: { idle: number; total: number } | null = null;
  private timers: NodeJS.Timeout[] = [];
  private gpuBusy = false;
  private gpuMissing = false;
  private readonly read: LoadReaders;

  constructor(readers: Partial<LoadReaders> = {}) {
    this.read = { ...systemReaders, ...readers };
  }

  start(): void {
    if (this.timers.length) return;
    this.sample();
    void this.sampleGpu();
    this.timers = [setInterval(() => this.sample(), SAMPLE_MS), setInterval(() => void this.sampleGpu(), GPU_MS)];
    for (const t of this.timers) t.unref();
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /** One CPU and memory reading (called every second; tests call it directly). */
  sample(): void {
    const at = this.read.now();
    const last = this.samples.at(-1);
    if (last && (at - last.at > GAP_MS || at < last.at)) {
      this.samples = [];
      this.gpuSamples = [];
      this.lastCpu = null;
    }
    const cpu = this.read.cpuTimes();
    const spent = this.lastCpu ? cpu.total - this.lastCpu.total : 0;
    const cpuPct = this.lastCpu && spent > 0 ? 100 * (1 - (cpu.idle - this.lastCpu.idle) / spent) : null;
    this.lastCpu = cpu;
    this.samples.push({ at, cpuPct, ram: this.read.ram(), commit: this.read.commit() });
    while (at - this.samples[0]!.at > KEEP_MS) this.samples.shift();
  }

  /** One GPU reading (called every 10 seconds; never two at once). */
  async sampleGpu(): Promise<void> {
    if (this.gpuBusy || this.gpuMissing) return;
    this.gpuBusy = true;
    try {
      const reading = await this.read.gpu();
      if (reading === 'missing') this.gpuMissing = true;
      else if (reading) this.gpuSamples.push({ at: this.read.now(), reading });
    } catch {
      // no reading this time
    } finally {
      this.gpuBusy = false;
    }
  }

  /** The load to plan with, or null until 30 seconds of fresh readings exist. */
  window(): LoadWindow | null {
    const now = this.read.now();
    const first = this.samples[0];
    const last = this.samples.at(-1);
    if (!first || !last || now - last.at > GAP_MS || last.at - first.at < MIN_COVER_MS) return null;
    const cpu = this.samples.flatMap((s) => (s.cpuPct !== null && now - s.at <= AVERAGE_MS ? [s.cpuPct] : []));
    const ram = memoryLoad(
      this.samples.map((s) => ({ at: s.at, m: s.ram })),
      now
    );
    if (!cpu.length || !ram) return null;
    this.gpuSamples = this.gpuSamples.filter((s) => now - s.at <= KEEP_MS);
    const vram = memoryLoad(
      this.gpuSamples.map((s) => ({ at: s.at, m: s.reading.vram })),
      now
    );
    const gpuPct = this.gpuSamples.filter((s) => now - s.at <= AVERAGE_MS).map((s) => s.reading.pct);
    return {
      cpuPct: mean(cpu),
      cpuThreads: this.read.cpuThreads(),
      ram,
      commit: memoryLoad(
        this.samples.flatMap((s) => (s.commit ? [{ at: s.at, m: s.commit }] : [])),
        now
      ),
      gpu: vram && gpuPct.length ? { pct: mean(gpuPct), vram } : null,
      seconds: Math.round((last.at - first.at) / 1000),
      at: now,
    };
  }
}
