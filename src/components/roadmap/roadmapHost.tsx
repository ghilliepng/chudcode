/**
 * The seam between Chud Code (App.tsx) and the ported Roadmap dashboard. The fork read projects,
 * threads and providers from T3's client runtime and navigated with a router; here App.tsx provides
 * the same things through this context, and the ported components call `useRoadmapHost()`.
 */
import React, { createContext, useContext } from 'react';
import type { ProviderId, ProviderStatus, Session, UsageAnalyticsResponse } from '../../../shared/types';
import type { GitActionMode, ProjectGitWorkflowMode } from '../../../shared/gitActions';
import type { ResolvedVoiceSettings } from '../../../shared/voice';
import type { RoadmapActivity } from '../../../shared/roadmapSession';
import type { RoadmapStartNowRequest, RoadmapStartNowResult } from '../../../shared/roadmapIpc';

/** The fork's EnvironmentProject, filled from a Chud Code project (one local "environment"). */
export interface EnvironmentProject {
  readonly environmentId: string;
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly gitWorkflowMode?: ProjectGitWorkflowMode;
  readonly archivedAt?: null;
}

export const LOCAL_ENVIRONMENT_ID = 'local';

/** The fork's thread shell, reduced to what the dashboard reads, filled from a Chud Code session. */
export interface RoadmapThreadShell {
  readonly environmentId: string;
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly provider: ProviderId;
  readonly model: string;
  readonly activity: RoadmapActivity;
  readonly archived: boolean;
  readonly updatedAt: number;
  readonly worktreePath?: string;
  readonly branch?: string;
}

export type RoadmapProviderId = 'claude' | 'codex' | 'antigravity';

export interface CreateRoadmapSessionInput {
  readonly projectId: string;
  readonly title: string;
  readonly provider: RoadmapProviderId;
  readonly model: string;
  readonly effort: string;
}

export interface EmbeddedChatOptions {
  readonly promptInsert: { readonly text: string; readonly nonce: number; readonly replace?: boolean } | null;
  readonly onPromptChange: (text: string) => void;
}

export interface RoadmapHostValue {
  readonly projects: readonly EnvironmentProject[];
  readonly threadShells: readonly RoadmapThreadShell[];
  /** Providers whose models are offered; null while still loading (the fork then offers every model). */
  readonly availableProviders: ReadonlySet<RoadmapProviderId> | null;
  /** Decides whose usage is shown (shared/providerAvailability.ts). */
  readonly providerStatuses: readonly ProviderStatus[];
  readonly voice: ResolvedVoiceSettings;
  /** App's usage summary (plan limit bars for Gemini and GPT, daily token series). */
  readonly usageSummary: UsageAnalyticsResponse | null;
  /** Re-read usage now (the burndown's Refresh button). */
  readonly refreshUsage: () => Promise<void>;
  /** Show a session in the main chat view (the fork's navigate to /$environmentId/$threadId). */
  readonly openSession: (sessionId: string) => void;
  /**
   * Chud Code's own chat view and composer for a session, for the embedded PM pane. `promptInsert`
   * stages text into its composer (never sent); `onPromptChange` reports the composer text.
   */
  readonly renderSessionChat: (sessionId: string, opts: EmbeddedChatOptions) => React.ReactNode;
  /** Append text to the main view's composer without sending it. */
  readonly stageComposerText: (sessionId: string, text: string) => void;
  /** Start a session (PM chat) and send its first message. */
  readonly startSession: (input: CreateRoadmapSessionInput & { readonly prompt: string }) => Promise<Session | null>;
  /** "Start now": start one task at once, past the queue's limits. */
  readonly startNow: (req: RoadmapStartNowRequest) => Promise<RoadmapStartNowResult>;
  /** Change a session's model and effort (PM model / effort pickers). */
  readonly setSessionModel: (sessionId: string, provider: RoadmapProviderId, model: string, effort: string) => void;
  /**
   * Direct "Kick off": a chat of its own in its own git worktree, with the kickoff
   * prompt staged in its composer (not sent), shown in the main view. Returns the new session id.
   */
  readonly kickOffDraft: (
    input: CreateRoadmapSessionInput & { readonly taskId: string; readonly prompt: string }
  ) => Promise<{ sessionId: string } | null>;
  /** Switch a project between 'solo' (local merge) and 'collaborative-pr' (GitHub PR) mode. */
  readonly setProjectWorkflowMode: (projectId: string, mode: ProjectGitWorkflowMode) => Promise<void>;
  /** Open the owner-confirmation modal for pushing or creating a PR for a roadmap task's worktree. */
  readonly openTaskGitAction: (input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly taskTitle: string;
    readonly mode: GitActionMode;
  }) => void;
  /** Navigate to the dedicated Pull Requests view (optionally pre-selecting a project). */
  readonly openPullRequests?: (projectId?: string) => void;
}

const RoadmapHostContext = createContext<RoadmapHostValue | null>(null);

export function RoadmapHostProvider({ value, children }: { value: RoadmapHostValue; children?: React.ReactNode }) {
  return <RoadmapHostContext.Provider value={value}>{children}</RoadmapHostContext.Provider>;
}

export function useRoadmapHost(): RoadmapHostValue {
  const ctx = useContext(RoadmapHostContext);
  if (!ctx) throw new Error('useRoadmapHost needs a RoadmapHostProvider');
  return ctx;
}

/** The fork's `useNavigate()` + `/$environmentId/$threadId` route, as one call. */
export function useOpenThread(): (threadId: string) => void {
  return useRoadmapHost().openSession;
}
