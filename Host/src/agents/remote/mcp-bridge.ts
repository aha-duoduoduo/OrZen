import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { CONVERSATION_VARIABLE } from '../../contracts/agents.ts';
import { errorText, unlessGivenUp } from '../../contracts/errors.ts';
import type { Log } from '../../contracts/extensions.ts';
import { readLines, stopProcess } from '../../contracts/line-process.ts';
import { collectServerSecrets, sanitizeDiagnosticLine, sanitizeRpcError } from '../../contracts/sanitize.ts';
import { withWslEnv } from '../../contracts/ucu.ts';

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const INITIALIZE_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 2_000;
const STDERR_LINES_LIMIT = 8;
const STDERR_PARTIAL_MAX_BYTES = 4_096;
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const IDEMPOTENT_METHODS = new Set(['tools/list', 'resources/list', 'resources/templates/list', 'prompts/list', 'ping']);

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

export interface McpBridge {
  call(message: unknown, signal: AbortSignal): Promise<unknown>;
  /// Stops any running process or cached session so idle/offline bridges release resources, while
  /// allowing a subsequent call to restart and re-handshake automatically.
  suspend(): Promise<void>;
  close(): Promise<void>;
}

function initializeParams(raw: Record<string, unknown> | null): Record<string, unknown> {
  // The bridge does not forward server-initiated requests (roots, elicitation, sampling), so
  // advertise empty client capabilities rather than the lender agent's capabilities.
  const base = raw ?? { protocolVersion: DEFAULT_PROTOCOL_VERSION, clientInfo: { name: 'orzen-host', version: '1.0.0' } };
  return { ...base, capabilities: {} };
}

class SessionExpiredError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super('MCP 服务会话已失效（404）');
    this.sessionId = sessionId;
  }
}

export class HttpMcpBridge implements McpBridge {
  #url: string;
  #headers: Record<string, string>;
  #secrets: string[];
  #readySession: { id: string | null; initResult: unknown } | null = null;
  #initParams: Record<string, unknown> | null = null;
  #initializing: Promise<RpcMessage> | null = null;
  #controllers = new Set<AbortController>();
  #closed = false;

  constructor(url: string, headers: Record<string, string> = {}) {
    this.#url = url;
    this.#headers = headers;
    this.#secrets = collectServerSecrets({ url, headers });
  }

