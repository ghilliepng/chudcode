import React, { useEffect, useState } from 'react';
import {
  AlarmClock,
  AlarmClockOff,
  AlertCircle,
  Check,
  CheckCircle2,
  CircleDashed,
  Clock,
  GitBranch,
  HelpCircle,
  Pin,
  PinOff,
  ShieldAlert,
  Undo2,
} from 'lucide-react';
import type { Session } from '../../../shared/types';
import {
  canSnooze,
  earliestRunningBackgroundTaskStart,
  formatCompactRelativeTime,
  formatWorkingDuration,
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  resolveThreadTopStatus,
  shouldRecedeThreadListRow,
  snoozeWakeLabel,
  type ThreadListSection,
  type ThreadTopStatus,
  type UnreadBadgeState,
} from '../../../shared/threadList';
import { waitingLabel, type HeavyKind } from '../../../shared/heavyJobs';
import { formatResumeTime, isResumeScheduled } from '../../../shared/autoResume';
import { ProviderIcon } from '../ProviderIcon';
import { InlineTitleInput } from '../InlineTitleInput';
import { SubagentCountBadge } from '../SubagentCountBadge';
import { ProjectAvatar } from './ProjectAvatar';
import { SnoozeMenuButton } from './SnoozeMenu';

export type ThreadSweepAction = 'settle' | 'unsettle' | 'unsnooze';
export type ThreadDropVerb = 'pin' | 'unpin' | 'settle' | 'unsettle' | 'wake';

const TONE_TEXT_CLASS: Record<ThreadTopStatus['tone'], string> = {
  amber: 'text-amber-300',
  indigo: 'text-indigo-300',
  sky: 'text-brand-300',
  rose: 'text-rose-300',
  emerald: 'text-emerald-300',
};

const DROP_VERB_META: Record<ThreadDropVerb, { label: string; Icon: React.FC<{ className?: string }> }> = {
  pin: { label: 'Pin', Icon: Pin },
  unpin: { label: 'Unpin', Icon: PinOff },
  settle: { label: 'Settle', Icon: CheckCircle2 },
  unsettle: { label: 'Un-settle', Icon: Undo2 },
  wake: { label: 'Wake', Icon: AlarmClockOff },
};

const TopStatusGlyph: React.FC<{ icon: ThreadTopStatus['icon']; className?: string }> = ({
  icon,
  className = 'w-3 h-3',
}) => {
  switch (icon) {
    case 'approval':
      return <ShieldAlert className={className} />;
    case 'input':
      return <HelpCircle className={className} />;
    case 'working':
      return <CircleDashed className={`${className} animate-spin`} />;
    case 'limited':
    case 'failed':
      return <AlertCircle className={className} />;
    case 'woke':
      return <AlarmClock className={className} />;
    case 'done':
      return <CheckCircle2 className={className} />;
  }
};

/** Self-ticking working duration badge (1:1 with t3code WorkingDurationLabel). */
const WorkingDuration: React.FC<{ startedAt: number }> = ({ startedAt }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return <span className="tabular-nums">{formatWorkingDuration(now - startedAt)}</span>;
};

