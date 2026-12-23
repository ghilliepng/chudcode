import React, { useEffect, useState } from 'react';
import { Cat, CircleDot } from 'lucide-react';
import { dotDisplayName } from '../../shared/dotsUi';
import { useDotCatAvatar } from '../utils/dotAvatarPref';

// Bundled sprite sheet: 1536×2288 (8×11 grid of 192×208 RGBA cells).
// Row 0 contains 7 populated idle animation frames (columns 0..6; column 7 is transparent/empty).
// Exact 1/4 integer divisor: 48×52 cell on a 384×572 sheet.
const SPRITE_CELL_W = 48;
const SPRITE_CELL_H = 52;
const SPRITE_SHEET_W = 384;
const SPRITE_SHEET_H = 572;
const IDLE_ROW_FRAMES = 7;
const IDLE_FRAME_MS = 185;

/** Small glyph for menus and buttons. */
export const DotIcon: React.FC<{ className?: string }> = ({ className }) =>
  useDotCatAvatar() ? <Cat className={className} /> : <CircleDot className={className} />;

interface AvatarProps {
  dotName?: string;
  size?: 'card' | 'header';
}

const SpriteAvatar: React.FC<{ label: string; scale: number }> = ({ label, scale }) => {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    const id = window.setInterval(() => {
      setFrame((f) => (f + 1) % IDLE_ROW_FRAMES);
    }, IDLE_FRAME_MS);
    return () => window.clearInterval(id);
  }, []);

  const cellW = SPRITE_CELL_W * scale;
  return (
    <div
      role="img"
      aria-label={label}
      style={{
        width: `${cellW}px`,
        height: `${SPRITE_CELL_H * scale}px`,
        backgroundImage: "url('./raiden-spritesheet.png')",
        backgroundRepeat: 'no-repeat',
        backgroundSize: `${SPRITE_SHEET_W * scale}px ${SPRITE_SHEET_H * scale}px`,
        backgroundPosition: `${-frame * cellW}px 0px`,
        imageRendering: 'auto',
      }}
      className="shrink-0 pointer-events-none"
    />
  );
};

/** The widget's avatar: a neutral graphic for every Dot, or the bundled animated cat once the user turned it on. */
export const DotAvatar: React.FC<AvatarProps> = ({ dotName, size = 'card' }) => {
  const label = dotDisplayName(dotName);
  const scale = size === 'header' ? 0.42 : 1;
  const cat = useDotCatAvatar();
  if (cat) return <SpriteAvatar label={label} scale={scale} />;
  return (
    <div
      role="img"
      aria-label={label}
      style={{ width: `${SPRITE_CELL_W * scale}px`, height: `${SPRITE_CELL_H * scale}px`, color: 'var(--accent)' }}
      className="shrink-0 pointer-events-none flex items-center justify-center"
    >
      <CircleDot className={size === 'header' ? 'w-4 h-4' : 'w-9 h-9'} />
    </div>
  );
};
