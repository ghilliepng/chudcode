// @timeout 240
// A stream-json `interrupt` with spare_background_tasks must end the running turn but leave
// background shell commands and background agents alive (this is what the Stop button sends).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolveCliLaunch } from '../../electron/cliRunner';
import { tempDir } from '../helpers/tmp';
import { checker, sleep, waitFor } from '../helpers/live';

type Ev = Record<string, any>;

test('interrupt spares background tasks', async (t) => {
  const check = checker(t);
  const launch = resolveCliLaunch('claude');
  assert.ok(launch && !('error' in launch), 'claude CLI on PATH');
  const child = spawn(
    launch.exe,
    [
      ...launch.prefixArgs,
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--model', 'haiku',
      '--allowedTools', 'Bash(ping -n 40 127.0.0.1)', 'Bash(ping -n 35 127.0.0.1)', 'Agent',
    ],
    { cwd: tempDir('interrupt'), windowsHide: true }
  );
  t.after(() => {
    child.stdin.end();
    child.kill();
  });

  const events: Ev[] = [];
  /** task id -> type and latest status */
  const tasks = new Map<string, { type: string; status: string }>();
  let running: string[] = [];
  let buffer = '';
  child.stdout.on('data', (d) => {
    buffer += d;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop()!;
    for (const line of lines) {
      let e: Ev;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      events.push(e);
      if (e.type !== 'system') continue;
      if (e.subtype === 'task_started') tasks.set(e.task_id, { type: e.task_type, status: 'running' });
      const status = e.subtype === 'task_updated' ? e.patch?.status : e.subtype === 'task_notification' ? e.status : undefined;
      if (status && tasks.has(e.task_id)) tasks.get(e.task_id)!.status = status;
      if (e.subtype === 'background_tasks_changed') running = (e.tasks as Ev[]).map((x) => x.task_id || x.id);
    }
  });
  const send = (o: unknown) => child.stdin.write(`${JSON.stringify(o)}\n`);
  const say = (content: string) => send({ type: 'user', message: { role: 'user', content } });
  const results = () => events.filter((e) => e.type === 'result');
  const summary = () => [...tasks.values()].map((x) => `${x.type}:${x.status}`).join(', ');

  say(
    'Do two things, then reply only STARTED: (1) use the Bash tool with run_in_background true to run exactly: ping -n 40 127.0.0.1 ; ' +
      '(2) launch a background Agent (run_in_background true, model haiku) whose task is: "Use the Bash tool in the foreground to run exactly: ping -n 35 127.0.0.1 ; then reply DONE." Do not wait for either.'
  );
  await check(await waitFor(() => results().length >= 1, 60_000, 200), 'first turn finished');
  await check(await waitFor(() => running.length >= 2, 10_000, 100), `two background tasks running (${summary()})`);
  const background = [...running];
  const types = background.map((id) => tasks.get(id)?.type || '?');
  await check(types.some((x) => /bash|shell/i.test(x)) && types.some((x) => /agent/i.test(x)), `one shell and one agent: ${types.join(', ')}`);

  const mark = events.length;
  const turnsBefore = results().length;
  say('Write a 1500 word story about a lighthouse.');
  const streaming = () =>
    events.slice(mark).some((e) => e.type === 'stream_event' && !e.parent_tool_use_id && e.event?.delta?.type === 'text_delta');
  await check(await waitFor(streaming, 30_000, 100), 'story turn is streaming');
  await sleep(1000);
  await check(results().length === turnsBefore, 'story turn still running at the moment of the interrupt');
  const interruptedAt = Date.now();
  send({ type: 'control_request', request_id: 'int1', request: { subtype: 'interrupt', spare_background_tasks: true } });
  const reply = () => events.find((e) => e.type === 'control_response' && e.response?.request_id === 'int1');
  await check(await waitFor(() => !!reply(), 10_000, 100), 'interrupt answered');
  await check(reply()?.response?.subtype === 'success', `control_response: ${reply()?.response?.subtype}`);
  await check(await waitFor(() => results().length > turnsBefore, 10_000, 100), `turn ended ${Date.now() - interruptedAt}ms after the interrupt`);
  await check(results()[turnsBefore]?.subtype !== 'success', `interrupted turn result: ${results()[turnsBefore]?.subtype}`);

  await sleep(4000);
  await check(
    background.every((id) => tasks.get(id)?.status === 'running' && running.includes(id)),
    `both background tasks still running 4 s later (${summary()})`
  );
  await check(child.exitCode === null, 'CLI process still alive');
  await waitFor(() => background.every((id) => tasks.get(id)?.status !== 'running'), 90_000, 500);
  await check(background.every((id) => tasks.get(id)?.status === 'completed'), `both tasks ran to completion (${summary()})`);
});
