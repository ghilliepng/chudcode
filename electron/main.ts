import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  protocol,

  session as electronSession,
  shell,
  Tray,
} from 'electron';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProjectFolder, defaultProjectParent } from './projectCreate';
import { WALLPAPER_SCHEME, WALLPAPER_VIDEO_EXTENSIONS, isWallpaperFile } from '../shared/wallpaper';
import { createWallpaperRequestHandler } from './wallpaperProtocol';
import { sanitizeProjectGroups } from '../shared/projectGroups';
import { settledTriagePatch } from '../shared/threadList';
import { sanitizeIdleCompactTest } from '../shared/idleCompact';
import { sanitizeHeavyNames } from '../shared/heavyJobs';
import { HeavyJobsService } from './heavyJobs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LocalStore } from './store';
import { acquireDataDirLock } from './instanceLock';
import { AutoUpdaterService } from './autoUpdater';
import { CliRunner, killProcessTree, resolveProviderBinary } from './cliRunner';
import { CodexService } from './codexService';
import { ModelCatalogService } from './modelCatalog';
import { codexLimitsForAutoResume } from '../shared/codex';
import { BrowserBridgeService } from './browserBridge';
import { DotsService } from './dotsService';
import { DotAvatarStore } from './dotAvatar';
import { DOT_AVATAR_EXTENSIONS } from '../shared/dotAvatar';
import { DiscordRpcService } from './discordRpc';
import { RemoteControlService } from './remoteServer';
import { SessionMgmtService } from './sessionMgmt';
import { RaidenBridge, raidenThreadPermissions } from './raidenBridge';
import { RoadmapService } from './roadmap/service';
import { publishDryRun, type PublishRequest } from './roadmap/pullRequest';
import {
  validateRoadmapAnswer,
  validateRoadmapKickoff,
  validateRoadmapStartNow,
  validateRoadmapTaskRef,
  validateRoadmapWrite,
} from '../shared/roadmapIpc';
import { AutoResumeService } from './autoResume';
import { RestartResumeService } from './restartResume';
import {
  buildHandoffPrompt,
  getGitDiff,
  getGitInfo,
  gitCommit,
  listGitWorktreePaths,
  listProjectCommands,
  listProjectFiles,
  listProjectSkills,
} from './gitService';
import {
  createPullRequest,
  getBranchPrStatus,
  previewGitAction,
  pushFeatureBranch,
} from './gitActions';
import {
  normalizeWorkflowMode,
  type GitActionPreviewRequest,
  type GitCreatePrRequest,
  type GitPushRequest,
  type ProjectGitWorkflowMode,
} from '../shared/gitActions';
import { PullRequestsService } from './pullRequests';
import {
  isPullRequestMergeMethod,
  type MergePrRequest,
  type PreviewMergePrRequest,
  type PullRequestsListRequest,
  type ResolvePrConflictsRequest,
} from '../shared/pullRequests';
import { resolveLocalPaths } from './localPathResolver';
import { preserveWindowsMicLevel } from './callAudioPolicy';
import { ThumbnailService } from './imageThumbs';
import { copyImageToClipboard, copyTextToClipboard } from './imageClipboard';
import { normalizeLocalPathInput, resolveLocalImagePath } from '../shared/imagePath';
import {
  isValidProviderId,
  isValidSetupAction,
  openProviderSetup,
} from './providerSetup';
import { listClaudeMcpServers, sanitizeGeminiMcpShare, sanitizeMcpEagerServers } from './claudeMcpServers';
import { isValidImportSource } from './providerImporter';
import { ProviderConnectionService } from './providerConnections';
import { isPrimaryProviderConfirmed, isProviderDisconnected } from '../shared/providerAvailability';
import {
  discoverLocalConnectors,
  importClaudeChats,
  importClaudeLocalHistory,
  previewClaudeChats,
} from './claudeImporter';
import {
  AGY_USAGE_AFTER_TURN_MIN_INTERVAL_MS,
  AGY_USAGE_WHILE_RUNNING_MIN_INTERVAL_MS,
  UsageAnalyticsService,
} from './usageAnalytics';
import { ContextInspectorService, findClaudeExecutable } from './contextInspector';
import { disposeSharedWatchWorker } from './watchWorker';
import { ClaudeAccountsService, parseClaudeAccountAction } from './claudeAccounts';
import { ClaudePlanService, runClaudeAuthStatus } from './claudePlan';
import { MAIN_CLAUDE_ACCOUNT } from '../shared/claudeAccounts';
import {
  NoClaudePlanLimitsError,
  getClaudeUsage,
  peekClaudeUsage,
  recordClaudeRateLimitEvent,
  refreshClaudeUsage,
  resetClaudeUsageCache,
  seedClaudeUsage,
  setClaudeUsageProbe,
  setLiveClaudeUsageProvider,
} from '../src/services/claudeUsage';
import { liveClaudeRoadmapQuota } from './roadmap/quota';
import { LimitLog } from './limitLog';
import { initCrashLogger, logEvent, watchWindow } from './crashLogger';
import { installWin32RestoreCloak } from './win32RestoreCloak';
import {
  TrayLifecycleController,
  defaultTrayIconCandidates,
  resolveTrayIconImage,
} from './trayLifecycle';
import {
  createSessionCoalescer,
  isSessionWatched,
  prepareRendererSessionEvent,
  sessionUpdateIntervalMs,
  UNWATCHED_SUMMARY_FLUSH_MS,
} from './sessionCoalescer';
import { createHousekeeping, createWorktreeTrashSweepTask, HOUSEKEEPING_TICK_MS } from './housekeeping';
import {
  launchValidatedExecutable,
  validateExecutableLaunchPath,
} from './launchExecutable';
import {
  DANGEROUS_OPEN_EXTS,
  SAFE_OPEN_EXTS,
  appPermissionAllowed,
  isAppPageUrl as isAppPageUrlFor,
  isSensitiveFile as isSensitiveFileIn,
  isUserPreviewablePath,
  isTrustedSender as isTrustedSenderFor,
  isUncPath,
  isUnsafeFileUrl,
  isWithinRoot,
  normFsPath,
  safeExternalUrl,
} from './mainSecurity';
import { resolveThemeColors } from '../shared/pricing';
import { sanitizeVoiceSettings } from '../shared/voice';
import {
  VOICE_SCHEME,
  createVoiceRequestHandler,
  deleteVoiceModels,
  getVoiceModelStatus,
} from './voiceModels';
import type {
  AppSettings,
  ChatFileAttachment,
  ChudConnectAuthRequest,
  ConfirmationDecision,
  GeminiManualUsageInput,
  CreateSessionRequest,
  FilePreviewResult,
  HandoffRequest,
  LaunchExecutableResult,
  ProjectDirEntry,
  ProviderId,
  SendMessageRequest,
  Session,
  SessionConfigPatch,
  SessionTriagePatch,
  StreamEventPayload,
  UsageAnalyticsRequest,
} from '../shared/types';

// Chromium WebRTC's analog gain controller must not change the user's Windows mic slider.
// Set before app.ready, without removing other disabled Chromium features.
preserveWindowsMicLevel(app.commandLine, process.platform);

let mainWindow: BrowserWindow | null = null;

// One instance per data folder (AUDIT-PLAN 0.3). Checked before the store is created: a second
// instance must not even load (it would clean up the first one's temp files and later overwrite its
// state). process.exit stops this module right here, so nothing below runs.
if (!app.requestSingleInstanceLock()) process.exit(0);
const dataDirLock = acquireDataDirLock(LocalStore.defaultDataDir());
if (!dataDirLock.ok) {
  dialog.showErrorBox(
    'Chud Code is already running',
    `Another Chud Code (${dataDirLock.owner.exe || 'unknown build'}, pid ${dataDirLock.owner.pid || '?'}) is using ` +
      `${LocalStore.defaultDataDir()}.\n\nClose it first: two copies sharing one data folder lose sessions.`
  );
  process.exit(0);
}
// If a verified update bundle was already staged in resources/app.pending from a prior launch,
// swap it in before opening windows or constructing store/services.
{
  const preLaunchUpdater = new AutoUpdaterService({
    isPackaged: app.isPackaged,
    appDir: app.getAppPath(),
    exePath: process.execPath,
    dataDir: LocalStore.defaultDataDir(),
    electronVersion: process.versions.electron,
    getSettingEnabled: () => true,
    onStatus: () => {},
    log: (msg) => logEvent('auto-update', msg),
  });
  if (preLaunchUpdater.applyPendingOnLaunchIfNeeded(process.argv)) {
    dataDirLock.release();
    app.releaseSingleInstanceLock();
    process.exit(0);
  }
}
process.on('exit', () => {
  if (dataDirLock.ok) dataDirLock.release();
});
const trayLifecycle = new TrayLifecycleController({
  platform: process.platform,
  getMainWindow: () => mainWindow,
  createTray: () => {
    const icon = resolveTrayIconImage(defaultTrayIconCandidates(__dirname), {
      createFromPath: (p) => nativeImage.createFromPath(p),
    });
    if (!icon) return null;
    return new Tray(icon as Electron.NativeImage);
  },
  buildMenu: (template) => Menu.buildFromTemplate(template),
  quitApp: () => app.quit(),
  log: (msg) => logEvent('tray', msg),
});

app.on('second-instance', () => {
  trayLifecycle.handleSecondInstance();
});

const store = new LocalStore();
const autoUpdater = new AutoUpdaterService({
  isPackaged: app.isPackaged,
  appDir: app.getAppPath(),
  exePath: process.execPath,
  dataDir: store.getDataDir(),
  electronVersion: process.versions.electron,
  getSettingEnabled: () => store.getSettings().autoUpdate !== false,
  onStatus: (autoUpdateStatus) => broadcast({ type: 'auto-update-status', autoUpdateStatus }),
  log: (msg) => logEvent('auto-update', msg),
});
const voiceModelsDir = path.join(store.getDataDir(), 'voice-models');

// Voice dictation's model + WASM runtime come through chudvoice:// (electron/voiceModels.ts).
// Privileged schemes must be registered before the app is ready.
protocol.registerSchemesAsPrivileged([
  { scheme: VOICE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  { scheme: WALLPAPER_SCHEME, privileges: { standard: true, secure: true, corsEnabled: true, stream: true } },
]);
const thumbnails = new ThumbnailService({ dir: path.join(store.getDataDir(), 'thumbs') });
const discordRpc = new DiscordRpcService(store);
let remoteServer: RemoteControlService | null = null;
let sessionMgmt: SessionMgmtService | null = null;
let roadmap: RoadmapService | null = null;
let pullRequests: PullRequestsService | null = null;
let autoResume: AutoResumeService | null = null;
let restartResume: RestartResumeService | null = null;

let ipcEventsSent = 0;
/** See isSessionAttachmentPath (declared up here: broadcast can run while services are constructed). */
let attachmentPaths: Set<string> | null = null;
let attachmentPathsBuiltAt = 0;
let streamEventsReceived = 0;

/** Root session IDs currently open in the renderer (primary, split, lineage, embedded PM). */
const watchedSessionRoots = new Set<string>();
let watchedSessionsInitialized = false;

function sendToRenderer(event: StreamEventPayload): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    const payload = prepareRendererSessionEvent(event, {
      watchedInitialized: watchedSessionsInitialized,
      watchedRoots: watchedSessionRoots,
      lookupSession: (id) => store.getSessionSummary(id),
      toSummary: (s) => store.toSessionSummary(s, true),
    });
    ipcEventsSent++;
    mainWindow.webContents.send('stream:event', payload);
  }
}

// 'session-updated' events are batched per session before crossing IPC (see sessionCoalescer.ts).
// Very long sessions (several MB each update) refresh less often so the window can keep up, and
// unwatched background sessions send lightweight sidebar summaries at a calm cadence.
const rendererEvents = createSessionCoalescer(sendToRenderer, (ev) => {
  if (
    watchedSessionsInitialized &&
    ev.session &&
    !isSessionWatched(ev.session, watchedSessionRoots, (id) => store.getSessionSummary(id))
  ) {
    return UNWATCHED_SUMMARY_FLUSH_MS;
  }
  return sessionUpdateIntervalMs(ev.session);
});
/** True while every app window is minimised or hidden (see syncWindowVisibility). */
let windowHidden = false;
let lastMainFocusAt = 0;
let lastMainRestoreAt = 0;
let lastMainBlurAt = 0;
let lastFocusProbeLogAt = 0;

function syncWindowVisibility(): void {
  const mainVisible =
    !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized();
  const hidden = !mainVisible;
  const changed = hidden !== windowHidden;
  windowHidden = hidden;
  rendererEvents.setThrottled(hidden);
  if (changed && mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('window:visibility', hidden);
    } catch {
      // ignore while window is closing
    }
  }
}

/** Last broadcast (status, message count) per session so turn-start/send updates flush immediately. */
const lastBroadcastTurnSig = new Map<string, string>();

/**
 * A provider's "you've hit your limit" warning is stale once a turn on it succeeds again, or once
 * the reset time it named has passed. Clear it then (stored settings + the window).
 */
function clearStaleRateLimit(provider: ProviderId, why: string): void {
  const settings = store.getSettings();
  const budget = settings.budgets[provider];
  if (!budget?.rateLimitMessage && !budget?.rateLimitUntil) return;
  budget.rateLimitMessage = undefined;
  budget.rateLimitUntil = undefined;
  store.updateSettings({ budgets: settings.budgets });
  logEvent('limit:cleared', `${provider} (${why})`);
  broadcast({ type: 'provider-rate-limit-cleared', provider });
}

function clearRateLimitAfterGoodTurn(sessionId: string | undefined): void {
  const s = sessionId ? store.getSession(sessionId) : undefined;
  if (!s || s.status === 'rate_limited' || s.status === 'error') return;
  // A good turn on an added Claude account says nothing about this PC's login.
  if (s.provider === 'claude' && s.claudeAccountId) return;
  const lastAssistant = [...s.messages].reverse().find((m) => m.role === 'assistant');
  if (!lastAssistant || lastAssistant.isError) return;
  clearStaleRateLimit(s.provider, 'a turn succeeded');
}

function clearExpiredRateLimits(): void {
  const budgets = store.getSettings().budgets;
  for (const [prov, b] of Object.entries(budgets)) {
    if (b?.rateLimitUntil && b.rateLimitUntil <= Date.now()) clearStaleRateLimit(prov as ProviderId, 'reset time passed');
  }
}

let idleCompactNoticeAt = 0;
/** A desktop notification when idle compaction turns itself off after a cache miss (also shown in the Inspector). */
function notifyIdleCompactOff(event: StreamEventPayload): void {
  const at = event.idleCompactStatus?.disabledAt;
  if (event.type !== 'idle-compact-status' || !at || at === idleCompactNoticeAt) return;
  idleCompactNoticeAt = at;
  try {
    if (typeof Notification?.isSupported === 'function' && Notification.isSupported()) {
      new Notification({
        title: 'Chud Code: idle compaction turned off',
        body: event.idleCompactStatus?.disabledReason || 'An idle compaction missed the prompt cache.',
      }).show();
    }
  } catch {
    // the Inspector shows it too
  }
}

/** Gemini quota moves when a Gemini turn ends: read `agy usage` a few seconds later (Google's count lags a little). */
const GEMINI_AFTER_TURN_DELAY_MS = 5_000;
function refreshGeminiUsageAfterTurn(sessionId: string | undefined): void {
  if (!sessionId || store.getSession(sessionId)?.provider !== 'antigravity') return;
  setTimeout(() => {
    void analytics.refreshGeminiLive(AGY_USAGE_AFTER_TURN_MIN_INTERVAL_MS).catch(() => {});
  }, GEMINI_AFTER_TURN_DELAY_MS).unref?.();
}

/** Gemini usage: every minute while a Gemini session works, every 10 minutes otherwise while visible. */
function refreshGeminiUsageWhileRunning(): void {
  const busy = store.getSnapshot().sessions.some((s) => s.provider === 'antigravity' && s.status === 'running');
  void analytics
    .refreshGeminiLive(busy ? AGY_USAGE_WHILE_RUNNING_MIN_INTERVAL_MS : 10 * 60_000)
    .catch(() => {});
}

