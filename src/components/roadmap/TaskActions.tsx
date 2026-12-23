import { useState } from "react";
import { T, useGT, useMessages, Var } from "./i18n";
import {
  PencilIcon,
  ClockIcon,
  PlayIcon,
  MessageSquarePlusIcon,
  Trash2Icon,
  CheckIcon,
  XIcon,
  RotateCcwIcon,
} from "lucide-react";
import { NO_VERIFIER, phaseOf, startScope } from "../../../shared/roadmap";
import { formatPrStateLabel } from "../../../shared/gitActions";
import { Button } from "./ui";
import { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem } from "./ui";
import { ProviderInstanceIcon } from "./ui";
import {
  PRIORITY_LEVELS,
  autoStartIssue,
  effortLevelsForModel,
  scheduled,
  startNowIssue,
  ROADMAP_MODELS,
  ROADMAP_MODEL_ORDER,
  roadmapEffortLabel,
  isRoadmapEffortLevel,
  isRoadmapModelKey,
  isRoadmapVerifierKey,
  normalizeEffortForModel,
  type RoadmapModelKey,
  type RoadmapTask,
  type TriageDecision,
} from "./roadmapDashboard.logic";
import {
  isResourceProfile,
  RESOURCE_PROFILE_ORDER,
  RESOURCE_PROFILE_META,
} from "./roadmapResources.logic";

export type RunSettings = Partial<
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
  >
>;
export function selectionKey(project: string, t: RoadmapTask) {
  return JSON.stringify([project, startScope(t), t.startApproval?.token]);
}

