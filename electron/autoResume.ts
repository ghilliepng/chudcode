/**
 * Auto-resume after a usage-limit reset (Claude and GPT sessions; Gemini never).
 *
 * When a limit stops a running turn, the session gets `autoResume` (persisted with the session) and,
 * once the exhausted window resets, a short message goes to the same session through the normal send
 * path. One timer serves every session: it is armed for the next due one and re-armed after each
 * change (and after the PC wakes, since timers drift during sleep). Due sessions go one at a time,
 * STAGGER_MS apart, in the order they hit the limit.
 */
import type {
  AutoResumeState,
  AutoResumeWindow,
  ClaudeLimitWindow,
  Session,
  StreamEventPayload,
} from '../shared/types';
import type { LocalStore } from './store';
import type { AutoResumeHooks, RateLimitHit, TurnOrigin } from './cliRunner';

export const RESUME_PROMPT = 'Your usage limit has reset. Continue where you left off.';
export const AFTER_RESET_MS = 60_000;
export const UNKNOWN_RETRY_MS = 30 * 60_000;
export const STAGGER_MS = 10_000;
export const BUSY_RETRY_MS = 30_000;
export const STARTUP_DELAY_MS = 5_000;
export const MAX_ATTEMPTS = 2;
/** Providers whose limit windows auto-resume can read. */
export function autoResumeProvider(provider: Session['provider']): provider is 'claude' | 'codex' {
  return provider === 'claude' || provider === 'codex';
}

export const MAX_TURN_AGE_MS = 24 * 3600_000;
/** Longest single sleep: a long wait is re-checked against the clock at least this often. */
export const MAX_TIMER_MS = 15 * 60_000;

/** A window this full is used up. */
const EXHAUSTED_PCT = 99;
/** A window this full is the likely culprit (usage data can lag the limit message a little). */
const NEAR_PCT = 95;
/** A time of day this recently past means "now", not "tomorrow". */
const PAST_GRACE_MS = 5 * 60_000;
const MAX_AHEAD_MS = 8 * 24 * 3600_000;
const FIVE_HOUR_MAX_MS = 5.5 * 3600_000;

// ── reset time from the CLI's limit message ────────────────────────────

interface WallTime {
  y: number;
  mo: number; // 1..12
  d: number;
  h: number;
  mi: number;
}

function zoneParts(ms: number, timeZone: string): WallTime & { s: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  return { y: get('year'), mo: get('month'), d: get('day'), h: get('hour') % 24, mi: get('minute'), s: get('second') };
}

/** Wall-clock time in `timeZone` (this PC's zone when absent) as epoch ms. Day overflow is fine. */
function wallToEpoch(w: WallTime, timeZone?: string): number {
  if (!timeZone) return new Date(w.y, w.mo - 1, w.d, w.h, w.mi).getTime();
  const wanted = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
  let t = wanted;
  // Two passes settle the zone offset, including across a daylight-saving change.
  for (let i = 0; i < 2; i++) {
    const p = zoneParts(t, timeZone);
    t += wanted - Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  }
  return t;
}

function knownZone(raw: string | undefined): string | undefined {
  const name = (raw || '').trim();
  if (!name) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return name;
  } catch {
    return undefined; // e.g. "BST": read the time as local
  }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
const WEEKDAY = '(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day|sday|nesday|rsday|urday)?';
const DATE = `(?:today|tomorrow|${WEEKDAY}|${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}(?:\\s+\\d{4})?)`;
const CLOCK_RE = new RegExp(
  `\\bresets?(?:\\s+(?:at|on))?\\s+(?:(${DATE})(?:\\s*,)?\\s+(?:at\\s+)?)?(\\d{1,2})(?::(\\d{2}))?\\s*([ap]\\.?m\\.?(?![a-z]))?(?:\\s*\\(([^)\\n]{1,64})\\)|\\s+(UTC|GMT)\\b)?`,
  'gi'
);
const EPOCH_RE = /limit reached\s*\|\s*(\d{10,13})\b/gi;
const ISO_RE =
  /\b(?:resets?|try again|until|available)\b[^\n]{0,40}?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s?(?:Z\b|[+-]\d{2}:?\d{2}))?)/gi;