function broadcast(event: StreamEventPayload): void {
  notifyIdleCompactOff(event);
  if (event.type === 'run-finished') {
    clearRateLimitAfterGoodTurn(event.sessionId);
    refreshGeminiUsageAfterTurn(event.sessionId);
  }
  if ((event.type === 'session-updated' || event.type === 'session-created') && event.session) {
    if (event.session.messagesLoaded !== false && store.isSessionLoaded(event.session.id)) {
      store.markSessionDirty(event.session.id);
    }
    noteSessionAttachments(event.session, event.type === 'session-created');
  }
  streamEventsReceived++;
  rendererEvents.push(event);
  if (event.type === 'session-updated' && event.session) {
    const sig = `${event.session.status}:${event.session.messages?.length ?? 0}`;
    if (lastBroadcastTurnSig.get(event.session.id) !== sig) {
      lastBroadcastTurnSig.set(event.session.id, sig);
      rendererEvents.flushSession(event.session.id);
    }
  }
  discordRpc.notifyStateChanged();
  remoteServer?.forwardStreamEvent(event);
  sessionMgmt?.observe(event);
  autoResume?.observe(event);
  restartResume?.observe(event);
  roadmap?.observe(event);
}

initCrashLogger(() => ({
  windows: BrowserWindow.getAllWindows().length,
  streamEventsReceived,
  ipcEventsSent,
  pendingSessionUpdates: rendererEvents.pendingCount(),
}));

const analytics = new UsageAnalyticsService(store, broadcast);
const contextInspector = new ContextInspectorService(store, broadcast);
const browserBridge = new BrowserBridgeService(store.getDataDir(), broadcast);
const dotAvatar = new DotAvatarStore(store.getDataDir());
const dotsService = new DotsService({
  getMainWindow: () => mainWindow,
  getBackgroundColor: getActiveBgBase,
  onStateChange: (dotsState) => broadcast({ type: 'dots-state', dotsState }),
  log: (msg) => logEvent('dots', msg),
});
const runner = new CliRunner(store, broadcast, browserBridge);
// Gaming Mode: builds and in-game tests take turns (heavyJobs.ts). Straight to the window, like the account list.
const heavyJobs = new HeavyJobsService({
  dir: path.join(store.getDataDir(), 'heavy'),
  cliSource: path.join(__dirname, 'heavyCli.cjs'),
  gate: { addon: path.join(__dirname, 'heavyGate.node'), helper: path.join(__dirname, 'heavyGate.cjs') },
  gamingMode: () => store.getSettings().gamingMode === true,
  extraNames: () => store.getSettings().heavyCommandNames ?? [],
  onChange: (heavyStatus) => rendererEvents.push({ type: 'heavy-jobs', heavyStatus }),
  onGateTurn: () => roadmap?.kick(),
  log: (line) => logEvent('heavy', line),
});
void heavyJobs.start();
runner.setHeavyJobs(heavyJobs);
// GPT sessions: Codex CLI status, models and ChatGPT-plan rate limits (codexService.ts).
const codexService = new CodexService({
  resolveBinary: (force) => resolveProviderBinary('codex', store.getSettings().customCliPaths.codex, force),
  killTree: (child) => killProcessTree(child),
  dataDir: store.getDataDir(),
  onRateLimits: () => analytics.refreshCodexBars(),
  onStatus: (codexStatus) => {
    broadcast({ type: 'codex-status', codexStatus });
    providerConnections.applyCodexStatus(codexStatus);
  },
});
runner.setCodexService(codexService);
// Claude and Gemini model lists, read from their CLIs so new releases show up without a rebuild.
const modelCatalog = new ModelCatalogService(
  () => store.getSettings().customCliPaths?.antigravity,
  () => discordRpc.notifyStateChanged()
);
// Which providers have an account connected: decides the models and usage shown (shared/providerAvailability.ts).
const providerConnections: ProviderConnectionService = new ProviderConnectionService({
  dataDir: store.getDataDir(),
  getBaseStatuses: (force) => runner.getProviderStatuses(force),
  resolveBinary: (provider, force) => resolveProviderBinary(provider, store.getSettings().customCliPaths[provider], force),
  getCodexStatus: (force) => {
    // A running app-server keeps the sign-in it started with, so ask a fresh one while GPT isn't connected.
    if (force && !['ok', 'unknown'].includes(codexService.getCachedStatus().state)) codexService.dispose();
    return codexService.getStatus(force);
  },
  lastLiveReadingAt: (provider) =>
    provider === 'codex'
      ? codexService.getCachedStatus().modelsFetchedAt // only set while signed in
      : provider === 'claude' || provider === 'antigravity'
        ? analytics.lastLiveReadingAt(provider)
        : undefined,
  hasSignedInClaudeProfile: (force) => claudeAccounts.hasSignedInAddedAccount(force),
  onChange: (providerStatuses) => {
    broadcast({ type: 'provider-status', providerStatuses });
    const claudeConn = providerStatuses.find((s) => s.provider === 'claude')?.connection;
    if (claudeConn?.state === 'signed_out') {
      resetClaudeUsageCache();
      analytics.claudeUnavailable();
    }
  },
  onConnected: (provider) => {
    if (provider === 'antigravity') void analytics.refreshGeminiLive(0).catch(() => {});
    if (provider === 'claude') {
      const claudeConn = providerConnections.current().find((s) => s.provider === 'claude')?.connection;
      if (!claudeConn?.viaAddedProfile) logClaudeLimits();
    }
    // The model list was read at startup, before this account was there; the event makes the window re-read it.
    if (provider === 'claude' || provider === 'antigravity') {
      void modelCatalog.refresh().then(() => broadcast({ type: 'provider-status', providerStatuses: providerConnections.current() }));
    }
  },
});
discordRpc.setModelSources({
  getModelCatalog: () => modelCatalog.get(),
  getCodexModels: () => codexService.getModels(),
});
analytics.setCodexBarsProvider(() => codexService.getRateLimitBars());
/** GPT usage: every minute while a GPT session works, every 10 minutes otherwise (only once Codex is signed in). */
function refreshCodexUsage(): void {
  if (codexService.getCachedStatus().state !== 'ok') return;
  const busy = store.getSnapshot().sessions.some((s) => s.provider === 'codex' && s.status === 'running');
  void codexService.refreshRateLimits(busy ? 60_000 : 10 * 60_000).catch(() => {});
}
// Imports leave sessions alone while a turn runs in them.
store.setSessionBusyCheck((sessionId) => runner.isSessionBusy(sessionId));
// Claude limits come from an idle live Claude process when one exists, else from a short-lived one (below),
// supplemented by live `rate_limit_event` stream messages from active main-account Claude turns.
setLiveClaudeUsageProvider(() => runner.requestLiveClaudeUsage());
seedClaudeUsage(analytics.getClaudeCachedSnapshot());
runner.setMainClaudeRateLimitHandler((info) => {
  const snapshot = recordClaudeRateLimitEvent(info);
  if (!snapshot) return;
  analytics.updateClaudeLive(snapshot, { partial: true });
  providerConnections.noteLiveReading('claude');
});
// Added Claude accounts: each its own Claude Code config folder, signed in through the CLI itself.
const claudeAccounts = new ClaudeAccountsService({
  dataDir: store.getDataDir(),
  getSettings: () => store.getSettings(),
  updateSettings: (patch) => store.updateSettings(patch),
  sessions: () => store.getSnapshot().sessions,
  getSession: (id) => store.getSessionSummary(id) ?? undefined,
  isBusy: (id) => runner.isSessionBusy(id) || runner.getBackgroundTaskCount(id) > 0,
  releaseIdle: (id) => runner.releaseIdleProcess(id),
  saveSession: (session) => {
    store.scheduleSave();
    broadcast({ type: 'session-updated', session });
  },
  resolveLaunch: async () => (await resolveProviderBinary('claude', store.getSettings().customCliPaths.claude))?.launch ?? null,
  liveUsage: (id) => runner.requestLiveClaudeUsage(5000, id),
  // Straight to the windows, not broadcast(): that also reaches paired phones, and this holds emails.
  onChanged: () => {
    const { claudeAccounts: list, defaultClaudeAccountId } = store.getSettings();
    rendererEvents.push({ type: 'claude-accounts-changed', claudeAccounts: list, defaultClaudeAccountId });
    void providerConnections.refreshProvider('claude', false).catch(() => {});
  },
});
setClaudeUsageProbe(() => claudeAccounts.probeMainUsage());
/** Plan limits of the account a Claude session runs on. Only a current reading: decisions are made on it. */
const claudeLimitsFor = async (session: Session) => {
  const snapshot = await (session.claudeAccountId ? claudeAccounts.getUsage(session.claudeAccountId) : getClaudeUsage());
  if (snapshot.source !== 'live') throw new Error("Claude Code isn't reporting plan limits right now.");
  return snapshot.limits;
};
const limitLog = new LimitLog(() => store.getDataDir());
/** Also catches what other apps spend while Chud Code is open, for `npm run limit:report`. */
const logClaudeLimits = (): void => {
  getClaudeUsage().then(
    (snapshot) => {
      if (snapshot.source === 'live') {
        limitLog.poll(snapshot);
        analytics.updateClaudeLive(snapshot);
        providerConnections.noteLiveReading('claude');
      } else {
        analytics.markClaudeStale();
      }
    },
    (err) => {
      if (err instanceof NoClaudePlanLimitsError) analytics.claudeUnavailable();
      else analytics.markClaudeStale();
    }
  );
};
/** A new reading right now (the user asked for one), also pushed to the bars. */
const refreshClaudeLimits = async () => {
  const snapshot = await refreshClaudeUsage();
  limitLog.poll(snapshot);
  analytics.updateClaudeLive(snapshot);
  providerConnections.noteLiveReading('claude');
  return snapshot;
};
const claudePlan = new ClaudePlanService({
  readAuthStatus: () => runClaudeAuthStatus(findClaudeExecutable(store.getSettings().customCliPaths.claude)),
  refreshUsage: refreshClaudeLimits,
  openExternal: (url) => shell.openExternal(url),
  onAccountChanged: () => {
    resetClaudeUsageCache();
    analytics.claudeUnavailable();
    void providerConnections
      .refreshProvider('claude', true)
      .then((statuses) => {
        if (isPrimaryProviderConfirmed(statuses, 'claude')) logClaudeLimits();
      })
      .catch(() => {});
  },
});
// Claude-desktop-compatible session tools (ccd_session / ccd_session_mgmt), served in-process.
const getLocalGeminiBarsForTools = async () =>
  (await analytics.getAnalytics({ timeframe: '90d', providerFilter: 'all', projectFilter: 'all' })).limits.filter(
    (b) => b.provider === 'antigravity' || b.provider === 'gemini'
  );
sessionMgmt = new SessionMgmtService(store, runner, broadcast, {
  getClaudeLimits: claudeLimitsFor,
  // Local tracking plus the latest `agy usage` reading (getAnalytics may run `agy usage`, never `agy -p`).
  getLocalGeminiBars: getLocalGeminiBarsForTools,
  getCodexModels: () => codexService.getModels().map((m) => m.id),
  getCatalogModels: () => [...modelCatalog.get().claude, ...modelCatalog.get().gemini].map((m) => m.id),
  getCodexModelInfo: (id) => codexService.getModelInfo(id),
  getCodexBars: () => codexService.getRateLimitBars(),
  getDotName: () => dotsService.getState().dotName,
  isProviderDisconnected: (provider) => isProviderDisconnected(providerConnections.current(), provider),
  guardCommand: (input) => heavyJobs.guard(input),
});
runner.setSdkMcpHost(sessionMgmt);
// Roadmap dashboard host: ROADMAP.json access, start approvals and the background scheduler.
roadmap = new RoadmapService({
  store,
  runner,
  worktrees: sessionMgmt,
  emit: broadcast,
  notify: (event) => rendererEvents.push(event),
  interrupted: (sessionId) => {
    const { chats, auto } = restartResume?.state() ?? { chats: [], auto: false };
    const chat = chats.find((c) => c.sessionId === sessionId);
    return chat ? (auto || chat.resuming ? 'resuming' : 'offered') : null;
  },
  stateDir: store.getDataDir(),
  policyPath: process.env.CHUD_ROADMAP_CONFIG?.trim() || undefined,
  liveQuota: () => liveClaudeRoadmapQuota(peekClaudeUsage()),
  isProviderDisconnected: (provider) => isProviderDisconnected(providerConnections.current(), provider),
  gamingMode: () => store.getSettings().gamingMode === true,
  gateTurn: (key, label) => heavyJobs.gateTurn(key, label),
  log: (line) => logEvent('roadmap', line),
  // Test switch: push to origin (a local bare repo in tests) but never run `gh`.
  ...(process.env.CHUD_ROADMAP_PR_DRY_RUN === '1'
    ? {
        publish: (req: PublishRequest) => publishDryRun(req, (line) => logEvent('roadmap', line)),
        prState: async () => null,
      }
    : {}),
});
/** Saves sidebar triage changes and tells everyone who follows them (compactions, windows, Codex tokens). */
const applySessionTriage = (updates: Array<{ sessionId: string; patch: SessionTriagePatch }>): Session[] => {
  const changed = store.updateSessionTriage(updates);
  runner.cancelParkedCompactions(changed);
  for (const s of changed) broadcast({ type: 'session-updated', session: s });
  for (const s of changed) if (s.archived) runner.releaseCodexIfOff(s.id); // archived GPT/Gemini session: revoke its tokens
  return changed;
};
pullRequests = new PullRequestsService({
  getProjects: () => store.getSnapshot().projects,
  getSessions: () => store.getSnapshot().sessions,
  isSessionBusy: (sessionId) => runner.isSessionBusy(sessionId),
  hasPendingConfirmation: (sessionId) => Boolean(runner.getPendingConfirmationForSession(sessionId)),
  sendMessage: (req, internal) => runner.sendMessage(req, internal),
  roadmap,
  settleSession: (sessionId) =>
    runner.getBackgroundTaskCount(sessionId) === 0 &&
    applySessionTriage([{ sessionId, patch: settledTriagePatch(Date.now()) }]).length > 0,
});
// Continues Claude and GPT sessions after a usage-limit reset, through the same send path as the composer.
autoResume = new AutoResumeService({
  store,
  send: (sessionId, prompt, origin) => runner.sendMessage({ sessionId, prompt }, { origin, autoResume: true }),
  isBusy: (sessionId) => runner.isSessionBusy(sessionId),
  getLimits: async (session) =>
    session.provider === 'codex'
      ? // account/rateLimits/read runs no model turn.
        codexLimitsForAutoResume(await codexService.refreshRateLimits(0))
      : claudeLimitsFor(session),
  emit: broadcast,
});
runner.setAutoResumeHooks({
  onRateLimited: (hit) => autoResume?.onRateLimited(hit),
  onUserMessage: (sessionId) => autoResume?.onUserMessage(sessionId),
  onUserStop: (sessionId) => {
    roadmap?.noteStop(sessionId);
    autoResume?.onUserStop(sessionId);
  },
});
// Chats the last close cut off: resumed once the window is up (InterruptedChatsCard shows them).
restartResume = new RestartResumeService({
  store,
  send: (sessionId, prompt) => runner.sendMessage({ sessionId, prompt }),
  isBusy: (sessionId) => runner.isSessionBusy(sessionId),
  emit: broadcast,
});
// Now, before anything below touches the sessions as they were saved.
restartResume.start();
remoteServer = new RemoteControlService(store, runner, broadcast, undefined, analytics, providerConnections);
const raidenBridge = new RaidenBridge({
  dataDir: store.getDataDir(),
  enabled: () => store.getSettings().raidenControlEnabled === true && store.getSettings().raidenPreferredPermissions === true,
  roadmapTaskStartEnabled: () =>
    store.getSettings().raidenControlEnabled === true &&
    store.getSettings().raidenPreferredPermissions === true &&
    store.getSettings().raidenRoadmapTaskStartEnabled === true,
  projects: () => store.getSnapshot().projects,
  sessions: () => store.getSnapshot().sessions,
  getSession: (id) => store.getSessionSummary(id),
  create: (req) => {
    const defaults = raidenThreadPermissions(req.provider, store.getSettings().raidenPreferredPermissions === true);
    const created = store.createSession({ ...req, permissionMode: defaults.permissionMode });
    const s = defaults.codexFullAccess ? store.updateSessionConfig(created.id, { codexFullAccess: true })! : created;
    broadcast({ type: 'session-created', session: s });
    return s;
  },
  send: (id, message, queue, attachments) => sessionMgmt!.sendRaidenMessage(id, message, queue, attachments),
  revokeQueued: () => sessionMgmt?.revokeRaidenQueue(),
  models: (provider) => isProviderDisconnected(providerConnections.current(), provider) ? [] : [...new Set([
    ...(provider === 'codex' ? codexService.getModels().map(m => m.id) :
      provider === 'claude' ? modelCatalog.get().claude.map(m => m.id) : modelCatalog.get().gemini.map(m => m.id)),
    ...store.getSnapshot().sessions.filter(s => s.provider === provider).map(s => s.model),
  ])],
  isProviderDisconnected: (provider) => isProviderDisconnected(providerConnections.current(), provider),
  listRoadmapTasks: (projectId) => roadmap!.listTasksForExternal(projectId),
  getRoadmapTask: (projectId, taskId) => roadmap!.getTaskForExternal(projectId, taskId),
  startRoadmapTask: (req) => roadmap!.startTaskForExternal(req),
  log: (msg) => logEvent('raiden', msg),
});

