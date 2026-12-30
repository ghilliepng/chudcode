/**
 * Gaming Mode: while it is on, heavy jobs (builds and automated in-game tests) take turns, one at a
 * time across the whole PC. This is the queue alone, without clocks, sockets or processes;
 * electron/heavyJobs.ts runs it. Who waits: `chud-heavy` (electron/heavyCli.ts), and builds and tests
 * that a chat started without it, stopped at their start (electron/heavyGate.ts).
 */
import type { HeavyKind } from './heavyCommand';

export { findHeavyCommand, heavyLabel, sanitizeHeavyNames, HEAVY_DEFAULTS_TEXT } from './heavyCommand';
export type { HeavyKind, HeavyMatch } from './heavyCommand';

/** `chud-heavy` stops waiting after this long. */
export const WAIT_LIMIT_MS = 60 * 60_000;
/** A chat that stopped waiting and asks again within this time gets its old place back. */
export const KEEP_PLACE_MS = 2 * 60_000;
/** Exit code of `chud-heavy` when it gave up waiting (EX_TEMPFAIL: try again). */
export const GAVE_UP_EXIT = 75;

export interface HeavyJobView {
  id: string;
  kind: HeavyKind;
  label: string;
  sessionId?: string;
  /** Running: when it started. Waiting: when it joined the queue. */
  since: number;
}

export interface HeavyJobsStatus {
  gamingMode: boolean;
  running: HeavyJobView[];
  waiting: HeavyJobView[];
  /** Why builds and tests that don't go through `chud-heavy` can't be held back; absent while they can. */
  unenforced?: string;
}

export interface HeavyAsk {
  /** One `chud-heavy` process, or one build or test that was stopped at its start. */
  member: string;
  /** The turn it will hold; known only to it and the programs it starts. */
  lease: string;
  /** Turns the caller already runs inside, outermost first: if one is live, this call belongs to it. */
  parents: readonly string[];
  kind: HeavyKind;
  label: string;
  sessionId?: string;
}

interface Ticket extends HeavyAsk {
  since: number;
  seq: number;
}

interface Lease {
  id: string;
  /** The first member; shown in the list. */
  view: HeavyJobView;
  /** Who runs in it, and inside which turn of `depths` (none: the first one). */
  members: Map<string, { inside?: string }>;
  /** Every turn taken inside this one, itself included, with how deep it is nested. */
  depths: Map<string, number>;
}

export interface HeavyGrant {
  member: string;
  gaming: boolean;
  /** Runs inside a turn that is already held. */
  nested: boolean;
}

export class HeavyQueue {
  private readonly leases = new Map<string, Lease>();
  private waiting: Ticket[] = [];
  private kept: { sessionId: string; kind: HeavyKind; since: number; until: number }[] = [];
  private seq = 0;

  constructor(
    private gaming: boolean,
    /** No new turn before this while the mode is on (jobs from before a restart are still reporting in). */
    private readonly holdUntil = 0
  ) {}

  get gamingMode(): boolean {
    return this.gaming;
  }

  setGaming(on: boolean): void {
    this.gaming = on;
  }

  private leaseOf(member: string): Lease | undefined {
    for (const lease of this.leases.values()) if (lease.members.has(member)) return lease;
    return undefined;
  }

  stateOf(member: string): 'running' | 'waiting' | null {
    if (this.leaseOf(member)) return 'running';
    return this.waiting.some((t) => t.member === member) ? 'waiting' : null;
  }

  /** Joins the queue. `waitedMs`: how long this process has waited already (before a reconnect). */
  ask(req: HeavyAsk, now: number, waitedMs = 0): void {
    if (this.stateOf(req.member)) return;
    this.kept = this.kept.filter((k) => k.until > now);
    let since = now - Math.min(Math.max(0, waitedMs), WAIT_LIMIT_MS);
    const mine = req.sessionId ? this.kept.findIndex((k) => k.sessionId === req.sessionId && k.kind === req.kind) : -1;
    if (mine >= 0) since = Math.min(since, this.kept.splice(mine, 1)[0]!.since);
    this.waiting.push({ ...req, since, seq: this.seq++ });
    this.waiting.sort((a, b) => a.since - b.since || a.seq - b.seq);
  }

