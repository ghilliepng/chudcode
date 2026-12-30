import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { forEachLine } from './lineReader';
import { getWindowStartAndNextReset, resolveModelPrice } from '../shared/pricing';
import { codexTokenUsage } from '../shared/codex';
import type {
  ModelPriceEntry,
  ProviderBudgetConfig,
  ProviderId,
  UsageAnalyticsRequest,
  UsageAnalyticsResponse,
  UsageLimitBar,
  UsageModelBreakdown,
  UsageProviderSummary,
  UsageTimeBucket,
} from '../shared/types';

interface CachedMsgRecord {
  mid: string;
  ts: number;
  model: string;
  sid: string;
  inTok: number;
  outTok: number;
  crTok: number;
  cwTok: number;
}

interface CachedFileEntry {
  mtimeMs: number;
  size: number;
  /** Byte offset just past the last complete line parsed (append-only files resume here). */
  parsedBytes?: number;
  /** Lines seen up to parsedBytes (keeps fallback ids stable when resuming). */
  lineCount?: number;
  provider: ProviderId;
  projectKey: string;
  projectName: string;
  /** Codex rollouts: the model of the latest turn_context seen (usage lines carry none). */
  lastModel?: string;
  records: CachedMsgRecord[];
}

interface DiskCacheFile {
  version: number;
  files: Record<string, CachedFileEntry>;
}

interface WorkerPayload {
  cachePath: string;
  req: UsageAnalyticsRequest;
  pricing: Record<string, ModelPriceEntry>;
  budgets: Record<ProviderId, ProviderBudgetConfig>;
  /** Epoch ms marks: report local Antigravity cost recorded since each (Gemini usage calibration). */
  agyMarks?: number[];
  /** When Claude Code last said the weekly window resets (epoch ms). Its percentages are applied in the main process. */
  claudeWeeklyResetAt?: number;
  /** Custom project names set in Chud Code, by lower-cased project path (the projectKey). */
  projectNames?: Record<string, string>;
  liveLedger: {
    id: string;
    timestamp: number;
    provider: ProviderId;
    model: string;
    sessionKey: string;
    projectKey: string;
    projectName: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  }[];
}

const CACHE_VERSION = 4;

const PROVIDER_NAMES: Record<ProviderId, string> = {
  claude: 'Claude Code',
  antigravity: 'Gemini',
  gemini: 'Gemini',
  ollama: 'Local Qwen',
  codex: 'GPT (Codex)',
};

// Pre-compiled fast field extractors (avoids JSON.parse on multi-MB tool-output lines -> 15-30x faster!)
const RE_CWD = /"cwd"\s*:\s*"((?:[^"\\]|\\.)+)"/;
const RE_MODEL = /"model"\s*:\s*"([^"]+)"/;
const RE_SESSION_ID = /"sessionId"\s*:\s*"([^"]+)"/;
const RE_MSG_ID = /"id"\s*:\s*"(msg_[^"]+)"/;
const RE_REQ_ID = /"requestId"\s*:\s*"([^"]+)"/;
const RE_UUID = /"uuid"\s*:\s*"([^"]+)"/;
const RE_TIMESTAMP = /"timestamp"\s*:\s*"([^"]+)"/;
const RE_CREATED_AT = /"created_at"\s*:\s*"([^"]+)"/;
const RE_STEP_INDEX = /"step_index"\s*:\s*(\d+)/;
const RE_IN_TOK = /"input_tokens"\s*:\s*(\d+)/;
const RE_OUT_TOK = /"output_tokens"\s*:\s*(\d+)/;
const RE_CR_TOK = /"cache_read_input_tokens"\s*:\s*(\d+)/;
const RE_CR_TOK_AGY = /"cache_read_tokens"\s*:\s*(\d+)/;
const RE_CW_TOK = /"cache_creation_input_tokens"\s*:\s*(\d+)/;
const RE_CW_TOK_AGY = /"cache_write_tokens"\s*:\s*(\d+)/;

