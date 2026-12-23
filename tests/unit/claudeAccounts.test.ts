// @timeout 120
// Added Claude accounts, with a fake Claude CLI and throwaway folders: no real login is read or changed.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeAccountsService, buildClaudeLoginPlan, parseClaudeAccountAction, type ClaudeAccountsDeps } from '../../electron/claudeAccounts';
import { CliRunner, clearResolveBinaryCache } from '../../electron/cliRunner';
import type { ProviderSetupPlan } from '../../electron/providerSetup';
import { LocalStore } from '../../electron/store';
import {
  MAIN_CLAUDE_ACCOUNT,
  accountForNewSession,
  canChangeClaudeAccount,
  claudeAccountEnv,
  claudeAccountProblem,
  cleanClaudeAccountLabel,
  parseClaudeAuthStatus,
} from '../../shared/claudeAccounts';
import type { ClaudeAccountProfile, StreamEventPayload } from '../../shared/types';
import { tempDir, waitFor } from '../helpers/tmp';
import { ClaudePlanService, runClaudeAuthStatus } from '../../electron/claudePlan';
import * as usage from '../../src/services/claudeUsage';

const profile = (id: string, extra: Partial<ClaudeAccountProfile> = {}): ClaudeAccountProfile => ({
  id,
  label: id,
  configDir: path.join(os.tmpdir(), id),
  managed: true,
  createdAt: 1,
  ...extra,
});

describe('account rules', () => {
  test('an account process gets its own folder and no other credential or endpoint', () => {
    const env = claudeAccountEnv(
      {
        PATH: 'p',
        CLAUDE_CONFIG_DIR: 'other',
        ANTHROPIC_API_KEY: 'k',
        Anthropic_Auth_Token: 't',
        ANTHROPIC_BASE_URL: 'http://proxy.invalid',
        CLAUDE_CODE_OAUTH_TOKEN: 'o',
        CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'r',
        CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_USE_POWERSHELL_TOOL: '1',
        ANTHROPIC_MODEL: 'm',
      },
      'C:\\acc'
    );
    assert.deepEqual(env, { PATH: 'p', CLAUDE_CODE_USE_POWERSHELL_TOOL: '1', ANTHROPIC_MODEL: 'm', CLAUDE_CONFIG_DIR: 'C:\\acc' });
  });

  test('a new chat: explicit choice, then the parent, then the default', () => {
    const settings = { claudeAccounts: [profile('work')], defaultClaudeAccountId: 'work' };
    assert.equal(accountForNewSession({}, undefined, undefined), undefined);
    assert.equal(accountForNewSession(settings, undefined, undefined), 'work');
    assert.equal(accountForNewSession(settings, undefined, null), undefined);
    assert.equal(accountForNewSession(settings, undefined, MAIN_CLAUDE_ACCOUNT), undefined);
    assert.equal(accountForNewSession(settings, { claudeAccountId: 'home' }, undefined), 'home');
    assert.equal(accountForNewSession(settings, {}, undefined), undefined, "a parent on this PC's login keeps its children there");
  });

  test('unknown, removed and changed accounts are problems, and the text names no email', () => {
    assert.equal(claudeAccountProblem({}, undefined), null);
    assert.match(claudeAccountProblem({}, 'gone')!, /no longer knows/);
    assert.match(claudeAccountProblem({ claudeAccounts: [profile('work', { removedAt: 5 })] }, 'work')!, /was removed/);
    const changed = claudeAccountProblem({ claudeAccounts: [profile('work', { email: 'a@example.invalid', pendingEmail: 'b@example.invalid' })] }, 'work')!;
    assert.match(changed, /different login/);
    assert.doesNotMatch(changed, /@/);
  });

  test('a chat can change account only before it starts', () => {
    const fresh = { messages: [], messageCount: 0, status: 'idle' as const };
    assert.equal(canChangeClaudeAccount(fresh), true);
    assert.equal(canChangeClaudeAccount({ ...fresh, messageCount: 2 }), false, 'messages not loaded');
    assert.equal(canChangeClaudeAccount({ ...fresh, cliSessionId: 'x' }), false);
    assert.equal(canChangeClaudeAccount({ ...fresh, forkFromCliSessionId: 'x' }), false);
    assert.equal(canChangeClaudeAccount({ ...fresh, status: 'running' }), false);
  });

  test('labels, status output and renderer actions are checked', () => {
    assert.equal(cleanClaudeAccountLabel('  My\n\u202eWork  '), 'My Work');
    assert.equal(cleanClaudeAccountLabel(' \u200b '), null);
    const status = parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, email: 'a@example.invalid', accessToken: 'secret' }))!;
    assert.equal(status.email, 'a@example.invalid');
    assert.doesNotMatch(JSON.stringify(status), /secret/);
    assert.equal(parseClaudeAuthStatus('Not logged in'), null);
    assert.deepEqual(parseClaudeAccountAction({ type: 'add', label: 'x', existingFolder: true, configDir: 'C:\\evil' }), {
      type: 'add',
      label: 'x',
      existingFolder: true,
    });
    assert.equal(parseClaudeAccountAction({ type: 'wipe', id: 'a' }), null);
    assert.equal(parseClaudeAccountAction({ type: 'remove' }), null);
  });
});

