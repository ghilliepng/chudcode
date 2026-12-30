import React, { useEffect, useState } from 'react';
import { Gamepad2 } from 'lucide-react';
import { HEAVY_DEFAULTS_TEXT, sanitizeHeavyNames, type HeavyJobView } from '../../shared/heavyJobs';
import { formatWorkingDuration } from '../../shared/threadList';
import type { AppSettings, Session } from '../../shared/types';
import { setGamingMode, useHeavyJobs } from '../utils/heavyJobs';

const GamingModeSwitch: React.FC<{ on: boolean }> = ({ on }) => (
  <button
    type="button"
    role="switch"
    aria-label="Gaming Mode"
    aria-checked={on}
    onClick={() => setGamingMode(!on)}
    style={on ? { backgroundColor: 'var(--accent)' } : undefined}
    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${on ? '' : 'bg-white/[0.14]'}`}
  >
    <span
      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${on ? 'translate-x-5' : 'translate-x-0.5'}`}
    />
  </button>
);

/** Bottom of the Threads sidebar: the switch and, while it is on, what runs and who waits. */
export const GamingModeBar: React.FC<{ sessions: Session[]; onSelectSession: (id: string) => void }> = ({ sessions, onSelectSession }) => {
  const { gamingMode, running, waiting } = useHeavyJobs();
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const busy = gamingMode && running.length + waiting.length > 0;
  useEffect(() => {
    if (!busy) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, [busy]);

  const nameOf = (job: HeavyJobView) => sessions.find((s) => s.id === job.sessionId)?.title || job.label;
  const kind = (job: HeavyJobView) => (job.kind === 'test' ? 'Test' : 'Build');
  const line = (job: HeavyJobView, state: string) => (
    <li key={job.id}>
      <button
        type="button"
        disabled={!job.sessionId}
        onClick={() => job.sessionId && onSelectSession(job.sessionId)}
        title={`${nameOf(job)} — ${job.label}`}
        className="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left hover:bg-white/[0.05] disabled:hover:bg-transparent"
      >
        <span className="min-w-0 flex-1 truncate text-slate-200">{nameOf(job)}</span>
        <span className="shrink-0 tabular-nums text-slate-400">
          {state} {formatWorkingDuration(Math.max(0, now - job.since))}
        </span>
      </button>
    </li>
  );

  return (
    <div className="shrink-0 border-t border-white/[0.06] px-2.5 py-1.5 text-[11.5px]">
      {busy && open && (
        <ul aria-label="Builds and tests" className="mb-1 max-h-48 overflow-y-auto">
          {running.map((j) => line(j, kind(j)))}
          {waiting.map((j, i) => line(j, `${i + 1}. ${kind(j)}, waiting`))}
        </ul>
      )}
      <div className="flex h-6 items-center gap-2">
        <Gamepad2 className={`h-3.5 w-3.5 shrink-0 ${gamingMode ? 'text-brand-300' : 'text-slate-500'}`} />
        {busy ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            title={open ? 'Hide the list' : 'Show what runs and who waits'}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-slate-300 hover:text-white"
          >
            <span className="min-w-0 truncate">{running[0] ? nameOf(running[0]) : 'Starting'}</span>
            <span className="shrink-0 tabular-nums text-slate-400">
              {running[0] && `${kind(running[0])} ${formatWorkingDuration(Math.max(0, now - running[0].since))}`}
              {running.length > 1 && ` +${running.length - 1}`}
              {waiting.length > 0 && ` · ${waiting.length} waiting`}
            </span>
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate text-slate-400">Gaming Mode</span>
        )}
        <GamingModeSwitch on={gamingMode} />
      </div>
    </div>
  );
};

export const GamingModeCard: React.FC<{
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => unknown;
}> = ({ settings, onUpdateSettings }) => {
  const { gamingMode } = useHeavyJobs();
  const saved = (settings.heavyCommandNames ?? []).join(', ');
  const [names, setNames] = useState(saved);
  useEffect(() => setNames(saved), [saved]);
  const save = () => {
    const list = sanitizeHeavyNames(names.split(/[,\n]/).filter((n) => n.trim())) ?? [];
    setNames(list.join(', '));
    if (list.join(', ') !== saved) void onUpdateSettings({ heavyCommandNames: list });
  };
  return (
    <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] space-y-3">
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-0.5 min-w-0">
          <div className="font-semibold text-white text-[13px]">Gaming Mode</div>
          <p className="text-[11.5px] text-slate-400">
            Builds and automated in-game tests take turns, one at a time across all chats. Coding, unit tests and reviews
            carry on. Jobs already running finish first.
          </p>
        </div>
        <GamingModeSwitch on={gamingMode} />
      </div>
      <label className="block space-y-1.5">
        <span className="text-[11.5px] text-slate-400">
          More scripts or programs that count as heavy, by file name, separated by commas. Always included:{' '}
          {HEAVY_DEFAULTS_TEXT}.
        </span>
        <input
          value={names}
          onChange={(e) => setNames(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save();
          }}
          placeholder="Soak.ps1, RunGame.bat"
          spellCheck={false}
          className="w-full bg-white/[0.04] border border-white/[0.07] rounded-md px-2.5 py-1.5 text-[12.5px] text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-white/20"
        />
      </label>
    </div>
  );
};
