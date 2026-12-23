// @timeout 240
// Typed answers to design decisions go to the PM chat and hold their task until it has updated the plan.
// Real store, session tools and git; fake runner and clock.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GAP_MS, LIMIT_GRACE_MS, POLL_MS, QUIET_MS, REASON } from '../../electron/roadmap/planSync';
import { RoadmapService } from '../../electron/roadmap/service';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import { LocalStore } from '../../electron/store';
import { validateRoadmapAnswer, validateRoadmapTaskRef, type RoadmapStartsSettings } from '../../shared/roadmapIpc';
import { DEFAULT_LOAD_LIMITS } from '../../shared/roadmapLoad';
import type { Job } from '../../shared/roadmap';
import type { Session, StreamEventPayload } from '../../shared/types';
import { fakeRunner } from '../helpers/fakeRunner';
import { git, makeRepo, sleep, tempDir, waitFor } from '../helpers/tmp';

const settings: Omit<RoadmapStartsSettings, 'ids'> = {
  limits: DEFAULT_LOAD_LIMITS,
  windows: [],
  quota: { 'claude-sonnet': 50, 'claude-opus': 50 },
};
const question = (id: string, n = 1) => `${id}: which colour for door ${n}?`;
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
  decisions: [{ id: 'd-1', question: question(id), options: ['red', 'blue'] }],
  ...over,
});
const queued = (id: string, over: Partial<Job> = {}) =>
  job(id, {
    phase: 'queued',
    decisions: [],
    startApproval: { token: randomUUID(), expiresAt: new Date(Date.now() + 86_000_000).toISOString() },
    ...over,
  });

/** A clock that only moves when told to, and waits for what each timer sets off. */
function fakeClock() {
  let now = Date.now();
  let timers: { at: number; fn: () => void }[] = [];
  return {
    planClock: {
      now: () => now,
      setTimer: (fn: () => void, ms: number) => {
        const timer = { at: now + ms, fn };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer: unknown) => {
        timers = timers.filter((t) => t !== timer);
      },
    },
    async advance(ms: number, settled: () => Promise<void>) {
      const end = now + ms;
      await settled();
      for (;;) {
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((t) => t !== next);
        now = Math.max(now, next.at);
        next.fn();
        await settled();
      }
      now = end;
    },
  };
}

type Interrupted = 'resuming' | 'offered' | null;

