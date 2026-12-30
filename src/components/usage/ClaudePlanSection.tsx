import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import {
  CLAUDE_RESET_HELP_URL,
  canConfirmClaudeReset,
  claudeResetAvailability,
  claudeResetOutcome,
  claudeResetView,
  type ClaudePlanSnapshot,
} from '../../../shared/claudePlan';
import type { ClaudeUsageSnapshot } from '../../../shared/types';
import { refreshClaudePlan, useClaudePlan } from '../hooks/useClaudePlan';
import { ipcErrorText } from '../hooks/useClaudeUsage';
import { scheduleAfterPaint } from '../../utils/afterPaint';

const BUTTON =
  'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/[0.08] hover:bg-white/[0.14] text-[11.5px] text-slate-200 border border-white/[0.1] disabled:opacity-50 disabled:hover:bg-white/[0.08]';

/** The confirmation step. Nothing is preselected: the user picks the account, then opens the page. */
export const ClaudeResetConfirm: React.FC<{
  plan: ClaudePlanSnapshot;
  selected: string | null;
  busy: boolean;
  onSelect: (accountKey: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}> = ({ plan, selected, busy, onSelect, onCancel, onConfirm }) => (
  <div className="rounded-lg bg-black/25 border border-white/[0.08] p-3 space-y-2.5 text-[12px] text-slate-300">
    <div className="font-semibold text-white">Which account is the reset for?</div>
    <label className="flex items-center gap-2">
      <input
        type="radio"
        name="claude-reset-account"
        checked={selected !== null && selected === plan.accountKey}
        onChange={() => plan.accountKey && onSelect(plan.accountKey)}
      />
      <span className="truncate">
        {plan.accountName ?? 'Signed-in account'} · {plan.label}
      </span>
    </label>
    <p className="text-slate-400">
      Claude’s usage page opens in your browser. Make sure it’s signed in to this same account. If you have a
      reset, it’s under “Limit resets”, and Claude asks you to confirm there. A used reset can’t be undone. Chud
      Code doesn’t use it for you.
    </p>
    <div className="flex items-center gap-2">
      <button
        type="button"
        className={BUTTON}
        disabled={busy || !canConfirmClaudeReset(plan, selected)}
        onClick={onConfirm}
      >
        {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <ExternalLink className="w-3 h-3" />}
        Open Claude’s usage page
      </button>
      <button type="button" className={BUTTON} disabled={busy} onClick={onCancel}>
        Cancel
      </button>
    </div>
  </div>
);

/** Plan and limit resets for the signed-in Claude account (Usage & Limits → Limits). */
export const ClaudePlanSection: React.FC<{
  hasLimits: boolean;
  /** Why the limits are missing or not current. */
  limitsNote?: string | null;
  /** Called after a fresh reading, so the bars below update too. */
  onUsageRefreshed: () => void;
}> = ({ hasLimits, limitsNote, onUsageRefreshed }) => {
  const plan = useClaudePlan();
  const [confirming, setConfirming] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  /** Set once the page was opened; `before` is the live reading from just before, if there was one. */
  const [handover, setHandover] = useState<{ before: ClaudeUsageSnapshot | null } | null>(null);
  const autoChecked = useRef(false);

  const checkAgain = useCallback(async () => {
    setBusy(true);
    try {
      const [after] = await Promise.all([window.commandDeck.refreshClaudeUsage(), refreshClaudePlan(true)]);
      setMessage(handover ? claudeResetOutcome(handover.before, after, Date.now()) : null);
      onUsageRefreshed();
    } catch (err) {
      setMessage(`Couldn’t refresh your limits: ${ipcErrorText(err)}`);
    } finally {
      setBusy(false);
    }
  }, [handover, onUsageRefreshed]);

  // Coming back from the browser: read the real limits once by itself, then only on request.
  useEffect(() => {
    if (!handover || autoChecked.current) return;
    let cancelDeferred: (() => void) | null = null;
    const onFocus = () => {
      if (autoChecked.current) return;
      autoChecked.current = true;
      cancelDeferred?.();
      cancelDeferred = scheduleAfterPaint(() => {
        cancelDeferred = null;
        void checkAgain();
      }, 80);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      cancelDeferred?.();
      window.removeEventListener('focus', onFocus);
    };
  }, [handover, checkAgain]);

  if (!plan) return <div className="text-[12px] text-slate-400">Checking your Claude plan…</div>;

  const reset = claudeResetView(claudeResetAvailability(plan));
  const details = [
    plan.accountName,
    plan.stale ? `Last known, checked ${new Date(plan.fetchedAt).toLocaleString()}` : null,
    plan.status === 'unknown' ? 'Claude Code didn’t report a plan for this account' : null,
  ].filter(Boolean);

  const close = () => {
    setConfirming(false);
    setSelected(null);
  };

  const confirm = async () => {
    if (!selected) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await window.commandDeck.openClaudeResetPage({ accountKey: selected, confirmed: true });
      if (res.ok) {
        autoChecked.current = false;
        setHandover({ before: res.before });
        setMessage('Opened Claude’s usage page. Your limits refresh when you come back here.');
      } else {
        setMessage(res.error);
        void refreshClaudePlan();
      }
    } catch (err) {
      setMessage(ipcErrorText(err));
    } finally {
      close();
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl bg-card border border-white/[0.08] px-5 py-4 space-y-2.5 text-[12px]">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[13.5px] text-white font-semibold">{plan.label}</div>
          {details.length > 0 && <div className="text-slate-400 truncate">{details.join(' · ')}</div>}
        </div>
        <button type="button" className={`${BUTTON} shrink-0`} disabled={busy} onClick={() => void checkAgain()}>
          <RefreshCw className={`w-3 h-3 ${busy ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {limitsNote && <p className="text-amber-200/90">{limitsNote}</p>}
      {!hasLimits && (
        <p className="text-slate-400">No limits from Claude right now, so no percentages are shown.</p>
      )}

      <div className="flex items-start justify-between gap-3">
        <p className="text-slate-400">
          {reset.text}{' '}
          <button
            type="button"
            className="underline hover:text-white"
            onClick={() => void window.commandDeck.openExternalUrl(CLAUDE_RESET_HELP_URL)}
          >
            About limit resets
          </button>
        </p>
        {reset.canOpen && !confirming && (
          <button
            type="button"
            className={`${BUTTON} shrink-0`}
            disabled={busy || plan.stale}
            onClick={() => setConfirming(true)}
          >
            Check or use a reset…
          </button>
        )}
      </div>

      {confirming && reset.canOpen && (
        <ClaudeResetConfirm
          plan={plan}
          selected={selected}
          busy={busy}
          onSelect={setSelected}
          onCancel={close}
          onConfirm={() => void confirm()}
        />
      )}

      {message && (
        <p className="text-slate-200" role="status">
          {message}
        </p>
      )}
    </div>
  );
};
