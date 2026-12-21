/**
 * V8 represents `big.slice(0, n)` (n >= 13) as a "sliced string" that points into `big`, so keeping
 * a 1.5 KB preview of a 2 MB tool output alive keeps all 2 MB alive. Over a long session that adds up
 * to hundreds of MB (measured: 2,000 previews of 100 KB outputs retained 200 MB vs 3 MB detached).
 *
 * `detach` returns a flat copy that shares nothing with its source. The text is identical, including
 * lone surrogates (a UTF-16LE round trip copies code units verbatim; UTF-8 would not).
 */

/** Strings shorter than this are always copied by V8 when sliced. */
const MIN_SLICED_LENGTH = 13;

type BufferLike = {
  from(s: string, enc: 'utf16le'): { toString(enc: 'utf16le'): string };
};

const NodeBuffer: BufferLike | undefined = (globalThis as { Buffer?: BufferLike }).Buffer;

/** A flat copy of `s` that does not keep any larger parent string alive. */
export function detach(s: string): string {
  if (typeof s !== 'string' || s.length < MIN_SLICED_LENGTH) return s;
  if (NodeBuffer) return NodeBuffer.from(s, 'utf16le').toString('utf16le');
  return JSON.parse(JSON.stringify(s)) as string;
}

/** `s.slice(0, n)` as a detached copy (the whole string, detached, when it is not longer than `n`). */
export function truncateDetached(s: string, n: number): string {
  if (typeof s !== 'string') return s;
  return detach(s.length > n ? s.slice(0, n) : s);
}

/**
 * `JSON.stringify(value, null, space).slice(0, n)` without stringifying huge string fields in full
 * first. String fields (up to a few levels deep) are cut before stringifying, far enough past `n` that
 * the first `n` characters of the result are unchanged. Returns a detached string, or undefined when
 * JSON.stringify would.
 */
export function previewJson(value: unknown, n: number, space = 2): string | undefined {
  // Any string field longer than n can only contribute its first n characters (escaping only grows
  // text) to the first n characters of the output, so cutting it to n + 1 keeps that prefix identical
  // (the +1 keeps the closing quote out of the prefix).
  const capped = capStrings(value, n + 1, 4);
  const text = JSON.stringify(capped, null, space) as string | undefined;
  if (typeof text !== 'string') return undefined;
  return truncateDetached(text, n);
}

function capStrings(value: unknown, max: number, depth: number): unknown {
  if (typeof value === 'string') return value.length > max ? value.slice(0, max) : value;
  if (depth <= 0 || value === null || typeof value !== 'object') return value;
  // Leave anything with custom serialisation alone.
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return value;
  if (Array.isArray(value)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const v = value[i];
      const c = capStrings(v, max, depth - 1);
      if (c !== v) {
        if (!out) out = value.slice();
        out[i] = c;
      }
    }
    return out || value;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return value;
  let out: Record<string, unknown> | null = null;
  for (const k of Object.keys(value)) {
    const v = (value as Record<string, unknown>)[k];
    const c = capStrings(v, max, depth - 1);
    if (c !== v) {
      if (!out) out = { ...(value as Record<string, unknown>) };
      out[k] = c;
    }
  }
  return out || value;
}
