// Main-process security checks: external URLs, openable file types, sensitive files, IPC sender.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DANGEROUS_OPEN_EXTS,
  SAFE_OPEN_EXTS,
  isAppPageUrl,
  isSensitiveFile,
  isTrustedSender,
  isUncPath,
  isWithinRoot,
  safeExternalUrl,
} from '../../electron/mainSecurity';
import { tempDir } from '../helpers/tmp';

describe('safeExternalUrl', () => {
  test('allows http and https only', () => {
    assert.equal(safeExternalUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
    assert.equal(safeExternalUrl('  http://example.com  '), 'http://example.com/');
  });

  test('refuses every other scheme and junk', () => {
    for (const bad of [
      'file:///C:/Windows/System32/calc.exe',
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
      'ms-msdt:/id%20PCWDiagnostic',
      'search-ms:query=x',
      'vscode://file/c:/x',
      'ftp://example.com',
      '\\\\server\\share\\x.exe',
      'C:\\Windows\\System32\\calc.exe',
      'example.com',
      '',
    ]) {
      assert.equal(safeExternalUrl(bad), null, bad);
    }
  });
});

describe('open-path extension lists', () => {
  test('no extension is both safe and dangerous', () => {
    assert.deepEqual([...SAFE_OPEN_EXTS].filter((e) => DANGEROUS_OPEN_EXTS.has(e)), []);
  });

  test('programs, scripts, shortcuts and active documents are not in the safe list', () => {
    for (const ext of ['.exe', '.bat', '.cmd', '.ps1', '.js', '.vbs', '.lnk', '.hta', '.html', '.htm', '.svg', '.url', '.reg', '.msi', '.scr', '.py', '.docm', '.xlsm', '.jar', '.chm']) {
      assert.equal(SAFE_OPEN_EXTS.has(ext), false, ext);
      assert.equal(DANGEROUS_OPEN_EXTS.has(ext), true, ext);
    }
  });

  test('everyday documents and media stay openable', () => {
    for (const ext of ['.txt', '.md', '.png', '.jpg', '.pdf', '.json']) assert.equal(SAFE_OPEN_EXTS.has(ext), true, ext);
  });

  test('lists are lower-case with a leading dot (they are matched against a lower-cased extname)', () => {
    for (const ext of [...SAFE_OPEN_EXTS, ...DANGEROUS_OPEN_EXTS]) assert.match(ext, /^\.[a-z0-9-]+$/);
  });
});

describe('path helpers', () => {
  test('isUncPath', () => {
    assert.equal(isUncPath('\\\\server\\share'), true);
    assert.equal(isUncPath('//server/share'), true);
    assert.equal(isUncPath('\\\\?\\C:\\x'), true);
    assert.equal(isUncPath('C:\\x'), false);
    assert.equal(isUncPath('src/a.ts'), false);
  });

  test('isWithinRoot refuses traversal and sibling prefixes', () => {
    const root = path.join(tempDir('root'), 'proj');
    assert.equal(isWithinRoot(root, root), true);
    assert.equal(isWithinRoot(path.join(root, 'src', 'a.ts'), root), true);
    assert.equal(isWithinRoot(path.join(root, '..', 'secret'), root), false);
    assert.equal(isWithinRoot(`${root}-evil${path.sep}a`, root), false);
  });
});

describe('isSensitiveFile (synthetic paths only: no real credential file is ever read)', () => {
  const home = tempDir('fake-home');
  const dataDir = path.join(home, 'AppData', 'Roaming', 'ChudCode');
  const blocked = (p: string) => isSensitiveFile(p, dataDir);

  test('Claude credential files', () => {
    for (const p of [
      path.join(home, '.claude', '.credentials.json'),
      path.join(home, '.claude', 'credentials.json'),
      path.join(home, '.claude.json'),
    ]) {
      assert.equal(blocked(p), true, p);
    }
  });

  for (const name of ['oauth_creds.json', 'google_accounts.json', 'installation_id', 'acp_token.json']) {
    test(`~/.gemini ${name} (any folder, any case)`, () => {
      assert.equal(blocked(path.join(home, '.gemini', name)), true);
      assert.equal(blocked(path.join(home, '.gemini', 'antigravity-cli', name)), true);
      assert.equal(blocked(path.join(home, '.gemini', name.toUpperCase())), process.platform === 'win32');
    });
  }

  test("Chud Code's own state and browser token files", () => {
    assert.equal(blocked(path.join(dataDir, 'state.json')), true);
  assert.equal(blocked(path.join(dataDir, 'sessions', 'abc.json')), true);
    assert.equal(blocked(path.join(dataDir, 'browser-mcp.json')), true);
    assert.equal(blocked(path.join(dataDir, 'scratch', '..', 'state.json')), true);
  });

  test('ordinary files are not blocked', () => {
    assert.equal(blocked(path.join(home, '.gemini', 'antigravity', 'brain', 'plan.md')), false);
    assert.equal(blocked(path.join(home, 'project', 'state.json')), false);
    assert.equal(blocked(path.join(home, 'project', 'package.json')), false);
  });

  // Windows opens the same file through other spellings; these use dummy files in a temp folder.
  const winOnly = { skip: process.platform !== 'win32' ? 'Windows file name aliases' : false };

  test('NTFS stream spelling (name::$DATA) of a sensitive file is blocked', winOnly, () => {
    const dummy = path.join(tempDir('ads'), 'oauth_creds.json');
    fs.writeFileSync(dummy, 'dummy');
    assert.equal(fs.readFileSync(`${dummy}::$DATA`, 'utf8'), 'dummy', 'premise: Windows reads the file this way');
    assert.equal(blocked(`${dummy}::$DATA`), true);
  });

  test('8.3 short name of a sensitive file is blocked', winOnly, (t) => {
    const dir = tempDir('short');
    const dummy = path.join(dir, 'oauth_creds.json');
    fs.writeFileSync(dummy, 'dummy');
    const alias = path.join(dir, 'OAUTH_~1.JSO');
    if (!fs.existsSync(alias)) return t.skip('8.3 short names are disabled on this drive');
    assert.equal(blocked(alias), true);
  });

  test('a path through a junction to Chud Code state is blocked', winOnly, () => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'state.json'), '{}');
    const link = path.join(tempDir('junction'), 'innocent');
    fs.symlinkSync(dataDir, link, 'junction');
    assert.equal(blocked(path.join(link, 'state.json')), true);
  });
});

