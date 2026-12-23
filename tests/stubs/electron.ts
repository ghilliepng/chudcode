// Minimal stand-in for 'electron' so main-process modules load under plain node (unit tests only).
import path from 'node:path';
import os from 'node:os';

const root = process.env.CHUD_TEST_ROOT || os.tmpdir();

export const app = {
  getPath: (name: string) => path.join(root, `electron-${name}`),
  getVersion: () => '0.0.0-test',
  getAppMetrics: () => [] as unknown[],
  on: (_event: string, _listener: (...args: unknown[]) => void) => app,
  whenReady: () => Promise.resolve(),
};

export const crashReporter = { start: (_options: unknown) => {} };

export const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
  decryptString: (buf: Buffer) => buf.toString('utf8').replace(/^enc:/, ''),
};

/** No image codecs under plain node: every decode comes back empty (tests inject their own encoder). */
export const nativeImage = {
  createFromBuffer: (_buf: Buffer) => ({ isEmpty: () => true }),
};

// Named only so modules that import them can be bundled; no unit test may reach the real thing.
export const Menu = {};
export const WebContentsView = class {};
export const clipboard = {};
export const session = {};
export const shell = {};
