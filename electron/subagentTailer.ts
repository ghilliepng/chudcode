import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ChatMessage, Session, ToolActivity } from '../shared/types';
import { detach } from '../shared/detach';

export interface SubagentTailerCallbacks {
  onUpdate: (childSession: Session) => void;
  onComplete: (childSession: Session, childConversationId: string | null) => void;
}

function fileUriToPath(uri: string): string {
  const cleaned = uri.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, '');
  try {
    return decodeURIComponent(cleaned).replace(/\//g, path.sep);
  } catch {
    return cleaned.replace(/\//g, path.sep);
  }
}

function unwrapTranscriptArg(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function summarizeSubagentTool(name: string, args: unknown): string {
  if (!args || typeof args !== 'object') return name;
  const obj = args as Record<string, unknown>;
  for (const key of ['toolSummary', 'description', 'CommandLine', 'command', 'Path', 'path', 'file_path', 'Query', 'query']) {
    const val = unwrapTranscriptArg(obj[key]).trim();
    if (val) {
      if (key === 'Path' || key === 'path' || key === 'file_path') {
        return `${name} ${path.basename(val)}`;
      }
      return `${name}: ${val.slice(0, 76)}`;
    }
  }
  return name;
}

export function getBrainRoot(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
}

/** agy conversation ids are UUID-like; anything else (e.g. `..\..`) must not become a path segment. */
export function isSafeConvId(convId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(convId);
}

export function getTranscriptPathForConv(convId: string, brainRoot?: string): string | null {
  if (!isSafeConvId(convId)) return null;
  const root = brainRoot ? path.resolve(brainRoot) : getBrainRoot();
  if (/^[\\/]{2}/.test(root)) return null;
  const candidate = path.join(root, convId, '.system_generated', 'logs', 'transcript.jsonl');
  return confineToBrainRoot(candidate, root);
}

/**
 * `logAbsoluteUri` is read out of transcript text that tool output can influence, so only accept
 * files inside agy's brain dir. This blocks reading arbitrary local files into the sidebar and
 * UNC paths (touching `\\host\share` would leak NTLM credentials).
 */
export function confineToBrainRoot(candidate: string, brainRoot?: string): string | null {
  if (/^[\\/]{2}/.test(candidate)) return null;
  const root = brainRoot ? path.resolve(brainRoot) : getBrainRoot();
  if (/^[\\/]{2}/.test(root)) return null;
  const resolved = path.resolve(candidate);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}


/** Largest slice read from a transcript per poll, so one tick never allocates more than this. */
const MAX_READ_PER_TICK = 8 * 1024 * 1024;

export interface AppendedRead {
  /** Complete lines (each ending in a newline in the file) found after `offset`, joined as text. */
  lines: string[];
  /** Text after the last newline that was read (a line still being written), if the slice reached EOF. */
  partial: string;
  /** Offset to resume from: just past the last complete line. */
  nextOffset: number;
  size: number;
}

/**
 * Read only the bytes appended after `offset`. A file smaller than `offset` (truncated/replaced)
 * restarts from 0. Files of any size work: each call reads at most MAX_READ_PER_TICK.
 */
export function readAppendedLines(
  filePath: string,
  offset: number,
  maxBytes: number = MAX_READ_PER_TICK
): AppendedRead | null {
  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    let start = offset;
    if (st.size < start) start = 0;
    const want = Math.min(st.size - start, maxBytes);
    if (want <= 0) return { lines: [], partial: '', nextOffset: start, size: st.size };
    const buf = Buffer.allocUnsafe(want);
    fd = fs.openSync(filePath, 'r');
    let got = 0;
    while (got < want) {
      const n = fs.readSync(fd, buf, got, want - got, start + got);
      if (n <= 0) break;
      got += n;
    }
    const data = buf.subarray(0, got);
    const lastNl = data.lastIndexOf(10);
    const complete = lastNl >= 0 ? data.subarray(0, lastNl + 1).toString('utf8') : '';
    const reachedEof = start + got >= st.size;
    if (lastNl < 0 && !reachedEof) {
      // One line longer than the slice: skip it up to its next newline so reading never stalls here
      let pos = start + got;
      const scan = Buffer.allocUnsafe(1024 * 1024);
      let next = st.size;
      scanLoop: for (;;) {
        const n = fs.readSync(fd, scan, 0, scan.length, pos);
        if (n <= 0) break;
        const k = scan.subarray(0, n).indexOf(10);
        if (k >= 0) {
          next = pos + k + 1;
          break scanLoop;
        }
        pos += n;
      }
      return { lines: [], partial: '', nextOffset: next, size: st.size };
    }
    const partial = reachedEof ? data.subarray(lastNl + 1).toString('utf8') : '';
    const lines = complete ? complete.split(/\r?\n/) : [];
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return { lines, partial, nextOffset: start + lastNl + 1, size: st.size };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Offset where the line at index (pieces - 4) begins, where pieces = text.split('\n').length of the
 * whole file (what the old whole-file snapshot used). Streams the file; never holds it in memory.
 */
export function snapshotLineStartOffset(filePath: string): number | null {
  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(1024 * 1024);
    const ring: number[] = [0]; // start offsets of the last 4 pieces
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      for (let i = 0; i < n; i++) {
        if (buf[i] === 10) {
          ring.push(pos + i + 1);
          if (ring.length > 4) ring.shift();
        }
      }
      pos += n;
    }
    return ring.length >= 4 ? ring[0] : 0;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function syncMessageLegacyFields(msg: ChatMessage): void {
  if (!msg.blocks || msg.blocks.length === 0) return;
  msg.content = msg.blocks
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join('\n\n');
  const thought = msg.blocks
    .filter((b): b is { type: 'thinking'; text: string } => b.type === 'thinking')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join('\n\n');
  msg.thinking = thought || undefined;
}

/**
 * Watches an Antigravity (`agy`) subagent's live `transcript.jsonl` and streams every
 * thinking block, tool call, tool result, and assistant response directly into its
 * nested Chud Code sidebar sub-session — then detects completion and notifies the parent.
 */
export class AntigravitySubagentTailer {
  private pollTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private completed = false;
  private childConvId: string | null = null;
  private childTranscriptPath: string | null = null;
  private lastChildStepIndex = -1;
  /** Byte offset in the parent transcript from which the report check continues. */
  private parentReportOffset = 0;
  /** Byte offset in the parent transcript for subagent discovery (-1 = not started yet). */
  private discoverOffset = -1;
  private childOffset = 0;
  private lastPlannerDoneAt = 0;
  private lastPlannerHadTools = true;
  private parentReportSeenAt = 0;
  private lastChildFileSize = 0;
  private readonly startedAt = Date.now();
  private readonly childMsg: ChatMessage;

  constructor(
    private readonly parentCliSessionId: string,
    private readonly childSession: Session,
    private readonly claimedConvIds: Set<string>,
    private readonly callbacks: SubagentTailerCallbacks,
    initialChildConvId?: string,
    /** Id of the spawning tool call; when given, the creation line mentioning it wins over order. */
    private readonly toolCallId?: string
  ) {
    let msg = childSession.messages[childSession.messages.length - 1];
    if (!msg || msg.role !== 'assistant') {
      msg = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '',
        thinking: '',
        tools: [],
        blocks: [],
        timestamp: Date.now(),
        startedAt: Date.now(),
        provider: childSession.provider,
        model: childSession.model,
      };
      childSession.messages.push(msg);
    } else if (!msg.startedAt) {
      msg.startedAt = Date.now();
    }
    this.childMsg = msg;
    if (!childSession.stateDetail) {
      childSession.stateDetail = 'Starting up…';
    }

    if (initialChildConvId) {
      this.attachChildConversation(initialChildConvId);
    }
    this.snapshotParentLineCount();
    this.start();
  }

  getChildSessionId(): string {
    return this.childSession.id;
  }

  getChildConversationId(): string | null {
    return this.childConvId;
  }

  private snapshotParentLineCount(): void {
    try {
      const parentPath = getTranscriptPathForConv(this.parentCliSessionId);
      const off = parentPath ? snapshotLineStartOffset(parentPath) : null;
      if (off !== null) this.parentReportOffset = off;
    } catch {
      // ignore
    }
  }

  private attachChildConversation(convId: string, uriHint?: string): void {
    if (this.childConvId || !isSafeConvId(convId)) return;
    this.childConvId = convId;
    this.claimedConvIds.add(convId);
    this.childSession.cliSessionId = convId;
    this.childTranscriptPath =
      (uriHint ? confineToBrainRoot(fileUriToPath(uriHint)) : null) || getTranscriptPathForConv(convId);
  }

  private start(): void {
    if (this.pollTimer || this.stopped) return;
    this.pollTimer = setInterval(() => this.tick(), 450);
    // Immediate first tick
    setTimeout(() => this.tick(), 150);
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private tryDiscoverChildConversation(): void {
    if (this.childConvId) return;
    this.attachFallbackCandidate();
    if (this.childConvId) return;
    try {
      const parentPath = getTranscriptPathForConv(this.parentCliSessionId);
      if (!parentPath) return;
      if (this.discoverOffset < 0) {
        // First look: only the tail of the file matters (the last 25 lines were scanned before)
        let size = 0;
        try {
          size = fs.statSync(parentPath).size;
        } catch {
          return;
        }
        const window = 4 * 1024 * 1024;
        this.discoverOffset = Math.max(0, size - window);
        if (this.discoverOffset > 0) {
          const probe = readAppendedLines(parentPath, this.discoverOffset, window);
          if (!probe) return;
          this.discoverOffset = probe.nextOffset;
          this.scanForSubagent(probe.lines.slice(1)); // first line may be cut
          return;
        }
      }
      const r = readAppendedLines(parentPath, this.discoverOffset);
      if (!r) return;
      this.discoverOffset = r.nextOffset;
      this.scanForSubagent(r.lines);
    } catch {
      // ignore transient read errors
    }
  }

  /** Creation lines seen but not yet attached (only used while waiting for a tool-call-id match). */
  private pendingCandidates: { convId: string; uri?: string }[] = [];

  private scanForSubagent(lines: string[]): void {
    // Every new line since the last poll is scanned for "Created the following subagent:"
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line || !line.includes('Created the following subagent:')) continue;
      let parsed: { created_at?: string; content?: string };
      try {
        parsed = JSON.parse(line) as { created_at?: string; content?: string };
      } catch {
        continue;
      }
      const createdMs = parsed.created_at ? Date.parse(parsed.created_at) : Date.now();
      if (Number.isFinite(createdMs) && createdMs < this.startedAt - 15_000) continue;

      const content = parsed.content || '';
      const idMatch = /"conversationId"\s*:\s*"([a-f0-9-]+)"/i.exec(content);
      if (!idMatch) continue;
      const convId = idMatch[1];
      if (this.claimedConvIds.has(convId)) continue;

      const uriMatch = /"logAbsoluteUri"\s*:\s*"([^"]+)"/i.exec(content);
      if (this.toolCallId && !line.includes(this.toolCallId)) {
        // Probably another subagent's: keep it as a fallback in case ids never appear in the log
        this.pendingCandidates.push({ convId, uri: uriMatch?.[1] });
        continue;
      }
      this.attachChildConversation(convId, uriMatch?.[1]);
      return;
    }
    this.attachFallbackCandidate();
  }

  private attachFallbackCandidate(): void {
    if (this.childConvId || !this.pendingCandidates.length) return;
    if (Date.now() - this.startedAt < 5_000) return; // give a tool-call-id match time to show up
    const c = this.pendingCandidates.find((p) => !this.claimedConvIds.has(p.convId));
    if (c) this.attachChildConversation(c.convId, c.uri);
  }

  private checkParentReceivedReport(): boolean {
    if (!this.childConvId) return false;
    try {
      const parentPath = getTranscriptPathForConv(this.parentCliSessionId);
      const r = parentPath ? readAppendedLines(parentPath, this.parentReportOffset) : null;
      if (!r) return false;
      const id = this.childConvId;
      const matches = (line: string): boolean =>
        line.includes(`sender=${id}`) ||
        (line.includes('SYSTEM_MESSAGE') && line.includes(id) && !line.includes('Created the following subagent'));
      for (const line of r.lines) {
        if (line && matches(line)) return true;
      }
      this.parentReportOffset = r.nextOffset;
      // A line still being written is checked too, and re-read next time
      if (r.partial && matches(r.partial)) return true;
    } catch {
      // ignore
    }
    return false;
  }

  private readChildTranscript(): void {
    if (!this.childTranscriptPath || !fs.existsSync(this.childTranscriptPath)) return;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.childTranscriptPath);
    } catch {
      return;
    }

    if (stat.size === this.lastChildFileSize) return;
    this.lastChildFileSize = stat.size;

    const read = readAppendedLines(this.childTranscriptPath, this.childOffset);
    if (read === null) return;
    this.childOffset = read.nextOffset;
    // More than one slice pending: force another pass on the next tick
    if (read.nextOffset < stat.size && !read.partial) this.lastChildFileSize = -1;
    const lines = read.lines;
    let changed = false;
    this.childMsg.blocks = this.childMsg.blocks || [];
    this.childMsg.tools = this.childMsg.tools || [];

    for (const line of lines) {
      if (!line.trim()) continue;
      let step: {
        step_index?: number;
        type?: string;
        status?: string;
        content?: string;
        thinking?: string;
        input_tokens?: number;
        output_tokens?: number;
        cache_read_tokens?: number;
        tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
      };
      try {
        step = JSON.parse(line);
      } catch {
        continue;
      }

      const idx = typeof step.step_index === 'number' ? step.step_index : -1;
      if (idx <= this.lastChildStepIndex) continue;
      this.lastChildStepIndex = idx;

      if (step.type === 'PLANNER_RESPONSE') {
        // Track subagent token usage so Context panel works live inside nested sub-sessions
        const inTok = typeof step.input_tokens === 'number' ? step.input_tokens : 0;
        const outTok = typeof step.output_tokens === 'number' ? step.output_tokens : 0;
        const crTok = typeof step.cache_read_tokens === 'number' ? step.cache_read_tokens : 0;
        if (inTok + outTok + crTok > 0) {
          this.childSession.totalUsage.inputTokens += inTok;
          this.childSession.totalUsage.outputTokens += outTok;
          this.childSession.totalUsage.cacheReadTokens += crTok;
          this.childSession.lastContextTokens = inTok + crTok + outTok;
        }

        // Previous step's tools must have finished before a new planner response
        for (const t of this.childMsg.tools) {
          if (t.status === 'running') {
            t.status = 'done';
            t.completedAt = Date.now();
          }
        }

        if (typeof step.thinking === 'string' && step.thinking.trim()) {
          this.childMsg.blocks.push({ type: 'thinking', text: step.thinking.trim() });
          changed = true;
        }

        const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
        let latestStepDetail: string | null = null;
        for (let c = 0; c < calls.length; c++) {
          const call = calls[c];
          const toolName = String(call.name || 'Tool');
          const lowerTool = toolName.toLowerCase();

          // Render subagent handback / report messages directly as rich assistant markdown
          // (matches Claude Code sub-session reports instead of hiding them inside a tool pill!)
          if (lowerTool === 'send_message' || lowerTool === 'subagenthandback') {
            const reportBody = unwrapTranscriptArg(
              call.args?.Message ?? call.args?.message
            ).trim();
            if (reportBody) {
              this.childMsg.blocks.push({ type: 'text', text: reportBody });
              latestStepDetail = 'Reporting results to parent…';
              changed = true;
              continue;
            }
          }

          const toolId = `sub-${idx}-${c}`;
          const summary = summarizeSubagentTool(toolName, call.args);
          latestStepDetail = summary;
          if (!this.childMsg.tools.some((t) => t.id === toolId)) {
            const tool: ToolActivity = {
              id: toolId,
              name: toolName,
              summary,
              inputPreview: call.args ? detach(JSON.stringify(call.args, null, 2).slice(0, 1200)) : undefined,
              status: 'running',
              startedAt: Date.now(),
            };
            this.childMsg.tools.push(tool);
            this.childMsg.blocks.push({ type: 'tool', toolId });
            changed = true;
          }
        }

        if (latestStepDetail) {
          this.childSession.stateDetail = latestStepDetail;
          changed = true;
        } else if (typeof step.thinking === 'string' && step.thinking.trim()) {
          const firstLine = step.thinking.trim().split(/\r?\n/)[0].trim().slice(0, 96);
          this.childSession.stateDetail = firstLine ? `Thinking: ${firstLine}` : 'Thinking…';
          changed = true;
        } else if (typeof step.content === 'string' && step.content.trim()) {
          this.childSession.stateDetail = 'Writing response…';
          changed = true;
        }

        if (typeof step.content === 'string' && step.content.trim()) {
          // Skip redundant tiny "Sent the summary to the parent agent." footer if we already rendered the full report
          const trimmedContent = step.content.trim();
          const alreadyHasSubstantialText = this.childMsg.blocks.some(
            (b) => b.type === 'text' && b.text.length > 80
          );
          const isTrivialSentNote =
            alreadyHasSubstantialText &&
            trimmedContent.length < 90 &&
            /sent .*(parent|caller|main|summary|report)/i.test(trimmedContent);
          if (!isTrivialSentNote) {
            this.childMsg.blocks.push({ type: 'text', text: trimmedContent });
            changed = true;
          }
        }

        this.lastPlannerHadTools = calls.length > 0;
        if (!this.lastPlannerHadTools && step.status === 'DONE') {
          this.lastPlannerDoneAt = Date.now();
        } else {
          this.lastPlannerDoneAt = 0;
        }
      } else if (step.type === 'GENERIC') {
        // Attach tool output to earliest running tool call
        const running = this.childMsg.tools.find((t) => t.status === 'running');
        if (running) {
          running.status = 'done';
          running.completedAt = Date.now();
          if (typeof step.content === 'string' && step.content.trim()) {
            running.outputPreview = detach(step.content.slice(0, 1500));
          }
          const nextRunning = this.childMsg.tools.find((t) => t.status === 'running');
          this.childSession.stateDetail = nextRunning ? nextRunning.summary : 'Thinking…';
          changed = true;
        }
      }
    }

    if (changed) {
      syncMessageLegacyFields(this.childMsg);
      this.childSession.updatedAt = Date.now();
      this.callbacks.onUpdate(this.childSession);
    }
  }

  private finish(): void {
    if (this.completed) return;
    this.completed = true;
    this.stop();

    // Final read to make sure the very last line was ingested
    this.readChildTranscript();

    for (const t of this.childMsg.tools || []) {
      if (t.status === 'running') {
        t.status = 'done';
        t.completedAt = Date.now();
      }
    }
    this.childMsg.completedAt = Date.now();
    this.childMsg.durationMs = Math.max(
      0,
      this.childMsg.completedAt - (this.childMsg.startedAt || this.childMsg.timestamp)
    );
    syncMessageLegacyFields(this.childMsg);
    this.childSession.status = 'idle';
    this.childSession.stateDetail = undefined;
    this.childSession.updatedAt = Date.now();
    this.callbacks.onComplete(this.childSession, this.childConvId);
  }

  private tick(): void {
    if (this.stopped || this.completed) return;

    if (!this.childConvId) {
      this.tryDiscoverChildConversation();
      // Give up discovery if parent never emitted a subagent creation after 45s
      if (!this.childConvId && Date.now() - this.startedAt > 45_000) {
        this.finish();
      }
      return;
    }

    this.readChildTranscript();

    // 1. Deterministic check: parent transcript received a SYSTEM_MESSAGE from this subagent
    //    Wait 550ms after seeing it so any trailing child step flushes cleanly before closing.
    if (this.parentReportSeenAt === 0 && this.checkParentReceivedReport()) {
      this.parentReportSeenAt = Date.now();
      return;
    }
    if (this.parentReportSeenAt > 0 && Date.now() - this.parentReportSeenAt >= 550) {
      this.finish();
      return;
    }

    // 2. Fallback check: subagent emitted a final DONE planner response with zero tool calls and went quiet
    if (
      !this.lastPlannerHadTools &&
      this.lastPlannerDoneAt > 0 &&
      Date.now() - this.lastPlannerDoneAt > 2500
    ) {
      this.finish();
    }
  }
}
