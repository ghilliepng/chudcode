// Display-only project renames: persistence, untouched sessions/paths, and what Discord is sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type net from 'node:net';
import { LocalStore } from '../../electron/store';
import { DiscordRpcService } from '../../electron/discordRpc';
import { GENERIC_DISCORD_PROJECT_LABEL, getProjectDisplayName } from '../../shared/projectName';
import type { Session } from '../../shared/types';
import { tempDir, waitFor } from '../helpers/tmp';

const FOLDER = 'Secret Folder';
const BRANCH = 'feature/hidden-branch';
const TITLE = 'Private chat title';

function setup() {
  const dir = tempDir('rename');
  const projectDir = path.join(tempDir('projects'), FOLDER);
  fs.mkdirSync(projectDir);
  const store = new LocalStore(dir);
  const project = store.addProject(projectDir);
  const session = store.createSession({ projectId: project.id, provider: 'claude', model: 'claude-opus-5-6', title: TITLE });
  return { dir, projectDir, store, project, session };
}

/** Every string the service writes to Discord, decoded from its frames. */
function connect(rpc: DiscordRpcService) {
  const frames: { args: { activity: Record<string, unknown> } }[] = [];
  const inner = rpc as unknown as { ready: boolean; socket: net.Socket | null };
  inner.ready = true;
  inner.socket = {
    destroyed: false,
    write: (b: Buffer) => {
      frames.push(JSON.parse(b.subarray(8).toString('utf8')));
      return true;
    },
    removeAllListeners: () => {},
    destroy: () => {},
  } as unknown as net.Socket;
  return frames;
}

function assertNoLeak(text: string, projectDir: string) {
  for (const secret of [FOLDER, BRANCH, TITLE, projectDir, JSON.stringify(projectDir).slice(1, -1)]) {
    assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `leaked "${secret}" in ${text}`);
  }
}

test('a rename survives a restart and leaves the path and sessions alone', () => {
  const { dir, projectDir, store, project, session } = setup();
  assert.equal(getProjectDisplayName(project), FOLDER);
  const renamed = store.renameProject(project.id, '  Okaerinyasai\n ');
  assert.equal(renamed?.displayName, 'Okaerinyasai');
  store.saveNow();

  const again = new LocalStore(dir);
  const p = again.getProject(project.id);
  assert.equal(p?.displayName, 'Okaerinyasai');
  assert.equal(p?.path, projectDir);
  assert.ok(fs.existsSync(projectDir));
  assert.equal(again.getSession(session.id)?.projectId, project.id);
  assert.equal(again.getSession(session.id)?.title, TITLE);
  // Opening the same folder again finds the renamed project instead of adding a second one.
  assert.equal(again.addProject(projectDir).id, project.id);
});

test('blank names and unknown projects are refused', () => {
  const { store, project } = setup();
  assert.equal(store.renameProject(project.id, '  \n'), null);
  assert.equal(store.renameProject('nope', 'Name'), null);
  assert.equal(store.getProject(project.id)?.displayName, undefined);
});

test('a pending rename is applied once at startup, then a later rename wins', async () => {
  const { dir, store, project } = setup();
  store.saveNow();
  const pending = path.join(dir, 'pending-project-renames.json');
  fs.writeFileSync(pending, JSON.stringify({ [project.id]: 'Okaerinyasai', unknown: 'x' }));

  const second = new LocalStore(dir);
  assert.equal(second.getProject(project.id)?.displayName, 'Okaerinyasai');
  assert.ok(await waitFor(() => !fs.existsSync(pending)));
  assert.match(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), /"displayName":"Okaerinyasai"/);
  second.renameProject(project.id, 'Later');
  second.saveNow();
  assert.equal(new LocalStore(dir).getProject(project.id)?.displayName, 'Later');
});

test('Discord gets the display name or a generic label, never folder, path, branch or title', () => {
  const { projectDir, store, project, session } = setup();
  store.updateSettings({ discordRpc: { ...store.getSettings().discordRpc!, enabled: true, clientId: '123' } });
  const live = store.getSession(session.id) as Session;
  live.worktree = { path: path.join(projectDir, 'wt'), branch: BRANCH } as unknown as Session['worktree'];
  const rpc = new DiscordRpcService(store);
  const frames = connect(rpc);

  rpc.setActiveSession(session.id);
  assert.equal(frames.length, 1);
  assert.match(JSON.stringify(frames[0]), new RegExp(GENERIC_DISCORD_PROJECT_LABEL));

  // Sent straight away, without waiting for the throttle.
  store.renameProject(project.id, 'Okaerinyasai');
  rpc.notifyProjectRenamed();
  assert.equal(frames.length, 2);
  assert.match(String(frames[1].args.activity.details), /Okaerinyasai/);

  // Every state it can show: tools (including ones named after the project), 1, 2 and 3 running sessions.
  const running = (s: Session, tool: string) => {
    s.status = 'running';
    s.messages = [
      { id: 'm', role: 'assistant', content: '', timestamp: 1, tools: [{ id: 't', name: tool, status: 'running' }] },
    ] as unknown as Session['messages'];
  };
  for (const tool of ['Bash', 'Edit', 'Read', 'Grep', 'Task', `mcp__${FOLDER}__${BRANCH}`]) {
    for (const showLiveActivity of [true, false]) {
      running(live, tool);
      store.updateSettings({ discordRpc: { ...store.getSettings().discordRpc!, showLiveActivity } });
      rpc.forceRefresh();
    }
  }
  live.provider = 'ollama';
  live.model = path.join(projectDir, 'model.gguf');
  rpc.forceRefresh();
  for (let i = 0; i < 2; i++) {
    const extra = store.createSession({ projectId: project.id, provider: 'claude', model: 'opus', title: TITLE });
    running(store.getSession(extra.id) as Session, 'Bash');
    rpc.forceRefresh();
  }
  assert.ok(frames.length > 14);
  for (const f of frames) assertNoLeak(JSON.stringify(f), projectDir);
  assert.match(String(frames.at(-1)!.args.activity.state), /Okaerinyasai/);
});
