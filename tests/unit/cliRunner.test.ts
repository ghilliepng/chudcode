// CLI launch resolution (never through cmd.exe), argv value validation, permission-mode args and
// the live get_usage request. Nothing is spawned.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CHUD_CLAUDE_SYSTEM_PROMPT,
  CHUD_DISPLAY_NOTE,
  CliRunner,
  antigravityStandingNoteText,
  resolveCliLaunch,
  safeCliValue,
  type CliLaunch,
} from '../../electron/cliRunner';
import { DOT_SESSION_POLICY } from '../../shared/dotMessage';
import { LocalStore } from '../../electron/store';
import type { Session } from '../../shared/types';
import { tempDir } from '../helpers/tmp';

const winOnly = { skip: process.platform !== 'win32' ? 'Windows batch wrappers' : false };

function put(file: string, body = ''): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}
const npmShim = (entry: string) =>
  `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%_prog%"  "%dp0%\\${entry}" %*\r\n`;

function launched(r: ReturnType<typeof resolveCliLaunch>): CliLaunch {
  assert.ok(r && !('error' in r), `expected a launch, got ${JSON.stringify(r)}`);
  assert.doesNotMatch(path.basename(r.exe), /^cmd(\.exe)?$/i, 'never launches through cmd.exe');
  assert.doesNotMatch(r.exe, /\.(cmd|bat)$/i);
  return r;
}
function refused(r: ReturnType<typeof resolveCliLaunch>): string {
  assert.ok(r && 'error' in r, `expected a refusal, got ${JSON.stringify(r)}`);
  return r.error;
}

function withPath<T>(value: string, fn: () => T): T {
  const old = process.env.PATH;
  process.env.PATH = value;
  try {
    return fn();
  } finally {
    process.env.PATH = old;
  }
}

describe('resolveCliLaunch', () => {
  test('npm .cmd shim becomes node <entry.js>', winOnly, () => {
    const dir = tempDir('npm');
    const entry = put(path.join(dir, 'node_modules', '@scope', 'pkg', 'cli.js'), '');
    const shim = put(path.join(dir, 'claude.cmd'), npmShim('node_modules\\@scope\\pkg\\cli.js'));
    const r = launched(resolveCliLaunch(shim));
    assert.match(path.basename(r.exe), /^node\.exe$/i);
    assert.deepEqual(r.prefixArgs, [entry]);
  });

  test('quoted custom path is accepted and a node.exe next to the shim is preferred', winOnly, () => {
    const dir = tempDir('npm-local');
    put(path.join(dir, 'node_modules', 'pkg', 'cli.mjs'));
    const node = put(path.join(dir, 'node.exe'));
    const shim = put(path.join(dir, 'tool.cmd'), npmShim('node_modules\\pkg\\cli.mjs'));
    assert.equal(launched(resolveCliLaunch(`"${shim}"`)).exe, node);
  });

  test('qwen.cmd resolves to its known entry script', winOnly, () => {
    const dir = tempDir('qwen');
    const entry = put(path.join(dir, 'node_modules', '@qwen-code', 'qwen-code', 'cli-entry.js'));
    const shim = put(path.join(dir, 'qwen.cmd'), '@echo anything\r\n');
    assert.deepEqual(launched(resolveCliLaunch(shim)).prefixArgs, [entry]);
  });

  test('unknown .cmd and .bat wrappers are refused', winOnly, () => {
    const dir = tempDir('bad');
    for (const name of ['evil.cmd', 'should-not-run.bat', 'UPPER.CMD']) {
      assert.match(refused(resolveCliLaunch(put(path.join(dir, name), '@echo off\r\ncalc.exe %*\r\n'))), /batch wrapper/);
    }
  });

  test('a shim cannot point outside its own folder', winOnly, () => {
    const root = tempDir('escape');
    put(path.join(root, 'outside.js'));
    const dir = path.join(root, 'bin');
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    const shim = put(path.join(dir, 'x.cmd'), npmShim('node_modules\\..\\..\\outside.js'));
    refused(resolveCliLaunch(shim));
  });

  test('shim pointing at a missing script, or an oversized file, is refused', winOnly, () => {
    const dir = tempDir('missing');
    refused(resolveCliLaunch(put(path.join(dir, 'a.cmd'), npmShim('node_modules\\nope\\cli.js'))));
    put(path.join(dir, 'node_modules', 'p', 'c.js'));
    refused(resolveCliLaunch(put(path.join(dir, 'b.cmd'), npmShim('node_modules\\p\\c.js') + 'rem x\r\n'.repeat(4000))));
  });

  test('.js entry runs through node; an .exe runs directly', () => {
    const dir = tempDir('direct');
    const js = put(path.join(dir, 'entry.js'));
    assert.deepEqual(launched(resolveCliLaunch(js)).prefixArgs, [js]);
    const exe = put(path.join(dir, 'tool.exe'));
    assert.deepEqual(resolveCliLaunch(exe), { exe, prefixArgs: [] });
  });

  test('bare names resolve only through absolute PATH entries, never the current folder', () => {
    const dir = tempDir('pathlookup');
    const name = process.platform === 'win32' ? 'chudfake.exe' : 'chudfake';
    const exe = put(path.join(dir, name));
    const oldCwd = process.cwd();
    process.chdir(dir);
    try {
      assert.equal(withPath('.', () => resolveCliLaunch('chudfake')), null);
      assert.equal(withPath('', () => resolveCliLaunch('chudfake')), null);
      assert.equal(launched(withPath(dir, () => resolveCliLaunch('chudfake'))).exe.toLowerCase(), exe.toLowerCase());
    } finally {
      process.chdir(oldCwd);
    }
  });

  test('relative paths with separators and empty input resolve to nothing', () => {
    assert.equal(resolveCliLaunch(`.${path.sep}claude.exe`), null);
    assert.equal(resolveCliLaunch(`bin${path.sep}claude`), null);
    assert.equal(resolveCliLaunch('   '), null);
  });

  for (const name of ['claude', 'qwen', 'agy']) {
    test(`installed ${name} resolves to a direct launch`, (t) => {
      const r = resolveCliLaunch(name);
      if (!r) return t.skip(`${name} is not on PATH`);
      launched(r);
    });
  }
});

