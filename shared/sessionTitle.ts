/** Longest session title kept (matches the phone's PATCH limit). */
export const MAX_SESSION_TITLE_CHARS = 200;

/** Single-line, trimmed, length-capped title; '' when nothing usable is left. */
export function cleanSessionTitle(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SESSION_TITLE_CHARS)
    .trim();
}
