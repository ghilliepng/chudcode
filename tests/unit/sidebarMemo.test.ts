// Streamed frames must not change the sidebar session list or the inspector's props identity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSidebarSessionsCache, stabilizeSidebarSessions } from '../../src/utils/sidebarSessions';
import { inspectorPropsEqual, type InspectorPanelProps } from '../../src/components/InspectorPanel';
import type { Session } from '../../shared/types';

function sess(id: string, extra: Record<string, unknown> = {}): Session {
  return {
    id,
    title: `Session ${id}`,
    status: 'idle',
    projectId: 'p1',
    provider: 'claude',
    model: 'm',
    createdAt: 1,
    updatedAt: 1,
    messages: [{ id: 'u1', role: 'user', content: 'hi', timestamp: 100 }],
    totalUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ...extra,
  } as unknown as Session;
}

test('streamed frames keep the sidebar list identical; visible changes do not', () => {
  const cache = createSidebarSessionsCache();
  const a0 = sess('a');
  const b0 = sess('b');
  const first = stabilizeSidebarSessions(cache, [a0, b0]);

  // 200 streamed frames: new session objects, growing assistant message, new updatedAt / usage
  let list = first;
  for (let i = 0; i < 200; i++) {
    const a = sess('a', {
      updatedAt: 10 + i,
      status: 'running',
      messages: [
        { id: 'u1', role: 'user', content: 'hi', timestamp: 100 },
        { id: 'm1', role: 'assistant', content: 'x'.repeat(i), timestamp: 101 },
      ],
      totalUsage: { inputTokens: i, outputTokens: i, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    list = stabilizeSidebarSessions(cache, [a, sess('b')]);
  }
  // 'a' went idle -> running once, so the list changed at frame 0 and then stayed put
  const runningList = list;
  for (let i = 0; i < 50; i++) {
    const a = sess('a', { status: 'running', updatedAt: 999 + i, messages: [{ id: 'u1', role: 'user', content: 'hi', timestamp: 100 }] });
    assert.equal(stabilizeSidebarSessions(cache, [a, sess('b')]), runningList);
  }
  assert.notEqual(runningList, first);
  assert.equal(runningList[1], b0, 'untouched session keeps its object');

  // a rename, a new user prompt (changes the sort key) and a removal each produce a new list
  const renamed = stabilizeSidebarSessions(cache, [sess('a', { status: 'running', title: 'New' }), sess('b')]);
  assert.notEqual(renamed, runningList);
  const prompted = stabilizeSidebarSessions(cache, [
    sess('a', {
      status: 'running',
      title: 'New',
      messages: [{ id: 'u2', role: 'user', content: 'again', timestamp: 500 }],
    }),
    sess('b'),
  ]);
  assert.notEqual(prompted, renamed);
  assert.equal(stabilizeSidebarSessions(cache, [sess('b')]).length, 1);
});

test('inspector ignores streamed session churn but reacts to what it reads', () => {
  const base = { activeTab: 'overview', ledger: [], settings: {}, connectors: [] } as unknown as InspectorPanelProps;
  const s0 = sess('a', { status: 'running', lastContextTokens: 1000, contextWindowTokens: 200000 });
  const p = (session: Session | null): InspectorPanelProps => ({ ...base, session });
  // a new object with different messages / updatedAt but the same read fields: equal
  const churned = sess('a', {
    status: 'running',
    lastContextTokens: 1000,
    contextWindowTokens: 200000,
    updatedAt: 99,
    messages: [],
  });
  assert.equal(inspectorPropsEqual(p(s0), p(churned)), true);
  // context tokens, status, model and usage changes each re-render
  assert.equal(inspectorPropsEqual(p(s0), p({ ...churned, lastContextTokens: 1001 } as Session)), false);
  assert.equal(inspectorPropsEqual(p(s0), p({ ...churned, status: 'idle' } as Session)), false);
  assert.equal(inspectorPropsEqual(p(s0), p({ ...churned, model: 'other' } as Session)), false);
  assert.equal(
    inspectorPropsEqual(
      p(s0),
      p({ ...churned, totalUsage: { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } } as Session)
    ),
    false
  );
  // any other prop compares by identity
  assert.equal(inspectorPropsEqual(p(s0), { ...p(s0), ledger: [] }), false);
  assert.equal(inspectorPropsEqual(p(s0), p(null)), false);
});
