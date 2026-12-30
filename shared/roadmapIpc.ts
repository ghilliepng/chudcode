/**
 * Renderer ↔ main contract for the Roadmap dashboard. The fork sent these over its WebSocket
 * (projects.readFile / projects.writeFile with `roadmapStarts` and `expectedRoadmap`); here they are
 * IPC calls, and every request is checked by `validateRoadmapWrite` before the main process acts.
 */

import { LOAD_LIMIT_RANGE, isLoadLimits, type LoadLimits, type LoadWindow } from './roadmapLoad';
import type { Phase, Profile, RoadmapProviderId, RoadmapRouteEffort, RoadmapRouteKey } from './roadmap';

/** Safe read-only task summary returned to owner-enabled ChatGPT Dot local control. */
export interface ExternalRoadmapTaskSummary {
  readonly id: string;
  readonly title: string;
  readonly phase: Phase;
  readonly status: 'todo' | 'in-progress' | 'done';
  readonly model: string;
  readonly effort: string;
  readonly verifier: string;
  readonly resourceProfile: Profile;
  readonly dependsOn: readonly string[];
  readonly openDecisions: number;
  readonly hasAcceptance: boolean;
  readonly linkedThreadId: string | null;
  readonly hasPullRequest: boolean;
  readonly queueReason: string | null;
}

export interface ExternalRoadmapStartRequest {
  readonly requestId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly model: RoadmapRouteKey;
  readonly effort: RoadmapRouteEffort;
  readonly actor: 'external:raiden';
}

export type ExternalRoadmapStartStatus = 'started' | 'blocked' | 'confirmation_required';

export interface ExternalRoadmapStartResult {
  readonly ok: boolean;
  readonly status: ExternalRoadmapStartStatus;
  readonly reason?: string;
  readonly message: string;
  /** Mirrors `message` when `ok` is false, matching other Raiden bridge error responses. */
  readonly error?: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly model?: RoadmapRouteKey;
  readonly resolvedModel?: string;
  readonly provider?: RoadmapProviderId;
  readonly effort?: RoadmapRouteEffort;
  readonly phase?: Phase;
  readonly sessionId?: string;
  readonly warnings?: readonly string[];
  readonly openDecisions?: number;
  readonly queueReason?: string;
}

/** The fork's `roadmapStarts`: which tasks to (re)register for auto-start plus the host settings snapshot. */
export interface RoadmapStartsSettings {
  readonly ids: readonly string[];
  /** Highest CPU, GPU and RAM use (percent) the scheduler may plan for. */
  readonly limits: LoadLimits;
  readonly windows: readonly {
    readonly days: readonly number[];
    readonly start: string;
    readonly end: string;
    readonly mode: 'exclusive' | 'light-only';
  }[];
  readonly quota: Readonly<Record<string, number>>;
  readonly paceOnly?: boolean;
  readonly paceDelta?: Readonly<Record<string, number>>;
  readonly preferredModel?: string;
  readonly paused?: boolean;
}

export interface RoadmapReadResult {
  readonly exists: boolean;
  readonly contents: string | null;
}

export interface RoadmapWriteRequest {
  readonly projectId: string;
  readonly contents: string;
  /** The file as the dashboard last read it (null = it did not exist). The write fails if it changed. */
  readonly expectedRoadmap: string | null;
  readonly roadmapStarts?: RoadmapStartsSettings;
}

export type RoadmapWriteResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

/** Direct "Kick off": a chat of its own in a fresh worktree, its prompt left in the composer. */
export interface RoadmapKickoffRequest {
  readonly projectId: string;
  readonly taskId: string;
  readonly title: string;
  readonly provider: 'claude' | 'codex' | 'antigravity';
  readonly model: string;
  readonly effort: string;
}

export type RoadmapKickoffResult =
  | { readonly ok: true; readonly sessionId: string }
  | { readonly ok: false; readonly error: string };

/** "Start now": start one task at once, past the queue's limits. */
export interface RoadmapStartNowRequest {
  readonly projectId: string;
  readonly taskId: string;
  /** The user has seen the `confirm` answer and wants it started anyway. */
  readonly confirmed: boolean;
  readonly settings: Omit<RoadmapStartsSettings, 'ids'>;
}

export type RoadmapStartNowResult =
  | { readonly ok: true; readonly sessionId: string }
  /** Unfinished dependencies and clashes with running tasks, one sentence each. */
  | { readonly ok: false; readonly confirm: readonly string[] }
  | { readonly ok: false; readonly error: string };

/** One design decision answered on the dashboard. */
export interface RoadmapAnswerRequest {
  readonly projectId: string;
  readonly taskId: string;
  readonly decisionId: string;
  /** The question as the user saw it: the answer is refused when it says something else by now. */
  readonly question: string;
  readonly answer: string;
  /** Written by the user, so the project's PM chat is told. False for a picked option. */
  readonly typed: boolean;
  /** For the approvals: a queued task has to be approved again after an answer. */
  readonly settings: Omit<RoadmapStartsSettings, 'ids'>;
}

