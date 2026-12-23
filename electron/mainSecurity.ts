/**
 * Pure path / URL / IPC-sender checks used by the main process. Kept free of Electron and app
 * state (callers pass in the data dir, window and page path) so they can be unit tested.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DANGEROUS_OPEN_EXTS = new Set([
  '.exe', '.msi', '.msp', '.bat', '.cmd', '.com', '.ps1', '.psm1', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.scr', '.pif', '.lnk', '.hta', '.cpl', '.msc',
  '.reg', '.jar', '.dll', '.url', '.appref-ms', '.html', '.htm', '.xhtml', '.svg', '.mht', '.mhtml', '.chm',
  '.docm', '.xlsm', '.pptm', '.xll', '.iqy', '.slk', '.scf', '.py', '.pyw', '.sh', '.rb', '.pl', '.php',
  '.application', '.gadget', '.msix', '.msixbundle', '.appx', '.appinstaller', '.library-ms', '.search-ms',
  '.settingcontent-ms', '.ps1xml', '.psd1', '.vb', '.wsc', '.ws',
]);

export const SAFE_OPEN_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.pdf', '.txt', '.md', '.mdx', '.markdown',
  '.log', '.csv', '.tsv', '.json', '.yaml', '.yml', '.toml', '.xml', '.ini', '.mp3', '.wav', '.ogg',
  '.flac', '.m4a', '.mp4', '.webm', '.mov', '.mkv', '.glb', '.gltf', '.obj', '.stl', '.fbx', '.blend',
  '.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt', '.rtf', '.zip',
]);

/**
 * True for anything Windows would open over the network or as a device path: two leading slashes or
 * backslashes in any mix (`\\host`, `//host`, `/\host`, `\/host`, `\\?\`, `\\.\`), or a path that only
 * becomes one after path.resolve (e.g. relative to a UNC working folder). Touching such a path, even
 * a stat, makes Windows log in to the host with the user's NTLM hash.
 */
