// Discord Rich Presence model + effort display formatting and live updates.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type net from 'node:net';
import { LocalStore } from '../../electron/store';
import { DiscordRpcService } from '../../electron/discordRpc';
import { formatDiscordModelAndEffort, formatDiscordModelName } from '../../shared/modelDisplay';
import { formatEffortLabel } from '../../shared/effort';
import { GENERIC_DISCORD_PROJECT_LABEL } from '../../shared/projectName';
import type { CodexModelInfo } from '../../shared/codex';
import type { ModelCatalog } from '../../shared/modelCatalog';
import type { Session } from '../../shared/types';
import { tempDir } from '../helpers/tmp';

const CODEX_MODELS: CodexModelInfo[] = [
  {
    id: 'gpt-6.3-astra',
    displayName: 'GPT-6.3-Astra',
    description: '',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    defaultEffort: 'low',
    isDefault: true,
    inputModalities: ['text'],
    serviceTiers: [],
  },
  {
    id: 'gpt-6.1-terra',
    displayName: 'GPT-6.1 Terra',
    description: '',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    defaultEffort: 'low',
    isDefault: false,
    inputModalities: ['text'],
    serviceTiers: [],
  },
  {
    id: 'gpt-6-luna',
    displayName: 'GPT-6-Luna',
    description: '',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'medium',
    isDefault: false,
    inputModalities: ['text'],
    serviceTiers: [],
  },
];