function setup(opts: { pm?: boolean } = {}) {
  const store = new LocalStore(tempDir('data'));
  const project = store.addProject(makeRepo());
  const stateDir = tempDir('state');
  const clock = fakeClock();
  const base = fakeRunner();
  /** Answers the next sends get instead of going out. */
  const refusals: { ok: boolean; error?: string }[] = [];
  const events: StreamEventPayload[] = [];
  const interrupted = { value: null as Interrupted };
  const runner = Object.assign(base, {
    sendMessage: async (req: { sessionId: string; prompt: string }, internal: { origin?: never } = {}) => {
      const refusal = refusals.shift();
      if (refusal) return refusal;
      base.state.sent.push({ sessionId: req.sessionId, prompt: req.prompt, origin: internal.origin });
      const s = store.getSession(req.sessionId)!;
      s.messages.push({ id: randomUUID(), role: 'user', content: req.prompt, timestamp: clock.planClock.now() });
      s.status = 'running';
      base.state.busy.add(req.sessionId);
      return { ok: true } as { ok: boolean; error?: string };
    },
  });
  const mgmt = new SessionMgmtService(store, runner, (ev) => void events.push(ev), { approvalTimeoutMs: 300 });
  const makeService = () => {
    const service = new RoadmapService({
      store,
      runner,
      worktrees: mgmt,
      emit: (ev) => void events.push(ev),
      stateDir,
      interrupted: () => interrupted.value,
      planClock: clock.planClock,
      sampleHost: async () => ({
        ...{ cpu: 5, ram: 20, gpu: 5, diskGB: 90, vramMB: 9000, processes: [], at: new Date().toISOString() },
        load: { cpuPct: 5, cpuThreads: 64, ram: { typicalGB: 8, peakGB: 8, totalGB: 64 }, commit: null, gpu: null, seconds: 300, at: Date.now() },
      }),
    });
    (service as unknown as { stopped: boolean }).stopped = false; // no scheduler timer
    (service as unknown as { kick: () => void }).kick = () => void kicks.push(Date.now());
    service.plan.start();
    return service;
  };
  const kicks: number[] = [];
  const pm = store.createSession({ projectId: project.id, title: 'PM', provider: 'claude', model: 'claude-opus-5-6', permissionMode: 'auto' });
  if (opts.pm !== false) git(project.path, 'config', 'ch.pmChat', `local_${pm.id}`);
  const file = path.join(project.path, 'ROADMAP.json');
  const t = {
    store,
    project,
    runner,
    refusals,
    events,
    interrupted,
    kicks,
    pm,
    file,
    stateDir,
    service: makeService(),
    write: (tasks: Job[], extra: object = {}) =>
      fs.writeFileSync(file, JSON.stringify({ version: 1, ...extra, milestones: [{ title: 'M1', tasks }] }, null, 2) + '\n'),
    doc: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    task: (id = 'T-1'): Job => t.doc().milestones[0].tasks.find((x: Job) => x.id === id),
    advance: (ms: number) => clock.advance(ms, () => t.service.plan.settled()),
    answer: (taskId: string, answer: string, typed = true, decisionId = 'd-1', q = question(taskId)) =>
      t.service.answer({ projectId: project.id, taskId, decisionId, question: q, answer, typed, settings }),
    toPm: () => runner.state.sent.filter((m) => m.sessionId === pm.id),
    status: () => t.service.planStatus().map((s) => [s.taskId, s.held, s.reason]),
    /** The PM chat's turn ends. */
    end: (over: Partial<Session> = {}, reply: { isError?: boolean } = {}) => {
      runner.state.busy.delete(pm.id);
      const s = store.getSession(pm.id)!;
      s.messages.push({ id: randomUUID(), role: 'assistant', content: 'Done.', timestamp: 1, completedAt: 2, ...reply });
      Object.assign(s, { status: 'idle' }, over);
      t.service.observe({ type: 'run-finished', sessionId: pm.id });
    },
    /** Chud Code closes and opens again. `crash`: nothing got the chance to tidy up. */
    restart: ({ crash = false } = {}) => {
      if (!crash) t.service.plan.stop();
      else (t.service.plan as unknown as { active: boolean }).active = false;
      runner.state.busy.clear();
      const s = store.getSession(pm.id)!;
      if (s.status === 'running') s.status = 'idle';
      t.service = makeService();
    },
  };
  return t;
}

