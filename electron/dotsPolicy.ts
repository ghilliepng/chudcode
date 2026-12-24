/**
 * Pure security, permission, navigation, and external-browser fallback policy for ChatGPT Dots.
 * Kept free of Electron imports so every invariant can be unit-tested directly.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DotsCallStatus } from '../shared/types';

export const DOTS_URL = 'https://chatgpt.com/dots';
export const DOTS_PARTITION = 'persist:chud-dots';
export const DOTS_ALLOWED_ORIGIN = 'https://chatgpt.com';

/** Official auth origins permitted to open a sandboxed popup sharing persist:chud-dots. */
export const DOTS_AUTH_POPUP_ORIGINS: ReadonlySet<string> = new Set([
  'https://chatgpt.com',
  'https://auth.openai.com',
  'https://auth0.openai.com',
  'https://accounts.google.com',
  'https://login.microsoftonline.com',
  'https://login.live.com',
  'https://appleid.apple.com',
]);

const DOTS_ALLOWED_NON_MEDIA_PERMS: ReadonlySet<string> = new Set([
  'speaker-selection',
  'clipboard-read',
  'clipboard-sanitized-write',
  'notifications',
]);

export function originOf(raw: string | undefined): string {
  if (!raw) return '';
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
}

export function isDotsAllowedOrigin(raw: string | undefined): boolean {
  return originOf(raw) === DOTS_ALLOWED_ORIGIN;
}

/** True only on https://chatgpt.com/dots (and subpaths); never on login/OAuth/other pages. */
export function isDotsPageUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw.trim());
    return u.origin === DOTS_ALLOWED_ORIGIN && (u.pathname === '/dots' || u.pathname.startsWith('/dots/'));
  } catch {
    return false;
  }
}

export const ALLOWED_DOTS_CALL_ACTIONS = new Set(['start', 'toggle-mute', 'end'] as const);

export function isAllowedDotsCallAction(value: unknown): value is 'start' | 'toggle-mute' | 'end' {
  return typeof value === 'string' && (ALLOWED_DOTS_CALL_ACTIONS as ReadonlySet<string>).has(value);
}

/** Extracts the Dot name from an accessible profile label like "Open Nova’s profile". */
export function parseDotNameFromProfileLabel(label: string | undefined): string | null {
  if (!label) return null;
  const m = /^Open\s+(.+?)['’]s\s+profile$/i.exec(label.trim());
  // Page text: drop control and direction-override characters before it is shown elsewhere in the app.
  const name = m?.[1]?.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, '').trim();
  return name && name.length <= 40 ? name : null;
}

/**
 * The Dot name to show after a state read. A read without a visible profile keeps the known name;
 * settling away from /dots (signed out, switching account) forgets it, so one account's Dot is never
 * shown for another.
 */
export function nextDotName(prev: string, parsed: string | null, at: { onDotsPage: boolean; loading: boolean }): string {
  if (at.onDotsPage) return parsed || prev;
  return at.loading ? prev : '';
}

/** Strictly matches call timer readouts (MM:SS or H:MM:SS) so prose is never misread as a timer. */
export function isCallTimerText(raw: string | undefined): boolean {
  return typeof raw === 'string' && /^\d{1,2}:\d{2}(?::\d{2})?$/.test(raw.trim());
}

/** Parses MM:SS or H:MM:SS into elapsed seconds, or null if invalid. */
export function parseCallTimerSeconds(raw: string | undefined): number | null {
  if (!isCallTimerText(raw)) return null;
  const parts = raw!.trim().split(':').map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0)) return null;
  if (parts.length === 2) {
    const [m, s] = parts;
    return s < 60 ? m * 60 + s : null;
  }
  if (parts.length === 3) {
    const [h, m, s] = parts;
    return m < 60 && s < 60 ? h * 3600 + m * 60 + s : null;
  }
  return null;
}

/** Formats elapsed seconds as zero-padded mm:ss (or h:mm:ss past 1 hour). */
export function formatCallTimer(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}

/**
 * Anchors or reconciles the verified call's start timestamp against the official Dots timer when present.
 * Only called after callStatus === 'active' is verified in the official UI.
 */
