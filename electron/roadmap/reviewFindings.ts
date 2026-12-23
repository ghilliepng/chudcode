/** Reviewer reports may contain strings or structured findings. Treat all of it as data. */
export function normalizeReviewFindings(value: unknown): string[] {
  if (!Array.isArray(value)) {
    if (typeof value === 'string' && value.trim()) return [value.trim().slice(0, 16000)];
    return [];
  }
  return value.flatMap(item => {
    if (typeof item === 'string') return item.trim() ? [item.trim().slice(0, 16000)] : [];
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const f = item as Record<string, unknown>;
    // Keep the reviewer-supplied content in a bounded JSON text representation, never execute it.
    const rendered = ['severity', 'file', 'line', 'summary', 'detail', 'fix', 'message', 'description', 'recommendation']
      .flatMap(key => typeof f[key] === 'string' || typeof f[key] === 'number' ? [key + ': ' + String(f[key])] : []).join('\n');
    return rendered.trim() ? [rendered.slice(0, 16000)] : [];
  });
}
