// Security, permission, popup, bounds, and external app-window fallback checks for ChatGPT Dots.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { deriveDotsCompactPresentation } from '../../shared/dotsUi';
import type { DotsState } from '../../shared/types';
import {
  DOTS_ALLOWED_ORIGIN,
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
  parseCallTimerSeconds,
  parseDotNameFromProfileLabel,
  reconcileCallStartedAt,
  safeDotsUrlForLog,
  sanitizeDotsBounds,
} from '../../electron/dotsPolicy';

describe('Dots isolation constants', () => {
  test('uses dedicated persist:chud-dots partition separate from chudbrowser', () => {
    assert.equal(DOTS_PARTITION, 'persist:chud-dots');
    assert.notEqual(DOTS_PARTITION, 'persist:chudbrowser');
    assert.equal(DOTS_URL, 'https://chatgpt.com/dots');
    assert.equal(DOTS_ALLOWED_ORIGIN, 'https://chatgpt.com');
  });
});

describe('dotsPermissionCheckAllowed', () => {
  test('allows audio media, speaker-selection, clipboard, and notifications on https://chatgpt.com only', () => {
    assert.equal(dotsPermissionCheckAllowed('media', 'https://chatgpt.com', { mediaType: 'audio' }), true);
    assert.equal(
      dotsPermissionCheckAllowed('media', '', { securityOrigin: 'https://chatgpt.com/', mediaType: 'audio' }),
      true
    );
    assert.equal(dotsPermissionCheckAllowed('speaker-selection', 'https://chatgpt.com'), true);
    assert.equal(dotsPermissionCheckAllowed('clipboard-read', 'https://chatgpt.com'), true);
    assert.equal(dotsPermissionCheckAllowed('clipboard-sanitized-write', 'https://chatgpt.com'), true);
    assert.equal(dotsPermissionCheckAllowed('notifications', 'https://chatgpt.com'), true);
  });

  test('denies camera/video, unknown mediaType, geolocation, background-sync, and hardware permissions', () => {
    assert.equal(dotsPermissionCheckAllowed('media', 'https://chatgpt.com', { mediaType: 'video' }), false);
    assert.equal(dotsPermissionCheckAllowed('media', 'https://chatgpt.com', { mediaType: 'unknown' }), false);
    assert.equal(dotsPermissionCheckAllowed('media', 'https://chatgpt.com', {}), false);
    for (const perm of ['geolocation', 'background-sync', 'usb', 'hid', 'serial', 'midi', 'midiSysex', 'pointerLock']) {
      assert.equal(dotsPermissionCheckAllowed(perm, 'https://chatgpt.com'), false, perm);
    }
  });

  test('denies every permission for third-party, insecure, or lookalike origins', () => {
    for (const bad of [
      'http://chatgpt.com',
      'https://player.vimeo.com',
      'https://evil.chatgpt.com',
      'https://chatgpt.com.evil.com',
      'https://accounts.google.com',
      'file:///C:/index.html',
      '',
    ]) {
      assert.equal(dotsPermissionCheckAllowed('media', bad, { mediaType: 'audio' }), false, bad);
      assert.equal(dotsPermissionCheckAllowed('notifications', bad), false, bad);
      assert.equal(dotsPermissionCheckAllowed('speaker-selection', bad), false, bad);
    }
  });
});

describe('dotsPermissionRequestAllowed', () => {
  test('allows audio-only media and speaker-selection on https://chatgpt.com', () => {
    assert.equal(
      dotsPermissionRequestAllowed('media', {
        requestingUrl: 'https://chatgpt.com/dots',
        mediaTypes: ['audio'],
      }),
      true
    );
    assert.equal(
      dotsPermissionRequestAllowed('speaker-selection', { requestingUrl: 'https://chatgpt.com/dots' }),
      true
    );
    assert.equal(
      dotsPermissionRequestAllowed('notifications', { requestingUrl: 'https://chatgpt.com/dots' }),
      true
    );
  });

  test('denies video, mixed audio+video, empty mediaTypes, display-capture, and non-chatgpt origins', () => {
    assert.equal(
      dotsPermissionRequestAllowed('media', {
        requestingUrl: 'https://chatgpt.com/dots',
        mediaTypes: ['video'],
      }),
      false
    );
    assert.equal(
      dotsPermissionRequestAllowed('media', {
        requestingUrl: 'https://chatgpt.com/dots',
        mediaTypes: ['audio', 'video'],
      }),
      false
    );
    assert.equal(
      dotsPermissionRequestAllowed('media', {
        requestingUrl: 'https://chatgpt.com/dots',
        mediaTypes: [],
      }),
      false
    );
    assert.equal(
      dotsPermissionRequestAllowed('display-capture', { requestingUrl: 'https://chatgpt.com/dots' }),
      false
    );
    assert.equal(
      dotsPermissionRequestAllowed('media', {
        requestingUrl: 'https://example.com/',
        mediaTypes: ['audio'],
      }),
      false
    );
  });
});