const userAuthorizedFiles = new Set<string>();
const isSensitiveFile = (absPath: string): boolean => isSensitiveFileIn(absPath, store.getDataDir());

function authorizeUserFile(filePath?: string): void {
  if (!filePath || isUncPath(filePath)) return;
  try {
    userAuthorizedFiles.add(normFsPath(filePath));
  } catch {
    // ignore
  }
}

/** Allowed local read path, or an ordinary file the user is opening themselves (see isUserPreviewablePath). */
function canUserOpenPath(abs: string): boolean {
  if (isAllowedLocalReadPath(abs)) return true;
  if (isSensitiveFile(abs)) return false;
  return isUserPreviewablePath(abs, os.homedir(), process.env.LOCALAPPDATA);
}

const HTML_PREVIEW_PARTITION = 'chudhtmlpreview';

function fileUrlToPathSafe(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'file:' || u.host) return null; // no UNC / remote hosts
    return fileURLToPath(u);
  } catch {
    return null;
  }
}

/** A file:// URL to an existing .html/.htm file the app may read (inside a project, not sensitive). */
function htmlPreviewPathOk(url: string | undefined): boolean {
  const fp = fileUrlToPathSafe(url);
  if (!fp || !/\.html?$/i.test(fp)) return false;
  try {
    const real = fs.realpathSync.native(fp);
    return fs.statSync(real).isFile() && isAllowedLocalReadPath(real);
  } catch {
    return false;
  }
}

/**
 * Normalised paths of every attachment referenced by a session message, so the read check below
 * doesn't scan every message of every session. New attachments arrive at the end of a session (and
 * are added from its updates); a path that isn't found triggers a rebuild (at most every 2 s), and the
 * set is rebuilt at least once a minute so removed sessions drop out.
 */
function addAttachmentPath(set: Set<string>, p: string | undefined): void {
  if (!p) return;
  try {
    set.add(normFsPath(p));
  } catch {
    // ignore unusable paths
  }
}

function rebuildAttachmentPaths(): Set<string> {
  const set = new Set<string>();
  for (const sess of store.getSnapshot().sessions) {
    if (sess.messagesLoaded === false) {
      for (const p of sess.attachmentPaths || []) addAttachmentPath(set, p);
      continue;
    }
    for (const msg of sess.messages) {
      if (!msg.attachments) continue;
      for (const att of msg.attachments) addAttachmentPath(set, att.path);
    }
  }
  attachmentPaths = set;
  attachmentPathsBuiltAt = Date.now();
  return set;
}

function noteSessionAttachments(session: Session, wholeSession: boolean): void {
  const set = attachmentPaths;
  if (!set) return; // built on first use
  if (session.messagesLoaded === false) {
    for (const p of session.attachmentPaths || []) addAttachmentPath(set, p);
    return;
  }
  const msgs = session.messages || [];
  for (let i = wholeSession ? 0 : Math.max(0, msgs.length - 3); i < msgs.length; i++) {
    for (const att of msgs[i].attachments || []) addAttachmentPath(set, att.path);
  }
}

function isSessionAttachmentPath(norm: string): boolean {
  const now = Date.now();
  let set = attachmentPaths && now - attachmentPathsBuiltAt < 60_000 ? attachmentPaths : rebuildAttachmentPaths();
  if (set.has(norm)) return true;
  if (now - attachmentPathsBuiltAt < 2000) return false;
  set = rebuildAttachmentPaths();
  return set.has(norm);
}

/** Git worktree roots discovered for known workspace projects/sessions (e.g. sibling worktrees). */
const discoveredWorktreeRoots = new Set<string>();

async function listAllowedWorktrees(root: string): Promise<string[]> {
  if (!root || isUncPath(root) || !isAllowedLocalReadPath(root)) return [];
  const wts = await listGitWorktreePaths(root);
  for (const wt of wts) {
    if (!isUncPath(wt)) discoveredWorktreeRoots.add(wt);
  }
  return wts;
}

function isAllowedLocalReadPath(rawPath: string): boolean {
  if (!rawPath || isUncPath(rawPath)) return false;
  let abs: string;
  try {
    abs = path.resolve(rawPath);
  } catch {
    return false;
  }
  if (isSensitiveFile(abs)) return false;
  const norm = normFsPath(abs);
  if (userAuthorizedFiles.has(norm)) return true;

  const snap = store.getSnapshot();
  if (snap.settings.wallpaperPath && norm === normFsPath(snap.settings.wallpaperPath)) {
    return true;
  }
  for (const proj of snap.projects) {
    if (proj.path && isWithinRoot(abs, proj.path)) return true;
  }
  for (const sess of snap.sessions) {
    if (sess.cwd && isWithinRoot(abs, sess.cwd)) return true;
    if (sess.worktree?.path && isWithinRoot(abs, sess.worktree.path)) return true;
  }
  for (const wt of discoveredWorktreeRoots) {
    if (isWithinRoot(abs, wt)) return true;
  }
  const dataDir = store.getDataDir();
  if (
    isWithinRoot(abs, path.join(dataDir, 'attachments')) ||
    isWithinRoot(abs, path.join(dataDir, 'model-cache')) ||
    isWithinRoot(abs, path.join(dataDir, 'scratch'))
  ) {
    return true;
  }
  const home = os.homedir();
  if (isWithinRoot(abs, path.join(home, '.gemini'))) return true;
  if (
    isWithinRoot(abs, path.join(home, '.claude', 'projects')) ||
    isWithinRoot(abs, path.join(home, '.claude', 'skills')) ||
    isWithinRoot(abs, path.join(home, '.claude', 'agents')) ||
    isWithinRoot(abs, path.join(home, '.claude', 'commands')) ||
    norm === normFsPath(path.join(home, '.claude', 'CLAUDE.md'))
  ) {
    return true;
  }
  // Allow attachments already referenced in existing sessions
  return isSessionAttachmentPath(norm);
}

function sanitizeSettingsForRenderer(settings: AppSettings): AppSettings {
  if (!settings.remoteControl) return settings;
  const { pairedDevices: _omitDevices, token: _omitToken, connect, ...safeRemote } = settings.remoteControl;
  const safeConnect = connect
    ? (() => {
        const { authToken: _omitAuth, ...restConnect } = connect;
        return restConnect;
      })()
    : undefined;
  return {
    ...settings,
    remoteControl: {
      ...safeRemote,
      token: '',
      connect: safeConnect,
    },
  };
}

function readImageAsDataUrl(filePath?: string): string | null {
  if (!filePath) return null;
  try {
    const cleanPath =
      resolveLocalImagePath(filePath) ||
      filePath.replace(/^file:\/\//i, '').replace(/^\/([a-zA-Z]:)/, '$1').trim();
    if (!canUserOpenPath(cleanPath)) return null;
    const ext = path.extname(cleanPath).toLowerCase();
    const allowed: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.bmp': 'image/bmp',
      '.svg': 'image/svg+xml',
    };
    const mime = allowed[ext];
    if (!mime) return null;
    if (!fs.existsSync(cleanPath)) return null;
    const stat = fs.statSync(cleanPath);
    // Cap inline image reads at 25MB for safety
    if (!stat.isFile() || stat.size > 25 * 1024 * 1024) return null;
    const data = fs.readFileSync(cleanPath);
    return `data:${mime};base64,${data.toString('base64')}`;
  } catch {
    return null;
  }
}

function resolveWallpaperUrl(filePath?: string): string | null {
  if (!filePath) return null;
  // In packaged builds (file:// renderer origin), Chromium loads local file:// images natively in <5ms
  // without base64-encoding megabytes across IPC, and streams videos from disk. Dev mode (http:// origin)
  // can't load file://, so it gets data URLs, images only.
  if (!process.env.VITE_DEV_SERVER_URL) {
    try {
      const cleanPath = filePath.replace(/^file:\/\//i, '').replace(/^\/([a-zA-Z]:)/, '$1').trim();
      if (!isAllowedLocalReadPath(cleanPath)) return null;
      if (!isWallpaperFile(cleanPath)) return null;
      if (!fs.existsSync(cleanPath)) return null;
      const stat = fs.statSync(cleanPath);
      if (!stat.isFile()) return null;
      return `${pathToFileURL(cleanPath).toString()}?t=${Math.floor(stat.mtimeMs)}`;
    } catch {
      return null;
    }
  }
  return readImageAsDataUrl(filePath);
}

function getActiveBgBase(): string {
  return resolveThemeColors(store.getSettings()).bgBase;
}

function getActiveTitleBarSymbolColor(): string {
  return resolveThemeColors(store.getSettings()).textPrimary;
}

/** Windows centres its buttons in this height, so 52 puts them on the header row's centre line (y = 26: midway between the window top and the right-hand cards). */
const TITLEBAR_OVERLAY_HEIGHT = 52;

function syncTitleBarOverlay(): void {
  const bgBase = getActiveBgBase();
  const overlay = {
    color: '#00000000',
    symbolColor: getActiveTitleBarSymbolColor(),
    height: TITLEBAR_OVERLAY_HEIGHT,
  };
  for (const win of [mainWindow]) {
    if (!win || win.isDestroyed()) continue;
    try {
      win.setBackgroundColor(bgBase);
    } catch {
      // ignore
    }
    try {
      win.setTitleBarOverlay(overlay);
    } catch {
      // ignore on platforms without titleBarOverlay
    }
  }
  dotsService.syncBackgroundColor();
}

const execFileAsync = promisify(execFile);

function parseBlenderVersionScore(exePath: string): number {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(exePath);
  if (!m) return 0;
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3] || 0);
}

function findLocalBlenderExe(): string | null {
  const found: string[] = [];
  const seen = new Set<string>();
  const addIfExists = (p: string) => {
    const key = p.toLowerCase();
    if (seen.has(key)) return;
    if (fs.existsSync(p)) {
      seen.add(key);
      found.push(p);
    }
  };

  const scanParentDir = (parentDir: string) => {
    if (!fs.existsSync(parentDir)) return;
    addIfExists(path.join(parentDir, 'blender.exe'));
    try {
      for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        addIfExists(path.join(parentDir, entry.name, 'blender.exe'));
      }
    } catch {
      // ignore
    }
  };

  const drives = ['C:', 'D:', 'E:', 'F:'].filter((d) => fs.existsSync(`${d}\\`));
  for (const drv of drives) {
    scanParentDir(path.join(`${drv}\\`, 'Program Files', 'Blender Foundation'));
    scanParentDir(path.join(`${drv}\\`, 'AI', 'Blender'));
    scanParentDir(path.join(`${drv}\\`, 'Blender'));
    addIfExists(path.join(`${drv}\\`, 'Program Files (x86)', 'Steam', 'steamapps', 'common', 'Blender', 'blender.exe'));
    addIfExists(path.join(`${drv}\\`, 'SteamLibrary', 'steamapps', 'common', 'Blender', 'blender.exe'));
    addIfExists(path.join(`${drv}\\`, 'Games', 'Steam', 'steamapps', 'common', 'Blender', 'blender.exe'));
  }

  if (found.length > 0) {
    found.sort((a, b) => parseBlenderVersionScore(b) - parseBlenderVersionScore(a));
    return found[0];
  }
  return 'blender';
}

