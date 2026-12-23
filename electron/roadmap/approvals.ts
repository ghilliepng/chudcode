/**
 * One-use start approvals for roadmap tasks, kept outside the repository (ported from the fork's
 * roadmapApprovals.ts). Writing a queued task into ROADMAP.json alone can never launch it: the
 * scheduler only starts a task whose approval token matches a ticket here, for the same project
 * root, task id and a digest of the task's start scope, unexpired (24 h) and not used before.
 */
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { type Job, startScope, startIssue } from '../../shared/roadmap';
import type { RoadmapStartsSettings } from '../../shared/roadmapIpc';
import { git, type Config } from './host';
import { originKey, type Delivery } from './pullRequest';

interface Ticket {
  root: string;
  id: string;
  scope: string;
  expiresAt: string;
  worker?: string;
  /** "Start now": the user chose to skip the queue's limits, for the worker and its reviewer. */
  forced?: true;
  origin?: string;
  delivery?: Delivery;
  /** Durable claims prevent resending the same failed review or cycling an unchanged tree. */
  repairs?: Array<{ reviewThreadId: string; commit: string; tree: string }>;
}

export interface ConflictRepairAuthorization {
  root: string;
  taskId: string;
  workerId: string;
  prNumber: number;
  prUrl: string;
  headBranch: string;
  baseBranch: string;
  conflictHeadOid: string;
  expiresAt: string;
}

export interface Ledger {
  config: Config;
  tickets: Record<string, Ticket>;
  /** Owner-confirmed PR conflict repairs authorized to run fresh independent review even if the original 24h start ticket expired. */
  conflictRepairs?: Record<string, ConflictRepairAuthorization>;
}

export const approvalPath = (stateDir: string) => join(stateDir, 'roadmap-approvals.json');
const digest = (job: Job) => createHash('sha256').update(startScope(job)).digest('hex');

export async function readLedger(path: string): Promise<Ledger | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

let pending: Promise<unknown> = Promise.resolve();
async function update(path: string, fn: (previous: Ledger | null) => Ledger): Promise<void> {
  const work = pending.then(async () => {
    const data = fn(await readLedger(path));
    const tmp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
      await rename(tmp, path);
    } finally {
      await unlink(tmp).catch(() => {});
    }
  });
  pending = work.catch(() => {});
  return work;
}

export function ticketMatches(ledger: Ledger | null, root: string, t: Job): boolean {
  const a = t.startApproval;
  if (!a || !ledger) return false;
  const record = ledger.tickets[a.token];
  return (
    !!record &&
    !record.worker &&
    (!record.origin || !!a.pullRequest) &&
    record.id === t.id &&
    record.root === root &&
    record.scope === digest(t) &&
    record.expiresAt === a.expiresAt &&
    Date.parse(a.expiresAt) > Date.now() &&
    !startIssue(t)
  );
}

const conflictRepairKey = (root: string, taskId: string) => `${root}::${taskId}`;

export function conflictRepairApprovalMatches(ledger: Ledger | null, root: string, t: Job): boolean {
  const cr = t.pullRequest?.conflictRepair;
  if (!cr || !ledger?.conflictRepairs || !t.linkedThreadId) return false;
  const auth = ledger.conflictRepairs[conflictRepairKey(root, t.id)];
  return (
    !!auth &&
    auth.root === root &&
    auth.taskId === t.id &&
    auth.workerId === t.linkedThreadId &&
    auth.prNumber === cr.prNumber &&
    auth.conflictHeadOid === cr.conflictHeadOid &&
    Date.parse(auth.expiresAt) > Date.now()
  );
}

/**
 * Registers an owner-confirmed PR conflict-repair review allowance outside the repository so the
 * host review loop can independently verify the new merge commit even if the original start ticket expired.
 */
