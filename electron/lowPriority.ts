import os from 'node:os';

/**
 * Run a background child (git, `claude -p /context`) below normal priority so it never competes with
 * a game or the foreground app. Errors are ignored: the process may already be gone, or the OS may refuse.
 */
export function lowerChildPriority(child: { pid?: number } | null | undefined): void {
  const pid = child?.pid;
  if (!pid) return;
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // ignore
  }
}
