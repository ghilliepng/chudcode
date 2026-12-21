import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatTurnTimestamp,
  formatTurnTimestampFull,
  resolveTurnCompletedAt,
} from '../../shared/turnTimestamp';
import type { ChatMessage } from '../../shared/types';

function makeAssistant(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'a-1',
    role: 'assistant',
    content: 'All set! Let me know if you want any tweaks.',
    timestamp: 1_700_000_000_000,
    startedAt: 1_700_000_000_000,
    completedAt: 1_700_000_042_000,
    durationMs: 42_000,
    provider: 'claude',
    model: 'claude-opus-4-6',
    ...overrides,
  };
}

describe('resolveTurnCompletedAt', () => {
  test('returns completedAt for finished Claude and Gemini turns waiting for reply', () => {
    const claude = makeAssistant({ provider: 'claude', completedAt: 1_700_000_050_000 });
    const agyGemini = makeAssistant({ provider: 'antigravity', model: 'gemini-3-pro', completedAt: 1_700_000_060_000 });
    const cliGemini = makeAssistant({ provider: 'gemini', model: 'gemini-2.5-pro', completedAt: 1_700_000_070_000 });

    assert.equal(resolveTurnCompletedAt([claude], { isRunningTurn: false, isWaitingForReply: true }), 1_700_000_050_000);
    assert.equal(resolveTurnCompletedAt([agyGemini], { isRunningTurn: false, isWaitingForReply: true }), 1_700_000_060_000);
    assert.equal(resolveTurnCompletedAt([cliGemini], { isRunningTurn: false, isWaitingForReply: true }), 1_700_000_070_000);
  });

  test('uses the last message completion time in a multi-message assistant turn', () => {
    const intermediate = makeAssistant({
      id: 'a-1',
      content: 'Checking the files now…',
      completedAt: 1_700_000_010_000,
      tools: [{ id: 't-1', name: 'Read', summary: 'Read foo.ts', status: 'done', startedAt: 1_700_000_001_000, completedAt: 1_700_000_005_000 }],
    });
    const finalMsg = makeAssistant({
      id: 'a-2',
      content: 'Done — updated foo.ts.',
      completedAt: 1_700_000_095_000,
    });
    assert.equal(
      resolveTurnCompletedAt([intermediate, finalMsg], { isRunningTurn: false, isWaitingForReply: true }),
      1_700_000_095_000
    );
  });

  test('falls back to timestamp (plus durationMs when present) for imported or legacy turns', () => {
    const imported = makeAssistant({ completedAt: undefined, durationMs: undefined, timestamp: 1_700_000_123_000 });
    assert.equal(resolveTurnCompletedAt([imported], { isRunningTurn: false, isWaitingForReply: true }), 1_700_000_123_000);

    const legacy = makeAssistant({ completedAt: undefined, timestamp: 1_700_000_100_000, durationMs: 15_000 });
    assert.equal(resolveTurnCompletedAt([legacy], { isRunningTurn: false, isWaitingForReply: true }), 1_700_000_115_000);
  });

  test('returns null while running, inside subagents, or when not waiting for user reply', () => {
    const msg = makeAssistant();
    assert.equal(resolveTurnCompletedAt([msg], { isRunningTurn: true, isWaitingForReply: true }), null);
    assert.equal(resolveTurnCompletedAt([msg], { isRunningTurn: false, isWaitingForReply: false }), null);
    assert.equal(resolveTurnCompletedAt([], { isRunningTurn: false, isWaitingForReply: true }), null);
  });

  test('returns null for errored turns, running tools, or turns that did not end with a reply', () => {
    const errored = makeAssistant({ isError: true });
    assert.equal(resolveTurnCompletedAt([errored], { isRunningTurn: false, isWaitingForReply: true }), null);

    const withRunningTool = makeAssistant({
      tools: [{ id: 't-1', name: 'Bash', summary: 'npm test', status: 'running', startedAt: 1_700_000_005_000 }],
    });
    assert.equal(resolveTurnCompletedAt([withRunningTool], { isRunningTurn: false, isWaitingForReply: true }), null);

    const interruptedMidTool = makeAssistant({
      blocks: [
        { type: 'text', text: 'Let me check that file.' },
        { type: 'tool', toolId: 't-1' },
      ],
      tools: [{ id: 't-1', name: 'Read', summary: 'Read a.ts', status: 'error', startedAt: 1_700_000_001_000, completedAt: 1_700_000_002_000 }],
    });
    assert.equal(resolveTurnCompletedAt([interruptedMidTool], { isRunningTurn: false, isWaitingForReply: true }), null);
    assert.equal(
      resolveTurnCompletedAt([makeAssistant()], { isRunningTurn: false, isWaitingForReply: true, endsWithReply: false }),
      null
    );
  });

  test('allows turns that end with an image reply', () => {
    const imageOnly = makeAssistant({
      content: '',
      blocks: [{ type: 'image', image: { path: 'C:/out.png' } }],
    });
    assert.equal(resolveTurnCompletedAt([imageOnly], { isRunningTurn: false, isWaitingForReply: true }), 1_700_000_042_000);
  });
});

describe('formatTurnTimestamp', () => {
  const local = (year: number, month: number, day: number, hour: number, minute: number) =>
    new Date(year, month, day, hour, minute).getTime();

  test('formats same-day timestamps as time only', () => {
    const now = local(2026, 11, 15, 16, 0);
    const at = local(2026, 11, 15, 13, 5);
    const expectedTime = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    assert.equal(formatTurnTimestamp(at, now), expectedTime);
  });

  test('includes month and day for earlier days in the same year, and year for earlier years', () => {
    const now = local(2026, 11, 15, 16, 0);
    const yesterday = local(2026, 11, 14, 21, 30);
    const lastYear = local(2025, 11, 14, 21, 30);

    const yesterdayLabel = formatTurnTimestamp(yesterday, now);
    const lastYearLabel = formatTurnTimestamp(lastYear, now);

    assert.ok(yesterdayLabel.includes(','), `expected date + time, got "${yesterdayLabel}"`);
    assert.ok(!yesterdayLabel.includes('2026'), `did not expect current year in "${yesterdayLabel}"`);
    assert.ok(lastYearLabel.includes('2025'), `expected prior year in "${lastYearLabel}"`);
  });

  test('returns empty string for invalid timestamps and non-empty full tooltip for valid ones', () => {
    assert.equal(formatTurnTimestamp(0), '');
    assert.equal(formatTurnTimestamp(Number.NaN), '');
    assert.equal(formatTurnTimestampFull(0), '');
    assert.ok(formatTurnTimestampFull(local(2026, 11, 15, 13, 5)).length > 0);
  });
});
