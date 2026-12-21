import { T, useGT, useLocale, Var } from "./i18n";
import { ChevronDownIcon, ChevronUpIcon, ExpandIcon, FlameIcon } from "lucide-react";
import { useState } from "react";

import { useUsage } from "../usage/chudUsage";
import { Button, cn, ProviderInstanceIcon } from "./ui";
import {
  buildBurndownTimeline,
  interpolateCalendarValue,
  rankSeriesForNextTask,
  readBurndownProfilesState,
  type CalendarBurndownPoint,
} from "../usage/usageBurndown.logic";
import type { RoadmapModelKey } from "./roadmapDashboard.logic";

const VIEW_W = 680;
const VIEW_H = 186;
const PAD_TOP = 14;
const PAD_BOT = 12;
const Y_TICKS = [0, 25, 50, 75, 100] as const;

function buildCalendarAxisTicks(startAt: number, endAt: number): readonly number[] {
  const ticks: number[] = [];
  const cursor = new Date(startAt);
  cursor.setHours(0, 0, 0, 0);
  if (cursor.getTime() < startAt) cursor.setDate(cursor.getDate() + 1);
  while (cursor.getTime() <= endAt) {
    ticks.push(cursor.getTime());
    cursor.setDate(cursor.getDate() + 1);
  }
  return ticks;
}

function toX(ts: number, startAt: number, endAt: number): number {
  const span = Math.max(1, endAt - startAt);
  return Math.max(0, Math.min(1, (ts - startAt) / span)) * VIEW_W;
}

function toY(pct: number): number {
  const clamped = Math.max(0, Math.min(100, pct));
  return VIEW_H - PAD_BOT - (clamped / 100) * (VIEW_H - PAD_TOP - PAD_BOT);
}

