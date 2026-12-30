// Chunked file readers shared by the usage worker and the Claude importer. Bounded memory: files are
// read in fixed-size chunks and never held whole.
import fsp from 'node:fs/promises';

export const READ_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Stream a file's complete lines (starting at byte `fromByte`) in chunks.
 * Returns the byte offset just after the last '\n' consumed; a trailing line without '\n'
 * (still being written) is left for next time.
 * When `maxLineBytes` is set, any single line exceeding that byte length is skipped without
 * accumulating unbounded buffers or blowing V8's string limit.
 */
export async function forEachLine(
  filePath: string,
  fromByte: number,
  onLine: (line: string) => void,
  chunkBytes: number = READ_CHUNK_BYTES,
  maxLineBytes?: number
): Promise<number> {
  const fh = await fsp.open(filePath, 'r');
  try {
    let pos = fromByte;
    let consumed = fromByte;
    let carry: Buffer = Buffer.alloc(0);
    let skippingOversize = false;
    let skippedBytes = 0;
    const chunk = Buffer.allocUnsafe(chunkBytes);
    for (;;) {
      const { bytesRead } = await fh.read(chunk, 0, chunkBytes, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const slice = chunk.subarray(0, bytesRead);
      let lineStart = 0;
      if (skippingOversize) {
        const nl = slice.indexOf(0x0a);
        if (nl === -1) {
          skippedBytes += bytesRead;
          continue;
        }
        consumed += skippedBytes + nl + 1;
        skippedBytes = 0;
        skippingOversize = false;
        lineStart = nl + 1;
        if (lineStart >= bytesRead) continue;
      }
      const buf: Buffer = carry.length
        ? Buffer.concat([carry, lineStart > 0 ? slice.subarray(lineStart) : slice])
        : lineStart > 0
          ? slice.subarray(lineStart)
          : slice;
      carry = Buffer.alloc(0);
      let cur = 0;
      let nl = buf.indexOf(0x0a, cur);
      while (nl !== -1) {
        const lineLen = nl - cur;
        if (maxLineBytes === undefined || lineLen <= maxLineBytes) {
          onLine(buf.toString('utf8', cur, nl));
        }
        consumed += lineLen + 1;
        cur = nl + 1;
        nl = buf.indexOf(0x0a, cur);
      }
      const tailLen = buf.length - cur;
      if (maxLineBytes !== undefined && tailLen > maxLineBytes) {
        // Drop the oversized partial line immediately instead of growing `carry` unboundedly.
        skippingOversize = true;
        skippedBytes = tailLen;
      } else if (tailLen > 0) {
        // Copy the partial tail: `chunk` is reused for the next read.
        carry = Buffer.from(buf.subarray(cur));
      }
    }
    return consumed;
  } finally {
    await fh.close();
  }
}

/**
 * Like `text.split(/\r?\n/)` over the whole file, but streamed: every line (including a final one
 * without a trailing newline, and empty lines) is passed to `onLine(line, index)`.
 * The final empty piece after a trailing newline is not reported.
 */
export async function forEachFileLine(
  filePath: string,
  onLine: (line: string, index: number) => void,
  chunkBytes: number = READ_CHUNK_BYTES,
  maxLineBytes?: number
): Promise<void> {
  let idx = 0;
  const consumed = await forEachLine(
    filePath,
    0,
    (l) => {
      onLine(l.endsWith('\r') ? l.slice(0, -1) : l, idx++);
    },
    chunkBytes,
    maxLineBytes
  );
  const fh = await fsp.open(filePath, 'r');
  try {
    const { size } = await fh.stat();
    const tailLen = size - consumed;
    if (tailLen > 0 && (maxLineBytes === undefined || tailLen <= maxLineBytes)) {
      const buf = Buffer.allocUnsafe(tailLen);
      const { bytesRead } = await fh.read(buf, 0, buf.length, consumed);
      const tail = buf.toString('utf8', 0, bytesRead);
      onLine(tail.endsWith('\r') ? tail.slice(0, -1) : tail, idx++);
    }
  } finally {
    await fh.close();
  }
}

/**
 * Which of `needles` occur anywhere in the file (byte-wise UTF-8 match, same as String.includes for
 * valid text)? Chunks overlap by the longest needle so matches across chunk boundaries are found.
 * Stops early once every needle has been found.
 */
export async function scanFileForNeedles(
  filePath: string,
  needles: string[],
  chunkBytes: number = READ_CHUNK_BYTES
): Promise<Set<string>> {
  const found = new Set<string>();
  const pending = new Map<string, Buffer>();
  let maxLen = 0;
  for (const n of needles) {
    if (n === '') {
      found.add(n);
      continue;
    }
    const b = Buffer.from(n, 'utf8');
    pending.set(n, b);
    if (b.length > maxLen) maxLen = b.length;
  }
  if (pending.size === 0) return found;
  const overlap = Math.max(0, maxLen - 1);
  const size = Math.max(chunkBytes, maxLen + 1);
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(filePath, 'r');
  } catch {
    return found;
  }
  try {
    const buf = Buffer.allocUnsafe(size + overlap);
    let carryLen = 0;
    let pos = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, carryLen, size, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const total = carryLen + bytesRead;
      const view = buf.subarray(0, total);
      for (const [n, b] of pending) {
        if (view.indexOf(b) !== -1) {
          found.add(n);
          pending.delete(n);
        }
      }
      if (pending.size === 0) break;
      carryLen = Math.min(overlap, total);
      if (carryLen > 0) buf.copy(buf, 0, total - carryLen, total);
    }
  } finally {
    await fh.close();
  }
  return found;
}
