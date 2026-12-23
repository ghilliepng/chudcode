import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckSquare,
  Download,
  Folder,
  GitBranch,
  Loader2,
  MessageSquare,
  Search,
  Square,
  X,
} from 'lucide-react';
import type {
  ClaudeImportPreview,
  ClaudeImportProjectPreview,
  ImportClaudeChatsResult,
  ImportSourceProvider,
} from '../../shared/types';

type ProviderGroup = 'claude' | 'codex' | 'gemini';

const PROVIDER_GROUPS: {
  id: ProviderGroup;
  label: string;
  sources: ImportSourceProvider[];
  badgeClass: string;
  activeClass: string;
}[] = [
  {
    id: 'claude',
    label: 'Claude',
    sources: ['claude'],
    badgeClass: 'bg-amber-500/15 text-amber-200 border-amber-400/25',
    activeClass: 'bg-amber-500/20 text-amber-100 border-amber-400/45',
  },
  {
    id: 'codex',
    label: 'GPT',
    sources: ['codex'],
    badgeClass: 'bg-emerald-500/15 text-emerald-200 border-emerald-400/25',
    activeClass: 'bg-emerald-500/20 text-emerald-100 border-emerald-400/45',
  },
  {
    id: 'gemini',
    label: 'Gemini',
    sources: ['antigravity', 'gemini'],
    badgeClass: 'bg-sky-500/15 text-sky-200 border-sky-400/25',
    activeClass: 'bg-sky-500/20 text-sky-100 border-sky-400/45',
  },
];

function groupCountForProject(p: ClaudeImportProjectPreview, group: ProviderGroup): number {
  const bs = p.bySource;
  if (!bs) return group === 'claude' ? p.sessionCount + p.subsessionCount : 0;
  const def = PROVIDER_GROUPS.find((g) => g.id === group)!;
  let sum = 0;
  for (const s of def.sources) {
    const c = bs[s];
    if (c) sum += c.sessions + c.subsessions;
  }
  return sum;
}

function groupTotal(preview: ClaudeImportPreview | null, group: ProviderGroup): number {
  if (!preview?.sourceTotals) return 0;
  const def = PROVIDER_GROUPS.find((g) => g.id === group)!;
  let sum = 0;
  for (const s of def.sources) {
    sum += preview.sourceTotals[s] || 0;
  }
  return sum;
}

interface Props {
  onClose: () => void;
  onImported: () => Promise<void>;
}

