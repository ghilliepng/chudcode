/**
 * Pure attention-detection rules for the Project Manager badge and attention list.
 *
 * Detects three classes of items that need the user:
 *  - `decision`: pending tool/question confirmation, session-management approval card,
 *    or an active session whose latest assistant reply asks the user for a decision.
 *  - `play_check`: play check / playtest owed in a status file (HANDOFF.md) or requested
 *    by a session's latest unanswered reply.
 *  - `merge_ready`: an unmerged git branch ahead of main whose owning session is not
 *    currently running, or an explicit unchecked merge-ready item in a status file.
 */
import type {
  PendingConfirmationRequest,
  PmAttentionItem,
  PmGitState,
  Project,
  Session,
  SessionApprovalRequest,
} from './types';
import { isResumeScheduled } from './autoResume';

/** Ignore idle unanswered session heuristics older than this so ancient chats never linger on the badge. */
export const ATTENTION_IDLE_MAX_AGE_MS = 14 * 24 * 3600_000;

const PLAY_CHECK_RE =
  /\b(play[\s-]?check|play[\s-]?test(?:ing)?|test in[- ]?game|test in (?:unreal|unity|godot|editor|pie)|verify in[- ]?(?:game|play|pie|editor)|needs? a play[\s-]?check|owed a play[\s-]?check|ready (?:for|to) play[\s-]?test)\b/i;

const MERGE_READY_TEXT_RE =
  /\b(ready to merge|merge[- ]ready|ready for merge|waiting (?:on|for) merge|awaiting merge)\b/i;

const DECISION_PHRASE_RE =
  /\b(would you like|do you want|should i|which (?:one|option|approach|direction)|let me know|please confirm|want me to|ready to proceed|how would you like|waiting (?:on|for) your|your call|need your (?:input|decision|approval|ok))\b/i;

const PLAY_CHECK_HEADING_RE = /^#{1,4}\s+.*(?:play[\s-]?check|play[\s-]?test)/i;
const CHECKBOX_OPEN_RE = /^\s*[-*]\s*\[\s\]\s+(.+)$/;
const BULLET_RE = /^\s*[-*]\s+(.+)$/;
const CHECKBOX_DONE_RE = /^\s*[-*]\s*\[[xX]\]/;

function stripCodeFences(text: string): string {
  return text.replace(/```[\s\S]*?```/g, '').trim();
}

function lastMessageIsAssistant(session: Session): { text: string; timestamp: number } | null {
  if (session.messagesLoaded !== false && session.messages.length > 0) {
    const last = session.messages[session.messages.length - 1];
    if (!last || last.role !== 'assistant' || last.isError) return null;
    const content = (last.content || '').trim();
    if (!content) return null;
    return { text: content, timestamp: last.timestamp || session.updatedAt };
  }
  const prev = session.lastMessagePreview;
  if (!prev || prev.role !== 'assistant' || prev.isError) return null;
  const text = (session.lastAssistantPreview || prev.content || '').trim();
  if (!text) return null;
  return { text, timestamp: prev.timestamp || session.updatedAt };
}

export function textAsksForDecision(rawText: string): boolean {
  const cleaned = stripCodeFences(rawText);
  if (!cleaned) return false;
  const tail = cleaned.slice(-420);
  const lines = tail
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1] || '';
  if (/\?\s*[)"'\]]*$/.test(lastLine)) return true;
  return DECISION_PHRASE_RE.test(tail);
}

export function textRequestsPlayCheck(rawText: string): boolean {
  const cleaned = stripCodeFences(rawText);
  if (!cleaned) return false;
  const tail = cleaned.slice(-600);
  return PLAY_CHECK_RE.test(tail);
}

