import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { NO_VERIFIER, openDecisions } from '../../shared/roadmap';
import { replacePm, visibleChats } from '../../src/components/roadmap/pmVisibility';

import {
  autoStartIssue,
  buildPlaytestIngestPrompt,
  buildPmRolePrompt,
  buildStarterRoadmapPrompt,
  buildTaskKickoffPrompt,
  countDocumentTasks,
  createEmptyRoadmapDocument,
  inferTaskCategory,
  isModelAbovePaceTarget,
  orderQueueEntries,
  quickActionInstruction,
  readSelectedProjectKey,
  reorderQueueList,
  resolveAvailableModels,
  resolveSelectedProjectKey,
  saveSelectedProjectKey,
  sortRoadmapTasks,
  withDecisionAnswer,
  withTaskSettings,
  workerActivity,
  nextTaskIdForDocument,
  parseRoadmapDocument,
  serializeRoadmapDocument,
  type RoadmapLinkedThreadState,
  type RoadmapTask,
  roadmapEffortLabel,
} from '../../src/components/roadmap/roadmapDashboard.logic';

describe("roadmapDashboard.logic", () => {
  test("remembers the selected project tab and falls back to All", () => {
    const store = new Map<string, string>();
    const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
      },
    });
    try {
      assert.equal(readSelectedProjectKey(), "all");
      saveSelectedProjectKey("local:p2");
      assert.equal(readSelectedProjectKey(), "local:p2");
      assert.equal(resolveSelectedProjectKey(readSelectedProjectKey(), ["local:p1", "local:p2"]), "local:p2");
      // Projects not loaded yet, or the project was removed: All, without losing the saved tab.
      assert.equal(resolveSelectedProjectKey(readSelectedProjectKey(), []), "all");
      assert.equal(resolveSelectedProjectKey(readSelectedProjectKey(), ["local:p1"]), "all");
      assert.equal(readSelectedProjectKey(), "local:p2");
      saveSelectedProjectKey("all");
      assert.equal(readSelectedProjectKey(), "all");
    } finally {
      if (before) Object.defineProperty(globalThis, "localStorage", before);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  test("xhigh reads Extra on Claude models only", () => {
    assert.equal(roadmapEffortLabel("claude-opus", "xhigh"), "Extra");
    assert.equal(roadmapEffortLabel("claude-opus", "high"), "High");
    assert.equal(roadmapEffortLabel("astra", "xhigh"), "XHigh");
    assert.equal(roadmapEffortLabel("gemini", "xhigh"), "XHigh");
  });

  test("parses and round-trips ROADMAP.json documents with milestones, goals, and tasks", () => {
    const raw = JSON.stringify({
      version: 1,
      projectName: "Acme Web",
      vision: "Fast, accessible project workspace.",
      updatedAt: "2026-12-13T17:00:00.000Z",
      lastAuditNote: "Auth module running on Astra.",
      milestones: [
        {
          id: "m1",
          title: "M1: Core Workspace",
          goal: "Ship auth and billing flows to production.",
          targetDate: "2026-12-20",
          tasks: [
            {
              id: "AW-01",
              title: "Auth Session Refresh",
              summary: "Upgrade session refresh and token rotation.",
              acceptance: ["0 build errors", "Smoke tests pass"],
              ownedPaths: ["src/auth/"],
              model: "astra",
              verifier: "claude-opus",
              estimatedQuotaPercent: 12,
              status: "in-progress",
            },
            {
              id: "AW-02",
              title: "Billing Webhook Handler",
              summary: "Apply retry logic to billing webhooks.",
              acceptance: ["Idempotent retries"],
              ownedPaths: ["src/billing/webhooks/"],
              model: "astra",
              verifier: "gemini",
              estimatedQuotaPercent: 10,
              status: "todo",
            },
          ],
        },
      ],
    });

    const doc = parseRoadmapDocument(raw, "Fallback");
    assert.notEqual(doc, null);
    assert.equal(doc?.projectName, "Acme Web");
    assert.equal((doc?.milestones).length, 1);
    assert.deepEqual(countDocumentTasks(doc!), { total: 2, todo: 1, inProgress: 1, done: 0 });
    assert.equal(nextTaskIdForDocument(doc!), "AW-03");

    const reparsed = parseRoadmapDocument(serializeRoadmapDocument(doc!), "Fallback");
    assert.deepEqual(reparsed?.milestones[0]?.tasks[0]?.acceptance, [
      "0 build errors",
      "Smoke tests pass",
    ]);
  });

  test("cycles task statuses and builds kickoff + PM prompts cleanly", () => {
    const empty = createEmptyRoadmapDocument("Sample App");
    assert.equal(nextTaskIdForDocument(empty), "SA-01");

    const kickoff = buildTaskKickoffPrompt(
      {
        id: "SA-01",
        title: "Deterministic Replay Engine",
        summary: "Record and replay user sessions.",
        acceptance: ["Zero perf regressions"],
        ownedPaths: ["src/replay/"],
        model: "astra",
        effort: "xhigh",
        resourceProfile: "medium",
        verifier: "gemini",
        estimatedQuotaPercent: 12,
        status: "todo",
      },
      "M2: Session Replay",
      "C:\\Projects\\SampleApp",
    );
    assert.ok((kickoff).includes("Task SA-01: Deterministic Replay Engine"));
    assert.ok((kickoff).includes("Start no sessions of your own"));
    assert.ok((kickoff).includes("Never edit ROADMAP.json and never force-push."));
    assert.ok((kickoff).includes("one reviewer session"));
    assert.ok((kickoff).includes("merge and push only where those rules say"));
    assert.ok((kickoff).includes("Waiting for a review or merge is not a remainingIssues entry"));
    assert.ok((kickoff).includes("Never force-push."));
    assert.ok((kickoff).includes("otherwise do not merge, push or open a pull request yourself."));
    assert.ok(!(kickoff).includes("gh pr create"));
    assert.ok((kickoff).includes("C:\\Projects\\SampleApp\\ROADMAP.json"));

    // Kick off gets no reviewer from the scheduler, so its own chat must have the review done.
    assert.match(kickoff, /4\. Required: .*start_session with model "gemini-4-neon" and use_worktree false/);

    const pmPrompt = buildPmRolePrompt({
      isPortfolio: false,
      projectName: "SampleApp",
      projectPaths: [{ name: "SampleApp", workspaceRoot: "C:\\Projects\\SampleApp" }],
      paceSummary: [],
      userInstruction: "Audit recent commits.",
    });
    assert.ok((pmPrompt).includes("Project Manager & Audit Agent for SampleApp"));
    assert.ok(!(pmPrompt).includes("git merge"));
    assert.ok((pmPrompt).includes("You only plan"));
    assert.ok((pmPrompt).includes("linkedThreadId"));
    assert.ok((pmPrompt).includes("claude-fable"));
  });

  test("distinguishes activity from delivery", () => {
    const makeThread = (
      overrides: Partial<RoadmapLinkedThreadState> = {},
    ): RoadmapLinkedThreadState => ({
      environmentId: "local",
      id: "thread-1",
      projectId: "project-1",
      title: "Worker",
      provider: "codex",
      model: "gpt-6.3-astra",
      activity: "draft",
      archived: false,
      updatedAt: 0,
      ...overrides,
    });

    assert.equal(workerActivity(makeThread()), "draft");
    assert.equal(workerActivity(null), "missing");
    assert.equal(workerActivity(makeThread({ activity: "active" })), "active");
    assert.equal(workerActivity(makeThread({ activity: "waiting" })), "waiting");
    const completedThread = makeThread({ activity: "completed" });
    assert.equal(workerActivity(completedThread), "completed");
  });
});

