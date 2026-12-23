import React from 'react';
import { Check, UserRound } from 'lucide-react';
import type { AppSettings } from '../../shared/types';
import { MAIN_CLAUDE_ACCOUNT, activeClaudeAccounts, claudeAccountLabel, claudeAccountProblem } from '../../shared/claudeAccounts';
import { ClaudeAccountLimits } from './ClaudeAccountsCard';

interface Props {
  settings: Pick<AppSettings, 'claudeAccounts' | 'defaultClaudeAccountId'>;
  /** Account of the chat (or of the draft); undefined = this PC's login. */
  accountId: string | undefined;
  /** The chat has started: the account is shown, not changed. */
  locked: boolean;
  open: boolean;
  onToggle: () => void;
  onPick: (id: string) => void;
}

/** Composer: which Claude account the chat runs on. Not rendered while there is only one account. */
export const ClaudeAccountPicker: React.FC<Props> = ({ settings, accountId, locked, open, onToggle, onPick }) => {
  const accounts = activeClaudeAccounts(settings);
  if (accounts.length === 0 && !accountId) return null;
  const current = accountId || MAIN_CLAUDE_ACCOUNT;
  const problem = claudeAccountProblem(settings, accountId);
  const label = claudeAccountLabel(settings, accountId);
  const options = [MAIN_CLAUDE_ACCOUNT, ...accounts.map((a) => a.id)];

  return (
    <div className="relative">
      <button
        type="button"
        onClick={onToggle}
        title={problem || `Claude account: ${label}`}
        className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg transition-colors ${
          open ? 'bg-white/[0.11] text-white' : 'hover:bg-white/[0.07] text-slate-200'
        }`}
      >
        <UserRound className={`w-[15px] h-[15px] shrink-0 ${problem ? 'text-amber-300' : 'text-slate-300'}`} />
        <span className={`font-medium max-w-[130px] truncate ${problem ? 'text-amber-200' : 'text-white'}`}>{label}</span>
      </button>
      {open && (
        <div
          style={{ backgroundColor: 'color-mix(in srgb, var(--sidebar-bg) 96%, #000)' }}
          className="absolute right-0 bottom-full mb-2 w-[290px] rounded-xl border border-white/[0.14] shadow-2xl backdrop-blur-xl p-1.5 space-y-0.5 z-50"
        >
          {locked ? (
            <p className="px-2.5 py-2 text-[11.5px] text-slate-400">
              {problem || `This chat stays on ${label}. Start a new chat to use another account.`}
            </p>
          ) : (
            options.map((id) => (
              <button
                key={id}
                type="button"
                onClick={() => onPick(id)}
                className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-left text-[13px] transition-colors ${
                  id === current ? 'bg-white/[0.11] text-white' : 'text-slate-300 hover:bg-white/[0.06] hover:text-white'
                }`}
              >
                <span className="truncate">{claudeAccountLabel(settings, id)}</span>
                {id === current && <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />}
              </button>
            ))
          )}
          {!problem && (
            <div className="px-2.5 py-2 border-t border-white/[0.08]">
              <ClaudeAccountLimits key={current} id={current} auto />
            </div>
          )}
        </div>
      )}
    </div>
  );
};
