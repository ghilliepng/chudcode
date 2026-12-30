// @timeout 900
// Gaming Mode's gate with real processes (Windows, no tokens): mock games and engines started in every
// way a chat has found so far, through the real native part and helper. Never more than one at a time.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, fork, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { HeavyJobsService } from '../../electron/heavyJobs';
import { runShell } from '../../electron/localTools';
import type { HeavyJobsStatus } from '../../shared/heavyJobs';
import { GIT_BASH, GateRig, buildGate, mockPrograms, mockProject, overlap, readRuns, repo, type GateFiles, type Run } from '../helpers/heavyGate';
import { sleep, tempDir, waitFor } from '../helpers/tmp';

const skip = process.platform !== 'win32' || !GIT_BASH;
let files: GateFiles;
const rigs: GateRig[] = [];
async function rig(gaming: boolean, o: ConstructorParameters<typeof GateRig>[2] = {}): Promise<GateRig> {
  const r = new GateRig(files, gaming, o);
  rigs.push(r);
  await r.service.start();
  assert.equal(r.service.status().unenforced, undefined, r.log.join('\n'));
  return r;
}
const idle = (r: GateRig) => {
  const s = r.service.status();
  return s.running.length + s.waiting.length === 0;
};

before(() => {
  if (!skip) files = buildGate();
});
after(() => rigs.forEach((r) => r.service.stop()));

describe('one at a time', { skip }, () => {
  const twoChats = async (r: GateRig) => {
    const a = r.bash('chat-a', mockProject('first game'), 'sh checks.sh one two three');
    const b = r.bash('chat-b', mockProject('second game'), 'sh ./checks.sh four five six');
    assert.deepEqual([await a.done, await b.done], [0, 0], a.out() + b.out());
    return { games: r.runs(), units: r.units() };
  };

  it('control: off, two chats run a script with three tests at once', async (t) => {
    const r = await rig(false);
    const { games } = await twoChats(r);
    t.diagnostic(`control: ${games.length} games, at most ${overlap(games)} at once`);
    assert.equal(games.length, 6);
    assert.ok(overlap(games) > 1);
  });

  it('on: the same six, never two at once, and no script starts its clock before its turn', async (t) => {
    const r = await rig(true);
    const { games, units } = await twoChats(r);
    t.diagnostic(`gated: ${games.length} games, at most ${overlap(games)} at once; scripts at most ${overlap(units)}`);
    assert.deepEqual([games.length, units.length, overlap(games), overlap(units)], [6, 6, 1, 1], r.log.join('\n'));
    assert.ok(r.seen.some((s) => s.waiting.some((w) => w.sessionId === 'chat-a' && w.kind === 'test' && w.label === 'RunHidden.ps1')));
    assert.ok(await waitFor(() => idle(r), 5_000));
  });
});