  /** A job that is running already (it started before this app did, or while the app was away). */
  adopt(req: HeavyAsk, startedAt: number): void {
    if (this.leaseOf(req.member)) return;
    this.waiting = this.waiting.filter((t) => t.member !== req.member);
    this.start(req, startedAt);
  }

  /** The innermost live turn among `parents`. */
  private around(parents: readonly string[]): { lease: Lease; inside: string; depth: number } | null {
    for (const p of [...parents].reverse()) {
      for (const lease of this.leases.values()) {
        if (!lease.depths.has(p)) continue;
        let inside = p;
        for (const q of parents) if ((lease.depths.get(q) ?? -1) > lease.depths.get(inside)!) inside = q;
        return { lease, inside, depth: lease.depths.get(inside)! };
      }
    }
    return null;
  }

  private start(req: HeavyAsk, at: number): boolean {
    const outer = this.around(req.parents);
    const lease = outer?.lease ?? this.leases.get(req.lease);
    if (lease) {
      lease.members.set(req.member, { inside: outer?.inside });
      if (outer) lease.depths.set(req.lease, outer.depth + 1);
      return true;
    }
    this.leases.set(req.lease, {
      id: req.lease,
      view: { id: req.member, kind: req.kind, label: req.label, ...(req.sessionId ? { sessionId: req.sessionId } : {}), since: at },
      members: new Map([[req.member, {}]]),
      depths: new Map([[req.lease, 0]]),
    });
    return false;
  }

  /** Everyone whose turn it is now. They count as running from here on. */
  grant(now: number): HeavyGrant[] {
    const out: HeavyGrant[] = [];
    const go = (t: Ticket) => {
      this.waiting = this.waiting.filter((w) => w !== t);
      out.push({ member: t.member, gaming: this.gaming, nested: this.start(t, now) });
    };
    if (!this.gaming) {
      for (const t of [...this.waiting]) go(t);
      return out;
    }
    // Whoever runs inside a turn that is held must never wait for its own caller, only for what that
    // caller started before it: a turn, too, does one thing at a time.
    for (const t of [...this.waiting]) {
      const outer = this.around(t.parents);
      if (outer && ![...outer.lease.members.values()].some((m) => m.inside === outer.inside)) go(t);
    }
    if (this.waiting.length && !this.leases.size && now >= this.holdUntil) go(this.waiting[0]!);
    return out;
  }

  /** This process and what it started are gone. The turn ends with its last member. */
  end(member: string): void {
    const lease = this.leaseOf(member);
    if (!lease) return;
    lease.members.delete(member);
    if (!lease.members.size) this.leases.delete(lease.id);
  }

  /** Stopped waiting without a turn. */
  leave(member: string, now: number): void {
    const t = this.waiting.find((w) => w.member === member);
    if (!t) return;
    this.waiting = this.waiting.filter((w) => w !== t);
    if (t.sessionId) this.kept.push({ sessionId: t.sessionId, kind: t.kind, since: t.since, until: now + KEEP_PLACE_MS });
  }

  /** How many are ahead of a waiting process, counting what runs. */
  ahead(member: string): number {
    const i = this.waiting.findIndex((t) => t.member === member);
    return i < 0 ? 0 : i + this.leases.size;
  }

  waitingMembers(): string[] {
    return this.waiting.map((t) => t.member);
  }

  /** The lease a running process belongs to. */
  leaseIdOf(member: string): string | undefined {
    return this.leaseOf(member)?.id;
  }

  status(): HeavyJobsStatus {
    return {
      gamingMode: this.gaming,
      running: [...this.leases.values()].map((l) => l.view),
      waiting: this.waiting.map((t) => ({ id: t.member, kind: t.kind, label: t.label, ...(t.sessionId ? { sessionId: t.sessionId } : {}), since: t.since })),
    };
  }
}

// ── What a stopped wrapper left behind ──────────────────────────────────────

export interface ProcInfo {
  pid: number;
  ppid: number;
  /** Creation time, ms. */
  created: number;
}

