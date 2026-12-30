import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRightLeft,
  BarChart3,
  ExternalLink,
  House,
  Columns2,
  Download,
  FileText,
  Folder,
  FolderTree,
  Globe,
  MessageSquare,
  MoveHorizontal,
  Pencil,
  Plus,
  RotateCw,
  Search,
  Settings,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { Project, ProviderId, ProviderStatus, Session } from '../../shared/types';
import { isProviderOffered } from '../../shared/providerAvailability';
import { getProjectDisplayName } from '../../shared/projectName';
import { dotPaletteLabels } from '../../shared/dotsUi';
import { DotIcon } from './DotIcon';

export interface PaletteItem {
  id: string;
  group: 'Actions' | 'Sessions' | 'Projects' | 'Models';
  label: string;
  subtitle?: string;
  shortcut?: string;
  icon: React.ReactNode;
  onSelect: (opts: { split?: boolean }) => void;
}

interface IndexedPaletteItem {
  item: PaletteItem;
  haystack: string;
}

const PaletteRow = React.memo<{
  item: PaletteItem;
  idx: number;
  showGroupHeader: boolean;
  isSelected: boolean;
  onHoverIdx: (idx: number) => void;
  onRun: (item: PaletteItem, split: boolean) => void;
}>(function PaletteRow({ item, idx, showGroupHeader, isSelected, onHoverIdx, onRun }) {
  return (
    <React.Fragment>
      {showGroupHeader && (
        <div className="px-2.5 pt-2 pb-1 text-[11px] uppercase tracking-wider text-slate-500 font-semibold">
          {item.group}
        </div>
      )}
      <button
        type="button"
        onMouseEnter={() => onHoverIdx(idx)}
        onClick={(e) => onRun(item, e.shiftKey)}
        className={`w-full flex items-center justify-between gap-3 px-3 py-2 rounded-lg text-left transition-colors ${
          isSelected
            ? 'bg-white/[0.12] text-white'
            : 'text-slate-300 hover:bg-white/[0.06]'
        }`}
      >
        <span className="flex items-center gap-2.5 min-w-0">
          <span className="shrink-0">{item.icon}</span>
          <span className="min-w-0">
            <span className="block text-[13.5px] font-medium truncate">{item.label}</span>
            {item.subtitle && (
              <span className="block text-[11.5px] text-slate-400 truncate">
                {item.subtitle}
              </span>
            )}
          </span>
        </span>
        {item.shortcut && (
          <span className="text-[11px] font-mono text-slate-500 shrink-0 px-1.5 py-0.5 rounded bg-white/[0.05]">
            {item.shortcut}
          </span>
        )}
      </button>
    </React.Fragment>
  );
});

interface Props {
  open: boolean;
  onClose: () => void;
  projects: Project[];
  sessions: Session[];
  activeSession: Session | null;
  isSplitActive: boolean;
  isBrowserOpen: boolean;
  isFileBrowserOpen?: boolean;
  ollamaModels: string[];
  onSelectSession: (sessionId: string, split?: boolean) => void;
  onNewSessionInProject: (projectId: string | null) => void;
  onRenameProject?: (project: Project) => void;
  onToggleSplit: () => void;
  onToggleBrowser: () => void;
  onToggleFileBrowser?: () => void;
  onOpenHome?: () => void;
  onOpenDots?: () => void;
  /** The user's own Dot name; '' while unknown. */
  dotName?: string;
  onOpenDotsExternal?: () => void;
  onOpenImageCompare?: () => void;
  onPreviewFile?: (filePath: string) => void;
  projectFiles?: string[];
  onOpenHandoff: () => void;
  onCompactSession: () => void;
  onClearSession: () => void;
  onOpenSettings: (tab?: 'themes' | 'clis' | 'discord') => void;
  onOpenUsageDashboard: () => void;
  onOpenImportClaude: () => void;
  onRelaunchApp: () => void;
  onSwitchModel: (provider: ProviderId, model: string) => void;
  providerStatuses: ProviderStatus[];
}

