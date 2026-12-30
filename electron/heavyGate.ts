/**
 * Gaming Mode's gate, the app's side (Windows): puts every process that runs commands for a chat in a
 * job object, which all its children join, and runs the helper that stops builds and in-game tests at
 * their start (heavyGateHelper.ts, heavyKeeper.ts). Whose turn it is stays with the one queue in
 * heavyJobs.ts. Without the native part, or without the helper, chats run as before and Settings says so.
 *
 * The addon and the helper are run from copies in the data folder, named after their contents: the app's
 * own folder is never in use, so a build or an update replaces everything in it while the app runs, and
 * an app always has the pair it came with.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { FromKeeper, GateNative, Handle, ToKeeper } from './heavyKeeper';

/** GATE_VERSION in native/heavyGate.c. */
const NATIVE_VERSION = 1;
const READY_MS = 10_000;
/** A helper that keeps dying is not started for ever. */
const MAX_STARTS = 4;
const STARTS_WINDOW_MS = 5 * 60_000;

export type GateUnit = Extract<FromKeeper, { t: 'unit' }>;
export type GateWrapper = Extract<FromKeeper, { t: 'wrapper' }>;

export interface HeavyGateDeps {
  dir: string;
  /** dist-electron/heavyGate.node and heavyGate.cjs. */
  addonSource: string;
  helperSource: string;
  /** Runs the helper, and `chud-heavy`: Chud Code's own exe, as Node. */
  nodeExe: string;
  gaming: () => boolean;
  names: () => readonly string[];
  onUnit: (u: GateUnit) => void;
  onWrapper: (w: GateWrapper) => void;
  onGone: (id: string) => void;
  /** Nothing of a chat's process runs any more. */
  onEmpty: (key: number) => void;
  /** `problem`: why nothing can be held back; undefined when all is well. */
  onState: (problem: string | undefined) => void;
  log: (line: string) => void;
}

interface GateChat {
  job: Handle;
  pid: number;
  created: number;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class HeavyGate {
  private native: GateNative | null = null;
  private helperFile = '';
  private addonFile = '';
  private port: Handle = 0;
  private helper: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private starts: number[] = [];
  private stopped = false;
  private seq = 0;
  private children: Handle = 0;
  private readonly chats = new Map<number, GateChat>();
  /** What the helper told of and didn't take back, with our handle on a held one's job. */
  private readonly live = new Map<string, Handle>();
  private problem: string | undefined;

  constructor(private readonly deps: HeavyGateDeps) {}

  /** Resolves when builds and tests are held back, or when it is clear that they can't be. */
  start(): Promise<void> {
    return (this.starting ??= this.boot().catch((err) => this.fail(errText(err))));
  }

  private async boot(): Promise<void> {
    if (process.arch !== 'x64') throw new Error('it needs 64-bit Windows on an x64 processor');
    this.addonFile = this.install(this.deps.addonSource);
    this.helperFile = this.install(this.deps.helperSource);
    this.clearOld();
    const native = createRequire(this.addonFile)(this.addonFile) as GateNative;
    if (native.version !== NATIVE_VERSION) throw new Error('its native part is from another version');
    this.port = native.createPort();
    if (!this.port) throw new Error('Windows gave no completion port');
    this.native = native;
    await this.run();
  }

  private install(source: string): string {
    const data = fs.readFileSync(source);
    const ext = path.extname(source);
    const file = path.join(this.deps.dir, `gate-${crypto.createHash('sha256').update(data).digest('hex').slice(0, 16)}${ext}`);
    try {
      if (fs.readFileSync(file).equals(data)) return file;
    } catch {
      // not there yet
    }
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, data);
    fs.renameSync(temp, file);
    return file;
  }

  /** Copies of earlier versions; one that still runs somewhere can't be deleted and stays till next time. */
  private clearOld(): void {
    for (const name of fs.readdirSync(this.deps.dir)) {
      const file = path.join(this.deps.dir, name);
      if (/^gate-[0-9a-f]{16}\.(node|cjs)$/.test(name) && file !== this.addonFile && file !== this.helperFile) fs.rm(file, { force: true }, () => {});
    }
  }

  private fail(problem: string): void {
    this.deps.log(`gate not available: ${problem}`);
    this.setProblem(`Builds and tests started without chud-heavy can't be held back: ${problem}.`);
  }

  private setProblem(problem: string | undefined): void {
    if (this.problem === problem) return;
    this.problem = problem;
    this.deps.onState(problem);
  }

  // ── The helper ────────────────────────────────────────────────────────────

