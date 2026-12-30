/**
 * Gaming Mode's queue for heavy jobs, in the main process (rules in shared/heavyJobs.ts).
 *
 * Every build or in-game test started through `chud-heavy` (electron/heavyCli.ts) opens one connection
 * to a loopback server here and keeps it open for as long as it waits or runs. The server only grants
 * turns, it never runs a command. A turn ends when that connection is closed and the command is gone:
 * the wrapper says so itself, or, when it was killed, the process list does. Nothing expires by time.
 *
 * Whatever a chat starts without the wrapper is stopped at its start by the gate (heavyGate.ts, Windows
 * only) and waits in the same queue.
 *
 * Next to the wrapper lie two files: endpoint.json (this start's address and pass, so a wrapper that
 * outlived the app finds the new one) and running.json (who holds a turn, so a restarted app doesn't
 * hand it out again).
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  HeavyQueue,
  findHeavyCommand,
  heavySurvivors,
  type HeavyAsk,
  type HeavyJobsStatus,
  type HeavyKind,
  type HeavyProcs,
  type ProcInfo,
} from '../shared/heavyJobs';
import { HeavyGate, type GateUnit, type GateWrapper } from './heavyGate';
import { lowerChildPriority } from './lowPriority';

const MAX_BODY = 64 * 1024;
const ID_RE = /^[0-9a-f]{32}$/;
const SESSION_RE = /^[A-Za-z0-9_-]{1,100}$/;
const PING_MS = 60_000;
/** After a start, jobs that outlived the last one report in before a new turn is given. */
const START_GRACE_MS = 5_000;
/** A regression gate whose turn came but that no scheduler pass picked up loses it (nothing runs yet). */
const GATE_CLAIM_MS = 2 * 60_000;
/** How often to look whether a build or test from before a restart is gone. */
const RECOVERED_CHECK_MS = 2_000;

export interface HeavyJobsDeps {
  /** Folder for the wrapper, its launchers and the two files. */
  dir: string;
  /** The bundled wrapper (dist-electron/heavyCli.cjs). */
  cliSource: string;
  /** Runs the wrapper: Chud Code's own exe, as Node. */
  nodeExe?: string;
  /** The gate's two bundled files (dist-electron/heavyGate.node and .cjs). Without them there is no gate. */
  gate?: { addon: string; helper: string };
  gamingMode: () => boolean;
  extraNames: () => readonly string[];
  onChange: (status: HeavyJobsStatus) => void;
  /** A gate's turn came: run a scheduler pass. */
  onGateTurn?: () => void;
  log?: (line: string) => void;
  /** Overrides for tests. */
  processes?: () => Promise<ProcInfo[]>;
  kill?: (pids: number[]) => Promise<void>;
  startGraceMs?: number;
  lostCheckMs?: number;
}

interface Member extends HeavyProcs {
  ask: HeavyAsk;
  startedAt?: number;
  res?: http.ServerResponse;
  /** The wrapper reported its command gone. */
  done?: boolean;
  /** Read from running.json: nothing of it is stopped, its turn only waits until all of it is gone. */
  recovered?: boolean;
  /** The chat process it was started from. */
  owner?: string;
  checking?: boolean;
}

/** A build or test that was started without `chud-heavy`. */
interface Unit {
  ask: HeavyAsk;
  startedAt?: number;
  /** Its process, for running.json. */
  procs: { pid: number; created: number }[];
}

/** One process the app started for a chat, with everything below it. */
interface Chat {
  sessionId: string;
  owner?: string;
  /** The turn all of it runs in (a regression gate's command). */
  lease?: string;
}

interface Gate {
  ask: HeavyAsk;
  state: 'waiting' | 'offered' | 'claimed';
  gaming: boolean;
  timer?: NodeJS.Timeout;
  startedAt?: number;
  /** The gate's command, once it runs. */
  wrapperPid?: number;
  wrapperStart?: number;
}

/** A regression gate's turn: the environment for its command, and `release` once it has ended. */
export interface GateTurn {
  env: NodeJS.ProcessEnv;
  /** Its command runs: noted, so that an app started again meanwhile waits for it. */
  started: (pid: number | undefined) => void;
  release: () => void;
}

const newId = () => crypto.randomBytes(16).toString('hex');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isPid = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 2 ** 32;

function pidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const runText = (cmd: string, args: string[]) =>
  new Promise<string>((resolve, reject) => {
    const child = execFile(cmd, args, { windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out)));
    lowerChildPriority(child);
  });

