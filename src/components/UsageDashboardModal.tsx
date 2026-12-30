import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Loader2,
  RefreshCw,
  RotateCcw,
  Sparkles,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import type {
  ProviderId,
  ProviderStatus,
  UsageAnalyticsResponse,
  UsageTimeBucket,
  UsageTimeframe,
} from '../../shared/types';
import { formatCountdown, formatTokens, formatUsd } from '../../shared/pricing';
import { claudeUsageNote, useClaudeUsage } from './hooks/useClaudeUsage';
import { filterUsageLimits, isProviderConfirmed } from '../../shared/providerAvailability';
import { AGY_LIVE_MS, geminiCheckLabel } from '../../shared/geminiCalibration';
import {
  USAGE_BAR_CRITICAL_COLOR,
  USAGE_BAR_CRITICAL_PCT,
  resolveUsageBarColor,
} from './usage/statusCardUsage';
import { ClaudePlanSection } from './usage/ClaudePlanSection';

interface Props {
  onClose: () => void;
  /** Limits are shown for the connected ones; past usage of the others stays. */
  providerStatuses: ProviderStatus[];
}

const PROVIDER_COLORS: Record<ProviderId, string> = {
  claude: '#d97757', // Anthropic warm terracotta
  antigravity: '#8b8cf8', // Neon indigo/violet
  gemini: '#38bdf8', // Sky cyan
  ollama: '#34d399', // Local GPU emerald
  codex: '#10a37f', // OpenAI green
};

const PROVIDER_LABELS: Record<ProviderId, string> = {
  claude: 'Claude Code',
  antigravity: 'Gemini',
  gemini: 'Gemini',
  ollama: 'Local Qwen',
  codex: 'GPT (Codex)',
};

const TIMEFRAMES: { id: UsageTimeframe; label: string }[] = [
  { id: '24h', label: 'Past 24h' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
  { id: '90d', label: '90 days' },
];

const AreaChart: React.FC<{
  series: UsageTimeBucket[];
  mode: 'cost' | 'tokens';
}> = ({ series, mode }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const width = 620;
  const height = 210;
  const padL = 56;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const maxVal = useMemo(() => {
    let m = 0;
    for (const b of series) {
      const v = mode === 'cost' ? b.totalCostUsd : b.totalTokens;
      if (v > m) m = v;
    }
    return m > 0 ? m * 1.12 : 1;
  }, [series, mode]);

  const xAt = (i: number) =>
    series.length <= 1 ? padL : padL + (i / (series.length - 1)) * innerW;
  const yAt = (v: number) => padT + innerH - (v / maxVal) * innerH;

  const buildPath = (prov: ProviderId) => {
    if (series.length === 0) return { line: '', area: '' };
    const pts = series.map((b, i) => {
      const v = mode === 'cost' ? b.byProviderCost[prov] : b.byProviderTokens[prov];
      return [xAt(i), yAt(v)] as const;
    });
    const line = pts
      .map(([x, y], idx) => `${idx === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`)
      .join(' ');
    const base = padT + innerH;
    const area = `${line} L ${pts[pts.length - 1][0].toFixed(1)} ${base} L ${pts[0][0].toFixed(1)} ${base} Z`;
    return { line, area };
  };

  const providers: ProviderId[] = ['claude', 'antigravity', 'codex', 'ollama'];
  const yTicks = [0, maxVal / 2, maxVal];
  const xLabelIndices =
    series.length >= 3 ? [0, Math.floor(series.length / 2), series.length - 1] : [0];
  const hovered = hoverIdx !== null ? series[hoverIdx] : null;

  return (
    <div className="relative select-none">
      <div className="flex items-center justify-between mb-2">
        <span className="text-[12.5px] font-medium text-slate-300">
          {mode === 'cost' ? 'Daily cost' : 'Daily processed tokens'}
        </span>
        {hovered && (
          <span className="text-[11.5px] font-mono text-slate-300 bg-white/[0.06] px-2 py-0.5 rounded">
            {hovered.label}:{' '}
            <b className="text-white">
              {mode === 'cost' ? formatUsd(hovered.totalCostUsd) : formatTokens(hovered.totalTokens)}
            </b>
            {hovered.sessions > 0 && ` · ${hovered.sessions} sess`}
          </span>
        )}
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-[210px] overflow-visible"
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(e) => {
          if (series.length === 0) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const relX = ((e.clientX - rect.left) / rect.width) * width;
          const ratio = Math.max(0, Math.min(1, (relX - padL) / innerW));
          setHoverIdx(Math.round(ratio * (series.length - 1)));
        }}
      >
        {/* Horizontal Gridlines */}
        {yTicks.map((val, idx) => {
          const y = yAt(val);
          return (
            <g key={idx}>
              <line
                x1={padL}
                x2={width - padR}
                y1={y}
                y2={y}
                stroke="rgba(255,255,255,0.07)"
                strokeWidth="1"
              />
              <text
                x={padL - 8}
                y={y + 3.5}
                textAnchor="end"
                fill="rgba(148,163,184,0.65)"
                fontSize="10"
                fontFamily="monospace"
              >
                {val === 0 ? '0' : mode === 'cost' ? formatUsd(val) : formatTokens(val)}
              </text>
            </g>
          );
        })}

        {/* Area + Line per Provider */}
        {providers.map((prov) => {
          const hasData = series.some(
            (b) => (mode === 'cost' ? b.byProviderCost[prov] : b.byProviderTokens[prov]) > 0
          );
          if (!hasData) return null;
          const { line, area } = buildPath(prov);
          const color = PROVIDER_COLORS[prov];
          return (
            <g key={prov}>
              <path d={area} fill={color} fillOpacity={0.14} />
              <path d={line} fill="none" stroke={color} strokeWidth={1.8} strokeLinejoin="round" />
            </g>
          );
        })}

        {/* Hover Cursor Line */}
        {hoverIdx !== null && series[hoverIdx] && (
          <line
            x1={xAt(hoverIdx)}
            x2={xAt(hoverIdx)}
            y1={padT}
            y2={padT + innerH}
            stroke="rgba(255,255,255,0.28)"
            strokeDasharray="3 3"
          />
        )}

        {/* X Axis Labels */}
        {xLabelIndices.map((idx) =>
          series[idx] ? (
            <text
              key={idx}
              x={xAt(idx)}
              y={height - 4}
              textAnchor={idx === 0 ? 'start' : idx === series.length - 1 ? 'end' : 'middle'}
              fill="rgba(148,163,184,0.65)"
              fontSize="10"
              fontFamily="monospace"
            >
              {series[idx].label}
            </text>
          ) : null
        )}
      </svg>
    </div>
  );
};