export interface ThreadRowProps {
  session: Session;
  projectName: string;
  variant: 'card' | 'slim';
  section: ThreadListSection;
  nowMs: number;
  isActive: boolean;
  isSplit: boolean;
  hasPendingConfirm: boolean;
  pendingConfirmKind?: 'tool' | 'plan' | 'question' | null;
  unreadState?: UnreadBadgeState;
  descendantAttn?: 'confirm' | 'needs_input' | 'finished' | null;
  kidsCount: number;
  runningKidsCount: number;
  /** Subagents running under this thread, same number as the Subagents panel. */
  runningSubagentCount: number;
  runningDescendantStartedAt?: number | null;
  /** Its build or in-game test waits for a turn (Gaming Mode). */
  heavyWaiting?: HeavyKind | null;
  isRenaming: boolean;
  canRename: boolean;
  canSplit: boolean;
  sweepAction: ThreadSweepAction | null;
  dropVerb: ThreadDropVerb | null;
  isDragging: boolean;
  dropIndicator?: 'before' | 'after' | null;
  onSelect: (id: string) => void;
  onPreload?: (id: string) => void;
  onOpenSplit?: (id: string) => void;
  onSettle: (id: string) => void;
  onUnsettle: (id: string) => void;
  onSnooze: (id: string, snoozedUntil: number) => void;
  onUnsnooze: (id: string) => void;
  onUnpin: (id: string) => void;
  onDismissWoke: (id: string) => void;
  onToggleCollapse: (id: string, collapsed: boolean) => void;
  onStartRename: (id: string) => void;
  onCommitRename: (id: string, title: string) => void;
  onCancelRename: () => void;
  onContextMenu: (e: React.MouseEvent, session: Session, section: ThreadListSection) => void;
  onSweepStart: (sessionId: string, action: ThreadSweepAction, e: React.PointerEvent) => void;
  onDragStartRow?: (e: React.DragEvent, sessionId: string, section: ThreadListSection) => void;
  onDragOverRow?: (e: React.DragEvent, sessionId: string, section: ThreadListSection) => void;
  onDropRow?: (e: React.DragEvent, sessionId: string, section: ThreadListSection) => void;
  onDragEndRow?: () => void;
}

/**
 * 1:1 port of t3code's `SidebarThreadRow`:
 * - Card rows (Pinned, Active, Working): 2-line (or 3-line when worktree/sub-sessions exist)
 *   card with project badge + name, status pill / relative time slot that swaps on hover to
 *   Snooze + Settle, bright foreground for attention/unread and muted receding text for read/idle.
 * - Slim rows (Snoozed, Settled): compact 36px row with dimmed grayscale project icon,
 *   wake countdown / settled age, swapping on hover to Wake / Un-settle.
 */
