/** Local Qwen backends: Ollama, or any OpenAI-compatible server (e.g. Unsloth Studio). */
export const DEFAULT_OPENAI_BASE_URL = 'http://127.0.0.1:8888/v1';
export const DEFAULT_OPENAI_KEY_FILE = '~/.claude/local-llm/studio-api-key.txt';
/** First request after an idle unload loads the model (~50 s); never treat it as an error. */
export const LOCAL_COLD_START_MS = 180_000;

export type LocalBackendState = 'ok' | 'unreachable' | 'no-key' | 'auth' | 'empty';

export interface LocalModelList {
  models: string[];
  state: LocalBackendState;
  message: string;
}

/** Normalises a user-entered OpenAI base URL: trims, drops trailing slashes, ensures a /v1 suffix. */
export function normalizeOpenAiBase(raw: string | undefined): string {
  const t = (raw || '').trim().replace(/\/+$/, '');
  if (!t) return DEFAULT_OPENAI_BASE_URL;
  return /\/v\d+$/.test(t) ? t : `${t}/v1`;
}

/** Parses an OpenAI-style /models body; loaded models sort first, so index 0 is the usable default. */
export function parseOpenAiModels(body: unknown): string[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const rows = data
    .map((m) => {
      const r = m as { id?: unknown; loaded?: unknown; status?: { value?: unknown } };
      return {
        id: String(r?.id ?? '').trim(),
        loaded: r?.loaded === true || r?.status?.value === 'loaded',
      };
    })
    .filter((r) => r.id);
  return [...rows.filter((r) => r.loaded), ...rows.filter((r) => !r.loaded)].map((r) => r.id);
}