export function reconcileCallStartedAt(
  prevStartedAt: number | undefined,
  officialTimerText: string | undefined,
  nowMs: number
): number {
  const officialSec = parseCallTimerSeconds(officialTimerText);
  if (officialSec !== null) {
    const officialStart = nowMs - officialSec * 1000;
    if (prevStartedAt === undefined) return officialStart;
    const localSec = Math.max(0, (nowMs - prevStartedAt) / 1000);
    // Avoid 1-second tick jitter while staying reconciled with the official timer.
    return Math.abs(localSec - officialSec) >= 2 ? officialStart : prevStartedAt;
  }
  return prevStartedAt !== undefined ? prevStartedAt : nowMs;
}

/** How long a confirmed call survives reads that show no usable call control. */
export const CALL_CONTROLS_GRACE_MS = 5000;
/** How long Start call must stay visible (with no call control) before a confirmed call counts as ended. */
export const CALL_IDLE_CONFIRM_MS = 800;

/** A page read or click with no answer by then counts as failed; Electron never settles one whose page went away. */
export const PAGE_READ_TIMEOUT_MS = 4000;
/** A click script that only gets to run this long after the user's click (busy page) must not click any more. */
export const CLICK_EXPIRY_MS = 2500;
/** Loading or waiting for controls longer than this is offered a way out instead of an endless "Connecting…". */
export const CONNECT_STALL_MS = 25_000;

/** Rejects when `promise` has not settled in time. The promise itself can't be cancelled; its late result is ignored. */
export function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export interface DotsCallTrack {
  status: DotsCallStatus;
  /** See DotsState.callControlsLost. */
  controlsLost: boolean;
  /** When usable call controls were first missed, or Start call first seen, during a confirmed call. */
  missingSince?: number;
  idleSince?: number;
}

export const NO_CALL: DotsCallTrack = { status: 'unknown', controlsLost: false };

/** Visible controls of each kind in one read, and whether mute or hang-up can be operated. null = the page couldn't be read. */
export interface DotsCallRead {
  start: number;
  mute: number;
  end: number;
  usable: boolean;
}

export function isOnCall(track: DotsCallTrack): boolean {
  return track.status === 'active' || track.controlsLost;
}

/**
 * Next call state after a read of the official page. Only real controls start or end a call here:
 * a missing button is not evidence that a confirmed call ended, and it never makes a call look active.
 */
export function nextCallTrack(prev: DotsCallTrack, read: DotsCallRead | null, nowMs: number): DotsCallTrack {
  const onCall = isOnCall(prev);
  // Several matching hang-up buttons still prove a call, though none of them may be clicked.
  // Several mute buttons only do so during a call that was already confirmed.
  const callVisible = read !== null && (read.end > 0 || read.mute === 1 || (onCall && read.mute > 0));

  if (!callVisible && read !== null && read.start > 0) {
    if (!onCall) return { status: 'idle', controlsLost: false };
    const idleSince = prev.idleSince ?? nowMs;
    return nowMs - idleSince >= CALL_IDLE_CONFIRM_MS
      ? { status: 'idle', controlsLost: false }
      : { ...prev, idleSince };
  }
  if (callVisible && read?.usable) return { status: 'active', controlsLost: false };
  if (!callVisible && !onCall) return NO_CALL;

  const missingSince = prev.missingSince ?? nowMs;
  const controlsLost = prev.controlsLost || nowMs - missingSince >= CALL_CONTROLS_GRACE_MS;
  return { status: callVisible || !controlsLost ? 'active' : 'unknown', controlsLost, missingSince };
}

/** Derives muted boolean from the real verified mute/unmute button's accessible label & aria-pressed. */
export function deriveMutedState(label: string | undefined, ariaPressed: string | null | undefined): boolean | null {
  const clean = (label || '').trim();
  if (/^unmute\b/i.test(clean)) return true;
  if (/^mute\b/i.test(clean)) return false;
  if (ariaPressed === 'true') return true;
  if (ariaPressed === 'false') return false;
  return null;
}

export function isDotsSafeNavUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Strips query string and hash so OAuth codes/tokens never appear in logs. */
export function safeDotsUrlForLog(raw: string | undefined): string {
  if (!raw) return '(empty)';
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '(invalid-url)';
  }
}

export interface DotsPermissionCheckDetails {
  securityOrigin?: string;
  mediaType?: 'video' | 'audio' | 'unknown' | string;
}

