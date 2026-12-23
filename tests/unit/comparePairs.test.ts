// Images saved as `x_before.png` + `x_after.png` show as one tile that opens the before/after slider.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { marked } from 'marked';
import { collectLinkedFolders, collectFolderMentions, findComparePairs, pairPartnerPaths } from '../../src/components/MarkdownView';

test('folders named as inline code with a trailing slash get an image grid', () => {
  const msg = [
    "I've told the session to save matched pairs. They'll be in `Docs/Reports/Pairs/`.",
    'Older ones in `Saved\\renders\\` and `C:\\Shots\\`. Not folders: `Docs/x.png`, `npm run build`, `src`, `https://a.b/c/`.',
    'Again: `docs/reports/pairs/`.',
  ].join('\n');
  assert.deepEqual(collectFolderMentions(msg), ['Docs/Reports/Pairs/', 'Saved\\renders\\', 'C:\\Shots\\']);
  assert.deepEqual(collectFolderMentions(msg, ['Docs/Reports/Pairs']), ['Docs/Reports/Pairs', 'Saved\\renders\\', 'C:\\Shots\\'], 'linked folders first, no repeats');
});

test('explicit dotted screenshot directory links are collected; exact image links are not folders', () => {
  const folder = 'C:/Users/Cam/Spindle/.claude/worktrees/load-the-game-faster-7b4e07/.shots/';
  const html = marked.parse('[before and after](' + folder + ') [shot](' + folder + 'poker-zoom_before.png) [relative](.shots/)', { async: false }) as string;
  assert.deepEqual(collectLinkedFolders(html), [folder, '.shots']);
  assert.deepEqual(collectFolderMentions('See `.shots/`'), ['.shots/']);
});

test('naming one half: the path the other half would have, next to it', () => {
  assert.deepEqual(pairPartnerPaths(['C:\\p\\Pairs\\wing_before.png']), ['C:\\p\\Pairs\\wing_after.png']);
  assert.deepEqual(pairPartnerPaths(['a/Hull-AFTER.jpg', 'a/Nose After.webp']), ['a/Hull-BEFORE.jpg', 'a/Nose Before.webp']);
  assert.deepEqual(pairPartnerPaths(['a/x_before.png', 'a/x_after.png', 'a/plain.png']), [], 'already paired or not a pair name');
  assert.deepEqual(pairPartnerPaths(['a/x_before.png', 'a/x_before.png']), ['a/x_after.png'], 'asked once');
});

test('a _before/_after pair in one folder is found, in either order', () => {
  const pairs = findComparePairs([
    'C:\\p\\Docs\\Pairs\\wing_after.png',
    'C:\\p\\Docs\\Pairs\\wing_before.png',
    'C:\\p\\Docs\\Pairs\\single.png',
  ]);
  assert.deepEqual(pairs, [
    { before: 'C:\\p\\Docs\\Pairs\\wing_before.png', after: 'C:\\p\\Docs\\Pairs\\wing_after.png', label: 'wing' },
  ]);
});

test('separators, case, extensions and several pairs', () => {
  const pairs = findComparePairs([
    'a/Hull-BEFORE.jpg',
    'a/Hull-After.png',
    'a/Nose before.webp',
    'a/Nose after.webp',
    'a/before.png',
    'a/after.png',
  ]);
  assert.deepEqual(
    pairs.map((p) => [p.label, p.before, p.after]),
    [
      ['Hull', 'a/Hull-BEFORE.jpg', 'a/Hull-After.png'],
      ['Nose', 'a/Nose before.webp', 'a/Nose after.webp'],
      ['image', 'a/before.png', 'a/after.png'],
    ]
  );
});

test('mixed slashes in one folder still pair; different folders or names do not', () => {
  assert.equal(findComparePairs(['C:\\p\\x_before.png', 'C:/p/x_after.png']).length, 1);
  assert.deepEqual(findComparePairs(['a/x_before.png', 'b/x_after.png']), []);
  assert.deepEqual(findComparePairs(['a/x_before.png', 'a/y_after.png']), []);
  assert.deepEqual(findComparePairs(['a/x_before.png']), []);
  assert.deepEqual(findComparePairs(['a/beforehand.png', 'a/afterhand.png']), []);
});