/** Extract open play-check items from a project status file (e.g. HANDOFF.md). */
export function extractStatusFilePlayChecks(markdown: string): string[] {
  if (!markdown) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  let inPlaySection = false;
  let inFence = false;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^#{1,4}\s+/.test(line)) {
      inPlaySection = PLAY_CHECK_HEADING_RE.test(line);
      continue;
    }
    if (CHECKBOX_DONE_RE.test(line)) continue;
    const openCheck = CHECKBOX_OPEN_RE.exec(line);
    if (openCheck) {
      const text = openCheck[1].trim();
      if (inPlaySection || PLAY_CHECK_RE.test(text)) {
        const key = text.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          out.push(text.slice(0, 140));
        }
      }
      continue;
    }
    if (inPlaySection) {
      const bullet = BULLET_RE.exec(line);
      if (bullet) {
        const text = bullet[1].trim();
        if (text && !/^none\b|^nothing\b|^all (?:clear|done|checked)\b|^\(none\)/i.test(text)) {
          const key = text.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            out.push(text.slice(0, 140));
          }
        }
      }
    }
  }
  return out.slice(0, 8);
}

/** Extract unchecked explicit "ready to merge" items from a status file. */
export function extractStatusFileMergeReady(markdown: string): string[] {
  if (!markdown) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  let inFence = false;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || CHECKBOX_DONE_RE.test(line)) continue;
    const openCheck = CHECKBOX_OPEN_RE.exec(line);
    if (openCheck && MERGE_READY_TEXT_RE.test(openCheck[1])) {
      const text = openCheck[1].trim();
      const key = text.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(text.slice(0, 140));
      }
    }
  }
  return out.slice(0, 6);
}

export interface ComputeProjectAttentionInput {
  project: Project;
  sessions: Session[];
  pendingConfirmations: PendingConfirmationRequest[];
  pendingApprovals: SessionApprovalRequest[];
  git?: PmGitState | null;
  statusFileTexts?: { name: string; content: string }[];
  isSessionBusy?: (sessionId: string) => boolean;
  now?: number;
}