const MODEL_CATALOG: ModelCatalog = {
  claude: [
    { id: 'claude-opus-5-6', label: 'Opus 5.6' },
    { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6' },
    { id: 'claude-fable-5-2', label: 'Fable 5.2' },
    { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
    { id: 'claude-future-6-1', label: 'Future 6.1' },
  ],
  gemini: [
    { id: 'gemini-4-neon', label: 'Gemini Neon' },
    { id: 'gemini-helium', label: 'Gemini Helium' },
    { id: 'gemini-5-nova', label: 'Gemini 5 Nova' },
  ],
  updatedAt: 1,
};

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

describe('formatEffortLabel', () => {
  test('maps xhigh to Extra on Claude and XHigh/Extra High elsewhere', () => {
    assert.equal(formatEffortLabel('xhigh', 'claude'), 'Extra');
    assert.equal(formatEffortLabel('xhigh', 'claude', { compact: true }), 'Extra');
    assert.equal(formatEffortLabel('xhigh', 'antigravity'), 'Extra High');
    assert.equal(formatEffortLabel('xhigh', 'antigravity', { compact: true }), 'XHigh');
    assert.equal(formatEffortLabel('max', 'claude', { compact: true }), 'Max');
  });
});

describe('formatDiscordModelAndEffort', () => {
  test('formats Claude models with full version and effective effort', () => {
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'claude-opus-5-6', effort: 'max' }),
      'Claude Opus 5.6 Max'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'claude-opus-5-6', effort: 'xhigh' }),
      'Claude Opus 5.6 Extra'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'claude-sonnet-5-6', effort: 'high' }),
      'Claude Sonnet 5.6 High'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'claude-fable-5-2', effort: 'medium' }),
      'Claude Fable 5.2 Medium'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' }),
      'Claude Haiku 5.5 Low'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'claude-opus-5-6[1m]', effort: 'max' }),
      'Claude Opus 5.6 Max'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'claude-opus-4-6', effort: 'max' }),
      'Claude Opus 4.6 Max'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'claude-opus-5', effort: 'max' }),
      'Claude Opus 5 Max'
    );
    // Models without max clamp effort to high
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'claude-haiku-4-5-20251001', effort: 'max' }),
      'Claude Haiku 4.5 High'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'claude-sonnet-4-20250514', effort: 'high' }),
      'Claude Sonnet 4 High'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'claude-3-5-sonnet-20241022', effort: 'high' }),
      'Claude 3.5 Sonnet High'
    );
    // Bare aliases do not fabricate a version number
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'opus', effort: 'max' }),
      'Claude Opus Max'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'claude', model: 'sonnet', effort: 'xhigh' }),
      'Claude Sonnet Extra'
    );
    // Live catalog labels are picked up for new models
    assert.equal(
      formatDiscordModelAndEffort(
        { provider: 'claude', model: 'claude-future-6-1', effort: 'high' },
        { modelCatalog: MODEL_CATALOG }
      ),
      'Claude Future 6.1 High'
    );
  });

  test('formats Gemini and Antigravity models with canonical labels and effective effort', () => {
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'antigravity', model: 'gemini-4-neon', effort: 'high' }),
      'Gemini 4 Neon High'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' }),
      'Gemini 4 Neon XHigh'
    );
    // Max on Gemini lowers to XHigh
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'antigravity', model: 'gemini-4-neon', effort: 'max' }),
      'Gemini 4 Neon XHigh'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'antigravity', model: 'gemini-3.8-flash', effort: 'medium' }),
      'Gemini 3.8 Flash Medium'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'antigravity', model: 'gemini-4-argon', effort: 'low' }),
      'Gemini 4 Argon Low'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'gemini', model: 'gemini-2.5-pro', effort: 'high' }),
      'Gemini 2.5 Pro High'
    );
    // Effort suffix in raw id is not duplicated
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'antigravity', model: 'gemini-4-neon-xhigh', effort: 'xhigh' }),
      'Gemini 4 Neon XHigh'
    );
    // Legacy non-Gemini Antigravity model normalizes to Gemini 4 Neon
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'antigravity', model: 'claude-opus-5-5', effort: 'high' }),
      'Gemini 4 Neon High'
    );
    // Live catalog labels from agy models
    assert.equal(
      formatDiscordModelAndEffort(
        { provider: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' },
        { modelCatalog: MODEL_CATALOG }
      ),
      'Gemini Neon XHigh'
    );
    assert.equal(
      formatDiscordModelAndEffort(
        { provider: 'antigravity', model: 'gemini-5-nova', effort: 'high' },
        { modelCatalog: MODEL_CATALOG }
      ),
      'Gemini 5 Nova High'
    );
  });

  test('formats GPT (Codex) models with canonical display names and effective effort', () => {
    const ctx = { codexModels: CODEX_MODELS };
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', codexEffort: 'xhigh' }, ctx),
      'GPT-6.3-Astra XHigh'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', codexEffort: 'ultra' }, ctx),
      'GPT-6.3-Astra Ultra'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', codexEffort: 'persistent' }, ctx),
      'GPT-6.3-Astra Persistent'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'codex', model: 'gpt-6.1-terra', effort: 'max' }, ctx),
      'GPT-6.1 Terra Max'
    );
    // Unsupported codexEffort on luna falls back to luna's defaultEffort ("medium")
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'codex', model: 'gpt-6-luna', effort: 'high', codexEffort: 'ultra' }, ctx),
      'GPT-6-Luna Medium'
    );
    // Empty model resolves the default Codex model
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'codex', model: '', effort: 'high', codexEffort: 'max' }, ctx),
      'GPT-6.3-Astra Max'
    );
    // Without loaded codexModels, formats cleanly from the model id
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', codexEffort: 'high' }),
      'GPT-6.3-Astra High'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'codex', model: '', effort: undefined }),
      'GPT'
    );
  });

  test('strips local paths and GGUF suffixes for Ollama models without leaking folders', () => {
    assert.equal(
      formatDiscordModelName('ollama', 'hf.co/bartowski/Qwen3.8-27B-GGUF:Q6_K'),
      'Qwen3.8-27B (Local)'
    );
    assert.equal(
      formatDiscordModelAndEffort({ provider: 'ollama', model: 'C:\\Users\\Cam\\Secret Folder\\model.gguf', effort: 'high' }),
      'model.gguf (Local)'
    );
  });
});

