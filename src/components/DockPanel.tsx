import React, { useEffect, useRef, useState } from 'react';
import { Box, FileCode2, FileText, Film, Globe, Image as ImageIcon, Plus, X } from 'lucide-react';
import type { ChatFileAttachment, GitInfo } from '../../shared/types';
import { FileViewerPane } from './FileViewerPane';
import { BrowserPane } from './BrowserPane';

export type DockTab =
  | {
      id: string;
      kind: 'file';
      title: string;
      filePath: string;
      projectPath?: string;
    }
  | {
      id: string;
      kind: 'browser';
      title: string;
      initialUrl: string;
    };

interface Props {
  tabs: DockTab[];
  activeTabId: string | null;
  activeProjectPath?: string;
  gitInfo: GitInfo | null;
  browserAgentAction?: string;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseAll: () => void;
  onNewBrowserTab: (url?: string) => void;
  onUpdateTabTitle: (tabId: string, title: string) => void;
  onOpenFilePath: (nextPath: string, projectPath?: string) => void;
  onViewGitDiff: (filePath: string, projectPath?: string) => void;
  onAttachFile: (absPath: string) => void;
  onAttachScreenshot: (att: ChatFileAttachment) => void;
  onInsertPageText: (text: string) => void;
  onAnnotateImage: (src: string, name?: string) => void;
  onCompareImage: (src: string, name?: string) => void;
}

const STORAGE_KEY = 'chudcode.dockWidthPx';

function getInitialWidth(): number {
  try {
    const saved = Number(localStorage.getItem(STORAGE_KEY));
    if (Number.isFinite(saved) && saved >= 320 && saved <= 1200) return saved;
  } catch {
    // ignore
  }
  return 540;
}

