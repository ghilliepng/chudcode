import { useOpenThread, type EnvironmentProject } from "./roadmapHost";
import { NO_VERIFIER, holdReason, phaseOf } from "../../../shared/roadmap";
import { ramPercent } from "../../../shared/roadmapLoad";
import { T, useGT, useMessages, Var } from "./i18n";
import {
  ArrowDownToLineIcon,
  ArrowUpDownIcon,
  ArrowUpRightIcon,
  ArrowUpToLineIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  CpuIcon,
  FolderIcon,
  GripVerticalIcon,
  ListOrderedIcon,
  Maximize2Icon,
  MessageSquarePlusIcon,
  Minimize2Icon,
  PauseCircleIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useState } from "react";
import { PlanUpdateNotice, planHoldText, usePlanStatusOf } from "./PlanUpdateNotice";
import {
  Button,
  ProviderInstanceIcon,
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
  Toggle,
  ToggleGroup,
  cn,
} from "./ui";

import {
  PRIORITY_LEVELS,
  roadmapEffortLabel,
  ROADMAP_MODELS,
  ROADMAP_MODEL_ORDER,
  autoStartIssue,
  effortLevelsForModel,
  formatPriority,
  isModelAbovePaceTarget,
  isRoadmapEffortLevel,
  isRoadmapModelKey,
  isRoadmapVerifierKey,
  normalizeEffortForModel,
  orderQueueEntries,
  reorderQueueList,
  startNowIssue,
  type ProjectRoadmapDocument,
  type RoadmapMilestone,
  type RoadmapModelKey,
  type RoadmapQueuePreferences,
  type RoadmapTask,
  type TriageDecision,
} from "./roadmapDashboard.logic";
import {
  PC_MODE_LABELS,
  RESOURCE_PROFILE_META,
  RESOURCE_PROFILE_ORDER,
  evaluateTaskAdmission,
  isResourceProfile,
  type ActivePcModeResolution,
  type PcModeOverride,
  type PcResourceSettings,
  type PcLoad,
} from "./roadmapResources.logic";
import type { RunSettings } from "./TaskActions";

export interface QueueTaskEntry {
  readonly project: EnvironmentProject;
  readonly milestone: RoadmapMilestone;
  readonly task: RoadmapTask;
  readonly targetDate?: string | undefined;
}

function entryKey(entry: Pick<QueueTaskEntry, "project" | "task">): string {
  return `${entry.project.environmentId}:${entry.project.id}:${entry.task.id}`;
}

