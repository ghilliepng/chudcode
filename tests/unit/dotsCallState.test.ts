// A live Dot call must survive missing buttons and in-page navigation, without ever inventing a call,
// a hang-up or a clickable control. Runs on fake pages only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CALL_CONTROLS_GRACE_MS,
  CALL_IDLE_CONFIRM_MS,
  CLICK_EXPIRY_MS,
  CONNECT_STALL_MS,
  NO_CALL,
  PAGE_READ_TIMEOUT_MS,
  nextCallTrack,
  type DotsCallRead,
  type DotsCallTrack,
} from '../../electron/dotsPolicy';
import { DotsService, buildReadScopedStateJs } from '../../electron/dotsService';
import { deriveDotsCompactPresentation } from '../../shared/dotsUi';
import type { DotsState } from '../../shared/types';
import { DotsFloatingWidget } from '../../src/components/DotsFloatingWidget';

const read = (over: Partial<DotsCallRead> = {}): DotsCallRead => ({ start: 0, mute: 0, end: 0, usable: false, ...over });
const CALL = read({ mute: 1, end: 1, usable: true });
const IDLE = read({ start: 1 });
const NOTHING = read();
const run = (from: DotsCallTrack, steps: [number, DotsCallRead | null][]) =>
  steps.reduce((t, [at, r]) => nextCallTrack(t, r, at), from);
const ACTIVE = nextCallTrack(NO_CALL, CALL, 0);

describe('nextCallTrack', () => {
  test('a call starts only from visible call controls', () => {
    assert.equal(ACTIVE.status, 'active');
    for (const r of [NOTHING, null, read({ mute: 2 })]) assert.deepEqual(nextCallTrack(NO_CALL, r, 0), NO_CALL);
    assert.equal(nextCallTrack(NO_CALL, IDLE, 0).status, 'idle');
    assert.equal(nextCallTrack({ status: 'idle', controlsLost: false }, NOTHING, 0).status, 'unknown');
  });

  test('a short gap keeps the call; a long one says so instead of ending it', () => {
    const during = run(ACTIVE, [[1000, NOTHING], [1000 + CALL_CONTROLS_GRACE_MS - 1, null]]);
    assert.equal(during.status, 'active');
    assert.equal(during.controlsLost, false);
    assert.deepEqual(nextCallTrack(during, CALL, 6000), ACTIVE);

    const lost = nextCallTrack(during, NOTHING, 1000 + CALL_CONTROLS_GRACE_MS);
    assert.equal(lost.status, 'unknown');
    assert.equal(lost.controlsLost, true);
    assert.equal(nextCallTrack(lost, NOTHING, 9e6).controlsLost, true, 'never silently forgotten');
    assert.deepEqual(nextCallTrack(lost, CALL, 9e6), ACTIVE);
    assert.equal(run(lost, [[9e6, IDLE], [9e6 + CALL_IDLE_CONFIRM_MS, IDLE]]).status, 'idle');
  });

  test('a gap is timed from the first miss, so a computer waking from sleep starts a new one', () => {
    assert.equal(nextCallTrack(ACTIVE, null, 8 * 3600_000).status, 'active');
  });

  test('Start call has to stay visible to end a confirmed call', () => {
    const first = nextCallTrack(ACTIVE, IDLE, 1000);
    assert.equal(first.status, 'active');
    assert.equal(nextCallTrack(first, IDLE, 1000 + CALL_IDLE_CONFIRM_MS).status, 'idle');
    // Interrupted by a sighting of the call: the count starts again
    assert.equal(run(first, [[1500, CALL], [2000, IDLE]]).status, 'active');
    assert.equal(nextCallTrack(ACTIVE, read({ start: 1, end: 1, usable: true }), 1000).status, 'active');
  });

  test('duplicate or disabled controls prove a call but end up flagged as unusable', () => {
    const twoEnds = read({ end: 2, mute: 2 });
    const t = run(ACTIVE, [[1000, twoEnds], [1000 + CALL_CONTROLS_GRACE_MS, twoEnds]]);
    assert.equal(t.status, 'active');
    assert.equal(t.controlsLost, true);
  });
});