function unescapeJsonString(raw: string): string {
  return raw.replace(/\\\\/g, '\\').replace(/\\"/g, '"');
}

function normalizeWorktreePath(rawCwd: string): string {
  const cleaned = rawCwd.trim().replace(/[\\/]+$/, '');
  const wtMatch = /^(.*?)[\\/]\.(?:claude|git)[\\/]worktrees[\\/]([^\\/]+)$/i.exec(cleaned);
  return wtMatch ? wtMatch[1] : cleaned;
}

function guessCwdFromDir(dirName: string): string {
  const trimmed = dirName.replace(/^-+/, '');
  const m = /^([A-Za-z])--(.*)$/.exec(trimmed) || /^([A-Za-z])-(.*)$/.exec(trimmed);
  if (m) return `${m[1].toUpperCase()}:\\${m[2].replace(/-/g, '\\')}`;
  return dirName;
}

function normalizeAntigravityModel(raw: string): string {
  return raw.trim().replace(/-(low|medium|high|xhigh)$/i, '') || 'gemini-4-neon';
}

function computeCostsWithPrice(
  p: ModelPriceEntry | null,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number
) {
  if (!p) {
    return {
      inputCostUsd: 0,
      outputCostUsd: 0,
      cacheReadCostUsd: 0,
      cacheWriteCostUsd: 0,
      cacheSavingsUsd: 0,
      totalCostUsd: 0,
      priced: false,
    };
  }
  const inputCostUsd = (inputTokens / 1_000_000) * p.inputPerM;
  const outputCostUsd = (outputTokens / 1_000_000) * p.outputPerM;
  const cacheReadCostUsd = (cacheReadTokens / 1_000_000) * p.cacheReadPerM;
  const cacheWriteCostUsd = (cacheWriteTokens / 1_000_000) * p.cacheWritePerM;
  const cacheSavingsUsd = (cacheReadTokens / 1_000_000) * Math.max(0, p.inputPerM - p.cacheReadPerM);
  return {
    inputCostUsd,
    outputCostUsd,
    cacheReadCostUsd,
    cacheWriteCostUsd,
    cacheSavingsUsd,
    totalCostUsd: inputCostUsd + outputCostUsd + cacheReadCostUsd + cacheWriteCostUsd,
    priced: true,
  };
}

function makePriceResolver(pricing: Record<string, ModelPriceEntry>) {
  const cache = new Map<string, ModelPriceEntry | null>();
  return (model: string, provider: ProviderId): ModelPriceEntry | null => {
    const key = `${provider}\0${model}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const lower = model.toLowerCase();
    const resolved =
      provider === 'ollama' || lower.endsWith('-free') || lower.includes(':free')
        ? null
        : resolveModelPrice(model, provider, pricing);
    cache.set(key, resolved);
    return resolved;
  };
}

function changesSidecarPath(cachePath: string): string {
  return `${cachePath}.changes`;
}

function loadDiskCache(cachePath: string): {
  cache: DiskCacheFile;
  hasBaseFile: boolean;
  changesBytes: number;
  changesEntries: number;
} {
  let cache: DiskCacheFile = { version: CACHE_VERSION, files: {} };
  let hasBaseFile = false;
  try {
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as DiskCacheFile;
      if (parsed && parsed.version === CACHE_VERSION && parsed.files) {
        cache = parsed;
        hasBaseFile = true;
      }
    }
  } catch {
    // start fresh
  }
  let changesBytes = 0;
  let changesEntries = 0;
  const sidecar = changesSidecarPath(cachePath);
  if (hasBaseFile && fs.existsSync(sidecar)) {
    try {
      const raw = fs.readFileSync(sidecar, 'utf8');
      changesBytes = Buffer.byteLength(raw, 'utf8');
      for (const line of raw.split('\n')) {
        if (!line) continue;
        try {
          const op = JSON.parse(line) as { k?: string; v?: CachedFileEntry; d?: 1 };
          if (!op || typeof op.k !== 'string') continue;
          if (op.d === 1) {
            delete cache.files[op.k];
            changesEntries++;
          } else if (op.v && typeof op.v === 'object') {
            cache.files[op.k] = op.v;
            changesEntries++;
          }
        } catch {
          // Ignore a truncated trailing NDJSON line from an interrupted append.
        }
      }
    } catch {
      // ignore unreadable sidecar
    }
  }
  return { cache, hasBaseFile, changesBytes, changesEntries };
}

/**
 * The cache stays in memory between runs (this worker is long-lived), so a run no longer re-reads and
 * re-parses a 30+ MB JSON file. Timed saves append only modified/deleted file entries to a small
 * `.changes` NDJSON sidecar instead of rewriting the full base file; explicit `flush` (idle stop /
 * quit) or large sidecars compact atomically back into `usage-cache.json`.
 */
const CACHE_SAVE_MIN_INTERVAL_MS = 3 * 60_000;
const CHANGES_COMPACT_MAX_BYTES = 4 * 1024 * 1024;
const CHANGES_COMPACT_MAX_ENTRIES = 150;

interface DedupedCacheEntry {
  prov: ProviderId;
  fileEntry: CachedFileEntry;
  r: CachedMsgRecord;
}

const memo: {
  path: string;
  cache: DiskCacheFile;
  hasBaseFile: boolean;
  dirty: boolean;
  pendingChanged: Set<string>;
  pendingDeleted: Set<string>;
  changesBytes: number;
  changesEntries: number;
  lastSaveAt: number;
  timer: NodeJS.Timeout | null;
  revision: number;
  dedupedRevision: number;
  dedupedCutoffBucket: number;
  dedupedEntries: DedupedCacheEntry[];
} = {
  path: '',
  cache: { version: CACHE_VERSION, files: {} },
  hasBaseFile: false,
  dirty: false,
  pendingChanged: new Set(),
  pendingDeleted: new Set(),
  changesBytes: 0,
  changesEntries: 0,
  lastSaveAt: 0,
  timer: null,
  revision: 0,
  dedupedRevision: -1,
  dedupedCutoffBucket: -1,
  dedupedEntries: [],
};

function getDiskCache(cachePath: string): DiskCacheFile {
  if (memo.path !== cachePath) {
    const loaded = loadDiskCache(cachePath);
    memo.path = cachePath;
    memo.cache = loaded.cache;
    memo.hasBaseFile = loaded.hasBaseFile;
    memo.changesBytes = loaded.changesBytes;
    memo.changesEntries = loaded.changesEntries;
    memo.dirty = false;
    memo.pendingChanged.clear();
    memo.pendingDeleted.clear();
    memo.lastSaveAt = 0;
    memo.revision++;
    memo.dedupedRevision = -1;
    memo.dedupedEntries = [];
    if (memo.timer) clearTimeout(memo.timer);
    memo.timer = null;
  }
  return memo.cache;
}

async function persistIncrementalOrCompact(forceCompact: boolean): Promise<void> {
  if (memo.timer) clearTimeout(memo.timer);
  memo.timer = null;
  if (!memo.path) return;
  const hasPending = memo.dirty || memo.pendingChanged.size > 0 || memo.pendingDeleted.size > 0;
  if (!hasPending && (!forceCompact || memo.changesEntries === 0)) return;

  const shouldCompact =
    forceCompact ||
    !memo.hasBaseFile ||
    memo.changesBytes >= CHANGES_COMPACT_MAX_BYTES ||
    memo.changesEntries + memo.pendingChanged.size + memo.pendingDeleted.size >= CHANGES_COMPACT_MAX_ENTRIES;

  memo.dirty = false;
  memo.lastSaveAt = Date.now();

  if (shouldCompact) {
    memo.pendingChanged.clear();
    memo.pendingDeleted.clear();
    await saveDiskCache(memo.path, memo.cache);
    memo.hasBaseFile = true;
    memo.changesBytes = 0;
    memo.changesEntries = 0;
    await fsp.rm(changesSidecarPath(memo.path), { force: true }).catch(() => {});
    return;
  }

  const lines: string[] = [];
  for (const k of memo.pendingChanged) {
    const v = memo.cache.files[k];
    if (v) lines.push(JSON.stringify({ k, v }));
  }
  for (const k of memo.pendingDeleted) {
    if (!memo.cache.files[k]) lines.push(JSON.stringify({ k, d: 1 }));
  }
  memo.pendingChanged.clear();
  memo.pendingDeleted.clear();
  if (lines.length === 0) return;

  const chunk = `${lines.join('\n')}\n`;
  try {
    await fsp.appendFile(changesSidecarPath(memo.path), chunk, 'utf8');
    memo.changesBytes += Buffer.byteLength(chunk, 'utf8');
    memo.changesEntries += lines.length;
  } catch {
    // Fall back to full atomic write if sidecar append fails.
    await saveDiskCache(memo.path, memo.cache);
    memo.hasBaseFile = true;
    memo.changesBytes = 0;
    memo.changesEntries = 0;
    await fsp.rm(changesSidecarPath(memo.path), { force: true }).catch(() => {});
  }
}

async function flushDiskCache(): Promise<void> {
  await persistIncrementalOrCompact(true);
}

function noteDiskCacheChanged(changedKeys: Iterable<string>, deletedKeys: Iterable<string>): Promise<void> {
  memo.dirty = true;
  memo.revision++;
  for (const k of changedKeys) {
    memo.pendingChanged.add(k);
    memo.pendingDeleted.delete(k);
  }
  for (const k of deletedKeys) {
    memo.pendingDeleted.add(k);
    memo.pendingChanged.delete(k);
  }
  const wait = memo.lastSaveAt + CACHE_SAVE_MIN_INTERVAL_MS - Date.now();
  if (wait <= 0) {
    // First write on a brand-new cache (no base file yet) writes the base file immediately;
    // subsequent periodic writes append only the delta to `.changes`.
    return persistIncrementalOrCompact(!memo.hasBaseFile);
  }
  if (!memo.timer) {
    memo.timer = setTimeout(() => void persistIncrementalOrCompact(false), wait);
    memo.timer.unref?.();
  }
  return Promise.resolve();
}

/**
 * Turns the Chud Code ledger into extra usage records. Claude turns run in Chud Code are already in the
 * Claude JSONL transcripts (and GPT turns in the Codex rollout files) the scan reads (the authoritative source),
 * so their ledger entries are dropped: counting both doubled the cost and the bars. Others keep their ledger entries.
 */
export function selectLiveLedger<T extends { provider: string }>(liveLedger: T[]): T[] {
  // GPT turns are in the Codex rollout files the scan reads, so their ledger entries are dropped too.
  return liveLedger.filter((e) => e.provider !== 'claude' && e.provider !== 'codex');
}

async function saveDiskCache(cachePath: string, cache: DiskCacheFile): Promise<void> {
  try {
    const tmp = `${cachePath}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(cache), 'utf8');
    await fsp.rename(tmp, cachePath);
  } catch {
    // ignore
  }
}