describe("PM sidebar preference", () => {
  test("hides project and portfolio chats by environment and keeps rotated chats discoverable when enabled", () => {
    const ref = { environmentId: "desktop", threadId: "first", projectId: "project" };
    const rows = [
      { environmentId: "desktop", id: "first" },
      { environmentId: "desktop", id: "second" },
      { environmentId: "desktop", id: "portfolio" },
      { environmentId: "remote", id: "first" },
      { environmentId: "desktop", id: "worker" },
    ];
    const initial = { project: ref, portfolio: { ...ref, threadId: "portfolio" } };
    const rotated = replacePm(replacePm(initial, "project"), "project", {
      ...ref,
      threadId: "second",
    });
    assert.deepEqual(visibleChats(rows, rotated, false), rows.slice(3));
    assert.equal(visibleChats(rows, rotated, true), rows);
    assert.equal(visibleChats(rows, {}, false), rows);
  });
});

describe("design decisions, session-note ingestion, sorting and pace gate", () => {
  const baseTask: RoadmapTask = {
    id: "EX-80",
    title: "Validation toast timing",
    summary: "Tune visual feedback on form submission.",
    acceptance: ["Visible at 60 FPS"],
    ownedPaths: ["src/components/toast/"],
    model: "claude-opus",
    effort: "medium",
    resourceProfile: "light",
    verifier: "gemini",
    estimatedQuotaPercent: 6,
    status: "todo",
    phase: "queued",
    category: "ui",
    decisions: [
      {
        id: "d-toast",
        question: "What accent color should warning toasts use?",
        options: ["Amber", "Neutral gray"],
        recommendation: "Amber",
      },
    ],
  };

  test("blocks auto-start while decisions are open and injects resolved answers into kickoff prompts", () => {
    assert.equal((openDecisions(baseTask)).length, 1);
    assert.ok((autoStartIssue(baseTask)).includes("design decision"));

    const answered = withDecisionAnswer(baseTask, "d-toast", "Amber, 80ms fade", 12345);
    assert.equal((openDecisions(answered)).length, 0);
    assert.equal(autoStartIssue(answered), null);
    assert.ok((buildTaskKickoffPrompt(answered)).includes("Owner Decisions:"));
    assert.ok((buildTaskKickoffPrompt(answered)).includes("Amber, 80ms fade"));

    const kickoff = (model: RoadmapTask["model"], verifier: RoadmapTask["verifier"]) =>
      buildTaskKickoffPrompt({ ...baseTask, model, verifier });
    assert.match(kickoff("claude-sonnet", "claude-opus"), /helper subagent on Claude Opus 5\.6 \(Agent tool, model "opus"\)/);
    assert.match(kickoff("gemini", "claude-opus"), /start_session with model "claude-opus-5-6"/);
    assert.match(kickoff("claude-opus", "none"), /thorough self-review/);
  });

  test("builds session-note and voice-discussion prompts", () => {
    const notes = buildPlaytestIngestPrompt({
      projectName: "SampleApp",
      notes: "Validation banner flickers slightly on submit",
      autoApproveUnambiguous: true,
    });
    assert.ok((notes).includes("source: 'playtest'"));
    assert.ok((notes).includes("decisions[]"));
    assert.ok((notes).includes("Validation banner flickers slightly on submit"));

    const discuss = quickActionInstruction("discuss", "SampleApp");
    assert.ok((discuss).includes("voice dictation"));
    assert.ok((discuss).includes("decisions[]"));
  });

  test("orders tasks by smart, pace surplus, quota, and priority and checks pace gate", () => {
    const { decisions: _dropDecisions, ...plainTask } = baseTask;
    const { category: _dropCategory, ...uncategorizedTask } = plainTask;
    const a: RoadmapTask = {
      ...plainTask,
      id: "EX-02",
      model: "astra",
      estimatedQuotaPercent: 14,
      priority: 0,
    };
    const b: RoadmapTask = {
      ...plainTask,
      id: "EX-10",
      model: "gemini",
      estimatedQuotaPercent: 4,
      priority: 2,
    };
    const c: RoadmapTask = {
      ...baseTask,
      id: "EX-05",
      model: "claude-opus",
      estimatedQuotaPercent: 8,
      priority: 1,
    };
    const paceDelta = { astra: 18, gemini: -5, "claude-opus": 7 };

    assert.equal(isModelAbovePaceTarget("astra", paceDelta, true), true);
    assert.equal(isModelAbovePaceTarget("gemini", paceDelta, true), false);
    assert.equal(isModelAbovePaceTarget("gemini", paceDelta, false), true);

    // Smart surfaces open decisions first (c), then high priority (b), then remaining (a).
    assert.deepEqual(sortRoadmapTasks([a, b, c], "smart", "desc", paceDelta).map((t) => t.id), [
      "EX-05",
      "EX-10",
      "EX-02",
    ]);
    // Pace surplus desc puts astra (+18) -> claude-opus (+7) -> gemini (-5).
    assert.deepEqual(sortRoadmapTasks([a, b, c], "pace", "desc", paceDelta).map((t) => t.id), [
      "EX-02",
      "EX-05",
      "EX-10",
    ]);
    // Quota asc puts 4% -> 8% -> 14%.
    assert.deepEqual(sortRoadmapTasks([a, b, c], "quota", "asc", paceDelta).map((t) => t.id), [
      "EX-10",
      "EX-05",
      "EX-02",
    ]);
    assert.equal(inferTaskCategory(uncategorizedTask, "M1: Core Auth Flow"), "core-auth");
  });

  test("orders queue entries matching server dispatch order, reorders lists, and updates prompts/settings cleanly", () => {
    const { decisions: _dropDecisions, ...plainTask } = baseTask;
    const now = Date.parse("2026-12-17T12:00:00.000Z");
    const expiresAt = "2026-12-18T12:00:00.000Z";
    const t1: RoadmapTask = {
      ...plainTask,
      id: "AW-01",
      model: "astra",
      priority: 0,
      startApproval: { token: "11111111-1111-1111-1111-111111111111", expiresAt },
    };
    const t2: RoadmapTask = {
      ...plainTask,
      id: "AW-02",
      model: "gemini",
      priority: 2,
      startApproval: { token: "22222222-2222-2222-2222-222222222222", expiresAt },
    };
    const t3: RoadmapTask = {
      ...plainTask,
      id: "AW-03",
      model: "astra",
      priority: -1,
      queueOrder: 1,
      startApproval: { token: "33333333-3333-3333-3333-333333333333", expiresAt },
    };

    const ordered = orderQueueEntries([{ task: t1 }, { task: t2 }, { task: t3 }], {
      paceDeltaMap: { astra: 10, gemini: 0 },
      preferredModel: "auto",
      now,
    });
    // Manual queueOrder (AW-03) runs first, then highest priority (AW-02), then AW-01.
    assert.deepEqual(ordered.map((e) => e.task.id), ["AW-03", "AW-02", "AW-01"]);

    assert.deepEqual(reorderQueueList(["a", "b", "c"], 2, 0), ["c", "a", "b"]);
    assert.deepEqual(reorderQueueList(["a", "b", "c"], 0, 2), ["b", "c", "a"]);

    const edited = withTaskSettings(
      t1,
      {
        prompt: "Custom worker prompt",
        priority: 2,
        acceptance: ["Passes smoke test", "Zero warnings"],
        ownedPaths: ["src/core/"],
      },
      now,
      "99999999-9999-9999-9999-999999999999",
    );
    assert.equal(edited.prompt, "Custom worker prompt");
    assert.equal(edited.priority, 2);
    assert.deepEqual(edited.acceptance, ["Passes smoke test", "Zero warnings"]);
    assert.deepEqual(edited.ownedPaths, ["src/core/"]);
    assert.equal(edited.startApproval?.token, "99999999-9999-9999-9999-999999999999");
    assert.equal(edited.startApproval?.expiresAt, expiresAt);
  });

  test("supports single-provider filtering, optional verifier/ownedPaths, and starter roadmap prompt", () => {
    const singleClaude = resolveAvailableModels(new Set(["claude"] as const));
    assert.equal(singleClaude.hasMultipleProviders, false);
    assert.deepEqual(singleClaude.models, ["claude-fable", "claude-opus", "claude-sonnet"]);
    assert.equal(singleClaude.defaultModel, "claude-fable");
    assert.equal(singleClaude.defaultVerifierFor("claude-fable"), "claude-opus");

    const singleCodex = resolveAvailableModels(new Set(["codex"] as const));
    assert.equal(singleCodex.hasMultipleProviders, false);
    assert.deepEqual(singleCodex.models, ["astra"]);
    assert.equal(singleCodex.defaultVerifierFor("astra"), "astra");

    const multi = resolveAvailableModels(new Set(["codex", "antigravity"] as const));
    assert.equal(multi.hasMultipleProviders, true);
    assert.equal(multi.defaultModel, "astra");
    assert.equal(multi.defaultVerifierFor("astra"), "gemini");

    const { decisions: _drop, ...plain } = baseTask;
    const pathlessSameProvider: RoadmapTask = {
      ...plain,
      ownedPaths: [],
      model: "astra",
      verifier: "astra",
    };
    const selfChecked: RoadmapTask = {
      ...plain,
      ownedPaths: [],
      model: "astra",
      verifier: NO_VERIFIER,
    };
    assert.equal(autoStartIssue(pathlessSameProvider), null);
    assert.equal(autoStartIssue(selfChecked), null);
    assert.ok((autoStartIssue(pathlessSameProvider, { requireOwnedPaths: true })).includes("owned paths"));
    assert.notEqual(
      autoStartIssue(
        { ...pathlessSameProvider, ownedPaths: ["src/"] },
        { requireCrossProviderVerifier: true },
      )
    , null);

    const now = Date.parse("2026-12-18T12:00:00.000Z");
    // Switching worker model swaps verifier to another provider when multiple providers exist.
    const swapped = withTaskSettings(
      { ...plain, model: "astra", verifier: "gemini" },
      { model: "gemini" },
      now,
      "tok-1",
      multi.models,
    );
    assert.equal(swapped.verifier, "astra");

    // Explicit same-provider or NO_VERIFIER is honored, and ownedPaths can be cleared.
    const explicitSame = withTaskSettings(
      { ...plain, model: "astra", verifier: "gemini" },
      { verifier: "astra", ownedPaths: [] },
      now,
      "tok-2",
      multi.models,
    );
    assert.equal(explicitSame.verifier, "astra");
    assert.deepEqual(explicitSame.ownedPaths, []);

    const explicitNone = withTaskSettings(
      { ...plain, model: "astra", verifier: "gemini" },
      { verifier: NO_VERIFIER },
      now,
      "tok-3",
      multi.models,
    );
    assert.equal(explicitNone.verifier, NO_VERIFIER);

    // Switching model does not override an explicit NO_VERIFIER.
    const stillNone = withTaskSettings(
      explicitNone,
      { model: "gemini" },
      now,
      "tok-4",
      multi.models,
    );
    assert.equal(stillNone.verifier, NO_VERIFIER);

    // Starter roadmap prompt mentions the project and ROADMAP.json.
    const starter = buildStarterRoadmapPrompt("SampleApp");
    assert.ok((starter).includes("SampleApp"));
    assert.ok((starter).includes("ROADMAP.json"));
  });
});