type Button = { label: string; hiddenBy?: 'aria-hidden' | 'inert' | 'pointer'; disabled?: boolean };

/** Runs the real page-reading script against a fake DOM made of labelled buttons. */
function readFakePage(js: string, buttons: Button[]): unknown {
  const els = buttons.map((b) => ({
    isConnected: true,
    disabled: Boolean(b.disabled),
    offsetWidth: 40,
    offsetHeight: 40,
    b,
    getAttribute: (n: string) => (n === 'aria-label' ? b.label : null),
    closest: (sel: string) =>
      (b.hiddenBy === 'aria-hidden' && sel.includes('aria-hidden')) || (b.hiddenBy === 'inert' && sel.includes('inert')) ? {} : null,
    getBoundingClientRect: () => ({ width: 40, height: 40 }),
  }));
  const document = {
    hidden: false,
    querySelector: () => null,
    querySelectorAll: (sel: string) =>
      sel === 'button[aria-label]' ? els : els.filter((e) => sel.includes(`[aria-label="${e.b.label}"]`)),
  };
  const getComputedStyle = (e: { b: Button }) => ({
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    pointerEvents: e.b.hiddenBy === 'pointer' ? 'none' : 'auto',
  });
  return new Function('document', 'getComputedStyle', `return ${js}`)(document, getComputedStyle);
}

const IN_CALL: Button[] = [{ label: 'Mute microphone' }, { label: 'Hang up' }];
const OFF_CALL: Button[] = [{ label: 'Start call' }];
const hide = (hiddenBy: Button['hiddenBy']) => IN_CALL.map((b) => ({ ...b, hiddenBy }));

/** The real service over a fake page and a fake clock. */
function harness(t: { mock: { method: typeof import('node:test').mock.method } }) {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const logs: string[] = [];
  const service = new DotsService({ getMainWindow: () => null, onStateChange: () => {}, log: (m) => logs.push(m) });
  const page = {
    url: 'https://chatgpt.com/dots/abc', buttons: OFF_CALL, reads: 0, clicks: 0, action: null as unknown, fail: false,
    hang: false, audible: false, closed: 0, built: 0, reloads: 0, answerLate: [] as (() => void)[], clickJs: '',
  };
  const newView = () => ({
    webContents: {
      isDestroyed: () => false,
      getURL: () => page.url,
      isCurrentlyAudible: () => page.audible,
      close: () => void page.closed++,
      reload: () => void page.reloads++,
      executeJavaScript: async (js: string) => {
        if (js.includes('btn.click()')) {
          page.clicks++;
          page.clickJs = js;
          return page.hang ? new Promise(() => {}) : page.action;
        }
        page.reads++;
        if (page.fail) throw new Error('gone');
        const answer = readFakePage(js, page.buttons);
        return page.hang ? new Promise((r) => page.answerLate.push(() => r(answer))) : answer;
      },
    },
  });
  const inner = service as unknown as {
    view: unknown;
    attachedWindow: unknown;
    ensureView: () => unknown;
    pageReplaced: () => void;
    trackStall: (now: number) => void;
    state: DotsState;
  };
  inner.view = newView();
  inner.ensureView = () => {
    if (!inner.view) {
      page.built++;
      page.hang = false;
      page.url = 'https://chatgpt.com/dots';
      inner.view = newView();
    }
    return inner.view;
  };
  inner.state = { ...service.getState(), mounted: true };
  const tick = async (seconds = 1) => {
    let s = service.getState();
    for (let i = 0; i < seconds; i++) {
      now += 1000;
      s = await service.syncBridgeState();
    }
    return s;
  };
  const card = (s: DotsState) => deriveDotsCompactPresentation(s, null, s.timerText).mode;
  const wait = (ms: number) => void (now += ms);
  return { service, page, tick, card, logs, inner, wait, replacePage: () => inner.pageReplaced() };
}

