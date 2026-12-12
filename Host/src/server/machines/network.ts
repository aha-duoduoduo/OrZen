import { randomBytes, randomUUID } from 'node:crypto';
import type WebSocket from 'ws';
import type { Log } from '../../contracts/extensions.ts';
import type { Handover, MachineEvent, MachineHandlers, MachineInfo, MachineNetwork, Signed } from '../../contracts/machines.ts';
import { Channel } from '../../contracts/remote-channel.ts';
import { errorText, HostError } from '../../contracts/errors.ts';
import type { Store } from '../../store/store.ts';
import { MachineIdentity, type KnownMachine } from './identity.ts';
import { Handshake, Routes } from './routes.ts';
import { spacedName } from '../../contracts/language.ts';

/// A WebSocket's close reason holds 123 bytes: one in Chinese is cut by bytes, not characters.
export function closeReason(text: string): string {
  let reason = text;
  while (Buffer.byteLength(reason) > 123) reason = reason.slice(0, -1);
  return reason;
}

const PING_MS = 15_000;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const TICKET_MS = 10 * 60_000;
/// Closes the second of two connections both Hosts opened at once.
const DUPLICATE = 4009;

/// What a Host says of itself when two meet.
interface Hello {
  hostId: string;
  name: string;
  /// This run of its Host: another means it restarted.
  epoch: string;
  /// The other Host's run, as this one last saw it.
  peerEpoch: string | null;
  /// How many of the other's messages it has, of that run.
  received: number;
  /// Which numbering of the other's those count (`Channel`): after the other reset its side, the
  /// count says nothing of what it sends now.
  counts?: string | null;
  certificate: Signed | null;
  source: boolean;
  routes: string[];
  machines: KnownMachine[];
  revoked: Signed[];
  /// Keys handed over to the owner's: a Host of the other owner's comes in by them.
  handovers?: Handover[];
}

interface Peer {
  id: string;
  name: string;
  source: boolean;
  epoch: string | null;
  channel: Channel;
  socket: WebSocket | null;
  /// Which Host opened the connection in use.
  dialer: string | null;
  dialing: boolean;
  changed: Set<() => void>;
}

export interface NetworkOptions {
  store: Store;
  hostId: string;
  name: string;
  /// Where this Host answers, as it tells the other machines.
  routes: () => string[];
  /// This Host has the source the others update from.
  source: boolean;
  log: Log;
  /// The owner took out another Host or a device, as the owner said or another Host passed on.
  revoked?: (id: string) => void;
}

/// This Host's connections to the owner's other machines (docs/cross-machine-conversations.md).
/// One connection to each, whichever Host opened it: each tries while it has none, and of two
/// opened at once both keep the one the Host with the smaller id opened. Messages carry across
/// a dropped connection (`Channel`); a restart of either Host ends what the old process promised.
export class Machines implements MachineNetwork {
  readonly id: string;
  readonly identity: MachineIdentity;
  #options: NetworkOptions;
  #name: string;
  #epoch = randomUUID();
  #peers = new Map<string, Peer>();
  #handlers = new Map<string, MachineHandlers>();
  #listeners = new Map<MachineEvent, Set<(machine: MachineInfo) => void>>();
  #routes: Routes;
  #tickets = new Map<string, { machine: string; expires: number }>();
  #started = false;
  #stopped = false;
  #leaving = false;

  constructor(options: NetworkOptions) {
    this.#options = options;
    this.id = options.hostId;
    this.#name = options.name;
    this.identity = new MachineIdentity(options.store, options.hostId);
    this.#routes = new Routes(options.log);
    this.handle('machines', {
      call: (from, method) => {
        if (method !== 'ticket') throw new Error(`不支持 machines.${method}`);
        const token = randomBytes(24).toString('base64url');
        this.#tickets.set(token, { machine: from.id, expires: Date.now() + TICKET_MS });
        return token;
      },
      note: (from, method, params) => {
        if (method === 'revoked') this.#revoked(params?.revocation);
        if (method === 'handover') this.#handedOver(params?.handover, params?.machines);
        if (method === 'named') this.#named(from.id, params?.name);
      }
    });
  }

  get name(): string {
    return this.#name;
  }

