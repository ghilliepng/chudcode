import type { DotAvatarImage, DotAvatarPickResult } from './dotAvatar';
import type { VoiceDictationSettings, VoiceModelKey } from './voice';
import type { CodexSkillInfo, CodexStatus } from './codex';
import type { ClaudePlanSnapshot, OpenClaudeResetPageRequest, OpenClaudeResetPageResult } from './claudePlan';
import type { ModelCatalog } from './modelCatalog';
import type {
  GitActionPreviewRequest,
  GitActionPreviewResult,
  GitCreatePrRequest,
  GitCreatePrResult,
  GitPrLookupResult,
  GitPushRequest,
  GitPushResult,
  ProjectGitWorkflowMode,
} from './gitActions';
import type {
  MergePrRequest,
  MergePrResult,
  PreviewMergePrRequest,
  PreviewMergePrResult,
  PullRequestsListRequest,
  PullRequestsListResponse,
  ResolvePrConflictsRequest,
  ResolvePrConflictsResult,
} from './pullRequests';
import type {
  RoadmapAnswerRequest,
  RoadmapHostStatus,
  RoadmapKickoffRequest,
  RoadmapKickoffResult,
  RoadmapPlanStatus,
  RoadmapReadResult,
  RoadmapStartNowRequest,
  RoadmapStartNowResult,
  RoadmapTaskRef,
  RoadmapWriteRequest,
  RoadmapWriteResult,
} from './roadmapIpc';
import type { RoadmapTaskLink } from './roadmapTaskChat';
import type { HeavyJobsStatus } from './heavyJobs';

export type ProviderId = 'claude' | 'antigravity' | 'gemini' | 'ollama' | 'codex';

export type PermissionMode = 'auto' | 'acceptEdits' | 'manual' | 'plan';

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ConfirmationQuestionOption {
  label: string;
  description?: string;
}

export interface ConfirmationQuestion {
  question: string;
  header?: string;
  options: ConfirmationQuestionOption[];
  multiSelect?: boolean;
}

export interface PendingConfirmationRequest {
  id: string;
  sessionId: string;
  provider: ProviderId;
  kind: 'tool' | 'plan' | 'question';
  toolName: string;
  displayName: string;
  title: string;
  description?: string;
  decisionReason?: string;
  command?: string;
  filePath?: string;
  diffPreview?: { oldText?: string; newText?: string };
  inputPreview?: string;
  hasAlwaysOption?: boolean;
  alwaysLabel?: string;
  acpOptions?: { optionId: string; name: string; kind: string }[];
  questions?: ConfirmationQuestion[];
  createdAt: number;
}

export interface ConfirmationDecision {
  requestId: string;
  sessionId: string;
  action: 'allow' | 'allow_always' | 'deny';
  feedback?: string;
  answers?: Record<string, string>;
  acpOptionId?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ToolActivity {
  id: string;
  name: string;
  summary: string;
  inputPreview?: string;
  outputPreview?: string;
  status: 'running' | 'done' | 'error';
  startedAt: number;
  completedAt?: number;
  childSessionId?: string;
}

export interface ChatImageAttachment {
  path?: string;
  dataUrl?: string;
  caption?: string;
}

export interface ChatFileAttachment {
  path: string;
  name: string;
  size?: number;
  isImage?: boolean;
  previewDataUrl?: string;
}

export type ChatContentBlock =
  | { type: 'thinking'; text: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; toolId: string }
  | { type: 'image'; image: ChatImageAttachment };

export interface TurnFileDiff {
  path: string;
  added: number;
  deleted: number;
}

export interface TurnDiffSummary {
  files: TurnFileDiff[];
  totalAdded: number;
  totalDeleted: number;
}

export interface ProjectCommandItem {
  name: string;
  description: string;
  source: 'builtin' | 'project' | 'user';
  content?: string;
}

export interface ProjectSkillItem {
  name: string;
  description: string;
  source: string;
}

export interface ProjectDirEntry {
  name: string;
  relPath: string;
  absPath: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: number;
}

export interface FilePreviewResult {
  ok: boolean;
  path: string;
  name: string;
  ext: string;
  kind: 'markdown' | 'code' | 'image' | 'video' | 'model3d' | 'binary' | 'directory';
  directoryEntries?: Array<{ name: string; path: string; isDirectory: boolean }>;
  directoryTruncated?: boolean;
  content?: string;
  dataUrl?: string;
  fileUrl?: string;
  modelFormat?: 'glb' | 'gltf' | 'fbx' | 'obj' | 'stl';
  modelBase64?: string;
  convertedFromBlend?: boolean;
  size: number;
  lineCount?: number;
  highlightLine?: number;
  /** True when `openPathInExplorer` will open this target in its default app rather than revealing it in Explorer. */
  canOpenInDefaultApp?: boolean;
  error?: string;
}

export interface LaunchExecutableResult {
  ok: boolean;
  path?: string;
  launchedAt?: string;
  error?: string;
}

export type TurnOrigin = 'human' | 'peer' | 'side_event' | 'brief' | 'auto';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  thinking?: string;
  tools?: ToolActivity[];
  images?: ChatImageAttachment[];
  attachments?: ChatFileAttachment[];
  blocks?: ChatContentBlock[];
  turnDiff?: TurnDiffSummary;
  usage?: TokenUsage;
  costUsd?: number;
  timestamp: number;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  provider?: ProviderId;
  model?: string;
  isError?: boolean;
  /** User message Chud Code sent itself after a usage-limit reset. */
  autoResume?: boolean;
  /** Who originated this user turn (omitted or 'human' for normal user-typed messages). */
  origin?: TurnOrigin;
}

export type AutoResumeWindow = 'five_hour' | 'seven_day' | 'unknown';

/** A pending (or in-flight, or abandoned) resume of a session a usage limit stopped. */
export interface AutoResumeState {
  /** When to send the resume message (epoch ms): the limit reset + 60 s. */
  at: number;
  /** 'unknown' = the reset time is a guess, so usage is checked again when due. */
  window: AutoResumeWindow;
  /** Automatic resume messages sent so far. */
  attempts: number;
  /** When the session first hit the limit; due sessions resume in this order. */
  limitedAt: number;
  /** Who had started the interrupted turn (see CliRunner's TurnOrigin). */
  origin?: TurnOrigin;
  /** The session's provider when this was scheduled; switching it (Claude, GPT, ...) cancels the resume. */
  provider?: Session['provider'];
  /** Set while a resume message is in flight. */
  sentAt?: number;
  /** Set after the attempts ran out: nothing more is sent on its own. */
  gaveUp?: boolean;
}

export interface Project {
  id: string;
  name: string;
  /** Optional display-only name set in Chud Code, stored separately from `path`. */
  displayName?: string;
  path: string;
  createdAt: number;
  collapsed?: boolean;
  /**
   * Delivery workflow mode for this project:
   * - 'solo' (default): existing local merge workflow
   * - 'collaborative-pr': branch + GitHub PR review workflow (never direct-merges or pushes default branch)
   */
  gitWorkflowMode?: ProjectGitWorkflowMode;
}

export interface ProjectGroup {
  id: string;
  name: string;
  collapsed?: boolean;
  /** Member project ids (a project belongs to at most one group). */
  projectIds: string[];
}

export interface BackgroundTaskInfo {
  id: string;
  label: string;
  command?: string;
  logPath?: string;
  startedAt: number;
  status: 'running' | 'done' | 'error';
  stateDetail?: string;
  /** The Claude CLI's own task type: "local_bash", "local_agent", "local_workflow", ... */
  taskType?: string;
  /** Agent type of a "local_agent" task ("general-purpose", ...); "main-session" for a backgrounded main session. */
  subagentType?: string;
}

