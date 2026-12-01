import type { WebSocket } from 'ws';
import { ERROR_CODES, errorText, HostError } from '../contracts/errors.ts';
import type { Log } from '../contracts/extensions.ts';
import type { ChangeSet } from '../contracts/records.ts';
import type { TextDelta } from '../core/runner.ts';
import type { Access } from './devices.ts';
import type { ConnectionState, Methods } from './methods.ts';
import { localize, type Language } from '../contracts/language.ts';
import { wireChanges } from './wire.ts';

const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const CODES = new Set<string>(ERROR_CODES);

interface RequestMessage {
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

/// One client or plugin connection. Requests run as they arrive; after `sync` the connection
/// receives the changes of every conversation summary, and the rest for conversations it watches.
export class Connection implements ConnectionState {
  readonly id: string;
  subscribed = false;
  readonly watching = new Set<string>();
  client: string | null = null;
  /// The app's language, from `hello`: what the Host says goes out in it.
  language: Language = 'zh';
  readonly access: Access;
  #socket: WebSocket;
  #methods: Methods;
  #log: Log;

  constructor(id: string, socket: WebSocket, access: Access, methods: Methods, log: Log) {
    this.id = id;
    this.access = access;
    // A paired device is known by the name it was paired with, not by what it says.
    if (access.kind === 'device') this.client = access.device.name;
    this.#socket = socket;
    this.#methods = methods;
    this.#log = log;
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      void this.#receive(String(data));
    });
  }

  publish(changes: ChangeSet): void {
    const watched = <T extends { conversationId: string | null }>(rows: T[]) =>
      rows.filter(row => row.conversationId !== null && this.watching.has(row.conversationId));
    const conversations = this.subscribed
      ? changes.conversations
      : changes.conversations.filter(conversation => this.watching.has(conversation.id));
    const visible = wireChanges({
      seq: changes.seq, conversations, turns: watched(changes.turns), items: watched(changes.items), tasks: watched(changes.tasks)
    });
    if (!visible.conversations.length && !visible.turns.length && !visible.items.length && !visible.tasks.length) return;
    this.#send({ type: 'changes', ...visible });
  }

  delta(delta: TextDelta): void {
    if (this.watching.has(delta.conversationId)) this.#send({ type: 'delta', ...delta });
  }

  /// What an extension pushes to this app.
  deliver(message: Record<string, unknown>): void {
    this.#send(message);
  }

  close(code = 1000, reason = ''): void {
    this.#socket.close(code, reason);
  }

  async #receive(raw: string): Promise<void> {
    let request: RequestMessage;
    try {
      request = JSON.parse(raw) as RequestMessage;
      if (request?.id === undefined || typeof request.method !== 'string') throw new Error('invalid');
    } catch {
      this.#send({ id: null, error: { code: 'invalid', message: '无法解析的请求' } });
      return;
    }
    const handler = this.#methods.resolve(request.method);
    if (!handler) {
      this.#send({ id: request.id, error: { code: 'unknown_method', message: `未知方法 ${request.method}` } });
      return;
    }
    try {
      const result = await handler(request.params ?? {}, this);
      this.#send({ id: request.id, result: result ?? null });
    } catch (error) {
      const message = errorText(error);
      // Extensions that cannot import HostError throw an error with one of the codes.
      const code = error instanceof HostError ? error.code
        : CODES.has(String((error as { code?: unknown })?.code)) ? String((error as { code: string }).code) : 'internal';
      this.#log('request.failed', { connection: this.id, method: request.method, code, error: message });
      this.#send({ id: request.id, error: { code, message } });
    }
  }

  #send(message: unknown): void {
    if (this.#socket.readyState !== this.#socket.OPEN) return;
    // A client that stops reading must not make the Host hold an unbounded backlog for it.
    if (this.#socket.bufferedAmount > MAX_PENDING_BYTES) {
      this.#log('connection.backlog', { connection: this.id, bytes: this.#socket.bufferedAmount });
      this.#socket.terminate();
      return;
    }
    this.#socket.send(JSON.stringify(localize(message, this.language)));
  }
}
