// @timeout 240
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerStarts, readLedger, ticketMatches } from '../../electron/roadmap/approvals';
import { holdReason, evidenceIssue, type Job } from '../../shared/roadmap';
import { sessionActivityWithDescendants, type RoadmapSessionLike } from '../../shared/roadmapSession';
import { saveRoadmap } from '../../electron/roadmap/store';
import { git, admission, type Config } from '../../electron/roadmap/host';
import { tick, type LaunchInput, type WorkerShell } from '../../electron/roadmap/runner';
import { DEFAULT_LOAD_LIMITS, type LoadWindow } from '../../shared/roadmapLoad';
import type { GateTurn } from '../../electron/heavyJobs';
import type { PullRequestState } from '../../electron/roadmap/pullRequest';

// Ported from the fork's roadmapRunner.test.ts. Adaptations: shells are WorkerShell (activity/provider),
// launches are LaunchInput, PR state comes from an injected prState stub, and no remote or gh is ever used
// beyond a local bare repo.
const job: Job = {
  id: 'A',
  title: 'test',
  summary: 'test',
  prompt: 'Do the work.\nCheck it twice.',
  status: 'todo',
  phase: 'queued',
  model: 'astra',
  verifier: 'gemini',
  effort: 'high',
  resourceProfile: 'light',
  ownedPaths: ['src/ui'],
  acceptance: ['works'],
  estimatedQuotaPercent: 4,
};
const host = { cpu: 10, ram: 30, gpu: 5, diskGB: 40, vramMB: 1000, processes: [], at: '' };
const load: LoadWindow = {
  cpuPct: 10,
  cpuThreads: 16,
  ram: { typicalGB: 10, peakGB: 10, totalGB: 32 },
  commit: null,
  gpu: null,
  seconds: 300,
  at: 0,
};
const cfg: Config = {
  projects: {},
  capacity: [10, 6, 10],
  windows: [],
  quota: { astra: 30, gemini: 30 },
  expiresAt: '2099-01-01',
  minDiskGB: 0,
  maxCpu: 101,
  maxRam: 101,
};
const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.org'];

