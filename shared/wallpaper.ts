/** File types the wallpaper picker accepts, shared by the main process and the window. */
export const WALLPAPER_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'];
export const WALLPAPER_VIDEO_EXTENSIONS = ['mp4', 'webm'];

function extensionOf(src: string): string {
  return /\.([a-z0-9]+)$/i.exec(src.trim())?.[1].toLowerCase() ?? '';
}

export function isWallpaperFile(filePath: string): boolean {
  const ext = extensionOf(filePath);
  return WALLPAPER_IMAGE_EXTENSIONS.includes(ext) || WALLPAPER_VIDEO_EXTENSIONS.includes(ext);
}

/** True for the URL of a video wallpaper (`file:///C:/loop.mp4?t=123`). */
export function isVideoWallpaperUrl(url: string | null | undefined): boolean {
  if (!url || url.startsWith('data:')) return false;
  return WALLPAPER_VIDEO_EXTENSIONS.includes(extensionOf(url.replace(/[?#].*$/, '')));
}

/** Serves the current wallpaper with CORS (electron/wallpaperProtocol.ts), for reading its colours. */
export const WALLPAPER_SCHEME = 'chudwallpaper';
export const WALLPAPER_SAMPLE_URL = `${WALLPAPER_SCHEME}://current/file`;
