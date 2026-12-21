/**
 * Project Manager context builder and cross-project attention tracker.
 *
 * Builds a compact, always-fresh `<project-manager-context>` snapshot injected into every PM turn
 * (status files like HANDOFF.md & CLAUDE.md, every active & archived session in the project with
 * compact turn-end summaries, git commits/unmerged branches/worktrees, attention items, and plan
 * usage across Claude weekly, Fable, and Gemini). Also computes the badge counts for items needing
 * the user across all projects.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { computeProjectAttention } from '../shared/pmAttention';
import type {
  ClaudeLimitWindow,
  PendingConfirmationRequest,
  PmAttentionItem,
  PmAttentionSummary,
  PmContextDigest,
  PmGitState,
  PmSessionDigestItem,
  PmUsageBar,
  Project,
  Session,
  SessionApprovalRequest,
  StreamEventPayload,
  UsageLimitBar,
} from '../shared/types';
import { getProjectManagerGitState } from './gitService';
import type { LocalStore } from './store';

const CLAUDE_MD_MAX_CHARS = 4_500;
const STATUS_FILE_MAX_CHARS = 6_000;
const SESSION_SUMMARY_MAX_CHARS = 260;
const MAX_ARCHIVED_SESSIONS_IN_CONTEXT = 30;
const USAGE_FETCH_TIMEOUT_MS = 2_500;
const USAGE_PROMPT_TIMEOUT_MS = 800;
const GIT_PROMPT_TIMEOUT_MS = 1_500;
const GIT_CACHE_TTL_MS = 10_000;
const USAGE_CACHE_TTL_MS = 30_000;
const ATTENTION_DEBOUNCE_MS = 450;

export interface ProjectManagerDeps {
  getPendingConfirmations: () => PendingConfirmationRequest[];
  getPendingApprovals: () => SessionApprovalRequest[];
  isSessionBusy: (sessionId: string) => boolean;
  getBackgroundTaskCount: (sessionId: string) => number;
  getClaudeLimits?: () => Promise<ClaudeLimitWindow[]>;
  getLocalGeminiBars?: () => Promise<UsageLimitBar[]>;
  getGitState?: (projectPath: string) => Promise<PmGitState>;
  now?: () => number;
  gitPromptTimeoutMs?: number;
  usagePromptTimeoutMs?: number;
}

interface ReadProjectFile {
  relPath: string;
  content: string;
  fullLength: number;
  mtimeMs: number;
  truncated: boolean;
}

function formatAgo(ms: number, now: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'unknown';
  const diff = Math.max(0, now - ms);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}

function formatIn(ms: number): string {
  if (!(ms > 0)) return 'now';
  const mins = Math.round(ms / 60_000);
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function neutralizeTag(body: string, tag: string): string {
  return body.replace(new RegExp(`</?${tag}`, 'gi'), (m) => m.replace('<', '‹'));
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, ms);
    timer.unref?.();
    promise.then(
      (val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      }
    );
  });
}

async function readTextCapped(absPath: string, relPath: string, maxChars: number): Promise<ReadProjectFile | null> {
  try {
    const st = await fsp.stat(absPath);
    if (!st.isFile() || st.size === 0) return null;
    // Cap raw read at 256 KB so huge files never hog memory
    const fd = await fsp.open(absPath, 'r');
    try {
      const readLen = Math.min(st.size, 256 * 1024);
      const buf = Buffer.alloc(readLen);
      const { bytesRead } = await fd.read(buf, 0, readLen, 0);
      const raw = buf.subarray(0, bytesRead).toString('utf8').trim();
      if (!raw) return null;
      const truncated = raw.length > maxChars || st.size > readLen;
      const content = raw.length > maxChars ? raw.slice(0, maxChars).trimEnd() : raw;
      return { relPath, content, fullLength: raw.length, mtimeMs: st.mtimeMs, truncated };
    } finally {
      await fd.close();
    }
  } catch {
    return null;
  }
}

/** Find and read CLAUDE.md + project status file(s) (HANDOFF.md, STATUS.md, etc.). */
export async function readProjectStatusFiles(projectPath: string): Promise<ReadProjectFile[]> {
  if (!projectPath || !fs.existsSync(projectPath)) return [];
  const results: ReadProjectFile[] = [];
  const seen = new Set<string>();

  const tryRead = async (rel: string, cap: number): Promise<boolean> => {
    const key = rel.toLowerCase();
    if (seen.has(key)) return false;
    const full = path.join(projectPath, rel);
    const file = await readTextCapped(full, rel.replace(/\\/g, '/'), cap);
    if (!file) return false;
    seen.add(key);
    results.push(file);
    return true;
  };

  // Status files first (most dynamic & actionable)
  const hasHandoff = await tryRead('HANDOFF.md', STATUS_FILE_MAX_CHARS);
  const hasStatus = await tryRead('STATUS.md', STATUS_FILE_MAX_CHARS);
  if (!hasHandoff && !hasStatus) {
    for (const fallback of ['PROJECT_STATUS.md', 'PROGRESS.md', 'ROADMAP.md']) {
      if (await tryRead(fallback, STATUS_FILE_MAX_CHARS)) break;
    }
  }

  // Project instructions (CLAUDE.md or .claude/CLAUDE.md)
  if (!(await tryRead('CLAUDE.md', CLAUDE_MD_MAX_CHARS))) {
    await tryRead(path.join('.claude', 'CLAUDE.md'), CLAUDE_MD_MAX_CHARS);
  }

  return results;
}

