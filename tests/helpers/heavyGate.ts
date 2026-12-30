// The real gate (native addon and helper process) with mock heavy programs, for the live tests: tiny
// exes that only sleep, named and laid out like a game and an engine, that note when they ran.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HeavyJobsService } from '../../electron/heavyJobs';
import type { HeavyJobsStatus } from '../../shared/heavyJobs';
import { tempDir } from './tmp';

export const repo = process.env.GATE_REPO ?? path.resolve(__dirname, '..', '..');
export const electron = path.join(repo, 'node_modules', 'electron', 'dist', 'electron.exe');
export const GIT_BASH = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find((p) => fs.existsSync(p))!;

export interface GateFiles {
  cli: string;
  addon: string;
  helper: string;
  /** tests/helpers/gateApp.ts: an app that can be closed or killed. */
  app: string;
}

/** Bundles chud-heavy and the gate's helper, as `npm run build:electron` does. */
export function buildGate(): GateFiles {
  const out = tempDir('gate-build');
  const build =
    "require('esbuild').buildSync({ entryPoints: [process.argv[1]], bundle: true, platform: 'node', format: 'cjs', outfile: process.argv[2], logLevel: 'silent' })";
  const files = { cli: path.join(out, 'heavyCli.cjs'), addon: path.join(out, 'heavyGate.node'), helper: path.join(out, 'heavyGate.cjs'), app: path.join(out, 'app.cjs') };
  for (const [source, file] of [['electron/heavyCli.ts', files.cli], ['electron/heavyGateHelper.ts', files.helper], ['tests/helpers/gateApp.ts', files.app]] as const) {
    execFileSync(process.execPath, ['-e', build, path.join(repo, source), file], { cwd: repo });
  }
  fs.copyFileSync(path.join(repo, 'electron', 'native', 'heavyGate.node'), files.addon);
  return files;
}

/**
 * Writes the time into <folder of MOCK_LOG>/<name>-<pid>.run for as long as it lives, so that a killed one's end is
 * known too. `-ms <n>`: how long; `-code <n>`: its exit code; `-start <exe> <args>`: starts that and doesn't wait;
 * `-with <n>`: starts n copies of itself as import workers and waits for them; `-unseen <exe>`: starts that with no
 * switch that gives it away, on a desktop nobody sees, and waits for it.
 */
const MOCK = `
using System; using System.Diagnostics; using System.IO; using System.Linq; using System.Runtime.InteropServices; using System.Threading;
static class Mock {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI { public int cb; public string r, desktop, title; public int x, y, w, h, cx, cy, fill, flags; public short show, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr p, t; public int pid, tid; }
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateDesktop(string n, IntPtr d, IntPtr m, int f, uint a, IntPtr s);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool CreateProcess(string app, string cmd, IntPtr a, IntPtr b, bool inherit, uint flags, IntPtr env, string dir, ref SI si, out PI pi);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  static void Unseen(string exe) {
    var si = new SI(); si.cb = Marshal.SizeOf(si); si.desktop = @"WinSta0\\mock-hidden"; PI pi;
    CreateDesktop("mock-hidden", IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    if (CreateProcess(exe, "\\"" + exe + "\\" -name unseen -ms 900", IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref si, out pi)) WaitForSingleObject(pi.p, 60000);
  }
  static int Main(string[] a) {
    Func<string, string> of = n => { int i = Array.IndexOf(a, n); return i < 0 ? null : a[i + 1]; };
    if (a.Length == 2 && a[0] == "-unseen") { Unseen(a[1]); return 0; }
    var me = Process.GetCurrentProcess();
    string file = Path.Combine(Environment.GetEnvironmentVariable("MOCK_LOG"), (of("-name") ?? me.ProcessName) + "-" + me.Id + ".run");
    Func<long> now = () => (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
    long from = now(), end = from + long.Parse(of("-ms") ?? "700");
    if (of("-start") != null) { int i = Array.IndexOf(a, "-start"); Process.Start(new ProcessStartInfo(a[i + 1], string.Join(" ", a.Skip(i + 2))) { UseShellExecute = false, CreateNoWindow = true }); }
    var kids = Enumerable.Range(0, int.Parse(of("-with") ?? "0")).Select(i => Process.Start(new ProcessStartInfo(me.MainModule.FileName, "-batchmode -name AssetImportWorker" + i + " -ms 300") { UseShellExecute = false, CreateNoWindow = true })).ToList();
    foreach (var k in kids) k.WaitForExit();
    do { File.WriteAllText(file, from + " " + now()); Thread.Sleep(20); } while (now() < end);
    File.WriteAllText(file, from + " " + now());
    return int.Parse(of("-code") ?? "0");
  }
}`;