/** A wrapper and its child as they reported themselves; the start times tell them from a reused pid. */
export interface HeavyProcs {
  wrapperPid: number;
  wrapperStart: number;
  childPid?: number;
  childStart?: number;
}

/** A process reports its start a little late (Electron takes a moment to run its first line). */
const START_SLACK_MS = 20_000;

const isIt = (p: ProcInfo | undefined, start: number | undefined): boolean =>
  !!p && start !== undefined && p.created <= start + 2000 && p.created >= start - START_SLACK_MS;

/**
 * Which processes of a wrapper that lost its connection still run: the wrapper itself, and its child
 * and everything below it. On Windows a killed parent leaves its descendants with a dead parent id,
 * so they are found by that id, unless the id was reused by a process older than them.
 * `onlyKnown`: follow just `known` and what came from it.
 */
export function heavySurvivors(
  list: readonly ProcInfo[],
  m: HeavyProcs,
  known: readonly ProcInfo[] = [],
  onlyKnown = false
): { wrapper: boolean; below: ProcInfo[] } {
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const wrapper = isIt(byPid.get(m.wrapperPid), m.wrapperStart);
  const below = new Map<number, ProcInfo>();
  // Whatever the wrapper started is younger than the wrapper: older processes with this parent id
  // belonged to an earlier owner of the id.
  const from = Math.floor(m.wrapperStart);
  const roots: { pid: number; from: number; alive: boolean }[] = onlyKnown ? [] : [{ pid: m.wrapperPid, from, alive: wrapper }];
  if (!onlyKnown && m.childPid !== undefined && m.childStart !== undefined) {
    // Whoever reports a child must be its parent: anything else is not ours to stop.
    const alive = isIt(byPid.get(m.childPid), m.childStart) && byPid.get(m.childPid)!.ppid === m.wrapperPid;
    if (alive) below.set(m.childPid, byPid.get(m.childPid)!);
    roots.push({ pid: m.childPid, from, alive });
  }
  for (const k of known) {
    const now = byPid.get(k.pid);
    const alive = now?.created === k.created;
    if (alive) below.set(k.pid, now!);
    roots.push({ pid: k.pid, from: k.created, alive });
  }
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i]!;
    const holder = root.alive ? undefined : byPid.get(root.pid);
    for (const p of list) {
      if (p.ppid !== root.pid || p.pid === root.pid || below.has(p.pid) || p.pid === m.wrapperPid) continue;
      if (p.created < root.from || (holder && p.created >= holder.created)) continue;
      below.set(p.pid, p);
      roots.push({ pid: p.pid, from: p.created, alive: true });
    }
  }
  return { wrapper, below: [...below.values()] };
}

/** Standing instruction for GPT and Gemini chats, which have no hook that would tell them at the bare command. */
export const heavyInstruction = (extraNames: readonly string[] = []): string =>
  'Heavy commands: run every game or engine build and every automated in-game test (Unity -batchmode, UnrealEditor-Cmd, RunUAT, Unreal Build.bat, and scripts named ' +
  ['Build.ps1', 'RunHidden.ps1', 'RunLanes.ps1', ...extraNames].join(', ') +
  ") through Chud Code's wrapper: `chud-heavy run --kind build -- <command>` or `chud-heavy run --kind test -- <command>`" +
  ' (a PowerShell script: `chud-heavy run --kind build -- powershell -NoProfile -ExecutionPolicy Bypass -File Tools/Build.ps1`). ' +
  "It runs the command unchanged and returns its exit code. While the user's Gaming Mode is on it first waits for its turn, up to an hour, so give it a long time limit and carry on with other work meanwhile; " +
  "exit code 75 means no turn came, so run it again. A build or test started without the wrapper, by a script for example, is paused at its start until its turn comes: " +
  "one that prints nothing yet is waiting, not stuck, so don't stop it, start it again or go around it; `chud-heavy status` shows what runs and what waits. " +
  "Typechecks, unit tests and ordinary commands don't need any of this.";

/** "Waiting to build" / "Waiting to test". */
export const waitingLabel = (kind: HeavyKind): string => (kind === 'test' ? 'Waiting to test' : 'Waiting to build');