describe('whatever starts it', { skip }, () => {
  it('scripts that start several and wait, turns inside turns, builds with workers', async (t) => {
    const r = await rig(true);
    const cwd = mockProject('nested');
    const ps = 'powershell -NoProfile -ExecutionPolicy Bypass -File';
    const jobs = [
      // An orchestrator of four, bare and inside a chud-heavy turn
      r.bash('lanes', cwd, `${ps} Tools/RunLanes.ps1 -Exe "$MOCK_BIN/Game/Game.exe"`),
      r.bash('wrapped lanes', cwd, `chud-heavy run --kind test -- ${ps} Tools/RunLanes.ps1 -Exe "$MOCK_BIN/Game/Game.exe"`),
      // A loop inside a turn, and a turn inside a script inside a turn: the inner one must not wait for the outer
      r.bash('wrapped loop', cwd, 'chud-heavy run --kind test -- sh checks.sh a b c'),
      r.bash('wrapper in a script', cwd, `chud-heavy run --kind build -- bash -c 'chud-heavy run --kind build -- ${ps} Tools/Build.ps1'`),
      // Unity waits for its import workers, which run with -batchmode as well
      r.bash('build', cwd, `${ps} Tools/Build.ps1 -Extra "-with 3"`),
    ];
    const codes = await Promise.all(jobs.map((j) => j.done));
    const runs = r.runs();
    const own = runs.filter((x) => !x.name.startsWith('AssetImportWorker'));
    t.diagnostic(`${own.length} games and builds, at most ${overlap(own)} at once; ${runs.length - own.length} workers, at most ${overlap(runs.filter((x) => !own.includes(x)))} at once`);
    assert.deepEqual(codes, [0, 0, 0, 0, 0], jobs.map((j) => j.out()).join('\n') + r.log.join('\n'));
    assert.deepEqual([own.length, runs.length - own.length, overlap(own)], [13, 3, 1]);
    assert.ok(overlap(runs.filter((x) => !own.includes(x))) > 1, 'the workers run freely');
  });

  it('a build script that calls chud-heavy itself, and its own PowerShell', async () => {
    const r = await rig(true);
    const cwd = mockProject('inner');
    fs.writeFileSync(path.join(cwd, 'Tools', 'Inner.ps1'), '& $env:MOCK_BIN\\Editor\\Unity.exe -batchmode -ms 300 | Out-Null\r\nexit 5\r\n');
    fs.writeFileSync(path.join(cwd, 'Tools', 'Build.ps1'), 'chud-heavy run --kind build -- powershell -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot\\Inner.ps1"\r\nexit $LASTEXITCODE\r\n');
    const script = Buffer.from("& ./Tools/Build.ps1; exit $LASTEXITCODE", 'utf16le').toString('base64');
    const a = r.chat('a', cwd, 'powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', script]);
    const b = r.bash('b', cwd, 'powershell -NoProfile -ExecutionPolicy Bypass -File Tools/Build.ps1');
    assert.deepEqual([await a.done, await b.done], [5, 5], a.out() + b.out());
    assert.deepEqual([r.runs().length, overlap(r.runs())], [2, 1]);
  });

  it('absolute paths, detached starts, work that outlives its script, a hidden desktop, exit codes', async () => {
    const r = await rig(true);
    const cwd = mockProject('ways');
    const game = '"$MOCK_BIN/Game/Game.exe"';
    fs.writeFileSync(path.join(cwd, 'go.bat'), '@start "" /b "%MOCK_BIN%\\Game\\Game.exe" -batchmode -ms 900 -name from-batch\r\n');
    const abs = cwd.replace(/\\/g, '/');
    const ways: [string, number][] = [
      [`"$SYSTEMROOT/System32/WindowsPowerShell/v1.0/powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "${abs}/Tools/RunHidden.ps1" -Exe ${game} -chtest x -ms 500 -code 3`, 3],
      [`powershell -NoProfile -Command 'Start-Process -WindowStyle Hidden "$env:MOCK_BIN/Game/Game.exe" "-chtest x -ms 900 -name detached"'`, 0],
      [`nohup ${game} -chtest y -ms 900 -name nohup > /dev/null 2>&1 & disown`, 0],
      [`(${game} -batchmode -ms 900 -name orphan > /dev/null 2>&1 &) ; exit 4`, 4],
      ['"$MOCK_BIN/launcher.exe" -unseen "$MOCK_BIN/Game/Game.exe"', 0],
      ['cmd //c ".\\go.bat"', 0],
      [`"$MOCK_BIN/Editor/Unity.exe" -batchmode -runTests -ms 500 -code 6`, 6],
    ];
    const runs = ways.map(([c], i) => r.bash(`way${i}`, cwd, c));
    assert.deepEqual(await Promise.all(runs.map((x) => x.done)), ways.map(([, code]) => code), runs.map((x) => x.out()).join('\n'));
    assert.ok(await waitFor(() => r.runs().length === ways.length && idle(r), 30_000), JSON.stringify([r.runs(), r.service.status()]));
    assert.equal(overlap(r.runs()), 1, JSON.stringify(r.runs()));
  });

  it('leaves alone: a game opened to play, an editor, git, node, and commands that only name a build', async () => {
    const r = await rig(true);
    const cwd = mockProject('light');
    const holder = r.bash('holder', cwd, '"$MOCK_BIN/Game/Game.exe" -chtest hold -ms 6000');
    assert.ok(await waitFor(() => r.service.status().running.length === 1, 10_000));
    const at = Date.now();
    const light = r.bash('light', cwd, [
      '"$MOCK_BIN/Game/Game.exe" -logFile play.log -screen-width 1280 -ms 100 -name play',
      '"$MOCK_BIN/Editor/Unity.exe" -projectPath . -ms 100 -name editor -with 2',
      'git --version && node -e "1" && cat Tools/Build.ps1 > /dev/null && grep -c Start Tools/RunHidden.ps1',
      'powershell -NoProfile -Command "Get-Content Tools/Build.ps1 | Out-Null; Test-Path Tools/RunHidden.ps1"',
      'chud-heavy status',
    ].join(' && '));
    assert.equal(await light.done, 0, light.out());
    assert.ok(Date.now() - at < 5_500 && holder.child.exitCode === null, 'nothing waited for the holder');
    assert.match(light.out(), /Gaming Mode is on[^]*Running:\s+test Game\.exe \(another chat\), running for less than a minute\s+Waiting: nothing/);
    await holder.done;
  });
});