function summarizeSessionNote(s: Session): string {
  let raw = '';
  if (s.messagesLoaded !== false && Array.isArray(s.messages) && s.messages.length > 0) {
    const lastAssistant = [...s.messages]
      .reverse()
      .find((m) => m.role === 'assistant' && (m.content || '').trim());
    if (lastAssistant) {
      raw = lastAssistant.content.trim();
    } else {
      const last = s.messages[s.messages.length - 1];
      raw = (last?.content || '').trim();
    }
  } else {
    raw = (s.lastAssistantPreview || s.lastMessagePreview?.content || '').trim();
  }
  if (!raw) return '(no messages yet)';
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (flat.length <= SESSION_SUMMARY_MAX_CHARS) return flat;
  // Keep both the opening and the conclusion so turn-end decisions/questions are preserved
  const headLen = Math.floor(SESSION_SUMMARY_MAX_CHARS * 0.42);
  const tailLen = SESSION_SUMMARY_MAX_CHARS - headLen - 3;
  return `${flat.slice(0, headLen).trimEnd()} … ${flat.slice(-tailLen).trimStart()}`;
}

function sessionLastActivity(s: Session): number {
  return Math.max(
    s.updatedAt || 0,
    s.lastMessageAt || 0,
    s.lastUserMessageAt || 0,
    s.messagesLoaded !== false && s.messages.length > 0 ? s.messages[s.messages.length - 1]?.timestamp || 0 : 0,
    s.createdAt || 0
  );
}

function normalizePathKey(p: string | undefined): string {
  return p ? path.resolve(p).replace(/\\/g, '/').toLowerCase() : '';
}