describe('DiscordRpcService presence integration', () => {
  test('renders complete model + effort, updates on config changes, and preserves privacy & other fields', () => {
    const dir = tempDir('discord-model');
    const projectDir = path.join(tempDir('projects'), 'Secret Folder Name');
    fs.mkdirSync(projectDir);
    const store = new LocalStore(dir);
    const project = store.addProject(projectDir);
    const session = store.createSession({
      projectId: project.id,
      provider: 'claude',
      model: 'claude-opus-5-6',
      effort: 'max',
      title: 'Private session title',
    });

    store.updateSettings({
      discordRpc: {
        ...store.getSettings().discordRpc!,
        enabled: true,
        clientId: '123456',
        showTokens: false,
      },
    });

    const rpc = new DiscordRpcService(store, {
      getModelCatalog: () => MODEL_CATALOG,
      getCodexModels: () => CODEX_MODELS,
    });
    const frames = connect(rpc);

    const live = store.getSession(session.id) as Session;
    live.status = 'running';
    live.messages = [{ id: 'm1', role: 'assistant', content: '', thinking: 'reasoning...', timestamp: 1 }];

    rpc.setActiveSession(session.id);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].args.activity.details, `Thinking... · ${GENERIC_DISCORD_PROJECT_LABEL}`);
    assert.equal(frames[0].args.activity.state, 'Claude Opus 5.6 Max');
    assert.ok((frames[0].args.activity.timestamps as { start?: number })?.start);
    assert.equal(
      (frames[0].args.activity.assets as { large_text?: string })?.large_text,
      'Chud Code · Nothing Ever compiles'
    );
    assert.ok(!JSON.stringify(frames[0]).includes('Secret Folder Name'));

    // Explicit display name is shown without leaking the underlying folder
    store.renameProject(project.id, 'Okaerinyasai');
    rpc.notifyProjectRenamed();
    assert.equal(frames.at(-1)!.args.activity.details, 'Thinking... · Okaerinyasai');
    assert.equal(frames.at(-1)!.args.activity.state, 'Claude Opus 5.6 Max');

    // Effort change on Claude updates immediately (xhigh -> Extra)
    store.updateSessionConfig(session.id, { effort: 'xhigh' });
    rpc.notifySessionConfigChanged();
    assert.equal(frames.at(-1)!.args.activity.state, 'Claude Opus 5.6 Extra');

    // Switching to Gemini uses canonical Gemini display name + XHigh
    store.updateSessionConfig(session.id, { provider: 'antigravity', model: 'gemini-4-neon', effort: 'max' });
    rpc.notifySessionConfigChanged();
    assert.equal(frames.at(-1)!.args.activity.state, 'Gemini Neon XHigh');

    // Switching to GPT uses canonical Codex displayName + effective codexEffort
    store.updateSessionConfig(session.id, { provider: 'codex', model: 'gpt-6.3-astra', codexEffort: 'ultra' });
    rpc.notifySessionConfigChanged();
    assert.equal(frames.at(-1)!.args.activity.state, 'GPT-6.3-Astra Ultra');

    store.updateSessionConfig(session.id, { codexEffort: 'persistent' });
    rpc.notifySessionConfigChanged();
    assert.equal(frames.at(-1)!.args.activity.state, 'GPT-6.3-Astra Persistent');

    // showTokens preserves tokens/cost alongside model + effort; showModel: false hides model line
    live.totalUsage = { inputTokens: 100_000, outputTokens: 29_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
    live.totalCostUsd = 1.25;
    store.updateSettings({ discordRpc: { ...store.getSettings().discordRpc!, showTokens: true } });
    rpc.forceRefresh();
    assert.equal(frames.at(-1)!.args.activity.state, 'GPT-6.3-Astra Persistent · 129K tok · $1.25');

    store.updateSettings({ discordRpc: { ...store.getSettings().discordRpc!, showModel: false } });
    rpc.forceRefresh();
    assert.equal(frames.at(-1)!.args.activity.state, '129K tok · $1.25');
  });
});
