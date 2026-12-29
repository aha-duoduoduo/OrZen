import { compactionOptions } from '../compaction.ts';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { hostname, platform } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_PERMISSION_OPTION, REMOTE_TOOLS_SERVER,
  type AgentCapabilities, type AgentDriver, type AgentEvent, type AgentSession, type AgentSettings, type AgentStatus,
  type AgentTurnInput, type BranchInput, type BranchResult, type HistoryReadOptions, type McpServer, type LimitsRead, type NativeHistory,
  type NativeServer, type OpenSessionOptions, type UsageLimits
} from '../../contracts/agents.ts';
import type { Log, SettingSpec } from '../../contracts/extensions.ts';
import type { MachineInfo, MachineNetwork } from '../../contracts/machines.ts';
import type { RequestAnswer } from '../../contracts/records.ts';
import { isImage } from '../attachments.ts';

import { withTimeout } from '../process.ts';
import { ProbeCache } from '../status.ts';
import { borrowSpace, fromWire, LENT_METHODS, type LentArgs, type LentHeld, type LentMethod, type LentResult, type LentStatus, type MemoryFile } from '../../contracts/remote-channel.ts';
import { BORROWED_MCP_PREFIX, borrowedSkillsPath, listBorrowedSkills, readBorrowedServers } from '../../contracts/borrowed-config.ts';
import { HttpMcpBridge, StdioMcpBridge, type McpBridge } from './mcp-bridge.ts';
import type { ConversationCommands } from './commands.ts';
import { borrowedState, type BorrowedState } from './state.ts';
import { MachineTools } from './tools.ts';
import { errorText, leftWork, unlessGivenUp } from '../../contracts/errors.ts';
import { spacedName } from '../../contracts/language.ts';

const PROJECT_INSTRUCTIONS_LIMIT = 40_000;
const STATUS_WAIT_MS = 20_000;
/// How long a machine has to say whether it lends the agent, when one is looked for.
const ASK_WAIT_MS = 8_000;
/// How long the other machine has to take new settings, and to close a session: one that is closing
/// itself answers neither, and the conversation does not wait for it.
const SETTINGS_WAIT_MS = 5_000;
const CLOSE_WAIT_MS = 10_000;
/// Match RemoteRunner's offline expiry so borrower-side MCP processes do not linger indefinitely
/// if the lender stays away.
const GONE_MS = 30 * 60_000;
/// The status line a conversation shows while the machine running its agent is away.
const AWAY_STATUS = 'lender';
/// Settings this machine keeps for a borrowed agent: the rest belong to the machine that runs it.
const KEPT_OPTIONS = [DEFAULT_PERMISSION_OPTION, ...compactionOptions().map(option => option.key)];

interface RemoteDriverOptions {
  agent: string;
  name: string;
  environment: () => Promise<NodeJS.ProcessEnv>;
  log: Log;
  dataDirectory?: string;
  onProcess?: (child: ChildProcess) => void;
  goneMs?: number;
  /// How long a search of files may take.
  searchMs?: number;
}

interface Runner {
  call<T = any>(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<T>;
  note(method: string, params?: Record<string, unknown>): void;
  readonly online: boolean;
}

interface OpenSession {
  ref: string;
  machine: string;
  listener: (event: AgentEvent) => void;
  tools: MachineTools;
  bridges: Map<string, McpBridge>;
  session: RemoteSession | null;
  /// Being told to stop: it starts nothing more here.
  stopping: boolean;
}

// The lender's agent's methods, each asked of it as it is (`LENT`); `limits` says they are elsewhere.
export interface RemoteDriver extends Required<Pick<AgentDriver, Exclude<LentMethod, OwnLent>>> {}
type OwnLent = 'limits' | 'branch' | 'readSession' | 'endWork';
const OWN_LENT: LentMethod[] = ['limits', 'branch', 'readSession', 'endWork'] satisfies OwnLent[];

/// One agent of another of the owner's machines, used here: the program, its sign-in and its records
/// are there, the files and commands here (`MachineTools`). It goes to the first machine that lends
/// it, and stays with it while it does; a conversation goes back to the machine its session is on.
export class RemoteDriver implements AgentDriver {
  readonly id: string;
  readonly name: string;
  #options: RemoteDriverOptions;
  #machines: MachineNetwork | null = null;
  #commands: ConversationCommands | null = null;
  /// The machine it borrows from: the one last found, kept while it is known.
  #lender: string | null = null;
  /// The machine a session is on, for the agent `forSession` gives.
  #pinned: string | null = null;
  #lent: LentStatus | null = null;
  #sessions = new Map<string, OpenSession>();
  #awayTimers = new Map<string, NodeJS.Timeout>();
  #running = new Map<string, { abort: AbortController; ref: string }>();
  // Gone is a lender off line or no longer lending, rather than one slow to answer.
  #status = new ProbeCache(() => this.#check(), status => status.available, { gone: () => !this.lender?.online });
  #release: (() => void)[] = [];
  #limitsListeners: ((limits: UsageLimits) => void)[] = [];
  #onChanged: (() => void) | null = null;