function buildPlanUsageBars(
  claudeLimits: ClaudeLimitWindow[] | null,
  geminiBars: UsageLimitBar[] | null,
  now: number
): PmUsageBar[] {
  const out: PmUsageBar[] = [];
  if (claudeLimits && claudeLimits.length > 0) {
    for (const w of claudeLimits) {
      const idLower = (w.id || '').toLowerCase();
      const labelLower = (w.label || '').toLowerCase();
      const isFable = idLower.includes('fable') || labelLower.includes('fable');
      const shortLabel =
        w.id === 'five_hour'
          ? '5h'
          : w.id === 'seven_day'
            ? 'Wk'
            : isFable
              ? 'Fable'
              : w.id === 'thirty_day'
                ? '30d'
                : idLower.includes('sonnet')
                  ? 'Sonnet'
                  : idLower.includes('opus')
                    ? 'Opus'
                    : (w.label || w.id).slice(0, 8);
      const label =
        w.id === 'five_hour'
          ? 'Claude 5h'
          : w.id === 'seven_day'
            ? 'Claude weekly (all models)'
            : w.id === 'thirty_day'
              ? 'Claude 30d'
              : `Claude ${w.label}`;
      const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
      const resetText = Number.isFinite(resetMs) && resetMs > now ? formatIn(resetMs - now) : undefined;
      out.push({
        id: `claude:${w.id}`,
        shortLabel,
        label,
        provider: isFable ? 'fable' : 'claude',
        leftPct: Math.max(0, Math.min(100, Math.round(w.leftPct))),
        usedPct: Math.max(0, Math.min(100, Math.round(w.usedPct))),
        resetText,
      });
    }
  }
  if (geminiBars && geminiBars.length > 0) {
    for (const b of geminiBars) {
      const leftPct = Math.max(0, Math.min(100, Math.round(b.pctLeft)));
      const usedPct = Math.max(0, Math.min(100, 100 - leftPct));
      const resetText = b.resetAt && b.resetAt > now ? formatIn(b.resetAt - now) : undefined;
      const lower = (b.label || b.id || '').toLowerCase();
      const is3p = lower.includes('claude & gpt') || lower.includes('3p') || lower.includes('shared');
      const isWeekly = lower.includes('week') || lower.includes('7');
      const shortLabel = is3p
        ? isWeekly
          ? '3P Wk'
          : '3P 5h'
        : isWeekly
          ? 'Gem Wk'
          : 'Gem 5h';
      out.push({
        id: `gemini:${b.id}`,
        shortLabel,
        label: b.label,
        provider: is3p ? 'other' : 'gemini',
        leftPct,
        usedPct,
        resetText,
        estimated: b.checkedSource !== 'agy',
      });
    }
  }
  return out;
}

function formatPlanUsageLines(
  claudeLimits: ClaudeLimitWindow[] | null,
  geminiBars: UsageLimitBar[] | null,
  now: number
): string[] {
  return buildPlanUsageBars(claudeLimits, geminiBars, now).map((b) => {
    const resetPart = b.resetText ? ` (resets in ${b.resetText})` : '';
    const src = b.estimated ? ' [est]' : '';
    return `${b.label}${src}: ${b.usedPct}% used (${b.leftPct}% left)${resetPart}`;
  });
}

export class ProjectManagerService {
  /** Per PM session: last cliSessionId + file fingerprints sent, to avoid repeating unchanged CLAUDE.md/HANDOFF.md. */
  private readonly sentFileFingerprints = new Map<string, { cliSessionId: string; files: Map<string, string> }>();
  /** Projects whose next PM turn must include full status files regardless of mtime cache. */
  private readonly forceFullFilesProjects = new Set<string>();
  private attentionSummary: PmAttentionSummary = { total: 0, byProject: {}, updatedAt: 0 };
  private lastEmittedSig = '';
  private attentionTimer: NodeJS.Timeout | null = null;
  private attentionInflight: Promise<PmAttentionSummary> | null = null;
  /** Short-lived git cache per project path so PM sends don't spawn 10-25 git processes back-to-back. */
  private readonly gitCache = new Map<string, { at: number; state: PmGitState }>();
  private readonly gitInflight = new Map<string, Promise<PmGitState>>();
  /** Last known plan usage snapshot so slow/expired OAuth/CLI lookups never stall PM sends. */
  private usageCache: { at: number; claude: ClaudeLimitWindow[] | null; gemini: UsageLimitBar[] | null } | null = null;

  constructor(
    private readonly store: LocalStore,
    private readonly emit: (event: StreamEventPayload) => void,
    private readonly deps: ProjectManagerDeps
  ) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private getGitFresh(projectPath: string): Promise<PmGitState> {
    const key = normalizePathKey(projectPath);
    const existing = this.gitInflight.get(key);
    if (existing) return existing;
    const rawPromise = this.deps.getGitState ? this.deps.getGitState(projectPath) : getProjectManagerGitState(projectPath);
    const job = rawPromise
      .then((state) => {
        this.gitCache.set(key, { at: this.now(), state });
        return state;
      })
      .finally(() => {
        if (this.gitInflight.get(key) === job) this.gitInflight.delete(key);
      });
    this.gitInflight.set(key, job);
    return job;
  }

