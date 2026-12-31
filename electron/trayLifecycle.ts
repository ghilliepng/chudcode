import fs from 'node:fs';
import path from 'node:path';

export interface TrayLike {
  setToolTip(toolTip: string): void;
  setContextMenu(menu: unknown): void;
  on(event: 'click' | 'double-click', listener: () => void): void;
  isDestroyed?: () => boolean;
  destroy(): void;
}

export interface TrayWindowLike {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  hide(): void;
}

export interface TrayMenuItemSpec {
  label?: string;
  type?: 'normal' | 'separator';
  enabled?: boolean;
  click?: () => void;
}

export interface TrayCloseEventLike {
  preventDefault(): void;
}

export interface NativeImageLike {
  isEmpty(): boolean;
  resize?(options: { width: number; height: number }): NativeImageLike;
}

export interface TrayLifecycleDeps {
  /** OS platform (defaults to process.platform). Keep-in-tray is only active on 'win32'. */
  platform?: NodeJS.Platform;
  /** Returns the active main BrowserWindow, or null if none exists. */
  getMainWindow: () => TrayWindowLike | null;
  /** Creates a system tray icon instance, or returns null / throws when unavailable. */
  createTray: () => TrayLike | null;
  /** Builds a native menu from template items (e.g. Electron Menu.buildFromTemplate). */
  buildMenu: (template: TrayMenuItemSpec[]) => unknown;
  /** Triggers normal application shutdown (e.g. () => app.quit()). */
  quitApp: () => void;
  /** Optional display name used in tray menu items (defaults to 'Chud Code'). */
  appName?: string;
  /** Optional tooltip shown on hover (defaults to '<appName> — Running in background'). */
  toolTip?: string;
  /** Optional warning/diagnostic logger. */
  log?: (message: string) => void;
}

/**
 * Default icon search order from `dist-electron/` (both dev and packaged `resources/app/`).
 */
export function defaultTrayIconCandidates(electronDistDir: string): string[] {
  return [
    path.join(electronDistDir, '..', 'build', 'icon.ico'),
    path.join(electronDistDir, '..', 'dist', 'logo.png'),
    path.join(electronDistDir, '..', 'public', 'logo.png'),
  ];
}

/**
 * Resolves the first existing, non-empty tray icon image from `candidates`.
 * Resizes PNG fallbacks to 32x32 for crisp Windows HiDPI rendering.
 * Returns `null` if no valid image can be loaded so the controller safely disables close-to-tray.
 */
