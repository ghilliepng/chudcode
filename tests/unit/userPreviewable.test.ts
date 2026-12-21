import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUserPreviewablePath } from '../../electron/mainSecurity';

const home = 'C:\\Users\\Test';
const ok = (p: string) => isUserPreviewablePath(p, home, 'C:\\Users\\Test\\AppData\\Local');

test('ordinary files anywhere may be opened by the user', () => {
  assert.equal(ok('C:\\Users\\Test\\Downloads\\a\\cw.png'), true);
  assert.equal(ok('D:\\stuff\\shot.png'), true);
  assert.equal(ok('C:\\Users\\Test\\AppData\\Local\\Temp\\shot.png'), true);
});

test('credentials, hidden CLI folders, browser profiles and UNC paths are refused', () => {
  assert.equal(ok('C:\\Users\\Test\\.ssh\\id_rsa'), false);
  assert.equal(ok('C:\\Users\\Test\\Downloads\\server.pem'), false);
  assert.equal(ok('C:\\Users\\Test\\proj\\.env'), false);
  assert.equal(ok('C:\\Users\\Test\\.aws\\config'), false);
  assert.equal(ok('C:\\Users\\Test\\AppData\\Roaming\\Foo\\Cookies'), false);
  assert.equal(ok('C:\\Users\\Test\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data'), false);
  assert.equal(ok('\\\\host\\share\\a.png'), false);
});
