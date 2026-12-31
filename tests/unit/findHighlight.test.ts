import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchOffsets, pickRenderedMatch } from '../../src/components/findHighlight';
import { createThreadSearchIndex, locateSearchOccurrence, resolveThreadOccurrence } from '../../src/utils/threadSearch';
import type { ChatMessage } from '../../shared/types';

const reply = {
  id: 'a1',
  role: 'assistant',
  content: '',
  timestamp: 1,
  blocks: [
    { type: 'thinking', text: 'Search the files.' },
    { type: 'tool', toolId: 't1' },
    { type: 'text', text: 'One search, and a second SEARCH.' },
  ],
  tools: [{ id: 't1', name: 'Grep', summary: 'Grep search', status: 'success', startedAt: 1 }],
} as unknown as ChatMessage;

test('every counted occurrence resolves to its own place in the message', () => {
  const result = createThreadSearchIndex().search('s', [reply], 'search');
  const places = Array.from({ length: result.totalMatches }, (_, i) => {
    const at = locateSearchOccurrence(reply, 'Search', resolveThreadOccurrence(result, i)!.occurrenceInMessage)!;
    return `${at.kind}:${at.toolId ?? ''}:${at.indexInPart}`;
  });
  assert.deepEqual(places, ['thinking::0', 'tool:t1:0', 'text::0', 'text::1']);
  assert.equal(locateSearchOccurrence(reply, 'search', 4), null);
});

test('matches are counted like the index counts them, without overlaps', () => {
  assert.deepEqual(matchOffsets('aaaa', 'aa'), [0, 2]);
  assert.deepEqual(matchOffsets('nothing', 'x'), []);
  assert.deepEqual(matchOffsets('text', ''), []);
});

test('the current match stays on the right words when Markdown changes the on-screen count', () => {
  // "**sea**rch" shows a match the source doesn't contain.
  const source = 'the **sea**rch bar: a search here and a second search there';
  const shown = 'the search bar: a search here and a second search there';
  const offsets = matchOffsets(shown, 'search');
  assert.equal(pickRenderedMatch(source, shown, offsets, 'search', 0), 1);
  assert.equal(pickRenderedMatch(source, shown, offsets, 'search', 1), 2);
  // A link's address is counted but not shown: it lands on the link's own words.
  const linked = 'see [the search docs](https://example.com/search) and search again';
  const visible = 'see the search docs and search again';
  const found = matchOffsets(visible, 'search');
  assert.equal(pickRenderedMatch(linked, visible, found, 'search', 0), 0);
  assert.equal(pickRenderedMatch(linked, visible, found, 'search', 2), 1);
});
