/**
 * Tells a project's PM chat about design decisions the user answered in their own words on the
 * dashboard, so the plan in ROADMAP.json follows without the user passing them on by hand.
 *
 * - Answers collect until none was given for QUIET_MS, then go out as one message per PM chat. A chat
 *   that is doing anything at all is left alone: its answers keep collecting until it is free.
 * - A task with such an answer is held (`held`) until the turn that got the message has ended, or the
 *   user presses "Start anyway" (`lift`). The hold lives here and never in ROADMAP.json, which the PM
 *   chat is editing at that moment.
 * - Everything is kept in FILE and written before a message goes out. After a restart, unsent answers
 *   still go out, and one that was sent is never sent again on its own: if it can't be told whether it
 *   arrived or was worked on, the task shows that and the user decides ("Try again").
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChatMessage, Session, StreamEventPayload } from '../../shared/types';
import type { RoadmapPlanStatus } from '../../shared/roadmapIpc';
import { answerInFile, taskStates } from './answer';

const FILE = 'roadmap-plan-sync.json';
/** No answer of any kind for this long: the user is done for now. */
export const QUIET_MS = 60_000;
/** After the PM chat went idle: the user's own queued messages go first. */
export const GAP_MS = 3_000;
/** How often a busy PM chat is looked at again. */
export const POLL_MS = 2_000;
/** How often a running plan turn is checked, in case its end was missed. */
const TURN_POLL_MS = 5_000;
/** Auto-resume reads the limits before it schedules anything: how long that may take. */
export const LIMIT_GRACE_MS = 30_000;

export const REASON = {
  missing: "The PM chat can't be found. Check this project's ch.pmChat setting.",
  archived: 'The PM chat is archived. Unarchive it, then try again.',
  config: "Could not read this project's ch.pmChat setting.",
  stopped: 'The PM chat was stopped before it finished.',
  error: "The PM chat's turn ended with an error.",
  limit: 'The PM chat hit its usage limit.',
  restart: 'Chud Code closed before the PM chat finished.',
  unknown: 'Chud Code closed while this was being sent, so it may not have arrived.',
} as const;

interface Entry {
  id: string;
  projectId: string;
  taskId: string;
  decisionId: string;
  question: string;
  answer: string;
  at: number;
  /** saving: the hold is on and the answer is being written. sent: `turn` has it. */
  state: 'saving' | 'waiting' | 'sent' | 'failed';
  /** The PM chat (bare session id); unset when ch.pmChat could not be read. */
  sessionId?: string;
  turn?: string;
  /** "Try again": doesn't wait for the quiet minute. */
  urgent?: true;
  /** "Start anyway": the answer still goes out, but the task isn't held for it. */
  lifted?: true;
  /** Answered again while on its way: not to be sent again. */
  stale?: true;
  reason?: string;
}

/** One message to a PM chat, from just before it is sent until its turn has ended. */
interface Turn {
  id: string;
  sessionId: string;
  prompt: string;
  sentAt: number;
  /** failed: only kept while the chat may still be resumed (see cutOff). */
  phase: 'sending' | 'sent' | 'failed';
  /** A restart or a usage limit cut it off: resuming the chat finishes it. */
  cutOff?: true;
  stopped?: true;
  limitedAt?: number;
}

