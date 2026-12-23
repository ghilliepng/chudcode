// The main chat leaves subagents to the Subagents panel and the sidebar count, and still lists the
// thread's own background commands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import DOMPurify from 'dompurify';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_SETTINGS } from '../../shared/pricing';
import { buildLineageTree, countRunningSubagentsByThread } from '../../shared/lineage';
import type { BackgroundTaskInfo, ChatMessage, Session, ToolActivity } from '../../shared/types';
import { ChatCanvas } from '../../src/components/ChatCanvas';
import { LineageSection } from '../../src/components/LineageSection';
import { SubagentCountBadge } from '../../src/components/SubagentCountBadge';
import { isSubagentTask } from '../../src/utils/chatGrouping';

const h = React.createElement;
// DOMPurify is inert without a DOM; the reply text here is our own.
Object.assign(DOMPurify, { addHook: () => {}, sanitize: (html: string) => html });
// The composer's stores have no server snapshot; reading them directly is enough for one static render.
Object.assign(React, { useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() });
const now = Date.now();
const NAMES = ['Atlas', 'Birch', 'Cedar', 'Dune'];

const session = (id: string, extra: Partial<Session> = {}): Session =>
  ({
    id,
    projectId: 'p',
    title: id,
    provider: 'claude',
    model: 'claude-opus-5-6',
    effort: 'high',
    permissionMode: 'default',
    status: 'idle',
    messages: [],
    totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    lastContextTokens: 0,
    totalCostUsd: 0,
    contextWindowTokens: 200_000,
    createdAt: now,
    updatedAt: now,
    ...extra,
  }) as Session;

const tool = (id: string, extra: Partial<ToolActivity> = {}): ToolActivity =>
  ({ id, name: 'Bash', summary: id, status: 'done', startedAt: now, completedAt: now, ...extra }) as ToolActivity;

const task = (id: string, extra: Partial<BackgroundTaskInfo>): BackgroundTaskInfo => ({
  id,
  label: id,
  startedAt: now,
  status: 'running',
  ...extra,
});

/** Labels deliberately mislead: only the task type tells an agent from a command. */
const BASH_TASK = task('b1', { label: 'Agent subagent log watcher', taskType: 'local_bash', stateDetail: 'tail ok' });
const agentTasks = NAMES.map((n, i) => task(`a${i}`, { label: `npm run ${n}`, taskType: 'local_agent', subagentType: 'general-purpose' }));

function thread(opts: { tasks?: BackgroundTaskInfo[]; childStatus?: Session['status']; status?: Session['status']; toolStatus?: ToolActivity['status'] } = {}) {
  const spawns = NAMES.map((n) =>
    tool(`t-${n}`, { name: 'Agent', summary: `spawn-${n}`, childSessionId: `s-${n}`, status: opts.toolStatus ?? 'done' })
  );
  const reply: ChatMessage = {
    id: 'a1',
    role: 'assistant',
    content: 'Four helpers are on it.',
    timestamp: now,
    startedAt: now,
    tools: [tool('list-files'), ...spawns],
    blocks: [
      { type: 'tool', toolId: 'list-files' },
      ...spawns.map((s) => ({ type: 'tool' as const, toolId: s.id })),
      { type: 'text', text: 'Four helpers are on it.' },
    ],
  };
  const root = session('root', {
    status: opts.status ?? 'idle',
    messages: [{ id: 'u1', role: 'user', content: 'Go', timestamp: now }, reply],
    activeBackgroundTasks: opts.tasks ?? [...agentTasks, BASH_TASK],
  });
  const children = NAMES.map((n) =>
    session(`s-${n}`, {
      parentId: 'root',
      originToolUseId: `t-${n}`,
      title: `Job ${n}`,
      subagentRole: `Role ${n}`,
      status: opts.childStatus ?? 'running',
      stateDetail: `detail-${n}`,
    })
  );
  return { root, children };
}

