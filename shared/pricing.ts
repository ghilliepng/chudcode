import type { AppSettings, ModelPriceEntry, ProviderBudgetConfig, ProviderId, TokenUsage } from './types';

export const DEFAULT_PRICING: Record<string, ModelPriceEntry> = {
  // Claude 5 & 4 models
  'claude-opus-5-6': {
    id: 'claude-opus-5-6',
    label: 'Claude Opus 5.6',
    provider: 'claude',
    inputPerM: 4,
    outputPerM: 20,
    cacheReadPerM: 0.2,
    cacheWritePerM: 5,
    contextWindow: 1_000_000,
  },
  'claude-sonnet-5-6': {
    id: 'claude-sonnet-5-6',
    label: 'Claude Sonnet 5.6',
    provider: 'claude',
    inputPerM: 2,
    outputPerM: 10,
    cacheReadPerM: 0.1,
    cacheWritePerM: 2.5,
    contextWindow: 1_000_000,
  },
  'claude-opus-5-5': {
    id: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    provider: 'claude',
    inputPerM: 4.5,
    outputPerM: 22.5,
    cacheReadPerM: 0.18,
    cacheWritePerM: 5.625,
    contextWindow: 1_000_000,
  },
  'claude-sonnet-5-5': {
    id: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    provider: 'claude',
    inputPerM: 3,
    outputPerM: 15,
    cacheReadPerM: 0.12,
    cacheWritePerM: 3.75,
    contextWindow: 1_000_000,
  },
  'claude-fable-5-2': {
    id: 'claude-fable-5-2',
    label: 'Claude Fable 5.2',
    provider: 'claude',
    inputPerM: 5,
    outputPerM: 25,
    cacheReadPerM: 0.45,
    cacheWritePerM: 6.25,
    contextWindow: 1_000_000,
  },
  'claude-fable-5-1': {
    id: 'claude-fable-5-1',
    label: 'Claude Fable 5.1',
    provider: 'claude',
    inputPerM: 10,
    outputPerM: 50,
    cacheReadPerM: 0.5,
    cacheWritePerM: 12.5,
    contextWindow: 1_000_000,
  },
  'claude-haiku-5-5': {
    id: 'claude-haiku-5-5',
    label: 'Claude Haiku 5.5',
    provider: 'claude',
    inputPerM: 0.25,
    outputPerM: 1.25,
    cacheReadPerM: 0.025,
    cacheWritePerM: 0.3,
    contextWindow: 200_000,
  },
  'claude-opus-4-6': {
    id: 'claude-opus-4-6',
    label: 'Claude Opus (Latest)',
    provider: 'claude',
    inputPerM: 5,
    outputPerM: 25,
    cacheReadPerM: 0.25,
    cacheWritePerM: 6.25,
    contextWindow: 1_000_000,
  },
  'claude-sonnet-4-6': {
    id: 'claude-sonnet-4-6',
    label: 'Claude Sonnet (Latest)',
    provider: 'claude',
    inputPerM: 3,
    outputPerM: 15,
    cacheReadPerM: 0.15,
    cacheWritePerM: 3.75,
    contextWindow: 1_000_000,
  },
  'claude-haiku-4-5': {
    id: 'claude-haiku-4-5',
    label: 'Claude Haiku',
    provider: 'claude',
    inputPerM: 0.8,
    outputPerM: 4,
    cacheReadPerM: 0.03,
    cacheWritePerM: 1,
    contextWindow: 200_000,
  },
  opus: {
    id: 'opus',
    label: 'Claude Opus (Alias)',
    provider: 'claude',
    inputPerM: 5,
    outputPerM: 25,
    cacheReadPerM: 0.25,
    cacheWritePerM: 6.25,
    contextWindow: 1_000_000,
  },
  sonnet: {
    id: 'sonnet',
    label: 'Claude Sonnet (Alias)',
    provider: 'claude',
    inputPerM: 3,
    outputPerM: 15,
    cacheReadPerM: 0.15,
    cacheWritePerM: 3.75,
    contextWindow: 1_000_000,
  },
  haiku: {
    id: 'haiku',
    label: 'Claude Haiku (Alias)',
    provider: 'claude',
    inputPerM: 0.8,
    outputPerM: 4,
    cacheReadPerM: 0.03,
    cacheWritePerM: 1,
    contextWindow: 200_000,
  },
  // Antigravity CLI (Google AI membership)
  'gemini-4-neon': {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    provider: 'antigravity',
    inputPerM: 3,
    outputPerM: 15,
    cacheReadPerM: 0.15,
    cacheWritePerM: 3,
    contextWindow: 1_000_000,
  },
  'gemini-4-carbon': {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    provider: 'antigravity',
    inputPerM: 10,
    outputPerM: 40,
    cacheReadPerM: 0.5,
    cacheWritePerM: 10,
    contextWindow: 1_000_000,
  },
  'gemini-4-hydrogen': {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    provider: 'antigravity',
    inputPerM: 0.5,
    outputPerM: 2,
    cacheReadPerM: 0.05,
    cacheWritePerM: 0.5,
    contextWindow: 1_000_000,
  },
  'gemini-helium': {
    id: 'gemini-helium',
    label: 'Gemini Helium',
    provider: 'antigravity',
    inputPerM: 1.5,
    outputPerM: 7.5,
    cacheReadPerM: 0.075,
    cacheWritePerM: 1.5,
    contextWindow: 1_000_000,
  },
  // GPT through Codex CLI (ChatGPT plan): API-equivalent estimate for every GPT model
  'gpt-codex': {
    id: 'gpt-codex',
    label: 'GPT (Codex)',
    provider: 'codex',
    inputPerM: 1.25,
    outputPerM: 10,
    cacheReadPerM: 0.125,
    cacheWritePerM: 0,
    contextWindow: 400_000,
  },
  // Gemini CLI
  'gemini-2.5-pro': {
    id: 'gemini-2.5-pro',
    label: 'Gemini 2.5 Pro',
    provider: 'gemini',
    inputPerM: 1.25,
    outputPerM: 10,
    cacheReadPerM: 0.31,
    cacheWritePerM: 1.25,
    contextWindow: 1_000_000,
  },
  'gemini-2.5-flash': {
    id: 'gemini-2.5-flash',
    label: 'Gemini 2.5 Flash',
    provider: 'gemini',
    inputPerM: 0.15,
    outputPerM: 0.6,
    cacheReadPerM: 0.0375,
    cacheWritePerM: 0.15,
    contextWindow: 1_000_000,
  },
  'qwen-local': {
    id: 'qwen-local',
    label: 'Local Qwen',
    provider: 'ollama',
    inputPerM: 0,
    outputPerM: 0,
    cacheReadPerM: 0,
    cacheWritePerM: 0,
    contextWindow: 128_000,
  },
};