describe('one message per round of answers', () => {
  test('nine typed answers in a row make one message with all nine', async () => {
    const t = setup();
    const ids = Array.from({ length: 9 }, (_, i) => `T-${i + 1}`);
    t.write(ids.map((id) => job(id)));
    for (const id of ids) {
      assert.deepEqual(await t.answer(id, `My own "answer"\nfor ${id}`), { ok: true });
      await t.advance(20_000);
    }
    assert.equal(t.toPm().length, 0);
    await t.advance(QUIET_MS - 20_000 - 1);
    assert.equal(t.toPm().length, 0);
    await t.advance(1);
    assert.equal(t.toPm().length, 1);
    const [message] = t.toPm();
    assert.equal(message.origin, 'brief');
    for (const id of ids) {
      assert.ok(message.prompt.includes(`Task ${id}\n   Question:\n   ${question(id)}\n   My answer:\n   My own "answer"\n   for ${id}`), id);
      assert.equal(t.task(id).decisions![0]!.answer, `My own "answer"\nfor ${id}`);
    }
    assert.match(message.prompt, /not approval to start, queue or approve any task/);
    assert.match(message.prompt, /Read the file again before you edit it/);
    assert.ok(message.prompt.includes(t.file));
    assert.equal(t.status().length, 9);
    t.end();
    assert.deepEqual(t.status(), []);
    await t.advance(10 * QUIET_MS);
    assert.equal(t.toPm().length, 1);
  });

  test('nine answers at the same moment are all saved', async () => {
    const t = setup();
    const ids = Array.from({ length: 9 }, (_, i) => `T-${i + 1}`);
    t.write(ids.map((id) => job(id)));
    const all = await Promise.all(ids.map((id) => t.answer(id, `for ${id}`)));
    assert.ok(all.every((r) => r.ok));
    assert.deepEqual(ids.map((id) => t.task(id).decisions![0]!.answer), ids.map((id) => `for ${id}`));
    await t.advance(QUIET_MS);
    assert.equal(t.toPm().length, 1);
  });

  test('a pick is saved and sent to nobody, but starts the minute again', async () => {
    const t = setup();
    t.write([job('T-1'), job('T-2')]);
    await t.answer('T-1', 'green');
    await t.advance(QUIET_MS - 1000);
    await t.answer('T-2', 'red', false);
    assert.equal(t.task('T-2').decisions![0]!.answer, 'red');
    assert.deepEqual(t.status().map((s) => s[0]), ['T-1']);
    await t.advance(QUIET_MS - 1);
    assert.equal(t.toPm().length, 0);
    await t.advance(1);
    assert.equal(t.toPm().length, 1);
    assert.ok(!t.toPm()[0].prompt.includes('T-2'));
  });

  test('typing again replaces the unsent answer, a pick drops it, the same text sends nothing', async () => {
    const t = setup();
    t.write([job('T-1'), job('T-2'), job('T-3', { decisions: [{ id: 'd-1', question: question('T-3'), answer: 'old' }] })]);
    await t.answer('T-1', 'first');
    await t.answer('T-1', 'second');
    await t.answer('T-2', 'mine');
    await t.answer('T-2', 'blue', false);
    await t.answer('T-3', 'old');
    assert.deepEqual(t.status(), [['T-1', true, undefined]]);
    await t.advance(QUIET_MS);
    const { prompt } = t.toPm()[0];
    assert.ok(prompt.includes('second') && !prompt.includes('first') && !prompt.includes('T-2') && !prompt.includes('T-3'));
  });

  test('two projects with the same PM chat share one message', async () => {
    const t = setup();
    const other = t.store.addProject(makeRepo());
    git(other.path, 'config', 'ch.pmChat', t.pm.id);
    t.write([job('T-1')]);
    fs.copyFileSync(t.file, path.join(other.path, 'ROADMAP.json'));
    await t.answer('T-1', 'green');
    const res = await t.service.answer({ projectId: other.id, taskId: 'T-1', decisionId: 'd-1', question: question('T-1'), answer: 'pink', typed: true, settings });
    assert.ok(res.ok);
    await t.advance(QUIET_MS);
    assert.equal(t.toPm().length, 1);
    assert.ok(t.toPm()[0].prompt.includes(path.join(other.path, 'ROADMAP.json')));
    assert.match(t.toPm()[0].prompt, /green[^]*pink/);
  });
});

describe('a PM chat that is busy', () => {
  for (const [name, on, off] of [
    ['works', (t) => t.runner.state.busy.add(t.pm.id), (t) => t.runner.state.busy.delete(t.pm.id)],
    ['has a background task', (t) => t.runner.state.background.set(t.pm.id, 1), (t) => t.runner.state.background.clear()],
    ['waits for a confirmation', (t) => t.runner.state.needsUser.add(t.pm.id), (t) => t.runner.state.needsUser.clear()],
    ['is about to be resumed', (t) => (t.interrupted.value = 'resuming'), (t) => (t.interrupted.value = null)],
  ] as [string, (t: ReturnType<typeof setup>) => unknown, (t: ReturnType<typeof setup>) => unknown][]) {
    test(`gets nothing while it ${name}, then one message with everything`, async () => {
      const t = setup();
      t.write([job('T-1'), job('T-2')]);
      on(t);
      await t.answer('T-1', 'green');
      await t.advance(5 * QUIET_MS);
      await t.answer('T-2', 'pink');
      await t.advance(5 * QUIET_MS);
      assert.equal(t.toPm().length, 0);
      off(t);
      await t.advance(POLL_MS);
      assert.equal(t.toPm().length, 0); // the user's own queued messages go first
      await t.advance(GAP_MS + POLL_MS);
      assert.equal(t.toPm().length, 1);
      assert.match(t.toPm()[0].prompt, /green[^]*pink/);
      assert.deepEqual([t.runner.state.interrupted, t.runner.state.stopped], [[], []]);
    });
  }

  for (const error of ['Session is already running a turn', 'Claude is reporting a finished background task. Send again in a moment.']) {
    test(`a send refused with "${error}" is tried again`, async () => {
      const t = setup();
      t.write([job('T-1')]);
      t.refusals.push({ ok: false, error });
      await t.answer('T-1', 'green');
      await t.advance(QUIET_MS);
      assert.equal(t.toPm().length, 0);
      assert.deepEqual(t.status(), [['T-1', true, undefined]]);
      await t.advance(GAP_MS + POLL_MS);
      assert.equal(t.toPm().length, 1);
    });
  }

  test("answers typed during the PM chat's turn are the next message, and hold their task until then", async () => {
    const t = setup();
    t.write([job('T-1'), job('T-2')]);
    await t.answer('T-1', 'green');
    await t.advance(QUIET_MS);
    await t.answer('T-2', 'pink');
    await t.answer('T-1', 'dark green');
    await t.advance(2 * QUIET_MS);
    assert.equal(t.toPm().length, 1);
    t.end();
    assert.deepEqual(t.status().map((s) => s[0]).sort(), ['T-1', 'T-2']);
    await t.advance(GAP_MS + POLL_MS);
    assert.equal(t.toPm().length, 2);
    assert.ok(t.toPm()[1].prompt.includes('dark green') && t.toPm()[1].prompt.includes('pink'));
    t.end();
    assert.deepEqual(t.status(), []);
  });
});

