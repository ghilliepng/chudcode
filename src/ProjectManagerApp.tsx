import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Archive,
  Briefcase,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FileText,
  Folder,
  FolderPlus,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Layers,
  Loader2,
  Pin,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import type {
  AppSettings,
  ChatFileAttachment,
  ConfirmationDecision,
  EffortLevel,
  PendingConfirmationRequest,
  PermissionMode,
  PmAttentionItem,
  PmAttentionSummary,
  PmContextDigest,
  PmUsageBar,
  Project,
  ProviderId,
  ProviderStatus,
  Session,
} from '../shared/types';
import { addConfirmation, removeConfirmation } from '../shared/confirmationQueue';
import { ChatCanvas, type QueuedPromptItem } from './components/ChatCanvas';
import { ErrorBoundary } from './components/ErrorBoundary';
import { SessionApprovalCard } from './components/SessionApprovalCard';
import { useStableArray, useStableHandler } from './utils/reactHooks';
import { shareSession, upsertSession } from './utils/sessionShare';
import {
  applyThemeCssVars,
  buildInitialSettingsFromCache,
  readCachedAppearance,
} from './utils/startupCache';

const EMPTY_QUEUE: QueuedPromptItem[] = [];
const EMPTY_ATTENTION: PmAttentionSummary = { total: 0, byProject: {}, updatedAt: 0 };

function applyPendingSessions(list: Session[], pending: Map<string, Session>): Session[] {
  let out = list;
  for (const s of pending.values()) out = upsertSession(out, s);
  return out;
}

