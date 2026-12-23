/**
 * Changing one design decision's answer in a ROADMAP.json as it is on disk. Works on the raw JSON, so
 * everything else in the file, also fields the dashboard doesn't know, stays as the PM chat wrote it.
 * Ids are read as the dashboard reads them (parseRoadmapDocument): trimmed, and by position when missing.
 */
import { phaseOf, type DesignDecision, type Job } from '../../shared/roadmap';

export interface AnswerTarget {
  taskId: string;
  decisionId: string;
  question: string;
}

export interface RawRoadmap {
  updatedAt?: string;
  milestones?: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function* tasksWithIds(doc: RawRoadmap): Generator<{ id: string; task: Job }> {
  for (const m of list(doc?.milestones)) {
    if (!isObject(m) || !text(m.title)) continue;
    let n = 0;
    for (const task of list(m.tasks)) {
      if (!isObject(task) || !text(task.title)) continue;
      n += 1;
      yield { id: text(task.id) || `TASK-${n}`, task: task as unknown as Job };
    }
  }
}

function find(doc: RawRoadmap, target: AnswerTarget): { task: Job; decision: DesignDecision } | string {
  for (const { id, task } of tasksWithIds(doc)) {
    if (id !== target.taskId.trim()) continue;
    const decision = list(task.decisions).find(
      (d, i) => isObject(d) && !!text(d.question) && (text(d.id) || `d-${i + 1}`) === target.decisionId
    ) as DesignDecision | undefined;
    if (!decision) return 'This question is no longer in the roadmap.';
    // The PM chat may have reworded it, or put another one under the same id, a moment ago.
    if (text(decision.question) !== target.question.trim()) return 'This question has just changed. Read it again before you answer.';
    return { task, decision };
  }
  return 'This task is no longer in the roadmap.';
}

/** The saved answer ('' without one), or null when the task or question isn't there. */
export function answerInFile(doc: RawRoadmap, target: AnswerTarget): string | null {
  const hit = find(doc, target);
  return typeof hit === 'string' ? null : text(hit.decision.answer);
}

/**
 * Puts the answer into `doc`; returns the reason when it can't. A queued task whose decisions change
 * loses its start approval, as with any other change to what was approved: `revoked` then names it for
 * the approvals ledger.
 */
export function applyAnswer(
  doc: RawRoadmap,
  target: AnswerTarget,
  answer: string,
  at: string
): { changed: boolean; revoked?: string } | string {
  const hit = find(doc, target);
  if (typeof hit === 'string') return hit;
  const { task, decision } = hit;
  if (text(decision.answer) === answer) return { changed: false };
  decision.answer = answer;
  decision.answeredAt = at;
  doc.updatedAt = at;
  if (!task.startApproval || phaseOf(task) !== 'queued') return { changed: true };
  delete task.startApproval;
  delete task.queueReason;
  return { changed: true, revoked: task.id };
}

/** Every task's id, and whether there is still something to plan for it. */
export function taskStates(doc: RawRoadmap): Map<string, 'open' | 'done'> {
  const out = new Map<string, 'open' | 'done'>();
  for (const { id, task } of tasksWithIds(doc)) out.set(id, phaseOf(task) === 'done' || task.status === 'done' ? 'done' : 'open');
  return out;
}
