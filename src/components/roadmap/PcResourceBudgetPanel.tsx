import { T, useGT, useMessages, Var } from "./i18n";
import { ClockIcon, CpuIcon, PlusIcon, ShieldAlertIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { cn } from "./ui";
import { Button } from "./ui";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui";
import { Toggle, ToggleGroup } from "./ui";
import { toastManager } from "./ui";
import {
  DAY_OF_WEEK_ORDER,
  DAY_SHORT_LABELS,
  PC_CAPACITY_PRESETS,
  PC_MODE_LABELS,
  RESOURCE_PROFILE_META,
  formatMinutesAsTime,
  parseTimeToMinutes,
  type ActivePcModeResolution,
  type DayOfWeek,
  type PcModeOverride,
  type PcResourceSettings,
  type PcScheduleBlock,
  type ResourceCost,
} from "./roadmapResources.logic";

export function PcResourceBudgetPanel({
  now,
  pcSettings,
  activePcMode,
  runningUsage,
  showScheduleDrawer,
  blockedTaskNotice,
  onToggleScheduleDrawer,
  onDismissBlockedNotice,
  onUpdatePcSettings,
}: {
  readonly now: number;
  readonly pcSettings: PcResourceSettings;
  readonly activePcMode: ActivePcModeResolution;
  readonly runningUsage: ResourceCost;
  readonly showScheduleDrawer: boolean;
  readonly blockedTaskNotice: {
    readonly taskId: string;
    readonly reason: string;
  } | null;
  readonly onToggleScheduleDrawer: () => void;
  readonly onDismissBlockedNotice: () => void;
  readonly onUpdatePcSettings: (updater: (prev: PcResourceSettings) => PcResourceSettings) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [newBlockLabel, setNewBlockLabel] = useState("");
  const [newBlockMode, setNewBlockMode] = useState<"light-only" | "exclusive">("exclusive");
  const [newBlockStart, setNewBlockStart] = useState("20:00");
  const [newBlockEnd, setNewBlockEnd] = useState("23:00");
  const [newBlockDays, setNewBlockDays] = useState<readonly DayOfWeek[]>([1, 2, 3, 4, 5]);

  const nowDate = new Date(now);
  const enabledBlockCount = pcSettings.blocks.filter((b) => b.enabled).length;
  const currentDayOfWeek = nowDate.getDay() as DayOfWeek;
  const currentMinuteOfDay = nowDate.getHours() * 60 + nowDate.getMinutes();

  const handleAddScheduleBlock = () => {
    const startMinute = parseTimeToMinutes(newBlockStart);
    const endMinute = parseTimeToMinutes(newBlockEnd);
    if (startMinute === null || endMinute === null || startMinute === endMinute) {
      toastManager.add({
        type: "error",
        title: gt`Enter a valid start and end time`,
      });
      return;
    }
    if (newBlockDays.length === 0) {
      toastManager.add({
        type: "error",
        title: gt`Select at least one day of the week`,
      });
      return;
    }
    const label =
      newBlockLabel.trim() ||
      (newBlockMode === "exclusive" ? gt`Full PC Use` : gt`Light Tasks Only`);
    const nextBlock: PcScheduleBlock = {
      id: `block-${now}`,
      label,
      days: [...newBlockDays],
      startMinute,
      endMinute,
      mode: newBlockMode,
      enabled: true,
    };
    onUpdatePcSettings((prev) => ({
      ...prev,
      blocks: [...prev.blocks, nextBlock],
    }));
    setNewBlockLabel("");
  };

  return (
    <div className="space-y-3 rounded-xl border border-border bg-card/30 px-3.5 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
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
            <CpuIcon className="size-3.5 text-muted-foreground" />
            <span>{m(PC_MODE_LABELS[activePcMode.mode])}</span>
            {activePcMode.activeBlock ? (
              <span className="rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                {activePcMode.activeBlock.label}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-3 text-3xs text-muted-foreground tabular-nums">
            {(
              [
                {
                  key: "cpu",
                  label: gt`CPU`,
                  used: runningUsage.cpu,
                  cap: activePcMode.effectiveCapacity.cpu,
                },
                {
                  key: "gpu",
                  label: gt`GPU`,
                  used: runningUsage.gpu,
                  cap: activePcMode.effectiveCapacity.gpu,
                },
                {
                  key: "ram",
                  label: gt`RAM`,
                  used: runningUsage.ram,
                  cap: activePcMode.effectiveCapacity.ram,
                },
              ] as const
            ).map((meter) => {
              const pct =
                meter.cap > 0
                  ? Math.min(100, Math.round((meter.used / meter.cap) * 100))
                  : meter.used > 0
                    ? 100
                    : 0;
              const overloaded = meter.used > meter.cap;
              return (
                <div key={meter.key} className="flex items-center gap-1.5">
                  <span>
                    {meter.label} {meter.used}/{meter.cap}
                  </span>
                  <div className="h-1.5 w-14 overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full rounded-full transition-all",
                        overloaded ? "bg-destructive" : "bg-foreground/75",
                      )}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <ToggleGroup
            aria-label={gt`PC availability mode`}
            variant="segmented"
            value={[pcSettings.override]}
            onValueChange={(next) => {
              const val = next[0] as PcModeOverride | undefined;
              if (val) {
                onUpdatePcSettings((prev) => ({ ...prev, override: val }));
              }
            }}
          >
            <Toggle value="auto">
              <T>Auto</T>
            </Toggle>
            <Toggle value="full">
              <T>Full</T>
            </Toggle>
            <Toggle value="light-only">
              <T>Light Only</T>
            </Toggle>
            <Toggle value="exclusive">
              <T>Exclusive</T>
            </Toggle>
          </ToggleGroup>
          <Button
            size="xs"
            variant={showScheduleDrawer ? "secondary" : "ghost"}
            onClick={onToggleScheduleDrawer}
          >
            <ClockIcon className="size-3" />
            <span>
              {enabledBlockCount > 0
                ? gt`Schedule (${{ count: enabledBlockCount }})`
                : gt`Schedule`}
            </span>
          </Button>
        </div>
      </div>

      {blockedTaskNotice ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-foreground">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldAlertIcon className="size-3.5 shrink-0 text-destructive" />
            <span className="truncate">
              <T>
                <Var>{blockedTaskNotice.taskId}</Var> held: <Var>{blockedTaskNotice.reason}</Var>
              </T>
            </span>
          </div>
          <Button size="xs" variant="ghost" onClick={onDismissBlockedNotice}>
            <T>Dismiss</T>
          </Button>
        </div>
      ) : null}

      {showScheduleDrawer ? (
        <div className="space-y-3 border-t border-border pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <div className="text-xs font-medium text-foreground">
                <T>PC Resource Capacity & Planned Windows</T>
              </div>
              <div className="text-3xs text-muted-foreground">
                <T>Task weights: Light (1/0/1) · Med Load (2/1/2) · Heavy (4/3/4)</T>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-3xs text-muted-foreground">
              <div className="flex items-center gap-1">
                {PC_CAPACITY_PRESETS.map((preset) => {
                  const isMatch =
                    pcSettings.capacity.cpu === preset.capacity.cpu &&
                    pcSettings.capacity.gpu === preset.capacity.gpu &&
                    pcSettings.capacity.ram === preset.capacity.ram;
                  return (
                    <Button
                      key={preset.id}
                      type="button"
                      size="xs"
                      variant={isMatch ? "secondary" : "ghost"}
                      onClick={() =>
                        onUpdatePcSettings((prev) => ({
                          ...prev,
                          capacity: preset.capacity,
                        }))
                      }
                    >
                      {m(preset.label)}
                    </Button>
                  );
                })}
              </div>
              <label className="flex items-center gap-1">
                <span>
                  <T>CPU</T>
                </span>
                <input
                  type="number"
                  min={2}
                  max={16}
                  value={pcSettings.capacity.cpu}
                  onChange={(event) => {
                    const val = Math.max(2, Math.min(16, Number(event.target.value) || 6));
                    onUpdatePcSettings((prev) => ({
                      ...prev,
                      capacity: { ...prev.capacity, cpu: val },
                    }));
                  }}
                  className="h-6 w-11 rounded border border-border bg-background px-1 text-center text-xs text-foreground tabular-nums outline-none"
                />
              </label>
              <label className="flex items-center gap-1">
                <span>
                  <T>GPU</T>
                </span>
                <input
                  type="number"
                  min={1}
                  max={12}
                  value={pcSettings.capacity.gpu}
                  onChange={(event) => {
                    const val = Math.max(1, Math.min(12, Number(event.target.value) || 4));
                    onUpdatePcSettings((prev) => ({
                      ...prev,
                      capacity: { ...prev.capacity, gpu: val },
                    }));
                  }}
                  className="h-6 w-11 rounded border border-border bg-background px-1 text-center text-xs text-foreground tabular-nums outline-none"
                />
              </label>
              <label className="flex items-center gap-1">
                <span>
                  <T>RAM</T>
                </span>
                <input
                  type="number"
                  min={2}
                  max={16}
                  value={pcSettings.capacity.ram}
                  onChange={(event) => {
                    const val = Math.max(2, Math.min(16, Number(event.target.value) || 6));
                    onUpdatePcSettings((prev) => ({
                      ...prev,
                      capacity: { ...prev.capacity, ram: val },
                    }));
                  }}
                  className="h-6 w-11 rounded border border-border bg-background px-1 text-center text-xs text-foreground tabular-nums outline-none"
                />
              </label>
            </div>
          </div>

          <div className="space-y-1 rounded-lg border border-border/70 bg-background/40 px-2.5 py-2">
            <div className="flex items-center justify-between text-4xs text-muted-foreground">
              <span className="font-medium text-foreground">
                <T>Weekly PC Availability</T>
              </span>
              <div className="flex items-center gap-2.5">
                <span className="inline-flex items-center gap-1">
                  <span
                    aria-hidden
                    className="size-1.5 rounded-full"
                    style={{ backgroundColor: RESOURCE_PROFILE_META.medium.color }}
                  />
                  <T>Light Only</T>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span
                    aria-hidden
                    className="size-1.5 rounded-full"
                    style={{ backgroundColor: RESOURCE_PROFILE_META.heavy.color }}
                  />
                  <T>PC Exclusive</T>
                </span>
                <span className="font-mono tabular-nums">00:00 - 24:00</span>
              </div>
            </div>
            <div className="space-y-1">
              {DAY_OF_WEEK_ORDER.map((day) => {
                const isToday = day === currentDayOfWeek;
                const segments: {
                  readonly id: string;
                  readonly leftPct: number;
                  readonly widthPct: number;
                  readonly mode: "light-only" | "exclusive";
                }[] = [];
                for (const block of pcSettings.blocks) {
                  if (!block.enabled || block.startMinute === block.endMinute) continue;
                  if (block.startMinute < block.endMinute) {
                    if (block.days.includes(day)) {
                      segments.push({
                        id: `${block.id}-main`,
                        leftPct: (block.startMinute / 1440) * 100,
                        widthPct: ((block.endMinute - block.startMinute) / 1440) * 100,
                        mode: block.mode,
                      });
                    }
                  } else {
                    if (block.days.includes(day)) {
                      segments.push({
                        id: `${block.id}-start`,
                        leftPct: (block.startMinute / 1440) * 100,
                        widthPct: ((1440 - block.startMinute) / 1440) * 100,
                        mode: block.mode,
                      });
                    }
                    const prevDay = ((day + 6) % 7) as DayOfWeek;
                    if (block.days.includes(prevDay)) {
                      segments.push({
                        id: `${block.id}-wrap`,
                        leftPct: 0,
                        widthPct: (block.endMinute / 1440) * 100,
                        mode: block.mode,
                      });
                    }
                  }
                }
                return (
                  <div key={day} className="flex items-center gap-2">
                    <span
                      className={cn(
                        "w-7 shrink-0 text-4xs tabular-nums",
                        isToday ? "font-semibold text-foreground" : "text-muted-foreground",
                      )}
                    >
                      {m(DAY_SHORT_LABELS[day])}
                    </span>
                    <div className="relative h-2 flex-1 overflow-hidden rounded-full bg-muted/70">
                      {segments.map((seg) => (
                        <div
                          key={seg.id}
                          className="absolute top-0 bottom-0 opacity-80"
                          style={{
                            left: `${seg.leftPct}%`,
                            width: `${Math.max(1, seg.widthPct)}%`,
                            backgroundColor:
                              seg.mode === "exclusive"
                                ? RESOURCE_PROFILE_META.heavy.color
                                : RESOURCE_PROFILE_META.medium.color,
                          }}
                        />
                      ))}
                      {isToday ? (
                        <div
                          aria-hidden
                          className="absolute top-0 bottom-0 w-0.5 bg-foreground"
                          style={{ left: `${(currentMinuteOfDay / 1440) * 100}%` }}
                        />
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            {pcSettings.blocks.map((block) => (
              <div
                key={block.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/50 px-2.5 py-1.5 text-xs"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <input
                    type="checkbox"
                    checked={block.enabled}
                    aria-label={gt`Toggle ${{ label: block.label }}`}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      onUpdatePcSettings((prev) => ({
                        ...prev,
                        blocks: prev.blocks.map((b) =>
                          b.id === block.id ? { ...b, enabled: checked } : b,
                        ),
                      }));
                    }}
                    className="size-3.5 accent-foreground"
                  />
                  <span
                    className={cn(
                      "font-medium",
                      block.enabled ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {block.label}
                  </span>
                  <Select
                    value={block.mode}
                    onValueChange={(value) => {
                      if (value === "light-only" || value === "exclusive") {
                        onUpdatePcSettings((prev) => ({
                          ...prev,
                          blocks: prev.blocks.map((b) =>
                            b.id === block.id ? { ...b, mode: value } : b,
                          ),
                        }));
                      }
                    }}
                  >
                    <SelectTrigger
                      aria-label={gt`Mode for ${{ label: block.label }}`}
                      size="xs"
                      variant="ghost"
                      className="w-auto min-w-0"
                    >
                      <SelectValue>{m(PC_MODE_LABELS[block.mode])}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="start" alignItemWithTrigger={false}>
                      <SelectItem value="exclusive">{m(PC_MODE_LABELS.exclusive)}</SelectItem>
                      <SelectItem value="light-only">{m(PC_MODE_LABELS["light-only"])}</SelectItem>
                    </SelectPopup>
                  </Select>
                  <div className="flex items-center gap-1">
                    <input
                      type="time"
                      value={formatMinutesAsTime(block.startMinute)}
                      aria-label={gt`Start time for ${{ label: block.label }}`}
                      onChange={(event) => {
                        const mins = parseTimeToMinutes(event.target.value);
                        if (mins !== null) {
                          onUpdatePcSettings((prev) => ({
                            ...prev,
                            blocks: prev.blocks.map((b) =>
                              b.id === block.id ? { ...b, startMinute: mins } : b,
                            ),
                          }));
                        }
                      }}
                      className="h-6 rounded border border-border bg-background px-1 font-mono text-3xs text-foreground tabular-nums outline-none"
                    />
                    <span className="text-3xs text-muted-foreground">-</span>
                    <input
                      type="time"
                      value={formatMinutesAsTime(block.endMinute)}
                      aria-label={gt`End time for ${{ label: block.label }}`}
                      onChange={(event) => {
                        const mins = parseTimeToMinutes(event.target.value);
                        if (mins !== null) {
                          onUpdatePcSettings((prev) => ({
                            ...prev,
                            blocks: prev.blocks.map((b) =>
                              b.id === block.id ? { ...b, endMinute: mins } : b,
                            ),
                          }));
                        }
                      }}
                      className="h-6 rounded border border-border bg-background px-1 font-mono text-3xs text-foreground tabular-nums outline-none"
                    />
                  </div>
                  <div className="flex items-center gap-0.5">
                    {DAY_OF_WEEK_ORDER.map((day) => {
                      const active = block.days.includes(day);
                      return (
                        <Button
                          key={day}
                          type="button"
                          size="xs"
                          variant={active ? "secondary" : "ghost"}
                          onClick={() =>
                            onUpdatePcSettings((prev) => ({
                              ...prev,
                              blocks: prev.blocks.map((b) =>
                                b.id === block.id
                                  ? {
                                      ...b,
                                      days: b.days.includes(day)
                                        ? b.days.filter((d) => d !== day)
                                        : [...b.days, day],
                                    }
                                  : b,
                              ),
                            }))
                          }
                        >
                          {m(DAY_SHORT_LABELS[day])}
                        </Button>
                      );
                    })}
                  </div>
                </div>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Delete ${{ label: block.label }}`}
                  onClick={() =>
                    onUpdatePcSettings((prev) => ({
                      ...prev,
                      blocks: prev.blocks.filter((b) => b.id !== block.id),
                    }))
                  }
                >
                  <Trash2Icon className="size-3 text-muted-foreground" />
                </Button>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-background/40 p-2">
            <input
              type="text"
              value={newBlockLabel}
              onChange={(event) => setNewBlockLabel(event.target.value)}
              placeholder={gt`Window label (e.g. Evening Gaming)`}
              className="h-7 min-w-36 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
            />
            <Select
              value={newBlockMode}
              onValueChange={(value) => {
                if (value === "light-only" || value === "exclusive") {
                  setNewBlockMode(value);
                }
              }}
            >
              <SelectTrigger
                aria-label={gt`Window mode`}
                size="xs"
                variant="default"
                className="w-auto min-w-0"
              >
                <SelectValue>{m(PC_MODE_LABELS[newBlockMode])}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="start" alignItemWithTrigger={false}>
                <SelectItem value="exclusive">{m(PC_MODE_LABELS.exclusive)}</SelectItem>
                <SelectItem value="light-only">{m(PC_MODE_LABELS["light-only"])}</SelectItem>
              </SelectPopup>
            </Select>
            <input
              type="time"
              value={newBlockStart}
              aria-label={gt`Start time`}
              onChange={(event) => setNewBlockStart(event.target.value)}
              className="h-7 rounded-md border border-border bg-background px-1.5 text-xs text-foreground tabular-nums outline-none"
            />
            <span className="text-3xs text-muted-foreground">-</span>
            <input
              type="time"
              value={newBlockEnd}
              aria-label={gt`End time`}
              onChange={(event) => setNewBlockEnd(event.target.value)}
              className="h-7 rounded-md border border-border bg-background px-1.5 text-xs text-foreground tabular-nums outline-none"
            />
            <div className="flex flex-wrap items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setNewBlockDays([1, 2, 3, 4, 5])}
              >
                <T>Weekdays</T>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setNewBlockDays([0, 6])}
              >
                <T>Weekends</T>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setNewBlockDays([0, 1, 2, 3, 4, 5, 6])}
              >
                <T>Every day</T>
              </Button>
            </div>
            <div className="flex items-center gap-0.5">
              {DAY_OF_WEEK_ORDER.map((day) => {
                const active = newBlockDays.includes(day);
                return (
                  <Button
                    key={day}
                    type="button"
                    size="xs"
                    variant={active ? "secondary" : "ghost"}
                    onClick={() =>
                      setNewBlockDays((prev) =>
                        prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day],
                      )
                    }
                  >
                    {m(DAY_SHORT_LABELS[day])}
                  </Button>
                );
              })}
            </div>
            <Button type="button" size="xs" variant="default" onClick={handleAddScheduleBlock}>
              <PlusIcon className="size-3" />
              <T>Add window</T>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
