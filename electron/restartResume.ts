/**
 * Resumes what a restart cut off: the chats that were working when Chud Code last closed carry on a few
 * seconds after the next start. A card shows them and can cancel. After a crash the card only offers it,
 * so a chat that brings the app down can't do so again on every start.
 *
 * - A close (quit, relaunch, update) writes the ids of the working sessions to interrupted-runs.json
 *   before they are stopped; the next start reads and deletes it, so it only ever covers that one close.
 * - No file means a crash (state.json still says "running") or a close by a build older than this one
 *   (see stoppedTogether).
 * - Only main chats get a message. Sub-sessions that were cut off are named in it, so the chat that
 *   started them decides what still needs doing.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { InterruptedChats, Session, StreamEventPayload } from '../shared/types';
import { isSessionActivelyWorking } from '../shared/threadList';
import type { LocalStore } from './store';

const FILE = 'interrupted-runs.json';
/** Time to cancel, counted from when the window can show the card. */
export const AUTO_DELAY_MS = 6_000;
/** Gap between two resumed chats, so a dozen CLIs don't all start at once. */
const GAP_MS = 1_000;
/** Closing stops every session in one go: their updatedAt values are at most this far apart. */
const SAME_STOP_MS = 1_000;

export interface RestartResumeDeps {
  store: Pick<LocalStore, 'getSnapshot' | 'getSession' | 'getSessionSummary' | 'getDataDir' | 'runningOnDisk'>;
  send: (sessionId: string, prompt: string) => Promise<{ ok: boolean; error?: string }>;
  isBusy: (sessionId: string) => boolean;
  emit: (event: StreamEventPayload) => void;
  gapMs?: number;
  autoDelayMs?: number;
}

function quoted(s: Session): string {
  return `"${s.title.replace(/["\s]+/g, ' ').trim().slice(0, 100)}" (local_${s.id})`;
}

export function restartPrompt(selfInterrupted: boolean, subs: readonly Session[]): string {
  const parts: string[] = [];
  if (selfInterrupted) {
    parts.push(
      'Chud Code was restarted while you were working, which cut your last turn off. Continue where you left off. Background commands and subagents you had running have stopped; start them again if you still need them.'
    );
  }
  if (subs.length > 0) {
    parts.push(
      `${selfInterrupted ? 'These sessions you started were cut off too' : 'Chud Code was restarted while sessions you started were working, which cut them off'}: ${subs.map(quoted).join(', ')}. ` +
        'Use send_message to tell each one that still has work left that Chud Code restarted and it should continue where it left off.'
    );
  }
  return parts.join('\n\n');
}

