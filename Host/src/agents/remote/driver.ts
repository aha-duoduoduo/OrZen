import { CLAUDE_IDLE_COMPACTION, compactionOptions } from '../compaction.ts';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { hostname, platform } from 'node:os';
import { join } from 'node:path';
import {
  REMOTE_TOOLS_SERVER,
  type AgentCapabilities, type AgentCommand, type AgentDriver, type AgentEvent, type AgentSession, type AgentSettings, type AgentStatus,
  type AgentTurnInput, type BranchInput, type BranchResult, type ContextLimit, type GenerateInput, type McpServer, type NativeHistory,
  type LimitsRead, type NativeSessionSummary, type OpenSessionOptions, type SessionListing, type UsageLimits, type ResetOutcome
} from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import type { NativeSessionMetadata } from '../../contracts/records.ts';
import type { MachineInfo, MachineNetwork } from '../../contracts/machines.ts';
import type { RequestAnswer } from '../../contracts/records.ts';
import { isImage } from '../attachments.ts';
import { CLAUDE_PERMISSION_MODES, defaultPermissionOption } from '../permissions.ts';
import { withTimeout } from '../process.ts';
import { ProbeCache } from '../status.ts';
import type { MemoryFile } from '../../contracts/remote-channel.ts';
import { MachineTools } from './tools.ts';
import { errorText, unlessGivenUp } from '../../contracts/errors.ts';
import { spacedName } from '../../contracts/language.ts';

const AGENT = 'claude-code';
const PROJECT_INSTRUCTIONS_LIMIT = 40_000;
const STATUS_WAIT_MS = 20_000;
/// How long the other machine has to take new settings, and to close a session: one that is closing
/// itself answers neither, and the conversation does not wait for it.
const SETTINGS_WAIT_MS = 5_000;
const CLOSE_WAIT_MS = 10_000;

interface RemoteDriverOptions {
  /// The machine whose Claude Code this one uses, by name or Host id; `use` changes it.
  runner: string;
  environment: () => Promise<NodeJS.ProcessEnv>;
  log: Log;
}

/// How a session reaches the machine that runs it.
interface Runner {
  call<T = any>(method: string, params?: unknown, signal?: AbortSignal): Promise<T>;
  note(method: string, params?: unknown): void;
  readonly online: boolean;
}

interface Bridge {
  url: string;
  headers: Record<string, string>;
  /// What the server gave as its session, for the next request.
  session: string | null;
}

interface OpenSession {
  ref: string;
  /// The machine it runs on, by its Host's id.
  machine: string;
  listener: (event: AgentEvent) => void;
  tools: MachineTools;
  bridges: Map<string, Bridge>;
  session: RemoteSession | null;
}

/// Claude Code on another machine, for a machine that has none (docs/connection.md): the other
/// machine's Host runs it, with its login and its records, and this one owns the conversation. Its
/// file and shell tools run here, through MCP, so it works on this machine's files. The two talk
/// over the machine connections: `claude.*` there, `claude-client.*` here.
export class RemoteDriver implements AgentDriver {
  readonly id = AGENT;
  readonly options = [defaultPermissionOption(CLAUDE_PERMISSION_MODES, 'bypassPermissions'), ...compactionOptions()];
  readonly name = 'Claude Code';
  readonly askingMode = 'default';
  readonly capabilities: AgentCapabilities = { history: true, declineReason: true, compactAt: true, idleCompaction: CLAUDE_IDLE_COMPACTION, tellsRead: true };
  #options: RemoteDriverOptions;
  #machines: MachineNetwork | null = null;
  #sessions = new Map<string, OpenSession>();
  /// Tool calls running here, by the other side's request, so one can be stopped.
  #running = new Map<string, { abort: AbortController; machine: string }>();
  #status = new ProbeCache(() => this.#check(), status => status.available);
  #release: (() => void)[] = [];
  #limitsListeners: ((limits: UsageLimits) => void)[] = [];

  constructor(options: RemoteDriverOptions) {
    this.#options = { ...options };
  }