const RELATIVE_RE =
  /\b(?:resets?|try again|retry|available again)\s+(?:in|after)\s+((?:\d+\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])(?![a-z])(?:\s*(?:,|and)?\s*)?)+)/gi;

function clockMatchToEpoch(m: RegExpMatchArray, now: number): number | null {
  const [, dateRaw, hourRaw, minuteRaw, meridiem, zoneRaw, utcRaw] = m;
  if (!minuteRaw && !meridiem) return null; // "resets 3 times" is not a time
  let h = Number(hourRaw);
  const mi = Number(minuteRaw || 0);
  if (mi > 59) return null;
  if (meridiem) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (meridiem.toLowerCase().startsWith('p') ? 12 : 0);
  } else if (h > 23) return null;

  const zone = knownZone(zoneRaw || utcRaw);
  const local = new Date(now);
  const today = zone
    ? zoneParts(now, zone)
    : { y: local.getFullYear(), mo: local.getMonth() + 1, d: local.getDate() };
  const at = (y: number, mo: number, d: number) => wallToEpoch({ y, mo, d, h, mi }, zone);
  const date = (dateRaw || '').toLowerCase();

  if (!date || date === 'today') {
    const t = at(today.y, today.mo, today.d);
    return t >= now - PAST_GRACE_MS ? t : at(today.y, today.mo, today.d + 1);
  }
  if (date === 'tomorrow') return at(today.y, today.mo, today.d + 1);

  const monthWord = new RegExp(MONTH, 'i').exec(date)?.[0];
  if (monthWord) {
    const mo = MONTHS.indexOf(monthWord.slice(0, 3)) + 1;
    const day = Number(/\b(\d{1,2})(?:st|nd|rd|th)?\b/.exec(date)?.[1]);
    const year = Number(/\b(\d{4})\b/.exec(date)?.[1]) || 0;
    if (!mo || !day || day > 31) return null;
    const t = at(year || today.y, mo, day);
    // "Jan 2" read in late December means next year.
    return !year && t < now - 2 * 86_400_000 ? at(today.y + 1, mo, day) : t;
  }

  const weekday = WEEKDAYS.indexOf(date.slice(0, 3));
  if (weekday < 0) return null;
  const todayIdx = new Date(Date.UTC(today.y, today.mo - 1, today.d)).getUTCDay();
  const ahead = (weekday - todayIdx + 7) % 7;
  const t = at(today.y, today.mo, today.d + ahead);
  return t >= now - PAST_GRACE_MS ? t : at(today.y, today.mo, today.d + ahead + 7);
}

function relativeToMs(spec: string): number {
  let total = 0;
  for (const m of spec.matchAll(/(\d+)\s*([a-z]+)/gi)) {
    const unit = m[2][0].toLowerCase();
    const size = unit === 'd' ? 86_400_000 : unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : unit === 's' ? 1000 : 0;
    total += Number(m[1]) * size;
  }
  return total;
}

/**
 * The reset time (epoch ms) named in a limit message — "resets 3pm", "resets at 15:00
 * (Europe/London)", "resets Oct 9 at 10am", ISO timestamps, "try again in 2h 5m" — or null.
 * The last usable mention wins. Times already well past roll over to the next day.
 */
export function parseResetTime(text: string, now: number): number | null {
  const raw = String(text || '');
  const found: { index: number; at: number }[] = [];
  const add = (m: RegExpMatchArray, at: number | null) => {
    if (at !== null && Number.isFinite(at) && at >= now - PAST_GRACE_MS && at <= now + MAX_AHEAD_MS) {
      found.push({ index: m.index || 0, at });
    }
  };
  for (const m of raw.matchAll(EPOCH_RE)) add(m, m[1].length > 10 ? Number(m[1]) : Number(m[1]) * 1000);
  for (const m of raw.matchAll(ISO_RE)) add(m, Date.parse(m[1].replace(/ (?=\d{2}:)/, 'T').replace(/ (?=Z|[+-])/i, '')));
  for (const m of raw.matchAll(RELATIVE_RE)) {
    const ms = relativeToMs(m[1]);
    add(m, ms > 0 ? now + ms : null);
  }
  for (const m of raw.matchAll(CLOCK_RE)) add(m, clockMatchToEpoch(m, now));
  found.sort((a, b) => a.index - b.index);
  return found.length ? found[found.length - 1].at : null;
}