export class RestartResumeService {
  /** Sessions the last close cut off and nobody has resumed or dismissed. */
  private readonly pending = new Set<string>();
  private readonly captured = new Set<string>();
  private readonly sending = new Set<string>();
  private readonly errors = new Map<string, string>();
  /** Resuming on its own is still ahead. */
  private auto = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: RestartResumeDeps) {}

  private get file(): string {
    return path.join(this.deps.store.getDataDir(), FILE);
  }

  /** App start: work out what the last close cut off. */
  start(): void {
    let ids: unknown = null;
    try {
      ids = JSON.parse(fs.readFileSync(this.file, 'utf8'))?.sessions;
    } catch {
      // no clean close by this build, or unreadable
    }
    fs.rmSync(this.file, { force: true });
    const crashed = !Array.isArray(ids) && this.deps.store.runningOnDisk.length > 0;
    if (!Array.isArray(ids)) ids = crashed ? this.deps.store.runningOnDisk : this.stoppedTogether();
    for (const id of ids as unknown[]) {
      const s = typeof id === 'string' ? this.deps.store.getSessionSummary(id) : undefined;
      if (s && !s.archived && !s.originToolUseId) this.pending.add(s.id);
    }
    this.auto = !crashed && this.groups().size > 0;
  }

  /** The window is up and showing the card: count down to resuming. */
  windowReady(): void {
    if (!this.auto || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.auto) void this.resume();
    }, this.deps.autoDelayMs ?? AUTO_DELAY_MS);
  }

  private stopAuto(): void {
    this.auto = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * Builds before this one saved every session as idle when they closed. What gives the stopped ones
   * away: they were all stamped at the same moment, the last one in the file, with a reply left open.
   */
  private stoppedTogether(): string[] {
    const sessions = this.deps.store.getSnapshot().sessions.filter((s) => s && !s.originToolUseId);
    const last = sessions.reduce((max, s) => Math.max(max, s.updatedAt || 0), 0);
    const stopped = sessions.filter((s) => s.status === 'idle' && last - (s.updatedAt || 0) <= SAME_STOP_MS);
    const cutOff = stopped.some((s) => {
      const reply = this.deps.store.getSession(s.id)?.messages.at(-1);
      return reply?.role === 'assistant' && !reply.completedAt;
    });
    return cutOff ? stopped.map((s) => s.id) : [];
  }

  /** The app is closing: remember what is working. Call before the sessions are stopped. */
  capture(): void {
    for (const s of this.deps.store.getSnapshot().sessions) {
      if (s && !s.originToolUseId && !s.archived && isSessionActivelyWorking(s)) this.captured.add(s.id);
    }
    // Closed again before these got their turn: they are still due.
    for (const [id, group] of this.groups()) {
      if (!this.auto && !this.sending.has(id)) continue;
      if (group.self) this.captured.add(id);
      for (const s of group.subs) this.captured.add(s.id);
    }
    this.stopAuto();
    try {
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), sessions: [...this.captured] }));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error('[restartResume] could not save the working chats:', err);
    }
  }

  /** The chat that answers for a session: up through the sessions that started it. */
  private mainOf(s: Session): Session {
    let cur = s;
    for (let i = 0; i < 8 && cur.parentId && cur.startedBy === cur.parentId && !cur.detached; i++) {
      const parent = this.deps.store.getSessionSummary(cur.parentId);
      if (!parent || parent.archived) break;
      cur = parent;
    }
    return cur;
  }

  private groups(): Map<string, { main: Session; self: boolean; subs: Session[] }> {
    const out = new Map<string, { main: Session; self: boolean; subs: Session[] }>();
    for (const id of this.pending) {
      const s = this.deps.store.getSessionSummary(id);
      if (!s || s.archived) continue;
      const main = this.mainOf(s);
      const group = out.get(main.id) ?? { main, self: false, subs: [] };
      if (main.id === s.id) group.self = true;
      else group.subs.push(s);
      out.set(main.id, group);
    }
    return out;
  }

  state(): InterruptedChats {
    const chats = [...this.groups().values()].map(({ main, subs }) => ({
      sessionId: main.id,
      title: main.title,
      projectId: main.projectId,
      subSessions: subs.map((s) => s.title),
      resuming: this.sending.has(main.id),
      ...(this.errors.has(main.id) ? { error: this.errors.get(main.id) } : {}),
    }));
    return { chats, auto: this.auto };
  }

  private drop(mainId: string): void {
    const group = this.groups().get(mainId);
    if (!group) return;
    this.pending.delete(mainId);
    for (const s of group.subs) this.pending.delete(s.id);
    this.changed();
  }

  private changed(): void {
    this.deps.emit({ type: 'interrupted-chats', interruptedChats: this.state() });
  }

  /** Leaves these main chats stopped. Ones already being resumed carry on. */
  dismiss(sessionIds: readonly string[]): void {
    for (const id of sessionIds) if (!this.sending.has(id)) this.drop(id);
  }

  /** Sends the resume message to these main chats (all of them without ids). Failed ones stay listed. */
  async resume(sessionIds?: readonly string[]): Promise<void> {
    if (!sessionIds) this.stopAuto();
    const groups = this.groups();
    const ids = (sessionIds ?? [...groups.keys()]).filter((id) => groups.has(id) && !this.sending.has(id));
    if (ids.length === 0) return;
    for (const id of ids) {
      this.sending.add(id);
      this.errors.delete(id);
    }
    this.changed();
    const sends: Promise<void>[] = [];
    let first = true;
    for (const id of ids) {
      if (!first) await new Promise((r) => setTimeout(r, this.deps.gapMs ?? GAP_MS));
      first = false;
      const group = this.groups().get(id);
      if (!group || this.deps.isBusy(id)) {
        // Written to by hand meanwhile: it is already going again.
        this.sending.delete(id);
        this.drop(id);
        continue;
      }
      sends.push(
        this.deps
          .send(id, restartPrompt(group.self, group.subs))
          .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
          .then((res) => {
            this.sending.delete(id);
            if (res.ok) this.drop(id);
            else {
              this.errors.set(id, res.error || 'Could not send the message.');
              this.changed();
            }
          })
      );
    }
    await Promise.all(sends);
  }

  /** Wired to the app's broadcast: a chat that is working again, or archived, needs no resuming. */
  observe(event: StreamEventPayload): void {
    if (this.pending.size === 0 || event.type !== 'session-updated' || !event.session) return;
    const s = event.session;
    if (this.sending.has(s.id) || (s.status !== 'running' && !s.archived)) return;
    if (this.groups().has(s.id)) this.drop(s.id);
    else if (this.pending.delete(s.id)) this.changed();
  }
}
