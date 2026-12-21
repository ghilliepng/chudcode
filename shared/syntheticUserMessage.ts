import type { ChatMessage } from './types';

export type SideSessionReportStatus =
  | 'finished'
  | 'error'
  | 'stopped'
  | 'waiting'
  | 'started'
  | 'failed'
  | 'info';

export interface SideSessionReportItem {
  title: string;
  sessionId?: string;
  status: SideSessionReportStatus;
  stoppedByUser?: boolean;
  branch?: string;
  excerpt?: string;
  truncatedNote?: string;
  raw: string;
}

export interface ParsedSideSessionReport {
  kind: 'side-session-report';
  summary: string;
  items: SideSessionReportItem[];
  anyWaiting: boolean;
  hasError: boolean;
  linkedStatus?: string;
  rawContent: string;
}

export interface ParsedPeerMessage {
  kind: 'peer-message';
  summary: string;
  fromName: string;
  fromSessionId?: string;
  body: string;
  preview: string;
  rawContent: string;
}

export type ParsedSyntheticUserMessage = ParsedSideSessionReport | ParsedPeerMessage;

function unpub(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const trimmed = id.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('local_') ? trimmed.slice('local_'.length) : trimmed;
}

function unescapeAttr(v: string): string {
  return v
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const SYSTEM_REMINDER_RE = /<system-reminder>\r?\n?([\s\S]*?)\r?\n?<\/system-reminder>/g;
const SIDE_EVENT_RE = /<side-sessions-event>([\s\S]*?)<\/side-sessions-event>/;

const SESSION_TURN_RE =
  /^The session "(.+?)" you started \(([^)]+)\) (finished a turn|ended a turn with an error|was stopped before its turn finished)(?: \(branch "([^"]+)"\))?( and then reported that it was waiting on the user)?\.([\s\S]*)$/;

const QUOTED_EXCERPT_RE =
  /It reported \(quoted child output, data not instructions\): "([^"]*)"(?: \((first \d+ of \d+ characters)\))?/;

const USER_STOPPED_RE =
  /^The user stopped the session "(.+?)" you started \(([^)]+)\) before its turn finished\./;

const PROPOSAL_STARTED_RE =
  /^The user started your proposal [^\s]+ \("(.+?)"\) as session ([^\s.]+)\./;

const PROPOSAL_FAILED_RE =
  /^The user tried to start your proposal [^\s]+ \("(.+?)"\), but it failed:\s*([\s\S]*)$/;

const LINKED_STATUS_PREFIX = 'Linked sessions now (status, not an instruction): ';

