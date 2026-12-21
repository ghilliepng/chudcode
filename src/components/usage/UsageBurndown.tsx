import { T, useGT, useLocale, useMessages, Var } from "../roadmap/i18n";
import {
  ClockIcon,
  EyeIcon,
  EyeOffIcon,
  PlusIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { Fragment, useLayoutEffect, useRef, useState } from "react";

import {
  Button,
  cn,
  ProviderInstanceIcon,
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
  Toggle,
  ToggleGroup,
} from "../roadmap/ui";
import type { DailyTotals, LimitPool } from "./usageLimits";
import {
  BURNDOWN_BIAS_ORDER,
  BURNDOWN_BIAS_PRESETS,
  buildBurndownTimeline,
  evaluateCurveTarget,
  generateWaypointsFromExponent,
  interpolateCalendarValue,
  rankSeriesForNextTask,
  readBurndownProfilesState,
  saveBurndownProfilesState,
  updateBurndownWaypoint,
  type BurndownProfile,
  type BurndownProfilesState,
  type BurndownSeries,
  type BurndownTimeline,
  type BurndownWaypoint,
  type CalendarBurndownPoint,
  type SeriesCurveConfig,
  type WaypointDensity,
} from "./usageBurndown.logic";

/** Observe element size changes (local copy of the fork's observeResize). */
function observeResize(elements: readonly Element[], callback: () => void): () => void {
  const observer = new ResizeObserver(() => callback());
  for (const element of elements) observer.observe(element);
  return () => observer.disconnect();
}

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 260;
const PLOT_TOP = 16;
const Y_TICKS = [0, 25, 50, 75, 100] as const;
const EDITOR_WIDTH = 420;
const EDITOR_HEIGHT = 136;
const EDITOR_PAD_X = 20;
const EDITOR_PAD_Y = 14;

function timestampToX(timestamp: number, startAt: number, endAt: number): number {
  const span = Math.max(1, endAt - startAt);
  const ratio = Math.max(0, Math.min(1, (timestamp - startAt) / span));
  return ratio * VIEW_WIDTH;
}

function timestampToPercent(timestamp: number, startAt: number, endAt: number): number {
  const span = Math.max(1, endAt - startAt);
  return Math.max(0, Math.min(100, ((timestamp - startAt) / span) * 100));
}

function percentToY(percent: number): number {
  const clamped = Math.max(0, Math.min(100, percent));
  return VIEW_HEIGHT - (clamped / 100) * (VIEW_HEIGHT - PLOT_TOP);
}

function calendarPath(
  points: readonly CalendarBurndownPoint[],
  startAt: number,
  endAt: number,
  smooth = false,
): string {
  const first = points[0];
  if (first === undefined) return "";
  const coords = points.map((p) => ({
    x: timestampToX(p.timestamp, startAt, endAt),
    y: percentToY(p.remaining),
  }));
  if (!smooth || coords.length <= 2) {
    let path = `M${coords[0]!.x.toFixed(2)},${coords[0]!.y.toFixed(2)}`;
    for (let index = 1; index < coords.length; index += 1) {
      const pt = coords[index]!;
      path += ` L${pt.x.toFixed(2)},${pt.y.toFixed(2)}`;
    }
    return path;
  }

  // Fritsch-Carlson monotone cubic Hermite spline (damped to 0.72) so the curve passes through
  // every observed point, softens jagged elbows, and never overshoots 0..100% or reverses slope.
  const n = coords.length;
  const dx: number[] = [];
  const secant: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const stepX = coords[i + 1]!.x - coords[i]!.x;
    dx.push(stepX);
    secant.push(stepX > 1e-4 ? (coords[i + 1]!.y - coords[i]!.y) / stepX : 0);
  }
  const m: number[] = new Array(n).fill(0);
  m[0] = secant[0] ?? 0;
  m[n - 1] = secant[n - 2] ?? 0;
  for (let i = 1; i < n - 1; i += 1) {
    const prev = secant[i - 1]!;
    const next = secant[i]!;
    if (prev === 0 || next === 0 || Math.sign(prev) !== Math.sign(next)) {
      m[i] = 0;
    } else {
      m[i] = (prev + next) * 0.5;
    }
  }
  for (let i = 0; i < n - 1; i += 1) {
    const d = secant[i]!;
    if (d === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const alpha = m[i]! / d;
    const beta = m[i + 1]! / d;
    const sumSq = alpha * alpha + beta * beta;
    if (sumSq > 9) {
      const tau = 3 / Math.sqrt(sumSq);
      m[i] = tau * alpha * d;
      m[i + 1] = tau * beta * d;
    }
  }

  const tension = 0.72;
  let path = `M${coords[0]!.x.toFixed(2)},${coords[0]!.y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = coords[i]!;
    const p1 = coords[i + 1]!;
    const h = dx[i]!;
    if (h <= 1e-4) {
      path += ` L${p1.x.toFixed(2)},${p1.y.toFixed(2)}`;
      continue;
    }
    const s0 = m[i]! * tension + secant[i]! * (1 - tension);
    const s1 = m[i + 1]! * tension + secant[i]! * (1 - tension);
    const c1x = p0.x + h / 3;
    const c1y = Math.max(PLOT_TOP, Math.min(VIEW_HEIGHT, p0.y + (s0 * h) / 3));
    const c2x = p1.x - h / 3;
    const c2y = Math.max(PLOT_TOP, Math.min(VIEW_HEIGHT, p1.y - (s1 * h) / 3));
    path += ` C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${p1.x.toFixed(2)},${p1.y.toFixed(2)}`;
  }
  return path;
}

function formatResetCountdown(resetAt: number | null, now: number): string {
  if (resetAt === null) return "-";
  const diffMs = Math.max(0, resetAt - now);
  const totalMinutes = Math.round(diffMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.round(diffMs / (60 * 60 * 1000));
  if (totalHours < 24) return `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

function formatShortCalendarDate(timestamp: number, locale: string | undefined): string {
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(
    new Date(timestamp),
  );
}

function formatTooltipCalendarDate(timestamp: number, locale: string | undefined): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
  }).format(new Date(timestamp));
}

