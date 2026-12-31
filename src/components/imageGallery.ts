/**
 * Which images the viewer's previous / next arrows step through, grouped as T3 Code groups them
 * (pingdotgg/t3code, MIT, `markdownImageGallery.ts`): the images in the same message block or
 * attachment strip as the one that was opened. Containers carry `data-image-gallery`; images are
 * either `data-gallery-item` elements or pictures inside rendered Markdown.
 */

export interface GalleryItem {
  /** What the thumbnail shows. For an item with a filePath the viewer loads the original instead. */
  src: string;
  caption?: string;
  filePath?: string;
  /** Already attached to the message being written, so there is nothing to add to the chat. */
  fromComposer?: boolean;
}

export interface ImageGallery {
  items: GalleryItem[];
  index: number;
}

const ITEM_SELECTOR = '[data-gallery-item], .md-body img';

let lastClicked: Element | null = null;
if (typeof document !== 'undefined') {
  document.addEventListener(
    'click',
    (e) => {
      if (e.target instanceof Element) lastClicked = e.target;
    },
    true
  );
}

const normalizePath = (p: string) => p.replace(/^file:\/+/i, '').replace(/\\/g, '/').toLowerCase();

/** Same file, allowing one side to be the relative form written in Markdown. */
export function samePicturePath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const x = normalizePath(a).replace(/^\.\//, '');
  const y = normalizePath(b).replace(/^\.\//, '');
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/** Position of the opened image among the candidates, or -1 when it isn't one of them. */
export function galleryIndexOf(items: GalleryItem[], opened: { src: string; filePath?: string }): number {
  const byPath = items.findIndex((item) => samePicturePath(item.filePath, opened.filePath));
  return byPath >= 0 ? byPath : items.findIndex((item) => item.src === opened.src);
}

function readItem(el: Element): GalleryItem | null {
  const data = (el as HTMLElement).dataset;
  const img = el instanceof HTMLImageElement ? el : el.querySelector('img');
  if (data.imgError === '1') return null;
  // A linked thumbnail that goes somewhere other than a picture is not part of the gallery
  const href = el.closest('a')?.getAttribute('href');
  if (href && !/\.(png|jpe?g|gif|webp|bmp|svg)(\?|#|$)/i.test(href)) return null;
  const filePath = data.galleryPath || data.resolvedPath || data.filePath || undefined;
  const src = img ? img.currentSrc || img.getAttribute('src') || '' : '';
  if (!src && !filePath) return null;
  return {
    src,
    filePath,
    caption: data.galleryName || img?.getAttribute('alt')?.trim() || undefined,
    fromComposer: data.galleryComposer === 'true' || undefined,
  };
}

export function collectImageGallery(opened: { src: string; filePath?: string }): ImageGallery | undefined {
  if (typeof document === 'undefined') return undefined;
  // Keyboard activation has no click, so fall back to what is focused
  const origin = lastClicked?.isConnected ? lastClicked : document.activeElement;
  const scope = origin?.closest('[data-image-gallery]');
  if (!origin || !scope) return undefined;

  const items: GalleryItem[] = [];
  let clickedIndex = -1;
  for (const el of Array.from(scope.querySelectorAll(ITEM_SELECTOR))) {
    // A tile's own <img> also matches as a Markdown picture: the tile is the entry
    if (el.parentElement?.closest('[data-gallery-item]')) continue;
    const item = readItem(el);
    if (!item) continue;
    if (el === origin || el.contains(origin)) clickedIndex = items.length;
    items.push(item);
  }

  const clicked = items[clickedIndex];
  const agrees = clicked && (!clicked.filePath || !opened.filePath || samePicturePath(clicked.filePath, opened.filePath));
  const index = agrees ? clickedIndex : galleryIndexOf(items, opened);
  return index >= 0 && items.length > 1 ? { items, index } : undefined;
}