describe('store', () => {
  test('binding is inherited, survives a restart, and a config patch cannot move a chat', async () => {
    const dir = tempDir('acc-store');
    const store = new LocalStore(dir);
    const project = store.addProject(tempDir('proj'));
    const base = { projectId: project.id, provider: 'claude' as const, model: 'haiku' };
    const old = store.createSession(base);
    assert.equal('claudeAccountId' in old, false, 'a single-account install stores nothing new');
    store.updateSettings({ claudeAccounts: [profile('work'), profile('home')], defaultClaudeAccountId: 'work' });
    const s = store.createSession(base);
    const child = store.createSession({ ...base, parentId: s.id });
    const oldChild = store.createSession({ ...base, parentId: old.id });
    const pinned = store.createSession({ ...base, claudeAccountId: null });
    store.updateSettings({ defaultClaudeAccountId: 'home' });
    store.updateSessionConfig(s.id, { model: 'sonnet', claudeAccountId: 'home' } as never);
    assert.deepEqual([old, s, child, oldChild, pinned].map((x) => x.claudeAccountId), [undefined, 'work', 'work', undefined, undefined]);
    store.saveNow();
    const again = new LocalStore(dir);
    assert.equal(again.getSessionSummary(s.id)!.claudeAccountId, 'work');
    assert.equal(again.getSessionSummary(old.id)!.claudeAccountId, undefined);
    assert.equal(again.getSettings().claudeAccounts!.length, 2);
  });
});

/** A CLI whose login is a file `who` in its config folder. Logs what it was started with. */
const FAKE_CLAUDE = String.raw`
const fs = require('fs');
const path = require('path');
const here = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('0.0.0 (fake)'); process.exit(0); }
const dir = process.env.CLAUDE_CONFIG_DIR || '(main)';
fs.appendFileSync(path.join(here, 'calls.log'), JSON.stringify({ args, dir, key: process.env.ANTHROPIC_API_KEY || '' }) + '\n');
const whoFile = dir === '(main)' ? path.join(here, 'main-who') : path.join(dir, 'who');
const who = fs.existsSync(whoFile) ? fs.readFileSync(whoFile, 'utf8') : '';
if (args[0] === 'auth') {
  if (args[1] === 'logout') { fs.rmSync(whoFile, { force: true }); process.exit(0); }
  console.log(JSON.stringify({ loggedIn: !!who, authMethod: who ? 'claude.ai' : 'none', email: who || undefined, subscriptionType: who ? 'max' : undefined, configDirectory: dir === '(main)' ? undefined : dir }));
  process.exit(who ? 0 : 1);
}
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const line of lines) {
    const ev = JSON.parse(line);
    if (ev.type === 'control_request' && ev.request.subtype === 'get_usage') {
      const n = who ? who.length : 0;
      const modeFile = path.join(here, 'mode');
      const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, 'utf8') : '';
      const reply = (response) => say({ type: 'control_response', response: { request_id: ev.request_id, ...response } });
      if (mode) console.error('stderr with token sk-ant-oat01-not-real');
      if (mode === 'outdated') { reply({ subtype: 'error', error: 'Unsupported control request sk-ant-oat01-not-real' }); continue; }
      if (mode === 'offline') { reply({ subtype: 'success', response: { rate_limits_available: true, rate_limits: null } }); continue; }
      if (mode === 'crash') process.exit(3);
      say({ type: 'control_response', response: { subtype: 'success', request_id: ev.request_id, response: { rate_limits_available: !!who, rate_limits: who ? { five_hour: { utilization: n }, seven_day: { utilization: n } } : null } } });
    }
    if (ev.type !== 'user') continue;
    if (ev.message.content.startsWith('limit')) say({ type: 'result', is_error: true, result: "You've hit your 5-hour limit \u00b7 resets 11:40pm (Europe/London)", session_id: 'fake-session' });
    else say({ type: 'result', is_error: false, result: 'done', session_id: 'fake-session', usage: { input_tokens: 1, output_tokens: 1 } });
  }
});
process.stdin.on('end', () => process.exit(0));
`;

