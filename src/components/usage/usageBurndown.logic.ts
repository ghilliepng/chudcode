import {
  displayLimitWindows,
  elapsedShare,
  type DailyTotals,
  type LimitPool,
  type LimitPoolWindow,
  type UsageProviderKind,
} from "./usageLimits";
import { msg } from "../roadmap/i18n";
import type { DriverKind } from "../roadmap/ui";

import { PROVIDER_ORDER, PROVIDER_PRESENTATION } from "./usageProviders";

export type BurndownBiasPreset = "front-loaded" | "balanced" | "steady";
export type WaypointDensity = 3 | 6;

export interface BurndownBiasPresetMeta {
  readonly id: BurndownBiasPreset;
  readonly exponent: number;
  readonly shortLabel: string;
  readonly description: string;
}

/** Target remaining % at week progress t in [0, 1] is 100 * (1 - t)^exponent. */
export const BURNDOWN_BIAS_PRESETS: Readonly<Record<BurndownBiasPreset, BurndownBiasPresetMeta>> = {
  "front-loaded": {
    id: "front-loaded",
    exponent: 2.4,
    shortLabel: msg("Front-load"),
    description: msg(
      "Burn fast early in the week so frequent resets do not clip the weekly timer.",
    ),
  },
  balanced: {
    id: "balanced",
    exponent: 1.25,
    shortLabel: msg("Balanced"),
    description: msg("Middle ground leaning toward an even weekly spread."),
  },
  steady: {
    id: "steady",
    exponent: 1.0,
    shortLabel: msg("Even spread"),
    description: msg("Spread evenly across all 7 days when resets do not interfere."),
  },
};

export const BURNDOWN_BIAS_ORDER: readonly BurndownBiasPreset[] = [
  "front-loaded",
  "balanced",
  "steady",
];

export interface BurndownWaypoint {
  /** Normalized position along the model's weekly cycle in (0, 1). */
  readonly fraction: number;
  /** Target remaining quota % at this fraction in [0, 100]. */
  readonly remaining: number;
}

export interface SeriesCurveConfig {
  /** Front-load exponent (0.5 = back-loaded, 1.0 = linear, 2.4 = aggressive front-load). */
  readonly exponent: number;
  /** Waypoint density: 3 (early/mid/late) or 6 (daily Day 1..6). */
  readonly density: WaypointDensity;
  /** Optional user-dragged waypoints; when absent, curve follows exponent formula. */
  readonly waypoints?: readonly BurndownWaypoint[] | undefined;
}

export interface BurndownProfile {
  readonly id: string;
  readonly name: string;
  readonly builtIn?: boolean | undefined;
  readonly curves: Readonly<Record<string, SeriesCurveConfig>>;
  /** Explicit visibility overrides keyed by series id (true = shown, false = hidden). */
  readonly visibility: Readonly<Record<string, boolean>>;
}

export interface BurndownProfilesState {
  readonly activeProfileId: string;
  readonly profiles: readonly BurndownProfile[];
}

const DEFAULT_PROFILE_ID = "default";

const PROFILES_STORAGE_KEY = "chudcode:usage-burndown-profiles:v2";
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTES_PER_DAY = 24 * 60;
const DAYS_PER_WEEK = 7;

export function createDefaultProfile(): BurndownProfile {
  return {
    id: DEFAULT_PROFILE_ID,
    name: "Default",
    builtIn: true,
    curves: {},
    visibility: {},
  };
}

function createDefaultProfilesState(): BurndownProfilesState {
  return {
    activeProfileId: DEFAULT_PROFILE_ID,
    profiles: [createDefaultProfile()],
  };
}