async function convertBlendToCachedGlb(blendPath: string, mtimeMs: number): Promise<string> {
  const cacheDir = path.join(store.getDataDir(), 'model-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const hash = crypto
    .createHash('sha1')
    .update(`${blendPath.toLowerCase()}::${mtimeMs}`)
    .digest('hex')
    .slice(0, 16);
  const outGlb = path.join(cacheDir, `${hash}.glb`);
  if (fs.existsSync(outGlb) && fs.statSync(outGlb).size > 0) {
    return outGlb;
  }

  const blenderExe = findLocalBlenderExe();
  if (!blenderExe) {
    throw new Error('Blender was not found on this PC to convert .blend previews.');
  }

  if (isUncPath(blendPath)) {
    throw new Error('Remote network (.blend) paths are blocked for security.');
  }
  const pyExpr = `import bpy; bpy.ops.export_scene.gltf(filepath=${JSON.stringify(outGlb)}, export_format='GLB', export_apply=True)`;
  await execFileAsync(
    blenderExe,
    ['--background', '--factory-startup', '--disable-autoexec', blendPath, '--python-expr', pyExpr],
    {
      windowsHide: true,
      timeout: 45_000,
      maxBuffer: 16 * 1024 * 1024,
    }
  );

  if (!fs.existsSync(outGlb) || fs.statSync(outGlb).size === 0) {
    throw new Error('Blender finished without producing a .glb preview.');
  }
  return outGlb;
}

/** True only for the app's own page: dist/index.html (packaged) or the Vite dev server origin. */
const isAppPageUrl = (rawUrl: string): boolean =>
  isAppPageUrlFor(rawUrl, path.join(__dirname, '..', 'dist', 'index.html'), process.env.VITE_DEV_SERVER_URL);

const isTrustedSender = (event: Electron.IpcMainInvokeEvent): boolean =>
  isTrustedSenderFor(event, [mainWindow], isAppPageUrl);


function createWindow(): void {
  const iconCandidates = [
    path.join(__dirname, '..', 'dist', 'logo.png'),
    path.join(__dirname, '..', 'public', 'logo.png'),
  ];
  const iconPath = iconCandidates.find((p) => fs.existsSync(p));
  const windowIcon = iconPath ? nativeImage.createFromPath(iconPath) : undefined;
  const bgBase = getActiveBgBase();
  // Keep Chromium's native Windows frame/DWM brushes explicitly dark across minimize/restore.
  nativeTheme.themeSource = 'dark';

  mainWindow = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: bgBase,
    title: 'Chud Code',
    icon: windowIcon,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#00000000',
      symbolColor: getActiveTitleBarSymbolColor(),
      height: TITLEBAR_OVERLAY_HEIGHT,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      // Retain the DirectComposition GPU swapchain across minimize/restore so Windows 11 doesn't
      // flash an un-composited fallback frame; video, CSS animations, and polling still pause via
      // syncWindowVisibility() -> 'window:visibility'.
      backgroundThrottling: false,
    },
  });

  // Synchronously cloak the Win32 HWND via DWMWA_CLOAK for ~60ms while restoring from minimized so
  // Chromium's DirectComposition swapchain re-bind never flashes a white frame.
  installWin32RestoreCloak(mainWindow);

  // Harden any attached <webview> guest: strip preload, force sandbox/isolation, restrict to http(s)
  mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    if (params.partition === HTML_PREVIEW_PARTITION) {
      // File-viewer HTML preview: only .html files inside a project (no app internals, own session).
      if (!htmlPreviewPathOk(params.src)) event.preventDefault();
    } else {
      if (params.src && !/^https?:\/\//i.test(params.src)) {
        event.preventDefault();
      }
      // The in-app browser always uses its own isolated partition.
      if (params.partition !== 'persist:chudbrowser') {
        event.preventDefault();
      }
    }
    delete (webPreferences as Record<string, unknown>).preloadURL;
    (params as Record<string, unknown>).allowpopups = 'false';
  });

  // Strict privacy & security: never spawn Electron popups, open http(s) links in default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const ext = safeExternalUrl(url);
    if (ext) void shell.openExternal(ext);
    return { action: 'deny' };
  });
  const guardAppNavigation = (e: { preventDefault: () => void }, url: string) => {
    if (isAppPageUrl(url)) return;
    e.preventDefault();
    const ext = safeExternalUrl(url);
    if (ext) void shell.openExternal(ext);
  };
  mainWindow.webContents.on('will-navigate', (e, url) => guardAppNavigation(e, url));
  mainWindow.webContents.on('will-redirect', (e, url) => guardAppNavigation(e, url));
  mainWindow.webContents.on('did-start-loading', () => {
    watchedSessionsInitialized = false;
    watchedSessionRoots.clear();
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  watchWindow(mainWindow);

  // Minimised or hidden: nobody sees the stream, so slow the session updates and pause UI-only chores.
  mainWindow.on('minimize', syncWindowVisibility);
  mainWindow.on('hide', syncWindowVisibility);
  mainWindow.on('restore', () => {
    lastMainRestoreAt = Date.now();
    syncWindowVisibility();
  });
  mainWindow.on('show', syncWindowVisibility);
  mainWindow.on('blur', () => {
    lastMainBlurAt = Date.now();
  });
  mainWindow.on('focus', () => {
    lastMainFocusAt = Date.now();
    syncWindowVisibility();
  });

  // Windows sign-out / shutdown: bypass close-to-tray once logoff is final.
  mainWindow.on('session-end', () => {
    trayLifecycle.markQuitting();
  });

  mainWindow.on('close', (event) => {
    trayLifecycle.handleWindowClose(event, mainWindow);
  });

  mainWindow.on('closed', () => {
    watchedSessionsInitialized = false;
    watchedSessionRoots.clear();
    dotsService.dispose();
    mainWindow = null;
  });
}

function registerIpcHandlers(): void {
  // Every handler is gated on the sender being the app's own window (main frame, own page), so a
  // <webview> guest, an iframe or any navigated-away page can never reach the privileged API.
  const handle: typeof ipcMain.handle = (channel, listener) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (!isTrustedSender(event)) {
        throw new Error(`Blocked IPC from untrusted sender (${channel})`);
      }
      return listener(event, ...args);
    });
  const isKnownProjectPath = (p: unknown): p is string => {
    if (typeof p !== 'string' || !p.trim() || isUncPath(p)) return false;
    if (isWithinRoot(p, path.join(store.getDataDir(), 'scratch'))) return true;
    const snap = store.getSnapshot();
    if (snap.projects.some((pr) => pr.path && isWithinRoot(p, pr.path))) return true;
    // Also allow linked worktrees belonging to registered sessions (e.g. sibling or custom worktree dirs).
    return snap.sessions.some(
      (s) =>
        (s.cwd && isWithinRoot(p, s.cwd)) ||
        (s.worktree?.path && isWithinRoot(p, s.worktree.path))
    );
  };
  let coldPrefetchScheduled = false;
  handle('state:get', () => {
    const snap = store.getRendererStateSnapshot();
    if (!coldPrefetchScheduled) {
      coldPrefetchScheduled = true;
      setTimeout(() => {
        void store.prefetchRecentSessions({ maxSessions: 5, maxTotalBytes: 24 * 1024 * 1024 }).catch(() => {});
      }, 150).unref?.();
    }
    return {
      ...snap,
      settings: sanitizeSettingsForRenderer(snap.settings),
    };
  });
  handle('providers:status', (_e, force?: boolean) => providerConnections.getStatuses(force === true));
  handle('providers:open-setup', async (_e, provider: unknown, action: unknown) => {
    if (!isValidProviderId(provider) || !isValidSetupAction(action)) {
      return { ok: false, error: 'Unsupported provider or action.' };
    }
    const customPath = store.getSettings().customCliPaths[provider];
    const resolved =
      action === 'login' && provider !== 'ollama'
        ? await resolveProviderBinary(provider, customPath, false).catch(() => null)
        : null;
    const opened = await openProviderSetup(provider, action, resolved?.path, {
      openExternal: (url) => shell.openExternal(url),
    });
    if (opened.ok) providerConnections.watch(provider);
    return opened;
  });
  handle('providers:ollama-models', () => runner.getOllamaModels());
  handle('connectors:list', (_e, projectPath?: string) =>
    discoverLocalConnectors(isKnownProjectPath(projectPath) ? projectPath : undefined)
  );
  handle('git:info', (_e, projectPath: string) =>
    isKnownProjectPath(projectPath)
      ? getGitInfo(projectPath)
      : { isRepo: false, branch: '', headShort: '', worktrees: [], changedFiles: [], recentCommits: [] }
  );
  handle('git:diff', (_e, projectPath: string, filePath?: string) =>
    isKnownProjectPath(projectPath) && (filePath === undefined || typeof filePath === 'string')
      ? getGitDiff(projectPath, filePath)
      : ''
  );
  handle('git:commit', (_e, projectPath: string, message: string) =>
    isKnownProjectPath(projectPath) && typeof message === 'string'
      ? gitCommit(projectPath, message)
      : { ok: false, output: 'Not a known project folder.' }
  );
  const resolveWorkflowModeForTarget = (projectId: unknown, cwd: string): ProjectGitWorkflowMode => {
    const snap = store.getSnapshot();
    const projectOwnsCwd = (proj: { id: string; path: string }) =>
      (proj.path && isWithinRoot(cwd, proj.path)) ||
      snap.sessions.some(
        (s) =>
          s.projectId === proj.id &&
          ((s.cwd && isWithinRoot(cwd, s.cwd)) || (s.worktree?.path && isWithinRoot(cwd, s.worktree.path)))
      );
    if (typeof projectId === 'string' && projectId) {
      const byId = snap.projects.find((p) => p.id === projectId);
      if (byId && projectOwnsCwd(byId)) return normalizeWorkflowMode(byId.gitWorkflowMode);
    }
    const matchingProjects = snap.projects
      .filter((p) => p.path && isWithinRoot(cwd, p.path))
      .sort((a, b) => b.path.length - a.path.length);
    if (matchingProjects[0]) return normalizeWorkflowMode(matchingProjects[0].gitWorkflowMode);
    const owningSession = snap.sessions.find(
      (s) => (s.cwd && isWithinRoot(cwd, s.cwd)) || (s.worktree?.path && isWithinRoot(cwd, s.worktree.path))
    );
    if (owningSession) {
      const bySessionProj = snap.projects.find((p) => p.id === owningSession.projectId);
      if (bySessionProj) return normalizeWorkflowMode(bySessionProj.gitWorkflowMode);
    }
    // Fail-safe when target cannot be matched to a registered project.
    return 'collaborative-pr';
  };
  handle('git:pr-status', (_e, cwd: unknown) =>
    isKnownProjectPath(cwd)
      ? getBranchPrStatus(cwd)
      : { ok: false, ghAvailable: true, ghAuthenticated: true, pr: null, error: 'Not a known project folder.' }
  );
  handle('git:action-preview', async (_e, raw: unknown) => {
    const req = (raw && typeof raw === 'object' ? raw : {}) as Partial<GitActionPreviewRequest>;
    const mode =
      req.mode === 'create-pr' ? 'create-pr' : req.mode === 'update-pr' ? 'update-pr' : 'push';
    let targetCwd = typeof req.cwd === 'string' ? req.cwd : '';
    let taskCtx: Awaited<ReturnType<RoadmapService['resolveTaskGitContext']>> | null = null;
    if (typeof req.projectId === 'string' && typeof req.taskId === 'string' && roadmap) {
      taskCtx = await roadmap.resolveTaskGitContext(req.projectId, req.taskId);
      if ('error' in taskCtx) {
        return {
          ok: false,
          mode,
          cwd: targetCwd,
          isWorktree: false,
          remoteName: 'origin',
          headBranch: '',
          headSha: '',
          headShort: '',
          baseBranch: '',
          isProtectedBranch: true,
          dirtyCount: 0,
          hasUpstream: false,
          aheadOfUpstream: 0,
          behindUpstream: 0,
          commitsAheadOfBase: 0,
          needsPush: false,
          suggestedTitle: '',
          suggestedBody: '',
          existingPr: null,
          ghAvailable: true,
          ghAuthenticated: true,
          canProceed: false,
          blockReason: taskCtx.error,
          warnings: [],
          error: taskCtx.error,
        };
      }
      targetCwd = taskCtx.cwd;
    }
    if (!isKnownProjectPath(targetCwd)) {
      return {
        ok: false,
        mode,
        cwd: '',
        isWorktree: false,
        remoteName: 'origin',
        headBranch: '',
        headSha: '',
        headShort: '',
        baseBranch: '',
        isProtectedBranch: true,
        dirtyCount: 0,
        hasUpstream: false,
        aheadOfUpstream: 0,
        behindUpstream: 0,
        commitsAheadOfBase: 0,
        needsPush: false,
        suggestedTitle: '',
        suggestedBody: '',
        existingPr: null,
        ghAvailable: true,
        ghAuthenticated: true,
        canProceed: false,
        blockReason: 'Not a known project or worktree folder.',
        warnings: [],
        error: 'Not a known project or worktree folder.',
      };
    }
    const workflowMode = resolveWorkflowModeForTarget(req.projectId, targetCwd);
    return previewGitAction({
      cwd: targetCwd,
      mode,
      workflowMode,
      ...(typeof req.baseBranch === 'string' && req.baseBranch.trim() ? { baseBranch: req.baseBranch.trim() } : {}),
      ...(taskCtx && !('error' in taskCtx) ? { task: taskCtx.task } : {}),
    });
  });
  handle('git:push', async (_e, raw: unknown) => {
    const req = (raw && typeof raw === 'object' ? raw : {}) as Partial<GitPushRequest>;
    if (!isKnownProjectPath(req.cwd)) {
      return { ok: false, error: 'Not a known project or worktree folder.' };
    }
    const workflowMode = resolveWorkflowModeForTarget(req.projectId, req.cwd);
    const res = await pushFeatureBranch({
      cwd: req.cwd,
      projectId: typeof req.projectId === 'string' ? req.projectId : undefined,
      taskId: typeof req.taskId === 'string' ? req.taskId : undefined,
      expectedHeadBranch: String(req.expectedHeadBranch || ''),
      expectedHeadSha: String(req.expectedHeadSha || ''),
      allowDefaultBranchPush: req.allowDefaultBranchPush === true,
      // Collaborative PR mode only permits standalone git:push as a scoped, verified Update PR on an open PR.
      requireOpenPr: req.requireOpenPr === true || workflowMode === 'collaborative-pr',
      expectedPrNumber: typeof req.expectedPrNumber === 'number' ? req.expectedPrNumber : undefined,
      expectedPrUrl: typeof req.expectedPrUrl === 'string' ? req.expectedPrUrl : undefined,
      workflowMode,
      confirmed: req.confirmed === true,
    });
    if (res.ok) {
      pullRequests?.clearCache();
      if (typeof req.projectId === 'string' && typeof req.taskId === 'string' && roadmap) {
        if (res.headSha && (req.requireOpenPr === true || workflowMode === 'collaborative-pr')) {
          await roadmap.recordTaskPrPushed(req.projectId, req.taskId, res.headSha, res.pr).catch(() => {});
        } else {
          await roadmap.refreshTaskPr(req.projectId, req.taskId).catch(() => {});
        }
      }
    }
    return res;
  });
  handle('git:create-pr', async (_e, raw: unknown) => {
    const req = (raw && typeof raw === 'object' ? raw : {}) as Partial<GitCreatePrRequest>;
    if (!isKnownProjectPath(req.cwd)) {
      return { ok: false, error: 'Not a known project or worktree folder.' };
    }
    const res = await createPullRequest({
      cwd: req.cwd,
      projectId: typeof req.projectId === 'string' ? req.projectId : undefined,
      taskId: typeof req.taskId === 'string' ? req.taskId : undefined,
      expectedHeadBranch: String(req.expectedHeadBranch || ''),
      expectedHeadSha: String(req.expectedHeadSha || ''),
      baseBranch: String(req.baseBranch || ''),
      title: String(req.title || ''),
      body: String(req.body || ''),
      draft: req.draft === true,
      confirmed: req.confirmed === true,
    });
    if (res.ok && res.pr) {
      pullRequests?.clearCache();
      if (typeof req.projectId === 'string' && typeof req.taskId === 'string' && roadmap) {
        await roadmap.recordTaskPullRequest(req.projectId, req.taskId, res.pr, String(req.expectedHeadSha || '')).catch(() => {});
      }
    }
    return res;
  });
  handle('pull-requests:list', async (_e, raw: unknown) => {
    const req = (raw && typeof raw === 'object' ? raw : {}) as Partial<PullRequestsListRequest>;
    if (!pullRequests) {
      return {
        ok: false,
        fetchedAt: new Date().toISOString(),
        projects: [],
        pullRequests: [],
        ghAvailable: true,
        ghAuthenticated: true,
        error: 'Pull Requests service unavailable.',
      };
    }
    return pullRequests.listPullRequests({
      ...(typeof req.projectId === 'string' ? { projectId: req.projectId } : {}),
      force: req.force === true,
    });
  });
  handle('pull-requests:resolve-conflicts', async (_e, raw: unknown) => {
    const req = (raw && typeof raw === 'object' ? raw : {}) as Partial<ResolvePrConflictsRequest>;
    if (!pullRequests) {
      return { ok: false, errorKind: 'unknown', error: 'Pull Requests service unavailable.' };
    }
    return pullRequests.resolveConflicts({
      projectId: String(req.projectId || ''),
      prNumber: typeof req.prNumber === 'number' ? req.prNumber : Number(req.prNumber || 0),
      prUrl: String(req.prUrl || ''),
      headBranch: String(req.headBranch || ''),
      baseBranch: String(req.baseBranch || ''),
      ...(typeof req.expectedHeadOid === 'string' ? { expectedHeadOid: req.expectedHeadOid } : {}),
      expectedWorkerSessionId: String(req.expectedWorkerSessionId || ''),
      ...(typeof req.taskId === 'string' && req.taskId ? { taskId: req.taskId } : {}),
      confirmed: req.confirmed === true,
    });
  });
  handle('pull-requests:preview-merge', async (_e, raw: unknown) => {
    const req = (raw && typeof raw === 'object' ? raw : {}) as Partial<PreviewMergePrRequest>;
    if (!pullRequests) {
      return {
        ok: false,
        canMerge: false,
        blockKind: 'unknown',
        blockReason: 'Pull Requests service unavailable.',
        repoSlug: '',
        prNumber: Number(req.prNumber || 0),
        prUrl: String(req.prUrl || ''),
        title: '',
        state: 'open',
        isDraft: false,
        headRefName: '',
        baseRefName: '',
        headRefOid: '',
        checks: { state: 'unknown', total: 0, passed: 0, failed: 0, pending: 0 },
        allowedMergeMethods: [],
        fetchedAt: new Date().toISOString(),
        error: 'Pull Requests service unavailable.',
      };
    }
    return pullRequests.previewMergePullRequest({
      projectId: String(req.projectId || ''),
      prNumber: typeof req.prNumber === 'number' ? req.prNumber : Number(req.prNumber || 0),
      prUrl: String(req.prUrl || ''),
      ...(typeof req.repoSlug === 'string' && req.repoSlug ? { repoSlug: req.repoSlug } : {}),
      ...(typeof req.expectedHeadSha === 'string' && req.expectedHeadSha
        ? { expectedHeadSha: req.expectedHeadSha }
        : {}),
      ...(typeof req.expectedHeadBranch === 'string' && req.expectedHeadBranch
        ? { expectedHeadBranch: req.expectedHeadBranch }
        : {}),
      ...(typeof req.expectedBaseBranch === 'string' && req.expectedBaseBranch
        ? { expectedBaseBranch: req.expectedBaseBranch }
        : {}),
      ...(typeof req.taskId === 'string' && req.taskId ? { taskId: req.taskId } : {}),
    });
  });
  // Host-only desktop IPC: never exposed to workers, session tools, Raiden bridge, or remote messages.
  handle('pull-requests:merge', async (_e, raw: unknown) => {
    const req = (raw && typeof raw === 'object' ? raw : {}) as Partial<MergePrRequest>;
    if (!pullRequests) {
      return { ok: false, errorKind: 'unknown', error: 'Pull Requests service unavailable.' };
    }
    if (!isPullRequestMergeMethod(req.mergeMethod)) {
      return { ok: false, errorKind: 'method_not_allowed', error: 'Invalid merge method selected.' };
    }
    return pullRequests.mergePullRequest({
      projectId: String(req.projectId || ''),
      prNumber: typeof req.prNumber === 'number' ? req.prNumber : Number(req.prNumber || 0),
      prUrl: String(req.prUrl || ''),
      ...(typeof req.repoSlug === 'string' && req.repoSlug ? { repoSlug: req.repoSlug } : {}),
      expectedHeadBranch: String(req.expectedHeadBranch || ''),
      expectedHeadSha: String(req.expectedHeadSha || ''),
      expectedBaseBranch: String(req.expectedBaseBranch || ''),
      mergeMethod: req.mergeMethod,
      ...(typeof req.taskId === 'string' && req.taskId ? { taskId: req.taskId } : {}),
      confirmed: req.confirmed === true,
    });
  });

  handle('dialog:pick-folder', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    if (!win) return null;
    const res = await dialog.showOpenDialog(win, {
      title: 'Select Project Folder',
      properties: ['openDirectory'],
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });

  const describeAttachedFile = (filePath: string): ChatFileAttachment | null => {
    try {
      const clean = filePath.trim();
      if (!clean || !fs.existsSync(clean)) return null;
      const stat = fs.statSync(clean);
      if (!stat.isFile()) return null;
      const ext = path.extname(clean).toLowerCase();
      const isImage = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'].includes(ext);
      return {
        path: clean,
        name: path.basename(clean),
        size: stat.size,
        isImage,
        previewDataUrl: isImage ? readImageAsDataUrl(clean) || undefined : undefined,
      };
    } catch {
      return null;
    }
  };

  handle('dialog:pick-files', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    if (!win) return [];
    const res = await dialog.showOpenDialog(win, {
      title: 'Attach Files to Chat',
      properties: ['openFile', 'multiSelections'],
    });
    if (res.canceled || res.filePaths.length === 0) return [];
    for (const p of res.filePaths) authorizeUserFile(p);
    return res.filePaths
      .map(describeAttachedFile)
      .filter((x): x is ChatFileAttachment => x !== null);
  });

  handle('files:inspect', (_e, filePaths: string[]) => {
    if (!Array.isArray(filePaths)) return [];
    // Drag-and-drop passes local file paths via webUtils.getPathForFile; reject UNC and sensitive files
    const safePaths = filePaths.filter((p) => typeof p === 'string' && p.trim() && !isUncPath(p) && !isSensitiveFile(p));
    for (const p of safePaths) authorizeUserFile(p);
    return safePaths
      .map(describeAttachedFile)
      .filter((x): x is ChatFileAttachment => x !== null);
  });

  handle('files:save-pasted', (_e, name: string, base64Data: string) => {
    try {
      const dir = path.join(store.getDataDir(), 'attachments');
      fs.mkdirSync(dir, { recursive: true });
      const safeName = (name || 'attachment.png').replace(/[^a-zA-Z0-9._-]/g, '_');
      const finalPath = path.join(dir, `${Date.now()}-${crypto.randomUUID().slice(0, 6)}-${safeName}`);
      const buf = Buffer.from(base64Data, 'base64');
      // Cap saved clipboard attachments at 30MB
      if (buf.length > 30 * 1024 * 1024) return null;
      fs.writeFileSync(finalPath, buf);
      authorizeUserFile(finalPath);
      return describeAttachedFile(finalPath);
    } catch {
      return null;
    }
  });

  handle('dialog:pick-wallpaper', async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose Background Wallpaper',
      properties: ['openFile'],
      filters: [
        {
          name: 'Images and videos',
          extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', ...WALLPAPER_VIDEO_EXTENSIONS],
        },
      ],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const chosen = res.filePaths[0];
    authorizeUserFile(chosen);
    const dataUrl = resolveWallpaperUrl(chosen);
    if (!dataUrl) return null;
    store.updateSettings({ wallpaperPath: chosen, backdropStyle: 'image' });
    return { path: chosen, dataUrl };
  });

  handle('wallpaper:load', (_e, filePath?: string) => resolveWallpaperUrl(filePath));
  handle('system:idle-seconds', () => powerMonitor.getSystemIdleTime());
  handle('image:load-local', (_e, filePath: string) => readImageAsDataUrl(filePath));
  // Right-click > Copy image in the image viewer: data URL, local image path/file URL, or public HTTPS image.
  handle('image:copy', (_e, rawSrc: unknown): Promise<boolean> =>
    copyImageToClipboard(rawSrc, {
      nativeImage,
      clipboard,
      canUserOpenPath,
      fetchRemote: (url, signal) => net.fetch(url, { signal }),
    })
  );
  // Right-click > Copy path in the image viewer (uses Electron's authorized clipboard directly).
  handle('clipboard:write-text', (_e, rawText: unknown): boolean =>
    copyTextToClipboard(rawText, clipboard)
  );
  // Smaller copy of a big local image for drawing in the chat (the original when it's small or not a still PNG).
  // Only files the app may read are opened; anything else gets null and the chat shows the original.
  handle('image:thumbnail', async (_e, rawPath: unknown, rawKind: unknown, rawDpr: unknown) => {
    if (typeof rawPath !== 'string' || rawPath.length > 1024) return null;
    const clean = resolveLocalImagePath(rawPath);
    if (!clean || isUncPath(clean) || !canUserOpenPath(clean)) return null;
    return thumbnails.getThumbnail(path.resolve(clean), rawKind === 'tile' ? 'tile' : 'inline', rawDpr as number);
  });

  handle('project:add', (_e, folderPath: string) => {
    return store.addProject(folderPath);
  });
  handle('project:new-defaults', () => ({
    parentDir: defaultProjectParent(
      store.getSettings().lastNewProjectParent,
      store.getSnapshot().projects.map((p) => p.path),
      os.homedir()
    ),
  }));
  handle('project:create', async (_e, req: unknown) => {
    const r = (req && typeof req === 'object' ? req : {}) as Record<string, unknown>;
    const res = await createProjectFolder(r.parentDir, r.name, r.gitInit === true);
    if (!res.ok || !res.path) return { ok: false, error: res.error || 'Could not create the project.' };
    store.updateSettings({ lastNewProjectParent: path.dirname(res.path) });
    return { ok: true, project: store.addProject(res.path), gitWarning: res.gitWarning };
  });
  handle('project:remove', (_e, projectId: string) => {
    store.removeProject(projectId);
  });
  handle('project:rename', (_e, projectId: unknown, displayName: unknown) => {
    if (typeof projectId !== 'string' || typeof displayName !== 'string') return null;
    const updated = store.renameProject(projectId, displayName);
    if (updated) {
      broadcast({ type: 'project-updated', project: updated });
      discordRpc.notifyProjectRenamed();
    }
    return updated;
  });
  handle('project:set-workflow-mode', (_e, projectId: unknown, mode: unknown) => {
    if (typeof projectId !== 'string') return null;
    const updated = store.setProjectWorkflowMode(projectId, normalizeWorkflowMode(mode));
    if (updated) {
      broadcast({ type: 'project-updated', project: updated });
    }
    return updated;
  });
  handle('project:collapse', (_e, projectId: string, collapsed: boolean) =>
    store.toggleProjectCollapsed(projectId, collapsed)
  );
  handle('project:reorder', (_e, orderedProjectIds: string[]) =>
    store.reorderProjects(orderedProjectIds)
  );

  handle('session:create', (_e, req: CreateSessionRequest) => {
    // Only the roadmap scheduler picks a session's id; a renderer request never does.
    const { id: _ignoredId, ...clean } = (req || {}) as CreateSessionRequest & { id?: unknown };
    const s = store.createSession(clean);
    broadcast({ type: 'session-created', session: s });
    return s;
  });
  handle('session:load', async (_e, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) return [];
    return store.getSessionWithDescendantsAsync(sessionId);
  });
  handle('session:load-fast', async (_e, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) return { sessions: [], complete: true };
    return store.getSessionFastAsync(sessionId);
  });
  handle('renderer:set-watched-sessions', (_e, sessionIds: unknown) => {
    const prev = new Set(watchedSessionRoots);
    watchedSessionRoots.clear();
    if (Array.isArray(sessionIds)) {
      for (const id of sessionIds) {
        if (typeof id === 'string' && id) watchedSessionRoots.add(id);
      }
    }
    watchedSessionsInitialized = true;
    const newlyWatched = new Set<string>();
    for (const id of watchedSessionRoots) {
      if (!prev.has(id)) newlyWatched.add(id);
    }
    if (watchedSessionRoots.size > 0) {
      store.touchSessions(store.collectSubtreeIds(watchedSessionRoots));
    }
    if (newlyWatched.size > 0) {
      rendererEvents.flushMatching((ev) =>
        isSessionWatched(ev.session, newlyWatched, (id) => store.getSessionSummary(id))
      );
    }
  });
  handle('session:delete', (_e, sessionId: string) => {
    if (typeof sessionId !== 'string' || !sessionId) return;
    // The delete cascades to child sessions: stop every one of them, not just the root, or their
    // CLIs keep running (spending tokens, editing worktrees) with no session left to stop them.
    for (const id of store.getDeleteCascade(sessionId)) runner.stopSession(id);
    store.deleteSession(sessionId);
  });
  handle('session:rename', (_e, sessionId: unknown, title: unknown) => {
    if (typeof sessionId !== 'string' || typeof title !== 'string') return null;
    const updated = store.renameSession(sessionId, title);
    // Tell every window and the phone (the renderer only learns of changes through events)
    if (updated) broadcast({ type: 'session-updated', session: updated });
    return updated;
  });
  handle(
    'session:update-config',
    (
      _e,
      sessionId: string,
      patch: SessionConfigPatch
    ) => {
      const prevProvider = store.getSession(sessionId)?.provider;
      const updated = store.updateSessionConfig(sessionId, patch);
      if (patch?.provider) runner.releaseCodexIfOff(sessionId, patch.provider !== prevProvider); // moved provider: revoke old session-tools tokens
      if (
        updated &&
        patch &&
        (patch.provider !== undefined ||
          patch.model !== undefined ||
          patch.effort !== undefined ||
          patch.codexEffort !== undefined ||
          patch.codexServiceTier !== undefined ||
          patch.ultracode !== undefined)
      ) {
        discordRpc.notifySessionConfigChanged();
      }
      return updated;
    }
  );
  handle(
    'session:update-triage',
    (_e, updates: Array<{ sessionId: string; patch: SessionTriagePatch }>) => applySessionTriage(updates)
  );

  handle('session:send', (_e, req: SendMessageRequest) => runner.sendMessage(req));
  handle('session:stop', (_e, sessionId: string) => {
    sessionMgmt?.noteUserStop(String(sessionId || ''));
    return runner.interruptSession(sessionId);
  });
  handle('session:resume-now', (_e, sessionId: string) =>
    autoResume ? autoResume.resumeNow(String(sessionId || '')) : { ok: false }
  );
  handle('session:cancel-auto-resume', (_e, sessionId: string) =>
    autoResume ? autoResume.cancel(String(sessionId || '')) : { ok: false }
  );
  handle('session-approval:list', () => sessionMgmt?.getPendingApprovals() || []);
  handle('session-approval:respond', (_e, approvalId: string, approve: boolean) =>
    sessionMgmt ? sessionMgmt.respondApproval(String(approvalId || ''), approve === true) : { ok: false }
  );
  // Roadmap dashboard (Home). Every request is checked field by field (shared/roadmapIpc.ts).
  handle('roadmap:read', async (_e, projectId: unknown) => {
    if (typeof projectId !== 'string' || !projectId || projectId.length > 200 || !roadmap) {
      throw new Error('Invalid project');
    }
    return roadmap.read(projectId);
  });
  handle('roadmap:write', async (_e, raw: unknown) => {
    const req = validateRoadmapWrite(raw);
    if (typeof req === 'string') return { ok: false, error: req };
    return roadmap ? roadmap.write(req) : { ok: false, error: 'Roadmap host unavailable' };
  });
  handle('roadmap:answer', async (_e, raw: unknown) => {
    const req = validateRoadmapAnswer(raw);
    if (typeof req === 'string') return { ok: false, error: req };
    return roadmap ? roadmap.answer(req) : { ok: false, error: 'Roadmap host unavailable' };
  });
  handle('roadmap:plan-status', () => roadmap?.planStatus() ?? []);
  handle('roadmap:plan-release', (_e, raw: unknown) => {
    const ref = validateRoadmapTaskRef(raw);
    if (typeof ref === 'string') return { ok: false, error: ref };
    roadmap?.releasePlanHold(ref);
    return { ok: true };
  });
  handle('roadmap:plan-retry', (_e, projectId: unknown) => {
    if (typeof projectId !== 'string' || !projectId || projectId.length > 200) return { ok: false, error: 'Invalid project' };
    roadmap?.retryPlan(projectId);
    return { ok: true };
  });
  handle('roadmap:start-now', async (_e, raw: unknown) => {
    const req = validateRoadmapStartNow(raw);
    if (typeof req === 'string') return { ok: false, error: req };
    return roadmap ? roadmap.startNow(req) : { ok: false, error: 'Roadmap host unavailable' };
  });
  handle('roadmap:kickoff', async (_e, raw: unknown) => {
    const req = validateRoadmapKickoff(raw);
    if (typeof req === 'string') return { ok: false, error: req };
    return roadmap ? roadmap.kickoff(req) : { ok: false, error: 'Roadmap host unavailable' };
  });
  handle('roadmap:refresh-task-pr', async (_e, raw: unknown) => {
    const ref = validateRoadmapTaskRef(raw);
    if (typeof ref === 'string') return { ok: false, error: ref };
    return roadmap ? roadmap.refreshTaskPr(ref.projectId, ref.taskId) : { ok: false, error: 'Roadmap host unavailable' };
  });
  handle('roadmap:host-status', () =>
    roadmap
      ? roadmap.status()
      : { running: false, lastPassAt: null, lastError: null, policyPath: null, telemetry: null, load: null }
  );
  handle('main:focus-session', (_e, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send('stream:event', {
        type: 'main-focus-session',
        sessionId,
      } satisfies StreamEventPayload);
    }
  });
  handle('session:respond-confirmation', (_e, decision: ConfirmationDecision) =>
    runner.respondConfirmation(decision)
  );
  handle('session:compact', (_e, sessionId: string) => {
    const sess = store.getSession(sessionId);
    if (!sess) return { ok: false, error: 'Session not found.' };
    const compactCmd = sess.provider === 'ollama' ? '/compress' : '/compact';
    return runner.sendMessage({ sessionId, prompt: compactCmd });
  });
  handle(
    'context:inspect',
    (_e, sessionId: string | null, projectPath?: string, forceRefresh?: boolean) =>
      contextInspector.inspect(sessionId, projectPath, Boolean(forceRefresh))
  );

  handle('session:handoff', async (_e, req: HandoffRequest) => {
    const from = store.getSession(req.fromSessionId);
    if (!from) throw new Error('Source session not found');
    autoResume?.onHandoff(from.id);
    const project = store.getProject(from.projectId);
    const handoffCwd = project ? project.path : path.join(store.getDataDir(), 'scratch');
    fs.mkdirSync(handoffCwd, { recursive: true });

    const prompt = await buildHandoffPrompt(handoffCwd, from, req.extraNotes);
    const parentId = req.asSubsession ? from.parentId || from.id : undefined;
    const providerTag =
      req.targetProvider === 'antigravity'
        ? 'Gemini'
        : req.targetProvider === 'ollama'
          ? 'Qwen'
          : req.targetProvider === 'gemini'
            ? 'Gemini'
            : 'Claude';

    const next = store.createSession({
      projectId: from.projectId,
      parentId,
      subagentRole: `${providerTag} Handoff`,
      title: `${providerTag}: ${from.title}`.slice(0, 56),
      provider: req.targetProvider,
      model: req.targetModel,
      effort: from.effort,
      permissionMode: from.permissionMode,
      // A handoff continues the same work, so it stays on the same Claude account.
      claudeAccountId: from.claudeAccountId ?? null,
    });
    broadcast({ type: 'session-created', session: next });
    // Queue the handoff prompt immediately if target CLI is available; otherwise pre-populate as system note
    const sendRes = await runner.sendMessage({
      sessionId: next.id,
      prompt,
    });
    if (!sendRes.ok) {
      next.messages.push({
        id: `handoff-draft-${Date.now()}`,
        role: 'system',
        content: `Handoff prepared, but CLI could not run yet:\n${sendRes.error}\n\n---\n${prompt}`,
        timestamp: Date.now(),
        isError: true,
      });
      store.scheduleSave();
      broadcast({ type: 'session-updated', session: next });
    }
    return next;
  });

  handle('usage:import-claude', () => importClaudeLocalHistory(store));
  handle('usage:analytics', (_e, req: UsageAnalyticsRequest) => analytics.getAnalytics(req));
  handle('claude:usage', () => getClaudeUsage());
  handle('claude-accounts:list', async (_e, force?: boolean) => {
    const accounts = await claudeAccounts.list(force === true);
    if (force === true) void providerConnections.refreshProvider('claude', false).catch(() => {});
    return accounts;
  });
  handle('claude-accounts:act', async (event, raw: unknown) => {
    const action = parseClaudeAccountAction(raw);
    if (!action) return { ok: false, error: 'Unsupported action.', accounts: await claudeAccounts.list() };
    if (action.type !== 'add' || !action.existingFolder) {
      const res = await claudeAccounts.act(action);
      if (action.type === 'login' && res.ok) providerConnections.watch('claude');
      return res;
    }
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    const picked = win
      ? await dialog.showOpenDialog(win, { title: "Select the account's Claude config folder", properties: ['openDirectory', 'showHiddenFiles'] })
      : null;
    if (!picked || picked.canceled || !picked.filePaths[0]) return { ok: false, accounts: await claudeAccounts.list() };
    return claudeAccounts.act(action, picked.filePaths[0]);
  });
  handle('claude-accounts:usage', (_e, id: unknown, force?: boolean) =>
    id === MAIN_CLAUDE_ACCOUNT ? (force === true ? refreshClaudeLimits() : getClaudeUsage()) : claudeAccounts.getUsage(String(id || 'unknown'), force === true)
  );
  handle('session:set-claude-account', (_e, sessionId: unknown, id: unknown) =>
    typeof sessionId === 'string' && typeof id === 'string'
      ? claudeAccounts.setSessionAccount(sessionId, id)
      : { ok: false, error: 'Unsupported action.' }
  );
  handle('claude:refresh-usage', () => refreshClaudeLimits());
  handle('claude:plan', (_e, force: unknown) => claudePlan.get(force === true));
  handle('claude:open-reset-page', (_e, req: unknown) => claudePlan.openResetPage(req));
  handle('antigravity:open-usage', () => analytics.openAntigravityUsage());
  handle('antigravity:save-usage', (_e, input: GeminiManualUsageInput) =>
    analytics.saveGeminiManualUsage(input)
  );
  handle('claude:preview-chats', () =>
    previewClaudeChats(store.getSnapshot().projects.map((p) => p.path))
  );
  handle('claude:import-chats', (_e, projectDirKeys?: string[], sources?: unknown) => {
    const safeSources = Array.isArray(sources) ? sources.filter(isValidImportSource) : undefined;
    return importClaudeChats(
      store,
      Array.isArray(projectDirKeys)
        ? projectDirKeys.filter((k): k is string => typeof k === 'string')
        : undefined,
      safeSources && safeSources.length > 0 ? safeSources : undefined
    );
  });
  handle('heavy:status', () => heavyJobs.status());
  handle('mcp:claude-servers', () => listClaudeMcpServers(store.getSettings().geminiMcpShare));
  handle('models:catalog', (_e, force?: boolean) => (force === true || modelCatalog.get().updatedAt === 0 ? modelCatalog.refresh() : modelCatalog.get()));
  handle('codex:status', (_e, force?: boolean) => codexService.getStatus(force === true));
  handle('codex:list-skills', (_e, sessionId: string) => runner.listCodexSkills(String(sessionId || '')));
  handle('voice:model-status', () => getVoiceModelStatus(voiceModelsDir));
  handle('voice:delete-models', () => deleteVoiceModels(voiceModelsDir));
  handle('settings:update', (_e, patch: Partial<AppSettings>) => {
    const safePatch: Partial<AppSettings> = { ...patch };
    // Changed only through claude-accounts:act.
    delete safePatch.claudeAccounts;
    delete safePatch.defaultClaudeAccountId;
    if ('raidenPreferredPermissions' in safePatch && typeof safePatch.raidenPreferredPermissions !== 'boolean') delete safePatch.raidenPreferredPermissions;
    if ('raidenControlEnabled' in safePatch && typeof safePatch.raidenControlEnabled !== 'boolean') delete safePatch.raidenControlEnabled;
    if ('raidenRoadmapTaskStartEnabled' in safePatch && typeof safePatch.raidenRoadmapTaskStartEnabled !== 'boolean') {
      delete safePatch.raidenRoadmapTaskStartEnabled;
    }
    if (safePatch.raidenControlEnabled === false || safePatch.raidenPreferredPermissions === false) {
      safePatch.raidenRoadmapTaskStartEnabled = false;
    }
    if ('projectGroups' in safePatch) safePatch.projectGroups = sanitizeProjectGroups(safePatch.projectGroups);
    if ('idleCompactTest' in safePatch) safePatch.idleCompactTest = sanitizeIdleCompactTest(safePatch.idleCompactTest);
    if ('claudeAppLabel' in safePatch && typeof safePatch.claudeAppLabel !== 'boolean') delete safePatch.claudeAppLabel;
    if ('leanSubSessions' in safePatch && typeof safePatch.leanSubSessions !== 'boolean') delete safePatch.leanSubSessions;
    if ('finishedToasts' in safePatch && typeof safePatch.finishedToasts !== 'boolean') delete safePatch.finishedToasts;
    if ('gamingMode' in safePatch && typeof safePatch.gamingMode !== 'boolean') delete safePatch.gamingMode;
    if ('heavyCommandNames' in safePatch) {
      const names = sanitizeHeavyNames(safePatch.heavyCommandNames);
      if (names) safePatch.heavyCommandNames = names;
      else delete safePatch.heavyCommandNames;
    }
    if ('sidebarMode' in safePatch && safePatch.sidebarMode !== 'threads' && safePatch.sidebarMode !== 'projects') {
      delete safePatch.sidebarMode;
    }
    if ('workingShelfEnabled' in safePatch && typeof safePatch.workingShelfEnabled !== 'boolean') {
      delete safePatch.workingShelfEnabled;
    }
    if ('autoSettleAfterDays' in safePatch) {
      const d = safePatch.autoSettleAfterDays;
      if (d !== null && (typeof d !== 'number' || !Number.isFinite(d) || d <= 0 || d > 365)) {
        delete safePatch.autoSettleAfterDays;
      }
    }
    if ('sidebarProjectScopeIds' in safePatch) {
      if (Array.isArray(safePatch.sidebarProjectScopeIds)) {
        safePatch.sidebarProjectScopeIds = safePatch.sidebarProjectScopeIds.filter(
          (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128
        );
      } else {
        delete safePatch.sidebarProjectScopeIds;
      }
    }
    if ('voiceDictation' in safePatch) {
      const voice = sanitizeVoiceSettings(safePatch.voiceDictation);
      if (voice) safePatch.voiceDictation = { ...store.getSettings().voiceDictation, ...voice };
      else delete safePatch.voiceDictation;
    }
    if ('geminiMcpShare' in safePatch) {
      const share = sanitizeGeminiMcpShare(safePatch.geminiMcpShare);
      if (share) safePatch.geminiMcpShare = share;
      else delete safePatch.geminiMcpShare;
    }
    if ('onDemandMcpServers' in safePatch && typeof safePatch.onDemandMcpServers !== 'boolean') {
      delete safePatch.onDemandMcpServers;
    }
    if ('mcpEagerServers' in safePatch) {
      const eager = sanitizeMcpEagerServers(safePatch.mcpEagerServers);
      if (eager) safePatch.mcpEagerServers = eager;
      else delete safePatch.mcpEagerServers;
    }
    if ('idleCompactStatus' in safePatch) {
      // Main owns this; the renderer may only turn idle compaction back on after a cache miss.
      const current = store.getSettings().idleCompactStatus;
      if (safePatch.idleCompactStatus?.reenable === true) {
        safePatch.idleCompactStatus = { last: current?.last };
      } else {
        delete safePatch.idleCompactStatus;
      }
    }
    if (safePatch.customCliPaths) {
      const cleanedPaths: Partial<Record<keyof AppSettings['customCliPaths'], string>> = {};
      for (const [k, v] of Object.entries(safePatch.customCliPaths)) {
        const s = typeof v === 'string' ? v.trim() : '';
        if (!s) {
          cleanedPaths[k as keyof AppSettings['customCliPaths']] = '';
        } else if (!isUncPath(s) && !/[;&|<>`$\r\n]/.test(s)) {
          cleanedPaths[k as keyof AppSettings['customCliPaths']] = s;
        }
      }
      safePatch.customCliPaths = cleanedPaths;
    }
    if (typeof safePatch.ollamaBaseUrl === 'string' && safePatch.ollamaBaseUrl.trim()) {
      try {
        const u = new URL(safePatch.ollamaBaseUrl.trim());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          delete safePatch.ollamaBaseUrl;
        }
      } catch {
        delete safePatch.ollamaBaseUrl;
      }
    }
    if (typeof safePatch.openaiBaseUrl === 'string' && safePatch.openaiBaseUrl.trim()) {
      try {
        const u = new URL(safePatch.openaiBaseUrl.trim());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') delete safePatch.openaiBaseUrl;
      } catch {
        delete safePatch.openaiBaseUrl;
      }
    }
    if (typeof safePatch.openaiKeyFile === 'string' && /[\r\n\0]|^\\\\/.test(safePatch.openaiKeyFile)) {
      delete safePatch.openaiKeyFile;
    }
    if (typeof safePatch.openaiKeyEnv === 'string' && !/^([A-Za-z_][A-Za-z0-9_]*)?$/.test(safePatch.openaiKeyEnv.trim())) {
      delete safePatch.openaiKeyEnv;
    }
    if (safePatch.localQwenBackend !== undefined && safePatch.localQwenBackend !== 'ollama' && safePatch.localQwenBackend !== 'openai') {
      delete safePatch.localQwenBackend;
    }
    if (safePatch.remoteControl) {
      // Main process owns token, connect, pcId, and pairedDevices; never let stale renderer state clobber them.
      const curRemote = store.getSettings().remoteControl;
      safePatch.remoteControl = {
        ...safePatch.remoteControl,
        token: curRemote?.token ?? safePatch.remoteControl.token,
        connect: curRemote?.connect,
        pcId: curRemote?.pcId,
        pairedDevices: curRemote?.pairedDevices,
      };
    }
    if ('keepRunningInTray' in safePatch && typeof safePatch.keepRunningInTray !== 'boolean') {
      delete safePatch.keepRunningInTray;
    }
    const updated = store.updateSettings(safePatch);
    if ('geminiMcpShare' in safePatch || 'onDemandMcpServers' in safePatch || 'mcpEagerServers' in safePatch) {
      runner.onMcpSettingsChanged();
    }
    heavyJobs.settingsChanged();
    if ('raidenControlEnabled' in safePatch || 'raidenPreferredPermissions' in safePatch) void raidenBridge.sync(updated.raidenControlEnabled === true && updated.raidenPreferredPermissions === true);
    if (patch.autoResumeAfterLimit !== undefined || patch.autoResumeWeeklyLimit !== undefined) {
      autoResume?.settingsChanged();
    }
    if (patch.themePreset !== undefined || patch.customTheme !== undefined || patch.wallpaperTheme !== undefined) {
      syncTitleBarOverlay();
    }
    if (patch.discordRpc !== undefined) {
      discordRpc.syncConfig();
    }
    if (patch.remoteControl !== undefined) {
      void remoteServer?.syncConfig();
    }
    if ('keepRunningInTray' in safePatch) {
      trayLifecycle.setEnabled(updated.keepRunningInTray === true);
    }
    if ('autoSettleAfterDays' in safePatch) {
      for (const s of store.runAutoSettle()) broadcast({ type: 'session-updated', session: s });
    }
    return sanitizeSettingsForRenderer(updated);
  });
  handle('rpc:status', () => discordRpc.getStatus());
  handle('rpc:refresh', () => {
    discordRpc.forceRefresh();
    return discordRpc.getStatus();
  });
  handle('rpc:set-active-session', (_e, sessionId: string | null) => {
    discordRpc.setActiveSession(sessionId);
  });
  handle('remote:status', () => remoteServer!.getStatus());
  handle('remote:rotate-token', () => remoteServer!.rotateToken());
  handle('remote:disconnect-client', (_e, clientId: string) =>
    remoteServer!.disconnectClient(clientId)
  );
  handle('remote:disconnect-all', () => remoteServer!.disconnectAllClients());
  handle('remote:connect-register', (_e, req: ChudConnectAuthRequest) =>
    remoteServer!.connectRegister(req)
  );
  handle('remote:connect-login', (_e, req: ChudConnectAuthRequest) =>
    remoteServer!.connectLogin(req)
  );
  handle(
    'remote:connect-verify-2fa',
    (
      _e,
      req: { serverUrl: string; challengeToken: string; code: string; machineName?: string }
    ) => remoteServer!.connectVerify2fa(req)
  );
  handle('remote:connect-setup-2fa', (_e, password: string, code?: string) =>
    remoteServer!.connectSetup2fa(password, code)
  );
  handle('remote:connect-revoke-others', () => remoteServer!.connectRevokeOtherSessions());
  handle('remote:pair-respond', (_e, pairId: string, approve: boolean) =>
    remoteServer!.respondPairing(pairId, approve)
  );
  handle('remote:remove-device', (_e, deviceId: string) =>
    remoteServer!.removePairedDevice(deviceId)
  );
  handle('remote:connect-enable-2fa', (_e, code: string) =>
    remoteServer!.connectEnable2fa(code)
  );
  handle('remote:connect-disable-2fa', (_e, password: string, code: string) =>
    remoteServer!.connectDisable2fa(password, code)
  );
  handle('remote:connect-logout', () => remoteServer!.connectLogout());
  handle('remote:connect-sync', () => remoteServer!.connectSyncNow());
  handle('shell:open-path', async (_e, targetPath: string) => {
    const normalized = normalizeLocalPathInput(targetPath || '');
    if (normalized === null) return;
    const cleaned = normalized
      .replace(/#L\d+(?:-L\d+)?$/i, '')
      .replace(/:\d+(?::\d+)?$/, '')
      .trim();
    if (!cleaned || isUncPath(cleaned)) return;
    const resolved = path.resolve(cleaned);
    if (!fs.existsSync(resolved)) return;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      await shell.openPath(resolved);
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    // Never directly execute executables, scripts, or shortcuts via shell.openPath; reveal in Explorer instead.
    // Allowlist (not just a blocklist): anything not a known inert document/media type is revealed only.
    // Also reject alternate data streams and trailing dot/space tricks that Windows normalises away.
    const trickyName = /[:]/.test(path.basename(resolved)) || /[. ]$/.test(resolved);
    if (
      trickyName ||
      DANGEROUS_OPEN_EXTS.has(ext) ||
      !SAFE_OPEN_EXTS.has(ext) ||
      !isAllowedLocalReadPath(resolved)
    ) {
      shell.showItemInFolder(resolved);
      return;
    }
    await shell.openPath(resolved);
  });
  handle('shell:reveal-in-explorer', (_e, absPath: string) => {
    const normalized = normalizeLocalPathInput(absPath || '');
    if (normalized === null) return;
    const cleaned = normalized
      .replace(/#L\d+(?:-L\d+)?$/i, '')
      .replace(/:\d+(?::\d+)?$/, '')
      .trim();
    if (!cleaned || isUncPath(cleaned)) return;
    shell.showItemInFolder(path.resolve(cleaned));
  });
  handle('shell:launch-executable', async (_e, targetPath: string): Promise<LaunchExecutableResult> => {
    const validation = validateExecutableLaunchPath(targetPath, {
      isAllowedPath: isAllowedLocalReadPath,
    });
    if (!validation.ok) {
      logEvent(
        'shell:launch-executable',
        `rejected ${typeof targetPath === 'string' ? targetPath.slice(0, 260) : String(targetPath)} (${validation.error})`
      );
      return { ok: false, error: validation.error };
    }
    const result = await launchValidatedExecutable(validation.resolvedPath);
    if (result.ok) {
      logEvent('shell:launch-executable', `launched ${result.path} at ${result.launchedAt}`);
    } else {
      logEvent('shell:launch-executable', `failed ${validation.resolvedPath} (${result.error || 'unknown error'})`);
    }
    return result;
  });
  handle('shell:open-external', async (_e, rawUrl: string) => {
    const clean = safeExternalUrl(typeof rawUrl === 'string' ? rawUrl : '');
    if (clean) {
      await shell.openExternal(clean);
    }
  });
  // Chat links to relative paths / bare file names → existing absolute paths (or null), using
  // folders the same message mentions as hints. Only workspace folders are searched or returned.
  handle('files:resolve-local', async (_e, rawPaths: unknown, rawRoots: unknown, rawHints: unknown) => {
    const strings = (v: unknown, max: number) =>
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 1024).slice(0, max)
        : [];
    const paths = Array.isArray(rawPaths) ? rawPaths.slice(0, 48) : [];
    const roots = strings(rawRoots, 4).filter((r) => !isUncPath(r) && isAllowedLocalReadPath(r));
    const hintDirs = strings(rawHints, 16).filter((h) => !isUncPath(h));
    if (paths.length === 0 || roots.length === 0) return paths.map(() => null);
    const clean = paths.map((p) => (typeof p === 'string' && p.length <= 1024 && !isUncPath(p) ? p : ''));
    return resolveLocalPaths(clean, {
      roots,
      hintDirs,
      listTracked: (root) => listProjectFiles(root),
      listWorktrees: listAllowedWorktrees,
      isAllowed: isAllowedLocalReadPath,
    }).catch(() => paths.map(() => null));
  });
  handle('files:read-preview', async (_e, rawPath: string, projectPath?: string): Promise<FilePreviewResult> => {
    let highlightLine: number | undefined;
    const normalizedInput = normalizeLocalPathInput(rawPath || '');
    if (normalizedInput === null) {
      return {
        ok: false,
        path: String(rawPath || ''),
        name: String(rawPath || ''),
        ext: '',
        kind: 'binary',
        size: 0,
        error: 'Access denied: network paths are not previewed.',
      };
    }
    let cleaned = normalizedInput.trim();

    const hashMatch = /#L(\d+)(?:-L\d+)?$/i.exec(cleaned);
    if (hashMatch) {
      highlightLine = parseInt(hashMatch[1], 10);
      cleaned = cleaned.slice(0, hashMatch.index);
    } else {
      const colonMatch = /:(\d+)(?::\d+)?$/.exec(cleaned);
      if (colonMatch && !(cleaned.length <= 3 && /^[a-zA-Z]:/.test(cleaned))) {
        highlightLine = parseInt(colonMatch[1], 10);
        cleaned = cleaned.slice(0, colonMatch.index);
      }
    }

    const isAbs = path.isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned);
    let resolved = isAbs
      ? path.resolve(cleaned)
      : projectPath
        ? path.resolve(projectPath, cleaned)
        : path.resolve(path.join(store.getDataDir(), 'scratch'), cleaned); // no-folder sessions run in scratch/

    // Before any fs call: even an existsSync on a UNC path sends the user's NTLM hash to that host.
    if (isUncPath(cleaned) || isUncPath(resolved) || (projectPath && isUncPath(projectPath))) {
      return {
        ok: false,
        path: resolved,
        name: path.basename(resolved) || cleaned,
        ext: path.extname(resolved).toLowerCase(),
        kind: 'binary',
        size: 0,
        error: 'Access denied: network paths are not previewed.',
      };
    }

    // Smart fallback for bare filenames or partial paths (e.g. `Scene.blend`, `Sidebar.tsx`):
    // search the active project (and its git worktrees) first, including git-ignored folders
    // like Saved/, then the git file lists of other known workspace projects
    // Absolute paths that are gone (a merged-and-removed worktree) get the same search for
    // their project-relative part
    if (!fs.existsSync(resolved)) {
      const allowedProjectPath =
        projectPath && !isUncPath(projectPath) && isAllowedLocalReadPath(projectPath) ? projectPath : undefined;
      const searchRoots: string[] = [];
      if (allowedProjectPath) searchRoots.push(allowedProjectPath);
      for (const proj of store.getSnapshot().projects) {
        if (!searchRoots.some((r) => r.toLowerCase() === proj.path.toLowerCase())) {
          searchRoots.push(proj.path);
        }
      }
      const [found] = await resolveLocalPaths([cleaned], {
        roots: searchRoots,
        walkRoots: allowedProjectPath ? [allowedProjectPath] : [],
        listTracked: (root) => listProjectFiles(root),
        listWorktrees: listAllowedWorktrees,
        isAllowed: isAllowedLocalReadPath,
      }).catch(() => [null]);
      if (found) resolved = found;
    }

    const name = path.basename(resolved) || cleaned;
    const ext = path.extname(resolved).toLowerCase();

    // The user clicked this file (a chat link, a thumbnail): any ordinary file may be shown, wherever it
    // is. Credentials, UNC paths and the app's own data never are. It is remembered as user-authorised so
    // the image / video readers that follow open it too.
    if (isUncPath(cleaned) || isUncPath(resolved) || !canUserOpenPath(resolved)) {
      return {
        ok: false,
        path: resolved,
        name,
        ext,
        kind: 'binary',
        size: 0,
        error: 'Access denied: this file looks like a credential or app data, so it is not previewed.',
      };
    }
    authorizeUserFile(resolved);

    if (!fs.existsSync(resolved)) {
      return {
        ok: false,
        path: resolved,
        name,
        ext,
        kind: 'binary',
        size: 0,
        error: isAbs
          ? `File not found: ${resolved}`
          : `File not found in workspace: ${cleaned} (searched ${projectPath || 'workspace'})`,
      };
    }

    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      // A clicked folder is a navigation target, not a binary file. Do not traverse
      // symlinks/junctions or expose entries the ordinary preview policy would deny.
      const real = fs.realpathSync.native(resolved);
      if (isUncPath(real) || !canUserOpenPath(real) || isSensitiveFile(real)) {
        return { ok: false, path: resolved, name, ext, kind: 'binary', size: 0,
          error: 'Access denied: directory cannot be previewed.' };
      }
      const entries = (await fs.promises.readdir(real, { withFileTypes: true }))
        .filter(d => (d.isFile() || d.isDirectory()) && !d.isSymbolicLink())
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) ||
          a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
      const directoryEntries = entries.slice(0, 200).flatMap(d => {
        const entry = path.join(real, d.name);
        return canUserOpenPath(entry) && !isSensitiveFile(entry)
          ? [{ name: d.name, path: entry, isDirectory: d.isDirectory() }] : [];
      });
      return { ok: true, path: resolved, name, ext: '', kind: 'directory', size: 0,
        directoryEntries, directoryTruncated: entries.length > 200, canOpenInDefaultApp: true };
    }
    if (!stat.isFile()) {
      return {
        ok: false,
        path: resolved,
        name,
        ext,
        kind: 'binary',
        size: 0,
        error: 'Target is not a regular file.',
      };
    }

    const trickyName = /[:]/.test(path.basename(resolved)) || /[. ]$/.test(resolved);
    const canOpenInDefaultApp =
      !trickyName &&
      !DANGEROUS_OPEN_EXTS.has(ext) &&
      SAFE_OPEN_EXTS.has(ext) &&
      isAllowedLocalReadPath(resolved);

    if (ext === '.exe') {
      return {
        ok: true,
        path: resolved,
        name,
        ext,
        kind: 'binary',
        size: stat.size,
        canOpenInDefaultApp: false,
      };
    }

    const imageExts = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);
    const videoExts = new Set(['.mp4', '.webm', '.mov', '.mkv']);
    const modelExts: Record<string, 'glb' | 'gltf' | 'fbx' | 'obj' | 'stl'> = {
      '.glb': 'glb',
      '.vrm': 'glb',
      '.gltf': 'gltf',
      '.fbx': 'fbx',
      '.obj': 'obj',
      '.stl': 'stl',
    };
    const mdExts = new Set(['.md', '.mdx', '.markdown']);

    if (ext === '.blend') {
      try {
        const glbPath = await convertBlendToCachedGlb(resolved, stat.mtimeMs);
        const glbStat = fs.statSync(glbPath);
        if (glbStat.size > 64 * 1024 * 1024) {
          return {
            ok: false,
            path: resolved,
            name,
            ext,
            kind: 'binary',
            size: stat.size,
            error: 'Converted .blend preview exceeds 64 MB.',
          };
        }
        const buf = fs.readFileSync(glbPath);
        return {
          ok: true,
          path: resolved,
          name,
          ext,
          kind: 'model3d',
          modelFormat: 'glb',
          modelBase64: buf.toString('base64'),
          convertedFromBlend: true,
          size: stat.size,
          canOpenInDefaultApp,
        };
      } catch (err) {
        return {
          ok: false,
          path: resolved,
          name,
          ext,
          kind: 'binary',
          size: stat.size,
          error: `Blender preview failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    if (modelExts[ext]) {
      if (stat.size > 64 * 1024 * 1024) {
        return {
          ok: false,
          path: resolved,
          name,
          ext,
          kind: 'binary',
          size: stat.size,
          error: '3D model exceeds 64 MB in-app preview limit.',
        };
      }
      try {
        const buf = fs.readFileSync(resolved);
        return {
          ok: true,
          path: resolved,
          name,
          ext,
          kind: 'model3d',
          modelFormat: modelExts[ext],
          modelBase64: buf.toString('base64'),
          size: stat.size,
          canOpenInDefaultApp,
        };
      } catch (err) {
        return {
          ok: false,
          path: resolved,
          name,
          ext,
          kind: 'binary',
          size: stat.size,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (imageExts.has(ext)) {
      const dataUrl = readImageAsDataUrl(resolved) || undefined;
      return { ok: Boolean(dataUrl), path: resolved, name, ext, kind: 'image', dataUrl, size: stat.size, canOpenInDefaultApp };
    }
    if (videoExts.has(ext)) {
      const videoMime: Record<string, string> = {
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
        '.mov': 'video/quicktime',
        '.mkv': 'video/x-matroska',
      };
      // Inline small/medium clips (<= 15MB) as data URLs so canvas frame-grabbing never hits CORS tainting
      let mediaUrl = pathToFileURL(resolved).toString();
      if (stat.size <= 15 * 1024 * 1024) {
        try {
          const buf = fs.readFileSync(resolved);
          mediaUrl = `data:${videoMime[ext] || 'video/mp4'};base64,${buf.toString('base64')}`;
        } catch {
          // keep fileUrl fallback
        }
      }
      return {
        ok: true,
        path: resolved,
        name,
        ext,
        kind: 'video',
        fileUrl: mediaUrl,
        size: stat.size,
        canOpenInDefaultApp,
      };
    }

    // Check if binary by peeking first 4KB for NUL bytes
    try {
      const maxRead = Math.min(stat.size, 512 * 1024);
      const fd = fs.openSync(resolved, 'r');
      const buf = Buffer.alloc(maxRead);
      fs.readSync(fd, buf, 0, maxRead, 0);
      fs.closeSync(fd);
      const sampleLen = Math.min(buf.length, 4096);
      let isBinary = false;
      for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) {
          isBinary = true;
          break;
        }
      }
      if (isBinary) {
        return { ok: true, path: resolved, name, ext, kind: 'binary', size: stat.size, canOpenInDefaultApp };
      }
      const content = buf.toString('utf8');
      const truncatedNote =
        stat.size > maxRead ? `\n\n// ... truncated at 512 KB (total ${Math.round(stat.size / 1024)} KB) ...` : '';
      const fullContent = content + truncatedNote;
      const lineCount = fullContent.split(/\r?\n/).length;
      return {
        ok: true,
        path: resolved,
        name,
        ext,
        kind: mdExts.has(ext) ? 'markdown' : 'code',
        content: fullContent,
        size: stat.size,
        lineCount,
        highlightLine,
        canOpenInDefaultApp,
      };
    } catch (err) {
      return {
        ok: false,
        path: resolved,
        name,
        ext,
        kind: 'binary',
        size: stat.size,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  handle('browser:register-guest', (_e, webContentsId: number | null) => {
    browserBridge.registerGuest(webContentsId);
  });
  handle('browser:capture-attachment', () => browserBridge.captureToAttachment());
  handle('browser:extract-text', async () => {
    try {
      const page = await browserBridge.readPage(12_000);
      return { url: page.url, title: page.title, text: page.text };
    } catch {
      return null;
    }
  });
  handle('project:list-files', (_e, projectPath: string) =>
    isKnownProjectPath(projectPath) ? listProjectFiles(projectPath) : []
  );
  handle(
    'project:list-dir',
    async (_e, projectPath: string, relDir?: string, includeIgnored?: boolean): Promise<ProjectDirEntry[]> => {
      if (!isKnownProjectPath(projectPath)) return [];
      const root = path.resolve(projectPath);
      const cleanedRel = typeof relDir === 'string' ? relDir.replace(/\\/g, '/').replace(/^\/+/, '') : '';
      const target = cleanedRel ? path.resolve(root, cleanedRel) : root;
      const relCheck = path.relative(root, target);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return [];

      const IGNORED_DIRS = new Set([
        '.git',
        'node_modules',
        'dist',
        'dist-electron',
        'dist-mobile',
        'release',
        '.next',
        'build',
        'out',
        'Library',
        'Temp',
        'Obj',
        'obj',
        '__pycache__',
        '.venv',
        'venv',
        '.cache',
      ]);
      const IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db']);

      try {
        const rootStat = await fs.promises.stat(target);
        if (!rootStat.isDirectory()) return [];
        const dirents = await fs.promises.readdir(target, { withFileTypes: true });
        const entries: ProjectDirEntry[] = [];

        await Promise.all(
          dirents.map(async (d) => {
            const name = d.name;
            let isDirectory = d.isDirectory();
            const absPath = path.join(target, name);
            let size = 0;
            let modifiedAt = 0;
            try {
              const st = await fs.promises.stat(absPath);
              isDirectory = st.isDirectory();
              size = isDirectory ? 0 : st.size;
              modifiedAt = st.mtimeMs;
            } catch {
              // ignore unreadable entries
            }

            if (!includeIgnored) {
              if (isDirectory && IGNORED_DIRS.has(name)) return;
              if (!isDirectory && IGNORED_FILES.has(name)) return;
            }

            const relPath = path.relative(root, absPath).replace(/\\/g, '/');
            entries.push({
              name,
              relPath,
              absPath,
              isDirectory,
              size,
              modifiedAt,
            });
          })
        );

        entries.sort((a, b) => {
          if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
          return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
        });
        return entries;
      } catch {
        return [];
      }
    }
  );
  handle(
    'project:search-files',
    async (_e, projectPath: string, query: string, includeIgnored?: boolean): Promise<ProjectDirEntry[]> => {
      if (!isKnownProjectPath(projectPath)) return [];
      const needle = (query || '').trim().toLowerCase();
      if (!needle) return [];
      const root = path.resolve(projectPath);
      try {
        const st = await fs.promises.stat(root);
        if (!st.isDirectory()) return [];
      } catch {
        return [];
      }

      const IGNORED_DIRS = new Set([
        '.git',
        'node_modules',
        'dist',
        'dist-electron',
        'dist-mobile',
        'release',
        '.next',
        'build',
        'out',
        'Library',
        'Temp',
        'Obj',
        'obj',
        '__pycache__',
        '.venv',
        'venv',
        '.cache',
      ]);
      const IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db']);

      const MAX_DIRS = 2000;
      const MAX_RAW_MATCHES = 160;
      const MAX_RETURN = 80;
      const MAX_DEPTH = 12;

      const queue: { dir: string; relBase: string; depth: number }[] = [
        { dir: root, relBase: '', depth: 0 },
      ];
      let visitedDirs = 0;
      const scored: { entry: ProjectDirEntry; rank: number }[] = [];

      while (queue.length > 0 && visitedDirs < MAX_DIRS && scored.length < MAX_RAW_MATCHES) {
        const current = queue.shift()!;
        visitedDirs++;

        let dirents: fs.Dirent[];
        try {
          dirents = await fs.promises.readdir(current.dir, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const d of dirents) {
          const name = d.name;
          const isDir = d.isDirectory();
          if (!includeIgnored) {
            if (isDir && IGNORED_DIRS.has(name)) continue;
            if (!isDir && IGNORED_FILES.has(name)) continue;
          }

          const relPath = current.relBase ? `${current.relBase}/${name}` : name;
          const absPath = path.join(current.dir, name);

          if (isDir) {
            if (current.depth < MAX_DEPTH) {
              queue.push({ dir: absPath, relBase: relPath, depth: current.depth + 1 });
            }
            continue;
          }

          const lowerName = name.toLowerCase();
          const lowerRel = relPath.toLowerCase();
          let rank = 0;
          if (lowerName === needle) rank = 4;
          else if (lowerName.startsWith(needle)) rank = 3;
          else if (lowerName.includes(needle)) rank = 2;
          else if (lowerRel.includes(needle)) rank = 1;

          if (rank > 0) {
            let size = 0;
            let modifiedAt = 0;
            try {
              const st = await fs.promises.stat(absPath);
              size = st.size;
              modifiedAt = st.mtimeMs;
            } catch {
              // ignore
            }
            scored.push({
              rank,
              entry: {
                name,
                relPath,
                absPath,
                isDirectory: false,
                size,
                modifiedAt,
              },
            });
            if (scored.length >= MAX_RAW_MATCHES) break;
          }
        }
      }

      scored.sort((a, b) => {
        if (b.rank !== a.rank) return b.rank - a.rank;
        if (a.entry.relPath.length !== b.entry.relPath.length) {
          return a.entry.relPath.length - b.entry.relPath.length;
        }
        return a.entry.relPath.localeCompare(b.entry.relPath, undefined, { sensitivity: 'base' });
      });

      return scored.slice(0, MAX_RETURN).map((s) => s.entry);
    }
  );
  handle('project:list-commands', (_e, projectPath?: string) =>
    listProjectCommands(isKnownProjectPath(projectPath) ? projectPath : undefined)
  );
  handle('project:list-skills', (_e, projectPath?: string) =>
    listProjectSkills(isKnownProjectPath(projectPath) ? projectPath : undefined)
  );
  handle('session:clear', (_e, sessionId: string) => {
    runner.stopSession(sessionId);
    const updated = store.clearSessionMessages(sessionId);
    if (updated) broadcast({ type: 'session-updated', session: updated });
    return updated;
  });
  handle('update:status', () => autoUpdater.getStatus());
  handle('update:check', () => autoUpdater.checkAndStage(true));
  handle('update:restart', () => {
    if (!autoUpdater.launchSwapAndRelaunch()) return false;
    logEvent('auto-update', 'restarting app to apply staged update');
    trayLifecycle.markQuitting();
    void remoteServer?.stop();
    browserBridge.stop();
    discordRpc.disconnect(true);
    autoResume?.stop();
    roadmap?.stop();
    disposeSharedWatchWorker();
    restartResume?.capture();
    runner.stopAll();
    contextInspector.dispose();
    store.saveNow();
    if (dataDirLock.ok) dataDirLock.release();
    app.releaseSingleInstanceLock();
    app.exit(0);
    return true;
  });
  const sessionIds = (raw: unknown): string[] =>
    Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string').slice(0, 500) : [];
  handle('interrupted:list', () => {
    restartResume?.windowReady();
    return restartResume?.state() ?? { chats: [], auto: false };
  });
  handle('interrupted:resume', (_e, ids: unknown) => restartResume?.resume(sessionIds(ids)));
  handle('interrupted:dismiss', (_e, ids: unknown) => restartResume?.dismiss(sessionIds(ids)));
  handle('dots:state', () => dotsService.getState());
  handle('dots:set-layout', (_e, visible: unknown, bounds: unknown, opts: unknown) => {
    const safeOpts =
      opts && typeof opts === 'object'
        ? {
            widgetActive: typeof (opts as Record<string, unknown>).widgetActive === 'boolean'
              ? Boolean((opts as Record<string, unknown>).widgetActive)
              : undefined,
          }
        : undefined;
    return dotsService.setLayout(Boolean(visible), bounds, safeOpts);
  });
  handle('dots:focus', () => dotsService.focus());
  handle('dots:home', () => dotsService.navigateHome());
  handle('dots:reload', () => dotsService.reload());
  handle('dots:recover', (_e, confirmed: unknown) => dotsService.recover(confirmed === true));
  handle('dots:back', () => dotsService.goBack());
  handle('dots:forward', () => dotsService.goForward());
  handle('dots:call-action', (_e, action: unknown) => dotsService.dispatchCallAction(action));
  handle('dots:open-external-app', () => dotsService.openExternalAppWindow());
  handle('dots:avatar-pick', async () => {
    if (!mainWindow) return { status: 'cancelled' };
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose Dot Avatar',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: DOT_AVATAR_EXTENSIONS }],
    });
    return res.canceled || !res.filePaths[0] ? { status: 'cancelled' } : dotAvatar.pick(res.filePaths[0]);
  });
  handle('dots:avatar-commit', () => dotAvatar.commit());
  handle('dots:avatar-load', () => dotAvatar.load());
  handle('dots:avatar-reset', () => dotAvatar.reset());
  handle('diag:focus-probe', (_e, raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const now = Date.now();
    if (now - lastFocusProbeLogAt < 400) return;
    lastFocusProbeLogAt = now;
    const r = raw as Record<string, unknown>;
    const trig = r.trigger === 'focus' || r.trigger === 'vis' || r.trigger === 'vis+focus' ? r.trigger : 'focus';
    const num = (v: unknown, max = 86_400_000) =>
      typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.round(v))) : 0;
    const awayMs = num(r.awayMs);
    const hiddenMs = num(r.hiddenMs);
    const raf1Ms = num(r.raf1Ms, 600_000);
    const raf2Ms = num(r.raf2Ms, 600_000);
    const longTaskCount = num(r.longTaskCount, 999);
    const maxLongTaskMs = num(r.maxLongTaskMs, 600_000);
    const atMs = typeof r.atMs === 'number' && Number.isFinite(r.atMs) ? r.atMs : now;
    const mainDelta =
      lastMainFocusAt > 0 && Math.abs(atMs - lastMainFocusAt) < 10_000
        ? Math.round(atMs - lastMainFocusAt)
        : null;
    const mainBlurMs =
      lastMainBlurAt > 0 && lastMainFocusAt >= lastMainBlurAt
        ? Math.min(86_400_000, Math.round(lastMainFocusAt - lastMainBlurAt))
        : null;
    const restored = lastMainRestoreAt > 0 && Math.abs(atMs - lastMainRestoreAt) < 5_000;
    const max = mainWindow && !mainWindow.isDestroyed() ? mainWindow.isMaximized() : false;
    const ds = dotsService.getState();
    const vid =
      typeof r.videoReadyState === 'number'
        ? ` vid=r:${num(r.videoReadyState, 4)},p:${r.videoPaused ? 1 : 0}`
        : '';
    logEvent(
      'focus-probe',
      `trig=${trig} away=${awayMs}ms hid=${hiddenMs}ms raf1=${raf1Ms}ms raf2=${raf2Ms}ms ` +
        `lt=${longTaskCount} maxLt=${maxLongTaskMs}ms` +
        `${mainDelta !== null ? ` mainDelta=${mainDelta}ms` : ''}` +
        `${mainBlurMs !== null ? ` mainBlur=${mainBlurMs}ms` : ''}` +
        ` rest=${restored ? 1 : 0} max=${max ? 1 : 0}` +
        ` dots=m:${ds.mounted ? 1 : 0},v:${ds.visible ? 1 : 0},c:${ds.callStatus}${vid}`
    );
  });
  handle('app:relaunch', () => {
    logEvent('app:relaunch', 'requested from the app (Relaunch button / Ctrl+Shift+R / command palette)');
    trayLifecycle.markQuitting();
    void remoteServer?.stop();
    browserBridge.stop();
    dotsService.dispose();
    discordRpc.disconnect(true);
    autoResume?.stop();
    roadmap?.stop();
    disposeSharedWatchWorker();
    restartResume?.capture();
    runner.stopAll();
    contextInspector.dispose();
    store.saveNow();
    // app.exit skips will-quit: free both instance locks first, or the new instance sees them held.
    if (dataDirLock.ok) dataDirLock.release();
    app.releaseSingleInstanceLock();
    app.relaunch();
    app.exit(0);
  });
}

app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() === 'webview' && contents.session === electronSession.fromPartition(HTML_PREVIEW_PARTITION)) {
    // HTML preview: other local project pages may open in place; web links go to the system browser.
    const openOutside = (url: string) => {
      const ext = safeExternalUrl(url);
      if (ext) void shell.openExternal(ext);
    };
    contents.setWindowOpenHandler(({ url }) => {
      openOutside(url);
      return { action: 'deny' };
    });
    contents.on('will-navigate', (e, url) => {
      if (htmlPreviewPathOk(url)) return;
      e.preventDefault();
      openOutside(url);
    });
    contents.on('will-redirect', (e, url) => {
      if (!htmlPreviewPathOk(url)) e.preventDefault();
    });
    return;
  }
  if (contents.getType() === 'webview') {
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        void contents.loadURL(url);
      }
      return { action: 'deny' };
    });
    contents.on('will-navigate', (e, url) => {
      if (!/^https?:\/\//i.test(url)) {
        e.preventDefault();
      }
    });
    contents.on('will-redirect', (e, url) => {
      if (!/^https?:\/\//i.test(url)) {
        e.preventDefault();
      }
    });
  }
});

