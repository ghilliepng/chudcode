import type { ProjectGroup } from './types';

/**
 * Clean project groups coming from the renderer before saving: valid ids and names, sane limits,
 * and each project in at most one group (first group wins).
 */
export function sanitizeProjectGroups(raw: unknown): ProjectGroup[] {
  const list = Array.isArray(raw) ? raw : [];
  const claimed = new Set<string>();
  const seenIds = new Set<string>();
  const out: ProjectGroup[] = [];
  for (const g of list.slice(0, 50)) {
    if (!g || typeof g !== 'object') continue;
    const rec = g as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.slice(0, 64) : '';
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const name = typeof rec.name === 'string' ? rec.name.trim().slice(0, 60) : '';
    const projectIds = (Array.isArray(rec.projectIds) ? rec.projectIds : [])
      .filter((pid): pid is string => typeof pid === 'string' && pid.length > 0 && pid.length <= 64 && !claimed.has(pid))
      .slice(0, 500);
    projectIds.forEach((pid) => claimed.add(pid));
    out.push({ id, name: name || 'Group', collapsed: rec.collapsed === true, projectIds });
  }
  return out;
}
