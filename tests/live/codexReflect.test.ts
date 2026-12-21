// @timeout 900
// The user's /reflect skill in a GPT session (real `codex app-server`, a little of the ChatGPT plan).
// Safe by construction: the skill is COPIED into a temp project and the session runs in Ask mode
// (read-only sandbox). Approval cards for plain read commands (Get-Content, git status, ...) and for
// one-file edits inside the temp project are allowed; every other card is denied, so nothing outside
// the temp folder changes.
// The real project is only listed (skills/list), never run in.
//  1. skills/list for the temp project (the composer's GPT `/` list) shows reflect and skill-creator.
//  2. skills/list with cwd = the real project shows reflect (read only).
//  3. The preamble's role line: the session knows it is a main session.
//  4. `/reflect` goes out as Codex's skill input: a Skill row, and the reply follows the skill's
//     report format (Applied / Waiting on you / Backlog / Dropped).
// Set CHUD_REFLECT_PROJECT to the project holding .claude/skills/reflect (default ~/my-project).
// Every turn runs on the cheapest Luna (gpt-5.6-luna) at low effort with Fast off, never Astra.
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliRunner, killProcessTree, resolveProviderBinary } from '../../electron/cliRunner';
import { CodexService } from '../../electron/codexService';
import { readCodexThreadContext } from '../../electron/codexContext';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import { LocalStore } from '../../electron/store';
import type { StreamEventPayload } from '../../shared/types';
import { checker, guardCodexTestTurn, pickCodexTestModel } from '../helpers/live';
import { tempDir } from '../helpers/tmp';
import { isUnderRoot, unwrapShellCommand } from '../../shared/codex';

const READ_VERBS =
  /^(get-content|gc|cat|type|get-childitem|gci|ls|dir|select-string|sls|rg|findstr|test-path|resolve-path|get-location|pwd|get-item|select-object|measure-object|sort-object|format-list|format-table|out-string|git (status|log|diff|show|ls-files|rev-parse|branch))(\s|$)/i;
