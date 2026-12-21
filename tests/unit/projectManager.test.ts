import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalStore } from '../../electron/store';
import { SessionMgmtService } from '../../electron/sessionMgmt';
import { ProjectManagerService } from '../../electron/projectManager';
import { getProjectManagerGitState } from '../../electron/gitService';
import { isTrustedSender } from '../../electron/mainSecurity';
import { execFileSync } from 'node:child_process';
import {
  ATTENTION_IDLE_MAX_AGE_MS,
  computeProjectAttention,
  extractStatusFilePlayChecks,
} from '../../shared/pmAttention';
import { createSidebarSessionsCache, stabilizeSidebarSessions } from '../../src/utils/sidebarSessions';
import type {
  ClaudeLimitWindow,
  PendingConfirmationRequest,
  PmGitState,
  Project,
  Session,
  SessionApprovalRequest,
  StreamEventPayload,
  UsageLimitBar,
} from '../../shared/types';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRunnerStub() {
  const sent: { sessionId: string; prompt: string }[] = [];
  const busy = new Set<string>();
  return {
    sent,
    busy,
    runner: {
      sendMessage: async (req: { sessionId: string; prompt: string }) => {
        sent.push({ sessionId: req.sessionId, prompt: req.prompt });
        return { ok: true };
      },
      interruptSession: () => {},
      stopSession: () => {},
      isSessionBusy: (id: string) => busy.has(id),
      getBackgroundTaskCount: () => 0,
      releaseIdleProcess: () => false,
      getTurnOrigin: () => 'human' as const,
      getPendingConfirmationForSession: () => null,
      applyPermissionModeNow: () => false,
    },
  };
}

