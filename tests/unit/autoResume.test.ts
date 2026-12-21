// Auto-resume after a usage-limit reset: reset-time parsing, window choice, scheduling,
// persistence, staggering, cancelling and giving up. Fake clock, timer, usage and send; no CLI.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AFTER_RESET_MS,
  AutoResumeService,
  BUSY_RETRY_MS,
  MAX_TIMER_MS,
  RESUME_PROMPT,
  STAGGER_MS,
  STARTUP_DELAY_MS,
  UNKNOWN_RETRY_MS,
  chooseResumeWindow,
  parseResetTime,
  planResume,
} from '../../electron/autoResume';
import { CliRunner, type AutoResumeHooks, type RateLimitHit, type TurnOrigin } from '../../electron/cliRunner';
import { LocalStore } from '../../electron/store';
import { autoResumeLabel, formatResumeTime, isResumeScheduled } from '../../shared/autoResume';
import { codexLimitsForAutoResume, type CodexRateLimits, type CodexRateWindow } from '../../shared/codex';
import { DEFAULT_SETTINGS } from '../../shared/pricing';
import type { ClaudeLimitWindow, Session, StreamEventPayload } from '../../shared/types';
import { sleep, tempDir, waitFor } from '../helpers/tmp';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Monday 30 November 2026, 12:00 UTC (London is on GMT, New York 5 h behind). */
const NOW = Date.UTC(2026, 10, 30, 12, 0);
const iso = (ms: number) => new Date(ms).toISOString();
/** A time on this PC's clock, so the expectations hold in any time zone. */
const local = (day: number, h: number, mi = 0, month = 10) => new Date(2026, month, day, h, mi).getTime();
const NOON = local(30, 12);

describe('parseResetTime', () => {
  const at = (text: string, now = NOON) => parseResetTime(text, now);

  test('time of day on this PC: 12 h and 24 h forms', () => {
    assert.equal(at('5-hour limit reached ∙ resets 3pm'), local(30, 15));
    assert.equal(at('You have hit your limit · resets 3:30 PM'), local(30, 15, 30));
    assert.equal(at('Usage limit reached. Your limit will reset at 15:00.'), local(30, 15));
    assert.equal(at('limit reached, resets at 12:30pm'), local(30, 12, 30));
    assert.equal(at('limit reached, resets 3 p.m.'), local(30, 15));
  });

  test('a time already past rolls over to the next day', () => {
    assert.equal(at('resets 3pm', local(30, 16)), local(1, 15, 0, 11));
    assert.equal(at('resets 12am', NOON), local(1, 0, 0, 11));
    assert.equal(at('resets 09:15', local(30, 23, 59)), local(1, 9, 15, 11));
  });

  test('a time only just past means now, not tomorrow', () => {
    assert.equal(at('resets 12pm', NOON + 2 * MIN), NOON);
  });

  test('named time zones', () => {
    assert.equal(parseResetTime('resets 3pm (Europe/London)', NOW), Date.UTC(2026, 10, 30, 15));
    assert.equal(parseResetTime('resets at 15:00 (Europe/London)', NOW), Date.UTC(2026, 10, 30, 15));
    assert.equal(parseResetTime('resets 10am (America/New_York)', NOW), Date.UTC(2026, 10, 30, 15));
    assert.equal(parseResetTime('resets 3am (Asia/Tokyo)', NOW), Date.UTC(2026, 10, 30, 18));
    assert.equal(parseResetTime('resets 15:00 UTC', NOW), Date.UTC(2026, 10, 30, 15));
    // Already past in that zone: the next day there
    assert.equal(parseResetTime('resets 6am (America/New_York)', NOW), Date.UTC(2026, 11, 1, 11));
  });

  test('summer time is applied for the zone', () => {
    const july = Date.UTC(2026, 6, 1, 12);
    assert.equal(parseResetTime('resets 3pm (Europe/London)', july), Date.UTC(2026, 6, 1, 14));
    // Clocks go forward on 28 March 2027: the next day's 3pm is 14:00 UTC
    const eve = Date.UTC(2027, 2, 27, 20);
    assert.equal(parseResetTime('resets 3pm (Europe/London)', eve), Date.UTC(2027, 2, 28, 14));
  });

  test('an unknown zone name falls back to local time', () => {
    assert.equal(at('resets 3pm (Mars/Olympus_Mons)'), local(30, 15));
  });

  test('dates and weekdays', () => {
    assert.equal(at('weekly limit reached · resets Dec 3 at 10am'), local(3, 10, 0, 11));
    assert.equal(at('weekly limit · resets Dec 3, 10:30am'), local(3, 10, 30, 11));
    assert.equal(at('resets 3 Dec at 10:00'), local(3, 10, 0, 11));
    assert.equal(at('resets Thursday at 9am'), local(3, 9, 0, 11));
    assert.equal(at('resets Mon 9am'), local(7, 9, 0, 11), "today's has passed: next week");
    assert.equal(at('resets tomorrow at 9am'), local(1, 9, 0, 11));
    assert.equal(parseResetTime('resets Dec 3 at 10am (Europe/London)', NOW), Date.UTC(2026, 11, 3, 10));
  });

  test('a January date read in December is next year', () => {
    assert.equal(parseResetTime('resets Jan 2 at 9am', local(29, 12, 0, 11)), new Date(2027, 0, 2, 9).getTime());
  });

  test('ISO timestamps, epoch form and relative waits', () => {
    assert.equal(parseResetTime('limit reached, resets at 2026-11-30T15:00:00Z', NOW), Date.UTC(2026, 10, 30, 15));
    assert.equal(parseResetTime('resets 2026-11-30T16:00:00+01:00', NOW), Date.UTC(2026, 10, 30, 15));
    assert.equal(parseResetTime('try again after 2026-11-30 15:00 Z', NOW), Date.UTC(2026, 10, 30, 15));
    assert.equal(parseResetTime(`Claude AI usage limit reached|${(NOW + 2 * HOUR) / 1000}`, NOW), NOW + 2 * HOUR);
    assert.equal(parseResetTime('Rate limit. Try again in 2h 5m', NOW), NOW + 2 * HOUR + 5 * MIN);
    assert.equal(parseResetTime('resets in 45 minutes', NOW), NOW + 45 * MIN);
    assert.equal(parseResetTime('retry after 30 seconds', NOW), NOW + 30_000);
  });

  test('the last mention wins', () => {
    assert.equal(at('earlier: resets 1pm\n5-hour limit reached ∙ resets 3pm'), local(30, 15));
  });

  test('nothing usable gives null', () => {
    for (const text of [
      '',
      'rate limit exceeded (429)',
      'the counter resets 3 times',
      'resets 25:00',
      'resets 13pm',
      'resets 10:75',
      'resets at 2020-01-01T00:00:00Z', // long past
      'resets in 900 hours',
      'updated 2026-11-30T15:00:00Z', // a timestamp that isn't a reset
    ]) {
      assert.equal(at(text), null, JSON.stringify(text));
    }
  });
});

