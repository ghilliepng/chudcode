// Direct streaming chat with an OpenAI-compatible server (Unsloth Studio, LM Studio, llama.cpp).
// No agent harness in between: the model gets the conversation and nothing else, exactly like typing
// into the server's own chat window. Sampling settings are left to the server.

export interface LocalToolCall {
  id: string;
  name: string;
  /** Raw JSON text as the model wrote it. */
  arguments: string;
}

export interface LocalChatMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  /** assistant messages that asked for tools */
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  /** tool messages answer one call */
  tool_call_id?: string;
}

export interface LocalChatUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface LocalChatHandlers {
  onContent(text: string): void;
  onReasoning(text: string): void;
}

export interface LocalChatResult {
  usage?: LocalChatUsage;
  finishReason?: string;
  toolCalls: LocalToolCall[];
}

/** Keeps the newest messages that fit in `maxChars` (about 4 chars per token). The last message always stays. */
export function trimHistory(messages: LocalChatMessage[], maxChars: number): LocalChatMessage[] {
  const out: LocalChatMessage[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const len = messages[i].content.length + (messages[i].tool_calls?.reduce((n, c) => n + c.function.arguments.length, 0) ?? 0);
    if (out.length > 0 && used + len > maxChars) break;
    out.unshift(messages[i]);
    used += len;
  }
  // A conversation must not start with an assistant turn
  // ...and must not start with a tool result whose assistant tool_calls message was cut off
  while (out.length > 1 && (out[0].role === 'assistant' || out[0].role === 'tool')) out.shift();
  return out;
}

/** Default request budget (about 60k tokens of the ~104k window, leaving room for the reply). */
export const LOCAL_CHAT_MAX_CHARS = 240_000;
/** One tool result may add at most this much to the conversation. */
export const TOOL_OUTPUT_MAX_CHARS = 20_000;
/** All tool results of one turn together may add at most this much. */
export const TOOL_TURN_BUDGET_CHARS = 120_000;

/** Caps tool output per result and per turn; tells the model when it was cut. Call `cap` for each result. */
export function createToolOutputBudget(perResult = TOOL_OUTPUT_MAX_CHARS, perTurn = TOOL_TURN_BUDGET_CHARS) {
  let left = perTurn;
  return {
    cap(output: string): string {
      const allowed = Math.max(0, Math.min(perResult, left));
      if (output.length <= allowed) {
        left -= output.length;
        return output;
      }
      left -= allowed;
      return `${output.slice(0, allowed)}
[Output truncated: ${output.length - allowed} more characters were cut to keep the conversation within the context limit.]`;
    },
  };
}

/** Parses one SSE `data:` payload; returns null for keep-alives / [DONE] / junk. */
export function parseSseData(
  data: string
): {
  content?: string;
  reasoning?: string;
  usage?: LocalChatUsage;
  finishReason?: string;
  toolCalls?: { index: number; id?: string; name?: string; arguments?: string }[];
} | null {
  const t = data.trim();
  if (!t || t === '[DONE]') return null;
  let j: any;
  try {
    j = JSON.parse(t);
  } catch {
    return null;
  }
  if (j?.error) throw new Error(String(j.error?.message || JSON.stringify(j.error)).slice(0, 500));
  const choice = j?.choices?.[0];
  const delta = choice?.delta || {};
  const out: ReturnType<typeof parseSseData> = {};
  if (typeof delta.content === 'string' && delta.content) out.content = delta.content;
  if (Array.isArray(delta.tool_calls)) {
    out.toolCalls = delta.tool_calls.map((tc: any, i: number) => ({
      index: Number.isInteger(tc?.index) ? tc.index : i,
      id: typeof tc?.id === 'string' ? tc.id : undefined,
      name: typeof tc?.function?.name === 'string' ? tc.function.name : undefined,
      arguments: typeof tc?.function?.arguments === 'string' ? tc.function.arguments : undefined,
    }));
  }
  const r = delta.reasoning_content ?? delta.reasoning;
  if (typeof r === 'string' && r) out.reasoning = r;
  if (j?.usage && typeof j.usage === 'object') {
    out.usage = {
      inputTokens: Number(j.usage.prompt_tokens) || 0,
      outputTokens: Number(j.usage.completion_tokens) || 0,
    };
  }
  if (choice?.finish_reason) out.finishReason = String(choice.finish_reason);
  return out;
}

