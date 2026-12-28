import type { ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import type {
  AgentCapabilities, AgentDriver, AgentEvent, AgentModel, AgentProgram, AgentSession, AgentStatus,
  AgentTrace, BranchInput, BranchResult, ContextLimit, GenerateInput, HistoryReadOptions, LimitsRead, NativeConfig, NativeHistory, NativeSessionSummary,
  OpenSessionOptions, PermissionMode, SessionListing, SummaryOptions, UsageLimits
} from '../../contracts/agents.ts';
import type { SettingSpec } from '../../contracts/extensions.ts';
import { compactionOptions } from '../compaction.ts';
import { defaultPermissionOption } from '../permissions.ts';
import type { Log } from '../../contracts/extensions.ts';
import { ProbeCache, withSignIn } from '../status.ts';
import { AcpHistory, excludeFolders } from './history.ts';
import { AcpBranches } from './branches.ts';
import { AcpSession, connectAgent, type AcpAgentConfig, type AcpConnection, type AcpHistorySource, type AcpSessionInfo } from './session.ts';
import { isSummaryFolder, summarizeSession, summaryFolder } from './summary.ts';
import type { AcpFlavor } from './flavor.ts';
import { errorText } from '../../contracts/errors.ts';
import { withTimeout } from '../process.ts';
import { stopProcess } from '../../contracts/line-process.ts';
import { lightModel } from '../light.ts';
import { atLeast } from '../program.ts';

/// Opening a session took OpenCode 1 second on 2026-12-03; Antigravity's loads from Google's servers.
const LEARN_TIMEOUT_MS = 60_000;
const GENERATE_TIMEOUT_MS = 90_000;
const DELETE_TIMEOUT_MS = 10_000;
/// ACP's error for something the agent does not have.
const RESOURCE_NOT_FOUND = -32002;

interface AcpDriverOptions {
  environment: () => Promise<NodeJS.ProcessEnv>;
  dataDirectory?: string;
  hostVersion: string;
  log: Log;
  trace?: AgentTrace;
  onProcess?: (child: ChildProcess) => void;
}

export class AcpDriver implements AgentDriver {
  readonly id: string;
  readonly name: string;
  #config: AcpAgentConfig;
  #options: AcpDriverOptions;
  #info: AcpSessionInfo = { configOptions: [], modes: null, commands: [] };
  #efforts = new Map<string, string[]>();
  #probe = new ProbeCache(() => this.#initialize(), probe => probe.available, { gone: () => this.program ? this.program.version().then(version => !version, () => true) : false });
  #history: AcpHistorySource;
  #branches: AcpBranches | null = null;
  #learned = false;
  #capabilities: AgentCapabilities = {};

  readonly program?: AgentProgram;
  readonly askingMode?: string;
  readonly branch?: (input: BranchInput) => Promise<BranchResult>;
  readonly compactionSummary?: (nativeId: string, cwd: string, options?: SummaryOptions) => Promise<string | null>;
  readonly limits?: (options?: LimitsRead) => Promise<UsageLimits | null>;
  readonly signedIn?: () => Promise<boolean | null>;
  readonly nativeConfig?: NativeConfig;
  readonly rulesFile?: () => Promise<string>;
  readonly projectRules?: string[];

  constructor(config: AcpAgentConfig, options: AcpDriverOptions) {
    this.id = config.id;
    this.name = config.name;
    this.#config = config;
    this.#options = options;
    const canSummarize = Boolean(config.flavor?.silentCompaction && options.dataDirectory);
    const ignored = [...(config.ignoreHistoryFolders ?? []), ...(this.#ownFolder ? [this.#ownFolder] : []),
      ...(canSummarize ? [summaryFolder(options.dataDirectory!, config.id)] : [])];
    const isInternal = canSummarize
      ? async (folder: string) => isSummaryFolder(folder, config.id) || Boolean(await config.isInternalHistoryFolder?.(folder))
      : config.isInternalHistoryFolder;
    this.#history = config.history ?? new AcpHistory({ ...config, ignoreHistoryFolders: ignored, ...(isInternal ? { isInternalHistoryFolder: isInternal } : {}) }, options);
    if (config.flavor?.askingMode) this.askingMode = config.flavor.askingMode;
    if (config.flavor?.forkAfter) {
      const branches = this.#branches = new AcpBranches(config, options);
      this.branch = input => branches.branch(input);
    }
    if (canSummarize) {
      const dataDirectory = options.dataDirectory!;
      this.#capabilities.silentCompaction = true;
      this.compactionSummary = async (nativeId, _cwd, summaryOptions) => summarizeSession(summaryOptions?.lent ? await this.#lentConfig(summaryFolder(dataDirectory, config.id), []) : config, nativeId, {
        ...options, dataDirectory, ...(summaryOptions?.timeoutMs !== undefined ? { timeoutMs: summaryOptions.timeoutMs } : {}),
        discard: (connected, sessionId) => this.#discard(connected, sessionId)
      });
    }
    if (config.program) this.program = config.program;
    if (config.limits) {
      const read = config.limits;
      // Whether the account has usage windows shows only in what it reads: OpenCode's key may or
      // may not have a Go subscription.
      this.limits = async options => {
        const limits = await read(options);
        this.#capabilities.usageWindows = Boolean(limits?.windows.length);
        return limits;
      };
    }
    if (config.writeHistory) this.#capabilities.history = true;
    if (config.flavor?.promptBytes) this.#capabilities.promptBytes = config.flavor.promptBytes;
    if (config.flavor?.namesSessions) this.#capabilities.titles = true;
    if (config.flavor?.choosesModels) this.#capabilities.modelChoice = true;
    if (config.signedIn) {
      const check = config.signedIn;
      this.signedIn = () => check();
    }
    if (config.nativeConfig) this.nativeConfig = config.nativeConfig;
    if (config.rulesFile) this.rulesFile = config.rulesFile;
    if (config.projectRules) this.projectRules = config.projectRules;
    this.#load();
  }

  get #version(): string | null {
    return this.#probe.last?.version ?? this.#info.version ?? null;
  }

  get #canCompactAt(): boolean {
    const compact = this.#config.flavor?.compactAt;
    return Boolean(compact && (!compact.since || atLeast(this.#version, compact.since)));
  }

  get capabilities(): AgentCapabilities {
    return this.#canCompactAt ? { ...this.#capabilities, compactAt: true } : this.#capabilities;
  }

  /// Known from the version once its status has been asked.
  get lends(): boolean {
    const remote = this.#config.flavor?.remote;
    return Boolean(remote && (!remote.since || atLeast(this.#probe.last?.version ?? null, remote.since)));
  }

  async status(): Promise<AgentStatus> {
    const { canImport, canDelete: _canDelete, ...probe } = await this.#probe.get();
    return withSignIn({
      id: this.id,
      name: this.name,
      ...probe,
      models: models(this.#info.configOptions, this.#efforts, await this.#config.titleModel?.().catch(() => null) ?? null),
      permissionModes: this.#permissionModes(),
      capabilities: { ...this.capabilities, import: canImport },
      commands: this.#info.commands
    }, probe.available && this.#config.signedIn ? await this.#config.signedIn(probe.version).catch(() => null) : null);
  }

  ownModel(): string | null {
    return this.#info.ownModel ?? null;
  }

  /// The mode new conversations start in, for an agent OrZen gives a mode that asks nothing: that
  /// one, as Claude Code's and Codex's start (2026-11-02, the user's choice). Compaction points
  /// appear once the agent version is known to honor them over ACP.
  get options(): SettingSpec[] | undefined {
    const full = this.#config.flavor?.fullAccess;
    const list: SettingSpec[] = [
      ...(full ? [defaultPermissionOption(this.#permissionModes(), full.mode.id)] : []),
      ...(this.#canCompactAt ? compactionOptions() : [])
    ];
    return list.length ? list : undefined;
  }

  #permissionModes(): PermissionMode[] {
    const flavor = this.#config.flavor;
    const own: PermissionMode[] = (this.#info.modes?.availableModes.map(mode => ({ id: mode.id, name: mode.name, description: mode.description ?? null }))
      ?? selectEntries(this.#info.configOptions, 'mode').map(entry => ({ id: entry.value, name: entry.name, description: entry.description ?? null })))
      .map(mode => ({ ...mode, ...flavor?.modes?.[mode.id] }));
    const full = flavor?.fullAccess;
    return full && (!own.length || own.some(mode => mode.id === full.native)) ? [...own, full.mode] : own;
  }

  updated(): void {
    this.#probe.forget();
    this.#learned = false;
    void this.#history.stop();
  }

  async listSessions(options: SessionListing): Promise<NativeSessionSummary[]> {
    const sessions = await this.#history.list(options);
    return this.#config.history && this.#ownFolder ? excludeFolders(sessions, [this.#ownFolder]) : sessions;
  }

  readonly historyAttachments = true;

  readSession(nativeId: string, options?: HistoryReadOptions): Promise<NativeHistory> {
    return this.#history.read(nativeId, options);
  }

  /// By the protocol's `session/delete` where the agent offers it, else its own way
  /// (`AcpAgentConfig.deleteSession`); kept when it has neither.
  async deleteSession(nativeId: string, cwd: string): Promise<void | 'kept'> {
    await this.#branches?.release(nativeId);
    const { available, reason, canDelete } = await this.#probe.get();
    if (!canDelete && this.#config.deleteSession) return this.#config.deleteSession(nativeId, cwd);
    if (!available) throw new Error(reason ?? `${this.name} 不可用`);
    if (!canDelete) return 'kept';
    const { child, connection, exit } = await connectAgent(this.#config, tmpdir(), this.#options, () => ({
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      sessionUpdate: async () => undefined
    }));
    try {
      await withTimeout(connection.deleteSession({ sessionId: nativeId }), DELETE_TIMEOUT_MS, `${this.name} 没有响应`);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== RESOURCE_NOT_FOUND) throw await exit.failure(error);
    } finally {
      await stopProcess(child, { terminate: true, graceMs: 3_000 });
    }
  }

  stop(): Promise<void> {
    this.#branches?.stop();
    return this.#history.stop();
  }

  /// History goes into a session here only: for another machine's conversation it goes as text.
  /// Written into a session other than the one given, it counts once that session has started;
  /// when it does not start, the one given goes on, and the history goes as text.
  async open(given: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession> {
    const write = this.#config.writeHistory;
    const failed = (nativeId: string | null, error: unknown) => this.#options.log('acp.history.failed', { agent: this.id, nativeId, error: errorText(error) });
    const written = write && given.history?.length && !given.remote
      ? await write({ nativeId: given.nativeId, cwd: given.cwd, model: given.model ?? this.ownModel() }, given.history).catch(error => {
        failed(given.nativeId, error);
        return null;
      })
      : null;
    if (written === null || written === given.nativeId) {
      if (written !== null) listener({ type: 'historyWritten' });
      return this.#start(given, listener);
    }
    try {
      const session = await this.#start({ ...given, nativeId: written }, listener);
      listener({ type: 'historyWritten' });
      return session;
    } catch (error) {
      failed(written, error);
      return this.#start(given, listener);
    }
  }

  async #start(options: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AcpSession> {
    const effective = !this.#canCompactAt && options.compactAt ? { ...options, compactAt: null } : options;
    const lent = effective.remote && this.#config.flavor?.remote ? await this.#lent(effective, this.#config.flavor.remote) : null;
    let session: AcpSession | null = null;
    const listen = (event: AgentEvent) => {
      if (event.type === 'info' && event.context?.maxTokens && session?.model) this.#window(session.model, event.context.maxTokens);
      listener(event);
    };
    session = await AcpSession.open(lent?.config ?? this.#config, lent?.options ?? effective, listen, {
      environment: this.#options.environment,
      hostVersion: this.#options.hostVersion,
      log: this.#options.log,
      ...(this.#options.trace ? { trace: this.#options.trace } : {}),
      ...(this.#options.onProcess ? { onProcess: this.#options.onProcess } : {}),
      ...(this.#options.dataDirectory ? { instructionsFolder: join(this.#options.dataDirectory, 'acp', 'instructions') } : {}),
      onInfo: info => this.#remember(info)
    }, this.#branches?.take(effective));
    return session;
  }

  /// The window the agent last reported for the model, in a turn of any conversation; none before
  /// its first turn on this Host. ACP reports no compaction threshold, so the window stands for it.
  async contextLimit(model: string | null): Promise<ContextLimit | null> {
    const id = model ?? this.#info.ownModel ?? currentValue(this.#info.configOptions, 'model');
    const window = id ? this.#info.windows?.[id] : undefined;
    return window ? { window, compactAt: null } : null;
  }

  #window(model: string, size: number): void {
    if (this.#info.windows?.[model] === size) return;
    this.#info = { ...this.#info, windows: { ...this.#info.windows, [model]: size } };
    this.#save();
  }

  /// For another machine's conversation: its files in the session's folder here, its arguments and
  /// environment, and the user-wide rules after the conversation's instructions when it says it
  /// reads none then (`AcpFlavor.remote`).
  async #lent(options: OpenSessionOptions, remote: NonNullable<AcpFlavor['remote']>): Promise<{ config: AcpAgentConfig; options: OpenSessionOptions }> {
    const config = await this.#lentConfig(options.cwd, options.mcpServers.map(server => server.name));
    const rules = !remote.readsRules && this.#config.rulesFile ? await readFile(await this.#config.rulesFile(), 'utf8').catch(() => '') : '';
    const instructions = [options.instructions, rules.trim()].filter(Boolean).join('\n\n');
    return { config, options: { ...options, ...(instructions ? { instructions } : {}) } };
  }

  /// How the program starts in that folder for another machine, with those MCP servers only.
  async #lentConfig(folder: string, servers: string[]): Promise<AcpAgentConfig> {
    const remote = this.#config.flavor?.remote;
    if (!remote) throw new Error(`${this.name} 不能借给别的主机`);
    const { files = {}, args = [], env = {} } = await remote.launch({
      servers, folder, command: this.#config.command, args: this.#config.args, environment: { ...(await this.#options.environment()), ...this.#config.env }
    });
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(folder, name)), { recursive: true });
      await writeFile(join(folder, name), content);
    }
    return { ...this.#config, args: [...this.#config.args, ...args], env: { ...this.#config.env, ...env } };
  }

  /// A report with no models keeps the ones known, with their efforts: agy 1.5.25 reports none
  /// when it cannot reach Google as it starts, and asks no more in that process (2026-12-07).
  #remember(info: Partial<AcpSessionInfo>): void {
    const reported = info.configOptions;
    const withModels = Boolean(reported && selectEntries(reported, 'model').length);
    const configOptions = reported && !withModels
      ? [...this.#info.configOptions.filter(option => option.category === 'model' || (option.category === 'thought_level' && !reported.some(other => other.category === 'thought_level'))),
        ...reported.filter(option => option.category !== 'model')]
      : reported;
    this.#info = { ...this.#info, ...info, ...(configOptions ? { configOptions } : {}) };
    const current = currentValue(this.#info.configOptions, 'model');
    if (current && withModels) this.#efforts.set(current, selectEntries(reported!, 'thought_level').map(entry => entry.value));
    this.#save();
  }

  get #ownFolder(): string | null {
    return this.#options.dataDirectory ? join(this.#options.dataDirectory, 'acp', `${this.id}-models`) : null;
  }

  async #learn({ child, connection, initialized }: Pick<AcpConnection, 'child' | 'connection' | 'initialized'>): Promise<void> {
    const folder = this.#ownFolder;
    const known = selectEntries(this.#info.configOptions, 'model').length && (!this.capabilities.modelChoice || this.#info.ownModel !== undefined);
    if (!folder || this.#learned || known) return;
    this.#learned = true;
    try {
      mkdirSync(folder, { recursive: true });
      const created = await withTimeout(connection.newSession({ cwd: folder, mcpServers: [] }), LEARN_TIMEOUT_MS, `${this.name} 没有响应`);
      this.#remember({ configOptions: created.configOptions ?? [], modes: created.modes ?? null, ownModel: currentValue(created.configOptions ?? [], 'model') });
      await this.#discard({ child, connection, initialized }, created.sessionId);
    } catch (error) {
      this.#options.log('acp.models.failed', { agent: this.id, error: errorText(error) });
    }
  }

  async generate(input: GenerateInput): Promise<string> {
    const folder = this.#ownFolder ?? tmpdir();
    mkdirSync(folder, { recursive: true });
    const said: string[] = [];
    const config = input.lent ? await this.#lentConfig(folder, []) : this.#config;
    const { child, connection, initialized, exit } = await connectAgent(config, folder, this.#options, () => ({
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      sessionUpdate: async ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') said.push(update.content.text);
      }
    }));
    let sessionId: string | null = null;
    try {
      const created = await withTimeout(connection.newSession({ cwd: folder, mcpServers: [] }), LEARN_TIMEOUT_MS, `${this.name} 没有响应`);
      sessionId = created.sessionId;
      const model = (created.configOptions ?? []).find(option => option.category === 'model' && option.type === 'select');
      if (input.model && model) await connection.setSessionConfigOption({ sessionId, configId: model.id, value: input.model });
      said.length = 0;
      const response = await withTimeout(connection.prompt({ sessionId, prompt: [{ type: 'text', text: input.prompt }] }), GENERATE_TIMEOUT_MS, `${this.name} 没有给出回答`);
      const failure = this.#config.flavor?.failure?.(said);
      if (failure) throw new Error(failure.message);
      const answer = said.join('').trim();
      if (response.stopReason !== 'end_turn' || !answer) throw new Error(`${this.name} 没有给出回答`);
      return answer;
    } catch (error) {
      const explained = this.#config.flavor?.explain?.(error);
      throw explained ? new Error(explained.message) : await exit.failure(error);
    } finally {
      if (sessionId) await this.#discard({ child, connection, initialized }, sessionId).catch(error => this.#options.log('acp.discard.failed', { agent: this.id, error: errorText(error) }));
      child.kill();
    }
  }

  /// The last thing asked of the process. An agent's own way needs it ended, and by itself: DeepSeek
  /// Harness writes what it caches of a session as it goes.
  async #discard({ child, connection, initialized }: Pick<AcpConnection, 'child' | 'connection' | 'initialized'>, sessionId: string): Promise<void> {
    const capabilities = initialized.agentCapabilities?.sessionCapabilities;
    if (capabilities?.close) await withTimeout(connection.closeSession({ sessionId }), 3_000).catch(() => undefined);
    if (capabilities?.delete) await withTimeout(connection.deleteSession({ sessionId }), DELETE_TIMEOUT_MS);
    else if (this.#config.deleteSession) {
      await stopProcess(child, { terminate: false, graceMs: 3_000 });
      await this.#config.deleteSession(sessionId);
    }
  }

  get #file(): string | null {
    return this.#options.dataDirectory ? join(this.#options.dataDirectory, 'acp', `${this.id}.json`) : null;
  }

  #load(): void {
    if (!this.#file) return;
    try {
      const kept = JSON.parse(readFileSync(this.#file, 'utf8')) as { info?: AcpSessionInfo; efforts?: Record<string, string[]> };
      if (kept.info) this.#info = { ...this.#info, ...kept.info };
      for (const [model, efforts] of Object.entries(kept.efforts ?? {})) this.#efforts.set(model, efforts);
    } catch {
    }
  }

  #save(): void {
    if (!this.#file) return;
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(this.#file, JSON.stringify({ info: this.#info, efforts: Object.fromEntries(this.#efforts) }));
    } catch (error) {
      this.#options.log('acp.info.save.failed', { agent: this.id, error: errorText(error) });
    }
  }

  async #initialize(): Promise<Pick<AgentStatus, 'available' | 'reason' | 'version'> & { canImport: boolean; canDelete: boolean }> {
    try {
      const { child, connection, initialized } = await connectAgent(this.#config, tmpdir(), this.#options, () => ({
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        sessionUpdate: async () => undefined
      }));
      await this.#learn({ child, connection, initialized }).finally(() => child.kill());
      const caps = initialized.agentCapabilities;
      const version = initialized.agentInfo?.version ?? null;
      if (version !== this.#info.version) this.#remember({ version });
      return {
        available: true, reason: null, version,
        canImport: Boolean(this.#config.history || (caps?.loadSession && caps?.sessionCapabilities?.list)),
        canDelete: Boolean(caps?.sessionCapabilities?.delete)
      };
    } catch (error) {
      return { available: false, reason: errorText(error), version: null, canImport: false, canDelete: false };
    }
  }
}

function selectEntries(options: SessionConfigOption[], category: string) {
  const option = options.find(candidate => candidate.category === category && candidate.type === 'select');
  if (!option || option.type !== 'select') return [];
  return option.options.flatMap(entry => ('value' in entry ? [entry] : entry.options));
}

function models(options: SessionConfigOption[], known: Map<string, string[]>, own: string | null): AgentModel[] {
  const efforts = selectEntries(options, 'thought_level').map(entry => entry.value);
  const entries = selectEntries(options, 'model').map(entry => ({ id: entry.value, name: entry.name }));
  const light = entries.find(entry => entry.id === own)?.id ?? lightModel(entries)?.id;
  return entries.map(entry => ({ ...entry, efforts: known.get(entry.id) ?? efforts, ...(entry.id === light ? { light: true } : {}) }));
}

function currentValue(options: SessionConfigOption[], category: string): string | null {
  const option = options.find(candidate => candidate.category === category && candidate.type === 'select');
  return option && 'currentValue' in option && typeof option.currentValue === 'string' ? option.currentValue : null;
}