export function resolveTrayIconImage(
  candidates: readonly string[],
  deps: {
    existsSync?: (filePath: string) => boolean;
    createFromPath: (filePath: string) => NativeImageLike;
  }
): NativeImageLike | null {
  const exists = deps.existsSync ?? fs.existsSync;
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (!exists(candidate)) continue;
      const img = deps.createFromPath(candidate);
      if (!img || img.isEmpty()) continue;
      if (candidate.toLowerCase().endsWith('.png') && typeof img.resize === 'function') {
        const resized = img.resize({ width: 32, height: 32 });
        if (resized && !resized.isEmpty()) return resized;
      }
      return img;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

/**
 * Manages the opt-in Windows system tray lifecycle for Chud Code.
 *
 * Guarantees:
 * - Strictly opt-in (defaults off) and Windows-only (`platform === 'win32'`).
 * - Failure-safe: if tray creation fails or the tray is destroyed, `canHideToTray()` returns
 *   `false` so closing the window quits normally and never strands the user with a hidden window.
 * - At most one tray icon exists at any time across repeated enables and hide/restore cycles.
 * - Race-safe: toggling `setEnabled(false)` cancels any in-flight `initialize()` read, destroys
 *   the tray immediately, and reveals the main window if it was hidden.
 * - Explicit quit (`requestQuit`, `before-quit`, relaunch, auto-update restart, Windows
 *   `session-end`) marks quitting, destroys the tray, and lets the window close and app exit.
 */
export class TrayLifecycleController {
  private readonly platform: NodeJS.Platform;
  private readonly appName: string;
  private readonly toolTip: string;
  private readonly deps: TrayLifecycleDeps;

  private enabled = false;
  private isQuitting = false;
  private hiddenInTray = false;
  private tray: TrayLike | null = null;
  /** Monotonic generation counter to cancel stale async initialize() results after newer toggles. */
  private epoch = 0;

  constructor(deps: TrayLifecycleDeps) {
    this.deps = deps;
    this.platform = deps.platform ?? process.platform;
    this.appName = deps.appName ?? 'Chud Code';
    this.toolTip = deps.toolTip ?? `${this.appName} — Running in background`;
  }

  private log(message: string): void {
    try {
      this.deps.log?.(message);
    } catch {
      // Logging must never break lifecycle transitions.
    }
  }

  /** Whether an OS tray icon is currently alive and owned by this controller. */
  hasActiveTray(): boolean {
    if (!this.tray) return false;
    if (typeof this.tray.isDestroyed === 'function') {
      try {
        if (this.tray.isDestroyed()) {
          this.tray = null;
          return false;
        }
      } catch {
        this.tray = null;
        return false;
      }
    }
    return true;
  }

  /** True only when keep-in-tray is enabled on Windows, not quitting, and a live tray exists. */
  canHideToTray(): boolean {
    return this.platform === 'win32' && this.enabled && !this.isQuitting && this.hasActiveTray();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isQuittingApp(): boolean {
    return this.isQuitting;
  }

  isHiddenInTray(): boolean {
    return this.hiddenInTray;
  }

  /**
   * Initializes tray state from a sync or async settings reader. If `setEnabled`, `markQuitting`,
   * or `dispose` is called while the read is pending, the stale startup result is discarded.
   */
  async initialize(readEnabled: () => boolean | Promise<boolean>): Promise<boolean> {
    const startEpoch = this.epoch;
    let wantEnabled = false;
    try {
      wantEnabled = Boolean(await readEnabled());
    } catch (err) {
      this.log(`failed to read tray setting at startup: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    if (this.epoch !== startEpoch || this.isQuitting) {
      return this.canHideToTray();
    }
    return this.applyEnabled(wantEnabled);
  }

  /**
   * Synchronously enables or disables keep-running-in-tray.
   * Disabling destroys any tray icon immediately and reveals the window if it is currently hidden.
   */
  setEnabled(enabled: boolean): boolean {
    this.epoch++;
    return this.applyEnabled(Boolean(enabled));
  }

  private applyEnabled(nextEnabled: boolean): boolean {
    if (this.isQuitting || this.platform !== 'win32') {
      this.enabled = false;
      this.hiddenInTray = false;
      this.destroyTray();
      return false;
    }

    if (nextEnabled) {
      this.enabled = true;
      if (this.hasActiveTray()) {
        return true;
      }
      return this.ensureTrayCreated();
    }

    this.enabled = false;
    const wasHidden = this.hiddenInTray;
    this.hiddenInTray = false;
    this.destroyTray();

    const win = this.deps.getMainWindow();
    if (win && !win.isDestroyed() && (wasHidden || !win.isVisible())) {
      this.restoreMainWindow();
    }
    return false;
  }

  private ensureTrayCreated(): boolean {
    let created: TrayLike | null = null;
    try {
      created = this.deps.createTray();
    } catch (err) {
      this.log(`failed to create tray icon: ${err instanceof Error ? err.message : String(err)}`);
      created = null;
    }

    if (!created || created.isDestroyed?.()) {
      this.log('tray icon unavailable; closing the window will quit normally');
      return false;
    }

    try {
      created.setToolTip(this.toolTip);
      const menu = this.deps.buildMenu([
        {
          label: `Show ${this.appName}`,
          click: () => this.restoreMainWindow(),
        },
        {
          label: 'Running in background',
          enabled: false,
        },
        { type: 'separator' },
        {
          label: `Quit ${this.appName}`,
          click: () => this.requestQuit(),
        },
      ]);
      created.setContextMenu(menu);
      created.on('click', () => this.restoreMainWindow());
      created.on('double-click', () => this.restoreMainWindow());
      this.tray = created;
      return true;
    } catch (err) {
      this.log(`failed to configure tray icon: ${err instanceof Error ? err.message : String(err)}`);
      try {
        created.destroy();
      } catch {
        // Ignore cleanup failure for partially configured tray.
      }
      this.tray = null;
      return false;
    }
  }

  private destroyTray(): void {
    const existing = this.tray;
    this.tray = null;
    if (!existing) return;
    try {
      if (!existing.isDestroyed?.()) {
        existing.destroy();
      }
    } catch (err) {
      this.log(`failed to destroy tray icon: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Main window `close` handler. Intercepts and hides the window only when `canHideToTray()` is
   * true. Returns `true` if hidden to tray, `false` if the normal close/quit should proceed.
   */
  handleWindowClose(event: TrayCloseEventLike, win?: TrayWindowLike | null): boolean {
    if (!this.canHideToTray()) return false;
    const target = win ?? this.deps.getMainWindow();
    if (!target || target.isDestroyed()) return false;
    event.preventDefault();
    this.hiddenInTray = true;
    target.hide();
    return true;
  }

  /**
   * Returns `true` when `window-all-closed` should keep the process alive because the app is
   * intentionally running in the tray (and not quitting).
   */
  shouldKeepAliveOnAllClosed(): boolean {
    if (!this.canHideToTray()) return false;
    const win = this.deps.getMainWindow();
    return Boolean(win && !win.isDestroyed());
  }

  /**
   * Restores (if minimized), shows, and focuses the existing main window.
   */
  restoreMainWindow(): boolean {
    const win = this.deps.getMainWindow();
    if (!win || win.isDestroyed()) return false;
    this.hiddenInTray = false;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return true;
  }

  /**
   * Handles Electron's `second-instance` event by restoring and focusing the existing main window.
   */
  handleSecondInstance(): boolean {
    return this.restoreMainWindow();
  }

  /**
   * Marks an explicit/OS shutdown (before-quit, Windows session-end, relaunch, update restart)
   * and destroys the tray icon immediately so closing windows will never be intercepted and no
   * ghost icon is left behind.
   */
  markQuitting(): void {
    this.isQuitting = true;
    this.hiddenInTray = false;
    this.epoch++;
    this.destroyTray();
  }

  /**
   * Explicit user Quit (e.g. tray context menu "Quit Chud Code" or Ctrl+Q).
   */
  requestQuit(): void {
    this.markQuitting();
    this.deps.quitApp();
  }

  /**
   * Idempotent cleanup on app exit (`will-quit`).
   */
  dispose(): void {
    this.epoch++;
    this.hiddenInTray = false;
    this.destroyTray();
  }
}