  private async getGitForPrompt(projectPath: string): Promise<PmGitState> {
    const key = normalizePathKey(projectPath);
    const cached = this.gitCache.get(key);
    const now = this.now();
    if (cached && now - cached.at < GIT_CACHE_TTL_MS) {
      return cached.state;
    }
    const timeoutMs = this.deps.gitPromptTimeoutMs ?? GIT_PROMPT_TIMEOUT_MS;
    const fresh = await withTimeout(this.getGitFresh(projectPath), timeoutMs);
    if (fresh) return fresh;
    if (cached) return cached.state;
    return {
      isRepo: false,
      mainBranch: '',
      currentBranch: '',
      changedFilesCount: 0,
      changedFilesSample: [],
      mainCommits: [],
      unmergedBranches: [],
      worktrees: [],
    };
  }

  private async fetchUsageSafe(opts: { forceFresh?: boolean; timeoutMs?: number } = {}): Promise<{
    claude: ClaudeLimitWindow[] | null;
    gemini: UsageLimitBar[] | null;
  }> {
    const now = this.now();
    if (!opts.forceFresh && this.usageCache && now - this.usageCache.at < USAGE_CACHE_TTL_MS) {
      return { claude: this.usageCache.claude, gemini: this.usageCache.gemini };
    }
    const timeoutMs = opts.timeoutMs ?? USAGE_FETCH_TIMEOUT_MS;
    const claudePromise = this.deps.getClaudeLimits ? this.deps.getClaudeLimits().catch(() => null) : Promise.resolve(null);
    const geminiPromise = this.deps.getLocalGeminiBars ? this.deps.getLocalGeminiBars().catch(() => null) : Promise.resolve(null);

    // Update cache even if the prompt path timed out and fell back to stale values
    void Promise.all([claudePromise, geminiPromise]).then(([claude, gemini]) => {
      if (claude || gemini) {
        this.usageCache = {
          at: this.now(),
          claude: claude ?? this.usageCache?.claude ?? null,
          gemini: gemini ?? this.usageCache?.gemini ?? null,
        };
      }
    });

    const [claude, gemini] = await Promise.all([
      withTimeout(claudePromise, timeoutMs),
      withTimeout(geminiPromise, timeoutMs),
    ]);
    const mergedClaude = claude ?? this.usageCache?.claude ?? null;
    const mergedGemini = gemini ?? this.usageCache?.gemini ?? null;
    if (claude || gemini) {
      this.usageCache = { at: this.now(), claude: mergedClaude, gemini: mergedGemini };
    }
    return { claude: mergedClaude, gemini: mergedGemini };
  }

