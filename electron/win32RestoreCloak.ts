import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { BrowserWindow } from 'electron';

interface Win32RestoreCloakAddon {
  install: (hwndBuf: Buffer, uncloakMs?: number) => number;
  remove: (hwndBuf: Buffer) => number;
  getCloakCount: (hwndBuf: Buffer) => number;
}

const DEFAULT_UNCLOAK_MS = 60;
let cachedAddon: Win32RestoreCloakAddon | null | undefined;

export function resolveWin32RestoreCloakPath(baseDir: string = __dirname): string | null {
  const candidates = [
    path.join(baseDir, '..', 'native', 'win32RestoreCloak.node'),
    path.join(baseDir, '..', 'electron', 'native', 'win32RestoreCloak.node'),
    path.join(baseDir, 'native', 'win32RestoreCloak.node'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function loadAddon(): Win32RestoreCloakAddon | null {
  if (cachedAddon !== undefined) return cachedAddon;
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    cachedAddon = null;
    return null;
  }
  const addonPath = resolveWin32RestoreCloakPath(__dirname);
  if (!addonPath) {
    cachedAddon = null;
    return null;
  }
  try {
    const req = createRequire(path.join(__dirname, 'package.json'));
    const mod = req(addonPath) as Partial<Win32RestoreCloakAddon>;
    if (typeof mod.install === 'function' && typeof mod.remove === 'function') {
      cachedAddon = mod as Win32RestoreCloakAddon;
      return cachedAddon;
    }
  } catch {
    // Non-fatal: window still works normally without native restore cloaking.
  }
  cachedAddon = null;
  return null;
}

/**
 * Installs a Win32 SetWindowSubclass hook on Windows 11 that synchronously cloaks the window via
 * DWMWA_CLOAK for ~60 ms while restoring from minimized so Chromium's DirectComposition swapchain
 * re-bind never flashes a white frame.
 */
export function installWin32RestoreCloak(win: BrowserWindow, uncloakMs = DEFAULT_UNCLOAK_MS): boolean {
  if (process.platform !== 'win32' || win.isDestroyed()) return false;
  const addon = loadAddon();
  if (!addon) return false;
  try {
    const hwnd = win.getNativeWindowHandle();
    return addon.install(hwnd, uncloakMs) === 1;
  } catch {
    return false;
  }
}
