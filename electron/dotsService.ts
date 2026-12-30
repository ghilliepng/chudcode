/**
 * Manages the dedicated ChatGPT Dots embedded WebContentsView (partition: persist:chud-dots),
 * a narrowly scoped accessibility/UI bridge for explicit user-initiated call controls,
 * and the managed external Chrome/Edge `--app=https://chatgpt.com/dots` fallback window.
 *
 * Security invariants:
 * - Strictly isolated in partition `persist:chud-dots` (never shared with defaultSession or persist:chudbrowser)
 * - Never registered with BrowserBridgeService (unreachable by chud-browser MCP tools / coding agents)
 * - sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, no preload
 * - Origin-restricted permissions (audio-only media, speaker-selection, clipboard, notifications on https://chatgpt.com)
 * - Only 3 allowlisted user-initiated call controls ('start' | 'toggle-mute' | 'end') on https://chatgpt.com/dots*
 * - Zero undocumented endpoints, zero token extraction, zero general web automation, fail-closed on ambiguity
 */
import { execFile, spawn } from 'node:child_process';
import {
  app,
  BrowserWindow,
  Menu,
  WebContentsView,
  clipboard,
  nativeImage,
  session as electronSession,
  shell,
  type ContextMenuParams,
  type Session as ElectronSession,
  type WebContents,
} from 'electron';
import {
  DOTS_MAX_IMAGE_BYTES,
  DotsImageMemoryCache,
  canUseDotsMainImageCache,
  deriveBaseDotsAssetKey,
  detectImageFormat,
  isDotsFetchableImageUrl,
  isNativeImageDirectlySupported,
  mimeTypeForImageFormat,
  resolveDotsImageCopyPlan,
} from './dotsImagePolicy';
import {
  DOTS_IMAGE_ENHANCER_GLOBAL,
  DOTS_PERF_LOG_PREFIX,
  buildInstallDotsImageEnhancerJs,
  buildInstallDotsPerfProfilerJs,
} from './dotsImagePageScript';
import {
  DOTS_PARTITION,
  DOTS_URL,
  deriveMutedState,
  dotsPermissionCheckAllowed,
  dotsPermissionRequestAllowed,
  dotsWindowOpenDecision,
  findExternalAppBrowser,
  formatCallTimer,
  hasStoredDotsSession,
  isAllowedDotsCallAction,
  isCallTimerText,
  isDotsPageUrl,
  isDotsSafeNavUrl,
  isOnCall,
  nextCallTrack,
  nextDotName,
  NO_CALL,
  parseDotNameFromProfileLabel,
  reconcileCallStartedAt,
  safeDotsUrlForLog,
  sanitizeDotsBounds,
  settleWithin,
  CLICK_EXPIRY_MS,
  CONNECT_STALL_MS,
  PAGE_READ_TIMEOUT_MS,
  type DotsBounds,
  type DotsCallRead,
  type DotsCallTrack,
} from './dotsPolicy';
import type {
  DotsBridgeActionResult,
  DotsCallAction,
  DotsFallbackResult,
  DotsRecoverResult,
  DotsState,
} from '../shared/types';
import { DOTS_VIEW_TITLE } from '../shared/dotsUi';

export interface DotsServiceDeps {
  getMainWindow: () => BrowserWindow | null;
  getBackgroundColor?: () => string;
  onStateChange: (state: DotsState) => void;
  log?: (msg: string) => void;
}

/** Hidden layout size kept when the view is invisible so official Dots controls stay responsive & uncollapsed. */
const HIDDEN_LAYOUT_BOUNDS: DotsBounds = { x: 0, y: 0, width: 460, height: 680 };

/** Maximum time after did-stop-loading on /dots to keep a stable Connecting state while the SPA mounts controls. */
const READINESS_WAIT_MS = 8000;

/** Extra once-a-second reads after a background load, for a profile button that mounts after the call controls. */
const NAME_READ_ATTEMPTS = 30;

const NO_CALL_STATE = {
  callStatus: 'unknown',
  callControlsLost: false,
  muted: false,
  timerText: '',
  callStartedAt: undefined,
  controls: { canStart: false, canMute: false, canEnd: false },
} satisfies Partial<DotsState>;

/** Reads left unanswered by one page before no more are queued on it. */
const MAX_UNANSWERED_READS = 3;

/** Failed reads in a row, outside a call, before the last seen controls stop being shown as usable. */
const MAX_FAILED_READS = 3;

const ALLOWLISTED_SELECTORS: Record<DotsCallAction, string> = {
  start: 'button[aria-label="Start call"], button[aria-label="Call"], button[aria-label="Voice call"]',
  'toggle-mute':
    'button[aria-label="Mute microphone"], button[aria-label="Unmute microphone"], button[aria-label="Mute"], button[aria-label="Unmute"]',
  end: 'button[aria-label="Hang up"], button[aria-label="End call"], button[aria-label="Leave call"]',
};

/**
 * Builds the shared read-only DOM availability check.
 * While the WebContentsView is hidden (compact mode), Chromium pauses CSS animations and
 * requestAnimationFrame even if `document.hidden` remains `false` after a prior expand/collapse,
 * which can hold newly mounted call controls at opacity: 0 or scale(0). Passing `viewHidden`
 * explicitly from main-process layout state avoids false negatives without faking readiness.
 */
function buildIsVisibleFnJs(viewHidden: boolean): string {
  return `const isVisible = (el) => {
  if (!el || !el.isConnected) return false;
  if (el.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
  const s = getComputedStyle(el);
  if (s.display === 'none' || s.visibility === 'hidden') return false;
  const r = el.getBoundingClientRect();
  const isHiddenView = ${JSON.stringify(viewHidden)} || document.hidden;
  if (!isHiddenView) {
    if (Number(s.opacity) === 0) {
      const animating = typeof el.getAnimations === 'function' && el.getAnimations().some((a) => a.playState === 'running');
      if (!animating) return false;
    }
    return r.width > 4 && r.height > 4;
  }
  if (s.pointerEvents === 'none') return false;
  return Math.max(r.width, el.offsetWidth) > 4 && Math.max(r.height, el.offsetHeight) > 4;
};`;
}

/**
 * Tightly scoped read-only accessibility observer script.
 * Queries ONLY the allowlisted call control aria-labels, the timer inside the call controls header,
 * and the Dot's profile label ("Open <Name>’s profile"). Never reads chat history, message text,
 * inputs, cookies, or storage, and never screenshots/crops the page.
 * `hidden` names why matching call controls aren't usable, from a fixed list of words (diagnostics only).
 */
export function buildReadScopedStateJs(viewHidden: boolean): string {
  return `(() => {
  ${buildIsVisibleFnJs(viewHidden)}
  const info = (el) => ({
    label: (el.getAttribute('aria-label') || el.textContent || '').trim(),
    ariaPressed: el.getAttribute('aria-pressed'),
    disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
  });
  const pickUnique = (sel) => {
    const list = Array.from(document.querySelectorAll(sel)).filter(isVisible);
    return { count: list.length, el: list.length === 1 ? list[0] : null };
  };
  const whyHidden = (el) => {
    if (el.closest('[aria-hidden="true"]')) return 'aria-hidden';
    if (el.closest('[inert]')) return 'inert';
    if (el.closest('[hidden]')) return 'hidden';
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return 'css';
    if (s.pointerEvents === 'none') return 'no-pointer';
    return 'size-or-opacity';
  };
  const hiddenReasons = (sel) =>
    Array.from(document.querySelectorAll(sel)).filter((el) => !isVisible(el)).slice(0, 4).map(whyHidden);

  const startP = pickUnique(${JSON.stringify(ALLOWLISTED_SELECTORS.start)});
  const muteP = pickUnique(${JSON.stringify(ALLOWLISTED_SELECTORS['toggle-mute'])});
  const endP = pickUnique(${JSON.stringify(ALLOWLISTED_SELECTORS.end)});

  let timerText = '';
  const timerRe = /^\\d{1,2}:\\d{2}(?::\\d{2})?$/;
  const moveBtn = document.querySelector('button[aria-label="Move call controls"]');
  const timerScope = moveBtn ? (moveBtn.closest('div') || moveBtn) : null;
  if (timerScope && isVisible(timerScope)) {
    for (const el of timerScope.querySelectorAll('span, div, p, time')) {
      if (el.children.length > 0) continue;
      const t = (el.textContent || '').trim();
      if (timerRe.test(t)) { timerText = t; break; }
    }
  }

  let profileLabel = '';
  const profileRe = /^Open\\s+.+['’]s\\s+profile$/i;
  const profileBtn = Array.from(document.querySelectorAll('button[aria-label]')).find(
    (el) => profileRe.test((el.getAttribute('aria-label') || '').trim()) && isVisible(el)
  );
  if (profileBtn) {
    profileLabel = (profileBtn.getAttribute('aria-label') || '').trim();
  }

  return {
    start: startP.el ? { found: true, count: startP.count, ...info(startP.el) } : { found: false, count: startP.count, disabled: false, label: '' },
    mute: muteP.el ? { found: true, count: muteP.count, ...info(muteP.el) } : { found: false, count: muteP.count, disabled: false, label: '', ariaPressed: null },
    end: endP.el ? { found: true, count: endP.count, ...info(endP.el) } : { found: false, count: endP.count, disabled: false, label: '' },
    timerText,
    profileLabel,
    hidden: {
      start: hiddenReasons(${JSON.stringify(ALLOWLISTED_SELECTORS.start)}),
      mute: hiddenReasons(${JSON.stringify(ALLOWLISTED_SELECTORS['toggle-mute'])}),
      end: hiddenReasons(${JSON.stringify(ALLOWLISTED_SELECTORS.end)}),
    },
  };
})()`;
}

