import { useEffect } from "react";
import { createPortal } from "react-dom";
import { AlertTriangleIcon, PlayIcon } from "lucide-react";
import { T, Var } from "./i18n";
import { Button } from "./ui";

/** Asked once when "Start now" would run a task past an unfinished dependency or a clash. */
export function StartNowDialog({
  title,
  warnings,
  onCancel,
  onConfirm,
}: {
  readonly title: string;
  readonly warnings: readonly string[];
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // The task drawer behind it closes on Escape too: only this closes.
      event.stopImmediatePropagation();
      onCancel();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);
  return createPortal(
    <div className="roadmap-root fixed inset-0 z-[400] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/45 backdrop-blur-[2px]" onClick={onCancel} />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="start-now-title"
        className="relative w-full max-w-md space-y-3 rounded-xl border border-border bg-popover p-4 text-foreground shadow-2xl shadow-black/50"
      >
        <h2 id="start-now-title" className="flex items-start gap-2 text-sm font-semibold">
          <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" />
          <span>
            <T>
              Start “<Var>{title}</Var>” anyway?
            </T>
          </span>
        </h2>
        <ul className="max-h-60 list-disc space-y-1 overflow-y-auto ps-9 text-xs text-muted-foreground">
          {warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
        <div className="flex justify-end gap-2">
          <Button size="xs" variant="outline" onClick={onCancel}>
            <T>Cancel</T>
          </Button>
          <Button size="xs" autoFocus onClick={onConfirm}>
            <PlayIcon className="size-3" />
            <T>Start anyway</T>
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
