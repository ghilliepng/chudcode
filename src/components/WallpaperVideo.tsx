import { memo, useEffect, useRef } from 'react';
import { scheduleAfterPaint } from '../utils/afterPaint';
import { isWindowHidden, subscribeWindowVisibility } from '../utils/windowVisibility';

const MAX_RELOADS = 3;
const RELOAD_DELAY_MS = 1000;
/** A playing video makes Chromium keep the monitor awake, so playback stops once nobody is using the PC. */
const IDLE_PAUSE_S = 180;
const IDLE_CHECK_MS = 15_000;
const IDLE_RETURN_CHECK_MS = 1000;

interface WallpaperVideoProps {
  url: string;
  opacity: number;
  /** The file can't be shown (missing, unsupported codec, no picture): the caller drops the wallpaper. */
  onFailed?: (url: string) => void;
}

/**
 * Looping silent video wallpaper, laid out like the image one (cover, centred). Mounted once, by the
 * workspace's ThemeBackdrop. Plays only while the window can be seen; Chromium reports a minimised, hidden
 * or fully covered window as hidden. Also pauses while the PC is idle (see IDLE_PAUSE_S).
 */
export const WallpaperVideo = memo(function WallpaperVideo({ url, opacity, onFailed }: WallpaperVideoProps) {
  const ref = useRef<HTMLVideoElement>(null);
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let hasPlayed = false;
    let reloads = 0;
    let reloadTimer: number | undefined;
    let idle = false;
    let idleTimer: number | undefined;
    let cancelResume: (() => void) | null = null;
    let disposed = false;

    const syncPlayback = (deferResume = false) => {
      cancelResume?.();
      cancelResume = null;
      if (idle || isWindowHidden()) {
        el.pause();
        return;
      }
      if (deferResume) {
        cancelResume = scheduleAfterPaint(() => {
          cancelResume = null;
          if (!disposed && !idle && !isWindowHidden()) {
            void el.play().catch(() => {}); // load failures arrive through 'error'
          }
        }, 40);
        return;
      }
      void el.play().catch(() => {}); // load failures arrive through 'error'
    };
    const onVisibilityChange = () => syncPlayback(true);
    const checkIdle = async () => {
      if (!isWindowHidden()) {
        const seconds = await window.commandDeck.getSystemIdleSeconds().catch(() => 0);
        if (disposed) return;
        const nowIdle = seconds >= IDLE_PAUSE_S;
        if (nowIdle !== idle) {
          idle = nowIdle;
          syncPlayback();
        }
      }
      idleTimer = window.setTimeout(checkIdle, idle ? IDLE_RETURN_CHECK_MS : IDLE_CHECK_MS);
    };
    const onPlaying = () => {
      hasPlayed = true;
    };
    // Some unsupported codecs load as sound with no picture instead of raising an error.
    const onMetadata = () => {
      if (!el.videoWidth) onFailedRef.current?.(url);
    };
    const onError = () => {
      // It was playing fine, so the decoder was lost (graphics driver reset): load it again.
      if (hasPlayed && reloads < MAX_RELOADS) {
        reloads++;
        window.clearTimeout(reloadTimer);
        reloadTimer = window.setTimeout(() => {
          el.load();
          syncPlayback();
        }, RELOAD_DELAY_MS);
        return;
      }
      onFailedRef.current?.(url);
    };

    el.addEventListener('playing', onPlaying);
    el.addEventListener('loadedmetadata', onMetadata);
    el.addEventListener('error', onError);
    const unsubVis = subscribeWindowVisibility(onVisibilityChange);
    el.muted = true;
    el.src = url;
    syncPlayback();
    idleTimer = window.setTimeout(checkIdle, IDLE_CHECK_MS);

    return () => {
      disposed = true;
      cancelResume?.();
      window.clearTimeout(idleTimer);
      window.clearTimeout(reloadTimer);
      unsubVis();
      el.removeEventListener('playing', onPlaying);
      el.removeEventListener('loadedmetadata', onMetadata);
      el.removeEventListener('error', onError);
      // Frees the decoder now instead of at the next garbage collection.
      el.pause();
      el.removeAttribute('src');
      el.load();
    };
  }, [url]);

  return (
    <video
      ref={ref}
      className="absolute inset-0 w-full h-full object-cover object-center pointer-events-none transition-opacity duration-300"
      style={{ opacity, transform: 'translateZ(0)', contain: 'strict' }}
      muted
      loop
      playsInline
      preload="auto"
      disablePictureInPicture
      disableRemotePlayback
      tabIndex={-1}
      aria-hidden="true"
    />
  );
});
