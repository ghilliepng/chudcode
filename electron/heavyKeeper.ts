/**
 * The side of Gaming Mode's gate that stops processes (runs in its own process: heavyGateHelper.ts).
 *
 * Every chat's processes live in one job object (heavyGate.ts puts them there). The native part
 * (native/heavyGate.c) reports each one that could be a build or an in-game test, stopped at its very
 * start. Here it is judged (shared/heavyLaunch.ts) and either let go at once or held until the app's
 * queue says it is its turn.
 *
 * A build or test gets a job object of its own, inside the chat's. That is how its children are known
 * to be its own, whatever happened to the parents between them: Windows keeps count, not we.
 *
 *  - Inside a script's turn (RunHidden.ps1), what it starts takes its turn within it, one at a time.
 *  - Inside a program's (Unity, a game), everything belongs to it and runs freely: import workers,
 *    shader compilers. It would wait for them, so they must never wait for it.
 */
import crypto from 'node:crypto';
import { baseName, bare, type HeavyKind } from '../shared/heavyCommand';
import { classifyLaunch, gateLists, splitArgs, type LaunchVerdict } from '../shared/heavyLaunch';

/** A handle of Windows, as a number; 0 is none. */
export type Handle = number;

/** A process the native part thinks worth a look. Its handles are ours to close. */
export interface SeenProcess {
  /** The chat's job it is in. */
  key: number;
  pid: number;
  ppid: number;
  created: number;
  image: string;
  parentImage: string;
  command: string;
  desktop: string;
  /** CHUD_HEAVY_LEASE in its environment. */
  leases: string;
  game: number;
  proc: Handle;
  /** While this is open, it doesn't run. 0: it runs. */
  freeze: Handle;
}

export interface GateNative {
  version: number;
  createPort(): Handle;
  createJob(port: Handle, key: number): Handle;
  assign(job: Handle, pid: number): number;
  share(handle: Handle, pid: number): Handle;
  close(handle: Handle): number;
  configure(hosts: string[], always: string[], words: string[]): number;
  watch(port: Handle, onSeen: (p: SeenProcess) => void): number;
  look(key: number, pid: number): SeenProcess | null;
  pids(job: Handle): number[];
  enclose(proc: Handle, endWithUs: boolean): Handle;
  endWithUs(job: Handle, on: boolean): number;
  suspend(proc: Handle): number;
  resume(proc: Handle): number;
  terminate(proc: Handle, code: number): number;
  terminateJob(job: Handle, code: number): number;
  exited(proc: Handle): number;
  inJob(proc: Handle, job: Handle): number;
  times(pid: number): { created: number; cpu: number; image: string } | null;
  nodeJob(pid: number): Handle;
}

export type ToKeeper =
  | { t: 'setup'; gaming: boolean; names: string[]; wrapperExe: string; appPid: number }
  /** A chat's process and the job it is in. */
  | { t: 'chat'; key: number; job: Handle; pid: number; created: number }
  /** The chat was stopped or crashed: its builds and tests end with it. */
  | { t: 'end'; key: number }
  /** The turn of a held one came. */
  | { t: 'go'; id: string }
  /** The job Node keeps the app's children in; they end with the app, and we see to that now. */
  | { t: 'children'; job: Handle }
  | { t: 'close' };

export type FromKeeper =
  /** Everything that already runs has been reported. */
  | { t: 'ready' }
  /** A build or test: held until `go` (with the app's own handle on its job), or running already. */
  | {
      t: 'unit';
      id: string;
      key: number;
      kind: HeavyKind;
      label: string;
      /** Turns it runs inside: from its environment, and the ids of the ones around it, outermost first. */
      leases: string[];
      inside: string[];
      pid: number;
      created: number;
      held: boolean;
      hold: Handle;
    }
  /** A `chud-heavy` process started; it will ask for a turn itself. */
  | { t: 'wrapper'; id: string; key: number; inside: string[]; pid: number; created: number }
  /** A unit or wrapper and everything heavy of it is gone. */
  | { t: 'gone'; id: string }
  /** Nothing of a chat runs any more. */
  | { t: 'empty'; key: number }
  | { t: 'log'; line: string };

interface Chat {
  key: number;
  job: Handle;
  pid: number;
  created: number;
  since: number;
  ended: boolean;
}

