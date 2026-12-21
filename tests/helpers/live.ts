// Shared set-up for live tests: a real CliRunner + LocalStore on a throwaway data dir, driving the
// real `claude` CLI. Every turn the app starts must be on Haiku.
import assert from 'node:assert/strict';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { CliRunner } from '../../electron/cliRunner';
import { LocalStore } from '../../electron/store';
import type { StreamEventPayload } from '../../shared/types';
import { sleep, tempDir, waitFor } from './tmp';

export { sleep, waitFor };

export const HAIKU = /^(haiku|claude-haiku-[\w.-]+)$/;
/** A second Haiku id, for switching models on a live process without leaving Haiku. */
export const OTHER_HAIKU = 'claude-haiku-4-5';

export function liveFixture(onEvent: (ev: StreamEventPayload) => void = () => {}) {
  assert.ok(process.env.CHUD_TEST_ROOT, 'run live tests through tests/run.mjs');
  const root = tempDir('live');
  const store = new LocalStore(path.join(root, 'data'));
  const waiters = new Set<(ev: StreamEventPayload) => void>();
  const emit = (ev: StreamEventPayload) => {
    for (const w of [...waiters]) w(ev);
    onEvent(ev);
  };
  const runner = new CliRunner(store, emit);

  // Guard: refuse to start any turn that would not run on Haiku
  const realSend = runner.sendMessage.bind(runner);
  runner.sendMessage = async (req, internal) => {
    const model = req.model || store.getSession(req.sessionId)?.model || '';
    if (!HAIKU.test(model)) return { ok: false, error: `live tests run on Haiku only (asked for "${model}")` };
    return realSend(req, internal);
  };

  const inner = runner as unknown as {
    activeProcesses: Map<string, { pid?: number; stdout: NodeJS.ReadableStream }>;
    liveClaude: Map<string, { appliedModel: string; appliedEffort: string }>;
  };

  return {
    root,
    store,
    runner,
    emit,
    waitRunFinished(sessionId: string, timeoutMs = 120_000): Promise<boolean> {
      return new Promise((resolve) => {
        const done = (ok: boolean) => {
          clearTimeout(timer);
          waiters.delete(fn);
          resolve(ok);
        };
        const timer = setTimeout(() => done(false), timeoutMs);
        const fn = (ev: StreamEventPayload) => {
          if (ev.type === 'run-finished' && ev.sessionId === sessionId) done(true);
        };
        waiters.add(fn);
      });
    },
    pid: (sid: string) => inner.activeProcesses.get(sid)?.pid,
    live: (sid: string) => inner.liveClaude.get(sid),
    /** Records the model id the CLI reports on each reply from this session's current process. */
    tapModels(sid: string): string[] {
      const seen: string[] = [];
      let buffer = '';
      inner.activeProcesses.get(sid)?.stdout.on('data', (chunk) => {
        buffer += String(chunk);
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'assistant' && !ev.parent_tool_use_id && ev.message?.model) seen.push(ev.message.model);
          } catch {
            // not a JSON line
          }
        }
      });
      return seen;
    },
    assistants: (sid: string) => store.getSession(sid)!.messages.filter((m) => m.role === 'assistant'),
    users: (sid: string) => store.getSession(sid)!.messages.filter((m) => m.role === 'user'),
    lastAssistantText: (sid: string) =>
      [...(store.getSession(sid)?.messages || [])].reverse().find((m) => m.role === 'assistant')?.content || '',
  };
}

/** Each check is its own reported subtest, and the flow carries on after a failed one. */
export function checker(t: TestContext) {
  const start = Date.now();
  return async (ok: unknown, label: string) => {
    await t.test(`${((Date.now() - start) / 1000).toFixed(1)}s ${label}`, () => assert.ok(ok, label));
  };
}

// ── GPT (Codex) live turns: always the cheapest Luna, low effort, Fast off (the user's rule) ──

/** The model every live GPT turn uses. */
export const CODEX_TEST_MODEL = 'gpt-5.6-luna';

const versionOf = (id: string): number[] => (/(\d+(?:\.\d+)*)/.exec(id)?.[1] || '999').split('.').map(Number);
const compareVersions = (a: number[], b: number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
};

/**
 * gpt-5.6-luna when model/list has it, otherwise the cheapest Luna (taken as the lowest version).
 * Throws when there is no Luna: a live test never falls back to Codex's default (Astra).
 */
export function pickCodexTestModel(models: { id: string }[]): string {
  const ids = models.map((m) => m.id);
  const exact = ids.find((id) => id.toLowerCase() === CODEX_TEST_MODEL);
  const luna = exact || ids.filter((id) => /luna/i.test(id)).sort((a, b) => compareVersions(versionOf(a), versionOf(b)))[0];
  if (!luna) throw new Error(`No Luna model in model/list (${ids.join(', ') || 'empty'}): not running a live GPT turn on anything else.`);
  assertNotAstra(luna);
  return luna;
}

export function assertNotAstra(model: string | undefined): void {
  if (!model || /astra/i.test(model)) throw new Error(`Refusing a live GPT turn on "${model || '(Codex default)'}": tests use Luna only, never Astra or the default.`);
}

/**
 * Checked before every live GPT send: an explicit non-Astra model, low effort, Fast off, no
 * persistent. Throws (failing the test) before anything is sent.
 */
export function guardCodexTestTurn(session: { provider: string; model?: string; codexEffort?: string; codexServiceTier?: string; effort?: string } | undefined): void {
  if (!session || session.provider !== 'codex') return;
  assertNotAstra(session.model);
  const effort = session.codexEffort || session.effort;
  if (effort !== 'low') throw new Error(`Live GPT turns run at low effort (got "${effort || 'default'}").`);
  if (session.codexServiceTier) throw new Error(`Live GPT turns run with Fast off (got tier "${session.codexServiceTier}").`);
}