/**
 * Read-only MutationObserver that resolves the instant any allowlisted Dots call control becomes
 * available during SPA hydration, eliminating the up-to-1000ms polling lag.
 */
function buildWatchControlsReadyJs(viewHidden: boolean): string {
  return `new Promise((resolve) => {
  ${buildIsVisibleFnJs(viewHidden)}
  const sels = [
    ${JSON.stringify(ALLOWLISTED_SELECTORS.start)},
    ${JSON.stringify(ALLOWLISTED_SELECTORS.end)},
    ${JSON.stringify(ALLOWLISTED_SELECTORS['toggle-mute'])},
  ];
  const hasReadyControl = () =>
    sels.some((sel) => Array.from(document.querySelectorAll(sel)).filter(isVisible).length === 1);

  if (hasReadyControl()) return resolve({ ready: true, waitedMs: 0 });

  const t0 = performance.now();
  let settled = false;
  let mo = null;
  let poll = null;
  let timer = null;
  const done = (ready) => {
    if (settled) return;
    settled = true;
    if (mo) mo.disconnect();
    if (poll) clearInterval(poll);
    if (timer) clearTimeout(timer);
    resolve({ ready, waitedMs: Math.round(performance.now() - t0) });
  };
  const check = () => {
    if (hasReadyControl()) done(true);
  };
  const root = document.body || document.documentElement;
  if (root) {
    mo = new MutationObserver(check);
    mo.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-label', 'disabled', 'aria-disabled', 'style', 'class', 'hidden', 'aria-hidden'],
    });
  }
  poll = setInterval(check, 50);
  timer = setTimeout(() => done(false), ${READINESS_WAIT_MS});
})`;
}

function boundsEqual(a: DotsBounds | null, b: DotsBounds): boolean {
  return Boolean(a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
}

/** Tries to bring an already-open Chrome/Edge ChatGPT/Dots window to the foreground on Windows. */
function focusExistingWindowsDotsBrowser(): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const psScript = [
    '$sig = \'[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);\';',
    '$w = Add-Type -MemberDefinition $sig -Name ChudDotsWinFocus -Namespace Win32 -PassThru;',
    '$procs = Get-Process -Name chrome,msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -match "ChatGPT|Dots|Raiden") };',
    '$target = $procs | Select-Object -First 1;',
    'if ($target) { $h = $target.MainWindowHandle; if ($w::IsIconic($h)) { [void]$w::ShowWindowAsync($h, 9) }; [void]$w::SetForegroundWindow($h); Write-Output "FOCUSED" }',
  ].join(' ');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { timeout: 2500, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(false);
        resolve(String(stdout || '').trim() === 'FOCUSED');
      }
    );
  });
}