export interface RoadmapTaskRef {
  readonly projectId: string;
  readonly taskId: string;
}

/** A task waiting for the PM chat to work a typed answer into the plan. */
export interface RoadmapPlanStatus extends RoadmapTaskRef {
  /** The task may not start until the PM chat is done, or the user presses "Start anyway". */
  readonly held: boolean;
  /** Set when the PM chat could not be told, or did not finish. */
  readonly reason?: string;
}

/** Live host status for the dashboard (scheduler state and the last PC sample). */
export interface RoadmapHostStatus {
  readonly running: boolean;
  readonly lastPassAt: number | null;
  readonly lastError: string | null;
  readonly policyPath: string | null;
  readonly telemetry: {
    readonly cpu: number;
    readonly ram: number;
    readonly diskGB: number;
    readonly gpu: number | null;
    readonly vramMB: number | null;
    readonly processes: readonly string[];
    readonly at: string;
  } | null;
  /** The last minutes of PC load; null while still measuring. */
  readonly load: LoadWindow | null;
}

const MAX_ROADMAP_BYTES = 8 * 1024 * 1024;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const MAX_ANSWER_CHARS = 20_000;
const MODEL_KEY_RE = /^[a-z][a-z0-9-]{0,39}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function finiteIn(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}

function numberRecord(v: unknown, min: number, max: number): Record<string, number> | null {
  if (!isRecord(v)) return null;
  const out: Record<string, number> = {};
  const entries = Object.entries(v);
  if (entries.length > 32) return null;
  for (const [k, n] of entries) {
    if (!MODEL_KEY_RE.test(k) || !finiteIn(n, min, max)) return null;
    out[k] = n;
  }
  return out;
}

function validateStarts(raw: unknown): RoadmapStartsSettings | string {
  if (!isRecord(raw)) return 'roadmapStarts must be an object';
  const ids = raw.ids;
  if (!Array.isArray(ids) || ids.length > 500 || !ids.every((id) => typeof id === 'string' && ID_RE.test(id))) {
    return 'roadmapStarts.ids must be task ids';
  }
  const limits = raw.limits;
  if (!isLoadLimits(limits)) {
    return `roadmapStarts.limits must be cpu, gpu and ram percentages from ${LOAD_LIMIT_RANGE.min} to ${LOAD_LIMIT_RANGE.max}`;
  }
  const windows = raw.windows;
  if (!Array.isArray(windows) || windows.length > 64) return 'roadmapStarts.windows must be a list';
  const outWindows: RoadmapStartsSettings['windows'][number][] = [];
  for (const w of windows) {
    if (!isRecord(w)) return 'Invalid availability window';
    const days = w.days;
    if (
      !Array.isArray(days) ||
      days.length > 7 ||
      !days.every((d) => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6) ||
      typeof w.start !== 'string' ||
      typeof w.end !== 'string' ||
      !TIME_RE.test(w.start) ||
      !TIME_RE.test(w.end) ||
      (w.mode !== 'exclusive' && w.mode !== 'light-only')
    ) {
      return 'Invalid availability window';
    }
    outWindows.push({ days: [...(days as number[])], start: w.start, end: w.end, mode: w.mode });
  }
  const quota = numberRecord(raw.quota, 0, 1000);
  if (!quota) return 'roadmapStarts.quota must map model keys to numbers';
  const out: {
    ids: string[];
    limits: LoadLimits;
    windows: RoadmapStartsSettings['windows'][number][];
    quota: Record<string, number>;
    paceOnly?: boolean;
    paceDelta?: Record<string, number>;
    preferredModel?: string;
    paused?: boolean;
  } = {
    ids: [...(ids as string[])],
    limits: { cpu: limits.cpu, gpu: limits.gpu, ram: limits.ram },
    windows: outWindows,
    quota,
  };
  if (raw.paceOnly !== undefined) {
    if (typeof raw.paceOnly !== 'boolean') return 'paceOnly must be a boolean';
    out.paceOnly = raw.paceOnly;
  }
  if (raw.paceDelta !== undefined) {
    const pd = numberRecord(raw.paceDelta, -1000, 1000);
    if (!pd) return 'paceDelta must map model keys to numbers';
    out.paceDelta = pd;
  }
  if (raw.preferredModel !== undefined) {
    if (typeof raw.preferredModel !== 'string' || !MODEL_KEY_RE.test(raw.preferredModel)) return 'Invalid preferredModel';
    out.preferredModel = raw.preferredModel;
  }
  if (raw.paused !== undefined) {
    if (typeof raw.paused !== 'boolean') return 'paused must be a boolean';
    out.paused = raw.paused;
  }
  return out;
}

