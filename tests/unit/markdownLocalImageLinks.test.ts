// Regression & integration tests for local Windows image links/embeds in MarkdownView,
// including angle-bracketed worktree paths with spaces and literal backslashes (\.claude),
// direct file preview, missing files, removed worktrees, and security boundaries.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { marked } from 'marked';
import {
  escapeLocalPathForCommonMark,
  isLocalMarkdownDestination,
  normalizeMarkdownLocalPaths,
} from '../../src/utils/markdownLocalPaths';
import { collectHintDirs, resolveInlineImages } from '../../src/components/MarkdownView';
import { cleanLinkPath, clearLocalPathCache, resolveLocalPaths } from '../../electron/localPathResolver';
import { isSensitiveFile, isUncPath, isUserPreviewablePath } from '../../electron/mainSecurity';
import { normalizeLocalPathInput, resolveLocalImagePath } from '../../shared/imagePath';
import { tempDir } from '../helpers/tmp';

const REPO_ROOT = process.cwd();
const FIXTURE_PATH = path.join(REPO_ROOT, 'tests', 'fixtures', 'local-image-links-regression.md');

/** Node-side render using MarkdownView's registered marked renderer + normalizeMarkdownLocalPaths + resolveInlineImages. */
function renderMdNode(md: string, baseDir?: string): string {
  const normalized = normalizeMarkdownLocalPaths(md);
  const rawHtml = marked.parse(normalized, { async: false, breaks: true }) as string;
  return resolveInlineImages(rawHtml, baseDir);
}
const FIXTURE_FILES = [
  'shot_all.png',
  'shot_unit.png',
  'shot_unit_open.png',
  'shot_front.png',
  'shot_back.png',
  'shot_open_alpha.png',
  'shot_open_beta.png',
  'shot_open_gamma.png',
  'shot_open_delta.png',
];

/** Builds a minimal valid solid-color RGBA PNG buffer of exact (width x height) dimensions. */
function makeSolidPng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowBytes = 1 + width * 4;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowBytes;
    raw[rowOff] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4;
      raw[px] = rgba[0];
      raw[px + 1] = rgba[1];
      raw[px + 2] = rgba[2];
      raw[px + 3] = rgba[3];
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function unescapeHtmlAttr(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractLinkPaths(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*\bclass="md-file-link"[^>]*\bdata-file-path="([^"]+)"/g)].map((m) =>
    unescapeHtmlAttr(m[1])
  );
}

function extractImgAttrs(html: string): Array<{ src: string; filePath: string }> {
  return [...html.matchAll(/<img\b[^>]*>/g)].map((m) => ({
    src: unescapeHtmlAttr(/\bsrc="([^"]*)"/.exec(m[0])?.[1] || ''),
    filePath: unescapeHtmlAttr(/\bdata-file-path="([^"]*)"/.exec(m[0])?.[1] || ''),
  }));
}

