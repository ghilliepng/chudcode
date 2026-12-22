import { replacePm, usePmThreads, useShowPmChats } from "./pmVisibility";
import { T, useGT, useMessages, Var } from "./i18n";
import {
  ArrowUpRightIcon,
  BotIcon,
  ClipboardCheckIcon,
  EraserIcon,
  GitBranchPlusIcon,
  GaugeIcon,
  MessageCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  SaveIcon,
  SendIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useTextFieldSpeech,
} from "./speech";
import { LOCAL_ENVIRONMENT_ID, useRoadmapHost, type EnvironmentProject, type RoadmapProviderId } from "./roadmapHost";
import { Button, Select, SelectItem, SelectPopup, SelectTrigger, SelectValue, toastManager } from "./ui";
import type { BurndownSeries } from "../usage/usageBurndown.logic";
import type {
  ActivePcModeResolution,
  PcResourceSettings,
  PcLoad,
} from "./roadmapResources.logic";
import {
  PORTFOLIO_PM_SCOPE,
  roadmapEffortLabel,
  ROADMAP_MODELS,
  ROADMAP_MODEL_ORDER,
  buildPmLiveTelemetryHeader,
  buildPmRolePrompt,
  effortLevelsForModel,
  isRoadmapEffortLevel,
  isRoadmapModelKey,
  normalizeEffortForModel,
  quickActionInstruction,
  readPmEffortMap,
  readPmModelMap,
  savePmEffortMap,
  savePmModelMap,
  type PmQuickAction,
  type RoadmapEffortLevel,
  type RoadmapModelKey,
} from "./roadmapDashboard.logic";

/**
 * The fork's PM agent pane. The embedded chat is a real Chud Code session rendered with Chud's own
 * ChatCanvas (through the host's `renderSessionChat`); quick actions only stage text in its composer.
 */
