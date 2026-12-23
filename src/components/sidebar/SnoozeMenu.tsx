import React, { useEffect, useRef, useState } from 'react';
import { AlarmClock, Clock } from 'lucide-react';
import {
  resolveCustomSnooze,
  resolveSnoozePresets,
  type SnoozePreset,
} from '../../../shared/threadList';

interface SnoozeMenuButtonProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSnooze: (snoozedUntil: number) => void;
  onDismissWoke?: (() => void) | null;
}

function defaultTomorrowDate(): string {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export const SnoozeMenuButton: React.FC<SnoozeMenuButtonProps> = ({
  open,
  onOpenChange,
  onSnooze,
  onDismissWoke,
}) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [popupPos, setPopupPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  const [customMode, setCustomMode] = useState<'none' | 'duration' | 'date'>('none');
  const [durationAmt, setDurationAmt] = useState('2');
  const [durationUnit, setDurationUnit] = useState<'minutes' | 'hours' | 'days'>('hours');
  const [dateStr, setDateStr] = useState(defaultTomorrowDate);
  const [timeStr, setTimeStr] = useState('09:00');
  const [presets, setPresets] = useState<SnoozePreset[]>([]);

  useEffect(() => {
    if (!open) {
      setCustomMode('none');
      setPopupPos(null);
      return;
    }
    setPresets(resolveSnoozePresets(new Date()));
    if (buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      const menuWidth = 224;
      const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
      const spaceBelow = window.innerHeight - rect.bottom;
      if (spaceBelow < 260 && rect.top > spaceBelow) {
        setPopupPos({ left, bottom: window.innerHeight - rect.top + 4 });
      } else {
        setPopupPos({ left, top: rect.bottom + 4 });
      }
    }
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onOpenChange(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onOpenChange(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onOpenChange]);

  const applyCustom = () => {
    const until =
      customMode === 'duration'
        ? resolveCustomSnooze({ mode: 'duration', amount: Number(durationAmt), unit: durationUnit })
        : resolveCustomSnooze({ mode: 'date', date: dateStr, time: timeStr });
    if (until !== null) {
      onSnooze(until);
      onOpenChange(false);
    }
  };

  return (
    <div ref={rootRef} className="relative inline-flex items-stretch">
      <button
        ref={buttonRef}
        type="button"
        aria-label={onDismissWoke ? 'Woke from snooze' : 'Snooze thread'}
        title={onDismissWoke ? 'Woke from snooze' : 'Snooze thread'}
        onClick={(e) => {
          e.stopPropagation();
          onOpenChange(!open);
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        className={`inline-flex h-full cursor-pointer items-center gap-0.5 rounded px-1.5 text-[11.5px] transition-colors ${
          onDismissWoke
            ? 'text-brand-300 hover:bg-brand-500/15'
            : 'text-slate-400 hover:text-white hover:bg-white/10'
        }`}
      >
        {onDismissWoke ? <AlarmClock className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
      </button>

      {open && popupPos && (
        <div
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            backgroundColor: 'var(--sidebar-bg)',
            left: popupPos.left,
            ...(popupPos.top !== undefined ? { top: popupPos.top } : {}),
            ...(popupPos.bottom !== undefined ? { bottom: popupPos.bottom } : {}),
          }}
          className="fixed z-50 w-56 rounded-lg border border-white/15 shadow-2xl py-1 text-[12px] text-slate-200"
        >
          {customMode === 'none' ? (
            <>
              {onDismissWoke && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      onDismissWoke();
                      onOpenChange(false);
                    }}
                    className="w-full text-left px-2.5 py-1.5 hover:bg-white/[0.08] text-brand-300 flex items-center justify-between"
                  >
                    <span>Dismiss Woke notification</span>
                  </button>
                  <div className="my-1 border-t border-white/[0.08]" />
                </>
              )}
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => {
                    onSnooze(preset.snoozedUntil);
                    onOpenChange(false);
                  }}
                  className="w-full text-left px-2.5 py-1.5 hover:bg-white/[0.08] flex items-center justify-between gap-2"
                >
                  <span className="truncate">{preset.label}</span>
                  {preset.whenLabel && (
                    <span className="text-[11px] text-slate-500 tabular-nums shrink-0">
                      {preset.whenLabel}
                    </span>
                  )}
                </button>
              ))}
              <div className="my-1 border-t border-white/[0.08]" />
              <button
                type="button"
                onClick={() => setCustomMode('duration')}
                className="w-full text-left px-2.5 py-1.5 hover:bg-white/[0.08] text-slate-300"
              >
                Custom…
              </button>
            </>
          ) : (
            <div className="p-2.5 space-y-2">
              <div className="flex items-center gap-1 rounded bg-white/[0.05] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setCustomMode('duration')}
                  className={`flex-1 py-1 rounded ${
                    customMode === 'duration' ? 'bg-white/15 text-white font-medium' : 'text-slate-400'
                  }`}
                >
                  Duration
                </button>
                <button
                  type="button"
                  onClick={() => setCustomMode('date')}
                  className={`flex-1 py-1 rounded ${
                    customMode === 'date' ? 'bg-white/15 text-white font-medium' : 'text-slate-400'
                  }`}
                >
                  Date & time
                </button>
              </div>
              {customMode === 'duration' ? (
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min={1}
                    max={999}
                    value={durationAmt}
                    onChange={(e) => setDurationAmt(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') applyCustom();
                    }}
                    className="w-16 bg-white/[0.06] border border-white/15 rounded px-2 py-1 text-[12px] text-white focus:outline-none focus:border-brand-400/60"
                  />
                  <select
                    value={durationUnit}
                    onChange={(e) => setDurationUnit(e.target.value as 'minutes' | 'hours' | 'days')}
                    className="flex-1 bg-popover border border-white/15 rounded px-2 py-1 text-[12px] text-white focus:outline-none"
                  >
                    <option value="minutes">minutes</option>
                    <option value="hours">hours</option>
                    <option value="days">days</option>
                  </select>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <input
                    type="date"
                    value={dateStr}
                    onChange={(e) => setDateStr(e.target.value)}
                    className="w-full bg-white/[0.06] border border-white/15 rounded px-2 py-1 text-[12px] text-white focus:outline-none"
                  />
                  <input
                    type="time"
                    value={timeStr}
                    onChange={(e) => setTimeStr(e.target.value)}
                    className="w-full bg-white/[0.06] border border-white/15 rounded px-2 py-1 text-[12px] text-white focus:outline-none"
                  />
                </div>
              )}
              <div className="flex items-center justify-end gap-1.5 pt-1">
                <button
                  type="button"
                  onClick={() => setCustomMode('none')}
                  className="px-2 py-1 rounded text-[11px] text-slate-400 hover:text-white hover:bg-white/[0.08]"
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={applyCustom}
                  style={{ backgroundColor: 'var(--accent)' }}
                  className="px-2.5 py-1 rounded text-[11px] font-medium text-primary-foreground hover:opacity-90"
                >
                  Snooze
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