export const ImportClaudeModal: React.FC<Props> = ({ onClose, onImported }) => {
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [preview, setPreview] = useState<ClaudeImportPreview | null>(null);
  const [selectedCwds, setSelectedCwds] = useState<Set<string>>(new Set());
  const [enabledGroups, setEnabledGroups] = useState<Set<ProviderGroup>>(
    new Set(['claude', 'codex', 'gemini'])
  );
  const [showScratch, setShowScratch] = useState(false);
  const [filter, setFilter] = useState('');
  const [result, setResult] = useState<ImportClaudeChatsResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const run = async () => {
      try {
        const res = await window.commandDeck.previewClaudeChats();
        if (!active) return;
        setPreview(res);
        // Pre-select real (non-scratch) projects only
        setSelectedCwds(new Set(res.projects.filter((p) => !p.isScratch).map((p) => p.cwd)));
        // Enable providers that actually have chats (keep all enabled if none reported)
        const found = PROVIDER_GROUPS.filter((g) => groupTotal(res, g.id) > 0).map((g) => g.id);
        if (found.length > 0) setEnabledGroups(new Set(found));
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (active) setLoading(false);
      }
    };
    void run();
    return () => {
      active = false;
    };
  }, []);

  const visibleProjects = useMemo(() => {
    if (!preview) return [];
    const q = filter.trim().toLowerCase();
    return preview.projects.filter((p) => {
      if (!showScratch && p.isScratch) return false;
      const matchesEnabled = PROVIDER_GROUPS.some(
        (g) => enabledGroups.has(g.id) && groupCountForProject(p, g.id) > 0
      );
      if (!matchesEnabled) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || p.cwd.toLowerCase().includes(q);
    });
  }, [preview, showScratch, filter, enabledGroups]);

  const selectedVisibleCount = useMemo(
    () => visibleProjects.filter((p) => selectedCwds.has(p.cwd)).length,
    [visibleProjects, selectedCwds]
  );

  const scratchCount = useMemo(
    () => (preview ? preview.projects.filter((p) => p.isScratch).length : 0),
    [preview]
  );

  const toggleGroup = (group: ProviderGroup) => {
    setEnabledGroups((prev) => {
      const next = new Set(prev);
      if (next.has(group)) {
        if (next.size > 1) next.delete(group);
      } else {
        next.add(group);
      }
      return next;
    });
  };

  const toggle = (cwd: string) => {
    setSelectedCwds((prev) => {
      const next = new Set(prev);
      if (next.has(cwd)) next.delete(cwd);
      else next.add(cwd);
      return next;
    });
  };

  const handleImport = async () => {
    if (!preview || selectedVisibleCount === 0) return;
    setImporting(true);
    setError(null);
    try {
      const sources: ImportSourceProvider[] = [];
      for (const g of PROVIDER_GROUPS) {
        if (enabledGroups.has(g.id)) sources.push(...g.sources);
      }
      const dirKeys: string[] = [];
      for (const p of visibleProjects) {
        if (selectedCwds.has(p.cwd)) {
          dirKeys.push(...p.dirKeys);
        }
      }
      const res = await window.commandDeck.importClaudeChats(dirKeys, sources);
      setResult(res);
      await onImported();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  const resultSummaryParts = useMemo(() => {
    if (!result?.byProvider) return [];
    const parts: string[] = [];
    if (result.byProvider.claude) parts.push(`${result.byProvider.claude} Claude`);
    if (result.byProvider.codex) parts.push(`${result.byProvider.codex} GPT`);
    const geminiSum = (result.byProvider.antigravity || 0) + (result.byProvider.gemini || 0);
    if (geminiSum > 0) parts.push(`${geminiSum} Gemini`);
    return parts;
  }, [result]);

  return (
    <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-6">
      <div
        style={{ backgroundColor: 'var(--sidebar-bg)' }}
        className="w-full max-w-[640px] max-h-[84vh] rounded-2xl border border-white/15 shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/[0.08]">
          <div className="flex items-center gap-2 font-semibold text-white text-[14.5px]">
            <Download className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <span>Import Local Chats</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-3.5 text-[12.5px]">
          <p className="text-slate-400 leading-relaxed">
            Reads your local <b>Claude Code</b>, <b>GPT (Codex)</b>, and <b>Gemini</b> (Antigravity / Gemini CLI) transcripts (read-only). Never reads auth tokens; existing Chud Code sessions are left untouched.
          </p>

          {loading ? (
            <div className="py-12 flex flex-col items-center gap-2 text-slate-400">
              <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
              <span>Scanning Claude, GPT (Codex), and Gemini transcripts...</span>
            </div>
          ) : error ? (
            <div className="p-3 rounded-lg bg-rose-500/15 border border-rose-500/30 text-rose-200">
              {error}
            </div>
          ) : !preview || preview.projects.length === 0 ? (
            <div className="p-4 rounded-xl bg-white/[0.03] border border-white/[0.08] text-slate-400 text-center space-y-1.5">
              <div className="font-medium text-slate-200">No local chats found</div>
              <div className="text-[11px] font-mono text-slate-500 space-y-0.5">
                <div>{preview?.scannedDirs?.claude || preview?.scannedDir}</div>
                {preview?.scannedDirs?.codex && <div>{preview.scannedDirs.codex}</div>}
                {preview?.scannedDirs?.antigravity && <div>{preview.scannedDirs.antigravity}</div>}
              </div>
            </div>
          ) : (
            <>
              {/* Provider toggles */}
              <div className="flex flex-wrap items-center gap-1.5">
                {PROVIDER_GROUPS.map((g) => {
                  const total = groupTotal(preview, g.id);
                  const active = enabledGroups.has(g.id);
                  return (
                    <button
                      key={g.id}
                      type="button"
                      disabled={total === 0}
                      onClick={() => toggleGroup(g.id)}
                      className={`px-2.5 py-1 rounded-lg border text-[11.5px] font-medium transition-colors flex items-center gap-1.5 ${
                        total === 0
                          ? 'bg-white/[0.02] border-white/[0.06] text-slate-600 cursor-not-allowed'
                          : active
                            ? g.activeClass
                            : 'bg-white/[0.03] border-white/[0.08] text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <span>{g.label}</span>
                      <span className="opacity-80 tabular-nums">{total}</span>
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    placeholder="Filter projects..."
                    className="w-full bg-white/[0.04] border border-white/[0.08] rounded-lg pl-8 pr-3 py-1.5 text-[12px] text-white placeholder:text-slate-500 focus:outline-none focus:border-white/20"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedCwds(new Set(visibleProjects.map((p) => p.cwd)))}
                  style={{ color: 'var(--accent)' }}
                  className="text-[11.5px] px-2 py-1 hover:underline"
                >
                  Select all
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedCwds(new Set())}
                  className="text-[11.5px] px-2 py-1 text-slate-400 hover:text-white"
                >
                  None
                </button>
              </div>

              <div className="flex items-center justify-between text-[11.5px] text-slate-400">
                <span>
                  Showing <span className="text-white font-medium">{visibleProjects.length}</span> grouped project{visibleProjects.length === 1 ? '' : 's'}
                </span>
                {scratchCount > 0 && (
                  <label className="flex items-center gap-1.5 cursor-pointer text-slate-400 hover:text-slate-200">
                    <input
                      type="checkbox"
                      checked={showScratch}
                      onChange={(e) => setShowScratch(e.target.checked)}
                    />
                    <span>Show {scratchCount} scratch workspace{scratchCount === 1 ? '' : 's'}</span>
                  </label>
                )}
              </div>

              <div className="space-y-1.5 max-h-[340px] overflow-y-auto pr-1">
                {visibleProjects.map((p) => {
                  const checked = selectedCwds.has(p.cwd);
                  return (
                    <div
                      key={p.cwd}
                      onClick={() => toggle(p.cwd)}
                      className={`p-3 rounded-xl border cursor-pointer transition-colors flex items-start gap-3 ${
                        checked
                          ? 'bg-white/[0.08] border-white/25'
                          : 'bg-white/[0.02] border-white/[0.07] hover:bg-white/[0.05]'
                      }`}
                    >
                      {checked ? (
                        <CheckSquare className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--accent)' }} />
                      ) : (
                        <Square className="w-4 h-4 shrink-0 mt-0.5 text-slate-500" />
                      )}
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-white flex items-center gap-1.5 truncate">
                            <Folder className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                            <span className="truncate">{p.name}</span>
                          </span>
                          <div className="flex items-center gap-2 text-[11px] text-slate-400 shrink-0">
                            <span className="flex items-center gap-1" title="Main chats">
                              <MessageSquare className="w-3 h-3" />
                              {p.sessionCount}
                            </span>
                            {p.subsessionCount > 0 && (
                              <span
                                className="flex items-center gap-1 text-brand-300"
                                title={
                                  p.worktreeCount > 0
                                    ? `Includes ${p.worktreeCount} worktree subchats`
                                    : 'Nested sub-sessions'
                                }
                              >
                                <GitBranch className="w-3 h-3" />
                                {p.subsessionCount} sub
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-[11px] font-mono text-slate-500 truncate" title={p.cwd}>
                            {p.cwd}
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {PROVIDER_GROUPS.map((g) => {
                              const count = groupCountForProject(p, g.id);
                              if (count === 0) return null;
                              const dimmed = !enabledGroups.has(g.id);
                              return (
                                <span
                                  key={g.id}
                                  className={`px-1.5 py-0.5 rounded border text-[10px] font-medium tabular-nums ${
                                    dimmed
                                      ? 'bg-white/[0.03] border-white/[0.06] text-slate-600'
                                      : g.badgeClass
                                  }`}
                                >
                                  {g.label} {count}
                                </span>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {result && (
            <div className="p-3 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-100 text-[12px] space-y-1">
              <div className="font-semibold">Import complete!</div>
              <div>
                Imported <b>{result.importedSessions}</b> parent chats, <b>{result.importedSubsessions}</b> nested sub-sessions, and <b>{result.importedLedgerEntries}</b> usage records.
              </div>
              {resultSummaryParts.length > 0 && (
                <div className="text-[11.5px] text-emerald-200/90">
                  By provider: {resultSummaryParts.join(' · ')}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3.5 border-t border-white/[0.08]">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg text-[12.5px] bg-white/[0.07] hover:bg-white/[0.12] text-slate-200"
          >
            {result ? 'Done' : 'Cancel'}
          </button>
          {!result && (
            <button
              type="button"
              disabled={importing || selectedVisibleCount === 0}
              onClick={() => void handleImport()}
              style={{ backgroundColor: selectedVisibleCount > 0 ? 'var(--accent)' : undefined }}
              className={`flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-[12.5px] font-semibold transition-opacity ${
                selectedVisibleCount > 0
                  ? 'text-primary-foreground hover:opacity-90'
                  : 'bg-white/10 text-slate-500 cursor-not-allowed'
              }`}
            >
              {importing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>
                {importing
                  ? 'Importing...'
                  : `Import ${selectedVisibleCount} Project${selectedVisibleCount === 1 ? '' : 's'}`}
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