interface Unit {
  id: string;
  chat: Chat;
  what: LaunchVerdict['what'];
  outer: Unit | null;
  depth: number;
  pid: number;
  created: number;
  command: string;
  proc: Handle;
  job: Handle;
  held: boolean;
  /** Programs inside a program's turn that count as its work, by handle. */
  more: Handle[];
  /** Its own process is gone: since when, and how busy what it left is. */
  over?: { at: number; checked: number; cpu: Map<number, number> };
}

/** Exit code of a held process that never got its turn: "try again" (as chud-heavy's own). */
export const NO_TURN_EXIT = 75;
/** Work left running by a script that returned holds the turn while it keeps this much of one core busy... */
const BUSY_SHARE = 0.1;
const BUSY_WINDOW_MS = 2_000;
/** ...but not for ever: it could be a server. */
const LEFTOVER_MAX_MS = 30 * 60_000;
/** Helpers that stay for the next build, busy or not. */
const IDLE_HELPERS = new Set(['vbcscompiler', 'unity.licensing.client', 'unitycrashhandler64', 'unitycrashhandler32', 'crashreportclient', 'conhost', 'mspdbsrv', 'vctip', 'adb', 'zenserver']);
/** After the app is gone, for as long as something of a chat could still start one. */
const DRAIN_MAX_MS = 12 * 60 * 60_000;
const SWEEP_MS = 15_000;
/** The app announces a chat, then puts it in its job: this long until both must have happened. */
const ANNOUNCE_MS = 5_000;
/** Ended any sooner, whoever starts it is still busy doing so and reports another failure than ours. */
const REFUSE_MS = 250;

export class HeavyKeeper {
  private readonly chats = new Map<number, Chat>();
  private readonly units = new Map<string, Unit>();
  /** Candidates that were judged, so that a sweep doesn't judge them again. */
  private readonly judged = new Map<number, number>();
  /** Stopped before word of their chat got here. */
  private early: { p: SeenProcess; at: number }[] = [];
  /** Stopped at their start, and to be ended. */
  private refused: { p: SeenProcess; at: number }[] = [];
  private gaming = false;
  private names: string[] = [];
  private wrapperExe = '';
  private appPid = 0;
  private children: Handle = 0;
  /** The app is gone or going: nothing new gets a turn. */
  private closingAt = 0;
  private sweptAt = 0;

  constructor(
    private readonly native: GateNative,
    private readonly send: (msg: FromKeeper) => void,
    private readonly quit: () => void,
    private readonly now: () => number = Date.now
  ) {}

  handle(msg: ToKeeper): void {
    switch (msg.t) {
      case 'setup': {
        this.gaming = msg.gaming;
        this.names = msg.names;
        this.wrapperExe = msg.wrapperExe;
        this.appPid = msg.appPid;
        const l = gateLists(msg.names, msg.wrapperExe);
        this.native.configure(l.hosts, l.always, l.words);
        // The app says `go` as well; this doesn't wait for it.
        if (!msg.gaming && !this.closingAt) for (const u of this.units.values()) if (u.held) this.release(u);
        return;
      }
      case 'chat': {
        this.chats.set(msg.key, { key: msg.key, job: msg.job, pid: msg.pid, created: msg.created, since: this.now(), ended: false });
        const mine = this.early.filter((e) => e.p.key === msg.key);
        this.early = this.early.filter((e) => e.p.key !== msg.key);
        for (const e of mine) this.seen(e.p);
        return;
      }
      case 'end': {
        const chat = this.chats.get(msg.key);
        if (chat) this.endChat(chat);
        return;
      }
      case 'go': {
        const u = this.units.get(msg.id);
        if (u?.held) this.release(u);
        return;
      }
      case 'children':
        this.children = msg.job;
        return;
      case 'close':
        return this.closing();
    }
  }

  // ── A new process ─────────────────────────────────────────────────────────

