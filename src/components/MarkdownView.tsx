import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoveHorizontal } from 'lucide-react';
import { marked, Renderer, type Token, type Tokens } from 'marked';
import { highlightCode, normalizeLang } from '../utils/highlight';
import { isNetworkPathUrl, sanitizeHtml } from '../utils/sanitizeHtml';
import { fetchLocalImageThumb, localFileUrl, peekLocalImageThumb, useLocalImageThumb } from '../utils/localImageThumbs';
import { createMarkdownBlockRenderer } from '../utils/markdownBlocks';
import { normalizeMarkdownLocalPaths } from '../utils/markdownLocalPaths';
import { observeNearViewport, useNearViewport } from '../utils/viewportGate';
import { resolveLocalImagePath } from '../../shared/imagePath';
import { executableLinkLabel } from '../utils/launchExecutableRequest';

const FILE_EXT_RE =
  /\.(?:tsx?|jsx?|mjs|cjs|json|css|scss|html?|md|mdx|py|cs|rs|go|java|cpp|c|h|hpp|yaml|yml|toml|sh|ps1|bat|sql|xml|svg|png|jpe?g|webp|gif|bmp|mp4|webm|mov|mkv|mp3|wav|ogg|flac|glb|gltf|fbx|obj|stl|vrm|blend|txt|log|env|config|lock|shader|hlsl|unity|prefab|asset|mat|asmdef|exe)(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)?$/i;

function looksLikeFilePath(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 260 || /[\r\n]/.test(s)) return false;
  if (/^https?:\/\//i.test(s)) return false;
  if (/[|;&<>]/.test(s)) return false;
  // Never treat UNC paths (`\\host\share`), root-relative (`/etc/passwd`), or collapsed leading-backslash
  // paths (`\host\share` after CommonMark unescapes `\\`) as local project files.
  if (/^[\\/]/.test(s)) return false;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return FILE_EXT_RE.test(s);
  if ((s.includes('/') || s.includes('\\')) && FILE_EXT_RE.test(s)) {
    if (/^(?:git|npm|npx|node|python|cd|ls|dir|cp|mv|rm|cat|echo|code|claude|agy)\s/i.test(s)) {
      return false;
    }
    return true;
  }
  if (/^[A-Za-z0-9._-]+$/.test(s) && FILE_EXT_RE.test(s)) return true;
  return false;
}

function escapeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function normalizeLocalHref(raw: string): string {
  const s = (raw || '').trim();
  if (/^file:/i.test(s)) {
    const resolved = resolveLocalImagePath(s);
    if (resolved) return resolved;
  }
  const stripped = s
    .replace(/^file:\/\/(?:localhost)?/i, '')
    .replace(/^\/([a-zA-Z]:)/, '$1');
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

function isLocalFileHref(raw: string): boolean {
  const s = (raw || '').trim();
  if (!s) return false;
  if (/^file:\/\//i.test(s)) return !isNetworkPathUrl(s);
  if (/^\/[a-zA-Z]:[\\/]/.test(s)) return true;
  if (/^[\\/]/.test(s)) return false;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  if (/^(?:https?:|data:|mailto:|tel:|#)/i.test(s)) return false;
  return looksLikeFilePath(s);
}

const INLINE_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg|avif|ico)$/i;

/** True for local image destinations in `![alt](dest)`, including bare filenames with spaces (`<shot (1).png>`). */
function isLocalImageHref(raw: string): boolean {
  const s = (raw || '').trim();
  if (!s || s.length > 260 || /[\r\n]/.test(s)) return false;
  if (isLocalFileHref(s)) return true;
  if (isNetworkPathUrl(s) || /^[\\/]/.test(s)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) || s.startsWith('#')) return false;
  if (/[|;&<>]/.test(s)) return false;
  return INLINE_IMAGE_EXT_RE.test(s);
}

/** `Saved/shots`, `./shots/`, `assets\ui`: a relative path with no URL scheme and no file extension. */
function looksLikeRelativeFolder(raw: string): boolean {
  const s = (raw || '').trim();
  if (!s || s.length > 260 || /[\r\n|;&<>"*?]/.test(s)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) || s.startsWith('#') || s.startsWith('//')) return false;
  const last = s.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  if (!last || last === '.' || last === '..') return false;
  return /[\\/]$/.test(s) || !/\.[A-Za-z0-9]{1,8}$/.test(last);
}

function toLocalImgSrc(raw: string): string {
  const s = (raw || '').trim();
  if (/^file:/i.test(s)) {
    const resolved = resolveLocalImagePath(s);
    if (resolved) return localFileUrl(resolved) || s;
    return s.replace(/ /g, '%20');
  }
  const driveStripped = s.replace(/^\/([a-zA-Z]:[\\/])/, '$1');
  if (/^[a-zA-Z]:[\\/]/.test(driveStripped)) {
    return localFileUrl(driveStripped) || `file:///${driveStripped.replace(/\\/g, '/').replace(/ /g, '%20')}`;
  }
  return s;
}

const renderer = new Renderer();

renderer.code = ({ text, lang }) => {
  const displayLang = normalizeLang(lang) || (lang || '').trim() || 'text';
  const highlighted = highlightCode(text || '', lang);
  const encodedRaw = encodeURIComponent(text || '');
  return `<div class="code-block-wrap">
  <div class="code-block-header">
    <span class="code-block-lang">${escapeAttr(displayLang)}</span>
    <button type="button" class="code-copy-btn" data-copy-code="${encodedRaw}">Copy</button>
  </div>
  <pre><code>${highlighted}</code></pre>
</div>`;
};

renderer.codespan = ({ text }) => {
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  if (looksLikeFilePath(text)) {
    // Local .exe: show just the file name (the Yes/No launch dialog shows the full path).
    const exeLabel = executableLinkLabel(text);
    const shown = exeLabel
      ? exeLabel.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      : escaped;
    return `<code class="md-file-ref" data-file-path="${escapeAttr(text.trim())}" title="${exeLabel ? 'Launch' : 'Open or view diff for'} ${escapeAttr(text.trim())}">${shown}</code>`;
  }
  return `<code>${escaped}</code>`;
};

renderer.image = function ({ href, title, text }) {
  const safeHref = (href || '').trim();
  const altText = escapeAttr(text || '');
  if (isLocalImageHref(safeHref)) {
    const cleanPath = normalizeLocalHref(safeHref);
    const imgSrc = toLocalImgSrc(safeHref);
    const tip = escapeAttr(title || text || `Click to preview ${cleanPath}`);
    return `<img src="${escapeAttr(imgSrc)}" alt="${altText}" title="${tip}" loading="lazy" decoding="async" tabindex="0" role="button" class="md-inline-img md-clickable-img" data-file-path="${escapeAttr(cleanPath)}" />`;
  }
  const tip = title || text;
  const titleAttr = tip ? ` title="${escapeAttr(tip)}"` : '';
  return `<img src="${escapeAttr(safeHref)}" alt="${altText}"${titleAttr} loading="lazy" decoding="async" tabindex="0" role="button" class="md-inline-img md-clickable-img" />`;
};

renderer.link = function ({ href, title, text, tokens }) {
  const safeHref = (href || '').trim();
  const innerHtml =
    tokens && tokens.length > 0 && this.parser
      ? this.parser.parseInline(tokens)
      : text;
  if (isLocalFileHref(safeHref)) {
    const cleanPath = normalizeLocalHref(safeHref);
    return `<a href="#" class="md-file-link" data-file-path="${escapeAttr(cleanPath)}" title="${escapeAttr(title || cleanPath)}">${innerHtml}</a>`;
  }
  if (looksLikeRelativeFolder(safeHref)) {
    const cleanPath = normalizeLocalHref(safeHref).replace(/[\\/]+$/, '');
    return `<a href="#" class="md-dir-link" data-dir-path="${escapeAttr(cleanPath)}" title="${escapeAttr(title || cleanPath)}">${innerHtml}</a>`;
  }
  const titleAttr = title ? ` title="${escapeAttr(title)}"` : '';
  return `<a href="${escapeAttr(safeHref)}" target="_blank" rel="noreferrer"${titleAttr}>${innerHtml}</a>`;
};

marked.setOptions({
  breaks: true,
  gfm: true,
  renderer,
});

const IMAGE_LINK_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;
const THUMBNAILABLE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const MAX_GRID_IMAGES = 24;

// Short-lived renderer LRU caches for directory listing & local path resolution so remounting or
// switching between long chats doesn't re-hit main process IPC for unchanged folders/paths.
const IPC_CACHE_TTL_MS = 30_000;
const IPC_CACHE_MAX = 256;

interface TimedEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

function lruGet<T>(map: Map<string, TimedEntry<T>>, key: string): T | undefined {
  const hit = map.get(key);
  if (!hit) return undefined;
  if (Date.now() > hit.expiresAt) {
    map.delete(key);
    return undefined;
  }
  map.delete(key);
  map.set(key, hit);
  return hit.value;
}

function lruSet<T>(map: Map<string, TimedEntry<T>>, key: string, value: T): void {
  map.delete(key);
  map.set(key, { value, expiresAt: Date.now() + IPC_CACHE_TTL_MS });
  if (map.size > IPC_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

interface DirImagesResult {
  readonly images: string[];
  readonly total: number;
}

const dirImagesCache = new Map<string, TimedEntry<DirImagesResult>>();
const dirImagesInflight = new Map<string, Promise<DirImagesResult>>();

function peekDirImages(projectRoot: string, rel: string): DirImagesResult | undefined {
  return lruGet(dirImagesCache, `${projectRoot.toLowerCase()}|${rel.toLowerCase()}`);
}

function fetchDirImages(projectRoot: string, rel: string): Promise<DirImagesResult> {
  const key = `${projectRoot.toLowerCase()}|${rel.toLowerCase()}`;
  const cached = lruGet(dirImagesCache, key);
  if (cached) return Promise.resolve(cached);
  const pending = dirImagesInflight.get(key);
  if (pending) return pending;
  const api = typeof window !== 'undefined' ? window.commandDeck?.listProjectDir : undefined;
  if (!api) return Promise.resolve({ images: [], total: 0 });
  const job = api(projectRoot, rel, true)
    .then((entries) => {
      const imgs = entries
        .filter((e) => !e.isDirectory && IMAGE_LINK_EXT_RE.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
        .map((e) => e.absPath);
      const res: DirImagesResult = { images: imgs.slice(0, MAX_GRID_IMAGES), total: imgs.length };
      lruSet(dirImagesCache, key, res);
      return res;
    })
    .catch(() => ({ images: [], total: 0 }));
  dirImagesInflight.set(key, job);
  void job.finally(() => dirImagesInflight.delete(key));
  return job;
}

const resolvePathsCache = new Map<string, TimedEntry<(string | null)[]>>();
const resolvePathsInflight = new Map<string, Promise<(string | null)[]>>();

function resolvePathsKey(paths: string[], roots: string[], hints: string[]): string {
  return `${roots.join('\0')}\x01${hints.join('\0')}\x01${paths.join('\0')}`;
}

function peekResolvedPaths(paths: string[], roots: string[], hints: string[]): (string | null)[] | undefined {
  return lruGet(resolvePathsCache, resolvePathsKey(paths, roots, hints));
}

function fetchResolvedPaths(
  paths: string[],
  roots: string[],
  hints: string[]
): Promise<(string | null)[]> {
  const key = resolvePathsKey(paths, roots, hints);
  const cached = lruGet(resolvePathsCache, key);
  if (cached) return Promise.resolve(cached);
  const pending = resolvePathsInflight.get(key);
  if (pending) return pending;
  const api = typeof window !== 'undefined' ? window.commandDeck?.resolveLocalPaths : undefined;
  if (!api) return Promise.resolve(paths.map(() => null));
  const job = api(paths, roots, hints)
    .then((res) => {
      lruSet(resolvePathsCache, key, res);
      return res;
    })
    .catch(() => paths.map(() => null));
  resolvePathsInflight.set(key, job);
  void job.finally(() => resolvePathsInflight.delete(key));
  return job;
}

const inlineResolvedCache = new Map<string, TimedEntry<string>>();
const inlineDataUrlCache = new Map<string, TimedEntry<string>>();
const INLINE_DATA_URL_CACHE_MAX = 64;

function inlineResolvedKey(fp: string, baseDir?: string, projectRoot?: string): string {
  return `${(baseDir || '').toLowerCase()}|${(projectRoot || '').toLowerCase()}|${fp.toLowerCase()}`;
}

function peekInlineResolved(fp: string, baseDir?: string, projectRoot?: string): string | undefined {
  return lruGet(inlineResolvedCache, inlineResolvedKey(fp, baseDir, projectRoot));
}

function rememberInlineResolved(fp: string, baseDir: string | undefined, projectRoot: string | undefined, abs: string): void {
  lruSet(inlineResolvedCache, inlineResolvedKey(fp, baseDir, projectRoot), abs);
}

function peekInlineDataUrl(absPath: string): string | undefined {
  return lruGet(inlineDataUrlCache, absPath.replace(/\\/g, '/').toLowerCase());
}

function rememberInlineDataUrl(absPath: string, dataUrl: string): void {
  const key = absPath.replace(/\\/g, '/').toLowerCase();
  inlineDataUrlCache.delete(key);
  inlineDataUrlCache.set(key, { value: dataUrl, expiresAt: Date.now() + IPC_CACHE_TTL_MS * 2 });
  if (inlineDataUrlCache.size > INLINE_DATA_URL_CACHE_MAX) {
    const oldest = inlineDataUrlCache.keys().next().value;
    if (oldest !== undefined) inlineDataUrlCache.delete(oldest);
  }
}

function unescapeAttr(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Canonical case-insensitive key for comparing local image paths across inline embeds, links, and attachments. */
export function normalizeComparableImagePath(raw: string, baseDir?: string): string {
  const abs = resolveImagePath(raw, baseDir);
  const base = abs || normalizeLocalHref(raw);
  return base.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
}

/** Local image paths already embedded inline as `<img data-file-path="...">` in rendered HTML. */
export function collectInlineImagePaths(html: string): string[] {
  if (!html || !html.includes('<img ') || !html.includes('data-file-path=')) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /<img\b[^>]*\bdata-file-path="([^"]+)"[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const p = unescapeAttr(m[1] || '').trim();
    if (!p) continue;
    const key = p.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/**
 * Extracts local image paths embedded inline via Markdown `![alt](path)` syntax, skipping fenced
 * code blocks and inline code spans. Uses `marked.lexer` directly (no DOM/DOMPurify dependency) so
 * it works identically in browser and Node tests and never duplicates full HTML rendering.
 */
export function extractInlineMarkdownImagePaths(markdown: string): string[] {
  if (!markdown || !markdown.includes('![')) return [];
  const normalized = normalizeMarkdownLocalPaths(markdown);
  const tokens = marked.lexer(normalized, { breaks: true, gfm: true });
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (list: readonly Token[] | undefined): void => {
    if (!list) return;
    for (const tok of list) {
      if (tok.type === 'code' || tok.type === 'codespan') continue;
      if (tok.type === 'image') {
        const href = ((tok as Tokens.Image).href || '').trim();
        if (href && isLocalImageHref(href)) {
          const clean = normalizeLocalHref(href);
          const key = clean.replace(/\\/g, '/').toLowerCase();
          if (clean && !seen.has(key)) {
            seen.add(key);
            out.push(clean);
          }
        }
      }
      const anyTok = tok as {
        tokens?: Token[];
        items?: Array<{ tokens?: Token[] }>;
        header?: Array<{ tokens?: Token[] }>;
        rows?: Array<Array<{ tokens?: Token[] }>>;
      };
      if (anyTok.tokens) visit(anyTok.tokens);
      if (anyTok.items) {
        for (const item of anyTok.items) visit(item.tokens);
      }
      if (anyTok.header) {
        for (const cell of anyTok.header) visit(cell.tokens);
      }
      if (anyTok.rows) {
        for (const row of anyTok.rows) {
          for (const cell of row) visit(cell.tokens);
        }
      }
    }
  };
  visit(tokens);
  return out;
}

/** Image files referenced as links or `code` paths (excluding images already embedded inline as `<img>`). */
export function collectLinkedImagePaths(html: string, baseDir?: string): string[] {
  if (!html || !html.includes('md-file-')) return [];
  const embedded = new Set<string>();
  for (const p of collectInlineImagePaths(html)) {
    embedded.add(p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase());
    embedded.add(normalizeComparableImagePath(p, baseDir));
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /<(?:a|code)\b[^>]*\bclass="(?:md-file-link|md-file-ref)"[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.length < MAX_GRID_IMAGES) {
    const attr = /\bdata-file-path="([^"]+)"/.exec(m[0]);
    const p = unescapeAttr(attr?.[1] || '').trim();
    if (!p || !IMAGE_LINK_EXT_RE.test(p)) continue;
    const rawKey = p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    const cmpKey = normalizeComparableImagePath(p, baseDir);
    if (embedded.has(rawKey) || embedded.has(cmpKey)) continue;
    if (seen.has(cmpKey)) continue;
    seen.add(cmpKey);
    out.push(p);
  }
  return out;
}

const MAX_GRID_FOLDERS = 4;

/** Folders a message links to: relative folder links, and absolute local links without an extension. */
export function collectLinkedFolders(html: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /<a\b[^>]*\bclass="(?:md-dir-link|md-file-link)"[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.length < MAX_GRID_FOLDERS) {
    const attr = /\bdata-(?:dir|file)-path="([^"]+)"/.exec(m[0]);
    const p = unescapeAttr(attr?.[1] || '').trim();
    const last = p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
    if (!p || (!/[\\/]$/.test(p) && !m[0].includes('md-dir-link') && /\.[A-Za-z0-9]{1,8}$/.test(last)) || /:\d+$/.test(p)) continue;
    const key = p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/**
 * Folders written as inline code with a trailing slash (`Docs/Reports/Pairs/`, `C:\Shots\`), as
 * Claude does when it says where it saved images; added after the linked folders, deduped.
 */
export function collectFolderMentions(content: string, linked: string[] = []): string[] {
  const out = [...linked].slice(0, MAX_GRID_FOLDERS);
  const seen = new Set(out.map((p) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()));
  for (const m of (content || '').matchAll(/`([^`\n]{2,260}[\\/])`/g)) {
    if (out.length >= MAX_GRID_FOLDERS) break;
    const s = m[1].trim();
    if (/^https?:/i.test(s) || /\s{2,}|[*|;&<>"]/.test(s)) continue;
    if (!/^[a-zA-Z]:[\\/]/.test(s) && !looksLikeRelativeFolder(s)) continue;
    const last = s.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
    if (!last) continue;
    const key = s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

const MAX_HINT_DIRS = 12;

/**
 * Folders a message mentions (`Saved\renders\`, links to folders, the folder part of
 * `Saved/shots/a.png`): a bare file name elsewhere in the same message is probably in one of them.
 */
export function collectHintDirs(content: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string) => {
    const d = dir.trim().replace(/[\\/]+$/, '');
    if (!d || d === '.' || out.length >= MAX_HINT_DIRS) return;
    const key = d.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(d);
  };
  const consider = (raw: string) => {
    const s = normalizeLocalHref(raw);
    if (!s || s.length > 260 || !/[\\/]/.test(s) || /^https?:/i.test(s)) return;
    if (looksLikeFilePath(s)) {
      const cut = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
      if (cut > 0) add(s.slice(0, cut));
    } else if (/^[a-zA-Z]:[\\/]/.test(s) || looksLikeRelativeFolder(s)) {
      const last = s.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
      if (!/\.[A-Za-z0-9]{1,8}$/.test(last) && !/\s{2,}|[`*]/.test(s)) add(s);
    }
  };
  const src = content || '';
  for (const m of src.matchAll(/`([^`\n]{2,260})`/g)) consider(m[1]);
  for (const m of src.matchAll(/\]\(<([^>\n]{2,260})>\)/g)) consider(m[1]);
  for (const m of src.matchAll(/\]\(([^)\s]{2,260})\)/g)) consider(m[1]);
  return out;
}

const isAbsLocal = (p: string) => /^[a-zA-Z]:[\\/]/.test(normalizeLocalHref(p));

/** Absolute Windows path for a link: as-is when absolute, else relative to `baseDir`. */
function resolveImagePath(p: string, baseDir?: string): string | null {
  const s = normalizeLocalHref(p);
  if (/^[a-zA-Z]:[\\/]/.test(s)) return s.replace(/\//g, '\\');
  if (!baseDir) return null;
  const rel = s.replace(/^\.[\\/]/, '').replace(/\//g, '\\');
  if (rel.split('\\').some((seg) => seg === '..')) return null;
  return `${baseDir.replace(/[\\/]+$/, '')}\\${rel}`;
}

/**
 * Inline images with a relative path (`![shot](Docs/shot.png)`) are relative to the session's folder,
 * not to the app: point their src there. `data-file-path` stays as written, for opening the file.
 */
export function resolveInlineImages(html: string, baseDir?: string): string {
  if (!baseDir) return html;
  return html.replace(
    /<img src="[^"]*"([^>]*\bdata-file-path="([^"]*)")/g,
    (tag, rest: string, attr: string) => {
      const abs = resolveImagePath(unescapeAttr(attr), baseDir);
      return abs ? `<img src="${escapeAttr(toLocalImgSrc(abs))}"${rest}` : tag;
    }
  );
}

/** Event the app listens for to open the before/after slider on two local image files. */
export const COMPARE_IMAGES_EVENT = 'chud:compare-images';
export interface CompareImagesDetail {
  before: string;
  after: string;
  label: string;
}

export interface ComparePair {
  before: string;
  after: string;
  /** Shared name without the suffix, e.g. `wing` for `wing_before.png` / `wing_after.png`. */
  label: string;
}

const PAIR_NAME_RE = /^(.*?)[ ._-]?(before|after)\.[a-z0-9]+$/i;

/**
 * Images that come as a before/after pair: same folder, same name apart from a `_before` / `_after`
 * suffix (also `-`, `.` or a space). Pairs keep the order of their first image.
 */
export function findComparePairs(paths: string[]): ComparePair[] {
  const groups = new Map<string, { before?: string; after?: string; label: string; order: number }>();
  paths.forEach((p, i) => {
    const slash = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    const m = PAIR_NAME_RE.exec(p.slice(slash + 1));
    if (!m) return;
    const key = `${p.slice(0, slash + 1).replace(/\\/g, '/').toLowerCase()}|${m[1].toLowerCase()}`;
    const g = groups.get(key) || { label: m[1] || 'image', order: i };
    const side = m[2].toLowerCase() as 'before' | 'after';
    if (!g[side]) g[side] = p;
    groups.set(key, g);
  });
  return [...groups.values()]
    .filter((g) => g.before && g.after)
    .sort((a, b) => a.order - b.order)
    .map((g) => ({ before: g.before!, after: g.after!, label: g.label }));
}

const INLINE_IMG_TAG_RE = /<img\b[^>]*\bdata-file-path="([^"]+)"[^>]*>/g;

/** Whether `index` falls between an opening `<tag` and its closing tag. */
function insideTag(html: string, index: number, tag: string): boolean {
  const open = Math.max(html.lastIndexOf(`<${tag} `, index), html.lastIndexOf(`<${tag}>`, index));
  return open !== -1 && open > html.lastIndexOf(`</${tag}>`, index);
}

/**
 * Before/after pairs among the images embedded in a message's text: the first of the two gives way to
 * an empty slot for the compare tile and the other is removed, so each picture still shows once.
 * Images inside a link or a table stay as written, as do names in `skip` (files that wouldn't load).
 */
export function slotInlineComparePairs(
  html: string,
  skip: ReadonlySet<string> = new Set()
): { html: string; pairs: ComparePair[] } {
  if (!html.includes('data-file-path=')) return { html, pairs: [] };
  const tags = [...html.matchAll(INLINE_IMG_TAG_RE)]
    .filter((m) => !insideTag(html, m.index, 'a') && !insideTag(html, m.index, 'table'))
    .map((m) => ({ start: m.index, end: m.index + m[0].length, path: unescapeAttr(m[1]) }));
  const pairs = findComparePairs(tags.map((t) => t.path).filter((p) => !skip.has(p)));
  if (pairs.length === 0) return { html, pairs };

  const edits: { start: number; end: number; text: string }[] = [];
  pairs.forEach((pair, i) => {
    const before = tags.find((t) => t.path === pair.before)!;
    const after = tags.find((t) => t.path === pair.after)!;
    const [first, second] = before.start < after.start ? [before, after] : [after, before];
    edits.push({ ...first, text: `<span class="md-compare-slot" data-compare-slot="${i}" data-find-skip></span>` });
    edits.push({ ...second, text: '' });
  });
  let out = html;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  // What the removed picture leaves behind: a dangling line break, or a paragraph with nothing in it.
  out = out.replace(/(?:<br\s*\/?>\s*)+<\/p>/g, '</p>').replace(/<p>(?:\s|<br\s*\/?>)*<\/p>\n?/g, '');
  return { html: out, pairs };
}

/**
 * For `x_before.png` named without its `x_after.png` (or the reverse): the path the other half would
 * have, next to it with the same extension and letter case. Halves already paired are skipped.
 */
export function pairPartnerPaths(paths: string[]): string[] {
  const paired = new Set(findComparePairs(paths).flatMap((p) => [p.before, p.after]));
  const have = new Set(paths.map((p) => p.replace(/\\/g, '/').toLowerCase()));
  const out: string[] = [];
  for (const p of paths) {
    if (paired.has(p)) continue;
    const slash = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    const base = p.slice(slash + 1);
    const m = PAIR_NAME_RE.exec(base);
    if (!m) continue;
    const word = m[2];
    const other = word.toLowerCase() === 'before' ? 'after' : 'before';
    const swapped =
      word === word.toUpperCase() ? other.toUpperCase() : word[0] === word[0].toUpperCase() ? other[0].toUpperCase() + other.slice(1) : other;
    const at = base.lastIndexOf('.') - word.length; // the word sits right before the extension
    const partner = p.slice(0, slash + 1) + base.slice(0, at) + swapped + base.slice(at + word.length);
    const key = partner.replace(/\\/g, '/').toLowerCase();
    if (have.has(key)) continue;
    have.add(key);
    out.push(partner);
  }
  return out;
}

/** Main process's data URL of the original, for when the browser can't load the file URL. */
function useDataUrlFallback(absPath: string, onFailed: (absPath: string) => void) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const triedFallback = useRef(false);
  useEffect(() => {
    setDataUrl(null);
    triedFallback.current = false;
  }, [absPath]);
  const onError = () => {
    if (triedFallback.current || !window.commandDeck?.loadLocalImage) {
      onFailed(absPath);
      return;
    }
    triedFallback.current = true;
    void window.commandDeck
      .loadLocalImage(absPath)
      .then((url) => (url ? setDataUrl(url) : onFailed(absPath)))
      .catch(() => onFailed(absPath));
  };
  return { dataUrl, onError };
}

/**
 * Local image as a grid tile: a copy sized for the tile (see useLocalImageThumb), then the
 * original's data URL from the main process. Nothing is drawn while the copy is looked up.
 */
const LocalImg: React.FC<{
  absPath: string;
  className?: string;
  style?: React.CSSProperties;
  onFailed: (absPath: string) => void;
}> = ({ absPath, className, style, onFailed }) => {
  const thumb = useLocalImageThumb(absPath, 'tile');
  const { dataUrl, onError } = useDataUrlFallback(absPath, onFailed);
  const src = dataUrl || (thumb === null ? toLocalImgSrc(absPath) : thumb);
  if (!src) return null;
  return (
    <img
      src={src}
      alt={absPath.split(/[\\/]/).pop() || absPath}
      loading="lazy"
      decoding="async"
      draggable={false}
      className={className}
      style={style}
      onError={onError}
    />
  );
};

/** One tile for a before/after pair: left half before, right half after; click opens the slider. */
const ComparePairTile: React.FC<{ pair: ComparePair; onFailed: (absPath: string) => void }> = ({ pair, onFailed }) => (
  <button
    type="button"
    onClick={() =>
      window.dispatchEvent(
        new CustomEvent<CompareImagesDetail>(COMPARE_IMAGES_EVENT, {
          detail: { before: pair.before, after: pair.after, label: pair.label },
        })
      )
    }
    title={`Compare before / after\n${pair.before}\n${pair.after}`}
    className="group relative aspect-[4/3] rounded-lg overflow-hidden border border-white/[0.1] bg-black/30 hover:border-white/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
  >
    <LocalImg absPath={pair.before} onFailed={onFailed} className="absolute inset-0 w-full h-full object-cover" />
    <LocalImg
      absPath={pair.after}
      onFailed={onFailed}
      className="absolute inset-0 w-full h-full object-cover"
      style={{ clipPath: 'inset(0 0 0 50%)' }}
    />
    <span className="absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 bg-white/80 shadow-[0_0_6px_rgba(0,0,0,0.6)]" />
    <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-black/70 border border-white/40 p-1 text-white">
      <MoveHorizontal className="w-3.5 h-3.5" />
    </span>
    <span className="absolute top-1 left-1 rounded bg-black/60 px-1 text-[10px] uppercase tracking-wide text-slate-200">Before</span>
    <span className="absolute top-1 right-1 rounded bg-black/60 px-1 text-[10px] uppercase tracking-wide text-brand-200">After</span>
    <span className="absolute inset-x-0 bottom-0 px-2 py-1 text-[11px] text-slate-100 bg-gradient-to-t from-black/80 to-transparent truncate text-left">
      {pair.label} · click to compare
    </span>
  </button>
);

/** Thumbnails for a list of local images: before/after pairs become one compare tile each. */
const ImageTiles: React.FC<{
  paths: string[];
  onZoomImage: (src: string, caption?: string, filePath?: string) => void;
  onFailed: (absPath: string) => void;
}> = ({ paths, onZoomImage, onFailed }) => {
  const pairs = useMemo(() => findComparePairs(paths), [paths]);
  const paired = new Set(pairs.flatMap((p) => [p.before, p.after]));
  return (
    <>
      {pairs.map((pair) => (
        <ComparePairTile key={`${pair.before}|${pair.after}`} pair={pair} onFailed={onFailed} />
      ))}
      {paths
        .filter((p) => !paired.has(p))
        .map((p) => (
          <ImageLinkTile key={p} absPath={p} onZoomImage={onZoomImage} onFailed={onFailed} />
        ))}
    </>
  );
};

/**
 * A compare tile standing where an inline pair was written. The files are looked up like other image
 * links; `onMissing` hands back a name that leads nowhere, and its pair returns to plain images.
 */
const InlineComparePair: React.FC<{
  pair: ComparePair;
  baseDir?: string;
  projectRoot?: string;
  hintDirs: readonly string[];
  onMissing: (path: string) => void;
}> = ({ pair, baseDir, projectRoot, hintDirs, onMissing }) => {
  const [files, setFiles] = useState<ComparePair | null>(null);
  useEffect(() => {
    let active = true;
    const roots = [baseDir, projectRoot].filter((x): x is string => Boolean(x));
    const written = [pair.before, pair.after];
    const direct = written.map((p) => (isAbsLocal(p) ? resolveImagePath(p, baseDir) : null));
    const lookup =
      roots.length && typeof window.commandDeck?.resolveLocalPaths === 'function'
        ? fetchResolvedPaths(written, roots, [...hintDirs])
        : Promise.resolve(written.map((p) => resolveImagePath(p, baseDir)));
    void lookup.then((found) => {
      if (!active) return;
      const before = found[0] || direct[0];
      const after = found[1] || direct[1];
      if (before && after) setFiles({ ...pair, before, after });
      else onMissing(before ? pair.after : pair.before);
    });
    return () => {
      active = false;
    };
    // The paths stand in for `pair`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pair.before, pair.after, baseDir, projectRoot]);

  return (
    <span className="grid w-full max-w-[420px] my-1.5 whitespace-normal">
      {files ? (
        <ComparePairTile
          pair={files}
          onFailed={(abs) => onMissing(abs === files.before ? pair.before : pair.after)}
        />
      ) : (
        <span aria-hidden className="aspect-[4/3] rounded-lg bg-white/[0.04]" />
      )}
    </span>
  );
};

/** Grid column classes for a set of tiles (a pair counts as one tile). */
function gridCols(paths: string[]): string {
  const n = paths.length - findComparePairs(paths).length;
  return n === 1 ? 'grid-cols-1 max-w-[420px]' : n === 2 ? 'grid-cols-2 max-w-[640px]' : 'grid-cols-2 sm:grid-cols-3 max-w-[760px]';
}

const ImageLinkTile: React.FC<{
  absPath: string;
  onZoomImage: (src: string, caption?: string, filePath?: string) => void;
  onFailed: (absPath: string) => void;
}> = ({ absPath, onZoomImage, onFailed }) => {
  const thumb = useLocalImageThumb(absPath, 'tile');
  const { dataUrl, onError } = useDataUrlFallback(absPath, onFailed);
  const src = dataUrl || (thumb === null ? toLocalImgSrc(absPath) : thumb);
  const name = absPath.split(/[\\/]/).pop() || absPath;
  return (
    <button
      type="button"
      // The viewer gets the original, not the tile-sized copy
      onClick={() => onZoomImage(dataUrl || toLocalImgSrc(absPath), name, absPath)}
      data-gallery-item
      data-gallery-path={absPath}
      data-gallery-name={name}
      title={absPath}
      className="group relative aspect-[4/3] rounded-lg overflow-hidden border border-white/[0.1] bg-black/30 hover:border-white/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
    >
      {src && (
        <img
          src={src}
          alt={name}
          loading="lazy"
          decoding="async"
          draggable={false}
          className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
          onError={onError}
        />
      )}
      <span className="absolute inset-x-0 bottom-0 px-2 py-1 text-[11px] text-slate-100 bg-gradient-to-t from-black/80 to-transparent truncate text-left">
        {name}
      </span>
    </button>
  );
};

const FolderImageGrid: React.FC<{
  folder: string;
  baseDir?: string;
  projectRoot?: string;
  excludePaths?: readonly string[];
  onZoomImage: (src: string, caption?: string, filePath?: string) => void;
}> = ({ folder, baseDir, projectRoot, excludePaths, onZoomImage }) => {
  const lookup = useMemo(() => {
    const abs = resolveImagePath(folder, baseDir);
    if (!abs || !projectRoot) return null;
    const root = projectRoot.replace(/[\\/]+$/, '').replace(/\//g, '\\');
    const absN = abs.replace(/[\\/]+$/, '');
    if (absN.toLowerCase() !== root.toLowerCase() && !absN.toLowerCase().startsWith(`${root.toLowerCase()}\\`)) {
      return null; // only folders inside the project are listed
    }
    return { projectRoot, rel: absN.slice(root.length).replace(/^\\+/, '') };
  }, [folder, baseDir, projectRoot]);

  const initial = lookup ? peekDirImages(lookup.projectRoot, lookup.rel) : undefined;
  const gateRef = useRef<HTMLDivElement | null>(null);
  const nearViewport = useNearViewport(gateRef, Boolean(initial));
  const [images, setImages] = useState<string[] | null>(() => (initial ? initial.images : null));
  const [total, setTotal] = useState(() => (initial ? initial.total : 0));
  const [failed, setFailed] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (!lookup) {
      setImages([]);
      setTotal(0);
      return;
    }
    const hit = peekDirImages(lookup.projectRoot, lookup.rel);
    if (hit) {
      setTotal(hit.total);
      setImages(hit.images);
      return;
    }
    if (!nearViewport) return;
    let active = true;
    void fetchDirImages(lookup.projectRoot, lookup.rel).then((res) => {
      if (!active) return;
      setTotal(res.total);
      setImages(res.images);
    });
    return () => {
      active = false;
    };
  }, [lookup, nearViewport]);

  const excludeSet = useMemo(
    () => new Set((excludePaths || []).map((p) => p.replace(/\\/g, '/').toLowerCase())),
    [excludePaths]
  );
  const visible = useMemo(
    () => (images || []).filter((p) => !failed.has(p) && !excludeSet.has(p.replace(/\\/g, '/').toLowerCase())),
    [images, failed, excludeSet]
  );
  if (!lookup) return null;
  if (!nearViewport && images === null) {
    return <div ref={gateRef} aria-hidden className="h-px w-full pointer-events-none" />;
  }
  if (visible.length === 0) return null;
  const label = folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || folder;
  return (
    <div className="mt-2 mb-1">
      <div className="text-[11.5px] text-slate-400 mb-1.5" title={folder}>
        {label} · {total} image{total === 1 ? '' : 's'}
        {total > visible.length ? ` (showing ${visible.length})` : ''}
      </div>
      <div className={`grid gap-2 ${gridCols(visible)}`}>
        <ImageTiles paths={visible} onZoomImage={onZoomImage} onFailed={(fp) => setFailed((prev) => new Set(prev).add(fp))} />
      </div>
    </div>
  );
};

/** Clickable thumbnail grid for images a message links to (opens in the full-screen viewer). */
const ImageLinkGrid: React.FC<{
  paths: string[];
  baseDir?: string;
  projectRoot?: string;
  hintDirs: string[];
  excludePaths?: readonly string[];
  onZoomImage: (src: string, caption?: string, filePath?: string) => void;
}> = ({ paths, baseDir, projectRoot, hintDirs, excludePaths, onZoomImage }) => {
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  const pathsKey = paths.join('\n');
  const hintKey = hintDirs.join('\n');
  const roots = useMemo(
    () => [baseDir, projectRoot].filter((r): r is string => Boolean(r)),
    [baseDir, projectRoot]
  );
  const initialCached = useMemo(() => {
    const rel = pathsKey ? pathsKey.split('\n') : [];
    const hints = hintKey ? hintKey.split('\n') : [];
    if (rel.length === 0 || roots.length === 0) return undefined;
    const hit = peekResolvedPaths(rel, roots, hints);
    if (!hit) return undefined;
    const map: Record<string, string | null> = {};
    rel.forEach((p, i) => (map[p] = hit[i] ?? null));
    return map;
  }, [pathsKey, hintKey, roots]);

  const gateRef = useRef<HTMLDivElement | null>(null);
  const nearViewport = useNearViewport(gateRef, Boolean(initialCached));
  // Relative / bare names are looked up by the main process (folders this message mentions, then
  // the project including git-ignored folders); absolute paths show straight away.
  const [found, setFound] = useState<Record<string, string | null>>(() => initialCached || {});
  const mountedRunRef = useRef(false);

  useEffect(() => {
    // Absolute paths go too: one in a removed worktree is found again in the project
    const rel = pathsKey ? pathsKey.split('\n') : [];
    const hints = hintKey ? hintKey.split('\n') : [];
    if (rel.length === 0 || roots.length === 0 || !window.commandDeck?.resolveLocalPaths) {
      setFound({});
      return;
    }
    const cached = peekResolvedPaths(rel, roots, hints);
    if (cached) {
      const map: Record<string, string | null> = {};
      rel.forEach((p, i) => (map[p] = cached[i] ?? null));
      setFound(map);
      return;
    }
    if (!nearViewport) return;
    let active = true;
    const run = () => {
      void fetchResolvedPaths(rel, roots, hints)
        .then((res) => {
          if (!active) return;
          const map: Record<string, string | null> = {};
          rel.forEach((p, i) => (map[p] = res[i] ?? null));
          setFound(map);
        })
        .catch(() => {
          if (!active) return;
          const map: Record<string, string | null> = {};
          for (const p of rel) map[p] = resolveImagePath(p, baseDir);
          setFound(map);
        });
    };
    // First mount resolves immediately; subsequent updates on the same mounted message (live streaming)
    // wait briefly so rapidly changing partial paths don't spam filesystem walks.
    const isInitial = !mountedRunRef.current;
    mountedRunRef.current = true;
    const timer = isInitial ? null : window.setTimeout(run, 180);
    if (isInitial) run();
    return () => {
      active = false;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [pathsKey, baseDir, roots, hintKey, nearViewport]);

  const excludeSet = useMemo(
    () => new Set((excludePaths || []).map((p) => p.replace(/\\/g, '/').toLowerCase())),
    [excludePaths]
  );

  const resolved = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const p of paths) {
      const abs = found[p] || (isAbsLocal(p) ? resolveImagePath(p, baseDir) : null);
      if (!abs) continue;
      const key = abs.replace(/\\/g, '/').toLowerCase();
      if (excludeSet.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push(abs);
    }
    return out;
  }, [paths, baseDir, found, excludeSet]);

  // Only one half of a before/after pair named: show the other half too if it sits next to it.
  const [partners, setPartners] = useState<string[]>([]);
  const resolvedKey = resolved.join('\n');
  useEffect(() => {
    if (!nearViewport) return;
    const wanted = pairPartnerPaths(resolved);
    if (wanted.length === 0 || roots.length === 0 || !window.commandDeck?.resolveLocalPaths) {
      setPartners([]);
      return;
    }
    let active = true;
    void fetchResolvedPaths(wanted, roots, [])
      .then((res) => active && setPartners(res.filter((p): p is string => Boolean(p))))
      .catch(() => active && setPartners([]));
    return () => {
      active = false;
    };
    // resolvedKey stands in for resolved
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedKey, roots, nearViewport]);

  const visible = useMemo(() => {
    const seen = new Set(resolved.map((p) => p.replace(/\\/g, '/').toLowerCase()));
    const extra = partners.filter((p) => {
      const key = p.replace(/\\/g, '/').toLowerCase();
      return !seen.has(key) && !excludeSet.has(key);
    });
    return [...resolved, ...extra].filter((p) => !failed.has(p));
  }, [resolved, partners, failed, excludeSet]);

  if (!nearViewport && !initialCached) {
    return <div ref={gateRef} aria-hidden className="h-px w-full pointer-events-none" />;
  }
  if (visible.length === 0) return null;
  return (
    <div className={`mt-2 mb-1 grid gap-2 ${gridCols(visible)}`}>
      <ImageTiles paths={visible} onZoomImage={onZoomImage} onFailed={(fp) => setFailed((prev) => new Set(prev).add(fp))} />
    </div>
  );
};

interface Props {
  content: string;
  onOpenFilePath?: (filePath: string) => void;
  breaks?: boolean;
  /** When set, image files the text links to also show as a clickable thumbnail grid. */
  onZoomImage?: (src: string, caption?: string, filePath?: string) => void;
  /** Folder that relative image links are resolved against (the session's working folder). */
  baseDir?: string;
  /** Project folder: linked folders inside it also show their images. */
  projectRoot?: string;
}

/** Per-block HTML cache: while a reply streams only its last block is re-parsed (see markdownBlocks.ts). */
const markdownBlocks = createMarkdownBlockRenderer((raw, baseDir) =>
  sanitizeHtml(
    resolveInlineImages(
      raw.replace(/<table>([\s\S]*?)<\/table>/g, '<div class="md-table-wrap"><table>$1</table></div>'),
      baseDir || undefined
    )
  )
);

/** Renders chat Markdown to sanitized HTML with Windows backslash local paths preserved. */
export function renderMarkdownHtml(content: string, breaks = true, baseDir = ''): string {
  return markdownBlocks.render(normalizeMarkdownLocalPaths(content || ''), breaks, baseDir);
}

const MarkdownViewInner: React.FC<Props> = ({ content, onOpenFilePath, breaks = true, onZoomImage, baseDir, projectRoot }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [resolvedInlineMap, setResolvedInlineMap] = useState<Record<string, string>>({});
  const scopePrefix = `${baseDir || ''}\0${projectRoot || ''}\0`;

  const html = useMemo(() => renderMarkdownHtml(content, breaks, baseDir || ''), [content, breaks, baseDir]);
  const inlineImagePaths = useMemo(() => collectInlineImagePaths(html), [html]);

  // Swap local inline <img> tags to cached thumbnails, cached data URLs, or deferred pending
  // placeholders so Chromium never decodes full-res 4K screenshots in the chat stream and
  // streaming updates do not flicker already-resolved images; data-file-path stays original.
  // Inline before/after pairs become the compare tile (needs the viewer, so only where images open).
  const [missingPairImages, setMissingPairImages] = useState<ReadonlySet<string>>(() => new Set());
  const canCompare = Boolean(onZoomImage);
  const paired = useMemo(
    () => (canCompare ? slotInlineComparePairs(html, missingPairImages) : { html, pairs: [] as ComparePair[] }),
    [html, missingPairImages, canCompare]
  );

  const renderedHtml = useMemo(() => {
    const html = paired.html;
    if (!html.includes('<img ') || !html.includes('data-file-path=')) return html;
    return html.replace(
      /<img src="([^"]*)"([^>]*\bdata-file-path="([^"]*)")/g,
      (_tag, origSrc: string, rest: string, attr: string) => {
        const fp = unescapeAttr(attr);
        const abs =
          resolvedInlineMap[`${scopePrefix}${fp}`] ||
          peekInlineResolved(fp, baseDir, projectRoot) ||
          resolveImagePath(fp, baseDir);
        if (!abs) {
          return `<img data-thumb-pending="1" data-orig-src="${origSrc}"${rest}`;
        }
        const resolvedAttr = ` data-resolved-path="${escapeAttr(abs)}"`;
        const cachedData = peekInlineDataUrl(abs);
        if (cachedData) {
          return `<img src="${escapeAttr(cachedData)}" data-orig-src="${origSrc}"${resolvedAttr}${rest}`;
        }
        if (THUMBNAILABLE_EXT_RE.test(abs)) {
          const cached = peekLocalImageThumb(abs, 'inline');
          if (cached) {
            return `<img src="${escapeAttr(cached)}" data-thumb-revalidate="1" data-orig-src="${origSrc}"${resolvedAttr}${rest}`;
          }
          return `<img data-thumb-pending="1" data-orig-src="${origSrc}"${resolvedAttr}${rest}`;
        }
      return `<img src="${escapeAttr(toLocalImgSrc(abs))}" data-orig-src="${origSrc}"${resolvedAttr}${rest}`;
      }
    );
  }, [paired, baseDir, projectRoot, scopePrefix, resolvedInlineMap]);

  // The slots are part of the injected HTML, so find them again after every change to it.
  const [compareSlots, setCompareSlots] = useState<readonly HTMLElement[]>([]);
  useLayoutEffect(() => {
    const found = paired.pairs.length
      ? [...(containerRef.current?.querySelectorAll<HTMLElement>('[data-compare-slot]') ?? [])]
      : [];
    setCompareSlots((prev) => (prev.length === found.length && found.every((el, i) => el === prev[i]) ? prev : found));
  }, [renderedHtml, paired]);

  const hintDirs = useMemo(() => collectHintDirs(content), [content]);
  const lookupRef = useRef({ baseDir, projectRoot, hintDirs });
  lookupRef.current = { baseDir, projectRoot, hintDirs };

  /** Finds the file a relative link / bare name means; null when nothing matches (or no lookup). */
  const resolveLink = useCallback(async (fp: string): Promise<string | null> => {
    const { baseDir: b, projectRoot: r, hintDirs: h } = lookupRef.current;
    const roots = [b, r].filter((x): x is string => Boolean(x));
    if (roots.length === 0 || !window.commandDeck?.resolveLocalPaths) return null;
    try {
      const [abs] = await fetchResolvedPaths([fp], roots, h);
      return abs || null;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    const root = containerRef.current;
    if (!root || typeof window === 'undefined') return;
    let cancelled = false;
    const cleanups: (() => void)[] = [];

    const markUnavailable = (img: HTMLImageElement, labelPath?: string) => {
      if (cancelled || img.dataset.imgError === '1') return;
      delete img.dataset.thumbPending;
      delete img.dataset.thumbRevalidate;
      img.dataset.imgError = '1';
      if (img.nextElementSibling?.classList.contains('md-inline-img-fallback')) return;
      const alt = (img.getAttribute('alt') || '').trim();
      const name = labelPath ? labelPath.split(/[\\/]/).pop() || labelPath : '';
      const label = [alt, !alt ? name : ''].filter(Boolean).join('');
      const badge = document.createElement('span');
      badge.className = 'md-inline-img-fallback';
      badge.setAttribute('role', 'note');
      badge.setAttribute('data-thread-find-ignore', 'true');
      badge.textContent = label ? `Image unavailable · ${label}` : 'Image unavailable';
      if (labelPath) badge.title = labelPath;
      img.insertAdjacentElement('afterend', badge);
    };

    const allImgs = Array.from(root.querySelectorAll<HTMLImageElement>('img.md-inline-img'));
    for (const img of allImgs) {
      const fp = img.getAttribute('data-file-path');
      if (!fp) {
        const srcAttr = img.getAttribute('src');
        if (!srcAttr) {
          markUnavailable(img);
          continue;
        }
        const onRemoteError = () => markUnavailable(img);
        img.addEventListener('error', onRemoteError, { once: true });
        cleanups.push(() => img.removeEventListener('error', onRemoteError));
        if (img.complete && img.naturalWidth === 0) markUnavailable(img);
        continue;
      }

      const abs =
        img.getAttribute('data-resolved-path') ||
        peekInlineResolved(fp, baseDir, projectRoot) ||
        resolveImagePath(fp, baseDir);
      const origSrc = img.getAttribute('data-orig-src') || img.getAttribute('src') || '';

      const loadFallback = () => {
        if (cancelled || img.dataset.fallbackTried === '1') return;
        img.dataset.fallbackTried = '1';
        const loader = window.commandDeck?.loadLocalImage;
        void (async () => {
          let resolvedAbs = abs;
          let dataUrl: string | null = null;
          if (resolvedAbs && loader) {
            dataUrl = await loader(resolvedAbs).catch(() => null);
          }
          if (!dataUrl && !cancelled) {
            // Not where the path says (bare filename, subfolder hint, removed worktree): resolve safely
            const found = await resolveLink(fp);
            if (found && !cancelled) {
              resolvedAbs = found;
              rememberInlineResolved(fp, baseDir, projectRoot, found);
              img.dataset.resolvedPath = found;
              const mapKey = `${scopePrefix}${fp}`;
              setResolvedInlineMap((prev) => (prev[mapKey] === found ? prev : { ...prev, [mapKey]: found }));
              if (loader) {
                dataUrl = await loader(found).catch(() => null);
              } else {
                const fileUrl = localFileUrl(found);
                if (fileUrl) {
                  delete img.dataset.thumbPending;
                  delete img.dataset.thumbRevalidate;
                  img.src = fileUrl;
                  return;
                }
              }
            }
          }
          if (cancelled) return;
          if (dataUrl) {
            if (resolvedAbs) rememberInlineDataUrl(resolvedAbs, dataUrl);
            delete img.dataset.thumbPending;
            delete img.dataset.thumbRevalidate;
            img.src = dataUrl;
          } else {
            markUnavailable(img, fp);
          }
        })();
      };

      const onLoad = () => {
        if (cancelled) return;
        delete img.dataset.thumbPending;
        delete img.dataset.thumbRevalidate;
      };
      img.addEventListener('load', onLoad);
      img.addEventListener('error', loadFallback, { once: true });
      cleanups.push(() => {
        img.removeEventListener('load', onLoad);
        img.removeEventListener('error', loadFallback);
      });

      const needsThumb = img.dataset.thumbPending === '1' || img.dataset.thumbRevalidate === '1';
      if (needsThumb) {
        const unobserve = observeNearViewport(img, () => {
          if (cancelled) return;
          if (!abs) {
            loadFallback();
            return;
          }
          void fetchLocalImageThumb(abs, 'inline')
            .then((thumbUrl) => {
              if (cancelled) return;
              const nextSrc = thumbUrl || origSrc;
              delete img.dataset.thumbPending;
              delete img.dataset.thumbRevalidate;
              if (nextSrc) {
                if (img.getAttribute('src') !== nextSrc) {
                  img.src = nextSrc;
                } else if (img.complete && img.naturalWidth === 0) {
                  loadFallback();
                }
              } else {
                loadFallback();
              }
            })
            .catch(() => {
              if (cancelled) return;
              delete img.dataset.thumbPending;
              delete img.dataset.thumbRevalidate;
              if (origSrc && !img.getAttribute('src')) img.src = origSrc;
              else loadFallback();
            });
        });
        cleanups.push(unobserve);
      } else if (!img.getAttribute('src') || (img.complete && img.naturalWidth === 0)) {
        loadFallback();
      }
    }

    return () => {
      cancelled = true;
      for (const fn of cleanups) fn();
    };
  }, [renderedHtml, baseDir, projectRoot, resolveLink]);

  const openInlineImage = useCallback(
    (imgEl: HTMLImageElement) => {
      if (!onZoomImage || imgEl.dataset.imgError === '1') return false;
      const fp = imgEl.getAttribute('data-file-path');
      if (fp) {
        const knownAbs =
          imgEl.getAttribute('data-resolved-path') ||
          peekInlineResolved(fp, baseDir, projectRoot) ||
          (isAbsLocal(fp) ? resolveImagePath(fp, baseDir) : null);
        const alt = (imgEl.getAttribute('alt') || '').trim();
        const openWithPath = (absPath: string) => {
          const caption = alt || absPath.split(/[\\/]/).pop() || fp;
          const original = localFileUrl(absPath) || imgEl.getAttribute('data-orig-src') || imgEl.currentSrc || imgEl.src;
          const loader = window.commandDeck?.loadLocalImage;
          if (loader) {
            void loader(absPath)
              .then((url) => onZoomImage(url || original, caption, absPath))
              .catch(() => onZoomImage(original, caption, absPath));
          } else {
            onZoomImage(original, caption, absPath);
          }
        };
        if (knownAbs) {
          openWithPath(knownAbs);
        } else {
          void resolveLink(fp).then((found) => openWithPath(found || resolveImagePath(fp, baseDir) || fp));
        }
        return true;
      }
      const remoteSrc = imgEl.currentSrc || imgEl.getAttribute('src') || '';
      if (remoteSrc) {
        onZoomImage(remoteSrc, imgEl.getAttribute('alt')?.trim() || undefined);
        return true;
      }
      return false;
    },
    [onZoomImage, baseDir, projectRoot, resolveLink]
  );

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const copyBtn = target.closest<HTMLButtonElement>('button[data-copy-code]');
      if (copyBtn) {
        e.preventDefault();
        e.stopPropagation();
        const encoded = copyBtn.getAttribute('data-copy-code') || '';
        try {
          const decoded = decodeURIComponent(encoded);
          void navigator.clipboard.writeText(decoded);
          copyBtn.textContent = 'Copied!';
          copyBtn.classList.add('copied');
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
            copyBtn.classList.remove('copied');
          }, 1500);
        } catch {
          // ignore
        }
        return;
      }

      // If an image/text is explicitly wrapped in an external https:// link, follow the external link
      const anchor = target.closest<HTMLAnchorElement>('a[href]');
      if (anchor) {
        const href = (anchor.getAttribute('href') || '').trim();
        if (/^https?:\/\//i.test(href)) {
          e.preventDefault();
          e.stopPropagation();
          void window.commandDeck.openExternalUrl(href);
          return;
        }
      }

      const dirEl = target.closest<HTMLElement>('a.md-dir-link');
      if (dirEl) {
        e.preventDefault();
        e.stopPropagation();
        const dir = dirEl.getAttribute('data-dir-path');
        if (dir && onOpenFilePath) onOpenFilePath(resolveImagePath(dir, baseDir) || dir);
        return;
      }

      // Inline embedded images open the full-size lightbox preview when onZoomImage is available,
      // unless wrapped in a local link pointing to a different non-image file.
      const imgEl = target.closest<HTMLImageElement>('img.md-inline-img');
      if (imgEl && onZoomImage && imgEl.dataset.imgError !== '1') {
        const parentFileLink = imgEl.closest<HTMLElement>('a.md-file-link[data-file-path]');
        const linkPath = parentFileLink?.getAttribute('data-file-path') || '';
        const wrapsDifferentNonImage = Boolean(linkPath && !INLINE_IMAGE_EXT_RE.test(linkPath));
        if (!wrapsDifferentNonImage && openInlineImage(imgEl)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }

      const fileEl = target.closest<HTMLElement>('[data-file-path]');
      if (fileEl && onOpenFilePath) {
        e.preventDefault();
        e.stopPropagation();
        const fp = fileEl.getAttribute('data-file-path');
        if (!fp) return;
        if (isAbsLocal(fp)) {
          onOpenFilePath(fp);
          return;
        }
        // Relative / bare name: find the real file first (it may sit in a folder this message names,
        // or in a git-ignored folder); keep any :line / #L suffix for the viewer.
        const suffix = /(?:#L\d+(?:-L\d+)?|:\d+(?::\d+)?)$/i.exec(fp)?.[0] || '';
        void resolveLink(fp).then((abs) => onOpenFilePath(abs ? `${abs}${suffix}` : fp));
      }
    },
    [onOpenFilePath, onZoomImage, openInlineImage, resolveLink, baseDir]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const target = e.target as HTMLElement | null;
      if (!target || target.tagName !== 'IMG' || !target.classList.contains('md-inline-img')) return;
      const imgEl = target as HTMLImageElement;
      if (openInlineImage(imgEl)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    [openInlineImage]
  );

  // Keyed on whether a zoom handler exists (not its identity): callers often pass fresh closures
  const hasZoom = Boolean(onZoomImage);
  const linkedImages = useMemo(
    () => (hasZoom ? collectLinkedImagePaths(html, baseDir) : []),
    [html, baseDir, hasZoom]
  );
  const linkedFolders = useMemo(
    () => (hasZoom && projectRoot ? collectFolderMentions(content, collectLinkedFolders(html)) : []),
    [html, content, hasZoom, projectRoot]
  );
  const excludedGalleryPaths = useMemo(() => {
    if (inlineImagePaths.length === 0) return undefined;
    const out: string[] = [];
    for (const p of inlineImagePaths) {
      out.push(normalizeComparableImagePath(p, baseDir));
      const dyn = resolvedInlineMap[`${scopePrefix}${p}`] || peekInlineResolved(p, baseDir, projectRoot);
      if (dyn) out.push(dyn.replace(/\\/g, '/').toLowerCase());
    }
    return out;
  }, [inlineImagePaths, baseDir, projectRoot, scopePrefix, resolvedInlineMap]);

  const body = (
    <div
      ref={containerRef}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      className="md-body"
      dangerouslySetInnerHTML={{ __html: renderedHtml }}
    />
  );
  const compareTiles = compareSlots.map((slot) => {
    const pair = paired.pairs[Number(slot.dataset.compareSlot)];
    return (
      pair &&
      createPortal(
        <InlineComparePair
          pair={pair}
          baseDir={baseDir}
          projectRoot={projectRoot}
          hintDirs={hintDirs}
          onMissing={(path) => setMissingPairImages((prev) => new Set(prev).add(path))}
        />,
        slot,
        `${pair.before}|${pair.after}`
      )
    );
  });
  if (!onZoomImage) return body;
  return (
    <>
      {body}
      {compareTiles}
      {linkedImages.length > 0 && (
        <ImageLinkGrid
          paths={linkedImages}
          baseDir={baseDir}
          projectRoot={projectRoot}
          hintDirs={hintDirs}
          excludePaths={excludedGalleryPaths}
          onZoomImage={onZoomImage}
        />
      )}
      {linkedFolders.map((f) => (
        <FolderImageGrid
          key={f}
          folder={f}
          baseDir={baseDir}
          projectRoot={projectRoot}
          excludePaths={excludedGalleryPaths}
          onZoomImage={onZoomImage}
        />
      ))}
    </>
  );
};

/** Memoised: unchanged text segments skip re-rendering (and re-parsing) when the chat updates. */
export const MarkdownView = React.memo(MarkdownViewInner);
