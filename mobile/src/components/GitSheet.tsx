import React, { useState } from 'react';
import { Check, Copy, GitBranch, Loader2, RefreshCw, Terminal, X } from 'lucide-react';
import type { GitInfo, Project } from '../../../shared/types';

interface Props {
  open: boolean;
  project: Project | null;
  gitInfo: GitInfo | null;
  loading: boolean;
  selectedDiffFile: string | null;
  diffText: string;
  onClose: () => void;
  onRefresh: () => void;
  onSelectFile: (filePath: string) => void;
}

export const GitSheet: React.FC<Props> = ({
  open,
  project,
  gitInfo,
  loading,
  selectedDiffFile,
  diffText,
  onClose,
  onRefresh,
  onSelectFile,
}) => {
  const [copiedDiff, setCopiedDiff] = useState(false);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-40 flex flex-col justify-end">
      <div className="absolute inset-0 bg-black/65" onClick={onClose} />
      <div
        style={{ backgroundColor: 'var(--sidebar-bg)' }}
        className="relative z-10 max-h-[84dvh] rounded-t-2xl border-t border-white/15 flex flex-col safe-bottom shadow-2xl"
      >
        <div className="w-10 h-1 rounded-full bg-white/20 mx-auto mt-2 mb-1" />
        <div className="px-4 py-2.5 border-b border-white/[0.08] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <GitBranch className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
            <span className="font-semibold text-white text-[14.5px] truncate">
              {project?.name || 'Git'} {gitInfo?.branch ? `· ${gitInfo.branch}` : ''}
            </span>
            {gitInfo?.headShort && (
              <span className="text-[11px] font-mono text-slate-400 px-1.5 py-0.5 rounded bg-white/[0.06] shrink-0">
                {gitInfo.headShort}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onRefresh}
              className="p-1.5 rounded-lg text-slate-400 active:text-white"
              aria-label="Refresh Git"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 active:text-white"
              aria-label="Close Git sheet"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {loading && !gitInfo ? (
            <div className="py-8 flex items-center justify-center gap-2 text-slate-400 text-[13px]">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Loading Git status…</span>
            </div>
          ) : !gitInfo?.isRepo ? (
            <div className="py-8 text-center text-[13px] text-slate-400">
              This project is not a Git repository.
            </div>
          ) : (
            <>
              <div className="space-y-1.5">
                <div className="text-[11px] uppercase tracking-wider text-slate-500 font-semibold">
                  Changed Files ({gitInfo.changedFiles.length})
                </div>
                {gitInfo.changedFiles.length === 0 ? (
                  <div className="text-[13px] text-emerald-300">Working tree clean.</div>
                ) : (
                  gitInfo.changedFiles.map((f) => (
                    <button
                      key={`${f.status}:${f.path}`}
                      type="button"
                      onClick={() => onSelectFile(f.path)}
                      className={`w-full text-left px-3 py-2 rounded-xl border text-[12.5px] font-mono flex items-center gap-2 ${
                        selectedDiffFile === f.path
                          ? 'bg-sky-500/15 border-sky-400/40 text-white'
                          : 'bg-white/[0.03] border-white/[0.08] text-slate-200'
                      }`}
                    >
                      <span
                        className={`w-5 shrink-0 font-semibold ${
                          f.status.includes('A') || f.status.includes('?')
                            ? 'text-emerald-300'
                            : f.status.includes('D')
                              ? 'text-rose-300'
                              : 'text-amber-300'
                        }`}
                      >
                        {f.status}
                      </span>
                      <span className="truncate">{f.path}</span>
                    </button>
                  ))
                )}
              </div>

              {selectedDiffFile && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[11px] uppercase tracking-wider text-slate-500 font-semibold flex items-center gap-1.5 min-w-0">
                      <Terminal className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{selectedDiffFile}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(diffText).catch(() => {});
                        setCopiedDiff(true);
                        setTimeout(() => setCopiedDiff(false), 1500);
                      }}
                      className="flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.07] text-[11px] text-slate-300 shrink-0"
                    >
                      {copiedDiff ? (
                        <Check className="w-3 h-3 text-emerald-400" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      <span>{copiedDiff ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                  <pre className="rounded-xl bg-black/55 border border-white/[0.09] p-3 text-[11px] font-mono overflow-x-auto max-h-72 whitespace-pre">
                    {diffText.split(/\r?\n/).map((line, i) => (
                      <div
                        key={i}
                        className={
                          line.startsWith('+') && !line.startsWith('+++')
                            ? 'text-emerald-300 bg-emerald-500/10'
                            : line.startsWith('-') && !line.startsWith('---')
                              ? 'text-rose-300 bg-rose-500/10'
                              : line.startsWith('@@')
                                ? 'text-sky-300'
                                : 'text-slate-400'
                        }
                      >
                        {line || ' '}
                      </div>
                    ))}
                  </pre>
                </div>
              )}

              {gitInfo.recentCommits.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] uppercase tracking-wider text-slate-500 font-semibold">
                    Recent Commits
                  </div>
                  {gitInfo.recentCommits.slice(0, 8).map((c) => (
                    <div
                      key={c.hash}
                      className="px-3 py-2 rounded-xl bg-white/[0.03] border border-white/[0.07] text-[12px] flex items-center gap-2"
                    >
                      <span className="font-mono text-sky-300 shrink-0">{c.hash}</span>
                      <span className="text-slate-200 truncate flex-1">{c.subject}</span>
                      <span className="text-slate-500 text-[11px] shrink-0">{c.relativeTime}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