  /** Build the compact `<project-manager-context>` block injected into a PM session's prompt. */
  async buildPromptContext(pmSession: Session, opts: { forceFullFiles?: boolean } = {}): Promise<string | null> {
    const project = this.store.getProject(pmSession.projectId);
    if (!project) return null;
    const now = this.now();

    const [statusFiles, git, usage] = await Promise.all([
      readProjectStatusFiles(project.path),
      this.getGitForPrompt(project.path),
      this.fetchUsageSafe({
        forceFresh: false,
        timeoutMs: this.deps.usagePromptTimeoutMs ?? USAGE_PROMPT_TIMEOUT_MS,
      }),
    ]);

    const allSessions = this.store.getSnapshot().sessions;
    const projectSessions = allSessions.filter(
      (s) => s && s.projectId === project.id && !s.originToolUseId && !s.isProjectManager
    );
    const pendingConfirmations = this.deps.getPendingConfirmations();
    const pendingApprovals = this.deps.getPendingApprovals();
    const confirmBySession = new Map<string, PendingConfirmationRequest>();
    for (const c of pendingConfirmations) {
      if (!confirmBySession.has(c.sessionId)) confirmBySession.set(c.sessionId, c);
    }
    const approvalByFrom = new Map<string, SessionApprovalRequest[]>();
    for (const a of pendingApprovals) {
      const list = approvalByFrom.get(a.fromSessionId) || [];
      list.push(a);
      approvalByFrom.set(a.fromSessionId, list);
    }

    const attention = computeProjectAttention({
      project,
      sessions: allSessions,
      pendingConfirmations,
      pendingApprovals,
      git,
      statusFileTexts: statusFiles.map((f) => ({ name: f.relPath, content: f.content })),
      isSessionBusy: this.deps.isSessionBusy,
      now,
    });
    this.updateSingleProjectAttention(project.id, attention, now);

    // Map worktree paths -> branches so sessions with a custom cwd get their branch shown
    const worktreeBranchByPath = new Map<string, string>();
    for (const wt of git.worktrees) {
      if (wt.path && wt.branch) worktreeBranchByPath.set(normalizePathKey(wt.path), wt.branch);
    }
    const branchOwnerByName = new Map<string, string>();
    for (const s of projectSessions) {
      const br = s.worktree?.branch || worktreeBranchByPath.get(normalizePathKey(s.cwd));
      if (br) branchOwnerByName.set(br, s.title);
    }

    // Track file fingerprints per PM cliSessionId so unchanged CLAUDE.md/HANDOFF.md aren't repeated every turn
    const cliId = pmSession.cliSessionId || '';
    const forceFull =
      opts.forceFullFiles === true ||
      this.forceFullFilesProjects.delete(project.id) ||
      !cliId;
    const prevSent = this.sentFileFingerprints.get(pmSession.id);
    const prevFiles = !forceFull && prevSent && prevSent.cliSessionId === cliId ? prevSent.files : new Map<string, string>();
    const nextFiles = new Map<string, string>();

    const lines: string[] = [
      `<project-manager-context project="${project.name}" path="${project.path}" snapshot_at="${new Date(now).toISOString()}">`,
    ];

    // 1. Project status files & CLAUDE.md
    if (statusFiles.length > 0) {
      lines.push('## Project Files');
      for (const f of statusFiles) {
        const fp = `${Math.floor(f.mtimeMs)}:${f.fullLength}`;
        nextFiles.set(f.relPath, fp);
        if (prevFiles.get(f.relPath) === fp) {
          lines.push(`### ${f.relPath} (unchanged since previous turn; updated ${formatAgo(f.mtimeMs, now)})`);
        } else {
          const truncNote = f.truncated ? ` [truncated to ${f.content.length} of ${f.fullLength} chars — Read ${f.relPath} for full file]` : '';
          lines.push(`### ${f.relPath} (updated ${formatAgo(f.mtimeMs, now)})${truncNote}`);
          lines.push(neutralizeTag(f.content, 'project-manager-context'));
        }
      }
      lines.push('');
    } else {
      lines.push('## Project Files', '(No HANDOFF.md, STATUS.md, or CLAUDE.md found in project root.)', '');
    }
    this.sentFileFingerprints.set(pmSession.id, { cliSessionId: cliId, files: nextFiles });

    // 2. Attention items (things needing the user right now)
    if (attention.length > 0) {
      lines.push(`## Needs User Attention (${attention.length})`);
      for (const item of attention) {
        const ref = item.sessionId ? ` [session: local_${item.sessionId}]` : item.branch ? ` [branch: ${item.branch}]` : '';
        lines.push(`- [${item.kind}] ${item.title}${item.detail ? ` — ${neutralizeTag(item.detail, 'project-manager-context')}` : ''}${ref}`);
      }
      lines.push('');
    }

    // 3. Every session in the project (active + archived)
    const statusOf = (s: Session): string => {
      if (confirmBySession.has(s.id)) return 'needs_user(confirm)';
      if (approvalByFrom.has(s.id)) return 'needs_user(approval)';
      if (this.deps.isSessionBusy(s.id) || s.status === 'running') {
        return s.stateDetail ? `running: ${s.stateDetail.slice(0, 80)}` : 'running';
      }
      if (this.deps.getBackgroundTaskCount(s.id) > 0) return 'background_work';
      if (s.status === 'rate_limited') return 'rate_limited';
      if (s.status === 'error') return 'error';
      if (s.archived) return 'archived';
      return 'idle';
    };

    const activeSessions = projectSessions
      .filter((s) => !s.archived)
      .sort((a, b) => {
        const rank = (x: Session) =>
          confirmBySession.has(x.id) || approvalByFrom.has(x.id)
            ? 0
            : this.deps.isSessionBusy(x.id) || x.status === 'running'
              ? 1
              : 2;
        return rank(a) - rank(b) || sessionLastActivity(b) - sessionLastActivity(a);
      });
    const archivedSessions = projectSessions
      .filter((s) => s.archived)
      .sort((a, b) => sessionLastActivity(b) - sessionLastActivity(a));

    const formatSessionLine = (s: Session): string => {
      const branch = s.worktree?.branch || worktreeBranchByPath.get(normalizePathKey(s.cwd));
      const modelLabel = s.provider === 'claude' ? s.model : `${s.provider}/${s.model}`;
      const parentPart =
        s.parentId && s.parentId !== pmSession.id
          ? ` | parent: local_${s.parentId}`
          : s.startedBy === pmSession.id
            ? ' | started_by: PM'
            : '';
      const branchPart = branch ? ` | branch: ${branch}` : '';
      const ago = formatAgo(sessionLastActivity(s), now);
      const summary = neutralizeTag(summarizeSessionNote(s), 'project-manager-context');
      return `- [local_${s.id}] "${neutralizeTag(s.title, 'project-manager-context')}" | ${modelLabel} | ${statusOf(s)}${branchPart}${parentPart} | active ${ago} | last: "${summary}"`;
    };

    lines.push(
      `## Project Sessions (${activeSessions.length} active, ${archivedSessions.length} archived — call mcp__ccd_session_mgmt__list_events with local_<id> for any full transcript)`
    );
    if (activeSessions.length === 0 && archivedSessions.length === 0) {
      lines.push('(No other sessions in this project yet.)');
    } else {
      for (const s of activeSessions) lines.push(formatSessionLine(s));
      const shownArchived = archivedSessions.slice(0, MAX_ARCHIVED_SESSIONS_IN_CONTEXT);
      if (shownArchived.length > 0) {
        lines.push(`### Archived (${shownArchived.length}${archivedSessions.length > shownArchived.length ? ` of ${archivedSessions.length}` : ''})`);
        for (const s of shownArchived) lines.push(formatSessionLine(s));
        if (archivedSessions.length > shownArchived.length) {
          lines.push(
            `… (${archivedSessions.length - shownArchived.length} older archived sessions omitted; call list_sessions with include_archived=true to see all)`
          );
        }
      }
    }
    lines.push('');

    // 4. Git state
    lines.push('## Git');
    if (!git.isRepo) {
      lines.push('(Not a git repository.)');
    } else {
      lines.push(
        `Main branch: ${git.mainBranch} | Current checkout: ${git.currentBranch} (${git.changedFilesCount} uncommitted change${git.changedFilesCount === 1 ? '' : 's'})`
      );
      if (git.changedFilesSample.length > 0) {
        const sample = git.changedFilesSample.map((f) => `[${f.status}] ${f.path}`).join(', ');
        lines.push(
          `Dirty sample: ${sample}${git.changedFilesCount > git.changedFilesSample.length ? ` (+${git.changedFilesCount - git.changedFilesSample.length} more)` : ''}`
        );
      }
      if (git.mainCommits.length > 0) {
        lines.push(`Recent commits on ${git.mainBranch}:`);
        for (const c of git.mainCommits.slice(0, 10)) {
          lines.push(`- ${c.hash} ${neutralizeTag(c.subject, 'project-manager-context')} (${c.relativeTime})`);
        }
      }
      if (git.unmergedBranches.length > 0) {
        lines.push(`Unmerged branches (vs ${git.mainBranch}):`);
        for (const b of git.unmergedBranches) {
          const owner = branchOwnerByName.get(b.name);
          const ownerPart = owner ? ` | session: "${neutralizeTag(owner, 'project-manager-context')}"` : '';
          lines.push(
            `- ${b.name} (+${b.ahead}/-${b.behind}, ${b.relativeTime})${ownerPart}${b.subject ? ` — ${neutralizeTag(b.subject, 'project-manager-context')}` : ''}`
          );
        }
      } else {
        lines.push(`Unmerged branches: none.`);
      }
      if (git.worktrees.length > 1) {
        lines.push('Worktrees:');
        for (const wt of git.worktrees) {
          const owner = branchOwnerByName.get(wt.branch);
          const ownerPart = owner ? ` (session: "${neutralizeTag(owner, 'project-manager-context')}")` : '';
          lines.push(`- ${wt.branch} @ ${wt.path}${wt.isCurrent ? ' [main checkout]' : ''}${ownerPart}`);
        }
      }
    }
    lines.push('');

    // 5. Plan usage (Claude weekly, Fable, Gemini)
    const usageLines = formatPlanUsageLines(usage.claude, usage.gemini, now);
    lines.push('## Plan Usage');
    if (usageLines.length > 0) {
      for (const u of usageLines) lines.push(`- ${u}`);
    } else {
      lines.push('(Usage limits unavailable right now; call mcp__ccd_session_mgmt__get_usage to retry.)');
    }

    lines.push('</project-manager-context>');
    return lines.join('\n');
  }

