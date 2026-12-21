import React from 'react';
import { Loader2, RefreshCw, TriangleAlert } from 'lucide-react';
import type { ClaudeLimitWindow } from '../../shared/types';
import { formatCountdown } from '../../shared/pricing';
import { useClaudeUsage } from './hooks/useClaudeUsage';

const BAR_COLORS: Record<string, { ok: string; warn: string; crit: string }> = {
  five_hour: { ok: '#22c55e', warn: '#eab308', crit: '#ef4444' },
  seven_day: { ok: '#22c55e', warn: '#eab308', crit: '#ef4444' },
  thirty_day: { ok: '#22c55e', warn: '#eab308', crit: '#ef4444' },
};

function barColor(w: ClaudeLimitWindow): string {
  const c = BAR_COLORS[w.id] ?? BAR_COLORS.five_hour;
  if (w.leftPct <= 10) return c.crit;
  if (w.leftPct <= 30) return c.warn;
  return c.ok;
}

function resetLabel(resetsAt?: string): string | null {
  if (!resetsAt) return null;
  const t = Date.parse(resetsAt);
  if (!Number.isFinite(t) || t <= Date.now()) return null;
  return formatCountdown(t);
}

const ClaudeLimitRow: React.FC<{ window_: ClaudeLimitWindow }> = ({ window_: w }) => {
  const reset = resetLabel(w.resetsAt);
  const color = barColor(w);
  return (
    <div className="limit-row">
      <span className="limit-label">{w.label}</span>
      <div className="bar" data-state={w.leftPct <= 10 ? 'crit' : w.leftPct <= 30 ? 'warn' : 'ok'}>
        <div
          className="bar-fill"
          style={{ width: `${Math.max(1.5, w.leftPct)}%`, backgroundColor: color }}
        />
      </div>
      <span className="limit-pct">{w.leftPct}% left</span>
      <span className="limit-resets">{reset ? `resets in ${reset}` : ''}</span>
    </div>
  );
};

export const ClaudeLimitsCard: React.FC = () => {
  const { data, error, loading, lastUpdated, refresh } = useClaudeUsage(true);

  return (
    <div className="claude-limits-card">
      <style>{`
        .claude-limits-card .limit-row { display: flex; align-items: center; gap: 10px; }
        .claude-limits-card .limit-label {
          width: 3.5rem; font-size: 0.78rem; font-weight: 600; color: #94a3b8; flex-shrink: 0;
        }
        .claude-limits-card .bar {
          flex: 1; height: 7px; border-radius: 4px; background: rgba(255,255,255,0.07);
          overflow: hidden;
        }
        .claude-limits-card .bar-fill {
          height: 100%; border-radius: 4px; transition: width 0.4s ease;
        }
        .claude-limits-card .limit-pct {
          width: 4.25rem; text-align: right; font-size: 0.8rem; color: #e2e8f0;
          font-variant-numeric: tabular-nums; flex-shrink: 0;
        }
        .claude-limits-card .limit-resets {
          font-size: 0.7rem; color: rgba(148,163,184,0.7); width: 5.5rem; text-align: right;
          font-variant-numeric: tabular-nums; flex-shrink: 0;
        }
        .claude-limits-card .limit-error {
          display: flex; align-items: flex-start; gap: 8px; color: #fca5a5; font-size: 0.82rem;
          line-height: 1.4;
        }
      `}</style>

      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <span className="text-[13.5px] font-semibold text-white">Claude Live Limits</span>
          <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-white/[0.06] border border-white/[0.08] text-slate-400 font-mono">
            {data?.source === 'live' ? 'live' : data?.source === 'cached' ? 'cached' : '—'}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {lastUpdated && (
            <span className="text-[10.5px] text-slate-500 font-mono">
              updated {new Date(lastUpdated).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
            </span>
          )}
          <button
            type="button"
            onClick={refresh}
            disabled={loading}
            className="p-1 rounded-md hover:bg-white/10 text-slate-400 hover:text-white disabled:opacity-50"
            title="Refresh Claude usage"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {loading && !data && !error ? (
        <div className="flex items-center gap-2 text-[12px] text-slate-400 py-2">
          <Loader2 className="w-4 h-4 animate-spin" />
          Fetching live usage from Anthropic…
        </div>
      ) : error && !data ? (
        <div className="limit-error">
          <TriangleAlert className="w-4 h-4 mt-0.5 shrink-0" />
          <span className="flex-1">{error}</span>
          <button
            type="button"
            onClick={refresh}
            className="px-2.5 py-1 rounded-md bg-white/[0.08] hover:bg-white/[0.14] text-[11px] text-slate-200 border border-white/[0.1] shrink-0"
          >
            Retry
          </button>
        </div>
      ) : data ? (
        <div className="space-y-2.5">
          {data.limits.map((w) => (
            <ClaudeLimitRow key={w.id} window_={w} />
          ))}
          {data.limits.length === 0 && (
            <p className="text-[12px] text-slate-500">
              No rate-limit windows returned by Anthropic.
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
};
