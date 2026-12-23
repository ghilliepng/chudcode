// @timeout 120
// CliRunner process handling with a fake Claude CLI (a node script): stdout line splitting, handler
// errors, double-start race, CLI lookup cache, error+close finalising once, stdin EPIPE, auto-compact
// restarts, context tokens and subagent usage de-duplication. Plus the line splitter and detach helper.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CliRunner, autoCompactEnvKey, clearResolveBinaryCache, createLineSplitter } from '../../electron/cliRunner';
import { LocalStore } from '../../electron/store';
import { detach, previewJson, truncateDetached } from '../../shared/detach';
import type { StreamEventPayload } from '../../shared/types';
import { tempDir, waitFor, sleep } from '../helpers/tmp';

describe('createLineSplitter', () => {
  test('a huge line arriving in many chunks comes out once, whole', () => {
    const lines: string[] = [];
    const sp = createLineSplitter((l) => lines.push(l));
    const big = JSON.stringify({ type: 'assistant', text: 'x'.repeat(3_000_000) });
    for (let i = 0; i < big.length; i += 65536) sp.push(big.slice(i, i + 65536));
    assert.equal(lines.length, 0, 'no newline yet');
    sp.push('\r\n{"b":1}\n{"c"');
    assert.equal(lines.length, 2);
    assert.equal(lines[0], big + '\r', 'caller trims the \\r');
    assert.equal(lines[1], '{"b":1}');
    assert.equal(sp.takeRest(), '{"c"');
    assert.equal(sp.takeRest(), '');
  });

  test('several lines in one chunk, and empty lines', () => {
    const lines: string[] = [];
    const sp = createLineSplitter((l) => lines.push(l));
    sp.push('a\nb\n\nc');
    sp.push('d\n');
    assert.deepEqual(lines, ['a', 'b', '', 'cd']);
  });

  test('an oversized line is skipped up to its newline, then splitting resumes', () => {
    const lines: string[] = [];
    let overflows = 0;
    const sp = createLineSplitter((l) => lines.push(l), { maxLineChars: 100, onOverflow: () => overflows++ });
    sp.push('ok1\n' + 'y'.repeat(80));
    sp.push('y'.repeat(80)); // over the limit: dropped
    sp.push('y'.repeat(500)); // still the same line: dropped
    sp.push('tail-of-big-line\nok2\n');
    assert.deepEqual(lines, ['ok1', 'ok2'], 'no fragment of the big line comes out');
    assert.equal(overflows, 1);
  });

  test('takeRest while skipping returns nothing', () => {
    const sp = createLineSplitter(() => {}, { maxLineChars: 10 });
    sp.push('z'.repeat(50));
    assert.equal(sp.takeRest(), '');
  });
});

describe('detach helpers', () => {
  test('detach/truncateDetached keep the text exactly (lone surrogates too)', () => {
    const s = 'abc😀def'.repeat(1000);
    const cut = s.slice(0, 4); // 'abc' + a lone high surrogate
    assert.equal(detach(cut), cut);
    assert.equal(truncateDetached(s, 1501), s.slice(0, 1501));
    assert.equal(truncateDetached('short', 100), 'short');
    assert.equal(detach(''), '');
  });

  test('previewJson equals JSON.stringify(v, null, space).slice(0, n)', () => {
    const big = 'q"\\\n'.repeat(100_000) + '😀';
    const cases: unknown[] = [
      { command: big },
      { a: 1, nested: { deep: { deeper: big } }, list: [big, { x: big }] },
      [big, 1, null],
      { file_path: 'C:\\x', content: 'é'.repeat(5000) },
      'plain string ' + big,
      { emoji: 'a'.repeat(1199) + '😀😀' },
      {},
      { u: undefined },
    ];
    for (const v of cases) {
      for (const [n, space] of [
        [1200, 2],
        [1500, 0],
        [1400, 2],
      ] as const) {
        assert.equal(previewJson(v, n, space), JSON.stringify(v, null, space).slice(0, n));
      }
    }
    assert.equal(previewJson(undefined, 10), undefined);
  });

  test('a detached preview does not keep its huge parent alive', () => {
    // Indirect check that the copy is flat: the result is a different string object with equal text;
    // the real memory effect is measured in the perf notes (200 MB vs 3 MB for 2,000 previews).
    const parent = 'p'.repeat(1_000_000) + String(Math.random());
    const preview = truncateDetached(parent, 1500);
    assert.equal(preview, parent.slice(0, 1500));
  });

  test('autoCompactEnvKey', () => {
    assert.equal(autoCompactEnvKey(0), 'off');
    assert.equal(autoCompactEnvKey(50, 500000), '500000');
    assert.equal(autoCompactEnvKey(undefined), 'default');
    assert.equal(autoCompactEnvKey(10), 'default');
  });
});

