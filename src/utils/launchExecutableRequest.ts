/**
 * Routes clicks on local `.exe` links / file chips to a Yes/No launch dialog instead of the file
 * preview pane. Pure helpers plus a tiny single-listener-set store; nothing here ever launches
 * anything. Only the dialog's explicit Yes calls `window.commandDeck.launchExecutable`, and the main
 * process validator remains the real gate.
 */

/** Strips a `file://` prefix and a trailing `:line[:col]` or `#L12[-L20]` suffix. */
export function stripPathSuffix(raw: string): string {
  return raw
    .trim()
    .replace(/#L\d+(?:-L\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?$/, '');
}

/** True when the path (after dropping any line suffix) ends in `.exe`. Extension check only. */
export function isExecutablePath(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  return /\.exe$/i.test(stripPathSuffix(raw));
}

const LOCAL_ABS_RE = /^[a-zA-Z]:[\\/]/;

/**
 * Returns the clean local absolute `.exe` path to ask about, or null when the input is not one
 * (non-exe, relative, UNC, remote URL, remote file URL, odd characters). Null means "let the
 * normal open-file flow handle it".
 */
export function getLocalExecutableTarget(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let p = stripPathSuffix(raw);
  if (!p || /[\0\r\n]/.test(p)) return null;
  if (/^file:/i.test(p)) {
    // Only `file:///C:/...` (empty host); anything else may be remote.
    const m = /^file:\/\/\/([a-zA-Z]:[\\/].*)$/i.exec(p);
    if (!m) return null;
    p = m[1];
    if (p.includes('%')) {
      try {
        p = decodeURIComponent(p);
      } catch {
        return null;
      }
    }
  } else if (/^\/[a-zA-Z]:[\\/]/.test(p)) {
    p = p.slice(1);
  }
  if (!LOCAL_ABS_RE.test(p)) return null;
  if (!/\.exe$/i.test(p)) return null;
  if (/[. ]$/.test(p)) return null;
  // The only colon in a plain local path is the drive separator (blocks alternate data streams).
  if (p.slice(2).includes(':')) return null;
  return p.replace(/\//g, '\\');
}

export function executableDisplayName(absPath: string): string {
  return absPath.split(/[\\/]/).pop() || absPath;
}

/**
 * The short label a chat link/chip shows for an `.exe` path: just the file name (like a picture link
 * shows a thumbnail, not its path). Null when `raw` is not an `.exe` path. The full path stays in
 * `data-file-path` and in the launch dialog.
 */
export function executableLinkLabel(raw: unknown): string | null {
  if (!isExecutablePath(raw)) return null;
  const name = executableDisplayName(stripPathSuffix(raw as string));
  return name || null;
}

type Listener = (path: string) => void;
const listeners = new Set<Listener>();

/** The dialog subscribes while mounted; returns an unsubscribe function. */
export function subscribeExecutableLaunchRequests(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Asks the mounted dialog to confirm launching `raw`. Returns true when the request was taken (so
 * the caller must NOT open the file preview); false for anything that is not a plausible local
 * `.exe`, or when no dialog is mounted.
 */
export function requestExecutableLaunch(raw: unknown): boolean {
  const target = getLocalExecutableTarget(raw);
  if (!target || listeners.size === 0) return false;
  for (const l of Array.from(listeners)) l(target);
  return true;
}
