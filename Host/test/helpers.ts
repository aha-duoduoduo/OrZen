import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:net';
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

/// How long to wait for what other programs do, such as git or a child process: a machine other
/// builds keep busy runs them many times slower than an idle one.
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
    claudeMachine: null, bindAddress: '127.0.0.1', port: 0, token: TOKEN, routes: [], hostName: 'test-mac', dataDirectory,
    chatRoot: join(dataDirectory, 'chats'), defaultDirectory: dataDirectory, claudePath: null, codexPath: null, piPath: null,
    acpAgents: [], trace: false, disabledExtensions: [], parentPid: null, onlyAgents: [], updateSource: null
  };
}

/// A port nothing listens on now.
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise(resolve => server.close(resolve));
  return port;
}

/// A Host named `name` on a port of its own, which it tells other machines as its route.
export async function machineConfig(dataDirectory: string, name: string, port?: number): Promise<Config> {
  const own = port ?? await freePort();
  return { ...testConfig(dataDirectory), hostName: name, port: own, routes: [`ws://127.0.0.1:${own}`] };
}

/// The owner's key, as the Mac app keeps it, for enrolling test Hosts.
export function ownerKey(): { key: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { key: publicKey.export({ format: 'jwk' }).x!, privateKey };
}

export function signedBy(privateKey: KeyObject, body: Record<string, unknown>): { payload: string; signature: string } {
  const payload = JSON.stringify(body);
  return { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64url') };
}

/// The owner each test Host was enrolled under, so its devices get certificates from the same key.
const owners = new WeakMap<Host, ReturnType<typeof ownerKey>>();

/// Enrolls the Hosts as the owner's machines, each told where the others are.
export function enrollMachines(hosts: Host[], owner = ownerKey()): typeof owner {
  for (const host of hosts) owners.set(host, owner);
  const machines = hosts.map(host => ({ hostId: host.info.id, name: host.info.name, routes: host.machines.state().routes, updatedAt: new Date().toISOString() }));
  for (const host of hosts) {
    const state = host.machines.state();
    host.machines.enroll(owner.key, signedBy(owner.privateKey, { hostId: state.hostId, name: state.name, key: state.key, issuedAt: new Date().toISOString() }), machines);
  }
  return owner;
}

/// A Host on a free port with its data in `dataDirectory`, running the given agents.
export function testHost(dataDirectory: string, agents: AgentDriver[], extensions: Extension[] = []): Promise<Host> {
  return startHost({ config: testConfig(dataDirectory), agents, extensions, log: () => undefined, version: packageVersion() });
}

/// A protocol client: requests by method name, and every pushed message kept in order.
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

/// Uploads a file as an app does, for a message to take; the attachment the Host made of it.
export async function upload(port: number, name: string, type: string, body: NonNullable<RequestInit['body']>,
  { token = TOKEN, conversationId }: { token?: string; conversationId?: string } = {}): Promise<{ id: string; name: string; sha256: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/v2/attachments${conversationId ? `?conversationId=${conversationId}` : ''}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': type, 'x-file-name': encodeURIComponent(name) }, body
  });
  if (response.status !== 201) throw new Error(`上传失败：${response.status}`);
  return ((await response.json()) as { attachment: { id: string; name: string; sha256: string } }).attachment;
}

/// A device's own key and the certificate the owner's key signed for it (docs/connection.md).
export function deviceCertificate(owner: ReturnType<typeof ownerKey>, { name = '手机', platform = 'ios' }: { name?: string; platform?: string } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const body = { kind: 'device', deviceId: randomUUID(), name, platform, key: publicKey.export({ format: 'jwk' }).x!, issuedAt: new Date().toISOString() };
  return { ...body, privateKey, certificate: signedBy(owner.privateKey, body) };
}

/// Trades a device's certificate for a token on the Host, as the apps do: it signs the value the
/// Host gives it. The answer, `{status, body}`.
export async function openSession(port: number, device: ReturnType<typeof deviceCertificate>): Promise<{ status: number; body: any }> {
  const post = (body: unknown) => fetch(`http://127.0.0.1:${port}/v2/session`, { method: 'POST', body: JSON.stringify(body) });
  const { nonce, hostId } = await (await post({})).json() as { nonce: string; hostId: string };
  const proof = sign(null, Buffer.from(`orzen-machines/1:${nonce}:${hostId}`), device.privateKey).toString('base64url');
  const response = await post({ certificate: device.certificate, nonce, proof });
  return { status: response.status, body: await response.json() };
}

