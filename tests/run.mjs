// Test runner: bundles each tests/{unit,live}/*.test.ts with the repo's esbuild, runs every bundle
// in its own node process with a timeout, and prints a PASS/FAIL table.
//
//   node tests/run.mjs [unit|live|all] [name filter ...]
//
// A file can raise its time limit with a `// @timeout <seconds>` comment.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(testsDir);
const outDir = path.join(testsDir, '.out');
const DEFAULT_TIMEOUT_S = { unit: 60, live: 600 };

const argv = process.argv.slice(2);
const mode = ['unit', 'live', 'all'].includes(argv[0]) ? argv.shift() : 'unit';
const filters = argv.map((a) => a.toLowerCase());
const kinds = mode === 'all' ? ['unit', 'live'] : [mode];

const files = kinds.flatMap((kind) => {
  const dir = path.join(testsDir, kind);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.test.ts'))
    .sort()
    .map((f) => ({ kind, name: `${kind}/${f.replace(/\.test\.ts$/, '')}`, file: path.join(dir, f) }))
    .filter((t) => filters.length === 0 || filters.some((q) => t.name.toLowerCase().includes(q)));
});

if (files.length === 0) {
  console.error(`No ${mode} tests match ${filters.join(' ') || '(no filter)'}.`);
  process.exit(1);
}

/** Environment for a unit test: a throwaway home, so no test can read or write the user's real files. */
function unitEnv(sandbox) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|ANTHROPIC|CHUD_|VITE_DEV_SERVER_URL)/i.test(key)) delete env[key];
  }
  const home = path.join(sandbox, 'home');
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  return Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    CHUD_TEST_ROOT: sandbox,
  });
}

/**
 * Environment for a live test: the real home (the claude CLI needs its sign-in), minus the variables
 * that would tie the spawned CLI to a Claude / Chud Code session this runner may be running inside.
 */
function liveEnv(sandbox) {
  const env = { ...process.env };
  const sessionVars =
    /^(CLAUDECODE$|CLAUDE_PID$|CLAUDE_EFFORT$|CLAUDE_AUTOCOMPACT_PCT_OVERRIDE$|CLAUDE_CODE_(CHILD|SESSION|MESSAGING|ENTRYPOINT|EXECPATH)|CHUD_)/i;
  for (const key of Object.keys(env)) if (sessionVars.test(key)) delete env[key];
  env.CHUD_TEST_ROOT = sandbox;
  return env;
}

function killTree(child) {
  // Only ever the test process this runner started (and the CLIs that test started).
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else child.kill('SIGKILL');
}

async function bundle(t) {
  const outfile = path.join(outDir, `${t.name.replace('/', '-')}.cjs`);
  await esbuild.build({
    entryPoints: [t.file],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    // Modules that import electron at load time get a tiny stand-in under plain node
    alias: t.kind === 'unit' ? { electron: path.join(testsDir, 'stubs', 'electron.ts') } : {},
    sourcemap: 'inline',
    logLevel: 'silent',
  });
  return outfile;
}

function run(t, outfile) {
  const source = fs.readFileSync(t.file, 'utf8');
  const timeoutS = Number(/\/\/ @timeout (\d+)/.exec(source)?.[1]) || DEFAULT_TIMEOUT_S[t.kind];
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'chud-test-'));
  // Readable report on stdout; a TAP copy on disk for the counts and known-issue names
  const tapFile = outfile.replace(/\.cjs$/, '.tap');
  const args = [
    '--enable-source-maps',
    '--test-force-exit',
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    '--test-reporter=tap',
    `--test-reporter-destination=${tapFile}`,
  ];
  if (t.kind === 'unit') args.push('--require', path.join(testsDir, 'helpers', 'offline-guard.cjs'));
  args.push(outfile);
  fs.rmSync(tapFile, { force: true }); // never read a previous run's counts
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: t.kind === 'unit' ? unitEnv(sandbox) : liveEnv(sandbox),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const onData = (d) => {
      output += d;
      if (t.kind === 'live') process.stdout.write(d);
    };
    child.stdout.setEncoding('utf8').on('data', onData);
    child.stderr.setEncoding('utf8').on('data', onData);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutS * 1000);
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } catch {
        // a just-closed process may still hold a file; the OS temp folder gets cleaned later
      }
      const tap = fs.existsSync(tapFile) ? fs.readFileSync(tapFile, 'utf8') : '';
      const count = (key) => Number(new RegExp(`^# ${key} (\\d+)\\r?$`, 'm').exec(tap)?.[1] || 0);
      const knownIssues = [...tap.matchAll(/^\s*not ok \d+ - (.+?) # TODO/gm)].map((m) => m[1].replace(/\\#/g, '#'));
      const pass = count('pass');
      const fail = count('fail') + count('cancelled');
      const ok = !timedOut && code === 0 && fail === 0 && pass > 0;
      resolve({
        ...t,
        ok,
        pass,
        fail,
        skipped: count('skipped'),
        knownIssues,
        seconds: (Date.now() - started) / 1000,
        note: timedOut ? `timed out after ${timeoutS}s` : code !== 0 ? `exit ${code}` : pass === 0 ? 'no tests ran' : '',
        output,
      });
    });
  });
}

// Not emptied first: another run (say `npm test` while the live tests are going) may be using it
fs.mkdirSync(outDir, { recursive: true });

const results = [];
for (const t of files) {
  process.stdout.write(`running ${t.name} ...\n`);
  let result;
  try {
    result = await run(t, await bundle(t));
  } catch (err) {
    result = { ...t, ok: false, pass: 0, fail: 1, skipped: 0, knownIssues: [], seconds: 0, note: 'bundle failed', output: String(err?.message || err) };
  }
  results.push(result);
  if (!result.ok && t.kind === 'unit') process.stdout.write(`${result.output}\n`);
}

const width = Math.max(...results.map((r) => r.name.length), 4);
console.log(`\n${'result'.padEnd(6)}  ${'test'.padEnd(width)}  pass  fail  skip  known   time`);
for (const r of results) {
  const n = (v) => String(v).padStart(4);
  console.log(
    `${(r.ok ? 'PASS' : 'FAIL').padEnd(6)}  ${r.name.padEnd(width)}  ${n(r.pass)}  ${n(r.fail)}  ${n(r.skipped)}  ${String(r.knownIssues.length).padStart(5)}  ${r.seconds.toFixed(1).padStart(5)}s${r.note ? `  (${r.note})` : ''}`
  );
}
const sum = (key) => results.reduce((a, r) => a + r[key], 0);
const failed = results.filter((r) => !r.ok);
const known = results.flatMap((r) => r.knownIssues.map((k) => `${r.name}: ${k}`));
console.log(`\n${results.length - failed.length}/${results.length} files passed; ${sum('pass')} tests passed, ${sum('fail')} failed, ${sum('skipped')} skipped, ${known.length} known issues.`);
if (known.length) console.log(`\nKnown issues (expected failures, not fixed):\n${known.map((k) => `  - ${k}`).join('\n')}`);
process.exit(failed.length ? 1 : 0);