function buildCalendarAxisTicks(startAt: number, endAt: number): readonly number[] {
  const ticks: number[] = [];
  const cursor = new Date(startAt);
  cursor.setHours(0, 0, 0, 0);
  if (cursor.getTime() < startAt) {
    cursor.setDate(cursor.getDate() + 1);
  }
  while (cursor.getTime() <= endAt) {
    ticks.push(cursor.getTime());
    cursor.setDate(cursor.getDate() + 1);
  }
  return ticks;
}

function BurndownTooltip({
  tooltipRef,
  timestamp,
  timeline,
  series,
  locale,
}: {
  readonly tooltipRef: React.Ref<HTMLDivElement>;
  readonly timestamp: number;
  readonly timeline: BurndownTimeline;
  readonly series: readonly BurndownSeries[];
  readonly locale: string | undefined;
}) {
  const gt = useGT();
  const isFuture = timestamp > timeline.now + 60_000;
  return (
    <div
      ref={tooltipRef}
      className="surface-glass pointer-events-none absolute z-10 min-w-56 max-w-full rounded-xl border border-border/50 px-2.5 py-2 text-xs shadow-lg"
      style={{
        left: "var(--usage-tooltip-left, 0px)",
        top: "var(--usage-tooltip-top, 0px)",
      }}
    >
      <div className="mb-1.5 flex items-center justify-between gap-3 text-muted-foreground">
        <span>{formatTooltipCalendarDate(timestamp, locale)}</span>
        <span className="text-3xs uppercase">{isFuture ? gt`Forecast` : gt`Observed`}</span>
      </div>
      <div className="space-y-1">
        {series.map((item) => {
          const isPredicted = timestamp > timeline.now + 60_000;
          const remaining = isPredicted
            ? interpolateCalendarValue(item.predictedPoints, timestamp)
            : interpolateCalendarValue(item.actualPoints, timestamp);
          const target = interpolateCalendarValue(item.targetPoints, timestamp);
          if (remaining === null && target === null) return null;
          const delta =
            remaining !== null && target !== null ? Math.round(remaining - target) : null;
          const deltaSigned = delta === null ? null : delta >= 0 ? `+${delta}` : `${delta}`;
          return (
            <div key={item.id} className="flex items-center justify-between gap-3">
              <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: item.color }}
                />
                <span className="truncate text-foreground">{item.shortLabel}</span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
                <span className="text-foreground">
                  {remaining === null ? "-" : `${Math.round(remaining)}%`}
                </span>
                {deltaSigned !== null ? (
                  <span className="text-3xs text-muted-foreground">({deltaSigned}%)</span>
                ) : null}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function BurndownCalendarChart({
  timeline,
  highlightedId,
  showTargets,
}: {
  readonly timeline: BurndownTimeline;
  readonly highlightedId: string | null;
  readonly showTargets: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [hoverFraction, setHoverFraction] = useState<number | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const hoverPositionRef = useRef<{ x: number; y: number } | null>(null);

  const series = timeline.visibleSeries;
  const { startAt, endAt, now } = timeline;
  const nowPercent = timestampToPercent(now, startAt, endAt);
  const nowX = timestampToX(now, startAt, endAt);
  const axisTicks = buildCalendarAxisTicks(startAt, endAt);
  const resetBadges = series
    .map((item) => ({
      item,
      resetPercent: timestampToPercent(item.cycleEndAt, startAt, endAt),
    }))
    .toSorted((a, b) => a.resetPercent - b.resetPercent);

  const positionTooltip = () => {
    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    const hoverPosition = hoverPositionRef.current;
    if (plot === null || tooltip === null || hoverPosition === null) return;

    const gap = 12;
    const tooltipWidth = tooltip.offsetWidth;
    const tooltipHeight = tooltip.offsetHeight;
    const plotWidth = plot.clientWidth;
    const plotHeight = plot.clientHeight;
    const preferredLeft =
      hoverPosition.x + gap + tooltipWidth <= plotWidth
        ? hoverPosition.x + gap
        : hoverPosition.x - gap - tooltipWidth;
    const preferredTop =
      hoverPosition.y + gap + tooltipHeight <= plotHeight
        ? hoverPosition.y + gap
        : hoverPosition.y - gap - tooltipHeight;
    const left = Math.min(Math.max(0, preferredLeft), Math.max(0, plotWidth - tooltipWidth));
    const top = Math.min(Math.max(0, preferredTop), Math.max(0, plotHeight - tooltipHeight));
    plot.style.setProperty("--usage-tooltip-left", `${left}px`);
    plot.style.setProperty("--usage-tooltip-top", `${top}px`);
  };

  // positions hover tooltip via plot CSS variables before paint and on ResizeObserver
  useLayoutEffect(() => {
    if (hoverFraction === null) return;
    positionTooltip();

    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    if (plot === null || tooltip === null) return;

    return observeResize([plot, tooltip], positionTooltip);
  }, [hoverFraction, positionTooltip]);

  const handleMove = (event: React.MouseEvent<HTMLDivElement>) => {
    const plot = plotRef.current;
    if (plot === null || series.length === 0) return;
    const bounds = plot.getBoundingClientRect();
    if (bounds.width === 0) return;
    const localX = Math.min(bounds.width, Math.max(0, event.clientX - bounds.left));
    const localY = Math.min(bounds.height, Math.max(0, event.clientY - bounds.top));
    hoverPositionRef.current = { x: localX, y: localY };
    positionTooltip();
    setHoverFraction(localX / bounds.width);
  };

  const hoverTimestamp =
    hoverFraction === null ? null : startAt + hoverFraction * Math.max(1, endAt - startAt);

  const isDimmed = (id: string) => highlightedId !== null && highlightedId !== id;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex gap-2">
        <div aria-hidden className="relative h-72 w-10 shrink-0 sm:h-80">
          {Y_TICKS.map((tick) => (
            <span
              key={tick}
              className="absolute right-0 -translate-y-1/2 text-3xs text-muted-foreground tabular-nums"
              style={{ top: `${(percentToY(tick) / VIEW_HEIGHT) * 100}%` }}
            >
              {tick}%
            </span>
          ))}
        </div>

        <div
          ref={plotRef}
          className="relative h-72 flex-1 sm:h-80"
          onMouseMove={handleMove}
          onMouseLeave={() => {
            hoverPositionRef.current = null;
            setHoverFraction(null);
          }}
        >
          <svg
            className="h-full w-full"
            viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
            preserveAspectRatio="none"
            aria-hidden
          >
            {Y_TICKS.map((tick) => {
              const y = percentToY(tick);
              return (
                <line
                  key={tick}
                  x1={0}
                  x2={VIEW_WIDTH}
                  y1={y}
                  y2={y}
                  stroke="currentColor"
                  strokeWidth={1}
                  className="text-border"
                  vectorEffect="non-scaling-stroke"
                />
              );
            })}

            {/* Per-model reset date vertical markers */}
            {series.map((item) => {
              const resetX = timestampToX(item.cycleEndAt, startAt, endAt);
              return (
                <line
                  key={`${item.id}:reset-line`}
                  x1={resetX}
                  x2={resetX}
                  y1={PLOT_TOP}
                  y2={VIEW_HEIGHT}
                  stroke={item.color}
                  strokeOpacity={isDimmed(item.id) ? 0.12 : 0.32}
                  strokeWidth={1}
                  strokeDasharray="3 3"
                  vectorEffect="non-scaling-stroke"
                />
              );
            })}

            {/* Shared Today / Now vertical divider */}
            <line
              x1={nowX}
              x2={nowX}
              y1={PLOT_TOP}
              y2={VIEW_HEIGHT}
              stroke="currentColor"
              strokeWidth={1.25}
              className="text-foreground/50"
              vectorEffect="non-scaling-stroke"
            />

            {/* Biased target reference curves (dotted) */}
            {showTargets
              ? series.map((item) => (
                  <path
                    key={`${item.id}:target`}
                    d={calendarPath(item.targetPoints, startAt, endAt, true)}
                    fill="none"
                    stroke={item.color}
                    strokeOpacity={isDimmed(item.id) ? 0.08 : 0.36}
                    strokeWidth={1.5}
                    strokeDasharray="2 5"
                    vectorEffect="non-scaling-stroke"
                  />
                ))
              : null}

            {/* Predicted burndown curves (dashed) */}
            {series.map((item) => (
              <path
                key={`${item.id}:predicted`}
                d={calendarPath(item.predictedPoints, startAt, endAt, false)}
                fill="none"
                stroke={item.color}
                strokeOpacity={isDimmed(item.id) ? 0.15 : 0.78}
                strokeWidth={highlightedId === item.id ? 2.5 : 2}
                strokeDasharray="6 4"
                vectorEffect="non-scaling-stroke"
              />
            ))}

            {/* Observed weekly burndown curves (solid, gently monotone-smoothed) */}
            {series.map((item) => (
              <path
                key={`${item.id}:actual`}
                d={calendarPath(item.actualPoints, startAt, endAt, true)}
                fill="none"
                stroke={item.color}
                strokeOpacity={isDimmed(item.id) ? 0.18 : 1}
                strokeWidth={highlightedId === item.id ? 2.75 : 2.25}
                vectorEffect="non-scaling-stroke"
              />
            ))}

            {hoverFraction === null ? null : (
              <line
                x1={hoverFraction * VIEW_WIDTH}
                x2={hoverFraction * VIEW_WIDTH}
                y1={PLOT_TOP}
                y2={VIEW_HEIGHT}
                stroke="currentColor"
                strokeWidth={1}
                className="text-muted-foreground"
                vectorEffect="non-scaling-stroke"
              />
            )}
          </svg>

          {/* Shared "Today" pill on top of the Now line */}
          <span
            aria-hidden
            className="pointer-events-none absolute top-0 -translate-x-1/2 rounded bg-foreground/10 px-1.5 py-0.5 text-3xs font-medium text-foreground"
            style={{ left: `${nowPercent}%` }}
          >
            <T>Today</T>
          </span>

          {/* Crisp non-distorted "Now" dots aligned on the shared Today line */}
          {series.map((item) => (
            <span
              key={`${item.id}:now-dot`}
              aria-hidden
              className={cn(
                "pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-background transition-opacity",
                isDimmed(item.id) && "opacity-20",
              )}
              style={{
                left: `${nowPercent}%`,
                top: `${(percentToY(item.remainingPercent) / VIEW_HEIGHT) * 100}%`,
                backgroundColor: item.color,
              }}
            />
          ))}

          {/* Per-model reset provider markers along bottom edge (staggered if close) */}
          {resetBadges.map(({ item, resetPercent }, index) => {
            const prev = index > 0 ? resetBadges[index - 1] : undefined;
            const stagger = prev !== undefined && Math.abs(resetPercent - prev.resetPercent) < 9;
            return (
              <span
                key={`${item.id}:reset-badge`}
                aria-hidden
                className={cn(
                  "pointer-events-none absolute -translate-x-1/2 whitespace-nowrap rounded border border-border/60 bg-background/90 px-1.5 py-0.5 text-3xs leading-none transition-opacity",
                  stagger ? "bottom-6" : "bottom-1",
                  isDimmed(item.id) && "opacity-20",
                )}
                style={{
                  left: `clamp(32px, ${resetPercent}%, calc(100% - 32px))`,
                  color: item.color,
                }}
              >
                {item.shortLabel}
              </span>
            );
          })}

          {hoverTimestamp === null ? null : (
            <BurndownTooltip
              tooltipRef={tooltipRef}
              timestamp={hoverTimestamp}
              timeline={timeline}
              series={series}
              locale={locale}
            />
          )}
        </div>
      </div>

      {/* Every calendar day on the X-axis, positioned proportionally */}
      <div
        aria-hidden
        className="relative ml-12 h-4 text-3xs text-muted-foreground uppercase tabular-nums"
      >
        {axisTicks.map((ts) => {
          const leftPercent = timestampToPercent(ts, startAt, endAt);
          return (
            <span
              key={ts}
              className="absolute top-0 -translate-x-1/2 whitespace-nowrap"
              style={{ left: `clamp(18px, ${leftPercent}%, calc(100% - 18px))` }}
            >
              {formatShortCalendarDate(ts, locale)}
            </span>
          );
        })}
      </div>

      <div className="sr-only">
        <table>
          <caption>{gt`Weekly usage burndown and predicted pace by provider`}</caption>
          <thead>
            <tr>
              <th scope="col">{gt`Provider`}</th>
              <th scope="col">{gt`Remaining`}</th>
              <th scope="col">{gt`Target now`}</th>
              <th scope="col">{gt`Safe today`}</th>
              <th scope="col">{gt`Reset date`}</th>
            </tr>
          </thead>
          <tbody>
            {series.map((item) => (
              <tr key={item.id}>
                <th scope="row">{item.label}</th>
                <td>{Math.round(item.remainingPercent)}%</td>
                <td>{Math.round(item.targetRemainingNow)}%</td>
                <td>{Math.round(item.safeTodayPercent)}%</td>
                <td>{formatShortCalendarDate(item.cycleEndAt, locale)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function InteractiveCurveEditor({
  series,
  onChange,
  onReset,
}: {
  readonly series: BurndownSeries;
  readonly onChange: (next: SeriesCurveConfig) => void;
  readonly onReset: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null);
  const [autoAdjust, setAutoAdjust] = useState(true);

  const waypoints: readonly BurndownWaypoint[] =
    series.curve.waypoints ??
    generateWaypointsFromExponent(series.curve.exponent, series.curve.density);

  const plotW = EDITOR_WIDTH - EDITOR_PAD_X * 2;
  const plotH = EDITOR_HEIGHT - EDITOR_PAD_Y * 2;
  const toX = (fraction: number) => EDITOR_PAD_X + fraction * plotW;
  const toY = (remaining: number) => EDITOR_PAD_Y + ((100 - remaining) / 100) * plotH;

  const curvePts: readonly { readonly x: number; readonly y: number }[] = Array.from(
    { length: 29 },
    (_, index) => {
      const f = index / 28;
      return { x: toX(f), y: toY(evaluateCurveTarget(f, series.curve)) };
    },
  );
  const pathD = curvePts
    .map((pt, idx) => `${idx === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
    .join(" ");

  const updateWaypointFromPointer = (clientY: number, index: number) => {
    const svg = svgRef.current;
    if (svg === null) return;
    const rect = svg.getBoundingClientRect();
    if (rect.height === 0) return;
    const svgY = ((clientY - rect.top) / rect.height) * EDITOR_HEIGHT;
    const pct = Math.max(0, Math.min(100, Math.round((1 - (svgY - EDITOR_PAD_Y) / plotH) * 100)));
    const nextWaypoints = updateBurndownWaypoint(waypoints, index, pct, autoAdjust);
    onChange({
      ...series.curve,
      waypoints: nextWaypoints,
    });
  };

  const setExponent = (exponent: number) => {
    const clamped = Math.max(0.5, Math.min(3.0, Math.round(exponent * 20) / 20));
    onChange({
      exponent: clamped,
      density: series.curve.density,
    });
  };

  const setDensity = (density: WaypointDensity) => {
    const nextWaypoints =
      series.curve.waypoints !== undefined
        ? Array.from({ length: density }, (_, idx) => {
            const fraction = (idx + 1) / (density + 1);
            return {
              fraction,
              remaining: Math.round(evaluateCurveTarget(fraction, series.curve)),
            };
          })
        : undefined;
    onChange(
      nextWaypoints
        ? { ...series.curve, density, waypoints: nextWaypoints }
        : { ...series.curve, density },
    );
  };

  return (
    <div className="flex flex-col gap-3 bg-muted/20 p-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="space-y-2.5 sm:max-w-72">
        <div className="flex flex-wrap items-center gap-1.5">
          {BURNDOWN_BIAS_ORDER.map((preset) => {
            const meta = BURNDOWN_BIAS_PRESETS[preset];
            const isSelected =
              series.curve.waypoints === undefined &&
              Math.abs(series.curve.exponent - meta.exponent) < 0.05;
            return (
              <Button
                key={preset}
                size="xs"
                variant={isSelected ? "secondary" : "ghost"}
                onClick={() => setExponent(meta.exponent)}
                title={m(meta.description)}
              >
                {m(meta.shortLabel)}
              </Button>
            );
          })}
          <Button size="xs" variant="ghost" onClick={onReset} title={gt`Reset curve to default`}>
            <RotateCcwIcon className="size-3" />
          </Button>
        </div>

        <label className="flex items-center gap-2 text-3xs text-muted-foreground">
          <span className="shrink-0">
            <T>Front-load</T>
          </span>
          <input
            type="range"
            min={0.5}
            max={3.0}
            step={0.05}
            value={series.curve.exponent}
            onChange={(event) => setExponent(Number(event.target.value))}
            className="h-1.5 w-32 accent-foreground"
          />
          <span className="w-8 text-right font-medium text-foreground tabular-nums">
            {series.curve.exponent.toFixed(2)}x
          </span>
        </label>

        <div className="flex items-center gap-2 text-3xs text-muted-foreground">
          <span>
            <T>Waypoints</T>
          </span>
          <ToggleGroup
            aria-label={gt`Waypoint count`}
            variant="segmented"
            value={[String(series.curve.density)]}
            onValueChange={(next) => {
              const value = Number(next[0]);
              if (value === 3 || value === 6) setDensity(value);
            }}
          >
            <Toggle value="3">
              <T>3 pts</T>
            </Toggle>
            <Toggle value="6">
              <T>Daily (6)</T>
            </Toggle>
          </ToggleGroup>
          <Button
            size="xs"
            variant={autoAdjust ? "secondary" : "ghost"}
            onClick={() => setAutoAdjust((prev) => !prev)}
            title={gt`Automatically pull down later points or push up earlier points so the burndown curve never rises`}
          >
            {autoAdjust ? <T>Auto-adjust: On</T> : <T>Auto-adjust: Off</T>}
          </Button>
        </div>
        <p className="text-3xs text-muted-foreground">
          <T>Drag any dot vertically to customize your target curve.</T>
        </p>
      </div>

      <div className="w-full max-w-md">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${EDITOR_WIDTH} ${EDITOR_HEIGHT}`}
          className="h-36 w-full select-none rounded-lg border border-border bg-background/85"
          onPointerMove={(event) => {
            if (draggingIndex !== null) {
              updateWaypointFromPointer(event.clientY, draggingIndex);
            }
          }}
          onPointerUp={() => setDraggingIndex(null)}
          onPointerCancel={() => setDraggingIndex(null)}
        >
          {[0, 50, 100].map((v) => (
            <line
              key={v}
              x1={EDITOR_PAD_X}
              x2={EDITOR_WIDTH - EDITOR_PAD_X}
              y1={toY(v)}
              y2={toY(v)}
              stroke="currentColor"
              strokeWidth={1}
              className="text-border"
            />
          ))}
          <line
            x1={toX(0)}
            y1={toY(100)}
            x2={toX(1)}
            y2={toY(0)}
            stroke="currentColor"
            strokeWidth={1}
            strokeDasharray="3 3"
            className="text-muted-foreground/30"
          />
          <path d={pathD} fill="none" stroke={series.color} strokeWidth={2.25} />
          <circle cx={toX(0)} cy={toY(100)} r={3.5} fill={series.color} opacity={0.5} />
          <circle cx={toX(1)} cy={toY(0)} r={3.5} fill={series.color} opacity={0.5} />
          {waypoints.map((wp, index) => {
            const cx = toX(wp.fraction);
            const cy = toY(wp.remaining);
            const dayNum = Math.round(wp.fraction * 7 * 10) / 10;
            return (
              <g key={wp.fraction}>
                <circle
                  cx={cx}
                  cy={cy}
                  r={draggingIndex === index ? 7 : 5.5}
                  fill={series.color}
                  stroke="var(--background)"
                  strokeWidth={2}
                  className="cursor-ns-resize"
                  onPointerDown={(event) => {
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setDraggingIndex(index);
                  }}
                />
                <text
                  x={cx}
                  y={Math.max(11, cy - 9)}
                  textAnchor="middle"
                  className="fill-muted-foreground text-3xs tabular-nums"
                >
                  {Math.round(wp.remaining)}%
                </text>
                <text
                  x={cx}
                  y={EDITOR_HEIGHT - 2}
                  textAnchor="middle"
                  className="fill-muted-foreground/70 text-4xs tabular-nums"
                >
                  D{dayNum}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

export function UsageBurndownSection({
  now,
  daily,
  pools,
}: {
  readonly now: number;
  readonly daily: readonly DailyTotals[];
  readonly pools: readonly LimitPool[];
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();

  const [profilesState, setProfilesState] =
    useState<BurndownProfilesState>(readBurndownProfilesState);
  const [creatingProfile, setCreatingProfile] = useState(false);
  const [newProfileName, setNewProfileName] = useState("");
  const [showTargets, setShowTargets] = useState(true);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [editingSeriesId, setEditingSeriesId] = useState<string | null>(null);

  const activeProfile: BurndownProfile =
    profilesState.profiles.find((p) => p.id === profilesState.activeProfileId) ??
    profilesState.profiles[0]!;

  const commitProfilesState = (next: BurndownProfilesState) => {
    setProfilesState(next);
    saveBurndownProfilesState(next);
  };

  const updateActiveProfile = (updater: (profile: BurndownProfile) => BurndownProfile) => {
    commitProfilesState({
      ...profilesState,
      profiles: profilesState.profiles.map((p) => (p.id === activeProfile.id ? updater(p) : p)),
    });
  };

  const createProfile = () => {
    const trimmed = newProfileName.trim();
    if (!trimmed) return;
    const id = `profile-${Date.now()}`;
    const created: BurndownProfile = {
      id,
      name: trimmed,
      curves: { ...activeProfile.curves },
      visibility: { ...activeProfile.visibility },
    };
    commitProfilesState({
      activeProfileId: id,
      profiles: [...profilesState.profiles, created],
    });
    setNewProfileName("");
    setCreatingProfile(false);
  };

  const deleteActiveProfile = () => {
    if (activeProfile.builtIn) return;
    const remaining = profilesState.profiles.filter((p) => p.id !== activeProfile.id);
    commitProfilesState({
      activeProfileId: remaining[0]?.id ?? "default",
      profiles: remaining,
    });
  };

  const resetActiveProfile = () => {
    updateActiveProfile((profile) => ({
      ...profile,
      curves: {},
      visibility: {},
    }));
  };

  const setSeriesCurve = (seriesId: string, curve: SeriesCurveConfig) => {
    updateActiveProfile((profile) => ({
      ...profile,
      curves: { ...profile.curves, [seriesId]: curve },
    }));
  };

  const resetSeriesCurve = (series: BurndownSeries) => {
    const nextCurves = { ...activeProfile.curves };
    delete nextCurves[series.id];
    updateActiveProfile((profile) => ({
      ...profile,
      curves: nextCurves,
    }));
  };

  const toggleSeriesVisibility = (series: BurndownSeries) => {
    updateActiveProfile((profile) => ({
      ...profile,
      visibility: { ...profile.visibility, [series.id]: !series.visible },
    }));
    if (highlightedId === series.id && series.visible) {
      setHighlightedId(null);
    }
  };

  const timeline = buildBurndownTimeline(pools, now, daily, activeProfile);
  const ranked = rankSeriesForNextTask(timeline.visibleSeries);
  const topLevelRows = timeline.allSeries.filter((item) => item.parentSeriesId === null);
  const hasProfileEdits =
    Object.keys(activeProfile.curves).length > 0 ||
    Object.keys(activeProfile.visibility).length > 0;

  if (timeline.allSeries.length === 0) {
    return (
      <div className="space-y-2 py-12 text-center text-sm text-muted-foreground">
        <p>
          <T>No weekly usage limit windows are available for the selected providers.</T>
        </p>
        <p className="text-xs">
          <T>
            Connect Codex, Claude, or Antigravity with weekly limits enabled to view predicted
            burndown and pacing bias.
          </T>
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Compact Profiles bar + Recommended order strip */}
      <section className="space-y-2.5 rm-glass rounded-xl border border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-medium text-foreground">
              <T>Recommended Order</T>
            </h2>
            <span className="text-xs text-muted-foreground">
              <T>Pace delta vs custom target</T>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Select
              value={activeProfile.id}
              onValueChange={(value) => {
                if (value) {
                  commitProfilesState({ ...profilesState, activeProfileId: value });
                }
              }}
            >
              <SelectTrigger
                aria-label={gt`Pacing profile`}
                size="compact"
                variant="default"
                className="w-auto min-w-36"
              >
                <SelectValue>{activeProfile.name}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {profilesState.profiles.map((profile) => (
                  <SelectItem key={profile.id} value={profile.id}>
                    {profile.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>

            {creatingProfile ? (
              <form
                className="flex items-center gap-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  createProfile();
                }}
              >
                <input
                  type="text"
                  value={newProfileName}
                  onChange={(event) => setNewProfileName(event.target.value)}
                  placeholder={gt`Profile name`}
                  className="h-7 w-32 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                  autoFocus
                />
                <Button type="submit" size="xs" variant="secondary">
                  <T>Save</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setCreatingProfile(false);
                    setNewProfileName("");
                  }}
                >
                  <T>Cancel</T>
                </Button>
              </form>
            ) : (
              <Button size="xs" variant="outline" onClick={() => setCreatingProfile(true)}>
                <PlusIcon className="size-3" />
                <T>New profile</T>
              </Button>
            )}

            {hasProfileEdits ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={resetActiveProfile}
                title={gt`Reset profile curves and visibility`}
              >
                <RotateCcwIcon className="size-3" />
              </Button>
            ) : null}

            {!activeProfile.builtIn ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={deleteActiveProfile}
                title={gt`Delete profile`}
              >
                <Trash2Icon className="size-3" />
              </Button>
            ) : null}
          </div>
        </div>

        {/* Compact ranked strip: only #1 gets "Top pick", others show pace delta % + safe today % */}
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {ranked.map((item, rankIndex) => {
            const deltaRounded = Math.round(item.biasDelta);
            const deltaText = deltaRounded >= 0 ? `+${deltaRounded}%` : `${deltaRounded}%`;
            const isTopPick = rankIndex === 0 && item.remainingPercent > 0;
            const isSelected = highlightedId === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setHighlightedId((prev) => (prev === item.id ? null : item.id))}
                className={cn(
                  "flex flex-col gap-1.5 rounded-lg border border-border rm-glass px-3 py-2 text-left transition-colors hover:bg-card/70",
                  isTopPick && "border-foreground/25",
                  isSelected && "ring-1 ring-foreground/40",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="text-3xs font-medium text-muted-foreground tabular-nums">
                      #{rankIndex + 1}
                    </span>
                    <ProviderInstanceIcon
                      driverKind={item.driver}
                      displayName={item.shortLabel}
                      iconClassName="size-3.5"
                    />
                    <span className="truncate text-xs font-medium text-foreground">
                      {item.shortLabel}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 tabular-nums">
                    {isTopPick ? (
                      <span className="rounded bg-foreground/10 px-1.5 py-0.5 text-3xs font-medium text-foreground">
                        <T>Top pick</T>
                      </span>
                    ) : null}
                    <span
                      className={cn(
                        "text-xs font-medium",
                        deltaRounded >= 0 ? "text-foreground" : "text-muted-foreground",
                      )}
                    >
                      {deltaText}
                    </span>
                  </div>
                </div>

                <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${Math.max(0, Math.min(100, item.remainingPercent))}%`,
                      backgroundColor: item.color,
                    }}
                  />
                </div>

                <div className="flex items-center justify-between gap-2 text-3xs text-muted-foreground tabular-nums">
                  <span>
                    <T>
                      Safe today: <Var>{Math.round(item.safeTodayPercent)}</Var>%
                    </T>
                  </span>
                  <span>
                    <T>
                      Resets <Var>{formatShortCalendarDate(item.cycleEndAt, locale)}</Var>
                    </T>
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Shared Calendar Timeline Chart */}
      <section className="space-y-3 rounded-xl border border-border rm-glass p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <h2 className="text-sm font-medium text-foreground">
              <T>Weekly Burndown &amp; Predicted Pace</T>
            </h2>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-3xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block h-0.5 w-3.5 bg-foreground" />
                <T>Actual</T>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block h-0 w-3.5 border-t-2 border-dashed border-foreground/75" />
                <T>Predicted pace</T>
              </span>
              {showTargets ? (
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-0 w-3.5 border-t-2 border-dotted border-foreground/50" />
                  <T>Target curve</T>
                </span>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap items-center gap-2.5 text-xs">
              {timeline.visibleSeries.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setHighlightedId((prev) => (prev === item.id ? null : item.id))}
                  className={cn(
                    "inline-flex items-center gap-1.5 text-muted-foreground transition-opacity hover:text-foreground",
                    highlightedId !== null && highlightedId !== item.id && "opacity-35",
                  )}
                >
                  <span
                    aria-hidden
                    className="size-2 rounded-full"
                    style={{ backgroundColor: item.color }}
                  />
                  <span>{item.shortLabel}</span>
                </button>
              ))}
            </div>
            <Button
              size="xs"
              variant={showTargets ? "secondary" : "ghost"}
              onClick={() => setShowTargets((prev) => !prev)}
            >
              {showTargets ? gt`Hide targets` : gt`Show targets`}
            </Button>
          </div>
        </div>

        <BurndownCalendarChart
          timeline={timeline}
          highlightedId={highlightedId}
          showTargets={showTargets}
        />
      </section>

      {/* Weekly Pace, 5h Session Pill, Nested Sub-limits & Custom Curve Editor */}
      <section className="space-y-2.5 rm-glass rounded-xl border border-border p-4">
        <h2 className="text-sm font-medium text-foreground">
          <T>Weekly Pace, 5h Limits &amp; Custom Curves</T>
        </h2>
        <div className="overflow-x-auto rounded-xl border border-border bg-background/40">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-border text-left text-3xs text-muted-foreground uppercase">
                <th className="px-3 py-2 font-medium">
                  <T>Model / Pool</T>
                </th>
                <th className="px-3 py-2 font-medium">
                  <T>Remaining</T>
                </th>
                <th className="px-3 py-2 font-medium">
                  <T>5h Window</T>
                </th>
                <th className="px-3 py-2 font-medium">
                  <T>Pace / Reset</T>
                </th>
                <th className="px-3 py-2 text-right font-medium">
                  <T>Curve &amp; Chart</T>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {topLevelRows.map((item) => {
                const subLimits = timeline.subLimitsByParent.get(item.id) ?? [];
                const rowsToRender = [item, ...subLimits];
                return rowsToRender.map((row) => {
                  const isNested = row.parentSeriesId !== null;
                  const isEditing = editingSeriesId === row.id;
                  const deltaRounded = Math.round(row.biasDelta);
                  const deltaSigned = deltaRounded >= 0 ? `+${deltaRounded}%` : `${deltaRounded}%`;
                  const projectionLabel =
                    row.projectedZeroAt !== null && row.daysUntilZero !== null
                      ? row.daysUntilZero <= 0
                        ? gt`Exhausted`
                        : gt`0% in ${{ days: row.daysUntilZero.toFixed(1) }}d`
                      : gt`${{ remaining: Math.round(row.projectedRemainingAtReset) }}% at reset`;
                  const matchedPreset =
                    row.curve.waypoints === undefined
                      ? BURNDOWN_BIAS_ORDER.find(
                          (preset) =>
                            Math.abs(row.curve.exponent - BURNDOWN_BIAS_PRESETS[preset].exponent) <
                            0.05,
                        )
                      : undefined;
                  return (
                    <Fragment key={row.id}>
                      <tr className={cn("hover:bg-muted/30", !row.visible && "opacity-60")}>
                        <td className={cn("px-3 py-2.5", isNested && "pl-8")}>
                          <div className="flex items-center gap-2">
                            <span
                              aria-hidden
                              className="size-2 shrink-0 rounded-full"
                              style={{ backgroundColor: row.color }}
                            />
                            <ProviderInstanceIcon
                              driverKind={row.driver}
                              displayName={row.label}
                              iconClassName="size-3.5"
                            />
                            <span className="font-medium text-foreground">{row.label}</span>
                            {isNested ? (
                              <span className="rounded border border-border px-1 py-0.5 text-3xs text-muted-foreground">
                                <T>sub-limit</T>
                              </span>
                            ) : row.isOptional ? (
                              <span className="rounded border border-border px-1 py-0.5 text-3xs text-muted-foreground">
                                <T>optional</T>
                              </span>
                            ) : null}
                          </div>
                        </td>

                        <td className="px-3 py-2.5 tabular-nums text-foreground">
                          {Math.round(row.remainingPercent)}%
                          <span className="ms-1.5 text-3xs text-muted-foreground">
                            ({deltaSigned})
                          </span>
                        </td>

                        <td className="px-3 py-2.5 tabular-nums">
                          {row.sessionWindow ? (
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-3xs",
                                row.sessionWindow.remainingPercent < 30
                                  ? "border-destructive/50 bg-destructive/10 text-destructive"
                                  : "border-border bg-muted/40 text-muted-foreground",
                              )}
                            >
                              <ClockIcon className="size-2.5" />
                              <T>
                                5h: <Var>{Math.round(row.sessionWindow.remainingPercent)}</Var>% ·{" "}
                                <Var>{formatResetCountdown(row.sessionWindow.resetsAt, now)}</Var>
                              </T>
                            </span>
                          ) : (
                            <span className="text-3xs text-muted-foreground">-</span>
                          )}
                        </td>

                        <td className="px-3 py-2.5 tabular-nums text-muted-foreground">
                          <div className="text-foreground">
                            {formatShortCalendarDate(row.cycleEndAt, locale)}{" "}
                            <span className="text-3xs text-muted-foreground">
                              ({formatResetCountdown(row.cycleEndAt, now)})
                            </span>
                          </div>
                          <div className="text-3xs text-muted-foreground">
                            <T>
                              <Var>{row.burnPerDay.toFixed(1)}</Var>%/d ·{" "}
                              <Var>{projectionLabel}</Var>
                            </T>
                          </div>
                        </td>

                        <td className="px-3 py-2.5 text-right">
                          <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                            <ToggleGroup
                              aria-label={gt`Curve type for ${{ label: row.label }}`}
                              variant="segmented"
                              value={matchedPreset ? [matchedPreset] : []}
                              onValueChange={(next) => {
                                const preset = next[0];
                                if (
                                  preset === "front-loaded" ||
                                  preset === "balanced" ||
                                  preset === "steady"
                                ) {
                                  setSeriesCurve(row.id, {
                                    exponent: BURNDOWN_BIAS_PRESETS[preset].exponent,
                                    density: row.curve.density,
                                  });
                                }
                              }}
                            >
                              {BURNDOWN_BIAS_ORDER.map((preset) => (
                                <Toggle
                                  key={preset}
                                  value={preset}
                                  title={m(BURNDOWN_BIAS_PRESETS[preset].description)}
                                >
                                  {m(BURNDOWN_BIAS_PRESETS[preset].shortLabel)}
                                </Toggle>
                              ))}
                            </ToggleGroup>
                            <Button
                              size="xs"
                              variant={isEditing ? "secondary" : "outline"}
                              onClick={() =>
                                setEditingSeriesId((prev) => (prev === row.id ? null : row.id))
                              }
                            >
                              <SlidersHorizontalIcon className="size-3" />
                              {matchedPreset === undefined ? <T>Custom</T> : <T>Advanced</T>}
                            </Button>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              onClick={() => toggleSeriesVisibility(row)}
                              aria-label={
                                row.visible
                                  ? gt`Hide ${{ label: row.label }} from chart`
                                  : gt`Show ${{ label: row.label }} on chart`
                              }
                              title={
                                row.visible
                                  ? gt`Hide from chart & ranking`
                                  : gt`Show on chart & ranking`
                              }
                            >
                              {row.visible ? (
                                <EyeIcon className="size-3.5" />
                              ) : (
                                <EyeOffIcon className="size-3.5 text-muted-foreground" />
                              )}
                            </Button>
                          </div>
                        </td>
                      </tr>

                      {isEditing ? (
                        <tr>
                          <td colSpan={5} className="p-0">
                            <InteractiveCurveEditor
                              series={row}
                              onChange={(next) => setSeriesCurve(row.id, next)}
                              onReset={() => resetSeriesCurve(row)}
                            />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                });
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