function renderChat(root: Session, childSessions: Session[], extra: Record<string, unknown> = {}): string {
  const noop = () => {};
  return renderToStaticMarkup(
    h(ChatCanvas, {
      projects: [],
      selectedDraftProjectId: null,
      onSelectDraftProject: noop,
      project: null,
      session: root,
      parentSession: null,
      childSessions,
      settings: DEFAULT_SETTINGS,
      wallpaperDataUrl: null,
      providerStatuses: [],
      ollamaModels: [],
      onSelectSession: noop,
      onSendMessage: async () => {},
      onStartNewFromDraft: async () => {},
      onStopSession: noop,
      onUpdateConfig: noop,
      onRememberDefaults: noop,
      defaultDraftConfig: { provider: 'claude', model: 'claude-opus-5-6', effort: 'high', permissionMode: 'default' },
      onAddProject: noop,
      onOpenImportClaude: noop,
      onOpenThemes: noop,
      hideTopBar: true,
      hideBackdrop: true,
      ...extra,
    } as never)
  );
}

function assertNoSubagents(html: string) {
  for (const n of NAMES) {
    for (const text of [`Job ${n}`, `Role ${n}`, `detail-${n}`, `spawn-${n}`, `npm run ${n}`]) {
      assert.ok(!html.includes(text), `main chat must not show "${text}"`);
    }
  }
  assert.ok(!/ran \d+ subagent/i.test(html), 'no subagent count in the activity line');
}

test('four subagents and a command: panel lists four, sidebar shows 4, chat lists only the command', () => {
  const { root, children } = thread();
  const sessions = [root, ...children];

  const chat = renderChat(root, children);
  assertNoSubagents(chat);
  assert.ok(chat.includes(`Background task · ${BASH_TASK.label}`), 'the command alone heads the list');
  assert.ok(chat.includes('tail ok'), 'with its status detail');
  assert.ok(chat.includes('Four helpers are on it.') && chat.includes('list-files'), 'reply and other tools stay');

  const panel = renderToStaticMarkup(h(LineageSection, { sessions, selectedSessionId: 'root', onOpenAgent: () => {} }));
  for (const n of NAMES) assert.ok(panel.includes(`Job ${n}`), `panel lists ${n}`);
  assert.ok(panel.includes('4 running'));
  assert.equal(buildLineageTree({ sessions, selectedSessionId: 'root' }).activeBranches.length, 4);

  const count = countRunningSubagentsByThread(sessions).get('root') ?? 0;
  assert.equal(count, 4);
  assert.ok(renderToStaticMarkup(h(SubagentCountBadge, { count })).includes('4 subagents running'));
});

test('no background section when only subagents are running', () => {
  const { root, children } = thread({ tasks: agentTasks });
  const chat = renderChat(root, children);
  assertNoSubagents(chat);
  assert.ok(!/background task/i.test(chat));
});

test('finished subagents leave no completion cards in the chat', () => {
  const { root, children } = thread({ childStatus: 'idle', tasks: [] });
  assertNoSubagents(renderChat(root, children));
});

test('sub-sessions started with start_session are left to the panel too', () => {
  const { root } = thread({ tasks: [BASH_TASK] });
  const subs = NAMES.map((n) => session(`x-${n}`, { parentId: 'root', title: `Job ${n}`, status: 'running' }));
  const chat = renderChat(root, subs);
  assertNoSubagents(chat);
  assert.ok(!/sub-session/i.test(chat));
  assert.ok(chat.includes(`Background task · ${BASH_TASK.label}`));
});

test('a turn waiting on a hidden subagent call still looks busy', () => {
  const { root, children } = thread({ status: 'running', toolStatus: 'running', tasks: [] });
  const chat = renderChat(root, children);
  assertNoSubagents(chat);
  assert.ok(chat.includes('Working...'));
});

test('the side panel conversation keeps its inline subagents', () => {
  const { root, children } = thread();
  const chat = renderChat(root, children, { showSubagentActivity: true });
  for (const n of NAMES) assert.ok(chat.includes(`Role ${n}`));
  assert.ok(chat.includes('5 background tasks running'));
});

test('tasks are told apart by type, never by label', () => {
  for (const taskType of ['local_agent', 'remote_agent', 'in_process_teammate']) assert.ok(isSubagentTask({ taskType }));
  for (const taskType of ['local_bash', 'local_workflow', 'monitor_mcp', undefined]) assert.ok(!isSubagentTask({ taskType }));
  assert.ok(!isSubagentTask({ taskType: 'local_agent', subagentType: 'main-session' }), 'a backgrounded main session');
});