describe('roadmap operations', () => {
  it('rejects stale updates to an existing snapshot', async () => {
    const root = await mkdtemp(join(tmpdir(), 'chud-cas-'));
    try {
      const path = join(root, 'ROADMAP.json');
      const data = JSON.stringify({ version: 1, milestones: [] });
      await saveRoadmap(path, null, data);
      const results = await Promise.allSettled([1, 2].map((n) => saveRoadmap(path, data, data + ' '.repeat(n))));
      assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected']);
      assert.equal(await readFile(path, 'utf8'), data + ' ');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('blocks overlapping work, dependency gaps, stale proof and overnight windows', () => {
    const other = { ...job, id: 'B', ownedPaths: ['SRC\\ui\\a.ts'] };
    assert.ok(holdReason(job, [job, other], [other])?.includes('B'));
    assert.ok(holdReason({ ...job, dependsOn: ['Z'] }, [], [])?.includes('Z'));
    assert.ok(
      evidenceIssue(
        {
          ...job,
          reviewedCommit: 'b'.repeat(40),
          report: { commit: 'a'.repeat(40), criteria: [], remainingIssues: [] },
        },
        'b'.repeat(40),
      )?.includes('outdated'),
    );
    assert.equal(
      admission(
        { ...cfg, windows: [{ days: [1], start: '21:00', end: '06:00', mode: 'exclusive' }] },
        host,
        [],
        'light',
        new Date(2026, 0, 6, 2),
      ),
      'exclusive',
    );
    assert.ok(
      admission(
        cfg,
        host,
        [
          { ...job, operation: 'heavy' },
          { ...job, operation: 'heavy' },
        ],
        'medium',
      ),
    );
  });

  for (const target of ['local', 'master', 'main']) {
    it(`reviews and delivers the exact worker commit (${target})`, async () => {
      const pr = target !== 'local';
      const temp = await mkdtemp(join(tmpdir(), 'chud-queue-'));
      try {
        const root = join(temp, 'repo'),
          worker = join(temp, 'worker'),
          review = join(temp, 'review'),
          file = join(root, 'ROADMAP.json'),
          config = join(temp, 'config.json');
        await git(temp, 'init', '-b', 'main', root);
        const commit = () => git(root, ...author, 'commit', '--allow-empty', '-m', 'seed');
        await commit();
        const tip = await git(root, 'rev-parse', 'HEAD');
        if (pr) {
          const remote = join(temp, 'origin.git');
          await git(temp, 'init', '--bare', '-b', target, remote);
          await git(root, 'remote', 'add', 'origin', remote);
          await git(root, 'push', 'origin', 'HEAD:refs/heads/' + target);
          await commit();
        }
        const published: string[] = [];
        let gateTurn: (key: string, label: string) => GateTurn | null = () => null;
        await writeFile(file, JSON.stringify({ version: 1, milestones: [{ tasks: [job] }] }));
        await writeFile(
          config,
          JSON.stringify({
            ...cfg,
            projects: {
              [root]: {
                priority: 1,
                mode: 'assisted',
                allowedTasks: ['A'],
                target: 'main',
                gate: [process.execPath, '-e', 'process.stdout.write("x".repeat(20e6), () => process.exit(process.env.CHUD_HEAVY_LEASE === "turn" ? 0 : 1))'],
              },
            },
          }),
        );
        const approvals = join(temp, 'approvals.json');
        const id = 'test';
        const launches: LaunchInput[] = [];
        const shells = new Map<string, WorkerShell>();
        let prStateValue: PullRequestState | null = null;
        let pressure = false;
        const step = async (custom = true) => {
          await tick(
            custom ? config : undefined,
            [{ id, workspaceRoot: root }],
            async (key) => shells.get(key) ?? null,
            async (input) => {
              launches.push(input);
            },
            approvals,
            async () => ({
              ...host,
              at: new Date().toISOString(),
              load: pressure ? { ...load, ram: { ...load.ram, peakGB: 31.5 } } : load,
            }),
            async (req) => {
              assert.equal(req.baseBranch, target);
              assert.equal(req.cwd, worker);
              published.push(req.head);
              return 'https://example.org/pull/1';
            },
            async () => prStateValue,
            undefined,
            undefined,
            undefined,
            { gamingMode: true, gateTurn: (key, label) => gateTurn(key, label) },
          );
          return JSON.parse(await readFile(file, 'utf8')).milestones[0].tasks[0] as Job;
        };
        const complete = (input: LaunchInput, dir: string) =>
          shells.set(input.threadId, { projectId: id, worktreePath: dir, activity: 'completed', provider: input.provider });
        assert.equal((await step()).phase, 'queued');
        assert.equal(launches.length, 0);
        const t = {
          ...job,
          startApproval: {
            pullRequest: pr,
            token: randomUUID(),
            expiresAt: new Date(Date.now() + 86400000).toISOString(),
          },
        };
        const contents = JSON.stringify({ version: 1, milestones: [{ tasks: [t] }] });
        await writeFile(file, contents);
        await registerStarts(approvals, root, contents, { ...cfg, limits: DEFAULT_LOAD_LIMITS, ids: ['A'] });
        const ledger = await readLedger(approvals);
        assert.equal(ticketMatches(ledger, root, { ...t, title: 'changed' }), false);
        assert.equal(ticketMatches(ledger, root, t), true);
        assert.equal(ticketMatches(ledger, root, { ...t, prompt: 'changed' }), false);
        pressure = true;
        assert.equal((await step(false)).queueReason, 'Waiting for free RAM');
        assert.equal(launches.length, 0);
        const revoked = JSON.stringify({ version: 1, milestones: [{ tasks: [job] }] });
        await registerStarts(approvals, root, revoked, { ...cfg, limits: DEFAULT_LOAD_LIMITS, ids: ['A'] });
        assert.equal(ticketMatches(await readLedger(approvals), root, t), false);
        await registerStarts(approvals, root, contents, { ...cfg, limits: DEFAULT_LOAD_LIMITS, ids: ['A'] });
        pressure = false;
        assert.equal((await step(false)).phase, 'running');
        assert.equal(ticketMatches(await readLedger(approvals), root, t), false);
        assert.equal((await step()).phase, 'blocked');
        assert.equal(launches.length, 1);
        const launch = launches[0]!;
        // Fork also asserted runtimeMode "full-access"; LaunchInput has no such field.
        assert.equal(launch.prompt.includes(job.prompt!), true);
        assert.match(launch.prompt, /Never edit ROADMAP\.json and never force-push/);
        assert.match(launch.prompt, /Waiting for a review or merge is not a remainingIssues entry/);
        assert.equal(launch.provider, 'codex');
        assert.equal(launch.model, 'gpt-6.3-astra');
        assert.equal(launch.effort, 'high');
        assert.equal(launch.role, 'worker');
        assert.equal(launch.title, job.title);
        assert.equal(launch.baseRef, tip);
        if (pr) {
          const branch = launch.branch!;
          assert.equal(branch, 'chud/roadmap-' + launch.threadId);
          await git(root, 'worktree', 'add', '-b', branch, worker, tip);
          await writeFile(join(worker, 'feature.txt'), 'feature');
          await git(worker, 'add', 'feature.txt');
        } else await git(root, 'worktree', 'add', '--detach', worker, 'HEAD');
        await git(worker, ...author, 'commit', '--allow-empty', '-m', 'feature');
        const head = await git(worker, 'rev-parse', 'HEAD');
        complete(launches[0]!, worker);
        assert.equal((await step()).phase, 'blocked');
        const put = async (dir: string, name: string, data: unknown) =>
          writeFile(await git(dir, 'rev-parse', '--path-format=absolute', '--git-path', name), JSON.stringify(data));
        await put(worker, 't3-report.json', {
          commit: head,
          criteria: [{ criterion: 'works', passed: true, evidence: 'test output' }],
          remainingIssues: [],
        });
        assert.equal((await step()).phase, 'verifying');
        assert.equal(launches[1]?.role, 'reviewer');
        assert.equal(launches[1]?.title, 'Review: ' + job.title);
        assert.equal(launches[1]?.provider, 'antigravity');
        assert.equal(launches[1]?.model, 'gemini-4-neon');
        assert.match(launches[1]!.prompt, /Never edit ROADMAP\.json, merge, push, or hand the work over yourself/);
        assert.doesNotMatch(launches[1]!.prompt, /one reviewer session/);
        await git(root, 'worktree', 'add', '--detach', review, head);
        complete(launches[1]!, review);
        await put(review, 't3-review.json', { commit: head, passed: true });
        if (pr) {
          const extra = join(worker, 'unreviewed.txt');
          await writeFile(extra, 'unreviewed');
          assert.equal((await step(false)).phase, 'blocked');
          assert.equal(published.length, 0);
          await rm(extra);
        }
        assert.equal((await step(false)).phase, 'ready to merge');
        assert.equal((await step()).phase, 'ready to merge');
        assert.notEqual(await git(root, 'rev-parse', 'HEAD'), head);
        if (pr) {
          assert.deepEqual(published, [head]);
          assert.equal((await step(false)).pullRequest?.baseBranch, target);
          assert.equal(published.length, 1);
          prStateValue = { baseBranch: target, headBranch: launch.branch!, state: 'merged' };
          assert.equal((await step(false)).phase, 'done');
          return;
        }
        const doc = JSON.parse(await readFile(file, 'utf8'));
        doc.milestones[0].tasks[0].approvedCommit = head;
        await writeFile(file, JSON.stringify(doc));
        // Gaming Mode: the gate waits for its turn without holding the pass, and gives it back afterwards.
        const asked: string[] = [];
        gateTurn = (key, label) => (asked.push(key + label), null);
        const waits = await step();
        assert.deepEqual([waits.phase, waits.queueReason], ['ready to merge', 'Waiting for its turn to build (Gaming Mode)']);
        assert.equal((await step()).phase, 'ready to merge');
        assert.equal(asked.length, 2);
        assert.equal(asked[0], asked[1], 'the same place in the queue');
        assert.notEqual(await git(root, 'rev-parse', 'HEAD'), head);
        let released = 0;
        let pid: number | undefined;
        gateTurn = () => ({ env: { ...process.env, CHUD_HEAVY_LEASE: 'turn' }, started: (p) => (pid = p), release: () => released++ });
        const passed = await step();
        assert.deepEqual([passed.phase, passed.queueReason, released], ['integrated', undefined, 1]);
        assert.ok(pid);
        assert.equal((await step()).phase, 'done');
        assert.equal(await git(root, 'rev-parse', 'HEAD'), head);
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    });
  }

  it('enforces pace-gated auto-queue, holds tasks with open decisions, and reconciles missing worktrees', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'chud-pace-'));
    try {
      const root = join(temp, 'repo'),
        file = join(root, 'ROADMAP.json'),
        config = join(temp, 'config.json'),
        approvals = join(temp, 'approvals.json');
      await git(temp, 'init', '-b', 'main', root);
      await git(root, ...author, 'commit', '--allow-empty', '-m', 'GL-91 already merged fix');
      const id = 'test';
      const launches: LaunchInput[] = [];
      const blockedMerged: Job = {
        ...job,
        id: 'GL-91',
        status: 'in-progress',
        phase: 'blocked',
        linkedThreadId: 'missing-thread',
      };
      const token = randomUUID();
      const expiresAt = new Date(Date.now() + 86400000).toISOString();
      const paceJob: Job = { ...job, id: 'GL-92', startApproval: { token, expiresAt } };
      const seedDoc = JSON.stringify({ version: 1, milestones: [{ tasks: [blockedMerged, paceJob] }] });
      await writeFile(file, seedDoc);
      await registerStarts(approvals, root, seedDoc, {
        ids: ['GL-92'],
        limits: DEFAULT_LOAD_LIMITS,
        windows: [],
        quota: { astra: 30, gemini: 30 },
        paceOnly: true,
        paceDelta: { astra: -4, gemini: 10 },
      });
      await writeFile(
        config,
        JSON.stringify({
          ...cfg,
          paceOnly: true,
          paceDelta: { astra: -4, gemini: 10 },
          projects: {
            [root]: { priority: 1, mode: 'manual', target: 'main', allowedTasks: ['GL-91', 'GL-92'] },
          },
        }),
      );
      const runTick = async (useConfig = true) => {
        await tick(
          useConfig ? config : undefined,
          [{ id, workspaceRoot: root }],
          async () => null,
          async (input) => {
            launches.push(input);
          },
          approvals,
          async () => ({ ...host, load }),
        );
        return JSON.parse(await readFile(file, 'utf8')).milestones[0].tasks as Job[];
      };

      // First tick: GL-91 auto-reconciles to done from commit prefix; GL-92 held by paceOnly (-4 <= 0).
      let tasks = await runTick(true);
      assert.equal(tasks[0]?.phase, 'done');
      assert.ok(tasks[0]?.note?.includes('Auto-reconciled'));
      assert.ok(tasks[1]?.queueReason?.includes('pace delta'));
      assert.equal(launches.length, 0);

      // Adding an open decision blocks approval registration (startIssue rejects open decisions).
      const docWithDecision = JSON.parse(await readFile(file, 'utf8'));
      docWithDecision.milestones[0].tasks[1].decisions = [
        { id: 'd1', question: 'Pick camera angle', options: ['Close', 'Wide'] },
      ];
      await writeFile(file, JSON.stringify(docWithDecision));
      await assert.rejects(
        registerStarts(approvals, root, JSON.stringify(docWithDecision), {
          ids: ['GL-92'],
          limits: DEFAULT_LOAD_LIMITS,
          windows: [],
          quota: { astra: 30, gemini: 30 },
        }),
        /Invalid approval/,
      );

      // Answer the decision, re-register with positive paceDelta -> launches & injects Owner Decisions.
      docWithDecision.milestones[0].tasks[1].decisions[0].answer = 'Close';
      const token2 = randomUUID();
      docWithDecision.milestones[0].tasks[1].startApproval = { token: token2, expiresAt };
      const readyDoc = JSON.stringify(docWithDecision);
      await writeFile(file, readyDoc);
      await registerStarts(approvals, root, readyDoc, {
        ids: ['GL-92'],
        limits: DEFAULT_LOAD_LIMITS,
        windows: [],
        quota: { astra: 30, gemini: 30 },
        paceOnly: true,
        paceDelta: { astra: 12, gemini: 10 },
      });
      tasks = await runTick(false);
      assert.equal(tasks[1]?.phase, 'running');
      assert.equal(launches.length, 1);
      assert.ok(launches[0]?.prompt.includes('Owner Decisions:'));
      assert.ok(launches[0]?.prompt.includes('Close'));
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('pauses and resumes queue dispatch and respects manual queueOrder without breaking approvals', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'chud-pause-order-'));
    try {
      const root = join(temp, 'repo'),
        file = join(root, 'ROADMAP.json'),
        approvals = join(temp, 'approvals.json');
      await git(temp, 'init', '-b', 'main', root);
      await git(root, ...author, 'commit', '--allow-empty', '-m', 'seed');
      const id = 'test';
      const expiresAt = new Date(Date.now() + 86400000).toISOString();
      const first: Job = {
        ...job,
        id: 'Q-1',
        title: 'High priority second in manual order',
        priority: 2,
        queueOrder: 2,
        ownedPaths: ['src/a'],
        startApproval: { token: randomUUID(), expiresAt },
      };
      const second: Job = {
        ...job,
        id: 'Q-2',
        title: 'Lower priority first in manual order',
        priority: 0,
        queueOrder: 1,
        ownedPaths: ['src/b'],
        startApproval: { token: randomUUID(), expiresAt },
      };
      const docJson = JSON.stringify({ version: 1, milestones: [{ tasks: [first, second] }] });
      await writeFile(file, docJson);
      await registerStarts(approvals, root, docJson, {
        ids: ['Q-1', 'Q-2'],
        limits: DEFAULT_LOAD_LIMITS,
        windows: [],
        quota: { astra: 30, gemini: 30 },
        paused: true,
      });

      const launches: LaunchInput[] = [];
      const runTick = async () => {
        await tick(
          undefined,
          [{ id, workspaceRoot: root }],
          async () => null,
          async (input) => {
            launches.push(input);
          },
          approvals,
          async () => ({ ...host, load }),
        );
        return JSON.parse(await readFile(file, 'utf8')) as {
          queuePaused?: boolean;
          milestones: { tasks: Job[] }[];
        };
      };

      // While paused, nothing launches and queuePaused + queueReason are reflected.
      let doc = await runTick();
      assert.equal(doc.queuePaused, true);
      assert.equal(launches.length, 0);
      assert.equal(doc.milestones[0]?.tasks[0]?.queueReason, 'Queue paused');
      assert.equal(doc.milestones[0]?.tasks[1]?.queueReason, 'Queue paused');

      // Reordering queueOrder alone preserves approval tickets.
      const ledger = await readLedger(approvals);
      assert.equal(ticketMatches(ledger, root, { ...first, queueOrder: 1 }), true);
      assert.equal(ticketMatches(ledger, root, { ...second, queueOrder: 2 }), true);

      // Resume via registerStarts with ids: [] keeps all existing tickets intact.
      const currentRaw = await readFile(file, 'utf8');
      await registerStarts(approvals, root, currentRaw, {
        ids: [],
        limits: DEFAULT_LOAD_LIMITS,
        windows: [],
        quota: { astra: 30, gemini: 30 },
        paused: false,
      });
      doc = await runTick();
      assert.equal(doc.queuePaused, undefined);
      assert.equal(launches.length, 1);
      // Q-2 had queueOrder: 1 so it launches ahead of Q-1 (priority: 2, queueOrder: 2).
      assert.equal(launches[0]?.title, 'Lower priority first in manual order');
      assert.equal(doc.milestones[0]?.tasks[1]?.phase, 'running');
      assert.equal(doc.milestones[0]?.tasks[1]?.queueOrder, undefined);
      assert.equal(doc.milestones[0]?.tasks[0]?.queueReason, undefined);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('reconciles already-merged worker commits in assisted mode without starting a second review', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'chud-self-merge-'));
    try {
      const root = join(temp, 'repo'),
        worker = join(temp, 'worker'),
        file = join(root, 'ROADMAP.json'),
        config = join(temp, 'config.json'),
        approvals = join(temp, 'approvals.json');
      await git(temp, 'init', '-b', 'main', root);
      await git(root, ...author, 'commit', '--allow-empty', '-m', 'seed');
      const id = 'test';
      const launches: LaunchInput[] = [];
      const shells = new Map<string, WorkerShell>();
      const t = {
        ...job,
        startApproval: { token: randomUUID(), expiresAt: new Date(Date.now() + 86400000).toISOString() },
      };
      const contents = JSON.stringify({ version: 1, milestones: [{ tasks: [t] }] });
      await writeFile(file, contents);
      await writeFile(
        config,
        JSON.stringify({
          ...cfg,
          projects: {
            [root]: {
              priority: 1,
              mode: 'assisted',
              allowedTasks: ['A'],
              target: 'main',
              gate: [process.execPath, '-e', 'process.exit(0)'],
            },
          },
        }),
      );
      await registerStarts(approvals, root, contents, { ...cfg, limits: DEFAULT_LOAD_LIMITS, ids: ['A'] });
      const step = async () => {
        await tick(
          config,
          [{ id, workspaceRoot: root }],
          async (key) => shells.get(key) ?? null,
          async (input) => {
            launches.push(input);
          },
          approvals,
          async () => ({ ...host, at: new Date().toISOString(), load }),
        );
        return JSON.parse(await readFile(file, 'utf8')).milestones[0].tasks[0] as Job;
      };
      assert.equal((await step()).phase, 'running');
      assert.equal(launches.length, 1);
      await git(root, 'worktree', 'add', '-b', 'worker/a', worker, 'HEAD');
      await writeFile(join(worker, 'feature.txt'), 'feature');
      await git(worker, 'add', 'feature.txt');
      await git(worker, ...author, 'commit', '-m', 'feature');
      const head = await git(worker, 'rev-parse', 'HEAD');
      await writeFile(
        await git(worker, 'rev-parse', '--path-format=absolute', '--git-path', 't3-report.json'),
        JSON.stringify({
          commit: head,
          criteria: [{ criterion: 'works', passed: true, evidence: 'test output' }],
          remainingIssues: [],
        }),
      );
      await git(root, ...author, 'merge', '--no-ff', '-m', 'Merge feature', 'worker/a');
      shells.set(launches[0]!.threadId, {
        projectId: id,
        worktreePath: worker,
        branch: 'worker/a',
        activity: 'completed',
        provider: launches[0]!.provider,
      });
      const done = await step();
      assert.equal(done.phase, 'done');
      assert.equal(done.integratedCommit, head);
      assert.equal(launches.length, 1);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('keeps parent worker active or waiting while linked sub-sessions are working', () => {
    const parent: RoadmapSessionLike = { id: 'p1', status: 'idle', archived: false, messageCount: 2 };
    const runningChild: RoadmapSessionLike = {
      id: 'c1',
      parentId: 'p1',
      startedBy: 'p1',
      status: 'running',
      archived: false,
    };
    const waitingChild: RoadmapSessionLike = {
      id: 'c2',
      parentId: 'p1',
      startedBy: 'p1',
      status: 'idle',
      archived: false,
      messageCount: 1,
    };
    const detachedRunning: RoadmapSessionLike = {
      id: 'c3',
      parentId: 'p1',
      startedBy: 'p1',
      detached: true,
      status: 'running',
      archived: false,
    };
    const grandChildRunning: RoadmapSessionLike = {
      id: 'g1',
      parentId: 'c2',
      startedBy: 'c2',
      status: 'running',
      archived: false,
    };

    assert.equal(
      sessionActivityWithDescendants(parent, [parent, runningChild], () => false),
      'active',
    );
    assert.equal(
      sessionActivityWithDescendants(parent, [parent, waitingChild], (id) => id === 'c2'),
      'waiting',
    );
    assert.equal(
      sessionActivityWithDescendants(parent, [parent, waitingChild, grandChildRunning], () => false),
      'active',
    );
    assert.equal(
      sessionActivityWithDescendants(parent, [parent, detachedRunning], () => false),
      'completed',
    );
  });
});
