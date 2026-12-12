import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { AgentTrace } from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import { LineProcess } from '../../contracts/line-process.ts';

const REQUEST_TIMEOUT_MS = 120_000;
// Notifications the Host does not use; opting out keeps large diffs and command output off the
// pipe.
const OPT_OUT = [
  'turn/diff/updated',
  'item/commandExecution/outputDelta',
  'command/exec/outputDelta',
  'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated',
  'fuzzyFileSearch/sessionUpdated',
  'fuzzyFileSearch/sessionCompleted'
];

export interface ServerRequest {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
}

interface CodexClientOptions {
  executable: string;
  environment: () => Promise<NodeJS.ProcessEnv>;
  hostVersion: string;
  log: Log;
  trace?: AgentTrace;
  onProcess?: (child: ChildProcess) => void;
}

/// One `codex app-server` process from the user's Codex CLI, shared by every Codex conversation:
/// it serves many threads, and its notifications and requests name the thread they belong to.
/// Messages are JSON objects, one per line, over stdio.
export class CodexAppServer extends EventEmitter<{
  notification: [string, Record<string, unknown>];
  request: [ServerRequest];
  exit: [number | null];
}> {
  #process!: LineProcess;
  #next = 1;
  /// The CLI version, read from the user agent `initialize` reports.
  version: string | null = null;

  static async start(options: CodexClientOptions): Promise<CodexAppServer> {
    const server = new CodexAppServer();
    server.#process = await LineProcess.start(options.executable, ['app-server'], { env: await options.environment() }, {
      label: 'Codex', log: (event, details) => options.log(`codex.${event}`, details), trace: options.trace ?? null,
      ...(options.onProcess ? { onStart: options.onProcess } : {}),
      onMessage: message => server.#receive(message), onExit: code => server.emit('exit', code)
    });
    try {
      const initialized = await server.request<{ userAgent?: string }>('initialize', {
        clientInfo: { name: 'orzen-host', title: 'OrZen', version: options.hostVersion },
        capabilities: { experimentalApi: false, optOutNotificationMethods: OPT_OUT }
      });
      server.version = /\/(\S+)/.exec(initialized.userAgent ?? '')?.[1] ?? null;
    } catch (error) {
      // Not left running: each later try, as each read of the limits, would start another.
      await server.stop();
      throw error;
    }
    server.notify('initialized');
    return server;
  }

  get alive(): boolean {
    return this.#process.alive;
  }

  /// `timeoutMs`: longer for a request that reads much, such as a long thread whole.
  request<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const id = this.#next++;
    return this.#process.call<T>(id, { id, method, params }, method, timeoutMs);
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.#process.write(params ? { method, params } : { method });
  }

  respond(id: number | string, result: unknown): void {
    this.#process.write({ id, result });
  }

  respondError(id: number | string, message: string): void {
    this.#process.write({ id, error: { code: -32601, message } });
  }

  /// Ends the process and waits for it, so the threads it holds are free for the next one.
  stop(): Promise<void> {
    return this.#process.stop({ terminate: true, graceMs: 5_000 });
  }

  #receive(message: Record<string, any>): void {
    if (message.method && message.id !== undefined) {
      this.emit('request', { id: message.id, method: message.method, params: message.params ?? {} });
    } else if (message.method) {
      this.emit('notification', message.method, message.params ?? {});
    } else if (message.id !== undefined) {
      this.#process.settle(message.id, message.error
        ? { error: Object.assign(new Error(String(message.error.message ?? 'Codex 请求失败')), { code: message.error.code }) }
        : { value: message.result });
    }
  }
}
