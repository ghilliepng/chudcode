/**
 * The name Claude Code reports for the app that started it (CLAUDE_CODE_ENTRYPOINT: the
 * `cc_entrypoint` billing header and the User-Agent). Without it, Claude processes started by
 * Chud Code report "sdk-cli".
 *
 * Why it is on by default: an A/B test on 2026-12-01 (10 identical Opus builds, same 5-hour
 * window) measured about 1.9x more work per 5-hour-limit point with "chud-code" than with
 * "sdk-cli". Anthropic hasn't said whether third-party apps may set their own label, so it stays
 * a setting (AppSettings.claudeAppLabel) that can be turned off.
 *
 * With a custom label Claude Code also loads its Artifact tool (about 14K extra tokens on every
 * request), so the label comes with CLAUDE_CODE_DISABLE_ARTIFACT=1.
 *
 * Never use another app's name here (cli, claude-desktop, claude-vscode, ...).
 */
export const CHUD_CODE_ENTRYPOINT = 'chud-code';

/** Whether the label is on for these settings (undefined = on). */
export function claudeAppLabelEnabled(settings: { claudeAppLabel?: boolean } | undefined): boolean {
  return settings?.claudeAppLabel !== false;
}

/**
 * Sets (or clears) the label on a Claude process environment. When off, an inherited
 * CLAUDE_CODE_ENTRYPOINT is removed too, so a value from whatever started Chud Code (an old
 * launcher script, or a Claude Code terminal reporting "cli") never reaches its sessions.
 */
export function applyClaudeAppLabel(env: NodeJS.ProcessEnv, enabled: boolean): NodeJS.ProcessEnv {
  if (enabled) {
    env.CLAUDE_CODE_ENTRYPOINT = CHUD_CODE_ENTRYPOINT;
    env.CLAUDE_CODE_DISABLE_ARTIFACT = '1';
  } else {
    delete env.CLAUDE_CODE_ENTRYPOINT;
  }
  return env;
}