export async function registerConflictRepairApproval(
  path: string,
  root: string,
  input: {
    taskId: string;
    workerId: string;
    prNumber: number;
    prUrl: string;
    headBranch: string;
    baseBranch: string;
    conflictHeadOid: string;
    targetBranch?: string;
    quota?: Record<string, number>;
  }
): Promise<void> {
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  const target =
    input.targetBranch ||
    (await git(root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').then(
      (ref) => ref.replace(/^origin\//, ''),
      () => git(root, 'branch', '--show-current').catch(() => input.baseBranch || 'main')
    ));
  await update(path, (prev) => {
    const tickets = prev?.tickets ?? {};
    const conflictRepairs = { ...(prev?.conflictRepairs ?? {}) };
    conflictRepairs[conflictRepairKey(root, input.taskId)] = {
      root,
      taskId: input.taskId,
      workerId: input.workerId,
      prNumber: input.prNumber,
      prUrl: input.prUrl,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
      conflictHeadOid: input.conflictHeadOid,
      expiresAt,
    };
    const projects = { ...(prev?.config.projects ?? {}) };
    const existingProj = projects[root];
    const allowedTasks = Array.from(new Set([...(existingProj?.allowedTasks ?? []), input.taskId]));
    projects[root] = {
      priority: existingProj?.priority ?? 1,
      mode: existingProj?.mode ?? 'manual',
      target: existingProj?.target || target || input.baseBranch || 'main',
      ...(existingProj?.gate ? { gate: existingProj.gate } : {}),
      ...(existingProj?.cleanup !== undefined ? { cleanup: existingProj.cleanup } : {}),
      allowedTasks,
    };
    const prevExpiry = prev?.config.expiresAt ? Date.parse(prev.config.expiresAt) : 0;
    const nextExpiry = prevExpiry > Date.parse(expiresAt) ? prev!.config.expiresAt : expiresAt;
    return {
      tickets,
      conflictRepairs,
      config: {
        ...(prev?.config ?? {
          projects,
          limits: { cpu: 85, gpu: 85, ram: 85 },
          windows: [],
          quota: {
            astra: 100,
            gemini: 100,
            'gemini-helium': 100,
            'claude-fable': 100,
            'claude-opus': 100,
            'claude-sonnet': 100,
          },
          expiresAt: nextExpiry,
        }),
        projects,
        quota: {
          ...(prev?.config.quota ?? {
            astra: 100,
            gemini: 100,
            'gemini-helium': 100,
            'claude-fable': 100,
            'claude-opus': 100,
            'claude-sonnet': 100,
          }),
          ...(input.quota ?? {}),
        },
        expiresAt: nextExpiry,
      },
    };
  });
}

export async function clearConflictRepairApproval(path: string, root: string, taskId: string): Promise<void> {
  await update(path, (prev) => {
    if (!prev?.conflictRepairs) return prev ?? { tickets: {}, config: { projects: {}, windows: [], quota: {}, expiresAt: new Date(0).toISOString() } };
    const conflictRepairs = { ...prev.conflictRepairs };
    delete conflictRepairs[conflictRepairKey(root, taskId)];
    return { ...prev, conflictRepairs };
  });
}

export function repairApprovalMatches(ledger: Ledger | null, root: string, t: Job): boolean {
  const a = t.startApproval;
  const r = a && ledger?.tickets[a.token];
  return !!r && !!a && !!t.linkedThreadId && r.worker === t.linkedThreadId &&
    r.root === root && r.id === t.id && r.scope === digest(t) && r.expiresAt === a.expiresAt &&
    Date.parse(r.expiresAt) > Date.now() && !r.delivery?.publishing && !r.delivery?.url && !t.pullRequest;
}

/** Claim before dispatch; any uncertain send must not be duplicated automatically. */
export async function claimReviewRepair(path: string, root: string, t: Job, commit: string, tree: string): Promise<void> {
  await update(path, ledger => {
    if (!ledger || !repairApprovalMatches(ledger, root, t) || !t.reviewThreadId) throw Error('Review repair approval changed');
    const r = ledger.tickets[t.startApproval!.token]!;
    if (r.repairs?.some(x => x.reviewThreadId === t.reviewThreadId || x.commit === commit || x.tree === tree))
      throw Error('Review repair already attempted for this version');
    (r.repairs ??= []).push({ reviewThreadId: t.reviewThreadId, commit, tree });
    return ledger;
  });
}

export async function consumeTicket(path: string, root: string, t: Job, worker: string, delivery?: Delivery): Promise<void> {
  await update(path, (ledger) => {
    if (!ledger || !ticketMatches(ledger, root, t)) throw Error('Auto-start approval changed');
    const record = ledger.tickets[t.startApproval!.token]!;
    if (!!record.origin !== !!delivery) throw Error('Delivery approval changed');
    record.worker = worker;
    if (delivery) record.delivery = delivery;
    return ledger;
  });
}

export async function registerStarts(
  path: string,
  root: string,
  contents: string,
  settings: RoadmapStartsSettings,
  forced = false
): Promise<void> {
  const tasks: Job[] = JSON.parse(contents).milestones.flatMap((m: { tasks: Job[] }) => m.tasks);
  if (new Set(tasks.map((t) => t.id)).size !== tasks.length) throw Error('Duplicate task ID');
  const selected = settings.ids.map((id) => tasks.find((t) => t.id === id));
  const origin = selected.some((t) => t?.startApproval?.pullRequest) ? await originKey(root).catch(() => undefined) : undefined;
  const target = await git(root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').then(
    (ref) => ref.replace(/^origin\//, ''),
    () => git(root, 'branch', '--show-current')
  );
  const local = await git(root, 'rev-parse', '--verify', 'refs/heads/' + target).then(
    () => target,
    () => git(root, 'branch', '--show-current')
  );
  if (!local) throw Error('No local branch for auto-start');
  await update(path, (prev) => {
    const tickets = prev?.tickets ?? {};
    const expires = new Date(Date.now() + 86400000).toISOString();
    for (const task of selected) {
      if (!task) throw Error('Unknown task');
      for (const [key, ticket] of Object.entries(tickets)) if (ticket.root === root && ticket.id === task.id) delete tickets[key];
      const a = task.startApproval;
      if (!a) continue;
      if (
        startIssue(task) ||
        !/^[a-f0-9-]{36}$/i.test(a.token) ||
        !(Date.parse(a.expiresAt) > Date.now() && Date.parse(a.expiresAt) <= Date.now() + 86520000)
      )
        throw Error('Invalid approval');
      tickets[a.token] = {
        root,
        id: task.id,
        scope: digest(task),
        expiresAt: a.expiresAt,
        ...(forced ? { forced: true as const } : {}),
        ...(a.pullRequest && origin ? { origin } : {}),
      };
    }
    const projects = prev?.config.projects ?? {};
    projects[root] = {
      priority: 1,
      mode: 'manual',
      target: local,
      allowedTasks: Object.values(tickets)
        .filter((r) => r.root === root)
        .map((r) => r.id),
    };
    if (!projects[root].allowedTasks.length) delete projects[root];
    const paused = settings.paused !== undefined ? settings.paused : prev?.config.paused;
    return {
      tickets,
      ...(prev?.conflictRepairs ? { conflictRepairs: prev.conflictRepairs } : {}),
      config: {
        projects,
        limits: { ...settings.limits },
        windows: settings.windows.map((w) => ({ ...w, days: [...w.days] })),
        quota: { ...settings.quota },
        ...(settings.paceOnly !== undefined ? { paceOnly: settings.paceOnly } : {}),
        ...(settings.paceDelta ? { paceDelta: { ...settings.paceDelta } } : {}),
        ...(settings.preferredModel ? { preferredModel: settings.preferredModel } : {}),
        ...(paused !== undefined ? { paused } : {}),
        expiresAt: expires,
      },
    };
  });
}

// Keep review identity and the single publication claim outside the writable roadmap.
export async function updateDelivery(path: string, root: string, t: Job, fn: (d: Delivery) => void): Promise<void> {
  await update(path, (ledger) => {
    const r = t.startApproval && ledger?.tickets[t.startApproval.token];
    if (
      !ledger ||
      !r?.delivery ||
      r.root !== root ||
      r.id !== t.id ||
      r.worker !== t.linkedThreadId ||
      r.scope !== digest(t) ||
      r.delivery.baseCommit !== t.reviewBase
    )
      throw Error('Task no longer matches approval');
    fn(r.delivery);
    return ledger;
  });
}