const runners: CliRunner[] = [];
after(() => runners.forEach((r) => r.stopAll()));

function app(extra: Partial<ClaudeAccountsDeps> = {}) {
  clearResolveBinaryCache();
  const dir = tempDir('acc');
  const script = path.join(dir, 'fake-claude.js');
  fs.writeFileSync(script, FAKE_CLAUDE);
  fs.writeFileSync(path.join(dir, 'main-who'), 'main@example.invalid');
  const dataDir = path.join(dir, 'data');
  const store = new LocalStore(dataDir);
  store.updateSettings({ customCliPaths: { claude: script } });
  const events: StreamEventPayload[] = [];
  const runner = new CliRunner(store, (e) => void events.push(e));
  runners.push(runner);
  const terminals: ProviderSetupPlan[] = [];
  const service = new ClaudeAccountsService({
    dataDir,
    getSettings: () => store.getSettings(),
    updateSettings: (p) => store.updateSettings(p),
    sessions: () => store.getSnapshot().sessions,
    getSession: (id) => store.getSessionSummary(id) ?? undefined,
    isBusy: (id) => runner.isSessionBusy(id),
    releaseIdle: (id) => runner.releaseIdleProcess(id),
    saveSession: () => store.scheduleSave(),
    resolveLaunch: async () => ({ exe: process.execPath, prefixArgs: [script] }),
    liveUsage: (id) => runner.requestLiveClaudeUsage(2000, id),
    onChanged: () => {},
    openTerminal: async (plan) => (terminals.push(plan), { ok: true }),
    ...extra,
  });
  const project = store.addProject(tempDir('proj'));
  const add = async (label: string, email?: string) => {
    const res = await service.act({ type: 'add', label });
    assert.ok(res.ok, res.error);
    const account = store.getSettings().claudeAccounts!.find((a) => a.label === label)!;
    if (email) fs.writeFileSync(path.join(account.configDir, 'who'), email);
    return account;
  };
  const chat = (claudeAccountId?: string | null) => store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku', claudeAccountId });
  const send = async (id: string, prompt = 'hi') => {
    const before = events.filter((e) => e.type === 'run-finished' && e.sessionId === id).length;
    const r = await runner.sendMessage({ sessionId: id, prompt });
    assert.ok(r.ok, r.error);
    assert.ok(await waitFor(() => events.filter((e) => e.type === 'run-finished' && e.sessionId === id).length > before, 15000));
  };
  const calls = (): { args: string[]; dir: string; key: string }[] =>
    fs.existsSync(path.join(dir, 'calls.log')) ? fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { dir, dataDir, store, runner, service, events, terminals, add, chat, send, calls };
}