const win = (id: string, usedPct: number, resetsIn: number | null = 2 * HOUR, now = NOW): ClaudeLimitWindow => ({
  id,
  label: id,
  usedPct,
  leftPct: 100 - usedPct,
  resetsAt: resetsIn === null ? undefined : iso(now + resetsIn),
});

describe('choosing the window', () => {
  const choose = (limits: ClaudeLimitWindow[], opts: { model?: string; message?: string } = {}) =>
    chooseResumeWindow(limits, { now: NOW, ...opts });

  test('the used-up 5-hour window', () => {
    assert.deepEqual(choose([win('five_hour', 100), win('seven_day', 40, 3 * DAY)]), {
      window: 'five_hour',
      resetAt: NOW + 2 * HOUR,
      exhausted: true,
    });
  });

  test('the weekly window when it is the one used up', () => {
    assert.equal(choose([win('five_hour', 30), win('seven_day', 100, 3 * DAY)])?.window, 'seven_day');
  });

  test('both used up: the later reset', () => {
    const c = choose([win('five_hour', 100), win('seven_day', 99, 3 * DAY)]);
    assert.equal(c?.window, 'seven_day');
    assert.equal(c?.resetAt, NOW + 3 * DAY);
  });

  test('nearly used up counts; a used-up one beats a nearly used-up one', () => {
    assert.equal(choose([win('five_hour', 96), win('seven_day', 20, 3 * DAY)])?.exhausted, false);
    assert.equal(choose([win('five_hour', 100), win('seven_day', 97, 3 * DAY)])?.window, 'five_hour');
  });

  test('between two nearly used-up windows the message decides', () => {
    const limits = [win('five_hour', 98), win('seven_day', 96, 3 * DAY)];
    assert.equal(choose(limits)?.window, 'five_hour');
    assert.equal(choose(limits, { message: "You've hit your weekly limit" })?.window, 'seven_day');
  });

  test('a model-scoped weekly window only counts for that model', () => {
    const limits = [win('five_hour', 10), win('seven_day_fable', 100, 3 * DAY)];
    assert.equal(choose(limits, { model: 'claude-fable-5-2' })?.window, 'seven_day');
    assert.equal(choose(limits, { model: 'claude-opus-5-5' }), null);
  });

  test('windows that are not full, have no reset or already reset are ignored', () => {
    assert.equal(choose([win('five_hour', 80)]), null);
    assert.equal(choose([win('five_hour', 100, null)]), null);
    assert.equal(choose([win('five_hour', 100, -MIN)]), null);
    assert.equal(choose([win('thirty_day', 100, DAY)]), null);
    assert.equal(choose([]), null);
  });

  const plan = (message: string, limits: ClaudeLimitWindow[] | null = null) =>
    planResume({ now: NOON, message, limits });

  test('plan: usage data first, reset + 60 s', () => {
    assert.deepEqual(planResume({ now: NOW, message: 'resets 11pm', limits: [win('five_hour', 100)] }), {
      at: NOW + 2 * HOUR + AFTER_RESET_MS,
      window: 'five_hour',
      weekly: false,
    });
  });

  test('plan: the message when usage data has nothing', () => {
    for (const limits of [null, [], [win('five_hour', 12)]]) {
      assert.deepEqual(plan('resets 3pm', limits), { at: local(30, 15) + AFTER_RESET_MS, window: 'five_hour', weekly: false });
    }
  });

  test('plan: a message reset too far off for the 5-hour window is weekly', () => {
    assert.equal(plan('limit reached · resets Dec 3 at 10am').weekly, true);
    assert.equal(plan('weekly limit reached · resets 3pm').window, 'seven_day');
  });

  test("plan: a nearly-full window of the other kind doesn't outrank the message", () => {
    const p = planResume({
      now: NOW,
      message: 'weekly limit reached · resets Dec 3 at 10am (UTC)',
      limits: [win('five_hour', 96)],
    });
    assert.equal(p.window, 'seven_day');
    assert.equal(p.at, Date.UTC(2026, 11, 3, 10) + AFTER_RESET_MS);
  });

  test('plan: nothing known means 30 minutes, then check again', () => {
    assert.deepEqual(plan('429'), { at: NOON + UNKNOWN_RETRY_MS, window: 'unknown', weekly: false });
    assert.equal(plan('weekly limit reached').weekly, true);
  });
});

// ── scheduler ──────────────────────────────────────────────────────────

interface Sent {
  id: string;
  prompt: string;
  origin: TurnOrigin;
  at: number;
}

/** A store on disk, a fake clock with one timer, fake usage and a fake send path. */
function rig(opts: { dir?: string; now?: number } = {}) {
  const dir = opts.dir || tempDir('resume');
  const store = new LocalStore(dir);
  const project = store.getSnapshot().projects[0] || store.addProject(tempDir('proj'));
  let clock = opts.now ?? NOW;
  let timer: { fn: () => void; at: number } | null = null;
  const events: StreamEventPayload[] = [];
  const sent: Sent[] = [];
  const busy = new Set<string>();
  const env = {
    limits: [win('five_hour', 100)] as ClaudeLimitWindow[],
    /** What Codex reports for GPT sessions. */
    codex: null as CodexRateLimits | null,
    usageFails: false,
    usageCalls: 0,
    /** Hold usage replies until released, to test things that happen meanwhile. */
    gate: null as Promise<void> | null,
    sendResult: { ok: true } as { ok: boolean; error?: string },
  };

  const service = new AutoResumeService({
    store,
    send: async (id, prompt, origin) => {
      sent.push({ id, prompt, origin, at: clock });
      if (env.sendResult.ok) store.getSession(id)!.status = 'running';
      return env.sendResult;
    },
    isBusy: (id) => busy.has(id),
    getLimits: async (s) => {
      env.usageCalls++;
      if (env.gate) await env.gate;
      if (env.usageFails) throw new Error('offline');
      return s.provider === 'codex' ? codexLimitsForAutoResume(env.codex) : env.limits;
    },
    emit: (e) => events.push(e),
    now: () => clock,
    setTimer: (fn, ms) => (timer = { fn, at: clock + ms }),
    clearTimer: (h) => {
      if (timer === h) timer = null;
    },
  });

  const settle = () => new Promise<void>((r) => setImmediate(r));

  /** Move the clock forward, firing the timer each time it comes due. */
  async function advance(ms: number) {
    const end = clock + ms;
    for (;;) {
      await settle();
      const next = timer as { fn: () => void; at: number } | null;
      if (!next || next.at > end) break;
      clock = Math.max(clock, next.at);
      timer = null;
      next.fn();
    }
    clock = end;
    await settle();
  }

  function session(over: Partial<Session> = {}, userAgo = 5 * MIN): Session {
    const s = store.createSession({ projectId: project.id, provider: 'claude', model: 'claude-haiku-4-5' });
    s.messages.push(
      { id: `u-${s.id}`, role: 'user', content: 'do the thing', timestamp: clock - userAgo },
      { id: `a-${s.id}`, role: 'assistant', content: '', timestamp: clock - userAgo + 1 }
    );
    return Object.assign(s, over);
  }

  /** What the runner does when a limit ends a turn. */
  async function limit(s: Session, over: Partial<RateLimitHit> = {}) {
    s.status = 'rate_limited';
    const done = service.onRateLimited({
      sessionId: s.id,
      text: "You've hit your limit",
      midTurn: true,
      origin: 'human',
      ...over,
    });
    service.observe({ type: 'run-finished', sessionId: s.id });
    await done;
  }

  function finish(s: Session, status: Session['status'] = 'idle') {
    s.status = status;
    service.observe({ type: 'run-finished', sessionId: s.id });
  }

  return {
    dir,
    store,
    service,
    env,
    sent,
    busy,
    events,
    session,
    limit,
    finish,
    advance,
    now: () => clock,
    timerIn: () => (timer ? (timer as { at: number }).at - clock : null),
  };
}

