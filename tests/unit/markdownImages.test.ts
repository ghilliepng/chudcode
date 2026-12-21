// Inline markdown images with a relative path load from the session's folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { marked } from 'marked';
import { resolveInlineImages } from '../../src/components/MarkdownView';

const render = (md: string, baseDir?: string) =>
  resolveInlineImages(marked.parse(md, { async: false }) as string, baseDir);
const src = (html: string) => /<img src="([^"]*)"/.exec(html)?.[1];

test('a relative image path points into the session folder', () => {
  const html = render('![Preview sheet](Docs/Reports/Sheet.png)', 'C:\\Users\\Me\\My Project');
  assert.equal(src(html), 'file:///C:/Users/Me/My%20Project/Docs/Reports/Sheet.png');
  assert.match(html, /data-file-path="Docs\/Reports\/Sheet.png"/, 'clicking still opens the path as written');
});

test('./ prefixes and encoded spaces work', () => {
  assert.equal(src(render('![a](./my%20shots/a.png)', 'C:\\p\\')), 'file:///C:/p/my%20shots/a.png');
});

test('absolute paths and web images keep their address', () => {
  assert.equal(src(render('![a](C:/shots/a.png)', 'C:\\p')), 'file:///C:/shots/a.png');
  assert.equal(src(render('![a](https://example.com/a.png)', 'C:\\p')), 'https://example.com/a.png');
});

test('without a folder, or when the path climbs out of it, nothing changes', () => {
  assert.equal(src(render('![a](Docs/a.png)')), 'Docs/a.png');
  assert.equal(src(render('![a](../secret/a.png)', 'C:\\p')), '../secret/a.png');
});

test('the annotator reads file:/// thumbnails and plain paths from disk, not as URLs', async () => {
  const { toLocalPath } = await import('../../src/components/ImageAnnotateModal');
  assert.equal(toLocalPath('file:///C:/Users/Me/My%20Project/Docs/a.png'), 'C:\\Users\\Me\\My Project\\Docs\\a.png');
  assert.equal(toLocalPath('file:///C:/Users/Me/My Project/a b.png'), 'C:\\Users\\Me\\My Project\\a b.png');
  assert.equal(toLocalPath('C:\\x\\y.png'), 'C:\\x\\y.png');
  assert.equal(toLocalPath('data:image/png;base64,AAAA'), null);
  assert.equal(toLocalPath('https://example.invalid/a.png'), null);
  assert.equal(toLocalPath('file://server/share/a.png'), null);
});