export const UsageDashboardModal: React.FC<Props> = ({
  onClose,
  providerStatuses,
}) => {
  const [timeframe, setTimeframe] = useState<UsageTimeframe>('90d');
  const [providerFilter, setProviderFilter] = useState<'all' | ProviderId>('all');
  const [projectFilter, setProjectFilter] = useState<'all' | string>('all');
  const [viewMode, setViewMode] = useState<'cost' | 'tokens' | 'limits'>('cost');
  const [breakdownMode, setBreakdownMode] = useState<'model' | 'day'>('model');
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<UsageAnalyticsResponse | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const dataCapturedAtRef = React.useRef<number>(Date.now());

  useEffect(() => {
    dataCapturedAtRef.current = Date.now();
    setNowTick(Date.now());
  }, [data]);

  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, []);

  // Keep open modal in sync with background usage pushes when viewing the default overview
  useEffect(() => {
    if (timeframe !== '90d' || providerFilter !== 'all' || projectFilter !== 'all') return;
    return window.commandDeck.onStreamEvent((ev) => {
      if (ev.type === 'usage-updated' && ev.usageSummary) {
        setData(ev.usageSummary);
      }
    });
  }, [timeframe, providerFilter, projectFilter]);

  // Live utilization from Claude Code — overrides the Claude bars below.
  const claudeLive = useClaudeUsage(viewMode === 'limits');

  // Keyed by Anthropic window id (five_hour / seven_day / thirty_day).
  const claudeWindows = useMemo(() => {
    const map = new Map<string, { leftPct: number; resetAt: number }>();
    for (const w of claudeLive.data?.limits ?? []) {
      const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
      // A cached fallback reading can predate the last reset
      if (t <= Date.now()) continue;
      map.set(w.id, {
        leftPct: w.leftPct,
        resetAt: Number.isFinite(t) ? t : 0,
      });
    }
    return map;
  }, [claudeLive.data]);

  const load = useCallback(
    async (forceRefresh = false) => {
      setLoading(true);
      try {
        const res = await window.commandDeck.getUsageAnalytics({
          timeframe,
          providerFilter,
          projectFilter,
          forceRefresh,
        });
        setData(res);
      } finally {
        setLoading(false);
      }
    },
    [timeframe, providerFilter, projectFilter]
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const sortedModels = useMemo(() => {
    if (!data) return [];
    return [...data.models].sort((a, b) =>
      viewMode === 'tokens' ? b.tokens - a.tokens : b.costUsd - a.costUsd
    );
  }, [data, viewMode]);

  const nonZeroDays = useMemo(() => {
    if (!data) return [];
    return [...data.series]
      .filter((d) => d.totalTokens > 0 || d.totalCostUsd > 0)
      .reverse();
  }, [data]);

  const limitsByProvider = useMemo(() => {
    if (!data) return [];
    const grouped = new Map<ProviderId, typeof data.limits>();
    for (const l of filterUsageLimits(data.limits, providerStatuses)) {
      const arr = grouped.get(l.provider) || [];
      arr.push(l);
      grouped.set(l.provider, arr);
    }
    // Ensure live Claude scoped windows (such as Fable) appear even if not yet in the worker payload
    const claudeBars = grouped.get('claude');
    if (claudeBars && claudeLive.data?.limits?.length) {
      for (const w of claudeLive.data.limits) {
        if (!w.id.startsWith('seven_day_')) continue;
        const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
        if (resetMs <= nowTick) continue;
        const exists = claudeBars.some(
          (b) =>
            b.id === `claude:${w.id}` ||
            (w.id === 'seven_day_fable' && b.id === 'claude:fable')
        );
        if (exists) continue;
        const resetInMs = Number.isFinite(resetMs) ? Math.max(0, resetMs - nowTick) : 0;
        claudeBars.push({
          id: `claude:${w.id}`,
          provider: 'claude',
          label: w.label,
          pctLeft: w.leftPct,
          paceLeftPct: resetInMs > 0 ? Math.min(100, (resetInMs / (7 * 24 * 60 * 60 * 1000)) * 100) : 100,
          usedUsd: 0,
          capUsd: 0,
          usedTokens: 0,
          resetInMs,
          resetAt: resetInMs > 0 ? resetMs : undefined,
        });
      }
    }
    return Array.from(grouped.entries());
  }, [data, claudeLive.data, nowTick, providerStatuses]);

  // A provider without an account is listed only where it has recorded usage.
  const [providersWithHistory, setProvidersWithHistory] = useState<ReadonlySet<ProviderId>>(() => new Set());
  useEffect(() => {
    const used = (data?.providers ?? []).filter((p) => p.sessions > 0 || p.tokens > 0).map((p) => p.provider);
    if (used.length > 0) setProvidersWithHistory((prev) => (used.every((p) => prev.has(p)) ? prev : new Set([...prev, ...used])));
  }, [data]);
  const isListed = (p: ProviderId) =>
    p === providerFilter || providersWithHistory.has(p) || isProviderConfirmed(providerStatuses, p);

  const typeBar = useMemo(() => {
    if (!data) return null;
    if (viewMode === 'cost') {
      const c = data.totals.costByType;
      const sum = Math.max(0.00001, c.input + c.cacheRead + c.cacheWrite + c.output);
      return {
        title: 'Cost by type',
        items: [
          { label: 'Input', val: formatUsd(c.input), pct: (c.input / sum) * 100, color: '#52525b' },
          { label: 'Cache read', val: formatUsd(c.cacheRead), pct: (c.cacheRead / sum) * 100, color: '#71717a' },
          { label: 'Cache write', val: formatUsd(c.cacheWrite), pct: (c.cacheWrite / sum) * 100, color: '#a1a1aa' },
          { label: 'Output', val: formatUsd(c.output), pct: (c.output / sum) * 100, color: '#f4f4f5' },
        ],
      };
    }
    const t = data.totals;
    const sum = Math.max(1, t.uncachedInput + t.cachedInput + t.cacheWrite + t.output);
    return {
      title: 'Tokens by type',
      items: [
        { label: 'Input', val: formatTokens(t.uncachedInput), pct: (t.uncachedInput / sum) * 100, color: '#52525b' },
        { label: 'Cache read', val: formatTokens(t.cachedInput), pct: (t.cachedInput / sum) * 100, color: '#71717a' },
        { label: 'Cache write', val: formatTokens(t.cacheWrite), pct: (t.cacheWrite / sum) * 100, color: '#a1a1aa' },
        { label: 'Output', val: formatTokens(t.output), pct: (t.output / sum) * 100, color: '#f4f4f5' },
      ],
    };
  }, [data, viewMode]);

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-5">
      <div className="w-full max-w-[1080px] h-[88vh] rounded-2xl bg-background border border-white/[0.1] shadow-2xl flex flex-col overflow-hidden text-slate-200">
        {/* Top Header Bar (matches screenshots) */}
        <div className="flex items-center justify-between gap-3 px-5 py-3 border-b border-white/[0.08] bg-sidebar">
          <div className="flex items-center gap-2 text-[13px] min-w-0">
            <span className="text-slate-400">Usage</span>
            <span className="text-slate-600">/</span>
            <select
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
              className="bg-transparent text-white font-medium focus:outline-none cursor-pointer max-w-[190px] truncate"
            >
              <option value="all" className="bg-popover">All projects</option>
              {(data?.availableProjects || []).map((p) => (
                <option key={p.key} value={p.key} className="bg-popover">
                  {p.name}
                </option>
              ))}
            </select>
            <span className="text-slate-600">/</span>
            <select
              value={providerFilter}
              onChange={(e) => setProviderFilter(e.target.value as 'all' | ProviderId)}
              className="bg-transparent text-white font-medium focus:outline-none cursor-pointer"
            >
              <option value="all" className="bg-popover">All providers</option>
              {(['claude', 'antigravity', 'codex', 'ollama'] as const).filter(isListed).map((p) => (
                <option key={p} value={p} className="bg-popover">
                  {PROVIDER_LABELS[p]}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {/* Timeframe Selector */}
            {viewMode !== 'limits' && (
              <div className="flex items-center rounded-lg bg-white/[0.04] border border-white/[0.07] p-0.5 text-[12px]">
                {TIMEFRAMES.map((tf) => (
                  <button
                    key={tf.id}
                    type="button"
                    onClick={() => setTimeframe(tf.id)}
                    className={`px-2.5 py-1 rounded-md transition-colors ${
                      timeframe === tf.id
                        ? 'bg-white/[0.12] text-white font-medium'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {tf.label}
                  </button>
                ))}
              </div>
            )}

            {/* Cost / Tokens / Limits Switcher */}
            <div className="flex items-center rounded-lg bg-white/[0.04] border border-white/[0.07] p-0.5 text-[12px]">
              {(['cost', 'tokens', 'limits'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setViewMode(m)}
                  className={`px-2.5 py-1 rounded-md capitalize transition-colors ${
                    viewMode === m
                      ? 'bg-white/[0.14] text-white font-medium'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => void load(true)}
              className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
              title="Re-scan local transcripts"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto composited-scroll px-8 py-6">
          {loading && !data ? (
            <div className="h-full flex flex-col items-center justify-center gap-3 text-slate-400">
              <Loader2 className="w-6 h-6 animate-spin" style={{ color: 'var(--accent)' }} />
              <span className="text-[13px]">Scanning local Claude Code &amp; Chud Code transcripts in background...</span>
            </div>
          ) : !data ? null : viewMode === 'limits' ? (
            /* ================= LIMITS TAB ================= */
            <div className="max-w-[880px] mx-auto space-y-6">
              <p className="text-[12.5px] text-slate-400">
                Tracks usage across your rolling session and weekly reset windows. Vertical marker shows expected pace.
              </p>

              {limitsByProvider.length === 0 && (
                <p className="text-[12.5px] text-slate-500">No connected provider has reported limits yet.</p>
              )}
              {limitsByProvider.map(([prov, bars]) => (
                <div key={prov} className="space-y-3">
                  <div className="flex items-center gap-2 text-[13.5px] font-semibold text-white">
                    <Sparkles className="w-4 h-4" style={{ color: PROVIDER_COLORS[prov] }} />
                    <span>{PROVIDER_LABELS[prov]}</span>
                  </div>

                  {prov === 'claude' && (
                    <ClaudePlanSection
                      hasLimits={claudeWindows.size > 0 || bars.some((b) => !b.estimated)}
                      limitsNote={claudeUsageNote(claudeLive.data, claudeLive.error)}
                      onUsageRefreshed={claudeLive.refresh}
                    />
                  )}

                  <div className="space-y-3">
                    {bars.map((bar) => {
                      // Claude bars show the live utilization when available.
                      let liveVal: { leftPct: number; resetAt: number } | undefined;
                      let liveDurationMs = 7 * 24 * 60 * 60 * 1000;
                      if (prov === 'claude') {
                        if (bar.id === 'claude:session') {
                          liveVal = claudeWindows.get('five_hour');
                          liveDurationMs = 5 * 60 * 60 * 1000;
                        } else if (bar.id === 'claude:main') {
                          const monthly = /monthly/i.test(bar.label);
                          liveVal = monthly
                            ? claudeWindows.get('thirty_day') ?? claudeWindows.get('seven_day')
                            : claudeWindows.get('seven_day') ?? claudeWindows.get('thirty_day');
                          if (monthly && claudeWindows.has('thirty_day')) {
                            liveDurationMs = 30 * 24 * 60 * 60 * 1000;
                          }
                        } else if (bar.id === 'claude:fable' || bar.id === 'claude:seven_day_fable') {
                          liveVal = claudeWindows.get('seven_day_fable');
                        } else if (bar.id.startsWith('claude:')) {
                          liveVal = claudeWindows.get(bar.id.slice('claude:'.length));
                        }
                      }
                      if (bar.estimated && !liveVal) {
                        return (
                          <div
                            key={bar.id}
                            className="rounded-xl bg-card border border-white/[0.08] px-5 py-4 space-y-2.5 opacity-85"
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div className="flex items-center gap-2 text-[13.5px] text-white font-semibold">
                                <span>{bar.label}</span>
                                <span className="text-[10.5px] font-normal px-1.5 py-0.5 rounded bg-amber-500/12 border border-amber-400/25 text-amber-200/85">
                                  Est. · no live data
                                </span>
                              </div>
                              <span className="text-[14px] font-mono font-semibold text-slate-400">—</span>
                            </div>
                            <div className="relative h-2.5 rounded-full bg-white/[0.08] overflow-hidden" />
                            <div className="flex items-center justify-between gap-3 text-[11.5px] text-slate-400">
                              <span className="font-mono">
                                {bar.usedTokens > 0 ? `${formatTokens(bar.usedTokens)} tok` : 'Local tracking only'}
                              </span>
                              <span className="text-slate-500">Claude Code isn&apos;t reporting live limits</span>
                            </div>
                          </div>
                        );
                      }
                      const isStaleBar = !liveVal && Boolean(bar.stale);
                      const pctLeft = liveVal ? liveVal.leftPct : bar.pctLeft;
                      const pctUsed = Math.max(0, Math.min(100, 100 - pctLeft));
                      const barResetAt = liveVal
                        ? liveVal.resetAt
                        : typeof bar.resetAt === 'number' && bar.resetAt > 0
                          ? bar.resetAt
                          : bar.resetInMs > 0
                            ? dataCapturedAtRef.current + bar.resetInMs
                            : 0;
                      const resetInMs = barResetAt > 0 ? Math.max(0, barResetAt - nowTick) : 0;
                      const paceLeftPct =
                        liveVal && barResetAt > 0
                          ? Math.max(0, Math.min(100, (resetInMs / liveDurationMs) * 100))
                          : bar.paceLeftPct;
                      const paceUsedPct = Math.max(0, Math.min(100, 100 - paceLeftPct));
                      const underPace = pctUsed <= paceUsedPct;
                      const isCritical = pctUsed >= USAGE_BAR_CRITICAL_PCT;
                      const barColor =
                        prov === 'claude' || prov === 'antigravity' || prov === 'codex'
                          ? resolveUsageBarColor(prov, pctUsed)
                          : isCritical
                            ? USAGE_BAR_CRITICAL_COLOR
                            : 'var(--accent)';
                      const countdownStr =
                        resetInMs > 0 && resetInMs < 60_000
                          ? '<1m'
                          : resetInMs > 0
                            ? formatCountdown(barResetAt, nowTick)
                            : '';
                      return (
                        <div
                          key={bar.id}
                          className="rounded-xl bg-card border border-white/[0.08] px-5 py-4 space-y-2.5"
                        >
                          {/* Top Row: Label on left, % used on right */}
                          <div className="flex items-center justify-between gap-3">
                            <div className="flex items-center gap-2 text-[13.5px] text-white font-semibold">
                              <span>{bar.label}</span>
                              {isStaleBar && (
                                <span className="text-[10.5px] font-normal px-1.5 py-0.5 rounded bg-amber-500/12 border border-amber-400/25 text-amber-200/85">
                                  Stale
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 font-mono">
                              {underPace ? (
                                <TrendingDown className="w-3.5 h-3.5 text-emerald-400" />
                              ) : (
                                <TrendingUp className="w-3.5 h-3.5 text-amber-400" />
                              )}
                              <span
                                className={`text-[14px] font-semibold ${
                                  isCritical ? 'text-[#ff3b5c]' : 'text-white'
                                }`}
                              >
                                {Math.round(pctUsed)}% used
                              </span>
                            </div>
                          </div>

                          {/* Full-Width Progress Bar filling 0% -> 100% as usage increases */}
                          <div className="relative h-2.5 rounded-full bg-white/[0.08] overflow-hidden">
                            <div
                              className="h-full rounded-full transition-all duration-300"
                              style={{
                                width: `${pctUsed}%`,
                                backgroundColor: barColor,
                              }}
                            />
                            {resetInMs > 0 && paceUsedPct > 1 && paceUsedPct < 99 && (
                              <div
                                className="absolute top-0 bottom-0 w-[2px] bg-white/85 shadow"
                                style={{ left: `${paceUsedPct}%` }}
                                title={`Expected pace: ${Math.round(paceUsedPct)}% used`}
                              />
                            )}
                          </div>

                          {/* Bottom Row: Tokens on left, Reset countdown on right */}
                          <div className="flex items-center justify-between gap-3 text-[11.5px] text-slate-400">
                            <div className="flex items-center gap-2 font-mono">
                              {bar.usedTokens > 0 && <span>{formatTokens(bar.usedTokens)} tok</span>}
                              {prov === 'claude' && (liveVal || bar.checkedAt) && (
                                <span className={isStaleBar ? 'text-amber-300/90' : 'text-emerald-400'}>
                                  {isStaleBar && bar.checkedAt
                                    ? `Last live ${new Date(bar.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                                    : 'Live'}
                                </span>
                              )}
                              {(prov === 'antigravity' || prov === 'codex') && (
                                <span
                                  className={
                                    bar.checkedAt &&
                                    nowTick - bar.checkedAt < (bar.checkedSource === 'agy' || bar.checkedSource === 'codex' ? AGY_LIVE_MS : 120_000)
                                      ? 'text-emerald-400'
                                      : 'text-slate-500'
                                  }
                                >
                                  {geminiCheckLabel(
                                    bar.checkedAt,
                                    nowTick,
                                    bar.checkedSource === 'agy' || bar.checkedSource === 'manual' || bar.checkedSource === 'codex'
                                      ? bar.checkedSource
                                      : undefined
                                  )}
                                </span>
                              )}
                            </div>

                            <span className="flex items-center gap-1.5 text-slate-400">
                              <RotateCcw className="w-3 h-3 text-slate-500" />
                              <span>
                                {countdownStr
                                  ? `Resets in ${countdownStr}`
                                  : barResetAt > 0
                                    ? 'Resetting…'
                                    : bar.id.endsWith(':session')
                                      ? 'Idle window'
                                      : 'Reset time unavailable'}
                              </span>
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            /* ================= COST & TOKENS TABS (matches Screenshots 1 & 2) ================= */
            <div className="max-w-[960px] mx-auto space-y-8">
              {/* Hero + Daily Area Chart */}
              <div className="grid grid-cols-12 gap-8 items-start">
                {/* Left Hero & Providers */}
                <div className="col-span-5 space-y-5">
                  <div>
                    <div className="text-[40px] font-bold tracking-tight text-white leading-tight font-sans">
                      {viewMode === 'cost'
                        ? formatUsd(data.totals.costUsd)
                        : formatTokens(data.totals.processedTokens)}
                    </div>
                    <div className="text-[12.5px] text-slate-400 mt-0.5">
                      {data.totals.sessions} session{data.totals.sessions === 1 ? '' : 's'}
                      {viewMode === 'cost' ? ' · API estimate' : ''}
                    </div>
                  </div>

                  <div className="space-y-3.5">
                    {data.providers.filter((p) => p.sessions > 0 || isListed(p.provider)).map((p) => (
                      <div key={p.provider} className="space-y-0.5">
                        <div className="flex items-center justify-between gap-2 text-[13.5px]">
                          <span className="flex items-center gap-2 text-white font-medium truncate">
                            <span
                              className="w-2 h-2 rounded-full shrink-0"
                              style={{ backgroundColor: PROVIDER_COLORS[p.provider] }}
                            />
                            <span className="truncate">{p.label}</span>
                            <span className="text-[12px] font-normal text-slate-500">
                              {p.sessions} session{p.sessions === 1 ? '' : 's'}
                            </span>
                          </span>
                          <span className="font-mono font-semibold text-white shrink-0">
                            {viewMode === 'cost' ? formatUsd(p.costUsd) : formatTokens(p.tokens)}
                          </span>
                        </div>
                        <div className="text-[11.5px] text-slate-500 pl-4 font-mono">
                          {viewMode === 'cost'
                            ? `${p.costSharePct < 0.1 && p.costUsd > 0 ? '<0.1' : p.costSharePct.toFixed(1)}% of cost · ${formatTokens(p.tokens)} tokens`
                            : `${p.tokenSharePct < 0.1 && p.tokens > 0 ? '<0.1' : p.tokenSharePct.toFixed(1)}% of tokens · ${formatUsd(p.costUsd)}`}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Right Chart */}
                <div className="col-span-7">
                  <AreaChart series={data.series} mode={viewMode} />
                </div>
              </div>

              {/* Totals 5-Column Strip */}
              <section className="space-y-2.5">
                <div className="text-[12.5px] font-medium text-slate-400">Totals</div>
                <div className="grid grid-cols-5 gap-4">
                  {[
                    { label: 'Processed tokens', value: formatTokens(data.totals.processedTokens) },
                    { label: 'Cached input', value: formatTokens(data.totals.cachedInput) },
                    { label: 'Uncached input', value: formatTokens(data.totals.uncachedInput) },
                    { label: 'Output', value: formatTokens(data.totals.output) },
                    { label: 'Cache savings', value: formatUsd(data.totals.cacheSavingsUsd) },
                  ].map((stat) => (
                    <div key={stat.label} className="space-y-1">
                      <div className="text-[12px] text-slate-500">{stat.label}</div>
                      <div className="text-[18px] font-bold text-white font-mono">{stat.value}</div>
                    </div>
                  ))}
                </div>
              </section>

              {/* Cost / Tokens by Type Segmented Bar */}
              {typeBar && (
                <section className="space-y-2.5">
                  <div className="text-[12.5px] font-medium text-slate-400">{typeBar.title}</div>
                  <div className="h-2.5 w-full rounded-full bg-white/[0.06] overflow-hidden flex gap-0.5">
                    {typeBar.items.map((it) =>
                      it.pct > 0 ? (
                        <div
                          key={it.label}
                          style={{ width: `${Math.max(0.8, it.pct)}%`, backgroundColor: it.color }}
                          className="h-full rounded-full"
                          title={`${it.label}: ${it.val}`}
                        />
                      ) : null
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[12px]">
                    {typeBar.items.map((it) => (
                      <span key={it.label} className="flex items-center gap-1.5 text-slate-400">
                        <span className="w-2 h-2 rounded-sm" style={{ backgroundColor: it.color }} />
                        <span>{it.label}</span>
                        <span className="font-mono font-semibold text-white">{it.val}</span>
                      </span>
                    ))}
                  </div>
                </section>
              )}

              {/* Breakdown Table (Model | Day) */}
              <section className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-[12.5px] font-medium text-slate-400">Breakdown</span>
                  <div className="flex items-center rounded-lg bg-white/[0.04] border border-white/[0.07] p-0.5 text-[12px]">
                    {(['model', 'day'] as const).map((bm) => (
                      <button
                        key={bm}
                        type="button"
                        onClick={() => setBreakdownMode(bm)}
                        className={`px-2.5 py-1 rounded-md capitalize ${
                          breakdownMode === bm
                            ? 'bg-white/[0.12] text-white font-medium'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {bm}
                      </button>
                    ))}
                  </div>
                </div>

                {breakdownMode === 'model' ? (
                  <div className="border-t border-white/[0.07]">
                    <div className="grid grid-cols-12 py-2.5 text-[11.5px] text-slate-500 border-b border-white/[0.06]">
                      <div className="col-span-1">#</div>
                      <div className="col-span-6">Model</div>
                      <div className="col-span-2 text-right">Cost</div>
                      <div className="col-span-1 text-right">Share</div>
                      <div className="col-span-2 text-right">Tokens</div>
                    </div>
                    {sortedModels.length === 0 ? (
                      <div className="py-8 text-center text-slate-500 text-[12.5px]">
                        No model usage recorded in this window.
                      </div>
                    ) : (
                      sortedModels.map((m, idx) => {
                        const share = viewMode === 'tokens' ? m.tokenSharePct : m.costSharePct;
                        return (
                          <div
                            key={`${m.provider}:${m.model}`}
                            className="grid grid-cols-12 items-center py-3 border-b border-white/[0.05] text-[13px] hover:bg-white/[0.02]"
                          >
                            <div className="col-span-1 text-slate-500 font-mono text-[12px]">
                              {idx + 1}
                            </div>
                            <div className="col-span-6 pr-6 space-y-1.5 min-w-0">
                              <div className="flex items-center gap-2 font-mono text-white truncate">
                                <span
                                  className="w-2 h-2 rounded-full shrink-0"
                                  style={{ backgroundColor: PROVIDER_COLORS[m.provider] }}
                                />
                                <span className="truncate">{m.model}</span>
                              </div>
                              <div className="h-[3px] w-full rounded-full bg-white/[0.05] overflow-hidden">
                                <div
                                  className="h-full rounded-full"
                                  style={{
                                    width: `${Math.max(1, share)}%`,
                                    backgroundColor: PROVIDER_COLORS[m.provider],
                                  }}
                                />
                              </div>
                            </div>
                            <div className="col-span-2 text-right font-mono font-semibold text-white">
                              {m.priced ? formatUsd(m.costUsd) : <span className="text-slate-500 font-normal">Unpriced</span>}
                            </div>
                            <div className="col-span-1 text-right font-mono text-slate-400 text-[12px]">
                              {share < 0.1 && share > 0 ? '<0.1%' : `${share.toFixed(1)}%`}
                            </div>
                            <div className="col-span-2 text-right font-mono text-slate-300">
                              {formatTokens(m.tokens)}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                ) : (
                  <div className="border-t border-white/[0.07]">
                    <div className="grid grid-cols-12 py-2.5 text-[11.5px] text-slate-500 border-b border-white/[0.06]">
                      <div className="col-span-4">Date</div>
                      <div className="col-span-2 text-right">Sessions</div>
                      <div className="col-span-2 text-right">Cost</div>
                      <div className="col-span-2 text-right">Share</div>
                      <div className="col-span-2 text-right">Tokens</div>
                    </div>
                    {nonZeroDays.map((d) => {
                      const share =
                        viewMode === 'tokens'
                          ? data.totals.processedTokens > 0
                            ? (d.totalTokens / data.totals.processedTokens) * 100
                            : 0
                          : data.totals.costUsd > 0
                            ? (d.totalCostUsd / data.totals.costUsd) * 100
                            : 0;
                      return (
                        <div
                          key={d.key}
                          className="grid grid-cols-12 items-center py-2.5 border-b border-white/[0.05] text-[12.5px] font-mono hover:bg-white/[0.02]"
                        >
                          <div className="col-span-4 text-slate-200">{d.label}</div>
                          <div className="col-span-2 text-right text-slate-400">{d.sessions}</div>
                          <div className="col-span-2 text-right text-white font-semibold">
                            {formatUsd(d.totalCostUsd)}
                          </div>
                          <div className="col-span-2 text-right text-slate-400">
                            {share < 0.1 ? '<0.1%' : `${share.toFixed(1)}%`}
                          </div>
                          <div className="col-span-2 text-right text-slate-300">
                            {formatTokens(d.totalTokens)}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
