import { useBlurredWallpaper, useWallpaperObjectUrl } from '../utils/blurredWallpaper';
import type { AppSettings } from '../../shared/types';

interface ThemeBackdropProps {
  settings: Pick<AppSettings, 'backdropStyle' | 'wallpaperOpacity' | 'glassBlur'>;
  wallpaperDataUrl: string | null;
  /** Chat keeps the frosted column at a readable width; Home spans its whole pane. */
  wide?: boolean;
}

/** Wallpaper + pre-blurred feathered frosted-glass column shared by the chat view and Home. */
export function ThemeBackdrop({ settings, wallpaperDataUrl, wide }: ThemeBackdropProps) {
  // One blob URL per wallpaper instead of a multi-MB data URL string in the style on every render.
  const wallpaperUrl = useWallpaperObjectUrl(wallpaperDataUrl);
  const blurredWallpaperUrl = useBlurredWallpaper(
    settings.backdropStyle === 'image' ? wallpaperUrl : null,
    settings.glassBlur
  );

  return (
    <div
      className="absolute inset-0 pointer-events-none overflow-hidden"
      style={{ containerType: 'size' }}
    >
        {/* Custom Wallpaper Background Layer */}
        {settings.backdropStyle === 'image' && wallpaperUrl && (
          <div
            className="absolute inset-0 bg-cover bg-center transition-opacity duration-300"
            style={{
              backgroundImage: `url("${wallpaperUrl}")`,
              opacity: settings.wallpaperOpacity,
            }}
          />
        )}

        {/* Subtle neutral top & bottom vignette over backdrop */}
        <div
          className="absolute inset-0"
          style={{
            background:
              'linear-gradient(180deg, rgba(0,0,0,0.34) 0%, transparent 16%, transparent 82%, rgba(0,0,0,0.52) 100%)',
          }}
        />

        {/* Continuous top-to-bottom feathered frosted-glass column extending wide past text and composer (Claude Code style) */}
        <div
          className={`absolute inset-y-0 left-1/2 -translate-x-1/2 w-full overflow-hidden chat-glass-mask z-[1] ${wide ? '' : 'max-w-[clamp(920px,56vw,1460px)]'}`}
        >
          {settings.backdropStyle === 'image' && wallpaperUrl && settings.glassBlur > 0 && (
            <>
              <div
                className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 bg-cover bg-center"
                style={{
                  width: '100cqw',
                  height: '100cqh',
                  backgroundImage: `url("${blurredWallpaperUrl || wallpaperUrl}")`,
                  opacity: settings.wallpaperOpacity,
                  filter: blurredWallpaperUrl ? undefined : 'blur(var(--glass-blur))',
                }}
              />
              <div
                className="absolute inset-0"
                style={{
                  background:
                    'linear-gradient(180deg, rgba(0,0,0,0.34) 0%, transparent 16%, transparent 82%, rgba(0,0,0,0.52) 100%)',
                }}
              />
            </>
          )}
          {settings.backdropStyle === 'cyber-grid' && settings.glassBlur > 0 && (
            <div
              className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 backdrop-cyber-grid"
              style={{
                width: '100cqw',
                height: '100cqh',
                filter: 'blur(var(--glass-blur))',
              }}
            />
          )}
          <div className="absolute inset-0 chat-glass-tint" />
        </div>
    </div>
  );
}
