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
import type { ClaudeImportPreview, ImportClaudeChatsResult } from '../../shared/types';

interface Props {
  onClose: () => void;
  onImported: () => Promise<void>;
}

export const ImportClaudeModal: React.FC<Props> = ({ onClose, onImported }) => {
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [preview, setPreview] = useState<ClaudeImportPreview | null>(null);
  const [selectedCwds, setSelectedCwds] = useState<Set<string>>(new Set());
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
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || p.cwd.toLowerCase().includes(q);
    });
  }, [preview, showScratch, filter]);

  const scratchCount = useMemo(
    () => (preview ? preview.projects.filter((p) => p.isScratch).length : 0),
    [preview]
  );

  const toggle = (cwd: string) => {
    setSelectedCwds((prev) => {
      const next = new Set(prev);
      if (next.has(cwd)) next.delete(cwd);
      else next.add(cwd);
      return next;
    });
  };

  const handleImport = async () => {
    if (!preview || selectedCwds.size === 0) return;
    setImporting(true);
    setError(null);
    try {
      // Collect ALL dirKeys (root project + all its .claude\worktrees\* folders) for each checked project!
      const dirKeys: string[] = [];
      for (const p of preview.projects) {
        if (selectedCwds.has(p.cwd)) {
          dirKeys.push(...p.dirKeys);
        }
      }
      const res = await window.commandDeck.importClaudeChats(dirKeys);
      setResult(res);
      await onImported();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-6">
      <div
        style={{ backgroundColor: 'var(--sidebar-bg)' }}
        className="w-full max-w-[620px] max-h-[84vh] rounded-2xl border border-white/15 shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/[0.08]">
          <div className="flex items-center gap-2 font-semibold text-white text-[14.5px]">
            <Download className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <span>Import Chats from Claude Code</span>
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
            Reads your local Claude Code &amp; Claude Desktop transcripts (100% read-only). Worktree subchats are automatically grouped under their parent project and nested under the threads that spawned them.
          </p>

          {loading ? (
            <div className="py-12 flex flex-col items-center gap-2 text-slate-400">
              <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
              <span>Scanning ~/.claude/projects/...</span>
            </div>
          ) : error ? (
            <div className="p-3 rounded-lg bg-rose-500/15 border border-rose-500/30 text-rose-200">
              {error}
            </div>
          ) : !preview || preview.projects.length === 0 ? (
            <div className="p-4 rounded-xl bg-white/[0.03] border border-white/[0.08] text-slate-400 text-center space-y-1">
              <div className="font-medium text-slate-200">No Claude Code sessions found</div>
              <div className="text-[11.5px] font-mono text-slate-500">{preview?.scannedDir}</div>
            </div>
          ) : (
            <>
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
                          <div className="flex items-center gap-2.5 text-[11px] text-slate-400 shrink-0">
                            <span className="flex items-center gap-1" title="Main chats">
                              <MessageSquare className="w-3 h-3" />
                              {p.sessionCount}
                            </span>
                            {p.subsessionCount > 0 && (
                              <span
                                className="flex items-center gap-1 text-sky-300"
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
                        <div className="text-[11px] font-mono text-slate-500 truncate" title={p.cwd}>
                          {p.cwd}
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
              disabled={importing || selectedCwds.size === 0}
              onClick={() => void handleImport()}
              style={{ backgroundColor: selectedCwds.size > 0 ? 'var(--accent)' : undefined }}
              className={`flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-[12.5px] font-semibold transition-opacity ${
                selectedCwds.size > 0
                  ? 'text-slate-950 hover:opacity-90'
                  : 'bg-white/10 text-slate-500 cursor-not-allowed'
              }`}
            >
              {importing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>
                {importing
                  ? 'Importing...'
                  : `Import ${selectedCwds.size} Project${selectedCwds.size === 1 ? '' : 's'}`}
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
