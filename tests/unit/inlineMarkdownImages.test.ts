// Targeted unit tests for true inline embedded Markdown images in assistant messages:
// reading order, Windows/local path variants, bottom-gallery & turn-attachment deduplication,
// security boundaries, streaming/long-chat performance, and cross-provider runtime instructions.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { marked } from 'marked';
import {
  collectInlineImagePaths,
  collectLinkedImagePaths,
  extractInlineMarkdownImagePaths,
  normalizeComparableImagePath,
  resolveInlineImages,
} from '../../src/components/MarkdownView';
import { createMarkdownBlockRenderer } from '../../src/utils/markdownBlocks';
import { normalizeMarkdownLocalPaths } from '../../src/utils/markdownLocalPaths';
import { isNetworkPathUrl } from '../../src/utils/sanitizeHtml';
import { CHUD_INLINE_IMAGE_NOTE } from '../../shared/displayNote';
import {
  antigravityStandingNoteText,
  CHUD_CLAUDE_SYSTEM_PROMPT,
  CHUD_DISPLAY_NOTE,
} from '../../electron/cliRunner';
import { codexDeveloperInstructions } from '../../shared/codex';
import { isSensitiveFile, isUncPath, isUnsafeFileUrl, isUserPreviewablePath } from '../../electron/mainSecurity';
import { tempDir } from '../helpers/tmp';
import path from 'node:path';

function renderNode(md: string, baseDir?: string): string {
  const normalized = normalizeMarkdownLocalPaths(md);
  const rawHtml = marked.parse(normalized, { async: false, breaks: true }) as string;
  return resolveInlineImages(rawHtml, baseDir);
}

describe('True inline embedded Markdown images: reading order & path variants', () => {
  test('preserves exact reading order across mixed text, single image, multiple images, and trailing text', () => {
    const baseDir = 'C:\\Users\\Developer\\Demo Project';
    const md = [
      'Paragraph one introduces the layout bug.',
      '',
      '![First shot](<C:\\Users\\Developer\\Demo Project\\shots\\first.png>)',
      '',
      'Paragraph two explains the fix and shows two angles:',
      '',
      '![Angle A](shots/angle_a.png) ![Angle B](file:///C:/Users/Developer/Demo%20Project/shots/angle_b.png)',
      '',
      'Paragraph three wraps up the summary.',
    ].join('\n');

    const html = renderNode(md, baseDir);
    const p1 = html.indexOf('Paragraph one introduces the layout bug.');
    const img1 = html.indexOf('alt="First shot"');
    const p2 = html.indexOf('Paragraph two explains the fix');
    const img2 = html.indexOf('alt="Angle A"');
    const img3 = html.indexOf('alt="Angle B"');
    const p3 = html.indexOf('Paragraph three wraps up the summary.');

    assert.ok(p1 >= 0 && img1 > p1, 'first image must appear after paragraph 1');
    assert.ok(p2 > img1, 'paragraph 2 must appear after first image');
    assert.ok(img2 > p2 && img3 > img2, 'multiple images must preserve order after paragraph 2');
    assert.ok(p3 > img3, 'paragraph 3 must appear after all inline images');

    const inlinePaths = collectInlineImagePaths(html);
    assert.equal(inlinePaths.length, 3);
    assert.equal(inlinePaths[0], 'C:\\Users\\Developer\\Demo Project\\shots\\first.png');
    assert.equal(inlinePaths[1], 'shots/angle_a.png');
    assert.equal(inlinePaths[2], 'C:\\Users\\Developer\\Demo Project\\shots\\angle_b.png');
  });

  test('supports leading-slash Windows paths (/C:/...) and bare filenames with spaces (<shot (1).png>)', () => {
    const baseDir = 'C:\\Users\\Developer\\Demo Project';
    const md = [
      '![Drive Slash](/C:/Users/Developer/Demo%20Project/shots/slash.png)',
      '![Bare Spaces](<my shot (1).png>)',
    ].join('\n\n');

    const html = renderNode(md, baseDir);
    const inlinePaths = collectInlineImagePaths(html);
    assert.deepEqual(inlinePaths, [
      'C:/Users/Developer/Demo Project/shots/slash.png',
      'my shot (1).png',
    ]);
    assert.match(html, /src="file:\/\/\/C:\/Users\/Developer\/Demo%20Project\/shots\/slash\.png"/);
    assert.match(html, /src="file:\/\/\/C:\/Users\/Developer\/Demo%20Project\/my%20shot%20\(1\)\.png"/);
    assert.match(html, /role="button"/);
    assert.match(html, /tabindex="0"/);
  });

  test('remote https images render inline as clickable previews without data-file-path', () => {
    const html = renderNode('Before\n\n![Remote diagram](https://example.com/diagram.png)\n\nAfter');
    assert.match(html, /<img src="https:\/\/example\.com\/diagram\.png" alt="Remote diagram"/);
    assert.match(html, /class="md-inline-img md-clickable-img"/);
    assert.doesNotMatch(html, /data-file-path=/);
    assert.deepEqual(collectInlineImagePaths(html), []);
  });
});

