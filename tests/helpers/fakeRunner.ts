// Stand-in for the parts of CliRunner that SessionMgmtService uses. Nothing is spawned.
import type { SessionMgmtService } from '../../electron/sessionMgmt';
import type { TurnOrigin } from '../../electron/cliRunner';
import type { SendMessageRequest } from '../../shared/types';

export function fakeRunner() {
  const state = {
    sent: [] as { sessionId: string; prompt: string; origin?: TurnOrigin }[],
    interrupted: [] as string[],
    stopped: [] as string[],
    released: [] as string[],
    permissionApplied: [] as string[],
    busy: new Set<string>(),
    background: new Map<string, number>(),
    origins: new Map<string, TurnOrigin>(),
    needsUser: new Set<string>(),
  };
  const runner = {
    sendMessage: async (req: SendMessageRequest, internal: { origin?: TurnOrigin } = {}) => {
      state.sent.push({ sessionId: req.sessionId, prompt: req.prompt, origin: internal.origin });
      return { ok: true } as { ok: boolean; error?: string };
    },
    interruptSession: (id: string) => void state.interrupted.push(id),
    stopSession: (id: string) => void state.stopped.push(id),
    isSessionBusy: (id: string) => state.busy.has(id),
    getBackgroundTaskCount: (id: string) => state.background.get(id) || 0,
    releaseIdleProcess: (id: string) => {
      state.released.push(id);
      return true;
    },
    getTurnOrigin: (id: string): TurnOrigin => state.origins.get(id) || 'human',
    getPendingConfirmationForSession: (id: string) => (state.needsUser.has(id) ? ({ id: 'c' } as never) : (undefined as never)),
    applyPermissionModeNow: (id: string) => {
      state.permissionApplied.push(id);
      return false;
    },
  } satisfies ConstructorParameters<typeof SessionMgmtService>[1];
  return Object.assign(runner, { state });
}