  /**
   * Explicit refresh (Refresh button in PM window or switching projects): rebuilds git, status files,
   * usage and attention, marks the next PM turn to send full status files, and returns a UI digest.
   */
  async refreshContext(projectId: string): Promise<PmContextDigest | null> {
    const project = this.store.getProject(projectId);
    if (!project) return null;
    this.forceFullFilesProjects.add(projectId);
    const now = this.now();

    const [statusFiles, git, usage] = await Promise.all([
      readProjectStatusFiles(project.path),
      this.getGitFresh(project.path),
      this.fetchUsageSafe({ forceFresh: true, timeoutMs: USAGE_FETCH_TIMEOUT_MS }),
    ]);

    const allSessions = this.store.getSnapshot().sessions;
    const projectSessions = allSessions.filter(
      (s) => s && s.projectId === project.id && !s.originToolUseId && !s.isProjectManager
    );
    const activeSessions = projectSessions.filter((s) => !s.archived);
    const runningSessions = activeSessions.filter((s) => this.deps.isSessionBusy(s.id) || s.status === 'running');
    const archivedSessions = projectSessions.filter((s) => s.archived);

    const pendingConfirmations = this.deps.getPendingConfirmations();
    const pendingApprovals = this.deps.getPendingApprovals();
    const needsUserIds = new Set<string>();
    for (const c of pendingConfirmations) needsUserIds.add(c.sessionId);
    for (const a of pendingApprovals) needsUserIds.add(a.fromSessionId);

    const worktreeBranchByPath = new Map<string, string>();
    for (const wt of git.worktrees) {
      if (wt.path && wt.branch) worktreeBranchByPath.set(normalizePathKey(wt.path), wt.branch);
    }

    const activeSessionList: PmSessionDigestItem[] = [...activeSessions]
      .sort((a, b) => {
        const rank = (x: Session) =>
          needsUserIds.has(x.id)
            ? 0
            : this.deps.isSessionBusy(x.id) || x.status === 'running'
              ? 1
              : 2;
        return rank(a) - rank(b) || sessionLastActivity(b) - sessionLastActivity(a);
      })
      .slice(0, 30)
      .map((s) => ({
        id: s.id,
        title: s.title,
        status: needsUserIds.has(s.id)
          ? 'needs_user'
          : this.deps.isSessionBusy(s.id) || s.status === 'running'
            ? 'running'
            : s.status === 'error'
              ? 'error'
              : s.status === 'rate_limited'
                ? 'rate_limited'
                : 'idle',
        stateDetail: s.stateDetail,
        model: s.provider === 'claude' ? s.model : `${s.provider}/${s.model}`,
        branch: s.worktree?.branch || worktreeBranchByPath.get(normalizePathKey(s.cwd)),
        lastActivityAt: sessionLastActivity(s),
      }));

    const attention = computeProjectAttention({
      project,
      sessions: allSessions,
      pendingConfirmations,
      pendingApprovals,
      git,
      statusFileTexts: statusFiles.map((f) => ({ name: f.relPath, content: f.content })),
      isSessionBusy: this.deps.isSessionBusy,
      now,
    });
    this.updateSingleProjectAttention(project.id, attention, now);

    const usageBars = buildPlanUsageBars(usage.claude, usage.gemini, now);

    return {
      projectId: project.id,
      projectName: project.name,
      refreshedAt: now,
      statusFiles: statusFiles.map((f) => f.relPath),
      statusFileMeta: statusFiles.map((f) => ({
        relPath: f.relPath,
        chars: f.content.length,
        fullLength: f.fullLength,
        truncated: f.truncated,
        mtimeMs: f.mtimeMs,
      })),
      activeSessions: activeSessions.length,
      runningSessions: runningSessions.length,
      archivedSessions: archivedSessions.length,
      activeSessionList,
      gitBranch: git.isRepo ? git.currentBranch : undefined,
      mainBranch: git.isRepo ? git.mainBranch : undefined,
      unmergedBranches: git.unmergedBranches.length,
      unmergedBranchList: git.unmergedBranches.slice(0, 12),
      mainCommits: git.mainCommits.slice(0, 5),
      worktrees: Math.max(0, git.worktrees.length - 1),
      changedFiles: git.changedFilesCount,
      usageSummary: formatPlanUsageLines(usage.claude, usage.gemini, now),
      usageBars,
      attention,
    };
  }