  constructor(options: RemoteDriverOptions) {
    this.#options = { ...options };
    this.id = options.agent;
    this.name = options.name;
    for (const method of LENT_METHODS) {
      if (!OWN_LENT.includes(method)) Object.defineProperty(this, method, { value: (...args: unknown[]) => this.#lend(method, args as LentArgs<typeof method>), configurable: true });
    }
  }

  /// Whether a machine lending it was found; the lender's status is shown then, even while it is away.
  get borrowing(): boolean {
    return this.#lender !== null;
  }

  get lender(): MachineInfo | null {
    return this.#lender ? this.#machines?.find(this.#lender) ?? null : null;
  }

  get askingMode(): string | undefined {
    return this.#lent?.held.askingMode;
  }

  get historyAttachments(): true | undefined {
    return this.#lent?.held.historyAttachments;
  }

  ownModel(): string | null {
    return this.#lent?.held.ownModel ?? null;
  }

  get capabilities(): AgentCapabilities {
    return this.#lent?.capabilities ?? {};
  }

  get options(): SettingSpec[] {
    return (this.#lent?.held.options ?? []).filter(option => KEPT_OPTIONS.includes(option.key));
  }

  /// Whether the lender's agent has that member (`LENT`).
  has(member: LentMethod | LentHeld): boolean {
    return (LENT_METHODS as string[]).includes(member) ? this.#lent?.methods.includes(member as LentMethod) ?? false : this.#lent?.held[member as LentHeld] !== undefined;
  }

  attach(machines: MachineNetwork, commands: ConversationCommands, onChanged?: () => void): void {
    this.#machines = machines;
    this.#commands = commands;
    this.#onChanged = onChanged ?? null;
    const space = borrowSpace(this.id);
    this.#release.push(
      machines.handle(space, {
        call: (_from, method, params) => this.#answer(method, params),
        note: (from, method, params) => method === 'limits' ? this.#limitsTold(from.id, params as UsageLimits) : this.#note(method, params)
      }),
      machines.on('restarted', machine => this.#gone(machine.id, spacedName(`${machine.name} 上的 Host 重启了`))),
      machines.on('offline', machine => this.#away(machine, true)),
      machines.on('online', machine => this.#away(machine, false))
    );
  }

  status(): Promise<AgentStatus> {
    return this.#status.get();
  }

  /// Whether a conversation's session is on another machine, from what it kept of it.
  holds(state: unknown): boolean {
    return borrowedState(state) !== null;
  }

  /// The machine a session is on, or a new one would be.
  lenderOf(state: unknown): string | null {
    return borrowedState(state)?.lender ?? this.#lender;
  }

  /// The lender's agent on the machine a session is on, whichever it borrows from now, with only
  /// the methods it has there; all of them while that machine does not answer, as each then fails.
  async forSession(state: unknown): Promise<AgentDriver | null> {
    const kept = borrowedState(state)?.lender;
    if (!kept) return null;
    const pinned = new RemoteDriver(this.#options);
    pinned.#machines = this.#machines;
    pinned.#pinned = kept;
    pinned.#lent = kept === this.#lender && this.#lent ? this.#lent
      : await withTimeout(pinned.#runner(kept).call<LentStatus>('status'), ASK_WAIT_MS).catch(() => null);
    if (!pinned.#lent) return pinned;
    return new Proxy(pinned, {
      get(target, key) {
        if ((LENT_METHODS as (string | symbol)[]).includes(key) && !target.has(key as LentMethod)) return undefined;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
  }

  /// What opens a native session on the first of the owner's other machines that has it, the one
  /// borrowed from first; null when each says it has not. Throws when none has it and one of them
  /// could not be asked, or could not tell.
  async locate(nativeId: string, state: unknown): Promise<BorrowedState | null> {
    const machines = this.#machines;
    if (!machines) return null;
    const others = machines.list().filter(machine => machine.id !== machines.id);
    const order = [...others.filter(machine => machine.id === this.#lender), ...others.filter(machine => machine.id !== this.#lender)];
    const unasked = Symbol('unasked');
    const answers = await Promise.all(order.map(async machine => {
      if (!machine.online && !await machines.ready(machine.id, ASK_WAIT_MS)) return unasked;
      return withTimeout(this.#runner(machine.id).call('sessionMetadata', { args: [nativeId] }), ASK_WAIT_MS).then(fromWire, () => unasked);
    }));
    const found = order.find((_machine, index) => answers[index] && answers[index] !== unasked);
    if (found) return { lender: found.id, state: borrowedState(state)?.state ?? state ?? null };
    const away = order.filter((_machine, index) => answers[index] === unasked);
    if (away.length) throw new Error(`${away.map(machine => machine.name).join('、')} 说不出有没有，不知道这个会话在哪台主机上`);
    return null;
  }

  /// Its sessions run elsewhere, without this machine's memory folder.
  readsMemory(): boolean {
    return false;
  }

  /// What a session it makes there keeps: where it is.
  #kept(): BorrowedState | null {
    const lender = this.#pinned ?? this.#lender;
    return lender ? { lender, state: null } : null;
  }

  /// Looks again for a machine that lends it, as when this one's own went.
  refresh(): void {
    this.#status.forget();
  }

  /// The machine its native session is on, from what the conversation kept of it, or the lender now.
  async #reach(state?: unknown): Promise<{ machine: MachineInfo; runner: Runner } | { reason: string }> {
    const kept = borrowedState(state)?.lender ?? this.#pinned;
    const id = kept ?? this.#lender ?? (await this.#find())?.id;
    const machine = id ? this.#machines?.find(id) ?? null : null;
    if (!this.#machines || !machine) return { reason: kept ? `这个对话的 ${this.name} 在另一台主机上，这台主机不认识它了` : `你的其他主机都没有可以借用的 ${this.name}` };
    if (!await this.#machines.ready(machine.id, STATUS_WAIT_MS)) return { reason: `连不上 ${machine.name}，这个对话的 ${this.name} 在那里` };
    return { machine, runner: this.#runner(machine.id) };
  }

  /// The first of the owner's other machines that lends it now, the one used so far first: those
  /// connected are asked, then those still connecting, as after a start, waited for a little.
  async #find(): Promise<MachineInfo | null> {
    const machines = this.#machines;
    if (!machines) return null;
    const others = machines.list().filter(machine => machine.id !== machines.id);
    const order = [...others.filter(machine => machine.id === this.#lender), ...others.filter(machine => machine.id !== this.#lender)];
    const ask = (machine: MachineInfo) => withTimeout(this.#runner(machine.id).call<LentStatus>('status'), ASK_WAIT_MS).catch(() => null);
    for (const group of [order.filter(machine => machine.online), order.filter(machine => !machine.online)]) {
      const answers = await Promise.all(group.map(async machine => machine.online || await machines.ready(machine.id, ASK_WAIT_MS) ? ask(machine) : null));
      const found = group.findIndex((_machine, index) => answers[index]?.lendable);
      if (found < 0) continue;
      this.#lender = group[found]!.id;
      this.#lent = answers[found]!;
      return group[found]!;
    }
    return null;
  }

  #runner(id: string): Runner {
    const machines = this.#machines!;
    const agent = this.id;
    return {
      call: (method, params, signal) => machines.call(id, `lend.${method}`, { ...params, agent }, signal),
      note: (method, params) => machines.note(id, `lend.${method}`, { ...params, agent }),
      get online() { return machines.find(id)?.online ?? false; }
    };
  }

  /// One of the lender's agent's own methods (`LENT`).
  async #lend<M extends LentMethod>(method: M, args: LentArgs<M>): Promise<LentResult<M>> {
    return fromWire(await this.#call(method, { args })) as LentResult<M>;
  }

  async endWork(nativeId: string, turns?: string[]): Promise<void | 'away'> {
    const lender = this.#pinned ?? this.#lender;
    return lender && this.#machines?.find(lender)?.online ? this.#lend('endWork', [nativeId, turns]) : 'away';
  }

  /// A call to the machine that runs it, failing at once when it cannot be reached.
  async #call<T = any>(method: string, params?: Record<string, unknown>): Promise<T> {
    const reached = await this.#reach();
    if ('reason' in reached) throw new Error(reached.reason);
    return reached.runner.call<T>(method, params);
  }

  async #check(): Promise<AgentStatus> {
    // The machine it borrowed from was taken off the owner's.
    if (this.#lender && this.#machines && !this.#machines.find(this.#lender)) {
      this.#lender = null;
      this.#lent = null;
    }
    const base: AgentStatus = {
      id: this.id, name: this.name, available: false, reason: null, version: null, models: [], permissionModes: [],
      capabilities: this.capabilities, commands: []
    };
    const lender = this.lender?.online ? this.lender : await this.#find();
    const kept = lender ?? this.lender;
    if (!kept) return { ...base, reason: `你的其他主机都没有可以借用的 ${this.name}` };
    const named = { ...base, name: borrowedName(this.name, kept.name), borrowed: { name: this.name, machine: kept.name } };
    if (!lender || !await this.#machines!.ready(lender.id, STATUS_WAIT_MS)) return { ...named, reason: `连不上 ${kept.name}` };
    try {
      const status = await withTimeout(this.#runner(lender.id).call<LentStatus>('status'), ASK_WAIT_MS);
      if (!status.lendable) {
        this.#lender = null;
        const other = await this.#find();
        if (other) return this.#check();
        return { ...named, reason: status.reason ?? `${kept.name} 上的 ${this.name} 不能用了` };
      }
      this.#lent = status;
      const { options: _options, login: _login, setup: _setup, lendable: _lendable, methods: _methods, held: _held, ...rest } = status;
      return { ...rest, name: borrowedName(this.name, lender.name), borrowed: { name: this.name, machine: lender.name } };
    } catch (error) {
      return { ...named, reason: errorText(error) };
    }
  }

  async open(options: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession> {
    const reached = await unlessGivenUp(this.#reach(options.state), options.signal);
    if ('reason' in reached) throw new Error(reached.reason);
    const ref = randomUUID();
    const bridges = new Map<string, McpBridge>();
    const servers: { name: string; trusted: boolean; timeoutSeconds?: number }[] = [{ name: REMOTE_TOOLS_SERVER, trusted: false, timeoutSeconds: 3_600 }];
    const borrowedServers: (McpServer & { explicitCwd?: string })[] = [];
    const borrowedNames: string[] = [];
    const wireToReal = new Map<string, string>();
    let borrowedConfigError: string | null = null;
    if (this.#options.dataDirectory) {
      let configured: Record<string, NativeServer> = {};
      try {
        configured = await readBorrowedServers(this.#options.dataDirectory);
      } catch (error) {
        borrowedConfigError = errorText(error);
        this.#options.log('remote.mcp.config.failed', { error: borrowedConfigError });
      }
      for (const [name, server] of Object.entries(configured)) {
        if (server.disabled || name === REMOTE_TOOLS_SERVER) continue;
        const wireName = `${BORROWED_MCP_PREFIX}${name}`;
        if (server.url) {
          if (server.sse) {
            this.#options.log('remote.mcp.skipped', { server: name, reason: 'sse' });
            continue;
          }
          borrowedServers.push({ type: 'http', name: wireName, url: server.url, headers: server.headers, trusted: false, ...(server.toolTimeoutSeconds ? { timeoutSeconds: server.toolTimeoutSeconds } : {}) });
          borrowedNames.push(wireName);
          wireToReal.set(wireName, name);
        } else if (server.command) {
          borrowedServers.push({
            type: 'stdio', name: wireName, command: server.command, args: server.args ?? [], env: server.env, trusted: false,
            ...(server.cwd ? { explicitCwd: server.cwd } : {}), ...(server.toolTimeoutSeconds ? { timeoutSeconds: server.toolTimeoutSeconds } : {})
          });
          borrowedNames.push(wireName);
          wireToReal.set(wireName, name);
        }
      }
    }
    const allServers: (McpServer & { explicitCwd?: string })[] = [...options.mcpServers, ...borrowedServers];
    for (const server of allServers) {
      if (server.name === REMOTE_TOOLS_SERVER || bridges.has(server.name)) continue;
      bridges.set(server.name, server.type === 'http'
        ? new HttpMcpBridge(server.url, server.headers)
        : new StdioMcpBridge({
            name: server.name, command: server.command, args: server.args, env: server.env,
            ...(server.explicitCwd ? { explicitCwd: server.explicitCwd } : {}), cwd: options.cwd,
            conversationId: options.conversationId, environment: this.#options.environment,
            timeoutSeconds: server.timeoutSeconds, onProcess: this.#options.onProcess, log: this.#options.log
          }));
      servers.push(serverEntry(server));
    }
    const machine = reached.machine.id;
    const commands = this.#commands!.of(options.conversationId);
    const kept = (event: AgentEvent): AgentEvent => {
      if (event.type === 'state') return { ...event, state: { lender: machine, state: event.state } satisfies BorrowedState };
      if (event.type === 'item' && wireToReal.size > 0) return restoreBorrowedServerName(event, wireToReal);
      return event;
    };
    const open: OpenSession = { ref, machine, listener: event => listener(kept(event)), tools: new MachineTools(options.cwd, this.#options.environment, commands, this.#options.searchMs), bridges, session: null, stopping: false };
    this.#sessions.set(ref, open);
    try {
      const lent = this.#lent ?? await unlessGivenUp(withTimeout(reached.runner.call<LentStatus>('status'), ASK_WAIT_MS), options.signal);
      const opening = reached.runner.call<{ nativeId: string; model: string | null }>('open', {
        ref, conversationId: options.conversationId, nativeId: options.nativeId, state: borrowedState(options.state)?.state ?? options.state,
        cwd: options.cwd, model: options.model, effort: options.effort, fast: options.fast === true, permissionMode: options.permissionMode,
        ...(options.compactAt ? { compactAt: options.compactAt } : {}),
        instructions: await this.#instructions(options, reached.machine, lent.held.projectRules ?? [], borrowedNames), servers, ...(options.history?.length ? { history: options.history } : {})
      }, options.signal);
      options.signal?.addEventListener('abort', () => void opening.then(() => reached.runner.note('closeLater', { ref }), () => undefined), { once: true });
      const opened = await unlessGivenUp(opening, options.signal);
      open.session = new RemoteSession(reached.runner, ref, opened.nativeId, opened.model, () => this.#dropSession(ref), () => commands.moveForMessage(), stopping => {
        open.stopping = stopping;
        if (stopping) this.#cancelCalls(ref);
      });
      // Kept from the start, so a conversation whose agent saves nothing still goes back to this machine.
      if (!borrowedState(options.state)) listener({ type: 'state', state: { lender: machine, state: options.state ?? null } satisfies BorrowedState });
      if (borrowedConfigError) open.listener({ type: 'info', status: { key: 'borrowed-mcp-error', text: '借用主机的 MCP 配置损坏，本次未加载' } });
      if (!reached.runner.online) open.listener({ type: 'info', status: { key: AWAY_STATUS, text: `${reached.machine.name} 已断开` } });
      return open.session;
    } catch (error) {
      await this.#dropSession(ref);
      throw error;
    }
  }

  /// What it must know about working here, and the project's own instructions, which the agent
  /// would otherwise read from the folder it runs in.
  async #instructions(options: OpenSessionOptions, lender: MachineInfo, rules: string[], borrowedServers: string[]): Promise<string> {
    const project = (await Promise.all(rules.map(name =>
      readFile(join(options.cwd, name), 'utf8').then(text => `Contents of ${join(options.cwd, name)}:\n\n${text.slice(0, PROJECT_INSTRUCTIONS_LIMIT)}`, () => '')
    ))).filter(Boolean);
    const dataDirectory = this.#options.dataDirectory;
    const skillsFolder = dataDirectory ? borrowedSkillsPath(dataDirectory) : null;
    const skills = dataDirectory ? await listBorrowedSkills(dataDirectory) : [];
    const serverNote = borrowedServers.length
      ? `The MCP servers ${borrowedServers.map(name => `"${name}"`).join(', ')} also run on that machine (names prefixed with "${BORROWED_MCP_PREFIX}" correspond to this host's Borrowed Harnesses MCP servers).`
      : '';
    const skillNote = skills.length
      ? [
          `Available skills on this machine (use the "${REMOTE_TOOLS_SERVER}" MCP server's Read tool to read a skill's SKILL.md when you need it):`,
          ...skills.map(skill => skill.description ? `- ${skill.name}: ${skill.description} (${skill.file})` : `- ${skill.name} (${skill.file})`)
        ].join('\n')
      : '';
    const installNote = skillsFolder ? [
      'Installing skills or MCP servers on this machine:',
      `- Put skills for borrowed harnesses in ${skillsFolder} (each as <name>/SKILL.md), not in the shared ~/.agents/skills folder.`,
      '- To add, update, or remove an MCP server on this machine, do not edit any harness config files or run harness install commands; call OrZen\'s "borrowed_mcp" tool instead, which registers it under this host\'s "Borrowed Harnesses" for new sessions.'
    ].join('\n') : '';
    return [
      [
        `You work on the machine "${this.#machines?.name ?? hostname()}" (${platform()}, ${hostname()}). The working directory there is ${options.cwd}.`,
        `The tools of the "${REMOTE_TOOLS_SERVER}" MCP server (Bash, Read, Write, Edit, Glob, Grep) run on that machine: use them for all files and commands.`,
        ...(serverNote ? [serverNote] : []),
        `${this.name} itself runs on another machine ("${lender.name}"), so the working directory, platform, git status and date folder your environment describes are not where you work. Do not go by them, and do not try to reach that machine's files or commands.`
      ].join(' '),
      ...(skillNote ? [skillNote] : []),
      ...(installNote ? [installNote] : []),
      ...project,
      ...(options.instructions ? [options.instructions] : [])
    ].join('\n\n');
  }

  /// That machine went away or came back: its conversations say so while it is away, and after the
  /// offline expiry its borrower-side MCP bridge processes are stopped.
  #away(machine: MachineInfo, away: boolean): void {
    if (machine.id === this.#lender || (!away && this.#lender === null)) {
      this.#status.forget();
      this.#onChanged?.();
    }
    for (const open of this.#sessions.values()) {
      if (open.machine === machine.id) open.listener({ type: 'info', status: { key: AWAY_STATUS, text: away ? `${machine.name} 已断开` : null } });
    }
    const existing = this.#awayTimers.get(machine.id);
    if (!away) {
      if (existing) clearTimeout(existing);
      this.#awayTimers.delete(machine.id);
      return;
    }
    if (existing || ![...this.#sessions.values()].some(open => open.machine === machine.id)) return;
    const timer = setTimeout(() => {
      this.#awayTimers.delete(machine.id);
      for (const open of this.#sessions.values()) {
        if (open.machine === machine.id) void this.#suspendBridges(open);
      }
    }, this.#options.goneMs ?? GONE_MS);
    timer.unref();
    this.#awayTimers.set(machine.id, timer);
  }

  async leftMemory(cwd: string): Promise<MemoryFile[] | null> {
    const machine = this.lender;
    if (!machine?.online) return null;
    return this.#runner(machine.id).call<MemoryFile[]>('memoryLeft', { cwd });
  }

  async memoryTaken(cwd: string, names: string[]): Promise<void> {
    await this.#call('memoryTaken', { cwd, names });
  }

  async branch(input: BranchInput): Promise<BranchResult> {
    return { ...await this.#lend('branch', [input]), state: this.#kept() };
  }

  async readSession(nativeId: string, options?: HistoryReadOptions): Promise<NativeHistory> {
    return { ...await this.#lend('readSession', [nativeId, options]), state: this.#kept() };
  }

  async limits(options?: LimitsRead): Promise<UsageLimits | null> {
    const limits = await this.#lend('limits', [options]);
    return limits && { ...limits, elsewhere: true };
  }

  onLimits(listener: (limits: UsageLimits) => void): void {
    this.#limitsListeners.push(listener);
  }

  #limitsTold(machine: string, limits: UsageLimits): void {
    if (machine !== this.#lender) return;
    for (const listener of this.#limitsListeners) listener({ ...limits, elsewhere: true });
  }

  async stop(): Promise<void> {
    this.#onChanged = null;
    for (const release of this.#release.splice(0)) release();
    for (const timer of this.#awayTimers.values()) clearTimeout(timer);
    this.#awayTimers.clear();
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all(sessions.map(open => this.#closeBridges(open)));
  }

  #dropSession(ref: string): Promise<void> {
    const open = this.#sessions.get(ref);
    if (!open) return Promise.resolve();
    this.#sessions.delete(ref);
    this.#cancelCalls(ref);
    return this.#closeBridges(open);
  }

  /// Cancels here what the session asked for, which its machine cannot while it is away.
  #cancelCalls(ref: string): void {
    for (const running of this.#running.values()) if (running.ref === ref) running.abort.abort();
  }

  async #suspendBridges(open: OpenSession): Promise<void> {
    await Promise.all([...open.bridges.values()].map(bridge => bridge.suspend().catch(() => undefined)));
  }

  async #closeBridges(open: OpenSession): Promise<void> {
    await Promise.all([...open.bridges.values()].map(bridge => bridge.close().catch(() => undefined)));
  }

  async #answer(method: string, params: any): Promise<unknown> {
    if (method !== 'mcp') throw new Error(`不支持 ${method}`);
    const open = this.#sessions.get(params.ref);
    if (!open) throw new Error('这个会话已经结束');
    if (open.stopping) throw new Error('这一轮已经停止');
    const abort = new AbortController();
    this.#running.set(params.request, { abort, ref: params.ref });
    try {
      if (params.server === REMOTE_TOOLS_SERVER) return await open.tools.handle(params.message, abort.signal);
      const bridge = open.bridges.get(params.server);
      if (!bridge) throw new Error(`没有 ${params.server} 这个 MCP 服务`);
      return await bridge.call(params.message, abort.signal);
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
    if (event.type === 'info' && event.model && open.session) open.session.model = event.model;
    if (event.type === 'info' && event.background !== undefined) open.session?.noteBackground(event.background, event.wakeupsOnly === true);
    if (event.type === 'ended') this.#dropSession(params.ref);
    open.listener(event);
  }

  /// That machine restarted, or dropped this one: what ran there has ended.
  #gone(machine: string, reason: string): void {
    if (machine === this.#lender) {
      this.#status.forget();
      this.#onChanged?.();
    }
    const sessions = [...this.#sessions.values()].filter(open => open.machine === machine);
    if (!sessions.length) return;
    for (const open of sessions) this.#dropSession(open.ref);
    for (const open of sessions) {
      open.listener({ type: 'ended', error: reason, restarted: true });
    }
  }
}

class RemoteSession implements AgentSession {
  readonly nativeId: string;
  readonly canSteer = true;
  model: string | null;
  backgroundWork = false;
  wakeupsOnly = false;
  #runner: Runner;
  #ref: string;
  #closed: () => Promise<void>;
  #messageCame: () => void;
  #stopping: (stopping: boolean) => void;

  constructor(runner: Runner, ref: string, nativeId: string, model: string | null, closed: () => Promise<void>, messageCame: () => void, stopping: (stopping: boolean) => void) {
    this.#runner = runner;
    this.#ref = ref;
    this.nativeId = nativeId;
    this.model = model;
    this.#closed = closed;
    this.#messageCame = messageCame;
    this.#stopping = stopping;
  }

  noteBackground(value: boolean, wakeupsOnly: boolean): void {
    this.backgroundWork = value;
    this.wakeupsOnly = wakeupsOnly;
  }

  send(input: AgentTurnInput, signal?: AbortSignal): Promise<void> {
    this.#stopping(false);
    return this.#give('send', input, signal);
  }

  steer(input: AgentTurnInput, signal?: AbortSignal): Promise<void> {
    this.#messageCame();
    return this.#give('steer', input, signal);
  }

  async #give(method: 'send' | 'steer', input: AgentTurnInput, signal?: AbortSignal): Promise<void> {
    const portableInput = await portable(input);
    await unlessGivenUp(this.#runner.call(method, { ref: this.#ref, input: portableInput }, signal), signal);
  }

  async interrupt(): Promise<void> {
    const asked = this.#runner.call('interrupt', { ref: this.#ref });
    this.#stopping(true);
    // Told, though some of its work goes on: what an earlier turn started may call again.
    await asked.catch(error => { if (!leftWork(error)) throw error; this.#stopping(false); throw error; });
    this.#stopping(false);
  }

  /// One that cannot be told now is closed, and the next takes the settings as it opens.
  async update(settings: AgentSettings): Promise<'applied' | 'restart'> {
    if (!this.#runner.online) return 'restart';
    return withTimeout(this.#update(settings), SETTINGS_WAIT_MS).catch(() => 'restart' as const);
  }

  permissionNow(permissionMode: string | null): void {
    void this.#update({ permissionMode }).catch(() => undefined);
  }

  async #update(settings: AgentSettings): Promise<'applied' | 'restart'> {
    const result = await this.#runner.call<'applied' | 'restart'>('update', { ref: this.#ref, settings });
    if (settings.model !== undefined) this.model = settings.model === 'default' ? null : settings.model;
    return result;
  }

  async close(): Promise<void> {
    const closing = this.#closed();
    if (this.#runner.online) await withTimeout(this.#runner.call('close', { ref: this.#ref }), CLOSE_WAIT_MS).catch(() => undefined);
    else this.#runner.note('closeLater', { ref: this.#ref });
    await closing;
  }
}

async function portable(input: AgentTurnInput): Promise<AgentTurnInput & { attachments: (AgentTurnInput['attachments'][number] & { data?: string })[] }> {
  return {
    ...input,
    attachments: await Promise.all(input.attachments.map(async attachment =>
      isImage(attachment) ? { ...attachment, data: await readFile(attachment.path, 'base64') } : attachment))
  };
}

/// Its name as shown where it is borrowed: which machine's it is.
export function borrowedName(name: string, machine: string): string {
  return `${name}（${machine}）`;
}

function serverEntry(server: McpServer): { name: string; trusted: boolean; timeoutSeconds?: number } {
  return { name: server.name, trusted: Boolean(server.trusted), ...(server.timeoutSeconds ? { timeoutSeconds: server.timeoutSeconds } : {}) };
}

function restoreBorrowedServerName(event: Extract<AgentEvent, { type: 'item' }>, wireToReal: Map<string, string>): AgentEvent {
  if (!event.data || typeof event.data !== 'object') return event;
  const data = event.data as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...data };
  if (typeof data.server === 'string') {
    const real = wireToReal.get(data.server);
    if (real) { next.server = real; changed = true; }
  }
  if (typeof data.tool === 'string') {
    for (const [wire, real] of wireToReal) {
      if (data.tool.startsWith(`mcp__${wire}__`)) {
        next.tool = `mcp__${real}__${data.tool.slice(`mcp__${wire}__`.length)}`;
        changed = true;
        break;
      }
      if (data.tool.startsWith(`${wire}/`)) {
        next.tool = `${real}/${data.tool.slice(wire.length + 1)}`;
        changed = true;
        break;
      }
    }
  }
  return changed ? { ...event, data: next } : event;
}
