import React, { useEffect, useRef, useState } from 'react';
import { cleanSessionTitle, MAX_SESSION_TITLE_CHARS } from '../../shared/sessionTitle';

/**
 * Text box for renaming in place. Enter or clicking away saves, Escape cancels.
 * Saving an empty or unchanged title just closes it.
 */
export const InlineTitleInput: React.FC<{
  initial: string;
  onCommit: (title: string) => void;
  onCancel: () => void;
  className?: string;
}> = ({ initial, onCommit, onCancel, className }) => {
  const [draft, setDraft] = useState(initial);
  const ref = useRef<HTMLInputElement | null>(null);
  const done = useRef(false);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const clean = cleanSessionTitle(draft);
    if (save && clean && clean !== initial) onCommit(clean);
    else onCancel();
  };

  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  return (
    <input
      ref={ref}
      value={draft}
      maxLength={MAX_SESSION_TITLE_CHARS}
      aria-label="Session name"
      spellCheck={false}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          finish(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          finish(false);
        }
      }}
      onBlur={() => finish(true)}
      onClick={stop}
      onDoubleClick={stop}
      onMouseDown={stop}
      onDragStart={(e) => e.preventDefault()}
      className={
        className ||
        'flex-1 min-w-0 bg-black/40 border border-brand-400/50 rounded px-1.5 py-0 text-[13px] text-white outline-none focus:border-brand-300'
      }
    />
  );
};