/** Time from NOW until the default 5-hour reset plus the 60 s margin. */
const DUE = 2 * HOUR + AFTER_RESET_MS;

describe('scheduling', () => {
  test('the settings default to on, weekly off', () => {
    assert.equal(DEFAULT_SETTINGS.autoResumeAfterLimit, true);
    assert.equal(DEFAULT_SETTINGS.autoResumeWeeklyLimit, false);
    assert.equal(rig().store.getSettings().autoResumeAfterLimit, true);
  });

  test('a limit that stops a turn schedules reset + 60 s and sends once when due', async () => {
    const r = rig();
    const s = r.session();
    await r.limit(s);
    assert.deepEqual(s.autoResume, { at: NOW + DUE, window: 'five_hour', attempts: 0, limitedAt: NOW, origin: 'human', provider: 'claude' });
    assert.ok(r.events.some((e) => e.type === 'session-updated' && e.session?.id === s.id));
    await r.advance(DUE - 1);
    assert.equal(r.sent.length, 0);
    await r.advance(1);
    assert.deepEqual(r.sent, [{ id: s.id, prompt: RESUME_PROMPT, origin: 'side_event', at: NOW + DUE }]);
    assert.equal(RESUME_PROMPT, 'Your usage limit has reset. Continue where you left off.');
    assert.equal(s.autoResume?.attempts, 1);
    r.finish(s);
    assert.equal(s.autoResume, undefined);
    await r.advance(DAY);
    assert.equal(r.sent.length, 1);
  });

  test('a resumed turn that fails for another reason is dropped too', async () => {
    const r = rig();
    const s = r.session();
    await r.limit(s);
    await r.advance(DUE);
    r.finish(s, 'error');
    assert.equal(s.autoResume, undefined);
  });

  test("a turn another session started keeps that origin", async () => {
    const r = rig();
    const s = r.session();
    await r.limit(s, { origin: 'peer' });
    await r.advance(DUE);
    assert.equal(r.sent[0].origin, 'peer');
  });

  test('without usage data: the reset time in the message', async () => {
    const r = rig();
    r.env.usageFails = true;
    const s = r.session();
    await r.limit(s, { text: '5-hour limit reached ∙ resets 3pm (Europe/London)' });
    assert.equal(s.autoResume?.at, Date.UTC(2026, 10, 30, 15) + AFTER_RESET_MS);
  });

  test('with nothing to go on: 30 minutes, check again, then send', async () => {
    const r = rig();
    r.env.limits = [];
    const s = r.session();
    await r.limit(s);
    assert.equal(s.autoResume?.window, 'unknown');
    assert.equal(s.autoResume?.at, NOW + UNKNOWN_RETRY_MS);
    // Still full at the check: move to the real reset without spending an attempt
    r.env.limits = [win('five_hour', 100, 3 * HOUR)];
    await r.advance(UNKNOWN_RETRY_MS);
    assert.equal(r.sent.length, 0);
    assert.deepEqual(
      { at: s.autoResume?.at, window: s.autoResume?.window, attempts: s.autoResume?.attempts },
      { at: NOW + 3 * HOUR + AFTER_RESET_MS, window: 'five_hour', attempts: 0 }
    );
    await r.advance(3 * HOUR);
    assert.equal(r.sent.length, 1);
  });

  test('an unknown reset sends after the check when nothing is full', async () => {
    const r = rig();
    r.env.limits = [];
    const s = r.session();
    await r.limit(s);
    await r.advance(UNKNOWN_RETRY_MS);
    assert.equal(r.sent.length, 1);
  });

  test('the check finding the weekly limit full drops the resume while weekly is off', async () => {
    const r = rig();
    r.env.limits = [];
    const s = r.session();
    await r.limit(s);
    r.env.limits = [win('seven_day', 100, 3 * DAY)];
    await r.advance(UNKNOWN_RETRY_MS);
    assert.equal(s.autoResume, undefined);
    assert.equal(r.sent.length, 0);
  });

  test('no schedule: idle limit, old user turn, other provider, subagent, archived, setting off', async () => {
    const r = rig();
    const idle = r.session();
    await r.limit(idle, { midTurn: false });
    const old = r.session({}, DAY + MIN);
    await r.limit(old);
    const gemini = r.session({ provider: 'antigravity' });
    await r.limit(gemini);
    const parent = r.session();
    const agent = r.session({ parentId: parent.id, originToolUseId: 'toolu_1' });
    await r.limit(agent);
    const archived = r.session({ archived: true });
    await r.limit(archived);
    const empty = r.session({ messages: [] });
    await r.limit(empty);
    r.store.updateSettings({ autoResumeAfterLimit: false });
    const off = r.session();
    await r.limit(off);
    for (const s of [idle, old, gemini, agent, archived, empty, off]) assert.equal(s.autoResume, undefined, s.id);
    assert.equal(r.timerIn(), null);
    assert.equal(r.env.usageCalls, 0);
  });

  test('a user turn just under 24 h old still counts', async () => {
    const r = rig();
    const s = r.session({}, DAY - MIN);
    await r.limit(s);
    assert.ok(s.autoResume);
  });

  test('real sub-sessions are resumed like any session', async () => {
    const r = rig();
    const parent = r.session();
    const child = r.session({ parentId: parent.id });
    await r.limit(child);
    await r.advance(DUE);
    assert.deepEqual(r.sent.map((x) => x.id), [child.id]);
  });

  test('the weekly limit needs its own setting', async () => {
    const r = rig();
    r.env.limits = [win('seven_day', 100, 3 * DAY)];
    const off = r.session();
    await r.limit(off);
    assert.equal(off.autoResume, undefined);
    r.store.updateSettings({ autoResumeWeeklyLimit: true });
    const on = r.session();
    await r.limit(on);
    assert.equal(on.autoResume?.window, 'seven_day');
    assert.equal(on.autoResume?.at, NOW + 3 * DAY + AFTER_RESET_MS);
    await r.advance(3 * DAY + AFTER_RESET_MS);
    assert.equal(r.sent.length, 1, 'a days-long wait fires despite the capped timer');
  });

  test('long waits are slept in steps, and a wake-up re-arms', async () => {
    const r = rig();
    await r.limit(r.session());
    assert.equal(r.timerIn(), MAX_TIMER_MS);
    r.service.rearm();
    assert.equal(r.timerIn(), MAX_TIMER_MS);
    r.service.stop();
    assert.equal(r.timerIn(), null);
  });

  test('a busy session is tried again shortly without spending an attempt', async () => {
    const r = rig();
    const s = r.session();
    await r.limit(s);
    r.busy.add(s.id);
    await r.advance(DUE);
    assert.equal(r.sent.length, 0);
    assert.equal(s.autoResume?.attempts, 0);
    r.busy.clear();
    await r.advance(BUSY_RETRY_MS);
    assert.equal(r.sent.length, 1);
  });
});

