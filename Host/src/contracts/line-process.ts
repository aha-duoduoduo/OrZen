import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { AgentTrace } from './agents.ts';
import type { Log } from './extensions.ts';

/// Calls `onLine` for each line of a JSON Lines stream. Lines end only at LF (a CR before it is
/// dropped): Node's readline also breaks at U+2028 and U+2029, which may appear inside JSON
/// strings and would cut a record in two.
export function readLines(stream: Readable, onLine: (line: string) => void): void {
  let buffer = '';
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    let end = buffer.indexOf('\n');
    while (end >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, '');
      buffer = buffer.slice(end + 1);
      if (line.trim()) onLine(line);
      end = buffer.indexOf('\n');
    }
  });
}

/// Ends a process and waits until it has: its stdin is closed, which asks it to end; `terminate`
/// sends SIGTERM at once as well. What still runs is sent the next signal each `graceMs` (SIGTERM,
/// then SIGKILL), so a process that ignores SIGTERM does not hold the stop for ever.
export async function stopProcess(child: ChildProcess, { terminate, graceMs }: { terminate: boolean; graceMs: number }): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  child.stdin?.end();
  if (terminate) child.kill('SIGTERM');
  const next: NodeJS.Signals[] = terminate ? ['SIGKILL'] : ['SIGTERM', 'SIGKILL'];
  const timers = next.map((signal, index) => setTimeout(() => child.kill(signal), graceMs * (index + 1)));
  await exited;
  for (const timer of timers) clearTimeout(timer);
}

/// A process spoken to in JSON objects, one per line over stdio, as Codex's app server, Pi's RPC
/// mode, UCU's request stream and the tunnel are: what is sent, the calls waiting for their replies,
/// and the process ending. The owner reads each message (`onMessage`) and settles the calls its
/// replies answer. What the process says on stderr and lines that are no JSON go to `log` as
/// `stderr` and `unparsed`.
export class LineProcess {
  #child: ChildProcessWithoutNullStreams;
  #label: string;
  #trace: AgentTrace | null;
  #pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  #exited = false;

  /// `label` names the program in errors, such as `Codex`.
  private constructor(child: ChildProcessWithoutNullStreams, options: {
    label: string; log: Log; trace: AgentTrace | null; onMessage: (message: Record<string, any>) => void; onExit: (code: number | null) => void;
  }) {
    this.#child = child;
    this.#label = options.label;
    this.#trace = options.trace;
    readLines(child.stdout, line => {
      let message: Record<string, any>;
      try {
        message = JSON.parse(line);
      } catch {
        options.log('unparsed', { line: line.slice(0, 500) });
        return;
      }
      this.#trace?.('in', message);
      options.onMessage(message);
    });
    child.stderr.setEncoding('utf8').on('data', (text: string) => options.log('stderr', { line: text.slice(0, 2000) }));
    // Writing to a process that has just ended fails; its exit tells the owner.
    child.stdin.on('error', () => undefined);
    child.on('error', error => options.log('failed', { error: error.message }));
    child.once('exit', code => {
      this.#exited = true;
      for (const pending of this.#pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`${this.#label} 已退出`));
      }
      this.#pending.clear();
      options.onExit(code);
    });
  }

  /// Starts the process and waits until it runs; `onStart` is given it then.
  static async start(command: string, args: string[], spawnOptions: SpawnOptionsWithoutStdio, options: {
    label: string; log: Log; trace?: AgentTrace | null; onStart?: (child: ChildProcess) => void;
    onMessage: (message: Record<string, any>) => void; onExit: (code: number | null) => void;
  }): Promise<LineProcess> {
    const child = spawn(command, args, { ...spawnOptions, stdio: ['pipe', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    options.onStart?.(child);
    return new LineProcess(child, { ...options, trace: options.trace ?? null });
  }

  get alive(): boolean {
    return !this.#exited;
  }

  /// Sends a message that `settle` answers under `id`; `what` names it if no answer comes in time.
  call<T>(id: string | number, message: Record<string, unknown>, what: string, timeoutMs: number): Promise<T> {
    if (this.#exited) return Promise.reject(new Error(`${this.#label} 已退出`));
    const key = String(id);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(key);
        reject(new Error(`${this.#label} 没有响应 ${what}`));
      }, timeoutMs);
      this.#pending.set(key, { resolve, reject, timer });
      this.write(message);
    });
  }

  /// Answers the call waiting under `id` with a value or an error; false when none waits.
  settle(id: string | number, outcome: { value: unknown } | { error: Error }): boolean {
    const pending = this.#pending.get(String(id));
    if (!pending) return false;
    this.#pending.delete(String(id));
    clearTimeout(pending.timer);
    if ('error' in outcome) pending.reject(outcome.error);
    else pending.resolve(outcome.value);
    return true;
  }

  write(message: Record<string, unknown>): void {
    if (this.#exited) return;
    this.#trace?.('out', message);
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  stop(how: { terminate: boolean; graceMs: number }): Promise<void> {
    return stopProcess(this.#child, how);
  }
}