// Chunked line reader lives in lineReader.ts (shared with the Claude importer); re-exported for tests.
export { forEachLine };

/** Whether a cached entry can be continued from its last parsed byte (file only grew since). */
function canResume(cached: CachedFileEntry | undefined, size: number, provider: ProviderId): cached is CachedFileEntry {
  return Boolean(
    cached &&
      cached.provider === provider &&
      typeof cached.parsedBytes === 'number' &&
      cached.parsedBytes > 0 &&
      size >= cached.size &&
      size >= cached.parsedBytes
  );
}

/**
 * Regex-based Claude JSONL parser: avoids JSON.parse() on huge tool/message lines, scanning only
 * the small metadata & usage slices. With `prev`, continues from where that scan stopped.
 */
export async function parseClaudeFileFast(
  filePath: string,
  rootDirName: string,
  mtimeMs: number,
  size: number,
  prev?: CachedFileEntry
): Promise<CachedFileEntry> {
  const fallbackSid = path.basename(filePath, '.jsonl');
  const resume = canResume(prev, size, 'claude') ? prev : undefined;
  const byMessageId = new Map<string, CachedMsgRecord>();
  if (resume) for (const r of resume.records) byMessageId.set(r.mid, r);
  let resolvedCwd: string | undefined;
  let lineIdx = resume?.lineCount ?? 0;
  let headText = resume ? null : '';

  let parsedBytes = resume?.parsedBytes ?? 0;
  let readFailed = false;
  try {
    parsedBytes = await forEachLine(filePath, resume?.parsedBytes ?? 0, (line) => {
      if (headText !== null) {
        headText += `${line.slice(0, 8192 - headText.length)}
`;
        const headMatch = RE_CWD.exec(headText);
        if (headMatch) resolvedCwd = normalizeWorktreePath(unescapeJsonString(headMatch[1]));
        if (headMatch || headText.length >= 8192) headText = null;
      }
      const end = line.length;
      const usagePos = line.indexOf('"usage"');
      if (usagePos !== -1) {
        // Slice only the region around "usage" + line header/footer (avoids regexing 500KB tool outputs)
        const usageSlice = line.slice(usagePos, Math.min(end, usagePos + 900));
        const inM = RE_IN_TOK.exec(usageSlice);
        const outM = RE_OUT_TOK.exec(usageSlice);
        const crM = RE_CR_TOK.exec(usageSlice);
        const cwM = RE_CW_TOK.exec(usageSlice);
        const inTok = inM ? Number(inM[1]) : 0;
        const outTok = outM ? Number(outM[1]) : 0;
        const crTok = crM ? Number(crM[1]) : 0;
        const cwTok = cwM ? Number(cwM[1]) : 0;

        if (inTok + outTok + crTok + cwTok > 0) {
          // Metadata lives near the start or end of the JSONL line
          const headSlice = line.slice(0, Math.min(end, 1400));
          const tailSlice = end > 1400 ? line.slice(Math.max(0, end - 1400), end) : '';
          const metaSlice = tailSlice ? `${headSlice}\n${tailSlice}` : headSlice;

          const modelM = RE_MODEL.exec(metaSlice) || RE_MODEL.exec(usageSlice);
          const model = modelM ? modelM[1] : 'claude-sonnet-4-6';

          if (model !== '<synthetic>') {
            if (!resolvedCwd && !resume) {
              const cwdM = RE_CWD.exec(metaSlice);
              if (cwdM) resolvedCwd = normalizeWorktreePath(unescapeJsonString(cwdM[1]));
            }
            const tsM = RE_TIMESTAMP.exec(metaSlice);
            const ts = tsM ? Date.parse(tsM[1]) || mtimeMs : mtimeMs;
            const sidM = RE_SESSION_ID.exec(metaSlice);
            const sid = sidM ? sidM[1] : fallbackSid;
            const midM = RE_MSG_ID.exec(metaSlice) || RE_REQ_ID.exec(metaSlice) || RE_UUID.exec(metaSlice);
            const mid = midM ? midM[1] : `${fallbackSid}:${lineIdx}`;

            const prevRec = byMessageId.get(mid);
            if (!prevRec || outTok >= prevRec.outTok) {
              byMessageId.set(mid, { mid, ts, model, sid, inTok, outTok, crTok, cwTok });
            }
          }
        }
      }
      lineIdx++;
    });
  } catch {
    // unreadable right now: keep the previous cache entry as it was (it will be retried next run)
    readFailed = true;
  }

  if (readFailed && prev) return prev;
  if (resume) {
    return { ...resume, mtimeMs, size, parsedBytes, lineCount: lineIdx, records: Array.from(byMessageId.values()) };
  }
  const cwd = resolvedCwd || normalizeWorktreePath(guessCwdFromDir(rootDirName));
  return {
    mtimeMs,
    size,
    parsedBytes,
    lineCount: lineIdx,
    provider: 'claude',
    projectKey: cwd.toLowerCase(),
    projectName: path.basename(cwd) || rootDirName,
    records: Array.from(byMessageId.values()),
  };
}

