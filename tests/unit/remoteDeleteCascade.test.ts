// Phone API (AUDIT-PLAN 0.9, 0.5): deleting a session stops every session the delete cascades to,
// and /api/image refuses every spelling of a network path before touching the disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RemoteControlService } from '../../electron/remoteServer';
import { LocalStore } from '../../electron/store';
import { tempDir } from '../helpers/tmp';

const store = new LocalStore(tempDir('data'));
const staticDir = path.join(tempDir('static'), 'dist-mobile');
fs.mkdirSync(staticDir, { recursive: true });
const stopped: string[] = [];
const runner = { stopSession: (id: string) => void stopped.push(id) };
const service = new RemoteControlService(store, runner as never, () => {}, staticDir);
const inner = service as unknown as {
  routeApi: (method: string, pathname: string, url: URL, body: Record<string, unknown>) => Promise<{ status: number }>;
};
const api = (method: string, url: string) => {
  const u = new URL(url, 'http://127.0.0.1');
  return inner.routeApi(method, u.pathname, u, {});
};

test('DELETE /api/sessions/:id stops the root and every descendant', async () => {
  const root = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku' });
  const child = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku', parentId: root.id });
  const grand = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku', parentId: child.id });
  const other = store.createSession({ projectId: 'p', provider: 'claude', model: 'haiku' });
  const res = await api('DELETE', `/api/sessions/${root.id}`);
  assert.equal(res.status, 200);
  assert.deepEqual(new Set(stopped), new Set([root.id, child.id, grand.id]));
  assert.ok(!stopped.includes(other.id));
  assert.equal(store.getSessionSummary(grand.id), undefined, 'cascade deleted');
});

test('/api/image refuses mixed-slash UNC forms', async () => {
  const BS = String.fromCharCode(92);
  const forms = [`/${BS}evil${BS}s${BS}x.png`, `${BS}/evil/s/x.png`, `${BS}${BS}evil${BS}s${BS}x.png`, '//evil/s/x.png'];
  const realReal = fs.realpathSync.native;
  const touched: string[] = [];
  (fs.realpathSync as { native: unknown }).native = (p: string) => (touched.push(String(p)), realReal(p));
  try {
    for (const f of forms) {
      const res = await api('GET', `/api/image?path=${encodeURIComponent(f)}`);
      assert.equal(res.status, 404, f);
    }
  } finally {
    (fs.realpathSync as { native: unknown }).native = realReal;
  }
  assert.deepEqual(touched.filter((t) => t.includes('evil')), []);
});