export function dotsPermissionCheckAllowed(
  permission: string,
  requestingOrigin: string | undefined,
  details?: DotsPermissionCheckDetails
): boolean {
  const origin = originOf(requestingOrigin) || originOf(details?.securityOrigin);
  if (origin !== DOTS_ALLOWED_ORIGIN) return false;
  if (permission === 'media') {
    return details?.mediaType === 'audio';
  }
  return DOTS_ALLOWED_NON_MEDIA_PERMS.has(permission);
}

export interface DotsPermissionRequestDetails {
  requestingUrl?: string;
  securityOrigin?: string;
  mediaTypes?: readonly string[];
}

export function dotsPermissionRequestAllowed(
  permission: string,
  details?: DotsPermissionRequestDetails
): boolean {
  const origin = originOf(details?.requestingUrl) || originOf(details?.securityOrigin);
  if (origin !== DOTS_ALLOWED_ORIGIN) return false;
  if (permission === 'media') {
    const types = details?.mediaTypes;
    return Array.isArray(types) && types.length > 0 && types.every((t) => t === 'audio');
  }
  return DOTS_ALLOWED_NON_MEDIA_PERMS.has(permission);
}

export type DotsWindowOpenAction = 'popup' | 'external' | 'deny';

export function dotsWindowOpenDecision(rawUrl: string | undefined): DotsWindowOpenAction {
  if (!isDotsSafeNavUrl(rawUrl)) return 'deny';
  const origin = originOf(rawUrl);
  if (DOTS_AUTH_POPUP_ORIGINS.has(origin)) return 'popup';
  return 'external';
}

export interface DotsBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function sanitizeDotsBounds(raw: unknown): DotsBounds | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  const x = Number(b.x);
  const y = Number(b.y);
  const width = Number(b.width);
  const height = Number(b.height);
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return null;
  return {
    x: Math.max(0, Math.round(x)),
    y: Math.max(0, Math.round(y)),
    width: Math.max(0, Math.round(width)),
    height: Math.max(0, Math.round(height)),
  };
}

export interface ExternalAppBrowserSpec {
  browserName: 'Chrome' | 'Edge';
  exe: string;
  args: string[];
}

export interface HasStoredDotsSessionDeps {
  existsSync?: (p: string) => boolean;
  readdirSync?: (p: string) => string[];
}

/**
 * Checks whether the isolated `persist:chud-dots` partition already has ChatGPT site storage on disk
 * (directory-name check only — never reads cookies, tokens, or database contents).
 * Used to decide whether to safely prewarm the isolated Dots view in the background.
 */
export function hasStoredDotsSession(
  storagePath: string | null | undefined,
  deps: HasStoredDotsSessionDeps = {}
): boolean {
  if (!storagePath) return false;
  const exists = deps.existsSync ?? fs.existsSync;
  const readdir = deps.readdirSync ?? ((p: string) => fs.readdirSync(p));
  const idbDir = path.join(storagePath, 'IndexedDB');
  if (!exists(idbDir)) return false;
  try {
    return readdir(idbDir).some((entry) => /chatgpt\.com/i.test(entry));
  } catch {
    return false;
  }
}

export interface FindExternalBrowserDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
}

/**
 * Finds a real installed Chromium browser (Chrome or Edge) on Windows to open https://chatgpt.com/dots
 * in chromeless `--app=` mode as a clean fallback when embedded view sign-in or loading fails.
 */
export function findExternalAppBrowser(
  url = DOTS_URL,
  deps: FindExternalBrowserDeps = {}
): ExternalAppBrowserSpec | null {
  const safeUrl = isDotsSafeNavUrl(url) ? url : DOTS_URL;
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return null;

  const env = deps.env ?? process.env;
  const exists = deps.existsSync ?? fs.existsSync;
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = env.LOCALAPPDATA || '';

  const candidates: Array<{ browserName: 'Chrome' | 'Edge'; exe: string }> = [
    { browserName: 'Chrome', exe: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { browserName: 'Chrome', exe: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    ...(local
      ? [{ browserName: 'Chrome' as const, exe: path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') }]
      : []),
    { browserName: 'Edge', exe: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { browserName: 'Edge', exe: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    ...(local
      ? [{ browserName: 'Edge' as const, exe: path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe') }]
      : []),
  ];

  for (const cand of candidates) {
    if (cand.exe && exists(cand.exe)) {
      return {
        browserName: cand.browserName,
        exe: cand.exe,
        args: [`--app=${safeUrl}`],
      };
    }
  }
  return null;
}
