import type { EnvironmentProject } from "./roadmapHost";
import { openDecisions, type DesignDecision } from "../../../shared/roadmap";
import { T, useGT, Var } from "./i18n";
import { CheckIcon, CompassIcon, SendIcon, SparklesIcon, Undo2Icon } from "lucide-react";
import { useRef, useState } from "react";

import { cn } from "./ui";
import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useTextFieldSpeech,
} from "./speech";
import { Button } from "./ui";
import { categoryAccentColor, inferTaskCategory, type RoadmapTask } from "./roadmapDashboard.logic";

function DecisionRow({
  project,
  task,
  decision,
  onAnswer,
}: {
  readonly project: EnvironmentProject;
  readonly task: RoadmapTask;
  readonly decision: DesignDecision;
  /** `typed`: the user's own words, not one of the offered answers. */
  readonly onAnswer: (answer: string, typed: boolean) => Promise<boolean>;
}) {
  const gt = useGT();
  const [customDraft, setCustomDraft] = useState(decision.answer ?? "");
  const [showCustom, setShowCustom] = useState(!decision.options?.length);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isAnswered = Boolean(decision.answer?.trim());
  // This row's own save. Others may be running: answers don't wait for each other.
  const [saving, setSaving] = useState(false);

  const save = async (answer: string, typed: boolean) => {
    if (saving) return false;
    setSaving(true);
    try {
      return await onAnswer(answer, typed);
    } finally {
      setSaving(false);
    }
  };

  const speech = useTextFieldSpeech({
    environmentId: project.environmentId,
    projectId: project.id,
    ownerKey: `roadmap:decision:${project.id}:${task.id}:${decision.id}`,
    label: gt`Decision for ${task.id}`,
    text: customDraft,
    textareaRef,
    onTextChange: setCustomDraft,
    disabled: saving,
  });

  const submitCustom = async () => {
    const trimmed = customDraft.trim();
    if (!trimmed || saving) return;
    if (await save(trimmed, true)) {
      setShowCustom(false);
    }
  };

  return (
    <div
      className={cn(
        "space-y-2 rounded-lg border px-3 py-2.5 text-xs",
        isAnswered ? "border-border/70 bg-background/40" : "border-amber-500/35 bg-amber-500/5",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="font-medium text-foreground">{decision.question}</div>
          {decision.context ? (
            <p className="text-3xs leading-relaxed text-muted-foreground">{decision.context}</p>
          ) : null}
        </div>
        {isAnswered ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              setCustomDraft(decision.answer ?? "");
              setShowCustom(true);
            }}
          >
            <Undo2Icon className="size-3" />
            <T>Edit</T>
          </Button>
        ) : null}
      </div>

      {isAnswered && !showCustom ? (
        <div className="flex items-center gap-1.5 text-3xs text-foreground">
          <CheckIcon className="size-3 shrink-0 text-emerald-500" />
          <span className="font-medium">{decision.answer}</span>
        </div>
      ) : (
        <div className="space-y-2">
          {decision.options && decision.options.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {decision.options.map((option) => {
                const isRec =
                  decision.recommendation &&
                  option.toLowerCase().includes(decision.recommendation.toLowerCase());
                const isSelected = decision.answer === option;
                return (
                  <Button
                    key={option}
                    type="button"
                    size="xs"
                    variant={isSelected ? "default" : "outline"}
                    disabled={saving}
                    onClick={() => void save(option, false)}
                    className="h-auto py-1 text-left whitespace-normal"
                  >
                    {isRec ? <SparklesIcon className="size-3 shrink-0 text-amber-500" /> : null}
                    <span>{option}</span>
                  </Button>
                );
              })}
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setShowCustom((prev) => !prev)}
              >
                {showCustom ? <T>Hide custom</T> : <T>Custom / dictate…</T>}
              </Button>
            </div>
          ) : null}

          {decision.recommendation && !decision.options?.length ? (
            <div className="flex items-center gap-1.5 text-3xs text-muted-foreground">
              <SparklesIcon className="size-3 shrink-0 text-amber-500" />
              <span>
                <T>
                  Suggested: <Var>{decision.recommendation}</Var>
                </T>
              </span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={saving}
                onClick={() => void save(decision.recommendation!, false)}
              >
                <T>Use suggestion</T>
              </Button>
            </div>
          ) : null}

          {showCustom ? (
            <div className="space-y-1.5">
              <TextFieldDictationCover speech={speech} inset="field">
                <textarea
                  ref={textareaRef}
                  rows={2}
                  value={customDraft}
                  disabled={saving}
                  onChange={(event) => setCustomDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                      event.preventDefault();
                      void submitCustom();
                    }
                  }}
                  placeholder={gt`Dictate or type your exact decision...`}
                  className="w-full resize-y rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-ring"
                />
              </TextFieldDictationCover>
              <div className="flex items-center justify-between gap-2">
                <TextFieldSpeechControls speech={speech} disabled={saving} />
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={saving || !customDraft.trim()}
                  onClick={() => void submitCustom()}
                >
                  <SendIcon className="size-3" />
                  <T>Save decision</T>
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

/** Inline creative decisions block shown inside an expanded task card. */
export function TaskDecisionsBlock({
  project,
  task,
  onAnswerDecision,
}: {
  readonly project: EnvironmentProject;
  readonly task: RoadmapTask;
  readonly onAnswerDecision: (
    decisionId: string,
    answer: string,
    typed: boolean,
  ) => Promise<boolean>;
}) {
  const decisions = task.decisions ?? [];
  if (decisions.length === 0) return null;
  const remaining = openDecisions(task).length;

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5 text-3xs font-medium text-foreground">
        <CompassIcon className="size-3.5 text-amber-500" />
        <T>Creative Design Decisions</T>
        {remaining > 0 ? (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-4xs font-medium text-amber-600 dark:text-amber-400">
            <T>
              <Var>{remaining}</Var> awaiting you
            </T>
          </span>
        ) : (
          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-4xs font-medium text-emerald-600 dark:text-emerald-400">
            <T>Locked in</T>
          </span>
        )}
      </div>
      <div className="space-y-1.5">
        {decisions.map((decision) => (
          <DecisionRow
            key={decision.id}
            project={project}
            task={task}
            decision={decision}
            onAnswer={(answer, typed) => onAnswerDecision(decision.id, answer, typed)}
          />
        ))}
      </div>
    </div>
  );
}