  /// Uses another machine's Claude Code from now on; sessions open on the last one go on there.
  use(runner: string): void {
    if (runner === this.#options.runner) return;
    this.#options.runner = runner;
    this.#status.forget();
  }

  /// The machine connections, once the Host has them.
  attach(machines: MachineNetwork): void {
    this.#machines = machines;
    this.#release.push(
      machines.handle('claude-client', {
        call: (_from, method, params) => this.#answer(method, params),
        note: (from, method, params) => method === 'limits' ? this.#limitsTold(from.id, params as UsageLimits) : this.#note(method, params)
      }),
      machines.on('restarted', machine => this.#gone(machine.id, spacedName(`${machine.name} 上的 Host 重启了`)))
    );
  }

  status(): Promise<AgentStatus> {
    return this.#status.get();
  }

  /// The machine that runs Claude Code, connected within the wait; or why not.
  async #reach(): Promise<{ machine: MachineInfo; runner: Runner } | { reason: string }> {
    const machine = this.#machine();
    if (!this.#machines || !machine) return { reason: `还不认识运行 Claude Code 的主机（${this.#options.runner}），请在 Mac App 的设置里添加它` };
    if (!await this.#machines.ready(machine.id, STATUS_WAIT_MS)) return { reason: `连不上运行 Claude Code 的主机（${machine.name}）` };
    return { machine, runner: this.#runner(machine.id) };
  }

  #machine(): MachineInfo | null {
    return this.#machines?.find(this.#options.runner) ?? null;
  }

  #runner(id: string): Runner {
    const machines = this.#machines!;
    return {
      call: (method, params, signal) => machines.call(id, `claude.${method}`, params, signal),
      note: (method, params) => machines.note(id, `claude.${method}`, params),
      get online() { return machines.find(id)?.online ?? false; }
    };
  }

  /// A call to the machine that runs Claude Code, failing at once when it cannot be reached.
  async #call<T = any>(method: string, params?: unknown): Promise<T> {
    const reached = await this.#reach();
    if ('reason' in reached) throw new Error(reached.reason);
    return reached.runner.call<T>(method, params);
  }

