// Which model / effort / permission mode the phone composer shows after a state snapshot (reconnect or Sync).
// A session that is open keeps its own settings; the desktop's defaults are for a new chat only. Resetting
// an open session to the defaults made the next phone message switch its model and permission mode.
import type { EffortLevel, PermissionMode, ProviderId } from './types';

export interface ComposerConfig {
  provider: ProviderId;
  model: string;
  effort: EffortLevel;
  permissionMode: PermissionMode;
}

interface DefaultsLike {
  provider?: ProviderId;
  model?: string;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
}

interface SessionLike {
  id: string;
  provider: ProviderId;
  model: string;
  effort?: EffortLevel;
  permissionMode: PermissionMode;
}

export function composerConfigAfterSnapshot(
  defaults: DefaultsLike | undefined,
  sessions: readonly SessionLike[],
  openSessionId: string | null | undefined
): ComposerConfig {
  const open = openSessionId ? sessions.find((s) => s.id === openSessionId) : undefined;
  if (open) {
    return { provider: open.provider, model: open.model, effort: open.effort || 'high', permissionMode: open.permissionMode };
  }
  return {
    provider: defaults?.provider || 'claude',
    model: defaults?.model || 'claude-opus-5-5',
    effort: defaults?.effort || 'high',
    permissionMode: defaults?.permissionMode || 'auto',
  };
}
