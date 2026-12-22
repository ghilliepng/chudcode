import { useWallpaperObjectUrl } from '../utils/blurredWallpaper';
import type { AppSettings } from '../../shared/types';

interface ThemeBackdropProps {
  settings: Pick<AppSettings, 'backdropStyle' | 'wallpaperOpacity' | 'glassBlur'>;
  wallpaperDataUrl: string | null;
  /** Retained for caller compatibility; workspace backdrop is uniform edge-to-edge. */
  wide?: boolean;
}

/** Uniform workspace wallpaper with a single neutral black-opacity scrim from left to right. */
export function ThemeBackdrop({ settings, wallpaperDataUrl }: ThemeBackdropProps) {
  // One blob URL per wallpaper instead of a multi-MB data URL string in the style on every render.
  const wallpaperUrl = useWallpaperObjectUrl(wallpaperDataUrl);
  const hasWallpaper = settings.backdropStyle === 'image' && Boolean(wallpaperUrl);

  return (
    <div className="absolute inset-0 pointer-events-none overflow-hidden">
      {/* Neutral black backing so wallpaperOpacity dims naturally without tinting from theme --bg-base */}
      {hasWallpaper && <div className="absolute inset-0 bg-black" />}

      {/* Custom Wallpaper Background Layer */}
      {hasWallpaper && (
        <div
          className="absolute inset-0 bg-cover bg-center transition-opacity duration-300"
          style={{
            backgroundImage: `url("${wallpaperUrl}")`,
            opacity: settings.wallpaperOpacity,
          }}
        />
      )}

      {/* Single uniform neutral black-opacity scrim across the entire workspace */}
      <div
        className="absolute inset-0"
        style={{ backgroundColor: 'rgba(0, 0, 0, var(--glass-darkness))' }}
      />
    </div>
  );
}