describe('staggering', () => {
  test('due sessions go one at a time, 10 s apart, in the order they hit the limit', async () => {
    const r = rig();
    const a = r.session();
    const b = r.session();
    const c = r.session();
    // The store lists newest first, so the order must come from when each hit the limit
    for (const s of [b, c, a]) {
      await r.limit(s);
      await r.advance(MIN);
    }
    await r.advance(DAY);
    assert.deepEqual(r.sent.map((x) => x.id), [b.id, c.id, a.id]);
    assert.equal(r.sent[1].at - r.sent[0].at, STAGGER_MS);
    assert.equal(r.sent[2].at - r.sent[1].at, STAGGER_MS);
  });
});

describe('giving up', () => {
  test('re-schedules from fresh usage data, and gives up after 2 failed attempts', async () => {
    const r = rig();
    const s = r.session();
    await r.limit(s);
    await r.advance(DUE);
    assert.equal(r.sent.length, 1);

    r.env.limits = [win('five_hour', 100, 5 * HOUR, r.now())];
    const secondReset = r.now() + 5 * HOUR;
    await r.limit(s, { origin: 'side_event' });
    assert.equal(s.autoResume?.at, secondReset + AFTER_RESET_MS);
    assert.equal(s.autoResume?.attempts, 1);
    assert.equal(s.autoResume?.limitedAt, NOW, 'keeps its place in the queue');
    assert.equal(s.autoResume?.origin, 'human', 'keeps the interrupted turn\'s origin');
    assert.equal(s.autoResume?.sentAt, undefined);

    await r.advance(5 * HOUR + AFTER_RESET_MS);
    assert.equal(r.sent.length, 2);
    await r.limit(s);
    assert.equal(s.autoResume?.gaveUp, true);
    assert.equal(s.autoResume?.sentAt, undefined);
    assert.equal(autoResumeLabel(s.autoResume, r.now()), 'Auto-resume gave up');
    assert.equal(r.timerIn(), null);

    // Another limit (say a peer's message) doesn't start it over
    await r.limit(s, { origin: 'peer' });
    assert.equal(s.autoResume?.gaveUp, true);
    await r.advance(DAY);
    assert.equal(r.sent.length, 2);
  });

  test('a second attempt after a day-old user turn is still allowed', async () => {
    const r = rig();
    r.store.updateSettings({ autoResumeWeeklyLimit: true });
    r.env.limits = [win('seven_day', 100, 3 * DAY)];
    const s = r.session();
    await r.limit(s);
    await r.advance(3 * DAY + AFTER_RESET_MS);
    r.env.limits = [win('five_hour', 100, 2 * HOUR, r.now())];
    await r.limit(s);
    assert.equal(s.autoResume?.attempts, 1);
  });

  test('a resume that cannot be sent counts, then gives up', async () => {
    const r = rig();
    r.env.sendResult = { ok: false, error: 'Claude Code CLI was not found' };
    const s = r.session();
    await r.limit(s);
    await r.advance(DUE);
    assert.equal(s.autoResume?.attempts, 1);
    assert.equal(s.autoResume?.at, r.now() + UNKNOWN_RETRY_MS);
    r.env.limits = [];
    await r.advance(UNKNOWN_RETRY_MS);
    assert.equal(r.sent.length, 2);
    assert.equal(s.autoResume?.gaveUp, true);
  });

  test('a slow usage read cannot overwrite a resume that went out meanwhile', async () => {
    const r = rig();
    const s = r.session();
    await r.limit(s);
    let release!: () => void;
    r.env.gate = new Promise<void>((res) => (release = res));
    const late = r.limit(s, { origin: 'peer' });
    await r.advance(DUE);
    assert.equal(r.sent.length, 1);
    release();
    await late;
    assert.ok(s.autoResume?.sentAt, 'still in flight');
    r.finish(s);
    assert.equal(s.autoResume, undefined);
  });
});

describe('cancelling', () => {
  async function scheduled() {
    const r = rig();
    const s = r.session();
    await r.limit(s);
    assert.ok(s.autoResume);
    return { r, s };
  }
  async function nothingSent(r: ReturnType<typeof rig>) {
    await r.advance(DAY);
    assert.equal(r.sent.length, 0);
  }

  for (const [name, act] of [
    ['the Cancel button', (r: ReturnType<typeof rig>, s: Session) => void r.service.cancel(s.id)],
    ['a user message', (r: ReturnType<typeof rig>, s: Session) => r.service.onUserMessage(s.id)],
    ['Stop', (r: ReturnType<typeof rig>, s: Session) => r.service.onUserStop(s.id)],
    [
      'archiving',
      (r: ReturnType<typeof rig>, s: Session) => {
        s.archived = true;
        r.service.observe({ type: 'session-updated', session: s });
      },
    ],
    [
      'switching provider',
      (r: ReturnType<typeof rig>, s: Session) => {
        r.store.updateSessionConfig(s.id, { provider: 'ollama' });
        r.service.observe({ type: 'session-updated', session: s });
      },
    ],
    ['clearing the chat', (r: ReturnType<typeof rig>, s: Session) => void r.store.clearSessionMessages(s.id)],
  ] as const) {
    test(`cancelled by ${name}`, async () => {
      const { r, s } = await scheduled();
      act(r, s);
      assert.equal(s.autoResume, undefined);
      await nothingSent(r);
    });
  }

  test('a deleted session is never sent to', async () => {
    const { r, s } = await scheduled();
    r.store.deleteSession(s.id);
    await nothingSent(r);
    assert.equal(r.timerIn(), null);
  });

  test('turning the setting off drops every schedule', async () => {
    const { r, s } = await scheduled();
    r.store.updateSettings({ autoResumeAfterLimit: false });
    r.service.settingsChanged();
    assert.equal(s.autoResume, undefined);
    await nothingSent(r);
  });

  test('turning the weekly option off drops only weekly schedules', async () => {
    const r = rig();
    r.store.updateSettings({ autoResumeWeeklyLimit: true });
    const short = r.session();
    await r.limit(short);
    r.env.limits = [win('seven_day', 100, 3 * DAY)];
    const weekly = r.session();
    await r.limit(weekly);
    r.store.updateSettings({ autoResumeWeeklyLimit: false });
    r.service.settingsChanged();
    assert.ok(short.autoResume);
    assert.equal(weekly.autoResume, undefined);
  });

  for (const [name, act] of [
    ['a user message', (r: ReturnType<typeof rig>, s: Session) => r.service.onUserMessage(s.id)],
    ['Stop', (r: ReturnType<typeof rig>, s: Session) => r.service.onUserStop(s.id)],
    ['a handoff', (r: ReturnType<typeof rig>, s: Session) => r.service.onHandoff(s.id)],
  ] as const) {
    test(`${name} while usage is still being read schedules nothing`, async () => {
      const r = rig();
      let release!: () => void;
      r.env.gate = new Promise<void>((res) => (release = res));
      const s = r.session();
      const pending = r.limit(s);
      act(r, s);
      release();
      await pending;
      assert.equal(s.autoResume, undefined);
      await nothingSent(r);
    });
  }
});

