/**
 * Lean sub-sessions: a session another session started with start_session is a worker that reads one
 * brief. Claude Code's bundled-skills listing and the claude.ai connector schemas (3-6k tokens on every
 * request) are rarely used there, so these two switches leave them out (both exist in CLI 2.1.332).
 * Top-level sessions are never touched. A setting (AppSettings.leanSubSessions, default on).
 */
export function leanSubSessionsEnabled(settings: { leanSubSessions?: boolean } | undefined): boolean {
  return settings?.leanSubSessions !== false;
}

/**
 * Whether this session gets the lean environment: it was started by another session (and not since detached
 * to top level, where the user drives it directly), and the setting is on.
 */
export function leanChildApplies(
  session: { startedBy?: string; detached?: boolean },
  settings: { leanSubSessions?: boolean } | undefined
): boolean {
  return !!session.startedBy && !session.detached && leanSubSessionsEnabled(settings);
}

/** Adds the lean switches to a Claude process environment. */
export function applyLeanChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  env.CLAUDE_CODE_DISABLE_BUNDLED_SKILLS = '1';
  env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
  return env;
}