app.whenReady().then(() => {
  modelCatalog.start();
  const runAutoSettleTick = () => {
    for (const s of store.runAutoSettle()) broadcast({ type: 'session-updated', session: s });
  };
  runAutoSettleTick();
  clearExpiredRateLimits();
  logClaudeLimits();
  // One housekeeping timer instead of four. Idle compaction must keep running while hidden (it is timed to
  // the prompt cache); the Gemini usage readout only feeds the UI, so it pauses with the window.
  createHousekeeping(
    [
      { name: 'rate-limits', everyTicks: Math.round(60_000 / HOUSEKEEPING_TICK_MS), run: clearExpiredRateLimits },
      { name: 'auto-settle', everyTicks: Math.round(900_000 / HOUSEKEEPING_TICK_MS), run: runAutoSettleTick },
      // refreshGeminiUsageWhileRunning has its own minimum interval, so ticking it every 15 s is cheap
      { name: 'gemini-usage', everyTicks: 1, run: refreshGeminiUsageWhileRunning, pauseWhenHidden: true },
      // Same for GPT: refreshCodexUsage keeps its own minimum interval.
      { name: 'codex-usage', everyTicks: 1, run: refreshCodexUsage, pauseWhenHidden: true },
      { name: 'claude-limits', everyTicks: Math.round(120_000 / HOUSEKEEPING_TICK_MS), run: logClaudeLimits },
      // Idle compaction: compacts a fork of big idle Claude chats just before their cache expires.
      { name: 'idle-compact', everyTicks: 1, run: () => runner.idleCompactTick() },
      // Lossless main-process LRU eviction for idle, clean, unwatched session message arrays.
      {
        name: 'evict-idle-sessions',
        everyTicks: Math.round(60_000 / HOUSEKEEPING_TICK_MS),
        run: () => {
          const protectedIds = store.collectSubtreeIds(watchedSessionRoots);
          const res = store.evictIdleSessions({ protectedIds });
          if (res.evictedIds.length > 0) {
            logEvent(
              'store:evict',
              `evicted=${res.evictedIds.length} freed=${(res.freedBytes / 1048576).toFixed(1)}MB retained=${res.retainedCount}`
            );
          }
        },
      },
      // Deferred sweep of locked worktree remnants parked in `.claude/worktrees/.trash`.
      createWorktreeTrashSweepTask(
        () => store.getSnapshot().projects.map((p) => p.path),
        {
          onResult: (repoRoot, res) => {
            if (res.removed > 0 || res.remaining > 0) {
              logEvent(
                'worktree:trash-sweep',
                `repo=${repoRoot} removed=${res.removed} remaining=${res.remaining}`
              );
            }
          },
        }
      ),
    ],
    () => windowHidden,
    (name, err) => logEvent('housekeeping', `${name} failed: ${err instanceof Error ? err.message : String(err)}`)
  ).start();
  // Own menu instead of Electron's default, whose Ctrl+W closes the window (and so quits the app),
  // and whose Ctrl+R / Ctrl+Shift+R reload the page. Keeps edit, zoom, full screen and DevTools keys.
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'File',
        submenu: [
          {
            label: 'Quit Chud Code',
            accelerator: 'CmdOrCtrl+Q',
            click: () => trayLifecycle.requestQuit(),
          },
        ],
      },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
          { role: 'toggleDevTools' },
        ],
      },
    ])
  );
  // HTML preview session: no permissions, and local files only from allowed places (projects etc.).
  const previewSess = electronSession.fromPartition(HTML_PREVIEW_PARTITION);
  previewSess.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  previewSess.setPermissionCheckHandler(() => false);
  previewSess.webRequest.onBeforeRequest((details, callback) => {
    if (!/^file:/i.test(details.url)) return callback({});
    const fp = fileUrlToPathSafe(details.url);
    callback({ cancel: !fp || !isAllowedLocalReadPath(fp) });
  });
  // Deny web permissions (camera, mic, geolocation, notifications, etc.) by default in the embedded browser webview
  const browserSess = electronSession.fromPartition('persist:chudbrowser');
  browserSess.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  browserSess.setPermissionCheckHandler(() => false);
  // Dedicated ChatGPT Dots session (persist:chud-dots): origin-restricted audio/speaker/clipboard/notifications only.
  dotsService.configureSession();
  // App window: chat HTML can hold <img src="file://host/..."> (or //host, /\host, which a file://
  // page resolves the same way): never let such a request reach SMB, which sends the NTLM hash.
  // For image/media subresources, also enforce the same local-file access boundary (app assets,
  // thumbnail cache, or canUserOpenPath) so untrusted Markdown cannot probe sensitive files.
  // 'file://*/*' matches every file URL, with or without a host (Chromium normalises them).
  const appAssetRoot = path.resolve(__dirname, '..');
  const thumbsCacheRoot = path.join(store.getDataDir(), 'thumbs');
  electronSession.defaultSession.webRequest.onBeforeRequest({ urls: ['file://*/*'] }, (details, callback) => {
    if (isUnsafeFileUrl(details.url)) {
      logEvent('security', `blocked network file URL ${details.url.slice(0, 200)}`);
      callback({ cancel: true });
      return;
    }
    if (details.resourceType === 'image' || details.resourceType === 'media') {
      const fp = fileUrlToPathSafe(details.url);
      const allowed =
        Boolean(fp) &&
        (isWithinRoot(fp!, appAssetRoot) ||
          isWithinRoot(fp!, thumbsCacheRoot) ||
          canUserOpenPath(fp!));
      if (!allowed) {
        logEvent('security', `blocked disallowed local media URL ${details.url.slice(0, 200)}`);
        callback({ cancel: true });
        return;
      }
    }
    callback({ cancel: false });
  });
  electronSession.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const isAppWin =
      !!mainWindow && !mainWindow.isDestroyed() && wc === mainWindow.webContents;
    const fromAppPage = isAppWin && isAppPageUrl(wc.getURL());
    callback(appPermissionAllowed(permission, (details as { mediaTypes?: string[] }).mediaTypes, fromAppPage));
  });
  // Voice dictation: model files (downloaded once from Hugging Face at a pinned commit) and the
  // onnxruntime-web WASM runtime (copied to dist/ort by the Vite build; node_modules in dev).
  protocol.handle(
    VOICE_SCHEME,
    createVoiceRequestHandler({
      modelsDir: voiceModelsDir,
      ortDirs: [
        path.join(__dirname, '..', 'dist', 'ort'),
        path.join(__dirname, '..', 'node_modules', 'onnxruntime-web', 'dist'),
      ],
      fetchUpstream: (url, init) => net.fetch(url, { headers: init?.headers }),
      log: (msg) => logEvent('voice', msg),
    })
  );
  protocol.handle(
    WALLPAPER_SCHEME,
    createWallpaperRequestHandler(() => {
      const file = store.getSettings().wallpaperPath;
      return file && isWallpaperFile(file) && isAllowedLocalReadPath(file) ? file : null;
    })
  );

  registerIpcHandlers();
  createWindow();
  trayLifecycle.setEnabled(store.getSettings().keepRunningInTray === true);

  // Background services & cache warm-up start once the window has loaded (+1.5 s), so they don't
  // compete with the first paint. Anything the window asks for earlier is simply computed on
  // demand; a send before then starts the browser bridge itself (see CliRunner.ensureBrowserBridge).
  let backgroundStarted = false;
  const startBackgroundServices = () => {
    if (backgroundStarted) return;
    backgroundStarted = true;
    void runner.ensureBrowserBridge();
    discordRpc.start();
    void providerConnections.getStatuses(false).catch(() => {});
    void codexService.getStatus(false).catch(() => {});
    void autoUpdater.checkAndStage(false);
    // No /context prewarm: the renderer asks when the Inspector overview is shown (and the disk
    // cache already serves the last result), so no `claude` child starts at launch.
  };
  let deferredWarmupStarted = false;
  const startDeferredWarmup = () => {
    if (deferredWarmupStarted) return;
    deferredWarmupStarted = true;
    dotsService.prewarm();
    analytics.prewarm();
  };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(startBackgroundServices, 1500);
      // Defer heavy WebContentsView creation and 35 MB usage-cache worker scan past the initial
      // first-conversation-open window; opening Dots or Usage earlier still runs on demand.
      setTimeout(startDeferredWarmup, 4000);
    });
  }
  setTimeout(startBackgroundServices, 10_000); // in case the page never reports finishing
  setTimeout(startDeferredWarmup, 12_000);
  // Only start Remote Control server if explicitly enabled by the user
  if (store.getSettings().remoteControl?.enabled) {
    void remoteServer?.syncConfig();
  }
  void raidenBridge.sync(store.getSettings().raidenControlEnabled === true && store.getSettings().raidenPreferredPermissions === true);
  autoResume?.start();
  roadmap?.start();
  powerMonitor.on('resume', () => autoResume?.rearm());

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  trayLifecycle.markQuitting();
  void raidenBridge.sync(false);
  void remoteServer?.stop();
  browserBridge.stop();
  dotsService.dispose();
  discordRpc.disconnect(true);
  autoResume?.stop();
  roadmap?.stop();
  disposeSharedWatchWorker();
  restartResume?.capture();
  heavyJobs.stop(); // before the chats, so a job they lose hands its turn to nobody
  runner.stopAll();
  contextInspector.dispose();
  store.saveNow();
  autoUpdater.applyPendingOnQuit();
});

app.on('will-quit', () => {
  trayLifecycle.dispose();
  if (dataDirLock.ok) dataDirLock.release();
});

app.on('window-all-closed', () => {
  if (trayLifecycle.shouldKeepAliveOnAllClosed()) return;
  if (process.platform !== 'darwin') app.quit();
});