describe('handoff precedence', () => {
  test('a handoff after scheduling cancels it, and later limits stay with the handoff', async () => {
    const r = rig();
    const s = r.session();
    await r.limit(s);
    r.service.onHandoff(s.id);
    assert.equal(s.autoResume, undefined);
    await r.limit(s);
    assert.equal(s.autoResume, undefined);
    await r.advance(DAY);
    assert.equal(r.sent.length, 0);
  });

  test('once the user writes there again, auto-resume applies as normal', async () => {
    const r = rig();
    const s = r.session();
    s.status = 'rate_limited';
    r.service.onHandoff(s.id);
    r.service.onUserMessage(s.id);
    await r.limit(s);
    assert.ok(s.autoResume);
  });

  test('handing off a healthy session changes nothing', async () => {
    const r = rig();
    const s = r.session();
    r.service.onHandoff(s.id);
    await r.limit(s);
    assert.ok(s.autoResume);
  });
});

describe('Resume now', () => {
  test('sends at once without counting as an attempt, as the user', async () => {
    const r = rig();
    const s = r.session();
    await r.limit(s);
    assert.deepEqual(await r.service.resumeNow(s.id), { ok: true });
    assert.deepEqual(r.sent.map((x) => [x.id, x.origin]), [[s.id, 'human']]);
    assert.equal(s.autoResume?.attempts, 0);
    assert.equal((await r.service.resumeNow(s.id)).ok, false, 'already in flight');
    r.finish(s);
    assert.equal(s.autoResume, undefined);
  });

  test('still limited: scheduled again', async () => {
    const r = rig();
    const s = r.session();
    await r.limit(s);
    await r.service.resumeNow(s.id);
    await r.limit(s);
    assert.equal(s.autoResume?.at, NOW + DUE);
    assert.equal(s.autoResume?.attempts, 0);
    assert.ok(isResumeScheduled(s.autoResume));
  });

  test('after giving up it can still be tried, and stays given up if limited again', async () => {
    const r = rig();
    const s = r.session();
    s.autoResume = { at: NOW, window: 'five_hour', attempts: 2, limitedAt: NOW, gaveUp: true };
    assert.deepEqual(await r.service.resumeNow(s.id), { ok: true });
    await r.limit(s);
    assert.equal(autoResumeLabel(s.autoResume, r.now()), 'Auto-resume gave up');
  });

  test('a failed or refused send leaves the schedule as it was', async () => {
    const r = rig();
    const s = r.session();
    await r.limit(s);
    const before = { ...s.autoResume! };
    r.busy.add(s.id);
    assert.equal((await r.service.resumeNow(s.id)).ok, false);
    r.busy.clear();
    r.env.sendResult = { ok: false, error: 'no CLI' };
    assert.deepEqual(await r.service.resumeNow(s.id), { ok: false, error: 'no CLI' });
    assert.deepEqual(s.autoResume, before);
    assert.equal((await r.service.resumeNow('nope')).ok, false);
  });
});

describe('restart', () => {
  test('the schedule is saved, and a due one fires after start-up, staggered', async () => {
    const first = rig();
    const a = first.session();
    const b = first.session();
    await first.limit(a);
    await first.advance(MIN);
    await first.limit(b);
    first.service.stop();
    first.store.saveNow();

    const later = NOW + DAY;
    const second = rig({ dir: first.dir, now: later });
    assert.equal(second.store.getSession(a.id)!.autoResume?.at, NOW + DUE);
    second.service.start();
    await second.advance(STARTUP_DELAY_MS - 1);
    assert.equal(second.sent.length, 0);
    await second.advance(1 + STAGGER_MS);
    assert.deepEqual(
      second.sent.map((x) => [x.id, x.at - later]),
      [
        [a.id, STARTUP_DELAY_MS],
        [b.id, STARTUP_DELAY_MS + STAGGER_MS],
      ]
    );
  });

  test('one not yet due keeps waiting', async () => {
    const first = rig();
    const s = first.session();
    await first.limit(s);
    first.store.saveNow();
    const second = rig({ dir: first.dir, now: NOW + HOUR });
    second.service.start();
    await second.advance(HOUR);
    assert.equal(second.sent.length, 0);
    await second.advance(AFTER_RESET_MS);
    assert.equal(second.sent.length, 1);
  });

  test('start-up tidies leftovers', () => {
    const r = rig();
    const base = { at: NOW + HOUR, window: 'five_hour' as const, attempts: 1, limitedAt: NOW };
    const finished = r.session({ status: 'idle', autoResume: { ...base, sentAt: NOW } });
    const limitedAgain = r.session({ status: 'rate_limited', autoResume: { ...base, sentAt: NOW } });
    const spent = r.session({ status: 'rate_limited', autoResume: { ...base, attempts: 2, sentAt: NOW } });
    const archived = r.session({ archived: true, autoResume: { ...base } });
    const broken = r.session({ autoResume: {} as Session['autoResume'] });
    r.service.start();
    assert.equal(finished.autoResume, undefined);
    assert.equal(limitedAgain.autoResume?.at, NOW + UNKNOWN_RETRY_MS);
    assert.equal(limitedAgain.autoResume?.sentAt, undefined);
    assert.equal(spent.autoResume?.gaveUp, true);
    assert.equal(archived.autoResume, undefined);
    assert.equal(broken.autoResume, undefined);
  });
});