export function computeProjectAttention(input: ComputeProjectAttentionInput): PmAttentionItem[] {
  const { project, sessions, pendingConfirmations, pendingApprovals, git, statusFileTexts = [] } = input;
  const now = input.now ?? Date.now();
  const isBusy = input.isSessionBusy ?? ((id: string) => sessions.some((s) => s.id === id && s.status === 'running'));
  const items: PmAttentionItem[] = [];

  const projectSessions = sessions.filter((s) => s.projectId === project.id && !s.originToolUseId);
  const projectSessionIds = new Set(projectSessions.map((s) => s.id));
  const sessionById = new Map(projectSessions.map((s) => [s.id, s]));
  const sessionHasHardDecision = new Set<string>();

  // 1. Live tool/plan/question confirmation requests
  for (const conf of pendingConfirmations) {
    if (!projectSessionIds.has(conf.sessionId)) continue;
    const s = sessionById.get(conf.sessionId);
    if (!s || s.archived) continue;
    sessionHasHardDecision.add(s.id);
    items.push({
      id: `confirm:${conf.id}`,
      projectId: project.id,
      projectName: project.name,
      kind: 'decision',
      title: `${s.title}: ${conf.title || conf.displayName}`,
      detail: conf.kind === 'question' ? 'Waiting on your answer' : conf.kind === 'plan' ? 'Plan approval needed' : 'Permission needed',
      sessionId: s.id,
      timestamp: conf.createdAt,
    });
  }

  // 2. Live session-management approval cards (proposals, offers, model switches, archives, deletes)
  for (const app of pendingApprovals) {
    const belongs =
      projectSessionIds.has(app.fromSessionId) || app.targetSessionIds.some((tid) => projectSessionIds.has(tid));
    if (!belongs) continue;
    sessionHasHardDecision.add(app.fromSessionId);
    items.push({
      id: `approval:${app.id}`,
      projectId: project.id,
      projectName: project.name,
      kind: 'decision',
      title: app.title,
      detail: `Asked by ${app.fromTitle}`,
      sessionId: app.fromSessionId,
      timestamp: app.createdAt,
    });
  }

  // 3. Active non-PM sessions: play check requested, decision/question pending, or rate-limited without resume
  const runningBranches = new Set<string>();
  const branchToSession = new Map<string, Session>();
  for (const s of projectSessions) {
    if (s.worktree?.branch) {
      branchToSession.set(s.worktree.branch, s);
      if (isBusy(s.id) || s.status === 'running') runningBranches.add(s.worktree.branch);
    }
    if (s.archived || s.isProjectManager) continue;
    if (isBusy(s.id) || s.status === 'running') continue;

    if (s.status === 'rate_limited' && !isResumeScheduled(s.autoResume)) {
      const gaveUp = Boolean((s.autoResume as { gaveUp?: boolean } | undefined)?.gaveUp);
      items.push({
        id: `ratelimit:${s.id}`,
        projectId: project.id,
        projectName: project.name,
        kind: 'decision',
        title: `${s.title} hit a usage limit`,
        detail: gaveUp ? 'Auto-resume gave up' : 'Needs resume or handoff',
        sessionId: s.id,
        timestamp: s.updatedAt,
      });
      continue;
    }

    if (sessionHasHardDecision.has(s.id)) continue;
    const last = lastMessageIsAssistant(s);
    if (!last) continue;
    if (now - last.timestamp > ATTENTION_IDLE_MAX_AGE_MS) continue;

    if (textRequestsPlayCheck(last.text)) {
      items.push({
        id: `playcheck:sess:${s.id}`,
        projectId: project.id,
        projectName: project.name,
        kind: 'play_check',
        title: `Play check: ${s.title}`,
        detail: last.text.replace(/\s+/g, ' ').slice(0, 120),
        sessionId: s.id,
        branch: s.worktree?.branch,
        timestamp: last.timestamp,
      });
    } else if (textAsksForDecision(last.text)) {
      items.push({
        id: `decision:sess:${s.id}`,
        projectId: project.id,
        projectName: project.name,
        kind: 'decision',
        title: `${s.title} is waiting on you`,
        detail: last.text.replace(/\s+/g, ' ').slice(0, 120),
        sessionId: s.id,
        branch: s.worktree?.branch,
        timestamp: last.timestamp,
      });
    }
  }

  // 4. Unmerged branches ahead of main whose owning session isn't actively running
  const reportedBranches = new Set<string>();
  if (git?.isRepo) {
    for (const br of git.unmergedBranches) {
      if (br.ahead <= 0) continue;
      if (runningBranches.has(br.name)) continue;
      const owner = branchToSession.get(br.name);
      // Flag branches owned by an idle/archived session, or claude/* worktree branches ahead of main
      const isTrackedBranch = Boolean(owner) || br.name.startsWith('claude/');
      if (!isTrackedBranch) continue;
      reportedBranches.add(br.name.toLowerCase());
      items.push({
        id: `merge:branch:${br.name}`,
        projectId: project.id,
        projectName: project.name,
        kind: 'merge_ready',
        title: `Merge ready: ${br.name}`,
        detail: `${br.ahead} commit${br.ahead === 1 ? '' : 's'} ahead of ${git.mainBranch}${br.subject ? ` · ${br.subject}` : ''}`,
        sessionId: owner && !owner.archived ? owner.id : undefined,
        branch: br.name,
      });
    }
  }

  // 5. Status files (HANDOFF.md etc.): open play checks and explicit unchecked merge-ready items
  const seenFilePlay = new Set<string>();
  const seenFileMerge = new Set<string>();
  for (const file of statusFileTexts) {
    for (const text of extractStatusFilePlayChecks(file.content)) {
      const key = text.toLowerCase();
      if (seenFilePlay.has(key)) continue;
      seenFilePlay.add(key);
      items.push({
        id: `playcheck:file:${file.name}:${seenFilePlay.size}`,
        projectId: project.id,
        projectName: project.name,
        kind: 'play_check',
        title: `Play check (${file.name})`,
        detail: text,
      });
    }
    for (const text of extractStatusFileMergeReady(file.content)) {
      const key = text.toLowerCase();
      if (seenFileMerge.has(key)) continue;
      // Avoid duplicating if the line names a branch we already reported from git
      if ([...reportedBranches].some((b) => key.includes(b))) continue;
      seenFileMerge.add(key);
      items.push({
        id: `merge:file:${file.name}:${seenFileMerge.size}`,
        projectId: project.id,
        projectName: project.name,
        kind: 'merge_ready',
        title: `Merge ready (${file.name})`,
        detail: text,
      });
    }
  }

  return items;
}
