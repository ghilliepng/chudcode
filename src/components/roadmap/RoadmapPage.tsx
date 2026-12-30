import {
  NO_VERIFIER,
  holdReason,
  openDecisions,
  phaseOf,
  startScope,
  startable,
  type Job,
} from "../../../shared/roadmap";
import type { RoadmapPlanStatus, RoadmapStartsSettings } from "../../../shared/roadmapIpc";
import { ramPercent, runningWork, type LoadWindow } from "../../../shared/roadmapLoad";
import { T, useGT, useMessages, Var } from "./i18n";
import {
  AlertTriangleIcon,
  ArrowDownUpIcon,
  BotIcon,
  ChartLineIcon,
  CpuIcon,
  GitPullRequestIcon,
  InboxIcon,
  ListChecksIcon,
  MessageCircleIcon,
  NotebookPenIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { scheduleAfterPaint } from "../../utils/afterPaint";
import { isWindowHidden, subscribeWindowVisibility } from "../../utils/windowVisibility";

import { useUsage } from "../usage/chudUsage";
import {
  buildBurndownTimeline,
  rankSeriesForNextTask,
  readBurndownProfilesState,
} from "../usage/usageBurndown.logic";
import {
  Button,
  RoadmapToaster,
  ScrollArea,
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
  Toggle,
  ToggleGroup,
  WorkspacePageContainer,
  cn,
  toastManager,
} from "./ui";
import type { EnvironmentProject } from "./roadmapHost";
import { useRoadmapHost } from "./roadmapHost";
import { CompactBurndownHeader } from "./CompactBurndownHeader";
import {
  PlanUpdatesProvider,
  planHoldText,
  planStatusOf,
  type PlanUpdates,
} from "./PlanUpdateNotice";
import { DesignDecisionsInbox, type PendingDecisionEntry } from "./DesignDecisionsPanel";
import { LiveQueueWidget, type QueueTaskEntry } from "./LiveQueueWidget";
import { PcResourceBudgetPanel } from "./PcResourceBudgetPanel";
import { PlaytestCapturePanel } from "./PlaytestCapturePanel";
import { RoadmapBurndown } from "./RoadmapBurndown";
import {
  roadmapEffortLabel,
  ROADMAP_MODELS,
  ROADMAP_MODEL_ORDER,
  RoadmapReadOrder,
  TASK_SORT_OPTIONS,
  autoStartIssue,
  buildModelPaceDeltaMap,
  buildPlaytestIngestPrompt,
  buildStarterRoadmapPrompt,
  buildTaskKickoffPrompt,
  countDocumentTasks,
  createEmptyRoadmapDocument,
  documentAfterRead,
  effortLevelsForModel,
  findPaceSeriesForModel,
  formatPriority,
  inferTaskCategory,
  isModelAbovePaceTarget,
  isRoadmapEffortLevel,
  isRoadmapModelKey,
  isRoadmapVerifierKey,
  nextTaskIdForDocument,
  normalizeEffortForModel,
  orderQueueEntries,
  parseRoadmapDocument,
  quickActionInstruction,
  readQueuePreferences,
  readSelectedProjectKey,
  resolveAvailableModels,
  resolveSelectedProjectKey,
  saveQueuePreferences,
  saveSelectedProjectKey,
  scheduled,
  serializeRoadmapDocument,
  sortRoadmapTasks,
  withStartAgain,
  withStartDecision,
  withTaskSettings,
  withTriageDecision,
  workerActivity,
  type ProjectRoadmapDocument,
  type RoadmapEffortLevel,
  type RoadmapMilestone,
  type RoadmapModelKey,
  type RoadmapQueuePreferences,
  type RoadmapTask,
  type RoadmapTaskStatus,
  type RoadmapVerifierKey,
  type TaskSortDirection,
  type TaskSortKey,
  type TriageDecision,
} from "./roadmapDashboard.logic";
import { RoadmapInboxView, collectInboxEntries } from "./RoadmapInboxView";
import { RoadmapPmPane } from "./RoadmapPmPane";
import {
  RESOURCE_PROFILE_META,
  RESOURCE_PROFILE_ORDER,
  evaluateTaskAdmission,
  formatMinutesAsTime,
  isResourceProfile,
  readPcResourceSettings,
  resolveActivePcMode,
  savePcResourceSettings,
  type PcLoad,
  type PcModeOverride,
  type PcResourceSettings,
  type ResourceProfile,
} from "./roadmapResources.logic";
import { StartNowDialog } from "./StartNowDialog";
import { selectionKey, type RunSettings } from "./TaskActions";
import { TaskDependencyMap } from "./TaskDependencyMap";
import type { MapLaneAxis } from "./taskDependencyGraph.logic";
import { TaskInspectorDrawer } from "./TaskInspectorDrawer";
import { useHeavyJobs } from "../../utils/heavyJobs";

type StatusFilter =
  | "active"
  | "decisions"
  | "approved"
  | "todo"
  | "in-progress"
  | "deferred"
  | "rejected"
  | "done"
  | "all";

function projectKeyOf(project: EnvironmentProject): string {
  return `${project.environmentId}:${project.id}`;
}

function sameLoadMetrics(a: LoadWindow | null, b: LoadWindow | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    Math.round(a.cpuPct) === Math.round(b.cpuPct) &&
    Math.round(a.ram.typicalGB * 10) === Math.round(b.ram.typicalGB * 10) &&
    Math.round(a.ram.peakGB * 10) === Math.round(b.ram.peakGB * 10) &&
    a.ram.totalGB === b.ram.totalGB &&
    (a.gpu ? Math.round(a.gpu.pct) : -1) === (b.gpu ? Math.round(b.gpu.pct) : -1) &&
    (a.gpu ? Math.round(a.gpu.vram.typicalGB * 10) : -1) ===
      (b.gpu ? Math.round(b.gpu.vram.typicalGB * 10) : -1)
  );
}

