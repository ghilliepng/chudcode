import { memo } from 'react';
import { useWallpaperObjectUrl } from '../utils/wallpaperObjectUrl';
import { isVideoWallpaperUrl } from '../../shared/wallpaper';
import { WallpaperVideo } from './WallpaperVideo';
import type { AppSettings } from '../../shared/types';

interface ThemeBackdropProps {
  settings: Pick<AppSettings, 'backdropStyle' | 'wallpaperOpacity'>;
  wallpaperDataUrl: string | null;
  /** Retained for caller compatibility; workspace backdrop is uniform edge-to-edge. */
  wide?: boolean;
  onWallpaperFailed?: (url: string) => void;
}

/**
 * Uniform edge-to-edge workspace wallpaper dimmed solely by wallpaperOpacity over black.
 * Memoised on the wallpaper primitives so streaming chat/sidebar updates in App never re-render the backdrop,
 * and isolated via CSS containment so wallpaper compositing never invalidates layout/paint in the workspace.
 */
export const ThemeBackdrop = memo(
  function ThemeBackdrop({ settings, wallpaperDataUrl, onWallpaperFailed }: ThemeBackdropProps) {
    // One blob URL per wallpaper instead of a multi-MB data URL string in the style on every render.
    const wallpaperUrl = useWallpaperObjectUrl(wallpaperDataUrl);
    const hasWallpaper = settings.backdropStyle === 'image' && Boolean(wallpaperUrl);
    const isVideo = isVideoWallpaperUrl(wallpaperUrl);

    const presetClass = settings.backdropStyle === 'aurora-mesh' || settings.backdropStyle === 'cyber-grid' || settings.backdropStyle === 'sunset-horizon'
      ? `backdrop-${settings.backdropStyle}`
      : '';

    return (
      <div
        className="absolute inset-0 pointer-events-none overflow-hidden"
        style={{ contain: 'strict', isolation: 'isolate' }}
      >
        {/* Neutral black backing so wallpaperOpacity dims naturally without tinting from theme --bg-base */}
        <div className="absolute inset-0 bg-black" />

        {/* Custom Wallpaper Background Layer */}
        {!hasWallpaper ? (
          <div
            className={`absolute inset-0 ${presetClass}`}
            style={{ opacity: settings.wallpaperOpacity, ...(presetClass ? {} : { backgroundColor: 'var(--bg-base)' }) }}
          />
        ) : isVideo ? (
          <WallpaperVideo url={wallpaperUrl!} opacity={settings.wallpaperOpacity} onFailed={onWallpaperFailed} />
        ) : (
          <div
            className="absolute inset-0 bg-cover bg-center transition-opacity duration-300"
            style={{
              backgroundImage: `url("${wallpaperUrl}")`,
              opacity: settings.wallpaperOpacity,
            }}
          />
        )}
      </div>
    );
  },
  (prev, next) =>
    prev.settings.backdropStyle === next.settings.backdropStyle &&
    prev.settings.wallpaperOpacity === next.settings.wallpaperOpacity &&
    prev.wallpaperDataUrl === next.wallpaperDataUrl &&
    prev.onWallpaperFailed === next.onWallpaperFailed
);
