// Pure helpers for the chat transcript: grouping messages into turns with stable arrays, and
// matching Agent-tool subagent sessions to the turn whose tool calls spawned them.
import type { BackgroundTaskInfo, ChatMessage, Session, ToolActivity } from '../../shared/types';

export type ChatGroup =
  | { kind: 'single'; msg: ChatMessage }
  | { kind: 'assistant-turn'; msgs: ChatMessage[]; isLast: boolean };

/** Shared empty list so "no subagents" never changes identity between renders. */
export const EMPTY_SESSIONS: Session[] = [];

/**
 * Consecutive assistant messages form one turn; everything else stands alone. A turn's `msgs`
 * array is taken from `prevTurns` (keyed by the turn's first message id) when it holds exactly the
 * same message objects, so unchanged turns keep the same array identity across updates.
 */
export function groupMessages(
  messages: ChatMessage[],
  prevTurns?: Map<string, ChatMessage[]>
): { groups: ChatGroup[]; turns: Map<string, ChatMessage[]> } {
  const groups: ChatGroup[] = [];
  const turns = new Map<string, ChatMessage[]>();
  const n = messages.length;
  let i = 0;
  while (i < n) {
    const m = messages[i];
    if (m.role !== 'assistant') {
      groups.push({ kind: 'single', msg: m });
      i++;
      continue;
    }
    let j = i;
    while (j < n && messages[j].role === 'assistant') j++;
    const key = m.id;
    const prev = prevTurns?.get(key);
    let msgs: ChatMessage[];
    if (prev && prev.length === j - i && prev.every((pm, k) => pm === messages[i + k])) {
      msgs = prev;
    } else {
      msgs = messages.slice(i, j);
    }
    turns.set(key, msgs);
    groups.push({ kind: 'assistant-turn', msgs, isLast: j === n });
    i = j;
  }
  return { groups, turns };
}

/**
 * A tool call that spawned a subagent. The runner links the call to the child session it created, so
 * this goes by that link; the main chat leaves these to the Subagents panel.
 */
export function isSubagentSpawn(tool: Pick<ToolActivity, 'childSessionId'>): boolean {
  return Boolean(tool.childSessionId);
}

/** Claude CLI task types that are agents. Shell commands, monitors and workflows have their own types. */
const AGENT_TASK_TYPES: ReadonlySet<string> = new Set(['local_agent', 'remote_agent', 'in_process_teammate']);

/**
 * Whether a background task is a subagent, by the CLI's task type (never its label). A task without
 * a type stays an ordinary background task, and so does a backgrounded main session, which the CLI
 * also types "local_agent".
 */
export function isSubagentTask(task: Pick<BackgroundTaskInfo, 'taskType' | 'subagentType'>): boolean {
  return Boolean(task.taskType && AGENT_TASK_TYPES.has(task.taskType)) && task.subagentType !== 'main-session';
}

export interface SubagentIndex {
  byOrigin: Map<string, Session[]>;
  byId: Map<string, Session>;
}

export function buildSubagentIndex(children: Session[]): SubagentIndex {
  const byOrigin = new Map<string, Session[]>();
  const byId = new Map<string, Session>();
  for (const c of children) {
    if (!byId.has(c.id)) byId.set(c.id, c);
    if (!c.originToolUseId) continue;
    const list = byOrigin.get(c.originToolUseId);
    if (list) list.push(c);
    else byOrigin.set(c.originToolUseId, [c]);
  }
  return { byOrigin, byId };
}

/**
 * The subagent sessions (in `children` order) that tools in `msgs` refer to, plus — recursively —
 * the ones referred to by tools inside those subagents' own transcripts (their cards render nested
 * turns). Looking a tool up in this list finds the same session as looking it up in `children`.
 */
export function subagentsForMessages(
  msgs: ChatMessage[],
  children: Session[],
  index: SubagentIndex
): Session[] {
  if (children.length === 0) return EMPTY_SESSIONS;
  const found = new Set<Session>();
  const queue: ChatMessage[][] = [msgs];
  const add = (c: Session) => {
    if (found.has(c)) return;
    found.add(c);
    if (c.messages?.length) queue.push(c.messages);
  };
  while (queue.length > 0) {
    const list = queue.pop()!;
    for (const m of list) {
      const tools = m.tools;
      if (!tools) continue;
      for (const t of tools) {
        const byOrigin = index.byOrigin.get(t.id);
        if (byOrigin) for (const c of byOrigin) add(c);
        if (t.childSessionId) {
          const c = index.byId.get(t.childSessionId);
          if (c && c.originToolUseId) add(c);
        }
      }
    }
  }
  if (found.size === 0) return EMPTY_SESSIONS;
  return children.filter((c) => found.has(c));
}
