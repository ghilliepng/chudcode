import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHAT_BASE_PADDING_PX,
  CHAT_SCROLLBAR_GUTTER_PX,
  computeChatCenterExtraRight,
} from '../../src/utils/chatCenterLayout';

function resultingGeometry(windowWidth: number, paneLeft: number, paneRight: number) {
  const extraRight = computeChatCenterExtraRight({ windowWidth, paneLeft, paneRight });
  const sideInset = CHAT_BASE_PADDING_PX + CHAT_SCROLLBAR_GUTTER_PX;
  const boxLeft = paneLeft + sideInset;
  const boxRight = paneRight - sideInset - extraRight;
  const boxWidth = boxRight - boxLeft;
  const desiredColW = Math.max(600, Math.min(1100, windowWidth * 0.415));
  const colW = Math.min(desiredColW, boxWidth);
  const center = (boxLeft + boxRight) / 2;
  const colLeft = center - colW / 2;
  const colRight = center + colW / 2;
  return { extraRight, boxLeft, boxRight, boxWidth, desiredColW, colW, center, colLeft, colRight };
}

describe('computeChatCenterExtraRight', () => {
  test('centres main column at exact 50% of full window in default desktop layout', () => {
    for (const w of [1280, 1440, 1600, 1920, 2560]) {
      const g = resultingGeometry(w, 308, w);
      assert.equal(g.extraRight, 308, `window ${w}px should mirror sidebar offset`);
      assert.equal(g.center, w / 2, `window ${w}px centreline should be exact 50%`);
      assert.equal(g.colW, g.desiredColW, `window ${w}px should preserve column width`);
      assert.ok(g.colLeft >= 308 + 30, `window ${w}px should clear sidebar`);
      assert.ok(g.colRight <= w - 30, `window ${w}px should clear right edge`);
    }
  });

  test('tracks resized floating sidebar while staying centred at 50% when clearance allows', () => {
    const gMin = resultingGeometry(1920, 264, 1920);
    assert.equal(gMin.center, 960);
    assert.equal(gMin.extraRight, 264);

    const gMax = resultingGeometry(1920, 456, 1920);
    assert.equal(gMax.center, 960);
    assert.equal(gMax.extraRight, 456);
    assert.ok(gMax.colLeft >= 456 + 30);
  });

  test('clamps centreline on narrow windows to prevent sidebar overlap without shrinking column early', () => {
    const g = resultingGeometry(1100, 308, 1100);
    assert.equal(g.colW, 600);
    assert.equal(g.colLeft, 308 + 30);
    assert.equal(g.center, 308 + 30 + 300);
    assert.ok(g.extraRight > 0 && g.extraRight < 308);
  });

  test('drops extra right padding completely when pane is narrower than min column width', () => {
    const g = resultingGeometry(900, 308, 900);
    assert.equal(g.extraRight, 0);
    assert.equal(g.colW, 900 - 308 - 60);
    assert.equal(g.center, (308 + 900) / 2);
  });

  test('adapts when right-side docked panels open', () => {
    // Narrower right panel (e.g. FileBrowserPane 276px < sidebar 308px): still exact 50%
    const withFileBrowser = resultingGeometry(1920, 308, 1920 - 276);
    assert.equal(withFileBrowser.center, 960);
    assert.equal(withFileBrowser.extraRight, 32);
    assert.equal(withFileBrowser.colW, withFileBrowser.desiredColW);

    // Wider right panel (e.g. DockPanel 556px > sidebar 308px): centres cleanly in remaining pane
    const withDockPanel = resultingGeometry(1920, 308, 1920 - 556);
    assert.equal(withDockPanel.extraRight, 0);
    assert.equal(withDockPanel.center, (308 + (1920 - 556)) / 2);
    assert.equal(withDockPanel.colW, withDockPanel.desiredColW);
    assert.ok(withDockPanel.colRight <= 1920 - 556 - 30);
  });

  test('returns 0 on invalid or collapsed pane dimensions', () => {
    assert.equal(computeChatCenterExtraRight({ windowWidth: 0, paneLeft: 308, paneRight: 0 }), 0);
    assert.equal(computeChatCenterExtraRight({ windowWidth: 1920, paneLeft: 400, paneRight: 400 }), 0);
    assert.equal(computeChatCenterExtraRight({ windowWidth: Number.NaN, paneLeft: 308, paneRight: 1920 }), 0);
  });
});
