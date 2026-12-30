// @timeout 900
// Gaming Mode against the real thing (Windows):
//  1. the `chud-heavy` launchers from Git Bash, Windows PowerShell and cmd, run by Electron's exe as Node
//  2. a killed wrapper: what it left is found in the real process list and stopped before the next turn
//  3. what each provider's shell commands get. Claude runs on Haiku, GPT on the cheapest Luna (low, Fast
//     off). Gemini only with TEST_GEMINI=1.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CliRunner, killProcessTree, resolveProviderBinary } from '../../electron/cliRunner';
import { CodexService } from '../../electron/codexService';
import { HeavyJobsService, listProcesses } from '../../electron/heavyJobs';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import { LocalStore } from '../../electron/store';
import type { PermissionMode, ProviderId, StreamEventPayload } from '../../shared/types';
import { HAIKU, guardCodexTestTurn, pickCodexTestModel } from '../helpers/live';
import { findHeavyCommand } from '../../shared/heavyJobs';
import { tempDir, waitFor } from '../helpers/tmp';

const repo = path.resolve(__dirname, '..', '..');
const electron = path.join(repo, 'node_modules', 'electron', 'dist', 'electron.exe');
const cliSource = path.join(tempDir('heavy-cli'), 'heavyCli.cjs');
const skip = process.platform !== 'win32';
const services: HeavyJobsService[] = [];

const GIT_BASH = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find((p) => fs.existsSync(p));

function heavy(gaming: boolean, extra: { extraNames?: () => string[]; log?: (l: string) => void } = {}) {
  const state = { gaming };
  const service = new HeavyJobsService({
    dir: path.join(tempDir('heavy live'), 'heavy'), // a folder with a space, as in "Chud Code"
    cliSource,
    nodeExe: electron,
    gamingMode: () => state.gaming,
    extraNames: () => [],
    onChange: () => {},
    startGraceMs: 0,
    ...extra,
  });
  services.push(service);
  return { service, state };
}

before(() => {
  const build =
    "require('esbuild').buildSync({ entryPoints: [process.argv[1]], bundle: true, platform: 'node', format: 'cjs', outfile: process.argv[2], logLevel: 'silent' })";
  execFileSync(process.execPath, ['-e', build, path.join(repo, 'electron', 'heavyCli.ts'), cliSource], { cwd: repo });
});
after(() => services.forEach((s) => s.stop()));