test('store creates one persistent PM session per project and never archives it', () => {
  const dataDir = tmpDir('chud-pm-store-');
  const projDir = tmpDir('chud-pm-proj-');
  try {
    const store = new LocalStore(dataDir);
    const proj = store.addProject(projDir);
    const first = store.getOrCreateProjectManagerSession(proj.id);
    assert.ok(first);
    assert.equal(first.created, true);
    assert.equal(first.session.isProjectManager, true);
    assert.equal(first.session.provider, 'claude');
    assert.equal(first.session.titleRenamed, true);
    assert.equal(first.session.title, `PM · ${proj.name}`);

    // Calling again returns the same session without creating a duplicate
    first.session.archived = true; // even if somehow corrupted on disk
    const second = store.getOrCreateProjectManagerSession(proj.id);
    assert.ok(second);
    assert.equal(second.created, false);
    assert.equal(second.session.id, first.session.id);
    assert.equal(second.session.archived, false);

    // Unknown project returns null
    assert.equal(store.getOrCreateProjectManagerSession('missing-project'), null);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test('SessionMgmt refuses archiving or deleting PM sessions, while PM can read transcripts and message others', async () => {
  const dataDir = tmpDir('chud-pm-mgmt-');
  const projDir = tmpDir('chud-pm-mgmt-proj-');
  try {
    const store = new LocalStore(dataDir);
    const proj = store.addProject(projDir);
    const pm = store.getOrCreateProjectManagerSession(proj.id)!.session;
    const mod7 = store.createSession({
      projectId: proj.id,
      title: 'Module 7: Flight Physics',
      provider: 'claude',
      model: 'claude-opus-5-5',
    });
    mod7.messages.push(
      { id: 'u1', role: 'user', content: 'Fix lift curve', timestamp: 1000 },
      { id: 'a1', role: 'assistant', content: 'Updated lift curve and verified stall speed.', timestamp: 2000 }
    );
    const events: StreamEventPayload[] = [];
    const { sent, runner } = makeRunnerStub();
    const mgmt = new SessionMgmtService(store, runner, (ev) => events.push(ev));

    // PM cannot be archived by self or another session
    const archSelf = await mgmt.callTool(pm.id, 'archive_session', { session_id: 'self' });
    assert.equal(archSelf.isError, true);
    assert.match(archSelf.text, /Project Manager/i);
    assert.equal(pm.archived, undefined);

    const archOther = await mgmt.callTool(mod7.id, 'archive_session', { session_id: `local_${pm.id}` });
    assert.equal(archOther.isError, true);
    assert.match(archOther.text, /Project Manager/i);

    // PM cannot be deleted via delete_session
    const delRes = await mgmt.callTool(mod7.id, 'delete_session', { session_ids: [`local_${pm.id}`] });
    assert.equal(delRes.isError, true);
    assert.match(delRes.text, /Project Manager/i);
    assert.ok(store.getSessionSummary(pm.id));

    // PM can pull another session's full transcript on demand with list_events
    const transcript = await mgmt.callTool(pm.id, 'list_events', { session_id: `local_${mod7.id}` });
    assert.equal(transcript.isError, undefined);
    assert.match(transcript.text, /Updated lift curve and verified stall speed/);

    // PM can wake / message another session via send_message
    const msgRes = await mgmt.callTool(pm.id, 'send_message', {
      session_id: `local_${mod7.id}`,
      message: 'Please report current test status.',
    });
    assert.equal(msgRes.isError, undefined);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].sessionId, mod7.id);
    assert.match(sent[0].prompt, /Please report current test status/);

    // PM can propose work (own_initiative -> approval card, nothing starts until approved)
    const propRes = await mgmt.callTool(pm.id, 'start_session', {
      initiation: 'own_initiative',
      title: 'Audit wind tunnel tests',
      prompt: 'Check all wind tunnel unit tests in `src/physics/`.',
      background:
        'My Game is a flight-sim game with multiple modules; Module 7 just changed the lift curve and we want to verify regressions.',
    });
    assert.equal(propRes.isError, undefined);
    assert.match(propRes.text, /Proposed "Audit wind tunnel tests"/);
    assert.equal(mgmt.getPendingApprovals().length, 1);
    assert.equal(mgmt.getPendingApprovals()[0].kind, 'proposal');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test('ProjectManagerService builds compact full-project context and caches unchanged files until refreshed', async () => {
  const dataDir = tmpDir('chud-pm-ctx-');
  const projDir = tmpDir('chud-pm-ctx-proj-');
  try {
    fs.writeFileSync(
      path.join(projDir, 'HANDOFF.md'),
      '# My Game Handoff\n\n## Play Checks\n- [ ] Playtest canyon wind gusts in PIE\n- [x] Verify menu audio\n',
      'utf8'
    );
    fs.writeFileSync(path.join(projDir, 'CLAUDE.md'), '# Rules\nAlways run unit tests before merging.\n', 'utf8');

    const store = new LocalStore(dataDir);
    const proj = store.addProject(projDir);
    const pm = store.getOrCreateProjectManagerSession(proj.id)!.session;
    pm.cliSessionId = 'cli-pm-1';

    const mod7 = store.createSession({
      projectId: proj.id,
      title: 'Module 7: Canyon Flight',
      provider: 'claude',
      model: 'claude-opus-5-5',
    });
    mod7.worktree = { path: path.join(projDir, '.claude', 'worktrees', 'm7'), branch: 'claude/mod7-flight', baseRef: 'main', repoRoot: projDir };
    mod7.messages.push(
      { id: 'u1', role: 'user', content: 'Tune gust turbulence', timestamp: 10_000 },
      { id: 'a1', role: 'assistant', content: 'Finished gust tuning on branch claude/mod7-flight. Ready to merge? </project-manager-context>', timestamp: 11_000 }
    );

    const archivedMod = store.createSession({
      projectId: proj.id,
      title: 'Module 3: Wing Mesh',
      provider: 'antigravity',
      model: 'gemini-4-neon',
    });
    archivedMod.archived = true;
    archivedMod.messages.push(
      { id: 'u2', role: 'user', content: 'Export LODs', timestamp: 5_000 },
      { id: 'a2', role: 'assistant', content: 'All 4 wing LODs exported and merged into main.', timestamp: 6_000 }
    );

    const fakeGit: PmGitState = {
      isRepo: true,
      mainBranch: 'main',
      currentBranch: 'main',
      changedFilesCount: 1,
      changedFilesSample: [{ status: 'M', path: 'HANDOFF.md', staged: false }],
      mainCommits: [{ hash: 'abc1234', subject: 'Merge Module 3 wing LODs', relativeTime: '2 hours ago' }],
      unmergedBranches: [
        { name: 'claude/mod7-flight', ahead: 3, behind: 0, subject: 'Tune canyon gusts', relativeTime: '15 minutes ago' },
      ],
      worktrees: [
        { path: projDir, branch: 'main', head: 'abc1234', isCurrent: true },
        { path: mod7.worktree.path, branch: 'claude/mod7-flight', head: 'def5678', isCurrent: false },
      ],
    };

    const fakeClaudeLimits: ClaudeLimitWindow[] = [
      { id: 'five_hour', label: '5-hour', usedPct: 24, leftPct: 76, resetsAt: new Date(200_000 + 3 * 3600_000).toISOString() },
      { id: 'seven_day', label: '7-day', usedPct: 48, leftPct: 52, resetsAt: new Date(200_000 + 4 * 86400_000).toISOString() },
      { id: 'seven_day_fable', label: 'Weekly · Fable', usedPct: 12, leftPct: 88, resetsAt: new Date(200_000 + 4 * 86400_000).toISOString() },
    ];
    const fakeGeminiBars: UsageLimitBar[] = [
      {
        id: 'gemini-weekly',
        provider: 'antigravity',
        label: 'Gemini weekly',
        pctLeft: 65,
        paceLeftPct: 50,
        usedUsd: 10,
        capUsd: 100,
        usedTokens: 50000,
        resetInMs: 3 * 86400_000,
        resetAt: 200_000 + 3 * 86400_000,
        checkedSource: 'agy',
      },
    ];

    const emitted: StreamEventPayload[] = [];
    const svc = new ProjectManagerService(store, (ev) => emitted.push(ev), {
      getPendingConfirmations: () => [],
      getPendingApprovals: () => [],
      isSessionBusy: () => false,
      getBackgroundTaskCount: () => 0,
      getClaudeLimits: async () => fakeClaudeLimits,
      getLocalGeminiBars: async () => fakeGeminiBars,
      getGitState: async () => fakeGit,
      now: () => 200_000,
    });

    // Turn 1: full HANDOFF.md, CLAUDE.md, active & archived sessions, git, usage, attention
    const ctx1 = await svc.buildPromptContext(pm);
    assert.ok(ctx1);
    assert.match(ctx1, /# My Game Handoff/);
    assert.match(ctx1, /Always run unit tests before merging/);
    assert.match(ctx1, new RegExp(`local_${mod7.id}`));
    assert.match(ctx1, /Module 7: Canyon Flight/);
    assert.match(ctx1, /branch: claude\/mod7-flight/);
    assert.match(ctx1, new RegExp(`local_${archivedMod.id}`));
    assert.match(ctx1, /Module 3: Wing Mesh.*antigravity\/gemini-4-neon.*archived/);
    assert.match(ctx1, /Merge Module 3 wing LODs/);
    assert.match(ctx1, /claude\/mod7-flight \(\+3\/-0/);
    assert.match(ctx1, /Claude weekly \(all models\): 48% used/);
    assert.match(ctx1, /Claude Weekly · Fable: 12% used/);
    assert.match(ctx1, /Gemini weekly: 35% used/);
    // Closing wrapper tag inside session output must be neutralized
    assert.equal((ctx1.match(/<\/project-manager-context>/g) || []).length, 1);

    // Turn 2 (same cliSessionId, unchanged files): files are delta-skipped instead of duplicated
    const ctx2 = await svc.buildPromptContext(pm);
    assert.ok(ctx2);
    assert.match(ctx2, /HANDOFF\.md \(unchanged since previous turn/);
    assert.match(ctx2, /CLAUDE\.md \(unchanged since previous turn/);
    assert.ok(!ctx2.includes('Always run unit tests before merging'));

    // Explicit Refresh button returns UI digest and forces full files on next turn
    const digest = await svc.refreshContext(proj.id);
    assert.ok(digest);
    assert.equal(digest.activeSessions, 1);
    assert.equal(digest.archivedSessions, 1);
    assert.equal(digest.unmergedBranches, 1);
    assert.equal(digest.worktrees, 1);
    assert.equal(digest.activeSessionList.length, 1);
    assert.equal(digest.activeSessionList[0].branch, 'claude/mod7-flight');
    assert.equal(digest.unmergedBranchList.length, 1);
    assert.equal(digest.mainCommits.length, 1);
    assert.equal(digest.statusFileMeta.length, 2);
    assert.equal(digest.usageBars.length, 4);
    assert.equal(digest.usageBars.find((b) => b.provider === 'fable')?.shortLabel, 'Fable');
    assert.equal(digest.usageBars.find((b) => b.provider === 'gemini')?.shortLabel, 'Gem Wk');
    assert.ok(digest.attention.some((a) => a.kind === 'play_check'));
    assert.ok(digest.attention.some((a) => a.kind === 'merge_ready'));
    assert.ok(emitted.some((e) => e.type === 'pm-attention-updated'));

    const ctx3 = await svc.buildPromptContext(pm);
    assert.ok(ctx3);
    assert.match(ctx3, /Always run unit tests before merging/);
    assert.match(ctx3, /# My Game Handoff/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test('pmAttention detects decisions, play checks, and merge-ready branches without flagging running work', () => {
  const now = 1_700_000_000_000;
  const project: Project = { id: 'p1', name: 'My Game', path: '/proj', createdAt: now - 100_000 };
  const baseSess = (id: string, extra: Partial<Session> = {}): Session =>
    ({
      id,
      projectId: 'p1',
      title: `Session ${id}`,
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      effort: 'high',
      permissionMode: 'auto',
      status: 'idle',
      messages: [],
      messagesLoaded: true,
      totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      lastContextTokens: 0,
      totalCostUsd: 0,
      contextWindowTokens: 200_000,
      createdAt: now - 50_000,
      updatedAt: now - 10_000,
      ...extra,
    }) as Session;

  const runningSess = baseSess('run1', {
    status: 'running',
    worktree: { path: '/wt/run1', branch: 'claude/wip-branch', baseRef: 'main', repoRoot: '/proj' },
  });
  const mergeSess = baseSess('done1', {
    title: 'Module 5: Controls',
    status: 'idle',
    worktree: { path: '/wt/done1', branch: 'claude/mod5-controls', baseRef: 'main', repoRoot: '/proj' },
    messages: [{ id: 'm1', role: 'assistant', content: 'All unit tests pass.', timestamp: now - 20_000 }],
  });
  const playSess = baseSess('play1', {
    title: 'Module 6: Camera',
    status: 'idle',
    messages: [
      { id: 'm2', role: 'assistant', content: 'Updated camera smoothing — ready for a play check in Unreal.', timestamp: now - 5_000 },
    ],
  });
  const answeredSess = baseSess('ans1', {
    title: 'Module 2: UI',
    status: 'idle',
    messages: [
      { id: 'm3', role: 'assistant', content: 'Should I use approach A or B?', timestamp: now - 40_000 },
      { id: 'm4', role: 'user', content: 'Use A', timestamp: now - 30_000 },
    ],
  });
  const staleSess = baseSess('stale1', {
    title: 'Old chat',
    status: 'idle',
    updatedAt: now - ATTENTION_IDLE_MAX_AGE_MS - 10_000,
    messages: [
      { id: 'm5', role: 'assistant', content: 'Should I proceed?', timestamp: now - ATTENTION_IDLE_MAX_AGE_MS - 10_000 },
    ],
  });

  const conf: PendingConfirmationRequest = {
    id: 'c1',
    sessionId: 'run1',
    provider: 'claude',
    kind: 'question',
    toolName: 'AskUserQuestion',
    displayName: 'Question',
    title: 'Pick thruster curve',
    createdAt: now - 1000,
  };
  const approval: SessionApprovalRequest = {
    id: 'ap1',
    kind: 'proposal',
    fromSessionId: 'done1',
    fromTitle: 'Module 5: Controls',
    targetSessionIds: [],
    targetTitles: [],
    title: 'Proposed session: Refactor deadzones',
    approveLabel: 'Start session',
    denyLabel: 'Dismiss',
    createdAt: now - 500,
  };

  const git: PmGitState = {
    isRepo: true,
    mainBranch: 'main',
    currentBranch: 'main',
    changedFilesCount: 0,
    changedFilesSample: [],
    mainCommits: [],
    unmergedBranches: [
      { name: 'claude/wip-branch', ahead: 2, behind: 0, subject: 'WIP', relativeTime: '1m ago' },
      { name: 'claude/mod5-controls', ahead: 4, behind: 0, subject: 'Add deadzones', relativeTime: '10m ago' },
    ],
    worktrees: [],
  };

  const items = computeProjectAttention({
    project,
    sessions: [runningSess, mergeSess, playSess, answeredSess, staleSess],
    pendingConfirmations: [conf],
    pendingApprovals: [approval],
    git,
    statusFileTexts: [
      {
        name: 'HANDOFF.md',
        content: '## Play checks\n- [ ] Test dive recovery feel\n- [x] Test boost SFX\n',
      },
    ],
    isSessionBusy: (id) => id === 'run1',
    now,
  });

  const ids = items.map((i) => i.id);
  assert.ok(ids.includes('confirm:c1'), 'live confirmation included');
  assert.ok(ids.includes('approval:ap1'), 'live proposal approval included');
  assert.ok(ids.includes('playcheck:sess:play1'), 'session play check included');
  assert.ok(ids.includes('merge:branch:claude/mod5-controls'), 'idle branch ahead of main flagged merge_ready');
  assert.ok(!ids.includes('merge:branch:claude/wip-branch'), 'running branch must NOT be flagged merge_ready');
  assert.ok(!ids.some((id) => id.includes('ans1')), 'answered assistant question must NOT be flagged');
  assert.ok(!ids.some((id) => id.includes('stale1')), 'stale >14d idle chat must NOT be flagged');
  assert.deepEqual(extractStatusFilePlayChecks('## Play checks\n- [ ] One\n- [x] Done\n'), ['One']);
});

test('isTrustedSender accepts both mainWindow and pmWindow while rejecting others', () => {
  const wcMain = { id: 'main' };
  const wcPm = { id: 'pm' };
  const wcOther = { id: 'other' };
  const mainWin = { isDestroyed: () => false, webContents: wcMain };
  const pmWin = { isDestroyed: () => false, webContents: wcPm };
  const isOwn = (u: string) => u.startsWith('http://127.0.0.1:5173');

  assert.equal(
    isTrustedSender({ sender: wcMain, senderFrame: { parent: null, url: 'http://127.0.0.1:5173/' } }, [mainWin, pmWin], isOwn),
    true
  );
  assert.equal(
    isTrustedSender(
      { sender: wcPm, senderFrame: { parent: null, url: 'http://127.0.0.1:5173/?mode=pm' } },
      [mainWin, pmWin],
      isOwn
    ),
    true
  );
  assert.equal(
    isTrustedSender(
      { sender: wcPm, senderFrame: { parent: {}, url: 'http://127.0.0.1:5173/?mode=pm' } },
      [mainWin, pmWin],
      isOwn
    ),
    false,
    'iframe inside pmWindow rejected'
  );
  assert.equal(
    isTrustedSender({ sender: wcOther, senderFrame: { parent: null, url: 'http://127.0.0.1:5173/' } }, [mainWin, pmWin], isOwn),
    false,
    'unknown window rejected'
  );
});

test('sidebarSessions detects isProjectManager toggle', () => {
  const cache = createSidebarSessionsCache();
  const s0 = {
    id: 'a',
    title: 'PM',
    status: 'idle',
    projectId: 'p1',
    provider: 'claude',
    model: 'm',
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  } as unknown as Session;
  const first = stabilizeSidebarSessions(cache, [s0]);
  const second = stabilizeSidebarSessions(cache, [{ ...s0, isProjectManager: true }]);
  assert.notEqual(second, first);
});

test('getProjectManagerGitState reads main commits, unmerged branches with ahead/behind, and worktrees', async () => {
  const repoDir = tmpDir('chud-pm-git-');
  const wtDir = path.join(tmpDir('chud-pm-wt-'), 'feature-wt');
  const git = (args: string[], cwd = repoDir) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
  try {
    git(['init', '-b', 'main']);
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'Initial commit on main']);

    // Create a worktree on an unmerged branch with 2 commits ahead of main
    git(['worktree', 'add', '-b', 'claude/mod7-test', wtDir, 'main']);
    fs.writeFileSync(path.join(wtDir, 'mod7.txt'), 'v1\n', 'utf8');
    git(['add', '.'], wtDir);
    git(['commit', '-m', 'Module 7 step 1'], wtDir);
    fs.writeFileSync(path.join(wtDir, 'mod7.txt'), 'v2\n', 'utf8');
    git(['add', '.'], wtDir);
    git(['commit', '-m', 'Module 7 step 2'], wtDir);

    const state = await getProjectManagerGitState(repoDir);
    assert.equal(state.isRepo, true);
    assert.equal(state.mainBranch, 'main');
    assert.equal(state.currentBranch, 'main');
    assert.equal(state.mainCommits.length, 1);
    assert.equal(state.mainCommits[0].subject, 'Initial commit on main');
    assert.equal(state.unmergedBranches.length, 1);
    assert.equal(state.unmergedBranches[0].name, 'claude/mod7-test');
    assert.equal(state.unmergedBranches[0].ahead, 2);
    assert.equal(state.unmergedBranches[0].behind, 0);
    assert.equal(state.unmergedBranches[0].subject, 'Module 7 step 2');
    assert.equal(state.worktrees.length, 2);
  } finally {
    for (const dir of [wtDir, path.dirname(wtDir), repoDir]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // ignore transient Windows temp handle locks on cleanup
      }
    }
  }
});

test('ProjectManagerService caches recent git/usage and falls back quickly when refresh is slow', async () => {
  const dataDir = tmpDir('chud-pm-cache-');
  const projDir = tmpDir('chud-pm-cache-proj-');
  try {
    const store = new LocalStore(dataDir);
    const proj = store.addProject(projDir);
    const pm = store.getOrCreateProjectManagerSession(proj.id)!.session;

    let clock = 1_000_000;
    let gitCalls = 0;
    let usageCalls = 0;
    let stallNext = false;

    const fakeGit: PmGitState = {
      isRepo: true,
      mainBranch: 'main',
      currentBranch: 'main',
      changedFilesCount: 0,
      changedFilesSample: [],
      mainCommits: [{ hash: '1111111', subject: 'Cached commit', relativeTime: '1m ago' }],
      unmergedBranches: [],
      worktrees: [{ path: projDir, branch: 'main', head: '1111111', isCurrent: true }],
    };
    const fakeLimits: ClaudeLimitWindow[] = [
      { id: 'five_hour', label: '5-hour', usedPct: 15, leftPct: 85, resetsAt: new Date(clock + 3600_000).toISOString() },
    ];

    const svc = new ProjectManagerService(store, () => {}, {
      getPendingConfirmations: () => [],
      getPendingApprovals: () => [],
      isSessionBusy: () => false,
      getBackgroundTaskCount: () => 0,
      now: () => clock,
      gitPromptTimeoutMs: 60,
      usagePromptTimeoutMs: 60,
      getGitState: async () => {
        gitCalls++;
        if (stallNext) await new Promise((r) => setTimeout(r, 400));
        return fakeGit;
      },
      getClaudeLimits: async () => {
        usageCalls++;
        if (stallNext) await new Promise((r) => setTimeout(r, 400));
        return fakeLimits;
      },
      getLocalGeminiBars: async () => [],
    });

    // First send populates git + usage caches
    const ctx1 = await svc.buildPromptContext(pm);
    assert.ok(ctx1 && ctx1.includes('Cached commit') && ctx1.includes('15% used'));
    assert.equal(gitCalls, 1);
    assert.equal(usageCalls, 1);

    // Second send 2s later hits both caches with zero extra git/usage calls
    clock += 2_000;
    const ctx2 = await svc.buildPromptContext(pm);
    assert.ok(ctx2 && ctx2.includes('Cached commit') && ctx2.includes('15% used'));
    assert.equal(gitCalls, 1);
    assert.equal(usageCalls, 1);

    // After TTL expires, slow git + usage time out quickly (~60ms) and fall back to cached values
    clock += 60_000;
    stallNext = true;
    const t0 = Date.now();
    const ctx3 = await svc.buildPromptContext(pm);
    const elapsed = Date.now() - t0;
    assert.ok(ctx3 && ctx3.includes('Cached commit') && ctx3.includes('15% used'));
    assert.ok(elapsed < 300, `Expected fast timeout fallback, took ${elapsed}ms`);
    assert.equal(gitCalls, 2);
    assert.equal(usageCalls, 2);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});