export const DEFAULT_BUDGETS: Record<ProviderId, ProviderBudgetConfig> = {
  claude: {
    provider: 'claude',
    label: 'Claude Code',
    // The real plan is read from Claude Code (shared/claudePlan.ts); never name one here.
    planName: 'Claude',
    monthlyFeeUsd: 0,
    budgetCapUsd: 1080,
    sessionCapUsd: 100,
    subModelCapUsd: 300,
    windowType: 'weekly',
    resetDayOfWeek: 0, // Sunday
    resetHourLocal: 22, // 10:00 PM
    resetDayOfMonth: 1,
  },
  antigravity: {
    provider: 'antigravity',
    label: 'Gemini',
    planName: 'Google AI Membership',
    monthlyFeeUsd: 20,
    budgetCapUsd: 105,
    sessionCapUsd: 50,
    windowType: 'weekly',
    resetDayOfWeek: 5, // Friday
    resetHourLocal: 19, // 7:00 PM
    resetDayOfMonth: 1,
  },
  gemini: {
    provider: 'gemini',
    label: 'Gemini CLI',
    planName: 'Google AI Membership',
    monthlyFeeUsd: 20,
    budgetCapUsd: 60,
    sessionCapUsd: 15,
    windowType: 'monthly',
    resetDayOfWeek: 0,
    resetHourLocal: 0,
    resetDayOfMonth: 1,
  },
  ollama: {
    provider: 'ollama',
    label: 'Local Qwen',
    planName: 'Ollama (Local GPU)',
    monthlyFeeUsd: 0,
    budgetCapUsd: 100,
    sessionCapUsd: 100,
    windowType: 'monthly',
    resetDayOfWeek: 0,
    resetHourLocal: 0,
    resetDayOfMonth: 1,
  },
  codex: {
    provider: 'codex',
    label: 'GPT (Codex)',
    planName: 'ChatGPT plan',
    monthlyFeeUsd: 20,
    budgetCapUsd: 100,
    sessionCapUsd: 50,
    windowType: 'weekly',
    resetDayOfWeek: 0,
    resetHourLocal: 0,
    resetDayOfMonth: 1,
  },
};

