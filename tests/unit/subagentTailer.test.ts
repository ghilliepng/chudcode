// Transcript tailing: incremental reads and oversized-line recovery.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readAppendedLines } from '../../electron/subagentTailer';
import { tempDir } from '../helpers/tmp';

describe('subagentTailer readAppendedLines', () => {
  test('reads complete lines and keeps a partial tail', () => {
    const f = path.join(tempDir('tail'), 't.jsonl');
    fs.writeFileSync(f, 'a\nb\npart');
    const r = readAppendedLines(f, 0)!;
    assert.deepEqual(r.lines, ['a', 'b']);
    assert.equal(r.partial, 'part');
    assert.equal(r.nextOffset, 4);
    fs.appendFileSync(f, 'ial\nc\n');
    const r2 = readAppendedLines(f, r.nextOffset)!;
    assert.deepEqual(r2.lines, ['partial', 'c']);
  });

  test('reads every line of a large batch, not just the last few', () => {
    const f = path.join(tempDir('tail'), 't.jsonl');
    const all = Array.from({ length: 100 }, (_, i) => `line${i}`);
    fs.writeFileSync(f, all.join('\n') + '\n');
    assert.deepEqual(readAppendedLines(f, 0)!.lines, all);
  });

  test('skips an oversized line up to its newline and resumes', () => {
    const f = path.join(tempDir('tail'), 't.jsonl');
    fs.writeFileSync(f, 'ok1\n' + 'x'.repeat(5000) + '\nok2\n');
    let off = 0;
    const seen: string[] = [];
    for (let i = 0; i < 50; i++) {
      const r = readAppendedLines(f, off, 64)!;
      assert.ok(r.nextOffset > off || r.nextOffset === fs.statSync(f).size, 'must make progress');
      seen.push(...r.lines);
      if (r.nextOffset === off) break;
      off = r.nextOffset;
    }
    assert.deepEqual(seen, ['ok1', 'ok2']);
    assert.equal(off, fs.statSync(f).size);
  });

  test('an oversized line with no newline yet skips to the end of file', () => {
    const f = path.join(tempDir('tail'), 't.jsonl');
    fs.writeFileSync(f, 'y'.repeat(1000));
    const r = readAppendedLines(f, 0, 64)!;
    assert.equal(r.nextOffset, 1000);
  });
});