describe('dotsWindowOpenDecision and URL safety', () => {
  test('allows sandboxed popups only for official auth origins', () => {
    for (const url of [
      'https://chatgpt.com/auth/login',
      'https://auth.openai.com/authorize',
      'https://auth0.openai.com/u/login',
      'https://accounts.google.com/o/oauth2/v2/auth',
      'https://login.microsoftonline.com/common/oauth2/authorize',
      'https://appleid.apple.com/auth/authorize',
    ]) {
      assert.equal(dotsWindowOpenDecision(url), 'popup', url);
    }
  });

  test('routes normal web links to external browser and denies unsafe schemes', () => {
    assert.equal(dotsWindowOpenDecision('https://openai.com/blog'), 'external');
    assert.equal(dotsWindowOpenDecision('https://github.com/openai/codex'), 'external');
    for (const bad of ['file:///C:/Windows/calc.exe', 'javascript:alert(1)', 'data:text/html,hi', '']) {
      assert.equal(dotsWindowOpenDecision(bad), 'deny', bad);
      assert.equal(isDotsSafeNavUrl(bad), false, bad);
    }
  });

  test('safeDotsUrlForLog strips query strings and fragments (no OAuth codes/tokens)', () => {
    assert.equal(
      safeDotsUrlForLog('https://accounts.google.com/o/oauth2/auth?code=secret123&state=xyz#tok=abc'),
      'https://accounts.google.com/o/oauth2/auth'
    );
    assert.equal(safeDotsUrlForLog('not-a-url'), '(invalid-url)');
  });
});

describe('sanitizeDotsBounds', () => {
  test('rounds valid bounds and clamps negative coordinates', () => {
    assert.deepEqual(sanitizeDotsBounds({ x: 292.4, y: 71.6, width: 900.2, height: 640.8 }), {
      x: 292,
      y: 72,
      width: 900,
      height: 641,
    });
    assert.deepEqual(sanitizeDotsBounds({ x: -10, y: -5, width: -2, height: 100 }), {
      x: 0,
      y: 0,
      width: 0,
      height: 100,
    });
  });

  test('rejects invalid or non-finite inputs', () => {
    assert.equal(sanitizeDotsBounds(null), null);
    assert.equal(sanitizeDotsBounds({ x: Number.NaN, y: 0, width: 100, height: 100 }), null);
    assert.equal(sanitizeDotsBounds({ x: 0, y: 0, width: Infinity, height: 100 }), null);
  });
});

describe('findExternalAppBrowser', () => {
  test('prefers Chrome when installed, otherwise falls back to Edge on Windows', () => {
    const chromeExe = path.join('C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');
    const edgeExe = path.join('C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe');

    const withChrome = findExternalAppBrowser(DOTS_URL, {
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
      existsSync: (p) => p === chromeExe || p === edgeExe,
    });
    assert.deepEqual(withChrome, {
      browserName: 'Chrome',
      exe: chromeExe,
      args: ['--app=https://chatgpt.com/dots'],
    });

    const withEdgeOnly = findExternalAppBrowser(DOTS_URL, {
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
      existsSync: (p) => p === edgeExe,
    });
    assert.deepEqual(withEdgeOnly, {
      browserName: 'Edge',
      exe: edgeExe,
      args: ['--app=https://chatgpt.com/dots'],
    });
  });

  test('returns null on non-Windows or when neither browser exists and sanitizes invalid URLs', () => {
    assert.equal(
      findExternalAppBrowser(DOTS_URL, {
        platform: 'linux',
        existsSync: () => true,
      }),
      null
    );
    const edgeExe = path.join('C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    const safeFallback = findExternalAppBrowser('javascript:alert(1)', {
      platform: 'win32',
      env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
      existsSync: (p) => p === edgeExe,
    });
    assert.deepEqual(safeFallback?.args, ['--app=https://chatgpt.com/dots']);
  });
});