const CommandPaletteInner: React.FC<Props> = ({
  open,
  onClose,
  projects,
  sessions,
  activeSession,
  isSplitActive,
  isBrowserOpen,
  isFileBrowserOpen,
  ollamaModels,
  onSelectSession,
  onNewSessionInProject,
  onRenameProject,
  onToggleSplit,
  onToggleBrowser,
  onToggleFileBrowser,
  onOpenHome,
  onOpenDots,
  dotName,
  onOpenDotsExternal,
  onOpenImageCompare,
  onPreviewFile,
  projectFiles = [],
  onOpenHandoff,
  onCompactSession,
  onClearSession,
  onOpenSettings,
  onOpenUsageDashboard,
  onOpenImportClaude,
  onRelaunchApp,
  onSwitchModel,
  providerStatuses,
}) => {
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIdx(0);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [
      {
        id: 'act:new',
        group: 'Actions',
        label: 'New session',
        subtitle: 'Start a fresh thread',
        icon: <Plus className="w-4 h-4 text-brand-400" />,
        onSelect: () => onNewSessionInProject(null),
      },
      {
        id: 'act:split',
        group: 'Actions',
        label: isSplitActive ? 'Close split view' : 'Open side-by-side split view',
        subtitle: 'Work in two sessions simultaneously',
        shortcut: '/split',
        icon: <Columns2 className="w-4 h-4 text-brand-300" />,
        onSelect: () => onToggleSplit(),
      },
      ...(onToggleFileBrowser
        ? [
            {
              id: 'act:file-browser',
              group: 'Actions' as const,
              label: isFileBrowserOpen ? 'Hide project file browser' : 'Open project file browser',
              subtitle: 'Browse folders and open files in the built-in viewer',
              shortcut: 'Ctrl+Shift+E',
              icon: <FolderTree className="w-4 h-4 text-amber-300" />,
              onSelect: () => onToggleFileBrowser(),
            },
          ]
        : []),
      ...(onOpenHome
        ? [
            {
              id: 'act:home',
              group: 'Actions' as const,
              label: 'Open Home (Roadmap)',
              subtitle: 'Roadmap dashboard: task queue, dependency map, usage burndown and the PM agent',
              shortcut: 'Ctrl+Shift+M',
              icon: <House className="w-4 h-4 text-emerald-300" />,
              onSelect: () => onOpenHome(),
            },
          ]
        : []),
      ...(onOpenDots
        ? [
            {
              id: 'act:dots',
              group: 'Actions' as const,
              label: dotPaletteLabels(dotName).toggle,
              subtitle: dotPaletteLabels(dotName).toggleHint,
              shortcut: 'Ctrl+Shift+D',
              icon: <DotIcon className="w-4 h-4 text-brand-300" />,
              onSelect: () => onOpenDots(),
            },
          ]
        : []),
      ...(onOpenDotsExternal
        ? [
            {
              id: 'act:dots-external',
              group: 'Actions' as const,
              label: dotPaletteLabels(dotName).external,
              subtitle: 'Launch or focus chatgpt.com/dots in a Chrome/Edge app window',
              icon: <ExternalLink className="w-4 h-4 text-brand-300" />,
              onSelect: () => onOpenDotsExternal(),
            },
          ]
        : []),
      {
        id: 'act:browser',
        group: 'Actions',
        label: isBrowserOpen ? 'Close in-app browser' : 'Open in-app browser',
        subtitle: 'Browse docs or let models research the web visibly',
        shortcut: 'Ctrl+B',
        icon: <Globe className="w-4 h-4 text-brand-300" />,
        onSelect: () => onToggleBrowser(),
      },
      ...(onOpenImageCompare
        ? [
            {
              id: 'act:compare-images',
              group: 'Actions' as const,
              label: 'Compare two images (Before/After slider)',
              subtitle: 'Drag a split slider across two screenshots or renders',
              icon: <MoveHorizontal className="w-4 h-4 text-rose-300" />,
              onSelect: () => onOpenImageCompare(),
            },
          ]
        : []),
      {
        id: 'act:relaunch',
        group: 'Actions',
        label: 'Relaunch Chud Code',
        subtitle: 'Cleanly restart the app to pick up new builds',
        shortcut: 'Ctrl+Shift+R',
        icon: <RotateCw className="w-4 h-4 text-emerald-300" />,
        onSelect: () => onRelaunchApp(),
      },
      {
        id: 'act:usage',
        group: 'Actions',
        label: 'Open Usage & Limits Dashboard',
        subtitle: 'Tokens, spend, and provider quotas',
        icon: <BarChart3 className="w-4 h-4 text-amber-300" />,
        onSelect: () => onOpenUsageDashboard(),
      },
      {
        id: 'act:settings',
        group: 'Actions',
        label: 'Open Settings & Themes',
        subtitle: 'Themes, wallpapers, CLIs, Discord RPC',
        icon: <Settings className="w-4 h-4 text-slate-300" />,
        onSelect: () => onOpenSettings('themes'),
      },
      {
        id: 'act:import',
        group: 'Actions',
        label: 'Import Chats (Claude, GPT, Gemini)',
        subtitle: 'Scan local Claude Code, Codex, and Gemini transcripts',
        icon: <Download className="w-4 h-4 text-amber-300" />,
        onSelect: () => onOpenImportClaude(),
      },
    ];

    if (activeSession) {
      out.splice(
        1,
        0,
        {
          id: 'act:handoff',
          group: 'Actions',
          label: 'Hand off active session to another CLI',
          subtitle: `Package git state + context from "${activeSession.title}"`,
          shortcut: '/handoff',
          icon: <ArrowRightLeft className="w-4 h-4 text-brand-300" />,
          onSelect: () => onOpenHandoff(),
        },
        {
          id: 'act:compact',
          group: 'Actions',
          label: 'Compact active session context',
          subtitle: 'Summarize conversation history to free context window',
          shortcut: '/compact',
          icon: <Sparkles className="w-4 h-4 text-brand-300" />,
          onSelect: () => onCompactSession(),
        },
        {
          id: 'act:clear',
          group: 'Actions',
          label: 'Clear active session messages',
          subtitle: 'Reset thread messages and CLI resume state',
          shortcut: '/clear',
          icon: <Trash2 className="w-4 h-4 text-rose-300" />,
          onSelect: () => onClearSession(),
        }
      );
    }

    const sortedSessions = [...sessions]
      .filter((s) => !s.archived && !s.originToolUseId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const s of sortedSessions) {
      const proj = projectMap.get(s.projectId);
      out.push({
        id: `sess:${s.id}`,
        group: 'Sessions',
        label: s.title,
        subtitle: `${proj ? getProjectDisplayName(proj) : 'General'} · ${s.provider === 'antigravity' ? 'Gemini' : s.provider === 'codex' ? 'GPT' : s.provider === 'ollama' ? 'Qwen' : s.provider}`,
        shortcut: 'Shift+Enter split',
        icon: <MessageSquare className="w-4 h-4 text-slate-400" />,
        onSelect: ({ split }) => onSelectSession(s.id, split),
      });
    }

    for (const p of projects) {
      const label = getProjectDisplayName(p);
      out.push({
        id: `proj:${p.id}`,
        group: 'Projects',
        label: `New session in ${label}`,
        subtitle: label,
        icon: <Folder className="w-4 h-4 text-amber-300/80" />,
        onSelect: () => onNewSessionInProject(p.id),
      });
      if (onRenameProject) {
        out.push({
          id: `proj-rename:${p.id}`,
          group: 'Projects',
          label: `Rename project: ${label}`,
          subtitle: 'Change display name in Chud Code and Discord Rich Presence',
          icon: <Pencil className="w-4 h-4 text-slate-400" />,
          onSelect: () => onRenameProject(p),
        });
      }
    }

    const modelChoices: { provider: ProviderId; model: string; label: string }[] = [
      { provider: 'claude', model: 'claude-opus-5-6', label: 'Switch model → Opus 5.6 (Claude)' },
      { provider: 'claude', model: 'claude-sonnet-5-6', label: 'Switch model → Sonnet 5.6 (Claude)' },
      { provider: 'claude', model: 'claude-haiku-5-5', label: 'Switch model → Haiku 5.5 (Claude)' },
      { provider: 'claude', model: 'claude-opus-5-5', label: 'Switch model → Opus 5.5 (Claude, older)' },
      { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Switch model → Sonnet 5.5 (Claude, older)' },
      { provider: 'antigravity', model: 'gemini-4-neon', label: 'Switch model → Gemini 4 Neon' },
      ...ollamaModels.slice(0, 4).map((m) => ({
        provider: 'ollama' as const,
        model: m,
        label: `Switch model → ${m} (Local Qwen)`,
      })),
    ];
    for (const mc of modelChoices) {
      if (!isProviderOffered(providerStatuses, mc.provider)) continue;
      out.push({
        id: `model:${mc.provider}:${mc.model}`,
        group: 'Models',
        label: mc.label,
        icon: <Sparkles className="w-4 h-4 text-brand-400/80" />,
        onSelect: () => onSwitchModel(mc.provider, mc.model),
      });
    }

    if (onPreviewFile && projectFiles.length > 0) {
      const priorityRe = /\.(?:md|fbx|glb|gltf|obj|stl|vrm|blend)$/i;
      const ordered = [
        ...projectFiles.filter((f) => priorityRe.test(f)),
        ...projectFiles.filter((f) => !priorityRe.test(f)),
      ].slice(0, 220);
      for (const f of ordered) {
        out.push({
          id: `file:${f}`,
          group: 'Projects',
          label: `Preview ${f.split('/').pop() || f}`,
          subtitle: f,
          icon: <FileText className="w-4 h-4 text-brand-300/80" />,
          onSelect: () => onPreviewFile(f),
        });
      }
    }

    return out;
  }, [
    activeSession,
    dotName,
    isBrowserOpen,
    isFileBrowserOpen,
    isSplitActive,
    ollamaModels,
    onClearSession,
    onCompactSession,
    onNewSessionInProject,
    onOpenHandoff,
    onOpenImageCompare,
    onOpenImportClaude,
    onOpenHome,
    onOpenSettings,
    onOpenUsageDashboard,
    onPreviewFile,
    onRelaunchApp,
    onSelectSession,
    onSwitchModel,
    onToggleBrowser,
    onToggleFileBrowser,
    onToggleSplit,
    projectFiles,
    projectMap,
    projects,
    providerStatuses,
    sessions,
  ]);

  const indexedItems = useMemo<IndexedPaletteItem[]>(
    () =>
      items.map((item) => ({
        item,
        haystack: `${item.label} ${item.subtitle || ''} ${item.group} ${item.shortcut || ''}`.toLowerCase(),
      })),
    [items]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 30);
    const terms = q.split(/\s+/);
    const matches: PaletteItem[] = [];
    for (let i = 0; i < indexedItems.length; i++) {
      const entry = indexedItems[i];
      let ok = true;
      for (let t = 0; t < terms.length; t++) {
        if (!entry.haystack.includes(terms[t])) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matches.push(entry.item);
        if (matches.length >= 40) break;
      }
    }
    return matches;
  }, [items, indexedItems, query]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  const handleHoverIdx = React.useCallback((idx: number) => {
    setSelectedIdx((prev) => (prev === idx ? prev : idx));
  }, []);

  const runItem = React.useCallback(
    (item: PaletteItem | undefined, split = false) => {
      if (!item) return;
      onClose();
      item.onSelect({ split });
    },
    [onClose]
  );

  if (!open) return null;

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[70] bg-black/65 backdrop-blur-sm flex items-start justify-center pt-[12vh] px-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{ backgroundColor: 'color-mix(in srgb, var(--sidebar-bg) 96%, #000)' }}
        className="w-full max-w-[600px] rounded-2xl border border-white/15 shadow-2xl overflow-hidden flex flex-col max-h-[68vh]"
      >
        <div className="flex items-center gap-3 px-4 py-3 border-b border-white/[0.08]">
          <Search className="w-4 h-4 text-slate-400 shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIdx((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIdx((i) =>
                  filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0
                );
              } else if (e.key === 'Enter') {
                e.preventDefault();
                runItem(filtered[selectedIdx], e.shiftKey);
              }
            }}
            placeholder="Jump to session, project, model, or action..."
            className="flex-1 bg-transparent text-[14.5px] text-white placeholder:text-slate-500 focus:outline-none"
          />
          <kbd className="px-1.5 py-0.5 rounded bg-white/[0.08] text-[11px] font-mono text-slate-400">
            Esc
          </kbd>
        </div>

        <div className="flex-1 overflow-y-auto composited-scroll p-2 space-y-1">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-[13.5px] text-slate-500">
              No matching commands or sessions.
            </div>
          ) : (
            filtered.map((item, idx) => {
              const prevGroup = idx > 0 ? filtered[idx - 1].group : null;
              return (
                <PaletteRow
                  key={item.id}
                  item={item}
                  idx={idx}
                  showGroupHeader={item.group !== prevGroup}
                  isSelected={idx === selectedIdx}
                  onHoverIdx={handleHoverIdx}
                  onRun={runItem}
                />
              );
            })
          )}
        </div>

        <div className="px-4 py-2 border-t border-white/[0.07] bg-black/25 flex items-center justify-between text-[11.5px] text-slate-500">
          <span>↑↓ Navigate · Enter Select · Shift+Enter Split session</span>
          <span>Ctrl+K</span>
        </div>
      </div>
    </div>
  );
};

/** Mounts the palette only while open, so its item lists aren't rebuilt on every app update while closed. */
export const CommandPalette: React.FC<Props> = (props) => (props.open ? <CommandPaletteInner {...props} /> : null);