export interface PendingDecisionEntry {
  readonly project: EnvironmentProject;
  readonly milestoneTitle: string;
  readonly task: RoadmapTask;
  readonly decision: DesignDecision;
}

/** Top-level inbox surfacing every unanswered creative decision across visible projects. */
export function DesignDecisionsInbox({
  entries,
  onAnswer,
  onJumpToTask,
}: {
  readonly entries: readonly PendingDecisionEntry[];
  readonly onAnswer: (
    project: EnvironmentProject,
    task: RoadmapTask,
    decisionId: string,
    answer: string,
    typed: boolean,
  ) => Promise<boolean>;
  readonly onJumpToTask: (project: EnvironmentProject, task: RoadmapTask) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  if (entries.length === 0) return null;

  return (
    <section className="space-y-2.5 rounded-xl border border-amber-500/35 bg-amber-500/5 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex items-center gap-2 text-left text-xs font-semibold text-foreground"
        >
          <CompassIcon className="size-4 text-amber-500" />
          <T>
            Creative Decisions Needed · <Var>{entries.length}</Var>
          </T>
          <span className="text-3xs font-normal text-muted-foreground">
            <T>Tasks hold until you pick direction</T>
          </span>
        </button>
        <Button type="button" size="xs" variant="ghost" onClick={() => setExpanded((p) => !p)}>
          {expanded ? <T>Collapse</T> : <T>Show</T>}
        </Button>
      </div>

      {expanded ? (
        <div className="grid gap-2 lg:grid-cols-2">
          {entries.map((entry) => {
            const category = inferTaskCategory(entry.task, entry.milestoneTitle);
            return (
              <div
                key={`${entry.project.id}:${entry.task.id}:${entry.decision.id}`}
                className="space-y-1.5 rounded-lg border border-border/70 bg-background/70 p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <button
                    type="button"
                    onClick={() => onJumpToTask(entry.project, entry.task)}
                    className="flex min-w-0 items-center gap-1.5 text-left text-3xs hover:underline"
                  >
                    <span className="font-mono font-medium text-muted-foreground">
                      {entry.task.id}
                    </span>
                    <span className="truncate font-medium text-foreground">{entry.task.title}</span>
                  </button>
                  <span
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-4xs font-medium text-muted-foreground"
                    style={{
                      backgroundColor: `color-mix(in oklab, ${categoryAccentColor(category)} 14%, transparent)`,
                    }}
                  >
                    {category}
                  </span>
                </div>
                <DecisionRow
                  project={entry.project}
                  task={entry.task}
                  decision={entry.decision}
                  onAnswer={(answer, typed) =>
                    onAnswer(entry.project, entry.task, entry.decision.id, answer, typed)
                  }
                />
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
