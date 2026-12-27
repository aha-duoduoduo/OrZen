import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import WebSocket from 'ws';
import type { Log } from '../../contracts/extensions.ts';
import { readLines } from '../../contracts/line-process.ts';
import { MACHINES_PATH } from '../../contracts/machines.ts';
import { TUNNEL_PROGRAM } from '../../contracts/tunnel.ts';
import { encrypted } from '../devices.ts';

const TAILCAT = 'tailcat://tunnel/';
const HANDSHAKE_MS = 20_000;
/// A direct route answers at once when it is reachable; one on another network only times out,
/// before the tunnel's is tried.
const DIRECT_MS = 5_000;
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

export class Routes {
  #tunnels = new Map<string, { child: ChildProcess; port: Promise<number> }>();
  #opening = new Set<TLSSocket>();
  #log: Log;
  #isTlsOf: (hostId: string, certificate: Buffer) => boolean;

  constructor(log: Log, isTlsOf: (hostId: string, certificate: Buffer) => boolean) {
    this.#log = log;
    this.#isTlsOf = isTlsOf;
  }

  async base(route: string, name?: string): Promise<string> {
    return route.startsWith(TAILCAT) ? `ws://127.0.0.1:${await this.#tunnel(route.slice(TAILCAT.length), name)}` : encrypted(route).replace(/\/+$/, '');
  }

  /// A TLS connection to the machine `hostId`, its certificate checked before anything is said on
  /// it: the owner's machine by the proof in it, or a proxy in front of it by a public authority.
  #secure(address: URL, hostId: string, signal?: AbortSignal): Promise<TLSSocket> {
    const host = address.hostname.replace(/^\[|\]$/g, '');
    return new Promise((resolve, reject) => {
      const socket = tlsConnect({ host, port: Number(address.port || 443), ...(isIP(host) ? {} : { servername: host }), ALPNProtocols: ['http/1.1'], rejectUnauthorized: false });
      this.#opening.add(socket);
      socket.once('close', () => this.#opening.delete(socket));
      const fail = (error: Error) => {
        signal?.removeEventListener('abort', abort);
        socket.destroy();
        reject(error);
      };
      const abort = () => fail(signal!.reason as Error);
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort);
      const timer = setTimeout(() => fail(new Error('连接超时')), DIRECT_MS);
      socket.once('error', error => {
        clearTimeout(timer);
        // What a Host from before this one took TLS answers with.
        fail((error as NodeJS.ErrnoException).code === 'ERR_SSL_WRONG_VERSION_NUMBER' || (error as NodeJS.ErrnoException).code === 'ERR_SSL_PACKET_LENGTH_TOO_LONG'
          ? new Error('对方的 Host 需要更新：它还不接受加密的连接') : error);
      });
      socket.once('secureConnect', () => {
        clearTimeout(timer);
        this.#opening.delete(socket);
        const certificate = socket.getPeerCertificate().raw;
        if (!socket.authorized && !(certificate && this.#isTlsOf(hostId, certificate))) return fail(new Error('不能确认这条路线上是你的主机'));
        signal?.removeEventListener('abort', abort);
        resolve(socket);
      });
    });
  }

  async open(route: string, hostId: string, name?: string): Promise<{ socket: WebSocket; handshake: Handshake }> {
    const address = `${await this.base(route, name)}${MACHINES_PATH}`;
    const secure = address.startsWith('wss:') ? await this.#secure(new URL(address), hostId) : null;
    const socket = new WebSocket(address, {
      ...secure ? { createConnection: () => secure } : {},
      handshakeTimeout: route.startsWith(TAILCAT) ? HANDSHAKE_MS : DIRECT_MS, maxPayload: MAX_FRAME_BYTES
    });
    const handshake = new Handshake(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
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

  async fetch(route: string, hostId: string, path: string, headers: Record<string, string>, signal?: AbortSignal, name?: string): Promise<Response> {
    const address = `${(await this.base(route, name)).replace(/^ws/, 'http')}${path}`;
    if (!address.startsWith('https:')) return fetch(address, { headers, ...(signal ? { signal } : {}) });
    const secure = await this.#secure(new URL(address), hostId, signal);
    return new Promise((resolve, reject) => {
      const request = httpsRequest(address, { headers, createConnection: () => secure, ...(signal ? { signal } : {}) }, response => {
        const told = Object.entries(response.headers).flatMap(([key, value]) => typeof value === 'string' ? [[key, value] as [string, string]] : []);
        const status = response.statusCode ?? 502;
        const empty = status === 204 || status === 304;
        if (empty) response.resume();
        resolve(new Response(empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, headers: told }));
      });
      request.once('error', error => {
        secure.destroy();
        reject(error);
      });
      request.end();
    });
  }

  stop(): void {
    for (const socket of this.#opening) socket.destroy(new Error('Host 正在关闭'));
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
    const forget = () => { if (this.#tunnels.get(address)?.child === child) this.#tunnels.delete(address); };
    child.once('exit', forget);
    child.once('error', forget);
    port.catch(() => this.#tunnels.delete(address));
    this.#tunnels.set(address, { child, port });
    return port;
  }
}

interface TunnelStatus {
  state?: string;
  path?: string;
  rttMs?: number;
  loss?: number;
  relayOnly?: boolean;
  error?: string;
}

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
