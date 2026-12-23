import React, { useEffect, useState } from 'react';
import { ArrowRight, GitBranch, ShieldQuestion } from 'lucide-react';
import type { SessionApprovalRequest } from '../../shared/types';

interface Props {
  /** Open a session in the main view (the caller or the target). */
  onOpenSession?: (sessionId: string) => void;
  /** Optional filter: only show approvals whose caller or target matches one of these session ids. */
  onlySessionIds?: ReadonlySet<string>;
}

const KIND_LABEL: Record<SessionApprovalRequest['kind'], string> = {
  set_model: 'Model change',
  set_effort: 'Effort change',
  set_permission_mode: 'Permission mode',
  archive: 'Archive session',
  unarchive: 'Restore session',
  delete: 'Delete sessions',
  clear: 'Clear conversation',
  stop: 'Stop turn',
  offer: 'New session?',
  proposal: 'Proposed session',
};

/**
 * Approval cards for session tools (set_session_model, archive_session, start_session offers …).
 * The asking Claude session waits on the tool call until the user answers here.
 */
export const SessionApprovalCard: React.FC<Props> = ({ onOpenSession, onlySessionIds }) => {
  const [items, setItems] = useState<SessionApprovalRequest[]>([]);
  const [busy, setBusy] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let mounted = true;
    void window.commandDeck
      .getSessionApprovals()
      .then((list) => {
        if (mounted) setItems(list || []);
      })
      .catch(() => {});
    const unsub = window.commandDeck.onStreamEvent((ev) => {
      if (ev.type === 'session-approval-requested' && ev.sessionApproval) {
        const req = ev.sessionApproval;
        setItems((prev) => (prev.some((p) => p.id === req.id) ? prev : [...prev, req]));
      } else if (ev.type === 'session-approval-resolved' && ev.sessionApprovalId) {
        const id = ev.sessionApprovalId;
        setItems((prev) => prev.filter((p) => p.id !== id));
      }
    });
    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  const visibleItems = onlySessionIds
    ? items.filter(
        (req) =>
          onlySessionIds.has(req.fromSessionId) ||
          req.targetSessionIds.some((tid) => onlySessionIds.has(tid))
      )
    : items;

  if (visibleItems.length === 0) return null;

  const respond = async (id: string, approve: boolean) => {
    setBusy((b) => ({ ...b, [id]: true }));
    try {
      await window.commandDeck.respondSessionApproval(id, approve);
      setItems((prev) => prev.filter((p) => p.id !== id));
    } finally {
      setBusy((b) => {
        const next = { ...b };
        delete next[id];
        return next;
      });
    }
  };

  return (
    <div className="fixed bottom-4 right-4 z-[150] flex w-[380px] max-w-[92vw] flex-col gap-2.5">
      {visibleItems.slice(-4).map((req) => {
        const danger = req.kind === 'delete' || req.kind === 'clear';
        return (
          <div
            key={req.id}
            className="rounded-2xl border border-white/[0.12] bg-card/95 p-4 shadow-2xl backdrop-blur-md space-y-3"
          >
            <div className="flex items-start gap-2.5">
              <div
                className={`mt-0.5 rounded-xl border p-1.5 ${
                  danger ? 'border-rose-400/30 bg-rose-500/15' : 'border-brand-400/30 bg-brand-500/15'
                }`}
              >
                {req.kind === 'offer' || req.kind === 'proposal' ? (
                  <GitBranch className="h-4 w-4 text-brand-300" />
                ) : (
                  <ShieldQuestion className={`h-4 w-4 ${danger ? 'text-rose-300' : 'text-brand-300'}`} />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">
                  {KIND_LABEL[req.kind] || 'Approval'}
                </div>
                <div className="text-[13.5px] font-semibold leading-snug text-white break-words">{req.title}</div>
                <button
                  type="button"
                  onClick={() => onOpenSession?.(req.fromSessionId)}
                  className="mt-0.5 max-w-full truncate text-left text-[11.5px] text-slate-400 hover:text-slate-200"
                  title="Open the session that asked"
                >
                  Asked by “{req.fromTitle}”
                </button>
              </div>
            </div>

            {req.currentValue || req.requestedValue ? (
              <div className="flex items-center gap-2 rounded-xl border border-white/[0.08] bg-black/30 px-3 py-2 font-mono text-[12px]">
                <span className="truncate text-slate-400">{req.currentValue || '—'}</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                <span className="truncate font-semibold text-white">{req.requestedValue || '—'}</span>
              </div>
            ) : null}

            {req.targetTitles.length > 1 ? (
              <ul className="max-h-28 overflow-y-auto rounded-xl border border-white/[0.08] bg-black/30 px-3 py-2 text-[12px] text-slate-300 space-y-0.5">
                {req.targetTitles.map((t, i) => (
                  <li key={`${req.id}-${i}`} className="truncate">
                    • {t}
                  </li>
                ))}
              </ul>
            ) : null}

            {req.detail ? (
              <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-[12px] leading-relaxed text-slate-300">
                {req.detail}
              </p>
            ) : null}
            {req.reason ? (
              <p className="text-[12px] text-slate-400">
                <span className="text-slate-500">Reason:</span> {req.reason}
              </p>
            ) : null}

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!!busy[req.id]}
                onClick={() => void respond(req.id, false)}
                className="flex-1 rounded-xl bg-white/[0.06] py-2 text-[12.5px] text-slate-200 hover:bg-white/[0.12] disabled:opacity-50"
              >
                {req.denyLabel}
              </button>
              <button
                type="button"
                disabled={!!busy[req.id]}
                onClick={() => void respond(req.id, true)}
                className={`flex-1 rounded-xl border py-2 text-[12.5px] font-semibold disabled:opacity-50 ${
                  danger
                    ? 'border-rose-400/40 bg-rose-500/25 text-rose-100 hover:bg-rose-500/35'
                    : 'border-brand-400/40 bg-brand-500/25 text-brand-100 hover:bg-brand-500/35'
                }`}
              >
                {req.approveLabel}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
};