describe('the hold', () => {
  test('keeps the scheduler, Start now and Kick off from starting the task, and lets the next one start', async () => {
    const t = setup();
    t.write([queued('T-1', { queueOrder: 1, decisions: [{ id: 'd-1', question: question('T-1'), answer: 'red' }] }), queued('T-2', { queueOrder: 2 })]);
    const raw = fs.readFileSync(t.file, 'utf8');
    const approve = await t.service.write({
      projectId: t.project.id,
      contents: raw,
      expectedRoadmap: raw,
      roadmapStarts: { ...settings, ids: ['T-1', 'T-2'] },
    });
    assert.deepEqual(approve, { ok: true });
    // Held by itself, so that only the hold can be what stops it: the approval is still there.
    const id = await t.service.plan.begin({ projectId: t.project.id, taskId: 'T-1', decisionId: 'd-1', question: question('T-1'), answer: 'x' });
    await t.service.runPass();
    assert.equal(t.task('T-1').phase, 'queued');
    assert.equal(t.task('T-1').queueReason, undefined); // nothing about the hold in the file
    assert.equal(t.task('T-2').phase, 'running');

    const start = await t.service.startNow({ projectId: t.project.id, taskId: 'T-1', confirmed: true, settings });
    assert.ok(!start.ok && 'error' in start && /being updated/.test(start.error));
    const kickoff = await t.service.kickoff({ projectId: t.project.id, taskId: 'T-1', title: 'x', provider: 'claude', model: 'claude-sonnet-5-6', effort: 'high' });
    assert.ok(!kickoff.ok && /being updated/.test(kickoff.error));

    t.service.plan.abort(id!);
    await t.service.runPass();
    assert.equal(t.task('T-1').phase, 'running');
  });

  test('is on before the answer is in the file, lifts when the turn ends, and lets the queue go on', async () => {
    const t = setup();
    t.write([job('T-1')]);
    let heldBefore: boolean | null = null;
    const plan = t.service.plan;
    const begin = plan.begin.bind(plan);
    plan.begin = async (a) => {
      const id = await begin(a);
      heldBefore = plan.held(t.project.id, 'T-1') && t.task().decisions![0]!.answer === undefined;
      return id;
    };
    await t.answer('T-1', 'green');
    assert.equal(heldBefore, true);
    await t.advance(QUIET_MS);
    assert.equal(plan.held(t.project.id, 'T-1'), true);
    assert.equal(t.kicks.length, 0);
    t.end();
    assert.equal(plan.held(t.project.id, 'T-1'), false);
    assert.equal(t.kicks.length, 1);
    const start = await t.service.startNow({ projectId: t.project.id, taskId: 'T-1', confirmed: true, settings });
    assert.ok(start.ok);
  });

  test('is undone when the answer could not be saved', async () => {
    const t = setup();
    t.write([job('T-1')]);
    const res = await t.answer('T-1', 'green', true, 'd-1', 'A question that was reworded?');
    assert.ok(!res.ok && /just changed/.test(res.error));
    assert.deepEqual(t.status(), []);
    assert.equal(t.task().decisions![0]!.answer, undefined);
  });

  test('"Start anyway" lifts it, the answer still goes out, and a new answer holds the task again', async () => {
    const t = setup();
    t.write([job('T-1')]);
    await t.answer('T-1', 'green');
    t.service.releasePlanHold({ projectId: t.project.id, taskId: 'T-1' });
    assert.deepEqual(t.status(), []);
    assert.equal(t.kicks.length, 1);
    await t.advance(QUIET_MS);
    assert.equal(t.toPm().length, 1);
    await t.answer('T-1', 'pink');
    assert.deepEqual(t.status(), [['T-1', true, undefined]]);
  });

  test("an answer takes a queued task's approval away, as before", async () => {
    const t = setup();
    t.write([queued('T-1', { decisions: [{ id: 'd-1', question: question('T-1'), answer: 'red' }] })]);
    const raw = fs.readFileSync(t.file, 'utf8');
    await t.service.write({ projectId: t.project.id, contents: raw, expectedRoadmap: raw, roadmapStarts: { ...settings, ids: ['T-1'] } });
    const tickets = () => Object.keys(JSON.parse(fs.readFileSync(path.join(t.stateDir, 'roadmap-approvals.json'), 'utf8')).tickets);
    assert.equal(tickets().length, 1);
    assert.deepEqual(await t.answer('T-1', 'blue', false), { ok: true });
    assert.equal(t.task().startApproval, undefined);
    assert.equal(tickets().length, 0);
  });
});