function getTabIcon(tab: DockTab) {
  if (tab.kind === 'browser') return <Globe className="w-3.5 h-3.5 text-sky-400 shrink-0" />;
  const clean = tab.filePath.replace(/#L\d+(?:-L\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '').toLowerCase();
  if (/\.(png|jpe?g|webp|gif|bmp|svg)$/.test(clean)) {
    return <ImageIcon className="w-3.5 h-3.5 text-amber-300 shrink-0" />;
  }
  if (/\.(mp4|webm|mov|mkv)$/.test(clean)) {
    return <Film className="w-3.5 h-3.5 text-violet-300 shrink-0" />;
  }
  if (/\.(glb|gltf|fbx|obj|stl|vrm|blend)$/.test(clean)) {
    return <Box className="w-3.5 h-3.5 text-orange-300 shrink-0" />;
  }
  if (/\.(md|mdx|markdown)$/.test(clean)) {
    return <FileText className="w-3.5 h-3.5 text-emerald-300 shrink-0" />;
  }
  return <FileCode2 className="w-3.5 h-3.5 text-cyan-300 shrink-0" />;
}

const DockPanelInner: React.FC<Props> = ({
  tabs,
  activeTabId,
  activeProjectPath,
  gitInfo,
  browserAgentAction,
  onSelectTab,
  onCloseTab,
  onCloseAll,
  onNewBrowserTab,
  onUpdateTabTitle,
  onOpenFilePath,
  onViewGitDiff,
  onAttachFile,
  onAttachScreenshot,
  onInsertPageText,
  onAnnotateImage,
  onCompareImage,
}) => {
  const [widthPx, setWidthPx] = useState<number>(getInitialWidth);
  const [resizing, setResizing] = useState(false);
  const panelRef = useRef<HTMLElement | null>(null);
  const dragStartRef = useRef<{ startX: number; startW: number } | null>(null);

  useEffect(() => {
    if (!resizing) return;

    const onPointerMove = (e: PointerEvent) => {
      const st = dragStartRef.current;
      if (!st) return;
      const delta = st.startX - e.clientX;
      const parentW = panelRef.current?.parentElement?.getBoundingClientRect().width;
      const maxW = parentW
        ? Math.max(320, Math.min(1200, Math.floor(parentW - 280)))
        : Math.max(420, Math.floor(window.innerWidth * 0.72));
      const next = Math.max(320, Math.min(maxW, st.startW + delta));
      setWidthPx(next);
    };

    const onPointerUp = () => {
      setResizing(false);
      dragStartRef.current = null;
      try {
        localStorage.setItem(STORAGE_KEY, String(Math.round(widthPx)));
      } catch {
        // ignore
      }
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, [resizing, widthPx]);

  // Persist final width on mouseup cleanly
  useEffect(() => {
    if (!resizing) {
      try {
        localStorage.setItem(STORAGE_KEY, String(Math.round(widthPx)));
      } catch {
        // ignore
      }
    }
  }, [resizing, widthPx]);

  if (tabs.length === 0) return null;

  const activeTab = tabs.find((t) => t.id === activeTabId) || tabs[tabs.length - 1];

  return (
    <section
      ref={panelRef}
      style={{
        width: `${widthPx}px`,
        maxWidth: 'min(100%, max(320px, calc(100% - 280px)))',
        backgroundColor: 'color-mix(in srgb, var(--bg-base) 94%, #000)',
      }}
      className="relative h-full shrink-0 flex flex-col border-l border-white/[0.1] overflow-hidden select-none"
    >
      {/* Left-Edge Drag Resize Handle */}
      <div
        onPointerDown={(e) => {
          e.preventDefault();
          const renderedW = panelRef.current?.getBoundingClientRect().width || widthPx;
          dragStartRef.current = { startX: e.clientX, startW: renderedW };
          setResizing(true);
        }}
        onDoubleClick={() => setWidthPx(560)}
        title="Drag edge to resize (double-click to reset width)"
        className={`absolute left-0 inset-y-0 w-[6px] -ml-[2px] z-30 cursor-col-resize transition-colors ${
          resizing ? 'bg-sky-400/70' : 'hover:bg-sky-400/45 bg-transparent'
        }`}
      />

      {/* Unified Tab Bar */}
      <div
        style={{ backgroundColor: 'color-mix(in srgb, var(--sidebar-bg) 90%, #000)' }}
        className="flex items-center gap-1 px-1.5 pt-1.5 pb-0 border-b border-white/[0.08] shrink-0 overflow-x-auto"
      >
        <div className="flex items-center gap-1 flex-1 min-w-0 overflow-x-auto">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTab.id;
            return (
              <div
                key={tab.id}
                onClick={() => onSelectTab(tab.id)}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    onCloseTab(tab.id);
                  }
                }}
                title={tab.kind === 'file' ? tab.filePath : tab.title}
                className={`group flex items-center gap-1.5 pl-2.5 pr-1.5 py-1.5 rounded-t-lg text-[12px] cursor-pointer transition-colors max-w-[190px] min-w-[90px] border-t border-x ${
                  isActive
                    ? 'bg-black/45 text-white font-medium border-white/[0.12] -mb-[1px] pb-[7px]'
                    : 'bg-white/[0.02] text-slate-400 hover:text-slate-200 hover:bg-white/[0.06] border-transparent'
                }`}
              >
                {getTabIcon(tab)}
                <span className="truncate flex-1">{tab.title}</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tab.id);
                  }}
                  className="p-0.5 rounded hover:bg-white/15 text-slate-500 hover:text-white opacity-70 group-hover:opacity-100 shrink-0"
                  title="Close tab"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}

          <button
            type="button"
            onClick={() => onNewBrowserTab()}
            className="p-1.5 mb-1 rounded-md hover:bg-white/[0.09] text-slate-400 hover:text-white transition-colors shrink-0"
            title="New browser tab"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </div>

        <button
          type="button"
          onClick={onCloseAll}
          className="p-1.5 mb-1 rounded-md hover:bg-white/[0.1] text-slate-400 hover:text-white transition-colors shrink-0"
          title="Close panel"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Tab Content Area (keeps browser webviews mounted so pages/scroll persist across tab switches!) */}
      <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden select-text">
        {/* Transparent shield while dragging so <webview> never swallows pointermove */}
        {resizing && <div className="absolute inset-0 z-40 cursor-col-resize" />}

        {tabs.map((tab) => {
          const isActive = tab.id === activeTab.id;
          if (tab.kind === 'browser') {
            return (
              <div
                key={tab.id}
                className={isActive ? 'flex-1 min-h-0 flex flex-col overflow-hidden' : 'hidden'}
              >
                <BrowserPane
                  initialUrl={tab.initialUrl}
                  isActive={isActive}
                  agentAction={isActive ? browserAgentAction : ''}
                  onTitleChange={(t) => onUpdateTabTitle(tab.id, t)}
                  onClose={() => onCloseTab(tab.id)}
                  onAttachScreenshot={onAttachScreenshot}
                  onInsertPageText={onInsertPageText}
                />
              </div>
            );
          }

          if (!isActive) return null;

          const hasGitDiff = Boolean(
            gitInfo?.changedFiles.some((f) => {
              const normPreview = tab.filePath
                .replace(/\\/g, '/')
                .replace(/#L\d+(?:-L\d+)?$/i, '')
                .replace(/:\d+(?::\d+)?$/, '')
                .toLowerCase();
              const nf = f.path.replace(/\\/g, '/').toLowerCase();
              return normPreview === nf || normPreview.endsWith(`/${nf}`) || nf.endsWith(`/${normPreview}`);
            })
          );

          return (
            <div key={tab.id} className="flex-1 min-h-0 flex flex-col overflow-hidden">
              <FileViewerPane
                filePath={tab.filePath}
                projectPath={tab.projectPath || activeProjectPath}
                hasGitDiff={hasGitDiff}
                onClose={() => onCloseTab(tab.id)}
                onOpenFilePath={(nextPath) =>
                  onOpenFilePath(nextPath, tab.projectPath || activeProjectPath)
                }
                onViewGitDiff={() => onViewGitDiff(tab.filePath, tab.projectPath || activeProjectPath)}
                onAttachFile={onAttachFile}
                onAnnotateImage={onAnnotateImage}
                onCompareImage={onCompareImage}
              />
            </div>
          );
        })}
      </div>
    </section>
  );
};

/** Memoised: re-renders only when its props change (App passes stable handlers). */
export const DockPanel = React.memo(DockPanelInner);
