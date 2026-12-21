// Crash log writing and rotation (electron is stubbed; userData points into the test sandbox).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { initCrashLogger, logCrash } from '../../electron/crashLogger';

const dir = app.getPath('userData');
const log = path.join(dir, 'crash.log');
const old = `${log}.old`;
fs.mkdirSync(dir, { recursive: true });
let context: () => Record<string, unknown> = () => ({ windows: 1 });

test('logging before init does nothing', () => {
  logCrash('early', 'x');
  assert.equal(fs.existsSync(log), false);
});

test('writes the kind, error detail and context', () => {
  initCrashLogger(() => context());
  logCrash('main:test', new TypeError('boom'));
  const body = fs.readFileSync(log, 'utf8');
  assert.match(body, /main:test/);
  assert.match(body, /TypeError: boom/);
  assert.match(body, /context: \{"windows":1\}/);
});

test('a log under 1 MB is appended to, not rotated', () => {
  fs.writeFileSync(log, 'a'.repeat(999_000));
  logCrash('small', 'x');
  assert.equal(fs.existsSync(old), false);
  assert.ok(fs.statSync(log).size > 999_000);
});

test('past 1 MB the log rotates to crash.log.old and starts fresh', () => {
  fs.writeFileSync(log, 'b'.repeat(1_000_001));
  logCrash('after-rotate', 'x');
  assert.equal(fs.statSync(old).size, 1_000_001);
  const body = fs.readFileSync(log, 'utf8');
  assert.match(body, /after-rotate/);
  assert.ok(body.length < 10_000);
});

test('a second rotation replaces the previous .old file', () => {
  fs.writeFileSync(log, 'c'.repeat(1_000_001));
  logCrash('again', 'x');
  assert.equal(fs.readFileSync(old, 'utf8')[0], 'c');
});

test('never throws, even when the context or detail cannot be serialised', () => {
  context = () => {
    throw new Error('nope');
  };
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.doesNotThrow(() => logCrash('circular', circular));
  assert.match(fs.readFileSync(log, 'utf8'), /context unavailable/);
});
