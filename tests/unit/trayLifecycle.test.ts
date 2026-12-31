import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TrayLifecycleController,
  defaultTrayIconCandidates,
  resolveTrayIconImage,
  type NativeImageLike,
  type TrayLike,
  type TrayMenuItemSpec,
  type TrayWindowLike,
} from '../../electron/trayLifecycle';

interface FakeTray extends TrayLike {
  toolTip: string | null;
  menu: TrayMenuItemSpec[] | null;
  destroyed: boolean;
  destroyCalls: number;
  listeners: Map<'click' | 'double-click', Array<() => void>>;
  emit(event: 'click' | 'double-click'): void;
}

interface FakeWindow extends TrayWindowLike {
  destroyed: boolean;
  minimized: boolean;
  visible: boolean;
  restoreCalls: number;
  showCalls: number;
  focusCalls: number;
  hideCalls: number;
}

function makeFakeWindow(initial?: { visible?: boolean; minimized?: boolean }): FakeWindow {
  const win: FakeWindow = {
    destroyed: false,
    minimized: initial?.minimized ?? false,
    visible: initial?.visible ?? true,
    restoreCalls: 0,
    showCalls: 0,
    focusCalls: 0,
    hideCalls: 0,
    isDestroyed: () => win.destroyed,
    isMinimized: () => win.minimized,
    isVisible: () => win.visible,
    restore: () => {
      win.restoreCalls++;
      win.minimized = false;
    },
    show: () => {
      win.showCalls++;
      win.visible = true;
    },
    focus: () => {
      win.focusCalls++;
    },
    hide: () => {
      win.hideCalls++;
      win.visible = false;
    },
  };
  return win;
}

function makeFakeTray(opts?: { throwOnMenu?: boolean }): FakeTray {
  const tray: FakeTray = {
    toolTip: null,
    menu: null,
    destroyed: false,
    destroyCalls: 0,
    listeners: new Map(),
    setToolTip(tip: string) {
      tray.toolTip = tip;
    },
    setContextMenu(menu: unknown) {
      if (opts?.throwOnMenu) throw new Error('menu failed');
      tray.menu = menu as TrayMenuItemSpec[];
    },
    on(event, listener) {
      const list = tray.listeners.get(event) ?? [];
      list.push(listener);
      tray.listeners.set(event, list);
    },
    isDestroyed: () => tray.destroyed,
    destroy() {
      tray.destroyCalls++;
      tray.destroyed = true;
    },
    emit(event) {
      for (const fn of tray.listeners.get(event) ?? []) fn();
    },
  };
  return tray;
}

function makeHarness(opts?: {
  platform?: NodeJS.Platform;
  createTray?: () => FakeTray | null;
  window?: FakeWindow | null;
}) {
  const win = opts?.window === undefined ? makeFakeWindow() : opts.window;
  const createdTrays: FakeTray[] = [];
  let quitCalls = 0;
  const logs: string[] = [];

  const controller = new TrayLifecycleController({
    platform: opts?.platform ?? 'win32',
    getMainWindow: () => win,
    createTray: () => {
      const t = opts?.createTray ? opts.createTray() : makeFakeTray();
      if (t) createdTrays.push(t);
      return t;
    },
    buildMenu: (template) => template,
    quitApp: () => {
      quitCalls++;
    },
    log: (msg) => logs.push(msg),
  });

  const liveTrays = () => createdTrays.filter((t) => !t.destroyed);

  const fireClose = () => {
    let prevented = false;
    const intercepted = controller.handleWindowClose({
      preventDefault: () => {
        prevented = true;
      },
    });
    return { intercepted, prevented };
  };

  return {
    controller,
    win,
    createdTrays,
    liveTrays,
    getQuitCalls: () => quitCalls,
    logs,
    fireClose,
  };
}

test('default OFF: closing window does not prevent default or hide, quits normally', () => {
  const h = makeHarness();
  assert.equal(h.controller.isEnabled(), false);
  assert.equal(h.controller.canHideToTray(), false);
  assert.equal(h.controller.shouldKeepAliveOnAllClosed(), false);
  assert.equal(h.createdTrays.length, 0);

  const res = h.fireClose();
  assert.equal(res.intercepted, false);
  assert.equal(res.prevented, false);
  assert.equal(h.win!.hideCalls, 0);
  assert.equal(h.win!.visible, true);
});

