import React from 'react';
import { Loader2, ShieldCheck } from 'lucide-react';

export type PairPhase = 'idle' | 'working' | 'code' | 'error';

interface Props {
  pcName: string;
  phase: PairPhase;
  code: string | null;
  error: string | null;
  onPair: () => void;
  onCancel: () => void;
  onSwitchPc?: () => void;
}

export const PairScreen: React.FC<Props> = ({ pcName, phase, code, error, onPair, onCancel, onSwitchPc }) => (
  <div className="min-h-[100dvh] flex flex-col items-center justify-center p-6 safe-top safe-bottom bg-[#0e1015]">
    <div className="w-full max-w-[380px] rounded-2xl border border-white/[0.1] bg-[#141824] p-6 shadow-2xl space-y-5">
      <div className="flex flex-col items-center text-center space-y-2">
        <div className="p-2.5 rounded-xl bg-emerald-500/15 border border-emerald-400/30">
          <ShieldCheck className="w-6 h-6 text-emerald-300" />
        </div>
        <h1 className="text-[19px] font-semibold text-white">Pair with {pcName}</h1>
        <p className="text-[13px] text-slate-400 leading-relaxed">
          One-time setup. Your phone and PC create a shared key that never leaves the two devices, so
          everything between them is end-to-end encrypted.
        </p>
      </div>

      {error && (
        <div className="rounded-xl bg-rose-500/10 border border-rose-400/30 px-3 py-2.5 text-[12.5px] text-rose-200">
          {error}
        </div>
      )}

      {phase === 'code' && code ? (
        <div className="space-y-3">
          <div className="rounded-xl bg-black/40 border border-white/[0.1] py-4 text-center">
            <div className="text-[11px] uppercase tracking-wider text-slate-500 mb-1">Pairing code</div>
            <div className="text-[34px] font-mono font-semibold tracking-[0.12em] text-white">{code}</div>
          </div>
          <p className="text-[13px] text-slate-300 text-center leading-relaxed">
            On your PC, check the code matches exactly, then tap <span className="text-white font-semibold">approve</span>.
          </p>
          <div className="flex items-center justify-center gap-2 text-[12.5px] text-sky-300">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>Waiting for approval…</span>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="w-full py-2.5 rounded-xl bg-white/[0.06] active:bg-white/[0.14] text-[14px] text-slate-200"
          >
            Cancel
          </button>
        </div>
      ) : (
        <div className="space-y-2.5">
          <button
            type="button"
            disabled={phase === 'working'}
            onClick={onPair}
            className="w-full py-2.5 rounded-xl bg-emerald-400 text-slate-950 font-semibold text-[14px] active:opacity-85 disabled:opacity-50 flex items-center justify-center gap-2"
          >
            {phase === 'working' ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
            <span>{phase === 'working' ? 'Contacting PC…' : 'Pair this phone'}</span>
          </button>
          {onSwitchPc && (
            <button
              type="button"
              onClick={onSwitchPc}
              className="w-full py-2 rounded-xl text-[13px] text-slate-400 active:text-slate-200"
            >
              Choose a different PC
            </button>
          )}
        </div>
      )}
    </div>
  </div>
);