describe('accounts service', () => {
  test('add, sign in, list: each account shows its own login', async () => {
    const a = app();
    const work = await a.add('Work');
    assert.ok(work.configDir.startsWith(path.join(a.dataDir, 'claude-accounts')));
    assert.equal((await a.service.act({ type: 'add', label: 'work' })).ok, false, 'names are unique');
    assert.ok((await a.service.act({ type: 'login', id: work.id })).ok);
    assert.equal(a.terminals.length, 1);
    let views = await a.service.list(true);
    assert.deepEqual(views.map((v) => [v.label === 'Work', v.state, v.email]), [
      [false, 'signed_in', 'main@example.invalid'],
      [true, 'signed_out', undefined],
    ]);
    fs.writeFileSync(path.join(work.configDir, 'who'), 'work@example.invalid');
    views = await a.service.list(true);
    assert.equal(views[1].email, 'work@example.invalid');
    assert.equal(views[1].plan, 'max');
    assert.equal(views[1].sameLoginAs, undefined);
    const twin = await a.add('Again', 'main@example.invalid');
    views = await a.service.list(true);
    assert.ok(views.find((v) => v.id === twin.id)!.sameLoginAs, 'the same login twice is pointed out');
  });

  test("this PC's own login is never signed in, out or removed here", async () => {
    const a = app();
    for (const type of ['login', 'logout', 'remove'] as const) {
      assert.equal((await a.service.act({ type, id: MAIN_CLAUDE_ACCOUNT })).ok, false, type);
    }
    assert.equal(a.calls().length, 0);
    assert.ok(fs.existsSync(path.join(a.dir, 'main-who')));
  });

  test('a different login in the same account pauses its chats until confirmed', async () => {
    const a = app();
    const work = await a.add('Work', 'work@example.invalid');
    const s = a.chat(work.id);
    await a.service.list(true);
    fs.writeFileSync(path.join(work.configDir, 'who'), 'other@example.invalid');
    const views = await a.service.list(true);
    assert.deepEqual(views[1].loginChanged, { from: 'work@example.invalid', to: 'other@example.invalid' });
    const before = a.calls().length;
    const refused = await a.runner.sendMessage({ sessionId: s.id, prompt: 'hi' });
    assert.match(refused.error || '', /different login/);
    await assert.rejects(a.service.getUsage(work.id), /different login/);
    assert.equal(a.calls().length, before, 'nothing ran');
    assert.ok((await a.service.act({ type: 'confirm-login', id: work.id })).ok);
    await a.send(s.id);
  });

  test('a CLI that reports another folder is an error, not that login', async () => {
    const a = app({ runAuth: async () => ({ code: 0, stdout: JSON.stringify({ loggedIn: true, email: 'x@example.invalid', configDirectory: path.join(os.tmpdir(), 'elsewhere') }) }) });
    await a.add('Work');
    const view = (await a.service.list(true))[1];
    assert.equal(view.state, 'error');
    assert.equal(view.email, undefined);
  });

  test('remove keeps chats bound, never moves them, and restore brings them back', async () => {
    const a = app();
    const work = await a.add('Work', 'work@example.invalid');
    const s = a.chat(work.id);
    await a.send(s.id);
    a.store.updateSettings({ defaultClaudeAccountId: work.id });
    assert.ok((await a.service.act({ type: 'remove', id: work.id })).ok);
    assert.equal(a.store.getSettings().defaultClaudeAccountId, undefined);
    assert.equal(s.claudeAccountId, work.id);
    assert.ok(fs.existsSync(work.configDir), 'the folder stays');
    assert.equal(fs.existsSync(path.join(work.configDir, 'who')), false, 'signed out through the CLI');
    const refused = await a.runner.sendMessage({ sessionId: s.id, prompt: 'hi' });
    assert.match(refused.error || '', /was removed/);
    assert.equal(s.messages.length, 2, 'the refused message left no trace');
    assert.ok((await a.service.act({ type: 'restore', id: work.id })).ok);
    await a.send(s.id, 'again');
    assert.equal(a.calls().filter((c) => c.args[0] === '-p').every((c) => c.dir === work.configDir), true);

    const unused = await a.add('Unused');
    assert.ok((await a.service.act({ type: 'remove', id: unused.id })).ok);
    assert.equal(a.store.getSettings().claudeAccounts!.some((x) => x.id === unused.id), false, 'nothing to keep it for');
  });

  test('an account with running chats is not signed out or removed', async () => {
    const a = app({ isBusy: () => true });
    const work = await a.add('Work', 'work@example.invalid');
    a.chat(work.id);
    for (const type of ['login', 'logout', 'remove'] as const) {
      const res = await a.service.act({ type, id: work.id });
      assert.match(res.error || '', /running on this account/, type);
    }
    assert.equal(a.calls().length, 0);
    assert.equal(a.terminals.length, 0);
  });

  test("an existing folder: not this PC's login, not one twice, and its login is left alone on remove", async () => {
    const a = app();
    const own = path.join(os.homedir(), '.claude');
    fs.mkdirSync(own, { recursive: true });
    assert.match((await a.service.act({ type: 'add', label: 'Dup', existingFolder: true }, own)).error || '', /own Claude login/);
    assert.match((await a.service.act({ type: 'add', label: 'Home', existingFolder: true }, os.homedir())).error || '', /contains your profile/);
    assert.match((await a.service.act({ type: 'add', label: 'Net', existingFolder: true }, '\\\\host\\share')).error || '', /on this PC/);
    const dir = tempDir('claude-work');
    fs.writeFileSync(path.join(dir, 'who'), 'work@example.invalid');
    assert.ok((await a.service.act({ type: 'add', label: 'Work', existingFolder: true }, dir)).ok);
    assert.match((await a.service.act({ type: 'add', label: 'Work 2', existingFolder: true }, dir)).error || '', /already belongs/);
    const id = a.store.getSettings().claudeAccounts![0].id;
    assert.ok((await a.service.act({ type: 'remove', id })).ok);
    assert.ok(fs.existsSync(path.join(dir, 'who')));
  });

  test('a chat moves to another account only before its first message', async () => {
    const a = app();
    const work = await a.add('Work', 'work@example.invalid');
    const s = a.chat(null);
    assert.equal(a.service.setSessionAccount(s.id, 'nope').ok, false);
    assert.ok(a.service.setSessionAccount(s.id, work.id).ok);
    assert.ok(a.service.setSessionAccount(s.id, MAIN_CLAUDE_ACCOUNT).ok);
    assert.equal('claudeAccountId' in s, false);
    await a.send(s.id);
    assert.match(a.service.setSessionAccount(s.id, work.id).error || '', /already started/);
    assert.equal(s.claudeAccountId, undefined);
  });
});

