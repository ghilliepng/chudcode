// @timeout 180
// get_usage on a live, idle Claude process: the control_response is routed back through
// requestLiveClaudeUsage. Only the shape is checked; no account values are printed.
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { getClaudeUsage, normalizeUsage, setLiveClaudeUsageProvider } from '../../src/services/claudeUsage';
import { checker, liveFixture } from '../helpers/live';

test('live get_usage', async (t) => {
  const check = checker(t);
  const f = liveFixture();
  t.after(() => f.runner.stopAll());
  const projDir = path.join(f.root, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  const project = f.store.addProject(projDir);
  const sid = f.store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku', effort: 'low' }).id;

  await check((await f.runner.requestLiveClaudeUsage()) === null, 'no live process yet: null');
  const done = f.waitRunFinished(sid, 90_000);
  const sent = await f.runner.sendMessage({ sessionId: sid, prompt: 'Reply with only the word OK.' });
  await check(sent.ok, `turn sent ${sent.error || ''}`);
  await check((await f.runner.requestLiveClaudeUsage()) === null, 'a process that is mid-turn is not asked');
  await check(await done, 'turn finished');
  const pid = f.pid(sid);

  const raw = (await f.runner.requestLiveClaudeUsage(20_000)) as Record<string, any> | null;
  await check(raw && typeof raw === 'object', 'idle process answered get_usage with rate_limits');
  if (!raw) return;
  t.diagnostic(`rate_limits keys: ${Object.keys(raw).sort().join(', ')}`);
  for (const key of ['five_hour', 'seven_day']) {
    await check(typeof raw[key]?.utilization === 'number', `${key}.utilization is a number`);
  }
  const windows = normalizeUsage(raw);
  t.diagnostic(`normalised windows: ${windows.map((w) => w.id).join(', ')}`);
  for (const id of ['five_hour', 'seven_day']) {
    const w = windows.find((x) => x.id === id);
    await check(w && w.usedPct >= 0 && w.usedPct <= 100 && w.usedPct + w.leftPct === 100, `${id} normalised to percentages`);
    await check(w && (!w.resetsAt || Number.isFinite(Date.parse(w.resetsAt))), `${id} reset time parses`);
  }
  await check((f.runner as unknown as { pendingControl: Map<string, unknown> }).pendingControl.size === 0, 'no control request left pending');
  await check(f.pid(sid) === pid && !f.runner.isSessionBusy(sid), 'asking did not start a turn or replace the process');

  // The app's usage service takes the live answer. Block HTTP and use a fake token, so a failure here
  // can neither read credential files nor call the usage endpoint.
  process.env.CLAUDE_OAUTH_ACCESS_TOKEN = 'test-token-not-real';
  globalThis.fetch = async () => {
    throw new Error('HTTP blocked in this test');
  };
  setLiveClaudeUsageProvider(() => f.runner.requestLiveClaudeUsage(20_000));
  const snapshot = await getClaudeUsage().catch(() => null);
  await check(snapshot?.source === 'live' && snapshot.limits.some((l) => l.id === 'five_hour'), 'getClaudeUsage used the live process');
});
