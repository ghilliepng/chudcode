import { DEFAULT_SETTINGS, resolveThemeColors } from '../../shared/pricing';
import { deriveDashboardTokens } from './dashboardTheme';
import { deriveUiTokens } from './themeTokens';
import type {
  AppSettings,
  BackdropStyle,
  CustomThemeColors,
  ProviderStatus,
  SessionContextBreakdown,
  ThemePresetId,
  UsageAnalyticsResponse,
} from '../../shared/types';

const APPEARANCE_KEY = 'chudcode:startup:appearance:v1';
const USAGE_KEY = 'chudcode:startup:usage:v1';
const PROVIDERS_KEY = 'chudcode:startup:providers:v1';
const CONTEXT_KEY = 'chudcode:startup:context:v1';

export interface CachedAppearance {
  themePreset: ThemePresetId;
  customTheme: CustomThemeColors;
  wallpaperTheme?: AppSettings['wallpaperTheme'];
  backdropStyle: BackdropStyle;
  wallpaperPath?: string;
  wallpaperUrl?: string | null;
  wallpaperOpacity: number;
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
  settings: Pick<AppSettings, 'themePreset' | 'customTheme' | 'wallpaperTheme'>
): void {
  const colors = resolveThemeColors(settings);
  const root = document.documentElement;
  root.style.setProperty('--accent', colors.accent);
  root.style.setProperty('--accent-secondary', colors.accentSecondary);
  root.style.setProperty('--bg-base', colors.bgBase);
  root.style.setProperty('--sidebar-bg', colors.sidebarBg);
  root.style.setProperty('--surface-bg', colors.surfaceBg);
  root.style.setProperty('--text-primary', colors.textPrimary);
  for (const [name, value] of Object.entries({ ...deriveDashboardTokens(colors), ...deriveUiTokens(colors) })) {
    root.style.setProperty(name, value);
  }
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
      wallpaperTheme: parsed.wallpaperTheme,
      backdropStyle: parsed.backdropStyle || DEFAULT_SETTINGS.backdropStyle,
      wallpaperPath: parsed.wallpaperPath,
      wallpaperUrl: parsed.wallpaperUrl ?? null,
      wallpaperOpacity:
        typeof parsed.wallpaperOpacity === 'number'
          ? parsed.wallpaperOpacity
          : DEFAULT_SETTINGS.wallpaperOpacity,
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
      wallpaperTheme: settings.wallpaperTheme,
      backdropStyle: settings.backdropStyle,
      wallpaperPath: settings.wallpaperPath,
      wallpaperUrl: persistableUrl,
      wallpaperOpacity: settings.wallpaperOpacity,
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
    wallpaperTheme: cached.wallpaperTheme,
    backdropStyle: cached.backdropStyle,
    wallpaperPath: cached.wallpaperPath,
    wallpaperOpacity: cached.wallpaperOpacity,
    ...(cached.sidebarMode ? { sidebarMode: cached.sidebarMode } : {}),
  };
}

export function applyCachedThemeSync(): void {
  const cached = readCachedAppearance();
  if (cached) {
    applyThemeCssVars(cached);
  }
}

/** The provider list from the last run, so models and usage rows don't appear or vanish while CLIs are checked. */
export function readCachedProviderStatuses(): ProviderStatus[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(PROVIDERS_KEY) || '[]') as ProviderStatus[];
    return Array.isArray(parsed) ? parsed.filter((s) => s && typeof s.provider === 'string') : [];
  } catch {
    return [];
  }
}

export function writeCachedProviderStatuses(statuses: readonly ProviderStatus[]): void {
  try {
    window.localStorage.setItem(PROVIDERS_KEY, JSON.stringify(statuses));
  } catch {
    // ignore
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