  /** `fresh`: it was stopped as it started. Otherwise it was found running (a sweep). */
  seen(p: SeenProcess, fresh = true): void {
    const letGo = () => {
      if (p.freeze) this.native.close(p.freeze);
      this.native.close(p.proc);
    };
    try {
      const chat = this.chats.get(p.key);
      if (!chat && fresh && !this.closingAt) return void this.early.push({ p, at: this.now() });
      this.judged.set(p.pid, p.created);
      const verdict = classifyLaunch({ ...p, game: p.game === 1 }, this.names, this.wrapperExe);
      if (!verdict) return letGo();
      const outer = this.around(p);
      if (outer && verdict.what !== 'wrapper' && (outer.what === 'program' || isFork(outer, p))) {
        // Its own work: it runs, and the turn lasts until it is gone too.
        if (outer.what === 'program') outer.more.push(p.proc);
        else this.native.close(p.proc);
        if (p.freeze) this.native.close(p.freeze);
        return;
      }
      const unit = verdict.what !== 'wrapper';
      if (unit && fresh && (chat?.ended || (this.closingAt && this.gaming && !this.freeInside(outer)))) {
        // Nobody is left to give it a turn, or to read what it says.
        this.refused.push({ p, at: this.now() });
        return;
      }
      const hold = unit && fresh && this.gaming && !this.closingAt;
      const job = this.native.enclose(p.proc, hold);
      if (!job) {
        if (!this.native.exited(p.proc)) this.log(`${verdict.label} (${p.pid}) could not be put in a job; it runs without a turn`);
        return letGo();
      }
      const u: Unit = {
        id: crypto.randomBytes(16).toString('hex'),
        chat: chat ?? { key: p.key, job: 0, pid: 0, created: 0, since: 0, ended: false },
        what: verdict.what,
        outer,
        depth: outer ? outer.depth + 1 : 0,
        pid: p.pid,
        created: p.created,
        command: p.command,
        proc: p.proc,
        job,
        held: hold,
        more: [],
      };
      this.units.set(u.id, u);
      // The app's own handle: if this process dies, the held one isn't lost with it but waits for the app.
      const shared = hold && this.appPid ? this.native.share(job, this.appPid) : 0;
      if (hold) this.native.suspend(p.proc);
      const inside: string[] = [];
      for (let o = outer; o; o = o.outer) inside.unshift(o.id);
      if (!unit) this.send({ t: 'wrapper', id: u.id, key: p.key, inside, pid: p.pid, created: p.created });
      else {
        const leases = p.leases.split(',').filter((l) => /^[0-9a-f]{32}$/.test(l)).slice(-16);
        this.send({ t: 'unit', id: u.id, key: p.key, kind: verdict.kind, label: verdict.label, leases, inside, pid: p.pid, created: p.created, held: hold, hold: shared });
      }
      // Last: whoever it asks must have heard of it first.
      if (p.freeze) this.native.close(p.freeze);
    } catch (err) {
      this.log(`could not judge ${p.pid}: ${err instanceof Error ? err.message : String(err)}`);
      letGo();
    }
  }

  /** The innermost unit this process was started inside. */
  private around(p: SeenProcess): Unit | null {
    let best: Unit | null = null;
    for (const u of this.units.values()) {
      if (u.pid === p.pid && u.created === p.created) continue;
      if ((!best || u.depth > best.depth) && this.native.inJob(p.proc, u.job)) best = u;
    }
    return best;
  }

  /** While the app is gone: a running script may go on with its own work, one at a time. */
  private freeInside(outer: Unit | null): boolean {
    return !!outer && ![...this.units.values()].some((u) => u.outer === outer);
  }

  // ── Holding and ending ────────────────────────────────────────────────────

  private release(u: Unit): void {
    u.held = false;
    this.native.endWithUs(u.job, false);
    this.native.resume(u.proc);
  }

  private endChat(chat: Chat): void {
    chat.ended = true;
    for (const u of this.units.values()) {
      if (u.chat !== chat || u.what === 'wrapper') continue; // the app tells a wrapper itself
      this.native.terminateJob(u.job, u.held ? NO_TURN_EXIT : 1);
    }
    this.tick();
  }

  private forget(u: Unit): void {
    this.units.delete(u.id);
    for (const h of [u.proc, u.job, ...u.more]) this.native.close(h);
    this.send({ t: 'gone', id: u.id });
  }

  /** Called a few times a second: who is gone, and what was missed. */
  tick(): void {
    const now = this.now();
    this.early = this.early.filter(({ p, at }) => {
      if (now - at < ANNOUNCE_MS && !this.closingAt) return true;
      this.native.close(p.freeze);
      this.native.close(p.proc);
      return false;
    });
    this.refused = this.refused.filter(({ p, at }) => {
      if (now - at < REFUSE_MS) return true;
      this.native.terminate(p.proc, NO_TURN_EXIT);
      this.native.close(p.freeze);
      this.native.close(p.proc);
      return false;
    });
    // Innermost first: a script's turn within a turn ends before the outer one is looked at.
    for (const u of [...this.units.values()].sort((a, b) => b.depth - a.depth)) if (this.finished(u, now)) this.forget(u);
    if (now - this.sweptAt >= SWEEP_MS) this.sweep();
    if (this.closingAt) this.drained(now);
  }

