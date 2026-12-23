import React, { useEffect, useState } from 'react';
import { Cat, CircleDot } from 'lucide-react';
import { DOT_FRAME_MS, DOT_SHEET } from '../../shared/dotAvatar';
import { dotDisplayName } from '../../shared/dotsUi';
import { useDotAvatar } from '../utils/dotAvatarPref';

const AVATAR_W = 48;
const AVATAR_H = 52;
/** The bundled cat's first row: 7 idle frames, the 8th cell is empty. */
const CAT_FRAMES = 7;

/** Small glyph for menus and buttons (a custom image would be unreadable at this size). */
export const DotIcon: React.FC<{ className?: string }> = ({ className }) =>
  useDotAvatar().choice === 'cat' ? <Cat className={className} /> : <CircleDot className={className} />;

const SpriteAvatar: React.FC<{
  label: string;
  scale: number;
  src: string;
  cols: number;
  rows: number;
  frames: number;
}> = ({ label, scale, src, cols, rows, frames }) => {
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (frames < 2) return;
    const id = window.setInterval(() => setTick((t) => t + 1), DOT_FRAME_MS);
    return () => window.clearInterval(id);
  }, [frames]);

  const cellW = AVATAR_W * scale;
  const cellH = AVATAR_H * scale;
  return (
    <div
      role="img"
      aria-label={label}
      style={{
        width: `${cellW}px`,
        height: `${cellH}px`,
        backgroundImage: `url("${src}")`,
        backgroundRepeat: 'no-repeat',
        backgroundSize: `${cellW * cols}px ${cellH * rows}px`,
        backgroundPosition: `${-(tick % frames) * cellW}px 0px`,
      }}
      className="shrink-0 pointer-events-none"
    />
  );
};

/** The widget's avatar: a neutral graphic unless the user chose the cat or their own image in Settings. */
export const DotAvatar: React.FC<{ dotName?: string; size?: 'card' | 'header' }> = ({ dotName, size = 'card' }) => {
  const label = dotDisplayName(dotName);
  const scale = size === 'header' ? 0.42 : 1;
  const { choice, custom } = useDotAvatar();
  if (choice === 'cat') {
    return (
      <SpriteAvatar
        label={label}
        scale={scale}
        src="./raiden-spritesheet.png"
        cols={DOT_SHEET.cols}
        rows={DOT_SHEET.rows}
        frames={CAT_FRAMES}
      />
    );
  }
  const box = { width: `${AVATAR_W * scale}px`, height: `${AVATAR_H * scale}px` };
  if (choice === 'custom' && custom) {
    return custom.frames > 1 ? (
      <SpriteAvatar label={label} scale={scale} src={custom.src} cols={custom.frames} rows={1} frames={custom.frames} />
    ) : (
      <img
        src={custom.src}
        alt={label}
        draggable={false}
        style={box}
        className={`shrink-0 pointer-events-none object-contain ${size === 'header' ? 'rounded' : 'rounded-lg'}`}
      />
    );
  }
  return (
    <div
      role="img"
      aria-label={label}
      style={{ ...box, color: 'var(--accent)' }}
      className="shrink-0 pointer-events-none flex items-center justify-center"
    >
      <CircleDot className={size === 'header' ? 'w-4 h-4' : 'w-9 h-9'} />
    </div>
  );
};
