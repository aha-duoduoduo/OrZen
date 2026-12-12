import { randomBytes } from 'node:crypto';
import type { WebSocket } from 'ws';
import { errorText } from './errors.ts';

// Messages between two of the owner's machines' Hosts, across a tunnel that comes and goes. Each side numbers what it sends and keeps it until the other says it has it; after
// a reconnect what is missing goes again and what came twice is dropped. So a turn on the far side
// goes on through a lost connection and nothing it said is lost. A restart of either side is seen by
// its new epoch: what the old process promised is gone, and calls waiting on it fail.

interface Frame {
  /// This frame's number, 0 for one that only acknowledges.
  s: number;
  /// The last frame received from the other side.
  a: number;
  /// The sender's numbering: it starts over at 1 when that side resets (a restart it saw of this
  /// one), and the receiver counts again from 0. Without it, a side that reset while the other did
  /// not had every frame it sent dropped as already received (HK, 2026-11-17).
  g?: string;
  /// Which of the receiver's numberings `a` counts: an acknowledgement of an earlier one says
  /// nothing of what is waiting now.
  ag?: string | null;
  /// A call, its answer, or a message that wants none.
  call?: { id: number; method: string; params: unknown };
  result?: { id: number; value?: unknown; error?: { message: string; code?: string } };
  note?: { method: string; params: unknown };
}

/// The folder under the data directory where a Host runs other machines' sessions, a folder for
/// each of theirs.
export const REMOTE_WORKSPACES = 'remote-workspaces';

/// A file of Claude Code's memory of a project, as one machine hands it to another.
export interface MemoryFile {
  name: string;
  text: string;
}
const ACK_DELAY_MS = 200;

export class ChannelError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

export interface ChannelHandlers {
  call(method: string, params: any): unknown;
  note(method: string, params: any): void;
}

export class Channel {
  #handlers: ChannelHandlers;
  #socket: WebSocket | null = null;
  #unacked: { s: number; text: string }[] = [];
  #nextFrame = 1;
  #received = 0;
  /// This side's numbering, and the other side's that `#received` counts.
  #generation = newGeneration();
  #theirs: string | null = null;
  #nextCall = 1;
  #waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  #ackTimer: NodeJS.Timeout | null = null;

  constructor(handlers: ChannelHandlers) {
    this.#handlers = handlers;
  }

  get connected(): boolean {
    return this.#socket !== null;
  }

  /// What the other side has not said it has: messages, and their size in bytes.
  backlog(): { unacked: number; unackedBytes: number } {
    return { unacked: this.#unacked.length, unackedBytes: this.#unacked.reduce((sum, frame) => sum + frame.text.length, 0) };
  }

  /// How much of the other side's messages this side has, for the handshake, and of which of its
  /// numberings.
  get received(): number {
    return this.#received;
  }

  get theirs(): string | null {
    return this.#theirs;
  }

  get generation(): string {
    return this.#generation;
  }

  /// A new connection: drops what the other side has, and sends what it does not. `early` are its
  /// messages that came while it was being set up.
  attach(socket: WebSocket, peerReceived: number, early: string[] = [], peerCounts?: string | null): void {
    this.detach();
    this.#socket = socket;
    // What the other side has of an earlier numbering of this side's is not what it has now.
    if (peerCounts === undefined || peerCounts === this.#generation) this.#acknowledged(peerReceived);
    for (const frame of this.#unacked) socket.send(frame.text);
    socket.on('message', raw => {
      if (this.#socket === socket) this.#frame(JSON.parse(String(raw)) as Frame);
    });
    const gone = () => { if (this.#socket === socket) this.detach(); };
    socket.on('close', gone);
    socket.on('error', gone);
    for (const raw of early) this.#frame(JSON.parse(raw) as Frame);
  }

  detach(): void {
    this.#socket = null;
    if (this.#ackTimer) clearTimeout(this.#ackTimer);
    this.#ackTimer = null;
  }

  /// The other side restarted, or gave up on this one: nothing sent or promised stands.
  reset(reason: string): void {
    this.#unacked = [];
    this.#nextFrame = 1;
    this.#received = 0;
    this.#generation = newGeneration();
    this.#theirs = null;
    const waiting = [...this.#waiting.values()];
    this.#waiting.clear();
    for (const call of waiting) call.reject(new ChannelError(reason, 'gone'));
  }

  /// One whose `signal` aborts while the other side does not have it goes no more; what becomes of
  /// its answer is then the caller's affair.
  call<T = any>(method: string, params: unknown = {}, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(new ChannelError('已取消'));
    const id = this.#nextCall++;
    return new Promise<T>((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      const frame = this.#send({ call: { id, method, params } });
      signal?.addEventListener('abort', () => {
        // Its number goes all the same: the other side counts them.
        const { s, a, g, ag } = JSON.parse(frame.text) as Frame;
        frame.text = JSON.stringify({ s, a, g, ag } satisfies Frame);
      }, { once: true });
    });
  }

  note(method: string, params: unknown = {}): void {
    this.#send({ note: { method, params } });
  }

  #send(body: Pick<Frame, 'call' | 'result' | 'note'>): { s: number; text: string } {
    const s = this.#nextFrame++;
    const text = JSON.stringify({ s, a: this.#received, g: this.#generation, ag: this.#theirs, ...body } satisfies Frame);
    const frame = { s, text };
    this.#unacked.push(frame);
    this.#socket?.send(text);
    return frame;
  }

  #acknowledged(through: number): void {
    let drop = 0;
    while (drop < this.#unacked.length && this.#unacked[drop]!.s <= through) drop += 1;
    if (drop) this.#unacked.splice(0, drop);
  }

  #frame(frame: Frame): void {
    if (frame.g !== undefined && frame.g !== this.#theirs) {
      this.#theirs = frame.g;
      this.#received = 0;
    }
    if (frame.ag === undefined || frame.ag === this.#generation) this.#acknowledged(frame.a);
    if (frame.s === 0) return;
    if (frame.s <= this.#received) return;
    this.#received = frame.s;
    this.#acknowledgeSoon();
    if (frame.call) void this.#answer(frame.call);
    else if (frame.result) this.#settle(frame.result);
    else if (frame.note) this.#handlers.note(frame.note.method, frame.note.params);
  }

  async #answer(call: NonNullable<Frame['call']>): Promise<void> {
    try {
      const value = await this.#handlers.call(call.method, call.params);
      this.#send({ result: { id: call.id, value: value ?? null } });
    } catch (error) {
      this.#send({ result: { id: call.id, error: { message: errorText(error), ...codeOf(error) } } });
    }
  }

  #settle(result: NonNullable<Frame['result']>): void {
    const waiting = this.#waiting.get(result.id);
    if (!waiting) return;
    this.#waiting.delete(result.id);
    if (result.error) waiting.reject(new ChannelError(result.error.message, result.error.code));
    else waiting.resolve(result.value);
  }

  #acknowledgeSoon(): void {
    if (this.#ackTimer) return;
    this.#ackTimer = setTimeout(() => {
      this.#ackTimer = null;
      this.#socket?.send(JSON.stringify({ s: 0, a: this.#received, g: this.#generation, ag: this.#theirs } satisfies Frame));
    }, ACK_DELAY_MS);
    this.#ackTimer.unref();
  }
}

function codeOf(error: unknown): { code?: string } {
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? { code } : {};
}

function newGeneration(): string {
  return randomBytes(6).toString('base64url');
}
