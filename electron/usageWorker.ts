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

function computeCosts(
  model: string,
  provider: ProviderId,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  pricing: Record<string, ModelPriceEntry>
) {
  const lower = model.toLowerCase();
  if (provider === 'ollama' || lower.endsWith('-free') || lower.includes(':free')) {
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
  const p = resolveModelPrice(model, provider, pricing);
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

function loadDiskCache(cachePath: string): DiskCacheFile {
  try {
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as DiskCacheFile;
      if (parsed && parsed.version === CACHE_VERSION && parsed.files) {
        return parsed;
      }
    }
  } catch {
    // start fresh
  }
  return { version: CACHE_VERSION, files: {} };
}

/**
 * The cache stays in memory between runs (this worker is long-lived), so a run no longer re-reads and
 * re-parses a 20+ MB JSON file. It is written back at most every few minutes (the first run writes at once).
 */
const CACHE_SAVE_MIN_INTERVAL_MS = 3 * 60_000;
const memo: { path: string; cache: DiskCacheFile; dirty: boolean; lastSaveAt: number; timer: NodeJS.Timeout | null } = {
  path: '',
  cache: { version: CACHE_VERSION, files: {} },
  dirty: false,
  lastSaveAt: 0,
  timer: null,
};

function getDiskCache(cachePath: string): DiskCacheFile {
  if (memo.path !== cachePath) {
    memo.path = cachePath;
    memo.cache = loadDiskCache(cachePath);
    memo.dirty = false;
    memo.lastSaveAt = 0;
    if (memo.timer) clearTimeout(memo.timer);
    memo.timer = null;
  }
  return memo.cache;
}

async function flushDiskCache(): Promise<void> {
  if (memo.timer) clearTimeout(memo.timer);
  memo.timer = null;
  if (!memo.dirty || !memo.path) return;
  memo.dirty = false;
  memo.lastSaveAt = Date.now();
  await saveDiskCache(memo.path, memo.cache);
}

function noteDiskCacheChanged(): Promise<void> {
  memo.dirty = true;
  const wait = memo.lastSaveAt + CACHE_SAVE_MIN_INTERVAL_MS - Date.now();
  if (wait <= 0) return flushDiskCache();
  if (!memo.timer) {
    memo.timer = setTimeout(() => void flushDiskCache(), wait);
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

function readLocalClaudeCachedLimits(nowMs: number): {
  fiveHour?: { pctLeft: number; resetInMs: number; resetAt?: number; paceLeftPct: number };
  sevenDay?: { pctLeft: number; resetInMs: number; resetAt?: number; paceLeftPct: number };
  subModels: { key: string; label: string; pctLeft: number; resetInMs: number; resetAt?: number; paceLeftPct: number }[];
  nextWeeklyResetMs?: number;
} | null {
  try {
    const claudeJsonPath = path.join(os.homedir(), '.claude.json');
    if (!fs.existsSync(claudeJsonPath)) return null;
    const raw = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8')) as Record<string, unknown>;
    const cached = (raw.cachedUsageUtilization ||
      raw.usageUtilization ||
      raw.rateLimitStatus ||
      raw.cachedRateLimits) as Record<string, unknown> | undefined;
    if (!cached || typeof cached !== 'object') return null;

    // Unwrap nested `.data` or `.utilization` if present (the CLI caches the
    // live payload under a `utilization` wrapper)
    const root0 =
      cached.data && typeof cached.data === 'object'
        ? (cached.data as Record<string, unknown>)
        : cached;
    const root =
      root0.utilization && typeof root0.utilization === 'object'
        ? (root0.utilization as Record<string, unknown>)
        : root0;

    const parseBucket = (b: unknown, windowDurationMs: number, allowMissingReset = false) => {
      if (!b || typeof b !== 'object') return undefined;
      const obj = b as Record<string, unknown>;
      const rawUtil =
        typeof obj.utilization === 'number'
          ? obj.utilization
          : typeof obj.used_percentage === 'number'
            ? obj.used_percentage
            : typeof obj.percentUsed === 'number'
              ? obj.percentUsed
              : typeof obj.percent === 'number'
                ? obj.percent
                : undefined;
      if (rawUtil === undefined || !Number.isFinite(rawUtil) || rawUtil < 0) return undefined;
      // Live API values are 0..100 (e.g. 0 = 0%, 1 = 1%); only convert strict 0..1 fractions.
      const usedPct = rawUtil > 0 && rawUtil < 1 ? rawUtil * 100 : rawUtil;
      const pctLeft = Math.max(0, Math.min(100, 100 - usedPct));
      const resetsRaw = obj.resets_at ?? obj.resetsAt ?? obj.resetAt;
      if (resetsRaw === undefined || resetsRaw === null || resetsRaw === '') {
        if (!allowMissingReset) return undefined;
        return { pctLeft, resetInMs: 0, resetAt: undefined, paceLeftPct: 100 };
      }
      const resetMs =
        typeof resetsRaw === 'string'
          ? Date.parse(resetsRaw)
          : typeof resetsRaw === 'number'
            ? resetsRaw > 1e12
              ? resetsRaw
              : resetsRaw * 1000
            : NaN;
      if (!Number.isFinite(resetMs) || resetMs <= nowMs) return undefined;
      const resetInMs = Math.max(0, resetMs - nowMs);
      const paceLeftPct = Math.max(0, Math.min(100, (resetInMs / windowDurationMs) * 100));
      return { pctLeft, resetInMs, resetAt: resetMs, paceLeftPct };
    };

    const fiveHoursMs = 5 * 60 * 60 * 1000;
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

    const fiveHour = parseBucket(root.five_hour || root.fiveHour, fiveHoursMs);
    const sevenDay = parseBucket(root.seven_day || root.sevenDay, sevenDaysMs);
    const snapshotIsFresh = Boolean(fiveHour || sevenDay);
    const subModels: { key: string; label: string; pctLeft: number; resetInMs: number; resetAt?: number; paceLeftPct: number }[] = [];

    for (const [k, v] of Object.entries(root)) {
      if (!k.startsWith('seven_day_') && !k.startsWith('sevenDay')) continue;
      if (k === 'seven_day' || k === 'sevenDay') continue;
      const parsed = parseBucket(v, sevenDaysMs, snapshotIsFresh);
      if (!parsed) continue;
      const suffix = k
        .replace(/^seven_day_/i, '')
        .replace(/^sevenDay/i, '')
        .replace(/_/g, ' ')
        .trim();
      if (!suffix) continue;
      const nice = suffix.charAt(0).toUpperCase() + suffix.slice(1);
      subModels.push({ key: k, label: `Weekly · ${nice}`, ...parsed });
    }

    // Model-scoped weekly windows (e.g. the Fable allowance) are not top-level
    // buckets — they arrive in the `limits` array with scope.model.display_name.
    if (Array.isArray(root.limits)) {
      for (const entry of root.limits) {
        if (!entry || typeof entry !== 'object') continue;
        const obj = entry as Record<string, unknown>;
        const kind = typeof obj.kind === 'string' ? obj.kind : '';
        if (!kind.startsWith('weekly')) continue;
        const scope = (obj.scope || {}) as Record<string, unknown>;
        const scopeModel = (scope.model || {}) as Record<string, unknown>;
        const displayName = scopeModel.display_name;
        if (typeof displayName !== 'string' || !displayName) continue;
        const parsed = parseBucket(obj, sevenDaysMs, snapshotIsFresh);
        if (!parsed) continue;
        const nice = displayName.charAt(0).toUpperCase() + displayName.slice(1).toLowerCase();
        const label = `Weekly · ${nice}`;
        if (subModels.some((s) => s.label === label)) continue;
        subModels.push({ key: `seven_day_${nice.toLowerCase()}`, label, ...parsed });
      }
    }

    // Even an expired snapshot tells us when the weekly window rolls over
    let nextWeeklyResetMs: number | undefined;
    const weeklyRaw = (root.seven_day || root.sevenDay) as { resets_at?: unknown } | undefined;
    const lastReset = typeof weeklyRaw?.resets_at === 'string' ? Date.parse(weeklyRaw.resets_at) : NaN;
    if (Number.isFinite(lastReset)) {
      const weeksPassed = Math.max(0, Math.floor((nowMs - lastReset) / sevenDaysMs) + 1);
      nextWeeklyResetMs = lastReset + weeksPassed * sevenDaysMs;
    }

    if (!fiveHour && !sevenDay && subModels.length === 0 && !nextWeeklyResetMs) return null;
    return { fiveHour, sevenDay, subModels, nextWeeklyResetMs };
  } catch {
    return null;
  }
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

  // 4. Process uncached/modified files in parallel batches of 16 (saturates SSD I/O cleanly!)
  // Few at a time: each read is chunked, but several 300 MB transcripts at once still add up.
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
      diskCache.files[batch[j].filePath] = results[j];
      cacheDirty = true;
    }
  }

  // Prune deleted/expired files from cache
  for (const key of Object.keys(diskCache.files)) {
    if (!activeFilePaths.has(key)) {
      delete diskCache.files[key];
      cacheDirty = true;
    }
  }
  if (cacheDirty) {
    await noteDiskCacheChanged();
  }

  interface UnifiedRec {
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
    inputCostUsd: number;
    outputCostUsd: number;
    cacheReadCostUsd: number;
    cacheWriteCostUsd: number;
    cacheSavingsUsd: number;
    totalCostUsd: number;
    priced: boolean;
  }

  const allRecords: UnifiedRec[] = [];

  // Global cross-file deduplication by message.id
  const globalDeduped = new Map<
    string,
    { prov: ProviderId; fileEntry: CachedFileEntry; r: CachedMsgRecord }
  >();
  for (const fileEntry of Object.values(diskCache.files)) {
    const prov: ProviderId = fileEntry.provider || 'claude';
    for (const r of fileEntry.records) {
      if (r.ts < cutoff90d) continue;
      const gKey = `${prov}:${r.mid}`;
      const prev = globalDeduped.get(gKey);
      if (!prev || r.outTok > prev.r.outTok) {
        globalDeduped.set(gKey, { prov, fileEntry, r });
      }
    }
  }

  for (const { prov, fileEntry, r } of globalDeduped.values()) {
    const costs = computeCosts(r.model, prov, r.inTok, r.outTok, r.crTok, r.cwTok, pricing);
    allRecords.push({
      timestamp: r.ts,
      provider: prov,
      model: r.model,
      sessionKey: `${prov}:${r.sid}`,
      projectKey: fileEntry.projectKey,
      projectName: fileEntry.projectName,
      inputTokens: r.inTok,
      outputTokens: r.outTok,
      cacheReadTokens: r.crTok,
      cacheWriteTokens: r.cwTok,
      ...costs,
    });
  }

  for (const e of selectLiveLedger(liveLedger)) {
    if (e.timestamp < cutoff90d) continue;
    const prov: ProviderId = e.provider === 'gemini' ? 'antigravity' : e.provider;
    const costs = computeCosts(
      e.model,
      prov,
      e.inputTokens,
      e.outputTokens,
      e.cacheReadTokens,
      e.cacheWriteTokens,
      pricing
    );
    allRecords.push({
      timestamp: e.timestamp,
      provider: prov,
      model: e.model,
      sessionKey: e.sessionKey,
      projectKey: e.projectKey,
      projectName: e.projectName,
      inputTokens: e.inputTokens,
      outputTokens: e.outputTokens,
      cacheReadTokens: e.cacheReadTokens,
      cacheWriteTokens: e.cacheWriteTokens,
      ...costs,
    });
  }

  const timeframeMs =
    req.timeframe === '24h'
      ? 24 * 60 * 60 * 1000
      : req.timeframe === '7d'
        ? 7 * 24 * 60 * 60 * 1000
        : req.timeframe === '30d'
          ? 30 * 24 * 60 * 60 * 1000
          : 90 * 24 * 60 * 60 * 1000;
  const windowStart = now - timeframeMs;

  const projMap = new Map<string, string>();
  for (const r of allRecords) {
    if (!projMap.has(r.projectKey)) projMap.set(r.projectKey, r.projectName);
  }
  const availableProjects = Array.from(projMap.entries())
    .map(([key, name]) => ({ key, name: payload.projectNames?.[key] || name }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const filtered = allRecords.filter((r) => {
    if (r.timestamp < windowStart) return false;
    if (req.providerFilter !== 'all' && r.provider !== req.providerFilter) return false;
    if (req.projectFilter !== 'all' && r.projectKey !== req.projectFilter) return false;
    return true;
  });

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

  const bucketMap = new Map<string, UsageTimeBucket & { sessionSet: Set<string> }>();
  const bucketKeys: string[] = [];

  if (req.timeframe === '24h') {
    const startHour = new Date(now - 23 * 3600 * 1000);
    startHour.setMinutes(0, 0, 0);
    for (let h = 0; h < 24; h++) {
      const d = new Date(startHour.getTime() + h * 3600 * 1000);
      const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}-${d.getHours()}`;
      const label = d.toLocaleTimeString('en-US', { hour: 'numeric' });
      bucketKeys.push(key);
      bucketMap.set(key, {
        key,
        label,
        timestamp: d.getTime(),
        sessions: 0,
        totalCostUsd: 0,
        totalTokens: 0,
        byProviderCost: { claude: 0, antigravity: 0, gemini: 0, ollama: 0, codex: 0 },
        byProviderTokens: { claude: 0, antigravity: 0, gemini: 0, ollama: 0, codex: 0 },
        sessionSet: new Set(),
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
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
        d.getDate()
      ).padStart(2, '0')}`;
      const label = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }).toUpperCase();
      bucketKeys.push(key);
      bucketMap.set(key, {
        key,
        label,
        timestamp: d.getTime(),
        sessions: 0,
        totalCostUsd: 0,
        totalTokens: 0,
        byProviderCost: { claude: 0, antigravity: 0, gemini: 0, ollama: 0, codex: 0 },
        byProviderTokens: { claude: 0, antigravity: 0, gemini: 0, ollama: 0, codex: 0 },
        sessionSet: new Set(),
      });
    }
  }

  for (const r of filtered) {
    const tok = r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
    allSessions.add(r.sessionKey);
    totalCostUsd += r.totalCostUsd;
    uncachedInput += r.inputTokens;
    cachedInput += r.cacheReadTokens;
    cacheWrite += r.cacheWriteTokens;
    output += r.outputTokens;
    cacheSavingsUsd += r.cacheSavingsUsd;
    costByType.input += r.inputCostUsd;
    costByType.cacheRead += r.cacheReadCostUsd;
    costByType.cacheWrite += r.cacheWriteCostUsd;
    costByType.output += r.outputCostUsd;

    const pa = provAgg.get(r.provider) || { sessions: new Set(), costUsd: 0, tokens: 0 };
    pa.sessions.add(r.sessionKey);
    pa.costUsd += r.totalCostUsd;
    pa.tokens += tok;
    provAgg.set(r.provider, pa);

    const mKey = `${r.provider}:${r.model}`;
    const ma = modelAgg.get(mKey) || {
      model: r.model,
      provider: r.provider,
      costUsd: 0,
      tokens: 0,
      priced: r.priced,
    };
    ma.costUsd += r.totalCostUsd;
    ma.tokens += tok;
    modelAgg.set(mKey, ma);

    const d = new Date(r.timestamp);
    const bKey =
      req.timeframe === '24h'
        ? `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}-${d.getHours()}`
        : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
            d.getDate()
          ).padStart(2, '0')}`;
    const bucket = bucketMap.get(bKey);
    if (bucket) {
      bucket.sessionSet.add(r.sessionKey);
      bucket.totalCostUsd += r.totalCostUsd;
      bucket.totalTokens += tok;
      bucket.byProviderCost[r.provider] += r.totalCostUsd;
      bucket.byProviderTokens[r.provider] += tok;
    }
  }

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

  const series: UsageTimeBucket[] = bucketKeys.map((k) => {
    const b = bucketMap.get(k)!;
    return {
      key: b.key,
      label: b.label,
      timestamp: b.timestamp,
      sessions: b.sessionSet.size,
      totalCostUsd: b.totalCostUsd,
      totalTokens: b.totalTokens,
      byProviderCost: b.byProviderCost,
      byProviderTokens: b.byProviderTokens,
    };
  });

  const models: UsageModelBreakdown[] = Array.from(modelAgg.values())
    .map((m) => ({
      ...m,
      costSharePct: totalCostUsd > 0 ? (m.costUsd / totalCostUsd) * 100 : 0,
      tokenSharePct: processedTokens > 0 ? (m.tokens / processedTokens) * 100 : 0,
    }))
    .sort((a, b) => b.costUsd - a.costUsd);

  // Build Limits bars (prefer local ~/.claude.json cached utilization snapshot if fresh & present; zero OAuth/network!)
  const limits: UsageLimitBar[] = [];
  const nowDate = new Date(now);
  const fiveHoursMs = 5 * 60 * 60 * 1000;
  const cachedClaude = readLocalClaudeCachedLimits(now);

  for (const prov of ['claude', 'antigravity'] as ProviderId[]) {
    if (req.providerFilter !== 'all' && req.providerFilter !== prov) continue;
    const cfg = budgets[prov];
    const provRecords = allRecords.filter((r) => r.provider === prov);

    // True anchored 5-hour session cycle (walks chronologically: each new message after previous 5h cycle ends starts a fresh 5h window)
    const sortedProv = [...provRecords].sort((a, b) => a.timestamp - b.timestamp);
    let cycleStart = 0;
    for (const r of sortedProv) {
      if (cycleStart === 0 || r.timestamp >= cycleStart + fiveHoursMs) {
        cycleStart = r.timestamp;
      }
    }
    const cycleActive = cycleStart > 0 && cycleStart + fiveHoursMs > now;
    const recent5h = cycleActive ? sortedProv.filter((r) => r.timestamp >= cycleStart) : [];
    const sessionResetInMs = cycleActive ? Math.max(0, cycleStart + fiveHoursMs - now) : 0;
    const sessionUsedUsd = recent5h.reduce((s, r) => s + r.totalCostUsd, 0);
    const sessionUsedTok = recent5h.reduce(
      (s, r) => s + r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens,
      0
    );
    const sessionCap = cfg.sessionCapUsd || Math.max(15, Math.round(cfg.budgetCapUsd * 0.15));
    const claude5h = prov === 'claude' ? cachedClaude?.fiveHour : undefined;

    limits.push({
      id: `${prov}:session`,
      provider: prov,
      label: 'Session',
      pctLeft: claude5h
        ? claude5h.pctLeft
        : Math.max(0, Math.min(100, (1 - sessionUsedUsd / Math.max(1, sessionCap)) * 100)),
      paceLeftPct: claude5h
        ? claude5h.paceLeftPct
        : cycleActive
          ? Math.max(0, Math.min(100, (sessionResetInMs / fiveHoursMs) * 100))
          : 100,
      usedUsd: sessionUsedUsd,
      capUsd: sessionCap,
      usedTokens: sessionUsedTok,
      resetInMs: claude5h ? claude5h.resetInMs : sessionResetInMs,
      resetAt: claude5h ? claude5h.resetAt : cycleActive ? cycleStart + fiveHoursMs : undefined,
      ...(prov === 'claude' && !claude5h ? { estimated: true } : {}),
      rateLimitMessage: cfg.rateLimitMessage,
    });

    // Main Weekly or Monthly window
    const configured = getWindowStartAndNextReset(cfg, nowDate);
    // Claude's real weekly reset beats the one typed into Settings
    const realReset =
      prov === 'claude' && cfg.windowType === 'weekly' ? cachedClaude?.nextWeeklyResetMs : undefined;
    const winStart = realReset ? realReset - 7 * 24 * 60 * 60 * 1000 : configured.windowStart;
    const nextReset = realReset ?? configured.nextReset;
    const winDur = Math.max(1, nextReset - winStart);
    const winRecs = provRecords.filter((r) => r.timestamp >= winStart);
    const winUsedUsd = winRecs.reduce((s, r) => s + r.totalCostUsd, 0);
    const winUsedTok = winRecs.reduce(
      (s, r) => s + r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens,
      0
    );
    const winPaceLeft = Math.max(0, Math.min(100, ((nextReset - now) / winDur) * 100));
    const claude7d = prov === 'claude' ? cachedClaude?.sevenDay : undefined;

    limits.push({
      id: `${prov}:main`,
      provider: prov,
      label: cfg.windowType === 'weekly' ? 'Weekly' : 'Monthly',
      pctLeft: claude7d
        ? claude7d.pctLeft
        : cfg.rateLimitMessage
          ? Math.min(1, Math.max(0, (1 - winUsedUsd / Math.max(1, cfg.budgetCapUsd)) * 100))
          : Math.max(0, Math.min(100, (1 - winUsedUsd / Math.max(1, cfg.budgetCapUsd)) * 100)),
      paceLeftPct: claude7d ? claude7d.paceLeftPct : winPaceLeft,
      usedUsd: winUsedUsd,
      capUsd: cfg.budgetCapUsd,
      usedTokens: winUsedTok,
      resetInMs: claude7d ? claude7d.resetInMs : Math.max(0, nextReset - now),
      resetAt: claude7d ? claude7d.resetAt : nextReset,
      ...(prov === 'claude' && !claude7d ? { estimated: true } : {}),
      rateLimitMessage: cfg.rateLimitMessage,
    });

    if (prov === 'claude') {
      let hasCachedFable = false;
      if (cachedClaude && cachedClaude.subModels.length > 0) {
        for (const sm of cachedClaude.subModels) {
          // The cached scoped limit only carries a percentage — derive the
          // local token/cost for this model (e.g. Fable) from the current
          // window's records so the bar isn't stuck at 0.
          const modelTerm = sm.key
            .replace(/^seven_day_/i, '')
            .replace(/^sevenday/i, '')
            .replace(/_/g, ' ')
            .trim()
            .toLowerCase();
          if (modelTerm.includes('fable')) hasCachedFable = true;
          const smRecs = winRecs.filter((r) =>
            modelTerm ? r.model.toLowerCase().includes(modelTerm) : false
          );
          const smUsedUsd = smRecs.reduce((s, r) => s + r.totalCostUsd, 0);
          const smUsedTok = smRecs.reduce(
            (s, r) => s + r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens,
            0
          );
          limits.push({
            id: `claude:${sm.key}`,
            provider: 'claude',
            label: sm.label,
            pctLeft: sm.pctLeft,
            paceLeftPct: sm.paceLeftPct,
            usedUsd: smUsedUsd,
            capUsd: cfg.subModelCapUsd || 300,
            usedTokens: smUsedTok,
            resetInMs: sm.resetInMs,
            resetAt: sm.resetAt,
          });
        }
      }
      if (!hasCachedFable) {
        const fableRecs = winRecs.filter((r) => r.model.toLowerCase().includes('fable'));
        // Only synthesize a local Fable estimate when there is actual local Fable usage;
        // do not assume Fable shares the general weekly reset timestamp.
        if (fableRecs.length > 0) {
          const fableUsedUsd = fableRecs.reduce((s, r) => s + r.totalCostUsd, 0);
          const fableUsedTok = fableRecs.reduce(
            (s, r) => s + r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens,
            0
          );
          const fableCap = cfg.subModelCapUsd || 300;
          limits.push({
            id: 'claude:fable',
            provider: 'claude',
            label: 'Weekly · Fable',
            pctLeft: Math.max(0, Math.min(100, (1 - fableUsedUsd / Math.max(1, fableCap)) * 100)),
            paceLeftPct: 100,
            usedUsd: fableUsedUsd,
            capUsd: fableCap,
            usedTokens: fableUsedTok,
            resetInMs: 0,
            estimated: true,
          });
        }
      }
    }
  }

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
    codexTokenEvents: codexEvents(allRecords, now),
    agyUsedSince: (payload.agyMarks || []).map((at) => ({
      at,
      usedUsd: allRecords
        .filter((r) => r.provider === 'antigravity' && r.timestamp >= at)
        .reduce((sum, r) => sum + r.totalCostUsd, 0),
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
