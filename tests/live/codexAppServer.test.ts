// @timeout 600
// GPT sessions through the real `codex app-server` (smoke test, uses a little of the ChatGPT plan).
// Needs Codex CLI >= 0.177.1 installed and signed in (`codex login`). Runs in a temp folder:
//  1. CodexService: version, sign-in, model/list (reports the ids), account/rateLimits/read.
//  2. A GPT session answers "reply with OK" in read-only mode (Ask), and stores its Codex thread id.
//  3. After its process is stopped, the next message resumes the same thread (thread/resume).
//  4-5. Approval card for a command; Stop interrupts and the process stays.
//  6. A composer image goes in as an image input.  7-8. /compact runs thread/compact/start.
// Every turn runs on the cheapest Luna (gpt-5.6-luna) at low effort with Fast off, never Astra.
import { test } from 'node:test';
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { CliRunner, killProcessTree, resolveProviderBinary } from '../../electron/cliRunner';
import { CodexService } from '../../electron/codexService';
import { CodexAppServer } from '../../electron/codexAppServer';
import { readCodexThreadContext } from '../../electron/codexContext';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import os from 'node:os';
import { LocalStore } from '../../electron/store';
import type { StreamEventPayload } from '../../shared/types';
import { checker, guardCodexTestTurn, pickCodexTestModel } from '../helpers/live';
import { tempDir } from '../helpers/tmp';

function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (cond()) return resolve(true);
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(tick, 250);
    };
    tick();
  });
}

