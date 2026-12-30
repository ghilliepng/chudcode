import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AtSign,
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  FileArchive,
  FileCode2,
  FileJson,
  FileText,
  Film,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Image as ImageIcon,
  Loader2,
  Music,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type { GitInfo, Project, ProjectDirEntry } from '../../shared/types';
import { getProjectDisplayName } from '../../shared/projectName';

interface Props {
  project: Project | null;
  gitInfo: GitInfo | null;
  activeFilePath?: string | null;
  onOpenFile: (absPath: string) => void;
  onMentionFile: (relPath: string) => void;
  onRefreshGit?: () => void;
  onAddProject?: () => void;
  onClose: () => void;
}

const WIDTH_STORAGE_KEY = 'chudcode.fileBrowserWidthPx';
const MIN_WIDTH = 200;
const MAX_WIDTH = 440;
const DEFAULT_WIDTH = 260;

function getInitialWidth(): number {
  try {
    const saved = Number(localStorage.getItem(WIDTH_STORAGE_KEY));
    if (Number.isFinite(saved) && saved >= MIN_WIDTH && saved <= MAX_WIDTH) return saved;
  } catch {
    // ignore
  }
  return DEFAULT_WIDTH;
}

function normalizePath(p: string): string {
  return p
    .replace(/^file:\/\//i, '')
    .replace(/^\/([a-zA-Z]:)/, '$1')
    .replace(/#L\d+(?:-L\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .toLowerCase();
}

function getFileIcon(name: string, isDirectory: boolean, isOpen?: boolean) {
  if (isDirectory) {
    return isOpen ? (
      <FolderOpen className="w-3.5 h-3.5 text-amber-300/90 shrink-0" />
    ) : (
      <Folder className="w-3.5 h-3.5 text-amber-300/75 shrink-0" />
    );
  }

  const lower = name.toLowerCase();
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.')) : '';

  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.svg'].includes(ext)) {
    return <ImageIcon className="w-3.5 h-3.5 text-amber-300 shrink-0" />;
  }
  if (['.mp4', '.webm', '.mov', '.mkv', '.avi'].includes(ext)) {
    return <Film className="w-3.5 h-3.5 text-violet-300 shrink-0" />;
  }
  if (['.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac'].includes(ext)) {
    return <Music className="w-3.5 h-3.5 text-fuchsia-300 shrink-0" />;
  }
  if (['.glb', '.gltf', '.fbx', '.obj', '.stl', '.vrm', '.blend'].includes(ext)) {
    return <Box className="w-3.5 h-3.5 text-orange-300 shrink-0" />;
  }
  if (['.md', '.mdx', '.markdown'].includes(ext)) {
    return <FileText className="w-3.5 h-3.5 text-emerald-300 shrink-0" />;
  }
  if (ext === '.pdf') {
    return <FileText className="w-3.5 h-3.5 text-rose-300 shrink-0" />;
  }
  if (['.json', '.jsonc', '.toml', '.yaml', '.yml', '.ini', '.env'].includes(ext) || lower.startsWith('.env')) {
    return <FileJson className="w-3.5 h-3.5 text-yellow-300/85 shrink-0" />;
  }
  if (['.ts', '.tsx'].includes(ext)) {
    return <FileCode2 className="w-3.5 h-3.5 text-sky-300 shrink-0" />;
  }
  if (['.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    return <FileCode2 className="w-3.5 h-3.5 text-amber-200 shrink-0" />;
  }
  if (['.css', '.scss', '.sass', '.less', '.html', '.htm', '.xml'].includes(ext)) {
    return <FileCode2 className="w-3.5 h-3.5 text-pink-300 shrink-0" />;
  }
  if (['.py', '.go', '.rs', '.cs', '.cpp', '.c', '.h', '.hpp', '.java', '.kt', '.rb', '.php', '.sh', '.ps1', '.bat', '.sql'].includes(ext)) {
    return <FileCode2 className="w-3.5 h-3.5 text-cyan-300 shrink-0" />;
  }
  if (['.zip', '.tar', '.gz', '.7z', '.rar'].includes(ext)) {
    return <FileArchive className="w-3.5 h-3.5 text-slate-400 shrink-0" />;
  }
  if (['.txt', '.log', '.csv'].includes(ext)) {
    return <FileText className="w-3.5 h-3.5 text-slate-400 shrink-0" />;
  }

  return <File className="w-3.5 h-3.5 text-slate-400 shrink-0" />;
}

function gitStatusStyle(status: string): { letter: string; textClass: string; dotClass: string; label: string } {
  const s = status.trim().toUpperCase();
  if (s === 'M') {
    return { letter: 'M', textClass: 'text-amber-300', dotClass: 'bg-amber-400', label: 'Modified' };
  }
  if (s === 'A') {
    return { letter: 'A', textClass: 'text-emerald-300', dotClass: 'bg-emerald-400', label: 'Added' };
  }
  if (s === '?' || s === '??') {
    return { letter: 'U', textClass: 'text-emerald-300/90', dotClass: 'bg-emerald-400/80', label: 'Untracked' };
  }
  if (s === 'D') {
    return { letter: 'D', textClass: 'text-rose-400', dotClass: 'bg-rose-400', label: 'Deleted' };
  }
  if (s === 'R') {
    return { letter: 'R', textClass: 'text-sky-300', dotClass: 'bg-sky-400', label: 'Renamed' };
  }
  return { letter: s.slice(0, 1) || '•', textClass: 'text-sky-300', dotClass: 'bg-sky-400', label: `Git: ${s}` };
}

export const FileBrowserPane: React.FC<Props> = ({
  project,
  gitInfo,
  activeFilePath,
  onOpenFile,
  onMentionFile,
  onRefreshGit,
  onAddProject,
  onClose,
}) => {
  const [widthPx, setWidthPx] = useState<number>(getInitialWidth);
  const [resizing, setResizing] = useState(false);
  const panelRef = useRef<HTMLElement | null>(null);
  const dragStartRef = useRef<{ startX: number; startW: number } | null>(null);

  const [entriesByDir, setEntriesByDir] = useState<Record<string, ProjectDirEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [includeIgnored, setIncludeIgnored] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<ProjectDirEntry[]>([]);
  const [searching, setSearching] = useState(false);
  const [copiedRelPath, setCopiedRelPath] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const loadGenRef = useRef(0);

  // Drag resize on left edge (mirrors DockPanel)
  useEffect(() => {
    if (!resizing) return;

    const onPointerMove = (e: PointerEvent) => {
      const st = dragStartRef.current;
      if (!st) return;
      const delta = st.startX - e.clientX;
      const next = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, st.startW + delta));
      setWidthPx(next);
    };

    const onPointerUp = () => {
      setResizing(false);
      dragStartRef.current = null;
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, [resizing]);

  useEffect(() => {
    if (!resizing) {
      try {
        localStorage.setItem(WIDTH_STORAGE_KEY, String(Math.round(widthPx)));
      } catch {
        // ignore
      }
    }
  }, [resizing, widthPx]);

  const loadDirectory = useCallback(
    async (projectPath: string, relDir: string, showIgnored: boolean, gen: number) => {
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        next.add(relDir);
        return next;
      });
      try {
        const items = await window.commandDeck.listProjectDir(projectPath, relDir, showIgnored);
        if (loadGenRef.current !== gen) return;
        setEntriesByDir((prev) => ({ ...prev, [relDir]: items }));
      } catch {
        if (loadGenRef.current !== gen) return;
        setEntriesByDir((prev) => ({ ...prev, [relDir]: [] }));
      } finally {
        setLoadingDirs((prev) => {
          if (!prev.has(relDir)) return prev;
          const next = new Set(prev);
          next.delete(relDir);
          return next;
        });
      }
    },
    []
  );

  // Reset tree whenever the active project changes
  const prevProjectPathRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const projectPath = project?.path;
    const isProjectSwitch = prevProjectPathRef.current !== projectPath;
    prevProjectPathRef.current = projectPath;

    const gen = ++loadGenRef.current;
    if (!projectPath) {
      setEntriesByDir({});
      setExpandedDirs(new Set());
      setLoadingDirs(new Set());
      setSearchQuery('');
      setSearchResults([]);
      return;
    }

    if (isProjectSwitch) {
      setExpandedDirs(new Set());
      setSearchQuery('');
      setSearchResults([]);
      setEntriesByDir({});
      void loadDirectory(projectPath, '', includeIgnored, gen);
      return;
    }

    // includeIgnored changed on same project: reload root + currently expanded dirs
    const dirsToReload = ['', ...Array.from(expandedDirsRef.current)];
    setEntriesByDir({});
    void Promise.all(dirsToReload.map((d) => loadDirectory(projectPath, d, includeIgnored, gen)));
  }, [project?.path, includeIgnored, loadDirectory]);

  // Debounced live project file search
  useEffect(() => {
    const projectPath = project?.path;
    const trimmed = searchQuery.trim();
    if (!projectPath || !trimmed) {
      setSearchResults([]);
      setSearching(false);
      return;
    }

    let active = true;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void window.commandDeck
        .searchProjectFiles(projectPath, trimmed, includeIgnored)
        .then((res) => {
          if (active) setSearchResults(res);
        })
        .catch(() => {
          if (active) setSearchResults([]);
        })
        .finally(() => {
          if (active) setSearching(false);
        });
    }, 160);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [project?.path, searchQuery, includeIgnored]);

  const handleRefresh = useCallback(async () => {
    if (!project?.path) return;
    setRefreshing(true);
    const gen = ++loadGenRef.current;
    const dirsToReload = ['', ...Array.from(expandedDirsRef.current)];
    try {
      onRefreshGit?.();
      await Promise.all(dirsToReload.map((d) => loadDirectory(project.path, d, includeIgnored, gen)));
      const trimmed = searchQuery.trim();
      if (trimmed) {
        const res = await window.commandDeck.searchProjectFiles(project.path, trimmed, includeIgnored);
        if (loadGenRef.current === gen) setSearchResults(res);
      }
    } finally {
      setRefreshing(false);
    }
  }, [project?.path, includeIgnored, loadDirectory, onRefreshGit, searchQuery]);

  const handleToggleDir = useCallback(
    (entry: ProjectDirEntry) => {
      if (!project?.path) return;
      const key = entry.relPath;
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
          if (!entriesByDir[key]) {
            void loadDirectory(project.path, key, includeIgnored, loadGenRef.current);
          }
        }
        return next;
      });
    },
    [project?.path, entriesByDir, includeIgnored, loadDirectory]
  );

  const handleCollapseAll = useCallback(() => {
    setExpandedDirs(new Set());
  }, []);

  const handleCopyRelPath = useCallback((relPath: string) => {
    void navigator.clipboard.writeText(relPath);
    setCopiedRelPath(relPath);
    window.setTimeout(() => {
      setCopiedRelPath((cur) => (cur === relPath ? null : cur));
    }, 1300);
  }, []);

  // Build git status maps for files & ancestor folders
  const { gitStatusByFile, gitDirtyDirs } = useMemo(() => {
    const fileMap = new Map<string, string>();
    const dirMap = new Map<string, string>();
    for (const f of gitInfo?.changedFiles || []) {
      const norm = f.path.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      fileMap.set(norm, f.status);
      const parts = norm.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dirKey = parts.slice(0, i).join('/');
        // Prioritize M/D over untracked ? if multiple statuses inside folder
        const existing = dirMap.get(dirKey);
        if (!existing || (existing === '?' && f.status !== '?')) {
          dirMap.set(dirKey, f.status);
        }
      }
    }
    return { gitStatusByFile: fileMap, gitDirtyDirs: dirMap };
  }, [gitInfo?.changedFiles]);

  const normActiveFile = useMemo(
    () => (activeFilePath ? normalizePath(activeFilePath) : null),
    [activeFilePath]
  );

  const isEntryActive = useCallback(
    (entry: ProjectDirEntry): boolean => {
      if (entry.isDirectory || !normActiveFile) return false;
      const normAbs = normalizePath(entry.absPath);
      const normRel = normalizePath(entry.relPath);
      return (
        normActiveFile === normAbs ||
        normActiveFile === normRel ||
        normActiveFile.endsWith(`/${normRel}`)
      );
    },
    [normActiveFile]
  );

  const renderRowActions = (entry: ProjectDirEntry) => (
    <div
      className="hidden group-hover:flex items-center gap-0.5 shrink-0 pl-1"
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={() => onMentionFile(entry.relPath)}
        className="p-1 rounded hover:bg-white/[0.14] text-slate-400 hover:text-brand-300 transition-colors"
        title={`Mention @${entry.relPath} in chat`}
      >
        <AtSign className="w-3 h-3" />
      </button>
      <button
        type="button"
        onClick={() => handleCopyRelPath(entry.relPath)}
        className="p-1 rounded hover:bg-white/[0.14] text-slate-400 hover:text-white transition-colors"
        title="Copy relative path"
      >
        {copiedRelPath === entry.relPath ? (
          <Check className="w-3 h-3 text-emerald-400" />
        ) : (
          <Copy className="w-3 h-3" />
        )}
      </button>
      <button
        type="button"
        onClick={() => void window.commandDeck.revealInExplorer(entry.absPath)}
        className="p-1 rounded hover:bg-white/[0.14] text-slate-400 hover:text-white transition-colors"
        title="Reveal in Explorer"
      >
        <ExternalLink className="w-3 h-3" />
      </button>
    </div>
  );

  const renderTreeNodes = (dirKey: string, depth: number): React.ReactNode => {
    const items = entriesByDir[dirKey];
    if (!items) return null;
    if (items.length === 0 && depth > 0) {
      return (
        <div
          style={{ paddingLeft: `${depth * 14 + 26}px` }}
          className="py-1 text-[11.5px] italic text-slate-600 select-none"
        >
          Empty folder
        </div>
      );
    }

    return items.map((entry) => {
      const key = entry.relPath;
      const normKey = key.toLowerCase();
      const isExpanded = entry.isDirectory && expandedDirs.has(key);
      const isLoading = entry.isDirectory && loadingDirs.has(key);
      const isActive = isEntryActive(entry);
      const gitStatus = entry.isDirectory ? gitDirtyDirs.get(normKey) : gitStatusByFile.get(normKey);
      const gitMeta = gitStatus ? gitStatusStyle(gitStatus) : null;

      return (
        <div key={key}>
          <div
            role="button"
            tabIndex={0}
            onClick={() => {
              if (entry.isDirectory) {
                handleToggleDir(entry);
              } else {
                onOpenFile(entry.absPath);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (entry.isDirectory) handleToggleDir(entry);
                else onOpenFile(entry.absPath);
              }
            }}
            style={{
              paddingLeft: `${depth * 14 + 8}px`,
              ...(isActive
                ? {
                    backgroundColor: 'color-mix(in srgb, var(--accent) 16%, rgba(255,255,255,0.04))',
                    boxShadow: 'inset 2px 0 0 var(--accent)',
                  }
                : undefined),
            }}
            title={entry.relPath}
            className={`group flex items-center gap-1.5 pr-2 py-[5px] text-[12.5px] cursor-pointer transition-colors ${
              isActive
                ? 'text-white font-medium'
                : 'text-slate-300 hover:bg-white/[0.06] hover:text-white'
            }`}
          >
            {/* Expand chevron / spacer */}
            <span className="w-3.5 h-3.5 flex items-center justify-center shrink-0 text-slate-500">
              {entry.isDirectory ? (
                isLoading ? (
                  <Loader2 className="w-3 h-3 animate-spin text-slate-400" />
                ) : isExpanded ? (
                  <ChevronDown className="w-3 h-3" />
                ) : (
                  <ChevronRight className="w-3 h-3" />
                )
              ) : null}
            </span>

            {getFileIcon(entry.name, entry.isDirectory, isExpanded)}

            <span
              className={`truncate flex-1 ${
                gitMeta && !entry.isDirectory && !isActive ? gitMeta.textClass : ''
              }`}
            >
              {entry.name}
            </span>

            {renderRowActions(entry)}

            {/* Git status indicator (hidden when hovering so actions have room) */}
            {gitMeta && (
              <span
                className="group-hover:hidden shrink-0 flex items-center"
                title={entry.isDirectory ? 'Contains uncommitted changes' : gitMeta.label}
              >
                {entry.isDirectory ? (
                  <span className={`w-1.5 h-1.5 rounded-full ${gitMeta.dotClass}`} />
                ) : (
                  <span className={`text-[10.5px] font-mono font-semibold ${gitMeta.textClass}`}>
                    {gitMeta.letter}
                  </span>
                )}
              </span>
            )}
          </div>

          {isExpanded && renderTreeNodes(key, depth + 1)}
        </div>
      );
    });
  };

  const trimmedQuery = searchQuery.trim();
  const rootEntries = entriesByDir[''];
  const rootLoading = loadingDirs.has('');

  return (
    <aside
      ref={panelRef}
      data-testid="file-browser-panel"
      style={{
        width: `${widthPx}px`,
        maxWidth: 'calc(100% - 16px)',
      }}
      className="relative mt-3 mb-4 mr-4 min-h-0 min-w-[180px] shrink flex flex-col select-none"
    >
      {/* Shared floating card surface */}
      <div
        aria-hidden
        className="floating-theme-card absolute inset-0 rounded-[16px] border pointer-events-none"
      />

      {/* Left-Edge Drag Resize Handle (stops short of the 16px rounded corners) */}
      <div
        onPointerDown={(e) => {
          e.preventDefault();
          const renderedW = panelRef.current?.getBoundingClientRect().width || widthPx;
          dragStartRef.current = { startX: e.clientX, startW: renderedW };
          setResizing(true);
        }}
        onDoubleClick={() => setWidthPx(DEFAULT_WIDTH)}
        title="Drag edge to resize (double-click to reset width)"
        className={`absolute left-0 inset-y-4 w-[6px] -ml-[3px] z-30 cursor-col-resize transition-colors ${
          resizing ? 'bg-brand-400/70' : 'hover:bg-brand-400/45 bg-transparent'
        }`}
      />

      {/* Clipped inner shell inset 1px inside the card border */}
      <div className="relative z-10 m-[1px] flex min-h-0 flex-1 flex-col overflow-hidden rounded-[15px]">
      {/* Header */}
      <div className="floating-theme-chrome px-3 py-2 border-b flex items-center justify-between gap-1.5 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <FolderOpen className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
          <span
            className="text-[12.5px] font-semibold text-slate-100 truncate"
            title={project ? project.path : 'Project Files'}
          >
            {project ? getProjectDisplayName(project) : 'Files'}
          </span>
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            disabled={!project}
            onClick={() => void handleRefresh()}
            className="p-1 rounded hover:bg-white/[0.1] text-slate-400 hover:text-white transition-colors disabled:opacity-35"
            title="Refresh files"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin text-brand-300' : ''}`} />
          </button>
          <button
            type="button"
            disabled={!project}
            onClick={() => setIncludeIgnored((v) => !v)}
            className={`p-1 rounded hover:bg-white/[0.1] transition-colors disabled:opacity-35 ${
              includeIgnored
                ? 'text-brand-300 bg-white/[0.08]'
                : 'text-slate-400 hover:text-white'
            }`}
            title={
              includeIgnored
                ? 'Showing ignored & hidden folders (click to hide)'
                : 'Show ignored & hidden folders (node_modules, dist, .git...)'
            }
          >
            {includeIgnored ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            disabled={!project || expandedDirs.size === 0 || Boolean(trimmedQuery)}
            onClick={handleCollapseAll}
            className="p-1 rounded hover:bg-white/[0.1] text-slate-400 hover:text-white transition-colors disabled:opacity-35"
            title="Collapse all folders"
          >
            <ChevronsDownUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-white/[0.1] text-slate-400 hover:text-white transition-colors"
            title="Close file browser (Ctrl+Shift+E)"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Search Bar */}
      {project && (
        <div className="px-2 py-2 border-b border-white/[0.06] shrink-0">
          <div className="relative flex items-center">
            {searching ? (
              <Loader2 className="w-3.5 h-3.5 text-brand-400 animate-spin absolute left-2.5 pointer-events-none" />
            ) : (
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 pointer-events-none" />
            )}
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && searchQuery) {
                  e.stopPropagation();
                  setSearchQuery('');
                }
              }}
              placeholder="Search files..."
              className="w-full pl-8 pr-7 py-1.5 rounded-lg bg-white/[0.04] hover:bg-white/[0.06] focus:bg-white/[0.07] border border-white/[0.08] focus:border-white/[0.2] outline-none text-[12px] text-slate-100 placeholder:text-slate-500 transition-colors"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  searchInputRef.current?.focus();
                }}
                className="absolute right-2 p-0.5 rounded hover:bg-white/[0.12] text-slate-400 hover:text-white"
                title="Clear search"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Body: Empty State / Search Results / Folder Tree */}
      <div className="flex-1 min-h-0 overflow-y-auto composited-scroll py-1">
        {!project ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-5 gap-3">
            <div className="w-10 h-10 rounded-xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center">
              <FolderOpen className="w-5 h-5 text-slate-500" />
            </div>
            <div className="space-y-1">
              <div className="text-[13px] font-medium text-slate-200">No project selected</div>
              <div className="text-[11.5px] text-slate-500 leading-relaxed">
                Select a session or add a local folder to browse project files inside Chud Code.
              </div>
            </div>
            {onAddProject && (
              <button
                type="button"
                onClick={onAddProject}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.13] border border-white/[0.1] text-[12px] text-slate-200 transition-colors"
              >
                <FolderPlus className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                <span>Add Project Folder</span>
              </button>
            )}
          </div>
        ) : trimmedQuery ? (
          searchResults.length === 0 && !searching ? (
            <div className="px-4 py-8 text-center text-[12px] text-slate-500">
              No files matching &ldquo;{trimmedQuery}&rdquo;
            </div>
          ) : (
            <div className="space-y-0.5">
              {searchResults.map((entry) => {
                const isActive = isEntryActive(entry);
                const lastSlash = entry.relPath.lastIndexOf('/');
                const parentRel = lastSlash >= 0 ? entry.relPath.slice(0, lastSlash) : '';
                const gitStatus = gitStatusByFile.get(entry.relPath.toLowerCase());
                const gitMeta = gitStatus ? gitStatusStyle(gitStatus) : null;

                return (
                  <div
                    key={entry.relPath}
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenFile(entry.absPath)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onOpenFile(entry.absPath);
                      }
                    }}
                    style={
                      isActive
                        ? {
                            backgroundColor: 'color-mix(in srgb, var(--accent) 16%, rgba(255,255,255,0.04))',
                            boxShadow: 'inset 2px 0 0 var(--accent)',
                          }
                        : undefined
                    }
                    title={entry.relPath}
                    className={`group flex items-center gap-2 px-2.5 py-1.5 cursor-pointer transition-colors ${
                      isActive
                        ? 'text-white'
                        : 'text-slate-300 hover:bg-white/[0.06] hover:text-white'
                    }`}
                  >
                    {getFileIcon(entry.name, false)}
                    <div className="min-w-0 flex-1">
                      <div
                        className={`text-[12.5px] truncate leading-tight ${
                          gitMeta && !isActive ? gitMeta.textClass : ''
                        }`}
                      >
                        {entry.name}
                      </div>
                      {parentRel && (
                        <div className="text-[10.5px] font-mono text-slate-500 truncate leading-tight mt-0.5">
                          {parentRel}
                        </div>
                      )}
                    </div>

                    {renderRowActions(entry)}

                    {gitMeta && (
                      <span
                        className={`group-hover:hidden shrink-0 text-[10.5px] font-mono font-semibold ${gitMeta.textClass}`}
                        title={gitMeta.label}
                      >
                        {gitMeta.letter}
                      </span>
                    )}
                  </div>
                );
              })}
              {searchResults.length >= 80 && (
                <div className="px-3 py-2 text-[11px] text-slate-500 text-center">
                  Showing first 80 matches — refine query to narrow
                </div>
              )}
            </div>
          )
        ) : rootLoading && !rootEntries ? (
          <div className="h-32 flex items-center justify-center gap-2 text-[12px] text-slate-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" style={{ color: 'var(--accent)' }} />
            <span>Loading files...</span>
          </div>
        ) : rootEntries && rootEntries.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12px] text-slate-500">
            Folder is empty
          </div>
        ) : (
          <div>{renderTreeNodes('', 0)}</div>
        )}
      </div>

      {/* Subtle Footer */}
      {project && (
        <div className="floating-theme-chrome px-3 py-2 border-t flex items-center justify-between gap-2 text-[11px] text-slate-500 shrink-0">
          <span className="font-mono truncate" title={project.path}>
            {project.path}
          </span>
          {gitInfo?.isRepo && (
            <span
              className="inline-flex items-center gap-1 shrink-0 font-mono text-slate-400"
              title={`Git branch: ${gitInfo.branch}`}
            >
              <GitBranch className="w-3 h-3" style={{ color: 'var(--accent)' }} />
              <span className="max-w-[72px] truncate">{gitInfo.branch}</span>
            </span>
          )}
        </div>
      )}
      </div>
    </aside>
  );
};
