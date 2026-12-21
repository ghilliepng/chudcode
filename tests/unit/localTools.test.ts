// Local Qwen tools: confined to the project folder, permission policy, edit semantics.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { executeLocalTool, resolveInRoot, toolPolicy } from '../../electron/localTools';
import { tempDir } from '../helpers/tmp';

const sig = new AbortController().signal;

describe('localTools', () => {
  test('permission policy per mode', () => {
    assert.equal(toolPolicy('auto', 'run_command'), 'allow');
    assert.equal(toolPolicy('acceptEdits', 'write_file'), 'allow');
    assert.equal(toolPolicy('acceptEdits', 'run_command'), 'ask');
    assert.equal(toolPolicy('manual', 'edit_file'), 'ask');
    assert.equal(toolPolicy('manual', 'read_file'), 'allow');
    assert.equal(toolPolicy('plan', 'write_file'), 'deny');
    assert.equal(toolPolicy('plan', 'run_command'), 'deny');
    assert.equal(toolPolicy('plan', 'list_dir'), 'allow');
    assert.equal(toolPolicy('auto', 'rm_rf'), 'deny');
  });

  test('cannot leave the project folder', () => {
    const root = tempDir('tools');
    const outside = tempDir('tools-outside');
    assert.throws(() => resolveInRoot(root, '..'), /outside the project/);
    assert.throws(() => resolveInRoot(root, path.join(outside, 'x.txt')), /outside the project/);
    assert.throws(() => resolveInRoot(root, 'a/../../x'), /outside the project/);
    assert.doesNotThrow(() => resolveInRoot(root, 'new/dir/file.txt'));
    try {
      fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
      assert.throws(() => resolveInRoot(root, 'link/x.txt'), /outside the project/);
    } catch {
      // symlinks unavailable: skip
    }
  });

  test('write, read, edit, search, list', async () => {
    const root = tempDir('tools2');
    let r = await executeLocalTool(root, 'write_file', { path: 'src/a.ts', content: 'one\ntwo\nthree two\n' }, sig);
    assert.ok(r.ok);
    r = await executeLocalTool(root, 'read_file', { path: 'src/a.ts' }, sig);
    assert.match(r.output, /1\tone/);
    assert.match(r.output, /2\ttwo/);
    r = await executeLocalTool(root, 'edit_file', { path: 'src/a.ts', old_string: 'two', new_string: 'TWO' }, sig);
    assert.ok(!r.ok && /more than once/.test(r.output));
    r = await executeLocalTool(root, 'edit_file', { path: 'src/a.ts', old_string: 'one', new_string: '1' }, sig);
    assert.ok(r.ok);
    r = await executeLocalTool(root, 'edit_file', { path: 'src/a.ts', old_string: 'nope', new_string: 'x' }, sig);
    assert.ok(!r.ok && /not found/.test(r.output));
    r = await executeLocalTool(root, 'search_files', { pattern: 'thr+ee', glob: '.ts' }, sig);
    assert.match(r.output, /src\/a\.ts:3: three two/);
    r = await executeLocalTool(root, 'list_dir', {}, sig);
    assert.equal(r.output, 'src/');
    r = await executeLocalTool(root, 'read_file', { path: '../etc' }, sig);
    assert.ok(!r.ok && /outside/.test(r.output));
    r = await executeLocalTool(root, 'nope', {}, sig);
    assert.ok(!r.ok);
  });
});
