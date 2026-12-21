import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Folder, FolderPlus, Plus, Search } from 'lucide-react';
import type { Project } from '../../../shared/types';
import { ProjectAvatar } from './ProjectAvatar';

interface ProjectScopeMenuProps {
  projects: Project[];
  scopedProjectIds: string[];
  onSetScopeIds: (ids: string[]) => void;
  onToggleScopeId: (id: string) => void;
  onAddProject: () => void;
  onNewProject?: () => void;
}

/**
 * 1:1 port of t3code's `SidebarProjectScopeMenu`:
 * Filters the Threads sidebar to one or more projects (click = single project,
 * Shift+click = toggle multi-select), with inline search + Add/New project shortcuts.
 */
const MENU_WIDTH = 256; // matches w-64
const VIEWPORT_MARGIN = 8;

export const ProjectScopeMenu: React.FC<ProjectScopeMenuProps> = ({
  projects,
  scopedProjectIds,
  onSetScopeIds,
  onToggleScopeId,
  onAddProject,
  onNewProject,
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [popupPos, setPopupPos] = useState<{ left: number; top: number } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const computePopupPos = (): { left: number; top: number } | null => {
    const btn = buttonRef.current;
    if (!btn) return null;
    const rect = btn.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN);
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.right - MENU_WIDTH, maxLeft));
    return { left, top: rect.bottom + 4 };
  };

  useEffect(() => {
    if (!open) {
      setQuery('');
      setPopupPos(null);
      return;
    }
    setPopupPos(computePopupPos());
    requestAnimationFrame(() => inputRef.current?.focus());
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onResize = () => {
      setPopupPos(computePopupPos());
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  const scopedSet = useMemo(() => new Set(scopedProjectIds), [scopedProjectIds]);
  const scopedProjects = useMemo(
    () => projects.filter((p) => scopedSet.has(p.id)),
    [projects, scopedSet]
  );

  const lower = query.trim().toLowerCase();
  const filteredProjects = useMemo(
    () => (lower ? projects.filter((p) => p.name.toLowerCase().includes(lower)) : projects),
    [projects, lower]
  );

  const tooltip =
    scopedProjects.length > 0
      ? `Projects: ${scopedProjects.map((p) => p.name).join(', ')} (Shift+click to multi-select)`
      : 'Filter by project (Shift+click to multi-select)';

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => {
          if (open) {
            setOpen(false);
          } else {
            setPopupPos(computePopupPos());
            setOpen(true);
          }
        }}
        title={tooltip}
        aria-label={tooltip}
        className={`relative h-7 min-w-7 px-1 inline-flex items-center justify-center rounded-md transition-colors ${
          scopedProjects.length > 0 || open
            ? 'bg-white/[0.11] text-white'
            : 'text-slate-400 hover:bg-white/[0.07] hover:text-white'
        }`}
      >
        {scopedProjects.length > 1 ? (
          <span className="flex items-center">
            {scopedProjects.slice(0, 2).map((p, idx) => (
              <span
                key={p.id}
                className={idx === 0 ? 'flex' : '-ml-1 flex rounded-[4px] ring-2 ring-[#0f131c]'}
              >
                <ProjectAvatar projectId={p.id} name={p.name} className="w-3.5 h-3.5" />
              </span>
            ))}
          </span>
        ) : scopedProjects[0] ? (
          <ProjectAvatar
            projectId={scopedProjects[0].id}
            name={scopedProjects[0].name}
            className="w-4 h-4"
          />
        ) : (
          <Folder className="w-4 h-4" />
        )}
      </button>

      {open && popupPos && (
        <div
          style={{
            backgroundColor: 'var(--sidebar-bg)',
            left: popupPos.left,
            top: popupPos.top,
          }}
          className="fixed z-50 w-64 max-w-[calc(100vw-16px)] rounded-lg border border-white/15 shadow-2xl overflow-hidden text-[12.5px]"
        >
          <div className="p-1.5 border-b border-white/[0.08]">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search projects..."
                className="w-full bg-white/[0.04] border border-white/[0.08] rounded pl-7 pr-2 py-1 text-[12px] text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-white/20"
              />
            </div>
          </div>

          <div className="max-h-72 overflow-y-auto py-1">
            {!lower && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onAddProject();
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-slate-300 hover:bg-white/[0.07] hover:text-white"
                >
                  <FolderPlus className="w-4 h-4 shrink-0 text-slate-400" />
                  <span className="truncate">Add project folder</span>
                </button>
                {onNewProject && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onNewProject();
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-slate-300 hover:bg-white/[0.07] hover:text-white"
                  >
                    <Plus className="w-4 h-4 shrink-0 text-slate-400" />
                    <span className="truncate">New project…</span>
                  </button>
                )}
                <div className="my-1 border-t border-white/[0.07]" />
                <button
                  type="button"
                  onClick={() => {
                    onSetScopeIds([]);
                    setOpen(false);
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-slate-200 hover:bg-white/[0.07]"
                >
                  <span className="relative flex shrink-0">
                    <Folder className="w-4 h-4 text-slate-400" />
                    {scopedProjectIds.length === 0 && (
                      <span
                        style={{ backgroundColor: 'var(--accent)' }}
                        className="absolute -right-1 -bottom-1 grid w-3 h-3 place-items-center rounded-full ring-2 ring-[#0f131c]"
                      >
                        <Check className="w-2 h-2 text-slate-950" strokeWidth={3.5} />
                      </span>
                    )}
                  </span>
                  <span className="truncate flex-1">All projects</span>
                </button>
              </>
            )}

            {filteredProjects.length === 0 ? (
              <div className="px-3 py-4 text-center text-[11.5px] text-slate-500">
                No matching projects.
              </div>
            ) : (
              filteredProjects.map((p) => {
                const selected = scopedSet.has(p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={(e) => {
                      if (e.shiftKey) {
                        onToggleScopeId(p.id);
                      } else {
                        onSetScopeIds([p.id]);
                        setOpen(false);
                      }
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-slate-200 hover:bg-white/[0.07]"
                    title={`${p.path}\nClick to filter, Shift+click to toggle`}
                  >
                    <span className="relative flex shrink-0">
                      <ProjectAvatar projectId={p.id} name={p.name} className="w-4 h-4" />
                      {selected && (
                        <span
                          style={{ backgroundColor: 'var(--accent)' }}
                          className="absolute -right-1 -bottom-1 grid w-3 h-3 place-items-center rounded-full ring-2 ring-[#0f131c]"
                        >
                          <Check className="w-2 h-2 text-slate-950" strokeWidth={3.5} />
                        </span>
                      )}
                    </span>
                    <span className="truncate flex-1">{p.name}</span>
                  </button>
                );
              })
            )}
          </div>
          {projects.length > 1 && (
            <div className="px-2.5 py-1 border-t border-white/[0.07] text-[10.5px] text-slate-500">
              Shift+click to filter multiple projects
            </div>
          )}
        </div>
      )}
    </div>
  );
};