  private finished(u: Unit, now: number): boolean {
    if (!this.native.exited(u.proc)) return false;
    u.more = u.more.filter((h) => {
      if (!this.native.exited(h)) return true;
      this.native.close(h);
      return false;
    });
    if (u.more.length) return false;
    // What has a turn of its own inside counts for itself.
    const inner = new Set([...this.units.values()].filter((v) => v !== u && v.chat === u.chat && v.depth > u.depth).flatMap((v) => this.native.pids(v.job)));
    const left = this.native.pids(u.job).filter((pid) => !inner.has(pid));
    if (!left.length) return true;
    const cpu = new Map<number, number>();
    for (const pid of left) {
      const t = this.native.times(pid);
      if (t && !IDLE_HELPERS.has(bare(baseName(t.image)))) cpu.set(pid, t.cpu);
    }
    if (!cpu.size) return true;
    if (!u.over) {
      u.over = { at: now, checked: now, cpu };
      return false;
    }
    if (now - u.over.at > LEFTOVER_MAX_MS) return true;
    if (now - u.over.checked < BUSY_WINDOW_MS) return false;
    let used = 0;
    for (const [pid, ms] of cpu) used += ms - (u.over.cpu.get(pid) ?? 0);
    if (used < (now - u.over.checked) * BUSY_SHARE) return true;
    u.over = { at: u.over.at, checked: now, cpu };
    return false;
  }

  /**
   * Looks through all chats for one that runs unnoticed: Windows doesn't promise every report, and after
   * a restart of this process they all are. What is found running keeps running and counts.
   */
  sweep(): void {
    this.sweptAt = this.now();
    const alive = new Set<number>();
    for (const chat of [...this.chats.values()]) {
      const pids = this.native.pids(chat.job);
      if (!pids.length) {
        if (this.sweptAt - chat.since < ANNOUNCE_MS) continue;
        this.chats.delete(chat.key);
        this.native.close(chat.job);
        this.send({ t: 'empty', key: chat.key });
        continue;
      }
      for (const pid of pids) {
        alive.add(pid);
        const p = this.native.look(chat.key, pid);
        if (!p) continue;
        if (this.judged.get(pid) === p.created) this.native.close(p.proc);
        else this.seen(p, false);
      }
    }
    for (const pid of this.judged.keys()) if (!alive.has(pid)) this.judged.delete(pid);
  }

  // ── The app goes ──────────────────────────────────────────────────────────

  /**
   * The app closes: what is held is ended ("try again"), neither started all at once nor left frozen.
   * What has its turn finishes. This process stays while something of a chat is left that could start
   * another, and refuses it.
   */
  closing(): void {
    if (this.closingAt) return;
    this.closingAt = this.now();
    for (const u of this.units.values()) if (u.held) this.native.terminateJob(u.job, NO_TURN_EXIT);
  }

  /** The app is gone, by itself or by a crash. */
  appGone(): void {
    this.closing();
    if (this.children) {
      // As Windows would have done without us: the app's own children end with it, what those started stays.
      const chats = [...this.chats.values()];
      for (const pid of this.native.pids(this.children)) {
        const t = this.native.times(pid);
        const chat = chats.find((c) => c.pid === pid);
        if (chat ? chat.created === t?.created : t && !this.inAChat(pid)) {
          try {
            process.kill(pid);
          } catch {
            // gone
          }
        }
      }
      this.native.close(this.children);
      this.children = 0;
    }
    this.tick();
  }

  private inAChat(pid: number): boolean {
    return [...this.chats.values()].some((c) => this.native.pids(c.job).includes(pid));
  }

  private drained(now: number): void {
    const over = !this.gaming || now - this.closingAt > DRAIN_MAX_MS || ![...this.chats.values()].some((c) => this.native.pids(c.job).length);
    if (over && !this.children && !this.refused.length) this.quit();
  }

  private log(line: string): void {
    this.send({ t: 'log', line });
  }
}

/** Git Bash runs `( ... ) &` in a copy of itself with the same command line: still the same script. */
function isFork(u: Unit, p: SeenProcess): boolean {
  const tail = (c: string) => splitArgs(c).slice(1).join('\0');
  return u.what === 'script' && tail(u.command) === tail(p.command);
}