test('live GPT session through codex app-server', async (t) => {
  const check = checker(t);
  const root = tempDir('codex');
  const store = new LocalStore(path.join(root, 'data'));
  const events: StreamEventPayload[] = [];
  const runner = new CliRunner(store, (ev) => events.push(ev));
  const service = new CodexService({
    resolveBinary: (force) => resolveProviderBinary('codex', undefined, force),
    killTree: (child) => killProcessTree(child),
  });
  runner.setCodexService(service);
  // Chud Code's session tools, as main.ts wires them (GPT sessions reach them through the bridge).
  const mgmt = new SessionMgmtService(store, runner, (ev) => events.push(ev), {
    getCodexModels: () => service.getModels().map((m) => m.id),
    getCodexModelInfo: (id) => service.getModelInfo(id),
  });
  runner.setSdkMcpHost(mgmt);
  t.after(() => {
    runner.stopAll();
    service.dispose();
  });

  // 1. Status, models, rate limits
  const status = await service.getStatus(true);
  t.diagnostic(`codex state=${status.state} version=${status.version} auth=${status.authMode} plan=${status.planType}`);
  t.diagnostic(`models: ${status.models.map((m) => `${m.id}${m.isDefault ? '*' : ''} [${m.efforts.join('/')}]`).join(', ')}`);
  await check(status.state === 'ok', `Codex is installed, new enough and signed in (${status.message || 'ok'})`);
  await check(status.models.length > 0, 'model/list returned models');
  const limits = await service.refreshRateLimits(0);
  t.diagnostic(`rate limits: ${JSON.stringify(limits?.windows)}`);
  await check(!!limits && limits.windows.length > 0, 'account/rateLimits/read gave windows');
  await check(service.getRateLimitBars().every((b) => b.provider === 'codex' && b.checkedSource === 'codex'), 'bars are GPT bars');

  // 2. One tiny turn
  const projDir = path.join(root, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  const project = store.addProject(projDir);
  // Always the cheapest Luna, low effort, Fast off (never Astra or Codex's default).
  const model = pickCodexTestModel(status.models);
  t.diagnostic(`live GPT model: ${model}`);
  const session = store.createSession({ projectId: project.id, provider: 'codex', model, effort: 'low', permissionMode: 'manual' });
  store.updateSessionConfig(session.id, { codexEffort: 'low', codexServiceTier: '' });
  const send = (req: Parameters<CliRunner['sendMessage']>[0]) => {
    guardCodexTestTurn(store.getSession(req.sessionId));
    return runner.sendMessage(req);
  };
  const finishedCount = () => events.filter((e) => e.type === 'run-finished' && e.sessionId === session.id).length;

  const res1 = await send({ sessionId: session.id, prompt: 'Reply with exactly the word OK and nothing else. Do not run any commands.' });
  await check(res1.ok, `first send accepted (${res1.error || 'ok'})`);
  await check(await waitFor(() => finishedCount() >= 1, 240_000), 'first turn finished');
  const s1 = store.getSession(session.id)!;
  const reply1 = s1.messages[s1.messages.length - 1];
  t.diagnostic(`reply 1: ${JSON.stringify(reply1.content)} error=${reply1.isError} usage=${JSON.stringify(reply1.usage)} ctx=${s1.lastContextTokens}/${s1.contextWindowTokens}`);
  await check(!reply1.isError && /\bOK\b/.test(reply1.content), 'GPT replied OK');
  await check(typeof s1.cliSessionId === 'string' && s1.cliSessionId.length > 10, `Codex thread id stored (${s1.cliSessionId})`);
  await check(s1.status === 'idle', `session idle after the turn (${s1.status})`);
  const threadId = s1.cliSessionId;

  // 3. New process resumes the same thread
  runner.stopSession(session.id);
  const res2 = await send({ sessionId: session.id, prompt: 'What single word did you reply with last time? Answer with just that word.' });
  await check(res2.ok, `second send accepted (${res2.error || 'ok'})`);
  await check(await waitFor(() => finishedCount() >= 2, 240_000), 'second turn finished');
  const s2 = store.getSession(session.id)!;
  const reply2 = s2.messages[s2.messages.length - 1];
  t.diagnostic(`reply 2: ${JSON.stringify(reply2.content)} error=${reply2.isError}`);
  await check(!reply2.isError && /\bOK\b/.test(reply2.content), 'resumed thread remembers the first turn');
  await check(s2.cliSessionId === threadId, 'same Codex thread after resume');

  // 4. Ask mode: a command needs the user's approval through the permission card
  const before = events.length;
  const res3 = await send({
    sessionId: session.id,
    prompt: 'Run this exact shell command once and then reply DONE: node -e "console.log(6*7)"',
  });
  await check(res3.ok, `third send accepted (${res3.error || 'ok'})`);
  const sawCard = await waitFor(() => events.slice(before).some((e) => e.type === 'confirmation-requested' && e.sessionId === session.id), 120_000);
  const card = events.slice(before).find((e) => e.type === 'confirmation-requested' && e.sessionId === session.id)?.confirmation;
  t.diagnostic(`card: ${JSON.stringify(card && { provider: card.provider, kind: card.kind, title: card.title, command: card.command })}`);
  await check(sawCard && card?.provider === 'codex' && card.kind === 'tool', 'command approval shown as a card');
  if (card) runner.respondConfirmation({ requestId: card.id, sessionId: session.id, action: 'allow' });
  await check(await waitFor(() => finishedCount() >= 3, 240_000), 'third turn finished');
  const s3 = store.getSession(session.id)!;
  const reply3 = s3.messages[s3.messages.length - 1];
  const bash = reply3.tools?.find((x) => x.name === 'Bash');
  t.diagnostic(`reply 3: ${JSON.stringify(reply3.content)} tools=${JSON.stringify(reply3.tools?.map((x) => ({ n: x.name, s: x.summary, st: x.status, out: x.outputPreview })))}`);
  await check(!!bash && bash.status === 'done' && /42/.test(bash.outputPreview || ''), 'command ran after approval and its output is on the tool row');

  // 5. Stop interrupts the turn but keeps the process; the next message still works
  const res4 = await send({ sessionId: session.id, prompt: 'Write a 600-word story about a lighthouse keeper. No tools.' });
  await check(res4.ok, `fourth send accepted (${res4.error || 'ok'})`);
  await waitFor(() => (store.getSession(session.id)!.messages.at(-1)?.content || '').length > 20, 120_000);
  runner.interruptSession(session.id);
  await check(await waitFor(() => finishedCount() >= 4, 20_000), 'interrupted turn finished quickly');
  const s4 = store.getSession(session.id)!;
  await check(s4.status === 'idle' && !s4.messages.at(-1)?.isError, `interrupted turn ends idle, not as an error (${s4.status})`);
  const res5 = await send({ sessionId: session.id, prompt: 'Reply with exactly OK.' });
  await check(res5.ok, `send after Stop accepted (${res5.error || 'ok'})`);
  await check(await waitFor(() => finishedCount() >= 5, 240_000), 'turn after Stop finished');
  const reply5 = store.getSession(session.id)!.messages.at(-1)!;
  await check(!reply5.isError && /\bOK\b/.test(reply5.content), `turn after Stop answered (${JSON.stringify(reply5.content.slice(0, 80))})`);

  // 6. A composer image goes in as a `localImage` input (not as a path in the text)
  const imgPath = path.join(root, 'swatch.png');
  fs.writeFileSync(imgPath, solidPng(16, 16, [220, 20, 20]));
  const res6 = await send({
    sessionId: session.id,
    prompt: 'What colour is the attached image? Answer with one lowercase word. Do not run any commands or open files.',
    attachments: [{ path: imgPath, name: 'swatch.png', isImage: true }],
  });
  await check(res6.ok, `image send accepted (${res6.error || 'ok'})`);
  await check(await waitFor(() => finishedCount() >= 6, 240_000), 'image turn finished');
  const reply6 = store.getSession(session.id)!.messages.at(-1)!;
  t.diagnostic(`reply 6: ${JSON.stringify(reply6.content)} tools=${JSON.stringify(reply6.tools?.map((x) => x.name))}`);
  await check(!reply6.isError && /red/i.test(reply6.content) && !(reply6.tools || []).length, 'GPT saw the image directly (no tool needed)');

  // 7. /compact compacts the Codex thread (thread/compact/start) instead of sending text
  const ctxBefore = store.getSession(session.id)!.lastContextTokens;
  const res7 = await send({ sessionId: session.id, prompt: '/compact' });
  await check(res7.ok, `/compact accepted (${res7.error || 'ok'})`);
  await check(await waitFor(() => finishedCount() >= 7, 240_000), '/compact finished');
  const s7 = store.getSession(session.id)!;
  const reply7 = s7.messages.at(-1)!;
  t.diagnostic(`reply 7: ${JSON.stringify(reply7.content)} tools=${JSON.stringify(reply7.tools?.map((x) => [x.name, x.status]))} ctx ${ctxBefore} -> ${s7.lastContextTokens}/${s7.contextWindowTokens}`);
  await check(!reply7.isError && (reply7.tools || []).some((x) => x.name === 'Compact'), 'Codex compacted the thread');
  await check(s7.cliSessionId === threadId && s7.status === 'idle', 'same thread, idle after compaction');
  const res8 = await send({ sessionId: session.id, prompt: 'Reply with exactly OK.' });
  await check(res8.ok && (await waitFor(() => finishedCount() >= 8, 240_000)), 'turn after /compact finished');
  const reply8 = store.getSession(session.id)!.messages.at(-1)!;
  await check(!reply8.isError && /\bOK\b/.test(reply8.content), `turn after /compact answered (${JSON.stringify(reply8.content.slice(0, 80))})`);

  // (Persistent effort and the Fast tier were checked live once, 2026-12-16; live turns now always
  // run at low effort with Fast off on Luna, so that step is no longer run.)

  // 10. The user's Claude skills load in Codex from the same folders (skills/extraRoots/set)
  const ctx = readCodexThreadContext({ home: os.homedir(), cwd: projDir, sessionTools: true });
  t.diagnostic(`skill roots: ${JSON.stringify(ctx.skillRoots)}; writable: ${JSON.stringify(ctx.writableRoots)}; rules ${ctx.developerInstructions?.length || 0} chars`);
  const bin = await resolveProviderBinary('codex');
  const util = new CodexAppServer({ launch: bin!.launch!, cwd: projDir, env: process.env, label: 'skills smoke', killFn: (c) => killProcessTree(c) });
  try {
    await util.start();
    await util.request('skills/extraRoots/set', { extraRoots: ctx.skillRoots }, 15_000);
    const listed = await util.request<{ data: { skills: { name: string; path: string; scope: string }[]; errors: { path: string; message: string }[] }[] }>(
      'skills/list',
      { cwds: [projDir], forceReload: true },
      30_000
    );
    const skills = listed.data.flatMap((e) => e.skills);
    const errors = listed.data.flatMap((e) => e.errors);
    t.diagnostic(`skills: ${skills.map((s) => `${s.name} (${s.scope})`).join(', ')}`);
    t.diagnostic(`skill errors: ${JSON.stringify(errors)}`);
    await check(['prompt', 'sharpen'].every((n) => skills.some((s) => s.name === n)), 'skills/list shows the Claude skills prompt and sharpen');
  } finally {
    util.dispose();
  }

  // 11. A GPT session calls Chud Code's session tools (list_sessions) through the bridge.
  // list_sessions leaves out the caller, so add one other session for it to find.
  const other = store.createSession({ projectId: project.id, provider: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', permissionMode: 'acceptEdits', title: 'Other' });
  const before11 = events.length;
  const res11 = await send({
    sessionId: session.id,
    prompt: 'Call the list_sessions tool of the ccd_session_mgmt MCP server once, then reply with just the number of sessions it listed.',
  });
  await check(res11.ok && (await waitFor(() => finishedCount() >= 9, 240_000)), 'list_sessions turn finished');
  const reply11 = store.getSession(session.id)!.messages.at(-1)!;
  const toolRow = reply11.tools?.find((x) => /list_sessions/.test(x.name));
  t.diagnostic(`reply 11: ${JSON.stringify(reply11.content.slice(0, 200))} tools=${JSON.stringify(reply11.tools?.map((x) => ({ n: x.name, st: x.status, out: (x.outputPreview || '').slice(0, 160) })))}`);
  const extraCards = events.slice(before11).filter((e) => e.type === 'confirmation-requested' && e.sessionId === session.id);
  await check(!!toolRow && toolRow.status === 'done' && (toolRow.outputPreview || '').includes(other.id), 'list_sessions ran through the bridge and listed sessions');
  await check(extraCards.length === 0, `no Codex approval prompt for Chud's own tools (${extraCards.length})`);
  await check(!reply11.isError && /\b1\b/.test(reply11.content), 'GPT read the result (1 session)');
});

/** A tiny solid-colour PNG (no image library needed). */
function solidPng(w: number, h: number, rgb: [number, number, number]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
