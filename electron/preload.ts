import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  AppSettings,
  ChudConnectAuthRequest,
  CommandDeckAPI,
  ConfirmationDecision,
  CreateSessionRequest,
  HandoffRequest,
  ProviderId,
  ProviderSetupAction,
  SendMessageRequest,
  SessionConfigPatch,
  SessionTriagePatch,
  StreamEventPayload,
} from '../shared/types';

const api: CommandDeckAPI = {
  getInitialState: () => ipcRenderer.invoke('state:get'),
  getProviderStatuses: (force?: boolean) => ipcRenderer.invoke('providers:status', force === true),
  openProviderSetup: (provider: ProviderId, action: ProviderSetupAction) =>
    ipcRenderer.invoke('providers:open-setup', provider, action),
  getOllamaModels: () => ipcRenderer.invoke('providers:ollama-models'),
  getConnectors: (projectPath?: string) => ipcRenderer.invoke('connectors:list', projectPath),
  getGitInfo: (projectPath: string) => ipcRenderer.invoke('git:info', projectPath),
  getGitDiff: (projectPath: string, filePath?: string) => ipcRenderer.invoke('git:diff', projectPath, filePath),
  gitCommit: (projectPath: string, message: string) => ipcRenderer.invoke('git:commit', projectPath, message),
  getGitPrStatus: (cwd: string) => ipcRenderer.invoke('git:pr-status', cwd),
  previewGitAction: (req) => ipcRenderer.invoke('git:action-preview', req),
  gitPushBranch: (req) => ipcRenderer.invoke('git:push', req),
  gitCreatePullRequest: (req) => ipcRenderer.invoke('git:create-pr', req),
  roadmapRefreshTaskPr: (ref) => ipcRenderer.invoke('roadmap:refresh-task-pr', ref),
  pullRequestsList: (req) => ipcRenderer.invoke('pull-requests:list', req),
  pullRequestsResolveConflicts: (req) => ipcRenderer.invoke('pull-requests:resolve-conflicts', req),
  pullRequestsPreviewMerge: (req) => ipcRenderer.invoke('pull-requests:preview-merge', req),
  pullRequestsMerge: (req) => ipcRenderer.invoke('pull-requests:merge', req),
  pickFolder: () => ipcRenderer.invoke('dialog:pick-folder'),
  pickFiles: () => ipcRenderer.invoke('dialog:pick-files'),
  inspectFiles: (filePaths: string[]) => ipcRenderer.invoke('files:inspect', filePaths),
  savePastedFile: (name: string, base64Data: string) =>
    ipcRenderer.invoke('files:save-pasted', name, base64Data),
  getPathForFile: (file: File) => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        return webUtils.getPathForFile(file) || '';
      }
    } catch {
      // ignore
    }
    return (file as File & { path?: string }).path || '';
  },
  pickWallpaper: () => ipcRenderer.invoke('dialog:pick-wallpaper'),
  loadWallpaperDataUrl: (filePath?: string) => ipcRenderer.invoke('wallpaper:load', filePath),
  getSystemIdleSeconds: () => ipcRenderer.invoke('system:idle-seconds'),
  loadLocalImage: (filePath: string) => ipcRenderer.invoke('image:load-local', filePath),
  copyImage: (src: string) => ipcRenderer.invoke('image:copy', src),
  copyText: (text: string) => ipcRenderer.invoke('clipboard:write-text', text),
  getImageThumbnail: (filePath: string, kind: 'inline' | 'tile', dpr: number) =>
    ipcRenderer.invoke('image:thumbnail', filePath, kind, dpr),
  addProject: (folderPath: string) => ipcRenderer.invoke('project:add', folderPath),
  getNewProjectDefaults: () => ipcRenderer.invoke('project:new-defaults'),
  createProject: (req: { name: string; parentDir: string; gitInit: boolean }) =>
    ipcRenderer.invoke('project:create', req),
  removeProject: (projectId: string) => ipcRenderer.invoke('project:remove', projectId),
  renameProject: (projectId: string, displayName: string) =>
    ipcRenderer.invoke('project:rename', projectId, displayName),
  setProjectWorkflowMode: (projectId, mode) =>
    ipcRenderer.invoke('project:set-workflow-mode', projectId, mode),
  toggleProjectCollapsed: (projectId: string, collapsed: boolean) =>
    ipcRenderer.invoke('project:collapse', projectId, collapsed),
  reorderProjects: (orderedProjectIds: string[]) =>
    ipcRenderer.invoke('project:reorder', orderedProjectIds),
  createSession: (req: CreateSessionRequest) => ipcRenderer.invoke('session:create', req),
  loadSession: (sessionId: string) => ipcRenderer.invoke('session:load', sessionId),
  loadSessionFast: (sessionId: string) => ipcRenderer.invoke('session:load-fast', sessionId),
  setWatchedSessions: (sessionIds: string[]) => ipcRenderer.invoke('renderer:set-watched-sessions', sessionIds),
  deleteSession: (sessionId: string) => ipcRenderer.invoke('session:delete', sessionId),
  renameSession: (sessionId: string, title: string) => ipcRenderer.invoke('session:rename', sessionId, title),
  updateSessionConfig: (sessionId: string, patch: SessionConfigPatch) =>
    ipcRenderer.invoke('session:update-config', sessionId, patch),
  updateSessionTriage: (updates: Array<{ sessionId: string; patch: SessionTriagePatch }>) =>
    ipcRenderer.invoke('session:update-triage', updates),
  sendMessage: (req: SendMessageRequest) => ipcRenderer.invoke('session:send', req),
  stopSession: (sessionId: string) => ipcRenderer.invoke('session:stop', sessionId),
  resumeSessionNow: (sessionId: string) => ipcRenderer.invoke('session:resume-now', sessionId),
  cancelAutoResume: (sessionId: string) => ipcRenderer.invoke('session:cancel-auto-resume', sessionId),
  respondConfirmation: (decision: ConfirmationDecision) =>
    ipcRenderer.invoke('session:respond-confirmation', decision),
  compactSession: (sessionId: string) => ipcRenderer.invoke('session:compact', sessionId),
  inspectSessionContext: (
    sessionId: string | null,
    projectPath?: string,
    forceRefresh?: boolean
  ) => ipcRenderer.invoke('context:inspect', sessionId, projectPath, forceRefresh),
  createHandoff: (req: HandoffRequest) => ipcRenderer.invoke('session:handoff', req),
  importClaudeHistory: () => ipcRenderer.invoke('usage:import-claude'),
  getUsageAnalytics: (req) => ipcRenderer.invoke('usage:analytics', req),
  getClaudeUsage: () => ipcRenderer.invoke('claude:usage'),
  listClaudeAccounts: (force?: boolean) => ipcRenderer.invoke('claude-accounts:list', force === true),
  claudeAccountAction: (action) => ipcRenderer.invoke('claude-accounts:act', action),
  getClaudeAccountUsage: (id: string, force?: boolean) => ipcRenderer.invoke('claude-accounts:usage', id, force === true),
  setSessionClaudeAccount: (sessionId: string, id: string) =>
    ipcRenderer.invoke('session:set-claude-account', sessionId, id),
  refreshClaudeUsage: () => ipcRenderer.invoke('claude:refresh-usage'),
  getClaudePlan: (force?: boolean) => ipcRenderer.invoke('claude:plan', force === true),
  openClaudeResetPage: (req) => ipcRenderer.invoke('claude:open-reset-page', req),
  openAntigravityUsage: () => ipcRenderer.invoke('antigravity:open-usage'),
  saveGeminiUsage: (input) => ipcRenderer.invoke('antigravity:save-usage', input),
  previewClaudeChats: () => ipcRenderer.invoke('claude:preview-chats'),
  importClaudeChats: (projectDirKeys?: string[], sources?: string[]) =>
    ipcRenderer.invoke('claude:import-chats', projectDirKeys, sources),
  updateSettings: (patch: Partial<AppSettings>) => ipcRenderer.invoke('settings:update', patch),
  getHeavyJobs: () => ipcRenderer.invoke('heavy:status'),
  listClaudeMcpServers: () => ipcRenderer.invoke('mcp:claude-servers'),
  getModelCatalog: (force?: boolean) => ipcRenderer.invoke('models:catalog', force === true),
  getCodexStatus: (force?: boolean) => ipcRenderer.invoke('codex:status', force === true),
  listCodexSkills: (sessionId: string) => ipcRenderer.invoke('codex:list-skills', sessionId),
  getVoiceModelStatus: () => ipcRenderer.invoke('voice:model-status'),
  deleteVoiceModels: () => ipcRenderer.invoke('voice:delete-models'),
  getDiscordRpcStatus: () => ipcRenderer.invoke('rpc:status'),
  refreshDiscordRpc: () => ipcRenderer.invoke('rpc:refresh'),
  setActiveSessionForRpc: (sessionId: string | null) =>
    ipcRenderer.invoke('rpc:set-active-session', sessionId),
  getRemoteControlStatus: () => ipcRenderer.invoke('remote:status'),
  rotateRemoteToken: () => ipcRenderer.invoke('remote:rotate-token'),
  disconnectRemoteClient: (clientId: string) =>
    ipcRenderer.invoke('remote:disconnect-client', clientId),
  disconnectAllRemoteClients: () => ipcRenderer.invoke('remote:disconnect-all'),
  connectRegister: (req: ChudConnectAuthRequest) =>
    ipcRenderer.invoke('remote:connect-register', req),
  connectLogin: (req: ChudConnectAuthRequest) => ipcRenderer.invoke('remote:connect-login', req),
  connectVerify2fa: (req) => ipcRenderer.invoke('remote:connect-verify-2fa', req),
  connectSetup2fa: (password: string, code?: string) =>
    ipcRenderer.invoke('remote:connect-setup-2fa', password, code),
  connectRevokeOtherSessions: () => ipcRenderer.invoke('remote:connect-revoke-others'),
  respondRemotePairing: (pairId: string, approve: boolean) =>
    ipcRenderer.invoke('remote:pair-respond', pairId, approve),
  removeRemoteDevice: (deviceId: string) => ipcRenderer.invoke('remote:remove-device', deviceId),
  connectEnable2fa: (code: string) => ipcRenderer.invoke('remote:connect-enable-2fa', code),
  connectDisable2fa: (password: string, code: string) =>
    ipcRenderer.invoke('remote:connect-disable-2fa', password, code),
  connectLogout: () => ipcRenderer.invoke('remote:connect-logout'),
  connectSyncNow: () => ipcRenderer.invoke('remote:connect-sync'),
  openPathInExplorer: (targetPath: string) => ipcRenderer.invoke('shell:open-path', targetPath),
  revealInExplorer: (absPath: string) => ipcRenderer.invoke('shell:reveal-in-explorer', absPath),
  launchExecutable: (targetPath: string) => ipcRenderer.invoke('shell:launch-executable', targetPath),
  openExternalUrl: (url: string) => ipcRenderer.invoke('shell:open-external', url),
  readFilePreview: (filePath: string, projectPath?: string) =>
    ipcRenderer.invoke('files:read-preview', filePath, projectPath),
  registerBrowserGuest: (webContentsId: number | null) =>
    ipcRenderer.invoke('browser:register-guest', webContentsId),
  captureBrowserToAttachment: () => ipcRenderer.invoke('browser:capture-attachment'),
  extractBrowserPageText: () => ipcRenderer.invoke('browser:extract-text'),
  listProjectFiles: (projectPath: string) => ipcRenderer.invoke('project:list-files', projectPath),
  resolveLocalPaths: (paths: string[], roots: string[], hintDirs?: string[]) =>
    ipcRenderer.invoke('files:resolve-local', paths, roots, hintDirs || []),
  listProjectDir: (projectPath: string, relDir?: string, includeIgnored?: boolean) =>
    ipcRenderer.invoke('project:list-dir', projectPath, relDir, includeIgnored),
  searchProjectFiles: (projectPath: string, query: string, includeIgnored?: boolean) =>
    ipcRenderer.invoke('project:search-files', projectPath, query, includeIgnored),
  listProjectCommands: (projectPath?: string) => ipcRenderer.invoke('project:list-commands', projectPath),
  listProjectSkills: (projectPath?: string) => ipcRenderer.invoke('project:list-skills', projectPath),
  clearSessionMessages: (sessionId: string) => ipcRenderer.invoke('session:clear', sessionId),
  getSessionApprovals: () => ipcRenderer.invoke('session-approval:list'),
  respondSessionApproval: (approvalId: string, approve: boolean) =>
    ipcRenderer.invoke('session-approval:respond', approvalId, approve),
  roadmapRead: (projectId: string) => ipcRenderer.invoke('roadmap:read', projectId),
  roadmapWrite: (req) => ipcRenderer.invoke('roadmap:write', req),
  roadmapAnswer: (req) => ipcRenderer.invoke('roadmap:answer', req),
  roadmapPlanStatus: () => ipcRenderer.invoke('roadmap:plan-status'),
  roadmapPlanRelease: (ref) => ipcRenderer.invoke('roadmap:plan-release', ref),
  roadmapPlanRetry: (projectId) => ipcRenderer.invoke('roadmap:plan-retry', projectId),
  roadmapStartNow: (req) => ipcRenderer.invoke('roadmap:start-now', req),
  roadmapKickoff: (req) => ipcRenderer.invoke('roadmap:kickoff', req),
  roadmapHostStatus: () => ipcRenderer.invoke('roadmap:host-status'),
  focusMainSession: (sessionId: string) => ipcRenderer.invoke('main:focus-session', sessionId),
  relaunchApp: () => ipcRenderer.invoke('app:relaunch'),
  getInterruptedChats: () => ipcRenderer.invoke('interrupted:list'),
  resumeInterruptedChats: (ids) => ipcRenderer.invoke('interrupted:resume', ids),
  dismissInterruptedChats: (ids) => ipcRenderer.invoke('interrupted:dismiss', ids),
  getAutoUpdateStatus: () => ipcRenderer.invoke('update:status'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  restartAndUpdate: () => ipcRenderer.invoke('update:restart'),
  dotsGetState: () => ipcRenderer.invoke('dots:state'),
  dotsSetLayout: (
    visible: boolean,
    bounds?: { x: number; y: number; width: number; height: number },
    opts?: { widgetActive?: boolean }
  ) => ipcRenderer.invoke('dots:set-layout', visible, bounds, opts),
  dotsFocus: () => ipcRenderer.invoke('dots:focus'),
  dotsNavigateHome: () => ipcRenderer.invoke('dots:home'),
  dotsReload: () => ipcRenderer.invoke('dots:reload'),
  dotsRecover: (confirmed) => ipcRenderer.invoke('dots:recover', confirmed),
  dotsGoBack: () => ipcRenderer.invoke('dots:back'),
  dotsGoForward: () => ipcRenderer.invoke('dots:forward'),
  dotsCallAction: (action) => ipcRenderer.invoke('dots:call-action', action),
  dotsOpenExternalApp: () => ipcRenderer.invoke('dots:open-external-app'),
  dotsAvatarPick: () => ipcRenderer.invoke('dots:avatar-pick'),
  dotsAvatarCommit: () => ipcRenderer.invoke('dots:avatar-commit'),
  dotsAvatarLoad: () => ipcRenderer.invoke('dots:avatar-load'),
  dotsAvatarReset: () => ipcRenderer.invoke('dots:avatar-reset'),
  logFocusProbe: (payload) => {
    void ipcRenderer.invoke('diag:focus-probe', payload).catch(() => {});
  },
  onWindowVisibility: (cb: (hidden: boolean) => void) => {
    const listener = (_evt: Electron.IpcRendererEvent, hidden: boolean) => cb(Boolean(hidden));
    ipcRenderer.on('window:visibility', listener);
    return () => ipcRenderer.removeListener('window:visibility', listener);
  },
  onStreamEvent: (cb: (event: StreamEventPayload) => void) => {
    const listener = (_evt: Electron.IpcRendererEvent, payload: StreamEventPayload) => cb(payload);
    ipcRenderer.on('stream:event', listener);
    return () => ipcRenderer.removeListener('stream:event', listener);
  },
};

contextBridge.exposeInMainWorld('commandDeck', api);
