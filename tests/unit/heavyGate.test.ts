// Gaming Mode's gate without Windows: which started processes are a build or an in-game test, and what
// the keeper does with them, against a made-up process table. The real thing: tests/live/heavyGate.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { HeavyKeeper, NO_TURN_EXIT, type FromKeeper, type GateNative, type SeenProcess } from '../../electron/heavyKeeper';
import { classifyLaunch, gateLists, splitArgs, type Launch } from '../../shared/heavyLaunch';

const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const CMD = 'C:\\Windows\\System32\\cmd.exe';
const BASH = 'C:\\Program Files\\Git\\usr\\bin\\bash.exe';
const NODE = 'C:\\node\\node.exe';
const UNITY = 'C:\\Unity\\Editor\\Unity.exe';
const UE = 'C:\\UE\\Engine\\Binaries\\Win64\\UnrealEditor';
const GAME = 'D:\\My Game\\Builds\\Game.exe';
const APP = 'C:\\Apps\\Chud Code.exe';

const launch = (image: string, args: string, o: Partial<Launch> = {}): Launch => ({ image, parentImage: BASH, command: `"${image}" ${args}`, desktop: 'WinSta0\\Default', game: image === GAME, ...o });
const encoded = (s: string) => Buffer.from(s, 'utf16le').toString('base64');