describe('DotsService during a call', () => {
  test('missing buttons: the call and its timer hold, controls are off, and all of it recovers', async (t) => {
    for (const buttons of [[], hide('aria-hidden'), hide('inert'), hide('pointer')]) {
      const { page, tick, card } = harness(t);
      assert.equal(card(await tick()), 'ready');
      page.buttons = IN_CALL;
      const startedAt = (await tick()).callStartedAt;
      await tick(60);

      page.buttons = buttons;
      const gap = await tick(3);
      assert.equal(card(gap), 'active-call');
      assert.equal(gap.callStartedAt, startedAt);
      assert.equal(gap.timerText, '01:03');
      assert.deepEqual(gap.controls, { canStart: false, canMute: false, canEnd: false });

      const long = await tick(10);
      assert.equal(card(long), 'call-controls-lost');
      assert.equal(long.callStatus, 'unknown');

      page.buttons = IN_CALL;
      const back = await tick();
      assert.equal(card(back), 'active-call');
      assert.equal(back.callStartedAt, startedAt);
      assert.equal(back.timerText, '01:14');
      assert.deepEqual(back.controls, { canStart: false, canMute: true, canEnd: true });
      t.mock.restoreAll();
    }
  });

  test('the reported case: the official page moves to chatgpt.com/ and back without a reload', async (t) => {
    const { page, tick, card } = harness(t);
    page.buttons = IN_CALL;
    const startedAt = (await tick()).callStartedAt;
    const reads = page.reads;
    page.url = 'https://chatgpt.com/';
    assert.equal(card(await tick(3)), 'active-call');
    const away = await tick(5);
    assert.equal(card(away), 'call-controls-lost', 'not "Sign in"');
    assert.equal(page.reads, reads, 'pages outside /dots are never read');
    page.url = 'https://chatgpt.com/dots/other';
    page.buttons = [];
    assert.equal(card(await tick(2)), 'call-controls-lost', 'not "Open Official View"');
    page.buttons = IN_CALL;
    const back = await tick();
    assert.equal(card(back), 'active-call');
    assert.equal(back.callStartedAt, startedAt);
  });

  test('a call that really ended in the official view goes back to Ready, and a new one gets a new timer', async (t) => {
    const { page, tick, card } = harness(t);
    page.buttons = IN_CALL;
    const first = (await tick(5)).callStartedAt!;
    page.buttons = OFF_CALL;
    const ended = await tick(2);
    assert.equal(card(ended), 'ready');
    assert.equal(ended.callStartedAt, undefined);
    assert.equal(ended.timerText, '');
    page.buttons = IN_CALL;
    assert.ok((await tick()).callStartedAt! > first);
  });

  test('a replaced page ends the call at once, and a read of the old page is dropped', async (t) => {
    const { service, page, tick, replacePage } = harness(t);
    page.buttons = IN_CALL;
    await tick();
    const stale = service.syncBridgeState();
    replacePage();
    await stale;
    const s = service.getState();
    assert.equal(s.callStatus, 'unknown');
    assert.equal(s.callControlsLost, false);
    assert.equal(s.callStartedAt, undefined);
  });

  test('failed reads are misses, not proof that the call goes on', async (t) => {
    const { page, tick, card } = harness(t);
    page.buttons = IN_CALL;
    await tick();
    page.fail = true;
    assert.equal(card(await tick(2)), 'active-call');
    assert.equal(card(await tick(6)), 'call-controls-lost');
  });

  test('duplicate buttons are never offered for clicking', async (t) => {
    const { page, tick, card } = harness(t);
    page.buttons = IN_CALL;
    await tick();
    page.buttons = [...IN_CALL, ...IN_CALL];
    const s = await tick(2);
    assert.equal(s.callStatus, 'active');
    assert.deepEqual(s.controls, { canStart: false, canMute: false, canEnd: false });
    assert.equal(card(await tick(5)), 'call-controls-lost');
  });

  test('hang-up that could not be confirmed is reported as failed and the call stays', async (t) => {
    const { service, page, tick, card } = harness(t);
    page.buttons = IN_CALL;
    await tick();
    for (const reason of ['not-found', 'ambiguous', 'disabled', 'unverified-state']) {
      page.buttons = [];
      page.action = { ok: false, reason };
      const res = await service.dispatchCallAction('end');
      assert.equal(res.ok, false, reason);
      assert.equal(res.state.callStatus, 'active', reason);
      page.buttons = IN_CALL;
      await tick();
    }
    // Off /dots nothing is clicked at all
    page.url = 'https://chatgpt.com/';
    const clicks = page.clicks;
    assert.equal((await service.dispatchCallAction('end')).reason, 'not-on-dots');
    assert.equal(page.clicks, clicks);
    // A confirmed one ends it immediately
    page.url = 'https://chatgpt.com/dots/abc';
    page.buttons = OFF_CALL;
    page.action = { ok: true };
    const done = await service.dispatchCallAction('end');
    assert.equal(done.ok, true);
    assert.equal(card(done.state), 'ready');
  });

  test('the log names why controls were missing, once per gap, and nothing from the page', async (t) => {
    const { page, tick, logs } = harness(t);
    page.buttons = IN_CALL;
    await tick();
    logs.length = 0;
    page.buttons = [...hide('aria-hidden'), { label: 'Open Private Name’s profile' }];
    await tick(9);
    page.buttons = IN_CALL;
    await tick();
    const lines = logs.filter((l) => l.startsWith('call-controls'));
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^call-controls missing \(on \/dots\) end=0\[aria-hidden\] mute=0\[aria-hidden\] start=0 /);
    assert.match(lines[1], /^call-controls lost .*status=unknown/);
    assert.match(lines[2], /^call-controls back status=active/);
    // The call ending, and a page left with nothing to press, are logged too
    page.buttons = [...OFF_CALL, ...OFF_CALL];
    await tick(3);
    const text = logs.join('\n');
    assert.match(text, /call ended \(official Start call visible\) end=0 mute=0 start=2/);
    assert.equal(logs.filter((l) => /^start-control missing .*status=idle .*start=2/.test(l)).length, 1);
    assert.doesNotMatch(text, /Private|abc/);
  });

  test('the page script stays limited to the allowlisted labels', () => {
    const js = buildReadScopedStateJs(true);
    assert.doesNotMatch(js, /cookie|localStorage|sessionStorage|innerHTML|\.click\(|fetch\(/);
  });
});

/** Lets every already settled promise run its follow-ups. */
const flush = () => new Promise((r) => setImmediate(r));

describe('getting out of a stranded card', () => {
  const READY = { canStart: true, canMute: false, canEnd: false };

  test('muted and silent for an hour is still a call with working controls', async (t) => {
    const { service, page, tick, card } = harness(t);
    page.buttons = [{ label: 'Unmute microphone' }, { label: 'Hang up' }];
    const startedAt = (await tick()).callStartedAt;
    const s = await tick(3600);
    assert.equal(card(s), 'active-call');
    assert.equal(s.muted, true);
    assert.equal(s.callStartedAt, startedAt);
    assert.deepEqual(s.controls, { canStart: false, canMute: true, canEnd: true });
    const res = await service.recover(true);
    assert.equal(res.outcome, 'controls-back', 'a working call is never reloaded, even with a yes');
    assert.equal(page.closed + page.clicks, 0);
  });

  test('the reported case: call ends after a long mute and no single Start call is left', async (t) => {
    for (const left of [[...OFF_CALL, { label: 'Call' }], [{ label: 'Start call', disabled: true }]]) {
      const { service, page, tick, card } = harness(t);
      page.buttons = [{ label: 'Unmute microphone' }, { label: 'Hang up' }];
      await tick(13 * 60);
      page.buttons = left;
      const s = await tick(3);
      assert.equal(card(s), 'open-official');
      assert.deepEqual(s.controls, { canStart: false, canMute: false, canEnd: false });
      // The page itself shows the call is over: no question needed
      const res = await service.recover(false);
      assert.equal(res.outcome, 'reset');
      assert.deepEqual([page.closed, page.built, page.clicks], [1, 1, 0]);
      page.buttons = OFF_CALL;
      assert.equal(card(await tick()), 'ready');
      assert.equal(page.clicks, 0, 'no call is started for the user');
      t.mock.restoreAll();
    }
  });

  test('controls gone mid-call: asks before anything that could end it, then rebuilds only on a yes', async (t) => {
    const { service, page, tick, card } = harness(t);
    page.buttons = IN_CALL;
    const startedAt = (await tick()).callStartedAt;
    page.buttons = [];
    assert.equal(card(await tick(10)), 'call-controls-lost');
    const ask = await service.recover(false);
    assert.equal(ask.outcome, 'confirm');
    assert.equal(page.closed, 0);
    assert.equal(ask.state.callControlsLost, true);
    assert.equal(ask.state.callStartedAt, startedAt);

    // Controls that return while the question is open win over the yes
    page.buttons = IN_CALL;
    const back = await service.recover(true);
    assert.equal(back.outcome, 'controls-back');
    assert.equal(back.state.callStartedAt, startedAt);
    assert.equal(page.closed, 0);

    page.buttons = [];
    await tick(10);
    assert.equal((await service.recover(true)).outcome, 'reset');
    assert.equal(page.closed, 1);
    assert.equal(service.getState().callStatus, 'unknown');
    assert.equal(service.getState().callStartedAt, undefined);
    assert.equal(page.clicks, 0);
  });

  test('an unconfirmed page asks too: nothing found, off /dots, or Start call shown while sound plays', async (t) => {
    const { service, page, tick } = harness(t);
    page.buttons = [];
    await tick();
    assert.equal((await service.recover(false)).outcome, 'confirm');
    const reads = page.reads;
    page.url = 'https://chatgpt.com/';
    assert.equal((await service.recover(false)).outcome, 'confirm');
    assert.equal(page.reads, reads, 'pages outside /dots are never read');
    page.url = 'https://chatgpt.com/dots';
    page.buttons = [...OFF_CALL, ...OFF_CALL];
    page.audible = true;
    assert.equal((await service.recover(false)).outcome, 'confirm');
    assert.equal(page.closed, 0);
  });

  test('a read that never answers is given up on, and its late answer is ignored', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { service, page, tick, card } = harness(t);
    await tick();
    page.hang = true;
    page.buttons = IN_CALL;
    for (let i = 0; i < 5; i++) {
      const pending = service.syncBridgeState();
      await flush();
      t.mock.timers.tick(PAGE_READ_TIMEOUT_MS);
      const s = await pending;
      assert.equal(card(s), 'open-official', 'the last seen Start call is no longer offered');
    }
    assert.equal(page.reads, 1 + 3, 'a hung page is not flooded with reads');
    for (const answer of page.answerLate) answer();
    await flush();
    assert.equal(service.getState().callStatus, 'unknown', 'a stale answer never makes a call look active');
    page.hang = false;
    assert.equal(card(await service.syncBridgeState()), 'active-call', 'checks resume once the page answers');
  });

  test('a hung page mid-call keeps the call flagged, and Reconnect rebuilds instead of reloading', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { service, page, tick, wait } = harness(t);
    page.buttons = IN_CALL;
    await tick();
    page.hang = true;
    const drive = async <T,>(p: Promise<T>) => {
      await flush();
      wait(PAGE_READ_TIMEOUT_MS);
      t.mock.timers.tick(PAGE_READ_TIMEOUT_MS);
      return p;
    };
    assert.equal((await drive(service.syncBridgeState())).callStatus, 'active');
    const lost = await drive(drive(service.syncBridgeState()).then(() => service.syncBridgeState()));
    assert.equal(lost.callControlsLost, true);
    assert.equal((await drive(service.recover(false))).outcome, 'confirm');
    assert.equal((await drive(service.recover(true))).outcome, 'reset');
    assert.deepEqual([page.closed, page.reloads], [1, 0]);
  });

  test('failed reads: one keeps Ready, several in a row stop offering it, and it comes back', async (t) => {
    const { page, tick, card } = harness(t);
    await tick();
    page.fail = true;
    assert.equal(card(await tick()), 'ready');
    assert.equal(card(await tick(2)), 'open-official');
    page.fail = false;
    assert.equal(card(await tick()), 'ready');
  });

  test('a click the page never answers fails, frees the controls, and can not press anything later', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { service, page, tick } = harness(t);
    await tick();
    page.hang = true;
    const click = service.dispatchCallAction('start');
    await flush();
    assert.equal((await service.dispatchCallAction('start')).reason, 'busy', 'no second click meanwhile');
    assert.equal((await service.recover(true)).outcome, 'busy');
    // The page is reloaded underneath it: Electron never settles the click
    page.hang = false;
    page.buttons = OFF_CALL;
    t.mock.timers.tick(60_000);
    const res = await click;
    assert.equal(res.ok, false);
    assert.equal(res.state.callStatus, 'idle');
    assert.equal(page.clicks, 1);

    // The abandoned script, run late: it must decide before looking for a button
    const deadline = Number(/Date\.now\(\) > (\d+)/.exec(page.clickJs)?.[1]);
    const runAt = (at: number) => {
      let looked = false;
      const doc = { querySelectorAll: () => ((looked = true), []) };
      const result = new Function('document', 'Date', `return ${page.clickJs}`)(doc, { now: () => at });
      return (result as Promise<{ reason: string }>).then((r) => ({ looked, reason: r.reason }));
    };
    assert.deepEqual(await runAt(deadline + 1), { looked: false, reason: 'expired' });
    assert.deepEqual(await runAt(deadline), { looked: true, reason: 'not-found' });
    assert.equal(deadline, Date.now() + CLICK_EXPIRY_MS);

    page.action = { ok: true };
    page.buttons = IN_CALL;
    assert.equal((await service.dispatchCallAction('start')).ok, true, 'controls work again without a restart');
  });

  test('endless connecting turns into a way out', (t) => {
    const { service, card, inner } = harness(t);
    inner.state = { ...service.getState(), loading: true, callStatus: 'unknown' };
    inner.trackStall(0);
    assert.equal(card(service.getState()), 'connecting');
    inner.trackStall(CONNECT_STALL_MS);
    assert.equal(card(service.getState()), 'stalled');
    inner.state = { ...service.getState(), loading: false, callStatus: 'idle', controls: READY };
    inner.trackStall(CONNECT_STALL_MS + 1000);
    assert.equal(service.getState().connectStalled, false);
  });
});