function smoothPath(
  points: readonly CalendarBurndownPoint[],
  startAt: number,
  endAt: number,
  smooth: boolean,
): string {
  const first = points[0];
  if (!first) return "";
  const coords = points.map((p) => ({
    x: toX(p.timestamp, startAt, endAt),
    y: toY(p.remaining),
  }));
  if (!smooth || coords.length <= 2) {
    return coords
      .map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
      .join(" ");
  }

  const n = coords.length;
  const dx: number[] = [];
  const sec: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const h = coords[i + 1]!.x - coords[i]!.x;
    dx.push(h);
    sec.push(h > 1e-4 ? (coords[i + 1]!.y - coords[i]!.y) / h : 0);
  }
  const slopes: number[] = Array.from({ length: n }, () => 0);
  slopes[0] = sec[0] ?? 0;
  slopes[n - 1] = sec[n - 2] ?? 0;
  for (let i = 1; i < n - 1; i += 1) {
    const prev = sec[i - 1]!;
    const next = sec[i]!;
    slopes[i] =
      prev === 0 || next === 0 || Math.sign(prev) !== Math.sign(next) ? 0 : (prev + next) * 0.5;
  }
  for (let i = 0; i < n - 1; i += 1) {
    const d = sec[i]!;
    if (d === 0) {
      slopes[i] = 0;
      slopes[i + 1] = 0;
      continue;
    }
    const a = slopes[i]! / d;
    const b = slopes[i + 1]! / d;
    const sq = a * a + b * b;
    if (sq > 9) {
      const tau = 3 / Math.sqrt(sq);
      slopes[i] = tau * a * d;
      slopes[i + 1] = tau * b * d;
    }
  }

  const tension = 0.72;
  let d = `M${coords[0]!.x.toFixed(1)},${coords[0]!.y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = coords[i]!;
    const p1 = coords[i + 1]!;
    const h = dx[i]!;
    if (h <= 1e-4) {
      d += ` L${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
      continue;
    }
    const s0 = slopes[i]! * tension + sec[i]! * (1 - tension);
    const s1 = slopes[i + 1]! * tension + sec[i]! * (1 - tension);
    const c1x = p0.x + h / 3;
    const c1y = Math.max(PAD_TOP, Math.min(VIEW_H - PAD_BOT, p0.y + (s0 * h) / 3));
    const c2x = p1.x - h / 3;
    const c2y = Math.max(PAD_TOP, Math.min(VIEW_H - PAD_BOT, p1.y - (s1 * h) / 3));
    d += ` C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
  }
  return d;
}

function modelKeyForSeries(driver: string, delta: number): RoadmapModelKey {
  if (driver === "codex") return "astra";
  if (driver === "antigravity") return "gemini";
  return delta >= 15 ? "claude-fable" : "claude-opus";
}

export function CompactBurndownHeader({
  now,
  collapsed,
  onToggleCollapsed,
  modelFilter,
  onToggleModelFilter,
  onOpenFullBurndown,
}: {
  readonly now: number;
  readonly collapsed: boolean;
  readonly onToggleCollapsed: () => void;
  readonly modelFilter: RoadmapModelKey | "all";
  readonly onToggleModelFilter: (key: RoadmapModelKey) => void;
  readonly onOpenFullBurndown: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const usage = useUsage();
  const [hoverFrac, setHoverFrac] = useState<number | null>(null);

  const burndownState = readBurndownProfilesState();
  const activeProfile =
    burndownState.profiles.find((p) => p.id === burndownState.activeProfileId) ??
    burndownState.profiles[0]!;
  const timeline = buildBurndownTimeline(usage.pools, now, usage.daily, activeProfile);
  const ranked = rankSeriesForNextTask(timeline.visibleSeries);

  if (ranked.length === 0) return null;

  const topPick = ranked[0]!;
  const topDelta = Math.round(topPick.biasDelta);
  const topModelKey = modelKeyForSeries(topPick.driver, topDelta);
  const { startAt, endAt } = timeline;
  const nowPct = Math.max(0, Math.min(100, ((now - startAt) / Math.max(1, endAt - startAt)) * 100));
  const nowX = toX(now, startAt, endAt);
  const hoverTs = hoverFrac !== null ? startAt + hoverFrac * Math.max(1, endAt - startAt) : null;
  const axisTicks = buildCalendarAxisTicks(startAt, endAt);
  const resetMarkers = ranked
    .map((s) => ({
      series: s,
      pct: Math.max(
        0,
        Math.min(100, ((s.cycleEndAt - startAt) / Math.max(1, endAt - startAt)) * 100),
      ),
      x: toX(s.cycleEndAt, startAt, endAt),
    }))
    .toSorted((a, b) => a.pct - b.pct);

  const formatShortDate = (ts: number) =>
    new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(new Date(ts));

  if (collapsed) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card/35 px-3 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">
            <T>Burndown</T>
          </span>
          <button
            type="button"
            onClick={() => onToggleModelFilter(topModelKey)}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-3xs font-medium transition-colors hover:bg-card/80",
              topDelta > 0
                ? "border-success/35 bg-success/10 text-foreground"
                : "border-border bg-background/60 text-foreground",
              modelFilter === topModelKey && "ring-1 ring-foreground/40",
            )}
          >
            <FlameIcon className="size-3 text-success" />
            {ranked.length === 1 ? (
              <T>
                Pace: <Var>{topPick.shortLabel}</Var>
              </T>
            ) : (
              <T>
                Burn first: <Var>{topPick.shortLabel}</Var>
              </T>
            )}
            <span className="font-mono text-success">
              {topDelta >= 0 ? `+${topDelta}%` : `${topDelta}%`}
            </span>
          </button>
          {ranked.slice(1).map((s) => {
            const d = Math.round(s.biasDelta);
            const mk = modelKeyForSeries(s.driver, d);
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => onToggleModelFilter(mk)}
                className={cn(
                  "rounded px-1.5 py-0.5 text-3xs text-muted-foreground tabular-nums transition-colors hover:text-foreground",
                  modelFilter === mk && "bg-muted text-foreground",
                )}
              >
                {s.shortLabel} {d >= 0 ? `+${d}%` : `${d}%`}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-1">
          <Button size="xs" variant="ghost" onClick={onOpenFullBurndown}>
            <ExpandIcon className="size-3" />
            <T>Full chart</T>
          </Button>
          <Button size="xs" variant="ghost" onClick={onToggleCollapsed}>
            <ChevronDownIcon className="size-3.5" />
            <T>Show chart</T>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <section className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-border bg-card/35 p-3">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5 text-3xs">
          <span className="text-xs font-semibold text-foreground">
            <T>Live Burndown</T>
          </span>
          {ranked.map((s) => (
            <span key={s.id} className="inline-flex items-center gap-1 text-muted-foreground">
              <span
                aria-hidden
                className="size-2 rounded-full"
                style={{ backgroundColor: s.color }}
              />
              <span className="font-medium text-foreground">{s.shortLabel}</span>
              <span className="text-4xs text-muted-foreground">
                ({formatShortDate(s.cycleEndAt)})
              </span>
            </span>
          ))}
        </div>
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            onClick={onOpenFullBurndown}
            title={gt`Open full Burndown curve editor`}
          >
            <ExpandIcon className="size-3" />
            <T>Full chart</T>
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={onToggleCollapsed}
            aria-label={gt`Collapse live burndown strip`}
          >
            <ChevronUpIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Smoothed Calendar Burndown Plot */}
      <div className="space-y-1">
        <div className="flex gap-1.5">
          <div aria-hidden className="relative h-40 w-7 shrink-0 sm:h-44">
            {Y_TICKS.map((tick) => (
              <span
                key={tick}
                className="absolute right-0 -translate-y-1/2 text-4xs text-muted-foreground tabular-nums"
                style={{ top: `${(toY(tick) / VIEW_H) * 100}%` }}
              >
                {tick}%
              </span>
            ))}
          </div>

          <div
            className="relative h-40 flex-1 rounded-lg border border-border/60 bg-background/60 sm:h-44"
            onMouseMove={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              if (rect.width > 0) {
                setHoverFrac(Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)));
              }
            }}
            onMouseLeave={() => setHoverFrac(null)}
          >
            <svg
              className="size-full"
              viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
              preserveAspectRatio="none"
              aria-hidden
            >
              {Y_TICKS.map((tick) => (
                <line
                  key={tick}
                  x1={0}
                  x2={VIEW_W}
                  y1={toY(tick)}
                  y2={toY(tick)}
                  stroke="currentColor"
                  strokeWidth={1}
                  className="text-border/60"
                  vectorEffect="non-scaling-stroke"
                />
              ))}

              {resetMarkers.map(({ series: s, x }) => (
                <line
                  key={`${s.id}:reset-line`}
                  x1={x}
                  x2={x}
                  y1={PAD_TOP}
                  y2={VIEW_H - PAD_BOT}
                  stroke={s.color}
                  strokeOpacity={0.35}
                  strokeWidth={1}
                  strokeDasharray="3 3"
                  vectorEffect="non-scaling-stroke"
                />
              ))}

              <line
                x1={nowX}
                x2={nowX}
                y1={PAD_TOP}
                y2={VIEW_H - PAD_BOT}
                stroke="currentColor"
                strokeWidth={1.25}
                className="text-foreground/50"
                vectorEffect="non-scaling-stroke"
              />
              {ranked.map((s) => (
                <path
                  key={`${s.id}:target`}
                  d={smoothPath(s.targetPoints, startAt, endAt, true)}
                  fill="none"
                  stroke={s.color}
                  strokeOpacity={0.32}
                  strokeWidth={1.35}
                  strokeDasharray="2 4"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {ranked.map((s) => (
                <path
                  key={`${s.id}:pred`}
                  d={smoothPath(s.predictedPoints, startAt, endAt, false)}
                  fill="none"
                  stroke={s.color}
                  strokeOpacity={0.75}
                  strokeWidth={1.85}
                  strokeDasharray="5 3"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {ranked.map((s) => (
                <path
                  key={`${s.id}:act`}
                  d={smoothPath(s.actualPoints, startAt, endAt, true)}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={2.25}
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {hoverFrac !== null ? (
                <line
                  x1={hoverFrac * VIEW_W}
                  x2={hoverFrac * VIEW_W}
                  y1={PAD_TOP}
                  y2={VIEW_H - PAD_BOT}
                  stroke="currentColor"
                  strokeWidth={1}
                  className="text-muted-foreground"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
            </svg>

            {ranked.map((s) => (
              <span
                key={`${s.id}:dot`}
                aria-hidden
                className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-background"
                style={{
                  left: `${nowPct}%`,
                  top: `${(toY(s.remainingPercent) / VIEW_H) * 100}%`,
                  backgroundColor: s.color,
                }}
              />
            ))}

            {resetMarkers.map(({ series: s, pct }, index) => {
              const prev = index > 0 ? resetMarkers[index - 1] : undefined;
              const stagger = prev !== undefined && Math.abs(pct - prev.pct) < 12;
              return (
                <span
                  key={`${s.id}:reset-badge`}
                  aria-hidden
                  className={cn(
                    "pointer-events-none absolute -translate-x-1/2 whitespace-nowrap rounded border border-border/70 bg-background/90 px-1.5 py-0.5 text-4xs leading-none tabular-nums",
                    stagger ? "bottom-5" : "bottom-1",
                  )}
                  style={{
                    left: `clamp(38px, ${pct}%, calc(100% - 38px))`,
                    color: s.color,
                  }}
                >
                  {s.shortLabel} · {formatShortDate(s.cycleEndAt)}
                </span>
              );
            })}

            {hoverTs !== null ? (
              <div className="pointer-events-none absolute top-1.5 right-2 flex items-center gap-2 rounded-md border border-border/70 bg-background/95 px-2 py-0.5 text-4xs shadow-sm tabular-nums">
                <span className="font-medium text-muted-foreground">
                  {formatShortDate(hoverTs)}
                </span>
                {ranked.map((s) => {
                  const isFuture = hoverTs > now + 60_000;
                  const val = isFuture
                    ? interpolateCalendarValue(s.predictedPoints, hoverTs)
                    : interpolateCalendarValue(s.actualPoints, hoverTs);
                  if (val === null) return null;
                  return (
                    <span key={s.id} className="inline-flex items-center gap-1 font-medium">
                      <span
                        className="size-1.5 rounded-full"
                        style={{ backgroundColor: s.color }}
                      />
                      {s.shortLabel} {Math.round(val)}%
                    </span>
                  );
                })}
              </div>
            ) : (
              <span
                className="pointer-events-none absolute top-1 -translate-x-1/2 rounded bg-foreground/10 px-1.5 py-0.5 text-4xs font-medium text-foreground"
                style={{ left: `${nowPct}%` }}
              >
                <T>Today</T>
              </span>
            )}
          </div>
        </div>

        <div
          aria-hidden
          className="relative ml-8.5 h-3.5 text-4xs text-muted-foreground uppercase tabular-nums"
        >
          {axisTicks
            .filter(
              (_, idx) => axisTicks.length <= 9 || idx % 2 === 0 || idx === axisTicks.length - 1,
            )
            .map((ts) => {
              const leftPct = Math.max(
                0,
                Math.min(100, ((ts - startAt) / Math.max(1, endAt - startAt)) * 100),
              );
              return (
                <span
                  key={ts}
                  className="absolute top-0 -translate-x-1/2 whitespace-nowrap"
                  style={{ left: `clamp(18px, ${leftPct}%, calc(100% - 18px))` }}
                >
                  {formatShortDate(ts)}
                </span>
              );
            })}
        </div>
      </div>

      {/* Relocated Compact Recommended Model + Clickable Model Pace Filter Strip */}
      <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
        <button
          type="button"
          onClick={() => onToggleModelFilter(topModelKey)}
          title={gt`Filter task map to ${{ model: topPick.shortLabel }} (${{ left: `${Math.round(topPick.remainingPercent)}%` }} left, safe today ${{ safe: `${Math.round(topPick.safeTodayPercent)}%` }})`}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-3xs transition-colors hover:bg-card/80",
            topDelta > 0
              ? "border-success/35 bg-success/8 text-foreground"
              : "border-border bg-background/60 text-foreground",
            modelFilter === topModelKey && "ring-1 ring-foreground/45",
          )}
        >
          <FlameIcon className="size-3 shrink-0 text-success" />
          <ProviderInstanceIcon
            driverKind={topPick.driver}
            displayName={topPick.shortLabel}
            iconClassName="size-3"
          />
          <span className="font-semibold">
            {ranked.length === 1 ? (
              <T>
                Pace: <Var>{topPick.shortLabel}</Var>
              </T>
            ) : (
              <T>
                Burn first: <Var>{topPick.shortLabel}</Var>
              </T>
            )}
          </span>
          <span
            className={cn(
              "font-mono font-bold tabular-nums",
              topDelta > 0 ? "text-success" : "text-muted-foreground",
            )}
          >
            {topDelta >= 0 ? `+${topDelta}%` : `${topDelta}%`}
          </span>
          <span className="hidden text-4xs text-muted-foreground tabular-nums sm:inline">
            ·{" "}
            <T>
              <Var>{Math.round(topPick.remainingPercent)}</Var>% left
            </T>
          </span>
        </button>

        {ranked.slice(1).map((s) => {
          const d = Math.round(s.biasDelta);
          const mk = modelKeyForSeries(s.driver, d);
          const above = d > 0;
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => onToggleModelFilter(mk)}
              title={gt`Filter task map to ${{ model: s.shortLabel }} (${{ left: `${Math.round(s.remainingPercent)}%` }} left)`}
              className={cn(
                "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-3xs transition-colors hover:bg-card/80",
                above
                  ? "border-success/25 bg-background/60 text-foreground"
                  : "border-border/80 bg-background/40 text-muted-foreground",
                modelFilter === mk && "ring-1 ring-foreground/45 text-foreground",
              )}
            >
              <ProviderInstanceIcon
                driverKind={s.driver}
                displayName={s.shortLabel}
                iconClassName="size-3"
              />
              <span className="font-medium">{s.shortLabel}</span>
              <span
                className={cn(
                  "font-mono font-semibold tabular-nums",
                  above ? "text-success" : "text-muted-foreground",
                )}
              >
                {d >= 0 ? `+${d}%` : `${d}%`}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
