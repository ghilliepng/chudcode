import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectInlineImagePaths, slotInlineComparePairs } from '../../src/components/MarkdownView';

/** The tags the renderer writes for `![alt](path)` (DOMPurify needs a browser, so they're built here). */
const img = (alt: string, path: string) =>
  `<img src="file:///${path}" alt="${alt}" class="md-inline-img" data-file-path="${path}">`;
const p = (...lines: string[]) => `<p>${lines.join('<br>')}</p>
`;
const count = (html: string, re: RegExp) => html.match(re)?.length ?? 0;

/** The shape of the kitchen chat's message: four pairs, each written as two lines. */
const reply =
  p('Drag to compare:') +
  ['beef_in', 'beef_taken', 'evening5', 'evening5_close']
    .map((n) => p(img(`${n}, before`, `Saved/show/${n}_before.png`), img(`${n}, after`, `Saved/show/${n}_after.png`)))
    .join('') +
  p('Checks passed.');

test('each inline before/after pair becomes one slot, in reading order, with no picture left over', () => {
  const html = reply;
  const out = slotInlineComparePairs(html);
  assert.deepEqual(out.pairs.map((p) => p.label), ['beef_in', 'beef_taken', 'evening5', 'evening5_close']);
  assert.equal(count(out.html, /data-compare-slot=/g), 4);
  assert.equal(count(out.html, /<img /g), 0);
  assert.equal(count(out.html, /<br/g), 0);
  assert.ok(out.html.indexOf('Drag to compare') < out.html.indexOf('data-compare-slot="0"'));
  assert.ok(out.html.indexOf('data-compare-slot="3"') < out.html.indexOf('Checks passed'));
  // The originals still count as inline, so the gallery under the message doesn't repeat them.
  assert.equal(collectInlineImagePaths(html).length, 8);
});

test('unpaired images and the text around a pair stay where they were', () => {
  const html =
    p(img('after', 'a/wing_after.png')) +
    p('Alone:') +
    p(img('solo', 'a/solo.png')) +
    p(img('before', 'a/wing_before.png')) +
    p(img('other folder', 'b/solo_before.png')) +
    p('End.');
  const out = slotInlineComparePairs(html);
  assert.deepEqual(out.pairs.map((p) => [p.before, p.after]), [['a/wing_before.png', 'a/wing_after.png']]);
  assert.equal(count(out.html, /<img /g), 2);
  assert.ok(out.html.indexOf('data-compare-slot') < out.html.indexOf('Alone:'));
  assert.ok(out.html.indexOf('solo.png') < out.html.indexOf('solo_before.png'));
});

test('a missing file, a link or a table keeps the pictures as written', () => {
  const html = p(img('b', 'x_before.png'), img('a', 'x_after.png'));
  assert.equal(slotInlineComparePairs(html, new Set(['x_after.png'])).html, html);
  const table = `<table><tbody><tr><td>${img('b', 'x_before.png')}</td><td>${img('a', 'x_after.png')}</td></tr></tbody></table>`;
  assert.equal(slotInlineComparePairs(table).html, table);
  const linked = p(`<a href="#" class="md-file-link">${img('b', 'x_before.png')}</a>`, img('a', 'x_after.png'));
  assert.equal(slotInlineComparePairs(linked).html, linked);
});
