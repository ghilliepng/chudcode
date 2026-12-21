// Idle compaction status, the "turned itself off" notice, and test mode (see shared/idleCompact.ts).
import React from 'react';
import type { AppSettings, Session } from '../../shared/types';
import {
  IDLE_COMPACT_AFTER_MS,
  IDLE_COMPACT_MIN_TOKENS,
  IDLE_SWITCH_AFTER_MS,
  idleCompactConfig,
  sanitizeIdleCompactTest,
} from '../../shared/idleCompact';

const fmt = (n: number) => n.toLocaleString('en-GB');
const mins = (ms: number) => Math.round(ms / 60_000);

/** Shown above the context card when idle compaction switched itself off. */
export function IdleCompactNotice({
  settings,
  onUpdateSettings,
}: {
  settings: AppSettings;
  onUpdateSettings?: (patch: Partial<AppSettings>) => void | Promise<void>;
}) {
  const status = settings.idleCompactStatus;
  if (!status?.disabledAt) return null;
  return (
    <div className="rounded-lg border border-amber-300/35 bg-amber-400/10 p-2 text-[11px] text-amber-100 space-y-1.5">
      <div className="font-semibold">Idle compaction turned itself off</div>
      <div className="leading-snug break-words">{status.disabledReason}</div>
      {onUpdateSettings && (
        <button
          type="button"
          onClick={() => void onUpdateSettings({ idleCompactStatus: { reenable: true } })}
          className="px-2 py-0.5 rounded border border-amber-300/40 bg-amber-400/15 hover:bg-amber-400/25 text-[11px]"
        >
          Turn back on
        </button>
      )}
    </div>
  );
}

export function IdleCompactControls({
  settings,
  session,
  onUpdateSettings,
}: {
  settings: AppSettings;
  session: Session | null;
  onUpdateSettings: (patch: Partial<AppSettings>) => void | Promise<void>;
}) {
  const cfg = idleCompactConfig(settings);
  const test = sanitizeIdleCompactTest(settings.idleCompactTest) || {
    enabled: false,
    idleMinutes: 6,
    switchMinutes: 7,
    minTokens: 5_000,
  };
  const status = settings.idleCompactStatus;
  const last = status?.last;
  const off = settings.autoCompactPct === 0;
  const setTest = (patch: Partial<typeof test>) => void onUpdateSettings({ idleCompactTest: { ...test, ...patch } });
  const numberInput = (label: string, value: number, key: 'idleMinutes' | 'switchMinutes' | 'minTokens', step: number) => (
    <label className="flex items-center justify-between gap-2">
      <span className="text-slate-400">{label}</span>
      <input
        type="number"
        min={key === 'minTokens' ? 1000 : 1}
        step={step}
        defaultValue={value}
        key={`${key}:${value}`}
        onBlur={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v) && v !== value) setTest({ [key]: v });
        }}
        className="w-20 px-1 py-0.5 rounded bg-black/30 border border-white/10 text-right font-mono text-slate-200"
      />
    </label>
  );

  return (
    <div className="pt-2 border-t border-white/[0.06] space-y-1.5 text-[10.5px] leading-snug">
      <div className="flex items-center justify-between gap-2">
        <span className="text-slate-300 font-medium text-[11.5px]">Idle compaction</span>
        <span className={`font-mono ${off || status?.disabledAt ? 'text-slate-500' : 'text-emerald-300'}`}>
          {off ? 'Off' : status?.disabledAt ? 'Off (cache miss)' : cfg.testMode ? 'Test mode' : 'On'}
        </span>
      </div>
      <div className="text-slate-400">
        {off
          ? 'Off while auto-compact is off.'
          : `Chats of ${fmt(cfg.minTokens)}+ tokens idle ${mins(cfg.idleMs)} min get a compacted copy while still cached; after ${mins(cfg.switchMs)} min idle your next message continues from it.`}
      </div>
      {session?.idleFork && (
        <div className="text-emerald-200/90">
          This chat has a compacted copy ready ({fmt(session.idleFork.postTokens)} tokens; cache read{' '}
          {fmt(session.idleFork.cacheRead)}, write {fmt(session.idleFork.cacheWrite)}).
        </div>
      )}
      {last && (
        <div className={last.ok ? 'text-slate-400' : 'text-rose-300/90'}>
          Last: {new Date(last.at).toLocaleTimeString()} · {last.title || 'chat'} ·{' '}
          {last.ok ? 'compacted' : last.error || 'failed'} · cache read <span className="font-mono">{fmt(last.cacheRead)}</span>, write{' '}
          <span className="font-mono">{fmt(last.cacheWrite)}</span>, uncached <span className="font-mono">{fmt(last.input)}</span>
          {last.postTokens > 0 ? ` · ${fmt(last.preTokens)} → ${fmt(last.postTokens)} tokens` : ''}
        </div>
      )}
      <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer">
        <input
          type="checkbox"
          checked={test.enabled}
          onChange={(e) => setTest({ enabled: e.target.checked })}
          style={{ accentColor: 'var(--accent)' }}
        />
        Test mode (default {mins(IDLE_COMPACT_AFTER_MS)} / {mins(IDLE_SWITCH_AFTER_MS)} min, {fmt(IDLE_COMPACT_MIN_TOKENS)} tokens)
      </label>
      {test.enabled && (
        <div className="space-y-1 pl-5">
          {numberInput('Compact after idle (min)', test.idleMinutes, 'idleMinutes', 1)}
          {numberInput('Switch after idle (min)', test.switchMinutes, 'switchMinutes', 1)}
          {numberInput('Minimum chat size (tokens)', test.minTokens, 'minTokens', 1000)}
        </div>
      )}
    </div>
  );
}