/// What the owner's key signs to take a Host or a device out (`machines.revoke`).
export function revocation(host: Host, id: string) {
  return signedBy(owners.get(host)!.privateKey, { revoked: id, at: new Date().toISOString() });
}

/// One of the owner's devices with its token on the Host, which is enrolled first if it is not.
export async function ownerDevice(host: Host, options: { name?: string; platform?: string } = {}): Promise<string> {
  const owner = owners.get(host) ?? enrollMachines([host]);
  return (await openSession(host.port, deviceCertificate(owner, options))).body.token;
}

/// A phone's push key, as phones tell the Hosts they pair with (`webhooks.follow`).
export const PHONE_KEY = 'e'.repeat(64);

/// One of the owner's phones that tells the Host its push key, as the phone app does on connecting.
export async function followingPhone(host: Host, key = PHONE_KEY): Promise<string> {
  const token = await ownerDevice(host);
  const phone = await connect(host.port, token);
  await phone.call('webhooks.follow', { key });
  phone.socket.close();
  return token;
}

/// Answers a Host registering itself with a test push service, as the service does; whether the
/// request was that.
export function answeredRegistration(request: IncomingMessage, response: ServerResponse): boolean {
  if (request.url !== '/v1/hosts') return false;
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: '0'.repeat(32), secret: 'shared' }));
  return true;
}

/// Calls a tool of the Host's MCP server the way the session's agent would.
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

/// An agent whose behavior the test scripts: it records what it was asked to do and emits the
/// events the test hands it.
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

  /// Ends the running turn as the agent would.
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
  /// What `limits()` reports; drivers without limits leave it undefined.
  usageLimits: UsageLimits | null | undefined;
  /// Set, `limits()` fails with it.
  limitsFailure: Error | undefined;
  readonly capabilities: AgentCapabilities = {};
  /// The models it lists.
  models: AgentModel[] = [{ id: 'small', name: 'Small', efforts: ['low', 'high'] }];
  readonly sessions: FakeSession[] = [];
  /// Branches made: from which native session, keeping how many turns. The branch's native ID is
  /// the source's with `~<kept>` added.
  readonly branches: { from: string; keep: number }[] = [];
  /// Its own configuration, when a test manages one.
  nativeConfig: NativeConfig | undefined;
  /// What a single answer returns; without it the driver cannot generate.
  generate?: (input: GenerateInput) => Promise<string>;
  /// History asked for is not written.
  historyFails = false;
  /// Told its program changed.
  updated?: () => void;
  /// How much a model holds.
  contextLimit?: (model: string | null, cwd: string) => Promise<ContextLimit | null>;
  /// What a session's last compaction left.
  compactionSummary?: (nativeId: string, cwd: string, options?: { timeoutMs?: number }) => Promise<string | null>;
  /// Where it keeps its memory of a project.
  memoryFolder?: (cwd: string) => Promise<string | null>;
  /// What its status says over the usual, such as that it is not there or not signed in.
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

  /// How many times `limits()` was asked.
  limitsRead = 0;
  async limits(): Promise<UsageLimits | null> {
    this.limitsRead += 1;
    if (this.limitsFailure) throw this.limitsFailure;
    return this.usageLimits ?? null;
  }

  /// A model's reply brought new numbers: what the driver tells the Host of them.
  replied: (limits: UsageLimits) => void = () => undefined;
  onLimits(listener: (limits: UsageLimits) => void): void {
    this.replied = listener;
  }

  /// Resets used, by id; a reset empties the windows it clears and is gone.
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

  /// Native sessions deleted, and moved: which one, to which folder, its ID after.
  readonly deleted: string[] = [];
  readonly moves: { nativeId: string; to: string; result: string }[] = [];
  /// Set, a moved session gets a new ID, as Codex's copy does.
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