describe('Dots UI bridge allowlist and semantic parsers', () => {
  test('isDotsPageUrl matches only https://chatgpt.com/dots and subpaths', () => {
    assert.equal(isDotsPageUrl('https://chatgpt.com/dots'), true);
    assert.equal(isDotsPageUrl('https://chatgpt.com/dots/home'), true);
    assert.equal(isDotsPageUrl('https://chatgpt.com/dots/abc123'), true);
    for (const bad of [
      'https://chatgpt.com/',
      'https://chatgpt.com/auth/login',
      'https://chatgpt.com/dots-evil',
      'https://accounts.google.com/v3/signin',
      'http://chatgpt.com/dots',
      '',
    ]) {
      assert.equal(isDotsPageUrl(bad), false, bad);
    }
  });

  test('isAllowedDotsCallAction permits only start, toggle-mute, and end', () => {
    assert.equal(isAllowedDotsCallAction('start'), true);
    assert.equal(isAllowedDotsCallAction('toggle-mute'), true);
    assert.equal(isAllowedDotsCallAction('end'), true);
    for (const bad of ['click', 'eval', 'send-message', 'email', '', null, 42]) {
      assert.equal(isAllowedDotsCallAction(bad), false);
    }
  });

  test('parseDotNameFromProfileLabel extracts Dot name and ignores generic profile menu', () => {
    assert.equal(parseDotNameFromProfileLabel('Open Raiden’s profile'), 'Raiden');
    assert.equal(parseDotNameFromProfileLabel("Open Raiden's profile"), 'Raiden');
    assert.equal(parseDotNameFromProfileLabel('Open profile menu'), null);
    assert.equal(parseDotNameFromProfileLabel(''), null);
  });

  test('isCallTimerText matches only MM:SS or H:MM:SS', () => {
    assert.equal(isCallTimerText('00:49'), true);
    assert.equal(isCallTimerText('27:18'), true);
    assert.equal(isCallTimerText('1:02:33'), true);
    assert.equal(isCallTimerText('Call ended · 11:30'), false);
    assert.equal(isCallTimerText('hello'), false);
  });

  test('deriveMutedState derives exact muted state from accessible label and aria-pressed', () => {
    assert.equal(deriveMutedState('Unmute microphone', 'true'), true);
    assert.equal(deriveMutedState('Mute microphone', 'false'), false);
    assert.equal(deriveMutedState('Unmute', null), true);
    assert.equal(deriveMutedState('Mute', null), false);
    assert.equal(deriveMutedState('Microphone', 'true'), true);
    assert.equal(deriveMutedState('Microphone', 'false'), false);
    assert.equal(deriveMutedState('Other', null), null);
  });

  test('parseCallTimerSeconds and formatCallTimer handle mm:ss and h:mm:ss cleanly', () => {
    assert.equal(parseCallTimerSeconds('00:00'), 0);
    assert.equal(parseCallTimerSeconds('02:17'), 137);
    assert.equal(parseCallTimerSeconds('27:18'), 1638);
    assert.equal(parseCallTimerSeconds('1:02:03'), 3723);
    assert.equal(parseCallTimerSeconds('02:60'), null);
    assert.equal(parseCallTimerSeconds('not a timer'), null);

    assert.equal(formatCallTimer(0), '00:00');
    assert.equal(formatCallTimer(137), '02:17');
    assert.equal(formatCallTimer(1638), '27:18');
    assert.equal(formatCallTimer(3723), '1:02:03');
    assert.equal(formatCallTimer(-5), '00:00');
  });

  test('reconcileCallStartedAt anchors to official timer and avoids 1s jitter', () => {
    const now = 1_000_000;
    // Initial anchor from official 02:17 (137s)
    const anchored = reconcileCallStartedAt(undefined, '02:17', now);
    assert.equal(anchored, now - 137_000);
    // Within 1s of official timer: keep existing anchor to avoid backwards jitter
    assert.equal(reconcileCallStartedAt(anchored, '02:18', now + 500), anchored);
    // Drift >= 2s: reconcile cleanly to official timer
    assert.equal(reconcileCallStartedAt(anchored, '02:25', now + 1000), now + 1000 - 145_000);
    // No official timer yet: anchor on first verified active call and keep it steady
    assert.equal(reconcileCallStartedAt(undefined, '', now), now);
    assert.equal(reconcileCallStartedAt(now, '', now + 5000), now);
  });
});