export interface PlanSyncDeps {
  /** Chud Code's data folder. */
  stateDir: string;
  store: {
    getProject(projectId: string): { path: string } | undefined;
    getSessionSummary(sessionId: string): Session | undefined;
    getSession(sessionId: string): Session | undefined;
  };
  runner: {
    sendMessage(
      req: { sessionId: string; prompt: string },
      internal?: { origin?: 'brief' }
    ): Promise<{ ok: boolean; error?: string }>;
    isSessionBusy(sessionId: string): boolean;
    getBackgroundTaskCount(sessionId: string): number;
    getPendingConfirmationForSession(sessionId: string): unknown;
  };
  /** The project's PM chat as a bare session id, null when none is set. Throws when it can't be read. */
  pmChat: (root: string) => Promise<string | null>;
  readRoadmap: (root: string) => Promise<string | null>;
  roadmapFile: (root: string) => string;
  /** What the last close cut off (restartResume): about to carry on by itself, or waiting for the user. */
  interrupted?: (sessionId: string) => 'resuming' | 'offered' | null;
  changed: (status: RoadmapPlanStatus[]) => void;
  /** A task is no longer held. */
  released: () => void;
  log?: (line: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isText = (v: unknown): v is string => typeof v === 'string';

function indent(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => `   ${line}`)
    .join('\n');
}

export function planPrompt(
  projects: readonly { file: string; answers: readonly Pick<Entry, 'taskId' | 'question' | 'answer'>[] }[]
): string {
  const count = projects.reduce((n, p) => n + p.answers.length, 0);
  const lists = projects.map(({ file, answers }) =>
    [
      `Roadmap: ${file}`,
      ...answers.map((a, i) => `${i + 1}. Task ${a.taskId}\n   Question:\n${indent(a.question)}\n   My answer:\n${indent(a.answer)}`),
    ].join('\n\n')
  );
  return [
    `Sent by Chud Code from the roadmap dashboard: I answered ${count === 1 ? 'a design decision' : `${count} design decisions`} in my own words. The answers are already saved in ROADMAP.json.`,
    ...lists,
    'Update ROADMAP.json so the plan matches these answers. Read the file again before you edit it, because it may have changed since you last saw it, and keep everything else in it as it is.',
    'This is not approval to start, queue or approve any task. Only update the plan.',
  ].join('\n\n');
}

export class PlanSync {
  private entries: Entry[] = [];
  private turns: Turn[] = [];
  /** The last close was a normal one (`stop` ran), so what the file says is exact. */
  private clean = false;
  private active = false;
  private lastAnswerAt = Number.NEGATIVE_INFINITY;
  private readonly lastBusyAt = new Map<string, number>();
  private timer: unknown = null;
  private work: Promise<void> = Promise.resolve();
  private queued = false;
  private readonly deliveries = new Set<Promise<void>>();
  private lastStatus: string;
  private lastHeld: Set<string>;

  constructor(private readonly deps: PlanSyncDeps) {
    this.load();
    this.lastStatus = JSON.stringify(this.status());
    this.lastHeld = this.heldKeys();
  }

  // ── What the rest of the host asks ─────────────────────────────────────────────────────────────

  held(projectId: string, taskId: string): boolean {
    return this.entries.some((e) => !e.lifted && e.projectId === projectId && e.taskId === taskId.trim());
  }

  /** Why the task may not start, in words for the user; null when it isn't held. */
  holdText(projectId: string, taskId: string): string | null {
    if (!this.held(projectId, taskId)) return null;
    return this.status().find((s) => s.projectId === projectId && s.taskId === taskId.trim())?.reason
      ? 'The plan is not updated with your answer yet. Press "Try again" or "Start anyway" on the task.'
      : 'The plan is being updated with your answer. Press "Start anyway" on the task to start it now.';
  }

  /** One line per task that is held, or whose answer didn't get through. */
  status(): RoadmapPlanStatus[] {
    const out = new Map<string, { projectId: string; taskId: string; held: boolean; reason?: string }>();
    for (const e of this.entries) {
      if (e.lifted && e.state !== 'failed') continue;
      const key = JSON.stringify([e.projectId, e.taskId]);
      const row = out.get(key) ?? { projectId: e.projectId, taskId: e.taskId, held: false };
      if (!e.lifted) row.held = true;
      if (e.state === 'failed') row.reason ??= e.reason ?? REASON.error;
      out.set(key, row);
    }
    return [...out.values()];
  }

  // ── Answers ────────────────────────────────────────────────────────────────────────────────────

  /** Any answer, picked or typed, starts the quiet minute again. */
  touch(): void {
    this.lastAnswerAt = this.now();
    this.arm();
  }