function sanitizeWaypoints(raw: unknown): readonly BurndownWaypoint[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const parsed: BurndownWaypoint[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const candidate = item as { fraction?: unknown; remaining?: unknown };
    if (
      typeof candidate.fraction === "number" &&
      Number.isFinite(candidate.fraction) &&
      typeof candidate.remaining === "number" &&
      Number.isFinite(candidate.remaining)
    ) {
      parsed.push({
        fraction: Math.max(0.02, Math.min(0.98, candidate.fraction)),
        remaining: Math.max(0, Math.min(100, candidate.remaining)),
      });
    }
  }
  return parsed.length > 0 ? parsed.toSorted((a, b) => a.fraction - b.fraction) : undefined;
}

function sanitizeCurveConfig(raw: unknown): SeriesCurveConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const candidate = raw as { exponent?: unknown; density?: unknown; waypoints?: unknown };
  const exponent =
    typeof candidate.exponent === "number" && Number.isFinite(candidate.exponent)
      ? Math.max(0.5, Math.min(3.5, candidate.exponent))
      : 1.0;
  const density: WaypointDensity = candidate.density === 6 ? 6 : 3;
  const waypoints = sanitizeWaypoints(candidate.waypoints);
  return waypoints ? { exponent, density, waypoints } : { exponent, density };
}

export function readBurndownProfilesState(): BurndownProfilesState {
  try {
    const raw = globalThis.localStorage?.getItem(PROFILES_STORAGE_KEY);
    if (!raw) return createDefaultProfilesState();
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return createDefaultProfilesState();
    const candidate = parsed as { activeProfileId?: unknown; profiles?: unknown };
    if (!Array.isArray(candidate.profiles)) return createDefaultProfilesState();

    const profiles: BurndownProfile[] = [];
    for (const item of candidate.profiles) {
      if (typeof item !== "object" || item === null) continue;
      const p = item as {
        id?: unknown;
        name?: unknown;
        builtIn?: unknown;
        curves?: unknown;
        visibility?: unknown;
      };
      if (typeof p.id !== "string" || typeof p.name !== "string" || p.name.trim() === "") continue;
      const curves: Record<string, SeriesCurveConfig> = {};
      if (typeof p.curves === "object" && p.curves !== null) {
        for (const [k, v] of Object.entries(p.curves)) {
          const clean = sanitizeCurveConfig(v);
          if (clean) curves[k] = clean;
        }
      }
      const visibility: Record<string, boolean> = {};
      if (typeof p.visibility === "object" && p.visibility !== null) {
        for (const [k, v] of Object.entries(p.visibility)) {
          if (typeof v === "boolean") visibility[k] = v;
        }
      }
      const isDefault = p.id === DEFAULT_PROFILE_ID;
      profiles.push({
        id: p.id,
        name: isDefault && p.name.trim() === "Solo Dev Default" ? "Default" : p.name.trim(),
        builtIn: isDefault || p.builtIn === true,
        curves,
        visibility,
      });
    }

    if (!profiles.some((profile) => profile.id === DEFAULT_PROFILE_ID)) {
      profiles.unshift(createDefaultProfile());
    }
    const activeProfileId =
      typeof candidate.activeProfileId === "string" &&
      profiles.some((profile) => profile.id === candidate.activeProfileId)
        ? candidate.activeProfileId
        : DEFAULT_PROFILE_ID;
    return { activeProfileId, profiles };
  } catch {
    return createDefaultProfilesState();
  }
}