  async call(raw: unknown, signal: AbortSignal): Promise<unknown> {
    if (this.#closed) throw new Error('MCP 服务已关闭');
    const message = (raw ?? {}) as RpcMessage;
    if (message.method === 'initialize') {
      if (this.#readySession) return { jsonrpc: '2.0', id: message.id, result: this.#readySession.initResult };
      const reply = await this.#initialize(message.params ?? null, signal);
      return sanitizeRpcReply(reply, message.id, 'MCP 服务初始化失败', this.#secrets);
    }
    if (!this.#readySession && this.#initParams !== null) {
      const initReply = await this.#initialize(this.#initParams, signal);
      if (initReply.error) throw new Error(errorFromRpc(initReply.error, 'HTTP', this.#secrets));
    }
    const usedSession = this.#readySession?.id ?? null;
    try {
      return (await this.#post(message, usedSession, signal)).reply;
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      // Only clear the session generation that actually expired; never wipe a newer session
      // established by a concurrent re-handshake.
      if (this.#readySession?.id === error.sessionId) {
        this.#readySession = null;
      }
      if (!IDEMPOTENT_METHODS.has(message.method ?? '')) {
        throw new Error('MCP 服务会话已失效（404），请重试');
      }
      const initReply = await this.#initialize(this.#initParams, signal);
      if (initReply.error) throw new Error(errorFromRpc(initReply.error, 'HTTP', this.#secrets));
      return (await this.#post(message, this.#readySession?.id ?? null, signal)).reply;
    }
  }

  async #initialize(params: Record<string, unknown> | null, signal: AbortSignal): Promise<RpcMessage> {
    if (params) this.#initParams = params;
    if (this.#readySession) return { jsonrpc: '2.0', result: this.#readySession.initResult };
    if (!this.#initializing) {
      this.#initializing = (async () => {
        const controller = this.#track(INITIALIZE_TIMEOUT_MS);
        try {
          // Never reuse an expired session id on a fresh handshake; commit id + initResult
          // atomically only after `notifications/initialized` succeeds.
          const { reply, sessionId } = await this.#post(
            { jsonrpc: '2.0', id: 1, method: 'initialize', params: initializeParams(this.#initParams) },
            null,
            controller.signal
          );
          if (!reply) {
            return { jsonrpc: '2.0', error: { code: -32603, message: 'MCP 服务没有返回初始化结果' } };
          }
          if (!reply.error && 'result' in reply) {
            // `serveRpc` drops notifications with no id (HTTP 202), so complete the MCP handshake
            // directly here with the session id returned by `initialize` before caching success.
            await this.#notifyInitialized(sessionId, controller.signal);
            this.#readySession = { id: sessionId, initResult: reply.result };
          }
          return reply;
        } finally {
          controller.release();
        }
      })().finally(() => { this.#initializing = null; });
    }
    return unlessGivenUp(this.#initializing, signal);
  }

  async #notifyInitialized(sessionId: string | null, signal: AbortSignal): Promise<void> {
    const response = await fetch(this.#url, {
      method: 'POST', signal,
      headers: {
        ...this.#headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {})
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
    });
    // 2xx/202 is standard; 405 means a stateless endpoint does not accept notifications.
    if (!response.ok && response.status !== 405) {
      throw new Error(`MCP 服务初始化通知返回 ${response.status}`);
    }
  }

  async #post(message: RpcMessage, sentSession: string | null, signal: AbortSignal): Promise<{ reply: RpcMessage | null; sessionId: string | null }> {
    const tracked = this.#track(null, signal);
    try {
      const response = await fetch(this.#url, {
        method: 'POST', signal: tracked.signal,
        headers: {
          ...this.#headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
          ...(sentSession ? { 'mcp-session-id': sentSession } : {})
        },
        body: JSON.stringify(message)
      });
      if (response.status === 404 && sentSession) throw new SessionExpiredError(sentSession);
      const sessionId = response.headers.get('mcp-session-id') ?? sentSession;
      if (response.status === 202) return { reply: null, sessionId };
      const text = await response.text();
      if (!response.ok) {
        const said = (() => { try { return (JSON.parse(text) as { error?: unknown }).error; } catch { return null; } })();
        const safe = typeof said === 'string' ? sanitizeDiagnosticLine(said, this.#secrets) : null;
        throw new Error(safe ? safe.slice(0, 200) : `MCP 服务返回 ${response.status}`);
      }
      if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
        return { reply: JSON.parse(text) as RpcMessage, sessionId };
      }
      const id = message.id;
      const answers = text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)) as RpcMessage);
      return { reply: answers.findLast(answer => answer.id === id) ?? null, sessionId };
    } finally {
      tracked.release();
    }
  }

  #track(timeoutMs: number | null, upstream?: AbortSignal): { signal: AbortSignal; release: () => void } {
    const controller = new AbortController();
    this.#controllers.add(controller);
    const onUpstream = () => controller.abort(upstream?.reason);
    if (upstream) {
      if (upstream.aborted) controller.abort(upstream.reason);
      else upstream.addEventListener('abort', onUpstream, { once: true });
    }
    const timer = timeoutMs ? setTimeout(() => controller.abort(new Error('MCP 服务握手超时')), timeoutMs) : null;
    timer?.unref();
    return {
      signal: controller.signal,
      release: () => {
        if (timer) clearTimeout(timer);
        upstream?.removeEventListener('abort', onUpstream);
        this.#controllers.delete(controller);
      }
    };
  }

  async suspend(): Promise<void> {
    for (const controller of this.#controllers) controller.abort();
    this.#controllers.clear();
    this.#readySession = null;
    this.#initializing = null;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.suspend();
  }
}

export interface StdioMcpBridgeOptions {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  /// Configured working directory (must exist if set); falls back to `cwd` when absent.
  explicitCwd?: string;
  cwd: string;
  conversationId: string;
  environment: () => Promise<NodeJS.ProcessEnv>;
  timeoutSeconds?: number;
  onProcess?: (child: ChildProcess) => void;
  log: Log;
}

interface Pending {
  resolve: (value: RpcMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

/// Runs a stdio MCP server on this machine for a borrowed session, forwarding JSON-RPC requests
/// over the Host-to-Host channel. Started lazily on first request so one broken server does not
/// keep the session from opening.
export class StdioMcpBridge implements McpBridge {
  #options: StdioMcpBridgeOptions;
  #secrets: string[];
  #timeoutMs: number;
  #child: ChildProcessWithoutNullStreams | null = null;
  #starting: Promise<ChildProcessWithoutNullStreams> | null = null;
  #initializing: Promise<RpcMessage> | null = null;
  #initResult: unknown = undefined;
  #initParams: Record<string, unknown> | null = null;
  #pending = new Map<number, Pending>();
  #nextId = 1;
  #stderrLines: string[] = [];
  #stderrPartial = '';
  #closed = false;

  constructor(options: StdioMcpBridgeOptions) {
    this.#options = options;
    this.#secrets = collectServerSecrets({ args: options.args, env: options.env });
    this.#timeoutMs = options.timeoutSeconds ? Math.max(options.timeoutSeconds * 1000, INITIALIZE_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  }

  async call(raw: unknown, signal: AbortSignal): Promise<unknown> {
    if (this.#closed) throw new Error(`MCP 服务 ${this.#options.name} 已关闭`);
    const message = (raw ?? {}) as RpcMessage;
    if (message.method === 'initialize') {
      if (this.#child && this.#initResult !== undefined) {
        return { jsonrpc: '2.0', id: message.id, result: this.#initResult };
      }
      const reply = await this.#initialize(message.params ?? null, signal);
      return sanitizeRpcReply(reply, message.id, `MCP 服务 ${this.#options.name} 初始化失败`, this.#secrets);
    }
    await this.#ready(signal);
    const reply = await this.#request(message.method ?? '', message.params, signal, this.#timeoutMs);
    return { ...reply, id: message.id };
  }

  async suspend(): Promise<void> {
    await this.#stopChild(`MCP 服务 ${this.#options.name} 已暂停`);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#stopChild(`MCP 服务 ${this.#options.name} 已关闭`);
  }

  async #stopChild(reason: string): Promise<void> {
    this.#failPending(new Error(reason));
    const child = this.#child ?? (this.#starting ? await this.#starting.catch(() => null) : null);
    this.#child = null;
    this.#starting = null;
    this.#initializing = null;
    this.#initResult = undefined;
    if (child) await stopProcess(child, { terminate: true, graceMs: CLOSE_GRACE_MS });
  }

  async #ready(signal: AbortSignal): Promise<void> {
    await this.#ensureChild();
    if (this.#initResult !== undefined) return;
    const reply = await this.#initialize(this.#initParams, signal);
    if (reply.error) throw new Error(errorFromRpc(reply.error, this.#options.name, this.#secrets));
  }

  async #initialize(params: Record<string, unknown> | null, signal: AbortSignal): Promise<RpcMessage> {
    if (params) this.#initParams = params;
    await this.#ensureChild();
    if (this.#initResult !== undefined) return { jsonrpc: '2.0', result: this.#initResult };
    if (!this.#initializing) {
      const requestParams = initializeParams(this.#initParams);
      this.#initializing = (async () => {
        const reply = await this.#request('initialize', requestParams, new AbortController().signal, Math.min(this.#timeoutMs, INITIALIZE_TIMEOUT_MS));
        if (!reply.error && 'result' in reply) {
          this.#initResult = reply.result;
          // `serveRpc` drops JSON-RPC notifications with no id (HTTP 202), so complete the handshake here.
          this.#write({ jsonrpc: '2.0', method: 'notifications/initialized' });
        }
        return reply;
      })().finally(() => { this.#initializing = null; });
    }
    return unlessGivenUp(this.#initializing, signal);
  }

  async #ensureChild(): Promise<ChildProcessWithoutNullStreams> {
    if (this.#closed) throw new Error(`MCP 服务 ${this.#options.name} 已关闭`);
    if (this.#child) return this.#child;
    if (!this.#starting) this.#starting = this.#spawn().finally(() => { this.#starting = null; });
    return this.#starting;
  }

  async #spawn(): Promise<ChildProcessWithoutNullStreams> {
    const baseEnv = await this.#options.environment();
    if (this.#closed) throw new Error(`MCP 服务 ${this.#options.name} 已关闭`);
    if (this.#options.explicitCwd && !existsSync(this.#options.explicitCwd)) {
      throw new Error(`MCP 服务 ${this.#options.name} 的工作目录不存在`);
    }
    const cwd = this.#options.explicitCwd ?? (existsSync(this.#options.cwd) ? this.#options.cwd : homedir());
    const env = withWslEnv({
      ...baseEnv,
      [CONVERSATION_VARIABLE]: this.#options.conversationId,
      ...this.#options.env
    }, [CONVERSATION_VARIABLE, ...Object.keys(this.#options.env ?? {})]);
    this.#stderrLines = [];
    this.#stderrPartial = '';
    const child = spawn(this.#options.command, this.#options.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', error => {
        const safe = sanitizeDiagnosticLine(errorText(error), this.#secrets) ?? error.name;
        reject(new Error(`启动 MCP 服务 ${this.#options.name} 失败：${safe.slice(0, 200)}`));
      });
    });
    if (this.#closed) {
      await stopProcess(child, { terminate: true, graceMs: CLOSE_GRACE_MS });
      throw new Error(`MCP 服务 ${this.#options.name} 已关闭`);
    }
    this.#child = child;
    this.#initResult = undefined;
    this.#options.onProcess?.(child);
    child.stdin.on('error', () => undefined);
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => this.#noteStderr(chunk));
    readLines(child.stdout, line => this.#onLine(line));
    child.on('error', error => {
      this.#options.log('remote.mcp.stdio.error', { server: this.#options.name, error: sanitizeDiagnosticLine(error.message, this.#secrets) ?? error.name });
    });
    child.once('exit', (code, sig) => {
      if (this.#child === child) {
        this.#child = null;
        this.#initResult = undefined;
      }
      this.#flushStderr();
      const safe = this.#stderrLines.join('\n');
      const last = this.#stderrLines.at(-1) ?? '';
      if (!this.#closed) {
        this.#options.log('remote.mcp.stdio.exited', { server: this.#options.name, code, signal: sig, ...(safe ? { stderr: safe } : {}) });
      }
      const detail = last ? `：${last.slice(0, 200)}` : '';
      this.#failPending(new Error(`MCP 服务 ${this.#options.name} 已退出${code !== null ? `（退出码 ${code}）` : sig ? `（信号 ${sig}）` : ''}${detail}`));
    });
    return child;
  }

  #noteStderr(chunk: string): void {
    this.#stderrPartial += chunk;
    let end = this.#stderrPartial.indexOf('\n');
    while (end >= 0) {
      const line = sanitizeDiagnosticLine(this.#stderrPartial.slice(0, end), this.#secrets);
      this.#stderrPartial = this.#stderrPartial.slice(end + 1);
      if (line) {
        this.#stderrLines.push(line);
        if (this.#stderrLines.length > STDERR_LINES_LIMIT) this.#stderrLines.shift();
      }
      end = this.#stderrPartial.indexOf('\n');
    }
    this.#stderrPartial = tailUtf8(this.#stderrPartial, STDERR_PARTIAL_MAX_BYTES);
  }

  #flushStderr(): void {
    const line = sanitizeDiagnosticLine(this.#stderrPartial, this.#secrets);
    this.#stderrPartial = '';
    if (line) {
      this.#stderrLines.push(line);
      if (this.#stderrLines.length > STDERR_LINES_LIMIT) this.#stderrLines.shift();
    }
  }

  #onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const message = parsed as RpcMessage;
    // Server-initiated request: answer ping and reject others so the server does not hang.
    if (typeof message.method === 'string' && message.id !== undefined && message.id !== null) {
      if (message.method === 'ping') this.#write({ jsonrpc: '2.0', id: message.id, result: {} });
      else this.#write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.timer);
    pending.cleanup();
    pending.resolve(message);
  }

  #request(method: string, params: Record<string, unknown> | undefined, signal: AbortSignal, timeoutMs: number): Promise<RpcMessage> {
    if (signal.aborted) return Promise.reject(new Error('已取消'));
    if (!this.#child) return Promise.reject(new Error(`MCP 服务 ${this.#options.name} 没有运行`));
    const wireId = this.#nextId++;
    return new Promise<RpcMessage>((resolve, reject) => {
      const cancel = (reason: string) => {
        if (!this.#pending.delete(wireId)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.#write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: wireId, reason } });
        reject(new Error(reason));
      };
      const onAbort = () => cancel('已取消');
      const timer = setTimeout(() => cancel(`MCP 服务 ${this.#options.name} 响应超时`), timeoutMs);
      timer.unref();
      signal.addEventListener('abort', onAbort, { once: true });
      this.#pending.set(wireId, {
        resolve, reject, timer,
        cleanup: () => signal.removeEventListener('abort', onAbort)
      });
      this.#write({ jsonrpc: '2.0', id: wireId, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  #write(message: RpcMessage): void {
    if (!this.#child || this.#child.stdin.destroyed) return;
    try {
      this.#child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      // Exit handler settles pending calls.
    }
  }

  #failPending(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.cleanup();
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

function sanitizeRpcReply(reply: RpcMessage, id: string | number | null | undefined, fallback: string, secrets: readonly string[]): RpcMessage {
  if ('error' in reply && reply.error !== undefined) {
    return { jsonrpc: '2.0', id, error: sanitizeRpcError(reply.error, fallback, secrets) };
  }
  return { ...reply, id };
}

function errorFromRpc(error: unknown, name: string, secrets: readonly string[]): string {
  const clean = sanitizeRpcError(error, '', secrets);
  return clean.message ? `MCP 服务 ${name} 初始化失败：${clean.message}` : `MCP 服务 ${name} 初始化失败`;
}

function tailUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  let start = buf.byteLength - maxBytes;
  // Skip UTF-8 continuation bytes (10xxxxxx) so we never cut a multi-byte character in half.
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString('utf8');
}
