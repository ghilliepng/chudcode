// @timeout 240
// Starting dashboard tasks: top-level chats, the queue's limit, "Start now" and starting again.
// Real store, session tools and git; fake runner.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RoadmapService } from '../../electron/roadmap/service';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import { LocalStore } from '../../electron/store';
import { validateRoadmapStartNow, type RoadmapStartsSettings } from '../../shared/roadmapIpc';
import { DEFAULT_LOAD_LIMITS } from '../../shared/roadmapLoad';
import { startable, startWarnings, type Job } from '../../shared/roadmap';
import { sessionActivityWithDescendants } from '../../shared/roadmapSession';
import type { Session, StreamEventPayload } from '../../shared/types';
import { hiddenPmChats } from '../../src/components/roadmap/pmVisibility';
import { withStartAgain, type RoadmapTask } from '../../src/components/roadmap/roadmapDashboard.logic';
import { git, makeRepo, tempDir, waitFor } from '../helpers/tmp';
import { fakeRunner } from '../helpers/fakeRunner';

const OPUS = { provider: 'claude', model: 'claude-opus-5-6', effort: 'high' } as const;
const kick = { taskId: 'T-1', title: 'Fix the door', provider: 'claude', model: 'claude-sonnet-5-6', effort: 'high' } as const;
const host = { cpu: 5, ram: 20, gpu: 5, diskGB: 90, vramMB: 9000, processes: [], at: '' };
const idleLoad = () => ({
  cpuPct: 5,
  cpuThreads: 64,
  ram: { typicalGB: 8, peakGB: 8, totalGB: 64 },
  commit: null,
  gpu: null,
  seconds: 300,
  at: Date.now(),
});
const settings: Omit<RoadmapStartsSettings, 'ids'> = {
  limits: DEFAULT_LOAD_LIMITS,
  windows: [],
  quota: { 'claude-sonnet': 50, 'claude-opus': 50 },
};
const job = (id: string, over: Partial<Job> = {}): Job => ({
  id,
  title: `Task ${id}`,
  summary: 'x',
  acceptance: ['opens'],
  ownedPaths: [`${id}.txt`],
  model: 'claude-sonnet',
  verifier: 'none',
  effort: 'high',
  resourceProfile: 'light',
  estimatedQuotaPercent: 1,
  status: 'todo',
  phase: 'ready',
  ...over,
});
const approval = () => ({ token: randomUUID(), expiresAt: new Date(Date.now() + 86_000_000).toISOString() });
const queued = (id: string, over: Partial<Job> = {}) => job(id, { phase: 'queued', startApproval: approval(), ...over });

function setup() {
  const store = new LocalStore(tempDir('data'));
  const project = store.addProject(makeRepo());
  const base = fakeRunner();
  const runner = Object.assign(base, {
    sendMessage: async (req: { sessionId: string; prompt: string }, internal: { origin?: never } = {}) => {
      base.state.sent.push({ sessionId: req.sessionId, prompt: req.prompt, origin: internal.origin });
      const s = store.getSession(req.sessionId);
      if (s) s.status = 'running';
      return { ok: true } as { ok: boolean; error?: string };
    },
  });
  const events: StreamEventPayload[] = [];
  const mgmt = new SessionMgmtService(store, runner, (ev) => void events.push(ev), { approvalTimeoutMs: 300 });
  const service = new RoadmapService({
    store,
    runner,
    worktrees: mgmt,
    emit: (ev) => void events.push(ev),
    stateDir: tempDir('state'),
    sampleHost: async () => ({ ...host, at: new Date().toISOString(), load: idleLoad() }),
  });
  (service as unknown as { stopped: boolean }).stopped = false; // launches without the timer
  const file = path.join(project.path, 'ROADMAP.json');
  const read = () => fs.readFileSync(file, 'utf8');
  const task = (id = 'T-1'): Job => JSON.parse(read()).milestones[0].tasks.find((t: Job) => t.id === id);
  /** Writes the roadmap through the dashboard's own path, approving every task that carries an approval. */
  const plan = async (tasks: Job[], over: Partial<RoadmapStartsSettings> = {}) => {
    const before = JSON.stringify({ version: 1, milestones: [] });
    fs.writeFileSync(file, before);
    const res = await service.write({
      projectId: project.id,
      contents: JSON.stringify({ version: 1, milestones: [{ tasks }] }),
      expectedRoadmap: before,
      roadmapStarts: { ...settings, ...over, ids: tasks.filter((t) => t.startApproval).map((t) => t.id) },
    });
    assert.deepEqual(res, { ok: true });
  };
  const start = (taskId = 'T-1', confirmed = false) =>
    service.startNow({ projectId: project.id, taskId, confirmed, settings });
  const byRole = (role: string) => store.getSnapshot().sessions.filter((s) => s.roadmapTask?.role === role);
  const commit = (s: Session) => {
    const wt = s.worktree!;
    git(wt.path, 'commit', '--allow-empty', '-m', 'door');
    const head = git(wt.path, 'rev-parse', 'HEAD').trim();
    const report = git(wt.path, 'rev-parse', '--path-format=absolute', '--git-path', 't3-report.json').trim();
    fs.writeFileSync(report, JSON.stringify({ commit: head, criteria: [{ criterion: 'opens', passed: true, evidence: 'ran it' }], remainingIssues: [] }));
    return head;
  };
  const finish = (s: Session, text = 'Done.') => {
    s.status = 'idle';
    s.messages.push({ id: randomUUID(), role: 'assistant', content: text, timestamp: Date.now() });
    s.messageCount = s.messages.length;
    mgmt.observe({ type: 'run-finished', sessionId: s.id });
  };
  const chat = (over: Partial<Session> = {}) =>
    Object.assign(store.createSession({ projectId: project.id, title: 'chat', permissionMode: 'auto', ...OPUS }), over);
  return { store, project, runner, mgmt, service, file, read, task, plan, start, byRole, commit, finish, chat };
}

