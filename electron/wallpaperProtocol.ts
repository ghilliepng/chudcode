import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

/**
 * Serves the current wallpaper to the app window with CORS, so "Match Wallpaper" can read its pixels. The
 * request never names a file: `currentFile` returns the chosen wallpaper, or null when it may not be read.
 */
export function createWallpaperRequestHandler(currentFile: () => string | null): (req: Request) => Promise<Response> {
  return async (req) => {
    const file = currentFile();
    const type = file ? MIME[path.extname(file).toLowerCase()] : undefined;
    if (!file || !type) return new Response(null, { status: 404 });
    let size: number;
    try {
      const stat = await fs.promises.stat(file);
      if (!stat.isFile()) return new Response(null, { status: 404 });
      size = stat.size;
    } catch {
      return new Response(null, { status: 404 });
    }
    let isVersioned = false;
    try {
      isVersioned = Boolean(new URL(req.url).searchParams.get('v'));
    } catch {
      isVersioned = false;
    }
    const headers: Record<string, string> = {
      'access-control-allow-origin': '*',
      'accept-ranges': 'bytes',
      'cache-control': isVersioned ? 'private, max-age=3600' : 'no-store',
      'content-type': type,
    };
    // Videos are read in ranges, so seeking doesn't load the whole file.
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (range && (start >= size || end < start)) {
      return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } });
    }
    headers['content-length'] = String(end - start + 1);
    if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`;
    const body = size === 0 ? null : (Readable.toWeb(fs.createReadStream(file, { start, end })) as unknown as ReadableStream);
    return new Response(body, { status: range ? 206 : 200, headers });
  };
}