describe('call card', () => {
  const state = (over: Partial<DotsState>): DotsState => ({
    mounted: true, visible: false, loading: false, audible: false, onDotsPage: true, dotName: 'Nova', callStatus: 'active',
    muted: false, timerText: '01:03', controls: { canStart: false, canMute: false, canEnd: false }, url: '', title: '',
    canGoBack: false, canGoForward: false, embedFailed: false, ...over,
  });
  const html = (over: Partial<DotsState>) =>
    renderToStaticMarkup(
      React.createElement(DotsFloatingWidget, {
        dotsState: state(over), expanded: false, occluded: false, onStateChange: () => {}, onSetExpanded: () => {}, onHide: () => {},
      })
    );

  test('a short gap keeps mute and hang-up in place but disabled', () => {
    const out = html({});
    assert.match(out, /01:03/);
    assert.match(out, /<button[^>]*disabled=""[^>]*aria-label="Mute microphone"/);
    assert.match(out, /<button[^>]*disabled=""[^>]*aria-label="Hang up"/);
  });

  test('a long one offers the official controls and says the call may be on, wherever the page is', () => {
    for (const over of [{}, { onDotsPage: false }, { hydrating: true }, { loading: true }]) {
      const out = html({ callStatus: 'unknown', callControlsLost: true, timerText: '', ...over });
      assert.match(out, /Call may be on/);
      assert.match(out, /Open Controls/);
      assert.match(out, /aria-label="Reconnect"/);
      assert.doesNotMatch(out, /Sign in|Open View|Connecting|Hang up|title="Call Nova"/);
    }
    assert.match(html({ callControlsLost: true }), /01:03[\s\S]*Open Controls/);
  });

  test('every state without a working control offers Reconnect, the others do not', () => {
    const settled = { callStatus: 'unknown' as const, timerText: '' };
    for (const over of [settled, { ...settled, onDotsPage: false }, { ...settled, loading: true, connectStalled: true }, { callStatus: 'idle' as const }]) {
      assert.match(html(over), /aria-label="Reconnect"/, JSON.stringify(over));
    }
    const ready = { callStatus: 'idle' as const, controls: { canStart: true, canMute: false, canEnd: false } };
    for (const over of [{}, ready, { ...settled, loading: true }]) assert.doesNotMatch(html(over), /Reconnect"/);
  });
});