describe('safeCliValue', () => {
  test('accepts real model, effort and id shapes', () => {
    for (const v of ['haiku', 'claude-opus-5-5[1m]', 'qwen3:27b-q6_K', 'hf.co/org/model:Q6', 'xhigh', 'a@b+c=d~e']) {
      assert.equal(safeCliValue(v), v);
    }
    assert.equal(safeCliValue('  haiku  '), 'haiku');
  });

  test('rejects anything that could be a flag or carries spaces, quotes or control characters', () => {
    for (const v of ['--yolo', '-m', ' --dangerously-skip-permissions', 'a b', 'a"b', "a'b", 'a;b', 'a&b', 'a|b', 'a\nb', 'a\u0000b', '', '   ', '.hidden', '/etc', 42, null, undefined, {}]) {
      assert.equal(safeCliValue(v), undefined, JSON.stringify(v));
    }
    assert.equal(safeCliValue('a'.repeat(201)), undefined);
    assert.equal(safeCliValue('a'.repeat(33), 32), undefined);
  });
});

describe('CLI argv', () => {
  const store = new LocalStore(tempDir('data'));
  const runner = new CliRunner(store, () => {});
  after(() => runner.stopAll());
  const build = (over: Partial<Session>, prompt = 'hello'): string[] =>
    (runner as unknown as { buildCliArgs: (s: Session, p: string) => string[] }).buildCliArgs(
      { id: 's', provider: 'claude', model: 'haiku', effort: 'low', permissionMode: 'auto', messages: [], ...over } as Session,
      prompt
    );
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

  test('antigravity argv is never built (headless `agy -p` is forbidden)', () => {
    for (const permissionMode of ['auto', 'plan', 'manual', 'acceptEdits'] as const) {
      assert.throws(() => build({ provider: 'antigravity', permissionMode }), /agy acp only/);
    }
  });

  test('Claude gets display note and authenticated Dot session policy in --append-system-prompt across fresh, resumed, and forked runs', () => {
    for (const over of [{}, { cliSessionId: 'resumed-123' }, { forkFromCliSessionId: 'forked-456' }]) {
      const args = build(over);
      assert.equal(args.filter((a) => a === '--append-system-prompt').length, 1);
      assert.equal(flag(args, '--append-system-prompt'), CHUD_CLAUDE_SYSTEM_PROMPT);
    }
    assert.ok(CHUD_CLAUDE_SYSTEM_PROMPT.includes(CHUD_DISPLAY_NOTE));
    assert.ok(CHUD_CLAUDE_SYSTEM_PROMPT.includes(DOT_SESSION_POLICY));
    assert.match(CHUD_DISPLAY_NOTE, /_before.*_after/);
  });

  test('Antigravity standing note establishes Dot session policy once (with or without Gaming Mode heavy notes)', () => {
    const plain = antigravityStandingNoteText();
    assert.match(plain, /^\[Note from Chud Code:/);
    assert.ok(plain.includes(DOT_SESSION_POLICY));
    assert.doesNotMatch(plain, /chud-heavy/);

    const withHeavy = antigravityStandingNoteText(['Soak.ps1']);
    assert.ok(withHeavy.includes(DOT_SESSION_POLICY));
    assert.match(withHeavy, /chud-heavy run --kind build -- /);
    assert.match(withHeavy, /Soak\.ps1/);
  });

  test('Claude permission modes map one-to-one, anything else falls back to auto', () => {
    for (const [mode, expected] of [
      ['plan', 'plan'],
      ['acceptEdits', 'acceptEdits'],
      ['manual', 'manual'],
      ['auto', 'auto'],
      ['bypassPermissions', 'auto'],
      ['--dangerously-skip-permissions', 'auto'],
      [undefined, 'auto'],
    ] as const) {
      const args = build({ permissionMode: mode as Session['permissionMode'] });
      assert.equal(flag(args, '--permission-mode'), expected, String(mode));
      assert.equal(args.filter((a) => a === '--permission-mode').length, 1);
      const nonPromptArgs = args.filter((_, i) => args[i - 1] !== '--append-system-prompt');
      assert.ok(!nonPromptArgs.some((a) => /dangerously|bypass/i.test(a)));
    }
  });

  test('Claude runs stream-json with the host permission prompt, prompt not on argv', () => {
    const args = build({}, 'SECRET PROMPT');
    assert.equal(flag(args, '--input-format'), 'stream-json');
    assert.equal(flag(args, '--permission-prompt-tool'), 'stdio');
    assert.ok(!args.includes('SECRET PROMPT'));
  });

  test('stored model / effort / resume ids that look like flags or paths are dropped', () => {
    const args = build({ model: '--yolo', effort: '--x' as Session['effort'], cliSessionId: '../../evil', forkFromCliSessionId: '--resume' });
    for (const a of ['--model', '--effort', '--resume', '--yolo', '--x', '../../evil']) assert.ok(!args.includes(a), a);
  });

  test('valid resume and fork ids are passed', () => {
    assert.equal(flag(build({ cliSessionId: 'abc-123' }), '--resume'), 'abc-123');
    const forked = build({ forkFromCliSessionId: 'abc-123' });
    assert.equal(flag(forked, '--resume'), 'abc-123');
    assert.ok(forked.includes('--fork-session'));
  });

  test('Qwen "manual" never means yolo; its prompt goes over stdin', () => {
    const args = build({ provider: 'ollama', model: 'qwen3:27b', permissionMode: 'manual' }, 'SECRET PROMPT');
    assert.equal(flag(args, '--approval-mode'), 'default');
    assert.ok(!args.includes('SECRET PROMPT'));
    assert.equal(flag(build({ provider: 'ollama', permissionMode: 'plan' }), '--approval-mode'), 'plan');
  });

  test('a Gemini CLI prompt starting with "-" cannot become a flag', () => {
    assert.equal(flag(build({ provider: 'gemini' }, '--yolo'), '-p'), ' --yolo');
  });

  test('sendMessage refuses unsafe inline overrides before anything runs', async () => {
    const project = store.addProject(tempDir('proj'));
    const s = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
    const send = (over: Record<string, unknown>) => runner.sendMessage({ sessionId: s.id, prompt: 'x', ...over } as never);
    assert.match((await send({ model: '--yolo' })).error || '', /Invalid model/);
    assert.match((await send({ effort: '-x' })).error || '', /Invalid effort/);
    assert.match((await send({ permissionMode: 'bypassPermissions' })).error || '', /Invalid permission mode/);
    assert.match((await send({ provider: 'evil' })).error || '', /Unknown provider/);
    assert.equal(store.getSession(s.id)!.model, 'haiku');
    assert.equal(store.getSession(s.id)!.messages.length, 0);
  });
});

describe('requestLiveClaudeUsage (fake live processes)', () => {
  const runner = new CliRunner(new LocalStore(tempDir('data-usage')), () => {});
  const inner = runner as unknown as {
    liveClaude: Map<string, unknown>;
    pendingControl: Map<string, { resolve: (v: unknown) => void; timer: NodeJS.Timeout }>;
  };
  const asked: string[] = [];
  const fake = (id: string, opts: { busy?: boolean; bg?: boolean; exited?: boolean; reply?: unknown }) => ({
    child: { exitCode: opts.exited ? 0 : null },
    isTurnActive: () => !!opts.busy,
    hasBackgroundTasks: () => !!opts.bg,
    sendControlWithId: (requestId: string, request: { subtype: string }) => {
      asked.push(`${id}:${request.subtype}`);
      if (opts.reply !== undefined) {
        queueMicrotask(() => {
          const p = inner.pendingControl.get(requestId)!;
          inner.pendingControl.delete(requestId);
          clearTimeout(p.timer);
          p.resolve(opts.reply);
        });
      }
      return true;
    },
  });
  const use = (handles: Record<string, ReturnType<typeof fake>>) => {
    asked.length = 0;
    inner.liveClaude.clear();
    for (const [k, v] of Object.entries(handles)) inner.liveClaude.set(k, v);
  };
  const limits = { five_hour: { utilization: 1 } };

  test('asks only idle processes and returns rate_limits', async () => {
    use({
      busy: fake('busy', { busy: true }),
      bg: fake('bg', { bg: true }),
      dead: fake('dead', { exited: true }),
      idle: fake('idle', { reply: { rate_limits: limits } }),
    });
    assert.deepEqual(await runner.requestLiveClaudeUsage(500), limits);
    assert.deepEqual(asked, ['idle:get_usage']);
  });

  test('moves on when a reply lacks rate_limits, and returns null when none answers', async () => {
    use({ a: fake('a', { reply: {} }), b: fake('b', {}) });
    assert.equal(await runner.requestLiveClaudeUsage(50), null);
    assert.deepEqual(asked, ['a:get_usage', 'b:get_usage']);
    assert.equal(inner.pendingControl.size, 0, 'timed-out requests are forgotten');
  });

  test('no live process: null', async () => {
    use({});
    assert.equal(await runner.requestLiveClaudeUsage(50), null);
  });
});

describe('requestAiTitle (fake live process)', () => {
  const store = new LocalStore(tempDir('data-title'));
  const runner = new CliRunner(store, (ev) => events.push(ev.type));
  const events: string[] = [];
  const inner = runner as unknown as {
    liveClaude: Map<string, unknown>;
    pendingControl: Map<string, { resolve: (v: unknown) => void; timer: NodeJS.Timeout }>;
  };
  const sent: Array<Record<string, unknown>> = [];
  const live = (reply: unknown, opts: { exited?: boolean } = {}) => ({
    child: { exitCode: opts.exited ? 0 : null },
    isTurnActive: () => true, // titles are asked for mid-turn
    hasBackgroundTasks: () => false,
    sendControlWithId: (requestId: string, request: Record<string, unknown>) => {
      sent.push(request);
      if (reply !== undefined) {
        queueMicrotask(() => {
          const p = inner.pendingControl.get(requestId)!;
          inner.pendingControl.delete(requestId);
          clearTimeout(p.timer);
          p.resolve(reply);
        });
      }
      return true;
    },
  });
  const session = (title: string) => {
    const s = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku' });
    s.title = title;
    return s;
  };
  const req = { placeholder: 'fix the thing in the build that keeps…', description: 'fix the thing in the build that keeps failing' };

  test('replaces the placeholder with Claude\'s name and persists it to the transcript', async () => {
    const s = session(req.placeholder);
    sent.length = 0;
    events.length = 0;
    inner.liveClaude.set(s.id, live({ title: ' "Fix failing build step." ' }));
    assert.equal(await runner.requestAiTitle(s.id, req, 500), 'Fix failing build step');
    assert.equal(s.title, 'Fix failing build step');
    assert.equal(s.titleRenamed, undefined, 'an AI name is not a user rename');
    assert.deepEqual(sent, [{ subtype: 'generate_session_title', description: req.description, persist: true }]);
    assert.ok(events.includes('session-updated'));
  });

  test('a rename made while waiting wins', async () => {
    const s = session(req.placeholder);
    inner.liveClaude.set(s.id, live({ title: 'Claude name' }));
    store.renameSession(s.id, 'My name');
    assert.equal(await runner.requestAiTitle(s.id, req, 500), null);
    assert.equal(s.title, 'My name');

    const t = session('Set by a tool'); // title changed some other way
    inner.liveClaude.set(t.id, live({ title: 'Claude name' }));
    assert.equal(await runner.requestAiTitle(t.id, req, 500), null);
    assert.equal(t.title, 'Set by a tool');
  });

  test('no answer, an empty answer or no process keeps the placeholder', async () => {
    const s = session(req.placeholder);
    inner.liveClaude.set(s.id, live(undefined));
    assert.equal(await runner.requestAiTitle(s.id, req, 50), null);
    assert.equal(inner.pendingControl.size, 0, 'timed-out request forgotten');
    inner.liveClaude.set(s.id, live({ title: '   ' }));
    assert.equal(await runner.requestAiTitle(s.id, req, 500), null);
    inner.liveClaude.set(s.id, live({ title: 'x' }, { exited: true }));
    assert.equal(await runner.requestAiTitle(s.id, req, 500), null);
    inner.liveClaude.delete(s.id);
    assert.equal(await runner.requestAiTitle(s.id, req, 500), null);
    assert.equal(s.title, req.placeholder);
  });
});