describe('banner text', () => {
  const base = { window: 'five_hour' as const, attempts: 0, limitedAt: NOON };

  test('time and countdown', () => {
    const at = NOON + HOUR + 12 * MIN;
    assert.equal(autoResumeLabel({ ...base, at }, NOON), `Auto-resuming at ${formatResumeTime(at, NOON)} (in 1h 12m)`);
    assert.match(autoResumeLabel({ ...base, at: NOON + 20_000 }, NOON)!, /\(in <1m\)$/);
    assert.equal(autoResumeLabel({ ...base, at: NOON - 1 }, NOON), 'Auto-resuming shortly');
  });

  test('another day is named', () => {
    const at = NOON + 3 * DAY;
    assert.ok(formatResumeTime(at, NOON).startsWith(new Date(at).toLocaleDateString([], { weekday: 'short' })));
  });

  test('nothing while in flight or without a schedule', () => {
    assert.equal(autoResumeLabel(undefined), null);
    assert.equal(autoResumeLabel({ ...base, at: NOON, sentAt: NOON }), null);
    assert.equal(isResumeScheduled({ ...base, at: NOON, gaveUp: true }), false);
  });
});

describe('CliRunner wiring (fake live process)', () => {
  function setup() {
    const store = new LocalStore(tempDir('resume-runner'));
    const runner = new CliRunner(store, () => {});
    const project = store.addProject(tempDir('proj'));
    const calls: string[] = [];
    const hits: RateLimitHit[] = [];
    const hooks: AutoResumeHooks = {
      onRateLimited: (h) => void hits.push(h),
      onUserMessage: (id) => void calls.push(`message:${id}`),
      onUserStop: (id) => void calls.push(`stop:${id}`),
    };
    runner.setAutoResumeHooks(hooks);
    // The test's own node.exe stands in for the CLI binary; the live process below takes the message.
    store.updateSettings({ customCliPaths: { claude: process.execPath } });
    const s = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku', effort: 'low' });
    const written: string[] = [];
    const child = { exitCode: null };
    const inner = runner as unknown as { liveClaude: Map<string, unknown>; activeProcesses: Map<string, unknown> };
    inner.activeProcesses.set(s.id, child);
    inner.liveClaude.set(s.id, {
      child,
      appliedModel: 'haiku',
      appliedPermissionMode: 'auto',
      appliedEffort: 'low',
      isTurnActive: () => false,
      hasBackgroundTasks: () => false,
      beginUserTurn: (_msg: unknown, _git: unknown, prompt: string) => (written.push(prompt), true),
      sendControl: () => true,
      interrupt: () => false,
    });
    const send = async (internal?: { origin?: TurnOrigin; autoResume?: boolean }) => {
      s.status = 'idle';
      return runner.sendMessage({ sessionId: s.id, prompt: 'go' }, internal);
    };
    return { runner, store, s, calls, hits, written, send };
  }

  test("only the user's own message cancels, and the resume message is marked", async () => {
    const { s, calls, send } = setup();
    assert.deepEqual(await send({ origin: 'peer' }), { ok: true });
    await send({ origin: 'side_event', autoResume: true });
    await send({ origin: 'human', autoResume: true });
    assert.deepEqual(calls, []);
    await send();
    assert.deepEqual(calls, [`message:${s.id}`]);
    assert.deepEqual(
      s.messages.filter((m) => m.role === 'user').map((m) => !!m.autoResume),
      [false, true, true, false]
    );
  });

  test('Stop is reported; quitting the app is not', () => {
    const { runner, s, calls } = setup();
    (runner as unknown as { liveClaude: Map<string, unknown> }).liveClaude.clear();
    (runner as unknown as { activeProcesses: Map<string, unknown> }).activeProcesses.clear();
    runner.stopAll();
    assert.deepEqual(calls, []);
    runner.interruptSession(s.id);
    assert.deepEqual(calls, [`stop:${s.id}`]);
  });

  test('a rate limit reaches auto-resume with its text and whether a turn was running', () => {
    const { runner, s, hits } = setup();
    const mark = (
      runner as unknown as {
        markProviderRateLimited: (s: Session, m: string, h?: { text: string; midTurn: boolean }) => void;
      }
    ).markProviderRateLimited.bind(runner);
    mark(s, 'short', { text: 'the whole message · resets 3pm', midTurn: true });
    mark(s, 'idle notice');
    assert.equal(s.status, 'rate_limited');
    assert.deepEqual(hits, [
      { sessionId: s.id, text: 'the whole message · resets 3pm', midTurn: true, origin: 'human' },
      { sessionId: s.id, text: 'idle notice', midTurn: false, origin: 'human' },
    ]);
  });
});

describe('CliRunner wiring: GPT turns', () => {
  function gptTurn() {
    const store = new LocalStore(tempDir('resume-gpt'));
    const runner = new CliRunner(store, () => {});
    const project = store.addProject(tempDir('proj'));
    const hits: RateLimitHit[] = [];
    runner.setAutoResumeHooks({ onRateLimited: (h) => void hits.push(h), onUserMessage: () => {}, onUserStop: () => {} });
    const s = store.createSession({ projectId: project.id, provider: 'codex', model: 'gpt-6.3-astra' });
    const host = (runner as unknown as { codexHost(): { turnEnded: (...a: unknown[]) => void } }).codexHost();
    const end = (info: { isError: boolean; errorText?: string; usageLimit: boolean }) => {
      s.status = 'running';
      const msg = { id: 'a1', role: 'assistant', content: '', timestamp: 1 };
      host.turnEnded(s, msg, { preTurnGit: null, cwd: project.path, ...info });
    };
    return { s, hits, end };
  }

  test('a usage limit that ended a running GPT turn reaches auto-resume as mid-turn', () => {
    const { s, hits, end } = gptTurn();
    end({ isError: true, errorText: 'GPT usage limit reached on your ChatGPT plan.', usageLimit: true });
    assert.equal(s.status, 'rate_limited');
    assert.deepEqual(hits, [
      { sessionId: s.id, text: 'GPT usage limit reached on your ChatGPT plan.', midTurn: true, origin: 'human' },
    ]);
  });

  test('a limit message from a failed start or an exited process counts too', () => {
    const { hits, end } = gptTurn();
    end({ isError: true, errorText: 'Codex: 429 too many requests, resets 3pm', usageLimit: false });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].midTurn, true);
  });

  test('a turn the user stopped, or an ordinary failure, reports no limit', () => {
    const { s, hits, end } = gptTurn();
    end({ isError: false, usageLimit: false });
    assert.equal(s.status, 'idle');
    end({ isError: true, errorText: 'Codex app-server exited with code 1.', usageLimit: false });
    assert.deepEqual(hits, []);
  });
});

// The real runner and scheduler together. The "CLI" is a small script run with node that speaks the
// same stream-json lines; the first word of each prompt picks how it answers.
const FAKE_CLI = String.raw`
if (process.argv.includes('--version')) { console.log('0.0.0 (fake)'); process.exit(0); }
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const result = (is_error, text) => say({ type: 'result', is_error, result: text, session_id: 'fake-session' });
const LIMIT = "You've hit your session limit · resets 3pm (Europe/London)";
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const line of lines) {
    const ev = JSON.parse(line);
    if (ev.type !== 'user') continue;
    const word = ev.message.content.split(' ')[0];
    if (word === 'limit') result(true, LIMIT);
    else if (word === 'die') { process.stderr.write(LIMIT, () => process.exit(1)); }
    else if (word === 'idle-notice') { result(false, 'ok'); setTimeout(() => result(true, LIMIT), 50); }
    else if (word === 'hang') { process.stderr.write(LIMIT); say({ type: 'system', subtype: 'init', session_id: 'fake-session' }); }
    else result(false, 'done');
  }
});
process.stdin.on('end', () => process.exit(0));
`;