function spawnDetached(exe: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(exe, args, {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
      });
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

interface ScopedUiRead {
  start: { found: boolean; count: number; disabled: boolean; label: string };
  mute: { found: boolean; count: number; disabled: boolean; label: string; ariaPressed: string | null };
  end: { found: boolean; count: number; disabled: boolean; label: string };
  timerText: string;
  profileLabel: string;
  hidden?: { start: string[]; mute: string[]; end: string[] };
}

interface DotsImageHitTarget {
  src: string;
  bestUrl: string;
  pageAssetKey: string | null;
  mainAssetKey: string | null;
  naturalWidth: number;
  naturalHeight: number;
  inLightbox: boolean;
  hasCachedBlob: boolean;
  isBlobOrData: boolean;
  rawX: number;
  rawY: number;
  canCopyImageAt: boolean;
}

export class DotsService {
  private view: WebContentsView | null = null;
  private attachedWindow: BrowserWindow | null = null;
  private sessionConfigured = false;
  private readonly imageCache = new DotsImageMemoryCache();
  private copyInFlight = false;
  private lastBounds: DotsBounds = { ...HIDDEN_LAYOUT_BOUNDS };
  private appliedBounds: DotsBounds | null = null;
  private appliedVisible = false;
  private widgetActive = false;
  private actionInFlight = false;
  private syncTimer: NodeJS.Timeout | null = null;
  private syncPromise: Promise<DotsState> | null = null;
  private call: DotsCallTrack = NO_CALL;
  /** Bumped when the page is replaced or a call action succeeds, so a read from before that is dropped. */
  private readGen = 0;
  /** The loaded page; replaced with the page, so answers from an earlier one are recognised. */
  private page = { unanswered: 0 };
  private failedReads = 0;
  private recovering = false;
  private connectingSince: number | null = null;
  /** Whether the last look found a call or a usable Start call; null until one was seen on this page. Diagnostics only. */
  private hadControl: boolean | null = null;
  private readinessWatchGen = 0;
  private readinessWatchInFlight = false;
  private viewCreatedAt = 0;
  private firstLoadStoppedAt = 0;
  private firstReadyLogged = false;
  private nameReadsLeft = NAME_READ_ATTEMPTS;
  private state: DotsState = {
    mounted: false,
    visible: false,
    loading: false,
    hydrating: false,
    audible: false,
    onDotsPage: false,
    dotName: '',
    callStatus: 'unknown',
    muted: false,
    timerText: '',
    controls: { canStart: false, canMute: false, canEnd: false },
    url: DOTS_URL,
    title: DOTS_VIEW_TITLE,
    canGoBack: false,
    canGoForward: false,
    embedFailed: false,
  };

  constructor(private readonly deps: DotsServiceDeps) {}

  getState(): DotsState {
    return {
      ...this.state,
      controls: { ...this.state.controls },
    };
  }

  /** Called once during app.whenReady() so persist:chud-dots is hardened before anything touches it. */
  configureSession(): ElectronSession {
    const ses = electronSession.fromPartition(DOTS_PARTITION);
    if (this.sessionConfigured) return ses;
    this.sessionConfigured = true;

    ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
      const perm = String(permission);
      const allowed = dotsPermissionCheckAllowed(perm, requestingOrigin, {
        securityOrigin: details?.securityOrigin,
        mediaType: details?.mediaType,
      });
      if (perm === 'media' || perm === 'speaker-selection') {
        this.deps.log?.(
          `perm-check ${perm} mediaType=${details?.mediaType || 'n/a'} -> ${allowed ? 'allow' : 'deny'}`
        );
      }
      return allowed;
    });

    ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
      const mediaTypes = (details as { mediaTypes?: string[] })?.mediaTypes;
      const securityOrigin = (details as { securityOrigin?: string })?.securityOrigin;
      const allowed = dotsPermissionRequestAllowed(permission, {
        requestingUrl: details?.requestingUrl,
        securityOrigin,
        mediaTypes,
      });
      this.deps.log?.(
        `perm-req ${permission} mediaTypes=[${Array.isArray(mediaTypes) ? mediaTypes.join(',') : ''}] -> ${allowed ? 'allow' : 'deny'}`
      );
      callback(allowed);
    });

    return ses;
  }

  /**
   * Safely prewarms the isolated Dots view in the background after Chud Code's first paint
   * ONLY when an existing persist:chud-dots session is already present on disk.
   * Reuses the same isolated WebContentsView when the user clicks the Dot shortcut.
   */
  prewarm(): boolean {
    if (this.view && !this.view.webContents.isDestroyed()) return true;
    const win = this.deps.getMainWindow();
    if (!win || win.isDestroyed()) return false;
    const ses = this.configureSession();
    const storagePath = typeof ses.getStoragePath === 'function' ? ses.getStoragePath() : null;
    if (!hasStoredDotsSession(storagePath)) {
      this.deps.log?.('prewarm skipped (no existing persist:chud-dots session)');
      return false;
    }
    this.deps.log?.('prewarming isolated Dots view in background');
    return Boolean(this.ensureView());
  }

  /** Creates and attaches the isolated WebContentsView lazily on first open or prewarm. */
  private ensureView(): WebContentsView | null {
    const win = this.deps.getMainWindow();
    if (!win || win.isDestroyed()) return null;

    if (this.view && !this.view.webContents.isDestroyed()) {
      if (this.attachedWindow !== win) {
        try {
          win.contentView.addChildView(this.view);
          this.attachedWindow = win;
        } catch {
          // ignore if already attached
        }
      }
      return this.view;
    }

    const ses = this.configureSession();
    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        // Keep active WebRTC voice calls and official timer unthrottled when the view is hidden.
        backgroundThrottling: false,
      },
    });

    // Paint the backing surface dark before attaching so it never flashes Chromium's default #FFFFFF.
    try {
      view.setBackgroundColor(this.deps.getBackgroundColor?.() || '#0e0a0a');
    } catch {
      // ignore if unsupported
    }

    win.contentView.addChildView(view);
    this.attachedWindow = win;
    this.view = view;
    // IMPORTANT: Commit non-zero bounds BEFORE setVisible(false) so Chromium initializes
    // window.innerWidth/innerHeight to 460×680 instead of 0×0 while hidden.
    const initialBounds = { ...HIDDEN_LAYOUT_BOUNDS };
    view.setBounds(initialBounds);
    view.setVisible(false);
    this.appliedBounds = initialBounds;
    this.appliedVisible = false;
    this.viewCreatedAt = Date.now();
    this.firstLoadStoppedAt = 0;
    this.firstReadyLogged = false;

    const wc = view.webContents;
    this.deps.log?.(`created isolated WebContentsView id=${wc.id} type=${wc.getType()} partition=${DOTS_PARTITION}`);
    try {
      const gpu = app.getGPUFeatureStatus();
      this.deps.log?.(
        `gpu-status comp=${gpu.gpu_compositing} canvas=${gpu['2d_canvas']} raster=${gpu.rasterization} webgl2=${gpu.webgl2} video=${gpu.video_decode}`
      );
    } catch {
      // ignore
    }

    wc.setWindowOpenHandler(({ url }) => {
      const decision = dotsWindowOpenDecision(url);
      if (decision === 'popup') {
        this.deps.log?.(`allowing sandboxed auth popup ${safeDotsUrlForLog(url)}`);
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 520,
            height: 680,
            autoHideMenuBar: true,
            webPreferences: {
              session: ses,
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              nodeIntegrationInSubFrames: false,
              webSecurity: true,
              allowRunningInsecureContent: false,
            },
          },
        };
      }
      if (decision === 'external' && isDotsSafeNavUrl(url)) {
        void shell.openExternal(url);
      }
      return { action: 'deny' };
    });

    wc.on('will-navigate', (event, url) => {
      if (!isDotsSafeNavUrl(url)) event.preventDefault();
    });
    wc.on('will-redirect', (event, url) => {
      if (!isDotsSafeNavUrl(url)) event.preventDefault();
    });

    // Recovery can replace the view: events of the old one must not touch the new one's state.
    const syncNav = () => {
      if (this.view !== view || view.webContents.isDestroyed()) return;
      const curUrl = wc.getURL() || this.state.url;
      const curTitle = wc.getTitle() || DOTS_VIEW_TITLE;
      this.patchState({
        url: curUrl,
        title: curTitle,
        onDotsPage: isDotsPageUrl(curUrl),
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      });
    };

    wc.on('did-start-loading', () => {
      if (this.view === view) this.patchState({ loading: true });
    });
    wc.on('console-message', (event, _level, message) => {
      const msg =
        typeof message === 'string'
          ? message
          : typeof (event as unknown as { message?: unknown })?.message === 'string'
            ? String((event as unknown as { message: string }).message)
            : '';
      if (msg.startsWith(DOTS_PERF_LOG_PREFIX)) {
        const payload = msg.slice(DOTS_PERF_LOG_PREFIX.length, DOTS_PERF_LOG_PREFIX.length + 4000);
        this.deps.log?.(`image-perf ${payload}`);
      }
    });
    wc.on('unresponsive', () => {
      this.deps.log?.('view-unresponsive');
    });
    wc.on('responsive', () => {
      this.deps.log?.('view-responsive');
    });
    wc.on('context-menu', (_event, params) => {
      void this.handleContextMenu(wc, params);
    });
    wc.on('dom-ready', () => {
      if (this.view !== view) return;
      syncNav();
      const curUrl = wc.getURL();
      if (isDotsPageUrl(curUrl)) {
        void this.ensureImageEnhancerInstalled(wc);
        void this.syncBridgeState().then((st) => {
          if (st.onDotsPage && st.callStatus === 'unknown') {
            void this.watchForReadiness();
          }
        });
      }
    });
    wc.on('did-stop-loading', () => {
      if (this.view !== view) return;
      if (!this.firstLoadStoppedAt) this.firstLoadStoppedAt = Date.now();
      const curUrl = wc.getURL();
      const onDots = isDotsPageUrl(curUrl);
      this.nameReadsLeft = NAME_READ_ATTEMPTS;
      const curTitle = wc.getTitle() || DOTS_VIEW_TITLE;
      if (onDots) {
        void this.ensureImageEnhancerInstalled(wc);
        // Atomically transition loading -> hydrating (when controls are not yet confirmed) so UI never flickers.
        this.patchState({
          loading: false,
          hydrating: this.state.callStatus === 'unknown' ? true : false,
          url: curUrl || this.state.url,
          title: curTitle,
          onDotsPage: true,
          canGoBack: wc.navigationHistory.canGoBack(),
          canGoForward: wc.navigationHistory.canGoForward(),
        });
        void this.syncBridgeState().then((st) => {
          if (st.onDotsPage && st.callStatus === 'unknown') {
            void this.watchForReadiness();
          }
        });
      } else {
        this.cancelReadinessWatch();
        this.patchState({
          loading: false,
          hydrating: false,
          url: curUrl || this.state.url,
          title: curTitle,
          onDotsPage: false,
          canGoBack: wc.navigationHistory.canGoBack(),
          canGoForward: wc.navigationHistory.canGoForward(),
        });
        void this.syncBridgeState();
      }
    });
    wc.on('did-navigate', (_e, url, httpResponseCode) => {
      if (this.view !== view) return;
      this.deps.log?.(`did-navigate url=${safeDotsUrlForLog(url)} status=${httpResponseCode}`);
      // A watch on the old page never answers, and would block the one the new page needs.
      this.cancelReadinessWatch();
      // A new page (unlike did-navigate-in-page) ends any call the old one was running.
      this.pageReplaced();
      if (httpResponseCode >= 200 && httpResponseCode < 400) {
        this.patchState({ embedFailed: false, errorMessage: undefined });
      }
      if (!isDotsPageUrl(url)) this.patchState({ hydrating: false });
      syncNav();
    });
    wc.on('did-navigate-in-page', (_e, url) => {
      if (this.view !== view) return;
      this.deps.log?.(`did-navigate-in-page url=${safeDotsUrlForLog(url)}`);
      syncNav();
      if (isDotsPageUrl(wc.getURL())) {
        void this.ensureImageEnhancerInstalled(wc);
      }
      void this.syncBridgeState().then((st) => {
        if (st.onDotsPage && st.callStatus === 'unknown') {
          void this.watchForReadiness();
        }
      });
    });
    wc.on('page-title-updated', () => syncNav());
    wc.on('audio-state-changed', (event) => {
      if (this.view !== view) return;
      this.patchState({ audible: Boolean(event.audible) });
      void this.syncBridgeState();
    });

    wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (this.view !== view || !isMainFrame || errorCode === -3) return;
      this.cancelReadinessWatch();
      this.pageReplaced();
      this.deps.log?.(`main-frame load failed code=${errorCode} desc=${errorDescription} url=${safeDotsUrlForLog(validatedURL)}`);
      this.patchState({
        loading: false,
        hydrating: false,
        embedFailed: true,
        errorMessage: `Could not load ChatGPT Dots (${errorDescription || `error ${errorCode}`}).`,
      });
    });

    wc.on('render-process-gone', (_e, details) => {
      if (this.view !== view || details.reason === 'clean-exit') return;
      this.cancelReadinessWatch();
      this.deps.log?.(`render-process-gone reason=${details.reason} exitCode=${details.exitCode}`);
      this.pageReplaced();
      this.patchState({
        loading: false,
        hydrating: false,
        audible: false,
        embedFailed: true,
        errorMessage: `Embedded Dots view stopped (${details.reason}).`,
      });
    });

    this.patchState({
      mounted: true,
      loading: true,
      hydrating: true,
      embedFailed: false,
      errorMessage: undefined,
    });
    void wc.loadURL(DOTS_URL).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.log?.(`loadURL error: ${msg}`);
    });
    this.ensureSyncTimer();
    return view;
  }

  private cancelReadinessWatch(): void {
    this.readinessWatchGen += 1;
    this.readinessWatchInFlight = false;
  }

  /** Installs the idempotent on-demand image context-menu & clipboard helper ONLY on https://chatgpt.com/dots*. */
  private async ensureImageEnhancerInstalled(wc: WebContents): Promise<boolean> {
    if (wc.isDestroyed() || !isDotsPageUrl(wc.getURL())) return false;
    try {
      const ok = await wc.executeJavaScript(buildInstallDotsImageEnhancerJs(), false);
      if (!wc.isDestroyed()) {
        await wc.executeJavaScript(buildInstallDotsPerfProfilerJs(), false).catch(() => {});
      }
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  /** Shows a brief, privacy-safe toast inside the Dots view (never includes URLs). */
  private async showImageToast(wc: WebContents, message: string, isError = false): Promise<void> {
    if (wc.isDestroyed()) return;
    try {
      await wc.executeJavaScript(
        `window[${JSON.stringify(DOTS_IMAGE_ENHANCER_GLOBAL)}]?.showToast?.(${JSON.stringify(message)}, ${JSON.stringify(isError)})`,
        false
      );
    } catch {
      // ignore
    }
  }

  /** Native right-click context menu for inline and enlarged images on https://chatgpt.com/dots*. */
  private async handleContextMenu(wc: WebContents, params: ContextMenuParams): Promise<void> {
    if (wc.isDestroyed() || !isDotsPageUrl(wc.getURL())) return;
    await this.ensureImageEnhancerInstalled(wc);
    if (wc.isDestroyed()) return;

    const zoom = wc.getZoomFactor() || 1;
    const cssX = params.x / zoom;
    const cssY = params.y / zoom;

    interface DotsPageHitResult {
      found?: boolean;
      src?: string;
      bestUrl?: string;
      baseAssetKey?: string | null;
      naturalWidth?: number;
      naturalHeight?: number;
      inLightbox?: boolean;
      hasCachedBlob?: boolean;
      isBlobOrData?: boolean;
    }

    let hit: DotsPageHitResult | null = null;

    try {
      hit = (await wc.executeJavaScript(
        `window[${JSON.stringify(DOTS_IMAGE_ENHANCER_GLOBAL)}]?.hitTestImageAt?.(${JSON.stringify(cssX)}, ${JSON.stringify(cssY)})`,
        false
      )) as DotsPageHitResult | null;
    } catch {
      hit = null;
    }

    const fallbackIsImage = params.mediaType === 'image' && Boolean(params.srcURL);
    if (!hit?.found && !fallbackIsImage) return;

    const src = (hit?.found ? hit.src : params.srcURL) || params.srcURL || '';
    const bestUrl = (hit?.found ? hit.bestUrl : params.srcURL) || src;
    if (!src && !bestUrl) return;

    const mainAssetKey = deriveBaseDotsAssetKey(bestUrl) || deriveBaseDotsAssetKey(src);
    const target: DotsImageHitTarget = {
      src,
      bestUrl,
      pageAssetKey: hit?.found ? (hit.baseAssetKey ?? null) : null,
      mainAssetKey,
      naturalWidth: hit?.found ? Number(hit.naturalWidth || 0) : 0,
      naturalHeight: hit?.found ? Number(hit.naturalHeight || 0) : 0,
      inLightbox: Boolean(hit?.found && hit.inLightbox),
      hasCachedBlob: Boolean(hit?.found && hit.hasCachedBlob),
      isBlobOrData: Boolean(
        (hit?.found && hit.isBlobOrData) || /^(blob:|data:image\/)/i.test(bestUrl) || /^(blob:|data:image\/)/i.test(src)
      ),
      rawX: params.x,
      rawY: params.y,
      canCopyImageAt: params.mediaType === 'image',
    };

    const win = this.attachedWindow && !this.attachedWindow.isDestroyed() ? this.attachedWindow : undefined;
    const menu = Menu.buildFromTemplate([
      {
        label: 'Copy image',
        click: () => {
          void this.copyImageFromDots(wc, target);
        },
      },
    ]);
    menu.popup({ window: win });
  }

  private async readRendererImageBuffer(
    wc: WebContents,
    pageAssetKey: string | null,
    preferredUrl: string,
    allowCanvasFallback: boolean
  ): Promise<{ buffer: Buffer; width: number; height: number; source: string } | null> {
    if (wc.isDestroyed()) return null;
    try {
      const res = (await wc.executeJavaScript(
        `window[${JSON.stringify(DOTS_IMAGE_ENHANCER_GLOBAL)}]?.readImageForClipboard?.(${JSON.stringify(pageAssetKey)}, ${JSON.stringify(preferredUrl)}, ${JSON.stringify(allowCanvasFallback)})`,
        true
      )) as { ok?: boolean; base64?: string; width?: number; height?: number; source?: string } | null;
      if (!res?.ok || !res.base64) return null;
      const buf = Buffer.from(res.base64, 'base64');
      if (buf.length === 0 || buf.length > DOTS_MAX_IMAGE_BYTES) return null;
      return {
        buffer: buf,
        width: Number(res.width || 0),
        height: Number(res.height || 0),
        source: String(res.source || 'renderer'),
      };
    } catch {
      return null;
    }
  }

  private async fetchAndPrepareImageBuffer(
    wc: WebContents,
    url: string
  ): Promise<{ buffer: Buffer; img: Electron.NativeImage; width: number; height: number } | null> {
    if (!isDotsFetchableImageUrl(url)) return null;
    const ses = this.configureSession();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const resp = await ses.fetch(url, {
        credentials: 'include',
        redirect: 'follow',
        signal: controller.signal,
      });
      if (!resp.ok) return null;

      const contentLength = Number(resp.headers.get('content-length') || '0');
      if (Number.isFinite(contentLength) && contentLength > DOTS_MAX_IMAGE_BYTES) return null;

      const chunks: Buffer[] = [];
      let total = 0;
      if (resp.body) {
        const reader = resp.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > DOTS_MAX_IMAGE_BYTES) {
            try {
              await reader.cancel();
            } catch {
              // ignore
            }
            return null;
          }
          chunks.push(Buffer.from(value));
        }
      } else {
        const ab = await resp.arrayBuffer();
        if (ab.byteLength > DOTS_MAX_IMAGE_BYTES) return null;
        chunks.push(Buffer.from(ab));
      }

      const rawBuf = Buffer.concat(chunks);
      const fmt = detectImageFormat(rawBuf);
      if (!fmt) return null;

      if (isNativeImageDirectlySupported(rawBuf)) {
        const img = nativeImage.createFromBuffer(rawBuf);
        if (img.isEmpty()) return null;
        const sz = img.getSize();
        return { buffer: rawBuf, img, width: sz.width, height: sz.height };
      }

      // Decode WebP / AVIF / GIF / BMP at full original resolution into lossless PNG via Chromium
      if (wc.isDestroyed()) return null;
      const decoded = (await wc.executeJavaScript(
        `window[${JSON.stringify(DOTS_IMAGE_ENHANCER_GLOBAL)}]?.decodeBytesToPngBase64?.(${JSON.stringify(rawBuf.toString('base64'))}, ${JSON.stringify(mimeTypeForImageFormat(fmt))})`,
        false
      )) as { ok?: boolean; base64?: string; width?: number; height?: number } | null;
      if (!decoded?.ok || !decoded.base64) return null;
      const pngBuf = Buffer.from(decoded.base64, 'base64');
      if (pngBuf.length === 0 || pngBuf.length > DOTS_MAX_IMAGE_BYTES) return null;
      const img = nativeImage.createFromBuffer(pngBuf);
      if (img.isEmpty()) return null;
      const sz = img.getSize();
      return { buffer: pngBuf, img, width: sz.width, height: sz.height };
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Copies an inline or enlarged Dots image at its original resolution to the system clipboard.
   * Never copies the URL or filename, and never exposes private attachment URLs in logs or notices.
   */
  private async copyImageFromDots(wc: WebContents, target: DotsImageHitTarget): Promise<boolean> {
    if (this.copyInFlight) return false;
    this.copyInFlight = true;
    try {
      const cachedEntry = this.imageCache.get(target.mainAssetKey);
      const canUseMainCache = canUseDotsMainImageCache(cachedEntry, target);
      const plan = resolveDotsImageCopyPlan({
        baseAssetKey: target.mainAssetKey,
        hasMainCache: canUseMainCache,
        hasRendererCachedBlob: target.hasCachedBlob,
        bestUrl: target.bestUrl,
        isBlobOrData: target.isBlobOrData,
        canCopyImageAt: target.canCopyImageAt,
      });

      for (const step of plan) {
        if (step === 'main-cache' && cachedEntry) {
          const img = nativeImage.createFromBuffer(cachedEntry.buffer);
          if (!img.isEmpty()) {
            clipboard.writeImage(img);
            const sz = img.getSize();
            this.deps.log?.(`image-copy ok=true source=main-cache size=${sz.width}x${sz.height}`);
            await this.showImageToast(wc, 'Copied image');
            return true;
          }
        } else if (step === 'renderer-cached-or-local') {
          const read = await this.readRendererImageBuffer(
            wc,
            target.pageAssetKey,
            target.bestUrl || target.src,
            false
          );
          if (read) {
            const img = nativeImage.createFromBuffer(read.buffer);
            if (!img.isEmpty()) {
              const sz = img.getSize();
              clipboard.writeImage(img);
              this.imageCache.set(target.mainAssetKey, {
                buffer: read.buffer,
                width: sz.width,
                height: sz.height,
                isFullRes: target.inLightbox || target.hasCachedBlob,
                updatedAt: Date.now(),
              });
              this.deps.log?.(`image-copy ok=true source=${read.source} size=${sz.width}x${sz.height}`);
              await this.showImageToast(wc, 'Copied image');
              return true;
            }
          }
        } else if (step === 'session-fetch') {
          const fetched = await this.fetchAndPrepareImageBuffer(wc, target.bestUrl);
          if (fetched) {
            clipboard.writeImage(fetched.img);
            this.imageCache.set(target.mainAssetKey, {
              buffer: fetched.buffer,
              width: fetched.width,
              height: fetched.height,
              isFullRes: target.inLightbox || (target.naturalWidth > 0 && fetched.width > target.naturalWidth),
              updatedAt: Date.now(),
            });
            this.deps.log?.(`image-copy ok=true source=session-fetch size=${fetched.width}x${fetched.height}`);
            await this.showImageToast(wc, 'Copied image');
            return true;
          }
        } else if (step === 'renderer-canvas') {
          const read = await this.readRendererImageBuffer(
            wc,
            target.pageAssetKey,
            target.src,
            true
          );
          if (read) {
            const img = nativeImage.createFromBuffer(read.buffer);
            if (!img.isEmpty()) {
              const sz = img.getSize();
              clipboard.writeImage(img);
              this.imageCache.set(target.mainAssetKey, {
                buffer: read.buffer,
                width: sz.width,
                height: sz.height,
                isFullRes: target.inLightbox,
                updatedAt: Date.now(),
              });
              this.deps.log?.(`image-copy ok=true source=renderer-canvas size=${sz.width}x${sz.height}`);
              await this.showImageToast(wc, 'Copied image');
              return true;
            }
          }
        } else if (step === 'copy-image-at' && !wc.isDestroyed()) {
          try {
            wc.copyImageAt(target.rawX, target.rawY);
            this.deps.log?.('image-copy ok=true source=copy-image-at');
            await this.showImageToast(wc, 'Copied image');
            return true;
          } catch {
            // continue to failure notice
          }
        }
      }

      this.deps.log?.('image-copy ok=false reason=unavailable');
      await this.showImageToast(wc, "Couldn't copy image", true);
      return false;
    } catch {
      this.deps.log?.('image-copy ok=false reason=error');
      await this.showImageToast(wc, "Couldn't copy image", true);
      return false;
    } finally {
      this.copyInFlight = false;
    }
  }

  /**
   * Watches the /dots DOM with a read-only MutationObserver during initial SPA hydration so
   * Call becomes enabled immediately when the real official control appears (rather than waiting
   * for the 1-second polling interval) while keeping one stable Connecting state until confirmed.
   */
  private async watchForReadiness(): Promise<void> {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    if (this.readinessWatchInFlight) return;
    if (!isDotsPageUrl(this.view.webContents.getURL())) return;
    if (this.state.callStatus !== 'unknown') {
      if (this.state.hydrating) this.patchState({ hydrating: false });
      return;
    }

    const gen = ++this.readinessWatchGen;
    this.readinessWatchInFlight = true;
    this.patchState({ hydrating: true });

    try {
      const res = (await settleWithin(
        this.view.webContents.executeJavaScript(buildWatchControlsReadyJs(!this.appliedVisible), false),
        READINESS_WAIT_MS + PAGE_READ_TIMEOUT_MS
      )) as {
        ready: boolean;
        waitedMs: number;
      };
      if (gen !== this.readinessWatchGen) return;
      const fresh = await this.syncBridgeState();
      if (gen !== this.readinessWatchGen) return;
      if (this.state.hydrating) this.patchState({ hydrating: false });
      if (!res?.ready && fresh.callStatus === 'unknown') {
        this.deps.log?.(
          `readiness watch settled without call controls after ${res?.waitedMs ?? READINESS_WAIT_MS}ms`
        );
      }
    } catch {
      if (gen === this.readinessWatchGen) {
        this.patchState({ hydrating: false });
      }
    } finally {
      if (gen === this.readinessWatchGen) {
        this.readinessWatchInFlight = false;
      }
    }
  }

  private ensureSyncTimer(): void {
    if (!this.syncTimer) {
      this.syncTimer = setInterval(() => {
        if (!this.view || this.view.webContents.isDestroyed()) return;
        this.trackStall(Date.now());
        if (this.actionInFlight) return;
        // The previous read never came back (busy page): that is a missed read, not proof the call is still on.
        if (this.syncPromise && isOnCall(this.call)) this.applyCall(null, 'read pending');
        const readName = this.state.onDotsPage && !this.state.dotName && this.nameReadsLeft > 0;
        if (this.widgetActive || isOnCall(this.call) || this.state.audible || readName) {
          if (readName) this.nameReadsLeft -= 1;
          void this.syncBridgeState();
        }
      }, 1000);
    }
  }

  private trackStall(now: number): void {
    const connecting = this.state.loading || Boolean(this.state.hydrating);
    this.connectingSince = connecting ? (this.connectingSince ?? now) : null;
    this.patchState({ connectStalled: this.connectingSince !== null && now - this.connectingSince >= CONNECT_STALL_MS });
  }

  /** The page that could be running a call is gone. */
  private pageReplaced(): void {
    this.forgetPage();
    this.patchState(NO_CALL_STATE);
  }

  private forgetPage(): void {
    this.dropPendingRead();
    this.page = { unanswered: 0 };
    this.failedReads = 0;
    this.hadControl = null;
    this.call = NO_CALL;
  }

  private dropPendingRead(): void {
    this.readGen += 1;
    this.syncPromise = null;
  }

  /**
   * Moves the call state on by one read; null = the page couldn't be read. Returns what to publish.
   * Without a read the controls are off: nothing may be clicked that wasn't just seen.
   */
  private callPatch(snap: ScopedUiRead | null, why: string, now = Date.now()): Partial<DotsState> {
    const read: DotsCallRead | null = snap && {
      start: snap.start.count,
      mute: snap.mute.count,
      end: snap.end.count,
      usable: (snap.mute.found && !snap.mute.disabled) || (snap.end.found && !snap.end.disabled),
    };
    const prev = this.call;
    const next = nextCallTrack(prev, read, now);
    this.call = next;

    const describe = (kind: 'start' | 'mute' | 'end') =>
      `${kind}=${snap?.[kind].count ?? '-'}${snap?.[kind].disabled ? '(disabled)' : ''}${snap?.hidden?.[kind].length ? `[${snap.hidden[kind].join(',')}]` : ''}`;
    const detail = `${describe('end')} ${describe('mute')} ${describe('start')} viewVisible=${this.appliedVisible} audible=${this.state.audible}`;
    if (next.missingSince !== undefined && prev.missingSince === undefined) {
      this.deps.log?.(`call-controls missing (${why}) ${detail}`);
    } else if (next.controlsLost && !prev.controlsLost) {
      this.deps.log?.(`call-controls lost (${why}) status=${next.status} ${detail}`);
    } else if (prev.missingSince !== undefined && next.missingSince === undefined) {
      this.deps.log?.(`call-controls back status=${next.status} afterMs=${now - prev.missingSince}`);
    }

    const onCall = isOnCall(next);
    const canStart = next.status === 'idle' && Boolean(snap?.start.found && !snap.start.disabled);
    if (isOnCall(prev) && !onCall) this.deps.log?.(`call ended (official Start call visible) ${detail}`);
    // Outside a call too: a card left with nothing to press must leave a trace of why.
    const hasControl = onCall || canStart;
    if (!hasControl && this.hadControl) this.deps.log?.(`start-control missing (${why}) status=${next.status} ${detail}`);
    if (hasControl && this.hadControl === false) this.deps.log?.(`start-control back status=${next.status}`);
    if (hasControl || this.hadControl) this.hadControl = hasControl;
    const officialTimer = snap && isCallTimerText(snap.timerText) ? snap.timerText.trim() : '';
    const callStartedAt =
      next.status === 'active'
        ? reconcileCallStartedAt(this.state.callStartedAt, officialTimer || undefined, now)
        : onCall
          ? this.state.callStartedAt
          : undefined;
    const muted = snap?.mute.found ? deriveMutedState(snap.mute.label, snap.mute.ariaPressed) : null;
    return {
      callStatus: next.status,
      callControlsLost: next.controlsLost,
      muted: onCall ? (muted ?? this.state.muted) : false,
      timerText:
        next.status === 'active' ? officialTimer || formatCallTimer(Math.floor((now - (callStartedAt ?? now)) / 1000)) : '',
      callStartedAt,
      controls: {
        canStart,
        canMute: next.status === 'active' && Boolean(snap?.mute.found && !snap.mute.disabled),
        canEnd: next.status === 'active' && Boolean(snap?.end.found && !snap.end.disabled),
      },
    };
  }

  private applyCall(snap: ScopedUiRead | null, why: string): void {
    this.patchState(this.callPatch(snap, why));
  }

  private stopSyncTimer(): void {
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = null;
  }

  /** Reads ONLY the minimum visible semantic call state from the official Dots view. */
  async syncBridgeState(): Promise<DotsState> {
    if (!this.view || this.view.webContents.isDestroyed()) return this.getState();
    if (this.syncPromise) return this.syncPromise;
    const wc = this.view.webContents;
    const curUrl = wc.getURL();
    const onDotsPage = isDotsPageUrl(curUrl);
    const audible = wc.isCurrentlyAudible();

    if (!onDotsPage) {
      // An in-page move away from /dots leaves the page, and so a call, running. Its controls aren't read there.
      const callState = this.callPatch(null, 'off /dots');
      this.patchState({
        onDotsPage: false,
        // Preserve hydrating while initial navigation to /dots is still in flight (e.g. about:blank -> /dots).
        hydrating: this.state.loading ? this.state.hydrating : false,
        audible,
        dotName: nextDotName(this.state.dotName, null, {
          onDotsPage: false,
          loading: this.state.loading || isOnCall(this.call),
        }),
        ...callState,
      });
      return this.getState();
    }

    const page = this.page;
    if (page.unanswered >= MAX_UNANSWERED_READS) {
      this.applyCall(null, 'page not responding');
      return this.getState();
    }

    const gen = this.readGen;
    const run = (async (): Promise<DotsState> => {
      try {
        const tExec0 = Date.now();
        page.unanswered += 1;
        const answer = wc.executeJavaScript(buildReadScopedStateJs(!this.appliedVisible), false).finally(() => {
          page.unanswered -= 1;
        });
        const snap = (await settleWithin(answer, PAGE_READ_TIMEOUT_MS)) as ScopedUiRead;
        const execMs = Date.now() - tExec0;
        if (execMs >= 60) {
          this.deps.log?.(`sync-bridge-slow execMs=${execMs}`);
        }
        if (gen !== this.readGen) return this.getState();
        this.failedReads = 0;
        const now = Date.now();
        const callState = this.callPatch(snap, 'on /dots', now);
        const callStatus = callState.callStatus;
        const parsedName = parseDotNameFromProfileLabel(snap.profileLabel);

        if (callStatus !== 'unknown' && !this.firstReadyLogged && this.viewCreatedAt > 0) {
          this.firstReadyLogged = true;
          const totalMs = now - this.viewCreatedAt;
          const loadMs = this.firstLoadStoppedAt > 0 ? this.firstLoadStoppedAt - this.viewCreatedAt : -1;
          const hydrateMs = this.firstLoadStoppedAt > 0 ? Math.max(0, now - this.firstLoadStoppedAt) : -1;
          this.deps.log?.(
            `ready status=${callStatus} totalMs=${totalMs} loadMs=${loadMs} hydrateMs=${hydrateMs}`
          );
        }

        this.patchState({
          onDotsPage: true,
          hydrating: callStatus !== 'unknown' ? false : this.state.hydrating,
          audible,
          dotName: nextDotName(this.state.dotName, parsedName, { onDotsPage: true, loading: this.state.loading }),
          ...callState,
        });
      } catch {
        // A failed read (e.g. mid-reload) says nothing about the call. Outside one, a few in a row (or a page that
        // stopped answering) mean the last seen Start call can no longer be offered.
        if (gen === this.readGen) {
          this.failedReads += 1;
          const why = page.unanswered > 0 ? 'read timed out' : 'read failed';
          if (isOnCall(this.call) || page.unanswered > 0 || this.failedReads >= MAX_FAILED_READS) this.applyCall(null, why);
        }
      } finally {
        if (gen === this.readGen) this.syncPromise = null;
      }
      return this.getState();
    })();
    this.syncPromise = run;
    return run;
  }

  /**
   * Executes one of the 3 allowlisted user-initiated call controls ('start' | 'toggle-mute' | 'end')
   * via a scoped MutationObserver that verifies the real official UI transition before reporting success.
   * Fails closed if the control is missing, ambiguous, disabled, or does not visibly change state.
   */
  async dispatchCallAction(rawAction: unknown): Promise<DotsBridgeActionResult> {
    if (!isAllowedDotsCallAction(rawAction)) {
      return {
        ok: false,
        action: 'start',
        reason: 'disallowed',
        message: 'Requested action is not allowlisted.',
        fallbackToOfficial: true,
        state: this.getState(),
      };
    }
    const action: DotsCallAction = rawAction;

    if (this.actionInFlight || this.recovering) {
      return {
        ok: false,
        action,
        reason: 'busy',
        message: this.recovering ? 'Reconnecting to your Dot…' : 'Another call control action is already pending.',
        fallbackToOfficial: false,
        state: this.getState(),
      };
    }

    const view = this.ensureView();
    if (!view || view.webContents.isDestroyed() || !isDotsPageUrl(view.webContents.getURL())) {
      return {
        ok: false,
        action,
        reason: 'not-on-dots',
        message: 'Sign in or open your Dot in the official Dots view first.',
        fallbackToOfficial: true,
        state: this.getState(),
      };
    }

    const sel = ALLOWLISTED_SELECTORS[action];
    const verifyTimeoutMs = action === 'start' ? 10000 : 4000;
    this.actionInFlight = true;
    const tStart = Date.now();
    const page = this.page;
    try {
      const click = view.webContents.executeJavaScript(
        `new Promise((resolve) => {
          // A page that was busy runs this late, after the user was told it failed: then it must not click.
          if (Date.now() > ${tStart + CLICK_EXPIRY_MS}) return resolve({ ok: false, reason: 'expired' });
          ${buildIsVisibleFnJs(!this.appliedVisible)}
          const findVisible = (selector) =>
            Array.from(document.querySelectorAll(selector)).find(isVisible) || null;
          const matches = Array.from(document.querySelectorAll(${JSON.stringify(sel)})).filter(isVisible);
          if (matches.length !== 1) {
            return resolve({ ok: false, reason: matches.length === 0 ? 'not-found' : 'ambiguous', count: matches.length });
          }
          const btn = matches[0];
          if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') {
            return resolve({ ok: false, reason: 'disabled', label: (btn.getAttribute('aria-label') || '').trim() });
          }

          const action = ${JSON.stringify(action)};
          const beforeLabel = (btn.getAttribute('aria-label') || '').trim();
          const beforePressed = btn.getAttribute('aria-pressed');
          const readMuted = (el) => {
            const lbl = (el.getAttribute('aria-label') || '').trim();
            if (/^unmute\\b/i.test(lbl)) return true;
            if (/^mute\\b/i.test(lbl)) return false;
            return el.getAttribute('aria-pressed') === 'true';
          };
          const beforeMuted = action === 'toggle-mute' ? readMuted(btn) : null;

          let settled = false;
          let mo = null;
          let poll = null;
          let timer = null;
          const done = (payload) => {
            if (settled) return;
            settled = true;
            if (mo) mo.disconnect();
            if (poll) clearInterval(poll);
            if (timer) clearTimeout(timer);
            resolve(payload);
          };

          const check = (tClick) => {
            const elapsed = Math.round(performance.now() - tClick);
            if (action === 'toggle-mute') {
              const cur = btn.isConnected && isVisible(btn)
                ? btn
                : findVisible(${JSON.stringify(ALLOWLISTED_SELECTORS['toggle-mute'])});
              if (!cur) return;
              const curMuted = readMuted(cur);
              const curLabel = (cur.getAttribute('aria-label') || '').trim();
              const curPressed = cur.getAttribute('aria-pressed');
              if (curMuted !== beforeMuted || curLabel !== beforeLabel || curPressed !== beforePressed) {
                done({ ok: true, clickToDomMs: elapsed, beforeLabel, afterLabel: curLabel, muted: curMuted });
              }
            } else if (action === 'start') {
              const activeCtrl =
                findVisible(${JSON.stringify(ALLOWLISTED_SELECTORS.end)}) ||
                findVisible(${JSON.stringify(ALLOWLISTED_SELECTORS['toggle-mute'])});
              if (activeCtrl) {
                done({ ok: true, clickToDomMs: elapsed, beforeLabel, afterLabel: (activeCtrl.getAttribute('aria-label') || '').trim() });
              }
            } else if (action === 'end') {
              const stillActive = findVisible(${JSON.stringify(ALLOWLISTED_SELECTORS.end)});
              const startBack = findVisible(${JSON.stringify(ALLOWLISTED_SELECTORS.start)});
              if (!stillActive && startBack) {
                done({ ok: true, clickToDomMs: elapsed, beforeLabel, afterLabel: (startBack.getAttribute('aria-label') || '').trim() });
              }
            }
          };

          const observeTarget = action === 'toggle-mute' ? (btn.parentElement || btn) : (document.body || document.documentElement);
          const tClick = performance.now();
          if (observeTarget) {
            mo = new MutationObserver(() => check(tClick));
            mo.observe(observeTarget, {
              attributes: true,
              attributeFilter: ['aria-label', 'aria-pressed', 'disabled', 'aria-disabled', 'style', 'class', 'hidden', 'aria-hidden'],
              childList: true,
              subtree: true,
            });
          }

          btn.click();
          check(tClick);
          // Fallback poll catches CSS animations/transitions that change computed style without DOM mutations.
          poll = setInterval(() => check(tClick), 50);

          timer = setTimeout(() => {
            done({ ok: false, reason: 'unverified-state', beforeLabel, clickToDomMs: Math.round(performance.now() - tClick) });
          }, ${verifyTimeoutMs});
        })`,
        true
      );
      const res = (await settleWithin(click, CLICK_EXPIRY_MS + verifyTimeoutMs + 500)) as {
        ok: boolean;
        reason?: string;
        count?: number;
        beforeLabel?: string;
        afterLabel?: string;
        muted?: boolean;
        clickToDomMs?: number;
      };

      const bridgeTotalMs = Date.now() - tStart;
      // Commit verified state atomically with matching controls (timer starts ONLY after active call is verified!)
      if (res?.ok && page === this.page) {
        this.dropPendingRead();
        const now = Date.now();
        if (action === 'toggle-mute' && typeof res.muted === 'boolean') {
          this.call = { status: 'active', controlsLost: false };
          this.patchState({ callStatus: 'active', callControlsLost: false, muted: res.muted });
        } else if (action === 'start') {
          const startedAt = this.state.callStartedAt ?? now;
          this.call = { status: 'active', controlsLost: false };
          this.patchState({
            callStatus: 'active',
            callControlsLost: false,
            hydrating: false,
            muted: false,
            callStartedAt: startedAt,
            timerText: formatCallTimer(Math.floor((now - startedAt) / 1000)),
            controls: { canStart: false, canMute: true, canEnd: true },
          });
        } else if (action === 'end') {
          this.call = { status: 'idle', controlsLost: false };
          this.patchState({
            callStatus: 'idle',
            callControlsLost: false,
            hydrating: false,
            muted: false,
            callStartedAt: undefined,
            timerText: '',
            controls: { canStart: true, canMute: false, canEnd: false },
          });
        }
      }
      const freshState = await this.syncBridgeState();

      // Reconcile if the official UI transitioned right around the observer boundary.
      const verifiedByFreshState =
        !res?.ok &&
        ((action === 'start' && freshState.callStatus === 'active') ||
          (action === 'end' && freshState.callStatus === 'idle'));
      const succeeded = Boolean(res?.ok || verifiedByFreshState);

      this.deps.log?.(
        `call-action ${action} ok=${succeeded} reason=${succeeded ? (res?.ok ? 'verified' : 'reconciled') : res?.reason || 'unverified'} domMs=${res?.clickToDomMs ?? -1} totalMs=${bridgeTotalMs}`
      );

      if (!succeeded) {
        return {
          ok: false,
          action,
          reason: res?.reason || 'unverified',
          message:
            res?.reason === 'not-found' || res?.reason === 'ambiguous'
              ? 'Could not uniquely verify that control in the official Dots UI. Click Expand to inspect.'
              : res?.reason === 'disabled'
                ? 'That control is currently disabled in the official Dots UI.'
                : res?.reason === 'expired'
                  ? 'The official Dots page was busy, so nothing was pressed. Try again.'
                  : 'Did not observe the expected state change in the official Dots UI. Click Expand to inspect.',
          fallbackToOfficial: false,
          clickToDomMs: res?.clickToDomMs,
          bridgeTotalMs,
          state: freshState,
        };
      }

      return {
        ok: true,
        action,
        message: `${res?.beforeLabel || action} → ${res?.afterLabel || 'verified'}`,
        fallbackToOfficial: false,
        clickToDomMs: res?.clickToDomMs,
        bridgeTotalMs,
        state: freshState,
      };
    } catch {
      const freshState = await this.syncBridgeState();
      this.deps.log?.(`call-action ${action} ok=false reason=bridge-error totalMs=${Date.now() - tStart}`);
      return {
        ok: false,
        action,
        reason: 'bridge-error',
        message: 'Could not reach the official Dots view. Click Expand to inspect.',
        fallbackToOfficial: false,
        bridgeTotalMs: Date.now() - tStart,
        state: freshState,
      };
    } finally {
      this.actionInFlight = false;
    }
  }

  /**
   * Shows, hides, or resizes the embedded Dots WebContentsView without tearing down active calls.
   * When hidden (`visible = false`), retains non-zero layout bounds so official controls remain
   * laid out & responsive to the narrowly scoped call bridge while invisible and click-through.
   */
  setLayout(
    visible: boolean,
    rawBounds?: unknown,
    opts?: { widgetActive?: boolean }
  ): DotsState {
    const prevWidgetActive = this.widgetActive;
    const prevVisible = this.appliedVisible;
    if (opts && typeof opts.widgetActive === 'boolean') this.widgetActive = opts.widgetActive;

    if (!visible) {
      if (this.widgetActive) {
        const hadView = Boolean(this.view && !this.view.webContents.isDestroyed());
        const view = this.ensureView();
        if (view && !view.webContents.isDestroyed()) {
          const keepW = this.lastBounds.width >= 360 ? this.lastBounds.width : HIDDEN_LAYOUT_BOUNDS.width;
          const keepH = this.lastBounds.height >= 480 ? this.lastBounds.height : HIDDEN_LAYOUT_BOUNDS.height;
          const hiddenBounds: DotsBounds = { x: 0, y: 0, width: keepW, height: keepH };
          if (!boundsEqual(this.appliedBounds, hiddenBounds)) {
            view.setBounds(hiddenBounds);
            this.appliedBounds = hiddenBounds;
          }
          if (this.appliedVisible) {
            view.setVisible(false);
            this.appliedVisible = false;
          }
          if (!hadView || !prevWidgetActive || prevVisible) {
            void this.syncBridgeState();
          }
        }
      } else if (this.view && !this.view.webContents.isDestroyed()) {
        if (this.appliedVisible) {
          this.view.setVisible(false);
          this.appliedVisible = false;
        }
      }
      this.patchState({ visible: false });
      return this.getState();
    }

    const bounds = sanitizeDotsBounds(rawBounds) ?? this.lastBounds;
    if (bounds.width <= 0 || bounds.height <= 0) {
      if (this.view && !this.view.webContents.isDestroyed() && this.appliedVisible) {
        this.view.setVisible(false);
        this.appliedVisible = false;
      }
      this.patchState({ visible: false });
      return this.getState();
    }

    const hadView = Boolean(this.view && !this.view.webContents.isDestroyed());
    const view = this.ensureView();
    if (!view) {
      this.patchState({
        visible: false,
        embedFailed: true,
        errorMessage: 'Main window unavailable for embedded Dots view.',
      });
      return this.getState();
    }

    this.lastBounds = bounds;
    if (!boundsEqual(this.appliedBounds, bounds)) {
      view.setBounds(bounds);
      this.appliedBounds = bounds;
      this.deps.log?.(`layout bounds=${bounds.x},${bounds.y},${bounds.width}x${bounds.height} vis=${this.appliedVisible}`);
    }
    if (!this.appliedVisible) {
      view.setVisible(true);
      this.appliedVisible = true;
      this.deps.log?.(`layout vis=true bounds=${bounds.width}x${bounds.height}`);
    }
    this.patchState({ visible: true });
    if (!hadView || !prevWidgetActive || !prevVisible) {
      void this.syncBridgeState();
    }
    return this.getState();
  }

  focus(): void {
    if (this.view && !this.view.webContents.isDestroyed() && this.state.visible) {
      this.view.webContents.focus();
    }
  }

  navigateHome(): DotsState {
    if (this.pageHung()) {
      this.rebuildView();
      return this.getState();
    }
    const view = this.ensureView();
    if (!view) return this.getState();
    this.cancelReadinessWatch();
    this.patchState({ embedFailed: false, errorMessage: undefined, loading: true, hydrating: true });
    void view.webContents.loadURL(DOTS_URL).catch(() => {});
    return this.getState();
  }

  reload(): DotsState {
    if (!this.view || this.view.webContents.isDestroyed()) {
      return this.navigateHome();
    }
    if (this.pageHung()) {
      this.rebuildView();
      return this.getState();
    }
    this.cancelReadinessWatch();
    this.patchState({ embedFailed: false, errorMessage: undefined, loading: true, hydrating: true });
    if (!this.view.webContents.getURL() || this.view.webContents.getURL() === 'about:blank') {
      void this.view.webContents.loadURL(DOTS_URL).catch(() => {});
    } else {
      this.view.webContents.reload();
    }
    return this.getState();
  }

  /**
   * User-pressed Reconnect. Looks at the page again first and touches nothing if usable controls are there. Otherwise
   * only the isolated Dot view is rebuilt (a reload does nothing on a hung page), in the same signed-in partition.
   * Never starts, ends or unmutes a call, but rebuilding ends one that is still running: unless the page itself shows
   * Start call and is silent, that needs `confirmed`.
   */
  async recover(confirmed: boolean): Promise<DotsRecoverResult> {
    if (this.recovering || this.actionInFlight) return { outcome: 'busy', state: this.getState() };
    this.recovering = true;
    try {
      this.dropPendingRead();
      const { controls } = await this.syncBridgeState();
      if (controls.canStart || controls.canMute || controls.canEnd) {
        this.deps.log?.('recover: controls found, nothing reloaded');
        return { outcome: 'controls-back', state: this.getState() };
      }
      const callEnded = this.call.status === 'idle' && !this.state.audible;
      if (!confirmed && !callEnded && !this.state.embedFailed && this.view) {
        this.deps.log?.('recover: asking first, a call may still be on');
        return { outcome: 'confirm', state: this.getState() };
      }
      this.deps.log?.(`recover: rebuilding the Dot view confirmed=${confirmed} status=${this.call.status}`);
      return { outcome: this.rebuildView() ? 'reset' : 'failed', state: this.getState() };
    } finally {
      this.recovering = false;
    }
  }

  /** Reads of this page went unanswered: loading a URL in it would do nothing either. */
  private pageHung(): boolean {
    return this.page.unanswered > (this.syncPromise ? 1 : 0);
  }

  private rebuildView(): boolean {
    const visible = this.appliedVisible;
    const bounds = this.appliedBounds;
    this.closeView();
    this.patchState({ embedFailed: false, errorMessage: undefined, connectStalled: false });
    const view = this.ensureView();
    if (!view) return false;
    if (bounds) {
      view.setBounds(bounds);
      this.appliedBounds = bounds;
    }
    if (visible) {
      view.setVisible(true);
      this.appliedVisible = true;
    }
    this.deps.onStateChange(this.getState());
    return true;
  }

  goBack(): void {
    if (this.view && !this.view.webContents.isDestroyed() && this.view.webContents.navigationHistory.canGoBack()) {
      this.view.webContents.navigationHistory.goBack();
    }
  }

  goForward(): void {
    if (this.view && !this.view.webContents.isDestroyed() && this.view.webContents.navigationHistory.canGoForward()) {
      this.view.webContents.navigationHistory.goForward();
    }
  }

  /**
   * Managed external browser fallback: focuses an existing Chrome/Edge ChatGPT Dots window if present,
   * otherwise launches Chrome or Edge in chromeless `--app=https://chatgpt.com/dots` mode, falling back
   * to the default system browser if neither is installed.
   */
  async openExternalAppWindow(targetUrl?: string): Promise<DotsFallbackResult> {
    const url = targetUrl && isDotsSafeNavUrl(targetUrl) ? targetUrl : DOTS_URL;
    if (await focusExistingWindowsDotsBrowser()) {
      this.deps.log?.('focused existing external Dots browser window');
      return { ok: true, mode: 'focused' };
    }
    const spec = findExternalAppBrowser(url);
    if (spec && (await spawnDetached(spec.exe, spec.args))) {
      this.deps.log?.(`launched ${spec.browserName} app window for ${safeDotsUrlForLog(url)}`);
      return { ok: true, mode: 'app-window', browser: spec.browserName };
    }
    await shell.openExternal(url);
    this.deps.log?.(`opened default system browser for ${safeDotsUrlForLog(url)}`);
    return { ok: true, mode: 'default-browser' };
  }

  /** Tears down the embedded view cleanly when mainWindow closes or app quits. */
  dispose(): void {
    this.stopSyncTimer();
    this.imageCache.clear();
    this.copyInFlight = false;
    this.widgetActive = false;
    this.closeView();
    this.state = { ...this.state, mounted: false, visible: false, loading: false, hydrating: false, audible: false, onDotsPage: false };
  }

  /** Keeps the attached WebContentsView surface dark across theme changes. */
  syncBackgroundColor(): void {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    try {
      this.view.setBackgroundColor(this.deps.getBackgroundColor?.() || '#0e0a0a');
    } catch {
      // ignore if unsupported
    }
  }

  /** Closes the view and with it any call in it. The partition, and so the sign-in, stays. */
  private closeView(): void {
    const view = this.view;
    this.view = null;
    if (view) {
      try {
        if (this.attachedWindow && !this.attachedWindow.isDestroyed()) {
          this.attachedWindow.contentView.removeChildView(view);
        }
      } catch {
        // ignore
      }
      try {
        if (!view.webContents.isDestroyed()) view.webContents.close();
      } catch {
        // ignore
      }
    }
    this.attachedWindow = null;
    this.appliedVisible = false;
    this.appliedBounds = null;
    this.connectingSince = null;
    this.cancelReadinessWatch();
    this.forgetPage();
    // Not announced: this also runs while the app window is going away.
    this.state = { ...this.state, ...NO_CALL_STATE };
  }

  private patchState(patch: Partial<DotsState>): void {
    const nextControls = patch.controls ? { ...patch.controls } : this.state.controls;
    const next: DotsState = { ...this.state, ...patch, controls: nextControls };
    const changed =
      next.mounted !== this.state.mounted ||
      next.visible !== this.state.visible ||
      next.loading !== this.state.loading ||
      Boolean(next.hydrating) !== Boolean(this.state.hydrating) ||
      next.audible !== this.state.audible ||
      next.onDotsPage !== this.state.onDotsPage ||
      next.dotName !== this.state.dotName ||
      next.callStatus !== this.state.callStatus ||
      Boolean(next.callControlsLost) !== Boolean(this.state.callControlsLost) ||
      next.muted !== this.state.muted ||
      next.timerText !== this.state.timerText ||
      next.callStartedAt !== this.state.callStartedAt ||
      next.controls.canStart !== this.state.controls.canStart ||
      next.controls.canMute !== this.state.controls.canMute ||
      next.controls.canEnd !== this.state.controls.canEnd ||
      next.url !== this.state.url ||
      next.title !== this.state.title ||
      next.canGoBack !== this.state.canGoBack ||
      next.canGoForward !== this.state.canGoForward ||
      next.embedFailed !== this.state.embedFailed ||
      Boolean(next.connectStalled) !== Boolean(this.state.connectStalled) ||
      next.errorMessage !== this.state.errorMessage;
    this.state = next;
    if (changed) {
      this.deps.onStateChange(this.getState());
    }
  }
}
