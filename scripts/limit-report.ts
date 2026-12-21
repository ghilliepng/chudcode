// `npm run limit:report`: what 1% of the 5-hour limit bought, per app. Read-only; spends no usage.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { LIMIT_LOG_FILE } from '../electron/limitLog';
import { limitRuns, spendByLabel, unrecordedUsage, type LimitRecord, type Spend, type TranscriptCall } from '../shared/limitAnalysis';
import { DEFAULT_PRICING, formatTokens, resolveModelPrice } from '../shared/pricing';

const dataDir = process.env.CHUD_DATA_DIR || path.join(process.env.APPDATA || os.homedir(), 'ChudCode');
const projectsDir = path.join(os.homedir(), '.claude', 'projects');

function readLog(): LimitRecord[] {
  const out: LimitRecord[] = [];
  for (const name of [`${LIMIT_LOG_FILE}.1`, LIMIT_LOG_FILE]) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(dataDir, name), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      try {
        if (line) out.push(JSON.parse(line) as LimitRecord);
      } catch {
        // a half-written line
      }
    }
  }
  return out;
}

async function readCalls(since: number): Promise<TranscriptCall[]> {
  // A call is repeated on every line the CLI splits it into, and copied into forked transcripts.
  const calls = new Map<string, TranscriptCall>();
  const files = fs.readdirSync(projectsDir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl'));
  for (const rel of files) {
    const file = path.join(projectsDir, rel);
    if (fs.statSync(file).mtimeMs < since) continue;
    for await (const line of readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity })) {
      if (!line.includes('"usage"')) continue;
      let o: any;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      const u = o?.message?.usage;
      const t = Date.parse(o?.timestamp);
      if (o?.type !== 'assistant' || !u || !(t >= since) || o.message.model === '<synthetic>') continue;
      const key = `${o.message.id}:${o.requestId}`;
      const prev = calls.get(key);
      if (prev && prev.output >= (u.output_tokens || 0)) continue;
      const price = resolveModelPrice(String(o.message.model || ''), 'claude', DEFAULT_PRICING);
      const input = u.input_tokens || 0;
      const output = u.output_tokens || 0;
      const cacheRead = u.cache_read_input_tokens || 0;
      const cacheWrite = u.cache_creation_input_tokens || 0;
      // One-hour cache writes cost twice the input price; the table holds the five-minute rate.
      const hourWrite = u.cache_creation?.ephemeral_1h_input_tokens || 0;
      const costUsd =
        (input * price.inputPerM +
          output * price.outputPerM +
          cacheRead * price.cacheReadPerM +
          (cacheWrite - hourWrite) * price.cacheWritePerM +
          hourWrite * price.inputPerM * 2) /
        1_000_000;
      calls.set(key, {
        t: prev?.t ?? t,
        cli: String(o.sessionId || ''),
        app: String(o.entrypoint || 'unknown'),
        input,
        output,
        cacheRead,
        cacheWrite,
        costUsd,
      });
    }
  }
  return [...calls.values()];
}

const when = (t: number) =>
  new Date(t).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

function describe(s: Spend): string {
  const per = s.pct > 0 ? `$${(s.costUsd / s.pct).toFixed(2)} per 1%` : 'no movement';
  return (
    `${s.pct.toFixed(0)}% for $${s.costUsd.toFixed(2)} (${per}) · ${s.calls} requests · ` +
    `in ${formatTokens(s.input)} · out ${formatTokens(s.output)} · ` +
    `cache read ${formatTokens(s.cacheRead)} · cache write ${formatTokens(s.cacheWrite)}`
  );
}

async function main(): Promise<void> {
  const records = readLog();
  if (!records.length) {
    console.log(`Nothing logged yet in ${path.join(dataDir, LIMIT_LOG_FILE)}. Run Chud Code and use Claude first.`);
    return;
  }
  const since = Math.min(...records.map((r) => r.t));
  const calls = await readCalls(since);
  const runs = limitRuns(records, calls);

  console.log(`Logged since ${when(since)}. Dollars are estimates at list prices.\n`);
  console.log('Stretches that moved the 5-hour limit by 3% or more:');
  for (const r of runs.filter((r) => r.pct >= 3)) {
    console.log(`  ${when(r.from)} to ${when(r.to)}  ${r.label}\n    ${describe(r)}`);
  }
  console.log('\nTotals (compare "per 1%" once each has moved 20% or more):');
  for (const [label, spend] of spendByLabel(runs)) console.log(`  ${label}\n    ${describe(spend)}`);

  console.log('\nChud Code chats, tokens the CLI counted against tokens in the transcripts:');
  for (const u of unrecordedUsage(records, calls)) {
    const extra = u.cliTokens - u.transcriptTokens;
    console.log(
      `  ${u.cli.slice(0, 8)}  ${u.turns} turns, ${u.compactions} compacting · CLI ${formatTokens(u.cliTokens)} · ` +
        `transcripts ${formatTokens(u.transcriptTokens)} · ${extra >= 0 ? 'unrecorded' : 'transcripts higher by'} ${formatTokens(Math.abs(extra))}`
    );
  }
}

void main();
