import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { findBarInset } from '../../src/components/findBarSlot';

const ROOT = path.resolve(__dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('the top row has a find bar slot just before the Settings icons', () => {
  const app = read('src/App.tsx');
  const slot = app.indexOf('id={FIND_BAR_SLOT_ID}');
  assert.ok(slot > app.indexOf('<header'));
  assert.ok(slot < app.indexOf('ref={overflowMenuRef} className='));
});

test('the chat pane renders its find bar into that slot and still counts it as its own focus', () => {
  const canvas = read('src/components/ChatCanvas.tsx');
  assert.match(canvas, /createPortal\([\s\S]*?role="search"[\s\S]*?document\.getElementById\(FIND_BAR_SLOT_ID\)!/);
  // Escape checks focus here; Ctrl+F hands the bar to chatOwnsFindShortcut.
  assert.match(canvas, /findBarRef\.current\?\.contains\(active\)/);
  assert.match(canvas, /chatOwnsFindShortcut\(mainRef\.current, findBarRef\.current, isFocusedPane\)/);
});

test('the bar ends where the text column ends, without passing the icons or losing width', () => {
  assert.equal(findBarInset(2288, 1811, 1000), 477);
  // A column that reaches under the icons: stay beside them.
  assert.equal(findBarInset(808, 990, 200), 0);
  // Too tight for the whole move: take what fits, never a negative amount.
  assert.equal(findBarInset(808, 669, 8), 8);
  assert.equal(findBarInset(808, 669, -40), 0);
});