export const ThreadRow: React.FC<ThreadRowProps> = React.memo(function ThreadRow({
  session,
  projectName,
  variant,
  section,
  nowMs,
  isActive,
  isSplit,
  hasPendingConfirm,
  pendingConfirmKind,
  unreadState,
  descendantAttn,
  kidsCount,
  runningKidsCount,
  runningSubagentCount,
  runningDescendantStartedAt,
  heavyWaiting,
  isRenaming,
  canRename,
  canSplit,
  sweepAction,
  dropVerb,
  isDragging,
  dropIndicator,
  onSelect,
  onPreload,
  onOpenSplit,
  onSettle,
  onUnsettle,
  onSnooze,
  onUnsnooze,
  onUnpin,
  onDismissWoke,
  onToggleCollapse,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onContextMenu,
  onSweepStart,
  onDragStartRow,
  onDragOverRow,
  onDropRow,
  onDragEndRow,
}) {
  const [snoozeOpen, setSnoozeOpen] = useState(false);

  const { status, topStatus, isUnread, isWoke } = resolveThreadTopStatus(session, {
    hasPendingConfirm,
    pendingConfirmKind,
    unreadState,
    descendantAttn,
    hasRunningDescendant: runningKidsCount > 0,
    nowMs,
  });

  const shouldRecede = shouldRecedeThreadListRow({
    status,
    isUnread,
    isWoke,
    isActive,
    isSelected: sweepAction !== null,
  });

  const needsApprovalHighlight = hasPendingConfirm || status === 'approval';
  const isWorkingVisual = status === 'working';

  const statusTitleClass = needsApprovalHighlight
    ? 'session-title-confirm'
    : isWorkingVisual
      ? 'session-title-working'
      : status === 'limited'
        ? 'text-amber-300 font-medium'
        : status === 'input'
          ? 'text-indigo-300 font-medium'
          : isUnread
            ? 'text-emerald-300 font-medium'
            : status === 'failed'
              ? 'text-rose-300 font-medium'
              : session.status === 'error'
                ? 'text-rose-300'
                : isWoke
                  ? 'text-brand-300 font-medium'
                  : null;

  const slimStatusTitleClass = needsApprovalHighlight
    ? 'session-title-confirm'
    : isWorkingVisual
      ? 'session-title-working'
      : status === 'limited'
        ? 'text-amber-300 font-medium'
        : status === 'failed' || session.status === 'error'
          ? 'text-rose-300'
          : null;

  const titleTooltip = needsApprovalHighlight
    ? `${session.title} — Waiting for your approval / input`
    : isWorkingVisual
      ? `${session.title} — Working…`
      : status === 'limited'
        ? `${session.title} — Rate limited`
        : status === 'input'
          ? `${session.title} — Needs your input`
          : isUnread
            ? `${session.title} — Finished`
            : status === 'failed' || session.status === 'error'
              ? `${session.title} — Error`
              : session.title;

  const variantAction: ThreadSweepAction =
    section === 'snoozed' ? 'unsnooze' : section === 'settled' ? 'unsettle' : 'settle';

  const showSnoozeBtn =
    variantAction === 'settle' && canSnooze(session, { hasPendingConfirm });

  const destinationVerb: ThreadDropVerb | null = isDragging
    ? dropVerb
    : sweepAction === 'unsnooze'
      ? 'wake'
      : sweepAction;

  const dragDestinationBadge = destinationVerb ? (() => {
    const { label, Icon } = DROP_VERB_META[destinationVerb];
    return (
      <span className="pointer-events-none ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded border border-brand-400/45 bg-brand-500/15 px-1.5 text-[10.5px] font-medium text-brand-300">
        <Icon className="w-3 h-3" />
        {label}
      </span>
    );
  })() : null;

  const isPinned = session.pinnedAt != null && section === 'pinned';
  const showAutoResume = isResumeScheduled(session.autoResume);
  const worktreeBranch = session.worktree?.branch;
  const hasMetaLine = Boolean(worktreeBranch || showAutoResume);

  const handleRowClick = (e: React.MouseEvent) => {
    if (isRenaming) return;
    if (e.shiftKey && canSplit && onOpenSplit) {
      onOpenSplit(session.id);
    } else {
      onSelect(session.id);
    }
  };

  const handleTitleDoubleClick = (e: React.MouseEvent) => {
    if (!canRename || isRenaming) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, textarea, select, [role="menuitem"], [role="menu"]')) {
      return;
    }
    e.stopPropagation();
    onStartRename(session.id);
  };

  const dropBorderClass =
    dropIndicator === 'before'
      ? 'border-t-2 border-brand-400'
      : dropIndicator === 'after'
        ? 'border-b-2 border-brand-400'
        : '';

  // ---------------------- SLIM VARIANT (Snoozed / Settled) ----------------------
  if (variant === 'slim') {
    const snoozeCountdown =
      section === 'snoozed' && typeof session.snoozedUntil === 'number'
        ? snoozeWakeLabel(session.snoozedUntil, nowMs)
        : null;
    const settledAge =
      section === 'settled'
        ? formatCompactRelativeTime(resolveSettledThreadTimestamp(session), nowMs)
        : formatCompactRelativeTime(resolveThreadActivityTimestamp(session), nowMs);

    return (
      <li
        data-thread-item={session.id}
        data-session-row={session.id}
        data-sidebar-section={section}
        draggable={!isRenaming && section !== 'working'}
        onDragStart={(e) => onDragStartRow?.(e, session.id, section)}
        onDragOver={(e) => onDragOverRow?.(e, session.id, section)}
        onDrop={(e) => onDropRow?.(e, session.id, section)}
        onDragEnd={() => onDragEndRow?.()}
        className={`list-none ${dropBorderClass} ${isDragging ? 'opacity-45' : ''}`}
      >
        <div
          role="button"
          tabIndex={0}
          onPointerDown={(e) => {
            if (e.button === 0 && !isRenaming) onPreload?.(session.id);
          }}
          onClick={handleRowClick}
          onDoubleClick={handleTitleDoubleClick}
          onContextMenu={(e) => onContextMenu(e, session, section)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelect(session.id);
            }
          }}
          style={{
            backgroundColor: isActive
              ? 'rgba(255,255,255,0.10)'
              : sweepAction !== null
                ? 'rgb(var(--brand-400) / 0.14)'
                : isSplit
                  ? 'rgb(var(--brand-400) / 0.09)'
                  : undefined,
          }}
          className={`group/row relative flex h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-left outline-none select-none transition-colors ${
            isActive
              ? 'text-white'
              : 'text-slate-400/80 hover:bg-white/[0.05] hover:text-slate-100'
          }`}
          title={`${session.title} · ${projectName}`}
        >
          <ProjectAvatar
            projectId={session.projectId}
            name={projectName}
            dimmed={(!isActive || section === 'settled') && !isWorkingVisual && !needsApprovalHighlight}
            className="w-4 h-4"
          />

          {isRenaming ? (
            <InlineTitleInput
              initial={session.title}
              onCommit={(title) => onCommitRename(session.id, title)}
              onCancel={onCancelRename}
            />
          ) : (
            <span className="min-w-0 flex-1 flex items-center text-[13px]" title={titleTooltip}>
              <span
                className={`max-w-full truncate ${
                  slimStatusTitleClass ?? (isActive ? 'font-medium text-white' : 'font-normal')
                }`}
              >
                {session.title}
              </span>
            </span>
          )}

          {!isRenaming && <SubagentCountBadge count={runningSubagentCount} />}

          {destinationVerb ? (
            dragDestinationBadge
          ) : (
            <span className="relative ml-auto flex h-6 min-w-7 shrink-0 items-center justify-end">
              <span className="inline-flex items-center justify-end text-[11.5px] tabular-nums text-slate-500 transition-opacity group-hover/row:opacity-0">
                {section === 'snoozed' && snoozeCountdown !== null ? (
                  <span className="inline-flex items-center gap-1 text-brand-300/90">
                    <AlarmClock className="w-3 h-3" />
                    {snoozeCountdown}
                  </span>
                ) : (
                  settledAge
                )}
              </span>

              {section === 'snoozed' ? (
                <button
                  type="button"
                  aria-label="Wake thread now"
                  title="Wake thread now (drag vertically to wake multiple)"
                  onClick={(e) => {
                    e.stopPropagation();
                    onUnsnooze(session.id);
                  }}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.stopPropagation();
                    onSweepStart(session.id, 'unsnooze', e);
                  }}
                  className="pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center rounded px-1.5 text-slate-400 opacity-0 transition-opacity hover:text-white group-hover/row:pointer-events-auto group-hover/row:opacity-100"
                >
                  <AlarmClockOff className="w-3.5 h-3.5" />
                </button>
              ) : (
                <button
                  type="button"
                  aria-label="Un-settle thread"
                  title="Un-settle thread (drag vertically to un-settle multiple)"
                  onClick={(e) => {
                    e.stopPropagation();
                    onUnsettle(session.id);
                  }}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.stopPropagation();
                    onSweepStart(session.id, 'unsettle', e);
                  }}
                  className="pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center rounded px-1.5 text-slate-400 opacity-0 transition-opacity hover:text-white group-hover/row:pointer-events-auto group-hover/row:opacity-100"
                >
                  <Undo2 className="w-3.5 h-3.5" />
                </button>
              )}
            </span>
          )}
        </div>
      </li>
    );
  }

  // ---------------------- CARD VARIANT (Pinned / Active / Working) ----------------------
  const relTime = formatCompactRelativeTime(resolveThreadActivityTimestamp(session), nowMs);
  const bgTaskStart = earliestRunningBackgroundTaskStart(session);
  const workingStart =
    session.status === 'running'
      ? session.lastRunStartedAt || session.updatedAt || null
      : bgTaskStart || runningDescendantStartedAt || session.lastRunStartedAt || session.updatedAt || null;

  return (
    <li
      data-thread-item={session.id}
      data-session-row={session.id}
      data-sidebar-section={section}
      draggable={!isRenaming && section !== 'working'}
      onDragStart={(e) => onDragStartRow?.(e, session.id, section)}
      onDragOver={(e) => onDragOverRow?.(e, session.id, section)}
      onDrop={(e) => onDropRow?.(e, session.id, section)}
      onDragEnd={() => onDragEndRow?.()}
      className={`list-none py-[2px] ${dropBorderClass} ${isDragging ? 'opacity-45' : ''}`}
    >
      <div
        role="button"
        tabIndex={0}
        onPointerDown={(e) => {
          if (e.button === 0 && !isRenaming) onPreload?.(session.id);
        }}
        onClick={handleRowClick}
        onDoubleClick={handleTitleDoubleClick}
        onContextMenu={(e) => onContextMenu(e, session, section)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelect(session.id);
          }
        }}
        style={{
          backgroundColor: isActive
            ? 'rgba(255,255,255,0.10)'
            : sweepAction !== null
              ? 'rgb(var(--brand-400) / 0.14)'
              : needsApprovalHighlight
                ? 'rgba(245,158,11,0.10)'
                : isSplit
                  ? 'rgb(var(--brand-400) / 0.09)'
                  : undefined,
        }}
        className={`group/row relative w-full cursor-pointer rounded-md px-2.5 py-2 text-left outline-none select-none transition-all ${
          isActive
            ? 'text-white'
            : needsApprovalHighlight
              ? 'text-amber-100 hover:bg-amber-500/15'
              : shouldRecede && !isWorkingVisual
                ? 'text-slate-400/80 hover:bg-white/[0.05] hover:text-white'
                : 'text-slate-100 hover:bg-white/[0.05]'
        }`}
      >
        {/* Line 1: Project icon + project name + pin + status/time (swaps to Snooze + Settle on hover) */}
        <div className="flex h-5 min-w-0 items-center gap-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            <ProjectAvatar
              projectId={session.projectId}
              name={projectName}
              dimmed={shouldRecede && !isWorkingVisual && !isActive}
              className="w-3.5 h-3.5"
            />
            <span className="truncate text-[11.5px] font-normal text-slate-400/90">
              {projectName}
            </span>
            {isPinned && (
              <button
                type="button"
                aria-label="Unpin thread"
                title="Unpin thread"
                onClick={(e) => {
                  e.stopPropagation();
                  onUnpin(session.id);
                }}
                onPointerDown={(e) => e.stopPropagation()}
                className="group/unpin inline-flex shrink-0 cursor-pointer items-center rounded text-slate-500 hover:text-white transition-colors"
              >
                <Pin className="w-3 h-3 group-hover/unpin:hidden" />
                <PinOff className="hidden w-3 h-3 group-hover/unpin:block" />
              </button>
            )}
          </div>

          {destinationVerb ? (
            dragDestinationBadge
          ) : (
            <span className="relative ml-auto flex h-5 shrink-0 items-stretch justify-end text-[11.5px]">
              {/* Status badge or compact relative time */}
              <span
                className={`flex items-center self-center tabular-nums transition-opacity ${
                  snoozeOpen
                    ? 'pointer-events-none absolute right-0 opacity-0'
                    : 'group-hover/row:pointer-events-none group-hover/row:absolute group-hover/row:right-0 group-hover/row:opacity-0'
                }`}
              >
                {heavyWaiting && (!topStatus || topStatus.icon === 'working') ? (
                  <span className="inline-flex items-center gap-1 font-medium text-brand-300">
                    <Clock className="w-3 h-3" />
                    <span>{waitingLabel(heavyWaiting)}</span>
                  </span>
                ) : topStatus ? (
                  <span
                    className={`inline-flex items-center gap-1 font-medium ${TONE_TEXT_CLASS[topStatus.tone]}`}
                  >
                    <TopStatusGlyph icon={topStatus.icon} className="w-3 h-3" />
                    <span>{topStatus.label}</span>
                    {status === 'working' && workingStart ? (
                      <WorkingDuration startedAt={workingStart} />
                    ) : null}
                  </span>
                ) : (
                  <span className="text-slate-500">{relTime}</span>
                )}
              </span>

              {/* Hover actions: Snooze + Settle (1:1 with t3code card controls) */}
              <span
                className={`flex items-stretch transition-opacity ${
                  snoozeOpen
                    ? 'pointer-events-auto static opacity-100'
                    : 'pointer-events-none absolute inset-y-0 right-0 opacity-0 group-hover/row:pointer-events-auto group-hover/row:static group-hover/row:opacity-100'
                }`}
              >
                {showSnoozeBtn && (
                  <SnoozeMenuButton
                    open={snoozeOpen}
                    onOpenChange={setSnoozeOpen}
                    onSnooze={(until) => onSnooze(session.id, until)}
                    onDismissWoke={isWoke ? () => onDismissWoke(session.id) : null}
                  />
                )}
                <button
                  type="button"
                  aria-label="Settle thread"
                  title="Settle thread (click or drag down/up to settle a range)"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSettle(session.id);
                  }}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.stopPropagation();
                    onSweepStart(session.id, 'settle', e);
                  }}
                  className="-mr-1 inline-flex cursor-pointer items-center gap-0.5 rounded px-1.5 text-[11.5px] text-slate-400 hover:text-white hover:bg-white/10 transition-colors"
                >
                  <Check className="w-3 h-3" />
                  <span>Settle</span>
                </button>
              </span>
            </span>
          )}
        </div>

        {/* Line 2: Thread title (+ provider icon when bottom metadata line folds) */}
        <div className="mt-1 flex h-5 min-w-0 items-center gap-1.5">
          {isRenaming ? (
            <InlineTitleInput
              initial={session.title}
              onCommit={(title) => onCommitRename(session.id, title)}
              onCancel={onCancelRename}
            />
          ) : (
            <span
              className="min-w-0 flex-1 flex items-center text-[13.5px] leading-snug"
              title={titleTooltip}
            >
              <span
                className={`max-w-full truncate transition-colors ${
                  statusTitleClass ??
                  (shouldRecede
                    ? 'font-normal text-slate-300/75 group-hover/row:text-white'
                    : 'font-medium text-white')
                }`}
              >
                {session.title}
              </span>
            </span>
          )}
          {!hasMetaLine && !isRenaming && <SubagentCountBadge count={runningSubagentCount} />}
          {!hasMetaLine && !isRenaming && (
            <span className="shrink-0 opacity-65">
              <ProviderIcon provider={session.provider} className="w-3.5 h-3.5" />
            </span>
          )}
        </div>

        {/* Line 3 (auto-folds when empty, 1:1 with t3code resolveSidebarRowLines) */}
        {hasMetaLine && (
          <div className="mt-1 flex min-h-4 min-w-0 items-center gap-2 text-[11px] text-slate-500">
            {worktreeBranch && (
              <span
                className="inline-flex min-w-0 items-center gap-1 truncate text-slate-400/90"
                title={`Worktree branch: ${worktreeBranch}`}
              >
                <GitBranch className="w-3 h-3 shrink-0" />
                <span className="truncate">{worktreeBranch}</span>
              </span>
            )}
            {showAutoResume && (
              <span
                className="inline-flex shrink-0 items-center gap-1 text-amber-300"
                title={`Auto-resumes at ${formatResumeTime(session.autoResume!.at)}`}
              >
                <Clock className="w-3 h-3" />
                <span>{formatResumeTime(session.autoResume!.at)}</span>
              </span>
            )}
            <span className="flex-1" />
            <SubagentCountBadge count={runningSubagentCount} />
            <span className="shrink-0 opacity-65">
              <ProviderIcon provider={session.provider} className="w-3.5 h-3.5" />
            </span>
          </div>
        )}
      </div>
    </li>
  );
});