/** As the real one: starts the game, waits, hands on its exit code; -TimeoutSec counts from the script's own start of it. */
const RUN_HIDDEN = `[CmdletBinding(PositionalBinding = $false)]
param([string]$Exe, [int]$TimeoutSec = 60, [Parameter(ValueFromRemainingArguments)][string[]]$GameArgs)
$from = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$p = Start-Process -FilePath (Resolve-Path $Exe).Path -ArgumentList ($GameArgs -join ' ') -PassThru -WindowStyle Hidden
[void]$p.Handle
$code = if ($p.WaitForExit($TimeoutSec * 1000)) { $p.ExitCode } else { $p.Kill(); 124 }
[IO.File]::WriteAllText("$env:MOCK_LOG\\script-$PID.unit", "$from $([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) $code")
exit $code
`;
const BUILD = `param([string]$Out = 'x', [string]$Extra = '')
$p = Start-Process -FilePath "$env:MOCK_BIN\\Editor\\Unity.exe" -ArgumentList "-batchmode -quit -projectPath . $Extra" -PassThru -WindowStyle Hidden
[void]$p.Handle; $p.WaitForExit()
exit $p.ExitCode
`;
/** Starts four at once and only waits for them. */
const RUN_LANES = `param([string]$Exe)
$runs = foreach ($n in 1..4) { $p = Start-Process powershell -PassThru -WindowStyle Hidden -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File \`"$PSScriptRoot\\RunHidden.ps1\`" -Exe \`"$Exe\`" -chtest lane$n -ms 500"; [void]$p.Handle; $p }
$runs | ForEach-Object { $_.WaitForExit() }
exit (@($runs | Where-Object { $_.ExitCode }).Count)
`;
/** A script nobody knows: several checks in a loop, up to three in the background. */
const CHECKS = `n=0
for t in "$@"; do
  powershell -NoProfile -ExecutionPolicy Bypass -File Tools/RunHidden.ps1 -Exe "$MOCK_BIN/Game/Game.exe" -chtest "$t" -ms 700 &
  n=$((n+1)); [ $((n % 3)) = 0 ] && wait
done
wait
echo checks done
`;

let bin = process.env.MOCK_BIN ?? '';
/** Folder with Game/Game.exe (a built Unity game by its files) and Editor/Unity.exe. */
export function mockPrograms(): string {
  if (bin) return bin;
  const dir = tempDir('mock bin');
  fs.writeFileSync(path.join(dir, 'mock.cs'), MOCK);
  for (const p of ['Game', 'Editor']) fs.mkdirSync(path.join(dir, p));
  const csc = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(csc, ['/nologo', '/target:winexe', `/out:${path.join(dir, 'Game', 'Game.exe')}`, path.join(dir, 'mock.cs')], { windowsHide: true });
  fs.copyFileSync(path.join(dir, 'Game', 'Game.exe'), path.join(dir, 'Editor', 'Unity.exe'));
  fs.copyFileSync(path.join(dir, 'Game', 'Game.exe'), path.join(dir, 'launcher.exe'));
  fs.writeFileSync(path.join(dir, 'Game', 'UnityPlayer.dll'), '');
  return (bin = dir);
}

export function mockProject(name: string): string {
  const cwd = tempDir(name);
  fs.mkdirSync(path.join(cwd, 'Tools'));
  for (const [file, text] of Object.entries({ 'RunHidden.ps1': RUN_HIDDEN, 'Build.ps1': BUILD, 'RunLanes.ps1': RUN_LANES })) fs.writeFileSync(path.join(cwd, 'Tools', file), text);
  fs.writeFileSync(path.join(cwd, 'checks.sh'), CHECKS);
  return cwd;
}

export interface Run {
  name: string;
  from: number;
  to: number;
}
export const readRuns = (dir: string, ext = '.run'): Run[] =>
  fs.readdirSync(dir).filter((f) => f.endsWith(ext)).flatMap((f) => {
    const [from, to] = fs.readFileSync(path.join(dir, f), 'utf8').split(' ').map(Number);
    return from && to ? [{ name: f.replace(/-\d+\.\w+$/, ''), from, to }] : [];
  }).sort((a, b) => a.from - b.from);

/** The most that ran at one moment. */
export function overlap(runs: readonly Run[]): number {
  return Math.max(0, ...runs.map((r) => runs.filter((o) => o.from <= r.from && r.from < o.to).length));
}

export class GateRig {
  readonly state: { gaming: boolean; names: string[] };
  readonly service: HeavyJobsService;
  readonly log: string[] = [];
  readonly seen: HeavyJobsStatus[] = [];
  readonly runDir: string;
  readonly children: ChildProcess[] = [];
  readonly dir: string;

  constructor(files: GateFiles, gaming: boolean, o: { names?: string[]; dir?: string; runDir?: string } = {}) {
    this.state = { gaming, names: o.names ?? [] };
    this.runDir = o.runDir ?? tempDir('runs');
    this.dir = o.dir ?? path.join(tempDir('gate data'), 'heavy');
    this.service = new HeavyJobsService({
      dir: this.dir,
      cliSource: files.cli,
      gate: { addon: files.addon, helper: files.helper },
      nodeExe: electron,
      gamingMode: () => this.state.gaming,
      extraNames: () => this.state.names,
      onChange: (s) => this.seen.push(s),
      log: (l) => this.log.push(l),
      startGraceMs: 0,
    });
  }

  env(sessionId: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, MOCK_LOG: this.runDir, MOCK_BIN: mockPrograms() };
    this.service.applyEnv(env, sessionId, true);
    return env;
  }

  /** A chat's CLI, as cliRunner starts one: here a shell that runs one command. */
  chat(sessionId: string, cwd: string, file: string, args: string[]): { child: ChildProcess; env: NodeJS.ProcessEnv; done: Promise<number | null>; out: () => string } {
    const env = this.env(sessionId);
    const child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.service.enter(child.pid, sessionId, env.CHUD_HEAVY_OWNER);
    this.children.push(child);
    let text = '';
    for (const s of [child.stdout!, child.stderr!]) s.setEncoding('utf8').on('data', (d: string) => (text += d));
    return { child, env, out: () => text, done: new Promise((r) => child.on('exit', (code) => r(code))) };
  }
  bash = (sessionId: string, cwd: string, command: string) => this.chat(sessionId, cwd, GIT_BASH, ['-c', command]);

  set(gaming: boolean): void {
    this.state.gaming = gaming;
    this.service.settingsChanged();
  }

  /** What the mock programs noted; `units`: the RunHidden.ps1 scripts. */
  runs = (): Run[] => readRuns(this.runDir);
  units = (): Run[] => readRuns(this.runDir, '.unit');
}
