import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preserveWindowsMicLevel } from '../../electron/callAudioPolicy';
function mock(initial = '') {
  let value = initial;
  let writes = 0;
  return { getSwitchValue(name: string) { assert.equal(name, 'disable-features'); return value; }, appendSwitch(name: string, next: string) { assert.equal(name, 'disable-features'); value = next; writes++; }, result: () => ({value, writes}) };
}
test('Windows mic gain is preserved without clobbering existing feature flags', () => {
  const commandLine = mock('ExistingFeature'); preserveWindowsMicLevel(commandLine, 'win32');
  assert.deepEqual(commandLine.result(), {value: 'ExistingFeature,WebRtcAllowInputVolumeAdjustment', writes: 1});
  preserveWindowsMicLevel(commandLine, 'win32'); assert.equal(commandLine.result().writes, 1);
});
test('adds only the input adjustment flag on Windows and leaves other systems alone', () => {
  const windows = mock(); preserveWindowsMicLevel(windows, 'win32'); assert.equal(windows.result().value, 'WebRtcAllowInputVolumeAdjustment');
  const linux = mock(); preserveWindowsMicLevel(linux, 'linux'); assert.equal(linux.result().writes, 0);
});