test('opt-in ON on Windows with active tray: closing window hides to tray without quitting', () => {
  const h = makeHarness();
  assert.equal(h.controller.setEnabled(true), true);
  assert.equal(h.controller.canHideToTray(), true);
  assert.equal(h.controller.shouldKeepAliveOnAllClosed(), true);
  assert.equal(h.liveTrays().length, 1);

  const tray = h.liveTrays()[0];
  assert.equal(tray.toolTip, 'Chud Code — Running in background');
  assert.ok(tray.menu);
  assert.equal(tray.menu[0]?.label, 'Show Chud Code');
  assert.equal(tray.menu[1]?.enabled, false);
  assert.equal(tray.menu[2]?.type, 'separator');
  assert.equal(tray.menu[3]?.label, 'Quit Chud Code');

  const res = h.fireClose();
  assert.equal(res.intercepted, true);
  assert.equal(res.prevented, true);
  assert.equal(h.win!.hideCalls, 1);
  assert.equal(h.win!.visible, false);
  assert.equal(h.controller.isHiddenInTray(), true);
  assert.equal(h.getQuitCalls(), 0);
});

test('opt-in ON when tray creation fails (returns null or throws): falls back to normal quit and never strands hidden window', () => {
  const nullHarness = makeHarness({ createTray: () => null });
  assert.equal(nullHarness.controller.setEnabled(true), false);
  assert.equal(nullHarness.controller.canHideToTray(), false);
  const res1 = nullHarness.fireClose();
  assert.equal(res1.intercepted, false);
  assert.equal(res1.prevented, false);
  assert.equal(nullHarness.win!.hideCalls, 0);

  const throwHarness = makeHarness({
    createTray: () => {
      throw new Error('OS tray unavailable');
    },
  });
  assert.equal(throwHarness.controller.setEnabled(true), false);
  assert.equal(throwHarness.controller.canHideToTray(), false);
  const res2 = throwHarness.fireClose();
  assert.equal(res2.intercepted, false);
  assert.equal(res2.prevented, false);
  assert.equal(throwHarness.win!.hideCalls, 0);

  const partialTray = makeFakeTray({ throwOnMenu: true });
  const menuThrowHarness = makeHarness({ createTray: () => partialTray });
  assert.equal(menuThrowHarness.controller.setEnabled(true), false);
  assert.equal(partialTray.destroyed, true);
  assert.equal(menuThrowHarness.controller.canHideToTray(), false);
  const res3 = menuThrowHarness.fireClose();
  assert.equal(res3.intercepted, false);
  assert.equal(res3.prevented, false);
});

test('if tray is externally destroyed, closing window falls back to normal quit', () => {
  const h = makeHarness();
  assert.equal(h.controller.setEnabled(true), true);
  h.liveTrays()[0].destroyed = true;
  assert.equal(h.controller.hasActiveTray(), false);
  assert.equal(h.controller.canHideToTray(), false);

  const res = h.fireClose();
  assert.equal(res.intercepted, false);
  assert.equal(res.prevented, false);
  assert.equal(h.win!.hideCalls, 0);
});

test('non-Windows platforms: setting does not create tray or intercept close', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    const h = makeHarness({ platform });
    assert.equal(h.controller.setEnabled(true), false);
    assert.equal(h.createdTrays.length, 0);
    assert.equal(h.controller.canHideToTray(), false);
    const res = h.fireClose();
    assert.equal(res.intercepted, false);
    assert.equal(res.prevented, false);
    assert.equal(h.win!.hideCalls, 0);
  }
});

