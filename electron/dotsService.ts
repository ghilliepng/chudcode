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
  BrowserWindow,
  WebContentsView,
  session as electronSession,
  shell,
  type Session as ElectronSession,
} from 'electron';
import {
  DOTS_PARTITION,
  DOTS_URL,
  deriveMutedState,
  dotsPermissionCheckAllowed,
  dotsPermissionRequestAllowed,
  dotsWindowOpenDecision,
  findExternalAppBrowser,
  formatCallTimer,
  isAllowedDotsCallAction,
  isCallTimerText,
  isDotsPageUrl,
  isDotsSafeNavUrl,
  parseDotNameFromProfileLabel,
  reconcileCallStartedAt,
  safeDotsUrlForLog,
  sanitizeDotsBounds,
  type DotsBounds,
} from './dotsPolicy';
import type {
  DotsBridgeActionResult,
  DotsCallAction,
  DotsCallStatus,
  DotsFallbackResult,
  DotsState,
} from '../shared/types';

export interface DotsServiceDeps {
  getMainWindow: () => BrowserWindow | null;
  onStateChange: (state: DotsState) => void;
  log?: (msg: string) => void;
}

/** Hidden layout size kept when the view is invisible so official Dots controls stay responsive & uncollapsed. */
const HIDDEN_LAYOUT_BOUNDS: DotsBounds = { x: 0, y: 0, width: 460, height: 680 };

const ALLOWLISTED_SELECTORS: Record<DotsCallAction, string> = {
  start: 'button[aria-label="Start call"], button[aria-label="Call"], button[aria-label="Voice call"]',
  'toggle-mute':
    'button[aria-label="Mute microphone"], button[aria-label="Unmute microphone"], button[aria-label="Mute"], button[aria-label="Unmute"]',
  end: 'button[aria-label="Hang up"], button[aria-label="End call"], button[aria-label="Leave call"]',
};

/**
 * Tightly scoped read-only accessibility observer script.
 * Queries ONLY the allowlisted call control aria-labels, the timer inside the call controls header,
 * and the Dot's profile label ("Open <Name>’s profile"). Never reads chat history, message text,
 * inputs, cookies, or storage, and never screenshots/crops the page.
 */
const READ_SCOPED_STATE_JS = `(() => {
  const isVisible = (el) => {
    if (!el) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4;
  };
  const info = (el) => ({
    label: (el.getAttribute('aria-label') || el.textContent || '').trim(),
    ariaPressed: el.getAttribute('aria-pressed'),
    disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
  });
  const pickUnique = (sel) => {
    const list = Array.from(document.querySelectorAll(sel)).filter(isVisible);
    return { count: list.length, el: list.length === 1 ? list[0] : null };
  };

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
  };
})()`;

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
}

