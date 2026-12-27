import { createDecipheriv, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connect as tcpConnect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { startHost, type Host } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import type { Config } from '../src/config.ts';
import type { NativeConfig, AgentModel,
  AgentCapabilities, AgentDriver, AgentEvent, AgentSession, AgentSettings, AgentStatus, AgentTurnInput, BranchInput, BranchResult,
  GenerateInput, OpenSessionOptions, ResetOutcome, UsageLimits, ContextLimit } from '../src/contracts/agents.ts';
import type { Extension } from '../src/contracts/extensions.ts';

export const TOKEN = 'test-token';

export function temporaryDirectory(): { path: string; remove(): void } {
  const path = mkdtempSync(join(tmpdir(), 'orzen-host-test-'));
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
}

export const PROGRAMS_MS = 30_000;

export async function waitFor<T>(check: () => T | null | undefined | false | Promise<T | null | undefined | false>, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

export function testConfig(dataDirectory: string): Config {
  return {
    bindAddress: '127.0.0.1', port: 0, token: TOKEN, routes: [], hostName: 'test-mac', dataDirectory,
    chatRoot: join(dataDirectory, 'chats'), defaultDirectory: dataDirectory, claudePath: null, codexPath: null, piPath: null,
    acpAgents: [], trace: false, disabledExtensions: [], parentPid: null, onlyAgents: [], updateSource: null
  };
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function machineConfig(dataDirectory: string, name: string, port?: number): Promise<Config> {
  const own = port ?? await freePort();
  return { ...testConfig(dataDirectory), hostName: name, port: own, routes: [`ws://127.0.0.1:${own}`] };
}

export function ownerKey(): { key: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { key: publicKey.export({ format: 'jwk' }).x!, privateKey };
}

export function signedBy(privateKey: KeyObject, body: Record<string, unknown>): { payload: string; signature: string } {
  const payload = JSON.stringify(body);
  return { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64url') };
}

const owners = new WeakMap<Host, ReturnType<typeof ownerKey>>();

export function enrollMachines(hosts: Host[], owner = ownerKey()): typeof owner {
  for (const host of hosts) owners.set(host, owner);
  const machines = hosts.map(host => ({ hostId: host.info.id, name: host.info.name, routes: host.machines.state().routes, updatedAt: new Date().toISOString() }));
  for (const host of hosts) {
    const state = host.machines.state();
    host.machines.enroll(owner.key, signedBy(owner.privateKey, { hostId: state.hostId, name: state.name, key: state.key, issuedAt: new Date().toISOString() }), machines);
  }
  return owner;
}

export function testHost(dataDirectory: string, agents: AgentDriver[], extensions: Extension[] = []): Promise<Host> {
  return startHost({ config: testConfig(dataDirectory), agents, extensions, log: () => undefined, version: packageVersion() });
}

export async function connect(port: number, token = TOKEN) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/v2/socket`, { headers: { authorization: `Bearer ${token}` } });
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  const pushed: Record<string, any>[] = [];
  const waiting = new Map<number, (message: Record<string, any>) => void>();
  socket.on('message', raw => {
    const message = JSON.parse(String(raw));
    if (message.id != null) waiting.get(message.id)?.(message);
    else pushed.push(message);
  });
  let next = 1;
  const call = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
    const id = next++;
    waiting.set(id, message => (message.error ? reject(Object.assign(new Error(message.error.message), { code: message.error.code })) : resolve(message.result)));
    socket.send(JSON.stringify({ id, method, params }));
  });
  return { socket, pushed, call };
}

export async function upload(port: number, name: string, type: string, body: NonNullable<RequestInit['body']>,
  { token = TOKEN, conversationId }: { token?: string; conversationId?: string } = {}): Promise<{ id: string; name: string; sha256: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/v2/attachments${conversationId ? `?conversationId=${conversationId}` : ''}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': type, 'x-file-name': encodeURIComponent(name) }, body
  });
  if (response.status !== 201) throw new Error(`上传失败：${response.status}`);
  return ((await response.json()) as { attachment: { id: string; name: string; sha256: string } }).attachment;
}

export function deviceCertificate(owner: ReturnType<typeof ownerKey>, { name = '手机', platform = 'ios' }: { name?: string; platform?: string } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const body = { kind: 'device', deviceId: randomUUID(), name, platform, key: publicKey.export({ format: 'jwk' }).x!, issuedAt: new Date().toISOString() };
  return { ...body, privateKey, certificate: signedBy(owner.privateKey, body) };
}

export async function openSession(port: number, device: ReturnType<typeof deviceCertificate>): Promise<{ status: number; body: any }> {
  const post = (body: unknown) => fetch(`http://127.0.0.1:${port}/v2/session`, { method: 'POST', body: JSON.stringify(body) });
  const { nonce, hostId } = await (await post({})).json() as { nonce: string; hostId: string };
  const proof = sign(null, Buffer.from(`orzen-machines/1:${nonce}:${hostId}`), device.privateKey).toString('base64url');
  const response = await post({ certificate: device.certificate, nonce, proof });
  return { status: response.status, body: await response.json() };
}

export function revocation(host: Host, id: string) {
  return signedBy(owners.get(host)!.privateKey, { revoked: id, at: new Date().toISOString() });
}

export async function ownerDevice(host: Host, options: { name?: string; platform?: string } = {}): Promise<string> {
  const owner = owners.get(host) ?? enrollMachines([host]);
  return (await openSession(host.port, deviceCertificate(owner, options))).body.token;
}

export const PHONE_KEY = 'e'.repeat(64);
export const PHONE_SEAL = 'd'.repeat(64);

export async function followingPhone(host: Host, key = PHONE_KEY): Promise<string> {
  const token = await ownerDevice(host);
  const phone = await connect(host.port, token);
  await phone.call('webhooks.follow', { key, seal: PHONE_SEAL, language: 'zh-Hans' });
  phone.socket.close();
  return token;
}

/// What the phone reads of a sealed text, or null when it is not `bound` as told: the phone's own
/// steps (`OrZenKit/Sources/OrZenKit/PushSeal.swift`).
export function unsealed(sealed: string, bound: string[], key = PHONE_SEAL): Record<string, any> | null {
  const bytes = Buffer.from(sealed.slice(1), 'base64');
  const cipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(['orzen-push-seal/1', ...bound].join('\n')));
  cipher.setAuthTag(bytes.subarray(-16));
  try {
    return JSON.parse(cipher.update(bytes.subarray(12, -16), undefined, 'utf8') + cipher.final('utf8'));
  } catch {
    return null;
  }
}

export function answeredRegistration(request: IncomingMessage, response: ServerResponse): boolean {
  if (request.url !== '/v1/hosts') return false;
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: '0'.repeat(32), secret: 'shared' }));
  return true;
}