describe('dashboard tasks run as their own top-level chats', () => {
  test('Kick off opens a top-level chat in its own worktree and sends nothing', async () => {
    const t = setup();
    const res = await t.service.kickoff({ projectId: t.project.id, ...kick });
    assert.ok(res.ok);
    const s = t.store.getSession(res.sessionId)!;
    assert.deepEqual([s.parentId, s.startedBy, s.roadmapTask], [undefined, undefined, { id: 'T-1', role: 'worker' }]);
    assert.ok(s.worktree && fs.existsSync(s.worktree.path));
    assert.equal(t.runner.state.sent.length, 0);
    assert.equal(t.store.getSnapshot().sessions.length, 1); // no PM chat was made
  });

  test('a finished worker tells no other chat, and waits in the roadmap for the user', async () => {
    const t = setup();
    const pm = t.chat({ title: 'PM' });
    await t.plan([queued('T-1')]);
    await t.service.runPass();
    const [worker] = t.byRole('worker');
    assert.equal(worker.parentId, undefined);
    assert.match(t.runner.state.sent[0].prompt, /this task's own chat/);
    assert.match(t.runner.state.sent[0].prompt, /Never edit ROADMAP\.json and never force-push/);
    assert.match(t.runner.state.sent[0].prompt, /one reviewer session/);
    assert.match(t.runner.state.sent[0].prompt, /merge and push only where those rules say/);
    assert.match(t.runner.state.sent[0].prompt, /Start no sessions of your own/);
    assert.match(t.runner.state.sent[0].prompt, /Waiting for a review or merge is not a remainingIssues entry/);
    t.commit(worker);
    t.finish(worker);
    await t.service.runPass();
    assert.equal(t.task().phase, 'ready to merge');
    assert.deepEqual(t.runner.state.sent.filter((m) => m.sessionId === pm.id), []);
  });

  test('the separate reviewer sits under the worker, does not wake it, and its verdict stands', async () => {
    const t = setup();
    await t.plan([queued('T-1', { verifier: 'claude-opus' })]);
    await t.service.runPass();
    const [worker] = t.byRole('worker');
    const head = t.commit(worker);
    t.finish(worker);
    await t.service.runPass();
    const [reviewer] = t.byRole('reviewer');
    assert.equal(reviewer.parentId, worker.id);
    assert.equal(t.task().phase, 'verifying');
    const reviewPrompt = t.runner.state.sent.find((m) => m.sessionId === reviewer.id)!.prompt;
    assert.match(reviewPrompt, /Never edit ROADMAP\.json, merge, push, or hand the work over yourself/);
    assert.match(reviewPrompt, /Start no sessions of your own/);
    assert.doesNotMatch(reviewPrompt, /one reviewer session/);
    // The reviewer working does not read as the worker having resumed.
    await t.service.runPass();
    assert.equal(t.task().phase, 'verifying');
    assert.equal(t.task().reviewThreadId, reviewer.id);
    const verdict = git(reviewer.worktree!.path, 'rev-parse', '--path-format=absolute', '--git-path', 't3-review.json').trim();
    fs.writeFileSync(verdict, JSON.stringify({ commit: head, passed: true, findings: '' }));
    t.finish(reviewer, 'Passed.');
    await new Promise((r) => setTimeout(r, 1500)); // long enough for a turn-end note to go out
    await t.service.runPass();
    assert.equal(t.task().phase, 'ready to merge');
    assert.equal(t.runner.state.sent.filter((m) => m.sessionId === worker.id).length, 1);
    assert.equal(t.byRole('reviewer').length, 1);
  });

  test('a local merge that is never pushed closes the task, also with the worktree gone', async () => {
    const t = setup();
    const repo = t.project.path;
    const bare = tempDir('origin');
    git(bare, 'init', '--bare');
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'push', 'origin', 'HEAD');
    await t.plan([queued('T-1')]);
    await t.service.runPass();
    const [worker] = t.byRole('worker');
    t.commit(worker);
    t.finish(worker);
    await t.service.runPass();
    git(repo, 'merge', '--no-ff', '-m', 'Merge door', worker.worktree!.branch);
    git(repo, 'worktree', 'remove', '--force', worker.worktree!.path);
    git(repo, 'branch', '-D', worker.worktree!.branch);
    await t.service.runPass();
    assert.deepEqual([t.task().phase, t.task().status], ['done', 'done']);
  });

  test('a worker that already had its work reviewed and merged does not get a second review', async () => {
    const t = setup();
    const repo = t.project.path;
    const bare = tempDir('origin');
    git(bare, 'init', '--bare');
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'push', 'origin', 'HEAD');
    await t.plan([queued('T-1', { verifier: 'claude-opus' })]);
    await t.service.runPass();
    const [worker] = t.byRole('worker');
    assert.match(
      t.runner.state.sent[0].prompt,
      /Unless this task or the project's rules have you get your own review and merge your own work, the server requests independent review/,
    );
    const head = t.commit(worker);
    // The worker merges its reviewed branch locally onto the target branch before finishing.
    git(repo, 'merge', '--no-ff', '-m', 'Merge reviewed task', worker.worktree!.branch);
    t.finish(worker);
    await t.service.runPass();
    assert.deepEqual([t.task().phase, t.task().status], ['done', 'done']);
    assert.equal(t.task().integratedCommit, head);
    assert.equal(t.byRole('reviewer').length, 0);
  });

  test('a worker that already merged onto a listed mergeBranch does not get a second review', async () => {
    const t = setup();
    const repo = t.project.path;
    const milestoneDir = tempDir('milestone');
    const base = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'worktree', 'add', '-b', 'milestone/m1', milestoneDir, base);
    const before = JSON.stringify({ version: 1, milestones: [] });
    fs.writeFileSync(t.file, before);
    const task = queued('T-1', { verifier: 'claude-opus' });
    const res = await t.service.write({
      projectId: t.project.id,
      contents: JSON.stringify({ version: 1, mergeBranches: ['milestone/m1'], milestones: [{ tasks: [task] }] }),
      expectedRoadmap: before,
      roadmapStarts: { ...settings, ids: ['T-1'] },
    });
    assert.deepEqual(res, { ok: true });
    await t.service.runPass();
    const [worker] = t.byRole('worker');
    const head = t.commit(worker);
    git(milestoneDir, 'merge', '--no-ff', '-m', 'Merge reviewed task', worker.worktree!.branch);
    t.finish(worker);
    await t.service.runPass();
    assert.deepEqual([t.task().phase, t.task().status], ['done', 'done']);
    assert.equal(t.task().integratedCommit, head);
    assert.equal(t.byRole('reviewer').length, 0);
  });
});