export async function streamLocalChat(opts: {
  base: string;
  key: string;
  model: string;
  messages: LocalChatMessage[];
  tools?: unknown[];
  signal: AbortSignal;
  handlers: LocalChatHandlers;
  /** Max wait for the first bytes; a cold model load takes about a minute. */
  firstByteTimeoutMs: number;
  /** Max silence between stream chunks once data has started. Default 120 s. */
  idleTimeoutMs?: number;
  /** Request budget in characters; the history is re-trimmed to this on every call. */
  maxChars?: number;
  /** For tests. */
  fetchImpl?: typeof fetch;
}): Promise<LocalChatResult> {
  const { base, key, model, signal, handlers } = opts;
  if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  // Re-trim on every call: a long tool loop grows the conversation past the context window otherwise.
  let nSys = 0;
  while (nSys < opts.messages.length && opts.messages[nSys].role === 'system') nSys++;
  const sysMsgs = opts.messages.slice(0, nSys);
  const sysChars = sysMsgs.reduce((n, m) => n + m.content.length, 0);
  const messages = [
    ...sysMsgs,
    ...trimHistory(opts.messages.slice(nSys), Math.max(0, (opts.maxChars ?? LOCAL_CHAT_MAX_CHARS) - sysChars)),
  ];
  const idleMs = opts.idleTimeoutMs ?? 120_000;
  let idledOut = false;
  // Aborts on the caller's signal, or if nothing at all arrives within the first-byte timeout.
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  let timedOut = false;
  let timer: NodeJS.Timeout | null = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, opts.firstByteTimeoutMs);
  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const armIdle = () => {
    clearTimer();
    timer = setTimeout(() => {
      idledOut = true;
      ctl.abort();
    }, idleMs);
  };
  try {
    let res: Response;
    try {
      res = await (opts.fetchImpl ?? fetch)(`${base}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          stream_options: { include_usage: true },
          ...(opts.tools?.length ? { tools: opts.tools } : {}),
        }),
        signal: ctl.signal,
      });
    } catch (e) {
      if (signal.aborted) throw e;
      if (timedOut) throw new Error(`No response from ${base} within ${Math.round(opts.firstByteTimeoutMs / 1000)} s.`);
      const code = (e as { cause?: { code?: string } })?.cause?.code;
      throw new Error(`Server not reachable at ${base}${code ? ` (${code})` : ''}.`);
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 400);
      if (res.status === 401 || res.status === 403) throw new Error(`Server rejected the API key (${res.status}).`);
      throw new Error(`Server answered ${res.status}${body ? `: ${body}` : ''}`);
    }
    if (!res.body) throw new Error('Server sent an empty response.');

    const result: LocalChatResult = { toolCalls: [] };
    const calls = new Map<number, LocalToolCall>();
    const decoder = new TextDecoder();
    let buf = '';
    const handleLine = (line: string) => {
      if (!line.startsWith('data:')) return;
      const p = parseSseData(line.slice(5));
      if (!p) return;
      if (p.reasoning) handlers.onReasoning(p.reasoning);
      if (p.content) handlers.onContent(p.content);
      if (p.usage) result.usage = p.usage;
      if (p.finishReason) result.finishReason = p.finishReason;
      for (const tc of p.toolCalls || []) {
        const cur = calls.get(tc.index) || { id: '', name: '', arguments: '' };
        if (tc.id) cur.id = tc.id;
        // Some servers resend the whole name in every chunk; only append genuinely new pieces
        if (tc.name && !cur.name.endsWith(tc.name)) cur.name += tc.name;
        if (tc.arguments) cur.arguments += tc.arguments;
        calls.set(tc.index, cur);
      }
    };
    const reader = res.body.getReader();
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (e) {
        if (signal.aborted) throw e;
        if (timedOut) throw new Error(`No response from ${base} within ${Math.round(opts.firstByteTimeoutMs / 1000)} s.`);
        if (idledOut) throw new Error(`The server at ${base} stopped sending data for ${Math.round(idleMs / 1000)} s; gave up.`);
        throw new Error(`Connection to ${base} dropped mid-reply.`);
      }
      if (chunk.done) break;
      armIdle(); // data is flowing: from here on only a long silence counts as a stall
      buf += decoder.decode(chunk.value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        handleLine(buf.slice(0, nl).replace(/\r$/, ''));
        buf = buf.slice(nl + 1);
      }
    }
    if (buf.trim()) handleLine(buf.trim());
    result.toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => ({ ...c, id: c.id || `call_${i}` }));
    return result;
  } finally {
    clearTimer();
    signal.removeEventListener('abort', onAbort);
  }
}