describe('what counts', () => {
  const says = (image: string, args: string, o: Partial<Launch> = {}, extra: string[] = []) => {
    const v = classifyLaunch(launch(image, args, o), extra, APP);
    return v ? `${v.what} ${v.kind} ${v.label}` : null;
  };
  const table = (rows: [string, string, string | null, Partial<Launch>?, string[]?][]) => {
    for (const [image, args, expected, o, extra] of rows) assert.equal(says(image, args, o, extra), expected, `${image} ${args} ${JSON.stringify(o ?? {})}`);
  };

  it('scripts, at the shell that runs them', () => {
    table([
      [PS, '-NoProfile -ExecutionPolicy Bypass -File Tools\\RunHidden.ps1 -Exe Builds\\Game.exe', 'script test RunHidden.ps1'],
      [PS, '-NoProfile -File "D:\\My Game\\Tools\\Build.ps1" -Fast', 'script build Build.ps1'],
      [PS, '-NoProfile -Command "& ./Tools/Build.ps1 -Fast"', 'script build Build.ps1'],
      [PS, `-NoProfile -EncodedCommand ${encoded('./Tools/RunHidden.ps1 -TimeoutSec 5')}`, 'script test RunHidden.ps1'],
      ['C:\\pwsh\\pwsh.exe', 'Tools/Build.ps1', 'script build Build.ps1'],
      [CMD, '/d /s /c "Tools\\RunUAT.bat BuildCookRun -project=x"', 'script build RunUAT.bat'],
      [CMD, '/c ""C:\\U E\\Build.bat" Game Win64 Development"', 'script build Build.bat'],
      [BASH, './RunUAT.sh BuildCookRun', 'script build RunUAT.sh'],
      // The user's own names, whatever runs them.
      [NODE, 'tools/soak.js 5', 'script test soak.js', {}, ['soak.js']],
      [BASH, 'nightly.sh', 'script build nightly.sh', {}, ['nightly.sh']],
      ['D:\\t\\Packer.exe', 'all', 'program build Packer.exe', {}, ['Packer']],
    ]);
  });

  it('not: scripts that only start others, that only mention one, and everyday commands', () => {
    table([
      // Its four lanes take turns, not the script that waits for them.
      [PS, '-File Tools\\RunLanes.ps1', null],
      [BASH, 'TestOut/checks.sh', null],
      // What it runs are processes of their own.
      [BASH, '-c "powershell -File Tools/Build.ps1"', null],
      [PS, '-Command "Get-Content Tools/Build.ps1"', null],
      [PS, `-EncodedCommand ${encoded('Get-Date')}`, null],
      [CMD, '/c Build.bat -projectfiles -project=x', null],
      [CMD, '/c npm run build', null],
      [NODE, 'node_modules/typescript/bin/tsc --noEmit', null],
      [NODE, 'tests/run.mjs -batchmode', null],
      ['C:\\Program Files\\dotnet\\dotnet.exe', 'build Game.sln', null],
    ]);
  });

  it('engines without a window', () => {
    table([
      [UNITY, '-batchmode -quit -projectPath .', 'program build Unity.exe'],
      [UNITY, '-projectPath . -runTests -testPlatform PlayMode', 'program test Unity.exe'],
      [UNITY, '-projectPath . -executeMethod Builder.Go', 'program build Unity.exe'],
      [UNITY, '-projectPath .', 'program build Unity.exe', { desktop: 'WinSta0\\hidden' }],
      [UE + '-Cmd.exe', 'Game.uproject -run=cook', 'program build UnrealEditor-Cmd.exe'],
      [UE + '.exe', 'Game.uproject -ExecCmds="Automation RunTests Game" -unattended', 'program test UnrealEditor.exe'],
      ['C:\\UE\\UnrealBuildTool.exe', 'Game Win64 Development', 'program build UnrealBuildTool.exe'],
      ['C:\\Program Files\\dotnet\\dotnet.exe', '"C:\\UE\\UnrealBuildTool.dll" Game Win64 Development', 'program build UnrealBuildTool.dll'],
    ]);
  });

  it('not: an editor the user works in, its own helpers, and questions to the build tool', () => {
    table([
      [UNITY, '-projectPath "D:\\My Game" -logFile editor.log', null],
      [UNITY, '-batchMode -name AssetImportWorker0 -projectPath .', null],
      [UNITY, '-batchmode -quit', null, { parentImage: UNITY }],
      [UE + '.exe', 'Game.uproject', null],
      [UE + '-Cmd.exe', '-run=DerivedDataCache', null, { parentImage: UE + '.exe' }],
      ['C:\\UE\\UnrealBuildTool.exe', '-Mode=QueryTargets', null],
      ['C:\\UE\\UnrealBuildTool.exe', '-projectfiles -game', null],
    ]);
  });

  it('a built game only when nobody plays it', () => {
    const TEST = 'program test Game.exe';
    table([
      [GAME, '', null],
      // Opened to look at something: visible, however much it logs.
      [GAME, '-logFile run.log -screen-width 1280 -screen-fullscreen 0', null],
      [GAME, '-chtest out -logFile run.log', TEST],
      [GAME, '-batchmode -nographics', TEST],
      [GAME, '--smoke-test', TEST],
      [GAME, '-ExecCmds="Automation RunTests All"', TEST],
      [GAME, '', TEST, { desktop: 'WinSta0\\chtest-1' }],
      // Any other program with such a switch is not a game.
      ['C:\\t\\tool.exe', '-batchmode', null],
      [GAME, '-latest -contest', null],
    ]);
  });

  it('knows its own wrapper', () => {
    table([
      [APP, 'C:\\x\\chud-heavy.cjs run --kind build -- powershell -File Build.ps1', 'wrapper build chud-heavy'],
      [APP, 'C:\\x\\chud-heavy.cjs status', null],
      [APP, 'C:\\x\\other.cjs', null],
    ]);
  });

  it('splits a command line as Windows does', () => {
    assert.deepEqual(splitArgs('"C:\\a b\\x.exe" -p "D:\\c d\\\\" e\\f "say \\"hi\\"" ""'), ['C:\\a b\\x.exe', '-p', 'D:\\c d\\', 'e\\f', 'say "hi"', '']);
  });

  it('stops ordinary shells only for a word that could matter', () => {
    const plain = gateLists([], APP);
    assert.ok(plain.hosts.includes('powershell') && plain.hosts.includes('chud code') && !plain.hosts.includes('node'));
    const own = gateLists(['soak.js', 'Packer'], APP);
    assert.ok(own.hosts.includes('node') && own.words.includes('soak.js') && own.always.includes('packer') && !own.always.includes('soak.js'));
  });
});