  /**
   * A typed answer is about to be saved: holds its task from now on. Returns null when the project has
   * no PM chat (nothing to hold or send); otherwise `commit` or `abort` must follow.
   */
  async begin(a: Pick<Entry, 'projectId' | 'taskId' | 'decisionId' | 'question' | 'answer'>): Promise<string | null> {
    const root = this.deps.store.getProject(a.projectId)?.path;
    if (!root) return null;
    let sessionId: string | undefined;
    try {
      const id = await this.deps.pmChat(root);
      if (!id) return null;
      sessionId = id;
    } catch (error) {
      this.log(`could not read ch.pmChat: ${messageOf(error)}`); // looked up again before sending
    }
    const entry: Entry = {
      id: randomUUID(),
      projectId: a.projectId,
      taskId: a.taskId.trim(),
      decisionId: a.decisionId,
      question: a.question,
      answer: a.answer,
      at: this.now(),
      state: 'saving',
      ...(sessionId ? { sessionId } : {}),
    };
    this.entries.push(entry);
    this.update();
    return entry.id;
  }

  /** The answer is in the file: it goes out with the next message, in place of an earlier one. */
  commit(id: string): void {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return;
    entry.state = 'waiting';
    this.supersede(entry, id);
  }

  /** The answer was not saved, or it changed nothing. */
  abort(id: string): void {
    this.entries = this.entries.filter((e) => e.id !== id);
    this.update();
    this.arm();
  }

  /** This decision has a newer answer: an earlier one that hasn't gone out never will. */
  supersede(d: Pick<Entry, 'projectId' | 'taskId' | 'decisionId'>, keep?: string): void {
    const taskId = d.taskId.trim();
    this.entries = this.entries.filter((e) => {
      if (e.id === keep || e.projectId !== d.projectId || e.taskId !== taskId || e.decisionId !== d.decisionId) return true;
      if (e.state === 'sent') e.stale = true;
      return e.state === 'sent' || e.state === 'saving';
    });
    this.dropEmptyTurns();
    this.update();
    this.arm();
  }

  // ── Buttons on the task ────────────────────────────────────────────────────────────────────────

  /** "Start anyway": the task may start; its answers still go to the PM chat. */
  lift(projectId: string, taskId: string): void {
    for (const e of this.entries) if (e.projectId === projectId && e.taskId === taskId.trim()) e.lifted = true;
    this.update();
  }

  /** "Try again": the project's failed answers go out as soon as the PM chat is free. */
  retry(projectId: string): void {
    for (const e of this.entries) {
      if (e.projectId !== projectId || e.state !== 'failed') continue;
      e.state = 'waiting';
      e.urgent = true;
      delete e.turn;
      delete e.reason;
    }
    this.dropEmptyTurns();
    this.update();
    this.wake();
  }

  /** ROADMAP.json changed: answers for tasks that are done or gone are dropped. */
  roadmapChanged(projectId: string): void {
    if (!this.active || !this.entries.some((e) => e.projectId === projectId)) return;
    this.enqueue(() => this.dropFinished(new Set([projectId])));
  }

  // ── App life cycle ─────────────────────────────────────────────────────────────────────────────

  start(): void {
    if (this.active) return;
    this.active = true;
    const clean = this.clean;
    this.clean = false;
    if (this.entries.length === 0) return;
    this.lastAnswerAt = this.now(); // unsent answers get a fresh quiet minute
    for (const turn of [...this.turns]) this.recoverTurn(turn, clean);
    this.update();
    this.enqueue(() => this.recoverSaving());
    this.wake();
  }

  /** The app is closing. Call before the sessions are stopped. */
  stop(): void {
    if (!this.active) return;
    this.active = false;
    this.disarm();
    for (const turn of [...this.turns]) {
      if (turn.phase === 'sending' && !this.reply(turn).found) this.takeBack(turn);
      else if (turn.phase !== 'failed' && this.deps.runner.isSessionBusy(turn.sessionId)) {
        turn.phase = 'sent';
        turn.cutOff = true;
      }
    }
    this.clean = true;
    this.save();
  }

  /** Stop was pressed in a chat (desktop, phone or a session tool). Call before it is stopped. */
  noteStop(sessionId: string): void {
    if (!this.deps.runner.isSessionBusy(sessionId)) return;
    const turn = this.turns.find((t) => t.sessionId === sessionId && t.phase !== 'failed');
    if (turn) turn.stopped = true;
  }