export function isUncPath(raw: string): boolean {
  const s = (raw || '').trim();
  if (/^[\\/]{2}/.test(s)) return true;
  if (process.platform === 'win32') {
    try {
      if (/^[\\/]{2}/.test(path.resolve(s))) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * A file: URL that would reach the network: it has a host (Chromium turns `//host`, `/\host`,
 * `\\host` and `file:////host` into `file://host/...`), or its decoded path starts with two slashes
 * or backslashes (`file:///%5C%5Chost/...`). Unparseable file: URLs count as unsafe too.
 */
export function isUnsafeFileUrl(url: string): boolean {
  if (!/^\s*file:/i.test(url || '')) return false;
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return true;
  }
  if (u.host && u.host.toLowerCase() !== 'localhost') return true;
  let p = u.pathname;
  try {
    p = decodeURIComponent(p);
  } catch {
    return true;
  }
  return /^\/?[\\/]{2}/.test(p);
}

export function normFsPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isWithinRoot(candidate: string, root: string): boolean {
  const c = normFsPath(candidate);
  const r = normFsPath(root);
  const rel = path.relative(r, c);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const SENSITIVE_BASENAMES = new Set([
  '.credentials.json',
  'credentials.json',
  '.claude.json',
  'oauth_creds.json',
  'google_accounts.json',
  'acp_token.json',
  'installation_id',
]);

/** The on-disk name of an existing file: follows links/junctions and expands 8.3 short names. */
function realPathOrSame(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** Credential / token files that are never previewed, attached or read for the renderer. */
export function isSensitiveFile(absPath: string, dataDir: string): boolean {
  const resolved = path.resolve(absPath);
  // `file.json::$DATA` reads the same bytes as `file.json`; no ordinary Windows file name has a colon
  if (process.platform === 'win32' && path.basename(resolved).includes(':')) return true;
  const appFiles = ['state.json', 'browser-mcp.json', 'raiden-control.json'].flatMap((name) => {
    const p = path.join(dataDir, name);
    return [normFsPath(p), normFsPath(realPathOrSame(p))];
  });
  const sessionsRoots = [
    path.join(dataDir, 'sessions'),
    realPathOrSame(path.join(dataDir, 'sessions')),
  ];
  // Never resolve UNC paths here: touching a remote share can leak the Windows login hash
  const spellings = isUncPath(resolved) ? [resolved] : [resolved, realPathOrSame(resolved)];
  return spellings.some((p) => {
    const norm = normFsPath(p);
    return (
      appFiles.includes(norm) ||
      sessionsRoots.some((root) => isWithinRoot(p, root)) ||
      SENSITIVE_BASENAMES.has(path.basename(norm))
    );
  });
}

const SECRET_HOME_DIRS = ['.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker', '.config', '.gcloud', '.codex', '.claude', '.gemini'];
const SECRET_EXTS = new Set(['.pem', '.key', '.pfx', '.p12', '.kdbx', '.ppk', '.gpg', '.asc']);
const SECRET_BASENAME = /^(\.env(\..*)?|\.npmrc|\.netrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|known_hosts)$/i;

/**
 * Files the user may open in the preview pane by clicking a link or thumbnail, wherever they are
 * (Downloads, Desktop, another drive, a temp folder the agent wrote a screenshot to). Anything that
 * looks like a credential is refused, as is everything inside the app's own data and the hidden
 * config folders of the CLIs. Reads only; never used for writes.
 */
export function isUserPreviewablePath(absPath: string, home: string, localAppData: string | undefined): boolean {
  const resolved = path.resolve(absPath);
  if (isUncPath(resolved) || !path.isAbsolute(resolved)) return false;
  const spellings = [resolved, realPathOrSame(resolved)];
  for (const p of spellings) {
    const base = path.basename(p);
    if (SECRET_BASENAME.test(base) || SECRET_EXTS.has(path.extname(base).toLowerCase())) return false;
    for (const dir of SECRET_HOME_DIRS) if (isWithinRoot(p, path.join(home, dir))) return false;
    // AppData\Roaming holds browser profiles and tokens; Local\Temp stays viewable (agent screenshots)
    const roaming = path.join(home, 'AppData', 'Roaming');
    if (isWithinRoot(p, roaming)) return false;
    const local = localAppData || path.join(home, 'AppData', 'Local');
    if (isWithinRoot(p, local) && !isWithinRoot(p, path.join(local, 'Temp'))) return false;
  }
  return true;
}

/** True only for the app's own page: dist/index.html (packaged) or the Vite dev server origin. */
export function isAppPageUrl(rawUrl: string, appIndexPath: string, devUrl?: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (devUrl) {
      return u.origin === new URL(devUrl).origin;
    }
    if (u.protocol !== 'file:') return false;
    const target = normFsPath(appIndexPath);
    return normFsPath(fileURLToPath(u)) === target;
  } catch {
    return false;
  }
}

interface SenderEvent {
  sender: unknown;
  senderFrame?: { parent: unknown; url: string } | null;
}

interface AppWindow {
  isDestroyed(): boolean;
  webContents: unknown;
}

/** IPC is accepted only from the app window(s)' own main frame while showing the app page. */
export function isTrustedSender(
  event: SenderEvent,
  window: AppWindow | null | readonly (AppWindow | null)[],
  isOwnPage: (url: string) => boolean
): boolean {
  try {
    const list = Array.isArray(window) ? window : [window];
    const matched = list.some((w) => w && !w.isDestroyed() && event.sender === w.webContents);
    if (!matched) return false;
    const frame = event.senderFrame;
    if (!frame || frame.parent) return false; // main frame only; no iframes
    return isOwnPage(frame.url);
  } catch {
    return false;
  }
}

export function safeExternalUrl(raw: string): string | null {
  try {
    const u = new URL((raw || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Web permission requests from the app window: the microphone (voice dictation) for the app's own
 * page only, never the camera or screen; clipboard access as before; everything else is refused.
 */
export function appPermissionAllowed(
  permission: string,
  mediaTypes: readonly string[] | undefined,
  fromAppPage: boolean
): boolean {
  if (permission === 'media') {
    const types = mediaTypes || [];
    return fromAppPage && types.length > 0 && types.every((t) => t === 'audio');
  }
  return permission === 'clipboard-read' || permission === 'clipboard-sanitized-write';
}
