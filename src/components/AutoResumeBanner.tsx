import React, { useEffect, useState } from 'react';
import { Clock, Loader2 } from 'lucide-react';
import type { Session } from '../../shared/types';
import { autoResumeLabel } from '../../shared/autoResume';

/** "Auto-resuming at 15:02 (in 1h 12m)" with Resume now / Cancel. Renders nothing otherwise. */
export const AutoResumeBanner: React.FC<{ session: Session }> = ({ session }) => {
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = session.autoResume;

  useEffect(() => {
    setNow(Date.now());
    setError(null);
    if (!state?.at) return;
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [session.id, state?.at, state?.gaveUp]);

  const label = autoResumeLabel(state, now);
  if (!label) return null;

  const resume = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await window.commandDeck.resumeSessionNow(session.id);
      if (!res.ok) setError(res.error || "Couldn't resume.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="my-4 p-3.5 rounded-xl bg-amber-500/10 border border-amber-400/30 space-y-1.5">
      <div className="flex flex-wrap items-center gap-2.5">
        <Clock className="w-4 h-4 text-amber-400 shrink-0" />
        <span className="flex-1 min-w-0 text-[13.5px] font-semibold text-amber-100">{label}</span>
        <button
          type="button"
          disabled={busy}
          onClick={() => void resume()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-400/20 hover:bg-amber-400/30 border border-amber-300/35 text-[12.5px] font-medium text-white transition-colors disabled:opacity-50"
        >
          {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          <span>Resume now</span>
        </button>
        <button
          type="button"
          onClick={() => void window.commandDeck.cancelAutoResume(session.id)}
          className="px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 text-[12.5px] text-slate-200 transition-colors"
        >
          {state?.gaveUp ? 'Dismiss' : 'Cancel'}
        </button>
      </div>
      {error && <div className="pl-6 text-[12.5px] text-rose-200">{error}</div>}
    </div>
  );
};
