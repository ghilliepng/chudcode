import React, { useEffect, useRef, useState } from 'react';
import { FolderOpen, FolderPlus, Loader2, X } from 'lucide-react';
import type { Project } from '../../shared/types';

interface Props {
  onClose: () => void;
  onCreated: (project: Project, warning?: string) => void;
}

const BAD_CHARS = /[<>:"/\\|?*\x00-\x1f]/;

export const NewProjectModal: React.FC<Props> = ({ onClose, onCreated }) => {
  const [name, setName] = useState('');
  const [parentDir, setParentDir] = useState('');
  const [gitInit, setGitInit] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  // onClose is a new function on every App render; reading it through a ref keeps the effects from re-running
  // (which reset the chosen folder and stole focus back to the name field while anything streamed).
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Once, on open: the default location and focus.
  useEffect(() => {
    let active = true;
    void window.commandDeck
      .getNewProjectDefaults()
      .then((d) => {
        if (active) setParentDir((cur) => cur || d.parentDir);
      })
      .catch(() => {});
    nameRef.current?.focus();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const trimmed = name.trim();
  const localError = trimmed && BAD_CHARS.test(trimmed) ? 'A name can\'t contain < > : " / \\ | ? *' : null;
  const canCreate = Boolean(trimmed && parentDir && !localError && !busy);
  const preview = trimmed && parentDir ? `${parentDir.replace(/[\\/]+$/, '')}\\${trimmed}` : '';

  const chooseLocation = async () => {
    const picked = await window.commandDeck.pickFolder();
    if (picked) setParentDir(picked);
  };

  const create = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.commandDeck.createProject({ name: trimmed, parentDir, gitInit });
      if (!res.ok || !res.project) {
        setError(res.error || 'Could not create the project.');
        return;
      }
      onCreated(res.project, res.gitWarning);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-6">
      <div
        style={{ backgroundColor: 'var(--sidebar-bg)' }}
        className="w-full max-w-[480px] rounded-2xl border border-white/15 shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/[0.08]">
          <div className="flex items-center gap-2 font-semibold text-white text-[14.5px]">
            <FolderPlus className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <span>New project</span>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          className="p-5 space-y-4 text-[12.5px]"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <label className="block space-y-1.5">
            <span className="text-slate-300">Name</span>
            <input
              ref={nameRef}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="my-new-project"
              maxLength={100}
              className="w-full bg-white/[0.04] border border-white/[0.1] rounded-lg px-3 py-2 text-[13.5px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-white/25"
            />
          </label>

          <div className="space-y-1.5">
            <span className="text-slate-300">Location</span>
            <div className="flex items-center gap-2">
              <div className="flex-1 min-w-0 truncate bg-white/[0.03] border border-white/[0.08] rounded-lg px-3 py-2 text-slate-300 font-mono text-[12px]" title={parentDir}>
                {parentDir || '…'}
              </div>
              <button
                type="button"
                onClick={() => void chooseLocation()}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-slate-200 shrink-0"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>Change…</span>
              </button>
            </div>
          </div>

          <label className="flex items-center gap-2 text-slate-300 cursor-pointer select-none">
            <input type="checkbox" checked={gitInit} onChange={(e) => setGitInit(e.target.checked)} className="accent-current" />
            <span>Initialise a git repository</span>
          </label>

          {preview && !localError && (
            <div className="text-slate-500">
              Creates <span className="font-mono text-slate-300 break-all">{preview}</span>
            </div>
          )}
          {(localError || error) && (
            <div className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-rose-200">{localError || error}</div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg text-[12.5px] bg-white/[0.07] hover:bg-white/[0.12] text-slate-200"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canCreate}
              style={{ backgroundColor: canCreate ? 'var(--accent)' : undefined }}
              className={`flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-[12.5px] font-semibold transition-opacity ${
                canCreate ? 'text-primary-foreground hover:opacity-90' : 'bg-white/10 text-slate-500 cursor-not-allowed'
              }`}
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{busy ? 'Creating…' : 'Create'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