// ── The keeper ──────────────────────────────────────────────────────────────

interface Proc {
  pid: number;
  image: string;
  jobs: Set<number>;
  code: number | null;
  cpu: number;
  frozen: boolean;
  suspended: boolean;
}

/** Just enough of Windows: processes, jobs that children inherit, handles that must be closed. */
class World {
  readonly procs = new Map<number, Proc>();
  readonly sent: FromKeeper[] = [];
  readonly open = new Set<number>();
  quit = false;
  time = 1_000_000;
  private readonly byHandle = new Map<number, Proc | 'job' | 'freeze'>();
  private seq = 1000;
  readonly keeper: HeavyKeeper;
  readonly chatJob = this.handle('job');

  constructor(gaming = true) {
    const proc = (h: number) => this.byHandle.get(h) as Proc;
    const members = (job: number) => [...this.procs.values()].filter((p) => p.jobs.has(job) && p.code === null);
    const native: GateNative = {
      version: 1,
      createPort: () => 1,
      createJob: () => this.handle('job'),
      assign: () => 1,
      share: () => 77,
      close: (h) => {
        const what = this.byHandle.get(h);
        assert.ok(this.open.delete(h), `handle ${h} closed twice, or never opened`);
        if (what === 'freeze') for (const p of this.procs.values()) if (this.freezes.get(p.pid) === h) p.frozen = false;
        return 1;
      },
      configure: () => 1,
      watch: () => 1,
      look: () => null,
      pids: (job) => members(job).map((p) => p.pid),
      enclose: (h) => {
        const p = proc(h);
        if (p.code !== null) return 0;
        const job = this.handle('job');
        p.jobs.add(job);
        return job;
      },
      endWithUs: () => 1,
      suspend: (h) => ((proc(h).suspended = true), 1),
      resume: (h) => ((proc(h).suspended = false), 1),
      terminate: (h, code) => ((proc(h).code = code), 1),
      terminateJob: (job, code) => (members(job).forEach((p) => (p.code = code)), 1),
      exited: (h) => (proc(h).code === null ? 0 : 1),
      inJob: (h, job) => (proc(h).jobs.has(job) ? 1 : 0),
      times: (pid) => {
        const p = this.procs.get(pid);
        return p && p.code === null ? { created: pid, cpu: p.cpu, image: p.image } : null;
      },
      nodeJob: () => 0,
    };
    this.keeper = new HeavyKeeper(native, (m) => this.sent.push(m), () => (this.quit = true), () => this.time);
    this.setGaming(gaming);
    this.keeper.handle({ t: 'chat', key: 1, job: this.chatJob, pid: 1, created: 1 });
  }

  private readonly freezes = new Map<number, number>();
  private handle(what: Proc | 'job' | 'freeze'): number {
    const h = ++this.seq;
    this.byHandle.set(h, what);
    this.open.add(h);
    return h;
  }

  setGaming(gaming: boolean): void {
    this.keeper.handle({ t: 'setup', gaming, names: [], wrapperExe: APP, appPid: 9 });
  }

  /** Starts a process from `parent` (it is in all the parent's jobs) and shows it to the keeper. */
  start(image: string, args: string, parent?: Proc, o: { key?: number; quiet?: boolean } = {}): Proc {
    const p: Proc = { pid: ++this.seq, image, jobs: new Set(parent ? parent.jobs : [this.chatJob]), code: null, cpu: 0, frozen: !o.quiet, suspended: false };
    this.procs.set(p.pid, p);
    if (o.quiet) return p;
    const freeze = this.handle('freeze');
    this.freezes.set(p.pid, freeze);
    const seen: SeenProcess = { ...launch(image, args, { parentImage: parent?.image ?? BASH }), key: o.key ?? 1, pid: p.pid, ppid: 0, created: p.pid, leases: '', game: image === GAME ? 1 : 0, proc: this.handle(p), freeze };
    this.keeper.seen(seen);
    return p;
  }