export function saveBurndownProfilesState(state: BurndownProfilesState): void {
  try {
    globalThis.localStorage?.setItem(PROFILES_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function defaultBiasPresetForSeries(
  driver: DriverKind,
  windowId?: string,
  windowLabel?: string,
): BurndownBiasPreset {
  const hint = `${windowId ?? ""} ${windowLabel ?? ""}`.toLowerCase();
  if (driver === "codex" || hint.includes("astra")) {
    return "front-loaded";
  }
  if (driver === "claudeAgent" || hint.includes("claude") || hint.includes("fable")) {
    return "steady";
  }
  if (driver === "antigravity" || hint.includes("gemini")) {
    return "balanced";
  }
  return "steady";
}

function defaultCurveForSeries(
  driver: DriverKind,
  windowId?: string,
  windowLabel?: string,
): SeriesCurveConfig {
  const preset = defaultBiasPresetForSeries(driver, windowId, windowLabel);
  return {
    exponent: BURNDOWN_BIAS_PRESETS[preset].exponent,
    density: 3,
  };
}

export function generateWaypointsFromExponent(
  exponent: number,
  density: WaypointDensity,
): readonly BurndownWaypoint[] {
  const count = density;
  const waypoints: BurndownWaypoint[] = [];
  for (let index = 1; index <= count; index += 1) {
    const fraction = index / (count + 1);
    waypoints.push({
      fraction,
      remaining: Math.round(targetRemainingPercent(fraction, exponent) * 10) / 10,
    });
  }
  return waypoints;
}

/** Update waypoint at `index`; when `autoAdjust` is true, keep remaining % non-increasing. */
export function updateBurndownWaypoint(
  waypoints: readonly BurndownWaypoint[],
  index: number,
  nextRemaining: number,
  autoAdjust = true,
): readonly BurndownWaypoint[] {
  const clamped = Math.max(0, Math.min(100, nextRemaining));
  return waypoints.map((wp, idx) => {
    if (idx === index) return { ...wp, remaining: clamped };
    if (!autoAdjust) return wp;
    if (idx > index && wp.remaining > clamped) return { ...wp, remaining: clamped };
    if (idx < index && wp.remaining < clamped) return { ...wp, remaining: clamped };
    return wp;
  });
}

export function targetRemainingPercent(fraction: number, exponent: number): number {
  const clamped = Math.max(0, Math.min(1, fraction));
  return Math.max(0, Math.min(100, 100 * (1 - clamped) ** exponent));
}

export function evaluateCurveTarget(fraction: number, curve: SeriesCurveConfig): number {
  const clamped = Math.max(0, Math.min(1, fraction));
  if (clamped <= 0) return 100;
  if (clamped >= 1) return 0;

  if (!curve.waypoints || curve.waypoints.length === 0) {
    return targetRemainingPercent(clamped, curve.exponent);
  }

  const controlPoints: readonly BurndownWaypoint[] = [
    { fraction: 0, remaining: 100 },
    ...curve.waypoints,
    { fraction: 1, remaining: 0 },
  ];

  for (let index = 0; index < controlPoints.length - 1; index += 1) {
    const left = controlPoints[index]!;
    const right = controlPoints[index + 1]!;
    if (clamped >= left.fraction && clamped <= right.fraction) {
      const span = right.fraction - left.fraction;
      if (span <= 0) return right.remaining;
      const t = (clamped - left.fraction) / span;
      return left.remaining + (right.remaining - left.remaining) * t;
    }
  }
  return 0;
}

function isOptionalSubLimitWindow(
  driver: DriverKind,
  windowId: string,
  windowLabel: string,
): boolean {
  const id = windowId.toLowerCase();
  const label = windowLabel.toLowerCase();
  if (
    driver === "claudeAgent" &&
    (id.includes("fable") ||
      label.includes("fable") ||
      label.includes("sonnet") ||
      label.includes("opus"))
  ) {
    return true;
  }
  if (
    driver === "antigravity" &&
    (id.startsWith("3p") || label.includes("claude") || label.includes("gpt"))
  ) {
    return true;
  }
  return false;
}

function isSubLimitOfParent(
  driver: DriverKind,
  windowId: string,
  windowLabel: string,
): boolean {
  const id = windowId.toLowerCase();
  const label = windowLabel.toLowerCase();
  return (
    driver === "claudeAgent" &&
    (id.includes("fable") ||
      label.includes("fable") ||
      label.includes("sonnet") ||
      label.includes("opus"))
  );
}

export interface CalendarBurndownPoint {
  /** Epoch milliseconds on the shared calendar timeline. */
  readonly timestamp: number;
  /** Remaining quota percentage in [0, 100]. */
  readonly remaining: number;
}

export interface SessionWindowSummary {
  readonly label: string;
  readonly remainingPercent: number;
  readonly resetsAt: number | null;
}

export interface BurndownSeries {
  readonly id: string;
  readonly driver: DriverKind;
  readonly usageProvider: UsageProviderKind | null;
  readonly label: string;
  readonly shortLabel: string;
  readonly windowLabel: string;
  readonly color: string;
  readonly curve: SeriesCurveConfig;
  readonly isOptional: boolean;
  readonly parentSeriesId: string | null;
  readonly visible: boolean;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly elapsedFraction: number;
  readonly windowDays: number;
  /** Epoch ms when this model's weekly cycle started. */
  readonly cycleStartAt: number;
  /** Epoch ms when this model's weekly cycle resets. */
  readonly cycleEndAt: number;
  /** Observed burn rate in percentage points per day (elapsed-cycle average). */
  readonly burnPerDay: number;
  /** Target remaining % right now under this series' custom curve. */
  readonly targetRemainingNow: number;
  /** remainingPercent - targetRemainingNow. Positive => surplus headroom vs target. */
  readonly biasDelta: number;
  /** Safe % to spend over the next 24h to land on tomorrow's curve target. */
  readonly safeTodayPercent: number;
  /** Predicted remaining % at reset if current weekly pace continues. */
  readonly projectedRemainingAtReset: number;
  /** Epoch ms when remaining hits 0%, or null if it stays > 0% until reset. */
  readonly projectedZeroAt: number | null;
  /** Days from now until 0% at current pace, or null if burnPerDay <= 0. */
  readonly daysUntilZero: number | null;
  /** Short-window (e.g. 5h session) status for this provider, if reported. */
  readonly sessionWindow: SessionWindowSummary | null;
  /** Solid observed burndown curve from cycleStartAt to now. */
  readonly actualPoints: readonly CalendarBurndownPoint[];
  /** Dashed predicted burndown curve from now to cycleEndAt. */
  readonly predictedPoints: readonly CalendarBurndownPoint[];
  /** Reference biased target curve from cycleStartAt to cycleEndAt. */
  readonly targetPoints: readonly CalendarBurndownPoint[];
}

export interface BurndownTimeline {
  /** Earliest cycleStartAt across all visible series. */
  readonly startAt: number;
  /** Latest cycleEndAt across all visible series. */
  readonly endAt: number;
  /** Current timestamp (shared "Today / Now" vertical line). */
  readonly now: number;
  /** All discovered weekly series (including hidden optional ones). */
  readonly allSeries: readonly BurndownSeries[];
  /** Currently visible series plotted on the chart & ranked. */
  readonly visibleSeries: readonly BurndownSeries[];
  /** Top-level series (non-nested), with nested sub-limits linked via parentSeriesId. */
  readonly subLimitsByParent: ReadonlyMap<string, readonly BurndownSeries[]>;
}

function usageProviderForDriver(driver: DriverKind): UsageProviderKind | null {
  return (
    PROVIDER_ORDER.find((provider) => PROVIDER_PRESENTATION[provider].driverKind === driver) ?? null
  );
}

function colorForSeries(
  pool: LimitPool,
  window: LimitPoolWindow,
  seriesIndexInPool: number,
): string {
  const customAccent = pool.accounts
    .map((account) => account.accentColor)
    .find((color): color is string => typeof color === "string" && color.length > 0);
  const usageProvider = usageProviderForDriver(pool.driver);
  const baseColor =
    customAccent ??
    (usageProvider ? PROVIDER_PRESENTATION[usageProvider].color : "var(--foreground)");

  const hint = `${window.id} ${window.label}`.toLowerCase();
  if (pool.driver === "claudeAgent" && (hint.includes("fable") || seriesIndexInPool > 0)) {
    return "#f0a388";
  }
  if (
    pool.driver === "antigravity" &&
    (hint.includes("3p") || hint.includes("claude") || hint.includes("gpt"))
  ) {
    return "#5ca7d6";
  }
  if (seriesIndexInPool > 0) {
    return `color-mix(in oklab, ${baseColor} 65%, var(--foreground))`;
  }
  return baseColor;
}

function cleanBurndownName(raw: string): string {
  return raw
    .replace(/\bClaude\s+Code\b/gi, "Claude")
    .replace(/\bGemini\s+Models\b/gi, "Gemini")
    .trim();
}

function labelsForSeries(
  pool: LimitPool,
  window: LimitPoolWindow,
  multiWeekly: boolean,
): { readonly label: string; readonly shortLabel: string } {
  const usageProvider = usageProviderForDriver(pool.driver);
  const rawBase = usageProvider ? PROVIDER_PRESENTATION[usageProvider].label : String(pool.driver);
  const base = cleanBurndownName(rawBase);
  if (!multiWeekly) return { label: base, shortLabel: base };

  const compactWindow = cleanBurndownName(
    window.label
      .replace(/\s*·\s*Weekly$/i, "")
      .replace(/^Weekly\s*·\s*/i, "")
      .trim(),
  );
  const label = compactWindow
    ? compactWindow.toLowerCase() === base.toLowerCase()
      ? base
      : `${base} · ${compactWindow}`
    : `${base} · ${cleanBurndownName(window.label)}`;
  const shortLabel =
    compactWindow && compactWindow.toLowerCase() !== "weekly" ? compactWindow : base;
  return { label, shortLabel };
}

function selectWeeklyWindows(pool: LimitPool): readonly LimitPoolWindow[] {
  const windows = displayLimitWindows(pool);
  const weekly = windows.filter((window) => window.kind === "weekly");
  if (weekly.length > 0) return weekly;
  const multiDay = windows.filter((window) =>
    window.members.some(
      (member) =>
        member.window.windowDurationMins !== undefined &&
        member.window.windowDurationMins >= MINUTES_PER_DAY,
    ),
  );
  return multiDay.slice(0, 1);
}

function findSessionWindow(pool: LimitPool): SessionWindowSummary | null {
  const windows = displayLimitWindows(pool);
  const session = windows.find((window) => window.kind === "session");
  if (!session) return null;
  return {
    label: session.label,
    remainingPercent: Math.max(0, Math.min(100, session.remainingPercent)),
    resetsAt: session.resets[0]?.at ?? null,
  };
}

function resolveCycleBounds(
  window: LimitPoolWindow,
  now: number,
): {
  readonly cycleStartAt: number;
  readonly cycleEndAt: number;
  readonly elapsedFraction: number;
  readonly windowDays: number;
} {
  const durations = window.members
    .map((member) => member.window.windowDurationMins)
    .filter((mins): mins is number => mins !== undefined && mins > 0);
  const durationMs = durations.length > 0 ? durations[0]! * 60 * 1000 : DAYS_PER_WEEK * DAY_MS;
  const windowDays = Math.max(1, Math.round((durationMs / DAY_MS) * 10) / 10);

  const shares = window.members
    .map((member) => elapsedShare(member.window, now))
    .filter((share): share is number => share !== null);

  let elapsedFraction: number;
  if (shares.length > 0) {
    elapsedFraction = shares.reduce((sum, value) => sum + value, 0) / shares.length;
  } else if (window.paceRemainingPercent !== null) {
    elapsedFraction = Math.max(0, Math.min(1, 1 - window.paceRemainingPercent / 100));
  } else {
    elapsedFraction = 0.5;
  }

  const nextResetAt = window.resets[0]?.at ?? null;
  const cycleEndAt =
    nextResetAt !== null && nextResetAt >= now
      ? nextResetAt
      : now + Math.max(0, 1 - elapsedFraction) * durationMs;
  const cycleStartAt = cycleEndAt - durationMs;

  return { cycleStartAt, cycleEndAt, elapsedFraction, windowDays };
}

function buildActualCalendarPoints(
  cycleStartAt: number,
  now: number,
  elapsedFraction: number,
  remainingPercent: number,
  daily: readonly DailyTotals[],
  usageProvider: UsageProviderKind | null,
): readonly CalendarBurndownPoint[] {
  if (now <= cycleStartAt + 60_000) {
    return [{ timestamp: now, remaining: remainingPercent }];
  }

  const usedTotal = Math.max(0, 100 - remainingPercent);
  const recentDaily = daily.slice(-DAYS_PER_WEEK);
  const providerDailyTokens =
    usageProvider === null
      ? []
      : recentDaily.map((entry) => entry.byProvider.get(usageProvider)?.totalTokens ?? 0);
  const totalObservedTokens = providerDailyTokens.reduce((sum, value) => sum + value, 0);

  if (totalObservedTokens > 0 && providerDailyTokens.length >= 2 && usedTotal > 0) {
    const stepCount = Math.max(
      2,
      Math.min(providerDailyTokens.length, Math.ceil(elapsedFraction * DAYS_PER_WEEK) + 1),
    );
    const slice = providerDailyTokens.slice(-stepCount);
    const sliceTotal = slice.reduce((sum, value) => sum + value, 0);
    if (sliceTotal > 0) {
      const points: CalendarBurndownPoint[] = [{ timestamp: cycleStartAt, remaining: 100 }];
      let cumulative = 0;
      const elapsedMs = now - cycleStartAt;
      for (let index = 0; index < slice.length; index += 1) {
        cumulative += slice[index] ?? 0;
        const ts = cycleStartAt + ((index + 1) / slice.length) * elapsedMs;
        const rem = Math.max(0, Math.min(100, 100 - (cumulative / sliceTotal) * usedTotal));
        points.push({ timestamp: ts, remaining: rem });
      }
      if (points.length > 0) {
        points[points.length - 1] = { timestamp: now, remaining: remainingPercent };
      }
      return points;
    }
  }

  return [
    { timestamp: cycleStartAt, remaining: 100 },
    { timestamp: now, remaining: remainingPercent },
  ];
}

function buildPredictedCalendarPoints(
  cycleStartAt: number,
  cycleEndAt: number,
  now: number,
  elapsedFraction: number,
  remainingPercent: number,
  usedPercent: number,
  windowDays: number,
): {
  readonly predictedPoints: readonly CalendarBurndownPoint[];
  readonly burnPerDay: number;
  readonly projectedRemainingAtReset: number;
  readonly projectedZeroAt: number | null;
  readonly daysUntilZero: number | null;
} {
  const effectiveElapsed = Math.max(elapsedFraction, 0.05);
  const burnPerWeek = usedPercent / effectiveElapsed;
  const burnPerDay = burnPerWeek / windowDays;

  if (now >= cycleEndAt) {
    return {
      predictedPoints: [{ timestamp: cycleEndAt, remaining: remainingPercent }],
      burnPerDay,
      projectedRemainingAtReset: remainingPercent,
      projectedZeroAt: remainingPercent <= 0 ? cycleEndAt : null,
      daysUntilZero: remainingPercent <= 0 ? 0 : null,
    };
  }

  const remainingCycle = Math.max(0, 1 - elapsedFraction);
  const projectedRemainingAtReset = Math.max(0, remainingPercent - burnPerWeek * remainingCycle);
  const daysUntilZero =
    remainingPercent <= 0 ? 0 : burnPerDay > 0.001 ? remainingPercent / burnPerDay : null;

  if (remainingPercent <= 0) {
    return {
      predictedPoints: [
        { timestamp: now, remaining: 0 },
        { timestamp: cycleEndAt, remaining: 0 },
      ],
      burnPerDay,
      projectedRemainingAtReset: 0,
      projectedZeroAt: now,
      daysUntilZero: 0,
    };
  }

  if (burnPerWeek > 0.001 && projectedRemainingAtReset <= 0) {
    const durationMs = Math.max(1, cycleEndAt - cycleStartAt);
    const zeroAt = Math.min(cycleEndAt, now + (remainingPercent / burnPerWeek) * durationMs);
    return {
      predictedPoints: [
        { timestamp: now, remaining: remainingPercent },
        { timestamp: zeroAt, remaining: 0 },
        ...(zeroAt < cycleEndAt ? [{ timestamp: cycleEndAt, remaining: 0 }] : []),
      ],
      burnPerDay,
      projectedRemainingAtReset: 0,
      projectedZeroAt: zeroAt,
      daysUntilZero,
    };
  }

  return {
    predictedPoints: [
      { timestamp: now, remaining: remainingPercent },
      { timestamp: cycleEndAt, remaining: projectedRemainingAtReset },
    ],
    burnPerDay,
    projectedRemainingAtReset,
    projectedZeroAt: null,
    daysUntilZero,
  };
}

function buildTargetCalendarPoints(
  cycleStartAt: number,
  cycleEndAt: number,
  curve: SeriesCurveConfig,
  steps = 28,
): readonly CalendarBurndownPoint[] {
  const durationMs = Math.max(1, cycleEndAt - cycleStartAt);
  const points: CalendarBurndownPoint[] = [];
  for (let index = 0; index <= steps; index += 1) {
    const fraction = index / steps;
    points.push({
      timestamp: cycleStartAt + fraction * durationMs,
      remaining: evaluateCurveTarget(fraction, curve),
    });
  }
  return points;
}

export function interpolateCalendarValue(
  points: readonly CalendarBurndownPoint[],
  timestamp: number,
): number | null {
  if (points.length === 0) return null;
  const first = points[0]!;
  const last = points[points.length - 1]!;
  if (timestamp < first.timestamp - 1000 || timestamp > last.timestamp + 1000) return null;
  if (timestamp <= first.timestamp) return first.remaining;
  if (timestamp >= last.timestamp) return last.remaining;

  for (let index = 0; index < points.length - 1; index += 1) {
    const left = points[index]!;
    const right = points[index + 1]!;
    if (timestamp >= left.timestamp && timestamp <= right.timestamp) {
      const span = right.timestamp - left.timestamp;
      if (span <= 0) return right.remaining;
      const t = (timestamp - left.timestamp) / span;
      return left.remaining + (right.remaining - left.remaining) * t;
    }
  }
  return last.remaining;
}

export function buildBurndownTimelineFromPools(
  pools: readonly LimitPool[],
  now: number,
  daily: readonly DailyTotals[],
  profile: BurndownProfile,
): BurndownTimeline {
  const allSeries: BurndownSeries[] = [];

  for (const pool of pools) {
    const weeklyWindows = selectWeeklyWindows(pool);
    const multiWeekly = weeklyWindows.length > 1;
    const usageProvider = usageProviderForDriver(pool.driver);
    const sessionWindow = findSessionWindow(pool);

    // Identify parent weekly window id for nested sub-limits (e.g. Claude Weekly -> Claude Fable).
    const primaryWindow = weeklyWindows.find(
      (window) => !isSubLimitOfParent(pool.driver, window.id, window.label),
    );
    const primarySeriesId = primaryWindow ? `${pool.driver}:${primaryWindow.id}` : null;

    for (let index = 0; index < weeklyWindows.length; index += 1) {
      const window = weeklyWindows[index]!;
      const id = `${pool.driver}:${window.id}`;
      const isOptional = isOptionalSubLimitWindow(pool.driver, window.id, window.label);
      const isSubLimit =
        primarySeriesId !== null &&
        primarySeriesId !== id &&
        isSubLimitOfParent(pool.driver, window.id, window.label);
      const visible = profile.visibility[id] ?? !isOptional;
      const curve =
        profile.curves[id] ?? defaultCurveForSeries(pool.driver, window.id, window.label);

      const { cycleStartAt, cycleEndAt, elapsedFraction, windowDays } = resolveCycleBounds(
        window,
        now,
      );
      const remaining = Math.max(0, Math.min(100, window.remainingPercent));
      const used = Math.max(0, Math.min(100, window.usedPercent));
      const targetRemainingNow = evaluateCurveTarget(elapsedFraction, curve);
      const biasDelta = remaining - targetRemainingNow;

      // Safe % to spend over the next 24h so we land right on tomorrow's curve target.
      const tomorrowFraction = Math.min(1, elapsedFraction + 1 / windowDays);
      const targetTomorrow = evaluateCurveTarget(tomorrowFraction, curve);
      const safeTodayPercent = Math.max(0, Math.min(remaining, remaining - targetTomorrow));

      const { label, shortLabel } = labelsForSeries(pool, window, multiWeekly);
      const actualPoints = buildActualCalendarPoints(
        cycleStartAt,
        now,
        elapsedFraction,
        remaining,
        daily,
        usageProvider,
      );
      const prediction = buildPredictedCalendarPoints(
        cycleStartAt,
        cycleEndAt,
        now,
        elapsedFraction,
        remaining,
        used,
        windowDays,
      );

      allSeries.push({
        id,
        driver: pool.driver,
        usageProvider,
        label,
        shortLabel,
        windowLabel: window.label,
        color: colorForSeries(pool, window, index),
        curve,
        isOptional,
        parentSeriesId: isSubLimit ? primarySeriesId : null,
        visible,
        remainingPercent: remaining,
        usedPercent: used,
        elapsedFraction,
        windowDays,
        cycleStartAt,
        cycleEndAt,
        burnPerDay: prediction.burnPerDay,
        targetRemainingNow,
        biasDelta,
        safeTodayPercent,
        projectedRemainingAtReset: prediction.projectedRemainingAtReset,
        projectedZeroAt: prediction.projectedZeroAt,
        daysUntilZero: prediction.daysUntilZero,
        sessionWindow: isSubLimit ? null : sessionWindow,
        actualPoints,
        predictedPoints: prediction.predictedPoints,
        targetPoints: buildTargetCalendarPoints(cycleStartAt, cycleEndAt, curve),
      });
    }
  }

  const visibleSeries = allSeries.filter((item) => item.visible);
  const subLimitsByParent = new Map<string, BurndownSeries[]>();
  for (const item of allSeries) {
    if (item.parentSeriesId) {
      const existing = subLimitsByParent.get(item.parentSeriesId) ?? [];
      existing.push(item);
      subLimitsByParent.set(item.parentSeriesId, existing);
    }
  }

  const boundsSource = visibleSeries.length > 0 ? visibleSeries : allSeries;
  const startAt =
    boundsSource.length > 0
      ? Math.min(...boundsSource.map((item) => item.cycleStartAt))
      : now - 3 * DAY_MS;
  const endAt =
    boundsSource.length > 0
      ? Math.max(...boundsSource.map((item) => item.cycleEndAt))
      : now + 4 * DAY_MS;

  return {
    startAt,
    endAt: Math.max(endAt, startAt + DAY_MS),
    now,
    allSeries,
    visibleSeries,
    subLimitsByParent,
  };
}

export function buildBurndownTimeline(
  pools: readonly LimitPool[],
  now: number,
  daily: readonly DailyTotals[],
  profile: BurndownProfile,
): BurndownTimeline {
  return buildBurndownTimelineFromPools(pools, now, daily, profile);
}

/** Rank visible models by surplus headroom above their target curve (exhausted sink last). */
export function rankSeriesForNextTask(
  series: readonly BurndownSeries[],
): readonly BurndownSeries[] {
  return series.toSorted((left, right) => {
    const leftExhausted = left.remainingPercent <= 0 ? 1 : 0;
    const rightExhausted = right.remainingPercent <= 0 ? 1 : 0;
    if (leftExhausted !== rightExhausted) return leftExhausted - rightExhausted;
    return right.biasDelta - left.biasDelta || right.remainingPercent - left.remainingPercent;
  });
}
