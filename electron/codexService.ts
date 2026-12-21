/**
 * What Chud Code knows about the Codex CLI outside of a running GPT session: where it is, its
 * version, whether it is signed in (`account/read`), the models it offers (`model/list`) and the
 * ChatGPT plan's rate limits (`account/rateLimits/read`). These are read through a short-lived
 * `codex app-server` that closes itself after a minute idle. Chud Code never installs Codex, never
 * signs in for the user, never reads ~/.codex/auth.json and never calls OpenAI endpoints itself.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexAppServer, type CodexLaunch } from './codexAppServer';
import {
  CODEX_LOGIN_COMMAND,
  CODEX_MIN_VERSION,
  CODEX_UPDATE_COMMAND,
  codexRateLimitBars,
  codexVersionOk,
  mergeRateLimitUpdate,
  parseCodexVersion,
  parseModelList,
  parseRateLimitsResponse,
  parseCodexSkillsList,
  type CodexModelInfo,
  type CodexRateLimits,
  type CodexSkillInfo,
  type CodexStatus,
} from '../shared/codex';
import type { GetAccountResponse } from '../shared/codexProtocol/generated/v2/GetAccountResponse';
import type { ModelListResponse } from '../shared/codexProtocol/generated/v2/ModelListResponse';
import type { UsageLimitBar } from '../shared/types';

export interface CodexBinary {
  path: string;
  version?: string;
  error?: string;
  launch?: CodexLaunch;
}

export interface CodexServiceDeps {
  /** Finds the CLI (CliRunner's lookup, so custom paths and .cmd shims behave the same). */
  resolveBinary: (force: boolean) => Promise<CodexBinary | null>;
  killTree: (child: NonNullable<CodexAppServer['process']>) => void;
  /** Rate limits changed (new bars to show). */
  onRateLimits?: (limits: CodexRateLimits) => void;
  /** Status changed (models, sign-in, version). */
  onStatus?: (status: CodexStatus) => void;
  dataDir?: string;
  now?: () => number;
}

const STATUS_TTL_MS = 10 * 60_000;
const MODELS_TTL_MS = 30 * 60_000;
const RATE_MIN_INTERVAL_MS = 60_000;
const UTILITY_IDLE_MS = 60_000;
const CACHE_FILE = 'codex-cache.json';

interface PersistedCodexCache {
  models?: CodexModelInfo[];
  modelsFetchedAt?: number;
  rateLimits?: CodexRateLimits;
}