describe('hasStoredDotsSession', () => {
  test('detects existing ChatGPT IndexedDB folder without reading cookies or tokens', () => {
    const storagePath = 'C:\\Users\\Test\\AppData\\Roaming\\Chud Code\\Partitions\\chud-dots';
    assert.equal(
      hasStoredDotsSession(storagePath, {
        existsSync: (p) => p.endsWith('IndexedDB'),
        readdirSync: () => ['https_chatgpt.com_0.indexeddb.leveldb'],
      }),
      true
    );
    assert.equal(
      hasStoredDotsSession(storagePath, {
        existsSync: (p) => p.endsWith('IndexedDB'),
        readdirSync: () => ['https_other.example_0.indexeddb.leveldb'],
      }),
      false
    );
    assert.equal(
      hasStoredDotsSession(storagePath, {
        existsSync: () => false,
        readdirSync: () => [],
      }),
      false
    );
    assert.equal(hasStoredDotsSession(null), false);
  });
});

describe('deriveDotsCompactPresentation', () => {
  const baseState = (over: Partial<DotsState> = {}): DotsState => ({
    mounted: false,
    visible: false,
    loading: false,
    hydrating: false,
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
    ...over,
  });

  test('holds one stable Connecting state across unmounted, loading, and SPA hydration without flickering', () => {
    // Frame 0 before ensureView returns
    assert.deepEqual(deriveDotsCompactPresentation(baseState(), null, ''), {
      mode: 'connecting',
      subtitle: 'Connecting…',
      isConnecting: true,
      canStartCall: false,
    });
    // Mounted & loading before did-navigate sets onDotsPage
    assert.equal(
      deriveDotsCompactPresentation(baseState({ mounted: true, loading: true, hydrating: true }), null, '').mode,
      'connecting'
    );
    // did-stop-loading fired on /dots while React SPA is still mounting controls
    assert.equal(
      deriveDotsCompactPresentation(
        baseState({ mounted: true, onDotsPage: true, loading: false, hydrating: true, callStatus: 'unknown' }),
        null,
        ''
      ).mode,
      'connecting'
    );
  });

  test('enables Call immediately once real official Start Call control is confirmed, even if background loading resumes', () => {
    const ready = baseState({
      mounted: true,
      onDotsPage: true,
      loading: false,
      hydrating: false,
      callStatus: 'idle',
      controls: { canStart: true, canMute: false, canEnd: false },
    });
    assert.deepEqual(deriveDotsCompactPresentation(ready, null, ''), {
      mode: 'ready',
      subtitle: 'Ready',
      isConnecting: false,
      canStartCall: true,
    });
    // Clicking Call keeps the ready/calling button state while action is in flight
    assert.equal(deriveDotsCompactPresentation(ready, 'start', '').subtitle, 'Connecting…');
    // Background resource load while already confirmed ready must not flicker back to Connecting
    assert.equal(deriveDotsCompactPresentation({ ...ready, loading: true }, null, '').mode, 'ready');
  });

  test('transitions cleanly to Sign in or Open Official View only after loading & hydration genuinely settle', () => {
    assert.deepEqual(
      deriveDotsCompactPresentation(
        baseState({ mounted: true, onDotsPage: false, loading: false, hydrating: false }),
        null,
        ''
      ),
      {
        mode: 'sign-in',
        subtitle: 'Sign in',
        isConnecting: false,
        canStartCall: false,
      }
    );
    assert.deepEqual(
      deriveDotsCompactPresentation(
        baseState({ mounted: true, onDotsPage: true, loading: false, hydrating: false, callStatus: 'unknown' }),
        null,
        ''
      ),
      {
        mode: 'open-official',
        subtitle: 'Open view',
        isConnecting: false,
        canStartCall: false,
      }
    );
  });

  test('shows active-call mode with verified timer and embed-failed mode cleanly', () => {
    const active = baseState({
      mounted: true,
      onDotsPage: true,
      callStatus: 'active',
      callStartedAt: 1000,
      controls: { canStart: false, canMute: true, canEnd: true },
    });
    assert.deepEqual(deriveDotsCompactPresentation(active, null, '01:23'), {
      mode: 'active-call',
      subtitle: '01:23',
      isConnecting: false,
      canStartCall: false,
    });
    assert.equal(deriveDotsCompactPresentation(baseState({ embedFailed: true }), null, '').mode, 'embed-failed');
  });
});
