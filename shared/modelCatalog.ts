/** Models the Claude and Gemini CLIs currently offer, read from the CLIs themselves (GPT already comes from Codex's model/list). */
export interface CatalogModel {
  id: string;
  label: string;
}

export interface ModelCatalog {
  claude: CatalogModel[];
  gemini: CatalogModel[];
  /** ms since epoch of the last successful read (0 = never). */
  updatedAt: number;
}

export const EMPTY_MODEL_CATALOG: ModelCatalog = { claude: [], gemini: [], updatedAt: 0 };

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/**
 * Claude Code's cached model catalog (`~/.claude/cache/model-catalog/*.json`, kept fresh by Claude Code itself).
 * Only the "main" section: the older models Claude Code tucks under "overflow" stay out of the picker.
 */
export function parseClaudeCatalog(json: unknown): CatalogModel[] {
  const models = (json as { catalog?: { config?: { models?: unknown } } } | null)?.catalog?.config?.models;
  if (!Array.isArray(models)) return [];
  const out: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const raw of models) {
    const m = raw as { id?: unknown; name?: unknown; section?: unknown } | null;
    if (!m || typeof m.id !== 'string' || !SAFE_ID_RE.test(m.id) || seen.has(m.id)) continue;
    if (m.section !== undefined && m.section !== 'main') continue;
    if (!m.id.startsWith('claude-')) continue;
    seen.add(m.id);
    out.push({ id: m.id, label: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : m.id });
  }
  return out;
}

/**
 * `agy models` output (`<id>\t<label>` per line, one line per effort level) -> one entry per model.
 * Effort suffixes are folded away (the picker has its own effort control); Claude entries and the
 * orchestrator presets are skipped (those are not Gemini sessions).
 */
export function parseAgyModels(stdout: string): CatalogModel[] {
  const out: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const [rawId, rawLabel] = line.split('\t');
    const full = (rawId || '').trim();
    if (!full.startsWith('gemini-') || full.includes('orchestrator')) continue;
    const id = full.replace(/-(none|low|medium|high|xhigh|max)$/i, '');
    if (!SAFE_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = (rawLabel || '').trim().replace(/\s*\((none|low|medium|high|xhigh|max)\)\s*$/i, '');
    out.push({ id, label: label || id });
  }
  return out;
}