describe('when it fails', () => {
  test('the reason is on the task, which stays held; "Try again" sends it without another minute', async () => {
    const t = setup();
    t.write([job('T-1'), job('T-2')]);
    t.refusals.push({ ok: false, error: 'Claude CLI not found' });
    await t.answer('T-1', 'green');
    await t.advance(QUIET_MS);
    assert.deepEqual(t.status(), [['T-1', true, 'Claude CLI not found']]);
    const start = await t.service.startNow({ projectId: t.project.id, taskId: 'T-1', confirmed: true, settings });
    assert.ok(!start.ok && 'error' in start && /Try again/.test(start.error));
    await t.advance(10 * QUIET_MS);
    assert.equal(t.toPm().length, 0);
    await t.answer('T-2', 'red', false); // restarts the minute for new answers only
    t.service.retryPlan(t.project.id);
    assert.deepEqual(t.status(), [['T-1', true, undefined]]);
    await t.advance(0);
    assert.equal(t.toPm().length, 1);
    t.end();
    assert.deepEqual(t.status(), []);
  });

  test('"Try again" waits for a busy PM chat', async () => {
    const t = setup();
    t.write([job('T-1')]);
    t.refusals.push({ ok: false, error: 'no' });
    await t.answer('T-1', 'green');
    await t.advance(QUIET_MS);
    t.runner.state.busy.add(t.pm.id);
    t.service.retryPlan(t.project.id);
    await t.advance(QUIET_MS);
    assert.equal(t.toPm().length, 0);
    t.runner.state.busy.clear();
    await t.advance(GAP_MS + POLL_MS);
    assert.equal(t.toPm().length, 1);
  });

  test('a failed answer can be started anyway and still be sent', async () => {
    const t = setup();
    t.write([job('T-1')]);
    t.refusals.push({ ok: false, error: 'no' });
    await t.answer('T-1', 'green');
    await t.advance(QUIET_MS);
    t.service.releasePlanHold({ projectId: t.project.id, taskId: 'T-1' });
    assert.deepEqual(t.status(), [['T-1', false, 'no']]);
    t.service.retryPlan(t.project.id);
    await t.advance(0);
    assert.equal(t.toPm().length, 1);
    assert.deepEqual(t.status(), []);
  });

  test('a turn that ends in an error or is stopped is a failure', async () => {
    for (const [end, reason] of [
      [(t) => t.end({ status: 'error' }), REASON.error],
      [(t) => t.end({}, { isError: true }), REASON.error],
      [(t) => (t.service.noteStop(t.pm.id), t.end()), REASON.stopped],
    ] as [(t: ReturnType<typeof setup>) => void, string][]) {
      const t = setup();
      t.write([job('T-1')]);
      await t.answer('T-1', 'green');
      await t.advance(QUIET_MS);
      end(t);
      assert.deepEqual(t.status(), [['T-1', true, reason]]);
    }
  });

  test('a usage limit fails it, unless the chat is going to be resumed', async () => {
    const t = setup();
    t.write([job('T-1')]);
    await t.answer('T-1', 'green');
    await t.advance(QUIET_MS);
    t.end({ status: 'rate_limited' });
    assert.deepEqual(t.status(), [['T-1', true, undefined]]); // auto-resume may be about to schedule it
    const s = t.store.getSession(t.pm.id)!;
    await t.advance(LIMIT_GRACE_MS / 2);
    s.autoResume = { at: 1 } as unknown as Session['autoResume'];
    await t.advance(100 * QUIET_MS);
    assert.deepEqual(t.status(), [['T-1', true, undefined]]);
    delete s.autoResume; // resumed
    s.status = 'running';
    t.runner.state.busy.add(t.pm.id);
    await t.advance(QUIET_MS);
    t.end({ status: 'rate_limited' });
    await t.advance(LIMIT_GRACE_MS + 5000);
    assert.deepEqual(t.status(), [['T-1', true, REASON.limit]]);
    s.autoResume = { at: 1 } as unknown as Session['autoResume']; // turned on by hand after all
    t.service.observe({ type: 'session-updated', session: s });
    await t.advance(0);
    assert.deepEqual(t.status(), [['T-1', true, undefined]]);
    assert.equal(t.toPm().length, 1);
  });

  test('no ch.pmChat: saved, nothing else', async () => {
    const t = setup({ pm: false });
    t.write([job('T-1')]);
    assert.deepEqual(await t.answer('T-1', 'green'), { ok: true });
    assert.equal(t.task().decisions![0]!.answer, 'green');
    await t.advance(5 * QUIET_MS);
    assert.deepEqual([t.status(), t.runner.state.sent], [[], []]);
  });

  test('a missing or archived PM chat shows on the task', async () => {
    const t = setup();
    t.write([job('T-1')]);
    git(t.project.path, 'config', 'ch.pmChat', 'local_gone');
    await t.answer('T-1', 'green');
    await t.advance(QUIET_MS);
    assert.deepEqual(t.status(), [['T-1', true, REASON.missing]]);
    git(t.project.path, 'config', 'ch.pmChat', `local_${t.pm.id}`); // corrected
    t.store.getSession(t.pm.id)!.archived = true;
    t.service.retryPlan(t.project.id);
    await t.advance(QUIET_MS);
    assert.deepEqual(t.status(), [['T-1', true, REASON.archived]]);
    assert.equal(t.runner.state.sent.length, 0);
  });

  test('answers for a task that is done or gone are dropped', async () => {
    const t = setup();
    t.write([job('T-1'), job('T-2'), job('T-3')]);
    for (const id of ['T-1', 'T-2', 'T-3']) await t.answer(id, `for ${id}`);
    t.write([{ ...t.task('T-1'), status: 'done', phase: 'done' }, t.task('T-3')]);
    await t.advance(QUIET_MS);
    assert.equal(t.toPm().length, 1);
    assert.ok(!/T-1|T-2/.test(t.toPm()[0].prompt) && t.toPm()[0].prompt.includes('T-3'));
    assert.deepEqual(t.status().map((s) => s[0]), ['T-3']);
  });
});