export async function callTool(session: FakeSession, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const server = session.options.mcpServers.find(entry => entry.name === 'orzen');
  if (server?.type !== 'http') throw new Error('会话没有 Host 的 MCP 服务');
  const response = await fetch(server.url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  });
  const { result } = await response.json() as { result: { content: { text: string }[]; isError: boolean } };
  return { text: result.content[0]?.text ?? '', isError: result.isError };
}

export class FakeSession implements AgentSession {
  readonly nativeId: string;
  canSteer = true;
  model: string | null;
  readonly options: OpenSessionOptions;
  readonly sent: AgentTurnInput[] = [];
  readonly steered: AgentTurnInput[] = [];
  readonly updates: AgentSettings[] = [];
  interrupted = 0;
  closed = false;
  backgroundWork = false;
  wakeupsOnly = false;
  #listener: (event: AgentEvent) => void;

  constructor(nativeId: string, options: OpenSessionOptions, listener: (event: AgentEvent) => void) {
    this.nativeId = nativeId;
    this.model = options.model;
    this.options = options;
    this.#listener = listener;
  }

  emit(event: AgentEvent): void {
    this.#listener(event);
  }

  end(status: 'completed' | 'interrupted' | 'failed' = 'completed', extra: Partial<Extract<AgentEvent, { type: 'turnEnded' }>> = {}): void {
    this.emit({ type: 'turnEnded', status, failure: null, usage: null, durationMs: null, ...extra });
  }

  async send(input: AgentTurnInput): Promise<void> { this.sent.push(input); }
  async steer(input: AgentTurnInput): Promise<void> { this.steered.push(input); }
  async interrupt(): Promise<void> {
    this.interrupted += 1;
    this.end('interrupted');
  }
  async update(settings: AgentSettings): Promise<'applied' | 'restart'> {
    this.updates.push(settings);
    return 'applied';
  }
  async close(): Promise<void> { this.closed = true; }
}

