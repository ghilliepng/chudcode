import React, { useEffect, useRef, useState } from 'react';
import { Loader2, Pencil, X } from 'lucide-react';
import type { Project } from '../../shared/types';
import {
  getProjectDisplayName,
  MAX_PROJECT_DISPLAY_NAME_LENGTH,
  normalizeProjectDisplayName,
} from '../../shared/projectName';

interface Props {
  project: Project;
  onClose: () => void;
  onSave: (projectId: string, displayName: string) => Promise<Project | null>;
}

export const RenameProjectModal: React.FC<Props> = ({ project, onClose, onSave }) => {
  const initialName = getProjectDisplayName(project);
  const [name, setName] = useState(initialName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [project.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const normalized = normalizeProjectDisplayName(name);
  const canSave = Boolean(normalized && !busy);

  const submit = async () => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await onSave(project.id, normalized);
      if (!updated) {
        setError('Could not rename project.');
        return;
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="rename-project-modal-title"
        style={{ backgroundColor: 'var(--sidebar-bg)' }}
        className="w-full max-w-[460px] rounded-2xl border border-white/15 shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/[0.08]">
          <div className="flex items-center gap-2 font-semibold text-white text-[14.5px]">
            <Pencil className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <span id="rename-project-modal-title">Rename project</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white disabled:opacity-50"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          className="p-5 space-y-4 text-[12.5px]"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label className="block space-y-1.5">
            <span className="text-slate-300">Display name</span>
            <input
              ref={inputRef}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Enter project display name"
              maxLength={MAX_PROJECT_DISPLAY_NAME_LENGTH}
              className="w-full bg-white/[0.04] border border-white/[0.1] rounded-lg px-3 py-2 text-[13.5px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-white/25"
            />
          </label>

          <div className="space-y-1 text-[11.5px] text-slate-400">
            <p>
              Updates the name shown across Chud Code and Discord Rich Presence. Your folder, repository,
              branches, worktrees, and sessions stay untouched.
            </p>
            <div
              className="truncate rounded-md bg-white/[0.03] border border-white/[0.07] px-2.5 py-1.5 font-mono text-[11px] text-slate-400"
              title={project.path}
            >
              {project.path}
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-rose-200">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="px-3.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-slate-200 text-[13px] disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canSave}
              style={canSave ? { backgroundColor: 'var(--accent)' } : undefined}
              className={`inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-[13px] font-medium transition-opacity ${
                canSave
                  ? 'text-primary-foreground hover:opacity-90'
                  : 'bg-white/[0.08] text-slate-500 cursor-not-allowed'
              }`}
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Save</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
