// @timeout 900
// Local Qwen against an OpenAI-compatible server (Unsloth Studio): picker listing, accurate status,
// no silent model fallback, and a cold start (model unloaded) that answers instead of erroring.
// Needs Unsloth Studio running with a key in ~/.claude/local-llm/studio-api-key.txt.
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliRunner } from '../../electron/cliRunner';
import { LocalStore } from '../../electron/store';
import type { StreamEventPayload } from '../../shared/types';
import { checker } from '../helpers/live';
import { tempDir } from '../helpers/tmp';

const MODEL = 'unsloth/Qwen4-35B-A3B-GGUF';
const BASE = 'http://127.0.0.1:8888/v1';

test('live Local Qwen via Unsloth Studio, cold start', async (t) => {
  const check = checker(t);
  const keyFile = path.join(os.homedir(), '.claude', 'local-llm', 'studio-api-key.txt');
  const key = fs.readFileSync(keyFile, 'utf8').trim();

  // Unload so the next request is a genuine cold start
  await fetch(`${BASE}/unload`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model_path: MODEL }),
  });

  const root = tempDir('qwen');
  const store = new LocalStore(path.join(root, 'data'));
  const events: StreamEventPayload[] = [];
  const runner = new CliRunner(store, (ev) => events.push(ev));
  t.after(() => runner.stopAll());
  store.updateSettings({ openaiBaseUrl: BASE, openaiKeyFile: keyFile });

  const list = await runner.getLocalModelList(true);
  t.diagnostic(`state=${list.state} models=${list.models.join(', ')}`);
  await check(list.state === 'ok' && list.models.includes(MODEL), 'unloaded model still listed for the picker');
  const statuses = await runner.getProviderStatuses(true);
  const q = statuses.find((s) => s.provider === 'ollama')!;
  await check(q.available && q.keyFound === true, 'status available, key found');
  await check(!JSON.stringify(statuses).includes(key), 'status never contains the key');

  const projDir = path.join(root, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  const project = store.addProject(projDir);

  // Unknown model: clear message, nothing launched
  const bad = store.createSession({ projectId: project.id, provider: 'ollama', model: 'qwen2.5-coder' });
  const badRes = await runner.sendMessage({ sessionId: bad.id, prompt: 'test' });
  await check(!badRes.ok && /not available on the server/.test(badRes.error || ''), `unknown model refused: ${badRes.error}`);

  // Empty model: also refused, no silent default
  const empty = store.createSession({ projectId: project.id, provider: 'ollama', model: '' });
  const emptyRes = await runner.sendMessage({ sessionId: empty.id, prompt: 'test' });
  await check(!emptyRes.ok && /no model selected/.test(emptyRes.error || ''), 'empty model refused');

  // Cold start
  const sid = store.createSession({ projectId: project.id, provider: 'ollama', model: MODEL }).id;
  const finished = new Promise<void>((resolve) => {
    const tick = setInterval(() => {
      if (events.some((e) => e.type === 'run-finished' && e.sessionId === sid)) {
        clearInterval(tick);
        resolve();
      }
    }, 250);
  });
  const t0 = Date.now();
  const sent = await runner.sendMessage({ sessionId: sid, prompt: 'test' });
  await check(sent.ok, `turn sent ${sent.error || ''}`);
  await finished;
  const s = store.getSession(sid)!;
  const reply = s.messages.filter((m) => m.role === 'assistant').pop()!;
  t.diagnostic(`cold turn ${((Date.now() - t0) / 1000).toFixed(1)}s, status=${s.status}, reply=${(reply.content || '').slice(0, 120)}`);
  await check(s.status !== 'error' && !reply.isError, 'cold start did not error');
  await check((reply.content || '').trim().length > 0, 'a reply came back');
  await check(!JSON.stringify(s).includes(key), 'transcript never contains the key');
  await check(!(reply.tools || []).length, 'plain chat: no agent tool calls');

  // Warm follow-up: should be quick, and sees the earlier turn
  const done2 = new Promise<void>((resolve) => {
    const tick = setInterval(() => {
      if (events.filter((e) => e.type === 'run-finished' && e.sessionId === sid).length >= 2) {
        clearInterval(tick);
        resolve();
      }
    }, 100);
  });
  const t1 = Date.now();
  await runner.sendMessage({ sessionId: sid, prompt: 'Reply with just the word of my previous message.' });
  await done2;
  const reply2 = store.getSession(sid)!.messages.filter((m) => m.role === 'assistant').pop()!;
  t.diagnostic(`warm turn ${((Date.now() - t1) / 1000).toFixed(1)}s: ${(reply2.content || '').slice(0, 80)}`);
  await check(!reply2.isError && /test/i.test(reply2.content || ''), 'warm follow-up works and remembers the conversation');

  // Tools: read a file, run a command, edit in a project folder
  fs.writeFileSync(path.join(projDir, 'hello.txt'), 'The secret word is PINEAPPLE-42.');
  const turn = async (sessionId: string, prompt: string, timeoutMs = 240_000) => {
    const before = events.filter((e) => e.type === 'run-finished' && e.sessionId === sessionId).length;
    const t0 = Date.now();
    const sentOk = await runner.sendMessage({ sessionId, prompt });
    if (!sentOk.ok) return { ok: false, msg: undefined as any, secs: 0 };
    while (events.filter((e) => e.type === 'run-finished' && e.sessionId === sessionId).length <= before) {
      if (Date.now() - t0 > timeoutMs) throw new Error('turn timed out');
      await new Promise((r) => setTimeout(r, 100));
    }
    const msgs = store.getSession(sessionId)!.messages.filter((m) => m.role === 'assistant');
    return { ok: true, msg: msgs[msgs.length - 1], secs: (Date.now() - t0) / 1000 };
  };
  const tsid = store.createSession({ projectId: project.id, provider: 'ollama', model: MODEL, permissionMode: 'auto' }).id;
  const r1 = await turn(tsid, 'Read hello.txt and tell me the secret word.');
  t.diagnostic(`read turn ${r1.secs.toFixed(1)}s tools=${(r1.msg.tools || []).map((x: any) => x.name).join(',')} -> ${(r1.msg.content || '').slice(0, 100)}`);
  await check((r1.msg.tools || []).some((x: any) => x.name === 'read_file') && /PINEAPPLE-42/.test(r1.msg.content), 'read a file with a tool and answered from it');
  const r2 = await turn(tsid, 'Run the PowerShell command  Write-Output pong-77  and tell me what it printed.');
  t.diagnostic(`run turn ${r2.secs.toFixed(1)}s tools=${(r2.msg.tools || []).map((x: any) => x.name).join(',')} -> ${(r2.msg.content || '').slice(0, 100)}`);
  await check((r2.msg.tools || []).some((x: any) => x.name === 'run_command' && x.status === 'done') && /pong-77/.test(r2.msg.content), 'ran a command with a tool');

  // Manual mode asks first; deny blocks, allow runs
  const msid = store.createSession({ projectId: project.id, provider: 'ollama', model: MODEL, permissionMode: 'manual' }).id;
  const answer = (action: 'allow' | 'deny') => {
    const tick = setInterval(() => {
      const pending = runner.getPendingConfirmationForSession(msid);
      if (pending) {
        clearInterval(tick);
        runner.respondConfirmation({ requestId: pending.id, sessionId: msid, action });
      }
    }, 100);
    return tick;
  };
  let tick = answer('deny');
  const r3 = await turn(msid, 'Create a file named blocked.txt containing the word no.');
  clearInterval(tick);
  await check(!fs.existsSync(path.join(projDir, 'blocked.txt')), 'denied write did not happen');
  t.diagnostic(`manual deny -> ${(r3.msg.content || '').slice(0, 100)}`);
  tick = answer('allow');
  const r4 = await turn(msid, 'Create a file named allowed.txt containing the word yes.');
  clearInterval(tick);
  await check(fs.existsSync(path.join(projDir, 'allowed.txt')), 'approved write happened');
  void r4;

  // Plan mode is read-only
  const psid = store.createSession({ projectId: project.id, provider: 'ollama', model: MODEL, permissionMode: 'plan' }).id;
  await turn(psid, 'Create a file named plan-blocked.txt containing hi.');
  await check(!fs.existsSync(path.join(projDir, 'plan-blocked.txt')), 'plan mode did not write');
});
