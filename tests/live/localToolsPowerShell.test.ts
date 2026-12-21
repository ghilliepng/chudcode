// Live check (runs real powershell.exe): run_command output from Windows PowerShell 5.1 is decoded
// as UTF-8, not the OEM code page (AUDIT-PLAN item 28).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeLocalTool } from '../../electron/localTools';
import { tempDir } from '../helpers/tmp';

test('run_command output is UTF-8', { skip: process.platform !== 'win32' }, async () => {
  const root = tempDir('lt-utf8');
  const text = 'café — ✓ 日本 😀';
  const sig = new AbortController().signal;
  const r = await executeLocalTool(root, 'run_command', { command: `Write-Output '${text}'` }, sig);
  assert.ok(r.ok, r.output);
  assert.equal(r.output.trim(), text);
  const r2 = await executeLocalTool(root, 'run_command', { command: 'cmd /c "echo ok"' }, sig);
  assert.equal(r2.output.trim(), 'ok');
});
