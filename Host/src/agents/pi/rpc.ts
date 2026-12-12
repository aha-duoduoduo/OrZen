import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { AgentTrace } from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import { LineProcess } from '../../contracts/line-process.ts';

const REQUEST_TIMEOUT_MS = 60_000;

export type PiRecord = Record<string, any>;

/// One `pi --mode rpc` process: commands go in on stdin, responses and session events come out
/// on stdout, one JSON object per line. Responses carry the command's `id`.
export class PiRpc extends EventEmitter<{ event: [PiRecord]; exit: [number | null] }> {
  #process!: LineProcess;
  #next = 1;

  static async start(options: { executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; log: Log; trace?: AgentTrace; onProcess?: (child: ChildProcess) => void }): Promise<PiRpc> {
    const rpc = new PiRpc();
    rpc.#process = await LineProcess.start(options.executable, ['--mode', 'rpc', ...options.args], { cwd: options.cwd, env: options.env }, {
      label: 'Pi', log: (event, details) => options.log(`pi.${event}`, details), trace: options.trace ?? null,
      ...(options.onProcess ? { onStart: options.onProcess } : {}),
      onMessage: record => rpc.#receive(record), onExit: code => rpc.emit('exit', code)
    });
    return rpc;
  }

  /// Sends a command and resolves with its response data; a failed command rejects.
  command<T = any>(type: string, fields: Record<string, unknown> = {}): Promise<T> {
    const id = String(this.#next++);
    return this.#process.call<T>(id, { id, type, ...fields }, type, REQUEST_TIMEOUT_MS);
  }

  send(record: Record<string, unknown>): void {
    this.#process.write(record);
  }

  /// Closing stdin asks Pi to shut down in order; it is killed if it does not.
  stop(): Promise<void> {
    return this.#process.stop({ terminate: false, graceMs: 3_000 });
  }

  #receive(record: PiRecord): void {
    if (record.type === 'response' && typeof record.id === 'string') {
      const outcome = record.success ? { value: record.data ?? null } : { error: new Error(String(record.error ?? `Pi 拒绝了 ${record.command}`)) };
      if (this.#process.settle(record.id, outcome)) return;
    }
    this.emit('event', record);
  }
}