describe('isAppPageUrl / isTrustedSender', () => {
  const index = path.join(tempDir('app'), 'dist', 'index.html');
  const page = pathToFileURL(index).toString();

  test('packaged: only dist/index.html', () => {
    assert.equal(isAppPageUrl(page, index), true);
    assert.equal(isAppPageUrl(`${page}?x=1#/route`, index), true);
    assert.equal(isAppPageUrl(pathToFileURL(path.join(path.dirname(index), 'other.html')).toString(), index), false);
    assert.equal(isAppPageUrl('https://example.com/dist/index.html', index), false);
    assert.equal(isAppPageUrl('about:blank', index), false);
    assert.equal(isAppPageUrl('not a url', index), false);
  });

  test('dev: only the dev server origin', () => {
    const dev = 'http://127.0.0.1:5173';
    assert.equal(isAppPageUrl('http://127.0.0.1:5173/anything', index, dev), true);
    assert.equal(isAppPageUrl('http://127.0.0.1:5174/', index, dev), false);
    assert.equal(isAppPageUrl('http://127.0.0.1.evil.com:5173/', index, dev), false);
    assert.equal(isAppPageUrl(page, index, dev), false);
  });

  const webContents = { id: 1 };
  const win = { isDestroyed: () => false, webContents };
  const own = (u: string) => isAppPageUrl(u, index);
  const event = (over: Record<string, unknown> = {}) => ({ sender: webContents, senderFrame: { parent: null, url: page }, ...over });

  test("accepts the app window's main frame on the app page", () => {
    assert.equal(isTrustedSender(event(), win, own), true);
  });

  test('refuses guests, iframes, navigated-away pages and missing windows', () => {
    assert.equal(isTrustedSender(event({ sender: { id: 2 } }), win, own), false, 'other webContents');
    assert.equal(isTrustedSender(event({ senderFrame: { parent: {}, url: page } }), win, own), false, 'iframe');
    assert.equal(isTrustedSender(event({ senderFrame: { parent: null, url: 'https://evil.example' } }), win, own), false, 'navigated');
    assert.equal(isTrustedSender(event({ senderFrame: null }), win, own), false, 'no frame');
    assert.equal(isTrustedSender(event(), null, own), false, 'no window');
    assert.equal(isTrustedSender(event(), { ...win, isDestroyed: () => true }, own), false, 'destroyed');
    const throwing = { sender: webContents, get senderFrame(): never { throw new Error('gone'); } };
    assert.equal(isTrustedSender(throwing, win, own), false, 'frame disposed');
  });
});
