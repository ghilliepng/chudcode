// Which reasoning effort levels a chat can use. GPT has its own per-model list (see shared/codex.ts).
import type { EffortLevel, ProviderId } from './types';

const BASE_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh'];

export const EFFORT_LABELS: Readonly<Record<EffortLevel, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
};

/**
 * Canonical effort display label: Claude calls `xhigh` "Extra"; other providers use "XHigh" in
 * compact UI (effort picker buttons, Discord Rich Presence) and "Extra High" in full labels.
 */
export function formatEffortLabel(
  effort: EffortLevel,
  provider: ProviderId,
  opts?: { compact?: boolean }
): string {
  if (effort === 'xhigh') {
    if (provider === 'claude') return 'Extra';
    if (opts?.compact) return 'XHigh';
  }
  return EFFORT_LABELS[effort] || 'High';
}

/**
 * Claude models the CLI really runs at `max`: Opus and Sonnet from 4.6, Haiku from 5, Fable and Mythos,
 * and the bare aliases. Older ones are silently lowered (Opus 4.5) or take no effort at all (Haiku 4.5).
 */
export function claudeSupportsMax(model: string | undefined): boolean {
  return claudeAtLeast(model, { opus: 4.6, sonnet: 4.6, haiku: 5 });
}

/**
 * Claude models the CLI turns ultracode on for: Opus from 4.7, Sonnet and Haiku from 5, Fable and
 * Mythos, and the bare aliases (checked against `ultracodeAvailable` in CLI 2.1.332's get_settings).
 */
export function claudeSupportsUltracode(model: string | undefined): boolean {
  return claudeAtLeast(model, { opus: 4.7, sonnet: 5, haiku: 5 });
}

/** The newest tiers and the bare aliases always pass; the others from the version given. */
function claudeAtLeast(model: string | undefined, from: Record<'opus' | 'sonnet' | 'haiku', number>): boolean {
  const id = (model || '').trim().toLowerCase().replace(/\[1m\]$/, '');
  if (['', 'default', 'opus', 'sonnet', 'haiku', 'fable', 'opusplan'].includes(id)) return true;
  if (/claude-(fable|mythos)-/.test(id)) return true;
  // A dated id ("claude-sonnet-4-20250514") has no minor version.
  const v = /claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(id);
  if (!v) return false;
  const [minMajor, minMinor = 0] = String(from[v[1] as 'opus' | 'sonnet' | 'haiku']).split('.').map(Number);
  const major = Number(v[2]);
  return major > minMajor || (major === minMajor && Number(v[3] || 0) >= minMinor);
}

/** Whether a chat really runs with ultracode: asked for, on Claude, on a model that has it. */
export function ultracodeFor(provider: ProviderId, model: string, on: unknown): boolean {
  return on === true && provider === 'claude' && claudeSupportsUltracode(model);
}

/** The levels the composer's effort picker offers (GPT chats show the model's own list instead). */
export function composerEffortLevels(provider: ProviderId, model: string): readonly EffortLevel[] {
  return provider === 'claude' && claudeSupportsMax(model) ? [...BASE_LEVELS, 'max'] : BASE_LEVELS;
}

/**
 * The level a chat on this provider and model can hold. Only `max` is ever lowered: to "high" on a
 * Claude model without it, to "xhigh" on Gemini and local models. GPT is left to its own list.
 */
export function effortFor(provider: ProviderId, model: string, effort: EffortLevel): EffortLevel {
  if (effort !== 'max' || provider === 'codex') return effort;
  if (provider === 'claude') return claudeSupportsMax(model) ? 'max' : 'high';
  return 'xhigh';
}