export interface Session {
  id: string;
  projectId: string;
  parentId?: string;
  originToolUseId?: string;
  subagentRole?: string;
  title: string;
  /** Set once the title was renamed by hand (or by a rename tool): re-imports keep it. */
  titleRenamed?: boolean;
  provider: ProviderId;
  model: string;
  effort: EffortLevel;
  /**
   * Claude sessions: ultracode is on (the CLI's standing "run a multi-agent workflow for every
   * substantive task" mode, at any effort level). Per chat: never copied to another chat, a
   * sub-session, a handoff or the last-used defaults.
   */
  ultracode?: boolean;
  /**
   * GPT (Codex) sessions: the reasoning effort exactly as the model lists it in `model/list`
   * (e.g. "ultra", "persistent"), sent on turn/start as is. Unset: the model's default.
   */
  codexEffort?: string;
  /** GPT (Codex) sessions: service tier id for "Fast" (e.g. "priority"); unset = standard speed. */
  codexServiceTier?: string;
  /**
   * GPT (Codex) sessions only: "Full access" for this chat (no approvals, no sandbox). Only the user
   * sets it, from the composer's permission picker. Never copied to another chat, a sub-session, a
   * handoff or the last-used defaults, and cleared when the chat leaves GPT or a normal mode is picked.
   */
  codexFullAccess?: boolean;
  permissionMode: PermissionMode;
  /**
   * The added Claude account this chat runs on (shared/claudeAccounts.ts); unset = this PC's own
   * Claude login. Set when the chat is created and fixed once it has a message.
   */
  claudeAccountId?: string;
  cliSessionId?: string;
  status: 'idle' | 'running' | 'error' | 'rate_limited';
  /** Live human-readable current step/command while this session or subagent is running. */
  stateDetail?: string;
  /** Active background shell/workflow/timer tasks running for this session while the turn waits. */
  activeBackgroundTasks?: BackgroundTaskInfo[];
  messages: ChatMessage[];
  totalUsage: TokenUsage;
  lastContextTokens: number;
  /** When the main Claude chat last called the API (its prompt cache is warm for an hour after this). */
  lastClaudeCallAt?: number;
  totalCostUsd: number;
  contextWindowTokens: number;
  createdAt: number;
  updatedAt: number;
  collapsed?: boolean;
  importedFromClaude?: boolean;
  /** Hidden from the sidebar (archive_session); unarchive_session clears it. */
  archived?: boolean;
  archivedAt?: number;
  /** Working folder for this session's CLI process when it isn't the project folder (e.g. a git worktree). */
  cwd?: string;
  /** Set when Chud Code created a git worktree for this session (start_session use_worktree). */
  worktree?: SessionWorktreeInfo;
  /** Short handle a linked family calls this session by (start_session `name`). */
  linkName?: string;
  /** Session that started this one with start_session (kept after detach_session). */
  startedBy?: string;
  /** Started by the Roadmap dashboard for this task. */
  roadmapTask?: RoadmapTaskLink;
  /**
   * Set when this sub-session was started via `start_session` with `initiation: "task_review"`
   * for an already-authorized roadmap task: enforces read-only review constraints (no file edits,
   * no nested session starts, no permission escalation) while keeping the parent worker active.
   */
  readOnlyReviewTaskId?: string;
  /** True once detach_session moved this side session to top level. */
  detached?: boolean;
  /** First spawn forks this Claude conversation (start_session context "fork" / hand_off_to_session). */
  forkFromCliSessionId?: string;
  /** Auto-resume after a usage-limit reset (see electron/autoResume.ts). */
  autoResume?: AutoResumeState;
  /** A compacted fork prepared while the chat sat idle (see shared/idleCompact.ts). */
  idleFork?: IdleForkInfo;
  /** Total messages in this session (accurate even when `messagesLoaded === false`). */
  messageCount?: number;
  /** Latest non-autoResume user message timestamp (used for session sorting without loading messages). */
  lastUserMessageAt?: number;
  /** Latest message timestamp of any role (used for last-activity sorting without loading messages). */
  lastMessageAt?: number;
  /** Short snippet of the last message (used for remote/unread previews without loading full messages). */
  lastMessagePreview?: {
    id: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    timestamp: number;
    isError?: boolean;
  };
  /** Compact tail excerpt of the last non-empty assistant reply (for summaries without disk reads). */
  lastAssistantPreview?: string;
  /** Normalised attachment paths referenced in this session's messages (for read allowlist checks). */
  attachmentPaths?: string[];
  /** False when this session is a lightweight summary whose messages have not been loaded yet. */
  messagesLoaded?: boolean;
  /**
   * Transient flag set by main when stripping messages from a live `session-updated` for an
   * unwatched background session, so the renderer drops stale cached messages and reloads on open.
   */
  messagesStale?: boolean;
  /**
   * Transient flag set during two-phase cold open when only the recent tail of messages has arrived
   * so the chat renders immediately while the full history and descendants finish hydrating.
   */
  messagesPartial?: boolean;
  /** T3 Code-style Threads sidebar triage & ordering fields. */
  pinnedAt?: number | null;
  pinOrderKey?: string | null;
  activeOrderKey?: string | null;
  activeOrderAt?: number | null;
  settledOverride?: 'settled' | 'unsettled' | null;
  settledAt?: number | null;
  unsettledAt?: number | null;
  snoozedAt?: number | null;
  snoozedUntil?: number | null;
  lastVisitedAt?: number | null;
  lastRunStartedAt?: number | null;
  lastRunCompletedAt?: number | null;
}

export type SessionTriagePatch = Partial<
  Pick<
    Session,
    | 'pinnedAt'
    | 'pinOrderKey'
    | 'activeOrderKey'
    | 'activeOrderAt'
    | 'settledOverride'
    | 'settledAt'
    | 'unsettledAt'
    | 'snoozedAt'
    | 'snoozedUntil'
    | 'lastVisitedAt'
    | 'archived'
    | 'archivedAt'
  >
>;