  async #check(): Promise<AgentStatus> {
    const base: AgentStatus = {
      id: this.id, name: this.name, available: false, reason: null, version: null, models: [], permissionModes: [],
      capabilities: this.capabilities, commands: []
    };
    const reached = await this.#reach();
    if ('reason' in reached) return { ...base, reason: reached.reason };
    try {
      const status = await reached.runner.call<AgentStatus>('status');
      // The machine's own: its options and its sign-in, which only that machine makes again.
      const { options: _options, login: _login, ...rest } = status;
      return {
        ...rest,
        capabilities: {
          ...this.capabilities,
          usageWindows: status.capabilities.usageWindows,
          ...(status.capabilities.titles ? { titles: true } : {})
        }
      };
    } catch (error) {
      return { ...base, reason: errorText(error) };
    }
  }

  async open(options: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession> {
    const reached = await unlessGivenUp(this.#reach(), options.signal);
    if ('reason' in reached) throw new Error(reached.reason);
    const ref = randomUUID();
    const bridges = new Map<string, Bridge>();
    const servers: { name: string; trusted: boolean; timeoutSeconds?: number }[] = [{ name: REMOTE_TOOLS_SERVER, trusted: false, timeoutSeconds: 3_600 }];
    for (const server of options.mcpServers) {
      if (server.type !== 'http') {
        // A program here could be run, but not reached from there without more than this.
        this.#options.log('remote.mcp.skipped', { server: server.name });
        continue;
      }
      bridges.set(server.name, { url: server.url, headers: server.headers ?? {}, session: null });
      servers.push(serverEntry(server));
    }
    const open: OpenSession = { ref, machine: reached.machine.id, listener, tools: new MachineTools(options.cwd, this.#options.environment), bridges, session: null };
    this.#sessions.set(ref, open);
    try {
      const opening = reached.runner.call<{ nativeId: string; model: string | null }>('open', {
        ref, conversationId: options.conversationId, nativeId: options.nativeId, state: options.state,
        cwd: options.cwd, model: options.model, effort: options.effort, fast: options.fast === true, permissionMode: options.permissionMode,
        ...(options.compactAt ? { compactAt: options.compactAt } : {}),
        instructions: await this.#instructions(options), servers, ...(options.history?.length ? { history: options.history } : {})
      }, options.signal);
      // Given up once that machine had it, it opens there all the same, and is closed then.
      options.signal?.addEventListener('abort', () => void opening.then(() => reached.runner.note('closeLater', { ref }), () => undefined), { once: true });
      const opened = await unlessGivenUp(opening, options.signal);
      open.session = new RemoteSession(reached.runner, ref, opened.nativeId, opened.model, () => this.#sessions.delete(ref));
      return open.session;
    } catch (error) {
      this.#sessions.delete(ref);
      throw error;
    }
  }

  /// What it must know about working here, and the project's own instructions, which Claude Code
  /// would otherwise read from the folder it runs in.
  async #instructions(options: OpenSessionOptions): Promise<string> {
    const project = (await Promise.all(['CLAUDE.md', join('.claude', 'CLAUDE.md')].map(name =>
      readFile(join(options.cwd, name), 'utf8').then(text => `Contents of ${join(options.cwd, name)}:\n\n${text.slice(0, PROJECT_INSTRUCTIONS_LIMIT)}`, () => '')
    ))).filter(Boolean);
    return [
      [
        `You work on the machine "${this.#machines?.name ?? hostname()}" (${platform()}, ${hostname()}). The working directory there is ${options.cwd}.`,
        `The tools of the "${REMOTE_TOOLS_SERVER}" MCP server (Bash, Read, Write, Edit, Glob, Grep) run on that machine: use them for all files and commands.`,
        'Claude Code itself runs on another machine, so the working directory, platform, git status and date folder your environment describes are not where you work. Do not go by them.'
      ].join(' '),
      ...project,
      ...(options.instructions ? [options.instructions] : [])
    ].join('\n\n');
  }

  branch(input: BranchInput): Promise<BranchResult> {
    return this.#call('branch', input);
  }

  /// The memory of `cwd` the machine running Claude Code kept there; null when it is not connected
  /// now.
  async leftMemory(cwd: string): Promise<MemoryFile[] | null> {
    const machine = this.#machine();
    if (!machine || !this.#machines?.find(machine.id)?.online) return null;
    return this.#runner(machine.id).call<MemoryFile[]>('memoryLeft', { cwd });
  }

  /// Tells it those files are kept here now.
  async memoryTaken(cwd: string, names: string[]): Promise<void> {
    await this.#call('memoryTaken', { cwd, names });
  }

  listSessions(options: SessionListing): Promise<NativeSessionSummary[]> {
    return this.#call('listSessions', { options });
  }

  readSession(nativeId: string): Promise<NativeHistory> {
    return this.#call('readSession', { nativeId });
  }

  sessionMetadata(nativeId: string): Promise<NativeSessionMetadata | null> {
    return this.#call('sessionMetadata', { nativeId });
  }

  async deleteSession(nativeId: string, cwd: string): Promise<void> {
    await this.#call('deleteSession', { nativeId, cwd });
  }

  moveSession(nativeId: string, from: string, to: string): Promise<string> {
    return this.#call('moveSession', { nativeId, from, to });
  }

  commands(cwd: string): Promise<AgentCommand[]> {
    return this.#call('commands', { cwd });
  }

  generate(input: GenerateInput): Promise<string> {
    return this.#call('generate', input);
  }

  async limits(options?: LimitsRead): Promise<UsageLimits | null> {
    const limits = await this.#call<UsageLimits | null>('limits', options?.fresh ? { fresh: true } : undefined);
    return limits && { ...limits, elsewhere: true };
  }

  onLimits(listener: (limits: UsageLimits) => void): void {
    this.#limitsListeners.push(listener);
  }

  /// That machine's account, as a reply there changed it: ours only while it is the one used, as a
  /// session goes on where it was opened after another machine is chosen.
  #limitsTold(machine: string, limits: UsageLimits): void {
    if (machine !== this.#machine()?.id) return;
    for (const listener of this.#limitsListeners) listener({ ...limits, elsewhere: true });
  }

  resetLimits(reset: string): Promise<ResetOutcome> {
    return this.#call('resetLimits', { reset });
  }

  queryResets(): Promise<void> {
    return this.#call('queryResets');
  }

  contextLimit(model: string | null, cwd: string): Promise<ContextLimit | null> {
    return this.#call('contextLimit', { model, cwd });
  }

  compactionSummary(nativeId: string, cwd: string): Promise<string | null> {
    return this.#call('compactionSummary', { nativeId, cwd });
  }

  async stop(): Promise<void> {
    for (const release of this.#release.splice(0)) release();
  }

  /// What the other side asks: one MCP request, for the tools here or a server this machine reaches.
  async #answer(method: string, params: any): Promise<unknown> {
    if (method !== 'mcp') throw new Error(`不支持 ${method}`);
    const open = this.#sessions.get(params.ref);
    if (!open) throw new Error('这个会话已经结束');
    const abort = new AbortController();
    this.#running.set(params.request, { abort, machine: open.machine });
    try {
      if (params.server === REMOTE_TOOLS_SERVER) return await open.tools.handle(params.message, abort.signal);
      const bridge = open.bridges.get(params.server);
      if (!bridge) throw new Error(`没有 ${params.server} 这个 MCP 服务`);
      return await forward(bridge, params.message, abort.signal);
    } finally {
      this.#running.delete(params.request);
    }
  }

  #note(method: string, params: any): void {
    if (method === 'mcpCancel') {
      this.#running.get(params.request)?.abort.abort();
      return;
    }
    if (method !== 'event') return;
    const open = this.#sessions.get(params.ref);
    if (!open) return;
    const event = params.event as AgentEvent;
    if (event.type === 'request') {
      const { nativeId } = event;
      open.listener({ ...event, respond: (answer: RequestAnswer) => this.#runner(open.machine).note('respond', { ref: params.ref, nativeId, answer }) });
      return;
    }
    if (event.type === 'info' && event.background !== undefined) open.session?.noteBackground(event.background, event.wakeupsOnly === true);
    open.listener(event);
  }

  /// That machine restarted, or dropped this one: what ran there has ended.
  #gone(machine: string, reason: string): void {
    const sessions = [...this.#sessions.values()].filter(open => open.machine === machine);
    if (!sessions.length) return;
    for (const open of sessions) this.#sessions.delete(open.ref);
    for (const open of sessions) {
      open.listener({ type: 'ended', error: reason, restarted: true });
    }
    for (const running of this.#running.values()) if (running.machine === machine) running.abort.abort();
  }
}

class RemoteSession implements AgentSession {
  readonly nativeId: string;
  readonly canSteer = true;
  readonly model: string | null;
  backgroundWork = false;
  wakeupsOnly = false;
  #runner: Runner;
  #ref: string;
  #closed: () => void;

  constructor(runner: Runner, ref: string, nativeId: string, model: string | null, closed: () => void) {
    this.#runner = runner;
    this.#ref = ref;
    this.nativeId = nativeId;
    this.model = model;
    this.#closed = closed;
  }

  noteBackground(value: boolean, wakeupsOnly: boolean): void {
    this.backgroundWork = value;
    this.wakeupsOnly = wakeupsOnly;
  }

  send(input: AgentTurnInput, signal?: AbortSignal): Promise<void> {
    return this.#give('send', input, signal);
  }

  steer(input: AgentTurnInput, signal?: AbortSignal): Promise<void> {
    return this.#give('steer', input, signal);
  }

  async #give(method: 'send' | 'steer', input: AgentTurnInput, signal?: AbortSignal): Promise<void> {
    const portableInput = await portable(input);
    await unlessGivenUp(this.#runner.call(method, { ref: this.#ref, input: portableInput }, signal), signal);
  }

  async interrupt(): Promise<void> {
    await this.#runner.call('interrupt', { ref: this.#ref });
  }

  /// One that cannot be told now is closed, and the next takes the settings as it opens.
  async update(settings: AgentSettings): Promise<'applied' | 'restart'> {
    if (!this.#runner.online) return 'restart';
    return withTimeout(this.#update(settings), SETTINGS_WAIT_MS).catch(() => 'restart' as const);
  }

  /// The other machine's session takes it at once, as one there does.
  permissionNow(permissionMode: string | null): void {
    void this.#update({ permissionMode }).catch(() => undefined);
  }

  #update(settings: AgentSettings): Promise<'applied' | 'restart'> {
    return this.#runner.call('update', { ref: this.#ref, settings });
  }

  async close(): Promise<void> {
    this.#closed();
    if (this.#runner.online) await withTimeout(this.#runner.call('close', { ref: this.#ref }), CLOSE_WAIT_MS).catch(() => undefined);
    else this.#runner.note('closeLater', { ref: this.#ref });
  }
}

/// A turn's input as it can travel: pictures with their bytes, as they are not on the other machine.
/// Other files stay as paths here, which the tools here read.
async function portable(input: AgentTurnInput): Promise<AgentTurnInput & { attachments: (AgentTurnInput['attachments'][number] & { data?: string })[] }> {
  return {
    ...input,
    attachments: await Promise.all(input.attachments.map(async attachment =>
      isImage(attachment) ? { ...attachment, data: await readFile(attachment.path, 'base64') } : attachment))
  };
}

function serverEntry(server: McpServer): { name: string; trusted: boolean; timeoutSeconds?: number } {
  return { name: server.name, trusted: Boolean(server.trusted), ...(server.timeoutSeconds ? { timeoutSeconds: server.timeoutSeconds } : {}) };
}

/// One JSON-RPC message to an MCP server this machine reaches, and its answer.
async function forward(bridge: Bridge, message: unknown, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(bridge.url, {
    method: 'POST', signal,
    headers: {
      ...bridge.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(bridge.session ? { 'mcp-session-id': bridge.session } : {})
    },
    body: JSON.stringify(message)
  });
  bridge.session = response.headers.get('mcp-session-id') ?? bridge.session;
  if (response.status === 202) return null;
  const text = await response.text();
  if (!response.ok) throw new Error(`MCP 服务返回 ${response.status}`);
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) return JSON.parse(text);
  // The last message of the stream with an ID is the answer; before it, progress.
  const id = (message as { id?: unknown }).id;
  const answers = text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)) as { id?: unknown });
  return answers.findLast(answer => answer.id === id) ?? null;
}