describe('normalizeMarkdownLocalPaths & MarkdownView rendering', () => {
  test('synthetic regression fixture preserves all 9 worktree backslash paths', () => {
    const md = fs.readFileSync(FIXTURE_PATH, 'utf8');
    const html = renderMdNode(md);
    const paths = extractLinkPaths(html);
    assert.equal(paths.length, 9);
    const expectedDir =
      'C:\\Users\\Developer\\Demo Project\\.claude\\worktrees\\feature-preview-gallery\\Tools\\Render\\looks\\show';
    assert.deepEqual(
      paths,
      FIXTURE_FILES.map((name) => `${expectedDir}\\${name}`)
    );
    // Regression check: none of the paths lost the backslash before `.claude`
    for (const p of paths) {
      assert.ok(!p.includes('Project.claude'), `backslash before .claude was stripped in ${p}`);
    }
    // collectHintDirs also picks up angle-bracketed paths containing spaces
    assert.ok(collectHintDirs(md).includes(expectedDir));
  });

  test('covers all local Markdown link/image variants, backslashes, spaces, punctuation and titles', () => {
    const cases: Array<{ name: string; md: string; expected: string; kind: 'link' | 'img' }> = [
      {
        name: 'angle-bracket image with spaces + .claude',
        md: '![All](<C:\\Users\\Developer\\Demo Project\\.claude\\worktrees\\wt\\shot_all.png>)',
        expected: 'C:\\Users\\Developer\\Demo Project\\.claude\\worktrees\\wt\\shot_all.png',
        kind: 'img',
      },
      {
        name: 'bare link without spaces + multiple punctuation segments',
        md: '[Punct](C:\\Users\\Developer\\Repo\\.claude\\_renders\\-v1\\[a]\\(b)\\#c\\@d\\$e\\!f\\+g\\~h\\pic.png)',
        expected: 'C:\\Users\\Developer\\Repo\\.claude\\_renders\\-v1\\[a]\\(b)\\#c\\@d\\$e\\!f\\+g\\~h\\pic.png',
        kind: 'link',
      },
      {
        name: 'bare parenthesized Windows path with spaces and balanced parens',
        md: '[Shot](C:\\Users\\Developer\\Demo Project\\.claude\\shot (1).png)',
        expected: 'C:\\Users\\Developer\\Demo Project\\.claude\\shot (1).png',
        kind: 'link',
      },
      {
        name: 'bare parenthesized Windows path with spaces and quoted title',
        md: '[Shot](C:\\Users\\Developer\\Demo Project\\.claude\\shot_all.png "Preview title")',
        expected: 'C:\\Users\\Developer\\Demo Project\\.claude\\shot_all.png',
        kind: 'link',
      },
      {
        name: 'double backslashes stay single after CommonMark unescape',
        md: '[Double](<C:\\\\Users\\\\Developer\\\\Demo Project\\\\.claude\\\\shot_all.png>)',
        expected: 'C:\\Users\\Developer\\Demo Project\\.claude\\shot_all.png',
        kind: 'link',
      },
      {
        name: 'relative Windows backslash path with dot & underscore dirs',
        md: '[Rel](<Tools\\Render\\.looks\\_show\\shot_all.png>)',
        expected: 'Tools\\Render\\.looks\\_show\\shot_all.png',
        kind: 'link',
      },
      {
        name: 'relative inline image with backslashes',
        md: '![RelImg](Tools\\Render\\.looks\\_show\\shot_all.png)',
        expected: 'Tools\\Render\\.looks\\_show\\shot_all.png',
        kind: 'img',
      },
      {
        name: 'file:/// URL with %20',
        md: '[FileUrl](file:///C:/Users/Developer/Demo%20Project/.claude/shot_all.png)',
        expected: 'C:\\Users\\Developer\\Demo Project\\.claude\\shot_all.png',
        kind: 'link',
      },
      {
        name: 'file:/// URL inside angle brackets with literal spaces',
        md: '[FileUrlAngle](<file:///C:/Users/Developer/Demo Project/.claude/shot_all.png>)',
        expected: 'C:\\Users\\Developer\\Demo Project\\.claude\\shot_all.png',
        kind: 'link',
      },
      {
        name: 'file://localhost/ URL with %20',
        md: '[LocalhostFile](file://localhost/C:/Users/Developer/Demo%20Project/.claude/shot_all.png)',
        expected: 'C:\\Users\\Developer\\Demo Project\\.claude\\shot_all.png',
        kind: 'link',
      },
      {
        name: 'reference link definition with angle brackets + backslashes',
        md: 'See [Ref][shot].\n\n[shot]: <C:\\Users\\Developer\\Demo Project\\.claude\\worktrees\\wt\\shot_all.png>',
        expected: 'C:\\Users\\Developer\\Demo Project\\.claude\\worktrees\\wt\\shot_all.png',
        kind: 'link',
      },
      {
        name: 'trailing backslash folder destination in angle brackets',
        md: '[Shots](<C:\\Users\\Developer\\Demo Project\\.claude\\looks\\>)',
        expected: 'C:\\Users\\Developer\\Demo Project\\.claude\\looks\\',
        kind: 'link',
      },
    ];

    for (const c of cases) {
      const html = renderMdNode(c.md, 'C:\\Users\\Developer\\Demo Project');
      if (c.kind === 'link') {
        assert.deepEqual(extractLinkPaths(html), [c.expected], c.name);
      } else {
        const imgs = extractImgAttrs(html);
        assert.equal(imgs.length, 1, c.name);
        assert.equal(imgs[0].filePath, c.expected, c.name);
        assert.ok(imgs[0].src.startsWith('file:///'), `${c.name}: expected file:/// src, got ${imgs[0].src}`);
        assert.ok(!imgs[0].src.includes(' '), `${c.name}: unencoded space in src ${imgs[0].src}`);
      }
    }
  });

  test('encodes #, ? and % cleanly in inline image file:/// src', () => {
    const html = renderMdNode(
      '![Special](<C:\\Users\\Developer\\Demo Project\\.claude\\100% #1?v=2.png>)'
    );
    const [img] = extractImgAttrs(html);
    assert.equal(img.filePath, 'C:\\Users\\Developer\\Demo Project\\.claude\\100% #1?v=2.png');
    assert.equal(
      img.src,
      'file:///C:/Users/Developer/Demo%20Project/.claude/100%25%20%231%3Fv=2.png'
    );
  });

  test('does not touch fenced code blocks, inline code spans, web URLs or UNC paths', () => {
    const fenced = '```md\n[Code](<C:\\Users\\Developer\\Demo Project\\.claude\\shot_all.png>)\n```';
    assert.equal(normalizeMarkdownLocalPaths(fenced), fenced);

    const tilde = '~~~\n[Code](<C:\\Users\\Developer\\.claude\\shot_all.png>)\n~~~';
    assert.equal(normalizeMarkdownLocalPaths(tilde), tilde);

    const inlineCode = 'Use `[Code](<C:\\Users\\Developer\\.claude\\shot_all.png>)` literally.';
    assert.equal(normalizeMarkdownLocalPaths(inlineCode), inlineCode);

    const web = '[Web](https://example.com/a\\_b/c\\.png)';
    assert.equal(normalizeMarkdownLocalPaths(web), web);

    const unc1 = '[Unc](<\\\\evil-host\\share\\.claude\\secret.png>)';
    const unc2 = '[UncFile](file://evil-host/share/.claude/secret.png)';
    assert.equal(normalizeMarkdownLocalPaths(unc1), unc1);
    assert.equal(normalizeMarkdownLocalPaths(unc2), unc2);
    assert.equal(isLocalMarkdownDestination('\\\\evil-host\\share\\a.png'), false);
    assert.equal(isLocalMarkdownDestination('file://evil-host/share/a.png'), false);
    assert.equal(escapeLocalPathForCommonMark('C:\\a\\.b\\_c\\'), 'C:\\a\\\\.b\\\\_c\\\\');

    // UNC & remote file:// links never become clickable local file links
    const uncHtml = renderMdNode(`${unc1}\n${unc2}`);
    assert.deepEqual(extractLinkPaths(uncHtml), []);
  });

  test('normalizeLocalPathInput & cleanLinkPath handle file:// URLs and reject network/UNC paths', () => {
    assert.equal(
      normalizeLocalPathInput('file:///C:/Users/Developer/Demo%20Project/.claude/shot_all.png'),
      'C:/Users/Developer/Demo Project/.claude/shot_all.png'
    );
    assert.equal(
      normalizeLocalPathInput('file://localhost/C:/Users/Developer/Demo%20Project/src/a.ts#L42'),
      'C:/Users/Developer/Demo Project/src/a.ts#L42'
    );
    assert.equal(
      normalizeLocalPathInput('C:\\Users\\Developer\\100%_test #1.png'),
      'C:\\Users\\Developer\\100%_test #1.png'
    );
    assert.equal(normalizeLocalPathInput('file://evil/share/a.png'), null);
    assert.equal(normalizeLocalPathInput('file:////evil/share/a.png'), null);
    assert.equal(normalizeLocalPathInput('file:///%5C%5Cevil/share/a.png'), null);

    assert.equal(
      cleanLinkPath('file:///C:/Users/Developer/Demo%20Project/.claude/shot_all.png'),
      'C:/Users/Developer/Demo Project/.claude/shot_all.png'
    );
    assert.equal(
      cleanLinkPath('file://localhost/C:/Users/Developer/Demo%20Project/.claude/shot_all.png'),
      'C:/Users/Developer/Demo Project/.claude/shot_all.png'
    );
    assert.equal(cleanLinkPath('file://evil/share/a.png'), '');
    assert.equal(cleanLinkPath('file:///%5C%5Cevil/share/a.png'), '');
  });

  test('worktree path in history message resolves to merged project copy when worktree is removed', async () => {
    clearLocalPathCache();
    const root = path.join(tempDir('wt-history'), 'Demo Project');
    const mergedFile = path.join(root, 'Tools', 'Render', 'looks', 'show', 'shot_all.png');
    fs.mkdirSync(path.dirname(mergedFile), { recursive: true });
    fs.writeFileSync(mergedFile, makeSolidPng(16, 12, [10, 20, 30, 255]));

    const oldWorktreeLink = `[Overview shot](<${root}\\.claude\\worktrees\\deleted-wt\\Tools\\Render\\looks\\show\\shot_all.png>)`;
    const html = renderMdNode(oldWorktreeLink, root);
    const [parsedPath] = extractLinkPaths(html);
    assert.equal(
      parsedPath,
      `${root}\\.claude\\worktrees\\deleted-wt\\Tools\\Render\\looks\\show\\shot_all.png`
    );

    const [resolved] = await resolveLocalPaths([parsedPath], { roots: [root] });
    assert.equal(resolved, mergedFile);
  });

  test('permission boundaries allow project .claude worktrees while blocking ~/.claude and UNC', () => {
    const home = tempDir('perm-home');
    const dataDir = path.join(home, 'AppData', 'Roaming', 'ChudCode');
    const wtImg = path.join(
      home,
      'Demo Project',
      '.claude',
      'worktrees',
      'feature-preview-gallery',
      'Tools',
      'Render',
      'looks',
      'show',
      'shot_all.png'
    );
    assert.equal(isUserPreviewablePath(wtImg, home, path.join(home, 'AppData', 'Local')), true);
    assert.equal(isSensitiveFile(wtImg, dataDir), false);

    // Home ~/.claude and credentials remain blocked
    assert.equal(
      isUserPreviewablePath(path.join(home, '.claude', '.credentials.json'), home, path.join(home, 'AppData', 'Local')),
      false
    );
    assert.equal(
      isUserPreviewablePath(path.join(home, '.ssh', 'id_rsa'), home, path.join(home, 'AppData', 'Local')),
      false
    );
    assert.equal(isUncPath('\\\\evil\\share\\shot_all.png'), true);
    assert.equal(resolveLocalImagePath('file://evil/share/shot_all.png'), null);
  });
});