/** Checks a renderer write request field by field; returns the clean request or an error message. */
export function validateRoadmapWrite(raw: unknown): RoadmapWriteRequest | string {
  if (!isRecord(raw)) return 'Invalid request';
  if (typeof raw.projectId !== 'string' || !raw.projectId || raw.projectId.length > 200) return 'Invalid project';
  if (typeof raw.contents !== 'string' || raw.contents.length > MAX_ROADMAP_BYTES) return 'Invalid roadmap contents';
  if (raw.expectedRoadmap !== null && (typeof raw.expectedRoadmap !== 'string' || raw.expectedRoadmap.length > MAX_ROADMAP_BYTES)) {
    return 'Invalid expected roadmap';
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw.contents.replace(/^﻿/, ''));
  } catch {
    return 'Roadmap is not valid JSON';
  }
  if (!isRecord(doc) || doc.version !== 1 || !Array.isArray(doc.milestones)) return 'Invalid roadmap';
  const out: { projectId: string; contents: string; expectedRoadmap: string | null; roadmapStarts?: RoadmapStartsSettings } = {
    projectId: raw.projectId,
    contents: raw.contents,
    expectedRoadmap: raw.expectedRoadmap as string | null,
  };
  if (raw.roadmapStarts !== undefined) {
    const starts = validateStarts(raw.roadmapStarts);
    if (typeof starts === 'string') return starts;
    out.roadmapStarts = starts;
  }
  return out;
}

export function validateRoadmapKickoff(raw: unknown): RoadmapKickoffRequest | string {
  if (!isRecord(raw)) return 'Invalid request';
  if (typeof raw.projectId !== 'string' || !raw.projectId || raw.projectId.length > 200) return 'Invalid project';
  if (typeof raw.taskId !== 'string' || !ID_RE.test(raw.taskId)) return 'Invalid task';
  if (typeof raw.title !== 'string' || !raw.title.trim() || raw.title.length > 200) return 'Invalid title';
  if (raw.provider !== 'claude' && raw.provider !== 'codex' && raw.provider !== 'antigravity') return 'Invalid provider';
  if (typeof raw.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(raw.model)) return 'Invalid model';
  if (typeof raw.effort !== 'string' || !/^(low|medium|high|xhigh|max)$/.test(raw.effort)) return 'Invalid effort';
  return {
    projectId: raw.projectId,
    taskId: raw.taskId,
    title: raw.title.trim(),
    provider: raw.provider,
    model: raw.model,
    effort: raw.effort,
  };
}

export function validateRoadmapStartNow(raw: unknown): RoadmapStartNowRequest | string {
  if (!isRecord(raw)) return 'Invalid request';
  if (typeof raw.projectId !== 'string' || !raw.projectId || raw.projectId.length > 200) return 'Invalid project';
  if (typeof raw.taskId !== 'string' || !ID_RE.test(raw.taskId)) return 'Invalid task';
  if (typeof raw.confirmed !== 'boolean') return 'confirmed must be a boolean';
  const settings = validateStarts(isRecord(raw.settings) ? { ...raw.settings, ids: [raw.taskId] } : null);
  if (typeof settings === 'string') return settings;
  return { projectId: raw.projectId, taskId: raw.taskId, confirmed: raw.confirmed, settings };
}

/** Roadmap ids as they stand in the file: any short text without control characters. */
function isFileId(v: unknown): v is string {
  return typeof v === 'string' && !!v.trim() && v.length <= 200 && !/[\u0000-\u001f\u007f]/.test(v);
}

export function validateRoadmapAnswer(raw: unknown): RoadmapAnswerRequest | string {
  const ref = validateRoadmapTaskRef(raw);
  if (typeof ref === 'string' || !isRecord(raw)) return typeof ref === 'string' ? ref : 'Invalid request';
  if (!isFileId(raw.decisionId)) return 'Invalid decision';
  if (typeof raw.question !== 'string' || !raw.question.trim() || raw.question.length > MAX_ANSWER_CHARS) return 'Invalid question';
  if (typeof raw.answer !== 'string' || !raw.answer.trim()) return 'The answer is empty';
  if (raw.answer.length > MAX_ANSWER_CHARS) return `The answer is longer than ${MAX_ANSWER_CHARS} characters`;
  if (typeof raw.typed !== 'boolean') return 'typed must be a boolean';
  const settings = validateStarts(isRecord(raw.settings) ? { ...raw.settings, ids: [] } : null);
  if (typeof settings === 'string') return settings;
  return { ...ref, decisionId: raw.decisionId, question: raw.question, answer: raw.answer.trim(), typed: raw.typed, settings };
}

export function validateRoadmapTaskRef(raw: unknown): RoadmapTaskRef | string {
  if (!isRecord(raw)) return 'Invalid request';
  if (typeof raw.projectId !== 'string' || !raw.projectId || raw.projectId.length > 200) return 'Invalid project';
  if (!isFileId(raw.taskId)) return 'Invalid task';
  return { projectId: raw.projectId, taskId: raw.taskId };
}