describe('Bottom-gallery and turn-attachment deduplication', () => {
  test('collectLinkedImagePaths excludes images already embedded inline across path spellings', () => {
    const baseDir = 'C:\\Users\\Developer\\Demo Project';
    const md = [
      '![Inline A](<C:\\Users\\Developer\\Demo Project\\shots\\alpha.png>)',
      '![Inline B](shots/beta.png)',
      '',
      // Same two images referenced again via links, file:/// URL, and inline code:
      'See [Alpha link](file:///C:/Users/Developer/Demo%20Project/shots/alpha.png), `shots/alpha.png`, and [Beta link](<C:\\Users\\Developer\\Demo Project\\shots\\beta.png>).',
      // Distinct linked image that is NOT embedded inline:
      'Also see [Gamma only](shots/gamma.png) and `shots/delta.png`.',
    ].join('\n');

    const html = renderNode(md, baseDir);
    const linked = collectLinkedImagePaths(html, baseDir);
    assert.deepEqual(linked, ['shots/gamma.png', 'shots/delta.png']);
  });

  test('extractInlineMarkdownImagePaths ignores fenced code blocks and inline code spans', () => {
    const md = [
      'Here is a real embed:',
      '![Real](<C:\\Users\\Developer\\Demo Project\\.claude\\real.png>)',
      '',
      'Inline code `![Not real](C:\\Users\\Developer\\fake1.png)` must be ignored.',
      '',
      '```md',
      '![Also not real](C:\\Users\\Developer\\fake2.png)',
      '```',
      '',
      'And a remote image ![Remote](https://example.com/pic.png) is not a local file path.',
    ].join('\n');

    assert.deepEqual(extractInlineMarkdownImagePaths(md), [
      'C:\\Users\\Developer\\Demo Project\\.claude\\real.png',
    ]);
  });

  test('normalizeComparableImagePath canonicalizes Windows slashes, ./ prefixes, file:/// URLs, and drive case', () => {
    const baseDir = 'C:\\Users\\Developer\\Demo Project';
    const a = normalizeComparableImagePath('shots/alpha.png', baseDir);
    const b = normalizeComparableImagePath('./shots\\alpha.png', baseDir);
    const c = normalizeComparableImagePath('c:/users/developer/demo project/shots/ALPHA.PNG', baseDir);
    const d = normalizeComparableImagePath('file:///C:/Users/Developer/Demo%20Project/shots/alpha.png', baseDir);
    assert.equal(a, b);
    assert.equal(b, c);
    assert.equal(c, d);
  });
});

