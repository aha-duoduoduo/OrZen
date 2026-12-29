import { randomBytes } from 'node:crypto';
import type { WebSocket } from 'ws';
import type { AgentDriver, AgentStatus } from './agents.ts';
import { errorText } from './errors.ts';

// Messages between two of the owner's machines' Hosts, across a tunnel that comes and goes. Each side numbers what it sends and keeps it until the other says it has it; after
// a reconnect what is missing goes again and what came twice is dropped. So a turn on the far side
// goes on through a lost connection and nothing it said is lost. A restart of either side is seen by
// its new epoch: what the old process promised is gone, and calls waiting on it fail.

interface Frame {
  s: number;
  a: number;
  /// The sender's numbering: it starts over at 1 when that side resets (a restart it saw of this
  /// one), and the receiver counts again from 0. Without it, a side that reset while the other did
  /// not had every frame it sent dropped as already received (HK, 2026-11-17).
  g?: string;
  ag?: string | null;
  call?: { id: number; method: string; params: unknown };
  result?: { id: number; value?: unknown; error?: { message: string; code?: string } };
  note?: { method: string; params: unknown };
}

export const REMOTE_WORKSPACES = 'remote-workspaces';

/// For each member of an agent, what a machine that borrows it has from the lender's: a method asked
/// over the channel ('call'), or a value sent with the lender's status ('status'); a borrowing
/// machine has each only where the lender's agent has it. Every member is named, so one added to
/// AgentDriver is decided here.
const LENT = {
  id: false, name: false, capabilities: false, options: 'status', configure: false, status: false, ownModel: 'status', askingMode: 'status',
  lends: false, projectRules: 'status', open: false, forSession: false, sessionElsewhere: false, limits: 'call', onLimits: false, rulesFile: false, resetLimits: 'call', queryResets: 'call',
  login: false, startLogin: false, commands: 'call', generate: 'call', contextLimit: 'call', directory: false, memoryFolder: false,
  readsMemory: false, program: false, signedIn: false, updated: false, compactionSummary: 'call', branch: 'call', listSessions: 'call',
  readSession: 'call', sessionMetadata: 'call', historyAttachments: 'status', endWork: 'call', deleteSession: 'call', moveSession: 'call', nativeConfig: false, stop: false
} as const satisfies { readonly [K in keyof AgentDriver]-?: 'call' | 'status' | false };

type Lent<Kind> = { [K in keyof typeof LENT]: typeof LENT[K] extends Kind ? K : never }[keyof typeof LENT];
export type LentMethod = Lent<'call'>;
export type LentHeld = Lent<'status'>;
export type LentArgs<M extends LentMethod> = Parameters<NonNullable<AgentDriver[M]>>;
export type LentResult<M extends LentMethod> = Awaited<ReturnType<NonNullable<AgentDriver[M]>>>;
export const LENT_METHODS = (Object.keys(LENT) as (keyof typeof LENT)[]).filter((key): key is LentMethod => LENT[key] === 'call');
export const LENT_HELD = (Object.keys(LENT) as (keyof typeof LENT)[]).filter((key): key is LentHeld => LENT[key] === 'status');
export type LentValues = { [K in LentHeld]?: NonNullable<AgentDriver[K]> extends (...args: never[]) => infer R ? R : NonNullable<AgentDriver[K]> };

/// What a machine says of an agent it can lend (`lend.status`): `lendable` only when it is installed,
/// signed in and can run without its own file and command tools (`AgentDriver.lends`).
export type LentStatus = AgentStatus & { lendable: boolean; methods: LentMethod[]; held: LentValues };

/// Bytes go over the channel as JSON: as base64, made bytes again on the other side.
export function toWire(value: unknown): unknown {
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString('base64') };
  if (Array.isArray(value)) return value.map(toWire);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toWire(item)]));
  return value;
}

export function fromWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fromWire);
  if (value && typeof value === 'object') {
    const bytes = (value as { $bytes?: unknown }).$bytes;
    if (typeof bytes === 'string' && Object.keys(value).length === 1) return new Uint8Array(Buffer.from(bytes, 'base64'));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fromWire(item)]));
  }
  return value;
}

/// Where a borrowing machine takes calls back for one agent: its tool calls, events and limits.
export function borrowSpace(agent: string): string {
  return `borrow-${agent}`;
}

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

  backlog(): { unacked: number; unackedBytes: number } {
    return { unacked: this.#unacked.length, unackedBytes: this.#unacked.reduce((sum, frame) => sum + frame.text.length, 0) };
  }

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

  call<T = any>(method: string, params: unknown = {}, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(new ChannelError('已取消'));
    const id = this.#nextCall++;
    return new Promise<T>((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      const frame = this.#send({ call: { id, method, params } });
      signal?.addEventListener('abort', () => {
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
