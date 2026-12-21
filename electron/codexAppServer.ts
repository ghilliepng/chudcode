/**
 * JSON-RPC client for `codex app-server` over stdio (one JSON object per line, no "jsonrpc" field
 * needed). OpenAI's documented protocol for third-party clients: Codex CLI keeps its own sign-in
 * (Chud Code never reads ~/.codex/auth.json or calls OpenAI endpoints itself).
 *
 * The client only moves messages: what a notification or server request means is up to the owner
 * (see codexRunner.ts). Server requests nobody handles get a JSON-RPC error, so the server never
 * waits on a reply that will not come.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { InitializeResponse } from '../shared/codexProtocol/generated/InitializeResponse';
import type { InitializeParams } from '../shared/codexProtocol/generated/InitializeParams';

export interface CodexLaunch {
  exe: string;
  prefixArgs: string[];
}

export type CodexRequestId = string | number;

export interface CodexAppServerOptions {
  launch: CodexLaunch;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Extra `-c key=value` overrides etc., placed after `app-server`. */
  extraArgs?: string[];
  /** For log lines only. */
  label: string;
  clientVersion?: string;
  onNotification?: (method: string, params: unknown) => void;
  /** Return true when the request was taken (the owner replies later); false = answered with an error. */
  onServerRequest?: (id: CodexRequestId, method: string, params: unknown) => boolean;
  onExit?: (code: number | null, stderrTail: string) => void;
  /** Tests swap the process for a fake. */
  spawnFn?: (exe: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams;
  /** Kills the process and its children (Windows: taskkill /T). */
  killFn?: (child: ChildProcessWithoutNullStreams) => void;
}

export class CodexRpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown
  ) {
    super(message);
  }
}

const MAX_LINE_CHARS = 32 * 1024 * 1024;
const MAX_STDERR_CHARS = 16 * 1024;
const JSONRPC_METHOD_NOT_FOUND = -32601;

export class CodexAppServer {
  private child: ChildProcessWithoutNullStreams | null = null;
  private seq = 1;
  private readonly pending = new Map<
    CodexRequestId,
    { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout | null }
  >();
  private buf = '';
  private stderrTail = '';
  private exited = false;
  private disposed = false;
  initializeResponse: InitializeResponse | null = null;

  constructor(private readonly opts: CodexAppServerOptions) {}

  get alive(): boolean {
    return !!this.child && !this.exited && !this.disposed;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get process(): ChildProcessWithoutNullStreams | null {
    return this.child;
  }

  getStderrTail(): string {
    return this.stderrTail;
  }

  /** Spawns the server and runs the `initialize` / `initialized` handshake. */
  async start(timeoutMs = 30_000): Promise<InitializeResponse> {
    const args = [...this.opts.launch.prefixArgs, 'app-server', ...(this.opts.extraArgs || [])];
    const spawnFn =
      this.opts.spawnFn ||
      ((exe, a, o) =>
        spawn(exe, a, { cwd: o.cwd, env: o.env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams);
    const child = spawnFn(this.opts.launch.exe, args, { cwd: this.opts.cwd, env: this.opts.env });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdin.on('error', () => {
      // broken pipe after exit: the close handler reports it
    });
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_CHARS);
    });
    const onGone = (code: number | null) => {
      if (this.exited) return;
      this.exited = true;
      this.flushRest();
      const err = new CodexRpcError(
        this.disposed ? 'Codex app-server was stopped.' : `Codex app-server exited${code !== null ? ` with code ${code}` : ''}.`
      );
      for (const [id, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        this.pending.delete(id);
        p.reject(err);
      }
      this.opts.onExit?.(code, this.stderrTail);
    };
    child.on('error', (e) => {
      this.stderrTail = (this.stderrTail + `\n${e.message}`).slice(-MAX_STDERR_CHARS);
      onGone(null);
    });
    child.on('close', (code) => onGone(code));

    const params: InitializeParams = {
      clientInfo: { name: 'chudcode', title: 'Chud Code', version: this.opts.clientVersion || '1.0.0' },
      capabilities: { experimentalApi: false, requestAttestation: false },
    };
    const res = await this.request<InitializeResponse>('initialize', params, timeoutMs);
    this.initializeResponse = res;
    this.notify('initialized');
    return res;
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    if (!this.alive) return Promise.reject(new CodexRpcError('Codex app-server is not running.'));
    const id = this.seq++;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new CodexRpcError(`Codex did not answer ${method} in ${Math.round(timeoutMs / 1000)} s.`));
            }, timeoutMs)
          : null;
      timer?.unref?.();
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      if (!this.write(params === undefined ? { id, method } : { id, method, params })) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(new CodexRpcError('Could not write to Codex app-server.'));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  respond(id: CodexRequestId, result: unknown): void {
    this.write({ id, result });
  }

  respondError(id: CodexRequestId, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (!this.exited) {
      if (this.opts.killFn) this.opts.killFn(child);
      else {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    }
  }

  private write(msg: Record<string, unknown>): boolean {
    const child = this.child;
    if (!child || this.exited || !child.stdin.writable) return false;
    try {
      child.stdin.write(JSON.stringify(msg) + '\n', 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  private onStdout(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.handleLine(line);
    }
    if (this.buf.length > MAX_LINE_CHARS) {
      console.warn(`[codex] skipped a line over ${MAX_LINE_CHARS} characters (${this.opts.label})`);
      this.buf = '';
    }
  }

  private flushRest(): void {
    const rest = this.buf;
    this.buf = '';
    if (rest.trim()) this.handleLine(rest);
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    try {
      this.dispatch(msg);
    } catch (err) {
      console.error(`[codex] handling a message failed (${this.opts.label}):`, err);
    }
  }

  /** Exposed for tests: routes one parsed message. */
  dispatch(msg: Record<string, unknown>): void {
    const id = msg.id as CodexRequestId | undefined;
    const method = typeof msg.method === 'string' ? msg.method : undefined;
    if (id !== undefined && id !== null && method) {
      let taken = false;
      try {
        taken = this.opts.onServerRequest?.(id, method, msg.params) ?? false;
      } catch (err) {
        console.error(`[codex] server request ${method} failed (${this.opts.label}):`, err);
      }
      if (!taken) this.respondError(id, JSONRPC_METHOD_NOT_FOUND, `Chud Code does not handle ${method}.`);
      return;
    }
    if (id !== undefined && id !== null) {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (p.timer) clearTimeout(p.timer);
      const err = msg.error as { code?: number; message?: string; data?: unknown } | undefined;
      if (err) p.reject(new CodexRpcError(String(err.message || `${p.method} failed`), err.code, err.data));
      else p.resolve(msg.result);
      return;
    }
    if (method) this.opts.onNotification?.(method, msg.params);
  }
}
