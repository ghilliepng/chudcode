import { createContext } from 'react';
import type { SearchOccurrenceLocation } from '../utils/threadSearch';

/**
 * Marks the words Find in Thread matched, using the CSS Custom Highlight API: ranges are painted
 * over the text without touching the DOM, so React and the rendered Markdown are left alone.
 * The colours are `::highlight(find-match)` and `::highlight(find-active)` in index.css.
 */
export const FIND_MATCH_HIGHLIGHT = 'find-match';
export const FIND_ACTIVE_HIGHLIGHT = 'find-active';

/** What the current match is in, so a collapsed section holding it can open. */
export interface FindTarget extends SearchOccurrenceLocation {
  readonly messageId: string;
}

export const FindTargetContext = createContext<FindTarget | null>(null);

/** The source text behind each element that holds searchable message text. */
const unitSources = new WeakMap<Element, { source: string; kind: FindTarget['kind']; toolId?: string }>();

/**
 * Ref for an element whose text the search counts. Only text inside a `data-find-unit` element gets
 * highlighted; one without this ref repeats counted text and never holds the current match.
 */
export function findUnit(source: string, kind: FindTarget['kind'] = 'text', toolId?: string) {
  return (el: HTMLElement | null) => {
    if (!el) return;
    el.setAttribute('data-find-unit', '');
    unitSources.set(el, { source, kind, toolId });
  };
}

/** Labels and buttons the renderer adds around message text. */
const SKIP_SELECTOR = '.code-block-header, [data-find-skip]';
const BLOCK_SELECTOR = 'p, li, pre, div, td, th, h1, h2, h3, h4, h5, h6, blockquote';

/** Start offsets of the non-overlapping matches, the same way the search index counts them. */
export function matchOffsets(haystackLower: string, needleLower: string): number[] {
  const out: number[] = [];
  if (!needleLower) return out;
  for (let at = haystackLower.indexOf(needleLower); at !== -1; at = haystackLower.indexOf(needleLower, at + needleLower.length)) {
    out.push(at);
  }
  return out;
}

const lettersOnly = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Which on-screen match is the source's match number `wanted`. Markdown can make the two differ (bold
 * inside a word shows a match the source doesn't have; a link's address has one the screen doesn't),
 * so when the counts differ the words around the match decide instead of its position.
 */
export function pickRenderedMatch(
  source: string,
  rendered: string,
  renderedOffsets: readonly number[],
  needle: string,
  wanted: number
): number {
  const sourceOffsets = matchOffsets(source, needle);
  if (sourceOffsets.length === renderedOffsets.length || !renderedOffsets.length) {
    return Math.min(wanted, renderedOffsets.length - 1);
  }
  const at = sourceOffsets[Math.min(wanted, sourceOffsets.length - 1)];
  const before = lettersOnly(source.slice(0, at)).slice(-40);
  const after = lettersOnly(source.slice(at + needle.length)).slice(0, 40);
  let best = 0;
  let bestScore = -1;
  renderedOffsets.forEach((offset, i) => {
    const b = lettersOnly(rendered.slice(0, offset)).slice(-40);
    const a = lettersOnly(rendered.slice(offset + needle.length)).slice(0, 40);
    let score = 0;
    while (score < b.length && score < before.length && b[b.length - 1 - score] === before[before.length - 1 - score]) score++;
    for (let n = 0; n < a.length && a[n] === after[n]; n++) score++;
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  });
  return best;
}