describe('across a restart', () => {
  test('unsent answers still go out, once', async () => {
    for (const crash of [false, true]) {
      const t = setup();
      t.write([job('T-1')]);
      await t.answer('T-1', 'green');
      await t.advance(30_000);
      t.restart({ crash });
      assert.deepEqual(t.status(), [['T-1', true, undefined]]);
      await t.advance(QUIET_MS - 1);
      assert.equal(t.toPm().length, 0);
      await t.advance(1);
      assert.equal(t.toPm().length, 1);
      t.end();
      t.restart({ crash });
      await t.advance(5 * QUIET_MS);
      assert.equal(t.toPm().length, 1);
    }
  });

  test('a turn that was cut off is waited for while the chat resumes, else shown', async () => {
    for (const crash of [false, true]) {
      const t = setup();
      t.write([job('T-1')]);
      await t.answer('T-1', 'green');
      await t.advance(QUIET_MS);
      t.interrupted.value = 'resuming';
      t.restart({ crash });
      await t.advance(QUIET_MS);
      assert.deepEqual(t.status(), [['T-1', true, undefined]]);
      t.interrupted.value = null; // running again
      t.runner.state.busy.add(t.pm.id);
      await t.advance(QUIET_MS);
      t.end();
      assert.deepEqual(t.status(), []);
      assert.equal(t.toPm().length, 1);
    }
    const t = setup();
    t.write([job('T-1')]);
    await t.answer('T-1', 'green');
    await t.advance(QUIET_MS);
    t.interrupted.value = 'offered';
    t.restart({ crash: true });
    await t.advance(0);
    assert.deepEqual(t.status(), [['T-1', true, REASON.restart]]);
    t.interrupted.value = 'resuming'; // the user pressed Resume
    t.service.observe({ type: 'interrupted-chats' });
    await t.advance(0);
    assert.deepEqual(t.status(), [['T-1', true, undefined]]);
    assert.equal(t.toPm().length, 1);
  });

  test('a turn that had ended before the crash counts as done', async () => {
    const t = setup();
    t.write([job('T-1')]);
    await t.answer('T-1', 'green');
    await t.advance(QUIET_MS);
    const s = t.store.getSession(t.pm.id)!;
    s.messages.push({ id: 'r', role: 'assistant', content: 'Done.', timestamp: 1, completedAt: 2 });
    t.restart({ crash: true });
    await t.advance(0);
    assert.deepEqual(t.status(), []);
    assert.equal(t.toPm().length, 1);
  });

  test('a message that may not have arrived is never sent again by itself', async () => {
    const t = setup();
    t.write([job('T-1')]);
    await t.answer('T-1', 'green');
    await t.advance(QUIET_MS);
    t.store.getSession(t.pm.id)!.messages.length = 0; // lost in the crash
    t.restart({ crash: true });
    await t.advance(5 * QUIET_MS);
    assert.deepEqual(t.status(), [['T-1', true, REASON.unknown]]);
    assert.equal(t.toPm().length, 1);
    t.service.retryPlan(t.project.id);
    await t.advance(0);
    assert.equal(t.toPm().length, 2);
  });

  test('a broken state file is started over', async () => {
    const t = setup();
    fs.writeFileSync(path.join(t.stateDir, 'roadmap-plan-sync.json'), '{"entries":[nul');
    t.restart({ crash: true });
    assert.deepEqual(t.status(), []);
  });
});

