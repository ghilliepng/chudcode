import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, Eye, Square, X } from 'lucide-react';
import type {
  AppSettings,
  ChatFileAttachment,
  ConfirmationDecision,
  EffortLevel,
  PendingConfirmationRequest,
  PermissionMode,
  Project,
  ProviderId,
  ProviderStatus,
  Session,
} from '../../shared/types';
import {
  formatLineageDuration,
  isProviderNativeSubagent,
  resolveLineageAgentStatus,
  resolveLineageTiming,
} from '../../shared/lineage';
import { ChatCanvas, type QueuedPromptItem } from './ChatCanvas';
import { ProviderIcon } from './ProviderIcon';
import { InlineTitleInput } from './InlineTitleInput';
import { ErrorBoundary } from './ErrorBoundary';
import { Button } from './roadmap/ui';

const STORAGE_KEY = 'chudcode.lineagePanelWidthPx';
const DEFAULT_WIDTH = 520;
const MIN_WIDTH = 360;
const MAX_WIDTH = 960;

function readInitialWidth(): number {
  try {
    const saved = Number(localStorage.getItem(STORAGE_KEY));
    if (Number.isFinite(saved) && saved >= MIN_WIDTH && saved <= MAX_WIDTH) return saved;
  } catch {
    // ignore
  }
  return DEFAULT_WIDTH;
}

const PanelLiveElapsed: React.FC<{ since: number }> = ({ since }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer = 0;
    const schedule = () => {
      const t = Date.now();
      setNow(t);
      const elapsed = Math.max(0, t - since);
      const delay = elapsed < 60_000 ? 1000 : 15_000;
      timer = window.setTimeout(schedule, delay);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [since]);
  return <>{formatLineageDuration(Math.max(0, now - since))}</>;
};

export interface LineageAgentPanelProps {
  projects: Project[];
  project: Project | null;
  session: Session;
  parentSession: Session | null;
  childSessions: Session[];
  canGoBack: boolean;
  onGoBack: () => void;
  onClose: () => void;
  onOpenFullSize: (sessionId: string) => void;
  onNavigateAgent: (sessionId: string) => void;
  settings: AppSettings;
  providerStatuses: ProviderStatus[];
  ollamaModels: string[];
  queuedMessages: QueuedPromptItem[];
  pendingConfirmation: PendingConfirmationRequest | null;
  onRespondConfirmation: (decision: ConfirmationDecision) => void;
  loadFailed: boolean;
  onRetryLoad: (sessionId: string) => void;
  onSendMessage: (
    prompt: string,
    overrides: {
      provider: ProviderId;
      model: string;
      effort: EffortLevel;
      permissionMode: PermissionMode;
      attachments?: ChatFileAttachment[];
    }
  ) => Promise<void>;
  onQueueMessage: (item: Omit<QueuedPromptItem, 'id'>) => void;
  onRemoveQueuedMessage: (queueId: string) => void;
  onSendQueuedNow: (queueId: string) => void;
  onClearQueue: () => void;
  onStartNewFromDraft: (
    prompt: string,
    draft: {
      projectId: string | null;
      provider: ProviderId;
      model: string;
      effort: EffortLevel;
      ultracode?: boolean;
      permissionMode: PermissionMode;
      attachments?: ChatFileAttachment[];
    }
  ) => Promise<void>;
  onStopSession: () => void;
  onUpdateConfig: (
    patch: Partial<
      Pick<
        Session,
        | 'provider'
        | 'model'
        | 'effort'
        | 'ultracode'
        | 'permissionMode'
        | 'codexEffort'
        | 'codexServiceTier'
        | 'codexFullAccess'
      >
    >
  ) => void;
  onRememberDefaults: (
    patch: Partial<
      Pick<
        AppSettings,
        | 'lastUsedProvider'
        | 'lastUsedModel'
        | 'lastUsedEffort'
        | 'lastUsedPermissionMode'
        | 'lastUsedCodexEffort'
        | 'lastCodexEffortLevel'
        | 'lastUsedCodexServiceTier'
      >
    >
  ) => void;
  defaultDraftConfig: {
    provider: ProviderId;
    model: string;
    effort: EffortLevel;
    permissionMode: PermissionMode;
  };
  onAddProject: () => void;
  onOpenImportClaude: () => void;
  onOpenThemes: () => void;
  onOpenFilePath: (filePath: string) => void;
  onOpenDiffFilePath: (filePath: string) => void;
  onQuickHandoff: (targetProvider: ProviderId, extraNotes?: string) => Promise<void>;
  onCompactSession: () => Promise<void>;
  onClearSession: () => Promise<void>;
  onAnnotateImage: (src: string, name?: string) => void;
  onCompareImage: (src: string, name?: string) => void;
  onOpenLightbox?: (src: string, caption?: string, filePath?: string) => void;
}

const NOOP_SELECT_DRAFT = (_projectId: string | null) => {};

