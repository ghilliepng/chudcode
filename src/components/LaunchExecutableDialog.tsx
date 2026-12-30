import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Play } from 'lucide-react';
import {
  executableDisplayName,
  subscribeExecutableLaunchRequests,
} from '../utils/launchExecutableRequest';

/** Middle-truncates a long path so both the drive and the file name stay visible. */
function truncateMiddle(text: string, max = 64): string {
  if (text.length <= max) return text;
  const keep = max - 1;
  const head = Math.ceil(keep * 0.4);
  const tail = keep - head;
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

/**
 * Floating Yes/No confirmation shown immediately when a local `.exe` link or chip is clicked.
 * Mounted once in App. Nothing launches on open; only the Yes button calls launchExecutable.
 */
export const LaunchExecutableDialog: React.FC = () => {
  const [path, setPath] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(false);
  busyRef.current = busy;

  useEffect(
    () =>
      subscribeExecutableLaunchRequests((next) => {
        if (busyRef.current) return; // never swap the target out from under an in-flight launch
        setPath(next);
        setError(null);
      }),
    []
  );

  const close = useCallback(() => {
    if (busyRef.current) return;
    setPath(null);
    setError(null);
  }, []);

  useEffect(() => {
    if (!path) return;
    noRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [path, close]);

  if (!path) return null;

  const name = executableDisplayName(path);

  const confirmLaunch = async () => {
    if (busy) return;
    const target = path;
    setBusy(true);
    setError(null);
    try {
      const res = await window.commandDeck.launchExecutable(target);
      if (res.ok) {
        busyRef.current = false;
        setBusy(false);
        setPath(null);
        return;
      }
      setError(res.error || 'Could not launch this program.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  };

  return (
    <div
      className="fixed inset-0 z-[610] flex items-center justify-center bg-black/55 backdrop-blur-sm p-4 titlebar-no-drag"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="launch-exe-title"
        className="floating-theme-card w-full max-w-[400px] rounded-2xl border border-white/15 shadow-2xl overflow-hidden text-[12.5px]"
      >
        <div className="flex items-center gap-2 px-4 py-3 border-b border-white/[0.08]">
          <Play className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
          <h2 id="launch-exe-title" className="font-semibold text-[14px] text-white">
            Launch program?
          </h2>
        </div>

        <div className="px-4 py-3.5 space-y-2.5">
          <div className="text-[15px] font-semibold text-white break-all" title={name}>
            {name}
          </div>
          <div
            className="rounded-md bg-white/[0.04] border border-white/[0.08] px-2.5 py-1.5 font-mono text-[11px] text-slate-400 select-text cursor-text whitespace-nowrap overflow-hidden"
            title={path}
          >
            {truncateMiddle(path)}
          </div>
          <p className="text-[11.5px] text-slate-400">
            This will run this program on this PC. Only continue if you trust it.
          </p>
          {error && (
            <div
              role="alert"
              className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200 select-text break-words"
            >
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-4 pb-3.5">
          <button
            ref={noRef}
            type="button"
            onClick={close}
            disabled={busy}
            className="px-3.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-slate-200 text-[13px] disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
          >
            No
          </button>
          <button
            type="button"
            onClick={() => void confirmLaunch()}
            disabled={busy}
            style={{ backgroundColor: 'var(--accent)' }}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-[13px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-70 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{busy ? 'Launching…' : 'Yes, launch'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
