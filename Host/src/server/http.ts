import { MACHINES_PATH } from '../contracts/machines.ts';
import type { RemoteRunner } from './remote-runner.ts';
import type { Machines } from './machines/network.ts';
import { MAX_FRAME_BYTES } from './machines/routes.ts';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTlsServer, type Server as TlsServer } from 'node:https';
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HostInfo, Log, PushTarget } from '../contracts/extensions.ts';
import type { ChangeSet } from '../contracts/records.ts';
import type { TextDelta } from '../core/runner.ts';
import type { AttachmentStore } from '../workspace/attachments.ts';
import { Connection } from './connection.ts';
import { front } from './front.ts';
import { tokenProof } from './tls.ts';
import type { Access, Devices } from './devices.ts';
import type { DeviceSessions } from './device-sessions.ts';
import type { Invites } from './invites.ts';
import { errorText, HostError } from '../contracts/errors.ts';
import { languageOf, localize } from '../contracts/language.ts';
import { readBody, sendJson, type McpEndpoint } from './mcp.ts';
import type { Methods } from './methods.ts';
import { BUNDLE_PATH, sourceBundle } from './updates.ts';
import { INSTALL_JOINED_PATH, INSTALL_SCRIPT_PATH, type Installs } from './machines/install.ts';

export const SOCKET_PATH = '/v2/socket';
/// In the data folder: this Host's id, for the Mac app beside it (OrZenMac/Model/LocalHost.swift).
export const HOST_ID_FILE = 'host-id';
export const MCP_PATH = '/v2/mcp';
export const REMOTE_MCP_PATH = '/v2/remote-mcp';
const ATTACHMENTS_PATH = '/v2/attachments';
const SESSION_PATH = '/v2/session';
const INVITE_PATH = '/v2/invite';
/// Shows that this Host knows a token the client names, before it hands it over (`tls.ts`).
const PROVE_PATH = '/v2/prove';
const MAX_SMALL_BODY_BYTES = 8192;
const PING_INTERVAL_MS = 30_000;
/// A phone's answer to a ping waits behind what is still on its way to it: on a relay of 25 KB a
/// second it came after a minute (2026-12-29), so a line is given up only after two and a half pings.
const SILENT_MS = 75_000;
/// What an agent did shrinks to a third. Level 3 takes about 6 ms a megabyte, off the main thread.
const COMPRESSION = { threshold: 1024, zlibDeflateOptions: { level: 3 } };
/// How long apps told that the Host closes have to close their side.
const GOODBYE_MS = 500;
/// How often a Host listening on every address tries again to hold 127.0.0.1 another program has.
const LOOPBACK_RETRY_MS = 10_000;

export interface HostServerOptions {
  remote?: RemoteRunner;
  machines: Machines;
  installs: Installs;
  bindAddress: string;
  port: number;
  devices: Devices;
  sessions: DeviceSessions;
  invites: Invites;
  host: HostInfo;
  methods: Methods;
  attachments: AttachmentStore;
  mcp: McpEndpoint;
  bundleSource?: string | null;
  log: Log;
}

export class HostServer {
  #options: HostServerOptions;
  #http: Server;
  #tls: TlsServer;
  #front: TcpServer;
  #accepting: (socket: Socket) => void;
  /// Every connection, also one that has said nothing yet, which neither HTTP server knows of.
  #raw = new Set<Socket>();
  #sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, perMessageDeflate: COMPRESSION });
  #machines = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  #connections = new Set<Connection>();
  #heard = new WeakMap<WebSocket, number>();
  #ping: NodeJS.Timeout | null = null;
  #open = false;
  #closed: Promise<void> | null = null;
  #loopback: TcpServer | null = null;
  #loopbackRetry: NodeJS.Timeout | null = null;
  #loopbackTaken = false;

