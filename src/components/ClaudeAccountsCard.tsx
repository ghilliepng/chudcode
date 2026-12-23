import React, { useCallback, useEffect, useState } from 'react';
import { FolderOpen, Loader2, Plus, RefreshCw } from 'lucide-react';
import type { AppSettings, ClaudeAccountAction, ClaudeAccountView, ClaudeUsageSnapshot } from '../../shared/types';
import { formatCountdown } from '../../shared/pricing';
import { claudeUsageNote, ipcErrorText } from './hooks/useClaudeUsage';

const BTN =
  'shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.12] text-[12px] text-slate-200 disabled:opacity-50';

function statusText(a: ClaudeAccountView): string {
  if (a.removed) return `Removed · ${a.chats} chat${a.chats === 1 ? '' : 's'} still belong${a.chats === 1 ? 's' : ''} to it`;
  if (a.state === 'signed_in') return [a.email || 'Signed in', a.plan, a.orgName].filter(Boolean).join(' · ');
  if (a.state === 'signed_out') return 'Not signed in';
  if (a.state === 'error') return a.error || 'Status could not be read';
  return 'Not checked yet';
}

/** Plan limits of one account, read when asked for. */
export const ClaudeAccountLimits: React.FC<{ id: string; auto?: boolean }> = ({ id, auto }) => {
  const [data, setData] = useState<ClaudeUsageSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = useCallback(
    async (force: boolean) => {
      setLoading(true);
      try {
        setData(await window.commandDeck.getClaudeAccountUsage(id, force));
        setError(null);
      } catch (err) {
        setData(null);
        setError(ipcErrorText(err));
      } finally {
        setLoading(false);
      }
    },
    [id]
  );
  const note = claudeUsageNote(data, error);
  useEffect(() => {
    if (auto) void load(false);
  }, [auto, load]);

  return (
    <div className="space-y-1">
      {data?.limits.map((w) => {
        const reset = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
        return (
          <div key={w.id} className="flex items-center gap-2 text-[11.5px]">
            <span className="w-24 shrink-0 text-slate-400 truncate">{w.label}</span>
            <div className="flex-1 h-1.5 rounded bg-white/[0.07] overflow-hidden">
              <div
                className="h-full rounded"
                style={{
                  width: `${Math.max(1.5, w.leftPct)}%`,
                  backgroundColor: w.leftPct <= 10 ? '#ef4444' : w.leftPct <= 30 ? '#eab308' : '#22c55e',
                }}
              />
            </div>
            <span className="shrink-0 text-slate-200 tabular-nums">{w.leftPct}% left</span>
            {Number.isFinite(reset) && reset > Date.now() && (
              <span className="shrink-0 text-slate-500 tabular-nums">resets in {formatCountdown(reset)}</span>
            )}
          </div>
        );
      })}
      {note && <p className="text-[11.5px] text-amber-200/90">{note}</p>}
      {(!auto || error) && (
        <button type="button" className={BTN} disabled={loading} onClick={() => void load(true)}>
          {loading ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
          {data || error ? 'Refresh limits' : 'Show limits'}
        </button>
      )}
      {auto && loading && !data && <p className="text-[11.5px] text-slate-500">Reading limits…</p>}
    </div>
  );
};

/** Settings: the user's own Claude accounts (electron/claudeAccounts.ts). */
export const ClaudeAccountsCard: React.FC<{ settings: AppSettings }> = ({ settings }) => {
  const [accounts, setAccounts] = useState<ClaudeAccountView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; label: string } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const added = (settings.claudeAccounts || []).length > 0;

  const refresh = useCallback(async (force: boolean) => {
    setBusy(true);
    try {
      setAccounts(await window.commandDeck.listClaudeAccounts(force));
    } catch {
      setError("Claude accounts couldn't be read.");
    } finally {
      setBusy(false);
    }
  }, []);

  // With one account there is nothing to list, so no Claude process is started just for opening Settings.
  useEffect(() => {
    if (added) void refresh(false);
    else setAccounts(null);
  }, [added, refresh]);

  const act = async (action: ClaudeAccountAction, done?: string): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const res = await window.commandDeck.claudeAccountAction(action);
      setAccounts(res.accounts);
      if (res.error) setError(res.error);
      if (res.ok && done) setNote(done);
      return res.ok;
    } catch {
      setError("That didn't work. Try again.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async (existingFolder: boolean): Promise<void> => {
    if (await act({ type: 'add', label, existingFolder }, 'Account added. Sign in to it next.')) {
      setAdding(false);
      setLabel('');
    }
  };

  return (
    <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5 min-w-0">
          <div className="font-semibold text-white text-[13px]">Claude accounts</div>
          <p className="text-[11.5px] text-slate-400">
            Keep your own accounts, such as work and personal, signed in side by side. You choose the account for each new
            chat, and the chat stays on it. Chud Code never switches accounts for you, including at a usage limit.
          </p>
        </div>
        {added && (
          <button type="button" className={BTN} disabled={busy} onClick={() => void refresh(true)}>
            {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
            Check
          </button>
        )}
      </div>

      {accounts?.map((a) => (
        <div key={a.id} className="p-2.5 rounded-lg bg-white/[0.03] border border-white/[0.06] space-y-2">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              {renaming?.id === a.id ? (
                <form
                  className="flex items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void act({ type: 'rename', id: a.id, label: renaming.label }).then((ok) => ok && setRenaming(null));
                  }}
                >
                  <input
                    autoFocus
                    aria-label="Account name"
                    maxLength={40}
                    value={renaming.label}
                    onChange={(e) => setRenaming({ id: a.id, label: e.target.value })}
                    className="bg-white/[0.05] border border-white/10 rounded-md px-2 py-1 text-[12px] text-white"
                  />
                  <button type="submit" className={BTN} disabled={busy}>
                    Save
                  </button>
                  <button type="button" className={BTN} onClick={() => setRenaming(null)}>
                    Cancel
                  </button>
                </form>
              ) : (
                <div className="text-[12.5px] text-white truncate">
                  {a.label}
                  {a.isDefault && <span className="ml-2 text-[10.5px] text-slate-400">default for new chats</span>}
                </div>
              )}
              <p className="text-[11.5px] text-slate-400 break-words">{statusText(a)}</p>
              {!a.main && (
                <p className="text-[11px] text-slate-500 font-mono truncate" title={a.configDir}>
                  {a.configDir}
                </p>
              )}
            </div>
            <div className="flex flex-wrap justify-end gap-1.5">
              {a.removed ? (
                <>
                  <button type="button" className={BTN} disabled={busy} onClick={() => void act({ type: 'restore', id: a.id }, 'Account restored. Sign in to it again.')}>
                    Restore
                  </button>
                  {a.chats === 0 && (
                    <button type="button" className={BTN} disabled={busy} onClick={() => void act({ type: 'remove', id: a.id })}>
                      Forget
                    </button>
                  )}
                </>
              ) : (
                <>
                  {!a.isDefault && (
                    <button type="button" className={BTN} disabled={busy} onClick={() => void act({ type: 'set-default', id: a.id })}>
                      Use for new chats
                    </button>
                  )}
                  {!a.main && a.state !== 'signed_in' && (
                    <button
                      type="button"
                      className={BTN}
                      disabled={busy}
                      onClick={() => void act({ type: 'login', id: a.id }, "Finish signing in in the window that opened. If your browser is on another Claude account, switch it there first. Then press Check.")}
                    >
                      Sign in
                    </button>
                  )}
                  {!a.main && a.state === 'signed_in' && (
                    <button type="button" className={BTN} disabled={busy} onClick={() => void act({ type: 'logout', id: a.id }, 'Signed out.')}>
                      Sign out
                    </button>
                  )}
                  {!a.main && (
                    <button type="button" className={BTN} onClick={() => setRenaming({ id: a.id, label: a.label })}>
                      Rename
                    </button>
                  )}
                  {!a.main && (
                    <button type="button" className={BTN} disabled={busy} onClick={() => setConfirmRemove(a.id)}>
                      Remove
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
          {confirmRemove === a.id && (
            <div className="p-2 rounded-md bg-amber-500/15 border border-amber-400/30 text-[12px] text-amber-200 space-y-1.5">
              <p>
                Remove &quot;{a.label}&quot;?{' '}
                {a.chats > 0 &&
                  `Its ${a.chats} chat${a.chats === 1 ? '' : 's'} can be read but won't run until you restore it; they never move to another account. `}
                Its folder stays on disk.
              </p>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  className={BTN}
                  disabled={busy}
                  onClick={() => void act({ type: 'remove', id: a.id }, 'Account removed.').then(() => setConfirmRemove(null))}
                >
                  Remove
                </button>
                <button type="button" className={BTN} onClick={() => setConfirmRemove(null)}>
                  Keep
                </button>
              </div>
            </div>
          )}
          {a.loginChanged && (
            <div className="p-2 rounded-md bg-amber-500/15 border border-amber-400/30 text-[12px] text-amber-200 space-y-1.5">
              <p>
                This account was {a.loginChanged.from} and is now signed in as {a.loginChanged.to}. Its chats are paused until
                you confirm the new login, or sign out and back in with the old one.
              </p>
              <button type="button" className={BTN} disabled={busy} onClick={() => void act({ type: 'confirm-login', id: a.id })}>
                Use the new login
              </button>
            </div>
          )}
          {a.sameLoginAs && (
            <p className="text-[11.5px] text-amber-200/90">
              Same login as &quot;{a.sameLoginAs}&quot;, so both share one usage limit.
            </p>
          )}
          {!a.removed && a.state === 'signed_in' && !a.loginChanged && <ClaudeAccountLimits id={a.id} />}
        </div>
      ))}

      {adding ? (
        <div className="space-y-2">
          <input
            autoFocus
            aria-label="New account name"
            placeholder="Name, e.g. Work"
            maxLength={40}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className="w-full bg-white/[0.05] border border-white/10 rounded-md px-2.5 py-1.5 text-[12px] text-white placeholder:text-slate-600"
          />
          <p className="text-[11px] text-slate-500">
            The account gets its own Claude Code folder, so your settings, CLAUDE.md, skills and MCP servers from the other
            account don&apos;t apply there. Only add accounts that are yours.
          </p>
          <div className="flex flex-wrap gap-1.5">
            <button type="button" className={BTN} disabled={busy || !label.trim()} onClick={() => void add(false)}>
              <Plus className="w-3 h-3" />
              Add
            </button>
            <button type="button" className={BTN} disabled={busy || !label.trim()} onClick={() => void add(true)}>
              <FolderOpen className="w-3 h-3" />
              Use an existing Claude folder…
            </button>
            <button type="button" className={BTN} onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className={BTN} onClick={() => setAdding(true)}>
          <Plus className="w-3 h-3" />
          Add an account
        </button>
      )}
      {note && <p className="text-[11.5px] text-slate-300">{note}</p>}
      {error && <p className="text-[11.5px] text-amber-200">{error}</p>}
    </div>
  );
};