// ── which window is exhausted ──────────────────────────────────────────

type KnownWindow = Exclude<AutoResumeWindow, 'unknown'>;

/** Which window the limit message itself names, if any. */
export function windowNamedIn(message: string): KnownWindow | null {
  if (/\bweekly\b|\bweek limit\b|\b(?:7|seven)[- ]day\b/i.test(message)) return 'seven_day';
  if (/\b(?:5|five)[- ]hour\b|\bsession limit\b/i.test(message)) return 'five_hour';
  return null;
}

/** Model-scoped weekly windows (`seven_day_fable`) only count for sessions on that model. */
function windowKind(id: string, model: string): KnownWindow | null {
  if (id === 'five_hour' || id === 'seven_day') return id;
  const scoped = /^seven_day_([a-z]+)/.exec(id)?.[1];
  return scoped && model.toLowerCase().includes(scoped) ? 'seven_day' : null;
}

export interface WindowChoice {
  window: KnownWindow;
  resetAt: number;
  /** True when the window is actually used up (not just nearly). */
  exhausted: boolean;
}

/**
 * The window to wait for, from the usage data. Used-up windows come first, and of those the one
 * that resets last (resuming before it would only hit the limit again). Otherwise the fullest
 * nearly-used-up one, preferring the window the message names. Windows without a future reset time
 * are ignored.
 */
export function chooseResumeWindow(
  limits: ClaudeLimitWindow[],
  opts: { now: number; model?: string; message?: string }
): WindowChoice | null {
  const near: (WindowChoice & { usedPct: number })[] = [];
  for (const limit of limits) {
    const window = windowKind(limit.id, opts.model || '');
    const resetAt = limit.resetsAt ? Date.parse(limit.resetsAt) : NaN;
    if (!window || !(limit.usedPct >= NEAR_PCT) || !(resetAt > opts.now)) continue;
    near.push({ window, resetAt, usedPct: limit.usedPct, exhausted: limit.usedPct >= EXHAUSTED_PCT });
  }
  if (near.length === 0) return null;
  const full = near.filter((w) => w.exhausted).sort((a, b) => b.resetAt - a.resetAt);
  const named = windowNamedIn(opts.message || '');
  const pick =
    full[0] ||
    near.sort((a, b) => Number(b.window === named) - Number(a.window === named) || b.usedPct - a.usedPct)[0];
  return { window: pick.window, resetAt: pick.resetAt, exhausted: pick.exhausted };
}

export interface ResumePlan {
  at: number;
  window: AutoResumeWindow;
  /** The weekly limit is what ran out (needs the "weekly" setting). */
  weekly: boolean;
}

/** When to resume: usage data first, then the message's own reset time, then 30 minutes. */
export function planResume(opts: {
  now: number;
  message: string;
  model?: string;
  limits?: ClaudeLimitWindow[] | null;
}): ResumePlan {
  const { now, message } = opts;
  const after = (resetAt: number) => Math.max(resetAt, now) + AFTER_RESET_MS;
  const named = windowNamedIn(message);
  const fromUsage = chooseResumeWindow(opts.limits || [], { now, model: opts.model, message });
  // A nearly-full window of the other kind doesn't outrank what the message says ran out.
  if (fromUsage && (fromUsage.exhausted || !named || named === fromUsage.window)) {
    return { at: after(fromUsage.resetAt), window: fromUsage.window, weekly: fromUsage.window === 'seven_day' };
  }
  const parsed = parseResetTime(message, now);
  if (parsed !== null) {
    const window: KnownWindow = named || (parsed - now > FIVE_HOUR_MAX_MS ? 'seven_day' : 'five_hour');
    return { at: after(parsed), window, weekly: window === 'seven_day' };
  }
  return { at: now + UNKNOWN_RETRY_MS, window: 'unknown', weekly: named === 'seven_day' };
}

// ── scheduler ──────────────────────────────────────────────────────────

/** True when the saved schedule was made for another provider than the session has now. */
function providerChanged(s: Session): boolean {
  return !!s.autoResume && (s.autoResume.provider ?? 'claude') !== s.provider;
}