  /** Wired to the app's broadcast. */
  observe(event: StreamEventPayload): void {
    if (!this.active) return;
    if (event.type === 'run-finished' && event.sessionId) {
      this.lastBusyAt.set(event.sessionId, this.now());
      const turn = this.turns.find((t) => t.sessionId === event.sessionId && t.phase === 'sent');
      if (!turn) return;
      this.settle(turn, true);
      this.arm();
    } else if (event.type === 'interrupted-chats') {
      if (this.turns.length > 0) this.wake();
    } else if (event.type === 'session-updated' && event.session?.autoResume) {
      const id = event.session.id;
      if (this.turns.some((t) => t.sessionId === id && t.phase === 'failed')) this.wake();
    }
  }

  /** Resolves once nothing is being looked up or sent (tests). */
  async settled(): Promise<void> {
    let work: Promise<void>;
    do {
      work = this.work;
      await work;
      await Promise.all(this.deliveries);
    } while (work !== this.work || this.deliveries.size > 0);
  }

  // ── Sending ────────────────────────────────────────────────────────────────────────────────────

  private due(): Entry[] {
    const waiting = this.entries.filter((e) => e.state === 'waiting');
    const quiet = this.now() >= this.quietAt() && !this.entries.some((e) => e.state === 'saving');
    return quiet ? waiting : waiting.filter((e) => e.urgent);
  }

  private quietAt(): number {
    return Math.min(this.lastAnswerAt, this.now()) + QUIET_MS; // the clock may have been set back
  }

  /** The chat was stopped by a limit or a restart and carries on by itself. */
  private resuming(sessionId: string): boolean {
    const auto = this.deps.store.getSessionSummary(sessionId)?.autoResume;
    return (!!auto && (!auto.gaveUp || !!auto.sentAt)) || this.deps.interrupted?.(sessionId) === 'resuming';
  }

  /** Nothing goes on in the chat, and nothing did a moment ago. */
  private free(sessionId: string, urgent: boolean): boolean {
    const { runner } = this.deps;
    if (
      runner.isSessionBusy(sessionId) ||
      runner.getBackgroundTaskCount(sessionId) > 0 ||
      !!runner.getPendingConfirmationForSession(sessionId) ||
      this.resuming(sessionId) ||
      // Work the user hasn't decided about yet: a message would take the offer to resume it away.
      (!urgent && !!this.deps.interrupted?.(sessionId))
    ) {
      this.lastBusyAt.set(sessionId, this.now());
      return false;
    }
    return this.now() - (this.lastBusyAt.get(sessionId) ?? Number.NEGATIVE_INFINITY) >= GAP_MS;
  }

  private enqueue(job: () => Promise<void>): void {
    this.work = this.work
      .then(job)
      .catch((error) => this.log(messageOf(error)))
      .then(() => this.arm());
  }

  private wake(): void {
    if (!this.active || this.queued) return;
    this.queued = true;
    this.enqueue(() => {
      this.queued = false;
      return this.step();
    });
  }

  private async step(): Promise<void> {
    if (!this.active) return;
    for (const turn of [...this.turns]) if (turn.phase !== 'sending') this.settle(turn, false);
    const groups = new Map<string, Entry[]>();
    for (const e of this.due()) {
      const key = e.sessionId ?? '';
      groups.set(key, [...(groups.get(key) ?? []), e]);
    }
    for (const [sessionId, group] of groups) {
      // One message at a time: what was typed meanwhile is the next one.
      if (this.turns.some((t) => t.sessionId === sessionId && t.phase !== 'failed')) continue;
      const urgent = group.some((e) => e.urgent);
      const chat = sessionId ? this.deps.store.getSessionSummary(sessionId) : undefined;
      if (chat && !chat.archived && !this.free(sessionId, urgent)) continue;
      if (!(await this.confirmChat(sessionId, group))) continue;
      await this.dropFinished(new Set(group.map((e) => e.projectId)));
      if (!this.active) return;
      // The user may have answered again, or written in the chat, while the files were read.
      const still = new Set(this.due());
      const ready = group.filter((e) => still.has(e) && e.sessionId === sessionId);
      if (ready.length === 0) continue;
      const now = this.deps.store.getSessionSummary(sessionId);
      if (!now || now.originToolUseId) this.fail(ready, REASON.missing);
      else if (now.archived) this.fail(ready, REASON.archived);
      else if (this.free(sessionId, urgent)) this.send(sessionId, ready);
    }
  }