  constructor(options: HostServerOptions) {
    this.#options = options;
    const answer = (request: IncomingMessage, response: ServerResponse) => void this.#request(request, response);
    const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => this.#upgrade(request, socket, head);
    this.#http = createServer({ requestTimeout: 0 }, answer).on('upgrade', upgrade);
    this.#tls = createTlsServer({ requestTimeout: 0, minVersion: 'TLSv1.3', ...options.machines.identity.tls() }, answer).on('upgrade', upgrade);
    const accept = front(this.#http, this.#tls);
    this.#accepting = socket => {
      this.#raw.add(socket);
      socket.once('close', () => this.#raw.delete(socket));
      accept(socket);
    };
    this.#front = createTcpServer(this.#accepting);
  }

  /// The certificate says whose this Host is: connections from now on get it as it is now.
  renewTls(): void {
    this.#tls.setSecureContext({ minVersion: 'TLSv1.3', ...this.#options.machines.identity.tls() });
  }

  #upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.#open) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nConnection: close\r\n\r\n');
      return;
    }
    const url = requestUrl(request);
    if (!url) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    if (url.pathname === MACHINES_PATH) {
      this.#machines.handleUpgrade(request, socket, head, ws => this.#options.machines.accept(ws));
      return;
    }
    const access = this.#access(request, url);
    if (!access || access.kind === 'machine' || url.pathname !== SOCKET_PATH) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    this.#sockets.handleUpgrade(request, socket, head, ws => this.#accept(ws, access));
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#front.once('error', reject);
      this.#front.listen(this.#options.port, this.#options.bindAddress, () => {
        this.#front.off('error', reject);
        resolve();
      });
    });
    // Judged once what has arrived is read: after the Host was stalled, the timer ran before the
    // pongs waiting on the sockets, and every client looked gone (2026-12-10).
    this.#ping = setInterval(() => setImmediate(() => this.#checkAlive()), PING_INTERVAL_MS);
    this.#ping.unref();
    if (process.platform === 'darwin' && ['0.0.0.0', '::'].includes(this.#options.bindAddress)) this.#holdLoopback();
  }

  /// macOS lets another program listen on 127.0.0.1 at the port a Host listens on every address
  /// at, and connections to 127.0.0.1 then go to it: the app's and every conversation's tools
  /// (2026-12-19, Grok Build forwarding a cloud machine's Host to this Mac's 8765). Listening there
  /// too keeps it; one that holds it already is logged, and the Host takes it once it is let go.
  /// Linux refuses the narrower listen while the wider one is there.
  #holdLoopback(): void {
    const loopback = createTcpServer(this.#accepting);
    loopback.once('error', (error: NodeJS.ErrnoException) => {
      if (!this.#loopbackTaken) this.#options.log('server.loopback.taken', { port: this.port, error: error.code ?? errorText(error) });
      this.#loopbackTaken = true;
      if (!this.#closed) this.#loopbackRetry = setTimeout(() => this.#holdLoopback(), LOOPBACK_RETRY_MS).unref();
    });
    loopback.listen(this.port, '127.0.0.1', () => {
      if (this.#closed) return void loopback.close();
      this.#loopback = loopback;
      if (this.#loopbackTaken) this.#options.log('server.loopback.held', { port: this.port });
    });
  }

  open(): void {
    this.#open = true;
  }

  get port(): number {
    const address = this.#front.address();
    return typeof address === 'object' && address ? address.port : this.#options.port;
  }

  publish(changes: ChangeSet): void {
    for (const connection of this.#connections) connection.publish(changes);
  }

  delta(delta: TextDelta): void {
    for (const connection of this.#connections) connection.delta(delta);
  }

  deliver(target: PushTarget, message: Record<string, unknown>): void {
    for (const connection of this.#connections) {
      const wanted = 'all' in target || ('connectionId' in target ? connection.id === target.connectionId : connection.watching.has(target.conversationId));
      if (wanted) connection.deliver(message);
    }
  }

  disconnect(deviceId: string): void {
    for (const connection of this.#connections) {
      if (connection.access.kind === 'device' && connection.access.device.id === deviceId) connection.close(4001, '设备已被移除');
    }
  }

  /// Lets nobody in from here on and tells the apps to go: first when the Host stops. Apps connect
  /// again within a moment, and one let in after the others were told to go held the server open
  /// until the launcher killed the Host (2026-12-12).
  refuse(): void {
    if (this.#closed) return;
    if (this.#ping) clearInterval(this.#ping);
    this.#open = false;
    if (this.#loopbackRetry) clearTimeout(this.#loopbackRetry);
    // Each server's close waits for its own connections only; the loopback's are not the http's.
    const loopback = this.#loopback;
    this.#closed = Promise.all([
      new Promise<void>(resolve => this.#front.close(() => resolve())),
      new Promise<void>(resolve => loopback ? loopback.close(() => resolve()) : resolve())
    ]).then(() => undefined);
    for (const connection of this.#connections) connection.close(1001, 'Host 正在关闭');
  }

  /// Ends every connection left: an app that does not answer, as a phone asleep, is cut off.
  async close(): Promise<void> {
    this.refuse();
    await this.#options.machines.stop();
    this.#http.closeAllConnections();
    this.#tls.closeAllConnections();
    const cut = setTimeout(() => {
      for (const socket of this.#raw) socket.destroy();
    }, GOODBYE_MS);
    await this.#closed;
    clearTimeout(cut);
  }

  #accept(ws: WebSocket, access: Access): void {
    if (access.kind === 'device') this.#options.devices.seen(access.device.id);
    const connection = new Connection(randomUUID(), ws, access, this.#options.methods, this.#options.log);
    this.#connections.add(connection);
    const heard = () => this.#heard.set(ws, Date.now());
    heard();
    // The app's own pings come up the line however busy it is down.
    for (const sign of ['pong', 'ping', 'message']) ws.on(sign, heard);
    ws.on('close', () => this.#connections.delete(connection));
    ws.on('error', () => ws.terminate());
  }

  /// A client that vanished without closing its socket (sleep, lost network) is dropped once nothing
  /// has come from it for a while.
  #checkAlive(): void {
    const now = Date.now();
    for (const ws of this.#sockets.clients) {
      if (now - (this.#heard.get(ws) ?? 0) > SILENT_MS) ws.terminate();
      else ws.ping();
    }
  }

  async #request(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = requestUrl(request);
    if (!url) return sendJson(response, 400, { error: '地址不对' });
    try {
      if (url.pathname === '/healthz' && request.method === 'GET') {
        return sendJson(response, this.#open ? 200 : 503, { status: this.#open ? 'ok' : 'starting', service: 'orzen-host', ...this.#options.host });
      }
      if (!this.#open) return sendJson(response, 503, { error: 'Host 正在启动' });
      if (url.pathname.startsWith(`${MCP_PATH}/`)) {
        // The Host the conversation is on, in its tools' address: another Host here means another
        // program took the port on 127.0.0.1 (#holdLoopback), and the agent is told which it reached.
        const meant = url.searchParams.get('host');
        if (meant && meant !== this.#options.host.id) {
          return sendJson(response, 421, { error: `这个地址连到了另一台主机“${this.#options.host.name}”，不是这个对话所在的主机：那台主机的本机端口被别的程序占用了` });
        }
        return await this.#options.mcp.handle(request, response, url.pathname.slice(MCP_PATH.length + 1));
      }
      if (url.pathname.startsWith(`${REMOTE_MCP_PATH}/`) && this.#options.remote) {
        const [secret = '', server = ''] = url.pathname.slice(REMOTE_MCP_PATH.length + 1).split('/');
        return await this.#options.remote.mcp(request, response, secret, decodeURIComponent(server));
      }
      if (url.pathname === SESSION_PATH && request.method === 'POST') return await this.#session(request, response);
      if (url.pathname === PROVE_PATH && request.method === 'POST') return await this.#prove(request, response);
      if (url.pathname === INVITE_PATH && request.method === 'POST') return await this.#invite(request, response);
      if (url.pathname === BUNDLE_PATH && request.method === 'GET') return this.#bundle(request, response, url);
      if (url.pathname === INSTALL_SCRIPT_PATH && request.method === 'GET') {
        const script = this.#options.installs.script(url.searchParams.get('t') ?? '');
        if (!script) return sendJson(response, 403, { error: '安装命令已失效，在 Mac 的设置里重新生成' });
        response.writeHead(200, { 'content-type': 'text/x-shellscript; charset=utf-8' });
        return void response.end(script);
      }
      if (url.pathname === INSTALL_JOINED_PATH && request.method === 'POST') {
        const body = await readBody(request, MAX_SMALL_BODY_BYTES).catch(() => null);
        this.#options.installs.join(bearer(request), JSON.parse(body || '{}'));
        // No secret in it: an app with the owner's key asks machines.installs and adds the machine.
        this.deliver({ all: true }, { type: 'installs' });
        return sendJson(response, 200, {});
      }
      if (!url.pathname.startsWith(ATTACHMENTS_PATH)) return sendJson(response, 404, { error: '没有这个地址' });
      const access = this.#access(request, url);
      if (!access || access.kind === 'machine') return sendJson(response, 401, { error: '未授权' });
      if (url.pathname === ATTACHMENTS_PATH && request.method === 'POST') {
        const attachment = await this.#options.attachments.save({
          name: decodeURIComponent(String(request.headers['x-file-name'] ?? 'file')),
          mimeType: String(request.headers['content-type'] ?? 'application/octet-stream'),
          conversationId: url.searchParams.get('conversationId'),
          body: request
        });
        const { path: _path, ...visible } = attachment;
        return sendJson(response, 201, { attachment: visible });
      }
      const id = url.pathname.slice(ATTACHMENTS_PATH.length + 1);
      const attachment = (request.method === 'GET' || request.method === 'HEAD') && id ? this.#options.attachments.get(id) : null;
      const file = attachment ? await stat(attachment.path).catch(() => null) : null;
      if (!attachment || !file?.isFile()) return sendJson(response, 404, { error: '附件不存在' });
      const range = byteRange(request.headers.range, file.size);
      if (range === 'unsatisfiable') {
        response.writeHead(416, { 'content-range': `bytes */${file.size}` });
        return void response.end();
      }
      response.writeHead(range ? 206 : 200, {
        'content-type': attachment.mimeType,
        'content-length': range ? range.end - range.start + 1 : file.size,
        'accept-ranges': 'bytes',
        ...(range ? { 'content-range': `bytes ${range.start}-${range.end}/${file.size}` } : {}),
        'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(attachment.name)}`
      });
      if (request.method === 'HEAD' || file.size === 0) return void response.end();
      pipeline(createReadStream(attachment.path, range ?? {}), response, () => {});
    } catch (error) {
      sendJson(response, 400, { error: errorText(error) });
    }
  }

  #bundle(request: IncomingMessage, response: ServerResponse, url: URL): void {
    const access = this.#access(request, url);
    const installing = this.#options.installs.allows(bearer(request));
    if (access?.kind !== 'owner' && access?.kind !== 'machine' && !installing) return sendJson(response, 401, { error: '未授权' });
    const source = this.#options.bundleSource;
    if (!source) return sendJson(response, 404, { error: '这台主机没有 Host 的源码' });
    const { build, stream, stop } = sourceBundle(source, url.searchParams.get('platform') ?? '', url.searchParams.get('arch') ?? '');
    response.writeHead(200, { 'content-type': 'application/gzip', ...(build ? { 'x-orzen-build': build } : {}) });
    pipeline(stream, response, error => { if (error) stop(); });
  }

  #access(request: IncomingMessage, url: URL): Access | null {
    const header = String(request.headers.authorization ?? '');
    const presented = header.startsWith('Bearer ') ? header.slice(7) : url.searchParams.get('token') ?? '';
    const access = this.#options.devices.authenticate(presented);
    if (access) return access;
    const machine = presented ? this.#options.machines.ticket(presented) : null;
    return machine ? { kind: 'machine', machine } : null;
  }

  async #session(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.#small(request, response, async params => {
      if (params.certificate === undefined) return { status: 200, body: this.#options.sessions.challenge() };
      const { device, token } = this.#options.sessions.open(params.certificate, String(params.nonce ?? ''), params.proof);
      return { status: 201, body: { device, token, host: this.#options.host } };
    });
  }

  async #prove(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.#small(request, response, async params => {
      const hash = this.#options.devices.tokenHash(String(params.token ?? ''));
      const nonce = String(params.nonce ?? '');
      if (!hash || nonce.length < 16) throw new HostError('forbidden', '令牌不对');
      const { host, machines } = this.#options;
      return { status: 200, body: { hostId: host.id, proof: tokenProof(hash, host.id, nonce, machines.identity.tlsPoint) } };
    });
  }

  async #invite(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.#small(request, response, async params => ({ status: 200, body: { blob: this.#options.invites.redeem(params.id, params.claim), host: this.#options.host } }));
  }

  async #small(request: IncomingMessage, response: ServerResponse,
    handle: (params: Record<string, unknown>) => Promise<{ status: number; body: unknown }>): Promise<void> {
    const body = await readBody(request, MAX_SMALL_BODY_BYTES).catch(() => null);
    if (body === null) return sendJson(response, 413, { error: { code: 'invalid', message: '请求太大' } });
    try {
      const { status, body: answer } = await handle(JSON.parse(body || '{}') as Record<string, unknown>);
      sendJson(response, status, answer);
    } catch (error) {
      const code = error instanceof HostError ? error.code : 'invalid';
      const status = { forbidden: 403, not_found: 404, busy: 429, expired: 408, unsupported: 409 }[code as string] ?? 400;
      sendJson(response, status, localize({ error: { code, message: errorText(error) } }, languageOf(request.headers['accept-language'])));
    }
  }
}

function bearer(request: IncomingMessage): string {
  const header = String(request.headers.authorization ?? '');
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

function byteRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const match = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start > end || start >= size ? 'unsatisfiable' : { start, end };
}

/// The address a request asks for; null when it cannot be read as one.
function requestUrl(request: IncomingMessage): URL | null {
  try {
    return new URL(request.url ?? '/', 'http://host');
  } catch {
    return null;
  }
}
