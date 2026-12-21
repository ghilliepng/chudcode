import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EMPTY_MODEL_CATALOG, parseAgyModels, parseClaudeCatalog, type ModelCatalog } from '../shared/modelCatalog';
import { findAgyBinary } from './usageAnalytics';

/** Newest Claude Code catalog file (it keeps one per surface; the fresher one wins). */
function readClaudeModels(): ModelCatalog['claude'] {
  const dir = path.join(os.homedir(), '.claude', 'cache', 'model-catalog');
  let best: { fetchedAt: number; models: ModelCatalog['claude'] } | null = null;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const json = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { fetchedAt?: number };
        const models = parseClaudeCatalog(json);
        const fetchedAt = typeof json.fetchedAt === 'number' ? json.fetchedAt : 0;
        if (models.length > 0 && (!best || fetchedAt > best.fetchedAt)) best = { fetchedAt, models };
      } catch {
        /* skip an unreadable file */
      }
    }
  } catch {
    /* no cache dir yet */
  }
  return best?.models ?? [];
}

/** `agy models` is a metadata listing (never `agy -p`), so it is fine under Antigravity's terms. */
function readGeminiModels(customPath?: string): Promise<ModelCatalog['gemini']> {
  const exe = findAgyBinary(customPath);
  if (!exe) return Promise.resolve([]);
  return new Promise((resolve) => {
    try {
      execFile(
        exe,
        ['models'],
        {
          timeout: 25_000,
          windowsHide: true,
          cwd: os.tmpdir(),
          maxBuffer: 256 * 1024,
          env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        },
        (err, stdout) => resolve(err ? [] : parseAgyModels(String(stdout || '')))
      );
    } catch {
      resolve([]);
    }
  });
}

/** Reads the Claude and Gemini model lists at startup so new releases need no rebuild; a failed read keeps the last good list. */
export class ModelCatalogService {
  private catalog: ModelCatalog = EMPTY_MODEL_CATALOG;
  private inflight: Promise<ModelCatalog> | null = null;

  constructor(
    private getAgyPath: () => string | undefined,
    private onChange: (c: ModelCatalog) => void = () => {}
  ) {}

  /** Reads both lists once, at app startup. */
  start(): void {
    void this.refresh();
  }

  get(): ModelCatalog {
    return this.catalog;
  }

  refresh(): Promise<ModelCatalog> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const [gemini] = await Promise.all([readGeminiModels(this.getAgyPath())]);
      const claude = readClaudeModels();
      const next: ModelCatalog = {
        claude: claude.length > 0 ? claude : this.catalog.claude,
        gemini: gemini.length > 0 ? gemini : this.catalog.gemini,
        updatedAt: Date.now(),
      };
      const changed = JSON.stringify([next.claude, next.gemini]) !== JSON.stringify([this.catalog.claude, this.catalog.gemini]);
      this.catalog = next;
      if (changed) this.onChange(next);
      return next;
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }
}