describe('the queue has no fixed number of tasks at once', () => {
  test('neither other chats nor running dashboard tasks hold it while the PC has room', async () => {
    const t = setup();
    const main = t.chat();
    for (let i = 0; i < 4; i++) t.chat({ parentId: main.id, startedBy: main.id, status: 'running' });
    const ids = ['T-1', 'T-2', 'T-3', 'T-4'];
    await t.plan(ids.map((id) => queued(id)));
    for (const _ of ids) await t.service.runPass();
    assert.deepEqual(ids.map((id) => t.task(id).phase), ids.map(() => 'running'));
    assert.equal(t.byRole('worker').length, 4);
  });
});

describe('Start now', () => {
  test('starts with 4 sub-sessions and 2 dashboard tasks already working', async () => {
    const t = setup();
    const main = t.chat();
    for (let i = 0; i < 4; i++) t.chat({ parentId: main.id, startedBy: main.id, status: 'running' });
    await t.plan(['T-1', 'T-2', 'T-3'].map((id) => queued(id)));
    await t.service.runPass();
    await t.service.runPass();
    const res = await t.start('T-3');
    assert.ok(res.ok);
    assert.equal(t.task('T-3').linkedThreadId, res.sessionId);
    assert.equal(t.store.getSession(res.sessionId)!.parentId, undefined);
    assert.equal(t.runner.state.sent.filter((m) => m.sessionId === res.sessionId).length, 1);
  });

  test('starts while the queue is paused, over pace and out of quota; the rest of the queue stays paused', async () => {
    const t = setup();
    const tight = { paused: true, paceOnly: true, paceDelta: { 'claude-sonnet': -20 }, quota: { 'claude-sonnet': 0 } };
    await t.plan([queued('T-1'), queued('T-2')], tight);
    await t.service.runPass();
    assert.equal(t.task().queueReason, 'Queue paused');
    const other = t.task('T-2').startApproval;
    const res = await t.service.startNow({ projectId: t.project.id, taskId: 'T-1', confirmed: false, settings: { ...settings, ...tight } });
    assert.ok(res.ok);
    await t.service.runPass();
    assert.deepEqual([t.task('T-2').phase, t.task('T-2').startApproval], ['queued', other]);
    assert.equal(t.byRole('worker').length, 1);
  });

  test('works on a ready task that was never approved, and leaves waiting approvals valid', async () => {
    const t = setup();
    await t.plan([job('T-1'), queued('T-2')], { paused: true });
    assert.ok((await t.start('T-1')).ok);
    await t.service.write({
      projectId: t.project.id,
      contents: t.read(),
      expectedRoadmap: t.read(),
      roadmapStarts: { ...settings, ids: [], paused: false },
    });
    await t.service.runPass();
    assert.equal(t.task('T-2').phase, 'running');
  });

  test('two clicks and a scheduler pass at the same moment start one chat', async () => {
    const t = setup();
    await t.plan([queued('T-1')]);
    const [a, pass, b] = await Promise.all([t.start(), t.service.runPass(), t.start()]);
    assert.equal(pass, undefined);
    assert.deepEqual([a.ok, b.ok], [true, false]);
    assert.match((b as { error: string }).error, /already has a chat/);
    assert.equal(t.byRole('worker').length, 1);
    // The other way round: the pass is first.
    const u = setup();
    await u.plan([queued('T-1')]);
    const [, c] = await Promise.all([u.service.runPass(), u.start()]);
    assert.equal(c.ok, false);
    assert.equal(u.byRole('worker').length, 1);
  });

  test('names what it waits for or clashes with, and starts once that is confirmed', async () => {
    const t = setup();
    await t.plan([queued('T-1'), job('T-2'), job('T-3', { dependsOn: ['T-2'], ownedPaths: ['T-1.txt'], locks: ['blender'] })]);
    await t.service.runPass();
    const res = await t.start('T-3');
    assert.ok(!res.ok && 'confirm' in res);
    assert.equal(res.confirm.length, 2);
    assert.match(res.confirm[0], /waits for T-2/);
    assert.match(res.confirm[1], /T-1 .*same files/);
    assert.equal(t.task('T-3').phase, 'ready');
    assert.ok((await t.start('T-3', true)).ok);
  });

  test('still wants design decisions answered and acceptance criteria written', async () => {
    const t = setup();
    await t.plan([job('T-1', { decisions: [{ id: 'd', question: 'Which door?' }] }), job('T-2', { acceptance: [] }), job('T-3', { phase: 'rejected' })]);
    for (const [id, why] of [['T-1', /Answer 1 design decision/], ['T-2', /acceptance/], ['T-3', /rejected/]] as const) {
      const res = await t.start(id, true);
      assert.ok(!res.ok && 'error' in res);
      assert.match(res.error, why);
    }
    assert.equal(t.byRole('worker').length, 0);
  });
});