function formatElapsed(startedAt: string | undefined, now: number): string | null {
  if (!startedAt) return null;
  const ms = Math.max(0, now - Date.parse(startedAt));
  if (!Number.isFinite(ms)) return null;
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return "<1m";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

function CompactQueueRow({
  entry,
  index,
  total,
  isNextUp,
  holdText,
  queuePaused,
  saving,
  launching,
  availableModels,
  dragging,
  dragOver,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onMoveTo,
  onUpdateSettings,
  onHoldToStaged,
  onRemoveFromQueue,
  onStartNow,
  onSelectTask,
}: {
  readonly entry: QueueTaskEntry;
  readonly index: number;
  readonly total: number;
  readonly isNextUp: boolean;
  readonly holdText: string | null;
  readonly queuePaused: boolean;
  readonly saving: boolean;
  readonly launching: boolean;
  readonly availableModels: readonly RoadmapModelKey[];
  readonly dragging: boolean;
  readonly dragOver: boolean;
  readonly onDragStart: () => void;
  readonly onDragOver: (event: React.DragEvent) => void;
  readonly onDrop: () => void;
  readonly onDragEnd: () => void;
  readonly onMoveTo: (targetIndex: number) => void;
  readonly onUpdateSettings: (patch: RunSettings) => Promise<boolean>;
  readonly onHoldToStaged: () => void;
  readonly onRemoveFromQueue: () => void;
  readonly onStartNow: () => void;
  readonly onSelectTask: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { task } = entry;
  const spec = ROADMAP_MODELS[task.model];
  const workerOptions = availableModels.includes(task.model)
    ? availableModels
    : [task.model, ...availableModels];
  const currentPriority = Math.max(-2, Math.min(2, Math.round(task.priority ?? 0)));
  const originalPrompt = task.summary || task.title;
  const savedPrompt = task.prompt || originalPrompt;
  const [editingPrompt, setEditingPrompt] = useState<string | null>(null);
  const pending = saving || launching;
  const planHold = planHoldText(usePlanStatusOf()(entry.project, task));

  const saveQuickPrompt = async () => {
    if (editingPrompt === null || !editingPrompt.trim() || pending) return;
    if (await onUpdateSettings({ prompt: editingPrompt.trim() })) {
      setEditingPrompt(null);
    }
  };

  return (
    <div
      draggable={!pending && editingPrompt === null}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      className={cn(
        "group rounded-lg border bg-background/80 px-2 py-1.5 transition-all",
        dragging && "opacity-45",
        dragOver && "border-primary ring-2 ring-inset ring-primary/35",
        !dragOver && (isNextUp ? "border-primary/45 bg-primary/[0.04]" : "border-border/75"),
      )}
    >
      <div className="flex items-center gap-1.5">
        {/* Drag Handle + Rank */}
        <span
          className="flex shrink-0 cursor-grab items-center gap-0.5 text-muted-foreground active:cursor-grabbing"
          aria-label={gt`Drag to reorder`}
        >
          <GripVerticalIcon className="size-3" />
          <span className="w-4 font-mono text-4xs font-semibold tabular-nums">#{index + 1}</span>
        </span>

        {/* Identity + Status */}
        <button
          type="button"
          onClick={onSelectTask}
          title={task.title}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <span className="shrink-0 font-mono text-4xs font-semibold text-muted-foreground">
            {task.id}
          </span>
          <span className="truncate text-xs font-medium text-foreground hover:underline">
            {task.title}
          </span>
        </button>

        {/* Status Pill */}
        {queuePaused ? null : isNextUp ? (
          <span className="shrink-0 rounded border border-success/35 bg-success/12 px-1 py-0.5 text-4xs font-medium leading-none text-success">
            <T>Next</T>
          </span>
        ) : holdText && !planHold ? (
          <span
            title={holdText}
            className="max-w-24 shrink-0 truncate rounded border border-warning/35 bg-warning-surface px-1 py-0.5 text-4xs font-medium leading-none text-warning"
          >
            {holdText}
          </span>
        ) : null}

        {/* Inline Priority + Model Controls */}
        <Select
          disabled={pending}
          value={String(currentPriority)}
          onValueChange={(value) => {
            const parsed = Number(value);
            if (Number.isFinite(parsed) && parsed !== currentPriority) {
              void onUpdateSettings({ priority: parsed });
            }
          }}
        >
          <SelectTrigger
            size="xs"
            variant="ghost"
            aria-label={gt`Priority for ${{ title: task.title }}`}
            className="h-5 w-auto min-w-0 px-1 font-mono text-4xs"
          >
            <SelectValue>{formatPriority(currentPriority)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {PRIORITY_LEVELS.map((level) => (
              <SelectItem key={level.value} value={String(level.value)}>
                {level.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>

        <Select
          disabled={pending}
          value={task.model}
          onValueChange={(value) => {
            if (isRoadmapModelKey(value) && value !== task.model) {
              void onUpdateSettings({ model: value });
            }
          }}
        >
          <SelectTrigger
            size="xs"
            variant="ghost"
            aria-label={gt`Model for ${{ title: task.title }}`}
            className="h-5 w-auto min-w-0 px-1"
          >
            <SelectValue>
              <ProviderInstanceIcon
                driverKind={spec.driverKind}
                displayName={m(spec.shortLabel)}
                iconClassName="size-3"
              />
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {workerOptions.map((k) => (
              <SelectItem key={k} value={k}>
                {m(ROADMAP_MODELS[k].label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>

        {/* Quick Reorder & Queue Actions */}
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            size="icon-micro"
            variant="ghost"
            disabled={pending || !!startNowIssue(task) || !!planHold}
            onClick={onStartNow}
            aria-label={gt`Start ${{ title: task.title }} now`}
            title={planHold ?? startNowIssue(task) ?? gt`Start now, even if the queue is paused or full`}
          >
            <PlayIcon className="size-3" />
          </Button>
          <Button
            size="icon-micro"
            variant="ghost"
            disabled={pending || index === 0}
            onClick={() => onMoveTo(index - 1)}
            aria-label={gt`Move ${{ title: task.title }} up`}
          >
            <ChevronUpIcon className="size-3" />
          </Button>
          <Button
            size="icon-micro"
            variant="ghost"
            disabled={pending || index >= total - 1}
            onClick={() => onMoveTo(index + 1)}
            aria-label={gt`Move ${{ title: task.title }} down`}
          >
            <ChevronDownIcon className="size-3" />
          </Button>
          <Button
            size="icon-micro"
            variant={editingPrompt !== null ? "secondary" : "ghost"}
            disabled={pending}
            onClick={() => setEditingPrompt((prev) => (prev === null ? savedPrompt : null))}
            aria-label={gt`Edit prompt for ${{ title: task.title }}`}
            title={gt`Edit prompt`}
          >
            <PencilIcon className="size-2.5" />
          </Button>
          <Button
            size="icon-micro"
            variant="ghost"
            disabled={pending}
            onClick={onHoldToStaged}
            aria-label={gt`Hold ${{ title: task.title }} to staged`}
            title={gt`Hold to staged`}
          >
            <PauseCircleIcon className="size-3" />
          </Button>
          <Button
            size="icon-micro"
            variant="ghost"
            disabled={pending}
            onClick={onRemoveFromQueue}
            aria-label={gt`Remove ${{ title: task.title }} from queue`}
            title={gt`Remove from queue`}
          >
            <XIcon className="size-3" />
          </Button>
        </div>
      </div>

      <PlanUpdateNotice project={entry.project} task={task} className="mt-1.5" />

      {editingPrompt !== null ? (
        <div className="mt-2 space-y-1.5 border-t border-border/60 pt-2">
          <textarea
            autoFocus
            rows={3}
            value={editingPrompt}
            disabled={pending}
            onChange={(event) => setEditingPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void saveQuickPrompt();
              }
              if (event.key === "Escape") {
                event.stopPropagation();
                setEditingPrompt(null);
              }
            }}
            className="block w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 text-xs leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button
              size="micro"
              variant="ghost"
              disabled={pending}
              onClick={() => setEditingPrompt(null)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              size="micro"
              disabled={pending || !editingPrompt.trim() || editingPrompt.trim() === savedPrompt}
              onClick={() => void saveQuickPrompt()}
            >
              <T>Save</T>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ExpandedQueueCard({
  entry,
  index,
  total,
  kind,
  isNextUp,
  holdText,
  queuePaused,
  saving,
  launching,
  availableModels,
  dragging,
  dragOver,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onMoveTo,
  onUpdateSettings,
  onHoldToStaged,
  onRemoveFromQueue,
  onQueueNow,
  onTriage,
  onKickOff,
  onStartNow,
  onAskPm,
  onSelectTask,
}: {
  readonly entry: QueueTaskEntry;
  readonly index: number;
  readonly total: number;
  readonly kind: "active" | "staged";
  readonly isNextUp: boolean;
  readonly holdText: string | null;
  readonly queuePaused: boolean;
  readonly saving: boolean;
  readonly launching: boolean;
  readonly availableModels: readonly RoadmapModelKey[];
  readonly dragging: boolean;
  readonly dragOver: boolean;
  readonly onDragStart: () => void;
  readonly onDragOver: (event: React.DragEvent) => void;
  readonly onDrop: () => void;
  readonly onDragEnd: () => void;
  readonly onMoveTo: (targetIndex: number) => void;
  readonly onUpdateSettings: (patch: RunSettings) => Promise<boolean>;
  readonly onHoldToStaged?: () => void;
  readonly onRemoveFromQueue?: () => void;
  readonly onQueueNow?: () => void;
  readonly onTriage?: (decision: TriageDecision) => void;
  readonly onKickOff: () => void;
  readonly onStartNow: () => void;
  readonly onAskPm: () => void;
  readonly onSelectTask: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { project, milestone, task } = entry;
  const spec = ROADMAP_MODELS[task.model];
  const workerOptions = availableModels.includes(task.model)
    ? availableModels
    : [task.model, ...availableModels];
  const reviewerOptions: readonly RoadmapModelKey[] = [
    ...availableModels.filter((k) => ROADMAP_MODELS[k].instanceId !== spec.instanceId),
    ...availableModels.filter((k) => ROADMAP_MODELS[k].instanceId === spec.instanceId),
    ...(task.verifier !== NO_VERIFIER && !availableModels.includes(task.verifier)
      ? [task.verifier]
      : []),
  ];
  const currentPriority = Math.round(task.priority ?? 0);
  const originalPrompt = task.summary || task.title;
  const savedPrompt = task.prompt || originalPrompt;
  const savedAcceptance = task.acceptance.join("\n");
  const savedPaths = task.ownedPaths.join(", ");

  const [editor, setEditor] = useState<{
    readonly basePrompt: string;
    readonly prompt: string;
    readonly showExtra: boolean;
    readonly acceptance: string;
    readonly ownedPaths: string;
  } | null>(null);

  const openEditor = () => {
    setEditor((prev) =>
      prev
        ? null
        : {
            basePrompt: savedPrompt,
            prompt: savedPrompt,
            showExtra: false,
            acceptance: savedAcceptance,
            ownedPaths: savedPaths,
          },
    );
  };

  const promptChanged = editor !== null && editor.prompt.trim() !== savedPrompt;
  const acceptanceChanged = editor !== null && editor.acceptance.trim() !== savedAcceptance.trim();
  const pathsChanged = editor !== null && editor.ownedPaths.trim() !== savedPaths.trim();
  const anyChanged = promptChanged || acceptanceChanged || pathsChanged;
  const conflict = editor !== null && editor.basePrompt !== savedPrompt;

  const saveEdits = async () => {
    if (!editor || saving || conflict || !editor.prompt.trim()) return;
    const nextAcceptance = editor.acceptance
      .split("\n")
      .map((line) => line.replace(/^[-*]\s*/, "").trim())
      .filter(Boolean);
    const nextPaths = editor.ownedPaths
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const patch: RunSettings = {
      prompt: editor.prompt.trim(),
      ...(acceptanceChanged && nextAcceptance.length > 0 ? { acceptance: nextAcceptance } : {}),
      ...(pathsChanged ? { ownedPaths: nextPaths } : {}),
    };
    if (await onUpdateSettings(patch)) {
      setEditor(null);
    }
  };

  const modelLabel = (key: RoadmapTask["model"]) => {
    const model = ROADMAP_MODELS[key];
    return (
      <span className="inline-flex items-center gap-1.5">
        <ProviderInstanceIcon
          driverKind={model.driverKind}
          displayName={m(model.shortLabel)}
          iconClassName="size-3"
        />
        {m(model.shortLabel)}
      </span>
    );
  };

  const pending = saving || launching;
  const issue = autoStartIssue(task);
  const planHold = planHoldText(usePlanStatusOf()(project, task));

  return (
    <div
      draggable={!pending && editor === null}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      className={cn(
        "rounded-xl border bg-background/80 p-3 transition-all",
        dragging && "opacity-45",
        dragOver && "border-primary ring-2 ring-inset ring-primary/35",
        !dragOver &&
          (isNextUp
            ? "border-primary/45 bg-primary/[0.03]"
            : kind === "active"
              ? "border-border"
              : "border-border/75 bg-card/30"),
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <span
            className="mt-0.5 flex shrink-0 cursor-grab items-center gap-1 text-muted-foreground active:cursor-grabbing"
            aria-label={gt`Drag to reorder`}
          >
            <GripVerticalIcon className="size-3.5" />
            <span className="w-6 font-mono text-3xs font-semibold tabular-nums">#{index + 1}</span>
          </span>

          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="rounded bg-muted px-1.5 py-0.5 text-4xs font-medium text-muted-foreground">
                {project.title}
              </span>
              <span className="font-mono text-3xs font-semibold text-muted-foreground">
                {task.id}
              </span>
              <button
                type="button"
                onClick={onSelectTask}
                className="truncate text-left text-xs font-semibold text-foreground hover:underline"
              >
                {task.title}
              </button>
              {task.prompt ? (
                <span className="rounded border border-accent bg-accent/50 px-1.5 py-0.5 text-4xs font-medium text-accent-foreground">
                  <T>Custom prompt</T>
                </span>
              ) : null}
              {kind === "active" ? (
                queuePaused ? (
                  <span className="rounded border border-warning/40 bg-warning-surface px-1.5 py-0.5 text-4xs font-medium text-warning">
                    <T>Paused</T>
                  </span>
                ) : isNextUp ? (
                  <span className="rounded border border-success/40 bg-success/15 px-1.5 py-0.5 text-4xs font-medium text-success">
                    <T>Next up</T>
                  </span>
                ) : holdText && !planHold ? (
                  <span className="rounded border border-warning/35 bg-warning-surface px-1.5 py-0.5 text-4xs font-medium text-warning">
                    {holdText}
                  </span>
                ) : (
                  <span className="rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-4xs font-medium text-primary">
                    <T>Queued</T>
                  </span>
                )
              ) : (
                <span className="rounded border border-border bg-muted/60 px-1.5 py-0.5 text-4xs font-medium text-muted-foreground">
                  <T>Staged</T>
                </span>
              )}
              {typeof task.queueOrder === "number" ? (
                <span className="rounded bg-muted/70 px-1 py-0.5 text-4xs text-muted-foreground">
                  <T>Manual</T>
                </span>
              ) : null}
            </div>

            {editor === null ? (
              <p className="line-clamp-2 text-3xs leading-relaxed text-muted-foreground">
                {savedPrompt}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-4xs text-muted-foreground">
              <span>{milestone.title}</span>
              {kind === "active" && task.startApproval?.expiresAt ? (
                <span>
                  <T>
                    Expires <Var>{new Date(task.startApproval.expiresAt).toLocaleString()}</Var>
                  </T>
                </span>
              ) : null}
              {kind === "staged" && issue ? <span className="text-warning">{issue}</span> : null}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={pending || index === 0}
            onClick={() => onMoveTo(0)}
            aria-label={gt`Move ${{ title: task.title }} to top`}
          >
            <ArrowUpToLineIcon className="size-3" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={pending || index === 0}
            onClick={() => onMoveTo(index - 1)}
            aria-label={gt`Move ${{ title: task.title }} up`}
          >
            <ChevronUpIcon className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={pending || index >= total - 1}
            onClick={() => onMoveTo(index + 1)}
            aria-label={gt`Move ${{ title: task.title }} down`}
          >
            <ChevronDownIcon className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={pending || index >= total - 1}
            onClick={() => onMoveTo(total - 1)}
            aria-label={gt`Move ${{ title: task.title }} to bottom`}
          >
            <ArrowDownToLineIcon className="size-3" />
          </Button>
        </div>
      </div>

      <PlanUpdateNotice project={project} task={task} className="mt-2" />

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <div
            role="group"
            aria-label={gt`Priority for ${{ title: task.title }}`}
            className="inline-flex items-center rounded-md border border-border bg-background/70 p-0.5"
          >
            {PRIORITY_LEVELS.map((level) => {
              const active = Math.max(-2, Math.min(2, currentPriority)) === level.value;
              return (
                <Button
                  key={level.value}
                  size="micro"
                  variant={active ? "secondary" : "ghost"}
                  disabled={pending}
                  onClick={() => {
                    if (!active) void onUpdateSettings({ priority: level.value });
                  }}
                  aria-label={gt`Set priority ${{ level: level.label }} for ${{ title: task.title }}`}
                >
                  {level.label}
                </Button>
              );
            })}
          </div>

          <Select
            disabled={pending}
            value={task.model}
            onValueChange={(value) => {
              if (isRoadmapModelKey(value) && value !== task.model) {
                const nextEffort = normalizeEffortForModel(value, task.effort);
                void onUpdateSettings(
                  nextEffort === task.effort
                    ? { model: value }
                    : { model: value, effort: nextEffort },
                );
              }
            }}
          >
            <SelectTrigger
              size="xs"
              aria-label={gt`Worker model for ${{ title: task.title }}`}
              className="w-auto min-w-0"
            >
              <SelectValue>{modelLabel(task.model)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              {workerOptions.map((k) => (
                <SelectItem key={k} value={k}>
                  {m(ROADMAP_MODELS[k].label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>

          <Select
            disabled={pending}
            value={task.effort}
            onValueChange={(value) => {
              if (isRoadmapEffortLevel(value)) {
                void onUpdateSettings({ effort: value });
              }
            }}
          >
            <SelectTrigger
              size="xs"
              aria-label={gt`Effort for ${{ title: task.title }}`}
              className="w-auto min-w-0"
            >
              <SelectValue>
                <T>
                  Effort · <Var>{m(roadmapEffortLabel(task.model, task.effort))}</Var>
                </T>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              {effortLevelsForModel(task.model).map((k) => (
                <SelectItem key={k} value={k}>
                  {m(roadmapEffortLabel(task.model, k))}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>

          <Select
            disabled={pending}
            value={task.resourceProfile}
            onValueChange={(value) => {
              if (isResourceProfile(value)) {
                void onUpdateSettings({ resourceProfile: value });
              }
            }}
          >
            <SelectTrigger
              size="xs"
              aria-label={gt`PC load for ${{ title: task.title }}`}
              className="w-auto min-w-0"
            >
              <SelectValue>
                <span className="inline-flex items-center gap-1">
                  <span
                    aria-hidden
                    className="size-1.5 rounded-full"
                    style={{ backgroundColor: RESOURCE_PROFILE_META[task.resourceProfile].color }}
                  />
                  {m(RESOURCE_PROFILE_META[task.resourceProfile].shortLabel)}
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              {RESOURCE_PROFILE_ORDER.map((k) => (
                <SelectItem key={k} value={k}>
                  {m(RESOURCE_PROFILE_META[k].label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>

          <Select
            disabled={pending}
            value={task.verifier}
            onValueChange={(value) => {
              if (isRoadmapVerifierKey(value)) {
                void onUpdateSettings({ verifier: value });
              }
            }}
          >
            <SelectTrigger
              size="xs"
              variant="ghost"
              aria-label={gt`Reviewer for ${{ title: task.title }}`}
              className="w-auto min-w-0"
            >
              <SelectValue>
                {task.verifier === NO_VERIFIER ? (
                  <T>Review · Self</T>
                ) : (
                  <T>
                    Review · <Var>{m(ROADMAP_MODELS[task.verifier].shortLabel)}</Var>
                  </T>
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              <SelectItem value={NO_VERIFIER}>
                <T>No separate review (self-check)</T>
              </SelectItem>
              {reviewerOptions.map((k) => (
                <SelectItem key={k} value={k}>
                  {m(ROADMAP_MODELS[k].label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>

          <span className="text-3xs text-muted-foreground tabular-nums">
            <T>
              ~<Var>{task.estimatedQuotaPercent}</Var>% quota
            </T>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            variant={editor ? "secondary" : "ghost"}
            disabled={pending}
            aria-expanded={editor !== null}
            onClick={openEditor}
          >
            <PencilIcon className="size-3" />
            <T>Edit prompt</T>
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={onAskPm}
            aria-label={gt`Ask PM about ${{ title: task.title }}`}
          >
            <MessageSquarePlusIcon className="size-3.5" />
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={pending || anyChanged || !!startNowIssue(task) || !!planHold}
            title={planHold ?? startNowIssue(task) ?? gt`Start it at once, even if the queue is paused or full`}
            onClick={onStartNow}
          >
            <PlayIcon className="size-3" />
            <T>Start now</T>
          </Button>
          {kind === "active" ? (
            <>
              {onHoldToStaged ? (
                <Button size="xs" variant="outline" disabled={pending} onClick={onHoldToStaged}>
                  <PauseCircleIcon className="size-3" />
                  <T>Hold</T>
                </Button>
              ) : null}
              {onRemoveFromQueue ? (
                <Button size="xs" variant="ghost" disabled={pending} onClick={onRemoveFromQueue}>
                  <XIcon className="size-3" />
                  <T>Remove</T>
                </Button>
              ) : null}
            </>
          ) : (
            <>
              <Button
                size="xs"
                variant="outline"
                disabled={pending || anyChanged || !!holdText}
                onClick={onKickOff}
              >
                <PlayIcon className="size-3" />
                <T>Kick off</T>
              </Button>
              {onQueueNow ? (
                <Button
                  size="xs"
                  variant="default"
                  disabled={pending || anyChanged || !!issue}
                  onClick={onQueueNow}
                >
                  <ZapIcon className="size-3" />
                  <T>Queue</T>
                </Button>
              ) : null}
              {onTriage ? (
                <>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => onTriage("deferred")}
                  >
                    <ClockIcon className="size-3" />
                    <T>Defer</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => onTriage("ready")}
                  >
                    <XIcon className="size-3" />
                    <T>Unstage</T>
                  </Button>
                </>
              ) : null}
            </>
          )}
        </div>
      </div>

      {editor ? (
        <div className="mt-2.5 space-y-2 rounded-lg border border-border bg-card/50 p-3">
          <label className="block space-y-1 text-xs font-medium">
            <T>Worker prompt</T>
            <textarea
              autoFocus
              rows={5}
              value={editor.prompt}
              disabled={pending}
              className="block w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-xs font-normal leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onChange={(event) => setEditor({ ...editor, prompt: event.target.value })}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  void saveEdits();
                }
                if (event.key === "Escape") {
                  event.stopPropagation();
                  setEditor(null);
                }
              }}
            />
          </label>

          <div>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setEditor({ ...editor, showExtra: !editor.showExtra })}
            >
              <FolderIcon className="size-3" />
              {editor.showExtra ? (
                <T>Hide acceptance criteria &amp; paths</T>
              ) : (
                <T>Edit acceptance criteria &amp; owned paths</T>
              )}
            </Button>
          </div>

          {editor.showExtra ? (
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="block space-y-1 text-3xs font-medium text-muted-foreground">
                <T>Acceptance criteria (one per line)</T>
                <textarea
                  rows={4}
                  value={editor.acceptance}
                  disabled={pending}
                  onChange={(event) => setEditor({ ...editor, acceptance: event.target.value })}
                  className="block w-full resize-y rounded-md border border-input bg-background px-2.5 py-1.5 text-xs font-normal text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              </label>
              <label className="block space-y-1 text-3xs font-medium text-muted-foreground">
                <T>Owned paths (comma separated)</T>
                <textarea
                  rows={4}
                  value={editor.ownedPaths}
                  disabled={pending}
                  onChange={(event) => setEditor({ ...editor, ownedPaths: event.target.value })}
                  className="block w-full resize-y rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs font-normal text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              </label>
            </div>
          ) : null}

          {conflict ? (
            <p role="alert" className="text-3xs text-destructive">
              <T>The saved prompt changed elsewhere. Copy your edits and reopen the editor.</T>
            </p>
          ) : (
            <p className="text-3xs text-muted-foreground">
              {kind === "active" ? (
                <T>
                  Saving updates the queued prompt and re-signs the server approval ticket
                  automatically. Press Ctrl+Enter to save.
                </T>
              ) : (
                <T>
                  Acceptance criteria, owned paths, and review instructions are appended
                  automatically. Press Ctrl+Enter to save.
                </T>
              )}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="xs"
              variant="ghost"
              disabled={pending || editor.prompt === originalPrompt}
              onClick={() => setEditor({ ...editor, prompt: originalPrompt })}
            >
              <RotateCcwIcon className="size-3" />
              <T>Reset to summary</T>
            </Button>
            <Button
              className="ms-auto"
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => setEditor(null)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              size="xs"
              disabled={pending || conflict || !anyChanged || !editor.prompt.trim()}
              onClick={() => void saveEdits()}
            >
              <T>Save changes</T>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function LiveQueueWidget({
  expanded,
  onToggleExpanded,
  runningEntries,
  activeQueueEntries,
  stagedEntries,
  readyBacklogEntries,
  docs,
  allTasksByProject,
  busyTasks,
  now,
  saving,
  launching,
  queuePrefs,
  pcSettings,
  activePcMode,
  pcLoad,
  paceDeltaMap,
  hasLivePace,
  availableModels,
  hasMultipleProviders = true,
  smartQueueCount,
  onSmartAutoQueue,
  onTogglePaused,
  onUpdateQueuePrefs,
  onUpdatePcOverride,
  onReorderActiveQueue,
  onReorderStagedQueue,
  onResetManualOrder,
  onUpdateSettings,
  onHoldQueuedTask,
  onHoldAllQueuedTasks,
  onRemoveQueuedTask,
  onSendStagedTasks,
  onTriageTask,
  onKickOffTask,
  onStartNow,
  onAskPm,
  onSelectTask,
}: {
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly runningEntries: readonly QueueTaskEntry[];
  readonly activeQueueEntries: readonly QueueTaskEntry[];
  readonly stagedEntries: readonly QueueTaskEntry[];
  readonly readyBacklogEntries: readonly QueueTaskEntry[];
  readonly docs: readonly ProjectRoadmapDocument[];
  readonly allTasksByProject: ReadonlyMap<string, readonly RoadmapTask[]>;
  readonly busyTasks: readonly RoadmapTask[];
  readonly now: number;
  readonly saving: boolean;
  readonly launching: boolean;
  readonly queuePrefs: RoadmapQueuePreferences;
  readonly pcSettings: PcResourceSettings;
  readonly activePcMode: ActivePcModeResolution;
  readonly pcLoad: PcLoad;
  readonly paceDeltaMap: Readonly<Record<string, number>>;
  readonly hasLivePace: boolean;
  readonly availableModels?: readonly RoadmapModelKey[];
  readonly hasMultipleProviders?: boolean;
  readonly smartQueueCount: number;
  readonly onSmartAutoQueue: (() => void) | null;
  readonly onTogglePaused: (nextPaused: boolean) => Promise<void>;
  readonly onUpdateQueuePrefs: (
    updater: (prev: RoadmapQueuePreferences) => RoadmapQueuePreferences,
  ) => void;
  readonly onUpdatePcOverride: (override: PcModeOverride) => void;
  readonly onReorderActiveQueue: (ordered: readonly QueueTaskEntry[]) => Promise<void>;
  readonly onReorderStagedQueue: (ordered: readonly QueueTaskEntry[]) => Promise<void>;
  readonly onResetManualOrder: (entries: readonly QueueTaskEntry[]) => Promise<void>;
  readonly onUpdateSettings: (
    project: EnvironmentProject,
    task: RoadmapTask,
    patch: RunSettings,
  ) => Promise<boolean>;
  readonly onHoldQueuedTask: (project: EnvironmentProject, task: RoadmapTask) => Promise<void>;
  readonly onHoldAllQueuedTasks: (entries: readonly QueueTaskEntry[]) => Promise<void>;
  readonly onRemoveQueuedTask: (project: EnvironmentProject, task: RoadmapTask) => Promise<void>;
  readonly onSendStagedTasks: (entries: readonly QueueTaskEntry[]) => Promise<void>;
  readonly onTriageTask: (
    project: EnvironmentProject,
    task: RoadmapTask,
    decision: TriageDecision,
  ) => Promise<boolean>;
  readonly onStartNow: (project: EnvironmentProject, task: RoadmapTask) => void;
  readonly onKickOffTask: (
    project: EnvironmentProject,
    milestone: RoadmapMilestone,
    task: RoadmapTask,
  ) => Promise<void>;
  readonly onAskPm: (project: EnvironmentProject, task: RoadmapTask) => void;
  readonly onSelectTask: (project: EnvironmentProject, task: RoadmapTask) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const openThreadById = useOpenThread();
  const modelPool =
    availableModels && availableModels.length > 0 ? availableModels : ROADMAP_MODEL_ORDER;

  const [dragState, setDragState] = useState<{
    readonly bucket: "active" | "staged";
    readonly fromIndex: number;
  } | null>(null);
  const [dragOver, setDragOver] = useState<{
    readonly bucket: "active" | "staged";
    readonly index: number;
  } | null>(null);
  const [showQuickAdd, setShowQuickAdd] = useState(false);
  const [showRunningStrip, setShowRunningStrip] = useState(false);

  const orderedActive = orderQueueEntries(activeQueueEntries, {
    paceDeltaMap,
    preferredModel: queuePrefs.preferredModel,
    now,
  });
  const orderedStaged = orderQueueEntries(stagedEntries, {
    paceDeltaMap,
    preferredModel: queuePrefs.preferredModel,
    now,
  });
  const hasManualOrder = orderedActive.some((e) => typeof e.task.queueOrder === "number");

  const latestHost = docs
    .map((d) => d.host)
    .filter((h): h is NonNullable<ProjectRoadmapDocument["host"]> => Boolean(h))
    .toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];

  const openThread = (project: EnvironmentProject, threadId: string) => {
    void project;
    openThreadById(threadId);
  };

  const planStatusOf = usePlanStatusOf();
  const computeHoldText = (entry: QueueTaskEntry): string | null => {
    const planHold = planHoldText(planStatusOf(entry.project, entry.task));
    if (planHold) return planHold;
    const pKey = `${entry.project.environmentId}:${entry.project.id}`;
    const localTasks = allTasksByProject.get(pKey) ?? [];
    const depOrConflict = holdReason(entry.task, localTasks, busyTasks);
    if (depOrConflict) return depOrConflict;
    const admission = evaluateTaskAdmission({
      taskProfile: entry.task.resourceProfile,
      pcLoad,
      activeMode: activePcMode,
    });
    if (!admission.allowed && admission.reason) return admission.reason;
    if (
      queuePrefs.paceOnly &&
      hasLivePace &&
      !isModelAbovePaceTarget(entry.task.model, paceDeltaMap, hasLivePace)
    ) {
      const delta = Math.round(paceDeltaMap[entry.task.model] ?? 0);
      return gt`Pace gate (${{ delta: `${delta}%` }})`;
    }
    if (entry.task.queueReason && entry.task.queueReason !== "Queue paused") {
      return entry.task.queueReason;
    }
    return null;
  };

  const activeHoldTexts = orderedActive.map(computeHoldText);
  const firstRunnableIndex = queuePrefs.paused
    ? -1
    : activeHoldTexts.findIndex((reason) => reason === null);

  const stagedAbovePace = orderedStaged.filter(
    (e) => !queuePrefs.paceOnly || isModelAbovePaceTarget(e.task.model, paceDeltaMap, hasLivePace),
  );

  const handleDrop = (bucket: "active" | "staged", toIndex: number) => {
    if (!dragState || dragState.bucket !== bucket) {
      setDragState(null);
      setDragOver(null);
      return;
    }
    const fromIndex = dragState.fromIndex;
    setDragState(null);
    setDragOver(null);
    if (fromIndex === toIndex) return;
    if (bucket === "active") {
      void onReorderActiveQueue(reorderQueueList(orderedActive, fromIndex, toIndex));
    } else {
      void onReorderStagedQueue(reorderQueueList(orderedStaged, fromIndex, toIndex));
    }
  };

  // Compact Hero Widget Mode (sits cleanly beside Live Burndown)
  if (!expanded) {
    return (
      <section
        className={cn(
          "flex min-w-0 flex-col justify-between gap-2 rounded-xl border p-3 transition-colors",
          queuePrefs.paused
            ? "border-warning/40 bg-warning-surface/40"
            : "border-border bg-card/35",
        )}
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <ListOrderedIcon
              className={cn(
                "size-3.5 shrink-0",
                queuePrefs.paused ? "text-warning" : "text-primary",
              )}
            />
            <span className="text-xs font-semibold text-foreground">
              <T>Live Queue</T>
            </span>
            {queuePrefs.paused ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-warning/40 bg-warning-surface px-1.5 py-0.5 text-4xs font-semibold text-warning">
                <T>Paused</T>
              </span>
            ) : orderedActive.length > 0 ? (
              <span className="rounded-full border border-primary/30 bg-primary/12 px-1.5 py-0.5 text-4xs font-semibold text-primary tabular-nums">
                <T>
                  <Var>{orderedActive.length}</Var> queued
                </T>
              </span>
            ) : (
              <span className="rounded-full bg-muted px-1.5 py-0.5 text-4xs text-muted-foreground">
                <T>Idle</T>
              </span>
            )}
            {runningEntries.length > 0 ? (
              <button
                type="button"
                onClick={() => setShowRunningStrip((prev) => !prev)}
                className="rounded-full border border-info/30 bg-info/10 px-1.5 py-0.5 text-4xs font-medium text-info tabular-nums transition-colors hover:bg-info/20"
                title={gt`Show currently running workers`}
              >
                <T>
                  <Var>{runningEntries.length}</Var> active
                </T>
              </button>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Button
              size="xs"
              variant={queuePrefs.paused ? "default" : "outline"}
              disabled={saving}
              onClick={() => void onTogglePaused(!queuePrefs.paused)}
            >
              {queuePrefs.paused ? (
                <>
                  <PlayIcon className="size-3" />
                  <T>Resume</T>
                </>
              ) : (
                <>
                  <PauseIcon className="size-3" />
                  <T>Pause</T>
                </>
              )}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={onToggleExpanded}
              title={gt`Expand full queue controls`}
            >
              <Maximize2Icon className="size-3" />
              <T>Expand</T>
            </Button>
          </div>
        </div>

        {/* Optional compact running workers popover strip when clicked */}
        {showRunningStrip && runningEntries.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-info/25 bg-info/5 px-2 py-1.5 text-4xs">
            <span className="font-medium text-info">
              <T>Active now:</T>
            </span>
            {runningEntries.map((entry) => {
              const phase = phaseOf(entry.task);
              const threadId =
                phase === "verifying" && entry.task.reviewThreadId
                  ? entry.task.reviewThreadId
                  : entry.task.linkedThreadId;
              return (
                <button
                  key={entryKey(entry)}
                  type="button"
                  onClick={() =>
                    threadId
                      ? openThread(entry.project, threadId)
                      : onSelectTask(entry.project, entry.task)
                  }
                  className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/80 px-1.5 py-0.5 text-foreground hover:border-foreground/30"
                >
                  <span className="font-mono font-semibold">{entry.task.id}</span>
                  <span className="max-w-28 truncate">{entry.task.title}</span>
                  {threadId ? (
                    <ArrowUpRightIcon className="size-2.5 text-muted-foreground" />
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}

        {/* Queued Tasks List (focused on currently queued work) */}
        <div className="min-h-0 flex-1 overflow-y-auto pr-0.5 max-h-48">
          {orderedActive.length === 0 ? (
            <div className="flex h-full min-h-36 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/80 bg-background/40 px-3 py-4 text-center">
              <CheckCircle2Icon className="size-5 text-muted-foreground/60" />
              <div className="space-y-0.5">
                <div className="text-xs font-medium text-foreground">
                  <T>No tasks queued</T>
                </div>
                <p className="text-3xs text-muted-foreground">
                  <T>Queue tasks from the map below or smart-fill by burn-down pace.</T>
                </p>
              </div>
              {onSmartAutoQueue && smartQueueCount > 0 ? (
                <Button size="xs" variant="default" disabled={saving} onClick={onSmartAutoQueue}>
                  <ZapIcon className="size-3" />
                  <T>
                    Smart queue (<Var>{smartQueueCount}</Var>)
                  </T>
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="space-y-1.5">
              {orderedActive.map((entry, index) => (
                <CompactQueueRow
                  key={entryKey(entry)}
                  entry={entry}
                  index={index}
                  total={orderedActive.length}
                  isNextUp={index === firstRunnableIndex}
                  holdText={activeHoldTexts[index] ?? null}
                  queuePaused={queuePrefs.paused}
                  saving={saving}
                  launching={launching}
                  availableModels={modelPool}
                  dragging={dragState?.bucket === "active" && dragState.fromIndex === index}
                  dragOver={dragOver?.bucket === "active" && dragOver.index === index}
                  onDragStart={() => setDragState({ bucket: "active", fromIndex: index })}
                  onDragOver={(event) => {
                    if (dragState?.bucket === "active") {
                      event.preventDefault();
                      if (dragOver?.index !== index || dragOver.bucket !== "active") {
                        setDragOver({ bucket: "active", index });
                      }
                    }
                  }}
                  onDrop={() => handleDrop("active", index)}
                  onDragEnd={() => {
                    setDragState(null);
                    setDragOver(null);
                  }}
                  onMoveTo={(targetIndex) =>
                    void onReorderActiveQueue(reorderQueueList(orderedActive, index, targetIndex))
                  }
                  onUpdateSettings={(patch) => onUpdateSettings(entry.project, entry.task, patch)}
                  onHoldToStaged={() => void onHoldQueuedTask(entry.project, entry.task)}
                  onRemoveFromQueue={() => void onRemoveQueuedTask(entry.project, entry.task)}
                  onStartNow={() => onStartNow(entry.project, entry.task)}
                  onSelectTask={() => onSelectTask(entry.project, entry.task)}
                />
              ))}
            </div>
          )}
        </div>

        {/* Staged Approved Quick Send Strip (if any) */}
        {orderedStaged.length > 0 ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-foreground/15 bg-background/70 px-2.5 py-1 text-3xs">
            <span className="truncate text-muted-foreground tabular-nums">
              <T>
                <Var>{orderedStaged.length}</Var> staged approved
              </T>
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                size="micro"
                variant="default"
                disabled={saving}
                onClick={() =>
                  void onSendStagedTasks(
                    queuePrefs.paceOnly && stagedAbovePace.length > 0
                      ? stagedAbovePace
                      : orderedStaged,
                  )
                }
              >
                <ZapIcon className="size-2.5" />
                <T>
                  Send{" "}
                  <Var>
                    {queuePrefs.paceOnly && stagedAbovePace.length > 0
                      ? stagedAbovePace.length
                      : orderedStaged.length}
                  </Var>
                </T>
              </Button>
            </div>
          </div>
        ) : null}

        {/* Compact Policy & Smart Queue Footer */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/60 pt-2">
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex cursor-pointer items-center gap-1.5 text-3xs text-foreground">
              <input
                type="checkbox"
                checked={queuePrefs.paceOnly}
                disabled={saving}
                onChange={(event) =>
                  onUpdateQueuePrefs((prev) => ({ ...prev, paceOnly: event.target.checked }))
                }
                className="size-3.5 accent-foreground"
              />
              <T>Above pace</T>
            </label>
            {hasMultipleProviders ? (
              <Select
                disabled={saving}
                value={queuePrefs.preferredModel}
                onValueChange={(value) => {
                  if (value === "auto" || isRoadmapModelKey(value)) {
                    onUpdateQueuePrefs((prev) => ({ ...prev, preferredModel: value }));
                  }
                }}
              >
                <SelectTrigger
                  aria-label={gt`Preferred burn-down model`}
                  size="xs"
                  variant="ghost"
                  className="w-auto min-w-0"
                >
                  <SelectValue>
                    {queuePrefs.preferredModel === "auto"
                      ? gt`Target: Auto`
                      : gt`Target: ${{ model: m(ROADMAP_MODELS[queuePrefs.preferredModel].shortLabel) }}`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="auto">{gt`Auto (Highest surplus)`}</SelectItem>
                  {modelPool.map((k) => {
                    const d = Math.round(paceDeltaMap[k] ?? 0);
                    return (
                      <SelectItem key={k} value={k}>
                        {m(ROADMAP_MODELS[k].label)}
                        {hasLivePace ? ` (${d >= 0 ? "+" : ""}${d}%)` : ""}
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
            ) : null}
          </div>

          <div className="flex items-center gap-1">
            {hasManualOrder ? (
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={saving}
                onClick={() => void onResetManualOrder(orderedActive)}
                title={gt`Reset manual order to automatic priority`}
                aria-label={gt`Reset manual order`}
              >
                <ArrowUpDownIcon className="size-3" />
              </Button>
            ) : null}
            {onSmartAutoQueue && orderedActive.length > 0 && smartQueueCount > 0 ? (
              <Button
                size="xs"
                variant="outline"
                disabled={saving}
                onClick={onSmartAutoQueue}
                title={gt`Auto-queue eligible tasks matching your burn-down target & pace gate`}
              >
                <ZapIcon className="size-3" />
                <T>
                  + <Var>{smartQueueCount}</Var>
                </T>
              </Button>
            ) : null}
          </div>
        </div>
      </section>
    );
  }

  // Expanded Full-Control Home Drawer Mode
  const quickAddVisible =
    showQuickAdd || (orderedActive.length === 0 && orderedStaged.length === 0);

  return (
    <section
      className={cn(
        "space-y-3 rounded-xl border p-3.5 shadow-xs",
        queuePrefs.paused
          ? "border-warning/40 bg-warning-surface/35"
          : "border-foreground/20 bg-card/45",
      )}
    >
      {/* Expanded Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <ListOrderedIcon className="size-4 text-primary" />
            <T>Live Execution Queue</T>
          </div>
          {queuePrefs.paused ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-warning/40 bg-warning-surface px-2 py-0.5 text-4xs font-semibold text-warning">
              <PauseIcon className="size-2.5" />
              <T>Paused</T>
            </span>
          ) : orderedActive.length > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-primary/35 bg-primary/12 px-2 py-0.5 text-4xs font-semibold text-primary tabular-nums">
              <T>
                <Var>{orderedActive.length}</Var> queued
              </T>
            </span>
          ) : (
            <span className="rounded-full border border-border bg-muted/60 px-2 py-0.5 text-4xs text-muted-foreground">
              <T>Idle</T>
            </span>
          )}
          {runningEntries.length > 0 ? (
            <button
              type="button"
              onClick={() => setShowRunningStrip((prev) => !prev)}
              className="rounded-full border border-info/35 bg-info/10 px-2 py-0.5 text-4xs font-semibold text-info tabular-nums transition-colors hover:bg-info/20"
            >
              <T>
                <Var>{runningEntries.length}</Var> active now
              </T>
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="hidden text-3xs text-muted-foreground tabular-nums md:block">
            {latestHost && now - Date.parse(latestHost.at) < 120_000 ? (
              <T>
                CPU <Var>{latestHost.cpu}</Var>% · GPU <Var>{latestHost.gpu ?? "-"}</Var> · RAM{" "}
                <Var>{latestHost.ram}</Var>% · <Var>{latestHost.diskGB}</Var> GB free
              </T>
            ) : (
              <T>Scheduler checks every 20s</T>
            )}
          </div>
          <Button
            size="xs"
            variant={queuePrefs.paused ? "default" : "outline"}
            disabled={saving}
            onClick={() => void onTogglePaused(!queuePrefs.paused)}
          >
            {queuePrefs.paused ? (
              <>
                <PlayIcon className="size-3" />
                <T>Resume queue</T>
              </>
            ) : (
              <>
                <PauseIcon className="size-3" />
                <T>Pause queue</T>
              </>
            )}
          </Button>
          <Button size="xs" variant="secondary" onClick={onToggleExpanded}>
            <Minimize2Icon className="size-3" />
            <T>Compact</T>
          </Button>
        </div>
      </div>

      {/* Dispatch Policy Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-background/60 px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-foreground">
            <input
              type="checkbox"
              checked={queuePrefs.paceOnly}
              disabled={saving}
              onChange={(event) =>
                onUpdateQueuePrefs((prev) => ({ ...prev, paceOnly: event.target.checked }))
              }
              className="size-3.5 accent-foreground"
            />
            <T>Above pace only</T>
          </label>

          {hasMultipleProviders ? (
            <Select
              disabled={saving}
              value={queuePrefs.preferredModel}
              onValueChange={(value) => {
                if (value === "auto" || isRoadmapModelKey(value)) {
                  onUpdateQueuePrefs((prev) => ({ ...prev, preferredModel: value }));
                }
              }}
            >
              <SelectTrigger
                aria-label={gt`Preferred burn-down model`}
                size="xs"
                variant="ghost"
                className="w-auto min-w-0"
              >
                <SelectValue>
                  {queuePrefs.preferredModel === "auto"
                    ? gt`Target: Auto`
                    : gt`Target: ${{ model: m(ROADMAP_MODELS[queuePrefs.preferredModel].shortLabel) }}`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="start" alignItemWithTrigger={false}>
                <SelectItem value="auto">{gt`Auto (Highest surplus)`}</SelectItem>
                {modelPool.map((k) => {
                  const d = Math.round(paceDeltaMap[k] ?? 0);
                  return (
                    <SelectItem key={k} value={k}>
                      {m(ROADMAP_MODELS[k].label)}
                      {hasLivePace ? ` (${d >= 0 ? "+" : ""}${d}%)` : ""}
                    </SelectItem>
                  );
                })}
              </SelectPopup>
            </Select>
          ) : null}

          <div className="flex items-center gap-1.5">
            <CpuIcon className="size-3.5 text-muted-foreground" />
            <ToggleGroup
              aria-label={gt`PC availability mode`}
              variant="segmented"
              value={[pcSettings.override]}
              onValueChange={(next) => {
                const val = next[0] as PcModeOverride | undefined;
                if (val) onUpdatePcOverride(val);
              }}
            >
              <Toggle value="auto">
                <T>Auto</T>
              </Toggle>
              <Toggle value="full">
                <T>Full</T>
              </Toggle>
              <Toggle value="light-only">
                <T>Light</T>
              </Toggle>
              <Toggle value="exclusive">
                <T>Exclusive</T>
              </Toggle>
            </ToggleGroup>
            <span className="hidden text-3xs text-muted-foreground tabular-nums xl:inline">
              {m(PC_MODE_LABELS[activePcMode.mode])}
              {pcLoad.load ? ` · CPU ${Math.round(pcLoad.load.cpuPct)}% · RAM ${ramPercent(pcLoad.load)}%` : ""}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {onSmartAutoQueue && smartQueueCount > 0 ? (
            <Button size="xs" variant="default" disabled={saving} onClick={onSmartAutoQueue}>
              <ZapIcon className="size-3" />
              <T>
                Smart queue (<Var>{smartQueueCount}</Var>)
              </T>
            </Button>
          ) : null}
          {hasManualOrder ? (
            <Button
              size="xs"
              variant="outline"
              disabled={saving}
              onClick={() => void onResetManualOrder(orderedActive)}
            >
              <ArrowUpDownIcon className="size-3" />
              <T>Auto-sort</T>
            </Button>
          ) : null}
          {orderedActive.length > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={saving}
              onClick={() => void onHoldAllQueuedTasks(orderedActive)}
            >
              <PauseCircleIcon className="size-3" />
              <T>Hold all</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant={quickAddVisible ? "secondary" : "ghost"}
            onClick={() => setShowQuickAdd((prev) => !prev)}
          >
            <PlusIcon className="size-3" />
            <T>Add from backlog</T>
          </Button>
        </div>
      </div>

      {/* Section 1: Currently Queued Tasks (Primary Focus) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-foreground">
            <T>
              Queued for Auto-Run · <Var>{orderedActive.length}</Var>
            </T>
          </h3>
          <span className="text-3xs text-muted-foreground">
            <T>Drag or use arrows to reorder · edit priority, model, effort, or prompts inline</T>
          </span>
        </div>

        {orderedActive.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border bg-background/40 py-6 text-center">
            <CheckCircle2Icon className="size-5 text-muted-foreground/70" />
            <div className="text-xs font-medium text-foreground">
              <T>No tasks currently queued</T>
            </div>
            <p className="max-w-md text-3xs text-muted-foreground">
              <T>Send staged tasks below, use Smart Queue, or queue tasks directly from the map.</T>
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {orderedActive.map((entry, index) => (
              <ExpandedQueueCard
                key={entryKey(entry)}
                entry={entry}
                index={index}
                total={orderedActive.length}
                kind="active"
                isNextUp={index === firstRunnableIndex}
                holdText={activeHoldTexts[index] ?? null}
                queuePaused={queuePrefs.paused}
                saving={saving}
                launching={launching}
                availableModels={modelPool}
                dragging={dragState?.bucket === "active" && dragState.fromIndex === index}
                dragOver={dragOver?.bucket === "active" && dragOver.index === index}
                onDragStart={() => setDragState({ bucket: "active", fromIndex: index })}
                onDragOver={(event) => {
                  if (dragState?.bucket === "active") {
                    event.preventDefault();
                    if (dragOver?.index !== index || dragOver.bucket !== "active") {
                      setDragOver({ bucket: "active", index });
                    }
                  }
                }}
                onDrop={() => handleDrop("active", index)}
                onDragEnd={() => {
                  setDragState(null);
                  setDragOver(null);
                }}
                onMoveTo={(targetIndex) =>
                  void onReorderActiveQueue(reorderQueueList(orderedActive, index, targetIndex))
                }
                onUpdateSettings={(patch) => onUpdateSettings(entry.project, entry.task, patch)}
                onHoldToStaged={() => void onHoldQueuedTask(entry.project, entry.task)}
                onRemoveFromQueue={() => void onRemoveQueuedTask(entry.project, entry.task)}
                onKickOff={() => void onKickOffTask(entry.project, entry.milestone, entry.task)}
                onStartNow={() => onStartNow(entry.project, entry.task)}
                onAskPm={() => onAskPm(entry.project, entry.task)}
                onSelectTask={() => onSelectTask(entry.project, entry.task)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Section 2: Staged Approved Queue */}
      {orderedStaged.length > 0 ? (
        <div className="space-y-2 border-t border-border/70 pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground">
              <T>
                Staged Approved · <Var>{orderedStaged.length}</Var>
              </T>
            </h3>
            <div className="flex flex-wrap items-center gap-1.5">
              {queuePrefs.paceOnly && stagedAbovePace.length < orderedStaged.length ? (
                <Button
                  size="xs"
                  variant="default"
                  disabled={saving || stagedAbovePace.length === 0}
                  onClick={() => void onSendStagedTasks(stagedAbovePace)}
                >
                  <ZapIcon className="size-3" />
                  <T>
                    Send <Var>{stagedAbovePace.length}</Var> above pace
                  </T>
                </Button>
              ) : null}
              <Button
                size="xs"
                variant={
                  queuePrefs.paceOnly && stagedAbovePace.length < orderedStaged.length
                    ? "outline"
                    : "default"
                }
                disabled={saving}
                onClick={() => void onSendStagedTasks(orderedStaged)}
              >
                <ZapIcon className="size-3" />
                <T>
                  Send all <Var>{orderedStaged.length}</Var> to queue
                </T>
              </Button>
            </div>
          </div>

          <div className="space-y-2">
            {orderedStaged.map((entry, index) => (
              <ExpandedQueueCard
                key={entryKey(entry)}
                entry={entry}
                index={index}
                total={orderedStaged.length}
                kind="staged"
                isNextUp={false}
                holdText={computeHoldText(entry)}
                queuePaused={queuePrefs.paused}
                saving={saving}
                launching={launching}
                availableModels={modelPool}
                dragging={dragState?.bucket === "staged" && dragState.fromIndex === index}
                dragOver={dragOver?.bucket === "staged" && dragOver.index === index}
                onDragStart={() => setDragState({ bucket: "staged", fromIndex: index })}
                onDragOver={(event) => {
                  if (dragState?.bucket === "staged") {
                    event.preventDefault();
                    if (dragOver?.index !== index || dragOver.bucket !== "staged") {
                      setDragOver({ bucket: "staged", index });
                    }
                  }
                }}
                onDrop={() => handleDrop("staged", index)}
                onDragEnd={() => {
                  setDragState(null);
                  setDragOver(null);
                }}
                onMoveTo={(targetIndex) =>
                  void onReorderStagedQueue(reorderQueueList(orderedStaged, index, targetIndex))
                }
                onUpdateSettings={(patch) => onUpdateSettings(entry.project, entry.task, patch)}
                onQueueNow={() => void onSendStagedTasks([entry])}
                onTriage={(decision) => void onTriageTask(entry.project, entry.task, decision)}
                onKickOff={() => void onKickOffTask(entry.project, entry.milestone, entry.task)}
                onStartNow={() => onStartNow(entry.project, entry.task)}
                onAskPm={() => onAskPm(entry.project, entry.task)}
                onSelectTask={() => onSelectTask(entry.project, entry.task)}
              />
            ))}
          </div>
        </div>
      ) : null}

      {/* Section 3: Quick Add from Ready Backlog */}
      {quickAddVisible && readyBacklogEntries.length > 0 ? (
        <div className="space-y-2 border-t border-border/70 pt-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground">
              <T>
                Quick Add from Ready Backlog · <Var>{readyBacklogEntries.length}</Var>
              </T>
            </h3>
            {orderedActive.length > 0 || orderedStaged.length > 0 ? (
              <Button size="xs" variant="ghost" onClick={() => setShowQuickAdd(false)}>
                <T>Hide</T>
              </Button>
            ) : null}
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            {readyBacklogEntries.slice(0, 10).map((entry) => {
              const { project, task } = entry;
              const spec = ROADMAP_MODELS[task.model];
              const issue = autoStartIssue(task);
              const planHold = planHoldText(planStatusOf(project, task));
              return (
                <div
                  key={entryKey(entry)}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/75 bg-background/70 px-3 py-2 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <span className="rounded bg-muted px-1.5 py-0.5 text-4xs text-muted-foreground">
                        {project.title}
                      </span>
                      <span className="font-mono text-3xs font-semibold text-muted-foreground">
                        {task.id}
                      </span>
                      <button
                        type="button"
                        onClick={() => onSelectTask(project, task)}
                        className="truncate text-left font-medium text-foreground hover:underline"
                      >
                        {task.title}
                      </button>
                    </div>
                    <div className="flex items-center gap-2 text-4xs text-muted-foreground tabular-nums">
                      <span>{m(spec.shortLabel)}</span>
                      <span>{m(roadmapEffortLabel(task.model, task.effort))}</span>
                      <span>~{task.estimatedQuotaPercent}%</span>
                      {issue ? <span className="text-warning">{issue}</span> : null}
                    </div>
                    <PlanUpdateNotice project={project} task={task} />
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={saving || launching || !!issue || !!planHold}
                      title={planHold ?? gt`Start it at once, even if the queue is paused or full`}
                      onClick={() => onStartNow(project, task)}
                    >
                      <PlayIcon className="size-3" />
                      <T>Start now</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={saving || !!issue}
                      onClick={() => void onTriageTask(project, task, "approved")}
                    >
                      <T>Stage</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={saving || !!issue}
                      onClick={() => void onSendStagedTasks([entry])}
                    >
                      <ZapIcon className="size-3" />
                      <T>Queue</T>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Section 4: Optional Active Workers Reference Strip (only when toggled) */}
      {showRunningStrip && runningEntries.length > 0 ? (
        <div className="space-y-2 border-t border-border/70 pt-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground">
              <T>
                Active Workers Now · <Var>{runningEntries.length}</Var>
              </T>
            </h3>
            <span className="text-3xs text-muted-foreground">
              <T>Running workers finish safely even when the queue is paused</T>
            </span>
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            {runningEntries.map((entry) => {
              const { project, task } = entry;
              const spec = ROADMAP_MODELS[task.model];
              const elapsed = formatElapsed(task.startedAt, now);
              const phase = phaseOf(task);
              const threadId =
                phase === "verifying" && task.reviewThreadId
                  ? task.reviewThreadId
                  : task.linkedThreadId;
              return (
                <div
                  key={entryKey(entry)}
                  className="flex items-center justify-between gap-2 rounded-lg border border-info/25 bg-info/5 px-3 py-2 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded bg-muted px-1.5 py-0.5 text-4xs text-muted-foreground">
                        {project.title}
                      </span>
                      <span className="font-mono text-3xs font-semibold text-muted-foreground">
                        {task.id}
                      </span>
                      <button
                        type="button"
                        onClick={() => onSelectTask(project, task)}
                        className="truncate text-left font-medium text-foreground hover:underline"
                      >
                        {task.title}
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-4xs text-muted-foreground tabular-nums">
                      <span className="inline-flex items-center gap-1 text-foreground">
                        <ProviderInstanceIcon
                          driverKind={spec.driverKind}
                          displayName={m(spec.shortLabel)}
                          iconClassName="size-3"
                        />
                        {m(spec.shortLabel)}
                      </span>
                      <span>{m(roadmapEffortLabel(task.model, task.effort))}</span>
                      <span className="capitalize text-info">{phase}</span>
                      {elapsed ? <span>{elapsed}</span> : null}
                    </div>
                  </div>
                  {threadId ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => openThread(project, threadId)}
                    >
                      <ArrowUpRightIcon className="size-3" />
                      <T>Open</T>
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}