  runs = (p: Proc) => p.code === null && !p.frozen && !p.suspended;
  units = () => this.sent.flatMap((m) => (m.t === 'unit' ? [m] : []));
  unit = (p: Proc) => this.units().find((u) => u.pid === p.pid);
  gone = (p: Proc) => this.sent.some((m) => m.t === 'gone' && m.id === this.unit(p)?.id);
  go = (p: Proc) => this.keeper.handle({ t: 'go', id: this.unit(p)!.id });
  tick(ms = 0): void {
    this.time += ms;
    this.keeper.tick();
  }
}

const HIDDEN = '-File Tools\\RunHidden.ps1 -Exe Game.exe';

describe('keeper', () => {
  it('holds a build at its start until its turn, and lets everything else go at once', () => {
    const w = new World();
    const a = w.start(PS, HIDDEN);
    const light = w.start(PS, '-Command Get-Date');
    assert.deepEqual([w.runs(a), w.runs(light)], [false, true]);
    assert.equal(w.units().length, 1);
    assert.deepEqual([w.unit(a)!.held, w.unit(a)!.label, w.unit(a)!.kind], [true, 'RunHidden.ps1', 'test']);
    w.go(a);
    assert.ok(w.runs(a));
    a.code = 3;
    w.tick();
    assert.ok(w.gone(a));
    light.code = 0;
    assert.deepEqual([...w.open], [w.chatJob], 'every handle is closed again');
  });

  it("a script's game asks for a turn inside the script's, a game's own workers never do", () => {
    const w = new World();
    const script = w.start(PS, HIDDEN);
    w.go(script);
    const game = w.start(GAME, '-chtest x', script);
    assert.deepEqual(w.unit(game)!.inside, [w.unit(script)!.id]);
    assert.ok(!w.runs(game));
    w.go(game);
    const inner = w.start(GAME, '-batchmode', game);
    assert.ok(w.runs(inner) && !w.unit(inner), 'part of the game: it would wait for it');
    game.code = 0;
    w.tick();
    assert.ok(!w.gone(game), 'its own work still runs');
    inner.code = 0;
    w.tick();
    assert.ok(w.gone(game) && !w.gone(script));
  });

  it('knows its children by the job, also when all parents between are gone', () => {
    const w = new World();
    const script = w.start(PS, HIDDEN);
    w.go(script);
    const shell = w.start(BASH, '-c x', script, { quiet: true });
    const game = w.start(GAME, '-batchmode', shell);
    shell.code = 0;
    assert.deepEqual(w.unit(game)!.inside, [w.unit(script)!.id]);
  });

  it('takes a subshell of a script for the script', () => {
    const w = new World();
    const script = w.start(BASH, './RunUAT.sh BuildCookRun');
    w.go(script);
    const fork = w.start(BASH, './RunUAT.sh BuildCookRun', script);
    assert.ok(w.runs(fork) && !w.unit(fork));
    const other = w.start(BASH, './RunUAT.sh Other', script);
    assert.ok(!w.runs(other), 'another call takes its turn');
  });

  it('the turn lasts while what a script left behind works, and not for idle helpers', () => {
    const w = new World();
    const script = w.start(PS, '-File Build.ps1');
    w.go(script);
    const compiler = w.start('C:\\t\\cl.exe', '', script, { quiet: true });
    w.start('C:\\t\\VBCSCompiler.exe', '', script, { quiet: true });
    script.code = 0;
    w.tick();
    for (let i = 0; i < 5; i++) {
      compiler.cpu += 2_000;
      w.tick(2_100);
      assert.ok(!w.gone(script), 'still compiling');
    }
    w.tick(2_100);
    assert.ok(w.gone(script), 'idle now');

    const next = w.start(PS, '-File Build.ps1');
    w.go(next);
    const server = w.start('C:\\t\\server.exe', '', next, { quiet: true });
    next.code = 0;
    w.tick();
    for (let i = 0; i < 31 * 30; i++) {
      server.cpu += 2_000;
      w.tick(2_000);
    }
    assert.ok(w.gone(next), 'not for ever');
  });

  it('gives the turn back when a held or running one is killed', () => {
    const w = new World();
    const [a, b] = [w.start(PS, HIDDEN), w.start(PS, HIDDEN)];
    w.go(a);
    b.code = 1;
    a.code = 1;
    w.tick();
    assert.ok(w.gone(a) && w.gone(b));
  });

  it('switched off: all that is held starts, and new ones only count', () => {
    const w = new World();
    const [a, b] = [w.start(PS, HIDDEN), w.start(GAME, '-batchmode')];
    w.setGaming(false);
    assert.ok(w.runs(a) && w.runs(b));
    const c = w.start(PS, HIDDEN);
    assert.ok(w.runs(c));
    assert.equal(w.unit(c)!.held, false);
  });

  it('a stopped chat takes its builds with it: held ones report "try again", and it starts no more', () => {
    const w = new World();
    const [a, b] = [w.start(PS, HIDDEN), w.start(PS, HIDDEN)];
    w.go(a);
    w.keeper.handle({ t: 'end', key: 1 });
    assert.deepEqual([a.code, b.code], [1, NO_TURN_EXIT]);
    assert.ok(w.gone(a) && w.gone(b));
    const late = w.start(PS, HIDDEN);
    w.tick(1_000);
    assert.equal(late.code, NO_TURN_EXIT);
  });

  it('a process stopped before word of its chat came waits for that, but not for ever', () => {
    const w = new World();
    const early = w.start(PS, HIDDEN, undefined, { key: 2 });
    const lost = w.start(PS, HIDDEN, undefined, { key: 3 });
    assert.equal(w.units().length, 0);
    w.tick(4_000);
    w.keeper.handle({ t: 'chat', key: 2, job: 55, pid: 2, created: 2 });
    assert.ok(w.unit(early)!.held);
    assert.ok(!w.runs(lost));
    w.tick(1_500);
    assert.ok(w.runs(lost), 'another chat gives it no more time');
  });

  it('the app closes: what waits ends, what runs finishes, and nothing new starts beside it', () => {
    const w = new World();
    const [a, b] = [w.start(PS, HIDDEN), w.start(PS, HIDDEN)];
    w.go(a);
    w.keeper.handle({ t: 'close' });
    assert.deepEqual([a.code, b.code], [null, NO_TURN_EXIT]);
    const game = w.start(GAME, '-chtest x', a);
    assert.ok(w.runs(game), 'the running script goes on with its own work');
    const late = w.start(GAME, '-batchmode');
    w.tick(1_000);
    assert.equal(late.code, NO_TURN_EXIT);
    assert.equal(w.quit, false, 'it stays while a process of a chat is left');
    a.code = game.code = 0;
    w.tick(1_000);
    assert.equal(w.quit, true);
  });
});

// The .node is built on a developer's PC and committed (updates are built on Linux): the source it belongs to must not run ahead of it.
it('the committed native part loads and is the version its source says', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, () => {
  const dir = path.resolve(__dirname, '..', '..', 'electron', 'native');
  const addon = createRequire(__filename)(path.join(dir, 'heavyGate.node')) as GateNative;
  const source = /#define GATE_VERSION (\d+)/.exec(fs.readFileSync(path.join(dir, 'heavyGate.c'), 'utf8'));
  assert.equal(addon.version, Number(source![1]));
  assert.equal(addon.times(process.pid)!.image.toLowerCase(), process.execPath.toLowerCase());
});