describe('end to end with a fake CLI', () => {
  const runners: CliRunner[] = [];
  after(() => runners.forEach((r) => r.stopAll()));

  function app() {
    const dir = tempDir('resume-e2e');
    const script = path.join(dir, 'fake-cli.js');
    fs.writeFileSync(script, FAKE_CLI);
    const store = new LocalStore(path.join(dir, 'data'));
    store.updateSettings({ customCliPaths: { claude: script } });
    let offset = 0;
    let fire: (() => void) | null = null;
    let service: AutoResumeService | null = null;
    const hits: RateLimitHit[] = [];
    const runner: CliRunner = new CliRunner(store, (e) => service?.observe(e));
    runners.push(runner);
    service = new AutoResumeService({
      store,
      send: (sessionId, prompt, origin) => runner.sendMessage({ sessionId, prompt }, { origin, autoResume: true }),
      isBusy: (id) => runner.isSessionBusy(id),
      getLimits: async () => [win('five_hour', 100, HOUR, Date.now())],
      emit: () => {},
      now: () => Date.now() + offset,
      setTimer: (fn) => (fire = fn),
      clearTimer: () => (fire = null),
    });
    const inner = service;
    runner.setAutoResumeHooks({
      onRateLimited: (h) => {
        hits.push(h);
        return inner.onRateLimited(h);
      },
      onUserMessage: (id) => inner.onUserMessage(id),
      onUserStop: (id) => inner.onUserStop(id),
    });
    const project = store.addProject(tempDir('proj'));
    const s = store.createSession({ projectId: project.id, provider: 'claude', model: 'haiku' });
    return {
      runner,
      s,
      hits,
      send: (prompt: string) => runner.sendMessage({ sessionId: s.id, prompt }),
      /** Jump past the reset and run the timer. */
      comeDue: () => {
        offset += 2 * HOUR;
        assert.ok(fire, 'a timer is armed');
        fire();
      },
    };
  }

  async function until(pred: () => boolean, what: string) {
    assert.ok(await waitFor(pred, 15_000), what);
  }

  test('limit result → scheduled → resume goes to the same session → cleared', async () => {
    const a = app();
    assert.deepEqual(await a.send('limit please'), { ok: true });
    await until(() => !!a.s.autoResume, 'scheduled');
    assert.equal(a.s.status, 'rate_limited');
    assert.equal(a.hits[0].midTurn, true);
    assert.equal(a.s.autoResume!.window, 'five_hour');
    a.comeDue();
    await until(() => a.s.status === 'idle' && !a.s.autoResume, 'resumed turn finished');
    const users = a.s.messages.filter((m) => m.role === 'user');
    assert.deepEqual(users.map((m) => [m.content, !!m.autoResume]), [['limit please', false], [RESUME_PROMPT, true]]);
    assert.equal(a.s.messages[a.s.messages.length - 1].content, 'done');
  });

  test('a process that dies mid-turn with a limit message is scheduled', async () => {
    const a = app();
    await a.send('die now');
    await until(() => !!a.s.autoResume, 'scheduled');
    assert.equal(a.hits[0].midTurn, true);
  });

  test('a limit notice while the session is idle schedules nothing', async () => {
    const a = app();
    await a.send('idle-notice');
    await until(() => a.hits.length > 0, 'notice seen');
    assert.equal(a.hits[0].midTurn, false);
    assert.equal(a.s.autoResume, undefined);
  });

  test('a process the app kills mid-turn (Stop, quit) schedules nothing', async () => {
    const a = app();
    await a.send('hang on');
    await until(() => a.s.cliSessionId === 'fake-session', 'turn started');
    await sleep(100); // let the limit text on stderr arrive too
    a.runner.stopSession(a.s.id);
    await until(() => a.hits.length > 0, 'closed');
    assert.equal(a.hits[0].midTurn, false);
    assert.equal(a.s.autoResume, undefined);
  });
});

// ── GPT (codex) sessions ───────────────────────────────────────────────

const cwin = (windowMins: number | null, usedPercent: number, resetsIn: number | null = 2 * HOUR): CodexRateWindow => ({
  id: windowMins === 300 ? 'five_hour' : windowMins === 10080 ? 'weekly' : windowMins ? `w${windowMins}` : 'window',
  label: String(windowMins),
  usedPercent,
  windowMins,
  resetsAt: resetsIn === null ? null : NOW + resetsIn,
});
const codexLimits = (...windows: CodexRateWindow[]): CodexRateLimits => ({
  windows,
  planType: 'plus',
  limitReached: null,
  fetchedAt: NOW,
});
const GPT_LIMIT = 'GPT usage limit reached on your ChatGPT plan. The GPT bars under Usage show when it resets.';

describe('Codex rate limits as resume windows', () => {
  test('300 minutes is the 5-hour window, a week the weekly one, others by length', () => {
    const out = codexLimitsForAutoResume(codexLimits(cwin(300, 40), cwin(10080, 10, 3 * DAY), cwin(null, 99)));
    assert.deepEqual(
      out.map((w) => [w.id, w.usedPct, w.resetsAt]),
      [
        ['five_hour', 40, iso(NOW + 2 * HOUR)],
        ['seven_day', 10, iso(NOW + 3 * DAY)],
      ]
    );
    assert.equal(codexLimitsForAutoResume(codexLimits(cwin(60, 5)))[0].id, 'five_hour');
    assert.deepEqual(codexLimitsForAutoResume(null), []);
    assert.equal(codexLimitsForAutoResume(codexLimits(cwin(2880, 50, null)))[0].id, 'seven_day');
  });
});