  /** Reads ch.pmChat again, as it may have changed since the answers. True when it is still this chat. */
  private async confirmChat(sessionId: string, group: readonly Entry[]): Promise<boolean> {
    let same = true;
    for (const projectId of new Set(group.map((e) => e.projectId))) {
      const mine = group.filter((e) => e.projectId === projectId);
      const root = this.deps.store.getProject(projectId)?.path;
      let id: string | null = null;
      try {
        id = root ? await this.deps.pmChat(root) : null;
      } catch (error) {
        this.log(`could not read ch.pmChat: ${messageOf(error)}`);
        this.fail(mine.filter((e) => e.state === 'waiting'), REASON.config);
        continue;
      }
      if (!id) {
        this.entries = this.entries.filter((e) => !mine.includes(e)); // no PM chat any more, or no project
      } else if (id !== sessionId) {
        for (const e of mine) e.sessionId = id;
        same = false; // the new chat is looked at in the next round
      }
    }
    this.update();
    return same;
  }

  /** Answers for tasks that are done or gone from the roadmap have nothing left to update. */
  private async dropFinished(projectIds: ReadonlySet<string>): Promise<void> {
    for (const projectId of projectIds) {
      const root = this.deps.store.getProject(projectId)?.path;
      if (!root) continue;
      const tasks = await this.deps
        .readRoadmap(root)
        .then((raw) => {
          const doc = raw ? JSON.parse(raw) : null;
          return Array.isArray(doc?.milestones) ? taskStates(doc) : null;
        })
        .catch(() => null); // missing or half-written: says nothing about the tasks
      if (!tasks) continue;
      this.entries = this.entries.filter(
        (e) => e.projectId !== projectId || (e.state !== 'waiting' && e.state !== 'failed') || tasks.get(e.taskId) === 'open'
      );
    }
    this.dropEmptyTurns();
    this.update();
  }

  private send(sessionId: string, entries: readonly Entry[]): void {
    const byProject = new Map<string, Entry[]>();
    for (const e of [...entries].sort((a, b) => a.at - b.at)) {
      byProject.set(e.projectId, [...(byProject.get(e.projectId) ?? []), e]);
    }
    const turn: Turn = {
      id: randomUUID(),
      sessionId,
      prompt: planPrompt(
        [...byProject].map(([projectId, answers]) => ({
          file: this.deps.roadmapFile(this.deps.store.getProject(projectId)?.path ?? ''),
          answers,
        }))
      ),
      sentAt: this.now(),
      phase: 'sending',
    };
    this.turns.push(turn);
    for (const e of entries) {
      e.state = 'sent';
      e.turn = turn.id;
    }
    // Not on disk as sent: a restart could send it a second time. The next round tries again.
    if (!this.update()) return this.takeBack(turn);
    const delivery: Promise<void> = this.deliver(turn).finally(() => this.deliveries.delete(delivery));
    this.deliveries.add(delivery);
  }

  private async deliver(turn: Turn): Promise<void> {
    const { runner } = this.deps;
    // 'brief': not the user's own words, so the chat can't start sessions on it (session tools), and a
    // scheduled auto-resume stays.
    const res = await runner
      .sendMessage({ sessionId: turn.sessionId, prompt: turn.prompt }, { origin: 'brief' })
      .catch((error): { ok: boolean; error?: string } => ({ ok: false, error: messageOf(error) }));
    if (!this.active || !this.turns.includes(turn)) return;
    if (res.ok) {
      turn.phase = 'sent';
      this.update();
      this.settle(turn, true); // it may have ended already
    } else if (turn.stopped) {
      this.failTurn(turn, REASON.stopped);
    } else if (runner.isSessionBusy(turn.sessionId) || /already running|background task/i.test(res.error ?? '')) {
      this.lastBusyAt.set(turn.sessionId, this.now());
      this.takeBack(turn);
    } else {
      this.failTurn(turn, res.error || 'The message could not be sent.');
    }
    this.arm();
  }

  /** The message didn't go out: its answers wait again. */
  private takeBack(turn: Turn): void {
    this.turns = this.turns.filter((t) => t !== turn);
    this.entries = this.entries.filter((e) => e.turn !== turn.id || !e.stale);
    for (const e of this.entries) {
      if (e.turn !== turn.id) continue;
      e.state = 'waiting';
      delete e.turn;
    }
    this.update();
  }