describe('limits per account', () => {
  test('each account reports its own, from a live chat or a probe, and never the other one', async () => {
    const a = app();
    const work = await a.add('Work', 'w@x.invalid'); // 11 characters: 11% used
    const home = await a.add('Home', 'home@xx.invalid'); // 15
    const used = async (id: string) => (await a.service.getUsage(id, true)).limits.find((l) => l.id === 'five_hour')!.usedPct;
    await a.send(a.chat(work.id).id);
    const before = a.calls().length;
    assert.equal(await used(work.id), 11);
    assert.equal(a.calls().length, before, 'the live chat answered');
    assert.equal(await used(home.id), 15);
    const probe = a.calls().at(-1)!;
    assert.equal(probe.dir, home.configDir);
    assert.ok(probe.args.includes('--no-session-persistence') && probe.args.includes('--strict-mcp-config'));
    assert.equal(await a.runner.requestLiveClaudeUsage(200), null, "this PC's login has no live chat, and Work's is not asked for it");
    fs.rmSync(path.join(home.configDir, 'who'));
    await assert.rejects(a.service.getUsage(home.id, true), /no plan limits/);
    await assert.rejects(a.service.getUsage(home.id), /no plan limits/, 'signed out: the earlier reading is gone');
  });

  test("this PC's login is read with its own folder, plan and reset check included", async () => {
    const a = app();
    await a.add('Work', 'w@x.invalid');
    usage.resetClaudeUsageCache();
    usage.setLiveClaudeUsageProvider(() => a.runner.requestLiveClaudeUsage(200));
    usage.setClaudeUsageProbe(() => a.service.probeMainUsage());
    const opened: string[] = [];
    const plan = new ClaudePlanService({
      readAuthStatus: () => runClaudeAuthStatus({ exe: process.execPath, prefixArgs: [path.join(a.dir, 'fake-claude.js')] }),
      refreshUsage: usage.refreshClaudeUsage,
      openExternal: async (url) => void opened.push(url),
    });
    const main = await plan.get();
    assert.equal(main.label, 'Claude Max');
    const res = await plan.openResetPage({ accountKey: main.accountKey, confirmed: true });
    assert.ok(res.ok && res.before?.limits[0].usedPct === 'main@example.invalid'.length);
    assert.equal(opened.length, 1);
    assert.ok(a.calls().every((c) => c.dir === '(main)'), "Work's folder is not used");

    // The CLI stops answering: no plan or limits are made up, and the page still opens
    fs.writeFileSync(path.join(a.dir, 'mode'), 'outdated');
    const later = await plan.openResetPage({ accountKey: main.accountKey, confirmed: true });
    assert.ok(later.ok && later.before === null);
    assert.equal((await usage.getClaudeUsage()).source, 'cached');
    usage.setLiveClaudeUsageProvider(null);
    usage.setClaudeUsageProbe(null);
    usage.resetClaudeUsageCache();
  });

  test('an outdated, offline, crashing or missing CLI: the last reading marked old, then an error, and nothing secret logged', async () => {
    const logged: string[] = [];
    const real = { log: console.log, warn: console.warn, error: console.error };
    for (const k of ['log', 'warn', 'error'] as const) console[k] = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
    try {
      let clock = Date.now();
      let missing = false;
      const a: ReturnType<typeof app> = app({
        now: () => clock,
        resolveLaunch: async () => (missing ? null : { exe: process.execPath, prefixArgs: [path.join(a.dir, 'fake-claude.js')] }),
      });
      const work = await a.add('Work', 'w@x.invalid');
      const mode = (m: string) => fs.writeFileSync(path.join(a.dir, 'mode'), m);
      const errors: string[] = [];
      const bothFail = async (want: RegExp) => {
        for (const read of [() => a.service.getUsage(work.id, true), () => a.service.probeMainUsage()]) {
          await assert.rejects(read(), (err: Error) => (errors.push(err.message), want.test(err.message)));
        }
      };
      const at = new Date(clock).toISOString();
      assert.equal((await a.service.getUsage(work.id)).source, 'live');
      mode('outdated');
      await bothFail(/^This version of Claude Code can't report plan limits\.$/);
      const stale = await a.service.getUsage(work.id);
      assert.deepEqual([stale.source, stale.fetchedAt, stale.limits[0].usedPct], ['cached', at, 11]);
      mode('offline');
      await bothFail(/couldn't read plan limits right now/);
      mode('crash');
      await bothFail(/closed before it reported/);
      missing = true;
      await bothFail(/was not found/);
      clock += 16 * 60_000;
      await assert.rejects(a.service.getUsage(work.id), /was not found/, 'too old to show');
      assert.doesNotMatch([...logged, ...errors].join('\n'), /sk-ant|x\.invalid|example\.invalid/);
    } finally {
      Object.assign(console, real);
    }
  });
});

describe('running chats', () => {
  test('a chat runs in its own folder without inherited credentials, side by side with the main login', async () => {
    const a = app();
    const work = await a.add('Work', 'work@example.invalid');
    process.env.ANTHROPIC_API_KEY = 'fixture-key';
    try {
      await a.send(a.chat(work.id).id);
      await a.send(a.chat(null).id);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
    assert.deepEqual(a.calls().map((c) => [c.dir, c.key]), [
      [work.configDir, ''],
      ['(main)', 'fixture-key'],
    ]);
  });

  test("an added account's limit leaves the provider-wide warning and the chat's account alone", async () => {
    const a = app();
    const work = await a.add('Work', 'work@example.invalid');
    const s = a.chat(work.id);
    await a.send(s.id, 'limit');
    assert.equal(s.status, 'rate_limited');
    assert.equal(s.claudeAccountId, work.id);
    assert.equal(a.store.getSettings().budgets.claude.rateLimitMessage, undefined);
    assert.equal(a.events.find((e) => e.type === 'provider-rate-limited')!.claudeAccountId, work.id);
    const main = a.chat(null);
    await a.send(main.id, 'limit');
    assert.match(a.store.getSettings().budgets.claude.rateLimitMessage || '', /limit/);
  });
});

describe('sign-in window', () => {
  const script = (plan: ProviderSetupPlan): string => {
    assert.equal(plan.kind, 'terminal');
    const args = (plan as { args: string[] }).args;
    assert.ok(args.every((x) => !x.includes(';')), 'Windows Terminal splits arguments at ;');
    return Buffer.from(args.at(-1)!, 'base64').toString('utf16le');
  };

  test("runs Claude Code's own sign-in", () => {
    const text = script(buildClaudeLoginPlan({ exe: 'C:\\bin\\claude.exe', prefixArgs: [] }, "C:\\O\u2019Neil's\\work"));
    assert.match(text, /& 'C:\\bin\\claude\.exe' 'auth' 'login' '--claudeai'/);
    assert.ok(text.includes("$env:CLAUDE_CONFIG_DIR = 'C:\\O\u2019\u2019Neil''s\\work'"));
  });
});