describe('a task whose chat is gone', () => {
  const cases: [string, (t: ReturnType<typeof setup>, s: Session) => void][] = [
    ['stopped', (t, s) => t.finish(s, 'partly done')],
    ['archived', (_t, s) => void Object.assign(s, { status: 'idle', archived: true })],
    ['deleted', (t, s) => t.store.deleteSession(s.id)],
  ];
  for (const [how, end] of cases) {
    test(`${how}: queue again and start now both take it in one step`, async () => {
      for (const way of ['queue', 'start'] as const) {
        const t = setup();
        await t.plan([queued('T-1')]);
        await t.service.runPass();
        const [first] = t.byRole('worker');
        end(t, first);
        await t.service.runPass(); // the scheduler notices and marks it blocked
        assert.equal(t.task().phase, 'blocked');
        if (way === 'start') assert.ok((await t.start()).ok);
        else {
          const doc = JSON.parse(t.read());
          doc.milestones[0].tasks[0] = withStartAgain(doc.milestones[0].tasks[0] as RoadmapTask, randomUUID(), Date.now());
          const res = await t.service.write({
            projectId: t.project.id,
            contents: JSON.stringify(doc),
            expectedRoadmap: t.read(),
            roadmapStarts: { ...settings, ids: ['T-1'] },
          });
          assert.deepEqual(res, { ok: true });
          await t.service.runPass();
        }
        assert.equal(t.task().phase, 'running');
        assert.notEqual(t.task().linkedThreadId, first.id);
      }
    });
  }

  test('queueing again is refused while its chat works', async () => {
    const t = setup();
    await t.plan([queued('T-1')]);
    await t.service.runPass();
    const doc = JSON.parse(t.read());
    doc.milestones[0].tasks[0] = withStartAgain(doc.milestones[0].tasks[0] as RoadmapTask, randomUUID(), Date.now());
    const res = await t.service.write({
      projectId: t.project.id,
      contents: JSON.stringify(doc),
      expectedRoadmap: t.read(),
      roadmapStarts: { ...settings, ids: ['T-1'] },
    });
    assert.equal(res.ok, false);
    assert.equal(t.task().phase, 'running');
  });

  test('which tasks are offered', () => {
    const linked = { linkedThreadId: 's', status: 'in-progress' as const };
    assert.equal(startable(job('A'), 'missing'), 'new');
    assert.equal(startable(job('A', { phase: 'queued' }), 'missing'), 'new');
    assert.equal(startable(job('A', { phase: 'deferred' }), 'missing'), null);
    for (const phase of ['running', 'blocked', 'changes requested'] as const) {
      assert.equal(startable(job('A', { ...linked, phase }), 'closed'), 'again');
      assert.equal(startable(job('A', { ...linked, phase }), 'active'), null);
      assert.equal(startable(job('A', { ...linked, phase }), 'waiting'), null);
    }
    assert.equal(startable(job('A', { ...linked, phase: 'ready to merge' }), 'completed'), null);
    assert.equal(startable(job('A', { status: 'done', phase: 'done' }), 'missing'), null);
  });
});