/** A range for every match in the element's visible text, including ones split across bold, links or code colouring. */
function rangesIn(unit: Element, needleLower: string): { ranges: Range[]; offsets: number[]; text: string } {
  const walker = document.createTreeWalker(unit, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(SKIP_SELECTOR) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const nodes: { node: Text; start: number }[] = [];
  let text = '';
  let block: Element | null = null;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const parentBlock = node.parentElement?.closest(BLOCK_SELECTOR) ?? null;
    if (text && parentBlock !== block) text += '\u0000'; // never match across paragraphs
    block = parentBlock;
    const lower = node.data.toLowerCase();
    nodes.push({ node, start: text.length });
    // A few characters change length when lowercased; keep offsets true to the node.
    text += lower.length === node.data.length ? lower : node.data;
  }

  let i = 0;
  const locate = (offset: number) => {
    while (i + 1 < nodes.length && nodes[i + 1].start <= offset) i++;
    return { node: nodes[i].node, offset: offset - nodes[i].start };
  };
  const offsets = matchOffsets(text, needleLower);
  const ranges = offsets.map((at) => {
    const range = document.createRange();
    const start = locate(at);
    range.setStart(start.node, start.offset);
    const end = locate(at + needleLower.length - 1);
    range.setEnd(end.node, end.offset + 1);
    return range;
  });
  return { ranges, offsets, text };
}

export interface ThreadRanges {
  matches: Range[];
  active: Range | null;
}

/**
 * Every match under `root`, and which of them is current. `activeRoot` is the chat turn holding the
 * current match. Rendered text can differ from its Markdown source (a link's address is hidden, say),
 * so the position inside a piece is clamped to what is actually on screen.
 */
export function collectFindRanges(
  root: ParentNode,
  query: string,
  activeRoot: Element | null,
  target: FindTarget | null
): ThreadRanges {
  const needle = query.toLowerCase();
  const matches: Range[] = [];
  let active: Range | null = null;
  const part = target?.text.trim().toLowerCase() ?? '';
  for (const unit of root.querySelectorAll('[data-find-unit]')) {
    const { ranges, offsets, text } = rangesIn(unit, needle);
    matches.push(...ranges);
    if (active || !target || !ranges.length || !activeRoot?.contains(unit)) continue;
    const info = unitSources.get(unit);
    if (!info || info.kind !== target.kind || info.toolId !== target.toolId) continue;
    // Thinking pieces are merged into one block on screen, so the piece can start part way in.
    const source = info.source.toLowerCase();
    const at = source.indexOf(part);
    if (at === -1) continue;
    const index = matchOffsets(source.slice(0, at), needle).length + target.indexInPart;
    active = ranges[pickRenderedMatch(source, text, offsets, needle, index)];
  }
  return { matches, active };
}

const painted = new Map<object, ThreadRanges>();

function publish(): void {
  if (typeof CSS === 'undefined' || !CSS.highlights) return;
  const all = [...painted.values()];
  const matches = all.flatMap((r) => r.matches.filter((m) => m !== r.active));
  const active = all.flatMap((r) => (r.active ? [r.active] : []));
  CSS.highlights.set(FIND_MATCH_HIGHLIGHT, new Highlight(...matches));
  const current = new Highlight(...active);
  current.priority = 1;
  CSS.highlights.set(FIND_ACTIVE_HIGHLIGHT, current);
}

/** Highlight names are global, so each chat pane paints under its own key; null clears it. */
export function paintFindRanges(pane: object, ranges: ThreadRanges | null): void {
  if (ranges) painted.set(pane, ranges);
  else if (!painted.delete(pane)) return;
  publish();
}

/** Brings the current match itself into view, including inside a scrolling block of its own. */
export function revealFindRange(range: Range, scroller: HTMLElement): void {
  const element = range.startContainer.parentElement;
  if (!element) return;
  // Turns far off screen skip layout until something scrolls to them.
  if (!range.getBoundingClientRect().height) element.scrollIntoView({ block: 'center' });
  for (let box: HTMLElement | null = element; box && box !== scroller; box = box.parentElement) {
    if (box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY)) {
      const r = range.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      box.scrollTop += r.top + r.height / 2 - (b.top + b.height / 2);
    }
  }
  const rect = range.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  scroller.scrollBy({ top: rect.top + rect.height / 2 - (view.top + view.height / 2), behavior: 'smooth' });
}
