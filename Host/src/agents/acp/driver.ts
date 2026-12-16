import type { ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import type {
  AgentCapabilities, AgentDriver, AgentEvent, AgentModel, AgentProgram, AgentSession, AgentStatus,
  AgentTrace, BranchInput, BranchResult, GenerateInput, HistoryReadOptions, LimitsRead, NativeConfig, NativeHistory, NativeSessionSummary,
  OpenSessionOptions, PermissionMode, SessionListing, UsageLimits
} from '../../contracts/agents.ts';
import type { SettingSpec } from '../../contracts/extensions.ts';
import { defaultPermissionOption } from '../permissions.ts';
import type { Log } from '../../contracts/extensions.ts';
import { ProbeCache, withSignIn } from '../status.ts';
import { AcpHistory, excludeFolders } from './history.ts';
import { AcpBranches } from './branches.ts';
import { AcpSession, connectAgent, type AcpAgentConfig, type AcpHistorySource, type AcpSessionInfo } from './session.ts';
import { isSummaryFolder, summarizeSession, summaryFolder } from './summary.ts';
import { errorText } from '../../contracts/errors.ts';
import { withTimeout } from '../process.ts';
import { lightModel } from '../light.ts';
import type { ClientSideConnection, InitializeResponse } from '@agentclientprotocol/sdk';

/// Opening a session took OpenCode 1 second on 2026-12-03; Antigravity's loads from Google's servers.
const LEARN_TIMEOUT_MS = 60_000;
/// As long as the other agents' single answers may take.
const GENERATE_TIMEOUT_MS = 90_000;


interface AcpDriverOptions {
  environment: () => Promise<NodeJS.ProcessEnv>;
  /// Where what the last session reported is kept, so the models and modes are there after a
  /// restart before any session runs; nowhere when not given.
  dataDirectory?: string;
  hostVersion: string;
  log: Log;
  trace?: AgentTrace;
  /// Given each process it starts for conversations, as it starts.
  onProcess?: (child: ChildProcess) => void;
}

/// Any agent that speaks the Agent Client Protocol, such as DeepSeek Harness, OpenCode and the
/// agents of the ACP Registry, configured by the command that starts them.
export class AcpDriver implements AgentDriver {
  readonly id: string;
  readonly name: string;
  #config: AcpAgentConfig;
  #options: AcpDriverOptions;
  #info: AcpSessionInfo = { configOptions: [], modes: null, commands: [] };
  /// Each model's efforts as a session reported them while it was the current one: an agent that
  /// reports the current model's alone, as Antigravity does, gives each its own.
  #efforts = new Map<string, string[]>();
  #probe = new ProbeCache(() => this.#initialize(), probe => probe.available);
  #history: AcpHistorySource;
  #branches: AcpBranches | null = null;
  /// Whether this Host has opened its session to learn the models, which it does once a process
  /// while none are known, and again for a new version.
  #learned = false;

  readonly capabilities: AgentCapabilities = {};
  readonly program?: AgentProgram;
  readonly askingMode?: string;
  readonly branch?: (input: BranchInput) => Promise<BranchResult>;
  readonly compactionSummary?: (nativeId: string, cwd: string, options?: { timeoutMs?: number }) => Promise<string | null>;
  readonly limits?: (options?: LimitsRead) => Promise<UsageLimits | null>;
  readonly signedIn?: () => Promise<boolean | null>;
  readonly nativeConfig?: NativeConfig;
  readonly rulesFile?: () => Promise<string>;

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
      this.capabilities.silentCompaction = true;
      this.compactionSummary = (nativeId, _cwd, summaryOptions) => summarizeSession(config, nativeId, {
        ...options, dataDirectory, ...(summaryOptions?.timeoutMs !== undefined ? { timeoutMs: summaryOptions.timeoutMs } : {}),
        discard: (connection, initialized, sessionId) => this.#discard(connection, initialized, sessionId)
      });
    }
    if (config.program) this.program = config.program;
    if (config.limits) {
      const read = config.limits;
      // Whether the account has usage windows shows only in what it reads: OpenCode's key may or
      // may not have a Go subscription.
      this.limits = async options => {
        const limits = await read(options);
        this.capabilities.usageWindows = Boolean(limits?.windows.length);
        return limits;
      };
    }
    if (config.flavor?.namesSessions) this.capabilities.titles = true;
    if (config.flavor?.choosesModels) this.capabilities.modelChoice = true;
    if (config.signedIn) {
      const check = config.signedIn;
      this.signedIn = () => check();
    }
    if (config.nativeConfig) this.nativeConfig = config.nativeConfig;
    if (config.rulesFile) this.rulesFile = config.rulesFile;
    this.#load();
  }

  /// Whether the agent starts and answers `initialize`. Models, modes and commands are what the
  /// last session reported; until one has, the probe opens one to learn them (see `#learn`).
  async status(): Promise<AgentStatus> {
    const { canImport, ...probe } = await this.#probe.get();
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
  /// one, as Claude Code's and Codex's start (2026-11-02, the user's choice).
  get options(): SettingSpec[] | undefined {
    const full = this.#config.flavor?.fullAccess;
    return full ? [defaultPermissionOption(this.#permissionModes(), full.mode.id)] : undefined;
  }

  /// The agent's modes as the last session reported them, in the user's words where OrZen knows
  /// them, and OrZen's own that asks nothing after them.
  #permissionModes(): PermissionMode[] {
    const flavor = this.#config.flavor;
    const own: PermissionMode[] = (this.#info.modes?.availableModes.map(mode => ({ id: mode.id, name: mode.name, description: mode.description ?? null }))
      ?? selectEntries(this.#info.configOptions, 'mode').map(entry => ({ id: entry.value, name: entry.name, description: entry.description ?? null })))
      .map(mode => ({ ...mode, ...flavor?.modes?.[mode.id] }));
    const full = flavor?.fullAccess;
    return full && (!own.length || own.some(mode => mode.id === full.native)) ? [...own, full.mode] : own;
  }

  /// A new version is probed again; sessions running keep the process they have.
  updated(): void {
    this.#probe.forget();
    this.#learned = false;
    void this.#history.stop();
  }

  /// The agent's sessions, without the ones the probe or summary forks opened.
  async listSessions(options: SessionListing): Promise<NativeSessionSummary[]> {
    const sessions = await this.#history.list(options);
    return this.#config.history && this.#ownFolder ? excludeFolders(sessions, [this.#ownFolder]) : sessions;
  }

  readonly historyAttachments = true;

  readSession(nativeId: string, options?: HistoryReadOptions): Promise<NativeHistory> {
    return this.#history.read(nativeId, options);
  }

  stop(): Promise<void> {
    this.#branches?.stop();
    return this.#history.stop();
  }

  open(options: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession> {
    return AcpSession.open(this.#config, options, listener, {
      environment: this.#options.environment,
      hostVersion: this.#options.hostVersion,
      log: this.#options.log,
      ...(this.#options.trace ? { trace: this.#options.trace } : {}),
      ...(this.#options.onProcess ? { onProcess: this.#options.onProcess } : {}),
      ...(this.#options.dataDirectory ? { instructionsFolder: join(this.#options.dataDirectory, 'acp', 'instructions') } : {}),
      onInfo: info => this.#remember(info)
    }, this.#branches?.take(options));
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

  /// The folder of the Host's where it opens sessions of its own (to learn the models, for a single
  /// answer), left out of the session lists.
  get #ownFolder(): string | null {
    return this.#options.dataDirectory ? join(this.#options.dataDirectory, 'acp', `${this.id}-models`) : null;
  }

  /// An agent reports its models and modes only for a session: on a Host that knows none of its
  /// models yet, one is opened, once a process, with no MCP servers of OrZen's, in a folder of the Host's, then
  /// closed, then deleted where the agent can delete it (the protocol's `session/delete`, or its own
  /// command), so its own list keeps no empty session; else one is left in that folder.
  async #learn(connection: ClientSideConnection, initialized: InitializeResponse): Promise<void> {
    const folder = this.#ownFolder;
    const known = selectEntries(this.#info.configOptions, 'model').length && (!this.capabilities.modelChoice || this.#info.ownModel !== undefined);
    if (!folder || this.#learned || known) return;
    this.#learned = true;
    try {
      mkdirSync(folder, { recursive: true });
      const created = await withTimeout(connection.newSession({ cwd: folder, mcpServers: [] }), LEARN_TIMEOUT_MS, `${this.name} 没有响应`);
      this.#remember({ configOptions: created.configOptions ?? [], modes: created.modes ?? null, ownModel: currentValue(created.configOptions ?? [], 'model') });
      await this.#discard(connection, initialized, created.sessionId);
    } catch (error) {
      this.#options.log('acp.models.failed', { agent: this.id, error: errorText(error) });
    }
  }

  /// One answer, in a session of the Host's own opened for it in its folder with no MCP servers,
  /// then deleted as the probe's is. Its tools' permission requests are refused.
  async generate(input: GenerateInput): Promise<string> {
    const folder = this.#ownFolder ?? tmpdir();
    mkdirSync(folder, { recursive: true });
    const said: string[] = [];
    const { child, connection, initialized, exit } = await connectAgent(this.#config, folder, this.#options, () => ({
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
      // An agent may say a failure as its answer, as Antigravity does an account to verify.
      const failure = this.#config.flavor?.failure?.(said);
      if (failure) throw new Error(failure.message);
      const answer = said.join('').trim();
      if (response.stopReason !== 'end_turn' || !answer) throw new Error(`${this.name} 没有给出回答`);
      return answer;
    } catch (error) {
      const explained = this.#config.flavor?.explain?.(error);
      throw explained ? new Error(explained.message) : await exit.failure(error);
    } finally {
      if (sessionId) await this.#discard(connection, initialized, sessionId).catch(error => this.#options.log('acp.discard.failed', { agent: this.id, error: errorText(error) }));
      child.kill();
    }
  }

  /// Closes a session of the Host's own and deletes it where the agent can delete it (the
  /// protocol's `session/delete`, or its own command), so its own list keeps none of them; else it
  /// stays in the Host's folder.
  async #discard(connection: ClientSideConnection, initialized: InitializeResponse, sessionId: string): Promise<void> {
    const capabilities = initialized.agentCapabilities?.sessionCapabilities;
    if (capabilities?.close) await withTimeout(connection.closeSession({ sessionId }), 3_000).catch(() => undefined);
    if (capabilities?.delete) await withTimeout(connection.deleteSession({ sessionId }), 10_000);
    else await this.#config.deleteSession?.(sessionId);
  }

  /// The file of what sessions reported: models and their efforts, modes, commands.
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
      // None kept yet: the first session reports them.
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

  async #initialize(): Promise<Pick<AgentStatus, 'available' | 'reason' | 'version'> & { canImport: boolean }> {
    try {
      const { child, connection, initialized } = await connectAgent(this.#config, tmpdir(), this.#options, () => ({
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        sessionUpdate: async () => undefined
      }));
      await this.#learn(connection, initialized).finally(() => child.kill());
      const caps = initialized.agentCapabilities;
      return {
        available: true, reason: null, version: initialized.agentInfo?.version ?? null,
        canImport: Boolean(this.#config.history || (caps?.loadSession && caps?.sessionCapabilities?.list))
      };
    } catch (error) {
      return { available: false, reason: errorText(error), version: null, canImport: false };
    }
  }
}

/// The choices of a select option in `category`, with groups flattened.
function selectEntries(options: SessionConfigOption[], category: string) {
  const option = options.find(candidate => candidate.category === category && candidate.type === 'select');
  if (!option || option.type !== 'select') return [];
  return option.options.flatMap(entry => ('value' in entry ? [entry] : entry.options));
}

/// The models, each with its own efforts once a session has run on it, else the current model's.
/// The light one is what the agent's own settings give small jobs, when it is among them.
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