/** A fork of a Claude chat, compacted while its cache was warm; the chat switches to it after the cache expires. */
export interface IdleForkInfo {
  /** The compacted fork's CLI session id. */
  cliSessionId: string;
  /** What it was forked from: it is stale once the chat no longer matches these. */
  baseCliSessionId: string;
  baseLastCallAt: number;
  baseMessageCount: number;
  preparedAt: number;
  /** Context left after the compaction (0 = not reported). */
  postTokens: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Test mode for idle compaction: shorter times and a lower minimum size. */
export interface IdleCompactTestSettings {
  enabled: boolean;
  idleMinutes: number;
  switchMinutes: number;
  minTokens: number;
}

/** One idle compaction's outcome, numbers only. */
export interface IdleCompactResult {
  at: number;
  sessionId: string;
  title?: string;
  ok: boolean;
  error?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Context before / after (0 = unknown). */
  preTokens: number;
  postTokens: number;
}

export interface IdleCompactStatus {
  /** Set when a compaction missed the cache: idle compaction stays off until turned back on. */
  disabledAt?: number;
  disabledReason?: string;
  last?: IdleCompactResult;
  /** Settings patch from the renderer only: turn idle compaction back on. Never stored. */
  reenable?: boolean;
}

export interface SessionWorktreeInfo {
  path: string;
  branch: string;
  /** Branch or commit the worktree was cut from. */
  baseRef: string;
  /** Main repository root (where `.claude/worktrees` lives). */
  repoRoot: string;
}

/** A session-management action waiting for the user's approve/deny (set_session_model etc.). */
export interface SessionApprovalRequest {
  id: string;
  kind:
    | 'set_model'
    | 'set_effort'
    | 'set_permission_mode'
    | 'archive'
    | 'unarchive'
    | 'delete'
    | 'clear'
    | 'stop'
    | 'offer'
    | 'proposal';
  /** Session whose Claude asked (the caller). */
  fromSessionId: string;
  fromTitle: string;
  /** Session(s) the action targets. */
  targetSessionIds: string[];
  targetTitles: string[];
  title: string;
  detail?: string;
  /** Current -> requested value, when the action changes one. */
  currentValue?: string;
  requestedValue?: string;
  reason?: string;
  approveLabel: string;
  denyLabel: string;
  createdAt: number;
}

export interface UsageLedgerEntry {
  id: string;
  timestamp: number;
  provider: ProviderId;
  model: string;
  projectId?: string;
  sessionId?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  source: 'live' | 'claude-import';
}

export interface ProviderBudgetConfig {
  provider: ProviderId;
  label: string;
  planName: string;
  monthlyFeeUsd: number;
  budgetCapUsd: number;
  sessionCapUsd?: number;
  subModelCapUsd?: number;
  windowType: 'weekly' | 'monthly';
  resetDayOfWeek: number; // 0 = Sunday .. 6 = Saturday
  resetHourLocal: number; // 0..23
  resetDayOfMonth: number; // 1..28
  rateLimitUntil?: number;
  rateLimitMessage?: string;
}

export interface ModelPriceEntry {
  id: string;
  label: string;
  provider: ProviderId;
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
  cacheWritePerM: number;
  contextWindow: number;
}

export type ThemePresetId =
  | 'midnight-cockpit'
  | 'tokyo-neon'
  | 'amber-flightdeck'
  | 'sakura-dusk'
  | 'emerald-terminal'
  | 'custom'
  /** Colours generated from the custom wallpaper (AppSettings.wallpaperTheme). */
  | 'wallpaper';

export type BackdropStyle = 'none' | 'aurora-mesh' | 'cyber-grid' | 'sunset-horizon' | 'image';

export interface CustomThemeColors {
  accent: string;
  accentSecondary: string;
  bgBase: string;
  sidebarBg: string;
  surfaceBg: string;
  textPrimary: string;
}

export type DiscordRpcActivityState =
  | 'idle'
  | 'thinking'
  | 'coding'
  | 'running'
  | 'reading'
  | 'subagents';

export interface DiscordRpcSettings {
  enabled: boolean;
  showProjectName: boolean;
  showModel: boolean;
  showLiveActivity: boolean;
  showTokens: boolean;
}

export interface DiscordRpcStatus {
  enabled: boolean;
  connected: boolean;
  state: 'disabled' | 'waiting' | 'connected';
  message: string;
  preview: {
    activityState: DiscordRpcActivityState;
    details: string;
    state: string;
    largeImage: string;
    largeText: string;
  };
}

export type RemoteControlMode = 'lan' | 'tunnel';

export type RemoteTunnelProvider = 'auto' | 'cloudflared' | 'tailscale';

export interface ChudConnectSettings {
  serverUrl: string;
  authToken?: string;
  userEmail?: string;
  displayName?: string;
  totpEnabled?: boolean;
  machineId?: string;
  machineName?: string;
}

export interface ChudConnectAuthRequest {
  serverUrl: string;
  email: string;
  password: string;
  displayName?: string;
  machineName?: string;
  inviteCode?: string;
}

export interface ChudConnectAuthResponse {
  ok: boolean;
  error?: string;
  requiresTwoFactor?: boolean;
  challengeToken?: string;
  status?: RemoteControlStatus;
}

export interface ChudConnectTwoFactorSetupResponse {
  ok: boolean;
  error?: string;
  secret?: string;
  otpauthUri?: string;
  qrDataUrl?: string;
}

export interface ChudConnectTwoFactorEnableResponse {
  ok: boolean;
  error?: string;
  recoveryCodes?: string[];
  status?: RemoteControlStatus;
}

export interface ChudConnectStatus {
  signedIn: boolean;
  serverUrl: string;
  userEmail?: string;
  displayName?: string;
  totpEnabled?: boolean;
  machineId?: string;
  machineName?: string;
  synced: boolean;
  lastSyncedAt?: number;
  error?: string;
}

export interface RemoteControlSettings {
  enabled: boolean;
  mode: RemoteControlMode;
  tunnelProvider: RemoteTunnelProvider;
  port: number;
  token: string;
  connect?: ChudConnectSettings;
  /** Stable id phones use to look up their end-to-end key for this PC. */
  pcId?: string;
  /** Phones paired for end-to-end encryption. Each key is OS-encrypted (DPAPI) when available. */
  pairedDevices?: RemotePairedDevice[];
}

export interface RemotePairedDevice {
  id: string;
  label: string;
  key: string;
  createdAt: number;
  lastSeenAt?: number;
}

export interface RemotePairedDeviceInfo {
  id: string;
  label: string;
  createdAt: number;
  lastSeenAt?: number;
}

export interface RemotePairRequestInfo {
  pairId: string;
  deviceLabel: string;
  code: string;
  createdAt: number;
  expiresAt: number;
}

export interface RemoteClientInfo {
  id: string;
  deviceId?: string;
  deviceLabel: string;
  ip: string;
  connectedAt: number;
}

export interface RemoteControlStatus {
  enabled: boolean;
  running: boolean;
  mode: RemoteControlMode;
  tunnelProvider: RemoteTunnelProvider;
  port: number;
  localUrl: string | null;
  lanUrl: string | null;
  tunnelUrl: string | null;
  activeUrl: string | null;
  pairingUrl: string | null;
  qrDataUrl: string | null;
  token: string;
  tunnelState: 'off' | 'starting' | 'connected' | 'missing_binary' | 'error';
  tunnelMessage?: string;
  detectedTools: {
    cloudflared: string | null;
    tailscale: string | null;
  };
  clients: RemoteClientInfo[];
  pairedDevices: RemotePairedDeviceInfo[];
  pairRequests: RemotePairRequestInfo[];
  connect?: ChudConnectStatus;
  error?: string;
}

/** One added Claude account: a Claude Code config folder with its own login. Holds no credential. */
export interface ClaudeAccountProfile {
  id: string;
  label: string;
  /** CLAUDE_CONFIG_DIR of every Claude process this account runs. */
  configDir: string;
  /** Chud Code created the folder (false: the user picked an existing one). */
  managed: boolean;
  createdAt: number;
  /** Who was signed in when first checked, and a different login seen later that needs confirming. */
  email?: string;
  pendingEmail?: string;
  /** Removed while chats still belonged to it: they stay bound and can't run until it is restored. */
  removedAt?: number;
}

/** An account as Settings and the composer show it. `id` is "main" for this PC's own login. */
export interface ClaudeAccountView {
  id: string;
  label: string;
  main: boolean;
  isDefault: boolean;
  configDir: string;
  state: 'unknown' | 'signed_in' | 'signed_out' | 'error';
  email?: string;
  orgName?: string;
  plan?: string;
  authMethod?: string;
  error?: string;
  /** Chats bound to this account (0 for this PC's login, which needs no binding). */
  chats: number;
  removed?: boolean;
  /** Same login as another entry, so both share one limit. */
  sameLoginAs?: string;
  loginChanged?: { from: string; to: string };
}

export type ClaudeAccountAction =
  | { type: 'add'; label: string; existingFolder?: boolean }
  | { type: 'rename'; id: string; label: string }
  | { type: 'login' | 'logout' | 'remove' | 'restore' | 'set-default' | 'confirm-login'; id: string };

export interface ClaudeAccountResult {
  ok: boolean;
  error?: string;
  accounts: ClaudeAccountView[];
}

export interface AppSettings {
  themePreset: ThemePresetId;
  /** The user's own palette. Kept as it is while a preset or the wallpaper theme is active. */
  customTheme: CustomThemeColors;
  /** Last palette generated from a wallpaper, and which file it came from. */
  wallpaperTheme?: { source: string; colors: CustomThemeColors };
  backdropStyle: BackdropStyle;
  wallpaperPath?: string;
  wallpaperOpacity: number;
  showWhiplashClip?: boolean;
  lastUsedProvider?: ProviderId;
  lastUsedModel?: string;
  lastUsedEffort?: EffortLevel;
  /** Last GPT effort / Fast tier picked: new GPT chats start with them. */
  lastUsedCodexEffort?: string;
  /** Last GPT effort level picked other than "persistent": shown dimmed while Persistent is on, restored when it is turned off. */
  lastCodexEffortLevel?: string;
  lastUsedCodexServiceTier?: string;
  lastUsedPermissionMode?: PermissionMode;
  autoHandoffOnRateLimit?: boolean;
  autoHandoffFallbackProvider?: ProviderId;
  /** Continue a Claude session by itself once its usage limit resets (default on). */
  autoResumeAfterLimit?: boolean;
  /** Auto-resume also waits out the weekly limit (default off). */
  autoResumeWeeklyLimit?: boolean;
  /** Claude processes report themselves as "chud-code" (see shared/claudeAppLabel.ts; default on). */
  claudeAppLabel?: boolean;
  /** Sub-sessions started by start_session skip bundled skills and claude.ai connectors (shared/leanChild.ts; default on). */
  leanSubSessions?: boolean;
  /** In-app cards when a chat finishes while another chat is open (src/components/FinishedToasts.tsx; default on). */
  finishedToasts?: boolean;
  /** Builds and in-game tests take turns, one at a time across the PC (shared/heavyJobs.ts; default off). */
  gamingMode?: boolean;
  /** Script or program names that count as heavy besides the built-in ones. */
  heavyCommandNames?: string[];
  /** Voice dictation in the composer (shared/voice.ts). */
  voiceDictation?: VoiceDictationSettings;
  /**
   * Claude Code MCP servers (by name) given to Gemini (Antigravity) sessions too. A name with no
   * entry is shared unless its config looks like it holds a credential (electron/claudeMcpServers.ts).
   */
  geminiMcpShare?: Record<string, boolean>;
  /**
   * Start command-based stdio MCP servers lazily on first tool call instead of eagerly on session
   * start (electron/onDemandMcp.ts; default true).
   */
  onDemandMcpServers?: boolean;
  /**
   * Per-server eager startup override (server name → true = start with every session, e.g. for
   * watcher or port-opening servers). Only applies when `onDemandMcpServers` is enabled.
   */
  mcpEagerServers?: Record<string, boolean>;
  /** Folder the New project dialog last created a project in. */
  lastNewProjectParent?: string;
  /** Sidebar folders that group projects ("Game dev", "Software", ...). Order = display order. */
  projectGroups?: ProjectGroup[];
  /** Sidebar layout mode: 'threads' (t3code inbox view, default) or 'projects' (classic folder tree). */
  sidebarMode?: 'threads' | 'projects';
  /** Show compact Git actions row in the floating Environment / thread details card (default true). */
  showGitActions?: boolean;
  /** In Threads mode, collapse running unpinned threads into the Working shelf until they finish or need input (default true). */
  workingShelfEnabled?: boolean;
  /** Auto-settle inactive threads after N days (default 7; null = disabled). */
  autoSettleAfterDays?: number | null;
  /** Selected project ids scoping the Threads sidebar (empty = All projects). */
  sidebarProjectScopeIds?: string[];
  /** Auto-check GitHub Releases for app updates on launch (automatically skipped in source checkouts; default on). */
  autoUpdate?: boolean;
  /** Auto-compact context threshold percentage: null/undefined = CLI default, 0 = off, 20-95 = custom % */
  autoCompactPct?: number | null;
  /** Idle compaction test mode (off by default). */
  idleCompactTest?: IdleCompactTestSettings;
  /** Idle compaction's last result and whether it switched itself off (main process owns it). */
  idleCompactStatus?: IdleCompactStatus;
  discordRpc?: DiscordRpcSettings;
  remoteControl?: RemoteControlSettings;
  /** Opt-in, same-PC ChatGPT Dot control capability (legacy key name, kept so existing consent stays valid); disabled unless explicitly enabled. */
  raidenControlEnabled?: boolean;
  /** Owner-selected permission defaults only for threads newly created through local control (legacy key name). */
  raidenPreferredPermissions?: boolean;
  /** Separate explicit owner opt-in allowing the authenticated ChatGPT Dot local bridge to start specific existing dashboard roadmap tasks via the normal start path (default off). */
  raidenRoadmapTaskStartEnabled?: boolean;
  ollamaBaseUrl?: string;
  /** Local Qwen backend: 'ollama' (default) or an OpenAI-compatible server such as Unsloth Studio. */
  localQwenBackend?: 'ollama' | 'openai';
  /** OpenAI-compatible base URL including /v1 (default http://127.0.0.1:8888/v1). */
  openaiBaseUrl?: string;
  /** File holding the API key (never the key itself). */
  openaiKeyFile?: string;
  /** Name of an environment variable holding the API key; wins over the file when set. */
  openaiKeyEnv?: string;
  /** Added Claude accounts and the one new chats start on (main process owns both; see electron/claudeAccounts.ts). */
  claudeAccounts?: ClaudeAccountProfile[];
  defaultClaudeAccountId?: string;
  customCliPaths: Partial<Record<ProviderId, string>>;
  budgets: Record<ProviderId, ProviderBudgetConfig>;
  pricing: Record<string, ModelPriceEntry>;
  /** Opt-in (Windows only, default off): closing the main window hides Chud Code to the system tray instead of quitting. */
  keepRunningInTray?: boolean;
}

export interface AppStateSnapshot {
  projects: Project[];
  sessions: Session[];
  ledger: UsageLedgerEntry[];
  settings: AppSettings;
}

export type ProviderSetupAction = 'install' | 'login';

export type ProviderConnectionState = 'connected' | 'signed_out' | 'not_installed' | 'unverified' | 'checking';

/** Whether a provider has an account connected here (electron/providerConnections.ts). Never holds account details. */
export interface ProviderConnection {
  state: ProviderConnectionState;
  /** When the state was found (ms). */
  checkedAt: number;
  /** Last time it was seen connected (ms); absent once signed out. */
  lastConnectedAt?: number;
  /** Why the sign-in couldn't be checked. */
  message?: string;
  /**
   * Claude only: true when `state === 'connected'` comes from an added Claude profile while this
   * PC's own (`~/.claude`) login is not signed in. Default-account-only surfaces (roadmap workers,
   * main-login limits and burndown) check `isPrimaryProviderOffered` / `isPrimaryProviderConfirmed`.
   */
  viaAddedProfile?: boolean;
}

export interface ProviderStatus {
  provider: ProviderId;
  label: string;
  /** The CLI was found. Says nothing about an account: see `connection` and shared/providerAvailability.ts. */
  available: boolean;
  path?: string;
  version?: string;
  installHint: string;
  /** Local Qwen only: whether an API key was found for the OpenAI-compatible backend (never the key). */
  keyFound?: boolean;
  connection?: ProviderConnection;
}

export interface GitWorktreeInfo {
  path: string;
  branch: string;
  head: string;
  isCurrent: boolean;
}

export interface GitChangedFile {
  status: string;
  path: string;
  staged: boolean;
}

export interface GitCommitInfo {
  hash: string;
  subject: string;
  relativeTime: string;
}

export interface GitInfo {
  isRepo: boolean;
  branch: string;
  headShort: string;
  headFull?: string;
  cwd?: string;
  isWorktree?: boolean;
  worktreeName?: string;
  upstream?: string;
  remoteName?: string;
  remoteUrl?: string;
  defaultBranch?: string;
  isProtectedBranch?: boolean;
  hasRemote?: boolean;
  commitsAheadOfBase?: number;
  ahead?: number;
  behind?: number;
  worktrees: GitWorktreeInfo[];
  changedFiles: GitChangedFile[];
  recentCommits: GitCommitInfo[];
}

export interface ConnectorInfo {
  name: string;
  source: ProviderId;
  transport: string;
}

export interface ContextCategoryRow {
  id:
    | 'messages'
    | 'system_tools'
    | 'mcp_tools'
    | 'system_prompt'
    | 'memory_files'
    | 'skills'
    | 'mcp_instructions'
    | 'custom_agents'
    | 'autocompact_buffer'
    | 'free_space'
    | 'mcp_tools_deferred'
    | 'system_tools_deferred'
    | 'other';
  label: string;
  tokens: number;
  pct: number | null;
  group: 'active' | 'reserve' | 'deferred';
  expandableGroup?: 'mcp_tools' | 'memory_files' | 'skills' | 'custom_agents';
}

export interface ContextDetailItem {
  name: string;
  detail?: string;
  tokens: number;
}

export interface SessionContextBreakdown {
  source: 'claude-cli' | 'estimated';
  model: string;
  usedTokens: number;
  maxTokens: number;
  usedPct: number;
  untilAutoCompactTokens: number;
  categories: ContextCategoryRow[];
  details: {
    mcpTools: ContextDetailItem[];
    memoryFiles: ContextDetailItem[];
    skills: ContextDetailItem[];
    customAgents: ContextDetailItem[];
  };
}

export type AutoUpdateStateKind =
  | 'idle'
  | 'disabled'
  | 'checking'
  | 'up-to-date'
  | 'downloading'
  | 'ready'
  | 'runtime-update-required'
  | 'error';

export interface AutoUpdateStatus {
  state: AutoUpdateStateKind;
  currentCommit?: string;
  targetVersion?: string;
  targetCommit?: string;
  notes?: string;
  releasesUrl?: string;
  reason?: string;
  error?: string;
}

/** A main chat that was working (itself, or through its sub-sessions) when Chud Code last closed. */
export interface InterruptedChat {
  sessionId: string;
  title: string;
  projectId: string;
  /** Titles of its sub-sessions that were cut off. */
  subSessions: string[];
  /** Its resume message is on its way. */
  resuming: boolean;
  /** Why it could not be resumed. */
  error?: string;
}

export interface InterruptedChats {
  chats: InterruptedChat[];
  /** They resume on their own in a few seconds unless the user cancels. */
  auto: boolean;
}

export interface StreamEventPayload {
  type:
    | 'state-sync'
    | 'project-updated'
    | 'session-updated'
    | 'session-created'
    | 'ledger-added'
    | 'provider-rate-limited'
    | 'provider-rate-limit-cleared'
    | 'run-finished'
    | 'browser-open'
    | 'browser-activity'
    | 'usage-updated'
    | 'context-updated'
    | 'confirmation-requested'
    | 'confirmation-resolved'
    | 'remote-status-changed'
    | 'session-approval-requested'
    | 'session-approval-resolved'
    | 'idle-compact-status'
    | 'main-focus-session'
    | 'codex-status'
    | 'provider-status'
    | 'auto-update-status'
    | 'interrupted-chats'
    | 'roadmap-changed'
    | 'roadmap-plan-status'
    | 'dots-state'
    | 'heavy-jobs'
    | 'claude-accounts-changed';
  session?: Session;
  project?: Project;
  /** 'interrupted-chats': what the last close cut off and has not been resumed yet. */
  interruptedChats?: InterruptedChats;
  /** 'roadmap-plan-status': the tasks waiting for a PM chat to update the plan. */
  roadmapPlan?: RoadmapPlanStatus[];
  idleCompactStatus?: IdleCompactStatus;
  /** 'claude-accounts-changed' (app windows only, never a paired phone). */
  claudeAccounts?: ClaudeAccountProfile[];
  defaultClaudeAccountId?: string;
  /** 'provider-rate-limited': the added Claude account that hit its limit (unset = this PC's login). */
  claudeAccountId?: string;
  autoUpdateStatus?: AutoUpdateStatus;
  dotsState?: DotsState;
  entry?: UsageLedgerEntry;
  provider?: ProviderId;
  rateLimitMessage?: string;
  rateLimitUntil?: number;
  sessionId?: string;
  projectId?: string;
  projectPath?: string;
  browserUrl?: string;
  browserAction?: string;
  usageSummary?: UsageAnalyticsResponse;
  contextBreakdown?: SessionContextBreakdown;
  confirmation?: PendingConfirmationRequest;
  confirmationRequestId?: string;
  remoteStatus?: RemoteControlStatus;
  sessionApproval?: SessionApprovalRequest;
  sessionApprovalId?: string;
  /** 'codex-status': Codex CLI path, version, sign-in, models and rate limits. */
  codexStatus?: CodexStatus;
  /** 'heavy-jobs': Gaming Mode's queue (app windows only). */
  heavyStatus?: HeavyJobsStatus;
  /** 'provider-status': every provider's CLI and connection, after one of them changed. */
  providerStatuses?: ProviderStatus[];
}

export interface SendMessageRequest {
  sessionId: string;
  prompt: string;
  attachments?: ChatFileAttachment[];
  provider?: ProviderId;
  model?: string;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
}

export interface CreateSessionRequest {
  projectId: string;
  parentId?: string;
  title?: string;
  provider: ProviderId;
  model: string;
  effort?: EffortLevel;
  /** Claude sessions: start with ultracode on (see Session.ultracode). */
  ultracode?: boolean;
  /** GPT sessions: the model's own effort id and Fast tier (see Session.codexEffort). */
  codexEffort?: string;
  codexServiceTier?: string;
  permissionMode?: PermissionMode;
  subagentRole?: string;
  /** Claude account to bind to: an account id, or null for this PC's login. Unset: the parent's, else the default. */
  claudeAccountId?: string | null;
}

/** Fields the composer (and session tools) change on a session. */
export type SessionConfigPatch = Partial<
  Pick<
    Session,
    'provider' | 'model' | 'effort' | 'ultracode' | 'permissionMode' | 'collapsed' | 'codexEffort' | 'codexServiceTier' | 'codexFullAccess'
  >
>;

export interface HandoffRequest {
  fromSessionId: string;
  targetProvider: ProviderId;
  targetModel: string;
  asSubsession: boolean;
  extraNotes?: string;
}

export type ImportSourceProvider = 'claude' | 'codex' | 'antigravity' | 'gemini';

export interface ClaudeImportProjectPreview {
  dirKeys: string[];
  name: string;
  cwd: string;
  sessionCount: number;
  subsessionCount: number;
  worktreeCount: number;
  isScratch?: boolean;
  lastModified: number;
  /** Per-provider counts across Claude Code, GPT (Codex), Antigravity (Gemini), and Gemini CLI. */
  bySource?: Partial<Record<ImportSourceProvider, { sessions: number; subsessions: number }>>;
}

export interface ClaudeImportPreview {
  projects: ClaudeImportProjectPreview[];
  scannedDir: string;
  scannedDirs?: Partial<Record<ImportSourceProvider, string>>;
  sourceTotals?: Partial<Record<ImportSourceProvider, number>>;
}

export interface ImportClaudeChatsResult {
  importedProjects: number;
  importedSessions: number;
  importedSubsessions: number;
  importedLedgerEntries: number;
  byProvider?: Partial<Record<ImportSourceProvider, number>>;
}

export type UsageTimeframe = '24h' | '7d' | '30d' | '90d';

export interface UsageAnalyticsRequest {
  timeframe: UsageTimeframe;
  providerFilter: 'all' | ProviderId;
  projectFilter: 'all' | string;
  /** Skip the cached summary and rescan transcripts that changed. */
  forceRefresh?: boolean;
  /** Re-read every transcript from scratch (ignores the per-file cache). Slow; rarely needed. */
  rebuildCache?: boolean;
}

export interface UsageProviderSummary {
  provider: ProviderId;
  label: string;
  sessions: number;
  costUsd: number;
  tokens: number;
  costSharePct: number;
  tokenSharePct: number;
}

export interface UsageTimeBucket {
  key: string;
  label: string;
  timestamp: number;
  sessions: number;
  totalCostUsd: number;
  totalTokens: number;
  byProviderCost: Record<ProviderId, number>;
  byProviderTokens: Record<ProviderId, number>;
}

export interface UsageModelBreakdown {
  model: string;
  provider: ProviderId;
  costUsd: number;
  tokens: number;
  costSharePct: number;
  tokenSharePct: number;
  priced: boolean;
}

export interface UsageLimitBar {
  id: string;
  provider: ProviderId;
  label: string;
  pctLeft: number; // 0..100
  paceLeftPct: number; // expected % left at current point in window (for vertical marker)
  usedUsd: number;
  capUsd: number;
  usedTokens: number;
  /** GPT (Codex) bars: length of the rate-limit window in minutes (300 = 5 hours, 10080 = weekly). */
  windowMins?: number;
  resetInMs: number;
  /** Absolute epoch ms when this window resets (enables live countdowns & auto-refresh while idle). */
  resetAt?: number;
  rateLimitMessage?: string;
  /**
   * Claude bars with no reading from Claude behind them: pctLeft is only local spend against a fixed
   * dollar cap that fits no particular plan, so don't show it as quota.
   */
  estimated?: boolean;
  /**
   * Real provider reading older than the live freshness window whose reset boundary hasn't passed yet.
   * Shown with a stale/cached label rather than wiped to blank while live polling can't answer.
   */
  stale?: boolean;
  /** Epoch ms of the provider reading behind this bar (absent = never checked). */
  checkedAt?: number;
  /** Where the reading behind checkedAt came from. */
  checkedSource?: 'agy' | 'manual' | 'codex' | 'claude_usage' | 'claude_event' | 'claude_log';
}

export interface ClaudeLimitWindow {
  id: string; // 'five_hour' | 'seven_day' | 'thirty_day' | 'seven_day_fable' (whichever the API exposes)
  label: string;
  leftPct: number; // 0..100
  usedPct: number; // 0..100
  resetsAt?: string; // ISO timestamp
  /** Epoch ms when this specific window was last observed (falls back to snapshot fetchedAt). */
  observedAt?: number;
  /** Where this specific window reading came from. */
  source?: 'usage' | 'event' | 'log';
}

export interface ClaudeUsageSnapshot {
  ok: true;
  /** 'cached' = Claude Code can't answer now; this is its last reading, from `fetchedAt`. */
  source: 'live' | 'cached';
  fetchedAt: string; // ISO timestamp
  limits: ClaudeLimitWindow[];
}

export interface UsageAnalyticsResponse {
  timeframe: UsageTimeframe;
  availableProjects: { key: string; name: string }[];
  totals: {
    sessions: number;
    costUsd: number;
    processedTokens: number;
    cachedInput: number;
    uncachedInput: number;
    cacheWrite: number;
    output: number;
    cacheSavingsUsd: number;
    costByType: {
      input: number;
      cacheRead: number;
      cacheWrite: number;
      output: number;
    };
  };
  providers: UsageProviderSummary[];
  series: UsageTimeBucket[];
  models: UsageModelBreakdown[];
  limits: UsageLimitBar[];
  /** Local Antigravity cost (USD) recorded since each requested mark; feeds Gemini calibration. */
  agyUsedSince?: { at: number; usedUsd: number }[];
  /**
   * [timestamp ms, tokens] of each GPT (Codex) turn in the last week, from the Codex rollout files. Main-process
   * only: the usage service sums them per GPT limit window and removes the field before the summary is cached or sent.
   */
  codexTokenEvents?: [number, number][];
}

/** Values read from `/usage` in the user's own interactive agy window. */
export interface GeminiManualUsageInput {
  fiveHourPctLeft: number;
  fiveHourResetMs: number;
  weeklyPctLeft: number;
  weeklyResetMs: number;
  thirdPartyFiveHourPctLeft?: number;
  thirdPartyWeeklyPctLeft?: number;
}

/** A Claude Code MCP server as Settings lists it (no args or env values: those can hold secrets). */
export interface ClaudeMcpServerInfo {
  name: string;
  /** File name of the program it runs. */
  command: string;
  /** Its config looks like it holds a key or token, so it isn't shared unless switched on. */
  looksSecret: boolean;
  /** Gemini sessions get it. */
  shared: boolean;
}

export type DotsCallAction = 'start' | 'toggle-mute' | 'end';

export type DotsCallStatus = 'idle' | 'active' | 'unknown';

export interface DotsBridgeControls {
  canStart: boolean;
  canMute: boolean;
  canEnd: boolean;
}

export interface DotsBridgeActionResult {
  ok: boolean;
  action: DotsCallAction;
  reason?: string;
  message: string;
  fallbackToOfficial?: boolean;
  clickToDomMs?: number;
  bridgeTotalMs?: number;
  state: DotsState;
}

export interface DotsState {
  mounted: boolean;
  visible: boolean;
  loading: boolean;
  /** True while the official /dots SPA is still mounting its real call controls after initial load. */
  hydrating?: boolean;
  audible: boolean;
  onDotsPage: boolean;
  /** The signed-in user's own Dot name read from the official view; '' while unknown. */
  dotName: string;
  callStatus: DotsCallStatus;
  /**
   * A confirmed call whose mute and hang-up controls have been missing for several seconds. With callStatus
   * 'unknown' the call can no longer be confirmed either: it may still be live, and must not be shown as ended.
   */
  callControlsLost?: boolean;
  muted: boolean;
  timerText: string;
  /** Epoch ms anchored only when an active call is verified (reconciled with official timer); kept while callControlsLost. */
  callStartedAt?: number;
  controls: DotsBridgeControls;
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  embedFailed: boolean;
  errorMessage?: string;
  /** Loading or waiting for call controls has gone on for far too long, so a way out has to be offered. */
  connectStalled?: boolean;
}

/**
 * controls-back: a fresh check found usable controls, nothing was reloaded. confirm: only rebuilding the Dot view
 * is left and a call could still be on, so the user has to agree first. reset: the Dot view was rebuilt.
 */
export interface DotsRecoverResult {
  outcome: 'controls-back' | 'confirm' | 'reset' | 'busy' | 'failed';
  state: DotsState;
}

export interface DotsFallbackResult {
  ok: boolean;
  mode: 'focused' | 'app-window' | 'default-browser';
  browser?: 'Chrome' | 'Edge';
  error?: string;
}

export interface FocusProbePayload {
  trigger: 'focus' | 'vis' | 'vis+focus';
  awayMs: number;
  hiddenMs: number;
  raf1Ms: number;
  raf2Ms: number;
  longTaskCount: number;
  maxLongTaskMs: number;
  videoReadyState?: number;
  videoPaused?: boolean;
  atMs: number;
}

export interface CommandDeckAPI {
  getInitialState: () => Promise<AppStateSnapshot>;
  getProviderStatuses: (force?: boolean) => Promise<ProviderStatus[]>;
  openProviderSetup: (
    provider: ProviderId,
    action: ProviderSetupAction
  ) => Promise<{ ok: boolean; error?: string; openedExternal?: boolean }>;
  getOllamaModels: () => Promise<string[]>;
  getConnectors: (projectPath?: string) => Promise<ConnectorInfo[]>;
  getGitInfo: (projectPath: string) => Promise<GitInfo>;
  getGitDiff: (projectPath: string, filePath?: string) => Promise<string>;
  gitCommit: (projectPath: string, message: string) => Promise<{ ok: boolean; output: string }>;
  getGitPrStatus: (cwd: string) => Promise<GitPrLookupResult>;
  previewGitAction: (req: GitActionPreviewRequest) => Promise<GitActionPreviewResult>;
  gitPushBranch: (req: GitPushRequest) => Promise<GitPushResult>;
  gitCreatePullRequest: (req: GitCreatePrRequest) => Promise<GitCreatePrResult>;
  roadmapRefreshTaskPr: (ref: RoadmapTaskRef) => Promise<{ ok: boolean; pr?: GitPrLookupResult['pr']; phase?: string; error?: string }>;
  pullRequestsList: (req?: PullRequestsListRequest) => Promise<PullRequestsListResponse>;
  pullRequestsResolveConflicts: (req: ResolvePrConflictsRequest) => Promise<ResolvePrConflictsResult>;
  pullRequestsPreviewMerge: (req: PreviewMergePrRequest) => Promise<PreviewMergePrResult>;
  pullRequestsMerge: (req: MergePrRequest) => Promise<MergePrResult>;
  pickFolder: () => Promise<string | null>;
  pickFiles: () => Promise<ChatFileAttachment[]>;
  inspectFiles: (filePaths: string[]) => Promise<ChatFileAttachment[]>;
  savePastedFile: (name: string, base64Data: string) => Promise<ChatFileAttachment | null>;
  getPathForFile: (file: File) => string;
  pickWallpaper: () => Promise<{ path: string; dataUrl: string } | null>;
  loadWallpaperDataUrl: (filePath?: string) => Promise<string | null>;
  /** Seconds since the last mouse or keyboard input anywhere on the PC. */
  getSystemIdleSeconds: () => Promise<number>;
  loadLocalImage: (filePath: string) => Promise<string | null>;
  /** Puts an image (data URL, local image path/file URL, or public HTTPS image) on the clipboard; false if it can't. */
  copyImage: (src: string) => Promise<boolean>;
  /** Writes plain text (e.g. a local image file path) to the OS clipboard via Electron. */
  copyText?: (text: string) => Promise<boolean>;
  /** Path of a smaller copy of a local image for drawing at chat size (or the original); null if it may not be read. */
  getImageThumbnail?: (filePath: string, kind: 'inline' | 'tile', dpr: number) => Promise<string | null>;
  addProject: (folderPath: string) => Promise<Project>;
  getNewProjectDefaults: () => Promise<{ parentDir: string }>;
  createProject: (req: {
    name: string;
    parentDir: string;
    gitInit: boolean;
  }) => Promise<{ ok: boolean; project?: Project; error?: string; gitWarning?: string }>;
  removeProject: (projectId: string) => Promise<void>;
  renameProject: (projectId: string, displayName: string) => Promise<Project | null>;
  setProjectWorkflowMode: (projectId: string, mode: ProjectGitWorkflowMode) => Promise<Project | null>;
  toggleProjectCollapsed: (projectId: string, collapsed: boolean) => Promise<void>;
  reorderProjects: (orderedProjectIds: string[]) => Promise<Project[]>;
  createSession: (req: CreateSessionRequest) => Promise<Session>;
  loadSession: (sessionId: string) => Promise<Session[]>;
  /** Fast Phase-1 cold load: async root session (recent tail for large histories) + whether full hydration is done. */
  loadSessionFast?: (sessionId: string) => Promise<{ sessions: Session[]; complete: boolean }>;
  /** Tells main which root session IDs are currently visible so background sessions stream summaries only. */
  setWatchedSessions?: (sessionIds: string[]) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<Session | null>;
  updateSessionConfig: (sessionId: string, patch: SessionConfigPatch) => Promise<Session | null>;
  updateSessionTriage: (
    updates: Array<{ sessionId: string; patch: SessionTriagePatch }>
  ) => Promise<Session[]>;
  sendMessage: (req: SendMessageRequest) => Promise<{ ok: boolean; error?: string }>;
  stopSession: (sessionId: string) => Promise<void>;
  /** Send a scheduled auto-resume right away. */
  resumeSessionNow: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  /** Drop a session's scheduled (or given-up) auto-resume. */
  cancelAutoResume: (sessionId: string) => Promise<{ ok: boolean }>;
  respondConfirmation: (decision: ConfirmationDecision) => Promise<{ ok: boolean }>;
  compactSession: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  inspectSessionContext: (
    sessionId: string | null,
    projectPath?: string,
    forceRefresh?: boolean
  ) => Promise<SessionContextBreakdown>;
  createHandoff: (req: HandoffRequest) => Promise<Session>;
  importClaudeHistory: () => Promise<{ importedEntries: number; importedSessions: number }>;
  getUsageAnalytics: (req: UsageAnalyticsRequest) => Promise<UsageAnalyticsResponse>;
  getClaudeUsage: () => Promise<ClaudeUsageSnapshot>;
  listClaudeAccounts: (force?: boolean) => Promise<ClaudeAccountView[]>;
  claudeAccountAction: (action: ClaudeAccountAction) => Promise<ClaudeAccountResult>;
  /** Plan limits of one account ("main" = this PC's login). */
  getClaudeAccountUsage: (id: string, force?: boolean) => Promise<ClaudeUsageSnapshot>;
  /** Only for a chat without messages. */
  setSessionClaudeAccount: (sessionId: string, id: string) => Promise<{ ok: boolean; error?: string }>;
  /** Same as getClaudeUsage, but always asks again. */
  refreshClaudeUsage: () => Promise<ClaudeUsageSnapshot>;
  getClaudePlan: (force?: boolean) => Promise<ClaudePlanSnapshot>;
  /** Opens Claude's own usage page for a limit reset, once the user chose the account and confirmed. */
  openClaudeResetPage: (req: OpenClaudeResetPageRequest) => Promise<OpenClaudeResetPageResult>;
  openAntigravityUsage: () => Promise<{ ok: boolean; error?: string }>;
  saveGeminiUsage: (
    input: GeminiManualUsageInput
  ) => Promise<{ ok: boolean; error?: string; summary?: UsageAnalyticsResponse }>;
  previewClaudeChats: () => Promise<ClaudeImportPreview>;
  importClaudeChats: (
    projectDirKeys?: string[],
    sources?: ImportSourceProvider[]
  ) => Promise<ImportClaudeChatsResult>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  /** Gaming Mode's queue; changes arrive as 'heavy-jobs' events. */
  getHeavyJobs: () => Promise<HeavyJobsStatus>;
  /** Claude Code's user-scope stdio MCP servers and whether Gemini sessions get them. */
  listClaudeMcpServers: () => Promise<ClaudeMcpServerInfo[]>;
  /** Codex CLI status for GPT sessions (cached; `force` re-checks version, sign-in and models). */
  /** Claude and Gemini models the CLIs currently offer. */
  getModelCatalog: (force?: boolean) => Promise<ModelCatalog>;
  getCodexStatus: (force?: boolean) => Promise<CodexStatus>;
  /** Skills a GPT session's Codex loads for its folder (its `/` commands). */
  listCodexSkills: (sessionId: string) => Promise<CodexSkillInfo[]>;
  /** Bytes of each voice dictation model on disk. */
  getVoiceModelStatus: () => Promise<{ key: VoiceModelKey; downloadedBytes: number }[]>;
  deleteVoiceModels: () => Promise<{ ok: boolean; error?: string }>;
  getDiscordRpcStatus: () => Promise<DiscordRpcStatus>;
  refreshDiscordRpc: () => Promise<DiscordRpcStatus>;
  setActiveSessionForRpc: (sessionId: string | null) => Promise<void>;
  getRemoteControlStatus: () => Promise<RemoteControlStatus>;
  rotateRemoteToken: () => Promise<RemoteControlStatus>;
  disconnectRemoteClient: (clientId: string) => Promise<RemoteControlStatus>;
  disconnectAllRemoteClients: () => Promise<RemoteControlStatus>;
  connectRegister: (req: ChudConnectAuthRequest) => Promise<ChudConnectAuthResponse>;
  connectLogin: (req: ChudConnectAuthRequest) => Promise<ChudConnectAuthResponse>;
  connectVerify2fa: (req: {
    serverUrl: string;
    challengeToken: string;
    code: string;
    machineName?: string;
  }) => Promise<ChudConnectAuthResponse>;
  connectSetup2fa: (password: string, code?: string) => Promise<ChudConnectTwoFactorSetupResponse>;
  connectRevokeOtherSessions: () => Promise<{ ok: boolean; revoked?: number; error?: string }>;
  respondRemotePairing: (pairId: string, approve: boolean) => Promise<RemoteControlStatus>;
  removeRemoteDevice: (deviceId: string) => Promise<RemoteControlStatus>;
  connectEnable2fa: (code: string) => Promise<ChudConnectTwoFactorEnableResponse>;
  connectDisable2fa: (
    password: string,
    code: string
  ) => Promise<{ ok: boolean; error?: string; status?: RemoteControlStatus }>;
  connectLogout: () => Promise<RemoteControlStatus>;
  connectSyncNow: () => Promise<RemoteControlStatus>;
  openPathInExplorer: (targetPath: string) => Promise<void>;
  revealInExplorer: (absPath: string) => Promise<void>;
  launchExecutable: (targetPath: string) => Promise<LaunchExecutableResult>;
  openExternalUrl: (url: string) => Promise<void>;
  readFilePreview: (filePath: string, projectPath?: string) => Promise<FilePreviewResult>;
  registerBrowserGuest: (webContentsId: number | null) => Promise<void>;
  captureBrowserToAttachment: () => Promise<ChatFileAttachment | null>;
  extractBrowserPageText: () => Promise<{ url: string; title: string; text: string } | null>;
  listProjectFiles: (projectPath: string) => Promise<string[]>;
  /** Chat links (relative / bare names) → existing absolute paths or null; hintDirs = folders the message mentions. */
  resolveLocalPaths: (paths: string[], roots: string[], hintDirs?: string[]) => Promise<Array<string | null>>;
  listProjectDir: (
    projectPath: string,
    relDir?: string,
    includeIgnored?: boolean
  ) => Promise<ProjectDirEntry[]>;
  searchProjectFiles: (
    projectPath: string,
    query: string,
    includeIgnored?: boolean
  ) => Promise<ProjectDirEntry[]>;
  listProjectCommands: (projectPath?: string) => Promise<ProjectCommandItem[]>;
  listProjectSkills: (projectPath?: string) => Promise<ProjectSkillItem[]>;
  clearSessionMessages: (sessionId: string) => Promise<Session | null>;
  getSessionApprovals: () => Promise<SessionApprovalRequest[]>;
  respondSessionApproval: (approvalId: string, approve: boolean) => Promise<{ ok: boolean }>;
  /** Roadmap dashboard (Home): ROADMAP.json in a registered project's folder. */
  roadmapRead: (projectId: string) => Promise<RoadmapReadResult>;
  /** Writes ROADMAP.json if it still matches expectedRoadmap; with roadmapStarts, also records auto-start approvals. */
  roadmapWrite: (req: RoadmapWriteRequest) => Promise<RoadmapWriteResult>;
  /** Saves one design decision's answer into the file as it is now; a typed one also goes to the project's PM chat. */
  roadmapAnswer: (req: RoadmapAnswerRequest) => Promise<RoadmapWriteResult>;
  /** Tasks waiting for a PM chat to update the plan ('roadmap-plan-status' events follow). */
  roadmapPlanStatus: () => Promise<RoadmapPlanStatus[]>;
  /** "Start anyway": the task no longer waits for the PM chat. */
  roadmapPlanRelease: (ref: RoadmapTaskRef) => Promise<RoadmapWriteResult>;
  /** "Try again": sends the project's answers that didn't reach the PM chat once more. */
  roadmapPlanRetry: (projectId: string) => Promise<RoadmapWriteResult>;
  /** "Start now": starts one task at once, past the queue's limits. */
  roadmapStartNow: (req: RoadmapStartNowRequest) => Promise<RoadmapStartNowResult>;
  /** Direct "Kick off": a worker chat in its own worktree (nothing is sent). */
  roadmapKickoff: (req: RoadmapKickoffRequest) => Promise<RoadmapKickoffResult>;
  roadmapHostStatus: () => Promise<RoadmapHostStatus>;
  focusMainSession: (sessionId: string) => Promise<void>;
  relaunchApp: () => Promise<void>;
  /** Main chats the last close cut off (electron/restartResume.ts). */
  getInterruptedChats: () => Promise<InterruptedChats>;
  resumeInterruptedChats: (sessionIds: string[]) => Promise<void>;
  dismissInterruptedChats: (sessionIds: string[]) => Promise<void>;
  getAutoUpdateStatus: () => Promise<AutoUpdateStatus>;
  checkForUpdates: () => Promise<AutoUpdateStatus>;
  restartAndUpdate: () => Promise<boolean>;
  dotsGetState: () => Promise<DotsState>;
  dotsSetLayout: (
    visible: boolean,
    bounds?: { x: number; y: number; width: number; height: number },
    opts?: { widgetActive?: boolean }
  ) => Promise<DotsState>;
  dotsFocus: () => Promise<void>;
  dotsNavigateHome: () => Promise<DotsState>;
  dotsReload: () => Promise<DotsState>;
  /** Looks for the call controls again; rebuilds only the Dot view if they stay gone (confirmed = a call may end). */
  dotsRecover: (confirmed: boolean) => Promise<DotsRecoverResult>;
  dotsGoBack: () => Promise<void>;
  dotsGoForward: () => Promise<void>;
  dotsCallAction: (action: DotsCallAction) => Promise<DotsBridgeActionResult>;
  dotsOpenExternalApp: () => Promise<DotsFallbackResult>;
  /** Asks for an image file and validates it; nothing is stored until dotsAvatarCommit. */
  dotsAvatarPick: () => Promise<DotAvatarPickResult>;
  dotsAvatarCommit: () => Promise<boolean>;
  dotsAvatarLoad: () => Promise<DotAvatarImage | null>;
  dotsAvatarReset: () => Promise<void>;
  /** Lightweight focus/visibility paint latency telemetry written to crash.log. */
  logFocusProbe?: (payload: FocusProbePayload) => void;
  /** Main-process minimize/hide state transitions (works even with backgroundThrottling disabled). */
  onWindowVisibility?: (cb: (hidden: boolean) => void) => () => void;
  onStreamEvent: (cb: (event: StreamEventPayload) => void) => () => void;
}
