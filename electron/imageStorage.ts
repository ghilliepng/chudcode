import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ChatImageAttachment, ChatMessage } from '../shared/types';

const DATA_URL_RE = /^data:image\/(png|jpeg|jpg|gif|webp|bmp);base64,([A-Za-z0-9+/=\s]+)$/i;

const EXT_FOR_MIME: Record<string, string> = {
  png: 'png',
  jpeg: 'jpg',
  jpg: 'jpg',
  gif: 'gif',
  webp: 'webp',
  bmp: 'bmp',
};

/**
 * Decodes a base64 raster image data URL and writes it to `<dataDir>/attachments/img-<sha256>.<ext>`
 * (content-addressed, deduplicated, atomic tmp+rename). Returns the absolute file path, or null if
 * the string is not a valid raster image data URL.
 */
export function externalizeDataUrl(dataDir: string, dataUrl: string): string | null {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return null;
  const match = DATA_URL_RE.exec(dataUrl);
  if (!match) return null;
  const ext = EXT_FOR_MIME[match[1].toLowerCase()];
  if (!ext) return null;
  const b64 = match[2].replace(/\s+/g, '');
  if (!b64) return null;

  let buf: Buffer;
  try {
    buf = Buffer.from(b64, 'base64');
  } catch {
    return null;
  }
  if (buf.length === 0) return null;

  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
  const attachDir = path.join(dataDir, 'attachments');
  const targetPath = path.join(attachDir, `img-${hash}.${ext}`);

  try {
    if (fs.existsSync(targetPath)) {
      const st = fs.statSync(targetPath);
      if (st.isFile() && st.size > 0) return targetPath;
    }
    fs.mkdirSync(attachDir, { recursive: true });
    const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, buf);
    try {
      fs.renameSync(tmp, targetPath);
    } catch {
      // Another write may have placed the identical content-addressed file first
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      if (!fs.existsSync(targetPath)) return null;
    }
    return targetPath;
  } catch {
    return null;
  }
}

/** True when `p` is inside `<dataDir>/attachments/` (files there are never rewritten in place). */
function isInAttachmentStore(dataDir: string, p: string): boolean {
  const dir = path.resolve(dataDir, 'attachments');
  const rel = path.relative(dir, path.resolve(p));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function externalizeImageAttachment(dataDir: string, img: ChatImageAttachment): boolean {
  const dataUrl = img?.dataUrl;
  if (!dataUrl) return false;
  // The inline copy is only redundant when the path is an immutable attachment-store file. Any other
  // path (a project's screenshot.png) can be overwritten later, which would silently change what old
  // messages show: keep the bytes as they were, in the content-addressed store.
  if (img.path && isInAttachmentStore(dataDir, img.path)) {
    try {
      if (fs.existsSync(img.path)) {
        delete img.dataUrl;
        return true;
      }
    } catch {
      // fall through and re-save from dataUrl
    }
  }
  const saved = externalizeDataUrl(dataDir, dataUrl);
  if (!saved) return false;
  img.path = saved;
  delete img.dataUrl;
  return true;
}

/**
 * Replaces inline base64 `dataUrl` image payloads across a list of messages with file paths in
 * `<dataDir>/attachments/`. Mutates in place and returns true if any message was modified.
 */
export function externalizeMessageImages(dataDir: string, messages: ChatMessage[] | undefined): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  let changed = false;
  for (const msg of messages) {
    if (!msg) continue;
    if (Array.isArray(msg.images)) {
      for (const img of msg.images) {
        if (externalizeImageAttachment(dataDir, img)) changed = true;
      }
    }
    if (Array.isArray(msg.blocks)) {
      for (const block of msg.blocks) {
        if (block?.type === 'image' && block.image) {
          if (externalizeImageAttachment(dataDir, block.image)) changed = true;
        }
      }
    }
    if (Array.isArray(msg.attachments)) {
      for (const att of msg.attachments) {
        if (att && att.previewDataUrl && att.path) {
          delete att.previewDataUrl;
          changed = true;
        }
      }
    }
  }
  return changed;
}