describe('Security boundaries for inline Markdown images', () => {
  test('UNC, protocol-relative, and remote file:// destinations never become local file paths', () => {
    const unsafeCases = [
      '![UNC](<\\\\evil-host\\share\\pic.png>)',
      '![ProtoRel](//evil-host/share/pic.png)',
      '![RemoteFile](file://evil-host/share/pic.png)',
      '![EncodedUNC](file:///%5C%5Cevil-host/share/pic.png)',
    ];
    for (const md of unsafeCases) {
      const html = renderNode(md, 'C:\\Users\\Developer\\Demo Project');
      assert.deepEqual(collectInlineImagePaths(html), [], `unsafe path leaked into data-file-path: ${md}`);
    }
    assert.equal(isNetworkPathUrl('//evil-host/share/pic.png'), true);
    assert.equal(isNetworkPathUrl('file://evil-host/share/pic.png'), true);
    assert.equal(isUnsafeFileUrl('file://evil-host/share/pic.png'), true);
    assert.equal(isUncPath('\\\\evil-host\\share\\pic.png'), true);

    const home = tempDir('inline-sec-home');
    const dataDir = path.join(home, 'AppData', 'Roaming', 'ChudCode');
    assert.equal(isUserPreviewablePath(path.join(home, '.ssh', 'secret.png'), home, path.join(home, 'AppData', 'Local')), false);
    assert.equal(isSensitiveFile(path.join(dataDir, 'state.json'), dataDir), true);
  });

  test('parent traversal relative paths never resolve outside baseDir', () => {
    const html = renderNode('![Escape](../../secret/pic.png)', 'C:\\Users\\Developer\\Demo Project');
    assert.doesNotMatch(html, /src="file:\/\/\//, 'parent traversal must not resolve to a file:/// URL');
  });
});

describe('Streaming & long-chat performance with inline embedded images', () => {
  test('streaming prefix cache produces byte-for-byte identical HTML across partial -> complete inline images', () => {
    const baseDir = 'C:\\Users\\Developer\\Demo Project';
    const blockRenderer = createMarkdownBlockRenderer((raw, ctx) =>
      resolveInlineImages(raw, ctx || undefined)
    );
    const fullMd = [
      'Section 1: Initial inspection of the viewport.',
      '',
      '![Viewport 1](<C:\\Users\\Developer\\Demo Project\\shots\\v1.png>)',
      '',
      'Section 2: Follow-up metrics and comparison notes.',
      '',
      '![Viewport 2](shots/v2.png)',
      '',
      'Section 3: Final verification summary with no regressions.',
    ].join('\n');

    // Simulate incremental token streaming in chunks of ~18 chars (cutting right through image destinations)
    let streamedHtml = '';
    for (let end = 18; end <= fullMd.length; end += 18) {
      streamedHtml = blockRenderer.render(normalizeMarkdownLocalPaths(fullMd.slice(0, end)), true, baseDir);
    }
    streamedHtml = blockRenderer.render(normalizeMarkdownLocalPaths(fullMd), true, baseDir);

    const oneShotHtml = renderNode(fullMd, baseDir);
    assert.equal(streamedHtml, oneShotHtml);
    assert.ok(blockRenderer.stats.prefixHits > 0, `expected streaming prefix reuse, got ${JSON.stringify(blockRenderer.stats)}`);
  });

  test('250 reloaded messages with interleaved inline images render and deduplicate quickly', () => {
    const baseDir = 'C:\\Users\\Developer\\Demo Project';
    const msgs = Array.from({ length: 250 }, (_, i) =>
      [
        `Turn ${i} intro paragraph.`,
        '',
        `![Shot ${i}](shots/turn_${i}.png)`,
        '',
        `Details referencing [Shot ${i}](shots/turn_${i}.png) and [Extra ${i}](shots/extra_${i}.png).`,
      ].join('\n')
    );

    const t0 = performance.now();
    let totalInline = 0;
    let totalLinked = 0;
    for (const md of msgs) {
      const html = renderNode(md, baseDir);
      totalInline += collectInlineImagePaths(html).length;
      totalLinked += collectLinkedImagePaths(html, baseDir).length;
    }
    const elapsedMs = performance.now() - t0;

    assert.equal(totalInline, 250);
    assert.equal(totalLinked, 250); // only extra_i, zero duplicates of turn_i
    assert.ok(elapsedMs < 2000, `expected 250 inline-image messages to render well under 2s, took ${elapsedMs.toFixed(1)}ms`);
  });
});

describe('Cross-provider runtime guidance for inline embedded images', () => {
  test('Claude, Antigravity, and Codex runtime instructions all document inline Markdown image embedding', () => {
    assert.match(CHUD_INLINE_IMAGE_NOTE, /!\[description\]\(path\/to\/image\.png\)/);
    assert.match(CHUD_INLINE_IMAGE_NOTE, /between paragraphs, in reading order/i);
    assert.match(CHUD_INLINE_IMAGE_NOTE, /angle brackets/i);
    assert.match(CHUD_INLINE_IMAGE_NOTE, /_before.*_after/);

    assert.ok(CHUD_DISPLAY_NOTE.includes(CHUD_INLINE_IMAGE_NOTE));
    assert.ok(CHUD_CLAUDE_SYSTEM_PROMPT.includes(CHUD_INLINE_IMAGE_NOTE));

    const agyNote = antigravityStandingNoteText();
    assert.ok(agyNote.includes(CHUD_INLINE_IMAGE_NOTE));

    const codexInstr = codexDeveloperInstructions({ projectHasAgentsMd: false, sessionTools: false })!;
    assert.ok(codexInstr.includes(CHUD_INLINE_IMAGE_NOTE));
  });
});
