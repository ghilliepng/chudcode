// Canonical model + effort display formatting shared by Discord Rich Presence and tests.
import { codexEffortLabel, codexTurnEffort, type CodexModelInfo } from './codex';
import { effortFor, formatEffortLabel } from './effort';
import type { ModelCatalog } from './modelCatalog';
import type { EffortLevel, ProviderId, Session } from './types';

export interface ModelDisplayContext {
  modelCatalog?: ModelCatalog;
  codexModels?: readonly CodexModelInfo[];
}

const DEFAULT_GEMINI_LABELS: Readonly<Record<string, string>> = {
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-argon': 'Gemini 4 Argon',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'gemini-helium': 'Gemini Helium',
  'gemini-3.8-flash': 'Gemini 3.8 Flash',
  'gemini-2.5-pro': 'Gemini 2.5 Pro',
  'gemini-2.5-flash': 'Gemini 2.5 Flash',
};

const CLAUDE_BARE_ALIASES: Readonly<Record<string, string>> = {
  opus: 'Claude Opus',
  sonnet: 'Claude Sonnet',
  haiku: 'Claude Haiku',
  fable: 'Claude Fable',
  mythos: 'Claude Mythos',
  opusplan: 'Claude OpusPlan',
};

function capWord(word: string): string {
  return word ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase() : '';
}

function titleCaseSlug(slug: string): string {
  return slug
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => (/^\d/.test(part) ? part : capWord(part)))
    .join(' ');
}

function ensureClaudePrefix(label: string): string {
  const clean = label.trim();
  if (!clean) return 'Claude';
  return /^claude\b/i.test(clean) ? clean : `Claude ${clean}`;
}

function normalizeAntigravityModel(provider: ProviderId, model: string): string {
  const raw = (model || '').trim().replace(/-(none|low|medium|high|xhigh|max)$/i, '');
  if (provider === 'antigravity' && raw && !/^gemini/i.test(raw)) {
    return 'gemini-4-neon';
  }
  return raw;
}

function resolveActiveCodexModel(
  rawModel: string,
  codexModels: readonly CodexModelInfo[] | undefined
): CodexModelInfo | undefined {
  if (!codexModels || codexModels.length === 0) return undefined;
  return codexModels.find((m) => m.id === rawModel) || (rawModel ? undefined : codexModels.find((m) => m.isDefault));
}

function fallbackCodexModelLabel(rawModel: string): string {
  if (!rawModel) return 'GPT';
  if (/^gpt-/i.test(rawModel)) {
    const rest = rawModel.slice(4);
    const parts = rest.split('-').map((p) => (/^[a-z]/i.test(p) ? capWord(p) : p));
    return `GPT-${parts.join('-')}`;
  }
  return rawModel;
}

/**
 * Complete human-readable model display name (including version and brand prefix where needed)
 * for Discord Rich Presence. Never leaks filesystem paths for local models.
 */
export function formatDiscordModelName(
  provider: ProviderId,
  model: string,
  ctx: ModelDisplayContext = {}
): string {
  const raw = (model || '').trim();

  if (provider === 'claude') {
    const base = raw.replace(/\[1m\]$/i, '').trim();
    const lower = base.toLowerCase();
    if (!base || lower === 'default') return 'Claude';

    const catalogMatch = ctx.modelCatalog?.claude.find((m) => m.id.toLowerCase() === lower);
    if (catalogMatch?.label) return ensureClaudePrefix(catalogMatch.label);

    const alias = CLAUDE_BARE_ALIASES[lower];
    if (alias) return alias;

    // Modern ids: claude-opus-5-6, claude-haiku-4-5-20251001, claude-sonnet-4-20250514, claude-opus-5
    const modern = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2})(?!\d))?/i.exec(base);
    if (modern) {
      const fam = capWord(modern[1]);
      const ver = modern[3] !== undefined ? `${modern[2]}.${modern[3]}` : modern[2];
      return `Claude ${fam} ${ver}`;
    }

    // Legacy Claude 3.x ids: claude-3-5-sonnet-20241022
    const legacy = /^claude-(\d+)(?:-(\d{1,2})(?!\d))?-([a-z]+)/i.exec(base);
    if (legacy) {
      const ver = legacy[2] !== undefined ? `${legacy[1]}.${legacy[2]}` : legacy[1];
      return `Claude ${ver} ${capWord(legacy[3])}`;
    }

    return ensureClaudePrefix(base);
  }

  if (provider === 'antigravity' || provider === 'gemini') {
    const cleaned = normalizeAntigravityModel(provider, raw);
    const lower = cleaned.toLowerCase();
    if (!cleaned) return 'Gemini';

    const catalogMatch = ctx.modelCatalog?.gemini.find((m) => m.id.toLowerCase() === lower);
    if (catalogMatch?.label) return catalogMatch.label;

    const known = DEFAULT_GEMINI_LABELS[lower];
    if (known) return known;

    const versioned = /^gemini-(\d+(?:\.\d+)?)-(.+)$/i.exec(cleaned);
    if (versioned) {
      return `Gemini ${versioned[1]} ${titleCaseSlug(versioned[2])}`;
    }
    const named = /^gemini-(.+)$/i.exec(cleaned);
    if (named) {
      return `Gemini ${titleCaseSlug(named[1])}`;
    }
    return cleaned;
  }

  if (provider === 'codex') {
    const activeCodexModel = resolveActiveCodexModel(raw, ctx.codexModels);
    if (activeCodexModel?.displayName) return activeCodexModel.displayName;
    return fallbackCodexModelLabel(raw);
  }

  // Ollama / Local Qwen — strip hf.co/author/ and any local folder path for privacy
  const tail = raw.split(/[\\/]/).pop() || '';
  const clean = tail.replace(/-GGUF(?::.*)?$/i, '').replace(/:latest$/i, '') || tail || 'Local Qwen';
  return `${clean.slice(0, 28)} (Local)`;
}

/**
 * Complete model display name + effective reasoning effort for Discord Rich Presence
 * (e.g. "Claude Opus 5.6 Max", "Claude Opus 5.6 Extra", "Gemini 4 Neon XHigh", "GPT-6.3-Astra Ultra").
 */
export function formatDiscordModelAndEffort(
  session: Pick<Session, 'provider' | 'model' | 'codexEffort'> & { effort?: EffortLevel },
  ctx: ModelDisplayContext = {}
): string {
  const { provider } = session;
  if (provider === 'ollama') {
    return formatDiscordModelName(provider, session.model, ctx);
  }

  if (provider === 'codex') {
    const raw = (session.model || '').trim();
    const activeCodexModel = resolveActiveCodexModel(raw, ctx.codexModels);
    const modelLabel = formatDiscordModelName(provider, raw, ctx);
    const effectiveEffort = codexTurnEffort(session, activeCodexModel);
    return effectiveEffort ? `${modelLabel} ${codexEffortLabel(effectiveEffort)}` : modelLabel;
  }

  const effectiveModel =
    provider === 'antigravity' || provider === 'gemini'
      ? normalizeAntigravityModel(provider, session.model)
      : session.model;
  const modelLabel = formatDiscordModelName(provider, effectiveModel, ctx);
  const effectiveEffort = effortFor(provider, effectiveModel, session.effort || 'high');
  const effortLabel = formatEffortLabel(effectiveEffort, provider, { compact: true });
  return `${modelLabel} ${effortLabel}`;
}