  private run(): Promise<void> {
    const native = this.native!;
    this.starts = [...this.starts.filter((t) => Date.now() - t < STARTS_WINDOW_MS), Date.now()];
    return new Promise((resolve, reject) => {
      // Detached: otherwise Windows ends it with the app, and it is there for what the app leaves behind.
      const child = spawn(this.deps.nodeExe, [this.helperFile, this.addonFile], {
        cwd: this.deps.dir,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        detached: true,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      this.helper = child;
      const stale = new Set(this.live.keys());
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('its helper process did not answer'));
      }, READY_MS);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`its helper process could not be started (${err.message})`));
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`its helper process ended (${code})`));
        if (this.helper === child) this.lost(code);
      });
      child.stdin!.on('error', () => {});
      let buf = '';
      child.stdout!.setEncoding('utf8').on('data', (d: string) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const msg = JSON.parse(line) as FromKeeper;
          if (msg.t === 'ready') {
            clearTimeout(timer);
            // From the helper before this one: what still runs has just been reported anew.
            for (const id of stale) this.gone(id);
            this.setProblem(undefined);
            resolve();
          } else this.told(msg);
        }
      });
      if (!child.pid) return;
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
      } catch {
        // it does without
      }
      // It mustn't keep a test's process alive; the app itself never ends by running out of work.
      child.unref();
      for (const s of [child.stdin, child.stdout]) (s as unknown as { unref?: () => void }).unref?.();
      this.sendSetup();
      if (this.children) this.send({ t: 'children', job: native.share(this.children, child.pid) });
      for (const [key, c] of this.chats) this.send({ t: 'chat', key, pid: c.pid, created: c.created, job: native.share(c.job, child.pid) });
      this.write({ t: 'start', port: native.share(this.port, child.pid) });
    });
  }

  private lost(code: number | null): void {
    this.helper = null;
    if (this.stopped) return;
    this.deps.log(`gate helper ended (${code})`);
    // What it held is still stopped, and nobody else could let it go: it ends with "try again".
    for (const [id, hold] of [...this.live]) {
      if (!hold) continue;
      this.native!.terminateJob(hold, 75);
      this.gone(id);
    }
    const again = this.starts.filter((t) => Date.now() - t < STARTS_WINDOW_MS).length < MAX_STARTS;
    void (again ? this.run() : Promise.reject(new Error('its helper process keeps ending'))).catch((err) => {
      if (this.helper || this.stopped) return; // a later start is on its way
      for (const id of [...this.live.keys()]) this.gone(id);
      this.fail(errText(err));
    });
  }

  private write(msg: unknown): void {
    const s = this.helper?.stdin;
    if (s?.writable) s.write(JSON.stringify(msg) + '\n');
  }
  private send(msg: ToKeeper): void {
    this.write(msg);
  }
  private sendSetup(): void {
    this.send({ t: 'setup', gaming: this.deps.gaming(), names: [...this.deps.names()], wrapperExe: this.deps.nodeExe, appPid: process.pid });
  }

  private told(msg: FromKeeper): void {
    switch (msg.t) {
      case 'unit':
        this.live.set(msg.id, msg.hold);
        return this.deps.onUnit(msg);
      case 'wrapper':
        this.live.set(msg.id, 0);
        return this.deps.onWrapper(msg);
      case 'gone':
        return this.gone(msg.id);
      case 'empty': {
        const chat = this.chats.get(msg.key);
        this.chats.delete(msg.key);
        if (chat) this.native!.close(chat.job);
        this.deps.onEmpty(msg.key);
        return;
      }
      case 'log':
        return this.deps.log(msg.line);
    }
  }

  private gone(id: string): void {
    const hold = this.live.get(id);
    if (hold === undefined) return;
    this.live.delete(id);
    if (hold) this.native!.close(hold);
    this.deps.onGone(id);
  }

  // ── For heavyJobs.ts ──────────────────────────────────────────────────────

  /**
   * Puts a process that was just started for a chat in a job of its own. Call it in the same breath as
   * `spawn`, before it can have started anything. Returns the chat's number, or 0 if it runs outside.
   */
  enter(pid: number | undefined): number {
    const native = this.native;
    if (!native || !pid || this.stopped) return 0;
    try {
      if (!this.children) {
        this.children = native.nodeJob(pid);
        if (this.children) {
          // It would now reach everything a chat starts, a build or the user's game included. The helper
          // ends the app's own children instead when the app goes (HeavyKeeper.appGone).
          native.endWithUs(this.children, false);
          if (this.helper?.pid) this.send({ t: 'children', job: native.share(this.children, this.helper.pid) });
        }
      }
      const key = ++this.seq;
      const job = native.createJob(this.port, key);
      const created = native.times(pid)?.created;
      if (!job || !created) {
        if (job) native.close(job);
        if (created) this.outside('Windows gave no job object');
        return 0;
      }
      this.chats.set(key, { job, pid, created });
      if (this.helper?.pid) this.send({ t: 'chat', key, pid, created, job: native.share(job, this.helper.pid) });
      const err = native.assign(job, pid);
      if (err && native.times(pid)) this.outside(`Windows error ${err}`);
      return err ? 0 : key;
    } catch (err) {
      this.outside(errText(err));
      return 0;
    }
  }

  private outside(why: string): void {
    this.deps.log(`a chat runs outside the gate: ${why}`);
    this.setProblem(`At least one chat's builds and tests can't be held back unless they use chud-heavy (${why}).`);
  }

  /** The chat was stopped or crashed. */
  end(key: number): void {
    if (this.chats.has(key)) this.send({ t: 'end', key });
  }

  /** Lets a held one run. */
  go(id: string): void {
    const hold = this.live.get(id);
    if (hold === undefined) return;
    this.live.set(id, 0);
    if (hold) this.native!.close(hold);
    this.send({ t: 'go', id });
  }

  settingsChanged(): void {
    this.sendSetup();
  }

  /** Whether a process still runs; null when there is no telling without the native part. */
  runs(pid: number, created: number): boolean | null {
    if (!this.native) return null;
    const t = this.native.times(pid);
    return !!t && Math.abs(t.created - created) < 2;
  }

  /** The app closes: the helper ends what is held, and goes when nothing of a chat is left to watch. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.send({ t: 'close' });
  }
}
