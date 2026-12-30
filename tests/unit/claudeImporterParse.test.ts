// Claude importer: streamed line reading equals split(/\r?\n/), needle scans find matches across chunk
// boundaries, and the streamed transcript parser produces the expected session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { forEachFileLine, scanFileForNeedles } from '../../electron/lineReader';
import { parseClaudeJsonlTranscript } from '../../electron/claudeImporter';
import { tempDir } from '../helpers/tmp';

async function readLines(file: string, chunk: number): Promise<string[]> {
  const out: string[] = [];
  await forEachFileLine(file, (l) => out.push(l), chunk);
  return out;
}

function reference(text: string): string[] {
  const parts = text.split(/\r?\n/);
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

test('forEachFileLine equals split(/\\r?\\n/) for every chunk size, incl. CRLF, unicode and no trailing newline', async () => {
  const dir = tempDir('lines');
  const f = path.join(dir, 't.jsonl');
  const texts = [
    'a\nbb\r\nccc\n\nddddddd\u00e9\u4e2d\u6587\ud83d\ude00 tail',
    'one\ntwo\n',
    '\n\n',
    'x'.repeat(1000) + '\n' + 'y'.repeat(37),
    '',
  ];
  for (const t of texts) {
    fs.writeFileSync(f, t, 'utf8');
    for (const chunk of [1, 2, 3, 7, 16, 64, 4096]) {
      assert.deepEqual(await readLines(f, chunk), t === '' ? [] : reference(t), `chunk ${chunk} for ${JSON.stringify(t.slice(0, 20))}`);
    }
  }
});

test('scanFileForNeedles finds needles across chunk boundaries and agrees with includes()', async () => {
  const dir = tempDir('needles');
  const f = path.join(dir, 'big.jsonl');
  const filler = 'z'.repeat(50);
  const text = `${filler}ABCDEFGH${filler}\u00e9t\u00e9-worktree${filler}`;
  fs.writeFileSync(f, text, 'utf8');
  const needles = ['ABCDEFGH', 'GHzz', '\u00e9t\u00e9-worktree', 'nothere', 'zzzz', 'H' + filler.slice(0, 5)];
  for (const chunk of [8, 9, 10, 11, 13, 50, 64, 1000]) {
    const found = await scanFileForNeedles(f, needles, chunk);
    for (const n of needles) assert.equal(found.has(n), text.includes(n), `needle ${n} chunk ${chunk}`);
  }
});

const L = (o: unknown) => JSON.stringify(o);

test('parseClaudeJsonlTranscript streams a transcript into the expected session', async () => {
  const dir = tempDir('parse');
  const f = path.join(dir, 'sess1.jsonl');
  const big = 'out-'.repeat(2000);
  const lines = [
    L({ type: 'summary', summary: 'A summary' }),
    L({ type: 'user', uuid: 'u1', sessionId: 'sess1', cwd: 'C:\\proj', timestamp: '2026-11-01T00:00:00.000Z', message: { role: 'user', content: 'hello there' } }),
    L({
      type: 'assistant', uuid: 'a1', timestamp: '2026-11-01T00:00:01.000Z',
      message: {
        role: 'assistant', model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'running' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }],
        usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 },
      },
    }),
    L({ type: 'user', uuid: 'u2', timestamp: '2026-11-01T00:00:02.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: big }] } }),
    'not json at all',
    L({ type: 'assistant', uuid: 'a2', timestamp: '2026-11-01T00:00:03.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }),
  ];
  // CRLF line endings, last line without a newline
  fs.writeFileSync(f, lines.join('\r\n'), 'utf8');
  const parsed = await parseClaudeJsonlTranscript(f, 'fallback', {});
  assert.ok(parsed);
  assert.equal(parsed.sessionId, 'sess1');
  assert.equal(parsed.cwd, 'C:\\proj');
  assert.equal(parsed.title, 'A summary');
  assert.deepEqual(parsed.messages.map((m) => [m.id, m.role]), [['u1', 'user'], ['a1', 'assistant'], ['a2', 'assistant']]);
  assert.deepEqual(parsed.totalUsage, { inputTokens: 10, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 1 });
  assert.equal(parsed.ledgerItems.length, 1);
  assert.equal(parsed.ledgerItems[0].id, 'claude-import:a1');
  assert.equal(parsed.messages[1].tools?.[0].status, 'done');
  assert.equal(parsed.messages[1].tools?.[0].outputPreview, big.slice(0, 1200));
  assert.equal(parsed.createdAt, Date.parse('2026-11-01T00:00:00.000Z'));
  assert.equal(await parseClaudeJsonlTranscript(path.join(dir, 'missing.jsonl'), 'x', {}), null);
});

test('transcript titles: custom name, then Claude\'s ai-title (latest), then summary', async () => {
  const dir = tempDir('parse-title');
  const user = L({ type: 'user', uuid: 'u1', sessionId: 's', message: { role: 'user', content: 'hello there' } });
  const parse = async (extra: unknown[]) => {
    const f = path.join(dir, `t${Math.random().toString(36).slice(2)}.jsonl`);
    fs.writeFileSync(f, [...extra.map(L), user].join('\n'), 'utf8');
    return (await parseClaudeJsonlTranscript(f, 's', {}))!.title;
  };
  const ai = (t: string) => ({ type: 'ai-title', aiTitle: t, sessionId: 's' });
  assert.equal(await parse([{ type: 'summary', summary: 'Sum' }, ai('First'), ai('Second')]), 'Second');
  assert.equal(await parse([ai('AI'), { type: 'custom-title', customTitle: 'Mine' }]), 'Mine');
  assert.equal(await parse([{ type: 'ai-title', aiTitle: '   ' }, { type: 'summary', summary: 'Sum' }]), 'Sum');
  assert.equal(await parse([]), 'hello there');
});

test('forEachFileLine maxLineBytes skips oversized lines cleanly without losing surrounding lines', async () => {
  const dir = tempDir('line-cap');
  const f = path.join(dir, 'huge-line.jsonl');
  const lines = ['first-ok', 'x'.repeat(200), 'second-ok', 'y'.repeat(150), 'tail-ok'];
  fs.writeFileSync(f, lines.join('\n'), 'utf8');
  for (const chunk of [4, 16, 64, 512]) {
    const out: string[] = [];
    await forEachFileLine(f, (l) => out.push(l), chunk, 50);
    assert.deepEqual(out, ['first-ok', 'second-ok', 'tail-ok'], `chunk=${chunk}`);
  }
});

test('parseClaudeJsonlTranscript skips non-conversation progress lines while keeping exact timestamps', async () => {
  const dir = tempDir('parse-prefilter');
  const f = path.join(dir, 'sess-pf.jsonl');
  const futureTs = new Date(Date.now() + 60_000).toISOString();
  const lines = [
    L({ type: 'user', uuid: 'u1', sessionId: 'sess-pf', cwd: 'C:\\proj', timestamp: '2026-11-01T00:00:10.000Z', message: { role: 'user', content: 'hi' } }),
    L({ type: 'progress', sessionId: 'sess-pf', timestamp: '2026-11-01T00:00:05.000Z', data: { blob: 'z'.repeat(4000) } }),
    L({ type: 'file-history-snapshot', sessionId: 'sess-pf', timestamp: futureTs, snapshot: { files: 'w'.repeat(4000) } }),
    L({ type: 'assistant', uuid: 'a1', timestamp: '2026-11-01T00:00:20.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'yo' }] } }),
  ];
  fs.writeFileSync(f, lines.join('\n'), 'utf8');
  const parsed = await parseClaudeJsonlTranscript(f, 'fallback', {});
  assert.ok(parsed);
  assert.equal(parsed.messages.length, 2);
  assert.equal(parsed.createdAt, Date.parse('2026-11-01T00:00:05.000Z'));
  assert.equal(parsed.updatedAt, Date.parse(futureTs));
});
