import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalStore } from '../../electron/store';
import {
  cleanAntigravityUserText,
  cleanCodexUserText,
  extractAntigravityCwd,
  importAntigravityChats,
  importCodexChats,
  importGeminiCliChats,
  isValidImportSource,
  normalizeImportSources,
  parsePbtxtTitle,
  previewAntigravityChats,
  previewCodexChats,
  previewGeminiCliChats,
} from '../../electron/providerImporter';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(filePath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('providerImporter', () => {
  it('validates and normalizes import sources', () => {
    assert.equal(isValidImportSource('claude'), true);
    assert.equal(isValidImportSource('codex'), true);
    assert.equal(isValidImportSource('antigravity'), true);
    assert.equal(isValidImportSource('gemini'), true);
    assert.equal(isValidImportSource('ollama'), false);
    assert.equal(isValidImportSource(null), false);

    assert.deepEqual(normalizeImportSources(undefined), ['claude', 'codex', 'antigravity', 'gemini']);
    assert.deepEqual(normalizeImportSources(['codex', 'bogus', 'codex']), ['codex']);
    assert.deepEqual(normalizeImportSources(['invalid']), ['claude', 'codex', 'antigravity', 'gemini']);
  });

  it('cleans provider wrappers and parses pbtxt titles', () => {
    assert.equal(
      cleanCodexUserText('<environment_context>info</environment_context>\nFix the login bug\n<system-reminder>x</system-reminder>'),
      'Fix the login bug'
    );
    assert.equal(
      cleanAntigravityUserText('<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY><USER_REQUEST>Add dark mode</USER_REQUEST><ADDITIONAL_METADATA>t</ADDITIONAL_METADATA>'),
      'Add dark mode'
    );
    assert.equal(parsePbtxtTitle('title: "Fix \\"quoted\\" bug"\n'), 'Fix "quoted" bug');
    assert.equal(parsePbtxtTitle('other: "nope"'), undefined);
  });

  it('extracts Antigravity cwd safely and ignores .gemini and UNC paths', () => {
    const tmp = makeTmpDir('chud-agy-cwd-');
    try {
      const repoDir = path.join(tmp, 'my-app');
      fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
      const fileInRepo = path.join(repoDir, 'src', 'index.ts');
      fs.mkdirSync(path.dirname(fileInRepo), { recursive: true });
      fs.writeFileSync(fileInRepo, 'export {};\n');

      // Explicit workspace tag wins
      assert.equal(
        extractAntigravityCwd({
          toolPaths: [],
          textHints: [`Active Workspaces:\n- ${repoDir}\nCommand Working Directory: ${repoDir}`],
        }),
        repoDir
      );

      // Quoted JSON path string matches known project
      assert.equal(
        extractAntigravityCwd(
          {
            toolPaths: [JSON.stringify(path.join(os.homedir(), '.gemini', 'notes.md')), JSON.stringify(fileInRepo)],
            textHints: [],
          },
          [repoDir]
        ),
        repoDir
      );

      // Falls back to .git walk-up when not in known projects
      assert.equal(
        extractAntigravityCwd({
          toolPaths: [JSON.stringify(fileInRepo)],
          textHints: [],
        }),
        repoDir
      );

      // Ignores UNC paths
      assert.equal(
        extractAntigravityCwd({
          toolPaths: ['\\\\server\\share\\file.ts'],
          textHints: ['Command Working Directory: \\\\server\\share'],
        }),
        undefined
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('previews and imports Codex (GPT) rollouts with parent nesting and without overwriting own sessions', async () => {
    const tmp = makeTmpDir('chud-codex-imp-');
    const storeDir = makeTmpDir('chud-store-cx-');
    const projDir = path.join(tmp, 'repo');
    fs.mkdirSync(projDir, { recursive: true });
    try {
      const codexHome = path.join(tmp, '.codex');
      const parentId = '00000000-0000-4000-8000-000000000001';
      const childId = '00000000-0000-4000-8000-000000000002';
      const ownId = '00000000-0000-4000-8000-000000000003';

      // Sentinel auth.json should never be read (no error even if invalid JSON)
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(path.join(codexHome, 'auth.json'), '{NOT_JSON_DO_NOT_READ');
      writeJsonl(path.join(codexHome, 'session_index.jsonl'), [
        { id: parentId, thread_name: 'Refactor API client', updated_at: '2026-12-20T00:00:00Z' },
      ]);

      writeJsonl(path.join(codexHome, 'sessions', '2026', '12', '20', `rollout-${parentId}.jsonl`), [
        { timestamp: '2026-12-20T10:00:00Z', type: 'session_meta', payload: { id: parentId, cwd: projDir } },
        { timestamp: '2026-12-20T10:00:01Z', type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'high' } },
        { timestamp: '2026-12-20T10:00:02Z', type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'internal' }] } },
        { timestamp: '2026-12-20T10:00:03Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Refactor the client' }] } },
        { timestamp: '2026-12-20T10:00:04Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'read_file', arguments: '{"path":"a.ts"}' } },
        { timestamp: '2026-12-20T10:00:05Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'ok' } },
        { timestamp: '2026-12-20T10:00:06Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done refactoring.' }] } },
        {
          timestamp: '2026-12-20T10:00:07Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 250, output_tokens: 100, total_tokens: 1100 } },
          },
        },
      ]);

      writeJsonl(path.join(codexHome, 'sessions', '2026', '12', '20', `rollout-${childId}.jsonl`), [
        { timestamp: '2026-12-20T10:01:00Z', type: 'session_meta', payload: { id: childId, parent_thread_id: parentId, cwd: projDir } },
        { timestamp: '2026-12-20T10:01:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check tests' }] } },
        { timestamp: '2026-12-20T10:01:02Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Tests pass.' }] } },
      ]);

      writeJsonl(path.join(codexHome, 'sessions', '2026', '12', '20', `rollout-${ownId}.jsonl`), [
        { timestamp: '2026-12-20T10:02:00Z', type: 'session_meta', payload: { id: ownId, cwd: projDir } },
        { timestamp: '2026-12-20T10:02:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'External text' }] } },
      ]);

      const preview = await previewCodexChats({ codexHome });
      assert.equal(preview.total, 3);
      assert.equal(preview.projects.length, 1);
      assert.equal(preview.projects[0].sessionCount, 2);
      assert.equal(preview.projects[0].subsessionCount, 1);

      const store = new LocalStore(storeDir);
      const proj = store.addProject(projDir);
      const ownSession = store.createSession({ projectId: proj.id, provider: 'codex', model: 'gpt-6.3-astra', title: 'Own GPT chat' });
      ownSession.cliSessionId = ownId;

      const res = await importCodexChats(store, preview.projects[0].dirKeys, { codexHome });
      assert.equal(res.importedSessions, 1);
      assert.equal(res.importedSubsessions, 1);
      assert.equal(res.byProvider.codex, 2);

      const sessions = store.getSnapshot().sessions;
      const parent = sessions.find((s) => s.cliSessionId === parentId)!;
      const child = sessions.find((s) => s.cliSessionId === childId)!;
      const ownAfter = sessions.find((s) => s.cliSessionId === ownId)!;

      assert.equal(parent.title, 'Refactor API client');
      assert.equal(parent.provider, 'codex');
      assert.equal(parent.model, 'gpt-6.3-astra');
      assert.equal(parent.messages.length, 2); // developer skipped
      assert.equal(parent.totalUsage.inputTokens, 750);
      assert.equal(parent.totalUsage.cacheReadTokens, 250);
      assert.equal(parent.totalUsage.outputTokens, 100);
      assert.equal(parent.messages[1].tools?.[0].outputPreview, 'ok');
      assert.equal(child.parentId, parent.id);
      assert.equal(ownAfter.title, 'Own GPT chat');
      assert.equal(ownAfter.importedFromClaude, undefined);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  });

  it('previews and imports Antigravity (Gemini) and Gemini CLI transcripts', async () => {
    const tmp = makeTmpDir('chud-gem-imp-');
    const storeDir = makeTmpDir('chud-store-gm-');
    const projDir = path.join(tmp, 'web-app');
    fs.mkdirSync(path.join(projDir, '.git'), { recursive: true });
    try {
      const geminiHome = path.join(tmp, '.gemini');
      const convId = '11111111-1111-4111-8111-111111111111';

      // Create older copy under antigravity and newer under antigravity-cli to verify dedupe
      const oldPath = path.join(geminiHome, 'antigravity', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
      const newPath = path.join(geminiHome, 'antigravity-cli', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
      writeJsonl(oldPath, [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-20T08:00:00Z', content: '<USER_REQUEST>Old prompt</USER_REQUEST>' },
      ]);
      writeJsonl(newPath, [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-20T09:00:00Z', content: '<USER_REQUEST>Build search UI</USER_REQUEST>' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-20T09:00:05Z',
          model: 'gemini-4-neon-high',
          input_tokens: 500,
          cache_read_tokens: 100,
          output_tokens: 80,
          thinking: 'Planning search bar.',
          tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(projDir, 'src', 'App.tsx')) } }],
        },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-20T09:00:10Z',
          model: 'gemini-4-neon-high',
          input_tokens: 600,
          cache_read_tokens: 0,
          output_tokens: 120,
          content: 'Search UI is ready.',
        },
      ]);
      fs.utimesSync(oldPath, new Date('2026-12-20T08:00:00Z'), new Date('2026-12-20T08:00:00Z'));
      fs.utimesSync(newPath, new Date('2026-12-20T09:00:10Z'), new Date('2026-12-20T09:00:10Z'));

      const annDir = path.join(geminiHome, 'antigravity-cli', 'annotations');
      fs.mkdirSync(annDir, { recursive: true });
      fs.writeFileSync(path.join(annDir, `${convId}.pbtxt`), 'title: "Search UI feature"\n', 'utf8');

      // Gemini CLI modern (.jsonl) + legacy (.json)
      writeJsonl(path.join(geminiHome, 'tmp', 'projhash1', 'chats', 'session-1.jsonl'), [
        { sessionId: 'gc-modern-1', cwd: projDir, role: 'user', content: 'Explain hooks', timestamp: '2026-12-20T07:00:00Z' },
        { role: 'model', content: 'Hooks let you use state.', model: 'gemini-2.5-pro', timestamp: '2026-12-20T07:00:05Z' },
      ]);
      const legacyFile = path.join(geminiHome, 'tmp', 'projhash1', 'chats', 'session-2.json');
      fs.writeFileSync(
        legacyFile,
        JSON.stringify({
          sessionId: 'gc-legacy-2',
          cwd: projDir,
          messages: [
            { role: 'user', parts: [{ text: 'Legacy question' }], timestamp: '2026-12-20T06:00:00Z' },
            { role: 'model', content: 'Legacy answer', timestamp: '2026-12-20T06:00:05Z' },
          ],
        }),
        'utf8'
      );

      const agyPreview = await previewAntigravityChats({ geminiHome, knownProjectPaths: [projDir] });
      assert.equal(agyPreview.total, 1); // deduped across antigravity and antigravity-cli
      assert.equal(agyPreview.projects[0].cwd.toLowerCase(), projDir.toLowerCase());

      const gcPreview = await previewGeminiCliChats({ geminiHome });
      assert.equal(gcPreview.total, 2);

      const store = new LocalStore(storeDir);
      const agyRes = await importAntigravityChats(store, agyPreview.projects[0].dirKeys, {
        geminiHome,
        knownProjectPaths: [projDir],
      });
      const gcRes = await importGeminiCliChats(store, gcPreview.projects[0].dirKeys, { geminiHome });

      assert.equal(agyRes.importedSessions, 1);
      assert.equal(gcRes.importedSessions, 2);

      const sessions = store.getSnapshot().sessions;
      const agy = sessions.find((s) => s.cliSessionId === convId)!;
      assert.equal(agy.title, 'Search UI feature');
      assert.equal(agy.provider, 'antigravity');
      assert.equal(agy.model, 'gemini-4-neon');
      assert.equal(agy.totalUsage.inputTokens, 1100);
      assert.equal(agy.totalUsage.cacheReadTokens, 100);
      assert.equal(agy.totalUsage.outputTokens, 200);
      assert.equal(agy.messages[1].content, 'Search UI is ready.');
      assert.equal(agy.messages[1].tools?.length, 1);

      const modern = sessions.find((s) => s.cliSessionId === 'gc-modern-1')!;
      const legacy = sessions.find((s) => s.cliSessionId === 'gc-legacy-2')!;
      assert.equal(modern.provider, 'gemini');
      assert.equal(legacy.provider, 'gemini');
      assert.equal(legacy.messages[0].content, 'Legacy question');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  });
});
