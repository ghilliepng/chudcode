import React from 'react';
import { Folder } from 'lucide-react';

const PALETTE = [
  { bg: 'bg-sky-500/20', border: 'border-sky-400/35', text: 'text-sky-300' },
  { bg: 'bg-violet-500/20', border: 'border-violet-400/35', text: 'text-violet-300' },
  { bg: 'bg-emerald-500/20', border: 'border-emerald-400/35', text: 'text-emerald-300' },
  { bg: 'bg-amber-500/20', border: 'border-amber-400/35', text: 'text-amber-300' },
  { bg: 'bg-rose-500/20', border: 'border-rose-400/35', text: 'text-rose-300' },
  { bg: 'bg-cyan-500/20', border: 'border-cyan-400/35', text: 'text-cyan-300' },
  { bg: 'bg-fuchsia-500/20', border: 'border-fuchsia-400/35', text: 'text-fuchsia-300' },
  { bg: 'bg-indigo-500/20', border: 'border-indigo-400/35', text: 'text-indigo-300' },
] as const;

function hashString(input: string): number {
  let h = 0;
  for (let i = 0; i < input.length; i += 1) {
    h = (h * 31 + input.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

/** Deterministic, compact project badge (matches t3code's ProjectFavicon visual role). */
export const ProjectAvatar: React.FC<{
  projectId: string;
  name: string;
  dimmed?: boolean;
  className?: string;
}> = React.memo(({ projectId, name, dimmed = false, className = 'w-4 h-4' }) => {
  if (projectId === '__no_folder__' || !name) {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center rounded-[4px] bg-white/[0.06] border border-white/[0.10] text-slate-400 transition-opacity ${
          dimmed ? 'opacity-40 grayscale group-hover/row:opacity-100 group-hover/row:grayscale-0' : ''
        } ${className}`}
      >
        <Folder className="w-2.5 h-2.5" />
      </span>
    );
  }
  const color = PALETTE[hashString(projectId || name) % PALETTE.length]!;
  const letter = (name.trim().replace(/^[^a-zA-Z0-9]+/, '')[0] || name.trim()[0] || 'P').toUpperCase();
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-[4px] border text-[9.5px] font-semibold leading-none transition-all ${
        color.bg
      } ${color.border} ${color.text} ${
        dimmed ? 'opacity-40 grayscale group-hover/row:opacity-100 group-hover/row:grayscale-0' : ''
      } ${className}`}
    >
      {letter}
    </span>
  );
});
