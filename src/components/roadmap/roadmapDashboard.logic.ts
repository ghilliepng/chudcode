import {
  NO_VERIFIER,
  compareQueueItems,
  openDecisions,
  phaseOf,
  queueDispatchScore,
  resetForNewChat,
  resolvedDecisions,
  roadmapRoutes,
  startIssue,
  transition,
  type DesignDecision,
  type StartIssueOptions,
  type Workflow,
} from "../../../shared/roadmap";
import {
  WORKER_CHAT_RULES,
  WORKER_REMAINING_ISSUES_RULE,
} from "../../../shared/roadmapTaskChat";
import { describeLoad } from "../../../shared/roadmapLoad";
import { msg } from "./i18n";
import type { DriverKind } from "./ui";
import type { RoadmapThreadShell } from "./roadmapHost";

import type { BurndownSeries } from "../usage/usageBurndown.logic";
import { PROVIDER_PRESENTATION } from "../usage/usageProviders";
import {
  formatMinutesAsTime,
  inferResourceProfile,
  isResourceProfile,
  type ActivePcModeResolution,
  type PcResourceSettings,
  type PcLoad,
  type ResourceProfile,
} from "./roadmapResources.logic";

export const ROADMAP_FILE_PATH = "ROADMAP.json";
export const PORTFOLIO_PM_SCOPE = "portfolio";

export type RoadmapTaskStatus = "todo" | "in-progress" | "done";
export type RoadmapModelKey =
  | "astra"
  | "gemini"
  | "gemini-helium"
  | "claude-fable"
  | "claude-opus"
  | "claude-sonnet";
export type RoadmapVerifierKey = RoadmapModelKey | typeof NO_VERIFIER;
export type RoadmapEffortLevel =
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent";

export const ROADMAP_EFFORT_ORDER: readonly RoadmapEffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
];

const ROADMAP_EFFORT_LABELS: Readonly<Record<RoadmapEffortLevel, string>> = {
  low: msg("Low"),
  medium: msg("Med"),
  high: msg("High"),
  xhigh: msg("XHigh"),
  max: msg("Max"),
  ultra: msg("Ultra"),
  persistent: msg("Persistent"),
};

/** The label for a level on this model: Claude calls "xhigh" Extra. */
export function roadmapEffortLabel(modelKey: RoadmapModelKey, effort: RoadmapEffortLevel): string {
  if (effort === "xhigh" && ROADMAP_MODELS[modelKey].instanceId === "claude") return msg("Extra");
  return ROADMAP_EFFORT_LABELS[effort];
}

const ASTRA_EFFORT_LEVELS: readonly RoadmapEffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
];

const GEMINI_EFFORT_LEVELS: readonly RoadmapEffortLevel[] = ["low", "medium", "high", "xhigh"];

const CLAUDE_EFFORT_LEVELS: readonly RoadmapEffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export interface RoadmapModelSpec {
  readonly key: RoadmapModelKey;
  readonly label: string;
  readonly shortLabel: string;
  readonly plainLabel: string;
  readonly instanceId: string;
  readonly model: string;
  readonly driverKind: DriverKind;
  readonly color: string;
  readonly effortOptionId: string;
  readonly defaultEffort: RoadmapEffortLevel;
  readonly effortLevels: readonly RoadmapEffortLevel[];
}

export const ROADMAP_MODELS: Readonly<Record<RoadmapModelKey, RoadmapModelSpec>> = {
  astra: {
    key: "astra",
    label: msg("GPT-6.3 Astra"),
    shortLabel: msg("Astra 6.3"),
    plainLabel: "GPT-6.3 Astra",
    ...roadmapRoutes["astra"],
    driverKind: PROVIDER_PRESENTATION.codex.driverKind,
    color: PROVIDER_PRESENTATION.codex.color,
    defaultEffort: "high",
    effortLevels: ASTRA_EFFORT_LEVELS,
  },
  gemini: {
    key: "gemini",
    label: msg("Gemini 4 Neon"),
    shortLabel: msg("Gemini 4"),
    plainLabel: "Gemini 4 Neon",
    ...roadmapRoutes["gemini"],
    driverKind: PROVIDER_PRESENTATION.antigravity.driverKind,
    color: PROVIDER_PRESENTATION.antigravity.color,
    defaultEffort: "medium",
    effortLevels: GEMINI_EFFORT_LEVELS,
  },
  "gemini-helium": {
    key: "gemini-helium",
    label: msg("Gemini Helium"),
    shortLabel: msg("Helium"),
    plainLabel: "Gemini Helium",
    ...roadmapRoutes["gemini-helium"],
    driverKind: PROVIDER_PRESENTATION.antigravity.driverKind,
    color: PROVIDER_PRESENTATION.antigravity.color,
    defaultEffort: "high",
    effortLevels: GEMINI_EFFORT_LEVELS,
  },
  "claude-fable": {
    key: "claude-fable",
    label: msg("Claude Fable 5.2"),
    shortLabel: msg("Fable 5.2"),
    plainLabel: "Claude Fable 5.2",
    ...roadmapRoutes["claude-fable"],
    driverKind: PROVIDER_PRESENTATION.claude.driverKind,
    color: PROVIDER_PRESENTATION.claude.color,
    defaultEffort: "high",
    effortLevels: CLAUDE_EFFORT_LEVELS,
  },
  "claude-opus": {
    key: "claude-opus",
    label: msg("Claude Opus 5.6"),
    shortLabel: msg("Opus 5.6"),
    plainLabel: "Claude Opus 5.6",
    ...roadmapRoutes["claude-opus"],
    driverKind: PROVIDER_PRESENTATION.claude.driverKind,
    color: PROVIDER_PRESENTATION.claude.color,
    defaultEffort: "high",
    effortLevels: CLAUDE_EFFORT_LEVELS,
  },
  "claude-sonnet": {
    key: "claude-sonnet",
    label: msg("Claude Sonnet 5.6"),
    shortLabel: msg("Sonnet 5.6"),
    plainLabel: "Claude Sonnet 5.6",
    ...roadmapRoutes["claude-sonnet"],
    driverKind: PROVIDER_PRESENTATION.claude.driverKind,
    color: PROVIDER_PRESENTATION.claude.color,
    defaultEffort: "high",
    effortLevels: CLAUDE_EFFORT_LEVELS,
  },
};

export function effortLevelsForModel(modelKey: RoadmapModelKey): readonly RoadmapEffortLevel[] {
  return ROADMAP_MODELS[modelKey].effortLevels;
}

export function normalizeEffortForModel(
  modelKey: RoadmapModelKey,
  effort: RoadmapEffortLevel,
): RoadmapEffortLevel {
  const supported = ROADMAP_MODELS[modelKey].effortLevels;
  if (supported.includes(effort)) return effort;
  const targetRank = EFFORT_RANK[effort];
  let best = supported[0] ?? ROADMAP_MODELS[modelKey].defaultEffort;
  let bestDiff = Math.abs(EFFORT_RANK[best] - targetRank);
  for (const candidate of supported) {
    const diff = Math.abs(EFFORT_RANK[candidate] - targetRank);
    if (diff < bestDiff) {
      best = candidate;
      bestDiff = diff;
    }
  }
  return best;
}

