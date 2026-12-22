// Which reasoning effort levels a chat can use. GPT has its own per-model list (see shared/codex.ts).
import type { EffortLevel, ProviderId } from './types';

const BASE_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh'];

/**
 * Claude models the CLI really runs at `max`: Opus and Sonnet from 4.6, Haiku from 5, Fable and Mythos,
 * and the bare aliases. Older ones are silently lowered (Opus 4.5) or take no effort at all (Haiku 4.5).
 */
export function claudeSupportsMax(model: string | undefined): boolean {
  const id = (model || '').trim().toLowerCase().replace(/\[1m\]$/, '');
  if (['', 'default', 'opus', 'sonnet', 'haiku', 'fable', 'opusplan'].includes(id)) return true;
  if (/claude-(fable|mythos)-/.test(id)) return true;
  // A dated id ("claude-sonnet-4-20250514") has no minor version.
  const v = /claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(id);
  if (!v) return false;
  const major = Number(v[2]);
  const minor = Number(v[3] || 0);
  return v[1] === 'haiku' ? major >= 5 : major > 4 || (major === 4 && minor >= 6);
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
