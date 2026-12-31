import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownsFindShortcut } from '../../src/components/findShortcut';

const main = { isFocusedPane: true, isSideChat: false, focusIn: null, pressedIn: null } as const;
const side = { ...main, isSideChat: true } as const;

test('Ctrl+F goes to the chat on screen when focus was left outside it', () => {
  assert.equal(ownsFindShortcut(main), true);
  assert.equal(ownsFindShortcut(side), false);
});

test('the chat holding the focus wins', () => {
  assert.equal(ownsFindShortcut({ ...main, focusIn: 'other', pressedIn: null }), false);
  assert.equal(ownsFindShortcut({ ...side, focusIn: 'this' }), true);
  assert.equal(ownsFindShortcut({ ...main, focusIn: 'this', pressedIn: 'side' }), true);
});

test('a side agent panel takes it after being clicked', () => {
  assert.equal(ownsFindShortcut({ ...side, pressedIn: 'this' }), true);
  assert.equal(ownsFindShortcut({ ...main, pressedIn: 'side' }), false);
});

test('the unfocused half of a split view never takes it', () => {
  assert.equal(ownsFindShortcut({ ...main, isFocusedPane: false, focusIn: 'this' }), false);
});
