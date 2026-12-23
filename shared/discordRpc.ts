// Built-in Discord Rich Presence application and settings cleanup.
import { DEFAULT_DISCORD_RPC, DEFAULT_DISCORD_RPC_STATE_IMAGES } from './pricing';
import type { DiscordRpcActivityState, DiscordRpcSettings } from './types';

/**
 * Chud Code's own registered Discord application. This is a public application ID (Discord shows it
 * to anyone), not a client secret or bot token; Rich Presence over local IPC needs nothing else.
 */
export const DISCORD_APPLICATION_ID = '1576017459180474398';

export const DISCORD_RPC_STATES = Object.keys(DEFAULT_DISCORD_RPC_STATE_IMAGES) as DiscordRpcActivityState[];

/**
 * Keeps only the known display settings, with defaults for missing or malformed ones. Anything else
 * is dropped, including the per-user `clientId` that older versions asked for.
 */
export function normalizeDiscordRpcSettings(
  raw: unknown
): DiscordRpcSettings & { stateImages: Record<DiscordRpcActivityState, string> } {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const images = (src.stateImages && typeof src.stateImages === 'object' ? src.stateImages : {}) as Record<string, unknown>;
  const flag = (key: 'enabled' | 'showProjectName' | 'showModel' | 'showLiveActivity' | 'showTokens') => {
    const value = src[key];
    return typeof value === 'boolean' ? value : DEFAULT_DISCORD_RPC[key];
  };
  const stateImages = { ...DEFAULT_DISCORD_RPC_STATE_IMAGES };
  for (const key of DISCORD_RPC_STATES) {
    const value = images[key];
    if (typeof value === 'string') stateImages[key] = value;
  }
  return {
    enabled: flag('enabled'),
    largeImageKey: typeof src.largeImageKey === 'string' ? src.largeImageKey : DEFAULT_DISCORD_RPC.largeImageKey,
    stateImages,
    showProjectName: flag('showProjectName'),
    showModel: flag('showModel'),
    showLiveActivity: flag('showLiveActivity'),
    showTokens: flag('showTokens'),
  };
}
