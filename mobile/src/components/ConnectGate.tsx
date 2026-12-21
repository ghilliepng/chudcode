import React, { useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Loader2,
  LogOut,
  Mail,
  Monitor,
  Lock,
  RefreshCw,
  ShieldCheck,
  Trash2,
  User,
  KeyRound,
  WifiOff,
} from 'lucide-react';

export interface ConnectUser {
  id: string;
  email: string;
  displayName: string;
  totpEnabled?: boolean;
}

export interface ConnectMachine {
  id: string;
  name: string;
  platform: string;
  tunnelUrl: string;
  remoteToken: string;
  online: boolean;
  lastSeenAt: number;
}

interface Props {
  user: ConnectUser | null;
  machines: ConnectMachine[];
  pending2fa: { challengeToken: string; email: string } | null;
  signupsAllowed: boolean;
  inviteRequired: boolean;
  loading: boolean;
  error: string | null;
  onLogin: (email: string, password: string) => Promise<void>;
  onVerify2fa: (challengeToken: string, code: string) => Promise<void>;
  onCancel2fa: () => void;
  onRegister: (
    email: string,
    password: string,
    displayName: string,
    inviteCode?: string
  ) => Promise<void>;
  onLogout: () => Promise<void>;
  onRefreshMachines: () => Promise<void>;
  onSelectMachine: (machine: ConnectMachine) => void;
  onDeleteMachine: (machineId: string) => Promise<void>;
}