export async function parseAntigravityFileFast(
  filePath: string,
  convId: string,
  mtimeMs: number,
  size: number,
  prev?: CachedFileEntry
): Promise<CachedFileEntry> {
  const resume = canResume(prev, size, 'antigravity') ? prev : undefined;
  const records: CachedMsgRecord[] = resume ? [...resume.records] : [];
  const seenSteps = new Set<number>();
  if (resume) {
    for (const r of resume.records) {
      const step = Number(r.mid.split(':').pop());
      if (Number.isFinite(step)) seenSteps.add(step);
    }
  }
  let lineIdx = resume?.lineCount ?? 0;

  let parsedBytes = resume?.parsedBytes ?? 0;
  let readFailed = false;
  try {
    parsedBytes = await forEachLine(filePath, resume?.parsedBytes ?? 0, (line) => {
      const tokPos = line.indexOf('"input_tokens"');
      if (tokPos !== -1) {
        const slice = line.slice(0, Math.min(line.length, tokPos + 400));
        const inM = RE_IN_TOK.exec(slice);
        const outM = RE_OUT_TOK.exec(slice);
        const crM = RE_CR_TOK_AGY.exec(slice);
        const cwM = RE_CW_TOK_AGY.exec(slice);
        const inTok = inM ? Number(inM[1]) : 0;
        const outTok = outM ? Number(outM[1]) : 0;
        const crTok = crM ? Number(crM[1]) : 0;
        const cwTok = cwM ? Number(cwM[1]) : 0;

        if (inTok + outTok + crTok + cwTok > 0) {
          const stepM = RE_STEP_INDEX.exec(slice);
          const step = stepM ? Number(stepM[1]) : lineIdx;
          if (!seenSteps.has(step)) {
            seenSteps.add(step);
            const tsM = RE_CREATED_AT.exec(slice) || RE_TIMESTAMP.exec(slice);
            const ts = tsM ? Date.parse(tsM[1]) || mtimeMs : mtimeMs;
            const modelM = RE_MODEL.exec(slice);
            const model = normalizeAntigravityModel(modelM ? modelM[1] : 'gemini-4-neon');
            records.push({ mid: `agy:${convId}:${step}`, ts, model, sid: convId, inTok, outTok, crTok, cwTok });
          }
        }
      }
      lineIdx++;
    });
  } catch {
    // unreadable right now: keep the previous cache entry as it was
    readFailed = true;
  }

  if (readFailed && prev) return prev;
  return {
    mtimeMs,
    size,
    parsedBytes,
    lineCount: lineIdx,
    provider: 'antigravity',
    projectKey: 'antigravity',
    projectName: 'Antigravity',
    records,
  };
}

/** How far back Codex rollout files are scanned (they are only needed for the 5-hour and weekly windows + the dashboard). */
const CODEX_SCAN_DAYS = 35;
/** Raw Codex token events handed to the main process (it sums them per limit window); a week plus margin. */
const CODEX_EVENT_DAYS = 8;

/**
 * Codex rollout parser (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`): one record per `token_count` event
 * with non-null `info`, from `last_token_usage`. Token convention = Chud Code's own Codex mapping
 * (`codexTokenUsage`): Codex counts cached input inside input_tokens, so input = input - cached, cache read =
 * cached, cache write = cache_write_input_tokens, output = output_tokens (reasoning is inside it already).
 * With no cache writes the sum is Codex's `total_tokens`, the same sum Claude/Gemini records use
 * (input + output + cache read + cache write). Codex repeats a token_count with identical totals, so records are
 * keyed by file + total_token_usage.total_tokens (it only grows within a thread).
 */
export async function parseCodexFileFast(
  filePath: string,
  mtimeMs: number,
  size: number,
  prev?: CachedFileEntry
): Promise<CachedFileEntry> {
  const resume = canResume(prev, size, 'codex') ? prev : undefined;
  const sid = (/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(filePath) ||
    [])[1] || path.basename(filePath, '.jsonl');
  const records: CachedMsgRecord[] = resume ? [...resume.records] : [];
  const seen = new Set<string>(records.map((r) => r.mid));
  let model = resume?.lastModel || 'gpt-codex';
  let lineIdx = resume?.lineCount ?? 0;

  let parsedBytes = resume?.parsedBytes ?? 0;
  let readFailed = false;
  try {
    parsedBytes = await forEachLine(filePath, resume?.parsedBytes ?? 0, (line) => {
      lineIdx++;
      if (line.indexOf('"turn_context"') !== -1) {
        // The model sits after the permission profile, a few KB in; the line is small.
        const m = RE_MODEL.exec(line.slice(0, 20_000));
        if (m && m[1]) model = m[1];
        return;
      }
      if (line.indexOf('"token_count"') === -1) return;
      let obj: any;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      const payload = obj?.payload;
      if (obj?.type !== 'event_msg' || payload?.type !== 'token_count') return;
      const info = payload.info;
      const last = info?.last_token_usage;
      if (!info || !last || typeof last !== 'object') return;
      const total = Number(info.total_token_usage?.total_tokens);
      const key = Number.isFinite(total) ? total : -lineIdx;
      const mid = `codex:${sid}:${key}`;
      if (seen.has(mid)) return;
      const u = codexTokenUsage({
        inputTokens: Number(last.input_tokens) || 0,
        cachedInputTokens: Number(last.cached_input_tokens) || 0,
        cacheWriteInputTokens: Number(last.cache_write_input_tokens) || 0,
        outputTokens: Number(last.output_tokens) || 0,
      });
      if (u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens <= 0) return;
      seen.add(mid);
      const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) || mtimeMs : mtimeMs;
      records.push({
        mid,
        ts,
        model,
        sid,
        inTok: u.inputTokens,
        outTok: u.outputTokens,
        crTok: u.cacheReadTokens,
        cwTok: u.cacheWriteTokens,
      });
    });
  } catch {
    // unreadable right now: keep the previous cache entry as it was
    readFailed = true;
  }

  if (readFailed && prev) return prev;
  return {
    mtimeMs,
    size,
    parsedBytes,
    lineCount: lineIdx,
    provider: 'codex',
    projectKey: 'codex',
    projectName: 'GPT (Codex)',
    lastModel: model,
    records,
  };
}

