// @timeout 180
// A new Claude chat gets a name from Claude (generate_session_title) shortly after its first
// message, written to the transcript as an ai-title line; a renamed chat is left alone.
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { checker, liveFixture } from '../helpers/live';

const PLACEHOLDER_PROMPT = 'Explain in two sentences why lighthouses were painted with stripes.';

test('live AI session title', async (t) => {
  const check = checker(t);
  const f = liveFixture();
  t.after(() => f.runner.stopAll());
  const projDir = path.join(f.root, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  const project = f.store.addProject(projDir);

  const sid = f.store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku', effort: 'low' }).id;
  const done = f.waitRunFinished(sid, 90_000);
  const sent = await f.runner.sendMessage({ sessionId: sid, prompt: PLACEHOLDER_PROMPT });
  await check(sent.ok, `turn sent ${sent.error || ''}`);
  await check(await done, 'turn finished');
  const s = f.store.getSession(sid)!;
  t.diagnostic(`title: ${s.title}`);
  await check(s.title !== 'New session' && !s.title.startsWith('Explain in two sentences'), 'placeholder replaced by an AI name');
  await check(s.title.length > 0 && s.title.length <= 200 && !/\n/.test(s.title), 'name is one short line');
  await check(!s.titleRenamed, 'not marked as a user rename');

  // Renamed before the first message: Claude's name never replaces it
  const s2 = f.store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku', effort: 'low' });
  f.store.renameSession(s2.id, 'Kept name');
  const done2 = f.waitRunFinished(s2.id, 90_000);
  await f.runner.sendMessage({ sessionId: s2.id, prompt: 'Reply with only the word OK.' });
  await check(await done2, 'second turn finished');
  await check(f.store.getSession(s2.id)!.title === 'Kept name', 'a renamed session keeps its name');
});