export function modelOptionsForEffort(
  modelKey: RoadmapModelKey,
  effort: RoadmapEffortLevel,
): ReadonlyArray<{ readonly id: string; readonly value: string }> {
  const spec = ROADMAP_MODELS[modelKey];
  return [{ id: spec.effortOptionId, value: normalizeEffortForModel(modelKey, effort) }];
}

function suggestedEffortForQuota(quotaPercent: number): RoadmapEffortLevel {
  if (quotaPercent >= 12) return "xhigh";
  if (quotaPercent >= 8) return "high";
  if (quotaPercent >= 6) return "medium";
  return "low";
}

export const ROADMAP_MODEL_ORDER: readonly RoadmapModelKey[] = [
  "astra",
  "gemini",
  "gemini-helium",
  "claude-fable",
  "claude-opus",
  "claude-sonnet",
];

export interface RoadmapTask extends Workflow {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly acceptance: readonly string[];
  readonly ownedPaths: readonly string[];
  readonly model: RoadmapModelKey;
  readonly effort: RoadmapEffortLevel;
  readonly resourceProfile: ResourceProfile;
  readonly verifier: RoadmapVerifierKey;
  readonly estimatedQuotaPercent: number;
  readonly status: RoadmapTaskStatus;
  readonly linkedThreadId?: string | null | undefined;
}

export interface RoadmapMilestone {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly targetDate?: string | undefined;
  readonly tasks: readonly RoadmapTask[];
}

export interface ProjectRoadmapDocument {
  readonly host?: {
    cpu: number;
    ram: number;
    diskGB: number;
    gpu: number | null;
    vramMB: number | null;
    processes: string[];
    at: string;
  };
  readonly queuePaused?: boolean | undefined;
  readonly version: 1;
  readonly projectName: string;
  readonly vision: string;
  readonly updatedAt: string;
  readonly lastAuditNote?: string | undefined;
  readonly lastAuditedSha?: string | undefined;
  readonly pmMemory?: readonly string[] | undefined;
  /** Extra branches whose merged work counts as finished (see electron/roadmap/merged.ts). */
  readonly mergeBranches?: readonly string[] | undefined;
  readonly milestones: readonly RoadmapMilestone[];
}

const PM_MODELS_STORAGE_KEY = "chudcode:roadmap-pm-models:v1";
const PM_EFFORTS_STORAGE_KEY = "chudcode:roadmap-pm-efforts:v1";
const SELECTED_PROJECT_STORAGE_KEY = "chudcode:roadmap-selected-project:v1";

/** The dashboard's "All" tab, as opposed to a project's key. */
export const ALL_PROJECTS_KEY = "all";

/** The project tab last selected on the dashboard ("all" on first use). */
export function readSelectedProjectKey(): string {
  try {
    return globalThis.localStorage?.getItem(SELECTED_PROJECT_STORAGE_KEY) || ALL_PROJECTS_KEY;
  } catch {
    return ALL_PROJECTS_KEY;
  }
}