  getAttentionSummary(): PmAttentionSummary {
    return this.attentionSummary;
  }

  /** Recompute attention across every project Chud Code knows and broadcast if changed. */
  async recomputeAllAttention(): Promise<PmAttentionSummary> {
    if (this.attentionInflight) return this.attentionInflight;
    const job = this.doRecomputeAllAttention().finally(() => {
      this.attentionInflight = null;
    });
    this.attentionInflight = job;
    return job;
  }

  private async doRecomputeAllAttention(): Promise<PmAttentionSummary> {
    const snap = this.store.getSnapshot();
    const now = this.now();
    const pendingConfirmations = this.deps.getPendingConfirmations();
    const pendingApprovals = this.deps.getPendingApprovals();
    const byProject: Record<string, PmAttentionItem[]> = {};
    let total = 0;

    await Promise.all(
      snap.projects.map(async (project: Project) => {
        const [statusFiles, git] = await Promise.all([
          readProjectStatusFiles(project.path),
          this.getGitFresh(project.path),
        ]);
        const items = computeProjectAttention({
          project,
          sessions: snap.sessions,
          pendingConfirmations,
          pendingApprovals,
          git,
          statusFileTexts: statusFiles.map((f) => ({ name: f.relPath, content: f.content })),
          isSessionBusy: this.deps.isSessionBusy,
          now,
        });
        if (items.length > 0) {
          byProject[project.id] = items;
          total += items.length;
        }
      })
    );

    const summary: PmAttentionSummary = { total, byProject, updatedAt: now };
    this.setAttentionSummary(summary);
    return summary;
  }

