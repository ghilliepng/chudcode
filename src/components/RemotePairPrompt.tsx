import React, { useEffect, useState } from 'react';
import { ShieldCheck, Smartphone } from 'lucide-react';
import type { RemoteControlStatus, RemotePairRequestInfo } from '../../shared/types';

interface Props {
  requests: RemotePairRequestInfo[];
  onStatus: (status: RemoteControlStatus) => void;
}

/**
 * Desktop approval for end-to-end pairing. Approving is only safe when the code here matches the
 * code on the phone: a mismatch means something between the phone and this PC swapped the keys.
 */
export const RemotePairPrompt: React.FC<Props> = ({ requests, onStatus }) => {
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const req = requests.find((r) => r.expiresAt > now) || null;

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  if (!req) return null;

  const respond = async (approve: boolean) => {
    setBusy(true);
    try {
      onStatus(await window.commandDeck.respondRemotePairing(req.pairId, approve));
    } finally {
      setBusy(false);
    }
  };

  const secondsLeft = Math.max(0, Math.round((req.expiresAt - now) / 1000));

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div className="w-[400px] max-w-[92vw] rounded-2xl border border-white/[0.12] bg-[#141824] shadow-2xl p-5 space-y-4">
        <div className="flex items-center gap-2.5">
          <div className="p-2 rounded-xl bg-emerald-500/15 border border-emerald-400/30">
            <ShieldCheck className="w-5 h-5 text-emerald-300" />
          </div>
          <div>
            <div className="text-[15px] font-semibold text-white">Pair a phone?</div>
            <div className="text-[12px] text-slate-400 flex items-center gap-1">
              <Smartphone className="w-3 h-3" />
              <span>{req.deviceLabel}</span>
            </div>
          </div>
        </div>

        <div className="rounded-xl bg-black/40 border border-white/[0.1] py-4 text-center">
          <div className="text-[11px] uppercase tracking-wider text-slate-500 mb-1">Pairing code</div>
          <div className="text-[34px] font-mono font-semibold tracking-[0.12em] text-white">{req.code}</div>
        </div>

        <p className="text-[12.5px] text-slate-300 leading-relaxed">
          Approve only if your phone shows <span className="text-white font-semibold">exactly this code</span>.
          If it's different, or you didn't just tap Pair, deny it. A paired phone can fully control Chud Code on
          this PC.
        </p>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void respond(false)}
            className="flex-1 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] text-[13px] text-slate-200 disabled:opacity-50"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void respond(true)}
            className="flex-1 py-2 rounded-xl bg-emerald-500/25 hover:bg-emerald-500/35 border border-emerald-400/40 text-[13px] font-semibold text-emerald-100 disabled:opacity-50"
          >
            Codes match, approve
          </button>
        </div>
        <div className="text-center text-[11px] text-slate-500">Expires in {secondsLeft}s</div>
      </div>
    </div>
  );
};