export function saveSelectedProjectKey(key: string): void {
  try {
    globalThis.localStorage?.setItem(SELECTED_PROJECT_STORAGE_KEY, key);
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/** The tab to show for a saved key: "all" when that project isn't in the list. */
export function resolveSelectedProjectKey(
  savedKey: string,
  projectKeys: readonly string[],
): string {
  return projectKeys.includes(savedKey) ? savedKey : ALL_PROJECTS_KEY;
}

export function readPmEffortMap(): Readonly<Record<string, RoadmapEffortLevel>> {
  try {
    const raw = globalThis.localStorage?.getItem(PM_EFFORTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return {};
    const result: Record<string, RoadmapEffortLevel> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (isRoadmapEffortLevel(value)) result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

export function savePmEffortMap(map: Readonly<Record<string, RoadmapEffortLevel>>): void {
  try {
    globalThis.localStorage?.setItem(PM_EFFORTS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function readPmModelMap(): Readonly<Record<string, RoadmapModelKey>> {
  try {
    const raw = globalThis.localStorage?.getItem(PM_MODELS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return {};
    const result: Record<string, RoadmapModelKey> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (isRoadmapModelKey(value)) result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

export function savePmModelMap(map: Readonly<Record<string, RoadmapModelKey>>): void {
  try {
    globalThis.localStorage?.setItem(PM_MODELS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function isRoadmapModelKey(value: unknown): value is RoadmapModelKey {
  return (
    value === "astra" ||
    value === "gemini" ||
    value === "gemini-helium" ||
    value === "claude-fable" ||
    value === "claude-opus" ||
    value === "claude-sonnet"
  );
}

export function isRoadmapVerifierKey(value: unknown): value is RoadmapVerifierKey {
  return value === NO_VERIFIER || isRoadmapModelKey(value);
}

export interface AvailableModelsInfo {
  readonly models: readonly RoadmapModelKey[];
  readonly hasMultipleProviders: boolean;
  readonly defaultModel: RoadmapModelKey;
  readonly defaultVerifierFor: (model: RoadmapModelKey) => RoadmapVerifierKey;
}

export function pickDefaultVerifier(
  model: RoadmapModelKey,
  availableModels: readonly RoadmapModelKey[],
): RoadmapVerifierKey {
  const pool = availableModels.length > 0 ? availableModels : ROADMAP_MODEL_ORDER;
  const workerInstance = ROADMAP_MODELS[model].instanceId;
  // Prefer a different-provider verifier when multiple subscriptions are connected.
  const crossProvider = pool.find((k) => ROADMAP_MODELS[k].instanceId !== workerInstance);
  if (crossProvider) return crossProvider;
  // Single-provider fallback: prefer a distinct sibling model if available, else same model.
  const sibling = pool.find((k) => k !== model);
  return sibling ?? model;
}

export function resolveAvailableModels(
  available: ReadonlySet<"claude" | "codex" | "antigravity"> | null,
): AvailableModelsInfo {
  const matched =
    available && available.size > 0
      ? ROADMAP_MODEL_ORDER.filter((key) =>
          (available as ReadonlySet<string>).has(ROADMAP_MODELS[key].instanceId),
        )
      : [];

  // The full list while providers are still loading; with none connected only Claude's, the app's base provider.
  const models =
    matched.length > 0
      ? matched
      : available
        ? ROADMAP_MODEL_ORDER.filter((key) => ROADMAP_MODELS[key].instanceId === "claude")
        : ROADMAP_MODEL_ORDER;
  const distinctInstances = new Set(models.map((k) => ROADMAP_MODELS[k].instanceId));
  const defaultModel = models[0] ?? "astra";
  return {
    models,
    hasMultipleProviders: distinctInstances.size > 1,
    defaultModel,
    defaultVerifierFor: (model) => pickDefaultVerifier(model, models),
  };
}

function isRoadmapTaskStatus(value: unknown): value is RoadmapTaskStatus {
  return value === "todo" || value === "in-progress" || value === "done";
}

export function isRoadmapEffortLevel(value: unknown): value is RoadmapEffortLevel {
  return typeof value === "string" && ROADMAP_EFFORT_ORDER.includes(value as RoadmapEffortLevel);
}

function parseDecisions(raw: unknown): readonly DesignDecision[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list: DesignDecision[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "object" || item === null) continue;
    const d = item as Partial<DesignDecision>;
    if (typeof d.question !== "string" || !d.question.trim()) continue;
    const options = stringList(d.options);
    list.push({
      id: typeof d.id === "string" && d.id.trim() ? d.id.trim() : `d-${i + 1}`,
      question: d.question.trim(),
      ...(typeof d.context === "string" && d.context.trim() ? { context: d.context.trim() } : {}),
      ...(options.length > 0 ? { options: [...options] } : {}),
      ...(typeof d.recommendation === "string" && d.recommendation.trim()
        ? { recommendation: d.recommendation.trim() }
        : {}),
      ...(typeof d.answer === "string" && d.answer.trim() ? { answer: d.answer.trim() } : {}),
      ...(typeof d.answeredAt === "string" && d.answeredAt.trim()
        ? { answeredAt: d.answeredAt.trim() }
        : {}),
    });
  }
  return list.length > 0 ? list : undefined;
}

function stringList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

/** Which of several overlapping reads of a project's roadmap may be shown: never an older one after a newer. */
export class RoadmapReadOrder {
  private readonly begun = new Map<string, number>();
  private readonly shown = new Map<string, number>();

  /** Call when the read starts. */
  begin(key: string): number {
    const ticket = (this.begun.get(key) ?? 0) + 1;
    this.begun.set(key, ticket);
    return ticket;
  }

  /** Call with a read that can be shown; false when something newer is already on screen. */
  accept(key: string, ticket: number): boolean {
    if (ticket <= (this.shown.get(key) ?? 0)) return false;
    this.shown.set(key, ticket);
    return true;
  }

  /** The dashboard wrote the file itself: reads that began before now may still show it as it was. */
  supersede(key: string): void {
    this.shown.set(key, this.begun.get(key) ?? 0);
  }
}

/**
 * What to show after a read, or null to keep `shown`: nothing changed, or the file is missing or
 * half-written for a moment. Only a project that never had a readable roadmap gets the empty one.
 * `raw` is the file behind a document (null = no file, undefined = it could not be read).
 */
export function documentAfterRead(
  shown: { readonly raw: string | null | undefined } | null,
  read: { readonly exists: boolean; readonly contents: string | null } | null,
  projectName: string,
): { readonly doc: ProjectRoadmapDocument; readonly raw: string | null | undefined } | null {
  if (read?.exists && read.contents) {
    if (shown?.raw === read.contents) return null;
    const doc = parseRoadmapDocument(read.contents, projectName);
    if (doc) return { doc, raw: read.contents };
  }
  const raw = read !== null && !read.exists ? null : undefined;
  if (shown && (shown.raw || shown.raw === raw)) return null;
  return { doc: createEmptyRoadmapDocument(projectName), raw };
}

export function createEmptyRoadmapDocument(projectName: string): ProjectRoadmapDocument {
  return {
    version: 1,
    projectName,
    vision: "",
    updatedAt: new Date().toISOString(),
    milestones: [
      {
        id: "m-backlog",
        title: "M1: Active Goals",
        goal: "Define your first milestone goal or ask the PM Agent to audit this repo and populate tasks.",
        tasks: [],
      },
    ],
  };
}

export function parseRoadmapDocument(
  rawJson: string,
  fallbackProjectName: string,
): ProjectRoadmapDocument | null {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (typeof parsed !== "object" || parsed === null) return null;
    if (
      !Array.isArray((parsed as ProjectRoadmapDocument).milestones) ||
      (parsed as ProjectRoadmapDocument).version !== 1
    )
      return null;
    const doc = parsed as {
      projectName?: unknown;
      vision?: unknown;
      updatedAt?: unknown;
      lastAuditNote?: unknown;
      lastAuditedSha?: unknown;
      pmMemory?: unknown;
      milestones?: unknown;
    };
    const milestones: RoadmapMilestone[] = [];
    if (Array.isArray(doc.milestones)) {
      for (const rawMilestone of doc.milestones) {
        if (typeof rawMilestone !== "object" || rawMilestone === null) continue;
        const m = rawMilestone as {
          id?: unknown;
          title?: unknown;
          goal?: unknown;
          targetDate?: unknown;
          tasks?: unknown;
        };
        if (typeof m.title !== "string" || !m.title.trim()) continue;
        const tasks: RoadmapTask[] = [];
        if (Array.isArray(m.tasks)) {
          for (const rawTask of m.tasks) {
            if (typeof rawTask !== "object" || rawTask === null) continue;
            const t = rawTask as Partial<RoadmapTask>;
            if (typeof t.title !== "string" || !t.title.trim()) continue;
            const quota =
              typeof t.estimatedQuotaPercent === "number" &&
              Number.isFinite(t.estimatedQuotaPercent)
                ? Math.max(1, Math.min(50, Math.round(t.estimatedQuotaPercent)))
                : 8;
            const decisions = parseDecisions(t.decisions);
            const model: RoadmapModelKey = isRoadmapModelKey(t.model) ? t.model : "astra";
            tasks.push({
              ...t,
              ...(typeof t.prompt === "string"
                ? { prompt: t.prompt.trim() }
                : t.prompt !== undefined
                  ? { prompt: "" }
                  : {}),
              ...(decisions ? { decisions: [...decisions] } : {}),
              id:
                typeof t.id === "string" && t.id.trim() ? t.id.trim() : `TASK-${tasks.length + 1}`,
              title: t.title.trim(),
              summary: typeof t.summary === "string" ? t.summary.trim() : "",
              acceptance: stringList(t.acceptance),
              ownedPaths: stringList(t.ownedPaths),
              model,
              effort: isRoadmapEffortLevel(t.effort)
                ? normalizeEffortForModel(model, t.effort)
                : suggestedEffortForQuota(quota),
              resourceProfile: isResourceProfile(t.resourceProfile)
                ? t.resourceProfile
                : inferResourceProfile({
                    projectName:
                      typeof doc.projectName === "string" ? doc.projectName : fallbackProjectName,
                    title: t.title,
                    summary: typeof t.summary === "string" ? t.summary : "",
                    ownedPaths: stringList(t.ownedPaths),
                  }),
              verifier: isRoadmapVerifierKey(t.verifier) ? t.verifier : "gemini",
              estimatedQuotaPercent: quota,
              status: isRoadmapTaskStatus(t.status) ? t.status : "todo",
              ...(typeof t.linkedThreadId === "string" ? { linkedThreadId: t.linkedThreadId } : {}),
            });
          }
        }
        milestones.push({
          ...rawMilestone,
          id:
            typeof m.id === "string" && m.id.trim()
              ? m.id.trim()
              : `milestone-${milestones.length + 1}`,
          title: m.title.trim(),
          goal: typeof m.goal === "string" ? m.goal.trim() : "",
          ...(typeof m.targetDate === "string" && m.targetDate.trim()
            ? { targetDate: m.targetDate.trim() }
            : {}),
          tasks,
        });
      }
    }
    const pmMemory = stringList(doc.pmMemory).slice(0, 15);
    return {
      ...parsed,
      version: 1,
      projectName:
        typeof doc.projectName === "string" && doc.projectName.trim()
          ? doc.projectName.trim()
          : fallbackProjectName,
      vision: typeof doc.vision === "string" ? doc.vision.trim() : "",
      updatedAt: typeof doc.updatedAt === "string" ? doc.updatedAt : new Date().toISOString(),
      ...(typeof doc.lastAuditNote === "string" && doc.lastAuditNote.trim()
        ? { lastAuditNote: doc.lastAuditNote.trim() }
        : {}),
      ...(typeof doc.lastAuditedSha === "string" && doc.lastAuditedSha.trim()
        ? { lastAuditedSha: doc.lastAuditedSha.trim() }
        : {}),
      ...(pmMemory.length > 0 ? { pmMemory } : {}),
      milestones,
    };
  } catch {
    return null;
  }
}

export function serializeRoadmapDocument(doc: ProjectRoadmapDocument): string {
  return `${JSON.stringify({ ...doc, updatedAt: new Date().toISOString() }, null, 2)}\n`;
}

export function nextTaskIdForDocument(doc: ProjectRoadmapDocument): string {
  const words = doc.projectName
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  const prefix =
    words.length >= 2
      ? `${words[0]![0] ?? "T"}${words[1]![0] ?? "K"}`.toUpperCase()
      : (doc.projectName.slice(0, 2) || "TK").toUpperCase();

  let maxNum = 0;
  for (const milestone of doc.milestones) {
    for (const task of milestone.tasks) {
      const match = task.id.match(new RegExp(`^${prefix}-(\\d+)$`, "i"));
      if (match?.[1]) {
        maxNum = Math.max(maxNum, Number.parseInt(match[1], 10));
      }
    }
  }
  return `${prefix}-${String(maxNum + 1).padStart(2, "0")}`;
}

export function countDocumentTasks(doc: ProjectRoadmapDocument): {
  readonly total: number;
  readonly todo: number;
  readonly inProgress: number;
  readonly done: number;
} {
  let total = 0;
  let todo = 0;
  let inProgress = 0;
  let done = 0;
  for (const milestone of doc.milestones) {
    for (const task of milestone.tasks) {
      total += 1;
      if (task.status === "todo") todo += 1;
      else if (task.status === "in-progress") inProgress += 1;
      else done += 1;
    }
  }
  return { total, todo, inProgress, done };
}

/**
 * The review step of a kicked-off task. The scheduler starts reviewers only for tasks it launched
 * itself (queue, Start now), so here the task's own chat has to get the review done.
 */
function kickoffReviewStep(task: RoadmapTask): string {
  if (task.verifier === NO_VERIFIER)
    return "4. Before finishing, do a thorough self-review of your diff, tests and acceptance criteria.";
  const reviewer = ROADMAP_MODELS[task.verifier];
  const bothClaude =
    reviewer.instanceId === "claude" && ROADMAP_MODELS[task.model].instanceId === "claude";
  // A Claude chat can't start a session on a higher Claude model than its own (Sonnet -> Opus), but a
  // helper subagent can run on any. Other pairs need a session, in this worktree so it sees the commit.
  const how = bothClaude
    ? `a fresh helper subagent on ${reviewer.plainLabel} (Agent tool, model "${task.verifier.replace("claude-", "")}")`
    : `a fresh session on ${reviewer.plainLabel} (start_session with model "${reviewer.model}" and use_worktree false; it is the one session you may start)`;
  return `4. Required: once your work is committed, have it reviewed by ${how}. It changes nothing: it checks the diff and test results against every acceptance criterion. Wait for its findings, fix what is wrong, and have the fixes checked again. Do not write the report in step 5 before the review passes, and say in your final report who reviewed the work and what they found. If the review can't be run, say so plainly instead of reporting the work as reviewed.`;
}

export function buildTaskKickoffPrompt(
  task: RoadmapTask,
  milestoneTitle?: string,
  workspaceRoot?: string,
): string {
  const roadmapPath = workspaceRoot
    ? `${workspaceRoot.replace(/[\\/]+$/, "")}${workspaceRoot.includes("\\") ? "\\" : "/"}${ROADMAP_FILE_PATH}`
    : ROADMAP_FILE_PATH;
  const resolved = resolvedDecisions(task);
  const lines = [
    `Task ${task.id}: ${task.title}`,
    ...(milestoneTitle ? [`Milestone: ${milestoneTitle}`] : []),
    "",
    task.prompt || `Summary: ${task.summary || task.title}`,
    ...(resolved.length > 0
      ? ["", "Owner Decisions:", ...resolved.map((d) => `- ${d.question} -> ${d.answer}`)]
      : []),
    ...(task.acceptance.length > 0
      ? ["", "Acceptance criteria:", ...task.acceptance.map((item) => `- ${item}`)]
      : []),
    ...(task.ownedPaths.length > 0 ? ["", `Owned paths: ${task.ownedPaths.join(", ")}`] : []),
    "",
    "Operating loop:",
    WORKER_CHAT_RULES,
    "1. You are already in your own git worktree and branch, cut from the project's current commit. Work only there. If the repository has a conventions or operating guide (such as CLAUDE.md, AGENTS.md or CONTRIBUTING.md), read it before editing.",
    "2. Keep changes scoped, clean, and consistent with the repository's existing conventions.",
    "3. Run the relevant repository checks (build, tests and lint, as the project defines them) and inspect fresh screenshots for visual changes.",
    kickoffReviewStep(task),
    "5. Leave " +
      roadmapPath +
      " unchanged. Commit and write JSON {commit,criteria:[{criterion,evidence,passed}],remainingIssues:[],artifacts:[]} to the path from git rev-parse --git-path t3-report.json. Use full HEAD and exact criteria. Attach test and visual evidence. " +
      WORKER_REMAINING_ISSUES_RULE,
    "6. Verify the final commit contains only this task, then report. Never force-push. If this task or the project's rules say you merge your own work after review, merge and push only where those rules say; otherwise do not merge, push or open a pull request yourself.",
  ];
  return lines.join("\n");
}

export type RoadmapLinkedThreadState = RoadmapThreadShell;

export function workerActivity(thread: RoadmapLinkedThreadState | null | undefined) {
  if (!thread) return "missing";
  return thread.activity;
}

export type PmQuickAction =
  | "discuss"
  | "expand"
  | "audit"
  | "split-goal"
  | "plan-today"
  | "save-memory";

export function buildPmLiveTelemetryHeader(input: {
  readonly paceSummary: readonly BurndownSeries[];
  readonly pcStatus?: {
    readonly activeMode: ActivePcModeResolution;
    readonly pcLoad: PcLoad;
    readonly settings: PcResourceSettings;
  };
}): string {
  const paceStr =
    input.paceSummary.length > 0
      ? input.paceSummary
          .map(
            (s) =>
              `${s.shortLabel} ${Math.round(s.remainingPercent)}% left (safe today ${Math.round(s.safeTodayPercent)}%)`,
          )
          .join(" | ")
      : "Check Usage -> Burndown";
  const pcStr = input.pcStatus
    ? `${input.pcStatus.activeMode.mode} (${describeLoad(input.pcStatus.pcLoad.load)})`
    : "full capacity";
  return `[Live Telemetry]\nPace: ${paceStr}\nPC: ${pcStr}`;
}

export function buildPmRolePrompt(input: {
  readonly isPortfolio: boolean;
  readonly projectName: string;
  readonly projectPaths: readonly { readonly name: string; readonly workspaceRoot: string }[];
  readonly paceSummary: readonly BurndownSeries[];
  readonly pcStatus?: {
    readonly activeMode: ActivePcModeResolution;
    readonly pcLoad: PcLoad;
    readonly settings: PcResourceSettings;
  };
  readonly userInstruction: string;
}): string {
  const paceLines =
    input.paceSummary.length > 0
      ? input.paceSummary.map(
          (s) =>
            `- ${s.shortLabel}: ${Math.round(s.remainingPercent)}% left (delta ${Math.round(s.biasDelta) >= 0 ? "+" : ""}${Math.round(s.biasDelta)}% vs target, safe today ${Math.round(s.safeTodayPercent)}%)`,
        )
      : ["- Check Usage -> Burndown for live weekly quotas."];

  const pcLines = input.pcStatus
    ? [
        `- Active PC Mode: ${input.pcStatus.activeMode.mode} (${describeLoad(input.pcStatus.pcLoad.load)})`,
        ...input.pcStatus.settings.blocks
          .filter((b) => b.enabled)
          .map(
            (b) =>
              `- Scheduled ${b.mode}: "${b.label}" (${formatMinutesAsTime(b.startMinute)}-${formatMinutesAsTime(b.endMinute)})`,
          ),
      ]
    : ["- Full PC capacity available."];

  const repoLines = input.projectPaths.map((p) => `- ${p.name}: ${p.workspaceRoot}\\ROADMAP.json`);

  return [
    input.isPortfolio
      ? "You are the Portfolio Project Manager & Audit Agent across all registered projects."
      : `You are the dedicated Project Manager & Audit Agent for ${input.projectName}.`,
    "",
    "Your responsibilities:",
    "1. Maintain ROADMAP.json directly as the live source of truth (valid JSON matching version: 1, milestones[], tasks[] with id, title, summary, acceptance[], ownedPaths[], model in ['astra','gemini','gemini-helium','claude-fable','claude-opus','claude-sonnet'], effort matching the chosen model — astra: ['low','medium','high','xhigh','max','ultra','persistent'], gemini/gemini-helium: ['low','medium','high','xhigh'], claude-*: ['low','medium','high','xhigh','max'], resourceProfile in ['light','medium','heavy'], verifier, estimatedQuotaPercent, priority offset from 0, phase in ['backlog','ready','approved','queued','running','done','deferred','rejected'], status in ['todo','in-progress','done']). Respect user triage decisions: NEVER re-propose tasks in phase 'rejected', leave 'deferred' tasks untouched unless asked, and never add startApproval yourself.",
    "2. Keep PM memory externalized and lean: store standing decisions, rejected ideas, and current focus in ROADMAP.json's pmMemory[] array (max 12 concise bullets, overwrite rather than append) and record lastAuditedSha so fresh PM threads inherit full consistency without chat bloat.",
    "3. Keep audits incremental and read-lean: read ROADMAP.json first, run git log --stat <lastAuditedSha>..HEAD (or last 10 commits if unset) instead of scanning the entire repo, never paste full ROADMAP.json in replies (give a 3-5 line summary), and delegate heavy multi-file deep dives to a read-only subagent.",
    "4. Suggest an appropriate model-supported effort level (astra: 'low'|'medium'|'high'|'xhigh'|'max'|'ultra'|'persistent'; gemini/gemini-helium: 'low'|'medium'|'high'|'xhigh'; claude: 'low'|'medium'|'high'|'xhigh'|'max') and resourceProfile ('light' = non-intrusive code/UI/docs, 'medium' = compile/test/smoke, 'heavy' = full release build/GPU/soak/packaging) for every task.",
    "5. Respect the PC Resource Budget & Schedule below: NEVER launch heavy or medium tasks during 'light-only' windows or when the live CPU, GPU, VRAM or RAM figures leave no room for them (allow for spikes: judge RAM on its 5-minute peak), and NEVER launch any tasks during 'exclusive' windows.",
    "6. Route tasks using the available Burndown pacing snapshot: prefer models with positive surplus vs. target. Set verifier to a different-provider model when multiple providers are configured, or a same-provider model / 'none' when running on a single subscription.",
    "7. Queue proposed tasks via phase queued and status todo. Include dependsOn, conflicts, locks, category, source ('playtest' | 'discussion' | 'pm' | 'manual') and priority. Include ownedPaths when you want tasks to run safely in parallel (tasks without ownedPaths run sequentially). Whenever a task involves a genuine product, UX, architecture, or visual design choice, attach a decisions[] array of { id, question, context?, options?: string[], recommendation? } so the owner keeps control before workers start. Preserve existing approvals, linkedThreadId, evidence, phases and history. Never create startApproval, start sessions for tasks yourself, or mark work done based on a completed turn. You only plan: the dashboard controls approval and dispatch, each task runs in its own chat, and that chat hands its work over by the project's rules or leaves it in the Review Inbox.",
    "",
    "Managed ROADMAP.json files:",
    ...repoLines,
    "",
    "Live Burndown Pace Snapshot:",
    ...paceLines,
    "",
    "Live PC Resource Budget & Schedule:",
    ...pcLines,
    "",
    `Request: ${input.userInstruction}`,
  ].join("\n");
}

export function quickActionInstruction(
  action: PmQuickAction,
  projectName: string,
  count = 20,
): string {
  switch (action) {
    case "discuss":
      return [
        `Start a voice-friendly creative design discussion for ${projectName}.`,
        "Keep every reply concise and conversational (3-6 short lines, no giant JSON dumps or long tables) since I'm using voice dictation back and forth.",
        "Ask 1-3 sharp creative questions at a time to help me shape features, feel, or priorities. Do NOT edit ROADMAP.json until I say to create the tasks (or ask you to log them); when you do create them, attach any remaining open creative choices in each task's decisions[] array.",
        "Start by summarizing the current active focus in 2 lines and asking what I want to explore.",
      ].join("\n");
    case "audit":
      return `Audit ${projectName}: read ROADMAP.json (including pmMemory and lastAuditedSha), inspect git commits since lastAuditedSha and active Chud Code sessions, update task statuses, lastAuditNote, and lastAuditedSha directly in ROADMAP.json, and reply with a concise 5-line summary of changes or regressions.`;
    case "expand":
      return [
        "Expand the development queue for " +
          projectName +
          ". Target " +
          Math.max(5, Math.min(50, Math.floor(count))) +
          " NEW tasks per project, across active milestones.",
        "Read the project vision, PM memory, plans, recent commits, relevant source and tests. Check active threads. Compare to every existing task, including completed work. Do not duplicate, rename, replace or subdivide ongoing assignments.",
        "Prioritise specific user-facing improvements, design gaps, performance regressions and missing tests. Give each task one independently testable outcome, 2-4 measurable acceptance criteria, an estimate, priority, category, resourceProfile, model, effort and verifier (prefer a different provider if multiple are connected, otherwise same provider or 'none'). Include exact ownedPaths for tasks that should run safely in parallel. Set dependsOn, conflicts and locks where needed. Check all IDs exist and dependencies are acyclic.",
        "Append directly to the appropriate ROADMAP.json milestones using new unique IDs. Set status todo and phase queued. Never create startApproval or linkedThreadId, launch workers, or approve a task. Re-read before writing, preserve concurrent changes and validate the JSON. Stop short if you run out of evidence. Report added counts, independent work and bottlenecks per project.",
      ].join("\n");
    case "split-goal":
      return `Review the active milestone goals in ${projectName}'s ROADMAP.json and propose or split any large tasks into crisp, parallel-safe worktree tasks with clear acceptance criteria, effort level, resourceProfile, and model assignments.`;
    case "plan-today":
      return "Rank the full queue against the milestone goals, unresolved dependencies, provider quotas and PC windows. Recommend a batch for approval and explain what can run concurrently. Leave authorization and launch to the dashboard.";
    case "save-memory":
      return `Save PM memory for ${projectName} before rolling over to a fresh thread: update ROADMAP.json with any new standing decisions, rejected ideas, or blockers in pmMemory (keep <= 12 concise bullets) and set lastAuditedSha to current git HEAD. Reply with a 3-line confirmation.`;
  }
}

export function buildStarterRoadmapPrompt(projectName: string): string {
  return [
    `Inspect ${projectName} (README, package/project files, recent git history, and top-level structure) and create an initial ROADMAP.json with 1-2 focused milestones and 5-8 starter tasks.`,
    "Keep each task crisp, concrete, and independently testable with 2-3 acceptance criteria, a sensible category, dependsOn links where order matters, and any open product/UX choices in decisions[].",
    "Set status to 'todo' and phase to 'ready'. Include ownedPaths where you want tasks to be eligible for parallel execution (optional for sequential tasks). Never add startApproval or launch workers yourself.",
    "Reply in 4-6 short lines summarizing the milestones and which 1-2 tasks are best to run first.",
  ].join("\n");
}

export function buildPlaytestIngestPrompt(input: {
  readonly projectName: string;
  readonly notes: string;
  readonly autoApproveUnambiguous: boolean;
}): string {
  return [
    `Process my raw session feedback notes for ${input.projectName} and turn them directly into crisp tasks in ROADMAP.json:`,
    "",
    "Session notes:",
    input.notes.trim(),
    "",
    "Instructions:",
    "1. Read ROADMAP.json (including pmMemory and existing tasks) and inspect only the relevant files needed to scope accurate acceptance criteria and optional ownedPaths.",
    "2. Split the notes into distinct, focused tasks with source: 'playtest', clear short titles, category, 2-4 testable acceptance criteria, model, effort, resourceProfile, verifier, and priority (+1 or +2 for high-impact findings).",
    "3. Keep the owner in control: for any task with an open UX, behavior, architecture, or visual trade-off, do not guess. Attach 1-2 crisp items to that task's decisions[] array: { id, question, context, options: [2-4 short choices], recommendation }. Tasks with open decisions stay blocked from auto-start until answered in the dashboard.",
    input.autoApproveUnambiguous
      ? "4. For purely unambiguous bugfixes or explicit tweaks with zero open decisions, set phase: 'approved' and status: 'todo' so they are ready for 1-click queueing. For tasks with open decisions, set phase: 'queued' and status: 'todo'."
      : "4. Set phase: 'queued' and status: 'todo' on newly created tasks. Never add startApproval or launch workers yourself.",
    "5. Also update pmMemory with a concise summary bullet if helpful, then reply in 4-6 short lines listing created task IDs and which ones need a decision.",
  ].join("\n");
}

export function withDecisionAnswer(
  t: RoadmapTask,
  decisionId: string,
  answer: string,
  now: number,
): RoadmapTask {
  const copy = structuredClone(t);
  const trimmed = answer.trim();
  const at = new Date(now).toISOString();
  copy.decisions = (copy.decisions ?? []).map((d) => {
    if (d.id !== decisionId) return d;
    if (!trimmed) {
      const { answer: _a, answeredAt: _at, ...rest } = d;
      return rest;
    }
    return { ...d, answer: trimmed, answeredAt: at };
  });
  return copy;
}

export interface RoadmapQueuePreferences {
  readonly paceOnly: boolean;
  readonly preferredModel: RoadmapModelKey | "auto";
  readonly paused: boolean;
}

const QUEUE_PREFS_STORAGE_KEY = "chudcode:roadmap-queue-prefs:v1";

export function readQueuePreferences(): RoadmapQueuePreferences {
  try {
    const raw = globalThis.localStorage?.getItem(QUEUE_PREFS_STORAGE_KEY);
    if (!raw) return { paceOnly: true, preferredModel: "auto", paused: false };
    const parsed = JSON.parse(raw) as Partial<RoadmapQueuePreferences>;
    return {
      paceOnly: typeof parsed.paceOnly === "boolean" ? parsed.paceOnly : true,
      preferredModel:
        parsed.preferredModel === "auto" || isRoadmapModelKey(parsed.preferredModel)
          ? parsed.preferredModel
          : "auto",
      paused: typeof parsed.paused === "boolean" ? parsed.paused : false,
    };
  } catch {
    return { paceOnly: true, preferredModel: "auto", paused: false };
  }
}

export function saveQueuePreferences(prefs: RoadmapQueuePreferences): void {
  try {
    globalThis.localStorage?.setItem(QUEUE_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function findPaceSeriesForModel(
  modelKey: RoadmapModelKey,
  allSeries: readonly BurndownSeries[],
): BurndownSeries | undefined {
  const spec = ROADMAP_MODELS[modelKey];
  if (modelKey === "claude-fable") {
    const fable = allSeries.find(
      (s) =>
        s.driver === spec.driverKind &&
        `${s.id} ${s.label} ${s.windowLabel}`.toLowerCase().includes("fable"),
    );
    if (fable) return fable;
  }
  const visible = allSeries.find((s) => s.visible && s.driver === spec.driverKind);
  if (visible) return visible;
  return allSeries.find((s) => s.driver === spec.driverKind);
}

export function buildModelPaceDeltaMap(
  allSeries: readonly BurndownSeries[],
): Readonly<Record<RoadmapModelKey, number>> {
  const result = {} as Record<RoadmapModelKey, number>;
  for (const key of ROADMAP_MODEL_ORDER) {
    const series = findPaceSeriesForModel(key, allSeries);
    result[key] = series ? Math.round(series.biasDelta * 10) / 10 : 0;
  }
  return result;
}

export function isModelAbovePaceTarget(
  modelKey: RoadmapModelKey,
  paceDeltaMap: Readonly<Record<string, number>>,
  hasLiveTelemetry = true,
): boolean {
  if (!hasLiveTelemetry) return true;
  return (paceDeltaMap[modelKey] ?? 0) > 0;
}

export type TaskSortKey =
  | "smart"
  | "priority"
  | "pace"
  | "quota"
  | "model"
  | "category"
  | "effort"
  | "load"
  | "status"
  | "id"
  | "title";

export type TaskSortDirection = "asc" | "desc";

export const TASK_SORT_OPTIONS: readonly { readonly key: TaskSortKey; readonly label: string }[] = [
  { key: "smart", label: msg("Smart (Recommended)") },
  { key: "priority", label: msg("Priority") },
  { key: "pace", label: msg("Burn-down pace surplus") },
  { key: "quota", label: msg("Quota cost") },
  { key: "status", label: msg("Status / Phase") },
  { key: "category", label: msg("Category") },
  { key: "model", label: msg("Model") },
  { key: "effort", label: msg("Effort") },
  { key: "load", label: msg("PC Load") },
  { key: "id", label: msg("Task ID") },
  { key: "title", label: msg("Title") },
];

const EFFORT_RANK: Readonly<Record<RoadmapEffortLevel, number>> = {
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
  ultra: 6,
  persistent: 7,
};

const LOAD_RANK: Readonly<Record<ResourceProfile, number>> = {
  light: 1,
  medium: 2,
  heavy: 3,
};

const PHASE_RANK: Readonly<Record<string, number>> = {
  "ready to merge": 0,
  "awaiting remote review": 1,
  blocked: 2,
  "changes requested": 3,
  running: 4,
  verifying: 5,
  approved: 6,
  queued: 7,
  ready: 8,
  backlog: 8,
  deferred: 9,
  rejected: 10,
  integrated: 11,
  done: 12,
};

function naturalTaskNumber(id: string): number {
  const match = id.match(/(\d+)$/);
  return match?.[1] ? Number.parseInt(match[1], 10) : 0;
}

export function inferTaskCategory(task: RoadmapTask, milestoneTitle?: string): string {
  const explicit = task.category?.trim();
  if (explicit) return explicit;
  if (milestoneTitle) {
    const cleaned = milestoneTitle
      .replace(/^M\d+(?:\.\d+)?\s*[:\-]\s*/i, "")
      .split(/[(&,/]/)[0]
      ?.trim()
      .toLowerCase();
    if (cleaned) {
      const words = cleaned.split(/\s+/).slice(0, 2).join("-");
      if (words.length >= 2) return words;
    }
  }
  return "general";
}

const CATEGORY_PALETTE = [
  "#6366f1",
  "#10b981",
  "#f59e0b",
  "#ec4899",
  "#06b6d4",
  "#8b5cf6",
  "#f97316",
  "#14b8a6",
  "#ef4444",
  "#3b82f6",
] as const;

export function categoryAccentColor(category: string): string {
  let hash = 0;
  for (let i = 0; i < category.length; i += 1) {
    hash = (hash * 31 + category.charCodeAt(i)) >>> 0;
  }
  return CATEGORY_PALETTE[hash % CATEGORY_PALETTE.length]!;
}

export function sortRoadmapTasks<T extends RoadmapTask>(
  tasks: readonly T[],
  sortKey: TaskSortKey,
  direction: TaskSortDirection,
  paceDeltaMap: Readonly<Record<string, number>>,
  preferredModel: RoadmapModelKey | "auto" = "auto",
  milestoneTitleByTaskId?: ReadonlyMap<string, string>,
): readonly T[] {
  const dir = direction === "asc" ? 1 : -1;
  return tasks.toSorted((a, b) => {
    let cmp = 0;
    switch (sortKey) {
      case "smart": {
        const aDec = openDecisions(a).length > 0 ? 1 : 0;
        const bDec = openDecisions(b).length > 0 ? 1 : 0;
        if (aDec !== bDec) return bDec - aDec;
        const aPref = preferredModel !== "auto" && a.model === preferredModel ? 1 : 0;
        const bPref = preferredModel !== "auto" && b.model === preferredModel ? 1 : 0;
        if (aPref !== bPref) return bPref - aPref;
        const prioDiff = (b.priority ?? 0) - (a.priority ?? 0);
        if (prioDiff !== 0) return prioDiff;
        const paceDiff = (paceDeltaMap[b.model] ?? 0) - (paceDeltaMap[a.model] ?? 0);
        if (Math.abs(paceDiff) >= 1) return paceDiff;
        return (PHASE_RANK[phaseOf(a)] ?? 99) - (PHASE_RANK[phaseOf(b)] ?? 99);
      }
      case "priority":
        cmp = (a.priority ?? 0) - (b.priority ?? 0);
        break;
      case "pace":
        cmp = (paceDeltaMap[a.model] ?? 0) - (paceDeltaMap[b.model] ?? 0);
        break;
      case "quota":
        cmp = a.estimatedQuotaPercent - b.estimatedQuotaPercent;
        break;
      case "model":
        cmp = ROADMAP_MODEL_ORDER.indexOf(a.model) - ROADMAP_MODEL_ORDER.indexOf(b.model);
        break;
      case "category": {
        const ca = inferTaskCategory(a, milestoneTitleByTaskId?.get(a.id));
        const cb = inferTaskCategory(b, milestoneTitleByTaskId?.get(b.id));
        cmp = ca.localeCompare(cb);
        break;
      }
      case "effort":
        cmp = EFFORT_RANK[a.effort] - EFFORT_RANK[b.effort];
        break;
      case "load":
        cmp = LOAD_RANK[a.resourceProfile] - LOAD_RANK[b.resourceProfile];
        break;
      case "status":
        cmp = (PHASE_RANK[phaseOf(a)] ?? 99) - (PHASE_RANK[phaseOf(b)] ?? 99);
        break;
      case "id": {
        const prefixCmp = a.id.replace(/\d+$/, "").localeCompare(b.id.replace(/\d+$/, ""));
        cmp = prefixCmp !== 0 ? prefixCmp : naturalTaskNumber(a.id) - naturalTaskNumber(b.id);
        break;
      }
      case "title":
        cmp = a.title.localeCompare(b.title);
        break;
    }
    if (cmp !== 0) return cmp * dir;
    return naturalTaskNumber(a.id) - naturalTaskNumber(b.id);
  });
}

export function scheduled(t: RoadmapTask, now: number) {
  return (
    t.status === "todo" &&
    t.phase === "queued" &&
    !!t.startApproval &&
    Date.parse(t.startApproval.expiresAt) > now
  );
}
export function autoStartIssue(t: RoadmapTask, options?: StartIssueOptions) {
  return startIssue({ ...t, phase: "queued" }, options);
}
/** What still stops "Start now" and "Queue again", whatever the task's last chat left behind. */
export function startNowIssue(t: RoadmapTask) {
  return startIssue({ ...t, status: "todo", phase: "queued", linkedThreadId: null });
}
export function withStartDecision(t: RoadmapTask, token: string | null, now: number): RoadmapTask {
  const copy = structuredClone(t);
  if (token) {
    transition(copy, "queued", "Auto-start approved", new Date(now).toISOString());
    copy.startApproval = {
      token,
      expiresAt: new Date(now + 86400000).toISOString(),
    };
    delete copy.routeAutomatically;
  } else {
    delete copy.startApproval;
    delete copy.queueOrder;
  }
  delete copy.queueReason;
  return copy;
}
/** The same, for a task whose chat was stopped, archived or deleted: what that chat left behind goes first. */
export function withStartAgain(t: RoadmapTask, token: string, now: number): RoadmapTask {
  const copy = structuredClone(t);
  resetForNewChat(copy, "Queued again by user");
  return withStartDecision(copy, token, now);
}
export type TriageDecision = "approved" | "deferred" | "rejected" | "ready";

export const PRIORITY_LEVELS = [
  { value: -2, label: "--" },
  { value: -1, label: "-" },
  { value: 0, label: "P0" },
  { value: 1, label: "+" },
  { value: 2, label: "++" },
] as const;

export function formatPriority(priority?: number): string {
  const value = Math.round(priority ?? 0);
  if (value >= 2) return "++";
  if (value === 1) return "+";
  if (value === -1) return "-";
  if (value <= -2) return "--";
  return "P0";
}

export function withTriageDecision(
  t: RoadmapTask,
  decision: TriageDecision,
  now: number,
): RoadmapTask {
  const copy = structuredClone(t);
  delete copy.startApproval;
  delete copy.queueReason;
  if (decision !== "approved") delete copy.queueOrder;
  const note =
    decision === "approved"
      ? "Approved for queue (awaiting send)"
      : decision === "deferred"
        ? "Deferred by user"
        : decision === "rejected"
          ? "Rejected by user"
          : "Restored to backlog";
  transition(copy, decision, note, new Date(now).toISOString());
  return copy;
}

export function withTaskSettings(
  t: RoadmapTask,
  patch: Partial<
    Pick<
      RoadmapTask,
      | "model"
      | "verifier"
      | "effort"
      | "resourceProfile"
      | "prompt"
      | "priority"
      | "acceptance"
      | "ownedPaths"
      | "queueOrder"
    >
  >,
  now: number,
  token: string,
  availableModels?: readonly RoadmapModelKey[],
): RoadmapTask {
  const next = { ...t, ...patch };
  next.effort = normalizeEffortForModel(next.model, next.effort);
  if (!next.prompt?.trim() || next.prompt.trim() === (t.summary || t.title)) delete next.prompt;
  else next.prompt = next.prompt.trim();
  if (patch.acceptance !== undefined) {
    const cleaned = patch.acceptance.map((c) => c.trim()).filter(Boolean);
    next.acceptance = cleaned.length > 0 ? cleaned : t.acceptance;
  }
  if (patch.ownedPaths !== undefined) {
    next.ownedPaths = patch.ownedPaths.map((p) => p.trim()).filter(Boolean);
  }
  if (typeof next.priority === "number") {
    const clamped = Math.max(-5, Math.min(5, Math.round(next.priority)));
    if (clamped === 0) delete next.priority;
    else next.priority = clamped;
  }
  if (patch.queueOrder !== undefined && !Number.isFinite(patch.queueOrder)) {
    delete next.queueOrder;
  }
  // When switching the worker model without explicitly picking a verifier, keep cross-provider review
  // automatically if another provider is available. Always honor an explicit verifier or "none".
  if (
    patch.model !== undefined &&
    patch.verifier === undefined &&
    next.verifier !== NO_VERIFIER &&
    roadmapRoutes[next.model].instanceId === roadmapRoutes[next.verifier].instanceId
  ) {
    const pool =
      availableModels && availableModels.length > 0 ? availableModels : ROADMAP_MODEL_ORDER;
    const alt = pool.find(
      (k) => roadmapRoutes[k].instanceId !== roadmapRoutes[next.model].instanceId,
    );
    if (alt) {
      next.verifier =
        roadmapRoutes[t.model].instanceId !== roadmapRoutes[next.model].instanceId &&
        pool.includes(t.model)
          ? t.model
          : alt;
    }
  }
  delete next.routeAutomatically;
  delete next.queueReason;
  if (scheduled(t, now) && t.startApproval) next.startApproval = { ...t.startApproval, token };
  else delete next.startApproval;
  return next;
}

export function reorderQueueList<T>(
  items: readonly T[],
  fromIndex: number,
  toIndex: number,
): readonly T[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length
  ) {
    return items;
  }
  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return items;
  next.splice(toIndex, 0, moved);
  return next;
}

export function orderQueueEntries<
  T extends {
    readonly task: RoadmapTask;
    readonly targetDate?: string | undefined;
  },
>(
  entries: readonly T[],
  opts: {
    readonly paceDeltaMap: Readonly<Record<string, number>>;
    readonly preferredModel: RoadmapModelKey | "auto";
    readonly now: number;
  },
): readonly (T & { readonly score: number })[] {
  return entries
    .map((entry) => ({
      ...entry,
      score: queueDispatchScore(entry.task, {
        policyPriority: 1,
        ...(entry.targetDate ? { targetDate: entry.targetDate } : {}),
        paceDelta: opts.paceDeltaMap,
        ...(opts.preferredModel !== "auto" ? { preferredModel: opts.preferredModel } : {}),
        now: opts.now,
      }),
    }))
    .toSorted(compareQueueItems);
}