export function TaskActions({
  task: t,
  now,
  pending,
  live,
  hold,
  planHold,
  availableModels,
  update,
  triage,
  decide,
  kickOff,
  startKind,
  startNow,
  queueAgain,
  ask,
  remove,
}: {
  task: RoadmapTask;
  now: number;
  pending: boolean;
  live: boolean;
  hold: string | null;
  /** Set while the PM chat works an answer into the plan: nothing starts the task. */
  planHold: string | null;
  availableModels?: readonly RoadmapModelKey[];
  update: (patch: RunSettings) => Promise<boolean>;
  triage?: (decision: TriageDecision) => void;
  decide: (approve: boolean) => void;
  kickOff: () => void;
  startKind: "new" | "again" | null;
  startNow: () => void;
  queueAgain: () => void;
  ask: () => void;
  remove: () => void;
}) {
  const gt = useGT(),
    m = useMessages();
  const phase = phaseOf(t);
  const autoQueued = scheduled(t, now);
  const stagedApproved = phase === "approved";
  const deferred = phase === "deferred";
  const rejected = phase === "rejected";
  const editable = t.status === "todo" && !live;
  const currentPriority = Math.round(t.priority ?? 0);
  const original = t.summary || t.title;
  const saved = t.prompt || original;
  const [draft, setDraft] = useState<{ base: string; text: string } | null>(null);
  const changed = draft !== null && draft.text.trim() !== saved;
  const conflict = draft !== null && draft.base !== saved;
  const savePrompt = async () => {
    if (!draft || !editable || pending || conflict || !draft.text.trim()) return;
    if (await update({ prompt: draft.text.trim() })) setDraft(null);
  };
  const issue = autoStartIssue(t);
  const startIssue = startNowIssue(t);
  const spec = ROADMAP_MODELS[t.model];
  const modelPool =
    availableModels && availableModels.length > 0 ? availableModels : ROADMAP_MODEL_ORDER;
  const workerOptions = modelPool.includes(t.model) ? modelPool : [t.model, ...modelPool];
  const crossProviderVerifiers = modelPool.filter(
    (k) => ROADMAP_MODELS[k].instanceId !== spec.instanceId,
  );
  const sameProviderVerifiers = modelPool.filter(
    (k) => ROADMAP_MODELS[k].instanceId === spec.instanceId,
  );
  const reviewerOptions: readonly RoadmapModelKey[] = [
    ...crossProviderVerifiers,
    ...sameProviderVerifiers,
    ...(t.verifier !== NO_VERIFIER && !modelPool.includes(t.verifier) ? [t.verifier] : []),
  ];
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
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <Select
            disabled={!editable || pending}
            value={t.model}
            onValueChange={(value) => {
              if (isRoadmapModelKey(value) && value !== t.model) {
                const nextEffort = normalizeEffortForModel(value, t.effort);
                update(
                  nextEffort === t.effort ? { model: value } : { model: value, effort: nextEffort },
                );
              }
            }}
          >
            <SelectTrigger
              size="xs"
              aria-label={gt`Worker model for ${{ title: t.title }}`}
              className="w-auto min-w-0"
            >
              <SelectValue>{modelLabel(t.model)}</SelectValue>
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
            disabled={!editable || pending}
            value={t.effort}
            onValueChange={(value) => {
              if (isRoadmapEffortLevel(value)) update({ effort: value });
            }}
          >
            <SelectTrigger
              size="xs"
              aria-label={gt`Effort for ${{ title: t.title }}`}
              className="w-auto min-w-0"
            >
              <SelectValue>
                <T>
                  Effort · <Var>{m(roadmapEffortLabel(t.model, t.effort))}</Var>
                </T>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              {effortLevelsForModel(t.model).map((k) => (
                <SelectItem value={k} key={k}>
                  {m(roadmapEffortLabel(t.model, k))}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Select
            disabled={!editable || pending}
            value={t.resourceProfile}
            onValueChange={(value) => {
              if (isResourceProfile(value)) update({ resourceProfile: value });
            }}
          >
            <SelectTrigger
              size="xs"
              aria-label={gt`PC load for ${{ title: t.title }}`}
              className="w-auto min-w-0"
            >
              <SelectValue>
                <span className="inline-flex items-center gap-1">
                  <span
                    aria-hidden
                    className="size-1.5 rounded-full"
                    style={{ backgroundColor: RESOURCE_PROFILE_META[t.resourceProfile].color }}
                  />
                  {m(RESOURCE_PROFILE_META[t.resourceProfile].shortLabel)}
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
            disabled={!editable || pending}
            value={t.verifier}
            onValueChange={(value) => {
              if (isRoadmapVerifierKey(value)) update({ verifier: value });
            }}
          >
            <SelectTrigger
              size="xs"
              variant="ghost"
              aria-label={gt`Reviewer for ${{ title: t.title }}`}
              className="w-auto min-w-0"
            >
              <SelectValue>
                {t.verifier === NO_VERIFIER ? (
                  <T>Review · Self</T>
                ) : (
                  <T>
                    Review · <Var>{m(ROADMAP_MODELS[t.verifier].shortLabel)}</Var>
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
              ~<Var>{t.estimatedQuotaPercent}</Var>% quota
            </T>
          </span>
          {editable && (
            <div
              role="group"
              aria-label={gt`Priority for ${{ title: t.title }}`}
              className="inline-flex items-center rounded-md border border-border bg-background/60 p-0.5"
            >
              {PRIORITY_LEVELS.map((level) => {
                const active = Math.max(-2, Math.min(2, currentPriority)) === level.value;
                return (
                  <Button
                    key={level.value}
                    size="xs"
                    variant={active ? "secondary" : "ghost"}
                    disabled={pending}
                    onClick={() => {
                      if (!active) void update({ priority: level.value });
                    }}
                    aria-label={gt`Set priority ${{ level: level.label }} for ${{ title: t.title }}`}
                  >
                    {level.label}
                  </Button>
                );
              })}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={ask}
            aria-label={gt`Ask PM about ${{ title: t.title }}`}
            title={gt`Ask PM`}
          >
            <MessageSquarePlusIcon className="size-3.5" />
          </Button>
          {startKind === "again" && (
            <Button
              size="xs"
              variant="outline"
              disabled={pending || changed || !!startIssue}
              title={
                startIssue ??
                gt`Back into the queue with a new chat. The old chat and its branch stay as they are.`
              }
              onClick={queueAgain}
            >
              <RotateCcwIcon className="size-3" />
              <T>Queue again</T>
            </Button>
          )}
          {startKind && (
            <Button
              size="xs"
              variant="outline"
              disabled={pending || changed || !!startIssue || !!planHold}
              title={
                planHold ??
                startIssue ??
                gt`Start it at once in its own chat, even if the queue is paused or full`
              }
              onClick={startNow}
            >
              <PlayIcon className="size-3" />
              <T>Start now</T>
            </Button>
          )}
          {editable && (
            <>
              <Button
                size="xs"
                variant="ghost"
                disabled={pending}
                aria-expanded={draft !== null}
                onClick={() => setDraft(draft ? null : { base: saved, text: saved })}
              >
                <PencilIcon className="size-3" />
                <T>Edit prompt</T>
              </Button>
              {!autoQueued && !rejected && (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={pending || changed || !!planHold || !!hold}
                  title={planHold ?? hold ?? gt`Open a worker draft with these settings`}
                  onClick={kickOff}
                >
                  <PlayIcon className="size-3" />
                  <T>Kick off</T>
                </Button>
              )}
              {autoQueued ? (
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={pending}
                  title={gt`Withdraw this start before the worker launches`}
                  onClick={() => decide(false)}
                >
                  <CheckIcon className="size-3" />
                  <T>Cancel auto-start</T>
                </Button>
              ) : triage ? (
                deferred || rejected ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={pending}
                    onClick={() => triage("ready")}
                  >
                    <RotateCcwIcon className="size-3" />
                    <T>Restore</T>
                  </Button>
                ) : (
                  <>
                    <Button
                      size="xs"
                      variant={stagedApproved ? "secondary" : "default"}
                      disabled={pending || (!stagedApproved && (changed || !!issue))}
                      title={
                        stagedApproved
                          ? gt`Remove from Approved Queue`
                          : (issue ??
                            gt`Approve and stage in Approved Queue (auto-queue waits until you click Send)`)
                      }
                      onClick={() => triage(stagedApproved ? "ready" : "approved")}
                    >
                      <CheckIcon className="size-3" />
                      {stagedApproved ? <T>Approved</T> : <T>Approve</T>}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={pending}
                      onClick={() => triage("deferred")}
                    >
                      <ClockIcon className="size-3" />
                      <T>Defer</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={pending}
                      onClick={() => triage("rejected")}
                    >
                      <XIcon className="size-3" />
                      <T>Reject</T>
                    </Button>
                  </>
                )
              ) : (
                <Button
                  size="xs"
                  variant="default"
                  disabled={pending || changed || !!issue}
                  title={
                    issue ??
                    gt`Approve one start in the next 24 hours with the selected model and effort`
                  }
                  onClick={() => decide(true)}
                >
                  <ClockIcon className="size-3" />
                  <T>Auto-start</T>
                </Button>
              )}
            </>
          )}
          {!autoQueued && !live && t.phase !== "queued" && (
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={pending}
              onClick={remove}
              aria-label={gt`Delete ${{ title: t.title }}`}
            >
              <Trash2Icon className="size-3 text-muted-foreground" />
            </Button>
          )}
        </div>
      </div>
      {draft && (
        <div className="space-y-2 rounded-lg border border-border bg-background p-3">
          <label className="block space-y-1.5 text-xs font-medium">
            <T>Task prompt</T>
            <textarea
              autoFocus
              rows={5}
              value={draft.text}
              disabled={pending}
              readOnly={!editable}
              className="block w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm font-normal leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onChange={(event) => setDraft({ ...draft, text: event.target.value })}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  void savePrompt();
                }
                if (event.key === "Escape") {
                  event.stopPropagation();
                  setDraft(null);
                }
              }}
            />
          </label>
          <p className="text-xs text-muted-foreground">
            <T>Acceptance criteria, owned paths and review instructions are added automatically.</T>
          </p>
          {!editable ? (
            <p role="alert" className="text-xs">
              <T>Task already started. Copy your edits before closing.</T>
            </p>
          ) : conflict ? (
            <p role="alert" className="text-xs">
              <T>The saved prompt changed elsewhere. Copy your edits and reopen the editor.</T>
            </p>
          ) : (
            autoQueued && (
              <p className="text-xs">
                <T>
                  Auto-start can use the previous prompt until you save. Saving keeps the original
                  approval deadline.
                </T>
              </p>
            )
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="xs"
              variant="ghost"
              disabled={!editable || pending || draft.text === original}
              onClick={() => setDraft({ ...draft, text: original })}
            >
              <T>Reset to summary</T>
            </Button>
            <Button
              className="ms-auto"
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => setDraft(null)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              size="xs"
              disabled={!editable || pending || conflict || !changed || !draft.text.trim()}
              onClick={() => void savePrompt()}
            >
              <T>Save prompt</T>
            </Button>
          </div>
        </div>
      )}
      {t.pullRequest?.url?.startsWith("https://") && (
        <button
          type="button"
          className="text-xs underline text-left"
          onClick={() => void window.commandDeck.openExternalUrl(t.pullRequest!.url)}
        >
          <T>
            View {t.pullRequest.number ? `PR #${t.pullRequest.number}` : "PR"}
            {t.pullRequest.state ? ` (${formatPrStateLabel(t.pullRequest.state)})` : ""} to{" "}
            <Var>{t.pullRequest.baseBranch}</Var>
          </T>
        </button>
      )}
      {editable && (
        <div className="flex flex-wrap items-center gap-x-2 text-3xs text-muted-foreground">
          {autoQueued && (
            <span className="font-medium text-foreground">
              <T>
                Auto-start on until{" "}
                <Var>{new Date(t.startApproval!.expiresAt).toLocaleString()}</Var>
              </T>
            </span>
          )}
          {stagedApproved && (
            <span className="font-medium text-foreground">
              <T>Approved · waiting for you to send Approved Queue</T>
            </span>
          )}
          {deferred && (
            <span>
              <T>Deferred until later</T>
            </span>
          )}
          {rejected && (
            <span>
              <T>Rejected</T>
            </span>
          )}
          {!autoQueued && t.startApproval && <T>Approval expired</T>}
          {!autoQueued && !deferred && !rejected && issue ? (
            <span>{issue}</span>
          ) : (
            <span>{t.queueReason ?? hold}</span>
          )}
        </div>
      )}
    </div>
  );
}