function formatLastSeen(ts: number): string {
  if (!ts) return 'never';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

export const ConnectGate: React.FC<Props> = ({
  user,
  machines,
  pending2fa,
  signupsAllowed,
  inviteRequired,
  loading,
  error,
  onLogin,
  onVerify2fa,
  onCancel2fa,
  onRegister,
  onLogout,
  onRefreshMachines,
  onSelectMachine,
  onDeleteMachine,
}) => {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [twoFaCode, setTwoFaCode] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password || submitting) return;
    setSubmitting(true);
    try {
      if (mode === 'register') {
        await onRegister(email.trim(), password, displayName.trim(), inviteCode.trim() || undefined);
      } else {
        await onLogin(email.trim(), password);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit2fa = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pending2fa || !twoFaCode.trim() || submitting) return;
    setSubmitting(true);
    try {
      await onVerify2fa(pending2fa.challengeToken, twoFaCode.trim());
    } finally {
      setSubmitting(false);
    }
  };

  if (!user && pending2fa) {
    return (
      <div className="fixed inset-0 overflow-y-auto flex flex-col items-center justify-center p-6 safe-top safe-bottom bg-[#0e1015]">
        <div className="w-full max-w-[390px] rounded-2xl border border-white/[0.1] bg-[#141824] p-6 shadow-2xl space-y-5">
          <div className="flex flex-col items-center text-center space-y-2">
            <div className="w-12 h-12 rounded-xl bg-emerald-500/15 border border-emerald-400/30 flex items-center justify-center">
              <ShieldCheck className="w-6 h-6 text-emerald-300" />
            </div>
            <h1 className="text-[19px] font-semibold text-white">Two-Factor Verification</h1>
            <p className="text-[13px] text-slate-400 leading-relaxed">
              Enter the 6-digit code from your authenticator app for{' '}
              <span className="text-slate-200">{pending2fa.email}</span> (or an 8-character recovery code).
            </p>
          </div>

          {error && (
            <div className="rounded-xl bg-rose-500/10 border border-rose-400/30 px-3 py-2.5 text-[12.5px] text-rose-200">
              {error}
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit2fa(e)} className="space-y-3">
            <input
              type="text"
              autoFocus
              required
              autoComplete="one-time-code"
              value={twoFaCode}
              onChange={(e) => setTwoFaCode(e.target.value)}
              placeholder="123456"
              className="w-full text-center tracking-[0.28em] font-mono text-[20px] bg-black/40 border border-white/15 rounded-xl px-4 py-3 text-white placeholder:text-slate-600 focus:outline-none focus:border-sky-400"
            />
            <button
              type="submit"
              disabled={submitting || loading || !twoFaCode.trim()}
              className="w-full py-2.5 rounded-xl bg-sky-400 text-slate-950 font-semibold text-[14px] active:opacity-85 disabled:opacity-40 flex items-center justify-center gap-2"
            >
              {submitting || loading ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              <span>{submitting || loading ? 'Verifying…' : 'Verify & Sign In'}</span>
            </button>
          </form>

          <button
            type="button"
            onClick={() => {
              setTwoFaCode('');
              onCancel2fa();
            }}
            className="w-full flex items-center justify-center gap-1.5 text-[12.5px] text-slate-400 active:text-white"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to sign in</span>
          </button>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="fixed inset-0 overflow-y-auto flex flex-col items-center justify-center p-6 safe-top safe-bottom bg-[#0e1015]">
        <div className="w-full max-w-[390px] rounded-2xl border border-white/[0.1] bg-[#141824] p-6 shadow-2xl space-y-5">
          <div className="flex flex-col items-center text-center space-y-2">
            <img src="/logo.png" alt="Chud Code" className="w-12 h-12 rounded-xl" />
            <h1 className="text-[19px] font-semibold text-white">
              {mode === 'login' ? 'Sign in to Chud Code' : 'Create Chud Code Account'}
            </h1>
            <p className="text-[13px] text-slate-400 leading-relaxed">
              {mode === 'login'
                ? 'Connect permanently to your desktop Chud Code sessions from anywhere.'
                : 'One account links your PC and phone automatically — no QR re-scanning.'}
            </p>
          </div>

          {error && (
            <div className="rounded-xl bg-rose-500/10 border border-rose-400/30 px-3 py-2.5 text-[12.5px] text-rose-200">
              {error}
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
            {mode === 'register' && (
              <div>
                <label className="block text-[11px] uppercase tracking-wider text-slate-400 font-semibold mb-1">
                  Display Name
                </label>
                <div className="relative">
                  <User className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Username"
                    autoComplete="name"
                    className="w-full bg-black/40 border border-white/15 rounded-xl pl-9 pr-3 py-2.5 text-[14px] text-white placeholder:text-slate-600 focus:outline-none focus:border-sky-400"
                  />
                </div>
              </div>
            )}

            <div>
              <label className="block text-[11px] uppercase tracking-wider text-slate-400 font-semibold mb-1">
                Email
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                  autoComplete="email"
                  className="w-full bg-black/40 border border-white/15 rounded-xl pl-9 pr-3 py-2.5 text-[14px] text-white placeholder:text-slate-600 focus:outline-none focus:border-sky-400"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] uppercase tracking-wider text-slate-400 font-semibold mb-1">
                Password
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="password"
                  required
                  minLength={mode === 'register' ? 8 : 1}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={mode === 'register' ? 'At least 8 characters' : '••••••••'}
                  autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                  className="w-full bg-black/40 border border-white/15 rounded-xl pl-9 pr-3 py-2.5 text-[14px] text-white placeholder:text-slate-600 focus:outline-none focus:border-sky-400"
                />
              </div>
            </div>

            {mode === 'register' && inviteRequired && (
              <div>
                <label className="block text-[11px] uppercase tracking-wider text-slate-400 font-semibold mb-1">
                  Invite Code
                </label>
                <div className="relative">
                  <KeyRound className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    required
                    value={inviteCode}
                    onChange={(e) => setInviteCode(e.target.value)}
                    placeholder="Invite code"
                    className="w-full bg-black/40 border border-white/15 rounded-xl pl-9 pr-3 py-2.5 text-[14px] font-mono text-white placeholder:text-slate-600 focus:outline-none focus:border-sky-400"
                  />
                </div>
              </div>
            )}

            <button
              type="submit"
              disabled={submitting || loading || !email.trim() || !password}
              className="w-full py-2.5 rounded-xl bg-sky-400 text-slate-950 font-semibold text-[14px] active:opacity-85 disabled:opacity-40 flex items-center justify-center gap-2 mt-1"
            >
              {submitting || loading ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              <span>
                {submitting || loading
                  ? 'Please wait…'
                  : mode === 'login'
                    ? 'Sign In'
                    : 'Create Account'}
              </span>
            </button>
          </form>

          {signupsAllowed && (
            <div className="text-center text-[12.5px] text-slate-400 pt-1">
              {mode === 'login' ? (
                <>
                  Need a Chud Code Account?{' '}
                  <button
                    type="button"
                    onClick={() => setMode('register')}
                    className="text-sky-300 font-medium"
                  >
                    Create one
                  </button>
                </>
              ) : (
                <>
                  Already have an account?{' '}
                  <button
                    type="button"
                    onClick={() => setMode('login')}
                    className="text-sky-300 font-medium"
                  >
                    Sign in
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-[100dvh] flex flex-col items-center justify-center p-6 safe-top safe-bottom bg-[#0e1015]">
      <div className="w-full max-w-[400px] rounded-2xl border border-white/[0.1] bg-[#141824] p-5 shadow-2xl space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <img src="/logo.png" alt="Chud Code" className="w-9 h-9 rounded-xl shrink-0" />
            <div className="min-w-0">
              <div className="text-[15px] font-semibold text-white truncate">
                {user.displayName || user.email}
              </div>
              <div className="text-[11.5px] text-slate-400 truncate">{user.email}</div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void onRefreshMachines()}
              disabled={loading}
              className="p-2 rounded-xl bg-white/[0.06] active:bg-white/[0.14] text-slate-200"
              aria-label="Refresh machines"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => void onLogout()}
              className="p-2 rounded-xl bg-white/[0.06] active:bg-white/[0.14] text-slate-300"
              aria-label="Sign out"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>

        {error && (
          <div className="rounded-xl bg-rose-500/10 border border-rose-400/30 px-3 py-2.5 text-[12.5px] text-rose-200">
            {error}
          </div>
        )}

        <div className="space-y-2">
          <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
            Your Desktop Machines
          </div>

          {machines.length === 0 ? (
            <div className="rounded-xl border border-white/[0.08] bg-black/30 p-4 text-center space-y-2">
              <Monitor className="w-7 h-7 mx-auto text-slate-500" />
              <div className="text-[13.5px] font-medium text-slate-200">No PCs linked yet</div>
              <p className="text-[12px] text-slate-400 leading-relaxed">
                Open <span className="text-slate-200">Settings → Remote Control</span> on your PC, sign in to{' '}
                <span className="text-sky-300">Chud Connect</span> with this same account, and turn Remote Control on.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {machines.map((m) => (
                <div
                  key={m.id}
                  className="flex items-center gap-2 rounded-xl border border-white/[0.09] bg-white/[0.03] px-3 py-2.5"
                >
                  <button
                    type="button"
                    disabled={!m.online || !m.tunnelUrl}
                    onClick={() => onSelectMachine(m)}
                    className="flex-1 min-w-0 flex items-center gap-2.5 text-left disabled:opacity-50"
                  >
                    <div
                      className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                        m.online
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-white/[0.06] text-slate-500'
                      }`}
                    >
                      {m.online ? (
                        <Monitor className="w-4 h-4" />
                      ) : (
                        <WifiOff className="w-4 h-4" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-[13.5px] font-medium text-white truncate">{m.name}</div>
                      <div className="text-[11.5px] text-slate-400 flex items-center gap-1.5">
                        {m.online ? (
                          <span className="inline-flex items-center gap-1 text-emerald-300">
                            <CheckCircle2 className="w-3 h-3" /> Online
                          </span>
                        ) : (
                          <span>Offline · seen {formatLastSeen(m.lastSeenAt)}</span>
                        )}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => void onDeleteMachine(m.id)}
                    className="p-1.5 rounded-lg text-slate-500 active:text-rose-300 active:bg-rose-500/15"
                    aria-label="Remove machine"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
