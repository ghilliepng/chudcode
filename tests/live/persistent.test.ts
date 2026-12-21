// @timeout 480
// Persistent Claude sessions with the real CliRunner + LocalStore and the real `claude` CLI (Haiku).
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { HAIKU, OTHER_HAIKU, checker, liveFixture, sleep } from '../helpers/live';

test('persistent Claude session', async (t) => {
  const check = checker(t);
  const f = liveFixture();
  const { store, runner, pid } = f;
  t.after(() => runner.stopAll());
  const projDir = path.join(f.root, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  const project = store.addProject(projDir);
  const sid = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku', permissionMode: 'auto' }).id;
  const text = () => f.lastAssistantText(sid);

  async function send(prompt: string, extra: Record<string, unknown> = {}) {
    const done = f.waitRunFinished(sid, 60_000);
    const res = await runner.sendMessage({ sessionId: sid, prompt, ...extra } as never);
    await check(res.ok, `send accepted ${res.error || ''}`);
    return done;
  }

  // 1. first turn spawns, process stays alive
  await check(await send('Reply with only the word ONE.'), 'turn 1 finished');
  await sleep(2500); // old code killed the process 2 s after the result
  const pid1 = pid(sid);
  await check(pid1, `process still alive after turn 1 (pid ${pid1})`);
  await check(/ONE/.test(text()), `turn 1 text: ${text().slice(0, 40)}`);

  // 2. second turn reuses the same process
  await check(await send('Reply with only the word TWO.'), 'turn 2 finished');
  await check(pid(sid) === pid1, `turn 2 reused same process (pid ${pid(sid)})`);
  await check(/TWO/.test(text()), `turn 2 text: ${text().slice(0, 40)}`);

  // 3. background task survives the end of the turn and reports back on its own
  await check(
    await send(
      'Use the Bash tool with run_in_background set to true to run exactly: sleep 6 ; echo done. Then reply with only the word STARTED. When you are later notified that it finished, reply with only the word FINISHED.'
    ),
    'background turn finished (STARTED)'
  );
  const auto = f.waitRunFinished(sid, 45_000);
  await check(/STARTED/.test(text()), `background turn text: ${text().slice(0, 40)}`);
  await check(await auto, 'CLI started its own turn after the task finished');
  await check(/FINISHED/.test(text()), `auto turn text: ${text().slice(0, 60)}`);
  await check(pid(sid) === pid1, 'still the same process after background report');
  await check(!store.getSession(sid)!.activeBackgroundTasks?.length, 'background task list cleared');

  // 4. Stop interrupts the turn but keeps the session process
  const interrupted = send('Write a 1500 word story about a lighthouse keeper.');
  await sleep(3500);
  await check(runner.isSessionBusy(sid), 'story turn still running when Stop is pressed');
  runner.interruptSession(sid);
  await check(await interrupted, 'interrupted turn finished');
  const status = store.getSession(sid)!.status;
  await check(status === 'idle', `status after interrupt: ${status}`);
  await check(pid(sid) === pid1, 'process survived interrupt');

  // 5. model switch on the live process (Haiku -> another Haiku)
  const models = f.tapModels(sid);
  await check(await send('Reply with only the word SWITCHED.', { model: OTHER_HAIKU }), 'model-switch turn finished');
  await check(pid(sid) === pid1, 'model switch kept the same process');
  await check(f.live(sid)?.appliedModel === OTHER_HAIKU, `applied model: ${f.live(sid)?.appliedModel}`);
  await check(models.length > 0 && models.every((m) => m.startsWith(OTHER_HAIKU) && HAIKU.test(m)), `CLI replied with: ${[...new Set(models)].join(', ')}`);
  await check(/SWITCHED/.test(text()), `switch turn text: ${text().slice(0, 40)}`);

  // 6. hard stop (delete / clear / quit) kills it
  runner.stopSession(sid);
  await sleep(1500);
  await check(!pid(sid), 'hard stop removed the process');
});