export const THEME_PRESETS: Record<
  Exclude<AppSettings['themePreset'], 'custom' | 'wallpaper'>,
  {
    name: string;
    description: string;
    colors: AppSettings['customTheme'];
  }
> = {
  'midnight-cockpit': {
    name: 'Midnight Cockpit',
    description: 'Obsidian slate with crisp ice-blue HUD accents',
    colors: {
      accent: '#38bdf8',
      accentSecondary: '#f59e0b',
      bgBase: '#0b0e14',
      sidebarBg: '#0f131c',
      surfaceBg: '#151b26',
      textPrimary: '#e8ecf4',
    },
  },
  'tokyo-neon': {
    name: 'Tokyo Neon',
    description: 'Deep twilight indigo with electric cyan & magenta glow',
    colors: {
      accent: '#22d3ee',
      accentSecondary: '#f43f5e',
      bgBase: '#090814',
      sidebarBg: '#100d21',
      surfaceBg: '#18142e',
      textPrimary: '#eef1ff',
    },
  },
  'amber-flightdeck': {
    name: 'Amber Flightdeck',
    description: 'Fighter-jet HUD charcoal with warm gold & radar green',
    colors: {
      accent: '#f59e0b',
      accentSecondary: '#10b981',
      bgBase: '#0d0c0a',
      sidebarBg: '#14120e',
      surfaceBg: '#1d1a14',
      textPrimary: '#f5efe6',
    },
  },
  'sakura-dusk': {
    name: 'Sakura Dusk',
    description: 'Velvet plum twilight with soft rose & violet highlights',
    colors: {
      accent: '#f472b6',
      accentSecondary: '#a78bfa',
      bgBase: '#110b14',
      sidebarBg: '#18101d',
      surfaceBg: '#221729',
      textPrimary: '#f8eef7',
    },
  },
  'emerald-terminal': {
    name: 'Emerald Terminal',
    description: 'Deep graphite with crisp phosphor emerald accents',
    colors: {
      accent: '#34d399',
      accentSecondary: '#38bdf8',
      bgBase: '#080e0c',
      sidebarBg: '#0d1613',
      surfaceBg: '#13201b',
      textPrimary: '#e6f5ee',
    },
  },
};

/** The six colours in use, whichever theme mode is active. */
export function resolveThemeColors(
  s: Pick<AppSettings, 'themePreset' | 'customTheme' | 'wallpaperTheme'>
): AppSettings['customTheme'] {
  const fallback = THEME_PRESETS['midnight-cockpit'].colors;
  if (s.themePreset === 'custom') return s.customTheme || fallback;
  if (s.themePreset === 'wallpaper') return s.wallpaperTheme?.colors || fallback;
  return THEME_PRESETS[s.themePreset]?.colors || fallback;
}

export const DEFAULT_DISCORD_RPC_STATE_IMAGES = {
  idle: 'https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/idle.gif',
  thinking: 'https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/thinking.gif',
  coding: 'https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/coding.gif',
  running: 'https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/running.gif',
  reading: 'https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/reading.gif',
  subagents: 'https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/subagents.gif',
};

export const DEFAULT_DISCORD_RPC = {
  enabled: false,
  clientId: '',
  largeImageKey: 'chudcode',
  stateImages: DEFAULT_DISCORD_RPC_STATE_IMAGES,
  showProjectName: true,
  showModel: true,
  showLiveActivity: true,
  showTokens: true,
};

export const DEFAULT_CHUD_CONNECT_URL = '';

export const DEFAULT_REMOTE_CONTROL = {
  enabled: false,
  mode: 'tunnel' as const,
  tunnelProvider: 'cloudflared' as const,
  port: 47821,
  token: '',
};

export const DEFAULT_SETTINGS: AppSettings = {
  themePreset: 'midnight-cockpit',
  customTheme: THEME_PRESETS['midnight-cockpit'].colors,
  backdropStyle: 'aurora-mesh',
  wallpaperOpacity: 0.55,
  showWhiplashClip: true,
  autoResumeAfterLimit: true,
  autoResumeWeeklyLimit: false,
  claudeAppLabel: true,
  leanSubSessions: true,
  finishedToasts: true,
  sidebarMode: 'threads',
  workingShelfEnabled: true,
  autoSettleAfterDays: 7,
  discordRpc: DEFAULT_DISCORD_RPC,
  remoteControl: DEFAULT_REMOTE_CONTROL,
  ollamaBaseUrl: 'http://127.0.0.1:11434',
  customCliPaths: {},
  budgets: DEFAULT_BUDGETS,
  pricing: DEFAULT_PRICING,
};