export const RoadmapPage = memo(function RoadmapPage() {
  const gt = useGT();
  const m = useMessages();
  const host = useRoadmapHost();
  const projects = host.projects;
  const threadShells = host.threadShells;
  const snapshots = useRef(new WeakMap<ProjectRoadmapDocument, string | null>());
  const [readOrder] = useState(() => new RoadmapReadOrder());
  const usage = useUsage();

  const [view, setView] = useState<"tasks" | "inbox" | "burndown">("tasks");
  const [selectedTasks, setSelectedTasks] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [draftPaths, setDraftPaths] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const liveProjects = projects;
  const projectsSignature = liveProjects.map((p) => `${p.environmentId}:${p.id}`).join("|");

  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(interval);
  }, []);

  const [pcSettings, setPcSettings] = useState<PcResourceSettings>(() => readPcResourceSettings());
  const [showScheduleDrawer, setShowScheduleDrawer] = useState(false);
  const [blockedTaskNotice, setBlockedTaskNotice] = useState<{
    readonly taskId: string;
    readonly reason: string;
  } | null>(null);

  // Limits and windows set in the PC panel reach the scheduler shortly after the last change. The timer
  // outlives the page on purpose, so a change made just before leaving still arrives.
  const pcSyncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pcSyncRef = useRef<() => void>(() => {});
  const schedulePcSync = () => {
    if (pcSyncTimer.current) clearTimeout(pcSyncTimer.current);
    pcSyncTimer.current = setTimeout(() => {
      if (savingRef.current) schedulePcSync();
      else pcSyncRef.current();
    }, 800);
  };

  const { gamingMode } = useHeavyJobs();
  const [load, setLoad] = useState<LoadWindow | null>(null);
  useEffect(() => {
    let live = true;
    const read = () =>
      window.commandDeck.roadmapHostStatus().then(
        (status) => {
          if (live) setLoad((prev) => (sameLoadMetrics(prev, status.load) ? prev : status.load));
        },
        () => {
          if (live) setLoad((prev) => (prev === null ? prev : null));
        },
      );
    void read();
    const interval = setInterval(() => void read(), 5_000);
    return () => {
      live = false;
      clearInterval(interval);
    };
  }, []);

  const updatePcSettings = (updater: (prev: PcResourceSettings) => PcResourceSettings) => {
    setPcSettings((prev) => {
      const next = updater(prev);
      savePcResourceSettings(next);
      return next;
    });
    schedulePcSync();
  };

  const [docsByProject, setDocsByProject] = useState<
    Readonly<Record<string, ProjectRoadmapDocument>>
  >({});
  /** What is on screen, also between a change and its render. */
  const shownDocs = useRef(docsByProject);
  const showDocs = (docs: Readonly<Record<string, ProjectRoadmapDocument>>) => {
    shownDocs.current = docs;
    setDocsByProject(docs);
  };
  const [planStatuses, setPlanStatuses] = useState<readonly RoadmapPlanStatus[]>([]);
  const [syncing, setSyncing] = useState(false);

  // The saved key is kept even while its project is missing: projects arrive after the page at startup.
  const [savedProjectKey, setSavedProjectKey] = useState<string>(readSelectedProjectKey);
  const selectedProjectKey = resolveSelectedProjectKey(
    savedProjectKey,
    liveProjects.map(projectKeyOf),
  );
  const setSelectedProjectKey = (key: string) => {
    setSavedProjectKey(key);
    saveSelectedProjectKey(key);
  };
  const [modelFilter, setModelFilter] = useState<RoadmapModelKey | "all">("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("active");
  const [fitsBudgetOnly, setFitsBudgetOnly] = useState(false);
  const [showConflicts, setShowConflicts] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [mapAxis, setMapAxis] = useState<MapLaneAxis>("category");
  const [sortKey, setSortKey] = useState<TaskSortKey>("smart");
  const [sortDir, setSortDir] = useState<TaskSortDirection>("desc");
  const [burndownCollapsed, setBurndownCollapsed] = useState(false);
  const [queueExpanded, setQueueExpanded] = useState(false);
  const [inspectorRef, setInspectorRef] = useState<{
    readonly projectKey: string;
    readonly taskId: string;
  } | null>(null);

  const [showPmPane, setShowPmPane] = useState(true);
  const [showPcBar, setShowPcBar] = useState(false);
  const [showPlaytestPanel, setShowPlaytestPanel] = useState(false);
  const [playtestProjectKey, setPlaytestProjectKey] = useState<string>("");
  const [pendingPmPrompt, setPendingPmPrompt] = useState<string | null>(null);
  const [queuePrefs, setQueuePrefs] = useState<RoadmapQueuePreferences>(readQueuePreferences);
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const [startConfirm, setStartConfirm] = useState<{
    readonly project: EnvironmentProject;
    readonly task: RoadmapTask;
    readonly warnings: readonly string[];
  } | null>(null);

  // Add-task form state
  const [addingTask, setAddingTask] = useState(false);
  const [draftProjectKey, setDraftProjectKey] = useState<string>("");
  const [draftMilestoneId, setDraftMilestoneId] = useState<string>("");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftSummary, setDraftSummary] = useState("");
  const [draftAcceptance, setDraftAcceptance] = useState("");
  const [draftModel, setDraftModel] = useState<RoadmapModelKey | null>(null);
  const [draftEffort, setDraftEffort] = useState<RoadmapEffortLevel>("high");
  const [draftResourceProfile, setDraftResourceProfile] = useState<ResourceProfile>("medium");
  const [draftVerifier, setDraftVerifier] = useState<RoadmapVerifierKey | null>(null);
  const [draftQuota, setDraftQuota] = useState(8);

  /** Reads these projects' roadmaps again and shows what changed. */
  const readRoadmaps = async (list: readonly EnvironmentProject[]) => {
    const reads = await Promise.all(
      list.map(async (project) => {
        const key = projectKeyOf(project);
        const ticket = readOrder.begin(key);
        const result = await window.commandDeck.roadmapRead(project.id).catch(() => null);
        return { project, key, ticket, result };
      }),
    );
    const docs = { ...shownDocs.current };
    let changed = false;
    for (const { project, key, ticket, result } of reads) {
      const shown = docs[key];
      const next = documentAfterRead(
        shown ? { raw: snapshots.current.get(shown) } : null,
        result,
        project.title,
      );
      // An unchanged file counts too: an older read that comes in later is still older.
      const readable = next ? next.raw !== undefined : !!result?.contents;
      if ((readable && !readOrder.accept(key, ticket)) || !next) continue;
      if (next.raw !== undefined) snapshots.current.set(next.doc, next.raw);
      docs[key] = next.doc;
      changed = true;
    }
    if (changed) showDocs(docs);
  };
  const loadRoadmapsImpl = async () => {
    if (liveProjects.length === 0) return;
    await readRoadmaps(liveProjects);
    const keys = new Set(liveProjects.map(projectKeyOf));
    const kept = Object.entries(shownDocs.current).filter(([key]) => keys.has(key));
    if (kept.length < Object.keys(shownDocs.current).length) showDocs(Object.fromEntries(kept));
    setSyncing((prev) => (prev ? false : prev));
  };
  const loadRoadmapsRef = useRef(loadRoadmapsImpl);
  loadRoadmapsRef.current = loadRoadmapsImpl;
  const triggerRoadmapReload = useCallback((showSpinner = false) => {
    if (showSpinner) setSyncing(true);
    void loadRoadmapsRef.current();
  }, []);
  useEffect(() => {
    void Promise.resolve().then(() => loadRoadmapsRef.current());
  }, [projectsSignature]);

  // A change to ROADMAP.json shows at once; the 5 s poll below covers a folder that can't be watched.
  const onRoadmapChanged = useRef<(projectId: string) => void>(() => {});
  onRoadmapChanged.current = (projectId) =>
    void readRoadmaps(liveProjects.filter((p) => p.id === projectId));
  useEffect(() => {
    let news = false;
    const unsubscribe = window.commandDeck.onStreamEvent((event) => {
      if (event.type === "roadmap-changed" && event.projectId) {
        onRoadmapChanged.current(event.projectId);
      } else if (event.type === "roadmap-plan-status") {
        news = true;
        setPlanStatuses(event.roadmapPlan ?? []);
      }
    });
    window.commandDeck.roadmapPlanStatus().then(
      (statuses) => {
        if (!news) setPlanStatuses(statuses);
      },
      () => {},
    );
    return unsubscribe;
  }, []);

  /** The limits the scheduler works with, as the dashboard has them now. */
  const hostSettings = (
    prefs: RoadmapQueuePreferences,
    pc: PcResourceSettings,
  ): Omit<RoadmapStartsSettings, "ids"> => ({
    limits: pc.limits,
    windows:
      pc.override === "auto"
        ? pc.blocks
            .filter((b) => b.enabled)
            .map((b) => ({
              days: b.days,
              start: formatMinutesAsTime(b.startMinute),
              end: formatMinutesAsTime(b.endMinute),
              mode: b.mode,
            }))
        : pc.override === "full"
          ? []
          : [
              {
                days: [0, 1, 2, 3, 4, 5, 6],
                start: "00:00",
                end: "00:00",
                mode: pc.override,
              },
            ],
    quota: Object.fromEntries(
      ROADMAP_MODEL_ORDER.map((modelKey) => {
        const series = findPaceSeriesForModel(modelKey, timeline.allSeries);
        return [
          modelKey,
          series ? Math.max(series.safeTodayPercent, series.remainingPercent) : 100,
        ];
      }),
    ),
    paceOnly: prefs.paceOnly,
    paceDelta: paceDeltaMap,
    ...(prefs.preferredModel !== "auto"
      ? { preferredModel: prefs.preferredModel }
      : {}),
    paused: prefs.paused,
  });

  const writeProjectDocument = async (
    project: EnvironmentProject,
    nextDocOrTransform:
      | ProjectRoadmapDocument
      | ((latestDoc: ProjectRoadmapDocument) => ProjectRoadmapDocument | null),
    startIdsInput: string[] = [],
    options?: {
      readonly syncQueueConfig?: boolean;
      readonly queuePrefsOverride?: RoadmapQueuePreferences;
      readonly pcSettingsOverride?: PcResourceSettings;
    },
  ) => {
    const key = projectKeyOf(project);
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    try {
      const effectiveQueuePrefs = options?.queuePrefsOverride ?? queuePrefs;
      const effectivePcSettings = options?.pcSettingsOverride ?? pcSettings;
      const attemptWrite = async (
        baseDoc: ProjectRoadmapDocument | undefined,
        expectedRoadmap: string | null | undefined,
      ) => {
        if (!baseDoc || expectedRoadmap === undefined) return { ok: false as const, retry: true };
        const nextDoc =
          typeof nextDocOrTransform === "function"
            ? nextDocOrTransform(baseDoc)
            : nextDocOrTransform;
        if (!nextDoc) return { ok: false as const, retry: false };
        const startIds = [...startIdsInput];
        const previous = baseDoc.milestones.flatMap((ms) => ms.tasks);
        for (const ms of nextDoc.milestones)
          for (const t of ms.tasks) {
            const prior = previous.find((p) => p.id === t.id);
            if (
              t.startApproval &&
              prior?.startApproval &&
              t.startApproval.token === prior.startApproval.token &&
              phaseOf(prior) === "queued" &&
              (phaseOf(t) !== "queued" || startScope(prior) !== startScope(t))
            ) {
              delete t.startApproval;
              delete t.queueReason;
              if (!startIds.includes(t.id)) startIds.push(t.id);
            }
          }
        const contents = serializeRoadmapDocument(nextDoc);
        const includeStarts =
          startIds.length > 0 || (options?.syncQueueConfig === true && expectedRoadmap !== null);
        let result: { ok: boolean };
        try {
          result = await window.commandDeck.roadmapWrite({
            projectId: project.id,
            contents,
            expectedRoadmap,
            ...(includeStarts
              ? {
                  roadmapStarts: {
                    ids: startIds,
                    ...hostSettings(effectiveQueuePrefs, effectivePcSettings),
                  },
                }
              : {}),
          });
        } catch {
          result = { ok: false };
        }
        if (result.ok) {
          readOrder.supersede(key);
          snapshots.current.set(nextDoc, contents);
          showDocs({ ...shownDocs.current, [key]: nextDoc });
          // The PM chat may have changed the file again since.
          void readRoadmaps([project]);
          return { ok: true as const, retry: false };
        }
        return { ok: false as const, retry: true };
      };

      const original = docsByProject[key];
      const expectedRoadmap = original ? snapshots.current.get(original) : undefined;
      const first = await attemptWrite(original, expectedRoadmap);
      if (first.ok) return true;

      if (first.retry && typeof nextDocOrTransform === "function") {
        let freshResult: { exists: boolean; contents: string | null } | null;
        try {
          freshResult = await window.commandDeck.roadmapRead(project.id);
        } catch {
          freshResult = null;
        }
        if (freshResult !== null) {
          const freshRaw = freshResult.exists !== false ? freshResult.contents : null;
          const freshDoc = freshRaw
            ? parseRoadmapDocument(freshRaw, project.title)
            : expectedRoadmap
              ? null // gone for a moment: not to be replaced with an empty one
              : createEmptyRoadmapDocument(project.title);
          if (freshDoc) {
            snapshots.current.set(freshDoc, freshRaw ?? null);
            const second = await attemptWrite(freshDoc, freshRaw ?? null);
            if (second.ok) return true;
          }
        }
      }

      toastManager.add({
        type: "error",
        title: gt`Save failed or roadmap changed. Refreshing the latest version.`,
      });
      triggerRoadmapReload();
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  useEffect(() => {
    let cancelDeferred: (() => void) | null = null;
    let lastResyncAt = 0;
    const runResync = () => {
      if (isWindowHidden() || savingRef.current) return;
      const now = Date.now();
      if (now - lastResyncAt < 250) return;
      lastResyncAt = now;
      void loadRoadmapsRef.current();
    };
    const onReturn = () => {
      if (isWindowHidden() || savingRef.current) {
        cancelDeferred?.();
        cancelDeferred = null;
        return;
      }
      cancelDeferred?.();
      cancelDeferred = scheduleAfterPaint(() => {
        cancelDeferred = null;
        runResync();
      }, 80);
    };
    const id = setInterval(runResync, 5000);
    window.addEventListener("focus", onReturn);
    const unsubVis = subscribeWindowVisibility(onReturn);
    return () => {
      clearInterval(id);
      cancelDeferred?.();
      window.removeEventListener("focus", onReturn);
      unsubVis();
    };
  }, []);

  // Live Burndown pace advisor & dynamic provider filtering
  const availableModelsInfo = resolveAvailableModels(host.availableProviders);
  const effectiveDraftModel = draftModel ?? availableModelsInfo.defaultModel;
  const effectiveDraftVerifier =
    draftVerifier ?? availableModelsInfo.defaultVerifierFor(effectiveDraftModel);
  const draftModelOptions = availableModelsInfo.models.includes(effectiveDraftModel)
    ? availableModelsInfo.models
    : [effectiveDraftModel, ...availableModelsInfo.models];
  const draftWorkerInstance = ROADMAP_MODELS[effectiveDraftModel].instanceId;
  const draftVerifierOptions: readonly RoadmapModelKey[] = [
    ...availableModelsInfo.models.filter(
      (k) => ROADMAP_MODELS[k].instanceId !== draftWorkerInstance,
    ),
    ...availableModelsInfo.models.filter(
      (k) => ROADMAP_MODELS[k].instanceId === draftWorkerInstance,
    ),
    ...(effectiveDraftVerifier !== NO_VERIFIER &&
    !availableModelsInfo.models.includes(effectiveDraftVerifier)
      ? [effectiveDraftVerifier]
      : []),
  ];
  const { timeline, rankedPace, hasLivePace, paceDeltaMap } = useMemo(() => {
    const burndownState = readBurndownProfilesState();
    const activeProfile =
      burndownState.profiles.find((p) => p.id === burndownState.activeProfileId) ??
      burndownState.profiles[0]!;
    const nextTimeline = buildBurndownTimeline(usage.pools, now, usage.daily, activeProfile);
    const nextRanked = rankSeriesForNextTask(nextTimeline.visibleSeries);
    const nextHasLivePace = nextTimeline.allSeries.length > 0;
    const nextDeltaMap = buildModelPaceDeltaMap(nextTimeline.allSeries);
    return {
      timeline: nextTimeline,
      rankedPace: nextRanked,
      hasLivePace: nextHasLivePace,
      paceDeltaMap: nextDeltaMap,
    };
  }, [usage.pools, usage.daily, now]);

  const stablePaceDeltaRef = useRef<Readonly<Record<RoadmapModelKey, number>>>(paceDeltaMap);
  const stablePaceDeltaMap = useMemo(() => {
    const prev = stablePaceDeltaRef.current;
    const prevKeys = Object.keys(prev) as RoadmapModelKey[];
    const nextKeys = Object.keys(paceDeltaMap) as RoadmapModelKey[];
    if (
      prevKeys.length === nextKeys.length &&
      nextKeys.every((k) => prev[k] === paceDeltaMap[k])
    ) {
      return prev;
    }
    stablePaceDeltaRef.current = paceDeltaMap;
    return paceDeltaMap;
  }, [paceDeltaMap]);

  const activeProject = useMemo(
    () =>
      selectedProjectKey === "all"
        ? null
        : (liveProjects.find((p) => projectKeyOf(p) === selectedProjectKey) ?? null),
    [selectedProjectKey, liveProjects],
  );
  const activeDoc = activeProject ? (docsByProject[projectKeyOf(activeProject)] ?? null) : null;

  const visibleProjects = useMemo(
    () => (activeProject ? [activeProject] : liveProjects),
    [activeProject, liveProjects],
  );
  const playtestProject =
    liveProjects.find((p) => projectKeyOf(p) === playtestProjectKey) ??
    activeProject ??
    liveProjects[0] ??
    null;

  const effectiveDraftProject =
    liveProjects.find((p) => projectKeyOf(p) === draftProjectKey) ??
    activeProject ??
    liveProjects[0] ??
    null;
  const effectiveDraftDoc = effectiveDraftProject
    ? (docsByProject[projectKeyOf(effectiveDraftProject)] ??
      createEmptyRoadmapDocument(effectiveDraftProject.title))
    : null;

  const handleAddTask = async () => {
    if (!effectiveDraftProject || !effectiveDraftDoc || !draftTitle.trim()) return;
    const id = nextTaskIdForDocument(effectiveDraftDoc);
    const acceptance = draftAcceptance
      .split("\n")
      .map((line) => line.replace(/^[-*]\s*/, "").trim())
      .filter((line) => line.length > 0);
    const newTask: RoadmapTask = {
      id,
      title: draftTitle.trim(),
      summary: draftSummary.trim(),
      acceptance,
      ownedPaths: draftPaths
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean),
      model: effectiveDraftModel,
      effort: draftEffort,
      resourceProfile: draftResourceProfile,
      verifier: effectiveDraftVerifier,
      estimatedQuotaPercent: Math.max(1, Math.min(50, draftQuota)),
      status: "todo",
    };

    const targetMilestoneId = draftMilestoneId || effectiveDraftDoc.milestones[0]?.id;
    const nextMilestones: readonly RoadmapMilestone[] =
      effectiveDraftDoc.milestones.length > 0
        ? effectiveDraftDoc.milestones.map((milestone) =>
            milestone.id === targetMilestoneId
              ? { ...milestone, tasks: [...milestone.tasks, newTask] }
              : milestone,
          )
        : [
            {
              id: "m-backlog",
              title: gt`M1: Active Goals`,
              goal: "",
              tasks: [newTask],
            },
          ];

    if (
      !(await writeProjectDocument(effectiveDraftProject, {
        ...effectiveDraftDoc,
        milestones: nextMilestones,
      }))
    )
      return;
    setDraftPaths("");
    setDraftTitle("");
    setDraftSummary("");
    setDraftAcceptance("");
    setAddingTask(false);
  };

  const changeTask = async (
    project: EnvironmentProject,
    task: RoadmapTask,
    change: (job: Job) => void,
  ) => {
    await writeProjectDocument(project, (latestDoc) => ({
      ...latestDoc,
      milestones: latestDoc.milestones.map((ms) => ({
        ...ms,
        tasks: ms.tasks.map((t) => {
          if (t.id !== task.id) return t;
          const copy = structuredClone(t);
          change(copy);
          return copy;
        }),
      })),
    }));
  };

  const triageTask = async (
    project: EnvironmentProject,
    task: RoadmapTask,
    decision: TriageDecision,
  ) => {
    if (task.status !== "todo" || busy.includes(task)) return false;
    const ok = await writeProjectDocument(
      project,
      (latestDoc) => ({
        ...latestDoc,
        milestones: latestDoc.milestones.map((ms) => ({
          ...ms,
          tasks: ms.tasks.map((t) =>
            t.id === task.id ? withTriageDecision(t, decision, Date.now()) : t,
          ),
        })),
      }),
      task.startApproval ? [task.id] : [],
    );
    if (ok) {
      const label =
        decision === "approved"
          ? gt`Moved to Staged Approved`
          : decision === "deferred"
            ? gt`Task deferred`
            : decision === "rejected"
              ? gt`Task rejected`
              : gt`Task restored`;
      toastManager.add({ type: "success", title: label });
    }
    return ok;
  };

  const decideStarts = async (
    project: EnvironmentProject,
    selected: RoadmapTask[],
    approve: boolean,
  ) => {
    const doc = docsByProject[projectKeyOf(project)];
    if (
      !doc ||
      !selected.length ||
      selected.some(
        (t) => !jobs(project).includes(t) || (approve && (!!autoStartIssue(t) || busy.includes(t))),
      )
    )
      return false;
    const selectedIds = new Set(selected.map((t) => t.id));
    const approvedAt = Date.now();
    const ok = await writeProjectDocument(
      project,
      (latestDoc) => ({
        ...latestDoc,
        milestones: latestDoc.milestones.map((ms) => ({
          ...ms,
          tasks: ms.tasks.map((t) => {
            if (!selectedIds.has(t.id)) return t;
            return withStartDecision(t, approve ? crypto.randomUUID() : null, approvedAt);
          }),
        })),
      }),
      [...selectedIds],
    );
    if (ok) setSelectedTasks(new Set());
    if (ok)
      toastManager.add({
        type: "success",
        title: approve ? gt`Added to Live Queue` : gt`Removed from Live Queue`,
      });
    return ok;
  };

  const syncDecisionsToPm = (project: EnvironmentProject, doc: ProjectRoadmapDocument) => {
    const allTasks = doc.milestones.flatMap((ms) => ms.tasks);
    const approvedList = allTasks.filter((t) => phaseOf(t) === "approved").map((t) => t.id);
    const deferredList = allTasks.filter((t) => phaseOf(t) === "deferred").map((t) => t.id);
    const rejectedList = allTasks.filter((t) => phaseOf(t) === "rejected").map((t) => t.id);
    const prioritized = allTasks
      .filter((t) => (t.priority ?? 0) !== 0 && t.status === "todo")
      .map((t) => `${t.id} (${formatPriority(t.priority)})`);
    setSelectedProjectKey(projectKeyOf(project));
    setShowPmPane(true);
    setPendingPmPrompt(
      [
        `Sync with my latest dashboard triage for ${project.title} (ROADMAP.json is already updated):`,
        approvedList.length ? `- Approved queue: ${approvedList.join(", ")}` : null,
        prioritized.length ? `- Priority overrides: ${prioritized.join(", ")}` : null,
        deferredList.length ? `- Deferred: ${deferredList.join(", ")}` : null,
        rejectedList.length ? `- Rejected (do not re-propose): ${rejectedList.join(", ")}` : null,
        "Acknowledge in 3 lines and update pmMemory if any standing constraints changed.",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  };

  const changeSettings = async (
    project: EnvironmentProject,
    task: RoadmapTask,
    patch: RunSettings,
  ) => {
    if (task.status !== "todo" || busy.includes(task)) return false;
    let updatedTask: RoadmapTask | null = null;
    const ok = await writeProjectDocument(
      project,
      (latestDoc) => ({
        ...latestDoc,
        milestones: latestDoc.milestones.map((ms) => ({
          ...ms,
          tasks: ms.tasks.map((t) => {
            if (t.id !== task.id) return t;
            updatedTask = withTaskSettings(
              t,
              patch,
              Date.now(),
              crypto.randomUUID(),
              availableModelsInfo.models,
            );
            return updatedTask;
          }),
        })),
      }),
      task.startApproval ? [task.id] : [],
    );
    if (ok && updatedTask && (updatedTask as RoadmapTask).startApproval) {
      const savedTask = updatedTask as RoadmapTask;
      toastManager.add({
        type: "success",
        title: gt`Queued task updated`,
        description:
          ROADMAP_MODELS[savedTask.model].plainLabel +
          " · " +
          m(roadmapEffortLabel(savedTask.model, savedTask.effort)) +
          " · " +
          formatPriority(savedTask.priority),
      });
    }
    return ok;
  };

  const handleDeleteTask = async (
    project: EnvironmentProject,
    milestoneId: string,
    taskId: string,
  ) => {
    const doc = docsByProject[projectKeyOf(project)];
    if (
      !doc ||
      jobs(project).some((t) => t.id === taskId && (busy.includes(t) || phaseOf(t) === "queued"))
    )
      return;
    const nextDoc: ProjectRoadmapDocument = {
      ...doc,
      milestones: doc.milestones.map((milestone) =>
        milestone.id === milestoneId
          ? { ...milestone, tasks: milestone.tasks.filter((task) => task.id !== taskId) }
          : milestone,
      ),
    };
    await writeProjectDocument(project, nextDoc);
  };

  const shellMap = useMemo(
    () => new Map(threadShells.map((s) => [s.environmentId + ":" + s.id, s])),
    [threadShells],
  );
  const activity = useCallback(
    (p: EnvironmentProject, t: RoadmapTask) => {
      const find = (id?: string | null) => workerActivity(shellMap.get(p.environmentId + ":" + id));
      const worker = find(t.linkedThreadId);
      return worker === "active" || !t.reviewThreadId ? worker : find(t.reviewThreadId);
    },
    [shellMap],
  );
  /** What a task's own chat is doing, for "Start now" and "Queue again" (a finished reviewer doesn't count). */
  const chatActivity = useCallback(
    (p: EnvironmentProject, t: RoadmapTask) =>
      activity(p, t) === "active"
        ? "active"
        : workerActivity(shellMap.get(p.environmentId + ":" + t.linkedThreadId)),
    [activity, shellMap],
  );
  const jobs = useCallback(
    (p: EnvironmentProject) =>
      docsByProject[projectKeyOf(p)]?.milestones.flatMap((ms) => ms.tasks) ?? [],
    [docsByProject],
  );
  const busyRef = useRef<readonly RoadmapTask[]>([]);
  const busy = useMemo(() => {
    const next = liveProjects.flatMap((p) => jobs(p).filter((t) => activity(p, t) === "active"));
    const prev = busyRef.current;
    if (prev.length === next.length && prev.every((t, i) => t === next[i])) {
      return prev;
    }
    busyRef.current = next;
    return next;
  }, [liveProjects, jobs, activity]);
  const loadAt = load?.at ?? now;
  const pcLoad: PcLoad = useMemo(
    () => ({
      load,
      limits: pcSettings.limits,
      running: busy.map((t) => runningWork(t, loadAt)),
      now: loadAt,
      gamingMode,
    }),
    [load, pcSettings.limits, busy, loadAt, gamingMode],
  );
  const activePcMode = useMemo(
    () => resolveActivePcMode(pcSettings, new Date(now)),
    [pcSettings, now],
  );

  const handleKickOff = async (
    project: EnvironmentProject,
    milestone: RoadmapMilestone,
    task: RoadmapTask,
  ) => {
    if (launchingId !== null) return;
    const hold =
      planHoldText(planStatusOf(planStatuses, project, task)) ??
      holdReason(task, jobs(project), busy);
    if (
      savingRef.current ||
      hold ||
      busy.includes(task) ||
      scheduled(task, Date.now()) ||
      task.status !== "todo"
    ) {
      toastManager.add({
        type: "warning",
        title: hold ?? gt`Reopen this task before starting another worker`,
      });
      return;
    }
    const admission = evaluateTaskAdmission({
      taskProfile: task.resourceProfile,
      pcLoad,
      activeMode: activePcMode,
    });
    if (!admission.allowed && admission.reason) {
      setBlockedTaskNotice({ taskId: task.id, reason: admission.reason });
      toastManager.add({
        type: "warning",
        title: gt`Held by PC budget`,
        description: admission.reason,
      });
      return;
    }
    setBlockedTaskNotice(null);
    setLaunchingId(task.id);
    try {
      const spec = ROADMAP_MODELS[task.model];
      const created = await host.kickOffDraft({
        projectId: project.id,
        taskId: task.id,
        title: task.title,
        provider: spec.instanceId as "claude" | "codex" | "antigravity",
        model: spec.model,
        effort: task.effort,
        prompt: buildTaskKickoffPrompt(task, milestone.title, project.workspaceRoot),
      });
      if (created) {
        const linked = await writeProjectDocument(project, (latestDoc) => ({
          ...latestDoc,
          milestones: latestDoc.milestones.map((ms) => ({
            ...ms,
            tasks: ms.tasks.map((t) =>
              t.id === task.id
                ? {
                    ...t,
                    phase: "running" as const,
                    startedAt: new Date().toISOString(),
                    status: "in-progress" as const,
                    linkedThreadId: created.sessionId,
                  }
                : t,
            ),
          })),
        }));
        if (!linked)
          toastManager.add({
            type: "warning",
            title: gt`Draft created without a task link`,
            description: String(created.sessionId),
          });
      }
    } finally {
      setLaunchingId(null);
    }
  };

  /** "Start now": the main process starts it past the queue's limits, or says what to confirm first. */
  const startNow = async (project: EnvironmentProject, task: RoadmapTask, confirmed = false) => {
    if (launchingId !== null) return;
    setStartConfirm(null);
    setLaunchingId(task.id);
    try {
      const result = await host.startNow({
        projectId: project.id,
        taskId: task.id,
        confirmed,
        settings: hostSettings(queuePrefs, pcSettings),
      });
      if (result.ok) {
        toastManager.add({
          type: "success",
          title: gt`Started ${{ title: task.title }}`,
          description: gt`It has its own chat in the sidebar.`,
        });
      } else if ("confirm" in result) {
        setStartConfirm({ project, task, warnings: result.confirm });
      } else {
        toastManager.add({
          type: "warning",
          title: gt`${{ title: task.title }} was not started`,
          description: result.error,
          timeout: 9000,
        });
      }
    } finally {
      setLaunchingId(null);
      triggerRoadmapReload();
    }
  };

  const planActionsRef = useRef({
    chatActivity,
    startNow,
    launchingId,
  });
  planActionsRef.current = { chatActivity, startNow, launchingId };
  const isLaunching = launchingId !== null;
  const planUpdates = useMemo<PlanUpdates>(
    () => ({
      statuses: planStatuses,
      launching: isLaunching,
      canStart: (project, task) =>
        startable(task, planActionsRef.current.chatActivity(project, task)) !== null,
      startAnyway: (project, task) => {
        if (planActionsRef.current.launchingId !== null) return;
        const ref = { projectId: project.id, taskId: task.id };
        void window.commandDeck.roadmapPlanRelease(ref).then(async (res) => {
          if (!res.ok) toastManager.add({ type: "error", title: res.error });
          // A queued task starts by itself now; any other one the user wants started here.
          else if (!scheduled(task, Date.now())) await planActionsRef.current.startNow(project, task);
        });
      },
      tryAgain: (project) => void window.commandDeck.roadmapPlanRetry(project.id),
    }),
    [planStatuses, isLaunching],
  );

  /** Back into the queue in one step, for a task whose chat was stopped, archived or deleted. */
  const queueAgain = async (project: EnvironmentProject, task: RoadmapTask) => {
    if (startable(task, chatActivity(project, task)) !== "again") return;
    const ok = await writeProjectDocument(
      project,
      (latestDoc) => ({
        ...latestDoc,
        milestones: latestDoc.milestones.map((ms) => ({
          ...ms,
          tasks: ms.tasks.map((t) =>
            t.id === task.id && t.linkedThreadId === task.linkedThreadId
              ? withStartAgain(t, crypto.randomUUID(), Date.now())
              : t,
          ),
        })),
      }),
      [task.id],
    );
    if (ok) toastManager.add({ type: "success", title: gt`Added to Live Queue` });
  };

  const handleAskPmAboutTask = (project: EnvironmentProject, task: RoadmapTask) => {
    setSelectedProjectKey(projectKeyOf(project));
    setShowPmPane(true);
    setPendingPmPrompt(
      `Review task ${task.id} ("${task.title}") in ROADMAP.json: check whether it should be split, updated, or kicked off now, and tell me any dependencies or risks.`,
    );
  };

  const answerTaskDecision = async (
    project: EnvironmentProject,
    task: RoadmapTask,
    decisionId: string,
    answer: string,
    typed: boolean,
  ) => {
    // Main puts it into the file as it is by then, so this doesn't wait for another save or read.
    const result = await window.commandDeck
      .roadmapAnswer({
        projectId: project.id,
        taskId: task.id,
        decisionId,
        question: task.decisions?.find((d) => d.id === decisionId)?.question ?? "",
        answer,
        typed,
        settings: hostSettings(queuePrefs, pcSettings),
      })
      .catch((error: unknown) => ({
        ok: false as const,
        error: error instanceof Error ? error.message : String(error),
      }));
    await readRoadmaps([project]);
    toastManager.add(
      result.ok
        ? { type: "success", title: gt`Decision saved for ${task.id}` }
        : {
            type: "error",
            title: gt`Decision not saved for ${task.id}`,
            description: result.error,
          },
    );
    return result.ok;
  };

  const handlePlaytestCreateTasks = ({
    project,
    notes,
    autoApproveUnambiguous,
  }: {
    readonly project: EnvironmentProject;
    readonly notes: string;
    readonly autoApproveUnambiguous: boolean;
  }) => {
    setSelectedProjectKey(projectKeyOf(project));
    setShowPmPane(true);
    setPendingPmPrompt(
      buildPlaytestIngestPrompt({
        projectName: project.title,
        notes,
        autoApproveUnambiguous,
      }),
    );
    toastManager.add({
      type: "info",
      title: gt`Staged in ${{ project: project.title }} PM composer. Review and press Send.`,
    });
  };

  const handleStartVoiceDiscussion = (project: EnvironmentProject | null, seedNotes = "") => {
    if (project) setSelectedProjectKey(projectKeyOf(project));
    setShowPmPane(true);
    const label = project ? project.title : "all projects";
    const base = quickActionInstruction("discuss", label);
    const text = seedNotes ? `${base}\n\nSession notes to discuss first:\n${seedNotes}` : base;
    setPendingPmPrompt(text);
    toastManager.add({
      type: "info",
      title: gt`Discussion prompt staged in PM composer. Press Send when ready.`,
    });
  };

  const handleSmartAutoQueue = async (project: EnvironmentProject) => {
    const allTasks = jobs(project);
    const eligible = allTasks.filter((t) => {
      if (t.status !== "todo" || busy.includes(t) || scheduled(t, now) || autoStartIssue(t))
        return false;
      const p = phaseOf(t);
      if (p === "deferred" || p === "rejected") return false;
      if (queuePrefs.paceOnly && !isModelAbovePaceTarget(t.model, paceDeltaMap, hasLivePace)) {
        return false;
      }
      if (queuePrefs.preferredModel !== "auto" && t.model !== queuePrefs.preferredModel) {
        return false;
      }
      return true;
    });
    if (eligible.length === 0) {
      toastManager.add({
        type: "info",
        title: queuePrefs.paceOnly
          ? gt`No ready tasks match models currently above burndown pace target`
          : gt`No eligible tasks ready to auto-queue`,
      });
      return;
    }
    const sorted = sortRoadmapTasks(
      eligible,
      "smart",
      "desc",
      paceDeltaMap,
      queuePrefs.preferredModel,
    );
    await decideStarts(project, [...sorted], true);
  };

  const openTaskInspector = useCallback((project: EnvironmentProject, task: RoadmapTask) => {
    setView("tasks");
    setInspectorRef({ projectKey: projectKeyOf(project), taskId: task.id });
  }, []);

  // Only tie filter identity to pcLoad/activePcMode when the budget filter is actually enabled.
  const budgetFilterLoad = fitsBudgetOnly ? pcLoad : null;
  const budgetFilterMode = fitsBudgetOnly ? activePcMode : null;
  const matchesTaskFilter = useCallback(
    (task: RoadmapTask, projectName: string, milestoneTitle: string) => {
      const phase = phaseOf(task);
      const category = inferTaskCategory(task, milestoneTitle);
      if (modelFilter !== "all" && task.model !== modelFilter) return false;
      if (statusFilter === "decisions") {
        if (openDecisions(task).length === 0 || task.status === "done") return false;
      } else if (statusFilter === "active") {
        if (
          (task.status === "done" && !busy.includes(task)) ||
          phase === "deferred" ||
          phase === "rejected"
        ) {
          return false;
        }
      } else if (statusFilter === "approved") {
        if (phase !== "approved") return false;
      } else if (statusFilter === "deferred") {
        if (phase !== "deferred") return false;
      } else if (statusFilter === "rejected") {
        if (phase !== "rejected") return false;
      } else if (statusFilter === "todo") {
        if (task.status !== "todo" || phase === "deferred" || phase === "rejected") return false;
      } else if (statusFilter !== "all" && task.status !== statusFilter) {
        return false;
      }
      if (budgetFilterLoad && budgetFilterMode && task.status !== "in-progress") {
        const admission = evaluateTaskAdmission({
          taskProfile: task.resourceProfile,
          pcLoad: budgetFilterLoad,
          activeMode: budgetFilterMode,
        });
        if (!admission.allowed) return false;
      }
      const q = searchQuery.trim().toLowerCase();
      if (q) {
        const hay =
          `${task.id} ${task.title} ${task.summary} ${task.prompt ?? ""} ${category} ${task.acceptance.join(" ")} ${projectName} ${milestoneTitle}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    },
    [modelFilter, statusFilter, busy, budgetFilterLoad, budgetFilterMode, searchQuery],
  );

  // Stable ref-backed callbacks so React.memo(TaskDependencyMap) and MapTaskNode skip unrelated rerenders.
  const mapCallbacksRef = useRef({
    decideStarts,
    startNow,
    queueAgain,
    syncDecisionsToPm,
  });
  mapCallbacksRef.current = { decideStarts, startNow, queueAgain, syncDecisionsToPm };

  const handleMapToggleCheck = useCallback((checkKey: string) => {
    setSelectedTasks((prev) => {
      const next = new Set(prev);
      if (next.has(checkKey)) next.delete(checkKey);
      else next.add(checkKey);
      return next;
    });
  }, []);
  const handleMapDecideStart = useCallback(
    (project: EnvironmentProject, task: RoadmapTask, approve: boolean) => {
      void mapCallbacksRef.current.decideStarts(project, [task], approve);
    },
    [],
  );
  const handleMapStartNow = useCallback((project: EnvironmentProject, task: RoadmapTask) => {
    void mapCallbacksRef.current.startNow(project, task);
  }, []);
  const handleMapQueueAgain = useCallback((project: EnvironmentProject, task: RoadmapTask) => {
    void mapCallbacksRef.current.queueAgain(project, task);
  }, []);
  const handleMapQuickQueueLane = useCallback(
    (project: EnvironmentProject, tasks: RoadmapTask[]) => {
      void mapCallbacksRef.current.decideStarts(project, tasks, true);
    },
    [],
  );
  const handleMapAskPmCategory = useCallback((project: EnvironmentProject, category: string) => {
    setSelectedProjectKey(projectKeyOf(project));
    setShowPmPane(true);
    setPendingPmPrompt(
      `Review the "${category}" category in ${project.title}'s ROADMAP.json: check dependencies, split any large items into smaller tasks, and flag open design choices in decisions[].`,
    );
  }, []);
  const handleMapSyncToPm = useCallback(
    (project: EnvironmentProject, doc: ProjectRoadmapDocument) => {
      mapCallbacksRef.current.syncDecisionsToPm(project, doc);
    },
    [],
  );
  const handleClearPendingPmPrompt = useCallback(() => setPendingPmPrompt(null), []);
  const handlePmSyncRoadmaps = useCallback(() => triggerRoadmapReload(false), [triggerRoadmapReload]);

  const pendingDecisionEntries: PendingDecisionEntry[] = visibleProjects.flatMap((project) => {
    const doc = docsByProject[projectKeyOf(project)];
    if (!doc) return [];
    return doc.milestones.flatMap((ms) =>
      ms.tasks.flatMap((task) => {
        if (task.status === "done") return [];
        return openDecisions(task).map((decision) => ({
          project,
          milestoneTitle: ms.title,
          task,
          decision,
        }));
      }),
    );
  });

  const quotaMap = Object.fromEntries(
    ROADMAP_MODEL_ORDER.map((key) => [
      key,
      findPaceSeriesForModel(key, timeline.allSeries)?.safeTodayPercent ?? 0,
    ]),
  );

  const allTotals = liveProjects.reduce(
    (acc, project) => {
      const doc = docsByProject[projectKeyOf(project)];
      if (!doc) return acc;
      const counts = countDocumentTasks(doc);
      const resumed = jobs(project).filter((t) => t.status === "done" && busy.includes(t)).length;
      return {
        total: acc.total + counts.total,
        todo: acc.todo + counts.todo,
        inProgress: acc.inProgress + counts.inProgress + resumed,
        done: acc.done + counts.done - resumed,
      };
    },
    { total: 0, todo: 0, inProgress: 0, done: 0 },
  );

  const inboxEntries = collectInboxEntries(visibleProjects, docsByProject, activity);
  const visibleDocs = visibleProjects
    .map((p) => docsByProject[projectKeyOf(p)])
    .filter((d): d is ProjectRoadmapDocument => Boolean(d));
  const visibleTotalTasks = visibleDocs.reduce(
    (sum, doc) => sum + countDocumentTasks(doc).total,
    0,
  );
  const starterProject = activeProject ?? liveProjects[0] ?? null;

  const smartQueueProjects = activeProject ? [activeProject] : liveProjects;
  const smartQueueReadyCount = smartQueueProjects.reduce(
    (sum, project) =>
      sum +
      jobs(project).filter((t) => {
        if (t.status !== "todo" || busy.includes(t) || scheduled(t, now) || autoStartIssue(t))
          return false;
        const p = phaseOf(t);
        if (p === "deferred" || p === "rejected") return false;
        if (queuePrefs.paceOnly && !isModelAbovePaceTarget(t.model, paceDeltaMap, hasLivePace))
          return false;
        if (queuePrefs.preferredModel !== "auto" && t.model !== queuePrefs.preferredModel)
          return false;
        return true;
      }).length,
    0,
  );

  const handleSmartAutoQueueAll = async () => {
    for (const project of smartQueueProjects) {
      await handleSmartAutoQueue(project);
    }
  };

  pcSyncRef.current = () => void syncQueuePolicyToServer(queuePrefs, pcSettings);
  const syncQueuePolicyToServer = async (
    nextQueuePrefs: RoadmapQueuePreferences,
    nextPcSettings: PcResourceSettings,
  ) => {
    const existingProjects = liveProjects.filter((p) => {
      const doc = docsByProject[projectKeyOf(p)];
      return Boolean(doc && snapshots.current.get(doc));
    });
    if (existingProjects.length === 0) return false;
    const targets = existingProjects.filter((p) => {
      const doc = docsByProject[projectKeyOf(p)];
      return (
        Boolean(doc?.queuePaused) !== nextQueuePrefs.paused ||
        jobs(p).some((t) => scheduled(t, now) || t.queueReason === "Queue paused")
      );
    });
    const toWrite = targets.length > 0 ? targets : [existingProjects[0]!];
    let synced = false;
    for (let i = 0; i < toWrite.length; i += 1) {
      const project = toWrite[i]!;
      const ok = await writeProjectDocument(
        project,
        (latestDoc) => {
          const { queuePaused: _prevPaused, ...rest } = latestDoc;
          return {
            ...rest,
            ...(nextQueuePrefs.paused ? { queuePaused: true } : {}),
            milestones: latestDoc.milestones.map((ms) => ({
              ...ms,
              tasks: ms.tasks.map((t) => {
                if (!nextQueuePrefs.paused && t.queueReason === "Queue paused") {
                  const copy = structuredClone(t);
                  delete copy.queueReason;
                  return copy;
                }
                return t;
              }),
            })),
          };
        },
        [],
        {
          syncQueueConfig: i === 0,
          queuePrefsOverride: nextQueuePrefs,
          pcSettingsOverride: nextPcSettings,
        },
      );
      if (ok && i === 0) synced = true;
    }
    return synced;
  };

  const handleToggleQueuePaused = async (nextPaused: boolean) => {
    const nextPrefs: RoadmapQueuePreferences = { ...queuePrefs, paused: nextPaused };
    saveQueuePreferences(nextPrefs);
    setQueuePrefs(nextPrefs);
    await syncQueuePolicyToServer(nextPrefs, pcSettings);
    toastManager.add({
      type: nextPaused ? "warning" : "success",
      title: nextPaused ? gt`Auto-queue paused` : gt`Auto-queue resumed`,
      description: nextPaused
        ? gt`Active workers finish safely; no new queued tasks will launch.`
        : gt`Scheduler will dispatch queued tasks in order.`,
    });
  };

  const handleUpdateQueuePrefsSynced = (
    updater: (prev: RoadmapQueuePreferences) => RoadmapQueuePreferences,
  ) => {
    const next = updater(queuePrefs);
    saveQueuePreferences(next);
    setQueuePrefs(next);
    void syncQueuePolicyToServer(next, pcSettings);
  };

  const handleUpdatePcOverrideSynced = (override: PcModeOverride) => {
    const next: PcResourceSettings = { ...pcSettings, override };
    savePcResourceSettings(next);
    setPcSettings(next);
    void syncQueuePolicyToServer(queuePrefs, next);
  };

  const handleReorderQueueEntries = async (ordered: readonly QueueTaskEntry[]) => {
    const orderByProject = new Map<
      string,
      { project: EnvironmentProject; orders: Map<string, number> }
    >();
    ordered.forEach((entry, idx) => {
      const pKey = projectKeyOf(entry.project);
      let bucket = orderByProject.get(pKey);
      if (!bucket) {
        bucket = { project: entry.project, orders: new Map() };
        orderByProject.set(pKey, bucket);
      }
      bucket.orders.set(entry.task.id, idx + 1);
    });

    for (const { project, orders } of orderByProject.values()) {
      const doc = docsByProject[projectKeyOf(project)];
      if (!doc) continue;
      const changed = doc.milestones.some((ms) =>
        ms.tasks.some((t) => {
          const desired = orders.get(t.id);
          return desired !== undefined && t.queueOrder !== desired;
        }),
      );
      if (!changed) continue;
      await writeProjectDocument(project, (latestDoc) => ({
        ...latestDoc,
        milestones: latestDoc.milestones.map((ms) => ({
          ...ms,
          tasks: ms.tasks.map((t) => {
            const desired = orders.get(t.id);
            if (desired === undefined) return t;
            return { ...t, queueOrder: desired };
          }),
        })),
      }));
    }
  };

  const handleResetManualQueueOrder = async (entries: readonly QueueTaskEntry[]) => {
    const idsByProject = new Map<string, { project: EnvironmentProject; ids: Set<string> }>();
    for (const entry of entries) {
      if (entry.task.queueOrder === undefined) continue;
      const pKey = projectKeyOf(entry.project);
      let bucket = idsByProject.get(pKey);
      if (!bucket) {
        bucket = { project: entry.project, ids: new Set() };
        idsByProject.set(pKey, bucket);
      }
      bucket.ids.add(entry.task.id);
    }
    for (const { project, ids } of idsByProject.values()) {
      await writeProjectDocument(project, (latestDoc) => ({
        ...latestDoc,
        milestones: latestDoc.milestones.map((ms) => ({
          ...ms,
          tasks: ms.tasks.map((t) => {
            if (!ids.has(t.id)) return t;
            const copy = structuredClone(t);
            delete copy.queueOrder;
            return copy;
          }),
        })),
      }));
    }
    toastManager.add({
      type: "success",
      title: gt`Queue reset to automatic priority order`,
    });
  };

  const handleHoldQueuedTask = async (project: EnvironmentProject, task: RoadmapTask) => {
    await triageTask(project, task, "approved");
  };

  const handleHoldAllQueuedTasks = async (entries: readonly QueueTaskEntry[]) => {
    const byProject = new Map<string, { project: EnvironmentProject; ids: Set<string> }>();
    for (const entry of entries) {
      const pKey = projectKeyOf(entry.project);
      let bucket = byProject.get(pKey);
      if (!bucket) {
        bucket = { project: entry.project, ids: new Set() };
        byProject.set(pKey, bucket);
      }
      bucket.ids.add(entry.task.id);
    }
    const at = Date.now();
    for (const { project, ids } of byProject.values()) {
      await writeProjectDocument(
        project,
        (latestDoc) => ({
          ...latestDoc,
          milestones: latestDoc.milestones.map((ms) => ({
            ...ms,
            tasks: ms.tasks.map((t) => (ids.has(t.id) ? withTriageDecision(t, "approved", at) : t)),
          })),
        }),
        [...ids],
      );
    }
    toastManager.add({
      type: "success",
      title: gt`Moved queued tasks to Staged Approved`,
    });
  };

  const handleSendStagedEntries = async (entries: readonly QueueTaskEntry[]) => {
    const byProject = new Map<string, { project: EnvironmentProject; tasks: RoadmapTask[] }>();
    for (const entry of entries) {
      const pKey = projectKeyOf(entry.project);
      let bucket = byProject.get(pKey);
      if (!bucket) {
        bucket = { project: entry.project, tasks: [] };
        byProject.set(pKey, bucket);
      }
      bucket.tasks.push(entry.task);
    }
    for (const { project, tasks } of byProject.values()) {
      await decideStarts(project, tasks, true);
    }
  };

  const allTasksByProject = new Map<string, readonly RoadmapTask[]>(
    liveProjects.map((project) => [projectKeyOf(project), jobs(project)]),
  );
  const runningQueueEntries: QueueTaskEntry[] = [];
  const activeQueueEntries: QueueTaskEntry[] = [];
  const stagedQueueEntries: QueueTaskEntry[] = [];
  const readyBacklogEntries: QueueTaskEntry[] = [];
  for (const project of visibleProjects) {
    const doc = docsByProject[projectKeyOf(project)];
    if (!doc) continue;
    for (const milestone of doc.milestones) {
      for (const task of milestone.tasks) {
        const phase = phaseOf(task);
        const live = busy.includes(task);
        const entry: QueueTaskEntry = {
          project,
          milestone,
          task,
          targetDate: milestone.targetDate,
        };
        if (live || phase === "running" || phase === "verifying") {
          runningQueueEntries.push(entry);
        } else if (scheduled(task, now)) {
          activeQueueEntries.push(entry);
        } else if (task.status === "todo" && phase === "approved") {
          stagedQueueEntries.push(entry);
        } else if (
          task.status === "todo" &&
          phase !== "deferred" &&
          phase !== "rejected" &&
          !autoStartIssue(task)
        ) {
          readyBacklogEntries.push(entry);
        }
      }
    }
  }
  const orderedReadyBacklog = orderQueueEntries(readyBacklogEntries, {
    paceDeltaMap,
    preferredModel: queuePrefs.preferredModel,
    now,
  });

  // Batch selection summary across visible projects
  const chosenByProject: {
    readonly project: EnvironmentProject;
    readonly approving: RoadmapTask[];
    readonly revoking: RoadmapTask[];
  }[] = [];
  for (const project of visibleProjects) {
    const pKey = projectKeyOf(project);
    const chosen = jobs(project).filter((t) => selectedTasks.has(selectionKey(pKey, t)));
    if (chosen.length === 0) continue;
    chosenByProject.push({
      project,
      approving: chosen.filter(
        (t) => !scheduled(t, now) && !autoStartIssue(t) && !busy.includes(t),
      ),
      revoking: chosen.filter((t) => scheduled(t, now)),
    });
  }
  const totalSelectedCount = selectedTasks.size;
  const totalApproving = chosenByProject.reduce((s, x) => s + x.approving.length, 0);
  const totalRevoking = chosenByProject.reduce((s, x) => s + x.revoking.length, 0);

  // Resolve live task for TaskInspectorDrawer
  const inspectedEntry = (() => {
    if (!inspectorRef) return null;
    const project = liveProjects.find((p) => projectKeyOf(p) === inspectorRef.projectKey);
    if (!project) return null;
    const doc = docsByProject[inspectorRef.projectKey];
    if (!doc) return null;
    for (const milestone of doc.milestones) {
      const task = milestone.tasks.find((t) => t.id === inspectorRef.taskId);
      if (task) return { project, milestone, task };
    }
    return null;
  })();

  const inspectedAdmission = inspectedEntry
    ? evaluateTaskAdmission({
        taskProfile: inspectedEntry.task.resourceProfile,
        pcLoad,
        activeMode: activePcMode,
      })
    : null;

  const statusLabels: Record<StatusFilter, string> = {
    active: gt`Status: Active`,
    decisions:
      pendingDecisionEntries.length > 0
        ? gt`Status: Decisions (${{ count: pendingDecisionEntries.length }})`
        : gt`Status: Decisions`,
    approved: gt`Status: Staged`,
    todo: gt`Status: Queued / Todo`,
    "in-progress": gt`Status: Running`,
    deferred: gt`Status: Deferred`,
    rejected: gt`Status: Rejected`,
    done: gt`Status: Done`,
    all: gt`Status: All`,
  };

  const heroSideBySide = hasLivePace && !burndownCollapsed && !queueExpanded;

  return (
    <PlanUpdatesProvider value={planUpdates}>
    <div className="roadmap-root flex h-full min-h-0 min-w-0 flex-1 flex-col bg-transparent text-foreground">
      <RoadmapToaster />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Clean Main Header: Project Switcher + 3 Tabs (Home / Inbox / Burndown) + Creative Actions */}
        <header className="flex min-h-11 shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5">
          <div className="flex flex-wrap items-center gap-1">
            {liveProjects.map((project) => {
              const key = projectKeyOf(project);
              const doc = docsByProject[key];
              const counts = doc
                ? countDocumentTasks(doc)
                : { total: 0, todo: 0, inProgress: 0, done: 0 };
              return (
                <Button
                  key={key}
                  size="xs"
                  variant={selectedProjectKey === key ? "secondary" : "ghost"}
                  onClick={() => {
                    setSelectedProjectKey(key);
                    setPlaytestProjectKey(key);
                  }}
                >
                  {project.title}
                  <span className="ms-1 text-3xs text-muted-foreground tabular-nums">
                    {counts.done}/{counts.total}
                  </span>
                </Button>
              );
            })}
            <Button
              size="xs"
              variant={selectedProjectKey === "all" ? "secondary" : "ghost"}
              onClick={() => setSelectedProjectKey("all")}
            >
              <T>All</T>
              <span className="ms-1 text-3xs text-muted-foreground tabular-nums">
                {allTotals.done}/{allTotals.total}
              </span>
            </Button>
          </div>

          <ToggleGroup
            aria-label={gt`Roadmap view`}
            variant="segmented"
            value={[view]}
            onValueChange={(vals) => {
              const v = vals[0];
              if (v === "tasks" || v === "inbox" || v === "burndown") setView(v);
            }}
          >
            <Toggle value="tasks">
              <ListChecksIcon className="size-3.5" />
              <T>Home</T>
            </Toggle>
            <Toggle value="inbox">
              <InboxIcon className="size-3.5" />
              <T>Inbox</T>
              {inboxEntries.length > 0 ? (
                <span className="ms-1 rounded-full bg-warning-surface px-1.5 text-4xs font-semibold text-warning tabular-nums">
                  {inboxEntries.length}
                </span>
              ) : null}
            </Toggle>
            <Toggle value="burndown">
              <ChartLineIcon className="size-3.5" />
              <T>Burndown</T>
            </Toggle>
          </ToggleGroup>

          <div
            className={cn(
              "ms-auto flex shrink-0 flex-wrap items-center gap-1.5",
              view !== "tasks" && "hidden",
            )}
          >
            {activeProject ? (
              <Button
                size="xs"
                variant={activeProject.gitWorkflowMode === "collaborative-pr" ? "secondary" : "outline"}
                onClick={() => {
                  const next =
                    activeProject.gitWorkflowMode === "collaborative-pr"
                      ? "solo"
                      : "collaborative-pr";
                  void host.setProjectWorkflowMode(activeProject.id, next).then(() => {
                    toastManager.add({
                      type: "success",
                      title:
                        next === "collaborative-pr"
                          ? gt`${activeProject.title}: Collaborative PR mode enabled`
                          : gt`${activeProject.title}: Solo local merge mode enabled`,
                    });
                  });
                }}
                title={
                  activeProject.gitWorkflowMode === "collaborative-pr"
                    ? gt`Collaborative PR mode: reviewed tasks open GitHub PRs instead of direct merges`
                    : gt`Solo mode: click to switch this project to Collaborative PR mode`
                }
              >
                <GitPullRequestIcon className="size-3.5" />
                {activeProject.gitWorkflowMode === "collaborative-pr" ? (
                  <T>PR Mode</T>
                ) : (
                  <T>Solo</T>
                )}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant={showPlaytestPanel ? "default" : "outline"}
              disabled={!playtestProject}
              onClick={() => setShowPlaytestPanel((prev) => !prev)}
            >
              <NotebookPenIcon className="size-3.5" />
              <T>Notes</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={!liveProjects.length}
              onClick={() => handleStartVoiceDiscussion(activeProject)}
            >
              <MessageCircleIcon className="size-3.5" />
              <T>Discuss</T>
            </Button>
            <Button
              size="xs"
              variant={addingTask ? "secondary" : "ghost"}
              onClick={() => setAddingTask((prev) => !prev)}
            >
              <PlusIcon className="size-3.5" />
              <T>New task</T>
            </Button>
            <Button
              size="xs"
              variant={showPcBar || showScheduleDrawer ? "secondary" : "ghost"}
              onClick={() => setShowPcBar((prev) => !prev)}
              title={gt`Live CPU and RAM use, limits and availability schedule`}
            >
              <span
                aria-hidden
                className="size-2 rounded-full"
                style={{
                  backgroundColor:
                    activePcMode.mode === "full"
                      ? "#22c55e"
                      : activePcMode.mode === "light-only"
                        ? "#f59e0b"
                        : "#f43f5e",
                }}
              />
              <CpuIcon className="size-3" />
              <span className="tabular-nums">
                {load
                  ? `${Math.round(load.cpuPct)}% · ${ramPercent(load)}%`
                  : "…"}
              </span>
            </Button>
            <Button
              size="xs"
              variant={showPmPane ? "secondary" : "outline"}
              onClick={() => setShowPmPane((prev) => !prev)}
            >
              <BotIcon className="size-3.5" />
              <T>PM Agent</T>
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={syncing}
              onClick={() => triggerRoadmapReload(true)}
              aria-label={gt`Reload ROADMAP.json files`}
            >
              <RefreshCwIcon className={cn("size-3.5", syncing && "animate-spin")} />
            </Button>
          </div>
        </header>

        {/* Main Body: Dedicated Burndown / Dedicated Inbox / Split-Pane Home + Right PM Agent */}
        {view === "burndown" && <RoadmapBurndown now={now} back={() => setView("tasks")} />}
        {view === "inbox" && (
          <RoadmapInboxView
            entries={inboxEntries}
            docs={visibleDocs}
            saving={saving}
            onBack={() => setView("tasks")}
            onChangeTask={changeTask}
            onSelectTask={openTaskInspector}
          />
        )}
        <div
          className={cn("flex min-h-0 flex-1 flex-col lg:flex-row", view !== "tasks" && "hidden")}
        >
          <ScrollArea className="min-h-0 min-w-0 flex-1" observeContent>
            <WorkspacePageContainer width="full">
              <div className="space-y-3">
                {/* Hero Row: Live Burndown (+ Relocated Recommended Model) + Expandable Live Queue */}
                <div
                  className={cn(
                    "grid gap-3",
                    heroSideBySide
                      ? "xl:grid-cols-[minmax(0,1.25fr)_minmax(350px,1fr)]"
                      : "grid-cols-1",
                  )}
                >
                  {hasLivePace ? (
                    <CompactBurndownHeader
                      now={now}
                      collapsed={burndownCollapsed}
                      onToggleCollapsed={() => setBurndownCollapsed((prev) => !prev)}
                      modelFilter={modelFilter}
                      onToggleModelFilter={(key) =>
                        setModelFilter((prev) => (prev === key ? "all" : key))
                      }
                      onOpenFullBurndown={() => setView("burndown")}
                    />
                  ) : null}

                  <LiveQueueWidget
                    expanded={queueExpanded}
                    onToggleExpanded={() => setQueueExpanded((prev) => !prev)}
                    runningEntries={runningQueueEntries}
                    activeQueueEntries={activeQueueEntries}
                    stagedEntries={stagedQueueEntries}
                    readyBacklogEntries={orderedReadyBacklog}
                    docs={visibleDocs}
                    allTasksByProject={allTasksByProject}
                    busyTasks={busy}
                    now={now}
                    saving={saving}
                    launching={launchingId !== null}
                    queuePrefs={queuePrefs}
                    pcSettings={pcSettings}
                    activePcMode={activePcMode}
                    pcLoad={pcLoad}
                    paceDeltaMap={paceDeltaMap}
                    hasLivePace={hasLivePace}
                    availableModels={availableModelsInfo.models}
                    hasMultipleProviders={availableModelsInfo.hasMultipleProviders}
                    smartQueueCount={smartQueueReadyCount}
                    onSmartAutoQueue={
                      smartQueueProjects.length > 0 ? () => void handleSmartAutoQueueAll() : null
                    }
                    onTogglePaused={handleToggleQueuePaused}
                    onUpdateQueuePrefs={handleUpdateQueuePrefsSynced}
                    onUpdatePcOverride={handleUpdatePcOverrideSynced}
                    onReorderActiveQueue={handleReorderQueueEntries}
                    onReorderStagedQueue={handleReorderQueueEntries}
                    onResetManualOrder={handleResetManualQueueOrder}
                    onUpdateSettings={changeSettings}
                    onHoldQueuedTask={handleHoldQueuedTask}
                    onHoldAllQueuedTasks={handleHoldAllQueuedTasks}
                    onRemoveQueuedTask={async (project, task) => {
                      await decideStarts(project, [task], false);
                    }}
                    onSendStagedTasks={handleSendStagedEntries}
                    onTriageTask={triageTask}
                    onKickOffTask={handleKickOff}
                    onStartNow={(project, task) => void startNow(project, task)}
                    onAskPm={handleAskPmAboutTask}
                    onSelectTask={openTaskInspector}
                  />
                </div>

                {/* Conditional Playtest Voice Notes Drawer */}
                {showPlaytestPanel && playtestProject ? (
                  <PlaytestCapturePanel
                    projects={liveProjects}
                    activeProject={playtestProject}
                    onSelectProject={(key) => {
                      setPlaytestProjectKey(key);
                      setSelectedProjectKey(key);
                    }}
                    onCreateTasks={handlePlaytestCreateTasks}
                    onStartVoiceDiscussion={({ project, seedNotes }) =>
                      handleStartVoiceDiscussion(project, seedNotes)
                    }
                    onClose={() => setShowPlaytestPanel(false)}
                  />
                ) : null}

                {/* Creative Design Decisions Inbox (only shown when decisions are open) */}
                <DesignDecisionsInbox
                  entries={pendingDecisionEntries}
                  onAnswer={answerTaskDecision}
                  onJumpToTask={openTaskInspector}
                />

                {/* Conditional PC Resource Budget & Availability Schedule */}
                {showPcBar || blockedTaskNotice ? (
                  <PcResourceBudgetPanel
                    now={now}
                    pcSettings={pcSettings}
                    activePcMode={activePcMode}
                    pcLoad={pcLoad}
                    showScheduleDrawer={showScheduleDrawer}
                    blockedTaskNotice={blockedTaskNotice}
                    onToggleScheduleDrawer={() => setShowScheduleDrawer((prev) => !prev)}
                    onDismissBlockedNotice={() => setBlockedTaskNotice(null)}
                    onUpdatePcSettings={updatePcSettings}
                  />
                ) : null}

                {/* Conditional Inline Add Task Form */}
                {addingTask && effectiveDraftProject && effectiveDraftDoc ? (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleAddTask();
                    }}
                    className="space-y-3 rounded-xl border border-border bg-card/50 p-4"
                  >
                    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                      <Select
                        value={projectKeyOf(effectiveDraftProject)}
                        onValueChange={(value) => {
                          if (value) {
                            setDraftProjectKey(value);
                            setDraftMilestoneId("");
                          }
                        }}
                      >
                        <SelectTrigger aria-label={gt`Project`} size="compact" variant="default">
                          <SelectValue>{effectiveDraftProject.title}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="start" alignItemWithTrigger={false}>
                          {liveProjects.map((p) => (
                            <SelectItem key={projectKeyOf(p)} value={projectKeyOf(p)}>
                              {p.title}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>

                      <Select
                        value={draftMilestoneId || effectiveDraftDoc.milestones[0]?.id || ""}
                        onValueChange={(value) => {
                          if (value) setDraftMilestoneId(value);
                        }}
                      >
                        <SelectTrigger aria-label={gt`Milestone`} size="compact" variant="default">
                          <SelectValue>
                            {effectiveDraftDoc.milestones.find(
                              (ms) =>
                                ms.id === (draftMilestoneId || effectiveDraftDoc.milestones[0]?.id),
                            )?.title ?? gt`Milestone`}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="start" alignItemWithTrigger={false}>
                          {effectiveDraftDoc.milestones.map((ms) => (
                            <SelectItem key={ms.id} value={ms.id}>
                              {ms.title}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>

                      <Select
                        value={effectiveDraftModel}
                        onValueChange={(value) => {
                          if (isRoadmapModelKey(value)) {
                            setDraftModel(value);
                            setDraftEffort((current) => normalizeEffortForModel(value, current));
                          }
                        }}
                      >
                        <SelectTrigger
                          aria-label={gt`Worker model`}
                          size="compact"
                          variant="default"
                        >
                          <SelectValue>{m(ROADMAP_MODELS[effectiveDraftModel].label)}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="start" alignItemWithTrigger={false}>
                          {draftModelOptions.map((key) => (
                            <SelectItem key={key} value={key}>
                              {m(ROADMAP_MODELS[key].label)}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>

                      <Select
                        value={effectiveDraftVerifier}
                        onValueChange={(value) => {
                          if (isRoadmapVerifierKey(value)) setDraftVerifier(value);
                        }}
                      >
                        <SelectTrigger aria-label={gt`Verifier`} size="compact" variant="default">
                          <SelectValue>
                            {effectiveDraftVerifier === NO_VERIFIER
                              ? gt`Verifier: Self-check`
                              : gt`Verifier: ${{ label: m(ROADMAP_MODELS[effectiveDraftVerifier].shortLabel) }}`}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="start" alignItemWithTrigger={false}>
                          <SelectItem value={NO_VERIFIER}>
                            {gt`No separate review (self-check)`}
                          </SelectItem>
                          {draftVerifierOptions.map((key) => (
                            <SelectItem key={key} value={key}>
                              {m(ROADMAP_MODELS[key].label)}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>

                    <div className="grid gap-2 sm:grid-cols-[1fr_110px_140px_80px]">
                      <input
                        type="text"
                        value={draftTitle}
                        onChange={(event) => setDraftTitle(event.target.value)}
                        placeholder={gt`Task title`}
                        className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
                        autoFocus
                      />
                      <Select
                        value={normalizeEffortForModel(effectiveDraftModel, draftEffort)}
                        onValueChange={(value) => {
                          if (isRoadmapEffortLevel(value)) {
                            setDraftEffort(value);
                          }
                        }}
                      >
                        <SelectTrigger
                          aria-label={gt`Effort level`}
                          size="compact"
                          variant="default"
                        >
                          <SelectValue>
                            {gt`Effort: ${{ level: m(roadmapEffortLabel(effectiveDraftModel, normalizeEffortForModel(effectiveDraftModel, draftEffort))) }}`}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="start" alignItemWithTrigger={false}>
                          {effortLevelsForModel(effectiveDraftModel).map((level) => (
                            <SelectItem key={level} value={level}>
                              {m(roadmapEffortLabel(effectiveDraftModel, level))}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                      <Select
                        value={draftResourceProfile}
                        onValueChange={(value) => {
                          if (isResourceProfile(value)) setDraftResourceProfile(value);
                        }}
                      >
                        <SelectTrigger
                          aria-label={gt`PC resource load`}
                          size="compact"
                          variant="default"
                        >
                          <SelectValue>
                            {m(RESOURCE_PROFILE_META[draftResourceProfile].shortLabel)}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="start" alignItemWithTrigger={false}>
                          {RESOURCE_PROFILE_ORDER.map((profile) => (
                            <SelectItem key={profile} value={profile}>
                              {m(RESOURCE_PROFILE_META[profile].label)}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                      <input
                        type="number"
                        min={1}
                        max={50}
                        value={draftQuota}
                        onChange={(event) => setDraftQuota(Number(event.target.value) || 8)}
                        aria-label={gt`Estimated weekly quota %`}
                        className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground tabular-nums outline-none focus:border-ring"
                      />
                    </div>

                    <input
                      type="text"
                      value={draftSummary}
                      onChange={(event) => setDraftSummary(event.target.value)}
                      placeholder={gt`Plain-English goal / summary of what this task accomplishes`}
                      className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
                    />

                    <input
                      type="text"
                      value={draftPaths}
                      onChange={(e) => setDraftPaths(e.target.value)}
                      placeholder={gt`Owned files or folders (optional, only needed for parallel runs)`}
                      className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs"
                    />
                    <textarea
                      rows={2}
                      value={draftAcceptance}
                      onChange={(event) => setDraftAcceptance(event.target.value)}
                      placeholder={gt`Acceptance criteria (one bullet per line)`}
                      className="w-full rounded-md border border-border bg-background p-2.5 text-xs text-foreground outline-none focus:border-ring"
                    />

                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => setAddingTask(false)}
                      >
                        <T>Cancel</T>
                      </Button>
                      <Button
                        type="submit"
                        size="xs"
                        variant="default"
                        disabled={!draftTitle.trim()}
                      >
                        <T>Save to ROADMAP.json</T>
                      </Button>
                    </div>
                  </form>
                ) : null}

                {/* Starter Onboarding Card (shown when visible projects have 0 tasks) */}
                {liveProjects.length > 0 && visibleTotalTasks === 0 && !addingTask ? (
                  <section className="flex flex-col items-center justify-center gap-4 rounded-xl border border-dashed border-border bg-card/35 px-6 py-10 text-center">
                    <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-background text-primary">
                      <ListChecksIcon className="size-5" />
                    </div>
                    <div className="max-w-lg space-y-1.5">
                      <h2 className="text-sm font-semibold text-foreground">
                        {starterProject && activeProject ? (
                          <T>
                            Start your roadmap for <Var>{starterProject.title}</Var>
                          </T>
                        ) : (
                          <T>Start your first project roadmap</T>
                        )}
                      </h2>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        <T>
                          Turn goals into small, reviewable tasks stored in ROADMAP.json. Scan your
                          repository to draft starter tasks, brainstorm with the PM agent first, or
                          add a task manually.
                        </T>
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      {starterProject ? (
                        <Button
                          size="sm"
                          variant="default"
                          onClick={() => {
                            setSelectedProjectKey(projectKeyOf(starterProject));
                            setShowPmPane(true);
                            setPendingPmPrompt(buildStarterRoadmapPrompt(starterProject.title));
                          }}
                        >
                          <BotIcon className="size-3.5" />
                          <T>Generate starter roadmap</T>
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => handleStartVoiceDiscussion(activeProject)}
                      >
                        <MessageCircleIcon className="size-3.5" />
                        <T>Brainstorm first</T>
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setAddingTask(true)}>
                        <PlusIcon className="size-3.5" />
                        <T>Add a task manually</T>
                      </Button>
                    </div>
                    {!availableModelsInfo.hasMultipleProviders ? (
                      <p className="max-w-md text-3xs text-muted-foreground">
                        <T>
                          Single-provider mode is active: tasks use same-provider or self-review,
                          and tasks without owned paths run sequentially.
                        </T>
                      </p>
                    ) : null}
                  </section>
                ) : null}

                {/* Single Calm Task Map Control Bar */}
                {visibleTotalTasks > 0 ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card/30 px-2.5 py-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <div className="relative">
                          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                          <input
                            type="text"
                            value={searchQuery}
                            onChange={(event) => setSearchQuery(event.target.value)}
                            placeholder={gt`Search tasks & links...`}
                            className="h-7 w-44 rounded-md border border-border bg-background pr-7 pl-8 text-xs text-foreground outline-none focus:border-ring sm:w-52"
                          />
                          {searchQuery ? (
                            <button
                              type="button"
                              onClick={() => setSearchQuery("")}
                              aria-label={gt`Clear search text`}
                              className="absolute top-1/2 right-1.5 flex size-4 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              <XIcon className="size-3" />
                            </button>
                          ) : null}
                        </div>

                        <Select
                          value={statusFilter}
                          onValueChange={(value) => {
                            if (value) setStatusFilter(value as StatusFilter);
                          }}
                        >
                          <SelectTrigger
                            aria-label={gt`Status filter`}
                            size="xs"
                            variant="default"
                            className="w-auto min-w-0"
                          >
                            <SelectValue>{statusLabels[statusFilter]}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup align="start" alignItemWithTrigger={false}>
                            <SelectItem value="active">{gt`Active`}</SelectItem>
                            <SelectItem value="decisions">
                              {pendingDecisionEntries.length > 0
                                ? gt`Needs decision (${{ count: pendingDecisionEntries.length }})`
                                : gt`Needs decision`}
                            </SelectItem>
                            <SelectItem value="todo">{gt`Queued / Todo`}</SelectItem>
                            <SelectItem value="in-progress">{gt`Running`}</SelectItem>
                            <SelectItem value="approved">{gt`Staged approved`}</SelectItem>
                            <SelectItem value="done">{gt`Done`}</SelectItem>
                            <SelectItem value="deferred">{gt`Deferred`}</SelectItem>
                            <SelectItem value="rejected">{gt`Rejected`}</SelectItem>
                            <SelectItem value="all">{gt`All tasks`}</SelectItem>
                          </SelectPopup>
                        </Select>

                        {availableModelsInfo.models.length > 1 ? (
                          <Select
                            value={modelFilter}
                            onValueChange={(value) => {
                              if (value === "all" || isRoadmapModelKey(value)) {
                                setModelFilter(value);
                              }
                            }}
                          >
                            <SelectTrigger
                              aria-label={gt`Model filter`}
                              size="xs"
                              variant="default"
                              className="w-auto min-w-0"
                            >
                              <SelectValue>
                                {modelFilter === "all"
                                  ? gt`Model: All`
                                  : gt`Model: ${{ label: m(ROADMAP_MODELS[modelFilter].shortLabel) }}`}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectPopup align="start" alignItemWithTrigger={false}>
                              <SelectItem value="all">{gt`All models`}</SelectItem>
                              {availableModelsInfo.models.map((key) => (
                                <SelectItem key={key} value={key}>
                                  {m(ROADMAP_MODELS[key].label)}
                                </SelectItem>
                              ))}
                            </SelectPopup>
                          </Select>
                        ) : null}

                        <ToggleGroup
                          aria-label={gt`Task map swimlanes`}
                          variant="segmented"
                          value={[mapAxis]}
                          onValueChange={(vals) => {
                            const v = vals[0];
                            if (v === "category" || v === "milestone") setMapAxis(v);
                          }}
                        >
                          <Toggle value="category">
                            <T>Categories</T>
                          </Toggle>
                          <Toggle value="milestone">
                            <T>Milestones</T>
                          </Toggle>
                        </ToggleGroup>

                        <div className="flex items-center gap-0.5">
                          <Select
                            value={sortKey}
                            onValueChange={(value) => {
                              if (TASK_SORT_OPTIONS.some((o) => o.key === value)) {
                                setSortKey(value as TaskSortKey);
                              }
                            }}
                          >
                            <SelectTrigger
                              aria-label={gt`Order tasks by`}
                              size="xs"
                              variant="ghost"
                              className="w-auto min-w-0"
                            >
                              <SelectValue>
                                {gt`Order: ${{
                                  label: m(
                                    TASK_SORT_OPTIONS.find((o) => o.key === sortKey)?.label ??
                                      TASK_SORT_OPTIONS[0]!.label,
                                  ),
                                }}`}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectPopup align="start" alignItemWithTrigger={false}>
                              {TASK_SORT_OPTIONS.map((opt) => (
                                <SelectItem key={opt.key} value={opt.key}>
                                  {m(opt.label)}
                                </SelectItem>
                              ))}
                            </SelectPopup>
                          </Select>
                          {sortKey !== "smart" ? (
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              onClick={() => setSortDir((d) => (d === "desc" ? "asc" : "desc"))}
                              aria-label={gt`Toggle sort direction`}
                              title={sortDir === "desc" ? gt`Descending` : gt`Ascending`}
                            >
                              <ArrowDownUpIcon className="size-3" />
                            </Button>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          size="xs"
                          variant={showConflicts ? "secondary" : "ghost"}
                          onClick={() => setShowConflicts((prev) => !prev)}
                          title={gt`Always show parallel conflict links (hovering any task always reveals its conflicts)`}
                        >
                          <AlertTriangleIcon className="size-3 text-warning" />
                          <T>Conflicts</T>
                        </Button>
                        <Button
                          size="xs"
                          variant={fitsBudgetOnly ? "secondary" : "ghost"}
                          onClick={() => setFitsBudgetOnly((prev) => !prev)}
                          title={gt`Only show tasks that fit your current PC budget`}
                        >
                          <CpuIcon className="size-3" />
                          <T>Fits budget</T>
                        </Button>
                        {activeProject && activeDoc ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => syncDecisionsToPm(activeProject, activeDoc)}
                          >
                            <BotIcon className="size-3" />
                            <T>Sync PM</T>
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    {/* Contextual Batch Selection Action Bar (only shown when tasks are checked) */}
                    {totalSelectedCount > 0 ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/35 bg-primary/[0.05] px-3 py-1.5 text-xs">
                        <span className="font-medium text-foreground tabular-nums">
                          <T>
                            <Var>{totalSelectedCount}</Var> selected
                          </T>
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {totalApproving > 0 ? (
                            <Button
                              size="xs"
                              disabled={saving}
                              onClick={async () => {
                                for (const bucket of chosenByProject) {
                                  if (bucket.approving.length > 0) {
                                    await decideStarts(bucket.project, bucket.approving, true);
                                  }
                                }
                              }}
                            >
                              <T>
                                Queue <Var>{totalApproving}</Var> selected
                              </T>
                            </Button>
                          ) : null}
                          {totalRevoking > 0 ? (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={saving}
                              onClick={async () => {
                                for (const bucket of chosenByProject) {
                                  if (bucket.revoking.length > 0) {
                                    await decideStarts(bucket.project, bucket.revoking, false);
                                  }
                                }
                              }}
                            >
                              <T>
                                Remove <Var>{totalRevoking}</Var> from queue
                              </T>
                            </Button>
                          ) : null}
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => setSelectedTasks(new Set())}
                          >
                            <T>Clear</T>
                          </Button>
                        </div>
                      </div>
                    ) : null}

                    {/* Subtle Review Inbox Notice (only when items await sign-off) */}
                    {inboxEntries.length > 0 ? (
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/30 px-3 py-1.5 text-xs">
                        <span className="flex items-center gap-1.5 text-muted-foreground">
                          <InboxIcon className="size-3.5 text-warning" />
                          <T>
                            <Var>{inboxEntries.length}</Var> item(s) waiting in Review Inbox
                          </T>
                        </span>
                        <Button size="xs" variant="ghost" onClick={() => setView("inbox")}>
                          <T>Open Inbox →</T>
                        </Button>
                      </div>
                    ) : null}

                    {/* Subtle Legend & Interaction Hint */}
                    <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-4xs text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            aria-hidden
                            className="inline-block h-0.5 w-4 rounded bg-muted-foreground/60"
                          />
                          <T>Depends on</T>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            aria-hidden
                            className="inline-block h-0.5 w-4 border-t-2 border-dashed border-info"
                          />
                          <T>Active upstream</T>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            aria-hidden
                            className="inline-block h-0.5 w-4 border-t-2 border-dashed border-warning"
                          />
                          <T>Parallel conflict</T>
                        </span>
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="hidden sm:inline">
                          <T>
                            Hover any task to trace dependencies &amp; conflicts · Click to edit
                          </T>
                        </span>
                        {activeDoc && (activeDoc.vision || activeDoc.lastAuditNote) ? (
                          <details className="relative">
                            <summary className="cursor-pointer hover:text-foreground">
                              <T>Project notes</T>
                            </summary>
                            <div className="mt-1 max-w-md space-y-1 rounded-lg border border-border bg-popover p-2.5 text-3xs text-popover-foreground shadow-md">
                              {activeDoc.vision ? <p>{activeDoc.vision}</p> : null}
                              {activeDoc.lastAuditNote ? (
                                <p className="text-muted-foreground">{activeDoc.lastAuditNote}</p>
                              ) : null}
                            </div>
                          </details>
                        ) : null}
                      </div>
                    </div>

                    {/* Consolidated Interactive Dependency Task Map */}
                    <TaskDependencyMap
                      projects={visibleProjects}
                      docsByProject={docsByProject}
                      matchesFilter={matchesTaskFilter}
                      axis={mapAxis}
                      sortKey={sortKey}
                      sortDir={sortDir}
                      showConflicts={showConflicts}
                      selectedInspectorKey={
                        inspectorRef ? `${inspectorRef.projectKey}:${inspectorRef.taskId}` : null
                      }
                      selectedTasks={selectedTasks}
                      busyTasks={busy}
                      now={now}
                      saving={saving}
                      launching={isLaunching}
                      paceDeltaMap={stablePaceDeltaMap}
                      hasLivePace={hasLivePace}
                      paceOnly={queuePrefs.paceOnly}
                      preferredModel={queuePrefs.preferredModel}
                      onSelectTask={openTaskInspector}
                      onToggleCheck={handleMapToggleCheck}
                      onDecideStart={handleMapDecideStart}
                      activityOf={chatActivity}
                      onStartNow={handleMapStartNow}
                      onQueueAgain={handleMapQueueAgain}
                      onQuickQueueLane={handleMapQuickQueueLane}
                      onAskPmCategory={handleMapAskPmCategory}
                      onSyncToPm={handleMapSyncToPm}
                    />
                  </>
                ) : null}
              </div>
            </WorkspacePageContainer>
          </ScrollArea>

          {/* Right Split-Pane: Embedded Per-Project / Portfolio PM & Audit Agent */}
          {showPmPane ? (
            <RoadmapPmPane
              activeProject={activeProject}
              allProjects={liveProjects}
              paceSummary={rankedPace}
              pcStatus={{
                activeMode: activePcMode,
                pcLoad,
                settings: pcSettings,
              }}
              pendingPrompt={pendingPmPrompt}
              availableModels={availableModelsInfo.models}
              onClearPendingPrompt={handleClearPendingPmPrompt}
              onSyncRoadmaps={handlePmSyncRoadmaps}
            />
          ) : null}
        </div>
      </div>

      {/* Slide-Over Task Inspector Drawer (Full Control + Interactive Dependency/Conflict Links) */}
      <TaskInspectorDrawer
        open={inspectedEntry !== null}
        onOpenChange={(open) => {
          if (!open) setInspectorRef(null);
        }}
        project={inspectedEntry?.project ?? null}
        milestone={inspectedEntry?.milestone ?? null}
        task={inspectedEntry?.task ?? null}
        allProjectTasks={inspectedEntry ? jobs(inspectedEntry.project) : []}
        busyTasks={busy}
        now={now}
        saving={saving}
        launching={launchingId !== null}
        activityLabel={
          inspectedEntry ? activity(inspectedEntry.project, inspectedEntry.task) : "draft"
        }
        startKind={
          inspectedEntry
            ? startable(
                inspectedEntry.task,
                chatActivity(inspectedEntry.project, inspectedEntry.task),
              )
            : null
        }
        onStartNow={() => {
          if (inspectedEntry) void startNow(inspectedEntry.project, inspectedEntry.task);
        }}
        onQueueAgain={() => {
          if (inspectedEntry) void queueAgain(inspectedEntry.project, inspectedEntry.task);
        }}
        admissionReason={inspectedAdmission?.reason ?? null}
        quotaMap={quotaMap}
        availableModels={availableModelsInfo.models}
        onJumpToTask={openTaskInspector}
        onChangeTask={(fn) =>
          inspectedEntry
            ? changeTask(inspectedEntry.project, inspectedEntry.task, fn)
            : Promise.resolve()
        }
        onAnswerDecision={(decisionId, answer, typed) =>
          inspectedEntry
            ? answerTaskDecision(
                inspectedEntry.project,
                inspectedEntry.task,
                decisionId,
                answer,
                typed,
              )
            : Promise.resolve(false)
        }
        onUpdateSettings={(patch) =>
          inspectedEntry
            ? changeSettings(inspectedEntry.project, inspectedEntry.task, patch)
            : Promise.resolve(false)
        }
        onTriage={(decision) => {
          if (inspectedEntry)
            void triageTask(inspectedEntry.project, inspectedEntry.task, decision);
        }}
        onDecideStart={(approve) => {
          if (inspectedEntry) {
            void decideStarts(inspectedEntry.project, [inspectedEntry.task], approve);
          }
        }}
        onKickOff={() => {
          if (inspectedEntry) {
            void handleKickOff(
              inspectedEntry.project,
              inspectedEntry.milestone,
              inspectedEntry.task,
            );
          }
        }}
        onAskPm={() => {
          if (inspectedEntry) {
            handleAskPmAboutTask(inspectedEntry.project, inspectedEntry.task);
          }
        }}
        onRemove={() => {
          if (inspectedEntry) {
            void handleDeleteTask(
              inspectedEntry.project,
              inspectedEntry.milestone.id,
              inspectedEntry.task.id,
            );
          }
        }}
      />
      {startConfirm ? (
        <StartNowDialog
          title={startConfirm.task.title}
          warnings={startConfirm.warnings}
          onCancel={() => setStartConfirm(null)}
          onConfirm={() => void startNow(startConfirm.project, startConfirm.task, true)}
        />
      ) : null}
    </div>
    </PlanUpdatesProvider>
  );
});
