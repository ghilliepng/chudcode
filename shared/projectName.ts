import type { Project } from './types';

export const MAX_PROJECT_DISPLAY_NAME_LENGTH = 80;
export const GENERIC_DISCORD_PROJECT_LABEL = 'Private project';

/** Extract the raw folder basename from a filesystem path (Windows or POSIX). */
export function projectFolderBasename(folderPath: string | undefined | null): string {
  const cleaned = (folderPath || '').trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

/** Normalize a user-entered display name (single line, trimmed, capped). */
export function normalizeProjectDisplayName(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, MAX_PROJECT_DISPLAY_NAME_LENGTH);
}

/**
 * UI display name for a project throughout Chud Code.
 * Uses the custom `displayName` when set, falling back to `name` / folder basename.
 */
export function getProjectDisplayName(
  project: Pick<Project, 'name' | 'displayName' | 'path'> | null | undefined
): string {
  if (!project) return '';
  const explicit = typeof project.displayName === 'string' ? normalizeProjectDisplayName(project.displayName) : '';
  if (explicit) return explicit;
  const fallback = typeof project.name === 'string' ? project.name.trim() : '';
  if (fallback) return fallback;
  return projectFolderBasename(project.path) || project.path || 'Project';
}

/**
 * Explicit display name set in Chud Code, or `null` when none has been configured.
 * Discord Rich Presence only ever uses this explicit name so raw folder names never leak.
 */
export function getExplicitProjectDisplayName(
  project: Pick<Project, 'displayName'> | null | undefined
): string | null {
  if (!project || typeof project.displayName !== 'string') return null;
  const explicit = normalizeProjectDisplayName(project.displayName);
  return explicit || null;
}

/**
 * Privacy-safe project label for Discord Rich Presence:
 * returns the explicit Chud Code display name if set, otherwise a generic privacy-safe label.
 * Never returns the raw folder basename, filesystem path, git branch, or session title.
 */
export function getDiscordProjectLabel(
  project: Pick<Project, 'displayName'> | null | undefined
): string {
  return getExplicitProjectDisplayName(project) ?? GENERIC_DISCORD_PROJECT_LABEL;
}