  private updateSingleProjectAttention(projectId: string, items: PmAttentionItem[], now: number): void {
    const nextByProject: Record<string, PmAttentionItem[]> = { ...this.attentionSummary.byProject };
    if (items.length > 0) nextByProject[projectId] = items;
    else delete nextByProject[projectId];
    let total = 0;
    for (const list of Object.values(nextByProject)) total += list.length;
    this.setAttentionSummary({ total, byProject: nextByProject, updatedAt: now });
  }

  private setAttentionSummary(summary: PmAttentionSummary): void {
    this.attentionSummary = summary;
    const sig = JSON.stringify(
      Object.entries(summary.byProject)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([pid, list]) => [pid, list.map((i) => `${i.id}|${i.kind}|${i.title}|${i.detail || ''}`)])
    );
    if (sig !== this.lastEmittedSig) {
      this.lastEmittedSig = sig;
      this.emit({ type: 'pm-attention-updated', pmAttention: summary });
    }
  }

  /** Debounced refresh triggered by live stream events. */
  scheduleAttentionRefresh(delayMs = ATTENTION_DEBOUNCE_MS): void {
    if (this.attentionTimer) clearTimeout(this.attentionTimer);
    this.attentionTimer = setTimeout(() => {
      this.attentionTimer = null;
      void this.recomputeAllAttention().catch(() => {});
    }, delayMs);
    this.attentionTimer.unref?.();
  }

  /** Wired to main.ts broadcast(). */
  observe(event: StreamEventPayload): void {
    if (
      event.type === 'confirmation-requested' ||
      event.type === 'confirmation-resolved' ||
      event.type === 'session-approval-requested' ||
      event.type === 'session-approval-resolved' ||
      event.type === 'run-finished'
    ) {
      this.scheduleAttentionRefresh();
    }
  }

  dispose(): void {
    if (this.attentionTimer) {
      clearTimeout(this.attentionTimer);
      this.attentionTimer = null;
    }
  }
}
