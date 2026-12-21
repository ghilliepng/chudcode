// UNC / network-path bypasses (AUDIT-PLAN 0.5-0.7): every spelling of a network or device path is
// caught by isUncPath, file: URLs that reach a host are refused in main and dropped by the HTML
// sanitizer, and the local-path resolver never stats one (not even after URL-decoding a link).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isUncPath, isUnsafeFileUrl } from '../../electron/mainSecurity';
import { resolveLocalPaths } from '../../electron/localPathResolver';
import { isNetworkPathUrl } from '../../src/utils/sanitizeHtml';
import { tempDir } from '../helpers/tmp';

const BS = String.fromCharCode(92); // one backslash
const bs = (s: string) => s.replace(/~/g, BS); // '~' stands for a backslash below

const UNC_FORMS = [
  '~~host~share~x.png',
  '//host/share/x.png',
  '/~host~share~x.png',
  '~/host/share/x.png',
  '~~?~C:~Windows~win.ini',
  '~~.~pipe~x',
  '~~?~UNC~host~share',
  '  ~~host~share',
  '///host/share',
].map(bs);

test('isUncPath catches two leading slashes or backslashes in any mix', () => {
  for (const p of UNC_FORMS) assert.equal(isUncPath(p), true, JSON.stringify(p));
  for (const p of ['C:~x'.replace('~', BS), 'src/a.ts', 'a/b', bs('~single'), '/single']) {
    assert.equal(isUncPath(p), false, JSON.stringify(p));
  }
});

test('isUncPath also refuses what path.resolve turns into a UNC path', { skip: process.platform !== 'win32' }, () => {
  const resolved = path.resolve(bs('/~host~share'));
  assert.ok(resolved.startsWith(BS + BS), resolved);
  assert.equal(isUncPath(bs('/~host~share')), true);
});

test('isUnsafeFileUrl: hosts and UNC-like paths are unsafe, local drive paths are fine', () => {
  for (const u of [
    'file://evil/s/x.png',
    'file:////evil/s/x.png',
    'file:///%5C%5Cevil/s/x.png',
    'file:///%2F%2Fevil/s/x.png',
    bs('file:///~~evil~s~x.png'),
    'FILE://evil/x',
  ]) {
    assert.equal(isUnsafeFileUrl(u), true, u);
  }
  for (const u of ['file:///C:/Users/x.png', 'file://localhost/C:/x.png', 'https://evil/x.png', 'chudvoice://x', 'data:,x']) {
    assert.equal(isUnsafeFileUrl(u), false, u);
  }
});

test('the HTML sanitizer recognises network-path URLs in every spelling', () => {
  for (const u of [
    '//evil/x.png',
    bs('~~evil~x.png'),
    bs('/~evil~x.png'),
    bs('~/evil/x.png'),
    '/\t/evil/x.png',
    ' \n//evil/x.png',
    'file://evil/x.png',
    'file:////evil/x.png',
    bs('file:/~evil/x.png'),
    'file:///%5C%5Cevil/x.png',
    'FiLe://evil/x.png',
  ]) {
    assert.equal(isNetworkPathUrl(u), true, JSON.stringify(u));
  }
  for (const u of [
    'file:///C:/Users/x.png',
    'file://localhost/C:/x.png',
    'https://example.com/x.png',
    '/assets/x.png',
    'img/x.png',
    '#anchor',
    'mailto:a@b.c',
  ]) {
    assert.equal(isNetworkPathUrl(u), false, JSON.stringify(u));
  }
});

test('resolveLocalPaths never stats a network path, even one hidden by URL-encoding', async () => {
  const root = tempDir('unc-resolve');
  fs.writeFileSync(path.join(root, 'a.png'), 'x');
  const realStat = fs.statSync;
  const touched: string[] = [];
  (fs as { statSync: unknown }).statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
    touched.push(String(p));
    return (realStat as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fs.statSync;
  try {
    const links = [
      '%5C%5Cevil%5Cshare%5Cx.png',
      'file://%5C%5Cevil%5Cshare%5Cx.png',
      ...UNC_FORMS.map((p) => p.trim()),
    ];
    const out = await resolveLocalPaths(links, {
      roots: [root],
      hintDirs: [bs('~~evil~hint'), '%5C%5Cevil%5Chint'],
      walk: { timeBudgetMs: 200 },
    });
    assert.deepEqual(out, links.map(() => null));
  } finally {
    (fs as { statSync: unknown }).statSync = realStat;
  }
  const bad = touched.filter((t) => /^[\\/]{2}/.test(t) || t.includes('evil'));
  assert.deepEqual(bad, [], 'no stat on a network path');
});
