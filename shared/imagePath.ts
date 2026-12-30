/**
 * Pure local image path & URL helpers shared between main and renderer processes.
 * Preserves spaces and special characters (%, #, ?) in plain Windows paths while
 * safely decoding file:// URLs and rejecting UNC/network paths.
 */

const UNSAFE_UNC_RE = /^[\\/]{2}/;
const WIN_DRIVE_RE = /^[a-zA-Z]:[\\/]/;

/**
 * Resolves a plain Windows drive-letter path or a safe `file://` URL to a clean
 * Windows disk path (`C:\...`). Returns `null` for `data:`, `blob:`, `http(s):`,
 * relative paths, UNC paths, or remote-host `file://` URLs.
 */
export function resolveLocalImagePath(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;

  if (/^file:/i.test(s)) {
    let parsed: URL;
    try {
      parsed = new URL(s);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'file:') return null;
    // Block remote hosts (file://host/share/...) which trigger SMB/NTLM lookups
    if (parsed.host && parsed.host.toLowerCase() !== 'localhost') return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
    // Strip leading slash before Windows drive letter: /C:/Users/... -> C:/Users/...
    const stripped = decoded.replace(/^\/([a-zA-Z]:[\\/])/, '$1');
    if (UNSAFE_UNC_RE.test(decoded) || UNSAFE_UNC_RE.test(stripped)) return null;
    if (!WIN_DRIVE_RE.test(stripped)) return null;
    return stripped.replace(/\//g, '\\');
  }

  if (UNSAFE_UNC_RE.test(s)) return null;
  if (!WIN_DRIVE_RE.test(s)) return null;
  return s.replace(/\//g, '\\');
}

/**
 * Normalizes a local file argument (absolute path, relative path, or `file://` URL,
 * optionally carrying a `#L12` / `#L12-L34` or `:12` / `:12:3` line suffix).
 *
 * - Safe `file:///` and `file://localhost/` URLs are percent-decoded cleanly (so `%20`
 *   in `file:///C:/Users/Developer/Demo%20Project/...` becomes a real space on disk).
 * - Unsafe `file://` URLs (remote host, malformed, or decoded UNC path) return `null`.
 * - Plain paths are returned trimmed verbatim (preserving literal `%`, `#`, `?`, spaces).
 */
export function normalizeLocalPathInput(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return '';

  if (/^file:/i.test(s)) {
    let parsed: URL;
    try {
      parsed = new URL(s);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'file:') return null;
    if (parsed.host && parsed.host.toLowerCase() !== 'localhost') return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
    const stripped = decoded.replace(/^\/([a-zA-Z]:[\\/])/, '$1');
    if (UNSAFE_UNC_RE.test(decoded) || UNSAFE_UNC_RE.test(stripped)) return null;
    // Preserve `#L12` / `#L12-L34` line anchor if present on a file:// URL
    const lineHash = /^#L\d+(?:-L\d+)?$/i.test(parsed.hash) ? parsed.hash : '';
    return `${stripped}${lineHash}`;
  }

  return s;
}

/** True for `data:image/...` URLs. */
export function isDataImageUrl(raw?: string | null): boolean {
  return typeof raw === 'string' && /^data:image\//i.test(raw.trim());
}
