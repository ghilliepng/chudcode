import { DEFAULT_SETTINGS, THEME_PRESETS } from '../../shared/pricing';
import { deriveDashboardTokens } from './dashboardTheme';
import type {
  AppSettings,
  BackdropStyle,
  CustomThemeColors,
  SessionContextBreakdown,
  ThemePresetId,
  UsageAnalyticsResponse,
} from '../../shared/types';

const APPEARANCE_KEY = 'chudcode:startup:appearance:v1';
const USAGE_KEY = 'chudcode:startup:usage:v1';
const CONTEXT_KEY = 'chudcode:startup:context:v1';

export interface CachedAppearance {
  themePreset: ThemePresetId;
  customTheme: CustomThemeColors;
  backdropStyle: BackdropStyle;
  wallpaperPath?: string;
  wallpaperUrl?: string | null;
  wallpaperOpacity: number;
  glassBlur: number;
  glassDarkness: number;
  sidebarMode?: 'threads' | 'projects';
}

interface CachedUsagePayload {
  cachedAt: number;
  data: UsageAnalyticsResponse;
}

interface CachedContextPayload {
  sessionId: string | null;
  data: SessionContextBreakdown;
}

export function applyThemeCssVars(
  themePreset: ThemePresetId,
  customTheme: CustomThemeColors,
  glassBlur: number,
  glassDarkness: number
): void {
  const colors =
    themePreset === 'custom'
      ? customTheme
      : THEME_PRESETS[themePreset]?.colors || THEME_PRESETS['midnight-cockpit'].colors;
  const root = document.documentElement;
  root.style.setProperty('--accent', colors.accent);
  root.style.setProperty('--accent-secondary', colors.accentSecondary);
  root.style.setProperty('--bg-base', colors.bgBase);
  root.style.setProperty('--sidebar-bg', colors.sidebarBg);
  root.style.setProperty('--surface-bg', colors.surfaceBg);
  root.style.setProperty('--text-primary', colors.textPrimary);
  for (const [name, value] of Object.entries(deriveDashboardTokens(colors))) {
    root.style.setProperty(name, value);
  }
  root.style.setProperty('--glass-blur', `${glassBlur}px`);
  root.style.setProperty('--glass-darkness', String(glassDarkness));
}

export function readCachedAppearance(): CachedAppearance | null {
  try {
    const raw = window.localStorage.getItem(APPEARANCE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedAppearance>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      themePreset: parsed.themePreset || DEFAULT_SETTINGS.themePreset,
      customTheme: {
        ...DEFAULT_SETTINGS.customTheme,
        ...(parsed.customTheme || {}),
      },
      backdropStyle: parsed.backdropStyle || DEFAULT_SETTINGS.backdropStyle,
      wallpaperPath: parsed.wallpaperPath,
      wallpaperUrl: parsed.wallpaperUrl ?? null,
      wallpaperOpacity:
        typeof parsed.wallpaperOpacity === 'number'
          ? parsed.wallpaperOpacity
          : DEFAULT_SETTINGS.wallpaperOpacity,
      glassBlur:
        typeof parsed.glassBlur === 'number' ? parsed.glassBlur : DEFAULT_SETTINGS.glassBlur,
      glassDarkness:
        typeof parsed.glassDarkness === 'number'
          ? parsed.glassDarkness
          : DEFAULT_SETTINGS.glassDarkness,
      sidebarMode:
        parsed.sidebarMode === 'projects' || parsed.sidebarMode === 'threads'
          ? parsed.sidebarMode
          : DEFAULT_SETTINGS.sidebarMode,
    };
  } catch {
    return null;
  }
}

export function writeCachedAppearance(settings: AppSettings, wallpaperUrl: string | null): void {
  try {
    // Only persist file:// URLs or small data URLs (<200KB) in localStorage to stay fast and under quota
    const persistableUrl =
      wallpaperUrl && (wallpaperUrl.startsWith('file://') || wallpaperUrl.length < 200_000)
        ? wallpaperUrl
        : null;
    const payload: CachedAppearance = {
      themePreset: settings.themePreset,
      customTheme: settings.customTheme,
      backdropStyle: settings.backdropStyle,
      wallpaperPath: settings.wallpaperPath,
      wallpaperUrl: persistableUrl,
      wallpaperOpacity: settings.wallpaperOpacity,
      glassBlur: settings.glassBlur,
      glassDarkness: settings.glassDarkness,
      sidebarMode: settings.sidebarMode,
    };
    window.localStorage.setItem(APPEARANCE_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota errors
  }
}

export function buildInitialSettingsFromCache(): AppSettings {
  const cached = readCachedAppearance();
  if (!cached) return DEFAULT_SETTINGS;
  return {
    ...DEFAULT_SETTINGS,
    themePreset: cached.themePreset,
    customTheme: cached.customTheme,
    backdropStyle: cached.backdropStyle,
    wallpaperPath: cached.wallpaperPath,
    wallpaperOpacity: cached.wallpaperOpacity,
    glassBlur: cached.glassBlur,
    glassDarkness: cached.glassDarkness,
    ...(cached.sidebarMode ? { sidebarMode: cached.sidebarMode } : {}),
  };
}

export function applyCachedThemeSync(): void {
  const cached = readCachedAppearance();
  if (cached) {
    applyThemeCssVars(
      cached.themePreset,
      cached.customTheme,
      cached.glassBlur,
      cached.glassDarkness
    );
  }
}

export function readCachedUsageSummary(): UsageAnalyticsResponse | null {
  try {
    const raw = window.localStorage.getItem(USAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedUsagePayload;
    if (!parsed?.data || !Array.isArray(parsed.data.limits)) return null;
    const elapsedMs = Math.max(0, Date.now() - (parsed.cachedAt || Date.now()));
    return {
      ...parsed.data,
      limits: parsed.data.limits.map((l) => ({
        ...l,
        resetInMs: Math.max(0, (l.resetInMs || 0) - elapsedMs),
      })),
    };
  } catch {
    return null;
  }
}

export function writeCachedUsageSummary(data: UsageAnalyticsResponse): void {
  try {
    const payload: CachedUsagePayload = { cachedAt: Date.now(), data };
    window.localStorage.setItem(USAGE_KEY, JSON.stringify(payload));
  } catch {
    // ignore
  }
}

export function readCachedDraftContext(): SessionContextBreakdown | null {
  try {
    const raw = window.localStorage.getItem(CONTEXT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedContextPayload;
    if (parsed && parsed.sessionId === null && parsed.data) {
      return parsed.data;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeCachedDraftContext(
  sessionId: string | null,
  data: SessionContextBreakdown
): void {
  if (sessionId !== null) return;
  try {
    const payload: CachedContextPayload = { sessionId: null, data };
    window.localStorage.setItem(CONTEXT_KEY, JSON.stringify(payload));
  } catch {
    // ignore
  }
}