function formatShortTime(ts: number): string {
  if (!ts) return '';
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return 'just now';
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ago`;
}

type PmDrawerKind = 'attention' | 'sessions' | 'git' | 'usage';

function usageBarFillColor(leftPct: number): string {
  if (leftPct <= 10) return '#ef4444';
  if (leftPct <= 30) return '#eab308';
  return '#22c55e';
}

function usageProviderAccent(provider: PmUsageBar['provider']): string {
  if (provider === 'fable') return 'text-violet-300/90';
  if (provider === 'gemini') return 'text-sky-300/90';
  if (provider === 'claude') return 'text-slate-300';
  return 'text-slate-400';
}

/** Pick up to 4 priority bars for the inline micro-gauges: Claude 5h, Claude Wk, Fable, Gemini Wk/5h. */
function pickInlineUsageBars(bars: PmUsageBar[]): PmUsageBar[] {
  if (bars.length <= 4) return bars;
  const picked: PmUsageBar[] = [];
  const pickOne = (pred: (b: PmUsageBar) => boolean) => {
    const found = bars.find((b) => !picked.includes(b) && pred(b));
    if (found) picked.push(found);
  };
  pickOne((b) => b.id === 'claude:five_hour');
  pickOne((b) => b.id === 'claude:seven_day');
  pickOne((b) => b.provider === 'fable');
  pickOne((b) => b.provider === 'gemini' && b.shortLabel.toLowerCase().includes('wk'));
  pickOne((b) => b.provider === 'gemini');
  for (const b of bars) {
    if (picked.length >= 4) break;
    if (!picked.includes(b)) picked.push(b);
  }
  return picked.slice(0, 4);
}

function formatCharsShort(n: number): string {
  if (n < 1000) return `${n}c`;
  return `${(n / 1000).toFixed(1)}k`;
}

function initialProjectIdFromUrl(): string | null {
  try {
    return new URLSearchParams(window.location.search).get('projectId') || null;
  } catch {
    return null;
  }
}

export default function ProjectManagerApp() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [sessions, setSessionsState] = useState<Session[]>([]);
  const [settings, setSettings] = useState<AppSettings>(() => buildInitialSettingsFromCache());
  const [wallpaperDataUrl, setWallpaperDataUrl] = useState<string | null>(
    () => readCachedAppearance()?.wallpaperUrl ?? null
  );
  const [providerStatuses, setProviderStatuses] = useState<ProviderStatus[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(() => initialProjectIdFromUrl());
  const [pmSessionId, setPmSessionId] = useState<string | null>(null);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [digest, setDigest] = useState<PmContextDigest | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [attention, setAttention] = useState<PmAttentionSummary>(EMPTY_ATTENTION);
  const [activeDrawer, setActiveDrawer] = useState<PmDrawerKind | null>(null);
  const [pendingConfirmations, setPendingConfirmations] = useState<Record<string, PendingConfirmationRequest[]>>({});
  const [queuedBySession, setQueuedBySession] = useState<Record<string, QueuedPromptItem[]>>({});
  const [externalPromptInsert, setExternalPromptInsert] = useState<{ text: string; nonce: number } | null>(null);

  const pickerRef = useRef<HTMLDivElement | null>(null);
  const pendingSessionsRef = useRef<Map<string, Session>>(new Map());
  const sessionFlushRef = useRef<{ raf: number; timer: number } | null>(null);
  const sessionsRef = useRef(sessions);
  const queuedRef = useRef(queuedBySession);
  queuedRef.current = queuedBySession;
  const suppressAutoQueueRef = useRef<Set<string>>(new Set());

  const flushPendingSessions = useCallback(() => {
    const handle = sessionFlushRef.current;
    if (handle) {
      cancelAnimationFrame(handle.raf);
      window.clearTimeout(handle.timer);
      sessionFlushRef.current = null;
    }
    const pending = pendingSessionsRef.current;
    if (pending.size === 0) return;
    pendingSessionsRef.current = new Map();
    setSessionsState((prev) => applyPendingSessions(prev, pending));
  }, []);

  const scheduleSessionFlush = useCallback(() => {
    if (sessionFlushRef.current) return;
    sessionFlushRef.current = {
      raf: requestAnimationFrame(() => flushPendingSessions()),
      timer: window.setTimeout(() => flushPendingSessions(), 100),
    };
  }, [flushPendingSessions]);

  const setSessions = useCallback(
    (action: React.SetStateAction<Session[]>) => {
      flushPendingSessions();
      setSessionsState(action);
    },
    [flushPendingSessions]
  );

  sessionsRef.current =
    pendingSessionsRef.current.size > 0
      ? applyPendingSessions(sessions, pendingSessionsRef.current)
      : sessions;

  useEffect(() => () => {
    const handle = sessionFlushRef.current;
    if (handle) {
      cancelAnimationFrame(handle.raf);
      window.clearTimeout(handle.timer);
    }
  }, []);

  useEffect(() => {
    applyThemeCssVars(
      settings.themePreset,
      settings.customTheme,
      settings.glassBlur,
      settings.glassDarkness
    );
  }, [settings]);

  // Close project picker on outside click or Escape
  useEffect(() => {
    if (!pickerOpen) return;
    const onPointer = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPickerOpen(false);
    };
    window.addEventListener('mousedown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [pickerOpen]);

  // Hydrate state + subscribe to live events
  useEffect(() => {
    let mounted = true;
    void window.commandDeck
      .getInitialState()
      .then((snap) => {
        if (!mounted) return;
        setProjects(snap.projects);
        setSessions(snap.sessions);
        setSettings(snap.settings);
        setSelectedProjectId((prev) => {
          if (prev && snap.projects.some((p) => p.id === prev)) return prev;
          const saved = snap.settings.pmWindow?.lastProjectId;
          if (saved && snap.projects.some((p) => p.id === saved)) return saved;
          return snap.projects[0]?.id || null;
        });
        if (snap.settings.wallpaperPath) {
          void window.commandDeck
            .loadWallpaperDataUrl(snap.settings.wallpaperPath)
            .then((url) => {
              if (mounted) setWallpaperDataUrl(url);
            })
            .catch(() => {});
        } else {
          setWallpaperDataUrl(null);
        }
      })
      .catch(() => {});

    void window.commandDeck
      .getPmWindowState()
      .then((st) => {
        if (mounted) setAlwaysOnTop(st.alwaysOnTop);
      })
      .catch(() => {});

    void window.commandDeck
      .getPmAttention()
      .then((att) => {
        if (mounted) setAttention(att);
      })
      .catch(() => {});

    void window.commandDeck
      .getProviderStatuses()
      .then((statuses) => {
        if (mounted) setProviderStatuses(statuses);
      })
      .catch(() => {});

    const unsub = window.commandDeck.onStreamEvent((ev) => {
      if (ev.type === 'session-created' && ev.session) {
        setSessions((prev) => (prev.some((s) => s.id === ev.session!.id) ? prev : [ev.session!, ...prev]));
      } else if (ev.type === 'session-updated' && ev.session) {
        const prevSession = sessionsRef.current.find((s) => s.id === ev.session!.id);
        const updated = shareSession(prevSession, ev.session);
        if (updated === prevSession) return;
        sessionsRef.current = upsertSession(sessionsRef.current, updated);
        pendingSessionsRef.current.set(updated.id, updated);
        scheduleSessionFlush();
      } else if (ev.type === 'confirmation-requested' && ev.confirmation) {
        const conf = ev.confirmation;
        setPendingConfirmations((prev) => addConfirmation(prev, conf));
      } else if (ev.type === 'confirmation-resolved' && ev.sessionId) {
        setPendingConfirmations((prev) => removeConfirmation(prev, ev.sessionId!, ev.confirmationRequestId));
      } else if (ev.type === 'pm-attention-updated' && ev.pmAttention) {
        setAttention(ev.pmAttention);
      } else if (ev.type === 'pm-select-project' && ev.projectId) {
        setSelectedProjectId(ev.projectId);
      } else if (ev.type === 'pm-window-state' && ev.pmWindowState) {
        setAlwaysOnTop(ev.pmWindowState.alwaysOnTop);
      } else if (ev.type === 'run-finished' && ev.sessionId) {
        const sid = ev.sessionId;
        const sess =
          pendingSessionsRef.current.get(sid) || sessionsRef.current.find((s) => s.id === sid);
        const qList = queuedRef.current[sid];
        if (
          !suppressAutoQueueRef.current.has(sid) &&
          qList &&
          qList.length > 0 &&
          sess &&
          sess.status === 'idle'
        ) {
          const [nextItem, ...rest] = qList;
          setQueuedBySession((prev) => ({ ...prev, [sid]: rest }));
          setTimeout(() => {
            void window.commandDeck.sendMessage({
              sessionId: sid,
              prompt: nextItem.prompt,
              attachments: nextItem.attachments,
              provider: nextItem.provider,
              model: nextItem.model,
              effort: nextItem.effort,
              permissionMode: nextItem.permissionMode,
            });
          }, 120);
        }
      }
    });

    const syncProjects = () => {
      void window.commandDeck
        .getInitialState()
        .then((snap) => {
          if (!mounted) return;
          setProjects(snap.projects);
          setSettings(snap.settings);
          setSelectedProjectId((prev) =>
            prev && snap.projects.some((p) => p.id === prev) ? prev : snap.projects[0]?.id || null
          );
        })
        .catch(() => {});
    };
    window.addEventListener('focus', syncProjects);

    return () => {
      mounted = false;
      window.removeEventListener('focus', syncProjects);
      unsub();
    };
  }, [scheduleSessionFlush, setSessions]);

  const handleRefreshContext = useCallback(async (projectId: string | null) => {
    if (!projectId) {
      setDigest(null);
      return;
    }
    setRefreshing(true);
    try {
      const next = await window.commandDeck.refreshPmContext(projectId);
      if (next) setDigest(next);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F5' || ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'r')) {
        e.preventDefault();
        void handleRefreshContext(selectedProjectId);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleRefreshContext, selectedProjectId]);

  // Load or create the persistent PM session whenever selectedProjectId changes
  useEffect(() => {
    let active = true;
    if (!selectedProjectId) {
      setPmSessionId(null);
      setDigest(null);
      return;
    }
    setActiveDrawer(null);
    void window.commandDeck
      .getOrCreatePmSession(selectedProjectId)
      .then((sess) => {
        if (!active || !sess) return;
        setSessions((prev) => upsertSession(prev, sess));
        setPmSessionId(sess.id);
      })
      .catch(() => {});
    void handleRefreshContext(selectedProjectId);
    return () => {
      active = false;
    };
  }, [selectedProjectId, setSessions, handleRefreshContext]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) || null,
    [projects, selectedProjectId]
  );

  const pmSession = useMemo(
    () => (pmSessionId ? sessions.find((s) => s.id === pmSessionId) || null : null),
    [sessions, pmSessionId]
  );

  const childSessions = useStableArray(
    useMemo(() => {
      if (!pmSession) return [];
      return sessions
        .filter((s) => s.parentId === pmSession.id)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    }, [sessions, pmSession])
  );

  const projectSessionIds = useMemo(() => {
    const ids = new Set<string>();
    if (pmSession) ids.add(pmSession.id);
    if (selectedProjectId) {
      for (const s of sessions) {
        if (s.projectId === selectedProjectId) ids.add(s.id);
      }
    }
    return ids;
  }, [sessions, selectedProjectId, pmSession]);

  const projectAttention = useMemo<PmAttentionItem[]>(() => {
    if (!selectedProjectId) return [];
    return attention.byProject[selectedProjectId] || [];
  }, [attention, selectedProjectId]);

  const runningCountByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of sessions) {
      if (s.isProjectManager || s.originToolUseId || s.archived) continue;
      if (s.status === 'running') map.set(s.projectId, (map.get(s.projectId) || 0) + 1);
    }
    return map;
  }, [sessions]);

  const handleTogglePin = useCallback(async () => {
    const st = await window.commandDeck.setPmAlwaysOnTop(!alwaysOnTop);
    setAlwaysOnTop(st.alwaysOnTop);
  }, [alwaysOnTop]);

  const handleAddProject = useCallback(async () => {
    const folder = await window.commandDeck.pickFolder();
    if (!folder) return;
    const added = await window.commandDeck.addProject(folder);
    setProjects((prev) => (prev.some((p) => p.id === added.id) ? prev : [...prev, added]));
    setSelectedProjectId(added.id);
    setPickerOpen(false);
  }, []);

  const handleSendMessage = useStableHandler(
    async (
      prompt: string,
      overrides: {
        provider: ProviderId;
        model: string;
        effort: EffortLevel;
        permissionMode: PermissionMode;
        attachments?: ChatFileAttachment[];
      }
    ) => {
      if (!pmSession) return;
      suppressAutoQueueRef.current.delete(pmSession.id);
      const res = await window.commandDeck.sendMessage({
        sessionId: pmSession.id,
        prompt,
        provider: 'claude',
        model: overrides.model,
        effort: overrides.effort,
        permissionMode: overrides.permissionMode,
        attachments: overrides.attachments,
      });
      if (!res.ok) throw new Error(res.error || 'Failed to send message.');
    }
  );

  const handleQueueMessage = useStableHandler((item: Omit<QueuedPromptItem, 'id'>) => {
    if (!pmSession) return;
    const q: QueuedPromptItem = {
      ...item,
      provider: 'claude',
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    };
    setQueuedBySession((prev) => ({
      ...prev,
      [pmSession.id]: [...(prev[pmSession.id] || []), q],
    }));
  });

  const handleRemoveQueued = useStableHandler((qid: string) => {
    if (!pmSession) return;
    setQueuedBySession((prev) => ({
      ...prev,
      [pmSession.id]: (prev[pmSession.id] || []).filter((q) => q.id !== qid),
    }));
  });

  const handleSendQueuedNow = useStableHandler(async (qid: string) => {
    if (!pmSession) return;
    const item = (queuedRef.current[pmSession.id] || []).find((q) => q.id === qid);
    if (!item) return;
    suppressAutoQueueRef.current.add(pmSession.id);
    setQueuedBySession((prev) => ({
      ...prev,
      [pmSession.id]: (prev[pmSession.id] || []).filter((q) => q.id !== qid),
    }));
    await window.commandDeck.stopSession(pmSession.id);
    setTimeout(() => {
      suppressAutoQueueRef.current.delete(pmSession.id);
      void window.commandDeck.sendMessage({
        sessionId: pmSession.id,
        prompt: item.prompt,
        attachments: item.attachments,
        provider: 'claude',
        model: item.model,
        effort: item.effort,
        permissionMode: item.permissionMode,
      });
    }, 200);
  });

  const handleClearQueue = useStableHandler(() => {
    if (!pmSession) return;
    setQueuedBySession((prev) => ({ ...prev, [pmSession.id]: [] }));
  });

  const handleStopSession = useStableHandler(() => {
    if (!pmSession) return;
    suppressAutoQueueRef.current.add(pmSession.id);
    void window.commandDeck.stopSession(pmSession.id);
  });

  const handleUpdateConfig = useStableHandler(
    async (patch: Partial<Pick<Session, 'provider' | 'model' | 'effort' | 'permissionMode'>>) => {
      if (!pmSession) return;
      const safePatch = { ...patch, provider: 'claude' as const };
      const updated = await window.commandDeck.updateSessionConfig(pmSession.id, safePatch);
      if (updated) setSessions((prev) => upsertSession(prev, updated));
    }
  );

  const handleRespondConfirmation = useCallback(async (decision: ConfirmationDecision) => {
    setPendingConfirmations((prev) => removeConfirmation(prev, decision.sessionId, decision.requestId));
    await window.commandDeck.respondConfirmation(decision);
  }, []);

  const handleCompact = useStableHandler(async () => {
    if (pmSession) await window.commandDeck.compactSession(pmSession.id);
  });

  const handleClear = useStableHandler(async () => {
    if (!pmSession) return;
    const updated = await window.commandDeck.clearSessionMessages(pmSession.id);
    if (updated) setSessions((prev) => upsertSession(prev, updated));
  });

  const handleOpenFilePath = useStableHandler(async (fp: string) => {
    const clean = (fp || '').trim();
    if (!clean) return;
    if (/^[a-zA-Z]:[\\/]/.test(clean) || clean.startsWith('/')) {
      await window.commandDeck.openPathInExplorer(clean);
      return;
    }
    if (selectedProject?.path) {
      const [resolved] = await window.commandDeck
        .resolveLocalPaths([clean], [selectedProject.path])
        .catch(() => [null]);
      if (resolved) {
        await window.commandDeck.openPathInExplorer(resolved);
        return;
      }
    }
    await window.commandDeck.openPathInExplorer(clean);
  });

  const handleSelectSessionInMain = useStableHandler((sid: string) => {
    void window.commandDeck.focusMainSession(sid);
  });

  const askPmQuickPrompt = useCallback(
    (text: string) => {
      if (!pmSession) return;
      if (pmSession.status === 'running') {
        setExternalPromptInsert({ text, nonce: Date.now() });
        return;
      }
      void window.commandDeck.sendMessage({
        sessionId: pmSession.id,
        prompt: text,
        provider: 'claude',
        model: pmSession.model,
        effort: pmSession.effort,
        permissionMode: pmSession.permissionMode,
      });
    },
    [pmSession]
  );

  const defaultDraftConfig = useMemo(
    () => ({
      provider: 'claude' as ProviderId,
      model: settings.lastUsedProvider === 'claude' && settings.lastUsedModel ? settings.lastUsedModel : 'claude-sonnet-5-5',
      effort: settings.lastUsedEffort || ('high' as EffortLevel),
      permissionMode: settings.lastUsedPermissionMode || ('auto' as PermissionMode),
    }),
    [settings.lastUsedProvider, settings.lastUsedModel, settings.lastUsedEffort, settings.lastUsedPermissionMode]
  );

  const noop = useCallback(() => {}, []);
  const noopAsync = useCallback(async () => {}, []);

  const starterPrompts = useMemo(
    () => [
      "What's going on across the project?",
      'What needs my attention right now?',
      'Summarize all unmerged branches and active sessions.',
      'How are our Claude, Fable, and Gemini plan limits looking?',
    ],
    []
  );

  const pmEmptyState = selectedProject ? (
    <div className="py-12 text-center space-y-5 max-w-lg mx-auto">
      <div className="w-11 h-11 rounded-2xl mx-auto flex items-center justify-center border border-emerald-400/25 bg-emerald-500/10">
        <Briefcase className="w-5 h-5 text-emerald-300" />
      </div>
      <div className="space-y-1.5">
        <p className="text-[16px] text-white font-semibold">
          {selectedProject.name} · Project Manager
        </p>
        <p className="text-[13px] text-slate-400 leading-relaxed">
          Automatically attaches compact summaries of{' '}
          <span className="text-slate-200 font-mono text-[12px]">HANDOFF.md</span> &amp;{' '}
          <span className="text-slate-200 font-mono text-[12px]">CLAUDE.md</span> (delta-cached when unchanged),
          all active + recent archived sessions, git branches &amp; worktrees, and plan usage on each turn — with full
          transcripts fetched on demand.
        </p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-left">
        {starterPrompts.map((q) => (
          <button
            key={q}
            type="button"
            onClick={() => askPmQuickPrompt(q)}
            className="px-3 py-2.5 rounded-xl border border-white/[0.09] bg-white/[0.04] hover:bg-white/[0.09] hover:border-white/[0.18] text-[12.5px] text-slate-200 transition-colors flex items-start gap-2"
          >
            <Sparkles className="w-3.5 h-3.5 text-emerald-300 shrink-0 mt-0.5" />
            <span>{q}</span>
          </button>
        ))}
      </div>
    </div>
  ) : null;

  const kindBadge = (kind: PmAttentionItem['kind']) => {
    if (kind === 'decision') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/30 text-[10.5px] font-medium text-amber-200 shrink-0">
          <AlertCircle className="w-3 h-3" />
          Decision
        </span>
      );
    }
    if (kind === 'play_check') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-violet-500/20 border border-violet-400/30 text-[10.5px] font-medium text-violet-200 shrink-0">
          <CheckSquare className="w-3 h-3" />
          Play check
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/30 text-[10.5px] font-medium text-emerald-200 shrink-0">
        <GitMerge className="w-3 h-3" />
        Merge ready
      </span>
    );
  };

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden" style={{ backgroundColor: 'var(--bg-base)' }}>
      {/* Custom Windows Titlebar */}
      <header
        style={{ backgroundColor: 'var(--sidebar-bg)' }}
        className="h-9 shrink-0 flex items-center justify-between gap-2 px-3 border-b border-white/[0.08] titlebar-drag select-none"
      >
        <div className="flex items-center gap-2 min-w-0">
          <Briefcase className="w-4 h-4 text-emerald-300 shrink-0" />
          <span className="text-[12.5px] font-semibold tracking-tight text-slate-200 shrink-0">PM</span>

          {/* Project Picker */}
          <div ref={pickerRef} className="relative titlebar-no-drag min-w-0">
            <button
              type="button"
              onClick={() => setPickerOpen((o) => !o)}
              className="flex items-center gap-1.5 max-w-[260px] px-2.5 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.10] text-[12.5px] font-medium text-white transition-colors"
              title="Switch project"
            >
              <Folder className="w-3.5 h-3.5 text-amber-300/90 shrink-0" />
              <span className="truncate">{selectedProject ? selectedProject.name : 'Pick a project…'}</span>
              {projectAttention.length > 0 && (
                <span className="px-1.5 py-0 rounded-full bg-amber-500/25 border border-amber-400/40 text-[10px] font-semibold text-amber-200 shrink-0">
                  {projectAttention.length}
                </span>
              )}
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            </button>

            {pickerOpen && (
              <div
                style={{ backgroundColor: 'color-mix(in srgb, var(--sidebar-bg) 97%, #000)' }}
                className="absolute left-0 top-full mt-1.5 z-[120] w-[280px] max-h-[65vh] overflow-y-auto rounded-xl border border-white/[0.14] shadow-2xl p-1.5 space-y-0.5"
              >
                {projects.length === 0 ? (
                  <div className="px-3 py-2 text-[12px] text-slate-400">No projects in Chud Code yet.</div>
                ) : (
                  projects.map((p) => {
                    const isPicked = p.id === selectedProjectId;
                    const pAttn = (attention.byProject[p.id] || []).length;
                    const pRunning = runningCountByProject.get(p.id) || 0;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setSelectedProjectId(p.id);
                          setPickerOpen(false);
                        }}
                        className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-left text-[12.5px] transition-colors ${
                          isPicked
                            ? 'bg-white/[0.12] text-white font-medium'
                            : 'text-slate-300 hover:bg-white/[0.06] hover:text-white'
                        }`}
                        title={p.path}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <Folder className="w-3.5 h-3.5 text-amber-300/80 shrink-0" />
                          <span className="truncate">{p.name}</span>
                        </span>
                        <span className="flex items-center gap-1.5 shrink-0">
                          {pRunning > 0 && (
                            <span
                              className="inline-flex items-center gap-1 text-[10.5px] text-sky-300"
                              title={`${pRunning} session${pRunning === 1 ? '' : 's'} running`}
                            >
                              <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
                              {pRunning}
                            </span>
                          )}
                          {pAttn > 0 && (
                            <span
                              className="px-1.5 py-0 rounded-full bg-amber-500/25 border border-amber-400/40 text-[10px] font-semibold text-amber-200"
                              title={`${pAttn} item${pAttn === 1 ? '' : 's'} need your attention`}
                            >
                              {pAttn}
                            </span>
                          )}
                          {isPicked && <Check className="w-3.5 h-3.5 text-emerald-300" />}
                        </span>
                      </button>
                    );
                  })
                )}
                <div className="pt-1 mt-1 border-t border-white/[0.07]">
                  <button
                    type="button"
                    onClick={() => void handleAddProject()}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[12px] text-slate-300 hover:bg-white/[0.06] hover:text-white transition-colors"
                  >
                    <FolderPlus className="w-3.5 h-3.5 text-slate-400" />
                    <span>Add project folder…</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Right Titlebar Controls (leaving space for Windows caption buttons) */}
        <div className="flex items-center gap-1 pr-[136px] titlebar-no-drag shrink-0">
          <button
            type="button"
            disabled={!selectedProjectId || refreshing}
            onClick={() => void handleRefreshContext(selectedProjectId)}
            className="flex items-center gap-1.5 px-2 py-1 rounded hover:bg-white/[0.08] text-[11.5px] text-slate-300 hover:text-white disabled:opacity-40 transition-colors"
            title={
              digest
                ? `Refresh project context (last refreshed ${formatShortTime(digest.refreshedAt)}${digest.statusFiles.length ? ` · ${digest.statusFiles.join(', ')}` : ''})`
                : 'Refresh project context'
            }
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin text-emerald-300' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>

          <button
            type="button"
            onClick={() => void handleTogglePin()}
            className={`flex items-center gap-1 px-2 py-1 rounded border text-[11.5px] transition-colors ${
              alwaysOnTop
                ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/30'
                : 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-white/[0.08]'
            }`}
            title={alwaysOnTop ? 'Unpin from top of other windows' : 'Keep Project Manager window on top'}
          >
            <Pin className={`w-3.5 h-3.5 ${alwaysOnTop ? 'fill-current' : ''}`} />
            <span className="hidden sm:inline">{alwaysOnTop ? 'Pinned' : 'Pin'}</span>
          </button>
        </div>
      </header>

      {/* Graphical Live Telemetry Bar */}
      {selectedProject && (
        <div
          style={{ backgroundColor: 'color-mix(in srgb, var(--sidebar-bg) 72%, #000)' }}
          className="shrink-0 border-b border-white/[0.08] px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 select-none"
        >
          {digest ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                {/* Sessions Pill */}
                <button
                  type="button"
                  onClick={() => setActiveDrawer((d) => (d === 'sessions' ? null : 'sessions'))}
                  className={`group flex items-center gap-2 px-2 py-1 rounded-lg border text-[11px] transition-colors ${
                    activeDrawer === 'sessions'
                      ? 'bg-white/[0.11] border-white/[0.22] text-white'
                      : 'bg-white/[0.035] border-white/[0.08] text-slate-300 hover:bg-white/[0.07] hover:border-white/[0.15]'
                  }`}
                  title={`Sessions: ${digest.activeSessions} active (${digest.runningSessions} running), ${digest.archivedSessions} archived — click to inspect`}
                >
                  <span className="flex items-center gap-1.5">
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        digest.runningSessions > 0
                          ? 'bg-sky-400 animate-pulse shadow-[0_0_6px_rgba(56,189,248,0.8)]'
                          : digest.activeSessions > 0
                            ? 'bg-emerald-400/80'
                            : 'bg-slate-600'
                      }`}
                    />
                    <span className="font-semibold text-slate-100 tabular-nums">{digest.activeSessions}</span>
                    {digest.runningSessions > 0 && (
                      <span className="px-1 py-0 rounded bg-sky-500/20 text-sky-300 text-[10px] font-medium tabular-nums">
                        {digest.runningSessions} run
                      </span>
                    )}
                  </span>
                  {digest.archivedSessions > 0 && (
                    <span className="flex items-center gap-1 pl-1.5 border-l border-white/[0.09] text-slate-500 tabular-nums">
                      <Archive className="w-2.5 h-2.5" />
                      <span>{digest.archivedSessions}</span>
                    </span>
                  )}
                </button>

                {/* Git Pill */}
                {digest.gitBranch && (
                  <button
                    type="button"
                    onClick={() => setActiveDrawer((d) => (d === 'git' ? null : 'git'))}
                    className={`flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[11px] transition-colors ${
                      activeDrawer === 'git'
                        ? 'bg-white/[0.11] border-white/[0.22] text-white'
                        : 'bg-white/[0.035] border-white/[0.08] text-slate-300 hover:bg-white/[0.07] hover:border-white/[0.15]'
                    }`}
                    title={`Git: ${digest.gitBranch} · ${digest.unmergedBranches} unmerged · ${digest.worktrees} worktrees · ${digest.changedFiles} dirty — click to inspect`}
                  >
                    <GitBranch className="w-3 h-3 text-slate-400 shrink-0" />
                    <span className="font-mono text-[11px] text-slate-200 max-w-[92px] truncate">
                      {digest.gitBranch}
                    </span>
                    {digest.unmergedBranches > 0 && (
                      <span className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded-md bg-emerald-500/18 border border-emerald-400/30 text-emerald-200 text-[10px] font-medium tabular-nums">
                        <GitMerge className="w-2.5 h-2.5" />
                        {digest.unmergedBranches}
                      </span>
                    )}
                    {digest.worktrees > 0 && (
                      <span className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded-md bg-white/[0.06] text-slate-300 text-[10px] tabular-nums">
                        <Layers className="w-2.5 h-2.5 text-slate-400" />
                        {digest.worktrees}
                      </span>
                    )}
                    {digest.changedFiles > 0 && (
                      <span className="inline-flex items-center px-1 py-0 rounded-md bg-amber-500/15 text-amber-300 text-[10px] font-mono tabular-nums">
                        ±{digest.changedFiles}
                      </span>
                    )}
                  </button>
                )}

                {/* Graphical Plan Usage Micro-Gauges */}
                {digest.usageBars && digest.usageBars.length > 0 && (() => {
                  const inlineBars = pickInlineUsageBars(digest.usageBars);
                  const extraCount = Math.max(0, digest.usageBars.length - inlineBars.length);
                  return (
                    <button
                      type="button"
                      onClick={() => setActiveDrawer((d) => (d === 'usage' ? null : 'usage'))}
                      className={`flex items-center gap-2.5 px-2.5 py-1 rounded-lg border transition-colors ${
                        activeDrawer === 'usage'
                          ? 'bg-white/[0.11] border-white/[0.22]'
                          : 'bg-white/[0.035] border-white/[0.08] hover:bg-white/[0.07] hover:border-white/[0.15]'
                      }`}
                      title={`${digest.usageSummary.join('\n')}\nClick for full plan usage breakdown`}
                    >
                      {inlineBars.map((bar) => (
                        <div key={bar.id} className="flex flex-col gap-0.5 w-[52px]">
                          <div className="flex items-center justify-between text-[9.5px] leading-none">
                            <span className={`font-medium truncate ${usageProviderAccent(bar.provider)}`}>
                              {bar.shortLabel}
                            </span>
                            <span className="font-mono font-semibold text-slate-100 tabular-nums">
                              {bar.leftPct}%
                            </span>
                          </div>
                          <div className="w-full h-[4px] rounded-full bg-white/[0.10] overflow-hidden">
                            <div
                              className="h-full rounded-full transition-all duration-300"
                              style={{
                                width: `${Math.max(3, bar.leftPct)}%`,
                                backgroundColor: usageBarFillColor(bar.leftPct),
                              }}
                            />
                          </div>
                        </div>
                      ))}
                      {extraCount > 0 && (
                        <span className="text-[10px] font-mono text-slate-400 pl-0.5">+{extraCount}</span>
                      )}
                    </button>
                  );
                })()}
              </div>

              {/* Right: Attention Pill (or All Clear) */}
              {projectAttention.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setActiveDrawer((d) => (d === 'attention' ? null : 'attention'))}
                  className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium transition-colors shrink-0 ${
                    activeDrawer === 'attention'
                      ? 'bg-amber-500/25 border-amber-400/50 text-amber-100'
                      : 'bg-amber-500/14 hover:bg-amber-500/22 border-amber-400/35 text-amber-200'
                  }`}
                >
                  <AlertCircle className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                  <span className="tabular-nums">
                    {projectAttention.length} need{projectAttention.length === 1 ? 's' : ''} you
                  </span>
                  {activeDrawer === 'attention' ? (
                    <ChevronUp className="w-3 h-3" />
                  ) : (
                    <ChevronDown className="w-3 h-3" />
                  )}
                </button>
              ) : (
                <span
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-emerald-500/10 border border-emerald-400/20 text-[10.5px] text-emerald-300/90 shrink-0"
                  title="No pending decisions, play checks, or merge-ready flags detected"
                >
                  <CheckCircle2 className="w-3 h-3" />
                  <span>Clear</span>
                </span>
              )}
            </>
          ) : (
            <span className="flex items-center gap-1.5 text-[11.5px] text-slate-500 py-0.5">
              <Loader2 className="w-3 h-3 animate-spin" />
              <span>Scanning project state…</span>
            </span>
          )}
        </div>
      )}

      {/* Expandable Detail Drawer (Attention / Sessions / Git / Plan Usage) */}
      {activeDrawer === 'attention' && projectAttention.length > 0 && (
        <div
          style={{ backgroundColor: 'color-mix(in srgb, var(--surface-bg) 92%, #000)' }}
          className="shrink-0 max-h-[220px] overflow-y-auto border-b border-white/[0.08] px-3 py-2 space-y-1.5"
        >
          {projectAttention.map((item) => (
            <div
              key={item.id}
              className="flex items-start justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-white/[0.04] border border-white/[0.07]"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex items-center gap-2 min-w-0">
                  {kindBadge(item.kind)}
                  <span className="text-[12px] font-medium text-slate-100 truncate">{item.title}</span>
                </div>
                {item.detail && (
                  <p className="text-[11.5px] text-slate-400 truncate">{item.detail}</p>
                )}
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {item.sessionId && (
                  <button
                    type="button"
                    onClick={() => void window.commandDeck.focusMainSession(item.sessionId!)}
                    className="flex items-center gap-1 px-2 py-1 rounded bg-white/[0.07] hover:bg-white/[0.14] text-[11px] text-slate-200 transition-colors"
                    title="Open this session in the main Chud Code window"
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>Open</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setActiveDrawer(null);
                    askPmQuickPrompt(
                      item.branch
                        ? `Check status of branch ${item.branch} (${item.title}) and tell me if it's ready to merge or what's left.`
                        : `Look into "${item.title}"${item.detail ? ` (${item.detail})` : ''} and tell me what decision or action I need to take.`
                    );
                  }}
                  className="px-2 py-1 rounded bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/30 text-[11px] text-emerald-200 transition-colors"
                >
                  Ask PM
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {activeDrawer === 'sessions' && digest && (
        <div
          style={{ backgroundColor: 'color-mix(in srgb, var(--surface-bg) 92%, #000)' }}
          className="shrink-0 max-h-[240px] overflow-y-auto border-b border-white/[0.08] px-3 py-2 space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-slate-200">
                Active Sessions ({digest.activeSessions})
              </span>
              <span className="text-slate-500">
                · {digest.archivedSessions} archived (top 30 inline; full transcripts on demand)
              </span>
            </div>
            {digest.statusFileMeta && digest.statusFileMeta.length > 0 && (
              <div className="flex items-center gap-1.5">
                {digest.statusFileMeta.map((f) => (
                  <span
                    key={f.relPath}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.05] border border-white/[0.08] font-mono text-[10px] text-slate-300"
                    title={`${f.relPath}: ${f.chars}/${f.fullLength} chars attached${f.truncated ? ' (truncated; PM can Read full file)' : ''}`}
                  >
                    <FileText className="w-2.5 h-2.5 text-emerald-300/80" />
                    <span>{f.relPath}</span>
                    <span className="text-slate-500">{formatCharsShort(f.chars)}</span>
                  </span>
                ))}
              </div>
            )}
          </div>

          {digest.activeSessionList && digest.activeSessionList.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {digest.activeSessionList.map((s) => {
                const dotColor =
                  s.status === 'needs_user'
                    ? 'bg-amber-400'
                    : s.status === 'running'
                      ? 'bg-sky-400 animate-pulse'
                      : s.status === 'error'
                        ? 'bg-red-400'
                        : s.status === 'rate_limited'
                          ? 'bg-orange-400'
                          : 'bg-slate-500';
                return (
                  <div
                    key={s.id}
                    className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-white/[0.035] border border-white/[0.07] hover:border-white/[0.14] transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotColor}`} />
                        <span className="text-[12px] text-slate-100 font-medium truncate">{s.title}</span>
                      </div>
                      <div className="flex items-center gap-1.5 text-[10.5px] text-slate-500 mt-0.5 truncate">
                        <span className="truncate">{s.model}</span>
                        {s.branch && (
                          <span className="font-mono text-emerald-300/80 truncate">· {s.branch}</span>
                        )}
                        <span className="shrink-0">· {formatShortTime(s.lastActivityAt)}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void window.commandDeck.focusMainSession(s.id)}
                      className="p-1 rounded bg-white/[0.06] hover:bg-white/[0.14] text-slate-300 hover:text-white shrink-0"
                      title="Open session in main window"
                    >
                      <ExternalLink className="w-3 h-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-[11.5px] text-slate-500">No active sessions in this project.</p>
          )}
        </div>
      )}

      {activeDrawer === 'git' && digest && (
        <div
          style={{ backgroundColor: 'color-mix(in srgb, var(--surface-bg) 92%, #000)' }}
          className="shrink-0 max-h-[240px] overflow-y-auto border-b border-white/[0.08] px-3 py-2 space-y-2"
        >
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span className="font-semibold text-slate-200">
              Unmerged Branches ({digest.unmergedBranches})
              {digest.mainBranch ? ` vs ${digest.mainBranch}` : ''}
            </span>
            <span className="text-slate-500">
              {digest.worktrees} worktree{digest.worktrees === 1 ? '' : 's'}
              {digest.changedFiles > 0 ? ` · ${digest.changedFiles} uncommitted` : ' · clean checkout'}
            </span>
          </div>

          {digest.unmergedBranchList && digest.unmergedBranchList.length > 0 ? (
            <div className="space-y-1">
              {digest.unmergedBranchList.map((b) => (
                <div
                  key={b.name}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-white/[0.035] border border-white/[0.07]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <GitBranch className="w-3 h-3 text-emerald-300/90 shrink-0" />
                      <span className="font-mono text-[11.5px] text-slate-100 truncate">{b.name}</span>
                      <span className="px-1.5 py-0 rounded bg-emerald-500/18 text-emerald-200 font-mono text-[10px] shrink-0">
                        +{b.ahead}
                      </span>
                      {b.behind > 0 && (
                        <span className="px-1.5 py-0 rounded bg-amber-500/18 text-amber-200 font-mono text-[10px] shrink-0">
                          -{b.behind}
                        </span>
                      )}
                      <span className="text-[10.5px] text-slate-500 shrink-0">{b.relativeTime}</span>
                    </div>
                    {b.subject && (
                      <p className="text-[11px] text-slate-400 truncate mt-0.5">{b.subject}</p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveDrawer(null);
                      askPmQuickPrompt(
                        `Check branch ${b.name} (+${b.ahead}/-${b.behind}) and tell me what's on it and whether it's ready to merge.`
                      );
                    }}
                    className="px-2 py-1 rounded bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/30 text-[10.5px] text-emerald-200 shrink-0"
                  >
                    Ask PM
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-[11.5px] text-slate-500">All branches are merged.</p>
          )}

          {digest.mainCommits && digest.mainCommits.length > 0 && (
            <div className="pt-1 border-t border-white/[0.06] space-y-1">
              <div className="text-[10.5px] font-medium text-slate-400">
                Recent commits on {digest.mainBranch || 'main'}
              </div>
              {digest.mainCommits.map((c) => (
                <div key={c.hash} className="flex items-center gap-2 text-[11px] text-slate-400 min-w-0">
                  <GitCommitHorizontal className="w-3 h-3 text-slate-500 shrink-0" />
                  <span className="font-mono text-[10.5px] text-slate-500 shrink-0">{c.hash}</span>
                  <span className="text-slate-300 truncate flex-1">{c.subject}</span>
                  <span className="text-[10px] text-slate-500 shrink-0">{c.relativeTime}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {activeDrawer === 'usage' && digest && digest.usageBars && digest.usageBars.length > 0 && (
        <div
          style={{ backgroundColor: 'color-mix(in srgb, var(--surface-bg) 92%, #000)' }}
          className="shrink-0 max-h-[220px] overflow-y-auto border-b border-white/[0.08] px-3 py-2.5 space-y-2"
        >
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span className="font-semibold text-slate-200">Plan Usage Limits</span>
            <span className="text-[10.5px] text-slate-500">
              Updated {formatShortTime(digest.refreshedAt)}
            </span>
          </div>
          <div className="space-y-2">
            {digest.usageBars.map((bar) => (
              <div key={bar.id} className="flex items-center gap-2.5 text-[11.5px]">
                <span className={`w-[155px] truncate shrink-0 font-medium ${usageProviderAccent(bar.provider)}`}>
                  {bar.label}
                  {bar.estimated && <span className="text-[10px] text-slate-500 ml-1">[est]</span>}
                </span>
                <div className="flex-1 h-[7px] rounded-full bg-white/[0.08] overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${Math.max(2, bar.leftPct)}%`,
                      backgroundColor: usageBarFillColor(bar.leftPct),
                    }}
                  />
                </div>
                <span className="w-[54px] text-right font-mono text-[11px] text-slate-100 tabular-nums shrink-0">
                  {bar.leftPct}% left
                </span>
                <span className="w-[74px] text-right font-mono text-[10.5px] text-slate-500 tabular-nums shrink-0">
                  {bar.resetText ? `in ${bar.resetText}` : ''}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Main PM Chat Canvas */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {!selectedProject ? (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-4">
            <Briefcase className="w-10 h-10 text-slate-500" />
            <div className="space-y-1">
              <p className="text-[15px] font-medium text-slate-200">No project selected</p>
              <p className="text-[13px] text-slate-400 max-w-sm">
                Add a project folder in Chud Code to open its dedicated Project Manager chat.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleAddProject()}
              className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/35 text-[13px] font-medium text-emerald-100 transition-colors"
            >
              <FolderPlus className="w-4 h-4" />
              <span>Add project folder</span>
            </button>
          </div>
        ) : (
          <ErrorBoundary label="project manager chat" className="m-4 self-start flex-1">
            <ChatCanvas
              projects={projects}
              selectedDraftProjectId={selectedProjectId}
              onSelectDraftProject={setSelectedProjectId}
              project={selectedProject}
              session={pmSession}
              parentSession={null}
              childSessions={childSessions}
              settings={settings}
              wallpaperDataUrl={wallpaperDataUrl}
              providerStatuses={providerStatuses}
              ollamaModels={[]}
              queuedMessages={pmSession ? queuedBySession[pmSession.id] || EMPTY_QUEUE : EMPTY_QUEUE}
              pendingConfirmation={pmSession ? pendingConfirmations[pmSession.id]?.[0] || null : null}
              onRespondConfirmation={handleRespondConfirmation}
              onSelectSession={handleSelectSessionInMain}
              onSendMessage={handleSendMessage}
              onQueueMessage={handleQueueMessage}
              onRemoveQueuedMessage={handleRemoveQueued}
              onSendQueuedNow={handleSendQueuedNow}
              onClearQueue={handleClearQueue}
              onStartNewFromDraft={noopAsync}
              onStopSession={handleStopSession}
              onUpdateConfig={handleUpdateConfig}
              onRememberDefaults={noop}
              defaultDraftConfig={defaultDraftConfig}
              onAddProject={() => void handleAddProject()}
              onOpenImportClaude={noop}
              onOpenThemes={noop}
              onOpenFilePath={handleOpenFilePath}
              onCompactSession={handleCompact}
              onClearSession={handleClear}
              externalPromptInsert={externalPromptInsert}
              hideTopBar
              claudeOnly
              emptyState={pmEmptyState}
            />
          </ErrorBoundary>
        )}
      </div>

      {/* Approval cards for PM proposals / session-management actions in this project */}
      <SessionApprovalCard
        onlySessionIds={projectSessionIds}
        onOpenSession={handleSelectSessionInMain}
      />
    </div>
  );
}