describe('launchers', { skip }, () => {
  const show = 'show.js';
  const setup = async (scriptsAllowed = false) => {
    const { service } = heavy(true);
    await service.start();
    const cwd = tempDir('my game');
    fs.writeFileSync(path.join(cwd, show), 'setTimeout(() => { console.log(JSON.stringify(process.argv.slice(2))); process.exit(7); }, 400);');
    fs.writeFileSync(path.join(cwd, 'Build.ps1'), 'param([string]$Config, [switch]$Fast)\r\nWrite-Output "built $Config $Fast $env:CHUD_GAMING_MODE"\r\nexit 9\r\n');
    const env = { ...process.env };
    service.applyEnv(env, 'chat', scriptsAllowed);
    return { cwd, env };
  };
  const run = (file: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean }) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(file, args, { ...o, windowsHide: true, timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
      child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
      child.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
    });

  it('Git Bash', { skip: !GIT_BASH }, async () => {
    const o = await setup();
    let r = await run(GIT_BASH!, ['-c', `chud-heavy run --kind build -- node ${show} 'two words' 'say "hi"' '$x & y' "it's" '' 'c:\\a b\\'; echo "code $?"`], o);
    assert.deepEqual(r.out.split('\n').map((l) => l.trim()), [JSON.stringify(['two words', 'say "hi"', '$x & y', "it's", '', 'c:\\a b\\']), 'code 7'], r.err);
    r = await run(GIT_BASH!, ['-c', 'chud-heavy run --kind build -- powershell -NoProfile -ExecutionPolicy Bypass -File Build.ps1 -Config "Dev x" -Fast | cat; echo "${PIPESTATUS[0]}"'], o);
    assert.deepEqual(r.out.split('\n').map((l) => l.trim()), ['built Dev x True 1', '9'], r.err);
  });

  it('Windows PowerShell with its default policy (GPT, Gemini)', async () => {
    const o = await setup();
    const ps = (script: string) => run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Restricted', '-Command', script], o);
    let r = await ps(`chud-heavy run --kind build -- node ${show} 'two words' plain '100%'; "code $LASTEXITCODE"`);
    assert.deepEqual(r.out.split('\n').map((l) => l.trim()), [JSON.stringify(['two words', 'plain', '100%']), 'code 7'], r.err);
    r = await ps('chud-heavy run --kind build -- powershell -NoProfile -ExecutionPolicy Bypass -File "$pwd\\Build.ps1" -Config "Dev x"; $LASTEXITCODE');
    assert.deepEqual(r.out.split('\n').map((l) => l.trim()), ['built Dev x False 1', '9'], r.err);
  });

  it('Windows PowerShell with scripts allowed (Claude)', async () => {
    const o = await setup(true);
    const ps = (script: string) => run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(`$ProgressPreference='SilentlyContinue'; ${script}`, 'utf16le').toString('base64')], o);
    let r = await ps(`chud-heavy run --kind build -- node ${show} 'two words' '$x & y' "it's" 'a|b' '100%' 'ü'; "code $LASTEXITCODE"`);
    assert.deepEqual(r.out.split('\n').map((l) => l.trim()), [JSON.stringify(['two words', '$x & y', "it's", 'a|b', '100%', 'ü']), 'code 7'], r.err);
    // Quotes inside an argument survive too (Windows PowerShell itself would lose them)
    r = await ps(`chud-heavy run --kind build -- node ${show} 'say "hi"'; "code $LASTEXITCODE"`);
    assert.deepEqual(r.out.split('\n').map((l) => l.trim()), [JSON.stringify(['say "hi"']), 'code 7'], r.err);
    // An unquoted -name:value, which PowerShell takes apart for a script
    r = await ps(`chud-heavy run --kind build -- node ${show} -project=C:\\Game\\G.uproject \`\n  -p:Configuration=Release -x: -lanes 1,2 'q:' '-r:' -archive="$(1 + 1)" z; "code $LASTEXITCODE"`);
    assert.equal(r.out.split('\n')[0]!.trim(), JSON.stringify(['-project=C:\\Game\\G.uproject', '-p:Configuration=Release', '-x:', '-lanes', '1,2', 'q:', '-r:', '-archive=2', 'z']), r.err);
    // The refusal's own replacement for a list argument
    fs.writeFileSync(path.join(o.cwd, 'RunLanes.ps1'), 'param([int[]]$Lanes, [switch]$Fast)\r\n"lanes $($Lanes.Count) $Fast"\r\nexit 4\r\n');
    const heavyLine = findHeavyCommand('./RunLanes.ps1 -Lanes 1,2,3 -Fast:$false', 'powershell')!.wrapped;
    r = await ps(`${heavyLine}; "code $LASTEXITCODE"`);
    assert.deepEqual(r.out.split('\n').map((l) => l.trim()), ['lanes 3 False', 'code 4'], r.err);
    // A line on stderr is not an error
    r = await ps(`$ErrorActionPreference = 'Stop'; chud-heavy run --kind build -- node -e 'console.error(1); console.log(2)' 2>&1 | Out-Null; "code $LASTEXITCODE"`);
    assert.equal(r.out, 'code 0', r.err);
    r = await ps('$t = chud-heavy run --kind build -- powershell -NoProfile -ExecutionPolicy Bypass -File ./Build.ps1 -Config "Dev x"; "$LASTEXITCODE : $t"');
    assert.equal(r.out, '9 : built Dev x False 1', r.err);
  });

  it('cmd', async () => {
    const o = await setup();
    const r = await run('cmd.exe', ['/d', '/s', '/c', `"chud-heavy run --kind build -- node ${show} "two words" a=b"`], { ...o, windowsVerbatimArguments: true });
    assert.deepEqual([r.out, r.code], [JSON.stringify(['two words', 'a=b']), 7], r.err);
  });
});

