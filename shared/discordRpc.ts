// Built-in Discord Rich Presence branding (fixed) and settings cleanup.
import { DEFAULT_DISCORD_RPC } from './pricing';
import type { DiscordRpcActivityState, DiscordRpcSettings } from './types';

/**
 * Chud Code's own registered Discord application. This is a public application ID (Discord shows it
 * to anyone), not a client secret or bot token; Rich Presence over local IPC needs nothing else.
 */
export const DISCORD_APPLICATION_ID = '1576017459180474398';

/** Logo uploaded to that application; the fallback for a state without its own image. */
export const DISCORD_LARGE_IMAGE_KEY = 'chudcode';

export const DISCORD_STATE_IMAGES: Readonly<Record<DiscordRpcActivityState, string>> = {
  idle: 'https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/idle.gif',
  thinking: 'https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/thinking.gif',
  coding: 'https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/coding.gif',
  running: 'https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/running.gif',
  reading: 'https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/reading.gif',
  subagents: 'https://raw.githubusercontent.com/ghilliepng/chud-rpc/main/subagents.gif',
};

/**
 * Keeps only the on/off and display switches, with defaults for missing or malformed ones. Anything
 * else is dropped, including the `clientId`, `largeImageKey` and `stateImages` of older versions.
 */
export function normalizeDiscordRpcSettings(raw: unknown): DiscordRpcSettings {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const flag = (key: keyof DiscordRpcSettings) => {
    const value = src[key];
    return typeof value === 'boolean' ? value : DEFAULT_DISCORD_RPC[key];
  };
  return {
    enabled: flag('enabled'),
    showProjectName: flag('showProjectName'),
    showModel: flag('showModel'),
    showLiveActivity: flag('showLiveActivity'),
    showTokens: flag('showTokens'),
  };
}
