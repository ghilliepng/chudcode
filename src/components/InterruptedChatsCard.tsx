import React, { useEffect, useState } from 'react';
import { RotateCw, X } from 'lucide-react';
import type { InterruptedChats, Project } from '../../shared/types';
import { getProjectDisplayName } from '../../shared/projectName';

const count = (n: number) => (n === 1 ? '1 chat' : `${n} chats`);

/**
 * After a restart: the main chats it cut off. They resume on their own (electron/restartResume.ts), and
 * this shows it happening and can cancel. After a crash, or when one fails, it waits for a click instead.
 */
export const InterruptedChatsCard: React.FC<{
  projects: readonly Project[];
  onOpenSession: (sessionId: string) => void;
}> = ({ projects, onOpenSession }) => {
  const [{ chats, auto }, setState] = useState<InterruptedChats>({ chats: [], auto: false });

  useEffect(() => {
    let mounted = true;
    const unsub = window.commandDeck.onStreamEvent((ev) => {
      if (ev.type === 'interrupted-chats' && ev.interruptedChats) setState(ev.interruptedChats);
    });
    void window.commandDeck
      .getInterruptedChats()
      .then((state) => mounted && setState(state))
      .catch(() => {});
    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  if (chats.length === 0) return null;

  const resume = (ids: string[]) => void window.commandDeck.resumeInterruptedChats(ids).catch(() => {});
  const dismiss = (ids: string[]) => void window.commandDeck.dismissInterruptedChats(ids).catch(() => {});
  const waiting = chats.filter((c) => !c.resuming).map((c) => c.sessionId);
  const failed = chats.some((c) => c.error);
  const title = auto
    ? `Resuming ${count(chats.length)} in a few seconds`
    : waiting.length === 0
      ? `Resuming ${count(chats.length)}…`
      : failed
        ? `Couldn't resume ${count(waiting.length)}`
        : `${count(chats.length)} ${chats.length === 1 ? 'was' : 'were'} working when Chud Code crashed`;

  return (
    <div
      className="fixed left-1/2 top-12 z-[140] flex w-[420px] max-w-[92vw] -translate-x-1/2 flex-col gap-3 rounded-2xl border border-white/[0.12] bg-card/95 p-4 shadow-2xl backdrop-blur-md"
      role="region"
      aria-label="Chats cut off by the restart"
    >
      <div className="text-[13.5px] font-semibold text-white">{title}</div>
      <ul className="-mx-1 max-h-[45vh] overflow-y-auto">
        {chats.map((c) => {
          const proj = projects.find((p) => p.id === c.projectId);
          const project = proj ? getProjectDisplayName(proj) : undefined;
          const subs = c.subSessions.length;
          const detail = [project, subs ? `${subs} sub-session${subs === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
          return (
            <li key={c.sessionId} className="flex items-center gap-1 rounded-lg px-1 py-1 hover:bg-white/[0.05]">
              <button
                type="button"
                onClick={() => onOpenSession(c.sessionId)}
                className="min-w-0 flex-1 text-left"
                title={subs ? `Open this chat. Sub-sessions cut off: ${c.subSessions.join(', ')}` : 'Open this chat'}
              >
                <div className="truncate text-[12.5px] text-slate-100">{c.title || 'Untitled chat'}</div>
                {c.error ? (
                  <div className="text-[11px] text-rose-300">{c.error}</div>
                ) : detail ? (
                  <div className="truncate text-[11px] text-slate-400">{detail}</div>
                ) : null}
              </button>
              {c.resuming ? (
                <span className="shrink-0 px-2 text-[11.5px] text-slate-400">Resuming…</span>
              ) : (
                <button
                  type="button"
                  onClick={() => dismiss([c.sessionId])}
                  className="shrink-0 rounded-md p-1 text-slate-500 hover:bg-white/[0.08] hover:text-slate-200"
                  title="Leave this chat stopped"
                  aria-label={`Leave ${c.title || 'chat'} stopped`}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {waiting.length > 0 ? (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => dismiss(waiting)}
            className="flex-1 rounded-xl bg-white/[0.06] py-2 text-[12.5px] text-slate-200 hover:bg-white/[0.12]"
          >
            {auto ? "Don't resume" : 'Dismiss'}
          </button>
          {auto ? null : (
            <button
              type="button"
              onClick={() => resume(waiting)}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-brand-400/40 bg-brand-500/25 py-2 text-[12.5px] font-semibold text-brand-100 hover:bg-brand-500/35"
            >
              <RotateCw className="h-3.5 w-3.5" />
              {failed ? 'Try again' : waiting.length === 1 ? 'Resume' : 'Resume all'}
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
};