/** Rollout files under `<codexHome>/sessions` modified within `days` (YYYY/MM/DD tree, depth-bounded). */
export function discoverCodexRollouts(
  sessionsRoot: string,
  nowMs: number,
  days = CODEX_SCAN_DAYS
): { filePath: string; mtimeMs: number; size: number }[] {
  const out: { filePath: string; mtimeMs: number; size: number }[] = [];
  const cutoff = nowMs - days * 24 * 60 * 60 * 1000;
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= cutoff && st.size >= 30) out.push({ filePath: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // gone
        }
      }
    }
  };
  walk(sessionsRoot, 0);
  return out;
}

async function runAnalytics(payload: WorkerPayload): Promise<UsageAnalyticsResponse> {
  const { cachePath, req, pricing, budgets, liveLedger } = payload;
  const now = Date.now();
  const cutoff90d = now - 92 * 24 * 60 * 60 * 1000;

  const diskCache = getDiskCache(cachePath);
  let cacheDirty = false;
  const activeFilePaths = new Set<string>();

  type PendingJob =
    | { kind: 'claude'; filePath: string; rootDirName: string; mtimeMs: number; size: number }
    | { kind: 'agy'; filePath: string; convId: string; mtimeMs: number; size: number }
    | { kind: 'codex'; filePath: string; mtimeMs: number; size: number };

  const jobs: PendingJob[] = [];

  // 1. Discover Claude JSONL files
  const claudeRoot = process.env.CLAUDE_CONFIG_DIR
    ? path.join(process.env.CLAUDE_CONFIG_DIR, 'projects')
    : path.join(os.homedir(), '.claude', 'projects');

  if (fs.existsSync(claudeRoot)) {
    const walk = (dir: string, rootDirName: string, depth: number) => {
      if (depth > 3) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(full, rootDirName, depth + 1);
        } else if (e.isFile() && e.name.endsWith('.jsonl')) {
          let stat: fs.Stats;
          try {
            stat = fs.statSync(full);
          } catch {
            continue;
          }
          if (stat.mtimeMs < cutoff90d || stat.size < 30) continue;
          activeFilePaths.add(full);
          const cached = diskCache.files[full];
          if (!req.rebuildCache && cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            continue;
          }
          jobs.push({ kind: 'claude', filePath: full, rootDirName, mtimeMs: stat.mtimeMs, size: stat.size });
        }
      }
    };

    try {
      for (const d of fs.readdirSync(claudeRoot, { withFileTypes: true })) {
        if (d.isDirectory()) walk(path.join(claudeRoot, d.name), d.name, 0);
      }
    } catch {
      // ignore
    }
  }

  // 2. Discover Antigravity transcripts
  // Both the app's classic brain dir and the CLI's. Same transcript format; records are keyed by
  // agy:<conversationId>:<step> and deduplicated globally, so nothing is counted twice.
  for (const agyBrainRoot of [
    path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
  ]) {
  if (fs.existsSync(agyBrainRoot)) {
    try {
      for (const convDir of fs.readdirSync(agyBrainRoot, { withFileTypes: true })) {
        if (!convDir.isDirectory()) continue;
        const transcriptPath = path.join(
          agyBrainRoot,
          convDir.name,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        );
        if (!fs.existsSync(transcriptPath)) continue;
        let stat: fs.Stats;
        try {
          stat = fs.statSync(transcriptPath);
        } catch {
          continue;
        }
        if (stat.mtimeMs < cutoff90d || stat.size < 30) continue;
        activeFilePaths.add(transcriptPath);
        const cached = diskCache.files[transcriptPath];
        if (!req.rebuildCache && cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          continue;
        }
        jobs.push({
          kind: 'agy',
          filePath: transcriptPath,
          convId: convDir.name,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        });
      }
    } catch {
      // ignore
    }
  }
  }

  // 3. Discover Codex rollouts (GPT sessions of Chud Code and of the user's own Codex app/CLI share ~/.codex).
  // Only ~/.codex/sessions is read; ~/.codex/auth.json and the rest of the folder are never touched.
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  for (const f of discoverCodexRollouts(path.join(codexHome, 'sessions'), now)) {
    activeFilePaths.add(f.filePath);
    const cached = diskCache.files[f.filePath];
    if (!req.rebuildCache && cached && cached.mtimeMs === f.mtimeMs && cached.size === f.size) continue;
    jobs.push({ kind: 'codex', ...f });
  }

  // 4. Process uncached/modified files in parallel batches of 4 (each read is chunked)
  const changedFileKeys: string[] = [];
  const deletedFileKeys: string[] = [];
  const BATCH_SIZE = 4;
  for (let i = 0; i < jobs.length; i += BATCH_SIZE) {
    const batch = jobs.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map((job) => {
        const prev = req.rebuildCache ? undefined : diskCache.files[job.filePath];
        return job.kind === 'claude'
          ? parseClaudeFileFast(job.filePath, job.rootDirName, job.mtimeMs, job.size, prev)
          : job.kind === 'codex'
            ? parseCodexFileFast(job.filePath, job.mtimeMs, job.size, prev)
            : parseAntigravityFileFast(job.filePath, job.convId, job.mtimeMs, job.size, prev);
      })
    );
    for (let j = 0; j < batch.length; j++) {
      const fp = batch[j].filePath;
      diskCache.files[fp] = results[j];
      changedFileKeys.push(fp);
      cacheDirty = true;
    }
  }

  // Prune deleted/expired files from cache
  for (const key of Object.keys(diskCache.files)) {
    if (!activeFilePaths.has(key)) {
      delete diskCache.files[key];
      deletedFileKeys.push(key);
      cacheDirty = true;
    }
  }
  if (cacheDirty) {
    await noteDiskCacheChanged(changedFileKeys, deletedFileKeys);
  }

  // Build (or reuse across unchanged cache revisions) the cross-file deduplicated record list.
  // Rebuilding uses per-provider Maps keyed by `r.mid` directly (avoiding 190k+ `${prov}:${mid}` strings).
  const cutoffBucket = Math.floor(cutoff90d / 3_600_000);
  if (memo.dedupedRevision !== memo.revision || memo.dedupedCutoffBucket !== cutoffBucket) {
    const byProv = new Map<ProviderId, Map<string, DedupedCacheEntry>>();
    for (const fileEntry of Object.values(diskCache.files)) {
      const prov: ProviderId = fileEntry.provider || 'claude';
      let map = byProv.get(prov);
      if (!map) {
        map = new Map();
        byProv.set(prov, map);
      }
      const recs = fileEntry.records;
      for (let i = 0; i < recs.length; i++) {
        const r = recs[i];
        if (r.ts < cutoff90d) continue;
        const prev = map.get(r.mid);
        if (!prev || r.outTok > prev.r.outTok) {
          map.set(r.mid, { prov, fileEntry, r });
        }
      }
    }
    const deduped: DedupedCacheEntry[] = [];
    for (const map of byProv.values()) {
      for (const entry of map.values()) deduped.push(entry);
    }
    memo.dedupedEntries = deduped;
    memo.dedupedRevision = memo.revision;
    memo.dedupedCutoffBucket = cutoffBucket;
  }

  const resolvePrice = makePriceResolver(pricing);

  const timeframeMs =
    req.timeframe === '24h'
      ? 24 * 60 * 60 * 1000
      : req.timeframe === '7d'
        ? 7 * 24 * 60 * 60 * 1000
        : req.timeframe === '30d'
          ? 30 * 24 * 60 * 60 * 1000
          : 90 * 24 * 60 * 60 * 1000;
  const windowStart = now - timeframeMs;
  const fiveHoursMs = 5 * 60 * 60 * 1000;
  const recent5hFloor = now - fiveHoursMs;
  const codexFrom = now - CODEX_EVENT_DAYS * 24 * 60 * 60 * 1000;

  // Precompute time bucket boundaries (DST-safe exact local hours/days) so inner loop does zero
  // `new Date(ts)` or string-formatting allocations per record.
  interface BucketSlot extends UsageTimeBucket {
    sessionSet: Set<string>;
    startMs: number;
    endMs: number;
  }
  const bucketSlots: BucketSlot[] = [];

  if (req.timeframe === '24h') {
    const startHour = new Date(now - 23 * 3600 * 1000);
    startHour.setMinutes(0, 0, 0);
    for (let h = 0; h < 24; h++) {
      const startMs = startHour.getTime() + h * 3600 * 1000;
      const d = new Date(startMs);
      const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}-${d.getHours()}`;
      const label = d.toLocaleTimeString('en-US', { hour: 'numeric' });
      bucketSlots.push({
        key,
        label,
        timestamp: startMs,
        sessions: 0,
        totalCostUsd: 0,
        totalTokens: 0,
        byProviderCost: { claude: 0, antigravity: 0, gemini: 0, ollama: 0, codex: 0 },
        byProviderTokens: { claude: 0, antigravity: 0, gemini: 0, ollama: 0, codex: 0 },
        sessionSet: new Set(),
        startMs,
        endMs: startMs + 3600 * 1000,
      });
    }
  } else {
    const daysCount = req.timeframe === '7d' ? 7 : req.timeframe === '30d' ? 30 : 90;
    const startDay = new Date(now);
    startDay.setHours(0, 0, 0, 0);
    startDay.setDate(startDay.getDate() - (daysCount - 1));
    for (let i = 0; i < daysCount; i++) {
      const d = new Date(startDay);
      d.setDate(startDay.getDate() + i);
      const dNext = new Date(startDay);
      dNext.setDate(startDay.getDate() + i + 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
        d.getDate()
      ).padStart(2, '0')}`;
      const label = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }).toUpperCase();
      bucketSlots.push({
        key,
        label,
        timestamp: d.getTime(),
        sessions: 0,
        totalCostUsd: 0,
        totalTokens: 0,
        byProviderCost: { claude: 0, antigravity: 0, gemini: 0, ollama: 0, codex: 0 },
        byProviderTokens: { claude: 0, antigravity: 0, gemini: 0, ollama: 0, codex: 0 },
        sessionSet: new Set(),
        startMs: d.getTime(),
        endMs: dNext.getTime(),
      });
    }
  }
  const firstBucketStart = bucketSlots.length > 0 ? bucketSlots[0].startMs : 0;
  const lastBucketEnd = bucketSlots.length > 0 ? bucketSlots[bucketSlots.length - 1].endMs : 0;

  const findBucket = (ts: number): BucketSlot | undefined => {
    if (ts < firstBucketStart || ts >= lastBucketEnd) return undefined;
    let lo = 0;
    let hi = bucketSlots.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const slot = bucketSlots[mid];
      if (ts < slot.startMs) hi = mid - 1;
      else if (ts >= slot.endMs) lo = mid + 1;
      else return slot;
    }
    return undefined;
  };

  // Precompute limit-window metadata for Claude and Antigravity so the single pass computes them directly.
  const nowDate = new Date(now);
  interface LimitAccum {
    prov: ProviderId;
    cfg: ProviderBudgetConfig;
    winStart: number;
    nextReset: number;
    winUsedUsd: number;
    winUsedTok: number;
    fableUsedUsd: number;
    fableUsedTok: number;
    fableCount: number;
    allTimestamps: number[];
    recent5h: Array<{ ts: number; costUsd: number; tok: number }>;
  }
  const limitAccumByProv = new Map<ProviderId, LimitAccum>();
  for (const prov of ['claude', 'antigravity'] as ProviderId[]) {
    if (req.providerFilter !== 'all' && req.providerFilter !== prov) continue;
    const cfg = budgets[prov];
    const configured = getWindowStartAndNextReset(cfg, nowDate);
    const claudeReset = payload.claudeWeeklyResetAt;
    const realReset =
      prov === 'claude' && cfg.windowType === 'weekly' && claudeReset && claudeReset > now ? claudeReset : undefined;
    const winStart = realReset ? realReset - 7 * 24 * 60 * 60 * 1000 : configured.windowStart;
    const nextReset = realReset ?? configured.nextReset;
    limitAccumByProv.set(prov, {
      prov,
      cfg,
      winStart,
      nextReset,
      winUsedUsd: 0,
      winUsedTok: 0,
      fableUsedUsd: 0,
      fableUsedTok: 0,
      fableCount: 0,
      allTimestamps: [],
      recent5h: [],
    });
  }

  const agyMarks = payload.agyMarks || [];
  const agyMarkSums = agyMarks.length > 0 ? new Float64Array(agyMarks.length) : null;
  let agyMinMark = Infinity;
  for (let i = 0; i < agyMarks.length; i++) {
    if (agyMarks[i] < agyMinMark) agyMinMark = agyMarks[i];
  }
  const codexEvs: [number, number][] = [];

  const projMap = new Map<string, string>();
  const allSessions = new Set<string>();
  let totalCostUsd = 0;
  let uncachedInput = 0;
  let cachedInput = 0;
  let cacheWrite = 0;
  let output = 0;
  let cacheSavingsUsd = 0;
  const costByType = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

  const provAgg = new Map<ProviderId, { sessions: Set<string>; costUsd: number; tokens: number }>();
  const modelAgg = new Map<
    string,
    { model: string; provider: ProviderId; costUsd: number; tokens: number; priced: boolean }
  >();

  const processRecord = (
    ts: number,
    prov: ProviderId,
    model: string,
    sessionKey: string,
    projectKey: string,
    projectName: string,
    inTok: number,
    outTok: number,
    crTok: number,
    cwTok: number
  ) => {
    if (!projMap.has(projectKey)) projMap.set(projectKey, projectName);

    const tok = inTok + outTok + crTok + cwTok;
    if (prov === 'codex' && ts >= codexFrom) {
      codexEvs.push([ts, tok]);
    }

    const inTimeframe =
      ts >= windowStart &&
      (req.providerFilter === 'all' || prov === req.providerFilter) &&
      (req.projectFilter === 'all' || projectKey === req.projectFilter);

    const lim = limitAccumByProv.get(prov);
    if (lim) lim.allTimestamps.push(ts);

    const needsLimWin = lim !== undefined && ts >= lim.winStart;
    const needsLim5h = lim !== undefined && ts >= recent5hFloor;
    const needsAgyMarks = agyMarkSums !== null && prov === 'antigravity' && ts >= agyMinMark;

    if (!inTimeframe && !needsLimWin && !needsLim5h && !needsAgyMarks) return;

    const costs = computeCostsWithPrice(resolvePrice(model, prov), inTok, outTok, crTok, cwTok);

    if (inTimeframe) {
      allSessions.add(sessionKey);
      totalCostUsd += costs.totalCostUsd;
      uncachedInput += inTok;
      cachedInput += crTok;
      cacheWrite += cwTok;
      output += outTok;
      cacheSavingsUsd += costs.cacheSavingsUsd;
      costByType.input += costs.inputCostUsd;
      costByType.cacheRead += costs.cacheReadCostUsd;
      costByType.cacheWrite += costs.cacheWriteCostUsd;
      costByType.output += costs.outputCostUsd;

      let pa = provAgg.get(prov);
      if (!pa) {
        pa = { sessions: new Set(), costUsd: 0, tokens: 0 };
        provAgg.set(prov, pa);
      }
      pa.sessions.add(sessionKey);
      pa.costUsd += costs.totalCostUsd;
      pa.tokens += tok;

      const mKey = `${prov}:${model}`;
      let ma = modelAgg.get(mKey);
      if (!ma) {
        ma = { model, provider: prov, costUsd: 0, tokens: 0, priced: costs.priced };
        modelAgg.set(mKey, ma);
      }
      ma.costUsd += costs.totalCostUsd;
      ma.tokens += tok;

      const bucket = findBucket(ts);
      if (bucket) {
        bucket.sessionSet.add(sessionKey);
        bucket.totalCostUsd += costs.totalCostUsd;
        bucket.totalTokens += tok;
        bucket.byProviderCost[prov] += costs.totalCostUsd;
        bucket.byProviderTokens[prov] += tok;
      }
    }

    if (needsLimWin && lim) {
      lim.winUsedUsd += costs.totalCostUsd;
      lim.winUsedTok += tok;
      if (prov === 'claude' && model.toLowerCase().includes('fable')) {
        lim.fableUsedUsd += costs.totalCostUsd;
        lim.fableUsedTok += tok;
        lim.fableCount++;
      }
    }
    if (needsLim5h && lim) {
      lim.recent5h.push({ ts, costUsd: costs.totalCostUsd, tok });
    }
    if (needsAgyMarks && agyMarkSums) {
      for (let i = 0; i < agyMarks.length; i++) {
        if (ts >= agyMarks[i]) agyMarkSums[i] += costs.totalCostUsd;
      }
    }
  };

  // Single streaming pass over cached deduped records (zero intermediate UnifiedRec allocations).
  const dedupedEntries = memo.dedupedEntries;
  for (let i = 0; i < dedupedEntries.length; i++) {
    const { prov, fileEntry, r } = dedupedEntries[i];
    if (r.ts < cutoff90d) continue;
    processRecord(
      r.ts,
      prov,
      r.model,
      `${prov}:${r.sid}`,
      fileEntry.projectKey,
      fileEntry.projectName,
      r.inTok,
      r.outTok,
      r.crTok,
      r.cwTok
    );
  }

  for (const e of selectLiveLedger(liveLedger)) {
    if (e.timestamp < cutoff90d) continue;
    const prov: ProviderId = e.provider === 'gemini' ? 'antigravity' : e.provider;
    processRecord(
      e.timestamp,
      prov,
      e.model,
      e.sessionKey,
      e.projectKey,
      e.projectName,
      e.inputTokens,
      e.outputTokens,
      e.cacheReadTokens,
      e.cacheWriteTokens
    );
  }

  const availableProjects = Array.from(projMap.entries())
    .map(([key, name]) => ({ key, name: payload.projectNames?.[key] || name }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const processedTokens = uncachedInput + cachedInput + cacheWrite + output;

  const providers: UsageProviderSummary[] = (['claude', 'antigravity', 'codex', 'ollama'] as ProviderId[])
    .map((prov) => {
      const pa = provAgg.get(prov);
      const costUsd = pa?.costUsd || 0;
      const tokens = pa?.tokens || 0;
      return {
        provider: prov,
        label: PROVIDER_NAMES[prov],
        sessions: pa?.sessions.size || 0,
        costUsd,
        tokens,
        costSharePct: totalCostUsd > 0 ? (costUsd / totalCostUsd) * 100 : 0,
        tokenSharePct: processedTokens > 0 ? (tokens / processedTokens) * 100 : 0,
      };
    })
    .filter((p) => (p.provider !== 'ollama' && p.provider !== 'codex') || p.sessions > 0)
    .sort((a, b) => b.costUsd - a.costUsd);

  const series: UsageTimeBucket[] = bucketSlots.map((b) => ({
    key: b.key,
    label: b.label,
    timestamp: b.timestamp,
    sessions: b.sessionSet.size,
    totalCostUsd: b.totalCostUsd,
    totalTokens: b.totalTokens,
    byProviderCost: b.byProviderCost,
    byProviderTokens: b.byProviderTokens,
  }));

  const models: UsageModelBreakdown[] = Array.from(modelAgg.values())
    .map((m) => ({
      ...m,
      costSharePct: totalCostUsd > 0 ? (m.costUsd / totalCostUsd) * 100 : 0,
      tokenSharePct: processedTokens > 0 ? (m.tokens / processedTokens) * 100 : 0,
    }))
    .sort((a, b) => b.costUsd - a.costUsd);

  // Limit bars from local spend. Claude's stay marked as estimates until the main process puts Claude
  // Code's own reading on them.
  const limits: UsageLimitBar[] = [];
  for (const prov of ['claude', 'antigravity'] as ProviderId[]) {
    const lim = limitAccumByProv.get(prov);
    if (!lim) continue;
    const { cfg, winStart, nextReset } = lim;

    // True anchored 5-hour session cycle using fast native Float64Array numeric sort.
    let cycleStart = 0;
    if (lim.allTimestamps.length > 0) {
      const tsArr = Float64Array.from(lim.allTimestamps);
      tsArr.sort();
      for (let i = 0; i < tsArr.length; i++) {
        const ts = tsArr[i];
        if (cycleStart === 0 || ts >= cycleStart + fiveHoursMs) {
          cycleStart = ts;
        }
      }
    }
    const cycleActive = cycleStart > 0 && cycleStart + fiveHoursMs > now;
    let sessionUsedUsd = 0;
    let sessionUsedTok = 0;
    if (cycleActive) {
      for (let i = 0; i < lim.recent5h.length; i++) {
        const item = lim.recent5h[i];
        if (item.ts >= cycleStart) {
          sessionUsedUsd += item.costUsd;
          sessionUsedTok += item.tok;
        }
      }
    }
    const sessionResetInMs = cycleActive ? Math.max(0, cycleStart + fiveHoursMs - now) : 0;
    const sessionCap = cfg.sessionCapUsd || Math.max(15, Math.round(cfg.budgetCapUsd * 0.15));

    limits.push({
      id: `${prov}:session`,
      provider: prov,
      label: 'Session',
      pctLeft: Math.max(0, Math.min(100, (1 - sessionUsedUsd / Math.max(1, sessionCap)) * 100)),
      paceLeftPct: cycleActive ? Math.max(0, Math.min(100, (sessionResetInMs / fiveHoursMs) * 100)) : 100,
      usedUsd: sessionUsedUsd,
      capUsd: sessionCap,
      usedTokens: sessionUsedTok,
      resetInMs: sessionResetInMs,
      resetAt: cycleActive ? cycleStart + fiveHoursMs : undefined,
      ...(prov === 'claude' ? { estimated: true } : {}),
      rateLimitMessage: cfg.rateLimitMessage,
    });

    const winDur = Math.max(1, nextReset - winStart);
    const winPaceLeft = Math.max(0, Math.min(100, ((nextReset - now) / winDur) * 100));

    limits.push({
      id: `${prov}:main`,
      provider: prov,
      label: cfg.windowType === 'weekly' ? 'Weekly' : 'Monthly',
      pctLeft: cfg.rateLimitMessage
        ? Math.min(1, Math.max(0, (1 - lim.winUsedUsd / Math.max(1, cfg.budgetCapUsd)) * 100))
        : Math.max(0, Math.min(100, (1 - lim.winUsedUsd / Math.max(1, cfg.budgetCapUsd)) * 100)),
      paceLeftPct: winPaceLeft,
      usedUsd: lim.winUsedUsd,
      capUsd: cfg.budgetCapUsd,
      usedTokens: lim.winUsedTok,
      resetInMs: Math.max(0, nextReset - now),
      resetAt: nextReset,
      ...(prov === 'claude' ? { estimated: true } : {}),
      rateLimitMessage: cfg.rateLimitMessage,
    });

    if (prov === 'claude' && lim.fableCount > 0) {
      const fableCap = cfg.subModelCapUsd || 300;
      limits.push({
        id: 'claude:fable',
        provider: 'claude',
        label: 'Weekly · Fable',
        pctLeft: Math.max(0, Math.min(100, (1 - lim.fableUsedUsd / Math.max(1, fableCap)) * 100)),
        paceLeftPct: 100,
        usedUsd: lim.fableUsedUsd,
        capUsd: fableCap,
        usedTokens: lim.fableUsedTok,
        resetInMs: 0,
        estimated: true,
      });
    }
  }

  codexEvs.sort((a, b) => a[0] - b[0]);

  return {
    timeframe: req.timeframe,
    availableProjects,
    totals: {
      sessions: allSessions.size,
      costUsd: totalCostUsd,
      processedTokens,
      cachedInput,
      uncachedInput,
      cacheWrite,
      output,
      cacheSavingsUsd,
      costByType,
    },
    providers,
    series,
    models,
    limits,
    codexTokenEvents: codexEvs,
    agyUsedSince: agyMarks.map((at, idx) => ({
      at,
      usedUsd: agyMarkSums ? agyMarkSums[idx] : 0,
    })),
  };
}

/** [timestamp, tokens] per Codex record of the last week (+margin), for the main process's GPT window sums. */
export function codexEvents(
  records: { provider: ProviderId; timestamp: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }[],
  now: number
): [number, number][] {
  const from = now - CODEX_EVENT_DAYS * 24 * 60 * 60 * 1000;
  return records
    .filter((r) => r.provider === 'codex' && r.timestamp >= from)
    .map((r): [number, number] => [r.timestamp, r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens])
    .sort((a, b) => a[0] - b[0]);
}

function postResult(id: number | undefined, run: Promise<UsageAnalyticsResponse>): void {
  run
    .then((data) => parentPort!.postMessage({ id, ok: true, data }))
    .catch((err) =>
      parentPort!.postMessage({
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    );
}

if (parentPort) {
  // Long-lived: one message per run, so the in-memory cache survives between runs.
  parentPort.on('message', (msg: { type?: string; id?: number; payload?: WorkerPayload }) => {
    if (msg?.type === 'run' && msg.payload) {
      postResult(msg.id, runAnalytics(msg.payload));
    } else if (msg?.type === 'flush') {
      void flushDiskCache().then(() => parentPort!.postMessage({ type: 'flushed' }));
    }
  });
  // One-shot start data (older callers): answer once, as before.
  if (workerData) postResult(undefined, runAnalytics(workerData as WorkerPayload));
}