test('explicit Quit via tray menu: sets quitting, destroys tray, calls quitApp, allows close', () => {
  const h = makeHarness();
  h.controller.setEnabled(true);
  h.fireClose();
  assert.equal(h.win!.visible, false);

  const tray = h.liveTrays()[0];
  const quitItem = tray.menu!.find((i) => i.label === 'Quit Chud Code');
  assert.ok(quitItem?.click);
  quitItem.click();

  assert.equal(h.controller.isQuittingApp(), true);
  assert.equal(h.liveTrays().length, 0);
  assert.equal(tray.destroyed, true);
  assert.equal(h.getQuitCalls(), 1);
  assert.equal(h.controller.shouldKeepAliveOnAllClosed(), false);

  const closeAfterQuit = h.fireClose();
  assert.equal(closeAfterQuit.intercepted, false);
  assert.equal(closeAfterQuit.prevented, false);
});

test('before-quit / relaunch / Windows session-end via markQuitting(): destroys tray and allows close', () => {
  const h = makeHarness();
  h.controller.setEnabled(true);
  assert.equal(h.liveTrays().length, 1);

  h.controller.markQuitting();
  assert.equal(h.controller.isQuittingApp(), true);
  assert.equal(h.liveTrays().length, 0);
  assert.equal(h.controller.canHideToTray(), false);
  assert.equal(h.controller.shouldKeepAliveOnAllClosed(), false);

  const res = h.fireClose();
  assert.equal(res.intercepted, false);
  assert.equal(res.prevented, false);
  assert.equal(h.win!.hideCalls, 0);

  // Re-enabling after quitting has begun must not recreate a tray.
  assert.equal(h.controller.setEnabled(true), false);
  assert.equal(h.liveTrays().length, 0);
});

test('restore flows: tray click, double-click, Show menu item, and second-instance restore and focus window', () => {
  const h = makeHarness();
  h.controller.setEnabled(true);
  const tray = h.liveTrays()[0];

  // 1) Tray click restores hidden + minimized window
  h.win!.minimized = true;
  h.fireClose();
  assert.equal(h.win!.visible, false);
  tray.emit('click');
  assert.equal(h.win!.minimized, false);
  assert.equal(h.win!.restoreCalls, 1);
  assert.equal(h.win!.visible, true);
  assert.equal(h.win!.showCalls, 1);
  assert.equal(h.win!.focusCalls, 1);
  assert.equal(h.controller.isHiddenInTray(), false);

  // 2) Tray double-click restores hidden window
  h.fireClose();
  assert.equal(h.win!.visible, false);
  tray.emit('double-click');
  assert.equal(h.win!.visible, true);
  assert.equal(h.win!.showCalls, 2);
  assert.equal(h.win!.focusCalls, 2);

  // 3) Tray context menu "Show Chud Code" restores hidden window
  h.fireClose();
  const showItem = tray.menu!.find((i) => i.label === 'Show Chud Code');
  assert.ok(showItem?.click);
  showItem.click();
  assert.equal(h.win!.visible, true);
  assert.equal(h.win!.showCalls, 3);
  assert.equal(h.win!.focusCalls, 3);

  // 4) Second-instance launch restores hidden + minimized window
  h.win!.minimized = true;
  h.fireClose();
  assert.equal(h.controller.handleSecondInstance(), true);
  assert.equal(h.win!.minimized, false);
  assert.equal(h.win!.restoreCalls, 2);
  assert.equal(h.win!.visible, true);
  assert.equal(h.win!.showCalls, 4);
  assert.equal(h.win!.focusCalls, 4);
});

test('multiple hide/restore cycles and repeated setEnabled(true) always maintain exactly 1 tray icon', () => {
  const h = makeHarness();
  for (let i = 0; i < 4; i++) {
    assert.equal(h.controller.setEnabled(true), true);
  }
  assert.equal(h.createdTrays.length, 1);
  assert.equal(h.liveTrays().length, 1);

  const tray = h.liveTrays()[0];
  for (let i = 0; i < 8; i++) {
    const closeRes = h.fireClose();
    assert.equal(closeRes.intercepted, true);
    assert.equal(h.win!.visible, false);
    tray.emit('click');
    assert.equal(h.win!.visible, true);
  }

  assert.equal(h.createdTrays.length, 1);
  assert.equal(h.liveTrays().length, 1);
});