describe('GPT sessions', () => {
  const gpt = (r: ReturnType<typeof rig>, over: Partial<Session> = {}) =>
    r.session({ provider: 'codex', model: 'gpt-6.3-astra', ...over });

  test('schedules from the Codex windows (not the Claude ones) and sends once when due', async () => {
    const r = rig();
    r.env.limits = [win('five_hour', 100, 4 * HOUR)]; // Claude's numbers must not be used
    r.env.codex = codexLimits(cwin(300, 100, 2 * HOUR), cwin(10080, 30, 3 * DAY));
    const s = gpt(r);
    await r.limit(s, { text: GPT_LIMIT });
    assert.deepEqual(s.autoResume, {
      at: NOW + DUE,
      window: 'five_hour',
      attempts: 0,
      limitedAt: NOW,
      origin: 'human',
      provider: 'codex',
    });
    await r.advance(DUE);
    assert.deepEqual(r.sent, [{ id: s.id, prompt: RESUME_PROMPT, origin: 'side_event', at: NOW + DUE }]);
    r.finish(s);
    assert.equal(s.autoResume, undefined);
    await r.advance(DAY);
    assert.equal(r.sent.length, 1);
  });

  test('a Claude session keeps reading the Claude windows', async () => {
    const r = rig();
    r.env.codex = codexLimits(cwin(300, 100, 4 * HOUR));
    const s = r.session();
    await r.limit(s);
    assert.equal(s.autoResume?.at, NOW + DUE);
    assert.equal(s.autoResume?.provider, 'claude');
  });

  test("falls back to the message's reset time when Codex has nothing", async () => {
    const r = rig();
    r.env.codex = null;
    const s = gpt(r);
    await r.limit(s, { text: `${GPT_LIMIT} Try again at 15:00 UTC, resets 15:00 UTC` });
    assert.equal(s.autoResume?.at, Date.UTC(2026, 10, 30, 15) + AFTER_RESET_MS);
    assert.equal(s.autoResume?.window, 'five_hour');
  });

  test('Codex data failing falls back to the message too', async () => {
    const r = rig();
    r.env.usageFails = true;
    const s = gpt(r);
    await r.limit(s, { text: 'usage limit reached, resets 15:00 UTC' });
    assert.equal(s.autoResume?.at, Date.UTC(2026, 10, 30, 15) + AFTER_RESET_MS);
  });

  test('nothing to go on: 30 minutes, then looks at the Codex windows again', async () => {
    const r = rig();
    const s = gpt(r);
    await r.limit(s, { text: GPT_LIMIT });
    assert.equal(s.autoResume?.window, 'unknown');
    r.env.codex = codexLimits(cwin(300, 100, 3 * HOUR));
    await r.advance(UNKNOWN_RETRY_MS);
    assert.equal(r.sent.length, 0);
    assert.equal(s.autoResume?.at, NOW + 3 * HOUR + AFTER_RESET_MS);
    await r.advance(3 * HOUR);
    assert.equal(r.sent.length, 1);
  });

  test('the weekly window needs the weekly setting', async () => {
    const r = rig();
    r.env.codex = codexLimits(cwin(300, 40), cwin(10080, 100, 3 * DAY));
    const off = gpt(r);
    await r.limit(off, { text: GPT_LIMIT });
    assert.equal(off.autoResume, undefined);
    r.store.updateSettings({ autoResumeWeeklyLimit: true });
    const on = gpt(r);
    await r.limit(on, { text: GPT_LIMIT });
    assert.equal(on.autoResume?.window, 'seven_day');
    assert.equal(on.autoResume?.at, NOW + 3 * DAY + AFTER_RESET_MS);
  });

  test('a limit that did not stop a running turn (the user interrupted) schedules nothing', async () => {
    const r = rig();
    r.env.codex = codexLimits(cwin(300, 100));
    const s = gpt(r);
    await r.limit(s, { midTurn: false });
    assert.equal(s.autoResume, undefined);
    assert.equal(r.env.usageCalls, 0);
    assert.equal(r.timerIn(), null);
  });

  test('Stop cancels a scheduled resume', async () => {
    const r = rig();
    r.env.codex = codexLimits(cwin(300, 100));
    const s = gpt(r);
    await r.limit(s);
    assert.ok(s.autoResume);
    r.service.onUserStop(s.id);
    assert.equal(s.autoResume, undefined);
    await r.advance(DAY);
    assert.equal(r.sent.length, 0);
  });

  test('switching provider cancels, both ways, and a stale schedule is never sent', async () => {
    for (const [from, to] of [
      ['codex', 'claude'],
      ['claude', 'codex'],
      ['codex', 'antigravity'],
    ] as const) {
      const r = rig();
      r.env.codex = codexLimits(cwin(300, 100));
      const s = r.session({ provider: from });
      await r.limit(s);
      assert.equal(s.autoResume?.provider, from);
      r.store.updateSessionConfig(s.id, { provider: to });
      r.service.observe({ type: 'session-updated', session: s });
      assert.equal(s.autoResume, undefined, `${from} -> ${to}`);
      await r.advance(DAY);
      assert.equal(r.sent.length, 0, `${from} -> ${to}`);
    }
  });

  test('a schedule left behind by a switch that was never observed is dropped when due', async () => {
    const r = rig();
    r.env.codex = codexLimits(cwin(300, 100));
    const s = gpt(r);
    await r.limit(s);
    s.provider = 'claude'; // no session-updated reached auto-resume
    await r.advance(DAY);
    assert.equal(r.sent.length, 0);
    assert.equal(s.autoResume, undefined);
  });

  test('a record saved before providers were stored belongs to Claude', () => {
    const r = rig();
    const claude = r.session();
    claude.autoResume = { at: NOW + HOUR, window: 'five_hour', attempts: 0, limitedAt: NOW };
    const moved = gpt(r);
    moved.autoResume = { at: NOW + HOUR, window: 'five_hour', attempts: 0, limitedAt: NOW };
    r.service.start();
    assert.ok(claude.autoResume);
    assert.equal(moved.autoResume, undefined);
  });

  test('Gemini never schedules, whatever the limits say', async () => {
    const r = rig();
    r.env.codex = codexLimits(cwin(300, 100));
    const s = r.session({ provider: 'antigravity' });
    await r.limit(s, { text: 'usage limit reached, resets 15:00 UTC' });
    assert.equal(s.autoResume, undefined);
    assert.equal(r.timerIn(), null);
    assert.equal(r.env.usageCalls, 0);
    s.autoResume = { at: NOW, window: 'five_hour', attempts: 0, limitedAt: NOW, provider: 'claude' };
    assert.deepEqual(await r.service.resumeNow(s.id), { ok: false, error: "This session can't be resumed." });
    assert.equal(r.sent.length, 0);
  });

  test('Resume now works for a GPT session, and a busy one waits', async () => {
    const r = rig();
    r.env.codex = codexLimits(cwin(300, 100));
    const s = gpt(r);
    await r.limit(s);
    r.busy.add(s.id);
    assert.deepEqual(await r.service.resumeNow(s.id), { ok: false, error: 'Session is busy.' });
    r.busy.delete(s.id);
    assert.deepEqual(await r.service.resumeNow(s.id), { ok: true });
    assert.deepEqual(r.sent.map((x) => [x.id, x.origin]), [[s.id, 'human']]);
    assert.equal(s.autoResume?.attempts, 0);
  });

  test('a resumed turn that hits the limit again is scheduled again', async () => {
    const r = rig();
    r.env.codex = codexLimits(cwin(300, 100));
    const s = gpt(r);
    await r.limit(s);
    await r.advance(DUE);
    assert.equal(s.autoResume?.attempts, 1);
    await r.limit(s);
    assert.equal(s.autoResume?.attempts, 1);
    assert.equal(s.autoResume?.sentAt, undefined);
    assert.equal(s.autoResume?.provider, 'codex');
  });
});
