// Transcript scanning for usage: chunked reads (bounded memory), resuming appended files from the
// last parsed byte, never consuming a half-written last line, and the same result as a full re-read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { forEachLine, parseAntigravityFileFast, parseClaudeFileFast } from '../../electron/usageWorker';
import { tempDir } from '../helpers/tmp';

const claudeLine = (i: number, out = 10) =>
  JSON.stringify({
    type: 'assistant',
    cwd: String.raw`C:\Users\me\proj`,
    sessionId: 'sess1',
    timestamp: `2026-11-30T0${i % 10}:00:00.000Z`,
    message: { id: `msg_${i}`, model: 'claude-haiku-5-5', usage: { input_tokens: 5, output_tokens: out, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 } },
  });

const sortRecs = (r: { mid: string }[]) => [...r].sort((a, b) => a.mid.localeCompare(b.mid));

test('forEachLine handles lines that cross chunk boundaries and leaves a partial tail', async () => {
  const dir = tempDir('fel');
  const f = path.join(dir, 'big.jsonl');
  const huge = 'x'.repeat(9 * 1024 * 1024); // bigger than one 8 MB chunk
  fs.writeFileSync(f, `a\n${huge}\nb\npartial-no-newline`);
  const lines: number[] = [];
  const consumed = await forEachLine(f, 0, (l) => lines.push(l.length));
  assert.deepEqual(lines, [1, huge.length, 1]);
  assert.equal(consumed, 2 + huge.length + 1 + 2);
});

test('an appended Claude transcript resumes and matches a full re-read', async () => {
  const dir = tempDir('resume');
  const f = path.join(dir, 'sess1.jsonl');
  fs.writeFileSync(f, [claudeLine(1), claudeLine(2), ''].join('\n'));
  let st = fs.statSync(f);
  const first = await parseClaudeFileFast(f, 'C--Users-me-proj', st.mtimeMs, st.size);
  assert.equal(first.records.length, 2);
  assert.equal(first.parsedBytes, st.size);

  // a streaming update of msg_2 (more output tokens), a new message, and a half-written line
  fs.appendFileSync(f, `${claudeLine(2, 50)}\n${claudeLine(3)}\n{"type":"assist`);
  st = fs.statSync(f);
  const resumed = await parseClaudeFileFast(f, 'C--Users-me-proj', st.mtimeMs, st.size, first);
  const full = await parseClaudeFileFast(f, 'C--Users-me-proj', st.mtimeMs, st.size);
  assert.deepEqual(sortRecs(resumed.records), sortRecs(full.records));
  assert.equal(resumed.records.find((r) => r.mid === 'msg_2')!.outTok, 50);
  assert.ok(resumed.parsedBytes! < st.size, 'half-written last line is left for next time');
  assert.equal(resumed.projectKey, full.projectKey);
  assert.match(resumed.projectKey, /proj$/);
});

test('a file that shrank (rewritten) is parsed from scratch', async () => {
  const dir = tempDir('shrink');
  const f = path.join(dir, 'sess1.jsonl');
  fs.writeFileSync(f, [claudeLine(1), claudeLine(2), claudeLine(3), ''].join('\n'));
  let st = fs.statSync(f);
  const first = await parseClaudeFileFast(f, 'd', st.mtimeMs, st.size);
  fs.writeFileSync(f, `${claudeLine(9)}\n`);
  st = fs.statSync(f);
  const again = await parseClaudeFileFast(f, 'd', st.mtimeMs, st.size, first);
  assert.deepEqual(again.records.map((r) => r.mid), ['msg_9']);
});

test('Antigravity transcripts resume without double counting steps', async () => {
  const dir = tempDir('agy');
  const f = path.join(dir, 'transcript.jsonl');
  const step = (n: number) => JSON.stringify({ step_index: n, created_at: '2026-11-30T01:00:00Z', model: 'gemini-4-neon', input_tokens: 3, output_tokens: 4 });
  fs.writeFileSync(f, `${step(0)}\n${step(1)}\n`);
  let st = fs.statSync(f);
  const first = await parseAntigravityFileFast(f, 'conv', st.mtimeMs, st.size);
  fs.appendFileSync(f, `${step(1)}\n${step(2)}\n`);
  st = fs.statSync(f);
  const resumed = await parseAntigravityFileFast(f, 'conv', st.mtimeMs, st.size, first);
  assert.deepEqual(resumed.records.map((r) => r.mid).sort(), ['agy:conv:0', 'agy:conv:1', 'agy:conv:2']);
});