/** Every process with its parent and creation time. Only asked for when a wrapper vanished. */
export async function listProcesses(): Promise<ProcInfo[]> {
  const parse = (text: string, created: (s: string) => number) =>
    text.split(/\r?\n/).flatMap((line) => {
      const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      const at = m ? created(m[3]!) : NaN;
      return m && Number.isFinite(at) ? [{ pid: Number(m[1]), ppid: Number(m[2]), created: at }] : [];
    });
  if (process.platform !== 'win32') return parse(await runText('ps', ['-A', '-o', 'pid=,ppid=,lstart=']), Date.parse);
  const script =
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ? CreationDate | % { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";
  const list = parse(await runText('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]), Number);
  if (!list.length) throw new Error('empty process list');
  return list;
}

async function killPids(pids: number[]): Promise<void> {
  if (process.platform === 'win32') {
    await runText('taskkill', ['/F', '/T', ...pids.flatMap((p) => ['/PID', String(p)])]).catch(() => {});
    return;
  }
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
}

export class HeavyJobsService {
  private server: http.Server | null = null;
  private starting: Promise<void> | null = null;
  private port = 0;
  private stopped = false;
  private readonly pass = crypto.randomBytes(32).toString('hex');
  private readonly queue: HeavyQueue;
  private readonly members = new Map<string, Member>();
  private readonly gates = new Map<string, Gate>();
  private readonly gate: HeavyGate | null = null;
  private readonly units = new Map<string, Unit>();
  /** `chud-heavy` processes as the gate saw them start. */
  private readonly wrappers = new Map<string, GateWrapper>();
  private readonly chats = new Map<number, Chat>();
  private unenforced: string | undefined;
  /** Chat processes that ended, for a wrapper of theirs that only now gets through. */
  private readonly endedOwners = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private ready = false;
  private bashFunction = '';
  private lastStatus = '';

  constructor(private readonly deps: HeavyJobsDeps) {
    const grace = deps.startGraceMs ?? START_GRACE_MS;
    this.queue = new HeavyQueue(deps.gamingMode(), Date.now() + grace);
    this.after(grace + 50, () => this.advance());
    if (deps.gate && process.platform === 'win32') {
      this.gate = new HeavyGate({
        dir: deps.dir,
        addonSource: deps.gate.addon,
        helperSource: deps.gate.helper,
        nodeExe: deps.nodeExe ?? process.execPath,
        gaming: deps.gamingMode,
        names: deps.extraNames,
        onUnit: (u) => this.unitStarted(u),
        onWrapper: (w) => this.wrappers.set(w.id, w),
        onGone: (id) => this.unitGone(id),
        onEmpty: (key) => this.chats.delete(key),
        onState: (problem) => {
          this.unenforced = problem;
          this.advance();
        },
        log: (line) => this.log(line),
      });
    }
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  start(): Promise<void> {
    this.starting ??= this.listen().catch((err) => {
      this.starting = null;
      this.log(`not available: ${err instanceof Error ? err.message : String(err)}`);
    });
    return this.starting;
  }

  private async listen(): Promise<void> {
    fs.mkdirSync(this.deps.dir, { recursive: true });
    this.restore(); // before anything can write running.json
    await this.gate?.start();
    this.writeLaunchers();
    const srv = http.createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (!res.headersSent) this.send(res, 500, { error: 'internal error' });
        else res.destroy();
      });
    });
    // The connection is the turn: it stays open for as long as the job runs.
    srv.requestTimeout = 0;
    srv.timeout = 0;
    srv.headersTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => resolve());
    });
    srv.on('error', (err) => this.log(err.message));
    const addr = srv.address();
    this.port = addr && typeof addr === 'object' ? addr.port : 0;
    this.server = srv;
    this.writeFile('endpoint.json', JSON.stringify({ url: this.url, pass: this.pass }));
    this.ready = true;
    const ping = setInterval(() => this.tellWaiting(), PING_MS);
    ping.unref();
    this.timers.add(ping);
  }

  /** The app closes: jobs keep running, and their turns stay noted in running.json for the next start. */
  stop(): void {
    this.stopped = true;
    this.ready = false;
    this.gate?.stop();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    // Whoever waits leaves: its chat ends with the app, and a turn is only given by a running app.
    for (const id of this.queue.waitingMembers()) this.members.get(id)?.res?.end(JSON.stringify({ t: 'closing' }) + '\n');
    const srv = this.server;
    this.server = null;
    srv?.close();
    for (const m of this.members.values()) if (this.queue.stateOf(m.ask.member) === 'running') m.res?.destroy();
    srv?.closeIdleConnections();
    // A connection that doesn't go by itself must not keep the port.
    setTimeout(() => srv?.closeAllConnections(), 1_000).unref();
  }

  /** For a CLI process that is started again with the same environment. `entered`: it was just started. */
  newOwner(sessionId: string): { env: Record<string, string>; entered: (pid: number | undefined) => void; release: () => void } {
    const owner = newId();
    return { env: { CHUD_HEAVY_OWNER: owner }, entered: (pid) => this.enter(pid, sessionId, owner), release: () => this.chatEnded(owner) };
  }

  /**
   * A process that runs commands for a chat was just started: from here on, every build and in-game test
   * it or anything below it starts waits for its turn. Call it right after `spawn`.
   */
  enter(pid: number | undefined, sessionId: string, owner?: string, lease?: string): void {
    const key = this.gate?.enter(pid);
    if (key) this.chats.set(key, { sessionId, ...(owner ? { owner } : {}), ...(lease ? { lease } : {}) });
  }

  /** The same for one shell command; the returned function ends what it left of builds and tests. */
  enterShell(pid: number | undefined, sessionId: string): () => void {
    const owner = newId();
    this.enter(pid, sessionId, owner);
    return () => this.chatEnded(owner);
  }

  /** A chat's CLI process was stopped or crashed: what it started through `chud-heavy` ends with it. */
  chatEnded(owner: string | undefined): void {
    if (!owner || this.stopped) return;
    this.endedOwners.add(owner);
    if (this.endedOwners.size > 500) this.endedOwners.delete(this.endedOwners.values().next().value!);
    for (const m of this.members.values()) if (m.owner === owner) this.line(m, { t: 'stop' });
    for (const [key, chat] of this.chats) if (chat.owner === owner) this.gate?.end(key);
  }

  get url(): string {
    return this.port ? `http://127.0.0.1:${this.port}` : '';
  }

  private log(line: string): void {
    this.deps.log?.(line);
  }

  private after(ms: number, run: () => void): NodeJS.Timeout {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.stopped) run();
    }, ms);
    t.unref();
    this.timers.add(t);
    return t;
  }

  private writeFile(name: string, text: string | Buffer, mode = 0o600): void {
    const file = path.join(this.deps.dir, name);
    try {
      // Left alone when it is right already: a wrapper from before a restart may be using it.
      if (fs.readFileSync(file).equals(Buffer.from(text as string))) return;
    } catch {
      // not there yet
    }
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, text, { mode });
    fs.renameSync(temp, file);
  }

  /**
   * `chud-heavy` for each shell. Git Bash gets a sh script, cmd and PowerShell the .cmd (which also makes
   * PowerShell wait: the exe is not a console program). Where scripts are allowed, PowerShell finds the
   * .ps1 first: it hands the arguments over in a variable, because PowerShell and cmd would re-quote them.
   * It has its own folder: with Windows' default policy PowerShell would find it, refuse it and stop there.
   */
  private writeLaunchers(): void {
    const { dir } = this.deps;
    const exe = this.deps.nodeExe ?? process.execPath;
    const cli = path.join(dir, 'chud-heavy.cjs');
    this.writeFile('chud-heavy.cjs', fs.readFileSync(this.deps.cliSource));
    const sh = (p: string) => `'${p.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`;
    const call = `ELECTRON_RUN_AS_NODE=1 ${sh(exe)} ${sh(cli)} "$@"`;
    this.writeFile('chud-heavy', `#!/bin/sh\n${call.replace("'", "exec '")}\n`, 0o755);
    this.bashFunction = `() { ${call}\n}`;
    if (process.platform !== 'win32') return;
    // %% : a percent sign in the path is not a variable.
    const cmd = (args: string) =>
      `@echo off\r\nsetlocal\r\nset ELECTRON_RUN_AS_NODE=1\r\nif not defined CHUD_HEAVY_EXE set "CHUD_HEAVY_EXE=${exe.replace(/%/g, '%%')}"\r\n"%CHUD_HEAVY_EXE%" "%~dp0chud-heavy.cjs"${args}\r\nexit /b %errorlevel%\r\n`;
    this.writeFile('chud-heavy.cmd', cmd(' %*'));
    this.writeFile('chud-heavy-args.cmd', cmd(''));
    fs.mkdirSync(path.join(dir, 'ps'), { recursive: true });
    this.writeFile(
      path.join('ps', 'chud-heavy.ps1'),
      '﻿' +
        [
          '$ErrorActionPreference = "Continue"', // a line on stderr is no reason to stop
          // PowerShell takes an unquoted -name:value apart for a script; the command as typed tells.
          '$typed = [string](Get-PSCallStack)[1].Position.StartScriptPosition.GetFullScript(); $list = @(); $name = $null',
          'foreach ($a in $args) {',
          '  $text = if ($a -is [array]) { $a -join "," } else { [string]$a }',
          '  if ($null -ne $name) { $list += $name + $text; $name = $null }',
          '  elseif ($text -match "^-.+:$" -and $typed -cmatch ("\\s" + [regex]::Escape($text) + "\\S")) { $name = $text }',
          '  else { $list += $text }',
          '}',
          'if ($null -ne $name) { $list += $name }',
          '$json = ConvertTo-Json -InputObject $list -Compress',
          '$before = $env:CHUD_HEAVY_ARGS',
          '$env:CHUD_HEAVY_ARGS = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))',
          'try { & (Join-Path $PSScriptRoot "..\\chud-heavy-args.cmd") } finally { $env:CHUD_HEAVY_ARGS = $before }',
          'exit $LASTEXITCODE',
          '',
        ].join('\r\n')
    );
  }

  /**
   * What a chat's CLI needs to use `chud-heavy` from its shell commands. `scriptsAllowed`: its PowerShell
   * runs script files (Claude Code's does; Codex and Antigravity leave it to Windows, which refuses).
   */
  applyEnv(env: NodeJS.ProcessEnv, sessionId: string, scriptsAllowed = false): void {
    // Never inherited: Chud Code itself may have been started from inside a job.
    delete env.CHUD_HEAVY_LEASE;
    delete env.CHUD_GAMING_MODE;
    delete env.CHUD_HEAVY_OWNER;
    if (!this.ready) return;
    env.CHUD_HEAVY_URL = this.url;
    env.CHUD_HEAVY_PASS = this.pass;
    env.CHUD_HEAVY_CLI = path.join(this.deps.dir, 'chud-heavy.cjs');
    env.CHUD_HEAVY_EXE = this.deps.nodeExe ?? process.execPath;
    env.CHUD_HEAVY_SESSION = sessionId;
    env.CHUD_HEAVY_OWNER = newId();
    // Git Bash starts a script through a second process that Windows doesn't show as its parent, so a
    // stopped command would leave the wrapper behind. A function starts the exe directly.
    if (process.platform === 'win32') env['BASH_FUNC_chud-heavy%%'] = this.bashFunction;
    // A copy of process.env is a plain object: on Windows the key may be spelled "Path".
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    const ps = scriptsAllowed && process.platform === 'win32' ? path.join(this.deps.dir, 'ps') : '';
    env[key] = [ps, this.deps.dir, env[key]].filter(Boolean).join(path.delimiter);
  }

  // ── Mode and status ───────────────────────────────────────────────────────

  settingsChanged(): void {
    this.gate?.settingsChanged();
    if (this.queue.gamingMode === this.deps.gamingMode()) return;
    this.queue.setGaming(this.deps.gamingMode());
    this.log(`Gaming Mode ${this.queue.gamingMode ? 'on' : 'off'}`);
    this.advance();
  }

  status(): HeavyJobsStatus {
    return { ...this.queue.status(), ...(this.unenforced ? { unenforced: this.unenforced } : {}) };
  }

  /** Gives out the turns that are free, then tells everyone who follows the queue. */
  private advance(): void {
    if (this.stopped) return;
    for (const g of this.queue.grant(Date.now())) {
      const gate = this.gates.get(g.member);
      if (gate) {
        gate.state = 'offered';
        gate.gaming = g.gaming;
        gate.timer = this.after(GATE_CLAIM_MS, () => {
          if (gate.state === 'offered') this.dropGate(g.member);
        });
        if (this.askingGate !== g.member) this.deps.onGateTurn?.();
        continue;
      }
      const unit = this.units.get(g.member);
      if (unit) {
        unit.startedAt = Date.now();
        this.gate?.go(g.member);
        continue;
      }
      const m = this.members.get(g.member);
      if (!m) {
        this.queue.end(g.member);
        continue;
      }
      m.startedAt = Date.now();
      this.line(m, { t: 'go', gaming: g.gaming, nested: g.nested });
    }
    this.save();
    this.tellWaiting();
    const status = this.status();
    const text = JSON.stringify(status);
    if (text === this.lastStatus) return;
    this.lastStatus = text;
    this.deps.onChange(status);
  }

  private line(m: Member, msg: Record<string, unknown>): void {
    if (m.res && !m.res.destroyed) m.res.write(JSON.stringify(msg) + '\n');
  }

  private tellWaiting(): void {
    for (const id of this.queue.waitingMembers()) {
      const m = this.members.get(id);
      if (m) this.line(m, { t: 'wait', ahead: this.queue.ahead(id) });
    }
  }

  // ── running.json ──────────────────────────────────────────────────────────

  private saved = '';
  private save(): void {
    // A gate has no wrapper; its command stands in for it.
    const gates = [...this.gates.values()].filter((g) => g.wrapperPid !== undefined);
    const running: (Member | Gate)[] = [...[...this.members.values()].filter((m) => this.queue.stateOf(m.ask.member) === 'running'), ...gates];
    const list = running
      .map((r) => ({ childPid: undefined, childStart: undefined, ...r }))
      .map(({ ask, startedAt, wrapperPid, wrapperStart, childPid, childStart }) => ({
        ask: { ...ask, lease: this.queue.leaseIdOf(ask.member) ?? ask.lease },
        startedAt,
        wrapperPid,
        wrapperStart,
        childPid,
        childStart,
      }));
    const units = [...this.units.values()]
      .filter((u) => this.queue.stateOf(u.ask.member) === 'running')
      .map((u) => ({ ask: { ...u.ask, lease: this.queue.leaseIdOf(u.ask.member) ?? u.ask.lease }, startedAt: u.startedAt, procs: u.procs }));
    const text = JSON.stringify([...list, ...units]);
    if (text === this.saved) return;
    try {
      this.writeFile('running.json', text);
      this.saved = text;
    } catch (err) {
      this.log(`could not note the running jobs: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private restore(): void {
    let list: unknown;
    try {
      list = JSON.parse(fs.readFileSync(path.join(this.deps.dir, 'running.json'), 'utf8'));
    } catch {
      return;
    }
    for (const raw of Array.isArray(list) ? list.slice(0, 200) : []) {
      const r = (raw ?? {}) as Record<string, unknown>;
      const ask = readAsk(r.ask);
      if (ask && Array.isArray(r.procs)) {
        this.restoreUnit(ask, r.procs.slice(0, 50), r.startedAt);
        continue;
      }
      if (!ask || !isPid(r.wrapperPid) || !isTime(r.wrapperStart)) continue;
      if (r.wrapperStart < Date.now() - os.uptime() * 1000 - 60_000) continue; // from before Windows started
      const m: Member = {
        ask,
        wrapperPid: r.wrapperPid,
        wrapperStart: r.wrapperStart,
        ...(isPid(r.childPid) && isTime(r.childStart) ? { childPid: r.childPid, childStart: r.childStart } : {}),
        startedAt: isTime(r.startedAt) ? r.startedAt : Date.now(),
        recovered: true,
      };
      this.members.set(ask.member, m);
      this.queue.adopt(ask, m.startedAt!);
      void this.checkLost(m);
    }
  }

  private restoreUnit(ask: HeavyAsk, raw: unknown[], startedAt: unknown): void {
    const procs = raw.flatMap((p) => {
      const { pid, created } = (p ?? {}) as Record<string, unknown>;
      return isPid(pid) && isTime(created) ? [{ pid, created }] : [];
    });
    const unit: Unit = { ask, procs, startedAt: isTime(startedAt) ? startedAt : Date.now() };
    this.units.set(ask.member, unit);
    this.queue.adopt(ask, unit.startedAt!);
    const check = async () => {
      let list: ProcInfo[] | null = null;
      let runs = false;
      try {
        for (const p of procs) {
          const known = this.gate?.runs(p.pid, p.created) ?? null;
          if (known === null) list ??= await (this.deps.processes ?? listProcesses)();
          runs ||= known ?? list!.some((q) => q.pid === p.pid && Math.abs(q.created - p.created) < 2_000);
        }
      } catch {
        runs = true; // no telling: look again
      }
      if (this.stopped) return;
      if (runs) this.after(RECOVERED_CHECK_MS, () => void check());
      else this.unitGone(ask.member);
    };
    // The native part tells at once; without it the slow process list has to.
    void (this.gate?.start() ?? Promise.resolve()).then(check);
  }

  // ── Started without the wrapper ───────────────────────────────────────────

  /** The turns a process runs inside, outermost first. */
  private around(key: number, inside: readonly string[], leases: readonly string[] = []): string[] {
    const chat = this.chats.get(key)?.lease;
    const of = (id: string): string[] => {
      if (this.units.has(id)) return [id];
      const w = this.wrappers.get(id);
      const m = w && this.memberOf(w);
      return m ? [m.ask.lease] : [];
    };
    return [...(chat ? [chat] : []), ...leases, ...inside.flatMap(of)];
  }

  private memberOf(w: GateWrapper): Member | undefined {
    return [...this.members.values()].find((m) => isWrapper(w, m.wrapperPid, m.wrapperStart));
  }

  private unitStarted(u: GateUnit): void {
    const sessionId = this.chats.get(u.key)?.sessionId;
    // Its own id is its turn too: only the helper and this process ever see it.
    const ask: HeavyAsk = {
      member: u.id,
      lease: u.id,
      parents: this.around(u.key, u.inside, u.leases),
      kind: u.kind,
      label: u.label.slice(0, 80),
      ...(sessionId ? { sessionId } : {}),
    };
    this.units.set(u.id, { ask, procs: [{ pid: u.pid, created: u.created }], ...(u.held ? {} : { startedAt: Date.now() }) });
    if (u.held) this.queue.ask(ask, Date.now());
    else this.queue.adopt(ask, Date.now());
    this.advance();
  }

  private unitGone(id: string): void {
    const w = this.wrappers.get(id);
    if (w) {
      const m = this.memberOf(w);
      this.wrappers.delete(id);
      if (m?.done && !m.res) this.gone(m);
      return;
    }
    if (!this.units.delete(id)) return;
    this.queue.leave(id, Date.now());
    this.queue.end(id);
    this.advance();
  }

  // ── Requests ──────────────────────────────────────────────────────────────

  private send(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private authorized(req: http.IncomingMessage): boolean {
    const auth = String(req.headers.authorization || '');
    const given = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    const hash = (s: string) => crypto.createHash('sha256').update(s).digest();
    return crypto.timingSafeEqual(hash(given), hash(this.pass));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return this.send(res, 403, { error: 'Forbidden Host header' });
    if (req.headers.origin) return this.send(res, 403, { error: 'Forbidden' });
    const route = req.url || '';
    if (req.method !== 'POST' || !['/turn', '/child', '/done', '/status'].includes(route)) return this.send(res, 404, { error: 'Not found' });
    if (!this.authorized(req)) return this.send(res, 401, { error: 'Unauthorized' });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) return this.send(res, 413, { error: 'Too large' });
      chunks.push(chunk as Buffer);
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    } catch {
      return this.send(res, 400, { error: 'Bad JSON' });
    }
    if (!body || typeof body !== 'object') return this.send(res, 400, { error: 'Bad request' });
    if (route === '/turn') return this.turn(res, body);
    if (route === '/status') return this.send(res, 200, this.status());

    const m = typeof body.member === 'string' ? this.members.get(body.member) : undefined;
    if (!m || this.queue.stateOf(m.ask.member) !== 'running') return this.send(res, 404, { error: 'No such job' });
    if (route === '/child') {
      if (!isPid(body.childPid) || !isTime(body.childStart)) return this.send(res, 400, { error: 'Bad request' });
      // A dead one can't be told from a stranger's, whose orphans would then pass for this job's.
      if (pidAlive(body.childPid)) {
        m.childPid = body.childPid;
        m.childStart = body.childStart;
        this.save();
      }
    } else m.done = true;
    this.send(res, 200, { ok: true });
  }

  /** Joins the queue, or takes an old place or turn back after a lost connection. Answers line by line. */
  private turn(res: http.ServerResponse, body: Record<string, unknown>): void {
    const ask = readAsk({ ...body, sessionId: body.session });
    if (this.stopped || !ask || !isPid(body.pid) || !isTime(body.startedAt) || !pidAlive(body.pid)) return this.send(res, 400, { error: 'Bad request' });
    const running = body.running && typeof body.running === 'object' ? (body.running as Record<string, unknown>) : null;
    // Started inside a build or test that has its turn, or in a regression gate: it belongs to that one.
    const pid = body.pid;
    const start = body.startedAt;
    const seen = [...this.wrappers.values()].find((w) => isWrapper(w, pid, start));
    if (seen) ask.parents = this.around(seen.key, seen.inside, ask.parents);
    let m = this.members.get(ask.member);
    if (!m) this.members.set(ask.member, (m = { ask, wrapperPid: body.pid, wrapperStart: body.startedAt }));
    const old = m.res;
    m.res = res;
    m.recovered = false;
    old?.destroy();
    if (typeof body.owner === 'string' && ID_RE.test(body.owner)) m.owner = body.owner;
    if (running && isPid(running.childPid) && isTime(running.childStart) && pidAlive(running.childPid)) {
      m.childPid = running.childPid;
      m.childStart = running.childStart;
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
    res.on('error', () => {});
    res.on('close', () => this.closed(m, res));
    res.flushHeaders();

    const state = this.queue.stateOf(ask.member);
    const ended = m.owner !== undefined && this.endedOwners.has(m.owner);
    if (ended && (running || state === 'running')) this.line(m, { t: 'stop' });
    if (running) {
      if (state !== 'running') {
        m.startedAt = isTime(running.since) ? Math.min(running.since, Date.now()) : Date.now();
        this.queue.adopt(ask, m.startedAt);
      }
      this.line(m, { t: 'ok' });
    } else if (state === 'running') {
      // Its turn came just as the connection broke.
      if (!ended) this.line(m, { t: 'go', gaming: this.queue.gamingMode, nested: false });
    } else if (ended) {
      this.members.delete(ask.member);
      res.end(JSON.stringify({ t: 'stop' }) + '\n');
      return;
    } else if (!state) this.queue.ask(ask, Date.now(), typeof body.waitedMs === 'number' && body.waitedMs > 0 ? body.waitedMs : 0);
    this.advance();
  }

  private closed(m: Member, res: http.ServerResponse): void {
    if (m.res !== res) return; // a newer connection took over
    m.res = undefined;
    if (this.stopped) return;
    const id = m.ask.member;
    if (this.queue.stateOf(id) === 'waiting') {
      this.queue.leave(id, Date.now());
      this.members.delete(id);
      return this.advance();
    }
    // With the gate, its turn lasts until what it left running is gone too: unitGone.
    if (m.done && ![...this.wrappers.values()].some((w) => isWrapper(w, m.wrapperPid, m.wrapperStart))) return this.gone(m);
    if (m.done) return;
    void this.checkLost(m);
  }

  private gone(m: Member): void {
    this.queue.end(m.ask.member);
    this.members.delete(m.ask.member);
    this.advance();
  }

  // ── A wrapper that vanished ───────────────────────────────────────────────

  /**
   * The connection broke without a word. Either the wrapper is alive and will reconnect, or it was
   * killed: then what it started is stopped too, and only when all of it is gone does the turn end.
   */
  private async checkLost(m: Member): Promise<void> {
    if (m.checking) return;
    m.checking = true;
    const step = this.deps.lostCheckMs ?? 1_000;
    let known: ProcInfo[] = [];
    try {
      for (let n = 0; ; n++) {
        await sleep(n ? Math.min(step * 1.5 ** n, step * 15) : step / 4);
        if (this.stopped || m.res || this.members.get(m.ask.member) !== m) return;
        let list: ProcInfo[];
        try {
          list = await (this.deps.processes ?? listProcesses)();
        } catch (err) {
          this.log(`could not list processes: ${err instanceof Error ? err.message : String(err)}`);
          // Without start times a reused pid looks alive: that only makes the others wait longer.
          if (n >= 3 && !pidAlive(m.wrapperPid) && !pidAlive(m.childPid)) return this.gone(m);
          continue;
        }
        if (this.stopped || m.res || this.members.get(m.ask.member) !== m) return;
        // From before a restart: later on, another process may take over the ids it started from.
        const left = heavySurvivors(list, m, known, m.recovered === true && known.length > 0);
        if (left.wrapper) continue;
        const { below } = left;
        if (!below.length) return this.gone(m);
        known = below;
        if (m.recovered) continue;
        this.log(`${m.ask.label}: chud-heavy was stopped; stopping the ${below.length} processes it left`);
        await (this.deps.kill ?? killPids)(below.map((p) => p.pid));
        n = 0;
      }
    } finally {
      m.checking = false;
    }
  }

  // ── Regression gate (roadmap scheduler) ───────────────────────────────────

  /**
   * A turn for a command the app runs itself. Null while it waits: ask again in a later pass, the place
   * is kept. The scheduler must not wait inside a pass, that would hold back the coding tasks.
   */
  private askingGate = '';
  gateTurn(key: string, label: string): GateTurn | null {
    const id = crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
    let gate = this.gates.get(id);
    if (!gate) {
      gate = { ask: { member: id, lease: newId(), parents: [], kind: 'build', label: label.slice(0, 80) }, state: 'waiting', gaming: false };
      this.gates.set(id, gate);
      this.queue.ask(gate.ask, Date.now());
      this.askingGate = id;
      this.advance();
      this.askingGate = '';
    }
    if (gate.state !== 'offered') return null;
    gate.state = 'claimed';
    if (gate.timer) clearTimeout(gate.timer);
    const env: NodeJS.ProcessEnv = { ...process.env };
    this.applyEnv(env, '');
    env.CHUD_HEAVY_LEASE = gate.ask.lease;
    if (gate.gaming) env.CHUD_GAMING_MODE = '1';
    return {
      env,
      started: (pid) => {
        if (!pid || this.gates.get(id) !== gate) return;
        gate.startedAt = gate.wrapperStart = Date.now();
        gate.wrapperPid = pid;
        this.enter(pid, '', undefined, gate.ask.lease);
        this.save();
      },
      release: () => this.dropGate(id),
    };
  }

  private dropGate(id: string): void {
    if (!this.gates.delete(id)) return;
    this.queue.leave(id, Date.now());
    this.queue.end(id);
    this.advance();
  }

  // ── Claude guard ──────────────────────────────────────────────────────────

  /**
   * PreToolUse answer for a Bash or PowerShell call: while Gaming Mode is on, a heavy command that
   * doesn't take a turn is refused with the command that does. `{}` lets the call run as usual.
   */
  guard(input: Record<string, unknown>): Record<string, unknown> {
    try {
      if (!this.ready || !this.queue.gamingMode) return {};
      const shell = input.tool_name === 'Bash' ? 'bash' : input.tool_name === 'PowerShell' ? 'powershell' : null;
      const command = (input.tool_input as { command?: unknown } | undefined)?.command;
      if (!shell || typeof command !== 'string') return {};
      const heavy = findHeavyCommand(command, shell, this.deps.extraNames());
      if (!heavy) return {};
      return {
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: guardText(heavy.kind, heavy.wrapped, String(input.tool_name)) },
      };
    } catch (err) {
      this.log(`guard: ${err instanceof Error ? err.message : String(err)}`);
      return {};
    }
  }
}

/** The process the gate saw start is this wrapper (whose own idea of its start is a little late). */
const isWrapper = (w: GateWrapper, pid: number, start: number) => w.pid === pid && Math.abs(w.created - start) < 20_000;

function guardText(kind: HeavyKind, wrapped: string, tool: string): string {
  return (
    `Not run: Gaming Mode is on in Chud Code, so builds and automated in-game tests take turns, one at a time on this PC. ` +
    `Run exactly this command instead, with the ${tool} tool again, run_in_background: true and timeout: 7200000 (in the foreground it would be cut off after 10 minutes):\n\n${wrapped}\n\n` +
    `It waits for its turn, then runs the ${kind} and returns its exit code; exit code 75 means no turn came within an hour, so run it again. ` +
    `The turn lasts until everything it started is done. Carry on with other work until it finishes. ` +
    `A build or test started some other way, from a script for example, is paused at its start until its turn comes: it is waiting, not stuck, so don't stop it, start it again or go around it. \`chud-heavy status\` shows what runs and what waits.`
  );
}

function readAsk(raw: unknown): HeavyAsk | null {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const id = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v);
  if (!id(r.member) || !id(r.lease) || (r.kind !== 'build' && r.kind !== 'test')) return null;
  const label = typeof r.label === 'string' ? r.label.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) : '';
  return {
    member: r.member,
    lease: r.lease,
    parents: Array.isArray(r.parents) ? r.parents.filter(id).slice(-16) : [],
    kind: r.kind,
    label: label || (r.kind === 'test' ? 'test' : 'build'),
    ...(typeof r.sessionId === 'string' && SESSION_RE.test(r.sessionId) ? { sessionId: r.sessionId } : {}),
  };
}