const LineageAgentPanelInner: React.FC<LineageAgentPanelProps> = ({
  projects,
  project,
  session,
  parentSession,
  childSessions,
  canGoBack,
  onGoBack,
  onClose,
  onOpenFullSize,
  onNavigateAgent,
  settings,
  providerStatuses,
  ollamaModels,
  queuedMessages,
  pendingConfirmation,
  onRespondConfirmation,
  loadFailed,
  onRetryLoad,
  onSendMessage,
  onQueueMessage,
  onRemoveQueuedMessage,
  onSendQueuedNow,
  onClearQueue,
  onStartNewFromDraft,
  onStopSession,
  onUpdateConfig,
  onRememberDefaults,
  defaultDraftConfig,
  onAddProject,
  onOpenImportClaude,
  onOpenThemes,
  onOpenFilePath,
  onOpenDiffFilePath,
  onQuickHandoff,
  onCompactSession,
  onClearSession,
  onAnnotateImage,
  onCompareImage,
  onOpenLightbox,
}) => {
  const [widthPx, setWidthPx] = useState<number>(readInitialWidth);
  const [resizing, setResizing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const panelRef = useRef<HTMLElement | null>(null);
  const dragStartRef = useRef<{ startX: number; startW: number } | null>(null);
  const widthRef = useRef(widthPx);
  widthRef.current = widthPx;

  useEffect(() => {
    setRenaming(false);
  }, [session.id]);

  useEffect(() => {
    if (!resizing) return;

    const onPointerMove = (e: PointerEvent) => {
      const st = dragStartRef.current;
      if (!st) return;
      const delta = st.startX - e.clientX;
      const parentW = panelRef.current?.parentElement?.getBoundingClientRect().width;
      const maxW = parentW
        ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(parentW - 360)))
        : Math.max(MIN_WIDTH, Math.floor(window.innerWidth * 0.62));
      const next = Math.max(MIN_WIDTH, Math.min(maxW, st.startW + delta));
      setWidthPx(next);
    };

    const onPointerUp = () => {
      setResizing(false);
      dragStartRef.current = null;
      try {
        localStorage.setItem(STORAGE_KEY, String(Math.round(widthRef.current)));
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
  }, [resizing]);

  const isReadOnly = isProviderNativeSubagent(session);
  const status = resolveLineageAgentStatus(session, {
    hasPendingConfirm: Boolean(pendingConfirmation),
  });
  const isRunning = status === 'running';
  const timing = useMemo(() => resolveLineageTiming(session), [session]);

  const statusTone =
    status === 'running'
      ? 'text-info'
      : status === 'approval'
        ? 'text-warning'
        : status === 'error'
          ? 'text-destructive'
          : status === 'rate_limited'
            ? 'text-warning'
            : 'text-muted-foreground';

  const statusText =
    status === 'running'
      ? 'Running'
      : status === 'approval'
        ? 'Approval'
        : status === 'error'
          ? 'Error'
          : status === 'rate_limited'
            ? 'Limited'
            : 'Done';

  return (
    <aside
      ref={panelRef}
      aria-label={`Agent conversation: ${session.title}`}
      data-testid="lineage-agent-panel"
      style={{
        width: `${widthPx}px`,
        maxWidth: 'min(calc(100% - 16px), max(360px, calc(100% - 360px)))',
      }}
      className="relative mt-3 mb-4 mr-4 flex min-h-0 min-w-[240px] shrink flex-col text-foreground"
    >
      {/* Card surface shared with the Environment/Context card & Sidebar. Kept a sibling of content so its
          backdrop-filter does not trap position:fixed overlays (such as image lightboxes) inside ChatCanvas. */}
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
        onDoubleClick={() => {
          setWidthPx(DEFAULT_WIDTH);
          try {
            localStorage.setItem(STORAGE_KEY, String(DEFAULT_WIDTH));
          } catch {
            // ignore
          }
        }}
        title="Drag edge to resize (double-click to reset width)"
        className={`absolute left-0 inset-y-4 w-[6px] -ml-[3px] z-30 cursor-col-resize transition-colors ${
          resizing ? 'bg-ring/70' : 'hover:bg-ring/45 bg-transparent'
        }`}
      />

      {/* Clipped inner shell inset 1px inside the card border so corners stay concentric */}
      <div className="relative z-10 m-[1px] flex min-h-0 flex-1 flex-col overflow-hidden rounded-[15px]">
      {/* Dedicated Agent Panel Header */}
      <div className="floating-theme-chrome flex shrink-0 items-center justify-between gap-2 border-b px-3.5 py-2 select-none">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {canGoBack && (
            <Button
              size="icon-xs"
              variant="ghost"
              onClick={onGoBack}
              title="Back to previous agent"
              aria-label="Back to previous agent"
            >
              <ArrowLeft className="size-3.5" />
            </Button>
          )}

          <ProviderIcon provider={session.provider} className="size-4 shrink-0" />

          {!isReadOnly && renaming ? (
            <InlineTitleInput
              initial={session.title}
              onCommit={(title) => {
                setRenaming(false);
                void window.commandDeck
                  .renameSession(session.id, title)
                  .catch((err) => console.error('Rename failed', err));
              }}
              onCancel={() => setRenaming(false)}
              className="min-w-[120px] flex-1 rounded border border-ring/60 bg-background/60 px-1.5 py-0.5 text-xs font-medium text-foreground outline-none"
            />
          ) : (
            <span
              className={`truncate text-xs font-medium text-foreground ${!isReadOnly ? 'cursor-text' : ''}`}
              title={
                isReadOnly
                  ? `${session.title} (${session.model})`
                  : `${session.title} (${session.model}) — double-click to rename`
              }
              onDoubleClick={() => {
                if (!isReadOnly) setRenaming(true);
              }}
            >
              {session.title}
            </span>
          )}

          {isReadOnly && (
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-muted/60 px-1.5 py-0.5 text-3xs font-medium text-muted-foreground"
              title="Provider-native subagent (read-only)"
            >
              <Eye className="size-2.5 shrink-0" />
              <span>Read-only</span>
            </span>
          )}
        </div>

        {/* Right status + actions: Running · 8h 46m | Stop | Full-size | Close */}
        <div className="flex shrink-0 items-center gap-1">
          <span className={`inline-flex items-center gap-1 pe-1 text-2xs font-medium ${statusTone}`}>
            <span>{statusText}</span>
            {isRunning && timing.startedAt > 0 ? (
              <>
                <span className="text-muted-foreground/60">·</span>
                <span className="font-mono font-normal tabular-nums text-foreground/80">
                  <PanelLiveElapsed since={timing.startedAt} />
                </span>
              </>
            ) : timing.completedDurationMs >= 1000 ? (
              <>
                <span className="text-muted-foreground/50">·</span>
                <span className="font-mono font-normal tabular-nums text-muted-foreground">
                  {formatLineageDuration(timing.completedDurationMs)}
                </span>
              </>
            ) : null}
          </span>

          {isRunning && !isReadOnly && (
            <Button
              size="icon-xs"
              variant="destructive-outline"
              onClick={onStopSession}
              title="Stop agent"
              aria-label="Stop agent"
            >
              <Square className="size-2.5 fill-current" />
            </Button>
          )}

          <Button
            size="icon-xs"
            variant="ghost"
            onClick={() => onOpenFullSize(session.id)}
            title="Open as full-size chat"
            aria-label="Open as full-size chat"
          >
            <ArrowUpRight className="size-3.5" />
          </Button>

          <Button
            size="icon-xs"
            variant="ghost"
            onClick={onClose}
            title="Close panel (keeps agent running)"
            aria-label="Close agent panel"
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Reused ChatCanvas renderer (matches RoadmapPmPane embedded chat layout & styling) */}
      <div data-find-side-chat className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {resizing && <div className="absolute inset-0 z-40 cursor-col-resize" />}
        <ErrorBoundary label="lineage chat" className="m-3 self-start flex-1">
          <ChatCanvas
            projects={projects}
            selectedDraftProjectId={null}
            onSelectDraftProject={NOOP_SELECT_DRAFT}
            project={project}
            session={session}
            parentSession={parentSession}
            childSessions={childSessions}
            settings={settings}
            wallpaperDataUrl={null}
            providerStatuses={providerStatuses}
            ollamaModels={ollamaModels}
            queuedMessages={queuedMessages}
            pendingConfirmation={pendingConfirmation}
            onRespondConfirmation={onRespondConfirmation}
            isFocusedPane
            loadFailed={loadFailed}
            onRetryLoad={onRetryLoad}
            onSelectSession={onOpenFullSize}
            onOpenSubagentPanel={onNavigateAgent}
            onSendMessage={onSendMessage}
            onQueueMessage={onQueueMessage}
            onRemoveQueuedMessage={onRemoveQueuedMessage}
            onSendQueuedNow={onSendQueuedNow}
            onClearQueue={onClearQueue}
            onStartNewFromDraft={onStartNewFromDraft}
            onStopSession={onStopSession}
            onUpdateConfig={onUpdateConfig}
            onRememberDefaults={onRememberDefaults}
            defaultDraftConfig={defaultDraftConfig}
            onAddProject={onAddProject}
            onOpenImportClaude={onOpenImportClaude}
            onOpenThemes={onOpenThemes}
            onOpenFilePath={onOpenFilePath}
            onOpenDiffFilePath={onOpenDiffFilePath}
            onQuickHandoff={onQuickHandoff}
            onCompactSession={onCompactSession}
            onClearSession={onClearSession}
            onAnnotateImage={onAnnotateImage}
            onCompareImage={onCompareImage}
            onOpenLightbox={onOpenLightbox}
            showSubagentActivity
            hideTopBar
            hideBackdrop
            readOnly={isReadOnly}
          />
        </ErrorBoundary>
      </div>
      </div>
    </aside>
  );
};

export const LineageAgentPanel = React.memo(LineageAgentPanelInner);