describe('ends and changes', { skip }, () => {
  const hidden = (ms: number, more = '') => `powershell -NoProfile -ExecutionPolicy Bypass -File Tools/RunHidden.ps1 -Exe "$MOCK_BIN/Game/Game.exe" -chtest x -ms ${ms} ${more}`;

  it('a killed script keeps its turn while its game lives; a killed game frees it', async () => {
    const r = await rig(true);
    const cwd = mockProject('killed');
    const ps = (ms: number) => ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'Tools/RunHidden.ps1', '-Exe', `${mockPrograms()}\\Game\\Game.exe`, '-chtest', 'x', '-ms', String(ms)];
    const a = r.chat('a', cwd, 'powershell.exe', ps(3_000));
    assert.ok(await waitFor(() => r.runs().length === 1, 20_000));
    const b = r.chat('b', cwd, 'powershell.exe', ps(20_000));
    assert.ok(await waitFor(() => r.service.status().waiting.length === 1, 10_000));
    process.kill(a.child.pid!); // the script only
    assert.ok(await waitFor(() => r.runs().length === 2, 20_000), 'the next one started');
    assert.equal(overlap(r.runs()), 1, 'only after the orphaned game was gone');
    const c = r.chat('c', cwd, 'powershell.exe', ps(300));
    assert.ok(await waitFor(() => r.service.status().waiting.length === 1, 10_000));
    const pid = Number(/-(\d+)\.run$/.exec(fs.readdirSync(r.runDir).find((f) => f !== `Game-${0}.run` && fs.readFileSync(path.join(r.runDir, f), 'utf8').startsWith(String(r.runs()[1]!.from)))!)![1]);
    process.kill(pid);
    assert.equal(await c.done, 0, c.out());
    await b.done;
    assert.equal(overlap(r.runs()), 1);
  });

  it('switched on with two running: nothing starts until both are done; switched off: all that wait start', async () => {
    const r = await rig(false);
    const cwd = mockProject('switch');
    const first = [r.bash('a', cwd, hidden(2_500)), r.bash('b', cwd, hidden(3_500))];
    assert.ok(await waitFor(() => r.runs().length === 2, 20_000));
    r.set(true);
    const next = [r.bash('c', cwd, hidden(2_000)), r.bash('d', cwd, hidden(2_000)), r.bash('e', cwd, hidden(2_000))];
    assert.ok(await waitFor(() => r.service.status().waiting.length === 3, 10_000));
    assert.ok(await waitFor(() => r.runs().length === 3, 20_000));
    const [x, y, z] = r.runs();
    assert.ok(z!.from >= Math.max(x!.to, y!.to), 'the third waited for both');
    r.set(false);
    assert.equal(r.service.status().waiting.length, 0);
    assert.ok(await waitFor(() => r.runs().length === 5, 10_000));
    assert.ok(overlap(r.runs().slice(2)) > 1);
    assert.deepEqual(await Promise.all([...first, ...next].map((p) => p.done)), [0, 0, 0, 0, 0]);
  });

  it('a stopped chat: what waits and what runs ends, the next chat goes on', async () => {
    const r = await rig(true);
    const cwd = mockProject('stopped');
    const a = r.bash('a', cwd, 'sh checks.sh one two three four five');
    assert.ok(await waitFor(() => r.service.status().waiting.length >= 2 && r.runs().length === 1, 20_000));
    const b = r.bash('b', cwd, hidden(300));
    r.service.chatEnded(a.env.CHUD_HEAVY_OWNER);
    assert.equal(await b.done, 0);
    assert.ok(await waitFor(() => idle(r), 10_000), JSON.stringify(r.service.status()));
    await a.done; // its loop went on, but every further test was refused
    assert.equal(r.runs().length, 2);
    assert.equal(overlap(r.runs()), 1);
  });

  it("a regression gate's command and a local model's shell", async () => {
    const r = await rig(true);
    const cwd = mockProject('app');
    const holder = r.bash('holder', cwd, hidden(1_500));
    assert.ok(await waitFor(() => r.runs().length === 1, 20_000));
    process.env.MOCK_LOG = r.runDir;
    process.env.MOCK_BIN = mockPrograms();
    const shell = runShell('powershell -NoProfile -ExecutionPolicy Bypass -File Tools/Build.ps1 -Extra "-ms 1200"', cwd, 60_000, new AbortController().signal, (pid) => r.service.enterShell(pid, 'local'));
    let turn: ReturnType<HeavyJobsService['gateTurn']> = null;
    assert.ok(await waitFor(() => !!(turn = r.service.gateTurn('k', 'Regression gate T1')), 30_000, 100));
    const gate = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'Tools/Build.ps1'], { cwd, windowsHide: true, stdio: 'ignore', env: { ...turn!.env, MOCK_LOG: r.runDir, MOCK_BIN: mockPrograms() } });
    turn!.started(gate.pid);
    const code = await new Promise((done) => gate.on('exit', done));
    turn!.release();
    assert.deepEqual([code, (await shell).ok, await holder.done], [0, true, 0]);
    assert.deepEqual([r.runs().length, overlap(r.runs())], [3, 1], JSON.stringify(r.runs()));
    assert.ok(r.seen.some((s) => s.waiting.some((w) => w.sessionId === 'local' && w.kind === 'build')));
    assert.ok(await waitFor(() => idle(r), 5_000));
  });
});

