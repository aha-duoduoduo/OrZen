import { MACHINES_PATH } from '../contracts/machines.ts';
import type { RemoteRunner } from './remote-runner.ts';
import type { Machines } from './machines/network.ts';
import { MAX_FRAME_BYTES } from './machines/routes.ts';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HostInfo, Log, PushTarget } from '../contracts/extensions.ts';
import type { ChangeSet } from '../contracts/records.ts';
import type { TextDelta } from '../core/runner.ts';
import type { AttachmentStore } from '../workspace/attachments.ts';
import { Connection } from './connection.ts';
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
export const MCP_PATH = '/v2/mcp';
/// Where Claude Code run for another machine reaches that machine's MCP servers.
export const REMOTE_MCP_PATH = '/v2/remote-mcp';
const ATTACHMENTS_PATH = '/v2/attachments';
/// A device trades its certificate for a token here (`device-sessions.ts`).
const SESSION_PATH = '/v2/session';
/// A new device takes what an invitation left for it here (`invites.ts`).
const INVITE_PATH = '/v2/invite';
const MAX_SMALL_BODY_BYTES = 8192;
const PING_INTERVAL_MS = 30_000;
/// How long apps told that the Host closes have to close their side.
const GOODBYE_MS = 500;

export interface HostServerOptions {
  /// Runs this machine's Claude Code for other machines, when it has one.
  remote?: RemoteRunner;
  machines: Machines;
  /// One-line installs on new machines, which fetch their script and the Host from here.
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
  /// The Host's source, for the machines that update from this one.
  bundleSource?: string | null;
  log: Log;
}

/// HTTP for health checks, devices coming in, attachments and the MCP server, WebSocket for
/// everything else. Clients present the owner's token or their device's, from the Authorization
/// header or a `token` query parameter; agents reach MCP with the per-conversation token in its path. Other machines'
/// Hosts connect without a token and prove who they are on the connection (`machines/`).
export class HostServer {
  #options: HostServerOptions;
  #http: Server;
  #sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  /// Other machines' Hosts.
  #machines = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  #connections = new Set<Connection>();
  #alive = new WeakMap<WebSocket, boolean>();
  #ping: NodeJS.Timeout | null = null;
  /// Until `open()` every request but the health check is turned away: what the last run left is
  /// still being ended, and the launcher has yet to commit this Host.
  #open = false;
  /// The server closing, once it is.
  #closed: Promise<void> | null = null;

  constructor(options: HostServerOptions) {
    this.#options = options;
    // An upload as long as it takes: a video through the relay takes longer than Node's five minutes.
    this.#http = createServer({ requestTimeout: 0 }, (request, response) => void this.#request(request, response));
    this.#http.on('upgrade', (request, socket, head) => {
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
    });
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#http.once('error', reject);
      this.#http.listen(this.#options.port, this.#options.bindAddress, () => {
        this.#http.off('error', reject);
        resolve();
      });
    });
    // Judged once what has arrived is read: after the Host was stalled, the timer ran before the
    // pongs waiting on the sockets, and every client looked gone (2026-12-10).
    this.#ping = setInterval(() => setImmediate(() => this.#checkAlive()), PING_INTERVAL_MS);
    this.#ping.unref();
  }

  open(): void {
    this.#open = true;
  }

  get port(): number {
    const address = this.#http.address();
    return typeof address === 'object' && address ? address.port : this.#options.port;
  }

  publish(changes: ChangeSet): void {
    for (const connection of this.#connections) connection.publish(changes);
  }

  delta(delta: TextDelta): void {
    for (const connection of this.#connections) connection.delta(delta);
  }

  /// Delivers what an extension pushes: to one connection, to those viewing a conversation, or to all.
  deliver(target: PushTarget, message: Record<string, unknown>): void {
    for (const connection of this.#connections) {
      const wanted = 'all' in target || ('connectionId' in target ? connection.id === target.connectionId : connection.watching.has(target.conversationId));
      if (wanted) connection.deliver(message);
    }
  }

  /// Closes the connections of a device whose token was revoked.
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
    this.#closed = new Promise(resolve => this.#http.close(() => resolve()));
    for (const connection of this.#connections) connection.close(1001, 'Host 正在关闭');
  }

  /// Ends every connection left: an app that does not answer, as a phone asleep, is cut off.
  async close(): Promise<void> {
    this.refuse();
    await this.#options.machines.stop();
    this.#http.closeAllConnections();
    const cut = setTimeout(() => {
      // Upgraded sockets keep the server from closing.
      for (const ws of [...this.#sockets.clients, ...this.#machines.clients]) ws.terminate();
    }, GOODBYE_MS);
    await this.#closed;
    clearTimeout(cut);
  }

  #accept(ws: WebSocket, access: Access): void {
    if (access.kind === 'device') this.#options.devices.seen(access.device.id);
    const connection = new Connection(randomUUID(), ws, access, this.#options.methods, this.#options.log);
    this.#connections.add(connection);
    this.#alive.set(ws, true);
    ws.on('pong', () => this.#alive.set(ws, true));
    ws.on('close', () => this.#connections.delete(connection));
    ws.on('error', () => ws.terminate());
  }

  /// A client that vanished without closing its socket (sleep, lost network) is dropped after it
  /// misses one ping.
  #checkAlive(): void {
    for (const ws of this.#sockets.clients) {
      if (!this.#alive.get(ws)) {
        ws.terminate();
        continue;
      }
      this.#alive.set(ws, false);
      ws.ping();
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
        return await this.#options.mcp.handle(request, response, url.pathname.slice(MCP_PATH.length + 1));
      }
      if (url.pathname.startsWith(`${REMOTE_MCP_PATH}/`) && this.#options.remote) {
        const [secret = '', server = ''] = url.pathname.slice(REMOTE_MCP_PATH.length + 1).split('/');
        return await this.#options.remote.mcp(request, response, secret, decodeURIComponent(server));
      }
      if (url.pathname === SESSION_PATH && request.method === 'POST') return await this.#session(request, response);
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
      // A file gone from under its record is missing too; read regardless, the stream's error
      // went unhandled and ended the Host.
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
      // Either end gone, the other goes too: piped, a reader that left kept the file open.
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
    // The machine stopped reading, its connection cut: the packing stops with it.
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

  /// `{}` gets a value to sign; `{certificate, nonce, proof, previous?}` a device token.
  async #session(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.#small(request, response, async params => {
      if (params.certificate === undefined) return { status: 200, body: this.#options.sessions.challenge() };
      const { device, token } = this.#options.sessions.open(params.certificate, String(params.nonce ?? ''), params.proof, typeof params.previous === 'string' ? params.previous : undefined);
      return { status: 201, body: { device, token, host: this.#options.host } };
    });
  }

  /// `{id, claim?}`: the sealed contents for one claimant, with retries on this Host.
  async #invite(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.#small(request, response, async params => ({ status: 200, body: { blob: this.#options.invites.redeem(params.id, params.claim), host: this.#options.host } }));
  }

  /// A small JSON request, answered with what `handle` makes of it, or the Host's error.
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
      // Shown by the app: in its language, as on a connection.
      sendJson(response, status, localize({ error: { code, message: errorText(error) } }, languageOf(request.headers['accept-language'])));
    }
  }
}

function bearer(request: IncomingMessage): string {
  const header = String(request.headers.authorization ?? '');
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

/// The part of a file a `Range` header asks for, as a player's requests have it: one range of
/// bytes. Anything else is answered with the whole file.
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
