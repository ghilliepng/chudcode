import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  BellOff,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Gauge,
  LogOut,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type {
  PendingConfirmationRequest,
  Project,
  Session,
  ProviderStatus,
  UsageAnalyticsResponse,
} from '../../../shared/types';
import { formatCountdown } from '../../../shared/pricing';
import { filterUsageLimits } from '../../../shared/providerAvailability';
import { ProviderIcon } from '../../../src/components/ProviderIcon';

interface Props {
  open: boolean;
  projects: Project[];
  sessions: Session[];
  activeSessionId: string | null;
  pendingConfirmations: Record<string, PendingConfirmationRequest[]>;
  unreadBySession: Record<string, 'finished' | 'needs_input'>;
  usageSummary: UsageAnalyticsResponse | null;
  providerStatuses: ProviderStatus[];
  notificationsEnabled: boolean;
  connectMachineName?: string;
  connectUserEmail?: string;
  onSwitchMachine?: () => void;
  onToggleNotifications: () => void;
  onClose: () => void;
  onOpenNewHome: () => void;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: (projectId: string) => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onRefresh: () => void;
  onUnpair: () => void;
}

export const SessionDrawer: React.FC<Props> = ({
  open,
  projects,
  sessions,
  activeSessionId,
  pendingConfirmations,
  unreadBySession,
  usageSummary,
  providerStatuses,
  notificationsEnabled,
  connectMachineName,
  connectUserEmail,
  onSwitchMachine,
  onToggleNotifications,
  onClose,
  onOpenNewHome,
  onSelectSession,
  onCreateSession,
  onRenameSession,
  onDeleteSession,
  onRefresh,
  onUnpair,
}) => {
  const [query, setQuery] = useState('');
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [showInstallHelp, setShowInstallHelp] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const usageCapturedAtRef = useRef<number>(Date.now());
  const touchStartX = useRef<number | null>(null);

  useEffect(() => {
    usageCapturedAtRef.current = Date.now();
    setNowTick(Date.now());
  }, [usageSummary]);

  useEffect(() => {
    if (!open) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [open]);

  const isStandalone =
    typeof window !== 'undefined' &&
    (window.matchMedia?.('(display-mode: standalone)').matches ||
      Boolean((navigator as Navigator & { standalone?: boolean }).standalone));
  const isIos = typeof navigator !== 'undefined' && /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isIosChrome = isIos && /CriOS/i.test(navigator.userAgent);

  const childrenByParent = useMemo(() => {
    const map = new Map<string, Session[]>();
    for (const s of sessions) {
      if (s.originToolUseId || (s as { archived?: boolean }).archived) continue;
      if (s.parentId) {
        const list = map.get(s.parentId) || [];
        list.push(s);
        map.set(s.parentId, list);
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    }
    return map;
  }, [sessions]);

  if (!open) return null;

  const lowerQ = query.trim().toLowerCase();
  const matches = (s: Session): boolean => {
    if (!lowerQ) return true;
    if (s.title.toLowerCase().includes(lowerQ)) return true;
    return (childrenByParent.get(s.id) || []).some(matches);
  };

  const commitRename = async (sid: string) => {
    const trimmed = editTitle.trim();
    setEditingId(null);
    if (trimmed) {
      await onRenameSession(sid, trimmed);
    }
  };

  const renderSession = (s: Session, depth: number) => {
    const kids = (childrenByParent.get(s.id) || []).filter(matches);
    const active = s.id === activeSessionId;
    const hasConfirm = Boolean(pendingConfirmations[s.id]?.length);
    const unreadState = unreadBySession[s.id];
    const isEditing = editingId === s.id;
    const isConfirmDel = confirmDeleteId === s.id;

    return (
      <div key={s.id}>
        <div
          style={{ paddingLeft: `${10 + depth * 16}px` }}
          className={`flex items-center gap-1.5 pr-2 py-2 rounded-xl transition-colors ${
            active
              ? 'bg-white/[0.11] text-white'
              : hasConfirm
                ? 'bg-amber-500/[0.10] text-amber-100'
                : 'text-slate-200/95 active:bg-white/[0.06]'
          }`}
        >
          {isEditing ? (
            <div className="flex items-center gap-1.5 flex-1 min-w-0">
              <input
                autoFocus
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void commitRename(s.id);
                  if (e.key === 'Escape') setEditingId(null);
                }}
                className="flex-1 min-w-0 bg-black/50 border border-sky-400/50 rounded-lg px-2 py-1 text-[13px] text-white focus:outline-none"
              />
              <button
                type="button"
                onClick={() => void commitRename(s.id)}
                className="p-1.5 rounded-lg bg-sky-500/25 text-sky-200"
              >
                <Check className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  setConfirmDeleteId(null);
                  onSelectSession(s.id);
                }}
                className="flex items-center gap-2 flex-1 min-w-0 text-left text-[13.5px]"
              >
                <span
                  className={`truncate flex-1 ${
                    hasConfirm
                      ? 'session-title-confirm'
                      : s.status === 'running'
                        ? 'session-title-working'
                        : unreadState === 'needs_input' || s.status === 'rate_limited'
                          ? 'text-amber-300 font-medium'
                          : unreadState === 'finished'
                            ? 'text-emerald-300 font-medium'
                            : ''
                  }`}
                >
                  {s.title}
                </span>
              </button>

              {isConfirmDel ? (
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDeleteId(null);
                      void onDeleteSession(s.id);
                    }}
                    className="px-2 py-0.5 rounded-md bg-rose-500 text-white text-[11px] font-medium"
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(null)}
                    className="p-1 rounded-md text-slate-400"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-1 shrink-0">
                  <ProviderIcon provider={s.provider} className="w-3.5 h-3.5 opacity-80" />
                  {active && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(s.id);
                          setEditTitle(s.title);
                        }}
                        className="p-1 rounded-md text-slate-400 active:text-white"
                        aria-label="Rename session"
                      >
                        <Pencil className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(s.id)}
                        className="p-1 rounded-md text-slate-400 active:text-rose-300"
                        aria-label="Delete session"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {kids.length > 0 && (
          <div className="mt-0.5 space-y-0.5">{kids.map((k) => renderSession(k, depth + 1))}</div>
        )}
      </div>
    );
  };

  const mainLimits = filterUsageLimits(usageSummary?.limits || [], providerStatuses).filter(
    (l) => (l.id === 'claude:main' && !l.estimated) || l.id === 'antigravity:main' || l.id === 'antigravity:session'
  );

  return (
    <div
      className="fixed inset-0 z-40 flex overscroll-none"
      onTouchStart={(e) => e.stopPropagation()}
      onTouchMove={(e) => e.stopPropagation()}
      onTouchEnd={(e) => e.stopPropagation()}
    >
      <div
        className="absolute inset-0 bg-black/65 backdrop-blur-xs touch-none overscroll-none"
        onClick={onClose}
        onTouchMove={(e) => e.preventDefault()}
      />
      <aside
        onTouchStart={(e) => {
          touchStartX.current = e.touches[0]?.clientX ?? null;
        }}
        onTouchEnd={(e) => {
          const start = touchStartX.current;
          const end = e.changedTouches[0]?.clientX ?? null;
          touchStartX.current = null;
          if (start !== null && end !== null && start - end > 65) {
            onClose();
          }
        }}
        style={{ backgroundColor: 'var(--sidebar-bg)' }}
        className="relative z-10 w-[86vw] max-w-[330px] h-full border-r border-white/10 flex flex-col safe-top safe-bottom shadow-2xl overscroll-none"
      >
        {/* Header */}
        <div className="px-3.5 pt-3 pb-2.5 border-b border-white/[0.08] space-y-2.5 shrink-0">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <img src="/logo.png" alt="" className="w-5 h-5 rounded" />
              <span className="font-semibold text-white text-[15px]">Chud Code</span>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 active:text-white"
              aria-label="Close drawer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* + New (Home / No-project screen, matches Desktop sidebar) */}
          <button
            type="button"
            onClick={onOpenNewHome}
            className={`w-full flex items-center gap-2 px-3 py-2 rounded-xl text-[13.5px] font-medium transition-colors border ${
              activeSessionId === null
                ? 'bg-white/[0.12] border-white/15 text-white'
                : 'bg-white/[0.05] border-white/[0.08] text-slate-200 active:bg-white/[0.12]'
            }`}
          >
            <Plus className="w-4 h-4 text-sky-400 shrink-0" />
            <span>New</span>
          </button>

          {connectMachineName && (
            <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-emerald-500/[0.08] border border-emerald-400/25">
              <div className="flex items-center gap-2 min-w-0">
                <Monitor className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-emerald-100 truncate">
                    {connectMachineName}
                  </div>
                  {connectUserEmail && (
                    <div className="text-[10.5px] text-emerald-200/70 truncate">
                      {connectUserEmail}
                    </div>
                  )}
                </div>
              </div>
              {onSwitchMachine && (
                <button
                  type="button"
                  onClick={onSwitchMachine}
                  className="px-2 py-1 rounded-lg bg-white/[0.08] text-[11px] text-slate-200 shrink-0"
                >
                  Switch PC
                </button>
              )}
            </div>
          )}

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search sessions…"
              className="w-full bg-white/[0.05] border border-white/[0.09] rounded-xl pl-8 pr-7 py-1.5 text-[13.5px] text-white placeholder:text-slate-500 focus:outline-none focus:border-sky-400/50"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Project & Session Tree */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain touch-pan-y px-2 py-3 space-y-3.5">
          {projects.map((proj) => {
            const roots = sessions
              .filter((s) => s.projectId === proj.id && !s.parentId && !(s as { archived?: boolean }).archived)
              .filter(matches);
            const isCollapsed = Boolean(collapsedProjects[proj.id]) && !lowerQ;

            return (
              <div key={proj.id} className="space-y-0.5">
                <div className="pl-2.5 pr-1 py-1 flex items-center justify-between text-[12px] text-slate-400">
                  <button
                    type="button"
                    onClick={() =>
                      setCollapsedProjects((prev) => ({ ...prev, [proj.id]: !prev[proj.id] }))
                    }
                    className="flex items-center gap-1 font-medium truncate flex-1 text-left"
                  >
                    <span className="truncate">{proj.name}</span>
                    {isCollapsed ? (
                      <ChevronRight className="w-3.5 h-3.5 shrink-0 text-slate-500" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5 shrink-0 text-slate-500" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => onCreateSession(proj.id)}
                    className="p-1 rounded-lg bg-white/[0.06] text-slate-200 active:bg-white/[0.15]"
                    title={`New session in ${proj.name}`}
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>

                {!isCollapsed && (
                  <div className="space-y-0.5">
                    {roots.length === 0 ? (
                      <div className="pl-2.5 py-1 text-[12px] text-slate-500 italic">
                        {lowerQ ? 'No matches' : 'No sessions yet'}
                      </div>
                    ) : (
                      roots.map((s) => renderSession(s, 0))
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {(() => {
            const generalRoots = sessions
              .filter((s) => s.projectId === '__no_folder__' && !s.parentId && !(s as { archived?: boolean }).archived)
              .filter(matches);
            if (generalRoots.length === 0) return null;
            return (
              <div className="space-y-0.5">
                <div className="px-2.5 py-1 text-[12px] text-slate-400 font-medium">
                  General · No folder
                </div>
                <div className="space-y-0.5">
                  {generalRoots.map((s) => renderSession(s, 0))}
                </div>
              </div>
            );
          })()}
        </div>

        {/* Mini Budgets & Limits Summary */}
        {mainLimits.length > 0 && (
          <div className="px-3.5 py-2.5 border-t border-white/[0.08] bg-black/20 space-y-2">
            <div className="flex items-center gap-1.5 text-[10.5px] uppercase tracking-wider text-slate-500 font-semibold">
              <Gauge className="w-3 h-3" />
              <span>Budgets & Limits</span>
            </div>
            <div className="space-y-1.5">
              {mainLimits.slice(0, 3).map((bar) => {
                const left = Math.max(0, Math.min(100, Math.round(bar.pctLeft)));
                const barColor =
                  left <= 15 ? '#f43f5e' : left <= 35 ? '#f59e0b' : '#34d399';
                const barResetAt =
                  typeof bar.resetAt === 'number' && bar.resetAt > 0
                    ? bar.resetAt
                    : bar.resetInMs > 0
                      ? usageCapturedAtRef.current + bar.resetInMs
                      : 0;
                const remainingMs = barResetAt > 0 ? Math.max(0, barResetAt - nowTick) : 0;
                return (
                  <div key={bar.id} className="space-y-0.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-slate-300 truncate">{bar.label}</span>
                      <span className="font-mono text-slate-400 shrink-0">
                        {left}% left
                        {remainingMs > 0
                          ? ` · ${formatCountdown(barResetAt, nowTick)}`
                          : ''}
                      </span>
                    </div>
                    <div className="h-1 rounded-full bg-white/[0.08] overflow-hidden">
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${Math.max(2, left)}%`, backgroundColor: barColor }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Install as Full-Screen Home Screen App hint (hidden once already installed) */}
        {!isStandalone && (
          <div className="px-3.5 py-2 border-t border-white/[0.08] bg-sky-500/[0.06]">
            <button
              type="button"
              onClick={() => setShowInstallHelp((v) => !v)}
              className="w-full flex items-center justify-between gap-2 text-[12px] text-sky-200 font-medium"
            >
              <span className="flex items-center gap-1.5">
                <Download className="w-3.5 h-3.5 text-sky-400" />
                <span>Install as Home Screen App</span>
              </span>
              <span className="text-[11px] text-sky-300/80">
                {showInstallHelp ? 'Hide' : 'How?'}
              </span>
            </button>
            {showInstallHelp && (
              <div className="mt-1.5 text-[11.5px] text-slate-300 leading-relaxed space-y-1">
                {isIosChrome ? (
                  <p>
                    In <strong>Chrome on iPhone</strong>: tap the <strong>Share</strong> icon (box with ↑ arrow) at the <strong>top-right of the address bar</strong> → scroll down → <strong>Add to Home Screen</strong>. (Or open this link in <strong>Safari</strong> for the cleanest full-screen PWA!)
                  </p>
                ) : isIos ? (
                  <p>
                    In <strong>Safari</strong>: tap the <strong>Share</strong> icon (box with ↑ arrow at the bottom) → scroll down → <strong>Add to Home Screen</strong> → <strong>Add</strong>.
                  </p>
                ) : (
                  <p>
                    Tap your browser menu (<strong>⋮</strong>) → <strong>Install app</strong> or <strong>Add to Home screen</strong>.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* Drawer Footer */}
        <div className="px-3 py-2.5 border-t border-white/[0.08] flex items-center justify-between gap-1.5">
          <button
            type="button"
            onClick={onRefresh}
            className="flex items-center gap-1.5 px-2.5 py-2 rounded-xl bg-white/[0.06] text-[12px] text-slate-200 active:bg-white/[0.12]"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Sync</span>
          </button>

          <button
            type="button"
            onClick={onToggleNotifications}
            className={`flex items-center gap-1.5 px-2.5 py-2 rounded-xl text-[12px] border ${
              notificationsEnabled
                ? 'bg-sky-500/15 border-sky-400/35 text-sky-200'
                : 'bg-white/[0.05] border-white/[0.08] text-slate-400'
            }`}
            title="Toggle alerts when turns finish or need input"
          >
            {notificationsEnabled ? (
              <Bell className="w-3.5 h-3.5" />
            ) : (
              <BellOff className="w-3.5 h-3.5" />
            )}
            <span>Alerts</span>
          </button>

          <button
            type="button"
            onClick={onUnpair}
            className="flex items-center gap-1.5 px-2.5 py-2 rounded-xl bg-rose-500/15 text-[12px] text-rose-200 border border-rose-400/25"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>{connectUserEmail ? 'Sign Out' : 'Unpair'}</span>
          </button>
        </div>
      </aside>
    </div>
  );
};
