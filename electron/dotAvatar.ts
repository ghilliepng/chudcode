import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DOT_AVATAR_MAX_BYTES,
  DOT_AVATAR_MAX_SIDE,
  DOT_AVATAR_MIN_SIDE,
  DOT_SHEET,
  type DotAvatarImage,
  type DotAvatarPickResult,
} from '../shared/dotAvatar';

type Format = 'png' | 'jpg' | 'gif' | 'webp';
const MIME: Record<Format, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const FORMATS = Object.keys(MIME) as Format[];
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

interface Info {
  format: Format;
  width: number;
  height: number;
}

function jpegSize(b: Buffer): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    // Start-of-frame markers carry the size; C4, C8 and CC share the range but are other segments
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    const length = b.readUInt16BE(i + 2);
    if (length < 2) return null;
    i += 2 + length;
  }
  return null;
}

/** Format and size from the file's own header; the file name is never trusted. */
export function readImageInfo(b: Buffer): Info | null {
  if (b.length < 32) return null;
  if (b.subarray(0, 8).equals(PNG_MAGIC)) {
    if (b.toString('latin1', 12, 16) !== 'IHDR') return null;
    return { format: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (['GIF87a', 'GIF89a'].includes(b.toString('latin1', 0, 6))) {
    return { format: 'gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    const size = jpegSize(b);
    return size && { format: 'jpg', ...size };
  }
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = b.toString('latin1', 12, 16);
    if (chunk === 'VP8X') return { format: 'webp', width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
    if (chunk === 'VP8 ') return { format: 'webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L' && b[20] === 0x2f) {
      const bits = b.readUInt32LE(21);
      return { format: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

/** False for a cut-off file, which Chromium would otherwise draw as a partly or fully blank picture. */
function isComplete(b: Buffer, format: Format): boolean {
  if (format === 'png') return b.lastIndexOf('IEND', undefined, 'latin1') > 0;
  if (format === 'jpg') return b.lastIndexOf(Buffer.from([0xff, 0xd9])) > 0;
  if (format === 'webp') return b.readUInt32LE(4) + 8 <= b.length;
  let end = b.length - 1;
  while (end > 0 && b[end] === 0) end -= 1;
  return b[end] === 0x3b;
}

type Checked = { ok: true; format: Format; image: DotAvatarImage } | { ok: false; error: string };

export function checkDotAvatar(bytes: Buffer): Checked {
  if (bytes.length > DOT_AVATAR_MAX_BYTES) return { ok: false, error: 'That image is larger than 8 MB.' };
  const info = readImageInfo(bytes);
  if (!info) return { ok: false, error: "That file isn't a PNG, JPEG, GIF or WebP image." };
  const { width, height, format } = info;
  if (!isComplete(bytes, format)) return { ok: false, error: 'That image is damaged or incomplete.' };
  if (Math.min(width, height) < DOT_AVATAR_MIN_SIDE || Math.max(width, height) > DOT_AVATAR_MAX_SIDE) {
    return {
      ok: false,
      error: `That image is ${width} × ${height}. Each side must be ${DOT_AVATAR_MIN_SIDE} to ${DOT_AVATAR_MAX_SIDE} pixels.`,
    };
  }
  return {
    ok: true,
    format,
    image: {
      dataUrl: `data:${MIME[format]};base64,${bytes.toString('base64')}`,
      sheet: width === DOT_SHEET.width && height === DOT_SHEET.height,
    },
  };
}

/** Reads at most the size limit plus one byte, so a huge or growing file can't fill memory. */
async function readBounded(file: string): Promise<Buffer> {
  const handle = await fs.promises.open(file, 'r');
  try {
    if (!(await handle.stat()).isFile()) throw new Error('not a file');
    const buffer = Buffer.alloc(DOT_AVATAR_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return Buffer.from(buffer.subarray(0, length));
  } finally {
    await handle.close();
  }
}

/**
 * The user's custom Dot avatar: one validated copy in the app's data folder. The window only ever gets
 * image data back; it never names a path. A picked file is kept only after the window could decode it.
 */
export class DotAvatarStore {
  private pending: { format: Format; bytes: Buffer } | null = null;

  constructor(private readonly dataDir: string) {}

  private file(format: Format): string {
    return path.join(this.dataDir, `dot-avatar.${format}`);
  }

  async pick(source: string): Promise<DotAvatarPickResult> {
    this.pending = null;
    let bytes: Buffer;
    try {
      bytes = await readBounded(source);
    } catch {
      return { status: 'invalid', error: "That file couldn't be read." };
    }
    const checked = checkDotAvatar(bytes);
    if (!checked.ok) return { status: 'invalid', error: checked.error };
    this.pending = { format: checked.format, bytes };
    return { status: 'picked', image: checked.image };
  }

  /** Keeps the picked image, replacing the previous one. */
  async commit(): Promise<boolean> {
    const next = this.pending;
    this.pending = null;
    if (!next) return false;
    const target = this.file(next.format);
    const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fs.promises.mkdir(this.dataDir, { recursive: true });
      await fs.promises.writeFile(tmp, next.bytes, { flag: 'wx', mode: 0o600 });
      await fs.promises.rename(tmp, target);
    } catch {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      return false;
    }
    await this.remove(FORMATS.filter((f) => f !== next.format));
    return true;
  }

  async load(): Promise<DotAvatarImage | null> {
    for (const format of FORMATS) {
      try {
        const checked = checkDotAvatar(await readBounded(this.file(format)));
        if (checked.ok) return checked.image;
      } catch {
        // not stored in this format
      }
    }
    return null;
  }

  async reset(): Promise<void> {
    this.pending = null;
    await this.remove(FORMATS);
  }

  private async remove(formats: Format[]): Promise<void> {
    await Promise.all(formats.map((f) => fs.promises.rm(this.file(f), { force: true }).catch(() => {})));
  }
}