test('warnings name shared locks across projects and unknown dependencies', () => {
  const a = job('A', { locks: ['blender'], dependsOn: ['Z'] });
  const elsewhere = job('B', { locks: ['blender'], ownedPaths: ['A.txt'] });
  assert.deepEqual(startWarnings(a, [a], [elsewhere]), [
    'It depends on Z, which is not in the roadmap.',
    'B (Task B) is running and uses the same lock: blender.',
  ]);
  assert.deepEqual(startWarnings(job('C'), [], [elsewhere]), []);
});

test('an archived chat is closed, even one that hit a usage limit', () => {
  const s = { id: 's', status: 'rate_limited' as const, archived: true, messageCount: 2 };
  assert.equal(sessionActivityWithDescendants(s, [], () => false), 'closed');
});

test('Start now requests from the renderer are checked', () => {
  const good = { projectId: 'p', taskId: 'T-1', confirmed: false, settings };
  const ok = validateRoadmapStartNow({ ...good, extra: 1 });
  assert.ok(typeof ok !== 'string' && !('extra' in ok));
  for (const bad of [null, { ...good, taskId: '../x' }, { ...good, confirmed: 'yes' }, { ...good, settings: null }, { ...good, projectId: 4 }])
    assert.equal(typeof validateRoadmapStartNow(bad), 'string');
});

test('a hidden PM chat shows in the sidebar while it has sub-sessions', () => {
  const refs = { a: { environmentId: 'local', projectId: 'p', threadId: 'pm' } };
  assert.deepEqual([...hiddenPmChats(refs, [])], ['pm']);
  assert.deepEqual([...hiddenPmChats(refs, [{ parentId: 'pm' }])], []);
  assert.deepEqual([...hiddenPmChats(refs, [{ parentId: 'pm', archived: true }, { parentId: 'pm', originToolUseId: 'x' }])], ['pm']);
});
