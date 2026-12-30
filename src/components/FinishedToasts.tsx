import React from 'react';
import { AlertTriangle, CheckCircle2, MessageCircleQuestion, X } from 'lucide-react';
import type { Project, Session } from '../../shared/types';
import { getProjectDisplayName } from '../../shared/projectName';

/** How a chat's turn ended, as shown on its toast. */
export type FinishedToastKind = 'finished' | 'needs_input' | 'error';

export interface FinishedToastItem {
  sessionId: string;
  kind: FinishedToastKind;
  at: number;
}

/** Most toasts shown at once; older ones are counted in the "more" line. */
export const MAX_VISIBLE_FINISHED_TOASTS = 4;

const KIND_STYLE: Record<FinishedToastKind, { label: string; ring: string; icon: React.ReactNode }> = {
  finished: {
    label: 'Finished',
    ring: 'border-emerald-400/30 bg-emerald-500/15',
    icon: <CheckCircle2 className="h-4 w-4 text-emerald-300" />,
  },
  needs_input: {
    label: 'Waiting for you',
    ring: 'border-amber-400/30 bg-amber-500/15',
    icon: <MessageCircleQuestion className="h-4 w-4 text-amber-300" />,
  },
  error: {
    label: 'Stopped with an error',
    ring: 'border-rose-400/30 bg-rose-500/15',
    icon: <AlertTriangle className="h-4 w-4 text-rose-300" />,
  },
};

/** One line from the chat's last reply, with Markdown marks taken out. */
function replySnippet(session: Session): string {
  const lastAssistant = [...session.messages].reverse().find((m) => m.role === 'assistant');
  const raw =
    lastAssistant?.content ||
    (session.lastMessagePreview?.role === 'assistant' ? session.lastMessagePreview.content : '') ||
    session.lastAssistantPreview ||
    '';
  const text = raw
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/[`*_#>]+/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 140 ? `${text.slice(0, 139)}…` : text;
}

function timeAgo(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}

/**
 * In-app cards for chats that finished while another chat was open (so a chat far down the
 * sidebar can't finish unnoticed). Clicking a card opens the chat; cards stay until opened or closed.
 */
export const FinishedToasts = React.memo(function FinishedToasts({
  toasts,
  sessions,
  projects,
  onOpen,
  onDismiss,
  onDismissAll,
}: {
  toasts: FinishedToastItem[];
  sessions: Session[];
  projects: Project[];
  onOpen: (sessionId: string) => void;
  onDismiss: (sessionId: string) => void;
  onDismissAll: () => void;
}) {
  // Re-render every 30 s so "x min ago" stays right while cards sit there.
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (toasts.length === 0) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, [toasts.length]);

  const rows = toasts
    .map((t) => ({ t, s: sessions.find((x) => x.id === t.sessionId) }))
    .filter((r): r is { t: FinishedToastItem; s: Session } => Boolean(r.s) && r.s!.status !== 'running');
  if (rows.length === 0) return null;
  const shown = rows.slice(-MAX_VISIBLE_FINISHED_TOASTS).reverse(); // newest on top
  const hidden = rows.length - shown.length;

  return (
    <div
      className="fixed top-12 right-4 z-[140] flex w-[340px] max-w-[92vw] flex-col gap-2"
      role="region"
      aria-label="Finished chats"
    >
      {shown.map(({ t, s }) => {
        const style = KIND_STYLE[t.kind];
        const project = projects.find((p) => p.id === s.projectId);
        const snippet = replySnippet(s);
        return (
          <div
            key={t.sessionId}
            className="group relative rounded-2xl border border-white/[0.12] bg-card/95 shadow-2xl backdrop-blur-md transition-colors hover:border-white/[0.22]"
          >
            <button
              type="button"
              onClick={() => onOpen(t.sessionId)}
              className="flex w-full items-start gap-2.5 p-3 pr-8 text-left"
              title="Open this chat"
            >
              <div className={`mt-0.5 shrink-0 rounded-xl border p-1.5 ${style.ring}`}>{style.icon}</div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">
                  <span>{style.label}</span>
                  <span className="font-normal normal-case tracking-normal text-slate-600">· {timeAgo(t.at, now)}</span>
                </div>
                <div className="truncate text-[13px] font-semibold leading-snug text-white">{s.title || 'Untitled chat'}</div>
                {project ? <div className="truncate text-[11px] text-slate-400">{getProjectDisplayName(project)}</div> : null}
                {snippet ? (
                  <p className="mt-1 line-clamp-2 text-[11.5px] leading-snug text-slate-300">{snippet}</p>
                ) : null}
              </div>
            </button>
            <button
              type="button"
              onClick={() => onDismiss(t.sessionId)}
              className="absolute right-2 top-2 rounded-md p-1 text-slate-500 hover:bg-white/[0.08] hover:text-slate-200"
              title="Dismiss"
              aria-label={`Dismiss ${s.title || 'chat'}`}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
      {hidden > 0 || shown.length > 1 ? (
        <div className="flex items-center justify-end gap-3 px-1 text-[11px] text-slate-400">
          {hidden > 0 ? <span>+{hidden} more finished</span> : null}
          <button type="button" onClick={onDismissAll} className="hover:text-slate-200 underline-offset-2 hover:underline">
            Dismiss all
          </button>
        </div>
      ) : null}
    </div>
  );
});