  /// The owner renamed this Host: the machines connected now are told at once, the others when
  /// they next meet it.
  rename(name: string): void {
    this.#name = name;
    for (const peer of this.#peers.values()) if (peer.socket) peer.channel.note('machines.named', { name });
  }

  /// Starts connecting to the machines this Host knows, once it answers itself.
  start(): void {
    this.#started = true;
    for (const machine of this.identity.machines()) this.#dial(this.#peer(machine.hostId, machine.name));
  }

  /// What the owner sees of this Host among the machines.
  state() {
    return {
      hostId: this.id, name: this.#name, key: this.identity.key, enrolled: this.identity.certificate !== null,
      owner: this.identity.owner, routes: this.#options.routes(),
      machines: this.list().map(machine => ({ ...machine, routes: this.#known(machine.id)?.routes ?? [] })),
      // The Hosts and devices the owner took out: an app drops such a host when it hears of it.
      revoked: this.identity.revocations().map(entry => String((JSON.parse(entry.payload) as { revoked?: unknown }).revoked))
    };
  }

  /// The owner's certificate for this Host, and the machines the owner knows, with their routes.
  enroll(owner: string, certificate: Signed, machines: unknown): ReturnType<Machines['state']> {
    const before = this.identity.owner;
    this.identity.enroll(owner, certificate);
    if (before && before !== this.identity.owner) for (const peer of [...this.#peers.values()]) this.#remove(peer, '主人换了');
    this.identity.learn(machines);
    this.#options.log('machines.enrolled', { machines: this.identity.machines().length });
    if (this.#started) this.start();
    return this.state();
  }

  /// Two owners made one (docs/connection.md): this Host now trusts both keys, takes the machines
  /// the other owner had, and the others are told.
  handover(handover: Handover, machines: unknown): ReturnType<Machines['state']> {
    if (!this.#handedOver(handover, machines) && !this.identity.handovers().some(known => known.payload === handover.payload)) {
      throw new HostError('invalid', '移交无效：两把密钥的签名不对，或和这台主机的主人无关');
    }
    return this.state();
  }

  /// The owner took a Host out: it is dropped here, and the others are told.
  revoke(revocation: Signed): void {
    // One it has is taken again: the client keeps the revocation until a Host takes it.
    if (!this.#revoked(revocation) && !this.identity.has(revocation)) throw new HostError('invalid', '撤销无效');
  }

  list(): MachineInfo[] {
    const ids = new Set([...this.identity.machines().map(machine => machine.hostId), ...this.#peers.keys()]);
    return [...ids].map(id => this.#info(id));
  }

  /// By its id or its name; then by a name it had before it was renamed.
  find(idOrName: string): MachineInfo | null {
    const wanted = idOrName.trim().toLowerCase();
    const machines = this.list();
    return machines.find(machine => machine.id === idOrName || machine.name.toLowerCase() === wanted)
      ?? machines.find(machine => this.#known(machine.id)?.formerly?.some(name => name.toLowerCase() === wanted))
      ?? null;
  }

  async ready(id: string, waitMs: number): Promise<boolean> {
    const peer = this.#peers.get(id);
    if (!peer) return false;
    if (peer.socket) return true;
    const deadline = Date.now() + waitMs;
    while (!peer.socket && Date.now() < deadline) await this.#changed(peer, deadline - Date.now());
    return peer.socket !== null;
  }

  call<T = any>(id: string, method: string, params: unknown = {}, signal?: AbortSignal): Promise<T> {
    const peer = this.#peers.get(id);
    if (!peer) return Promise.reject(new HostError('not_found', '不认识这台主机'));
    // Stopped, it connects no more: a call would wait for ever, as sessions closing at shutdown do.
    if (this.#stopped) return Promise.reject(new HostError('busy', 'Host 正在关闭'));
    return peer.channel.call<T>(method, params, signal);
  }

  note(id: string, method: string, params: unknown = {}): void {
    this.#peers.get(id)?.channel.note(method, params);
  }

  handle(namespace: string, handlers: MachineHandlers): () => void {
    if (this.#handlers.has(namespace)) throw new Error(`${namespace} 已经有处理方`);
    this.#handlers.set(namespace, handlers);
    return () => { if (this.#handlers.get(namespace) === handlers) this.#handlers.delete(namespace); };
  }

  on(event: MachineEvent, listener: (machine: MachineInfo) => void): () => void {
    const listeners = this.#listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(event, listeners);
    return () => listeners.delete(listener);
  }

  async fetch(id: string, path: string, signal?: AbortSignal): Promise<Response> {
    const ticket = await this.call<string>(id, 'machines.ticket');
    let failure: unknown = new Error('不知道这台主机的地址');
    for (const route of this.#known(id)?.routes ?? []) {
      try {
        return await this.#routes.fetch(route, path, { authorization: `Bearer ${ticket}` }, signal, this.#info(id).name);
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }

  /// The machine an HTTP ticket was given to, while it holds.
  ticket(token: string): string | null {
    const now = Date.now();
    for (const [key, ticket] of this.#tickets) if (ticket.expires < now) this.#tickets.delete(key);
    return this.#tickets.get(token)?.machine ?? null;
  }

  /// Another Host connected: each proves its key, the owner's certificate says whose it is.
  accept(socket: WebSocket): void {
    // A connection that breaks is closed; unheard, its error would stop the Host.
    socket.on('error', error => {
      this.#options.log('machines.socket.failed', { error: errorText(error) });
      socket.terminate();
    });
    void this.#meetAccepted(socket).catch(error => {
      this.#options.log('machines.accept.failed', { error: errorText(error) });
      socket.close(4003, closeReason(errorText(error)));
    });
  }

  /// This Host begins to close. What the others ask of it from here on gets no answer, nor does
  /// what fails for its closing: they wait, learn that it restarted once it is back, and ask again,
  /// where an error would have them give up what they sent.
  leave(): void {
    this.#leaving = true;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    for (const peer of this.#peers.values()) {
      peer.socket?.terminate();
      peer.channel.reset('Host 正在关闭');
      this.#wake(peer);
    }
    this.#routes.stop();
  }

  async #meetAccepted(socket: WebSocket): Promise<void> {
    if (!this.identity.certificate) throw new Error('这台主机还没有加入你的设备');
    const handshake = new Handshake(socket);
    const nonce = randomBytes(24).toString('base64url');
    handshake.send({ challenge: { nonce, hostId: this.id } });
    const { hello, nonce: theirs, proof } = await handshake.next<{ hello: Hello; nonce: string; proof: string }>();
    const peer = this.#admit(hello, nonce, proof);
    handshake.send({ hello: this.#hello(peer), proof: this.identity.prove(String(theirs), peer.id) });
    this.#adopt(peer, hello, socket, peer.id, handshake.release());
  }

  async #connect(route: string, expected: string): Promise<void> {
    const { socket, handshake } = await this.#routes.open(route, this.#peers.get(expected)?.name);
    try {
      const { challenge } = await handshake.next<{ challenge: { nonce: string; hostId: string } }>();
      if (challenge?.hostId !== expected) throw new Error('这条路线上是另一台主机');
      const nonce = randomBytes(24).toString('base64url');
      handshake.send({ hello: this.#hello(this.#peers.get(expected)), nonce, proof: this.identity.prove(challenge.nonce, expected) });
      const reply = await handshake.next<{ hello: Hello; proof: string }>();
      if (reply.hello?.hostId !== expected) throw new Error('这条路线上是另一台主机');
      const peer = this.#admit(reply.hello, nonce, reply.proof);
      this.#adopt(peer, reply.hello, socket, this.id, handshake.release());
    } catch (error) {
      socket.terminate();
      throw error;
    }
  }

  /// The Host that said `hello`, when its certificate and proof hold: what it knows of the other
  /// machines is taken, and it counts as one of them, restarted when its run changed.
  #admit(hello: Hello, nonce: string, proof: string): Peer {
    for (const revocation of Array.isArray(hello?.revoked) ? hello.revoked : []) this.#revoked(revocation);
    for (const handover of Array.isArray(hello?.handovers) ? hello.handovers : []) this.#handedOver(handover, []);
    const body = this.identity.certified(hello?.certificate);
    if (!body || body.hostId !== hello.hostId || !this.identity.proven(body.key, nonce, proof)) throw new Error('证书或签名不对');
    // A Host that listens on its machine only has no routes to tell: what the owner gave stays.
    const routes = Array.isArray(hello.routes) && hello.routes.length ? hello.routes : this.#known(hello.hostId)?.routes ?? [];
    const learned = this.identity.learn([
      ...(Array.isArray(hello.machines) ? hello.machines : []),
      { hostId: hello.hostId, name: String(hello.name), routes, updatedAt: new Date().toISOString() }
    ]);
    const peer = this.#peer(hello.hostId, String(hello.name));
    peer.name = String(hello.name);
    peer.source = hello.source === true;
    if (peer.epoch && peer.epoch !== hello.epoch) this.#restarted(peer);
    peer.epoch = hello.epoch;
    for (const machine of learned) if (machine.hostId !== peer.id) this.#dial(this.#peer(machine.hostId, machine.name));
    this.#dial(peer);
    return peer;
  }

  /// The connection becomes the peer's, unless it already has one the Host with the smaller id
  /// opened: both Hosts decide the same.
  #adopt(peer: Peer, hello: Hello, socket: WebSocket, dialer: string, early: string[]): void {
    const current = peer.socket;
    if (current && current !== socket && peer.dialer !== null && peer.dialer < dialer) {
      socket.close(DUPLICATE, '已有连接');
      return;
    }
    peer.socket = socket;
    peer.dialer = dialer;
    current?.close(DUPLICATE, '已有连接');
    peer.channel.attach(socket, hello.peerEpoch === this.#epoch ? Number(hello.received) || 0 : 0, early, hello.counts);
    let alive = true;
    // What a dropped connection was doing, for the log: they drop when a tunnel is slow, and the
    // tunnel's own record does not say which connection it carried.
    const opened = Date.now();
    let heard = opened;
    let unanswered = false;
    socket.on('pong', () => { alive = true; heard = Date.now(); });
    socket.on('message', () => { heard = Date.now(); });
    // Judged once what has arrived is read, as the apps' connections are (server/http.ts).
    const ping = setInterval(() => setImmediate(() => {
      if (!alive) {
        unanswered = true;
        return socket.terminate();
      }
      alive = false;
      socket.ping();
    }), PING_MS);
    ping.unref();
    socket.on('close', (code: number) => {
      clearInterval(ping);
      if (peer.socket !== socket) return;
      peer.socket = null;
      peer.dialer = null;
      const now = Date.now();
      this.#options.log('machines.disconnected', {
        machine: peer.name, by: unanswered ? 'no-pong' : code, ageS: Math.round((now - opened) / 1000),
        silentS: Math.round((now - heard) / 1000), ...peer.channel.backlog()
      });
      this.#emit('offline', peer);
      this.#wake(peer);
    });
    if (!current) {
      this.#options.log('machines.connected', { machine: peer.name, dialer: dialer === this.id ? 'here' : 'there' });
      this.#emit('online', peer);
    }
    this.#wake(peer);
  }

  #hello(peer: Peer | undefined): Hello {
    return {
      hostId: this.id, name: this.#name, epoch: this.#epoch, peerEpoch: peer?.epoch ?? null, received: peer?.channel.received ?? 0, counts: peer?.channel.theirs ?? null,
      certificate: this.identity.certificate, source: this.#options.source, routes: this.#options.routes(),
      machines: this.identity.machines(), revoked: this.identity.revocations(), handovers: this.identity.handovers()
    };
  }

  /// Keeps trying to reach the machine while there is no connection to it.
  #dial(peer: Peer): void {
    if (peer.dialing || this.#stopped || !this.#started || !this.identity.certificate) return;
    peer.dialing = true;
    void (async () => {
      // A machine just admitted has its connection adopted right after, in the same step: looked at
      // once that is done, it is not dialed for nothing.
      await null;
      let failures = 0;
      while (!this.#stopped && this.#peers.get(peer.id) === peer) {
        if (peer.socket) {
          failures = 0;
          await this.#changed(peer);
          continue;
        }
        for (const route of this.#known(peer.id)?.routes ?? []) {
          if (peer.socket || this.#stopped) break;
          try {
            await this.#connect(route, peer.id);
          } catch (error) {
            this.#options.log('machines.connect.failed', { machine: peer.name, route: route.slice(0, 32), error: errorText(error) });
          }
        }
        if (peer.socket) continue;
        await this.#changed(peer, RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]!);
        failures += 1;
      }
      peer.dialing = false;
    })();
  }

  #peer(id: string, name: string): Peer {
    const known = this.#peers.get(id);
    if (known) return known;
    const peer: Peer = {
      id, name, source: false, epoch: null, socket: null, dialer: null, dialing: false, changed: new Set(),
      channel: new Channel({
        call: (method, params) => this.#dispatch(peer, method, params, 'call'),
        note: (method, params) => void this.#dispatch(peer, method, params, 'note')
      })
    };
    this.#peers.set(id, peer);
    return peer;
  }

  #dispatch(peer: Peer, method: string, params: unknown, kind: 'call' | 'note'): unknown {
    const dot = method.indexOf('.');
    const handlers = dot > 0 ? this.#handlers.get(method.slice(0, dot)) : undefined;
    const handler = handlers?.[kind];
    if (!handler) {
      if (kind === 'call') throw new Error(`这台主机不支持 ${method}`);
      return undefined;
    }
    const name = method.slice(dot + 1);
    if (kind === 'note' || handlers!.whileLeaving?.includes(name)) return handler.call(handlers, this.#info(peer.id), name, params);
    return this.#answer(() => handler.call(handlers, this.#info(peer.id), name, params));
  }

  async #answer(ask: () => unknown): Promise<unknown> {
    const never = () => new Promise(() => undefined);
    if (this.#leaving) return never();
    try {
      return await ask();
    } catch (error) {
      if (this.#leaving) return never();
      throw error;
    }
  }

  /// Another Host the owner renamed: known by its new name from now on, and passed on as newer.
  #named(id: string, name: unknown): void {
    const peer = this.#peers.get(id);
    if (!peer || typeof name !== 'string' || !name.trim()) return;
    peer.name = name.trim();
    this.identity.learn([{ hostId: id, name: peer.name, routes: this.#known(id)?.routes ?? [], updatedAt: new Date().toISOString() }]);
    this.#options.log('machines.named', { machine: id, name: peer.name });
  }

  /// A revocation, from the owner or another Host: when new, the Host it names is dropped and the
  /// connected machines are told.
  #revoked(revocation: unknown): boolean {
    const revoked = this.identity.revoke(revocation);
    if (!revoked) return false;
    if (revoked === this.id) {
      for (const peer of [...this.#peers.values()]) this.#remove(peer, '这台主机已被移除');
      this.#options.log('machines.revoked', { machine: 'here' });
      return true;
    }
    const peer = this.#peers.get(revoked);
    if (peer) this.#remove(peer, '已被撤销');
    this.#options.revoked?.(revoked);
    this.#options.log('machines.revoked', { machine: peer?.name ?? revoked });
    for (const other of this.#peers.values()) if (other.socket) other.channel.note('machines.revoked', { revocation });
    return true;
  }

  /// A handover, from the owner or another Host: when new, the machines that came with it are
  /// reached, and the connected machines are told.
  #handedOver(handover: unknown, machines: unknown): boolean {
    if (!this.identity.handover(handover)) return false;
    this.identity.learn(machines);
    this.#options.log('machines.handover', { machines: this.identity.machines().length });
    for (const other of this.#peers.values()) if (other.socket) other.channel.note('machines.handover', { handover, machines: this.identity.machines() });
    if (this.#started) this.start();
    return true;
  }

  #remove(peer: Peer, reason: string): void {
    this.#peers.delete(peer.id);
    const socket = peer.socket;
    peer.socket = null;
    socket?.close(4003, closeReason(reason));
    peer.channel.reset(reason);
    if (socket) this.#emit('offline', peer);
    this.#wake(peer);
  }

  #restarted(peer: Peer): void {
    this.#options.log('machines.restarted', { machine: peer.name });
    const socket = peer.socket;
    peer.socket = null;
    peer.dialer = null;
    socket?.close(DUPLICATE, '对方重启了');
    peer.channel.reset(spacedName(`${peer.name} 上的 Host 重启了`));
    this.#emit('restarted', peer);
  }

  #known(id: string): KnownMachine | undefined {
    return this.identity.machines().find(machine => machine.hostId === id);
  }

  #info(id: string): MachineInfo {
    const peer = this.#peers.get(id);
    return { id, name: peer?.name ?? this.#known(id)?.name ?? id, online: Boolean(peer?.socket), source: peer?.source ?? false };
  }

  #emit(event: MachineEvent, peer: Peer): void {
    const info = this.#info(peer.id);
    for (const listener of this.#listeners.get(event) ?? []) {
      try {
        listener(info);
      } catch (error) {
        this.#options.log('machines.listener.failed', { event, error: errorText(error) });
      }
    }
  }

  /// Until the peer's connection changes, or `waitMs` passes.
  #changed(peer: Peer, waitMs?: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        if (timer) clearTimeout(timer);
        peer.changed.delete(done);
        resolve();
      };
      const timer = waitMs === undefined ? null : setTimeout(done, Math.max(0, waitMs));
      timer?.unref();
      peer.changed.add(done);
    });
  }

  #wake(peer: Peer): void {
    for (const waiter of [...peer.changed]) waiter();
  }
}