  // ── How the turn ended ─────────────────────────────────────────────────────────────────────────

  /** `ended`: a turn of the chat has just ended, or may have. */
  private settle(turn: Turn, ended: boolean): void {
    const { runner, store } = this.deps;
    if (turn.phase === 'failed') {
      if (!this.resuming(turn.sessionId)) return;
      turn.phase = 'sent';
      for (const e of this.entries) {
        if (e.turn !== turn.id) continue;
        e.state = 'sent';
        delete e.reason;
      }
      this.update();
    }
    const chat = store.getSessionSummary(turn.sessionId);
    if (!chat) return this.failTurn(turn, REASON.missing);
    const limited = chat.status === 'rate_limited';
    if (ended && !limited) delete turn.cutOff; // resumed, and that turn has ended
    if (runner.isSessionBusy(turn.sessionId)) {
      delete turn.limitedAt;
      return;
    }
    if (turn.stopped) return this.failTurn(turn, REASON.stopped);
    if ((limited || turn.cutOff) && this.resuming(turn.sessionId)) return;
    if (limited) {
      turn.limitedAt ??= this.now();
      if (this.now() - turn.limitedAt >= LIMIT_GRACE_MS) this.failTurn(turn, REASON.limit, true);
      return;
    }
    if (turn.cutOff) return this.failTurn(turn, REASON.restart, true);
    const last = store.getSession(turn.sessionId)?.messages.findLast((m) => m.role === 'assistant');
    if (chat.status === 'error' || last?.isError) return this.failTurn(turn, REASON.error);
    this.turns = this.turns.filter((t) => t !== turn);
    this.entries = this.entries.filter((e) => e.turn !== turn.id);
    this.update();
  }

  private fail(entries: readonly Entry[], reason: string): void {
    for (const e of entries) {
      e.state = 'failed';
      e.reason = reason;
      delete e.urgent;
    }
    this.update();
  }

  /** `cutOff`: the message is in the chat, so resuming the chat still finishes the work. */
  private failTurn(turn: Turn, reason: string, cutOff = false): void {
    this.log(`plan update failed: ${reason}`);
    this.entries = this.entries.filter((e) => e.turn !== turn.id || !e.stale);
    const mine = this.entries.filter((e) => e.turn === turn.id);
    turn.phase = 'failed';
    delete turn.limitedAt;
    delete turn.stopped;
    if (cutOff) turn.cutOff = true;
    else {
      this.turns = this.turns.filter((t) => t !== turn);
      for (const e of mine) delete e.turn;
    }
    this.dropEmptyTurns();
    this.fail(mine, reason);
  }

  private dropEmptyTurns(): void {
    this.turns = this.turns.filter((t) => t.phase !== 'failed' || this.entries.some((e) => e.turn === t.id));
  }

  // ── After a restart ────────────────────────────────────────────────────────────────────────────

  /** The turn's own message in the chat, and the reply to it. */
  private reply(turn: Turn): { found: boolean; reply?: ChatMessage } {
    const messages = this.deps.store.getSession(turn.sessionId)?.messages ?? [];
    const at = messages.findLastIndex((m) => m.role === 'user' && m.content === turn.prompt && m.timestamp >= turn.sentAt - 1000);
    return at < 0 ? { found: false } : { found: true, reply: messages.slice(at).findLast((m) => m.role === 'assistant') };
  }

  private recoverTurn(turn: Turn, clean: boolean): void {
    if (turn.phase === 'failed' || turn.cutOff) return;
    const { found, reply } = this.reply(turn);
    // A crash can lose the last seconds of a chat, so a message that isn't there may still have arrived.
    if (!found) return this.failTurn(turn, REASON.unknown);
    turn.phase = 'sent';
    const limited = this.deps.store.getSessionSummary(turn.sessionId)?.status === 'rate_limited';
    if (!clean && !limited && !reply?.completedAt) turn.cutOff = true;
  }