describe('the app goes', { skip }, () => {
  interface AppMsg { ready?: boolean; pid?: number; status?: HeavyJobsStatus; log?: string[] }
  async function app(o: { dir: string; runDir: string }) {
    const child = fork(files.app, [JSON.stringify({ files, gaming: true, ...o })], { env: { ...process.env, MOCK_BIN: mockPrograms(), GATE_REPO: repo } });
    const got: { status?: HeavyJobsStatus; pids: number[]; ready: boolean; log?: string[] } = { pids: [], ready: false };
    child.on('message', (m: AppMsg) => {
      if (m.ready) got.ready = true;
      if (m.pid) got.pids.push(m.pid);
      if (m.status) [got.status, got.log] = [m.status, m.log];
    });
    assert.ok(await waitFor(() => got.ready, 20_000));
    return { child, got };
  }
  const processes = () =>
    JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', "ConvertTo-Json -Compress @(Get-CimInstance Win32_Process | ? { $_.CommandLine } | select ProcessId,ParentProcessId,CommandLine)"], { encoding: 'utf8', maxBuffer: 64 << 20 })) as { ProcessId: number; ParentProcessId: number; CommandLine: string }[];

  for (const how of ['closes', 'crashes', 'is killed with its helper'] as const) {
    it(`${how}: the running test finishes, held ones end, nothing is left frozen, no other starts`, async (t) => {
      const o = { dir: path.join(tempDir('gate data'), 'heavy'), runDir: tempDir('runs') };
      const cwd = mockProject('closing');
      // The game outlives the script and the chat: started detached, as after a dead parent.
      fs.writeFileSync(path.join(cwd, 'loop.sh'), `"$MOCK_BIN/Game/Game.exe" -chtest first -ms 5000 -name first > /dev/null 2>&1 &\nsleep 1\nfor i in 1 2 3; do powershell -NoProfile -ExecutionPolicy Bypass -File "$PWD/Tools/RunHidden.ps1" -Exe "$MOCK_BIN/Game/Game.exe" -chtest later -ms 300 -name later; echo "$i $?" >> codes.txt; done\necho end >> codes.txt\n`);
      const a = await app(o);
      a.child.send({ chat: 'a', cwd, bash: '(sh loop.sh > /dev/null 2>&1 &) ; sleep 12' });
      assert.ok(await waitFor(() => a.got.status?.running.length === 1 && a.got.status.waiting.length === 1, 20_000), JSON.stringify(a.got));
      const helper = processes().find((p) => p.ParentProcessId === a.child.pid && /gate-[0-9a-f]+\.cjs/.test(p.CommandLine))!;
      if (how === 'closes') a.child.send({ close: true });
      else {
        a.child.kill('SIGKILL');
        if (how !== 'crashes') process.kill(helper.ProcessId);
      }
      assert.ok(await waitFor(() => a.child.exitCode !== null || a.child.signalCode !== null, 5_000));
      const codesFile = path.join(cwd, 'codes.txt');
      if (how === 'is killed with its helper') {
        // Windows itself ends the held one (its code is then 0). With both gone, nothing holds back the rest of the loop.
        assert.ok(await waitFor(() => fs.existsSync(codesFile), 5_000));
        assert.equal(fs.readFileSync(codesFile, 'utf8').split('\n')[0], '1 0');
        await waitFor(() => /end/.test(fs.readFileSync(codesFile, 'utf8')), 20_000);
      } else {
        // The helper stays while the loop could start another, and refuses each: "try again".
        assert.ok(await waitFor(() => fs.existsSync(codesFile) && /end/.test(fs.readFileSync(codesFile, 'utf8')), 20_000));
        assert.deepEqual(fs.readFileSync(codesFile, 'utf8').trim().split('\n'), ['1 75', '2 75', '3 75', 'end']);
        // An app started meanwhile knows of the game that still runs, and waits for it.
        const b = await app(o);
        b.child.send({ chat: 'b', cwd, bash: hiddenGame });
        assert.ok(await waitFor(() => read('second').length === 1, 20_000));
        assert.ok(read('second')[0]!.from >= read('first')[0]!.to, 'after the first one was gone');
        assert.equal(read('later').length, 0);
        b.child.send({ close: true });
      }
      assert.ok(await waitFor(() => read('first').some((x) => x.to - x.from >= 4_900), 6_000), 'the running one finished');
      // With the helper gone too, nobody ends the chat's own shell (a CLI goes when its input closes).
      const shell = (p: { CommandLine: string }) => how === 'is killed with its helper' && p.CommandLine.includes('sleep 12');
      const left = () => processes().filter((p) => p.CommandLine.includes(path.basename(cwd)) || p.CommandLine.includes(path.basename(path.dirname(o.dir))) || a.got.pids.includes(p.ProcessId)).filter((p) => !shell(p));
      let rest = left();
      for (const end = Date.now() + 25_000; rest.length && Date.now() < end; rest = left()) await sleep(500);
      t.diagnostic(`left behind: ${rest.length}`);
      assert.deepEqual(rest, [], "nothing frozen, the chat's shell and the helper are gone");

      function read(name: string): Run[] {
        return readRuns(o.runDir).filter((x) => x.name === name);
      }
    });
  }
  const hiddenGame = '"$MOCK_BIN/Game/Game.exe" -chtest second -ms 200 -name second';

  it('the helper dies: held ones end with "try again", what runs still counts, and the gate is back', async () => {
    const r = await rig(true);
    const cwd = mockProject('helper');
    const a = r.bash('a', cwd, '"$MOCK_BIN/Game/Game.exe" -chtest a -ms 4000 -name a');
    assert.ok(await waitFor(() => r.runs().length === 1, 20_000));
    const b = r.bash('b', cwd, '"$MOCK_BIN/Game/Game.exe" -chtest b -ms 300 -name b');
    assert.ok(await waitFor(() => r.service.status().waiting.length === 1, 10_000));
    const helper = processes().find((p) => p.ParentProcessId === process.pid && p.CommandLine.includes(path.basename(path.dirname(r.dir))) && /gate-[0-9a-f]+\.cjs/.test(p.CommandLine))!;
    process.kill(helper.ProcessId);
    assert.equal(await b.done, 75);
    const c = r.bash('c', cwd, 'sleep 1; "$MOCK_BIN/Game/Game.exe" -chtest c -ms 300 -name c');
    assert.deepEqual([await a.done, await c.done], [0, 0], r.log.join('\n'));
    assert.deepEqual(r.runs().map((x) => x.name), ['a', 'c']);
    assert.equal(overlap(r.runs()), 1);
    assert.equal(r.service.status().unenforced, undefined);
  });

  it("without the native part: chats run as before and the reason is shown", async () => {
    const r = new GateRig({ ...files, addon: path.join(tempDir('none'), 'heavyGate.node') }, true);
    rigs.push(r);
    await r.service.start();
    assert.match(r.service.status().unenforced ?? '', /can't be held back/);
    const a = r.bash('a', mockProject('bare'), hiddenGame);
    assert.equal(await a.done, 0);
    const s = r.bash('s', mockProject('bare'), 'chud-heavy status');
    await s.done;
    assert.match(s.out(), /can't be held back/);
  });
});