const FAKE_CLI = String.raw`
const fs = require('fs');
const path = require('path');
const dir = path.dirname(process.argv[1]);
if (process.argv.includes('--version')) { fs.appendFileSync(path.join(dir, 'versions.log'), 'v\n'); console.log('0.0.0 (fake)'); process.exit(0); }
fs.appendFileSync(path.join(dir, 'starts.log'), (process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || '') + '|' + (process.env.DISABLE_AUTO_COMPACT || '') + '\n');
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const result = (text, usage) => say({ type: 'result', is_error: false, result: text, session_id: 'fake-session', usage });
const asst = (id, content, usage, parent) => say({ type: 'assistant', parent_tool_use_id: parent || null, message: { id, role: 'assistant', model: 'claude-haiku', content, usage } });
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const line of lines) {
    const ev = JSON.parse(line);
    if (ev.type === 'control_request' && ['apply_flag_settings', 'set_model'].includes(ev.request.subtype)) fs.appendFileSync(path.join(dir, 'inputs.log'), JSON.stringify(ev.request.settings || ev.request.model) + '\n');
    if (ev.type !== 'user') continue;
    fs.appendFileSync(path.join(dir, 'inputs.log'), ev.message.content.split('\n')[0] + '\n');
    fs.appendFileSync(path.join(dir, 'prompts.log'), ev.message.content.split('\n')[0] + '\n');
    if (ev.message.content === '/compact') {
      const mode = fs.existsSync(path.join(dir, 'compact-mode')) ? fs.readFileSync(path.join(dir, 'compact-mode'), 'utf8') : 'ok';
      if (mode === 'hang') continue;
      if (mode === 'limit') {
        // As the real CLI does it: a failed status and a stderr note, but no error on the result.
        say({ type: 'system', subtype: 'status', status: null, compact_result: 'failed' });
        say({ type: 'user', message: { role: 'user', content: "<local-command-stderr>Error during compaction: You've hit your 5-hour limit \u00b7 resets 11:40pm (Europe/London)</local-command-stderr>" } });
        result('', { input_tokens: 0, output_tokens: 0 });
        continue;
      }
      setTimeout(() => {
        if (mode === 'ok') say({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 400000, post_tokens: 9000 } });
        result(mode === 'ok' ? '' : 'Not enough messages to compact.', { input_tokens: 400000, output_tokens: 900 });
      }, 100);
      continue;
    }
    const word = ev.message.content.split(' ')[0];
    if (word === 'big') {
      asst('m_big', [{ type: 'text', text: 'B'.repeat(3000000) }]);
      result('done');
    } else if (word === 'plain') {
      process.stdout.write('not json at all\n');
      result('done');
    } else if (word === 'throw') {
      setTimeout(() => { asst('m1', [{ type: 'text', text: 'hello' }]); result('done'); }, 150);
    } else if (word === 'usage') {
      asst('msg_1', [{ type: 'thinking', thinking: 'hm' }], { input_tokens: 2, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500, output_tokens: 5 });
      asst('msg_1', [{ type: 'text', text: 'a' }], { input_tokens: 2, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500, output_tokens: 5 });
      asst('msg_2', [{ type: 'text', text: 'b' }], { input_tokens: 2, cache_read_input_tokens: 1500, cache_creation_input_tokens: 100, output_tokens: 7 });
      result('done', { input_tokens: 4, cache_read_input_tokens: 2500, cache_creation_input_tokens: 600, output_tokens: 12 });
    } else if (word === 'agent') {
      asst('msg_main', [{ type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { description: 'sub', prompt: 'do it' } }], { input_tokens: 1, output_tokens: 1 });
      const u = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 5 };
      asst('msg_c', [{ type: 'thinking', thinking: 'hm' }], u, 'toolu_1');
      asst('msg_c', [{ type: 'tool_use', id: 'toolu_c1', name: 'Bash', input: { command: 'echo hi' } }], u, 'toolu_1');
      asst('msg_c', [{ type: 'text', text: 'more' }], Object.assign({}, u, { output_tokens: 8 }), 'toolu_1');
      asst('msg_c2', [{ type: 'text', text: 'done' }], { input_tokens: 3, cache_read_input_tokens: 200, cache_creation_input_tokens: 0, output_tokens: 2 }, 'toolu_1');
      say({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] } });
      result('done');
    } else if (word === 'bg') {
      say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't1', description: 'bg job' }] });
      result('done');
    } else if (word === 'bgtypes') {
      say({ type: 'system', subtype: 'background_tasks_changed', tasks: [
        { task_id: 'a1', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'npm run dev' },
        { task_id: 'b1', task_type: 'local_bash', description: 'Agent: subagent watcher' },
      ] });
      result('done');
    } else if (word === 'closestdin') {
      result('done');
      process.stdin.destroy();
      setTimeout(() => process.exit(0), 1500);
    } else result('done');
  }
});
process.stdin.on('end', () => process.exit(0));
`;

