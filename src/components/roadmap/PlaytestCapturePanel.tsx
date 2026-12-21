import type { EnvironmentProject } from "./roadmapHost";
import { T, useGT, Var } from "./i18n";
import {
  ListPlusIcon,
  MessageCircleIcon,
  NotebookPenIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useTextFieldSpeech,
} from "./speech";
import { Button } from "./ui";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui";

const NOTES_STORAGE_PREFIX = "chudcode:playtest-notes:v1:";

function readStoredNotes(projectKey: string): string {
  try {
    return globalThis.localStorage?.getItem(NOTES_STORAGE_PREFIX + projectKey) ?? "";
  } catch {
    return "";
  }
}

function saveStoredNotes(projectKey: string, text: string): void {
  try {
    if (text.trim()) {
      globalThis.localStorage?.setItem(NOTES_STORAGE_PREFIX + projectKey, text);
    } else {
      globalThis.localStorage?.removeItem(NOTES_STORAGE_PREFIX + projectKey);
    }
  } catch {
    // Ignore storage errors.
  }
}

export function PlaytestCapturePanel({
  projects,
  activeProject,
  onSelectProject,
  onCreateTasks,
  onStartVoiceDiscussion,
  onClose,
}: {
  readonly projects: readonly EnvironmentProject[];
  readonly activeProject: EnvironmentProject;
  readonly onSelectProject: (projectKey: string) => void;
  readonly onCreateTasks: (input: {
    readonly project: EnvironmentProject;
    readonly notes: string;
    readonly autoApproveUnambiguous: boolean;
  }) => void;
  readonly onStartVoiceDiscussion: (input: {
    readonly project: EnvironmentProject;
    readonly seedNotes: string;
  }) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const projectKey = `${activeProject.environmentId}:${activeProject.id}`;
  const [notesByProject, setNotesByProject] = useState<Readonly<Record<string, string>>>(() => ({
    [projectKey]: readStoredNotes(projectKey),
  }));
  const [autoApprove, setAutoApprove] = useState(true);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const notes = notesByProject[projectKey] ?? readStoredNotes(projectKey);

  const setNotes = (next: string) => {
    setNotesByProject((prev) => ({ ...prev, [projectKey]: next }));
    saveStoredNotes(projectKey, next);
  };

  const appendTimestampBullet = () => {
    const stamp = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const prefix = notes.trim().length > 0 ? `${notes.trimEnd()}\n- [${stamp}] ` : `- [${stamp}] `;
    setNotes(prefix);
    window.requestAnimationFrame(() => {
      const field = textareaRef.current;
      if (!field) return;
      field.focus();
      field.setSelectionRange(prefix.length, prefix.length);
    });
  };

  const speech = useTextFieldSpeech({
    environmentId: activeProject.environmentId,
    projectId: activeProject.id,
    ownerKey: `roadmap:playtest:${projectKey}`,
    label: gt`Session notes (${{ project: activeProject.title }})`,
    text: notes,
    textareaRef,
    onTextChange: setNotes,
  });

  const handleSubmit = () => {
    const trimmed = notes.trim();
    if (!trimmed) return;
    onCreateTasks({
      project: activeProject,
      notes: trimmed,
      autoApproveUnambiguous: autoApprove,
    });
  };

  const handleDiscuss = () => {
    onStartVoiceDiscussion({
      project: activeProject,
      seedNotes: notes.trim(),
    });
  };

  const lineCount = notes
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean).length;

  return (
    <section className="space-y-2.5 rounded-xl border border-foreground/20 bg-card/50 p-3.5 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <NotebookPenIcon className="size-4 text-foreground" />
          <div className="text-xs font-semibold text-foreground">
            <T>Session Notes</T>
          </div>
          <span className="text-3xs text-muted-foreground">
            <T>Dictate observations while testing · turn them into tasks &amp; decisions</T>
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {projects.length > 1 ? (
            <Select
              value={projectKey}
              onValueChange={(value) => {
                if (value) onSelectProject(value);
              }}
            >
              <SelectTrigger size="xs" variant="default" className="w-auto min-w-0">
                <SelectValue>{activeProject.title}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {projects.map((p) => {
                  const key = `${p.environmentId}:${p.id}`;
                  return (
                    <SelectItem key={key} value={key}>
                      {p.title}
                    </SelectItem>
                  );
                })}
              </SelectPopup>
            </Select>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={appendTimestampBullet}
            title={gt`Add a timestamped bullet for the next observation`}
          >
            <PlusIcon className="size-3" />
            <T>Timestamp</T>
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            onClick={onClose}
            aria-label={gt`Close session notes`}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      <TextFieldDictationCover speech={speech} inset="field">
        <textarea
          ref={textareaRef}
          rows={4}
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              handleSubmit();
            }
          }}
          placeholder={gt`Hit the mic to dictate while testing ${{ project: activeProject.title }} - e.g. "Checkout validation message flickers on submit, sidebar collapse feels smooth, maybe add a keyboard shortcut for quick search..."`}
          className="w-full resize-y rounded-lg border border-border bg-background/80 px-3 py-2 text-xs leading-relaxed text-foreground outline-none focus:border-ring"
        />
      </TextFieldDictationCover>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1">
            <TextFieldSpeechControls speech={speech} />
            <span className="text-3xs text-muted-foreground">
              <T>Click mic to dictate</T>
            </span>
          </div>

          <label className="flex cursor-pointer items-center gap-1.5 text-3xs text-muted-foreground">
            <input
              type="checkbox"
              checked={autoApprove}
              onChange={(event) => setAutoApprove(event.target.checked)}
              className="size-3.5 accent-foreground"
            />
            <T>Auto-approve unambiguous fixes</T>
          </label>

          {lineCount > 0 ? (
            <span className="text-3xs text-muted-foreground tabular-nums">
              <T>
                <Var>{lineCount}</Var> note lines saved
              </T>
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {notes.trim() ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setNotes("")}
              aria-label={gt`Clear session notes`}
            >
              <Trash2Icon className="size-3" />
              <T>Clear text</T>
            </Button>
          ) : null}
          <Button type="button" size="xs" variant="outline" onClick={handleDiscuss}>
            <MessageCircleIcon className="size-3" />
            <T>Draft discussion</T>
          </Button>
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={!notes.trim()}
            onClick={handleSubmit}
          >
            <ListPlusIcon className="size-3" />
            <T>Draft tasks in PM</T>
          </Button>
        </div>
      </div>
    </section>
  );
}
