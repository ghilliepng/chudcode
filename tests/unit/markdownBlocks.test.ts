// Per-block markdown rendering: same HTML as rendering the whole text, but a streaming reply only
// re-renders its growing last block. Also the highlight cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { marked } from 'marked';
import { createMarkdownBlockRenderer } from '../../src/utils/markdownBlocks';
import { highlightCode, clearHighlightCache } from '../../src/utils/highlight';

const post = (html: string) => html;
const whole = (content: string, breaks = true) => post(marked.parse(content, { async: false, breaks }) as string);

const DOC = [
  '# Title',
  '',
  'First paragraph with `code` and a [link](https://example.com).',
  '',
  '- one',
  '- two',
  '  - nested',
  '',
  '```ts',
  'const x = 1;',
  '```',
  '',
  '| a | b |',
  '|---|---|',
  '| 1 | 2 |',
  '',
  '> quote',
  '',
  'Last paragraph.',
].join('\n');

test('block rendering equals whole-document rendering', () => {
  const r = createMarkdownBlockRenderer(post);
  assert.equal(r.render(DOC, true), whole(DOC));
  assert.equal(r.render(DOC, false), whole(DOC, false));
  const refs = 'See [ref][a] now.\n\n[a]: https://example.com/a\n\nafter';
  assert.equal(r.render(refs, true), whole(refs));
});

test('raw HTML blocks fall back to one document so tags that span blocks still nest', () => {
  const r = createMarkdownBlockRenderer(post);
  const doc = '<details>\n\n**inside**\n\n</details>\n\nafter';
  assert.equal(r.render(doc, true), whole(doc));
  assert.equal(r.stats.wholeDocument, 1);
});

test('streaming a reply parses each finished block once', () => {
  const r = createMarkdownBlockRenderer(post);
  const paras = Array.from({ length: 30 }, (_, i) => `Paragraph number ${i} with some words.`);
  const full = paras.join('\n\n');
  // grow the text a few characters at a time, like streamed deltas
  let renders = 0;
  for (let n = 1; n <= full.length; n += 7) {
    r.render(full.slice(0, n), true);
    renders++;
  }
  r.render(full, true);
  renders++;
  const blocks = paras.length;
  // Without the cache every frame would parse every block: about renders * blocks / 2 parses
  const naive = Math.round((renders * blocks) / 2);
  console.log(`  frames=${renders} block parses with cache=${r.stats.blockMisses} (naive about ${naive}), hits=${r.stats.blockHits}`);
  assert.ok(r.stats.blockMisses < renders + blocks + 5, 'about one parse per frame (the growing block)');
  assert.ok(r.stats.blockMisses < naive / 5);
  assert.equal(r.render(full, true), whole(full));
});

test('context (base folder) is part of the cache key', () => {
  const r = createMarkdownBlockRenderer((html, ctx) => html + `<!--${ctx}-->`);
  assert.notEqual(r.render('hi', true, 'A'), r.render('hi', true, 'B'));
});

test('highlightCode caches by language and code', () => {
  clearHighlightCache();
  const code = Array.from({ length: 1500 }, (_, i) => `const v${i} = foo(${i}, "s${i}"); // c`).join('\n');
  const t0 = performance.now();
  const a = highlightCode(code, 'ts');
  const t1 = performance.now();
  const b = highlightCode(code, 'typescript'); // alias normalises to the same key
  const t2 = performance.now();
  assert.equal(a, b);
  assert.notEqual(highlightCode(code, 'python'), a);
  console.log(`  highlight first=${(t1 - t0).toFixed(1)}ms cached=${(t2 - t1).toFixed(3)}ms`);
  assert.ok(t2 - t1 < (t1 - t0) / 5);
});