describe('Electron end-to-end integration: real MarkdownView + ImageLinkGrid + FileViewerPane + ImageLightboxModal', () => {
  const electronBin = path.join(
    REPO_ROOT,
    'node_modules',
    'electron',
    'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron'
  );

  test(
    'embeds all 9 synthetic fixture thumbnails with real PNG bytes, previews on link click, opens lightbox on tile click, handles variants/missing/security',
    { skip: !fs.existsSync(electronBin) ? 'Electron binary not available' : false },
    async () => {
      const work = tempDir('img-links-e2e');
      const projectRoot = path.join(work, 'Demo Project');
      const worktreeRoot = path.join(
        projectRoot,
        '.claude',
        'worktrees',
        'feature-preview-gallery'
      );
      const showDir = path.join(worktreeRoot, 'Tools', 'Render', 'looks', 'show');
      fs.mkdirSync(showDir, { recursive: true });

      // Write real valid PNG files with distinct colors & exact 48x32 dimensions
      const pngBytesByName = new Map<string, Buffer>();
      FIXTURE_FILES.forEach((name, idx) => {
        const buf = makeSolidPng(48, 32, [(idx * 25) % 255, 120, 200, 255]);
        fs.writeFileSync(path.join(showDir, name), buf);
        pngBytesByName.set(name, buf);
      });

      // Also write a merged file in the main project for the removed-worktree history test
      const mergedImgPath = path.join(projectRoot, 'Tools', 'Render', 'looks', 'show', 'shot_merged.png');
      const mergedPng = makeSolidPng(40, 24, [40, 180, 90, 255]);
      fs.mkdirSync(path.dirname(mergedImgPath), { recursive: true });
      fs.writeFileSync(mergedImgPath, mergedPng);

      // Rewrite synthetic fixture root to our temp `Demo Project` (preserving spaces, `\.claude`, angle brackets, 9 links)
      const fixtureMd = fs
        .readFileSync(FIXTURE_PATH, 'utf8')
        .split('C:\\Users\\Developer\\Demo Project')
        .join(projectRoot);

      // Additional message testing inline `![alt]`, deduplication of same-path `file:///` link,
      // distinct `file:///` link, relative backslash link, removed worktree, and missing file
      const fileUrlAll = `file:///${path.join(showDir, 'shot_all.png').replace(/\\/g, '/').replace(/ /g, '%20')}`;
      const fileUrlFront = `file:///${path.join(showDir, 'shot_front.png').replace(/\\/g, '/').replace(/ /g, '%20')}`;
      const variantsMd = [
        `![Inline Preview](<${path.join(showDir, 'shot_all.png')}>)`,
        `- [Duplicate Inline File URL](${fileUrlAll})`,
        `- [Relative Backslash](<Tools\\Render\\looks\\show\\shot_unit.png>)`,
        `- [File URL](${fileUrlFront})`,
        `- [Removed Worktree](<${projectRoot}\\.claude\\worktrees\\old-merged-wt\\Tools\\Render\\looks\\show\\shot_merged.png>)`,
        `- [Missing Picture](<${path.join(showDir, 'shot_does_not_exist.png')}>)`,
      ].join('\n');

      const rendererEntry = path.join(work, 'e2e-renderer.tsx');
      const mainEntry = path.join(work, 'e2e-main.ts');
      const resultFile = path.join(work, 'e2e-result.json');

      fs.writeFileSync(
        rendererEntry,
        `import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MarkdownView } from ${JSON.stringify(path.join(REPO_ROOT, 'src', 'components', 'MarkdownView.tsx'))};
import { FileViewerPane } from ${JSON.stringify(path.join(REPO_ROOT, 'src', 'components', 'FileViewerPane.tsx'))};
import { ImageLightboxModal } from ${JSON.stringify(path.join(REPO_ROOT, 'src', 'components', 'ImageLightboxModal.tsx'))};

declare global {
  interface Window {
    __e2eConfig: {
      fixtureMd: string;
      variantsMd: string;
      baseDir: string;
      projectRoot: string;
    };
  }
}

function App() {
  const { fixtureMd, variantsMd, baseDir, projectRoot } = window.__e2eConfig;
  const [openedPath, setOpenedPath] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; caption?: string; filePath?: string } | null>(null);
  return (
    <div style={{ display: 'flex', width: '100vw', height: '100vh' }}>
      <div id="chat-pane" style={{ flex: 1, overflow: 'auto', padding: 12 }}>
        <div id="msg-fixture">
          <MarkdownView
            content={fixtureMd}
            baseDir={baseDir}
            projectRoot={projectRoot}
            onOpenFilePath={(fp) => setOpenedPath(fp)}
            onZoomImage={(src, caption, filePath) => setLightbox({ src, caption, filePath })}
          />
        </div>
        <div id="msg-variants">
          <MarkdownView
            content={variantsMd}
            baseDir={baseDir}
            projectRoot={projectRoot}
            onOpenFilePath={(fp) => setOpenedPath(fp)}
            onZoomImage={(src, caption, filePath) => setLightbox({ src, caption, filePath })}
          />
        </div>
      </div>
      <div id="preview-pane" style={{ width: 480, height: '100vh', display: 'flex' }}>
        {openedPath && (
          <FileViewerPane
            filePath={openedPath}
            projectPath={baseDir}
            onClose={() => setOpenedPath(null)}
            onOpenFilePath={(next) => setOpenedPath(next)}
          />
        )}
      </div>
      {lightbox && (
        <ImageLightboxModal
          target={lightbox}
          onClose={() => setLightbox(null)}
          onAttachDrawing={() => {}}
          onCompare={() => {}}
        />
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
`
      );

      fs.writeFileSync(
        mainEntry,
        `import { app, BrowserWindow, ipcMain } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveLocalPaths } from ${JSON.stringify(path.join(REPO_ROOT, 'electron', 'localPathResolver.ts'))};
import { isSensitiveFile, isUncPath, isUserPreviewablePath, isWithinRoot } from ${JSON.stringify(path.join(REPO_ROOT, 'electron', 'mainSecurity.ts'))};
import { normalizeLocalPathInput, resolveLocalImagePath } from ${JSON.stringify(path.join(REPO_ROOT, 'shared', 'imagePath.ts'))};

const workDir = ${JSON.stringify(work)};
const projectRoot = ${JSON.stringify(projectRoot)};
const baseDir = ${JSON.stringify(worktreeRoot)};
const fixtureMd = ${JSON.stringify(fixtureMd)};
const variantsMd = ${JSON.stringify(variantsMd)};
const resultFile = ${JSON.stringify(resultFile)};
const fakeHome = path.join(workDir, 'fake-home');
const fakeDataDir = path.join(fakeHome, 'AppData', 'Roaming', 'ChudCode');

function isAllowedRead(p: string): boolean {
  if (!p || isUncPath(p)) return false;
  const abs = path.resolve(p);
  if (isSensitiveFile(abs, fakeDataDir)) return false;
  return isWithinRoot(abs, projectRoot) || isWithinRoot(abs, baseDir);
}

function canUserOpen(p: string): boolean {
  if (isAllowedRead(p)) return true;
  if (isSensitiveFile(p, fakeDataDir)) return false;
  return isUserPreviewablePath(p, fakeHome, path.join(fakeHome, 'AppData', 'Local'));
}

async function readPreview(rawPath: string, projPath?: string) {
  const normalized = normalizeLocalPathInput(rawPath || '');
  if (normalized === null) {
    return { ok: false, path: String(rawPath || ''), name: '', ext: '', kind: 'binary', size: 0, error: 'Access denied: network paths are not previewed.' };
  }
  const cleaned = normalized.trim();
  const isAbs = path.isAbsolute(cleaned) || /^[a-zA-Z]:[\\\\/]/.test(cleaned);
  let resolved = isAbs ? path.resolve(cleaned) : projPath ? path.resolve(projPath, cleaned) : path.resolve(cleaned);
  if (isUncPath(cleaned) || isUncPath(resolved)) {
    return { ok: false, path: resolved, name: path.basename(resolved), ext: '', kind: 'binary', size: 0, error: 'Access denied: network paths are not previewed.' };
  }
  if (!fs.existsSync(resolved)) {
    const [found] = await resolveLocalPaths([cleaned], {
      roots: [projPath || baseDir, projectRoot],
      walkRoots: [projectRoot],
      isAllowed: isAllowedRead,
    });
    if (found) resolved = found;
  }
  const name = path.basename(resolved) || cleaned;
  const ext = path.extname(resolved).toLowerCase();
  if (!canUserOpen(resolved)) {
    return { ok: false, path: resolved, name, ext, kind: 'binary', size: 0, error: 'Access denied: sensitive file.' };
  }
  if (!fs.existsSync(resolved)) {
    return { ok: false, path: resolved, name, ext, kind: 'binary', size: 0, error: \`File not found: \${resolved}\` };
  }
  const stat = fs.statSync(resolved);
  const data = fs.readFileSync(resolved);
  return {
    ok: true,
    path: resolved,
    name,
    ext,
    kind: 'image',
    size: stat.size,
    dataUrl: \`data:image/png;base64,\${data.toString('base64')}\`,
  };
}

ipcMain.handle('files:resolve-local', async (_e, rawPaths: string[], rawRoots: string[], rawHints: string[]) => {
  return resolveLocalPaths(rawPaths, {
    roots: rawRoots.filter((r) => !isUncPath(r) && isAllowedRead(r)),
    hintDirs: rawHints,
    isAllowed: isAllowedRead,
  });
});

ipcMain.handle('image:thumbnail', async () => null);

ipcMain.handle('image:load-local', async (_e, rawPath: string) => {
  const clean = resolveLocalImagePath(rawPath);
  if (!clean || !canUserOpen(clean) || !fs.existsSync(clean)) return null;
  const data = fs.readFileSync(clean);
  return \`data:image/png;base64,\${data.toString('base64')}\`;
});

ipcMain.handle('files:read-preview', async (_e, rawPath: string, projPath?: string) => readPreview(rawPath, projPath));

app.setPath('userData', path.join(workDir, 'userdata'));
app.whenReady().then(async () => {
  const preloadPath = path.join(workDir, 'preload.cjs');
  fs.writeFileSync(
    preloadPath,
    \`const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('commandDeck', {
  resolveLocalPaths: (p, r, h) => ipcRenderer.invoke('files:resolve-local', p, r, h),
  getImageThumbnail: (p, k, d) => ipcRenderer.invoke('image:thumbnail', p, k, d),
  loadLocalImage: (p) => ipcRenderer.invoke('image:load-local', p),
  readFilePreview: (p, proj) => ipcRenderer.invoke('files:read-preview', p, proj),
  openPathInExplorer: () => Promise.resolve(),
  openExternalUrl: () => Promise.resolve(),
});\`
  );

  const htmlPath = path.join(workDir, 'index.html');
  fs.writeFileSync(
    htmlPath,
    \`<!doctype html><html><body><div id="root"></div><script>
window.__e2eConfig = \${JSON.stringify({ fixtureMd, variantsMd, baseDir, projectRoot })};
</script><script src="./e2e-renderer.bundle.js"></script></body></html>\`
  );

  const win = new BrowserWindow({
    width: 1280,
    height: 900,
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  await win.loadFile(htmlPath);
  await new Promise((r) => setTimeout(r, 1200));

  const initial = await win.webContents.executeJavaScript(\`(() => {
    const fixLinks = Array.from(document.querySelectorAll('#msg-fixture a.md-file-link')).map(a => ({
      text: a.textContent,
      path: a.getAttribute('data-file-path'),
    }));
    const fixImgs = Array.from(document.querySelectorAll('#msg-fixture img')).map(img => ({
      alt: img.alt,
      complete: img.complete,
      w: img.naturalWidth,
      h: img.naturalHeight,
    }));
    const varInlineImgs = Array.from(document.querySelectorAll('#msg-variants .md-body img')).map(img => ({
      alt: img.alt,
      complete: img.complete,
      w: img.naturalWidth,
      h: img.naturalHeight,
    }));
    const varGridImgs = Array.from(document.querySelectorAll('#msg-variants button img')).map(img => ({
      alt: img.alt,
      complete: img.complete,
      w: img.naturalWidth,
      h: img.naturalHeight,
    }));
    return { fixLinks, fixImgs, varInlineImgs, varGridImgs };
  })()\`);

  // 1) Click the first fixture text hyperlink ("Overview shot") -> FileViewerPane
  await win.webContents.executeJavaScript(\`document.querySelector('#msg-fixture a.md-file-link')?.click()\`);
  await new Promise((r) => setTimeout(r, 600));
  const afterFixtureLinkClick = await win.webContents.executeJavaScript(\`(() => {
    const pane = document.getElementById('preview-pane');
    const img = pane?.querySelector('img');
    return {
      text: pane?.innerText || '',
      src: img?.getAttribute('src') || '',
      w: img?.naturalWidth || 0,
      h: img?.naturalHeight || 0,
    };
  })()\`);

  // 2) Click the first fixture embedded thumbnail tile -> ImageLightboxModal
  await win.webContents.executeJavaScript(\`document.querySelector('#msg-fixture button img')?.closest('button')?.click()\`);
  await new Promise((r) => setTimeout(r, 500));
  const afterTileClick = await win.webContents.executeJavaScript(\`(() => {
    const dlg = document.querySelector('[role="dialog"]');
    const img = dlg?.querySelector('img');
    return {
      hasDialog: Boolean(dlg),
      hasAnnotate: Boolean(dlg?.querySelector('[data-lightbox-action="annotate"]')),
      hasCompare: Boolean(dlg?.querySelector('[data-lightbox-action="compare"]')),
      w: img?.naturalWidth || 0,
      h: img?.naturalHeight || 0,
    };
  })()\`);
  await win.webContents.executeJavaScript(\`document.querySelector('[data-image-lightbox="true"] [data-lightbox-close="true"]')?.click()\`);
  await new Promise((r) => setTimeout(r, 200));
  const closedAfterTileClick = await win.webContents.executeJavaScript(\`!document.querySelector('[data-image-lightbox="true"]')\`);

  // 2b) Click the inline embedded Markdown image -> redesigned ImageLightboxModal (full-size preview)
  await win.webContents.executeJavaScript(\`document.querySelector('#msg-variants .md-body img.md-inline-img')?.click()\`);
  await new Promise((r) => setTimeout(r, 500));
  const afterInlineClick = await win.webContents.executeJavaScript(\`(() => {
    const dlg = document.querySelector('[data-image-lightbox="true"]');
    const img = dlg?.querySelector('img');
    return {
      hasDialog: Boolean(dlg),
      hasToolbar: Boolean(dlg?.querySelector('[data-lightbox-toolbar="true"]')),
      hasCloseBtn: Boolean(dlg?.querySelector('[data-lightbox-close="true"]')),
      hasAnnotate: Boolean(dlg?.querySelector('[data-lightbox-action="annotate"]')),
      hasCompare: Boolean(dlg?.querySelector('[data-lightbox-action="compare"]')),
      w: img?.naturalWidth || 0,
      h: img?.naturalHeight || 0,
    };
  })()\`);
  await win.webContents.executeJavaScript(\`document.querySelector('[data-image-lightbox="true"] [data-lightbox-close="true"]')?.click()\`);
  await new Promise((r) => setTimeout(r, 200));
  const closedAfterInlineClick = await win.webContents.executeJavaScript(\`!document.querySelector('[data-image-lightbox="true"]')\`);

  // 3) Click Removed Worktree history link -> resolves to merged file
  await win.webContents.executeJavaScript(\`Array.from(document.querySelectorAll('#msg-variants a.md-file-link')).find(a => a.textContent === 'Removed Worktree')?.click()\`);
  await new Promise((r) => setTimeout(r, 600));
  const afterHistoryClick = await win.webContents.executeJavaScript(\`(() => {
    const pane = document.getElementById('preview-pane');
    const img = pane?.querySelector('img');
    return {
      text: pane?.innerText || '',
      src: img?.getAttribute('src') || '',
      w: img?.naturalWidth || 0,
      h: img?.naturalHeight || 0,
    };
  })()\`);

  // 4) Click Missing Picture link -> graceful error with exact uncorrupted path
  await win.webContents.executeJavaScript(\`Array.from(document.querySelectorAll('#msg-variants a.md-file-link')).find(a => a.textContent === 'Missing Picture')?.click()\`);
  await new Promise((r) => setTimeout(r, 500));
  const afterMissingClick = await win.webContents.executeJavaScript(\`(() => {
    const pane = document.getElementById('preview-pane');
    return {
      text: pane?.innerText || '',
      hasImg: Boolean(pane?.querySelector('img')),
    };
  })()\`);

  // 5) Direct preview route checks: encoded file:/// URL, UNC/remote file://, sensitive file
  const directFileUrl = await readPreview(${JSON.stringify(fileUrlAll)}, baseDir);
  const directRemoteFile = await readPreview('file://evil-host/share/shot_all.png', baseDir);
  const directSecret = await readPreview(path.join(fakeHome, '.claude', '.credentials.json'), baseDir);

  fs.writeFileSync(
    resultFile,
    JSON.stringify({
      initial,
      afterFixtureLinkClick,
      afterTileClick,
      closedAfterTileClick,
      afterInlineClick,
      closedAfterInlineClick,
      afterHistoryClick,
      afterMissingClick,
      directFileUrl: { ok: directFileUrl.ok, kind: directFileUrl.kind, size: directFileUrl.size, dataUrl: directFileUrl.dataUrl },
      directRemoteFile: { ok: directRemoteFile.ok, error: directRemoteFile.error },
      directSecret: { ok: directSecret.ok, error: directSecret.error },
    })
  );
  app.quit();
});
`
      );

      const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
      const esbuild = repoRequire('esbuild') as typeof import('esbuild');

      await esbuild.build({
        entryPoints: [rendererEntry],
        bundle: true,
        platform: 'browser',
        jsx: 'automatic',
        outfile: path.join(work, 'e2e-renderer.bundle.js'),
        nodePaths: [path.join(REPO_ROOT, 'node_modules')],
      });
      await esbuild.build({
        entryPoints: [mainEntry],
        bundle: true,
        platform: 'node',
        external: ['electron'],
        outfile: path.join(work, 'e2e-main.bundle.cjs'),
        nodePaths: [path.join(REPO_ROOT, 'node_modules')],
      });

      execFileSync(electronBin, [path.join(work, 'e2e-main.bundle.cjs')], {
        stdio: 'ignore',
        timeout: 45_000,
      });

      const res = JSON.parse(fs.readFileSync(resultFile, 'utf8'));

      // 1) All 9 fixture links parsed cleanly & embedded as visible loaded thumbnails
      assert.equal(res.initial.fixLinks.length, 9);
      assert.equal(res.initial.fixImgs.length, 9);
      for (const img of res.initial.fixImgs) {
        assert.equal(img.complete, true, `thumbnail ${img.alt} failed to finish loading`);
        assert.equal(img.w, 48, `thumbnail ${img.alt} width`);
        assert.equal(img.h, 32, `thumbnail ${img.alt} height`);
      }

      // 2) Variants: inline ![alt], relative backslash, distinct file:///, removed worktree —
      //    inline-embedded shot_all.png is NOT duplicated in bottom grid; missing file NOT shown as broken tile
      assert.equal(res.initial.varInlineImgs.length, 1);
      assert.equal(res.initial.varInlineImgs[0].w, 48);
      assert.equal(res.initial.varInlineImgs[0].h, 32);
      const gridAlts = res.initial.varGridImgs.map((x: { alt: string }) => x.alt);
      assert.ok(gridAlts.includes('shot_unit.png'), `expected relative backslash image in ${JSON.stringify(gridAlts)}`);
      assert.ok(gridAlts.includes('shot_front.png'), `expected distinct file:/// image in ${JSON.stringify(gridAlts)}`);
      assert.ok(!gridAlts.includes('shot_all.png'), `inline embedded image must not duplicate in bottom grid: ${JSON.stringify(gridAlts)}`);
      assert.ok(gridAlts.includes('shot_merged.png'), `expected removed-worktree merged image in ${JSON.stringify(gridAlts)}`);
      assert.ok(!gridAlts.includes('shot_does_not_exist.png'), 'missing image must not stay in thumbnail grid');

      // 2b) Clicking the inline embedded Markdown image opens redesigned ImageLightboxModal with full-size PNG
      assert.equal(res.closedAfterTileClick, true);
      assert.equal(res.afterInlineClick.hasDialog, true);
      assert.equal(res.afterInlineClick.hasToolbar, true);
      assert.equal(res.afterInlineClick.hasCloseBtn, true);
      assert.equal(res.afterInlineClick.hasAnnotate, true);
      assert.equal(res.afterInlineClick.hasCompare, true);
      assert.equal(res.afterInlineClick.w, 48);
      assert.equal(res.afterInlineClick.h, 32);
      assert.equal(res.closedAfterInlineClick, true);

      // 3) Clicking "Overview shot" link opens FileViewerPane with exact PNG bytes
      const expectedAllDataUrl = `data:image/png;base64,${pngBytesByName.get('shot_all.png')!.toString('base64')}`;
      assert.equal(res.afterFixtureLinkClick.src, expectedAllDataUrl);
      assert.equal(res.afterFixtureLinkClick.w, 48);
      assert.equal(res.afterFixtureLinkClick.h, 32);
      assert.ok(!res.afterFixtureLinkClick.text.includes("Couldn't preview file"));

      // 4) Clicking an embedded thumbnail opens ImageLightboxModal with Annotate & Compare intact
      assert.equal(res.afterTileClick.hasDialog, true);
      assert.equal(res.afterTileClick.hasAnnotate, true);
      assert.equal(res.afterTileClick.hasCompare, true);
      assert.equal(res.afterTileClick.w, 48);
      assert.equal(res.afterTileClick.h, 32);

      // 5) Clicking removed-worktree history link previews the merged project image bytes
      const expectedMergedDataUrl = `data:image/png;base64,${mergedPng.toString('base64')}`;
      assert.equal(res.afterHistoryClick.src, expectedMergedDataUrl);
      assert.equal(res.afterHistoryClick.w, 40);
      assert.equal(res.afterHistoryClick.h, 24);

      // 6) Missing file link fails gracefully with exact uncorrupted path (still has `\.claude`)
      assert.equal(res.afterMissingClick.hasImg, false);
      assert.ok(res.afterMissingClick.text.includes("Couldn't preview file"));
      assert.ok(res.afterMissingClick.text.includes('\\.claude\\worktrees\\'));

      // 7) Direct preview route: encoded file:/// succeeds with exact bytes; remote/sensitive denied
      assert.equal(res.directFileUrl.ok, true);
      assert.equal(res.directFileUrl.kind, 'image');
      assert.equal(res.directFileUrl.dataUrl, expectedAllDataUrl);
      assert.equal(res.directRemoteFile.ok, false);
      assert.equal(res.directSecret.ok, false);
    }
  );
});