describe('the file', () => {
  test("a PM chat's write between read and save survives, unknown fields included", async () => {
    const t = setup();
    t.write([job('T-1'), job('T-2')], { vision: 'before', custom: { keep: [1] } });
    // As the PM chat would: straight to the file, just as the answer is about to be saved.
    let reads = 0;
    const service = t.service as unknown as { writeAnswer: (root: string, req: unknown) => Promise<boolean> };
    const writeAnswer = service.writeAnswer.bind(t.service);
    service.writeAnswer = (root, req) => {
      const parse = JSON.parse;
      JSON.parse = (text: string, ...rest: []) => {
        const value = parse(text, ...rest);
        if (reads++ === 0) {
          JSON.parse = parse;
          const doc = t.doc();
          doc.vision = 'after';
          doc.milestones[0].tasks[0].pmNote = { why: 'new' };
          doc.milestones[0].tasks.push(job('T-3'));
          fs.writeFileSync(t.file, JSON.stringify(doc));
        }
        return value;
      };
      return writeAnswer(root, req).finally(() => (JSON.parse = parse));
    };
    assert.deepEqual(await t.answer('T-1', 'green'), { ok: true });
    assert.equal(reads, 1);
    const doc = t.doc();
    assert.deepEqual([doc.vision, doc.custom, doc.milestones[0].tasks.length], ['after', { keep: [1] }, 3]);
    assert.deepEqual(t.task().decisions![0]!.answer, 'green');
    assert.deepEqual((t.task() as unknown as { pmNote: object }).pmNote, { why: 'new' });
  });

  test('a half-written file is waited for, not overwritten', async () => {
    const t = setup();
    t.write([job('T-1')]);
    const good = fs.readFileSync(t.file, 'utf8');
    fs.writeFileSync(t.file, good.slice(0, 60));
    setTimeout(() => fs.writeFileSync(t.file, good), 60);
    assert.deepEqual(await t.answer('T-1', 'green'), { ok: true });
    assert.equal(t.task().decisions![0]!.answer, 'green');

    fs.writeFileSync(t.file, good.slice(0, 60));
    const res = await t.answer('T-1', 'pink');
    assert.ok(!res.ok && /not valid JSON/.test(res.error));
    assert.equal(fs.readFileSync(t.file, 'utf8'), good.slice(0, 60));
    assert.ok(!t.status().some((s) => s[2]));
  });

  test('ids the dashboard made up are found again', async () => {
    const t = setup();
    const { id: _id, ...noId } = job('x', { decisions: [{ question: 'First?' }, { question: 'Second?' }] as Job['decisions'] });
    t.write([noId as Job]);
    assert.deepEqual(await t.answer('TASK-1', 'yes', true, 'd-2', 'Second?'), { ok: true });
    assert.deepEqual(t.doc().milestones[0].tasks[0].decisions.map((d: { answer?: string }) => d.answer), [undefined, 'yes']);
  });

  test('a change from outside is announced, once per write', async () => {
    const t = setup();
    t.write([job('T-1')]);
    await t.service.read(t.project.id); // starts following the project
    const changes = () => t.events.filter((e) => e.type === 'roadmap-changed' && e.projectId === t.project.id).length;
    await sleep(300);
    const before = changes();
    const tmp = `${t.file}.new`;
    fs.writeFileSync(tmp, fs.readFileSync(t.file));
    fs.renameSync(tmp, t.file);
    assert.ok(await waitFor(() => changes() > before));
    await sleep(300);
    assert.equal(changes(), before + 1);
    fs.writeFileSync(path.join(t.project.path, 'other.json'), '{}');
    await sleep(300);
    assert.equal(changes(), before + 1);
    t.service.stop();
    fs.appendFileSync(t.file, ' ');
    await sleep(300);
    assert.equal(changes(), before + 1);
  });
});