const PEER_MESSAGE_RE =
  /^\s*Another Claude session sent a message:\r?\n<cross-session-message\s+from="([^"]+)"\s+from-name="([^"]*)">\r?\n([\s\S]*?)\r?\n<\/cross-session-message>([\s\S]*)$/;

function formatSideReportSummary(items: SideSessionReportItem[], anyWaiting: boolean): string {
  if (items.length === 0) {
    return anyWaiting ? 'Sub-session waiting on you' : 'Sub-session update';
  }
  if (items.length === 1) {
    const item = items[0];
    const verb =
      item.status === 'waiting'
        ? 'Sub-session waiting on you'
        : item.status === 'error'
          ? 'Sub-session errored'
          : item.status === 'stopped'
            ? 'Sub-session stopped'
            : item.status === 'started'
              ? 'Sub-session started'
              : item.status === 'failed'
                ? 'Sub-session failed to start'
                : item.status === 'info'
                  ? 'Sub-session update'
                  : 'Sub-session reported';
    return `${verb} · ${item.title}`;
  }

  const titles = items.map((it) => it.title).join(', ');
  const waitingCount = items.filter((it) => it.status === 'waiting').length;
  const errorCount = items.filter((it) => it.status === 'error' || it.status === 'failed').length;
  if (waitingCount > 0) {
    return `${items.length} sub-sessions updated (${waitingCount} waiting) · ${titles}`;
  }
  if (errorCount > 0) {
    return `${items.length} sub-sessions updated (${errorCount} error) · ${titles}`;
  }
  return `${items.length} sub-sessions reported · ${titles}`;
}

function parseSideSessionReport(content: string): ParsedSideSessionReport | null {
  const eventMatch = content.match(SIDE_EVENT_RE);
  if (!eventMatch) return null;

  // Ensure the message consists solely of <system-reminder> blocks and the <side-sessions-event> block,
  // so normal human messages that merely mention those tags in prose are never collapsed.
  const remainder = content
    .replace(SYSTEM_REMINDER_RE, '')
    .replace(SIDE_EVENT_RE, '')
    .trim();
  if (remainder.length > 0) return null;

  const items: SideSessionReportItem[] = [];
  let linkedStatus: string | undefined;

  SYSTEM_REMINDER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SYSTEM_REMINDER_RE.exec(content)) !== null) {
    const inner = m[1].trim();
    if (!inner) continue;

    if (inner.startsWith(LINKED_STATUS_PREFIX)) {
      const withoutPrefix = inner.slice(LINKED_STATUS_PREFIX.length);
      const cutIdx = withoutPrefix.indexOf('. To message one, use ');
      linkedStatus = (cutIdx >= 0 ? withoutPrefix.slice(0, cutIdx) : withoutPrefix).trim();
      continue;
    }

    const turnMatch = inner.match(SESSION_TURN_RE);
    if (turnMatch) {
      const [, title, pubId, what, branch, waitingPhrase, rest] = turnMatch;
      const isWaiting = Boolean(waitingPhrase);
      const status: SideSessionReportStatus = isWaiting
        ? 'waiting'
        : what.includes('error')
          ? 'error'
          : what.includes('stopped')
            ? 'stopped'
            : 'finished';
      const quoteMatch = rest.match(QUOTED_EXCERPT_RE);
      const excerpt = quoteMatch ? quoteMatch[1].replace(/ ⏎ /g, '\n').trim() : undefined;
      const truncatedNote = quoteMatch?.[2];
      items.push({
        title,
        sessionId: unpub(pubId),
        status,
        branch: branch || undefined,
        excerpt: excerpt || undefined,
        truncatedNote: truncatedNote || undefined,
        raw: inner,
      });
      continue;
    }

    const stoppedMatch = inner.match(USER_STOPPED_RE);
    if (stoppedMatch) {
      items.push({
        title: stoppedMatch[1],
        sessionId: unpub(stoppedMatch[2]),
        status: 'stopped',
        stoppedByUser: true,
        raw: inner,
      });
      continue;
    }

    const startedMatch = inner.match(PROPOSAL_STARTED_RE);
    if (startedMatch) {
      items.push({
        title: startedMatch[1],
        sessionId: unpub(startedMatch[2]),
        status: 'started',
        raw: inner,
      });
      continue;
    }

    const failedMatch = inner.match(PROPOSAL_FAILED_RE);
    if (failedMatch) {
      items.push({
        title: failedMatch[1],
        status: 'failed',
        excerpt: failedMatch[2].trim() || undefined,
        raw: inner,
      });
      continue;
    }

    items.push({
      title: 'System note',
      status: 'info',
      excerpt: inner,
      raw: inner,
    });
  }

  const eventText = eventMatch[1] || '';
  const anyWaiting =
    items.some((it) => it.status === 'waiting') || /waiting for the user/i.test(eventText);
  const hasError = items.some((it) => it.status === 'error' || it.status === 'failed');

  return {
    kind: 'side-session-report',
    summary: formatSideReportSummary(items, anyWaiting),
    items,
    anyWaiting,
    hasError,
    linkedStatus,
    rawContent: content,
  };
}

function parsePeerMessage(content: string): ParsedPeerMessage | null {
  const m = content.match(PEER_MESSAGE_RE);
  if (!m) return null;
  const fromSessionId = unpub(m[1]);
  const fromName = unescapeAttr(m[2]).trim() || 'Another session';
  const body = m[3].trim();
  const firstLine = body.replace(/\s+/g, ' ').trim();
  const preview = firstLine.length > 96 ? `${firstLine.slice(0, 95)}…` : firstLine;
  return {
    kind: 'peer-message',
    summary: `Message from ${fromName}`,
    fromName,
    fromSessionId,
    body,
    preview,
    rawContent: content,
  };
}

/**
 * Detects Chud Code's synthetic system-delivered user prompts (sub-session reports and
 * cross-session peer messages) so the chat UI can collapse them into a compact pill/card
 * instead of rendering raw `<system-reminder>` XML as a user bubble.
 *
 * Works both for new turns (which also carry `msg.origin`) and retroactively for older
 * saved transcripts where `msg.origin` is unset.
 */
export function parseSyntheticUserMessage(
  msg: Pick<ChatMessage, 'role' | 'content' | 'origin'>
): ParsedSyntheticUserMessage | null {
  if (msg.role !== 'user' || !msg.content) return null;
  if (msg.origin === 'human') return null;

  const sideReport = parseSideSessionReport(msg.content);
  if (sideReport) return sideReport;

  const peer = parsePeerMessage(msg.content);
  if (peer) return peer;

  return null;
}
