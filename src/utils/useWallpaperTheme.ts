import { useEffect, useRef, useState } from 'react';
import type { AppSettings } from '../../shared/types';
import { generateWallpaperPalette, wallpaperThemeSource } from './wallpaperSampler';

export type WallpaperThemeStatus = 'idle' | 'working' | 'failed';

interface Options {
  /** "Match Wallpaper" is the theme in use (and settings have loaded). */
  active: boolean;
  wallpaperUrl: string | null;
  stored: AppSettings['wallpaperTheme'];
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<void>;
}

/**
 * Keeps the wallpaper theme in step with the wallpaper. Each file is analysed once and the result is saved;
 * the colours in use stay until the new ones are ready, so a change is a single switch.
 */
export function useWallpaperTheme({ active, wallpaperUrl, stored, onUpdateSettings }: Options) {
  const [status, setStatus] = useState<WallpaperThemeStatus>('idle');
  const latestRun = useRef(0);
  const update = useRef(onUpdateSettings);
  update.current = onUpdateSettings;

  const run = async (url: string, extra: Partial<AppSettings>): Promise<void> => {
    const id = ++latestRun.current;
    const source = wallpaperThemeSource(url);
    if (stored?.source === source) {
      setStatus('idle');
      if (Object.keys(extra).length > 0) await update.current(extra);
      return;
    }
    setStatus('working');
    const colors = await generateWallpaperPalette(url).catch(() => null);
    if (id !== latestRun.current) return; // another wallpaper was picked meanwhile
    setStatus(colors ? 'idle' : 'failed');
    if (colors) await update.current({ ...extra, wallpaperTheme: { source, colors } });
  };

  useEffect(() => {
    if (active && wallpaperUrl) void run(wallpaperUrl, {});
    // Only a different wallpaper, or switching the mode on, calls for another look.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, wallpaperUrl]);

  /** Switches to the wallpaper theme once its colours are known. */
  const enable = (url: string) => run(url, { themePreset: 'wallpaper' });
  return { status, enable };
}
