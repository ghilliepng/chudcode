import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  executableDisplayName,
  executableLinkLabel,
  getLocalExecutableTarget,
  isExecutablePath,
  requestExecutableLaunch,
  stripPathSuffix,
  subscribeExecutableLaunchRequests,
} from '../../src/utils/launchExecutableRequest';

describe('isExecutablePath', () => {
  test('accepts .exe paths with or without line suffixes and any case', () => {
    assert.equal(isExecutablePath('C:\\g\\Game.exe'), true);
    assert.equal(isExecutablePath('C:\\g\\Game.exe:12'), true);
    assert.equal(isExecutablePath('C:\\g\\Game.exe:12:3'), true);
    assert.equal(isExecutablePath('C:\\g\\Game.exe#L10'), true);
    assert.equal(isExecutablePath('C:\\g\\Game.exe#L10-L20'), true);
    assert.equal(isExecutablePath('C:\\g\\GAME.EXE'), true);
    assert.equal(isExecutablePath('C:\\g\\a.Exe'), true);
  });
  test('rejects look-alikes and non-strings', () => {
    assert.equal(isExecutablePath('a.exe.txt'), false);
    assert.equal(isExecutablePath('a.exeb'), false);
    assert.equal(isExecutablePath('C:\\g\\exe'), false);
    assert.equal(isExecutablePath('C:\\g\\notes.md'), false);
    assert.equal(isExecutablePath(''), false);
    assert.equal(isExecutablePath(undefined), false);
    assert.equal(isExecutablePath(42), false);
  });
});

describe('stripPathSuffix', () => {
  test('drops :line, :line:col and #L ranges only at the end', () => {
    assert.equal(stripPathSuffix('C:\\g\\Game.exe:12'), 'C:\\g\\Game.exe');
    assert.equal(stripPathSuffix('C:\\g\\Game.exe:12:7'), 'C:\\g\\Game.exe');
    assert.equal(stripPathSuffix('C:\\g\\Game.exe#L3-L9'), 'C:\\g\\Game.exe');
    assert.equal(stripPathSuffix('C:\\g\\Game.exe'), 'C:\\g\\Game.exe');
  });
});

describe('getLocalExecutableTarget', () => {
  test('returns a clean local absolute path', () => {
    assert.equal(getLocalExecutableTarget('C:\\g\\Game.exe'), 'C:\\g\\Game.exe');
    assert.equal(getLocalExecutableTarget('C:\\g\\Game.exe:12'), 'C:\\g\\Game.exe');
    assert.equal(getLocalExecutableTarget('C:/g/Game.exe'), 'C:\\g\\Game.exe');
    assert.equal(getLocalExecutableTarget('/C:/g/Game.exe'), 'C:\\g\\Game.exe');
    assert.equal(getLocalExecutableTarget('file:///C:/My%20Games/Game.exe'), 'C:\\My Games\\Game.exe');
  });
  test('refuses relative, UNC, remote, ADS and non-exe input', () => {
    assert.equal(getLocalExecutableTarget('Game.exe'), null);
    assert.equal(getLocalExecutableTarget('.\\bin\\Game.exe'), null);
    assert.equal(getLocalExecutableTarget('\\\\server\\share\\Game.exe'), null);
    assert.equal(getLocalExecutableTarget('//server/share/Game.exe'), null);
    assert.equal(getLocalExecutableTarget('https://example.com/Game.exe'), null);
    assert.equal(getLocalExecutableTarget('file://server/share/Game.exe'), null);
    assert.equal(getLocalExecutableTarget('C:\\g\\Game.exe:stream.exe'), null);
    assert.equal(getLocalExecutableTarget('C:\\g\\a.exe.txt'), null);
    assert.equal(getLocalExecutableTarget('C:\\g\\a.exe.'), null);
    assert.equal(getLocalExecutableTarget(null), null);
  });
});

describe('requestExecutableLaunch', () => {
  test('is not taken without a mounted dialog', () => {
    assert.equal(requestExecutableLaunch('C:\\g\\Game.exe'), false);
  });
  test('notifies subscribers only for local exe paths', () => {
    const seen: string[] = [];
    const off = subscribeExecutableLaunchRequests((p) => seen.push(p));
    assert.equal(requestExecutableLaunch('C:\\g\\Game.exe:4'), true);
    assert.equal(requestExecutableLaunch('C:\\g\\readme.md'), false);
    assert.equal(requestExecutableLaunch('https://x.test/a.exe'), false);
    assert.deepEqual(seen, ['C:\\g\\Game.exe']);
    off();
    assert.equal(requestExecutableLaunch('C:\\g\\Game.exe'), false);
  });
});

describe('executableDisplayName', () => {
  test('returns the file name', () => {
    assert.equal(executableDisplayName('C:\\g\\Game.exe'), 'Game.exe');
  });
});

describe('executableLinkLabel', () => {
  test('shows only the file name for exe paths', () => {
    assert.equal(executableLinkLabel('C:\\Demo Project\\Builds\\Prototype.exe'), 'Prototype.exe');
    assert.equal(executableLinkLabel('C:/g/Game.exe:12'), 'Game.exe');
    assert.equal(executableLinkLabel('Prototype.EXE'), 'Prototype.EXE');
  });
  test('is null for anything that is not an exe', () => {
    assert.equal(executableLinkLabel('C:\\g\\readme.md'), null);
    assert.equal(executableLinkLabel('C:\\g\\a.exe.txt'), null);
    assert.equal(executableLinkLabel(undefined), null);
  });
});
