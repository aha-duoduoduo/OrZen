import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import WebSocket from 'ws';
import type { Log } from '../../contracts/extensions.ts';
import { readLines } from '../../contracts/line-process.ts';
import { MACHINES_PATH } from '../../contracts/machines.ts';
import { TUNNEL_PROGRAM } from '../../contracts/tunnel.ts';

const TAILCAT = 'tailcat://tunnel/';
const HANDSHAKE_MS = 20_000;
/// A direct route answers at once when it is reachable; one on another network only times out,
/// before the tunnel's is tried.
const DIRECT_MS = 5_000;
/// A session's traffic can be large: a picture, a file a tool read.
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/// How this Host reaches other Hosts' routes: a `ws://` route as it is, a Tailcat one through a
/// forward of this machine's tunnel program, which keeps running while the Host does.
export class Routes {
  #tunnels = new Map<string, { child: ChildProcess; port: Promise<number> }>();
  #log: Log;

  constructor(log: Log = () => {}) {
    this.#log = log;
  }

  /// The route as an address on this machine's side: `ws://host:port`. `name` is the machine's,
  /// for the log.
  async base(route: string, name?: string): Promise<string> {
    return route.startsWith(TAILCAT) ? `ws://127.0.0.1:${await this.#tunnel(route.slice(TAILCAT.length), name)}` : route.replace(/\/+$/, '');
  }

  /// A connection to the machines path of the Host at `route`, its messages kept from the start:
  /// the first can come with the answer that opens it.
  async open(route: string, name?: string): Promise<{ socket: WebSocket; handshake: Handshake }> {
    const socket = new WebSocket(`${await this.base(route, name)}${MACHINES_PATH}`, {
      handshakeTimeout: route.startsWith(TAILCAT) ? HANDSHAKE_MS : DIRECT_MS, maxPayload: MAX_FRAME_BYTES
    });
    const handshake = new Handshake(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
      // Answered with something else: the answer is read off and the connection closed, or both
      // stay open, as ws leaves them to whoever listens for this.
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        reject(new Error(`对方返回 ${response.statusCode}`));
        socket.on('error', () => {});
        socket.terminate();
      });
    });
    socket.removeAllListeners('error');
    socket.on('error', () => socket.terminate());
    return { socket, handshake };
  }

  /// An HTTP request to the Host at `route`.
  async fetch(route: string, path: string, headers: Record<string, string>, signal?: AbortSignal, name?: string): Promise<Response> {
    return fetch(`${(await this.base(route, name)).replace(/^ws/, 'http')}${path}`, { headers, ...(signal ? { signal } : {}) });
  }

  stop(): void {
    for (const { child } of this.#tunnels.values()) child.kill('SIGTERM');
    this.#tunnels.clear();
  }

  /// The local port of a forward through another Host's tunnel, kept running. What it says of its
  /// path goes to the log when it changes: which way a connection that dropped had gone.
  #tunnel(address: string, name = 'tunnel'): Promise<number> {
    const known = this.#tunnels.get(address);
    if (known) return known.port;
    if (!existsSync(TUNNEL_PROGRAM)) return Promise.reject(new Error('这台主机没有隧道程序'));
    const child = spawn(TUNNEL_PROGRAM, ['forward', '--address', address], { stdio: ['ignore', 'pipe', 'ignore'] });
    let last = '';
    const port = new Promise<number>((resolve, reject) => {
      readLines(child.stdout!, line => {
        try {
          const message = JSON.parse(line) as { event?: string; port?: number; status?: TunnelStatus };
          if (message.event === 'listening' && message.port) resolve(message.port);
          const status = message.status;
          if (message.event !== 'status' || !status) return;
          const now = `${status.state} ${status.path ?? ''} ${status.relayOnly ? 'relay-only' : ''} ${status.error ? 'error' : ''}`;
          if (now === last) return;
          last = now;
          this.#log('machines.tunnel', {
            machine: name, state: status.state, path: status.path ?? null, rttMs: status.rttMs ?? null,
            loss: status.loss ?? null, relayOnly: Boolean(status.relayOnly), error: status.error?.slice(0, 120) ?? null
          });
        } catch { /* not a message */ }
      });
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`隧道退出了（${code}）`)));
    });
    // Ended at any time, a signal from the system among others: the next connection starts another.
    // Its port was kept as long as no exit code came, and a process a signal ended has none.
    const forget = () => { if (this.#tunnels.get(address)?.child === child) this.#tunnels.delete(address); };
    child.once('exit', forget);
    child.once('error', forget);
    port.catch(() => this.#tunnels.delete(address));
    this.#tunnels.set(address, { child, port });
    return port;
  }
}

/// What a forward reports of itself every few seconds (`Tunnel/forward.go`).
interface TunnelStatus {
  state?: string;
  path?: string;
  rttMs?: number;
  loss?: number;
  relayOnly?: boolean;
  error?: string;
}

/// Messages of a connection being set up, in order, until the channel takes it over with those
/// that came early: a peer that finished first may already be sending.
export class Handshake {
  #socket: WebSocket;
  #queue: string[] = [];
  #closed = false;
  #wake: (() => void) | null = null;
  #listener = (raw: WebSocket.RawData) => {
    this.#queue.push(String(raw));
    this.#wake?.();
  };

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.on('message', this.#listener);
    socket.once('close', () => {
      this.#closed = true;
      this.#wake?.();
    });
  }

  async next<T = Record<string, any>>(): Promise<T> {
    const deadline = Date.now() + HANDSHAKE_MS;
    while (!this.#queue.length) {
      if (this.#closed) throw new Error('连接断开了');
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('对方没有回应');
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, left);
        this.#wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.#wake = null;
    }
    return JSON.parse(this.#queue.shift()!) as T;
  }

  send(message: unknown): void {
    this.#socket.send(JSON.stringify(message));
  }

  /// Stops listening; what came after the handshake, for the channel.
  release(): string[] {
    this.#socket.off('message', this.#listener);
    return this.#queue.splice(0);
  }
}