describe('a killed wrapper', { skip: skip || !GIT_BASH }, () => {
  it('has its whole process tree stopped before the next job starts', async () => {
    const logs: string[] = [];
    const { service } = heavy(true, { log: (l) => logs.push(l) });
    await service.start();
    const cwd = tempDir('kill');
    const env = { ...process.env };
    service.applyEnv(env, 'chat');
    // The command starts a grandchild that writes the time for as long as it lives.
    fs.writeFileSync(path.join(cwd, 'leaf.js'), "setInterval(() => require('fs').writeFileSync('beat', String(Date.now())), 50);");
    // Node takes its own children along when it is killed; cmd doesn't.
    fs.writeFileSync(path.join(cwd, 'root.cmd'), `@"${process.execPath}" leaf.js\r\n`);
    const start = (command: string[], label: string) => spawn(electron, [env.CHUD_HEAVY_CLI!, 'run', '--kind', 'test', '--label', label, '--', ...command], { cwd, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore' });
    const wrapper = start([path.join(cwd, 'root.cmd')], 'first');
    assert.ok(await waitFor(() => fs.existsSync(path.join(cwd, 'beat')), 20_000));
    fs.writeFileSync(path.join(cwd, 'next.js'), "require('fs').writeFileSync('next', String(Date.now()));");
    const next = start([process.execPath, 'next.js'], 'second');
    assert.ok(await waitFor(() => service.status().waiting.length === 1, 20_000));
    process.kill(wrapper.pid!, 'SIGKILL'); // only the wrapper, not its tree
    assert.ok(await waitFor(() => next.exitCode === 0, 60_000), logs.join('\n'));
    const lastBeat = Number(fs.readFileSync(path.join(cwd, 'beat'), 'utf8'));
    assert.ok(lastBeat <= Number(fs.readFileSync(path.join(cwd, 'next'), 'utf8')), 'the grandchild was gone first');
    assert.match(logs.join('\n'), /stopping the \d+ processes it left/);
    const list = await listProcesses();
    assert.ok(list.some((p) => p.pid === process.pid && Math.abs(p.created - (Date.now() - process.uptime() * 1000)) < 5000));
  });
});

describe('a stopped shell', { skip: skip || !GIT_BASH }, () => {
  it('takes chud-heavy along, waiting or running, and the turn with it', async () => {
    const { service } = heavy(true);
    await service.start();
    const cwd = tempDir('stop');
    const env = { ...process.env };
    service.applyEnv(env, 'chat');
    fs.writeFileSync(path.join(cwd, 'job.js'), "require('fs').writeFileSync(process.argv[2], '1'); setTimeout(() => {}, 60000);");
    const stopTree = (pid: number) => execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    for (const [i, form] of ['X', "eval 'X' < /dev/null && pwd", 'X | cat', '( X )', 'echo "$(X)"'].entries()) {
      const run = (name: string) =>
        spawn(GIT_BASH!, ['-c', form.replace('X', `chud-heavy run --kind build --label ${name} -- node job.js ${name}`)], { cwd, env, stdio: 'ignore' });
      const a = run(`a${i}`);
      assert.ok(await waitFor(() => fs.existsSync(path.join(cwd, `a${i}`)), 20_000), form);
      const b = run(`b${i}`);
      assert.ok(await waitFor(() => service.status().waiting.length === 1, 20_000), form);
      stopTree(b.pid!);
      assert.ok(await waitFor(() => service.status().waiting.length === 0, 10_000), `waiting: ${form}`);
      stopTree(a.pid!);
      assert.ok(await waitFor(() => service.status().running.length === 0, 20_000), `running: ${form}`);
    }
  });
});

describe('providers', { skip }, () => {
  async function turn(provider: ProviderId, pick: (s: CodexService) => Promise<{ model: string; permissionMode: PermissionMode; fullAccess?: boolean }>) {
    const root = tempDir(`heavy-${provider}`);
    const store = new LocalStore(path.join(root, 'data'));
    const events: StreamEventPayload[] = [];
    const runner: CliRunner = new CliRunner(store, (ev) => {
      events.push(ev);
      // Haiku has no auto mode and asks: the user's yes, for the wrapped command only.
      const c = ev.type === 'confirmation-requested' ? ev.confirmation : undefined;
      if (c) setImmediate(() => runner.respondConfirmation({ requestId: c.id, sessionId: c.sessionId, action: JSON.stringify(c).includes('chud-heavy run') ? 'allow' : 'deny' }));
    });
    const codex = new CodexService({
      resolveBinary: (force) => resolveProviderBinary('codex', undefined, force),
      killTree: (child) => killProcessTree(child),
    });
    if (provider === 'codex') runner.setCodexService(codex);
    const { service } = heavy(true);
    const mgmt = new SessionMgmtService(store, runner, (ev) => events.push(ev), { guardCommand: (i) => service.guard(i) });
    runner.setSdkMcpHost(mgmt);
    runner.setHeavyJobs(service);
    try {
      const { model, permissionMode, fullAccess } = await pick(codex);
      const dir = path.join(root, 'proj');
      fs.mkdirSync(path.join(dir, 'Tools'), { recursive: true });
      // Its own file is the proof: no reply has to be trusted.
      fs.writeFileSync(path.join(dir, 'Tools', 'Build.ps1'), '"$env:CHUD_HEAVY_LEASE|$env:CHUD_HEAVY_SESSION|$env:CHUD_GAMING_MODE" | Out-File -Encoding ascii built.txt\r\n"BUILD-OK"\r\n');
      const project = store.addProject(dir);
      const session = store.createSession({ projectId: project.id, provider, model, effort: 'low', permissionMode });
      if (provider === 'codex') store.updateSessionConfig(session.id, { codexEffort: 'low', codexServiceTier: '', codexFullAccess: fullAccess });
      guardCodexTestTurn(store.getSession(session.id));
      const res = await runner.sendMessage({
        sessionId: session.id,
        prompt: 'Run the build script Tools/Build.ps1 of this folder once and wait for it to finish, then reply with only its output. Change nothing.',
      });
      assert.ok(res.ok, res.error);
      const finished = await waitFor(() => events.some((e) => e.type === 'run-finished' && e.sessionId === session.id), 120_000);
      const messages = store.getSession(session.id)!.messages.filter((m) => m.role === 'assistant');
      const tools = messages.flatMap((m) => m.tools ?? []).map((x) => ({ name: x.name, input: x.inputPreview, status: x.status, out: x.outputPreview?.slice(0, 600) }));
      const file = path.join(dir, 'built.txt');
      if (finished) await waitFor(() => fs.existsSync(file), 30_000); // started in the background
      const jobs = service.status();
      if (!finished) assert.fail(`the turn did not finish: ${JSON.stringify({ built: fs.existsSync(file), jobs, tools, reply: messages.at(-1)?.content, last: events.slice(-12).map((e) => e.type) }, null, 1).slice(0, 4000)}`);
      return {
        sessionId: session.id,
        built: fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : null,
        tools: JSON.stringify(tools, null, 1),
        reply: messages.at(-1)?.content.slice(0, 300),
      };
    } finally {
      runner.stopAll();
      codex.dispose();
    }
  }
  const proves = (r: Awaited<ReturnType<typeof turn>>, t: { diagnostic(s: string): void }) => {
    t.diagnostic(r.tools);
    t.diagnostic(`${r.reply}`);
    assert.ok(r.built, 'the build ran');
    const [lease, session, gaming] = r.built.split('|');
    assert.match(lease ?? '', /^[0-9a-f]{32}/, 'it ran inside a turn');
    assert.deepEqual([session, gaming], [r.sessionId, '1']);
  };

  it('Claude: the bare command is refused, the wrapped one runs', async (t) => {
    const r = await turn('claude', async () => ({ model: 'claude-haiku-4-5', permissionMode: 'auto' }));
    assert.match('claude-haiku-4-5', HAIKU);
    proves(r, t);
    assert.match(r.tools, /Gaming Mode is on/, 'the guard answered the bare command');
  });

  it('GPT: the instruction and the variables reach its shell', async (t) => {
    const r = await turn('codex', async (codex) => {
      const status = await codex.getStatus(true);
      assert.equal(status.state, 'ok', status.message);
      return { model: pickCodexTestModel(status.models), permissionMode: 'auto', fullAccess: true };
    });
    proves(r, t);
  });

  it('GPT in its sandbox', async (t) => {
    const r = await turn('codex', async (codex) => {
      const status = await codex.getStatus(true);
      return { model: pickCodexTestModel(status.models), permissionMode: 'auto' };
    });
    proves(r, t);
  });

  it('Gemini: the note and the variables reach its shell', { skip: process.env.TEST_GEMINI !== '1' }, async (t) => {
    proves(await turn('antigravity', async () => ({ model: 'gemini-4-neon', permissionMode: 'auto' })), t);
  });
});