export interface AutoResumeDeps {
  store: Pick<LocalStore, 'getSession' | 'getSettings' | 'getSnapshot' | 'scheduleSave'>;
  /** The normal send path (CliRunner.sendMessage with the auto-resume mark). */
  send: (sessionId: string, prompt: string, origin: TurnOrigin) => Promise<{ ok: boolean; error?: string }>;
  isBusy: (sessionId: string) => boolean;
  /** The session's provider's limit windows, fresh (Claude: usage; GPT: Codex rate limits). */
  getLimits: (session: Session) => Promise<ClaudeLimitWindow[]>;
  emit: (event: StreamEventPayload) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class AutoResumeService implements AutoResumeHooks {
  private timer: unknown = null;
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private notBefore = 0;
  private firing = false;
  private stopped = false;
  /** Bumped by every cancel, so work that was waiting on something drops its result. */
  private readonly generations = new Map<string, number>();
  /** Sessions whose work moved elsewhere with a handoff: left alone until the user writes there. */
  private readonly handedOff = new Set<string>();
  private readonly sending = new Set<string>();

  constructor(private readonly deps: AutoResumeDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** App start: tidy saved schedules, then arm. Anything already due goes out, staggered. */
  start(): void {
    this.stopped = false;
    this.notBefore = this.now() + STARTUP_DELAY_MS;
    for (const s of this.deps.store.getSnapshot().sessions) {
      const rec = s.autoResume;
      if (!rec) continue;
      if (!this.eligible(s) || !Number.isFinite(rec.at) || !Number.isFinite(rec.attempts)) {
        this.write(s, undefined);
      } else if (rec.sentAt && !rec.gaveUp) {
        // The app closed while a resume was in flight. Retry only if it had hit the limit again.
        if (s.status !== 'rate_limited') this.write(s, undefined);
        else if (rec.attempts >= MAX_ATTEMPTS) this.write(s, { ...rec, sentAt: undefined, gaveUp: true });
        else this.write(s, { ...rec, sentAt: undefined, at: this.now() + UNKNOWN_RETRY_MS, window: 'unknown' });
      } else if (rec.sentAt) {
        this.write(s, { ...rec, sentAt: undefined });
      }
    }
    this.arm();
  }

  stop(): void {
    this.stopped = true;
    this.disarm();
  }

  /** The PC woke up: timers drifted while it slept. */
  rearm(): void {
    this.arm();
  }

  // ── hooks ────────────────────────────────────────────────────────────

  async onRateLimited(hit: RateLimitHit): Promise<void> {
    if (!hit.midTurn) return;
    const before = this.deps.store.getSession(hit.sessionId);
    if (before) this.dropIfProviderChanged(before);
    if (!before || !this.eligible(before)) return;
    if (!before.autoResume) {
      const lastUser = [...before.messages].reverse().find((m) => m.role === 'user');
      if (!lastUser || this.now() - lastUser.timestamp > MAX_TURN_AGE_MS) return;
    }
    const limitedAt = this.now();
    const generation = this.bump(hit.sessionId);
    const limits = await this.readLimits(before);
    if (this.generations.get(hit.sessionId) !== generation) return;
    const session = this.deps.store.getSession(hit.sessionId);
    if (!session || !this.eligible(session) || session.messages.length === 0) return;

    const prev = session.autoResume;
    if (prev?.sentAt && prev.sentAt > limitedAt) return; // a resume went out meanwhile
    if (prev && (prev.gaveUp || prev.attempts >= MAX_ATTEMPTS)) {
      this.write(session, { ...prev, sentAt: undefined, gaveUp: true });
      this.arm();
      return;
    }
    const plan = planResume({ now: this.now(), message: hit.text, model: session.model, limits });
    if (plan.weekly && !this.weeklyEnabled()) {
      if (prev) this.write(session, undefined);
    } else {
      this.write(session, {
        at: plan.at,
        window: plan.window,
        attempts: prev?.attempts ?? 0,
        limitedAt: prev?.limitedAt ?? limitedAt,
        origin: prev?.origin ?? hit.origin,
        provider: session.provider,
      });
    }
    this.arm();
  }

  onUserMessage(sessionId: string): void {
    this.handedOff.delete(sessionId);
    this.cancel(sessionId);
  }

  onUserStop(sessionId: string): void {
    this.cancel(sessionId);
  }

  /** A handoff from a limited session moves its work elsewhere: don't also resume it here. */
  onHandoff(fromSessionId: string): void {
    const s = this.deps.store.getSession(fromSessionId);
    if (!s || (s.status !== 'rate_limited' && !s.autoResume)) return;
    this.handedOff.add(s.id);
    this.cancel(s.id);
  }

  /** Wired to the app's broadcast. */
  observe(event: StreamEventPayload): void {
    if (event.type !== 'session-updated' && event.type !== 'run-finished') return;
    const id = event.type === 'session-updated' ? event.session?.id : event.sessionId;
    const s = id ? this.deps.store.getSession(id) : undefined;
    if (!s?.autoResume) return;
    if (s.archived || !autoResumeProvider(s.provider) || providerChanged(s)) {
      this.cancel(s.id);
    } else if (event.type === 'run-finished' && s.autoResume.sentAt && !this.sending.has(s.id) && s.status !== 'rate_limited') {
      this.cancel(s.id); // the resumed turn got through
    }
  }

  settingsChanged(): void {
    for (const s of this.deps.store.getSnapshot().sessions) {
      if (!s.autoResume) continue;
      if (!this.enabled() || (s.autoResume.window === 'seven_day' && !this.weeklyEnabled())) this.cancel(s.id);
    }
    this.arm();
  }

  // ── user actions ─────────────────────────────────────────────────────

  cancel(sessionId: string): { ok: boolean } {
    this.bump(sessionId);
    const s = this.deps.store.getSession(sessionId);
    if (!s?.autoResume) return { ok: false };
    this.write(s, undefined);
    this.arm();
    return { ok: true };
  }

  /** "Resume now": sends at once and doesn't count as an automatic attempt. */
  async resumeNow(sessionId: string): Promise<{ ok: boolean; error?: string }> {
    const s = this.deps.store.getSession(sessionId);
    if (!s?.autoResume || s.autoResume.sentAt) return { ok: false, error: 'Nothing to resume.' };
    if (!autoResumeProvider(s.provider) || providerChanged(s) || s.archived) return { ok: false, error: "This session can't be resumed." };
    if (this.deps.isBusy(sessionId)) return { ok: false, error: 'Session is busy.' };
    this.handedOff.delete(sessionId);
    this.bump(sessionId);
    const res = await this.sendResume(s, true);
    this.arm();
    return res;
  }

  // ── internals ────────────────────────────────────────────────────────

  private enabled(): boolean {
    return this.deps.store.getSettings().autoResumeAfterLimit !== false;
  }

  private weeklyEnabled(): boolean {
    return this.deps.store.getSettings().autoResumeWeeklyLimit === true;
  }

  /** Agent-tool subagents (originToolUseId) are never resumed on their own: their parent is. */
  private eligible(s: Session): boolean {
    return this.enabled() && autoResumeProvider(s.provider) && !providerChanged(s) && !s.originToolUseId && !s.archived && !this.handedOff.has(s.id);
  }

  private bump(sessionId: string): number {
    const next = (this.generations.get(sessionId) || 0) + 1;
    this.generations.set(sessionId, next);
    return next;
  }

  /** A schedule made under another provider (the session was switched since) is dropped. */
  private dropIfProviderChanged(s: Session): void {
    if (s.autoResume && providerChanged(s)) this.cancel(s.id);
  }

  private async readLimits(session: Session): Promise<ClaudeLimitWindow[] | null> {
    try {
      return await this.deps.getLimits(session);
    } catch {
      return null;
    }
  }

  private write(session: Session, state: AutoResumeState | undefined): void {
    session.autoResume = state;
    this.deps.store.scheduleSave();
    this.deps.emit({ type: 'session-updated', session });
  }

  private scheduled(): Session[] {
    return this.deps.store
      .getSnapshot()
      .sessions.filter((s) => s.autoResume && !s.autoResume.sentAt && !s.autoResume.gaveUp);
  }

  private disarm(): void {
    if (this.timer === null) return;
    if (this.deps.clearTimer) this.deps.clearTimer(this.timer);
    else clearTimeout(this.timer as NodeJS.Timeout);
    this.timer = null;
  }

  private arm(): void {
    this.disarm();
    if (this.stopped || this.firing) return; // a firing run re-arms when it ends
    const pending = this.scheduled();
    if (pending.length === 0) return;
    const nextDue = Math.min(...pending.map((s) => s.autoResume!.at));
    const when = Math.max(nextDue, this.lastSentAt + STAGGER_MS, this.notBefore);
    const delay = Math.min(Math.max(0, when - this.now()), MAX_TIMER_MS);
    const fire = () => {
      this.timer = null;
      void this.fireDue();
    };
    this.timer = this.deps.setTimer ? this.deps.setTimer(fire, delay) : setTimeout(fire, delay);
  }

  private async fireDue(): Promise<void> {
    if (this.stopped || this.firing) return;
    this.firing = true;
    try {
      const now = this.now();
      if (now < this.lastSentAt + STAGGER_MS || now < this.notBefore) return;
      const next = this.scheduled()
        .filter((s) => s.autoResume!.at <= now)
        .sort((a, b) => a.autoResume!.limitedAt - b.autoResume!.limitedAt)[0];
      if (next) await this.runDue(next);
    } catch (err) {
      console.error('[autoResume] resume failed:', err);
    } finally {
      this.firing = false;
      this.arm();
    }
  }

  private async runDue(session: Session): Promise<void> {
    if (!this.eligible(session)) {
      this.write(session, undefined);
      return;
    }
    const postpone = () =>
      this.write(session, { ...session.autoResume!, at: this.now() + BUSY_RETRY_MS });
    if (this.deps.isBusy(session.id)) {
      postpone();
      return;
    }
    // The reset time was a guess: look again before spending an attempt.
    if (session.autoResume!.window === 'unknown') {
      const generation = this.generations.get(session.id);
      const limits = await this.readLimits(session);
      if (this.generations.get(session.id) !== generation || this.deps.store.getSession(session.id) !== session) return;
      if (!session.autoResume || !this.eligible(session)) return;
      const choice = chooseResumeWindow(limits || [], { now: this.now(), model: session.model });
      if (choice?.exhausted) {
        if (choice.window === 'seven_day' && !this.weeklyEnabled()) this.write(session, undefined);
        else this.write(session, { ...session.autoResume, at: choice.resetAt + AFTER_RESET_MS, window: choice.window });
        return;
      }
      if (this.deps.isBusy(session.id)) {
        postpone();
        return;
      }
    }
    await this.sendResume(session, false);
  }

  private async sendResume(session: Session, manual: boolean): Promise<{ ok: boolean; error?: string }> {
    const before = session.autoResume!;
    const attempts = before.attempts + (manual ? 0 : 1);
    const generation = this.generations.get(session.id);
    this.lastSentAt = this.now();
    this.write(session, { ...before, attempts, sentAt: this.lastSentAt });
    // The user's own turn stays theirs, but the session tools shouldn't take this one as typed input.
    const origin: TurnOrigin = manual ? 'human' : !before.origin || before.origin === 'human' ? 'side_event' : before.origin;
    this.sending.add(session.id);
    let res: { ok: boolean; error?: string };
    try {
      res = await this.deps.send(session.id, RESUME_PROMPT, origin);
    } catch (err) {
      res = { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      this.sending.delete(session.id);
    }
    if (res.ok) return res;

    // Not delivered. Leave it alone if the user cancelled or the session went away meanwhile.
    const latest = this.deps.store.getSession(session.id);
    if (!latest || this.generations.get(session.id) !== generation) return res;
    if (manual) this.write(latest, before);
    else if (this.deps.isBusy(latest.id)) this.write(latest, { ...before, at: this.now() + BUSY_RETRY_MS });
    else if (attempts >= MAX_ATTEMPTS) this.write(latest, { ...before, attempts, gaveUp: true });
    else this.write(latest, { ...before, attempts, at: this.now() + UNKNOWN_RETRY_MS, window: 'unknown' });
    return res;
  }
}
