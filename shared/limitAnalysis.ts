// How much work one percent of the 5-hour limit buys, per app (see electron/limitLog.ts).

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelTokens extends Tokens {
  costUsd: number;
}

export interface WindowReading {
  pct: number;
  resetsAt: number;
}

export interface LimitRecord {
  t: number;
  kind: 'limit' | 'turn' | 'poll' | 'idle-compact';
  session?: string;
  /** idle-compact: what happened ('compacted', 'failed', 'cancelled', 'adopted', 'dropped', 'cache-miss'). */
  action?: string;
  /** idle-compact: the chat's CLI session the fork was made from. */
  base?: string;
  error?: string;
  preTokens?: number;
  postTokens?: number;
  cli?: string;
  status?: string;
  overage?: boolean;
  fiveHour?: WindowReading;
  sevenDay?: WindowReading;
  /** Model-scoped weekly windows (e.g. seven_day_fable) keyed by canonical window id. */
  scoped?: Record<string, WindowReading>;
  model?: string;
  effort?: string;
  compacted?: boolean;
  /** This turn's main-chat usage. */
  turn?: Tokens;
  /** The CLI session's running totals per model (a resume or fork restores them from the transcript). */
  totals?: Record<string, ModelTokens>;
  /** turn: what the process counted since its previous result, per model (newer CLIs). */
  own?: Record<string, ModelTokens>;
  /** idle-compact: the compaction's cost as the CLI stated it. */
  costUsd?: number;
  /** idle-compact: the resumed chat first ended a turn left over from its last process. */
  leftoverTurn?: boolean;
}

/** One API request found in a transcript. */
export interface TranscriptCall extends Tokens {
  t: number;
  cli: string;
  /** The app that made it, e.g. "claude-desktop" or "sdk-cli". */
  app: string;
  costUsd: number;
}

export interface Spend extends Tokens {
  pct: number;
  costUsd: number;
  calls: number;
}

/** A stretch of one 5-hour window in which only one app (or a mix) made requests. */
export interface Run extends Spend {
  label: string;
  resetsAt: number;
  from: number;
  to: number;
}

export interface UnrecordedUsage {
  cli: string;
  turns: number;
  compactions: number;
  /** All tokens the CLI counted between the first and last logged turn. */
  cliTokens: number;
  /** All tokens in the transcripts over the same stretch. */
  transcriptTokens: number;
}

const CHUD = 'chud-code';
/** Reset times from the two sources differ by under a second; windows are hours apart. */
const SAME_WINDOW_MS = 5 * 60_000;

const emptySpend = (): Spend => ({ pct: 0, costUsd: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

function addSpend(into: Spend, from: Spend): void {
  for (const key of Object.keys(emptySpend()) as (keyof Spend)[]) into[key] += from[key];
}

const totalTokens = (t: Tokens): number => t.input + t.output + t.cacheRead + t.cacheWrite;

/**
 * Splits each 5-hour window's readings into runs by which app was spending. The percentage is rounded,
 * so only a run that moved it several points says much.
 */
export function limitRuns(records: LimitRecord[], calls: TranscriptCall[]): Run[] {
  const chudSessions = new Set(records.map((r) => r.cli).filter(Boolean));
  const sortedCalls = [...calls].sort((a, b) => a.t - b.t);
  const readings = records
    .filter((r) => r.fiveHour)
    .map((r) => ({ t: r.t, ...r.fiveHour! }))
    .sort((a, b) => a.resetsAt - b.resetsAt || a.t - b.t);

  const windows: (typeof readings)[] = [];
  for (const r of readings) {
    const current = windows[windows.length - 1];
    if (current && r.resetsAt - current[0].resetsAt < SAME_WINDOW_MS) current.push(r);
    else windows.push([r]);
  }

  const runs: Run[] = [];
  for (const window of windows) {
    window.sort((a, b) => a.t - b.t);
    // A source can report a slightly older value: the limit only ever rises within a window.
    let high = window[0].pct;
    let run: Run | undefined;
    for (let i = 1; i < window.length; i++) {
      const from = window[i - 1].t;
      const to = window[i].t;
      const spend = emptySpend();
      spend.pct = Math.max(0, window[i].pct - high);
      high = Math.max(high, window[i].pct);
      const apps = new Set<string>();
      for (const c of sortedCalls) {
        if (c.t <= from || c.t > to) continue;
        apps.add(chudSessions.has(c.cli) ? CHUD : c.app);
        addSpend(spend, { ...c, pct: 0, calls: 1 });
      }
      const label = apps.size === 0 ? '' : apps.size === 1 ? [...apps][0] : `mixed (${[...apps].sort().join(' + ')})`;
      // A quiet stretch belongs to the run before it: the percentage can move after the requests.
      if (run && (!label || label === run.label)) {
        addSpend(run, spend);
        run.to = to;
      } else {
        run = { label: label || 'no transcript requests', resetsAt: window[0].resetsAt, from, to, ...spend };
        runs.push(run);
      }
    }
  }
  return runs;
}

/** Totals per label over all runs. */
export function spendByLabel(runs: Run[]): Map<string, Spend> {
  const out = new Map<string, Spend>();
  for (const run of runs) {
    const total = out.get(run.label) || emptySpend();
    addSpend(total, run);
    out.set(run.label, total);
  }
  return out;
}

/** Per Chud Code CLI session: what the CLI counted against what its transcripts show. */
export function unrecordedUsage(records: LimitRecord[], calls: TranscriptCall[]): UnrecordedUsage[] {
  const turns = new Map<string, LimitRecord[]>();
  for (const r of [...records].sort((a, b) => a.t - b.t)) {
    if (r.kind !== 'turn' || !r.cli || !r.totals) continue;
    turns.set(r.cli, [...(turns.get(r.cli) || []), r]);
  }
  const out: UnrecordedUsage[] = [];
  for (const [cli, list] of turns) {
    if (list.length < 2) continue;
    const sum = (r: LimitRecord) => Object.values(r.totals!).reduce((n, m) => n + totalTokens(m), 0);
    let cliTokens = 0;
    for (let i = 1; i < list.length; i++) {
      const own = list[i].own;
      if (own) {
        // Stated per result: exact, whatever a resume did to the totals.
        cliTokens += Object.values(own).reduce((n, m) => n + totalTokens(m), 0);
        continue;
      }
      const before = sum(list[i - 1]);
      const after = sum(list[i]);
      // Totals that went down mean the CLI started counting afresh.
      cliTokens += after >= before ? after - before : after;
    }
    const from = list[0].t;
    const to = list[list.length - 1].t;
    const transcriptTokens = calls
      .filter((c) => c.cli === cli && c.t > from && c.t <= to)
      .reduce((n, c) => n + totalTokens(c), 0);
    out.push({
      cli,
      turns: list.length - 1,
      compactions: list.slice(1).filter((r) => r.compacted).length,
      cliTokens,
      transcriptTokens,
    });
  }
  return out;
}