test('requests are checked field by field', () => {
  const good = { projectId: 'p', taskId: 'T-1', decisionId: 'd-1', question: 'Q?', answer: ' green ', typed: true, settings };
  assert.deepEqual(validateRoadmapAnswer({ ...good, extra: 1 }), { ...good, answer: 'green', settings: { ...settings, ids: [] } });
  for (const id of ['front-door', 'front door']) {
    const res = validateRoadmapAnswer({ ...good, taskId: id, decisionId: id });
    assert.ok(typeof res !== 'string' && res.taskId === id && res.decisionId === id, id);
  }
  for (const bad of [
    null,
    [],
    { ...good, projectId: '' },
    { ...good, taskId: 'a\nb' },
    { ...good, taskId: 'a\u0000b' },
    { ...good, decisionId: 'a\nb' },
    { ...good, decisionId: 'a\u0000b' },
    { ...good, taskId: 7 },
    { ...good, decisionId: 'x'.repeat(201) },
    { ...good, question: '' },
    { ...good, answer: '   ' },
    { ...good, answer: 'x'.repeat(20_001) },
    { ...good, typed: 'yes' },
    { ...good, settings: { ...settings, limits: { cpu: 900 } } },
    { ...good, settings: undefined },
  ]) {
    assert.equal(typeof validateRoadmapAnswer(bad), 'string', JSON.stringify(bad)?.slice(0, 80));
  }
  assert.deepEqual(validateRoadmapTaskRef({ projectId: 'p', taskId: 'T-1', x: 1 }), { projectId: 'p', taskId: 'T-1' });
  assert.equal(typeof validateRoadmapTaskRef({ projectId: 'p' }), 'string');
});