/** A command that only reads: every `;`/`|`/`&&` part starts with a read verb, no redirection or subshell. */
function readOnlyCommand(command: string): boolean {
  const cmd = unwrapShellCommand(command).trim().replace(/^'|'$/g, '');
  if (/[>`]|\$\(|@\(|\binvoke-|\biex\b|-encodedcommand/i.test(cmd)) return false;
  const parts = cmd.split(/;|\|\||&&|\|/).map((p) => p.trim()).filter(Boolean);
  // `git -C <dir> status` reads too: drop the -C part before matching.
  const bare = (p: string) => p.replace(/^git\s+-C\s+('[^']*'|"[^"]*"|\S+)\s+/i, 'git ');
  return parts.length > 0 && parts.every((p) => READ_VERBS.test(bare(p)));
}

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

const realProject = process.env.CHUD_REFLECT_PROJECT || path.join(os.homedir(), 'my-project');
const reflectSrc = path.join(realProject, '.claude', 'skills', 'reflect', 'SKILL.md');

test('live: /reflect in a GPT session', { skip: !fs.existsSync(reflectSrc) && `no reflect skill at ${reflectSrc}` }, async (t) => {
  const check = checker(t);
  const root = tempDir('reflect');
  const store = new LocalStore(path.join(root, 'data'));
  const events: StreamEventPayload[] = [];
  const runner = new CliRunner(store, (ev) => events.push(ev));
  const service = new CodexService({
    resolveBinary: (force) => resolveProviderBinary('codex', undefined, force),
    killTree: (child) => killProcessTree(child),
  });
  runner.setCodexService(service);
  const mgmt = new SessionMgmtService(store, runner, (ev) => events.push(ev), {
    getCodexModels: () => service.getModels().map((m) => m.id),
    getCodexModelInfo: (id) => service.getModelInfo(id),
  });
  runner.setSdkMcpHost(mgmt);
  // Allowed: read-only commands, and a one-file edit inside the temp project. Everything else is denied.
  const projDir = path.join(root, 'proj');
  const denied: string[] = [];
  const allowed: string[] = [];
  const editedFiles: string[] = [];
  const denyTimer = setInterval(() => {
    for (const e of events) {
      if (e.type !== 'confirmation-requested' || !e.confirmation) continue;
      const card = e.confirmation;
      if (denied.includes(card.id) || allowed.includes(card.id)) continue;
      const readOk = card.toolName === 'Bash' && typeof card.command === 'string' && readOnlyCommand(card.command);
      const editOk =
        card.toolName === 'Edit' && !!card.filePath && /^Apply changes to [^\d]/.test(card.title || '') && isUnderRoot(path.resolve(projDir, card.filePath), [projDir]);
      const ok = readOk || editOk;
      if (editOk) editedFiles.push(card.filePath!);
      (ok ? allowed : denied).push(card.id);
      t.diagnostic(`${ok ? 'allowed' : 'denied'} card: ${card.toolName} ${String(card.command || card.filePath || card.title || '').slice(0, 240)}`);
      runner.respondConfirmation({ requestId: card.id, sessionId: e.sessionId!, action: ok ? 'allow' : 'deny' });
    }
  }, 200);
  t.after(() => {
    clearInterval(denyTimer);
    runner.stopAll();
    service.dispose();
  });

  const status = await service.getStatus(true);
  await check(status.state === 'ok', `Codex is installed and signed in (${status.message || 'ok'})`);

  // A temp project holding a copy of the skill (and a small CLAUDE.md, no AGENTS.md)
  fs.mkdirSync(path.join(projDir, '.claude', 'skills', 'reflect'), { recursive: true });
  fs.copyFileSync(reflectSrc, path.join(projDir, '.claude', 'skills', 'reflect', 'SKILL.md'));
  fs.writeFileSync(path.join(projDir, 'CLAUDE.md'), '# Test project\n\nRun /reflect when the user corrects your work.\n');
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
  const finished = () => events.filter((e) => e.type === 'run-finished' && e.sessionId === session.id).length;

  // 1. The composer's list for this GPT session
  const listed = await runner.listCodexSkills(session.id);
  const names = listed.map((s) => `${s.name}[${s.scope}]`);
  t.diagnostic(`skills/list (temp project): ${names.join(', ')}`);
  const reflect = listed.find((s) => s.name === 'reflect');
  await check(!!reflect && reflect.path.toLowerCase().startsWith(projDir.toLowerCase()), `reflect listed from the temp project (${reflect?.path})`);
  const creator = listed.find((s) => s.name === 'skill-creator' && s.scope !== 'system');
  await check(!!creator, `skill-creator listed from ~/.claude/skills (${creator?.path})`);

  // 2. The real project: listing only
  const abCtx = readCodexThreadContext({ home: os.homedir(), cwd: realProject, sessionTools: false });
  t.diagnostic(`real project skill roots: ${JSON.stringify(abCtx.skillRoots)}`);
  const abSkills = await service.listSkills(realProject, abCtx.skillRoots);
  t.diagnostic(`skills/list (${realProject}): ${abSkills.map((s) => s.name).join(', ')}`);
  const abReflect = abSkills.find((s) => s.name === 'reflect');
  await check(!!abReflect, `skills/list for the real project shows reflect (${abReflect?.path})`);

  // 3. Role line, and a correction for /reflect to find
  const r1 = await send({
    sessionId: session.id,
    prompt: 'Without running any tools or commands: according to your instructions, is this a main session or a sub-session? Reply with one lowercase word.',
  });
  await check(r1.ok && (await waitFor(() => finished() >= 1, 240_000)), 'role turn finished');
  const reply1 = store.getSession(session.id)!.messages.at(-1)!;
  t.diagnostic(`reply 1: ${JSON.stringify(reply1.content.slice(0, 200))}`);
  await check(/\bmain\b/i.test(reply1.content) && !/sub/i.test(reply1.content), 'GPT knows it is a main session');
  const r2 = await send({
    sessionId: session.id,
    prompt: "That's the wrong format: in this project one-word answers are always in CAPITALS. Just acknowledge in one short sentence; no tools.",
  });
  await check(r2.ok && (await waitFor(() => finished() >= 2, 240_000)), 'correction turn finished');

  // 4. /reflect
  const started = Date.now();
  const r3 = await send({ sessionId: session.id, prompt: '/reflect' });
  await check(r3.ok && (await waitFor(() => finished() >= 3, 600_000)), '/reflect turn finished');
  const reply3 = store.getSession(session.id)!.messages.at(-1)!;
  t.diagnostic(`/reflect after ${Math.round((Date.now() - started) / 1000)} s; allowed cards: ${allowed.length}, denied cards: ${denied.length}`);
  t.diagnostic(`tools: ${JSON.stringify((reply3.tools || []).map((x) => ({ n: x.name, s: x.summary, st: x.status, in: (x.inputPreview || '').slice(0, 120) })))}`);
  t.diagnostic(`reply 3: ${JSON.stringify(reply3.content.slice(0, 2000))}`);
  for (const file of [...new Set(editedFiles)]) {
    const abs = path.resolve(projDir, file);
    t.diagnostic(`edited ${abs}: ${JSON.stringify(fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8').slice(0, 600) : '(missing)')}`);
  }
  const skillRow = reply3.tools?.find((x) => x.name === 'Skill');
  await check(skillRow?.summary === 'reflect' && (skillRow.inputPreview || '').toLowerCase().startsWith(projDir.toLowerCase()), 'the reflect skill was attached (Skill row, temp copy)');
  await check(!reply3.isError, 'no error');
  // The skill's report: sections Applied / Waiting on you / Backlog / Dropped ("keep it short": an
  // empty middle section may be left out). Every bold heading must be one of those four.
  const sections = ['Applied', 'Waiting on you', 'Backlog', 'Dropped'];
  const headings = [...reply3.content.matchAll(/\*\*([^*\n]+?)\*\*/g)].map((m) => m[1].replace(/[:\s]+$/, '').trim());
  const foreign = headings.filter((h) => !sections.some((s) => s.toLowerCase() === h.toLowerCase()));
  const present = sections.filter((s) => headings.some((h) => h.toLowerCase() === s.toLowerCase()));
  t.diagnostic(`report sections: ${JSON.stringify(headings)}`);
  await check(
    present.includes('Applied') && present.includes('Dropped') && foreign.length === 0,
    `the reply follows the skill's report format (sections ${present.join(' / ') || 'none'}${foreign.length ? `; other headings: ${foreign.join(', ')}` : ''})`
  );
});