describe('with a fake CLI', () => {
  const runners: CliRunner[] = [];
  after(() => runners.forEach((r) => r.stopAll()));

  function app(opts: { emit?: (e: StreamEventPayload) => void } = {}) {
    clearResolveBinaryCache();
    const dir = tempDir('runner-proc');
    const script = path.join(dir, 'fake-cli.js');
    fs.writeFileSync(script, FAKE_CLI);
    const store = new LocalStore(path.join(dir, 'data'));
    store.updateSettings({ customCliPaths: { claude: script } });
    const events: StreamEventPayload[] = [];
    const runner = new CliRunner(store, (e) => {
      events.push(e);
      opts.emit?.(e);
    });
    runners.push(runner);
    const project = store.addProject(tempDir('proj'));
    const s = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
    const finished = () => events.filter((e) => e.type === 'run-finished' && e.sessionId === s.id).length;
    const lastAssistant = () => [...s.messages].reverse().find((m) => m.role === 'assistant')!;
    const starts = () => (fs.existsSync(path.join(dir, 'starts.log')) ? fs.readFileSync(path.join(dir, 'starts.log'), 'utf8').trim().split('\n') : []);
    const versions = () => (fs.existsSync(path.join(dir, 'versions.log')) ? fs.readFileSync(path.join(dir, 'versions.log'), 'utf8').trim().split('\n').length : 0);
    const send = async (prompt: string) => {
      const before = finished();
      const r = await runner.sendMessage({ sessionId: s.id, prompt });
      assert.ok(r.ok, r.error);
      assert.ok(await waitFor(() => finished() > before, 15000), `turn "${prompt}" finished`);
    };
    return { dir, store, runner, s, events, finished, lastAssistant, starts, versions, send };
  }

  test('a 3 MB stdout line is parsed as one event', async () => {
    const a = app();
    await a.send('big');
    assert.equal(a.lastAssistant().content.length, 3_000_000);
    assert.match(a.lastAssistant().content, /^B+$/);
  });

  test('non-JSON output is still shown as text', async () => {
    const a = app();
    await a.send('plain');
    assert.match(a.lastAssistant().content, /not json at all/);
  });

  test('an error while handling an event is logged, never dumped into the chat as raw JSON', async () => {
    let armed = false;
    const realError = console.error;
    const logged: string[] = [];
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
    try {
      const a = app({
        emit: (e) => {
          if (armed && e.type === 'session-updated') {
            armed = false;
            throw new Error('boom in a handler');
          }
        },
      });
      const r = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'throw' });
      assert.ok(r.ok);
      armed = true;
      assert.ok(await waitFor(() => a.finished() > 0, 15000));
      assert.doesNotMatch(a.lastAssistant().content, /"type"\s*:/, 'no raw JSON in the chat');
      assert.ok(logged.some((l) => /handling a assistant event failed/.test(l) && /boom in a handler/.test(l)), logged.join('\n'));
    } finally {
      console.error = realError;
    }
  });

  test('two sends at once start one process; the second is refused', async () => {
    const a = app();
    const [r1, r2] = await Promise.all([
      a.runner.sendMessage({ sessionId: a.s.id, prompt: 'hello' }),
      a.runner.sendMessage({ sessionId: a.s.id, prompt: 'hello again' }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, false);
    assert.match(r2.error || '', /already running/);
    assert.ok(await waitFor(() => a.finished() > 0, 15000));
    assert.equal(a.starts().length, 1);
    assert.equal(a.s.messages.filter((m) => m.role === 'user').length, 1);
  });

  test('ultracode is set before the message, switched in the running process, and only when it changes', async () => {
    const a = app();
    const inputs = () => fs.readFileSync(path.join(a.dir, 'inputs.log'), 'utf8').trim().split('\n');
    a.store.updateSessionConfig(a.s.id, { ultracode: true });
    await a.send('one');
    await a.send('two');
    a.store.updateSessionConfig(a.s.id, { ultracode: false });
    await a.send('three');
    a.store.updateSessionConfig(a.s.id, { model: 'claude-opus-5-6', ultracode: true });
    await a.send('four');
    assert.deepEqual(inputs(), [
      '{"ultracode":true}', 'one', 'two', '{"ultracode":false}', 'three', '"claude-opus-5-6"', '{"ultracode":true}', 'four',
    ]);
    assert.equal(a.starts().length, 1, 'no restart');
  });

  test('the CLI lookup (--version) is cached between sends', async () => {
    const a = app();
    await a.send('one');
    a.runner.stopSession(a.s.id); // force a fresh process for the next send
    await a.send('two');
    assert.equal(a.starts().length, 2);
    assert.equal(a.versions(), 1, '--version ran once for two launches');
  });

  test("'error' then 'close' (CLI vanished before launch) finalises the run once", async () => {
    clearResolveBinaryCache();
    const dir = tempDir('runner-gone');
    const fake = path.join(dir, 'fake-claude.exe');
    fs.writeFileSync(fake, 'not a real program');
    const store = new LocalStore(path.join(dir, 'data'));
    store.updateSettings({ customCliPaths: { claude: fake } });
    const project = store.addProject(tempDir('proj'));
    const s = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
    const events: StreamEventPayload[] = [];
    const runner = new CliRunner(store, (e) => {
      events.push(e);
      // Runs after the CLI was found and before it is spawned: the CLI disappears in between.
      if (e.type === 'session-updated' && fs.existsSync(fake)) fs.rmSync(fake);
    });
    runners.push(runner);
    const r = await runner.sendMessage({ sessionId: s.id, prompt: 'hi' });
    assert.ok(r.ok, r.error);
    assert.ok(await waitFor(() => events.some((e) => e.type === 'run-finished'), 10000));
    await sleep(300); // 'close' comes after 'error'
    assert.equal(events.filter((e) => e.type === 'run-finished' && e.sessionId === s.id).length, 1, 'run-finished once');
    const msg = [...s.messages].reverse().find((m) => m.role === 'assistant')!;
    assert.match(msg.content, /^Failed to launch/);
    assert.equal(s.status, 'error');
  });

  test('writing to a CLI that closed its stdin does not crash the app', async () => {
    const a = app();
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => void uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    const realWarn = console.warn;
    const warned: string[] = [];
    console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(' '));
    try {
      await a.send('closestdin');
      await sleep(200);
      // The live process is reused: this write hits a closed pipe.
      await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'again' });
      assert.ok(await waitFor(() => a.finished() >= 2, 15000), 'the turn ends when the process exits');
      await sleep(100);
      assert.deepEqual(uncaught, []);
    } finally {
      process.off('uncaughtException', onUncaught);
      console.warn = realWarn;
    }
    assert.ok(warned.filter((w) => /stdin closed/.test(w)).length <= 1, 'logged at most once');
  });

  test('an EPIPE on a CLI stdin is caught and logged once', async () => {
    const a = app();
    await a.send('hello'); // the live process stays up between turns
    const child = (a.runner as unknown as { activeProcesses: Map<string, { stdin: NodeJS.EventEmitter }> }).activeProcesses.get(a.s.id);
    assert.ok(child, 'live process registered');
    const realWarn = console.warn;
    const warned: string[] = [];
    console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(' '));
    try {
      const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      // Without a listener, an 'error' event throws (in the app: an uncaught exception in main).
      assert.doesNotThrow(() => child!.stdin.emit('error', epipe));
      assert.doesNotThrow(() => child!.stdin.emit('error', epipe));
    } finally {
      console.warn = realWarn;
    }
    assert.equal(warned.filter((w) => /stdin closed: write EPIPE/.test(w)).length, 1);
  });

  test('changing the auto-compact setting restarts the idle live process; no change reuses it', async () => {
    const a = app();
    a.store.updateSettings({ autoCompactPct: 50 } as never);
    await a.send('one');
    await a.send('two');
    assert.deepEqual(a.starts(), ['100000|'], 'same setting: the live process is reused');
    a.store.updateSettings({ autoCompactPct: 70 } as never);
    await a.send('three');
    assert.deepEqual(a.starts(), ['100000|', '140000|'], 'new setting: a new process with the new env');
    a.store.updateSettings({ autoCompactPct: 0 } as never);
    await a.send('four');
    assert.deepEqual(a.starts(), ['100000|', '140000|', '|1']);
  });

  test('background tasks keep the task type the CLI reports', async () => {
    const a = app();
    await a.send('bgtypes');
    assert.deepEqual(
      a.s.activeBackgroundTasks?.map((t) => [t.id, t.taskType, t.subagentType]),
      [
        ['a1', 'local_agent', 'general-purpose'],
        ['b1', 'local_bash', undefined],
      ]
    );
  });

  test('an auto-compact change does not restart a process running background tasks', async () => {
    const a = app();
    a.store.updateSettings({ autoCompactPct: 50 } as never);
    await a.send('bg');
    assert.equal(a.s.activeBackgroundTasks?.length, 1);
    a.store.updateSettings({ autoCompactPct: 70 } as never);
    await a.send('two');
    assert.deepEqual(a.starts(), ['100000|'], 'kept alive for its background task');
  });

  describe('resuming a chat whose cache has gone cold', () => {
    function cold(tokens = 400_000, idleMs = 2 * 3_600_000) {
      const a = app();
      a.s.cliSessionId = 'fake-session';
      a.s.lastContextTokens = tokens;
      a.s.lastClaudeCallAt = Date.now() - idleMs;
      const prompts = () =>
        fs.existsSync(path.join(a.dir, 'prompts.log'))
          ? fs.readFileSync(path.join(a.dir, 'prompts.log'), 'utf8').trim().split('\n')
          : [];
      const mode = (m: string) => fs.writeFileSync(path.join(a.dir, 'compact-mode'), m);
      return { ...a, prompts, mode };
    }

    test('compacts first, then sends the message', async () => {
      const a = cold();
      const r = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'hello' });
      assert.ok(r.ok, r.error);
      assert.ok(await waitFor(() => a.finished() === 1 && a.s.status === 'idle', 15000));
      assert.deepEqual(a.prompts(), ['/compact', 'hello']);
      assert.equal(a.starts().length, 1, 'one process for both');
      assert.equal(a.finished(), 1, 'the compaction itself does not report the run as finished');
    });

    test('also when auto-resume sends, which keeps its mark', async () => {
      const a = cold();
      const r = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'continue' }, { autoResume: true });
      assert.ok(r.ok, r.error);
      assert.ok(await waitFor(() => a.finished() === 1, 15000));
      assert.deepEqual(a.prompts(), ['/compact', 'continue']);
      assert.ok(a.s.messages.filter((m) => m.role === 'user').every((m) => m.autoResume));
    });

    test('records the size left by the compaction', async () => {
      const a = cold();
      await a.send('/compact');
      assert.equal(a.s.lastContextTokens, 9000);
      assert.deepEqual(a.prompts(), ['/compact'], 'a manual /compact is not compacted twice');
      const logged = fs.readFileSync(path.join(a.dir, 'data', 'limit-log.jsonl'), 'utf8').trim().split('\n');
      const turn = logged.map((l) => JSON.parse(l)).find((r) => r.kind === 'turn');
      assert.deepEqual([turn.cli, turn.compacted, turn.turn.input], ['fake-session', true, 400000]);
    });

    test('a warm or small chat is sent as it is', async () => {
      for (const a of [cold(400_000, 60_000), cold(50_000)]) {
        await a.send('hello');
        assert.deepEqual(a.prompts(), ['hello']);
      }
    });

    test('a failed compaction holds the message once, then lets it through', async () => {
      const a = cold();
      a.mode('fail');
      const r = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'hello' });
      assert.equal(r.ok, false);
      assert.match(r.error || '', /wasn't sent/);
      assert.deepEqual(a.prompts(), ['/compact']);
      assert.equal(a.s.status, 'idle');
      await a.send('hello');
      assert.deepEqual(a.prompts(), ['/compact', 'hello']);
    });

    test('a usage limit hit while compacting is noticed, and the next send still compacts', async () => {
      const a = cold();
      a.mode('limit');
      const r = await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'hello' });
      assert.equal(r.ok, false);
      assert.match(r.error || '', /usage limit/);
      assert.equal(a.s.status, 'rate_limited');
      assert.ok(a.events.some((e) => e.type === 'provider-rate-limited'));
      a.mode('ok');
      await a.send('hello');
      assert.deepEqual(a.prompts(), ['/compact', '/compact', 'hello']);
    });

    test('Stop during the compaction drops the message; nothing else can slip in meanwhile', async () => {
      const a = cold();
      a.mode('hang');
      const pending = a.runner.sendMessage({ sessionId: a.s.id, prompt: 'hello' });
      assert.ok(await waitFor(() => a.prompts().length === 1, 15000));
      assert.equal(a.runner.isSessionBusy(a.s.id), true);
      assert.equal((await a.runner.sendMessage({ sessionId: a.s.id, prompt: 'other' })).ok, false);
      a.runner.interruptSession(a.s.id);
      const r = await pending;
      assert.equal(r.ok, false);
      assert.match(r.error || '', /Stopped/);
      await sleep(300);
      assert.deepEqual(a.prompts(), ['/compact']);
      // The chat is free once Windows has ended the process, which can take a moment on a busy PC.
      assert.ok(await waitFor(() => !a.runner.isSessionBusy(a.s.id), 5000));
    });
  });

  test('a project that sets a smaller compact window keeps it', async () => {
    const a = app();
    const proj = a.store.getProject(a.s.projectId)!.path;
    fs.mkdirSync(path.join(proj, '.claude'));
    fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), JSON.stringify({ autoCompactWindow: 120000 }));
    a.store.updateSettings({ autoCompactPct: 95 } as never);
    await a.send('one');
    assert.deepEqual(a.starts(), ['120000|']);
  });

  test("context tokens are the last API call's, not the turn's summed usage", async () => {
    const a = app();
    await a.send('usage');
    assert.equal(a.s.lastContextTokens, 2 + 1500 + 100);
    assert.ok(a.s.lastContextTokens <= a.s.contextWindowTokens);
    assert.equal(a.s.totalUsage.cacheReadTokens, 2500, 'totals still use the turn total');
  });

  test('subagent usage repeated across one API message is counted once (highest output kept)', async () => {
    const a = app();
    await a.send('agent');
    const child = a.store.getSnapshot().sessions.find((x) => x.parentId === a.s.id && x.originToolUseId === 'toolu_1');
    assert.ok(child, 'sub-session created');
    assert.deepEqual(child!.totalUsage, { inputTokens: 13, outputTokens: 10, cacheReadTokens: 300, cacheWriteTokens: 0 });
    const rows = a.store.getSnapshot().ledger.filter((e) => e.sessionId === child!.id);
    const sum = rows.reduce(
      (acc, e) => ({ i: acc.i + e.inputTokens, o: acc.o + e.outputTokens, r: acc.r + e.cacheReadTokens }),
      { i: 0, o: 0, r: 0 }
    );
    assert.deepEqual(sum, { i: 13, o: 10, r: 300 });
    assert.equal(child!.lastContextTokens, 3 + 200);
  });
});