test('disabling setting while window is hidden destroys tray AND reveals window so it is never stranded', () => {
  const h = makeHarness();
  h.controller.setEnabled(true);
  h.fireClose();
  assert.equal(h.win!.visible, false);
  assert.equal(h.liveTrays().length, 1);

  assert.equal(h.controller.setEnabled(false), false);
  assert.equal(h.liveTrays().length, 0);
  assert.equal(h.controller.canHideToTray(), false);
  assert.equal(h.win!.visible, true);
  assert.equal(h.win!.showCalls, 1);
  assert.equal(h.win!.focusCalls, 1);

  // Subsequent close now quits normally.
  const closeRes = h.fireClose();
  assert.equal(closeRes.intercepted, false);
  assert.equal(closeRes.prevented, false);
});

test('startup race: rapid enable -> disable and pending async initialize() leave 0 tray icons', async () => {
  // Synchronous rapid toggle
  const syncH = makeHarness();
  syncH.controller.setEnabled(true);
  syncH.controller.setEnabled(false);
  assert.equal(syncH.liveTrays().length, 0);
  assert.equal(syncH.controller.canHideToTray(), false);

  // Async startup read race (PR #65805): setting turned off while initial read is in flight
  const asyncH = makeHarness();
  let resolveRead!: (v: boolean) => void;
  const pendingRead = new Promise<boolean>((r) => {
    resolveRead = r;
  });
  const initPromise = asyncH.controller.initialize(() => pendingRead);

  // User turns setting OFF before startup read finishes
  asyncH.controller.setEnabled(false);
  resolveRead(true);
  const initResult = await initPromise;

  assert.equal(initResult, false);
  assert.equal(asyncH.controller.canHideToTray(), false);
  assert.equal(asyncH.liveTrays().length, 0);
  assert.equal(asyncH.createdTrays.length, 0);

  // Async startup read cancelled by markQuitting()
  const quitRaceH = makeHarness();
  let resolveQuitRead!: (v: boolean) => void;
  const quitInit = quitRaceH.controller.initialize(
    () => new Promise<boolean>((r) => {
      resolveQuitRead = r;
    })
  );
  quitRaceH.controller.markQuitting();
  resolveQuitRead(true);
  assert.equal(await quitInit, false);
  assert.equal(quitRaceH.createdTrays.length, 0);
});

test('dispose() is idempotent and cleans up active tray', () => {
  const h = makeHarness();
  h.controller.setEnabled(true);
  const tray = h.liveTrays()[0];

  h.controller.dispose();
  h.controller.dispose();
  assert.equal(tray.destroyed, true);
  assert.equal(tray.destroyCalls, 1);
  assert.equal(h.liveTrays().length, 0);
});

test('resolveTrayIconImage prefers .ico, falls back to resized .png, and returns null when none decode', () => {
  const candidates = defaultTrayIconCandidates('/app/dist-electron');
  assert.equal(candidates.length, 3);
  assert.ok(candidates[0].endsWith('icon.ico'));
  assert.ok(candidates[1].endsWith('logo.png'));
  assert.ok(candidates[2].endsWith('logo.png'));

  // Prefers .ico without resizing
  const icoImg: NativeImageLike = { isEmpty: () => false };
  const pickedIco = resolveTrayIconImage(candidates, {
    existsSync: (p) => p === candidates[0],
    createFromPath: () => icoImg,
  });
  assert.equal(pickedIco, icoImg);

  // Falls back to .png and resizes to 32x32
  let resizedTo: { width: number; height: number } | null = null;
  const resizedImg: NativeImageLike = { isEmpty: () => false };
  const pngImg: NativeImageLike = {
    isEmpty: () => false,
    resize: (opts) => {
      resizedTo = opts;
      return resizedImg;
    },
  };
  const pickedPng = resolveTrayIconImage(candidates, {
    existsSync: (p) => p === candidates[1],
    createFromPath: () => pngImg,
  });
  assert.equal(pickedPng, resizedImg);
  assert.deepEqual(resizedTo, { width: 32, height: 32 });

  // Empty / missing images return null
  const missing = resolveTrayIconImage(candidates, {
    existsSync: () => true,
    createFromPath: () => ({ isEmpty: () => true }),
  });
  assert.equal(missing, null);
});