export class DotsService {
  private view: WebContentsView | null = null;
  private attachedWindow: BrowserWindow | null = null;
  private sessionConfigured = false;
  private lastBounds: DotsBounds = { ...HIDDEN_LAYOUT_BOUNDS };
  private widgetActive = false;
  private actionInFlight = false;
  private syncTimer: NodeJS.Timeout | null = null;
  private syncInFlight = false;
  private state: DotsState = {
    mounted: false,
    visible: false,
    loading: false,
    audible: false,
    onDotsPage: false,
    dotName: 'Raiden',
    callStatus: 'unknown',
    muted: false,
    timerText: '',
    controls: { canStart: false, canMute: false, canEnd: false },
    url: DOTS_URL,
    title: 'Raiden · ChatGPT Dots',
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

  /** Creates and attaches the isolated WebContentsView lazily on first open. */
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

    win.contentView.addChildView(view);
    this.attachedWindow = win;
    this.view = view;
    view.setVisible(false);
    view.setBounds({ ...HIDDEN_LAYOUT_BOUNDS });

    const wc = view.webContents;
    this.deps.log?.(`created isolated WebContentsView id=${wc.id} type=${wc.getType()} partition=${DOTS_PARTITION}`);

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

    const syncNav = () => {
      if (!this.view || this.view.webContents.isDestroyed()) return;
      const curUrl = wc.getURL() || this.state.url;
      const curTitle = wc.getTitle() || 'Raiden · ChatGPT Dots';
      this.patchState({
        url: curUrl,
        title: curTitle,
        onDotsPage: isDotsPageUrl(curUrl),
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      });
    };

    wc.on('did-start-loading', () => this.patchState({ loading: true }));
    wc.on('did-stop-loading', () => {
      this.patchState({ loading: false });
      syncNav();
      void this.syncBridgeState();
    });
    wc.on('did-navigate', (_e, _url, httpResponseCode) => {
      if (httpResponseCode >= 200 && httpResponseCode < 400) {
        this.patchState({ embedFailed: false, errorMessage: undefined });
      }
      syncNav();
    });
    wc.on('did-navigate-in-page', () => {
      syncNav();
      void this.syncBridgeState();
    });
    wc.on('page-title-updated', () => syncNav());
    wc.on('audio-state-changed', (event) => {
      this.patchState({ audible: Boolean(event.audible) });
      void this.syncBridgeState();
    });

    wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      this.deps.log?.(`main-frame load failed code=${errorCode} desc=${errorDescription} url=${safeDotsUrlForLog(validatedURL)}`);
      this.patchState({
        loading: false,
        embedFailed: true,
        errorMessage: `Could not load ChatGPT Dots (${errorDescription || `error ${errorCode}`}).`,
      });
    });

    wc.on('render-process-gone', (_e, details) => {
      if (details.reason === 'clean-exit') return;
      this.deps.log?.(`render-process-gone reason=${details.reason} exitCode=${details.exitCode}`);
      this.patchState({
        loading: false,
        audible: false,
        callStatus: 'unknown',
        callStartedAt: undefined,
        timerText: '',
        embedFailed: true,
        errorMessage: `Embedded Dots view stopped (${details.reason}).`,
      });
    });

    this.patchState({ mounted: true, loading: true, embedFailed: false, errorMessage: undefined });
    void wc.loadURL(DOTS_URL).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.log?.(`loadURL error: ${msg}`);
    });
    this.ensureSyncTimer();
    return view;
  }

  private ensureSyncTimer(): void {
    if (!this.syncTimer) {
      this.syncTimer = setInterval(() => {
        if (!this.view || this.view.webContents.isDestroyed()) return;
        if (this.actionInFlight) return;
        if (this.widgetActive || this.state.callStatus === 'active' || this.state.audible) {
          void this.syncBridgeState();
        }
      }, 1000);
    }
  }

  private stopSyncTimer(): void {
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = null;
  }

  /** Reads ONLY the minimum visible semantic call state from the official Dots view. */
  async syncBridgeState(): Promise<DotsState> {
    if (!this.view || this.view.webContents.isDestroyed()) return this.getState();
    if (this.syncInFlight) return this.getState();
    const wc = this.view.webContents;
    const curUrl = wc.getURL();
    const onDotsPage = isDotsPageUrl(curUrl);
    const audible = wc.isCurrentlyAudible();

    if (!onDotsPage) {
      this.patchState({
        onDotsPage: false,
        audible,
        callStatus: 'unknown',
        muted: false,
        timerText: '',
        callStartedAt: undefined,
        controls: { canStart: false, canMute: false, canEnd: false },
      });
      return this.getState();
    }

    this.syncInFlight = true;
    try {
      const snap = (await wc.executeJavaScript(READ_SCOPED_STATE_JS, false)) as ScopedUiRead;
      const now = Date.now();
      let callStatus: DotsCallStatus = 'unknown';
      let muted = this.state.muted;
      if (snap.end.found || snap.mute.found) {
        callStatus = 'active';
        const derivedMuted = snap.mute.found ? deriveMutedState(snap.mute.label, snap.mute.ariaPressed) : null;
        if (derivedMuted !== null) muted = derivedMuted;
      } else if (snap.start.found) {
        callStatus = 'idle';
        muted = false;
      }

      const parsedName = parseDotNameFromProfileLabel(snap.profileLabel);
      const officialTimer = isCallTimerText(snap.timerText) ? snap.timerText.trim() : '';
      const callStartedAt =
        callStatus === 'active'
          ? reconcileCallStartedAt(this.state.callStartedAt, officialTimer || undefined, now)
          : undefined;
      const timerText =
        callStatus === 'active'
          ? officialTimer || formatCallTimer(Math.floor((now - (callStartedAt ?? now)) / 1000))
          : '';

      this.patchState({
        onDotsPage: true,
        audible,
        dotName: parsedName || this.state.dotName,
        callStatus,
        muted,
        timerText,
        callStartedAt,
        controls: {
          canStart: snap.start.found && !snap.start.disabled,
          canMute: snap.mute.found && !snap.mute.disabled,
          canEnd: snap.end.found && !snap.end.disabled,
        },
      });
    } catch {
      // ignore transient page reload errors
    } finally {
      this.syncInFlight = false;
    }
    return this.getState();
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

    if (this.actionInFlight) {
      return {
        ok: false,
        action,
        reason: 'busy',
        message: 'Another call control action is already pending.',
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
        message: 'Sign in or open Raiden in the official Dots view first.',
        fallbackToOfficial: true,
        state: this.getState(),
      };
    }

    const sel = ALLOWLISTED_SELECTORS[action];
    this.actionInFlight = true;
    const tStart = Date.now();
    try {
      const res = (await view.webContents.executeJavaScript(
        `new Promise((resolve) => {
          const isVisible = (el) => {
            if (!el) return false;
            const s = getComputedStyle(el);
            if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 4 && r.height > 4;
          };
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
          let timer = null;
          const done = (payload) => {
            if (settled) return;
            settled = true;
            if (mo) mo.disconnect();
            if (timer) clearTimeout(timer);
            resolve(payload);
          };

          const check = (tClick) => {
            const elapsed = Math.round(performance.now() - tClick);
            if (action === 'toggle-mute') {
              const cur = btn.isConnected
                ? btn
                : Array.from(document.querySelectorAll(${JSON.stringify(ALLOWLISTED_SELECTORS['toggle-mute'])})).find(isVisible);
              if (!cur) return;
              const curMuted = readMuted(cur);
              const curLabel = (cur.getAttribute('aria-label') || '').trim();
              const curPressed = cur.getAttribute('aria-pressed');
              if (curMuted !== beforeMuted || curLabel !== beforeLabel || curPressed !== beforePressed) {
                done({ ok: true, clickToDomMs: elapsed, beforeLabel, afterLabel: curLabel, muted: curMuted });
              }
            } else if (action === 'start') {
              const activeCtrl =
                document.querySelector(${JSON.stringify(ALLOWLISTED_SELECTORS.end)}) ||
                document.querySelector(${JSON.stringify(ALLOWLISTED_SELECTORS['toggle-mute'])});
              if (activeCtrl && isVisible(activeCtrl)) {
                done({ ok: true, clickToDomMs: elapsed, beforeLabel, afterLabel: (activeCtrl.getAttribute('aria-label') || '').trim() });
              }
            } else if (action === 'end') {
              const stillActive = document.querySelector(${JSON.stringify(ALLOWLISTED_SELECTORS.end)});
              const startBack = document.querySelector(${JSON.stringify(ALLOWLISTED_SELECTORS.start)});
              if ((!stillActive || !isVisible(stillActive)) && startBack && isVisible(startBack)) {
                done({ ok: true, clickToDomMs: elapsed, beforeLabel, afterLabel: (startBack.getAttribute('aria-label') || '').trim() });
              }
            }
          };

          const observeTarget = action === 'toggle-mute' ? (btn.parentElement || btn) : document.body;
          const tClick = performance.now();
          mo = new MutationObserver(() => check(tClick));
          mo.observe(observeTarget, {
            attributes: true,
            attributeFilter: ['aria-label', 'aria-pressed', 'disabled', 'aria-disabled'],
            childList: true,
            subtree: true,
          });

          btn.click();
          check(tClick);

          timer = setTimeout(() => {
            done({ ok: false, reason: 'unverified-state', beforeLabel, clickToDomMs: Math.round(performance.now() - tClick) });
          }, 4000);
        })`,
        true
      )) as {
        ok: boolean;
        reason?: string;
        count?: number;
        beforeLabel?: string;
        afterLabel?: string;
        muted?: boolean;
        clickToDomMs?: number;
      };

      const bridgeTotalMs = Date.now() - tStart;
      // Commit verified state immediately (timer starts ONLY after active call is verified!)
      if (res?.ok) {
        const now = Date.now();
        if (action === 'toggle-mute' && typeof res.muted === 'boolean') {
          this.patchState({ callStatus: 'active', muted: res.muted });
        } else if (action === 'start') {
          const startedAt = this.state.callStartedAt ?? now;
          this.patchState({
            callStatus: 'active',
            muted: false,
            callStartedAt: startedAt,
            timerText: formatCallTimer(Math.floor((now - startedAt) / 1000)),
          });
        } else if (action === 'end') {
          this.patchState({
            callStatus: 'idle',
            muted: false,
            callStartedAt: undefined,
            timerText: '',
          });
        }
      }
      const freshState = await this.syncBridgeState();

      this.deps.log?.(
        `call-action ${action} ok=${Boolean(res?.ok)} reason=${res?.reason || 'verified'} domMs=${res?.clickToDomMs ?? -1} totalMs=${bridgeTotalMs}`
      );

      if (!res || !res.ok) {
        return {
          ok: false,
          action,
          reason: res?.reason || 'unverified',
          message:
            res?.reason === 'not-found' || res?.reason === 'ambiguous'
              ? 'Could not uniquely verify that control in the official Dots UI — opening the official view.'
              : res?.reason === 'disabled'
                ? 'That control is currently disabled in the official Dots UI.'
                : 'Did not observe the expected state change in the official Dots UI — opening the official view.',
          fallbackToOfficial: true,
          clickToDomMs: res?.clickToDomMs,
          bridgeTotalMs,
          state: freshState,
        };
      }

      return {
        ok: true,
        action,
        message: `${res.beforeLabel || action} → ${res.afterLabel || 'verified'}`,
        fallbackToOfficial: false,
        clickToDomMs: res.clickToDomMs,
        bridgeTotalMs,
        state: freshState,
      };
    } catch {
      const freshState = await this.syncBridgeState();
      return {
        ok: false,
        action,
        reason: 'bridge-error',
        message: 'Could not reach the official Dots view — opening it directly.',
        fallbackToOfficial: true,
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
    if (opts && typeof opts.widgetActive === 'boolean') this.widgetActive = opts.widgetActive;

    if (!visible) {
      if (this.widgetActive) {
        const view = this.ensureView();
        if (view && !view.webContents.isDestroyed()) {
          view.setVisible(false);
          const keepW = this.lastBounds.width >= 360 ? this.lastBounds.width : HIDDEN_LAYOUT_BOUNDS.width;
          const keepH = this.lastBounds.height >= 480 ? this.lastBounds.height : HIDDEN_LAYOUT_BOUNDS.height;
          view.setBounds({ x: 0, y: 0, width: keepW, height: keepH });
          void this.syncBridgeState();
        }
      } else if (this.view && !this.view.webContents.isDestroyed()) {
        this.view.setVisible(false);
      }
      this.patchState({ visible: false });
      return this.getState();
    }

    const bounds = sanitizeDotsBounds(rawBounds) ?? this.lastBounds;
    if (bounds.width <= 0 || bounds.height <= 0) {
      if (this.view && !this.view.webContents.isDestroyed()) {
        this.view.setVisible(false);
      }
      this.patchState({ visible: false });
      return this.getState();
    }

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
    view.setBounds(bounds);
    view.setVisible(true);
    this.patchState({ visible: true });
    void this.syncBridgeState();
    return this.getState();
  }

  focus(): void {
    if (this.view && !this.view.webContents.isDestroyed() && this.state.visible) {
      this.view.webContents.focus();
    }
  }

  navigateHome(): DotsState {
    const view = this.ensureView();
    if (!view) return this.getState();
    this.patchState({ embedFailed: false, errorMessage: undefined, loading: true });
    void view.webContents.loadURL(DOTS_URL).catch(() => {});
    return this.getState();
  }

  reload(): DotsState {
    if (!this.view || this.view.webContents.isDestroyed()) {
      return this.navigateHome();
    }
    this.patchState({ embedFailed: false, errorMessage: undefined, loading: true });
    if (!this.view.webContents.getURL() || this.view.webContents.getURL() === 'about:blank') {
      void this.view.webContents.loadURL(DOTS_URL).catch(() => {});
    } else {
      this.view.webContents.reload();
    }
    return this.getState();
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
    this.widgetActive = false;
    if (this.view) {
      try {
        if (this.attachedWindow && !this.attachedWindow.isDestroyed()) {
          this.attachedWindow.contentView.removeChildView(this.view);
        }
      } catch {
        // ignore
      }
      try {
        if (!this.view.webContents.isDestroyed()) {
          this.view.webContents.close();
        }
      } catch {
        // ignore
      }
    }
    this.view = null;
    this.attachedWindow = null;
    this.state = {
      ...this.state,
      mounted: false,
      visible: false,
      loading: false,
      audible: false,
      onDotsPage: false,
      callStatus: 'unknown',
      muted: false,
      timerText: '',
      callStartedAt: undefined,
      controls: { canStart: false, canMute: false, canEnd: false },
    };
  }

  private patchState(patch: Partial<DotsState>): void {
    const nextControls = patch.controls ? { ...patch.controls } : this.state.controls;
    const next: DotsState = { ...this.state, ...patch, controls: nextControls };
    const changed =
      next.mounted !== this.state.mounted ||
      next.visible !== this.state.visible ||
      next.loading !== this.state.loading ||
      next.audible !== this.state.audible ||
      next.onDotsPage !== this.state.onDotsPage ||
      next.dotName !== this.state.dotName ||
      next.callStatus !== this.state.callStatus ||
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
      next.errorMessage !== this.state.errorMessage;
    this.state = next;
    if (changed) {
      this.deps.onStateChange(this.getState());
    }
  }
}