export class FakeDriver implements AgentDriver {
  readonly id: string;
  readonly name: string;
  usageLimits: UsageLimits | null | undefined;
  /// Set, `limits()` fails with it.
  limitsFailure: Error | undefined;
  readonly capabilities: AgentCapabilities = {};
  readonly lends = true;
  readonly projectRules = ['CLAUDE.md'];
  models: AgentModel[] = [{ id: 'small', name: 'Small', efforts: ['low', 'high'] }];
  readonly sessions: FakeSession[] = [];
  readonly branches: { from: string; keep: number }[] = [];
  nativeConfig: NativeConfig | undefined;
  /// What a single answer returns; without it the driver cannot generate.
  generate?: (input: GenerateInput) => Promise<string>;
  historyFails = false;
  updated?: () => void;
  contextLimit?: (model: string | null, cwd: string) => Promise<ContextLimit | null>;
  compactionSummary?: (nativeId: string, cwd: string, options?: { timeoutMs?: number }) => Promise<string | null>;
  memoryFolder?: (cwd: string) => Promise<string | null>;
  statusOverride: Partial<AgentStatus> = {};
  #next = 1;

  constructor(id = 'fake') {
    this.id = id;
    this.name = `Fake ${id}`;
  }

  async status(): Promise<AgentStatus> {
    return {
      id: this.id, name: this.name, available: true, reason: null, version: '1.0.0',
      models: this.models, permissionModes: [{ id: 'default', name: '默认', description: null }],
      capabilities: this.capabilities, commands: [], ...this.statusOverride
    };
  }

  async open(options: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession> {
    if (options.history?.length && !this.historyFails) listener({ type: 'historyWritten' });
    const session = new FakeSession(options.nativeId ?? `${this.id}-native-${this.#next++}`, options, listener);
    this.sessions.push(session);
    return session;
  }

  limitsRead = 0;
  async limits(): Promise<UsageLimits | null> {
    this.limitsRead += 1;
    if (this.limitsFailure) throw this.limitsFailure;
    return this.usageLimits ?? null;
  }

  replied: (limits: UsageLimits) => void = () => undefined;
  onLimits(listener: (limits: UsageLimits) => void): void {
    this.replied = listener;
  }

  readonly resetsUsed: string[] = [];
  async resetLimits(reset: string): Promise<ResetOutcome> {
    const limits = this.usageLimits;
    const found = limits?.resets?.find(entry => entry.id === reset);
    if (!limits || !found) return 'noCredit';
    this.resetsUsed.push(reset);
    for (const window of limits.windows) if (found.clears.includes(window.id)) window.usedPercent = 0;
    limits.resets = limits.resets!.filter(entry => entry !== found);
    return 'reset';
  }

  async branch(input: BranchInput): Promise<BranchResult> {
    this.branches.push({ from: input.nativeId, keep: input.keep });
    return { nativeId: `${input.nativeId}~${input.keep}`, kept: input.keep };
  }

  readonly deleted: string[] = [];
  readonly moves: { nativeId: string; to: string; result: string }[] = [];
  renamesOnMove = false;

  async deleteSession(nativeId: string): Promise<void> {
    this.deleted.push(nativeId);
  }

  async moveSession(nativeId: string, _from: string, to: string): Promise<string> {
    const result = this.renamesOnMove ? `${nativeId}@moved` : nativeId;
    this.moves.push({ nativeId, to, result });
    return result;
  }

  get latest(): FakeSession {
    const session = this.sessions.at(-1);
    if (!session) throw new Error('还没有会话');
    return session;
  }
}

/// A way from one machine to another that can be cut, and refuses to connect until opened again.
export async function cuttableRoute(port: number) {
  const open = new Set<Socket>();
  let refusing = false;
  const server = createServer(socket => {
    if (refusing) return socket.destroy();
    const far = tcpConnect(port, '127.0.0.1');
    open.add(socket);
    socket.pipe(far).pipe(socket);
    const end = () => { socket.destroy(); far.destroy(); open.delete(socket); };
    socket.on('error', end).on('close', end);
    far.on('error', end).on('close', end);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    route: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
    cut: () => { refusing = true; for (const socket of open) socket.destroy(); },
    reopen: () => { refusing = false; },
    close: () => { for (const socket of open) socket.destroy(); server.close(); }
  };
}