  /** Answers the app was still writing when it closed: only those that reached the file count. */
  private async recoverSaving(): Promise<void> {
    for (const e of this.recovering()) {
      const root = this.deps.store.getProject(e.projectId)?.path;
      const saved = root
        ? await this.deps
            .readRoadmap(root)
            .then((raw) => (raw ? answerInFile(JSON.parse(raw), e) : null))
            .catch(() => null)
        : null;
      if (saved === null || saved === e.answer) this.commit(e.id);
      else this.abort(e.id);
    }
  }

  /** 'saving' entries from before this start; ones begun since then have a writer that finishes them. */
  private recovering(): Entry[] {
    return this.entries.filter((e) => e.state === 'saving' && this.loaded.has(e.id));
  }

  private loaded: ReadonlySet<string> = new Set();

  // ── State file, status and timer ───────────────────────────────────────────────────────────────

  private heldKeys(): Set<string> {
    return new Set(this.entries.filter((e) => !e.lifted).map((e) => JSON.stringify([e.projectId, e.taskId])));
  }

  /** After every change: saves, tells the dashboard, and lets a freed task start. False when not saved. */
  private update(): boolean {
    const saved = this.save();
    const status = this.status();
    const text = JSON.stringify(status);
    if (text !== this.lastStatus) {
      this.lastStatus = text;
      this.deps.changed(status);
    }
    const held = this.heldKeys();
    const freed = [...this.lastHeld].some((key) => !held.has(key));
    this.lastHeld = held;
    if (freed) this.deps.released();
    return saved;
  }

  private get file(): string {
    return path.join(this.deps.stateDir, FILE);
  }

  private load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { clean?: unknown; entries?: unknown; turns?: unknown };
      const turns = (Array.isArray(raw.turns) ? (raw.turns as Turn[]) : []).filter(
        (t) =>
          !!t &&
          [t.id, t.sessionId, t.prompt].every(isText) &&
          Number.isFinite(t.sentAt) &&
          ['sending', 'sent', 'failed'].includes(t.phase)
      );
      this.entries = (Array.isArray(raw.entries) ? (raw.entries as Entry[]) : []).filter(
        (e) =>
          !!e &&
          [e.id, e.projectId, e.taskId, e.decisionId, e.question, e.answer].every(isText) &&
          ['saving', 'waiting', 'sent', 'failed'].includes(e.state) &&
          (e.state !== 'sent' || turns.some((t) => t.id === e.turn))
      );
      this.turns = turns.filter((t) => this.entries.some((e) => e.turn === t.id));
      this.loaded = new Set(this.entries.map((e) => e.id));
      this.clean = raw.clean === true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`could not read ${FILE}: ${messageOf(error)}`);
    }
  }

  private save(): boolean {
    const tmp = `${this.file}.${process.pid}.tmp`;
    const text = JSON.stringify({ version: 1, clean: this.clean, entries: this.entries, turns: this.turns });
    for (let attempt = 0; ; attempt++) {
      try {
        fs.writeFileSync(tmp, text, { mode: 0o600 });
        fs.renameSync(tmp, this.file);
        return true;
      } catch (error) {
        // A virus scanner can hold the file for a moment.
        if (attempt < 3) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
          continue;
        }
        this.log(`could not save ${FILE}: ${messageOf(error)}`);
        return false;
      }
    }
  }

  private log(line: string): void {
    this.deps.log?.(`Plan sync: ${line}`);
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private disarm(): void {
    if (this.timer === null) return;
    if (this.deps.clearTimer) this.deps.clearTimer(this.timer);
    else clearTimeout(this.timer as NodeJS.Timeout);
    this.timer = null;
  }

  private arm(): void {
    this.disarm();
    if (!this.active) return;
    const now = this.now();
    let at = Number.POSITIVE_INFINITY;
    if (this.entries.some((e) => e.state === 'waiting')) at = this.due().length > 0 ? now + POLL_MS : Math.max(this.quietAt(), now + 250);
    if (this.turns.some((t) => t.phase === 'sent')) at = Math.min(at, now + TURN_POLL_MS);
    if (!Number.isFinite(at)) return;
    const fire = () => {
      this.timer = null;
      this.wake();
    };
    this.timer = this.deps.setTimer ? this.deps.setTimer(fire, at - now) : setTimeout(fire, at - now);
  }
}