export function RoadmapPmPane({
  activeProject,
  allProjects,
  paceSummary,
  pcStatus,
  pendingPrompt,
  availableModels,
  onClearPendingPrompt,
  onSyncRoadmaps,
}: {
  /** Null when viewing "All Projects" (uses Portfolio PM). */
  readonly activeProject: EnvironmentProject | null;
  readonly allProjects: readonly EnvironmentProject[];
  readonly paceSummary: readonly BurndownSeries[];
  readonly pcStatus: {
    readonly activeMode: ActivePcModeResolution;
    readonly pcLoad: PcLoad;
    readonly settings: PcResourceSettings;
  };
  readonly pendingPrompt: string | null;
  readonly availableModels?: readonly RoadmapModelKey[];
  readonly onClearPendingPrompt: () => void;
  readonly onSyncRoadmaps: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const host = useRoadmapHost();

  const [pmThreads, setPmThreads] = usePmThreads();
  const [showPm, setShowPm] = useShowPmChats();
  const [pmModels, setPmModels] =
    useState<Readonly<Record<string, RoadmapModelKey>>>(readPmModelMap);
  const [pmEfforts, setPmEfforts] =
    useState<Readonly<Record<string, RoadmapEffortLevel>>>(readPmEffortMap);
  const [initialDraft, setInitialDraft] = useState("");
  const [batchSize, setBatchSize] = useState(20);
  const [sending, setSending] = useState(false);
  const initialTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  /** Text in the embedded chat's composer (reported by ChatCanvas). */
  const [composerText, setComposerText] = useState("");
  const composerTextRef = useRef("");
  composerTextRef.current = composerText;
  const [promptInsert, setPromptInsert] = useState<{
    text: string;
    nonce: number;
    replace?: boolean;
  } | null>(null);

  const isPortfolio = activeProject === null;
  const scopeKey = isPortfolio
    ? PORTFOLIO_PM_SCOPE
    : `${activeProject.environmentId}:${activeProject.id}`;
  const modelPool =
    availableModels && availableModels.length > 0 ? availableModels : ROADMAP_MODEL_ORDER;
  const defaultPmModel: RoadmapModelKey = modelPool.includes("gemini")
    ? "gemini"
    : (modelPool[0] ?? "gemini");
  const selectedPmModel: RoadmapModelKey = pmModels[scopeKey] ?? defaultPmModel;
  const pmModelOptions = modelPool.includes(selectedPmModel)
    ? modelPool
    : [selectedPmModel, ...modelPool];
  const selectedPmEffort: RoadmapEffortLevel = normalizeEffortForModel(
    selectedPmModel,
    pmEfforts[scopeKey] ?? ROADMAP_MODELS[selectedPmModel].defaultEffort,
  );
  const hostProject = activeProject ?? allProjects[0] ?? null;
  const storedRef = pmThreads[scopeKey] ?? null;

  const threadShell =
    storedRef !== null
      ? (host.threadShells.find((s) => s.id === storedRef.threadId && !s.archived) ?? null)
      : null;
  const threadExists = storedRef !== null && threadShell !== null;
  const pmThreadIds = new Set(Object.values(pmThreads).map((ref) => ref.threadId));
  const allPmUpdatedSignature = host.threadShells
    .filter((s) => pmThreadIds.has(s.id))
    .map((s) => `${s.id}:${s.activity}:${s.updatedAt ?? ""}`)
    .toSorted()
    .join("|");

  // A new embedded chat starts with an empty composer.
  const embeddedId = threadExists ? storedRef.threadId : null;
  useEffect(() => {
    setComposerText("");
    setPromptInsert(null);
  }, [embeddedId]);

  const syncComposerSelection = (modelKey: RoadmapModelKey, effort: RoadmapEffortLevel) => {
    if (!threadExists || storedRef === null) return;
    const spec = ROADMAP_MODELS[modelKey];
    host.setSessionModel(storedRef.threadId, spec.instanceId as RoadmapProviderId, spec.model, effort);
  };

  const setSelectedPmModel = (nextModel: RoadmapModelKey) => {
    const nextMap: Record<string, RoadmapModelKey> = { ...pmModels, [scopeKey]: nextModel };
    setPmModels(nextMap);
    savePmModelMap(nextMap);
    const nextEffort = normalizeEffortForModel(nextModel, selectedPmEffort);
    if (nextEffort !== selectedPmEffort) {
      const nextEffortMap: Record<string, RoadmapEffortLevel> = {
        ...pmEfforts,
        [scopeKey]: nextEffort,
      };
      setPmEfforts(nextEffortMap);
      savePmEffortMap(nextEffortMap);
    }
    syncComposerSelection(nextModel, nextEffort);
  };

  const setSelectedPmEffort = (nextEffort: RoadmapEffortLevel) => {
    const nextMap: Record<string, RoadmapEffortLevel> = { ...pmEfforts, [scopeKey]: nextEffort };
    setPmEfforts(nextMap);
    savePmEffortMap(nextMap);
    syncComposerSelection(selectedPmModel, nextEffort);
  };

  // Auto-sync ROADMAP.json whenever ANY PM agent thread updates. Chud sessions update on every
  // streamed chunk, so the reload waits for a quiet second instead of firing per chunk.
  const lastUpdatedRef = useRef<string | null>(null);
  const syncRef = useRef(onSyncRoadmaps);
  syncRef.current = onSyncRoadmaps;
  useEffect(() => {
    if (!allPmUpdatedSignature || allPmUpdatedSignature === lastUpdatedRef.current) return;
    const first = lastUpdatedRef.current === null;
    lastUpdatedRef.current = allPmUpdatedSignature;
    if (first) return;
    const timer = window.setTimeout(() => syncRef.current(), 1000);
    return () => window.clearTimeout(timer);
  }, [allPmUpdatedSignature]);

  const sendToPm = async (userInstruction: string) => {
    if (sending || hostProject === null) return;
    setSending(true);
    try {
      const modelSpec = ROADMAP_MODELS[selectedPmModel];
      const managedProjects = isPortfolio
        ? allProjects.map((p) => ({ name: p.title, workspaceRoot: p.workspaceRoot }))
        : [{ name: hostProject.title, workspaceRoot: hostProject.workspaceRoot }];

      const pmTitle = isPortfolio ? "Portfolio PM & Auditor" : `${hostProject.title} PM & Auditor`;
      const outgoingText = buildPmRolePrompt({
        isPortfolio,
        projectName: hostProject.title,
        projectPaths: managedProjects,
        paceSummary,
        pcStatus,
        userInstruction,
      });

      const session = await host.startSession({
        projectId: hostProject.id,
        title: pmTitle,
        provider: modelSpec.instanceId as RoadmapProviderId,
        model: modelSpec.model,
        effort: selectedPmEffort,
        prompt: outgoingText,
      });

      if (session === null) {
        toastManager.add({
          type: "error",
          title: gt`Could not message PM agent`,
        });
        return;
      }

      setPmThreads(
        replacePm(pmThreads, scopeKey, {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: session.id,
          projectId: hostProject.id,
        }),
      );
    } finally {
      setSending(false);
    }
  };

  const stagePmPrompt = (instruction: string) => {
    const trimmed = instruction.trim();
    if (!trimmed) return;
    if (threadExists) {
      const existing = composerTextRef.current.trim();
      const nextText = existing
        ? `${existing}\n\n${trimmed}`
        : `${buildPmLiveTelemetryHeader({ paceSummary, pcStatus })}\n\n${trimmed}\n`;
      setPromptInsert({ text: nextText, nonce: Date.now(), replace: true });
      return;
    }
    setInitialDraft((prev) => {
      const existing = prev.trim();
      return existing ? `${existing}\n\n${trimmed}` : trimmed;
    });
  };

  const stageRef = useRef(stagePmPrompt);
  stageRef.current = stagePmPrompt;
  const clearPendingRef = useRef(onClearPendingPrompt);
  clearPendingRef.current = onClearPendingPrompt;
  // Stages a queued task question into the PM draft composer without auto-sending.
  useEffect(() => {
    if (!pendingPrompt) return;
    void Promise.resolve().then(() => {
      clearPendingRef.current();
      stageRef.current(pendingPrompt);
    });
  }, [pendingPrompt]);

  const hasDraftText = threadExists
    ? composerText.trim().length > 0
    : initialDraft.trim().length > 0;

  const clearDraftText = () => {
    if (threadExists) {
      setPromptInsert({ text: "", nonce: Date.now(), replace: true });
      return;
    }
    setInitialDraft("");
  };

  const initialSpeech = useTextFieldSpeech({
    environmentId: hostProject?.environmentId ?? LOCAL_ENVIRONMENT_ID,
    projectId: hostProject?.id ?? null,
    ownerKey: `roadmap:pm-init:${scopeKey}`,
    label: isPortfolio ? gt`Portfolio PM` : gt`${{ project: activeProject.title }} PM`,
    text: initialDraft,
    textareaRef: initialTextareaRef,
    onTextChange: setInitialDraft,
    disabled: sending || hostProject === null || threadExists,
  });

  // Never auto-send: every quick action stages text into the composer so the user confirms first.
  const handleQuickAction = (action: PmQuickAction) => {
    const label = isPortfolio ? "each registered project" : (hostProject?.title ?? "this project");
    stagePmPrompt(quickActionInstruction(action, label, batchSize));
  };

  const openInMainView = () => {
    if (!storedRef) return;
    host.openSession(storedRef.threadId);
  };

  const resetPmThread = () => {
    setPmThreads(replacePm(pmThreads, scopeKey));
  };

  const onPromptChange = useCallback((text: string) => setComposerText(text), []);

  return (
    <aside className="flex min-h-0 w-full flex-col border-t border-border bg-card/20 lg:w-[400px] lg:shrink-0 lg:border-t-0 lg:border-l xl:w-[440px]">
      {/* PM Pane Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <BotIcon className="size-4 shrink-0 text-foreground" />
          <div className="min-w-0">
            <div className="truncate text-xs font-medium text-foreground">
              {isPortfolio ? (
                <T>Portfolio PM &amp; Auditor</T>
              ) : (
                gt`${{ project: activeProject.title }} PM & Auditor`
              )}
            </div>
            <div className="truncate text-3xs text-muted-foreground">
              <T>Drafts wait for your confirmation before sending</T>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Select
            value={selectedPmModel}
            onValueChange={(value) => {
              if (isRoadmapModelKey(value)) {
                setSelectedPmModel(value);
              }
            }}
          >
            <SelectTrigger
              aria-label={gt`PM agent model`}
              size="compact"
              variant="ghost"
              className="w-auto min-w-0"
            >
              <SelectValue>{m(ROADMAP_MODELS[selectedPmModel].shortLabel)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              {pmModelOptions.map((key) => (
                <SelectItem key={key} value={key}>
                  {m(ROADMAP_MODELS[key].label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Select
            value={selectedPmEffort}
            onValueChange={(value) => {
              if (isRoadmapEffortLevel(value)) {
                setSelectedPmEffort(value);
              }
            }}
          >
            <SelectTrigger
              aria-label={gt`PM agent effort level`}
              size="compact"
              variant="ghost"
              className="w-auto min-w-0"
            >
              <SelectValue>{m(roadmapEffortLabel(selectedPmModel, selectedPmEffort))}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              {effortLevelsForModel(selectedPmModel).map((level) => (
                <SelectItem key={level} value={level}>
                  {m(roadmapEffortLabel(selectedPmModel, level))}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={onSyncRoadmaps}
            aria-label={gt`Reload ROADMAP.json from disk`}
            title={gt`Reload ROADMAP.json from disk`}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
          {threadExists ? (
            <>
              <Button
                size="icon-xs"
                variant="ghost"
                onClick={openInMainView}
                aria-label={gt`Open PM thread in full view`}
                title={gt`Open PM thread in full view`}
              >
                <ArrowUpRightIcon className="size-3.5" />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                onClick={resetPmThread}
                aria-label={gt`Start fresh PM thread`}
                title={gt`Start fresh PM thread`}
              >
                <PlusIcon className="size-3.5" />
              </Button>
            </>
          ) : null}
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-3 pt-2 text-xs">
        <label className="flex cursor-pointer items-center gap-1.5 text-muted-foreground">
          <input
            type="checkbox"
            checked={showPm}
            onChange={(event) => setShowPm(event.currentTarget.checked)}
          />
          <T>Show PM in sidebar</T>
        </label>
        <div className="flex items-center gap-1.5">
          <select
            aria-label={gt`New tasks per project`}
            className="rounded border border-input bg-background px-1 py-0.5 text-xs text-foreground"
            value={batchSize}
            onChange={(e) => setBatchSize(Number(e.currentTarget.value))}
          >
            {[5, 10, 20, 30, 50].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
          <Button
            size="xs"
            variant="outline"
            disabled={sending || !hostProject}
            onClick={() => handleQuickAction("expand")}
          >
            <T>
              Grow (<Var>{batchSize}</Var>)
            </T>
          </Button>
        </div>
      </div>

      {/* Quick Action Chips (Stage Only — Never Auto-Send) + Clear Draft */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 px-3 py-2">
        <Button
          size="xs"
          variant="secondary"
          disabled={sending || hostProject === null}
          onClick={() => handleQuickAction("discuss")}
        >
          <MessageCircleIcon className="size-3" />
          <T>Voice discuss</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={sending || hostProject === null}
          onClick={() => handleQuickAction("audit")}
        >
          <ClipboardCheckIcon className="size-3" />
          <T>Audit</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={sending || hostProject === null}
          onClick={() => handleQuickAction("split-goal")}
        >
          <GitBranchPlusIcon className="size-3" />
          <T>Split</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={sending || hostProject === null}
          onClick={() => handleQuickAction("plan-today")}
        >
          <GaugeIcon className="size-3" />
          <T>Plan today</T>
        </Button>
        {threadExists ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={sending || hostProject === null}
            onClick={() => handleQuickAction("save-memory")}
          >
            <SaveIcon className="size-3" />
            <T>Memory</T>
          </Button>
        ) : null}
        {hasDraftText ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={clearDraftText}
            className="ms-auto text-muted-foreground hover:text-foreground"
            title={gt`Clear staged text in the PM composer`}
          >
            <EraserIcon className="size-3" />
            <T>Clear text</T>
          </Button>
        ) : null}
      </div>

      {/* Embedded Chud Code chat (ChatCanvas) or Start Card */}
      {threadExists && storedRef !== null ? (
        <div className="roadmap-pm-chat flex min-h-0 flex-1 flex-col overflow-hidden">
          {host.renderSessionChat(storedRef.threadId, { promptInsert, onPromptChange })}
        </div>
      ) : (
        <div className="flex flex-1 flex-col justify-between gap-3 p-4">
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 text-center">
            <BotIcon className="size-8 text-muted-foreground/60" />
            <div className="space-y-1">
              <p className="text-xs font-medium text-foreground">
                {isPortfolio ? (
                  <T>Start your Portfolio PM &amp; Audit Agent</T>
                ) : (
                  gt`Start ${{ project: activeProject.title }} PM & Audit Agent`
                )}
              </p>
              <p className="max-w-xs text-3xs text-muted-foreground">
                <T>
                  Click a quick action above to pre-fill the prompt below, add any extra notes, and
                  send in one turn.
                </T>
              </p>
            </div>
          </div>

          <form
            onSubmit={(event) => {
              event.preventDefault();
              const text = initialDraft.trim();
              if (!text) return;
              setInitialDraft("");
              void sendToPm(text);
            }}
            className="space-y-2 rounded-xl border border-border bg-background/60 p-2.5"
          >
            <TextFieldDictationCover speech={initialSpeech} inset="flush">
              <textarea
                ref={initialTextareaRef}
                rows={4}
                value={initialDraft}
                onChange={(event) => setInitialDraft(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    event.preventDefault();
                    const text = initialDraft.trim();
                    if (!text || sending || hostProject === null) return;
                    setInitialDraft("");
                    void sendToPm(text);
                  }
                }}
                placeholder={gt`Dictate or type instructions for the PM Agent, or click Voice discuss above...`}
                className="w-full resize-none bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
              />
            </TextFieldDictationCover>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <TextFieldSpeechControls
                  speech={initialSpeech}
                  disabled={sending || hostProject === null}
                />
                <span className="text-4xs text-muted-foreground">
                  <T>Ctrl+Enter to send</T>
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                {initialDraft.trim() ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setInitialDraft("")}
                  >
                    <EraserIcon className="size-3" />
                    <T>Clear</T>
                  </Button>
                ) : null}
                <Button
                  type="submit"
                  size="xs"
                  variant="default"
                  disabled={sending || hostProject === null || !initialDraft.trim()}
                >
                  <SendIcon className="size-3" />
                  <T>Start PM thread</T>
                </Button>
              </div>
            </div>
          </form>
        </div>
      )}
    </aside>
  );
}