export function resolveModelPrice(
  model: string,
  provider: ProviderId,
  pricing: Record<string, ModelPriceEntry>
): ModelPriceEntry {
  if (provider === 'ollama') return DEFAULT_PRICING['qwen-local'];
  // GPT through Codex runs on the user's ChatGPT plan: an API-equivalent estimate only.
  if (provider === 'codex') return pricing[model] || DEFAULT_PRICING['gpt-codex'];
  const lower = (model || '').toLowerCase();
  if (pricing[model]) return pricing[model];
  if (pricing[lower]) return pricing[lower];

  for (const entry of Object.values(pricing)) {
    if (lower.includes(entry.id.toLowerCase())) return entry;
  }

  if (lower.includes('fable')) return pricing['claude-fable-5-2'] || DEFAULT_PRICING['claude-fable-5-2'];
  if (lower.includes('opus')) return pricing['opus'] || DEFAULT_PRICING['opus'];
  if (lower.includes('haiku')) return pricing['haiku'] || DEFAULT_PRICING['haiku'];
  if (lower.includes('sonnet')) return pricing['sonnet'] || DEFAULT_PRICING['sonnet'];
  if (lower.includes('neon')) return pricing['gemini-4-neon'] || DEFAULT_PRICING['gemini-4-neon'];
  if (lower.includes('carbon')) return pricing['gemini-4-carbon'] || DEFAULT_PRICING['gemini-4-carbon'];
  if (lower.includes('helium')) return pricing['gemini-helium'] || DEFAULT_PRICING['gemini-helium'];
  if (lower.includes('hydrogen')) return pricing['gemini-4-hydrogen'] || DEFAULT_PRICING['gemini-4-hydrogen'];
  if (lower.includes('flash')) return pricing['gemini-2.5-flash'] || DEFAULT_PRICING['gemini-2.5-flash'];
  if (provider === 'antigravity') return DEFAULT_PRICING['gemini-4-neon'];
  if (provider === 'gemini') return DEFAULT_PRICING['gemini-2.5-pro'];
  return DEFAULT_PRICING['sonnet'];
}

export function estimateCostUsd(
  usage: TokenUsage,
  model: string,
  provider: ProviderId,
  pricing: Record<string, ModelPriceEntry>
): number {
  const p = resolveModelPrice(model, provider, pricing);
  const input = (usage.inputTokens / 1_000_000) * p.inputPerM;
  const output = (usage.outputTokens / 1_000_000) * p.outputPerM;
  const cacheRead = (usage.cacheReadTokens / 1_000_000) * p.cacheReadPerM;
  const cacheWrite = (usage.cacheWriteTokens / 1_000_000) * p.cacheWritePerM;
  return Number((input + output + cacheRead + cacheWrite).toFixed(6));
}

export function getWindowStartAndNextReset(
  cfg: ProviderBudgetConfig,
  now = new Date()
): { windowStart: number; nextReset: number } {
  if (cfg.windowType === 'weekly') {
    const start = new Date(now);
    const diffDays = (now.getDay() - cfg.resetDayOfWeek + 7) % 7;
    start.setDate(now.getDate() - diffDays);
    start.setHours(cfg.resetHourLocal || 0, 0, 0, 0);
    if (start.getTime() > now.getTime()) {
      start.setDate(start.getDate() - 7);
    }
    const next = new Date(start);
    next.setDate(start.getDate() + 7);
    return { windowStart: start.getTime(), nextReset: next.getTime() };
  }

  // Monthly
  const day = Math.min(Math.max(cfg.resetDayOfMonth || 1, 1), 28);
  const start = new Date(now.getFullYear(), now.getMonth(), day, cfg.resetHourLocal || 0, 0, 0, 0);
  if (start.getTime() > now.getTime()) {
    start.setMonth(start.getMonth() - 1);
  }
  const next = new Date(start);
  next.setMonth(start.getMonth() + 1);
  return { windowStart: start.getTime(), nextReset: next.getTime() };
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(n >= 10_000_000_000 ? 1 : 2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 0 : 2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(n));
}

export function formatUsd(n: number): string {
  if (n >= 1_000) {
    return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  if (n === 0) return '$0.00';
  return `$${n.toFixed(4)}`;
}

export function formatCountdown(targetMs: number, nowMs = Date.now()): string {
  const diff = Math.max(0, targetMs - nowMs);
  const totalMinutes = Math.floor(diff / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}
