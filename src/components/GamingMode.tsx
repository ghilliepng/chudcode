import React, { useEffect, useState } from 'react';
import { HEAVY_DEFAULTS_TEXT, sanitizeHeavyNames, type HeavyJobsStatus, type HeavyJobView } from '../../shared/heavyJobs';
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

/** What runs and who waits, while the mode is on. */
const HeavyList: React.FC<{ jobs: HeavyJobsStatus; sessions: Session[]; onSelectSession: (id: string) => void }> = ({ jobs, sessions, onSelectSession }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, []);
  const line = (job: HeavyJobView, state: string) => {
    const chat = sessions.find((s) => s.id === job.sessionId);
    return (
      <li key={job.id}>
        <button
          type="button"
          disabled={!chat}
          onClick={() => chat && onSelectSession(chat.id)}
          title={chat ? `Open ${chat.title}` : undefined}
          className="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left enabled:hover:bg-white/[0.05]"
        >
          <span className="min-w-0 flex-1 truncate">
            <span className="text-slate-200">{chat?.title || job.label}</span>
            {chat && <span className="text-slate-500"> {job.label}</span>}
          </span>
          <span className="shrink-0 tabular-nums text-slate-400">
            {state} {formatWorkingDuration(Math.max(0, now - job.since))}
          </span>
        </button>
      </li>
    );
  };
  const kind = (job: HeavyJobView) => (job.kind === 'test' ? 'Test' : 'Build');
  if (!jobs.running.length && !jobs.waiting.length) return <p className="text-[11.5px] text-slate-500">Nothing is running or waiting.</p>;
  return (
    <ul aria-label="Builds and tests" className="-mx-1.5 max-h-48 overflow-y-auto text-[11.5px]">
      {jobs.running.map((j) => line(j, `${kind(j)}, running`))}
      {jobs.waiting.map((j, i) => line(j, `${i + 1}. ${kind(j)}, waiting`))}
    </ul>
  );
};

export const GamingModeCard: React.FC<{
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => unknown;
  sessions: Session[];
  onSelectSession: (id: string) => void;
}> = ({ settings, onUpdateSettings, sessions, onSelectSession }) => {
  const jobs = useHeavyJobs();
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
        <GamingModeSwitch on={jobs.gamingMode} />
      </div>
      {jobs.unenforced && (
        <p className="rounded-md border border-amber-400/30 bg-amber-500/10 px-2.5 py-1.5 text-[11.5px] text-amber-200">{jobs.unenforced}</p>
      )}
      {jobs.gamingMode && <HeavyList jobs={jobs} sessions={sessions} onSelectSession={onSelectSession} />}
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
