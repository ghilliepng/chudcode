import React, { useState } from 'react';
import { chooseCustomDotAvatar, pickCatDotAvatar, resetDotAvatar, useDotAvatar } from '../utils/dotAvatarPref';
import { DotAvatar } from './DotIcon';

const BUTTON =
  'px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[12px] text-slate-200 transition-colors disabled:opacity-50';

/** Settings card: how the ChatGPT Dot is drawn in the floating widget on this PC. */
export const DotAvatarCard: React.FC = () => {
  const { choice, custom } = useDotAvatar();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choose = async () => {
    setBusy(true);
    setError(null);
    try {
      setError(await chooseCustomDotAvatar());
    } catch {
      setError("That image couldn't be used.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-3.5 rounded-xl bg-white/[0.03] border border-white/[0.08] flex items-start gap-4">
      <div className="w-[72px] h-[72px] shrink-0 rounded-xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center">
        <DotAvatar />
      </div>
      <div className="min-w-0 space-y-2">
        <div>
          <div className="font-semibold text-white text-[13px]">Custom Dot avatar (optional)</div>
          <p className="text-[11.5px] text-slate-400 leading-relaxed">
            Changes how your ChatGPT Dot looks in the floating widget, on this PC only. Use a PNG, JPEG, GIF or WebP
            image up to 8 MB. Animated GIF and WebP images play. A 1536 × 2288 sprite sheet (8 columns and 11 rows of 192 ×
            208 cells) plays its top row, up to the first empty cell.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => void choose()} className={BUTTON}>
            Choose Image…
          </button>
          {choice !== 'cat' && (
            <button type="button" disabled={busy} onClick={() => { setError(null); pickCatDotAvatar(); }} className={BUTTON}>
              Use Animated Cat
            </button>
          )}
          {choice !== 'neutral' && (
            <button type="button" disabled={busy} onClick={() => { setError(null); resetDotAvatar(); }} className={BUTTON}>
              Reset to Default
            </button>
          )}
        </div>
        {error ? (
          <p role="alert" className="text-[11.5px] text-amber-300">{error}</p>
        ) : (
          choice === 'custom' && !custom && (
            <p className="text-[11.5px] text-slate-500">Your saved image isn&apos;t available, so the default is shown.</p>
          )
        )}
      </div>
    </div>
  );
};