export class CodexService {
  private status: CodexStatus;
  private statusInflight: Promise<CodexStatus> | null = null;
  private rateInflight: Promise<CodexRateLimits | null> | null = null;
  private lastRateAttemptAt = 0;
  private utility: CodexAppServer | null = null;
  private utilityStarting: Promise<CodexAppServer> | null = null;
  private utilityIdle: NodeJS.Timeout | null = null;
  private skillsChain: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly deps: CodexServiceDeps) {
    this.now = deps.now || (() => Date.now());
    const cached = this.loadCache();
    this.status = {
      state: 'unknown',
      models: (cached.models || []).map((m) => ({ ...m, serviceTiers: Array.isArray(m.serviceTiers) ? m.serviceTiers : [] })),
      modelsFetchedAt: cached.modelsFetchedAt,
      rateLimits: cached.rateLimits,
      checkedAt: 0,
    };
  }

  /** Last known status (models may come from the on-disk cache until the first check). */
  getCachedStatus(): CodexStatus {
    return this.status;
  }

  getModels(): CodexModelInfo[] {
    return this.status.models;
  }

  getModelInfo(id: string): CodexModelInfo | undefined {
    return this.status.models.find((m) => m.id === id);
  }

  getRateLimitBars(): UsageLimitBar[] {
    return codexRateLimitBars(this.status.rateLimits, this.now());
  }

  /**
   * Fresh status: version check, sign-in, models (and rate limits when signed in). `force` skips the
   * caches; otherwise a check younger than 10 minutes (models: 30) is reused.
   */
  getStatus(force = false): Promise<CodexStatus> {
    const age = this.now() - this.status.checkedAt;
    const modelsStale = !this.status.modelsFetchedAt || this.now() - this.status.modelsFetchedAt > MODELS_TTL_MS;
    if (!force && this.status.checkedAt && age < STATUS_TTL_MS && !(this.status.state === 'ok' && modelsStale)) {
      return Promise.resolve(this.status);
    }
    if (this.statusInflight) return this.statusInflight;
    this.statusInflight = this.check(force).finally(() => {
      this.statusInflight = null;
    });
    return this.statusInflight;
  }

  /**
   * The skills Codex loads for `cwd` with these extra skill roots (a GPT session's `/` commands).
   * One at a time: the roots are set on the shared utility server before each listing.
   */
  listSkills(cwd: string, extraRoots: string[]): Promise<CodexSkillInfo[]> {
    const run = async () => {
      try {
        const rpc = await this.utilityServer();
        await rpc.request('skills/extraRoots/set', { extraRoots }, 15_000);
        return parseCodexSkillsList(await rpc.request('skills/list', { cwds: [cwd], forceReload: true }, 30_000));
      } finally {
        this.armUtilityIdle();
      }
    };
    const p = this.skillsChain.then(run, run);
    this.skillsChain = p.catch(() => {});
    return p;
  }

  /** Reads the rate limits now unless the last read is younger than `minIntervalMs`. */
  refreshRateLimits(minIntervalMs = RATE_MIN_INTERVAL_MS): Promise<CodexRateLimits | null> {
    if (this.rateInflight) return this.rateInflight;
    if (this.now() - this.lastRateAttemptAt < minIntervalMs) return Promise.resolve(this.status.rateLimits || null);
    if (this.status.state !== 'ok' && this.status.checkedAt) return Promise.resolve(this.status.rateLimits || null);
    this.lastRateAttemptAt = this.now();
    this.rateInflight = (async () => {
      try {
        const rpc = await this.utilityServer();
        const res = await rpc.request('account/rateLimits/read', undefined, 20_000);
        const limits = parseRateLimitsResponse(res, this.now());
        if (limits) this.setRateLimits(limits);
        return limits;
      } catch {
        return this.status.rateLimits || null;
      } finally {
        this.armUtilityIdle();
      }
    })().finally(() => {
      this.rateInflight = null;
    });
    return this.rateInflight;
  }

  /** `account/rateLimits/updated` from any running GPT session. */
  applyRateLimitUpdate(params: unknown): void {
    const merged = mergeRateLimitUpdate(this.status.rateLimits || null, params, this.now());
    if (merged && merged !== this.status.rateLimits) this.setRateLimits(merged);
  }

  dispose(): void {
    if (this.utilityIdle) clearTimeout(this.utilityIdle);
    this.utilityIdle = null;
    this.utility?.dispose();
    this.utility = null;
  }

  // -------------------------------------------------------------------------------------------

  private setRateLimits(limits: CodexRateLimits): void {
    this.status = { ...this.status, rateLimits: limits };
    this.saveCache();
    this.deps.onRateLimits?.(limits);
  }

  private setStatus(patch: Partial<CodexStatus>): CodexStatus {
    this.status = { ...this.status, ...patch, checkedAt: this.now() };
    this.deps.onStatus?.(this.status);
    return this.status;
  }

  private async check(force: boolean): Promise<CodexStatus> {
    const bin = await this.deps.resolveBinary(force).catch(() => null);
    if (!bin) {
      this.dispose();
      return this.setStatus({
        state: 'missing',
        path: undefined,
        version: undefined,
        message: 'Codex CLI was not found on this PC.',
        fix: CODEX_UPDATE_COMMAND,
      });
    }
    if (bin.error || !bin.launch) {
      return this.setStatus({ state: 'error', path: bin.path, message: bin.error || 'Codex CLI cannot be launched.' });
    }
    const version = parseCodexVersion(bin.version) || undefined;
    if (version && !codexVersionOk(version)) {
      this.dispose();
      return this.setStatus({
        state: 'too_old',
        path: bin.path,
        version,
        message: `Codex CLI ${version} is too old for GPT sessions (needs ${CODEX_MIN_VERSION} or newer).`,
        fix: CODEX_UPDATE_COMMAND,
      });
    }
    try {
      const rpc = await this.utilityServer(bin.launch);
      const account = await rpc.request<GetAccountResponse>('account/read', {}, 20_000);
      const signedIn = !!account?.account;
      const authMode = account?.account?.type;
      const planType = account?.account && account.account.type === 'chatgpt' ? account.account.planType : undefined;
      let models = this.status.models;
      let modelsFetchedAt = this.status.modelsFetchedAt;
      if (signedIn || !account?.requiresOpenaiAuth) {
        models = await this.listModels(rpc).catch(() => models);
        modelsFetchedAt = this.now();
      }
      const status = this.setStatus({
        state: signedIn || !account?.requiresOpenaiAuth ? 'ok' : 'signed_out',
        path: bin.path,
        version,
        message: signedIn || !account?.requiresOpenaiAuth ? undefined : 'Codex CLI is not signed in to ChatGPT.',
        fix: signedIn || !account?.requiresOpenaiAuth ? undefined : CODEX_LOGIN_COMMAND,
        authMode,
        planType: typeof planType === 'string' ? planType : undefined,
        models,
        modelsFetchedAt,
      });
      this.saveCache();
      if (status.state === 'ok') void this.refreshRateLimits(force ? 0 : RATE_MIN_INTERVAL_MS);
      return status;
    } catch (err) {
      return this.setStatus({
        state: 'error',
        path: bin.path,
        version,
        message: `Codex app-server did not start: ${err instanceof Error ? err.message : String(err)}`,
        fix: CODEX_UPDATE_COMMAND,
      });
    } finally {
      this.armUtilityIdle();
    }
  }

  private async listModels(rpc: CodexAppServer): Promise<CodexModelInfo[]> {
    const all: CodexModelInfo[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const res: ModelListResponse = await rpc.request<ModelListResponse>('model/list', cursor ? { cursor } : {}, 20_000);
      all.push(...parseModelList(res));
      cursor = res?.nextCursor || null;
      if (!cursor) break;
    }
    const seen = new Set<string>();
    return all.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  }

  private async utilityServer(launch?: CodexLaunch): Promise<CodexAppServer> {
    if (this.utilityIdle) {
      clearTimeout(this.utilityIdle);
      this.utilityIdle = null;
    }
    if (this.utility?.alive) return this.utility;
    if (this.utilityStarting) return this.utilityStarting;
    this.utilityStarting = (async () => {
      let l = launch;
      if (!l) {
        const bin = await this.deps.resolveBinary(false);
        if (!bin?.launch) throw new Error('Codex CLI was not found.');
        l = bin.launch;
      }
      const rpc = new CodexAppServer({
        launch: l,
        cwd: os.tmpdir(),
        env: { ...process.env },
        label: 'codex status',
        killFn: (child) => this.deps.killTree(child),
        onNotification: (method, params) => {
          if (method === 'account/rateLimits/updated') this.applyRateLimitUpdate(params);
        },
      });
      await rpc.start(30_000);
      this.utility = rpc;
      return rpc;
    })().finally(() => {
      this.utilityStarting = null;
    });
    return this.utilityStarting;
  }

  private armUtilityIdle(): void {
    if (this.utilityIdle) clearTimeout(this.utilityIdle);
    this.utilityIdle = setTimeout(() => {
      this.utilityIdle = null;
      this.utility?.dispose();
      this.utility = null;
    }, UTILITY_IDLE_MS);
    this.utilityIdle.unref?.();
  }

  private cachePath(): string | null {
    return this.deps.dataDir ? path.join(this.deps.dataDir, CACHE_FILE) : null;
  }

  private loadCache(): PersistedCodexCache {
    const p = this.cachePath();
    if (!p) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as PersistedCodexCache;
      return {
        models: Array.isArray(raw.models) ? parseModelList({ data: raw.models.map((m) => ({ ...m, model: m.id, supportedReasoningEfforts: m.efforts.map((e) => ({ reasoningEffort: e })), defaultReasoningEffort: m.defaultEffort })) }) : undefined,
        modelsFetchedAt: typeof raw.modelsFetchedAt === 'number' ? raw.modelsFetchedAt : undefined,
        rateLimits: raw.rateLimits && Array.isArray(raw.rateLimits.windows) ? raw.rateLimits : undefined,
      };
    } catch {
      return {};
    }
  }

  private saveCache(): void {
    const p = this.cachePath();
    if (!p) return;
    const payload: PersistedCodexCache = {
      models: this.status.models,
      modelsFetchedAt: this.status.modelsFetchedAt,
      rateLimits: this.status.rateLimits,
    };
    const tmp = `${p}.tmp`;
    fs.promises
      .writeFile(tmp, JSON.stringify(payload), 'utf8')
      .then(() => fs.promises.rename(tmp, p))
      .catch(() => {});
  }
}
