import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import type {
  AgentCapabilities, AgentDriver, AgentEvent, AgentModel, AgentProgram, AgentSession, AgentStatus,
  AgentTrace, HistoryReadOptions, LimitsRead, NativeConfig, NativeHistory, NativeSessionSummary,
  OpenSessionOptions, PermissionMode, SessionListing, UsageLimits
} from '../../contracts/agents.ts';
import type { SettingSpec } from '../../contracts/extensions.ts';
import { defaultPermissionOption } from '../permissions.ts';
import type { Log } from '../../contracts/extensions.ts';
import { ProbeCache } from '../status.ts';
import { AcpHistory, excludeFolders } from './history.ts';
import { AcpSession, connectAgent, type AcpAgentConfig, type AcpHistorySource, type AcpSessionInfo } from './session.ts';
import { errorText } from '../../contracts/errors.ts';
import { withTimeout } from '../process.ts';
import type { ClientSideConnection, InitializeResponse } from '@agentclientprotocol/sdk';

/// Opening a session took OpenCode 1 second on 2026-12-03; Antigravity's loads from Google's servers.
const LEARN_TIMEOUT_MS = 60_000;


interface AcpDriverOptions {
  environment: () => Promise<NodeJS.ProcessEnv>;
  /// Where what the last session reported is kept, so the models and modes are there after a
  /// restart before any session runs; nowhere when not given.
  dataDirectory?: string;
  hostVersion: string;
  log: Log;
  trace?: AgentTrace;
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
  /// Whether this Host has opened its session to learn the models, which it does once.
  #learned = false;

  readonly capabilities: AgentCapabilities = {};
  readonly program?: AgentProgram;
  readonly limits?: (options?: LimitsRead) => Promise<UsageLimits | null>;
  readonly signedIn?: () => Promise<boolean | null>;
  readonly nativeConfig?: NativeConfig;
  readonly rulesFile?: () => Promise<string>;

  constructor(config: AcpAgentConfig, options: AcpDriverOptions) {
    this.id = config.id;
    this.name = config.name;
    this.#config = config;
    this.#options = options;
    this.#history = config.history ?? new AcpHistory(config, options);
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
    if (config.signedIn) this.signedIn = config.signedIn;
    if (config.nativeConfig) this.nativeConfig = config.nativeConfig;
    if (config.rulesFile) this.rulesFile = config.rulesFile;
    this.#load();
  }

  /// Whether the agent starts and answers `initialize`. Models, modes and commands are what the
  /// last session reported; until one has, the probe opens one to learn them (see `#learn`).
  async status(): Promise<AgentStatus> {
    const { canImport, ...probe } = await this.#probe.get();
    return {
      id: this.id,
      name: this.name,
      ...probe,
      models: models(this.#info.configOptions, this.#efforts),
      permissionModes: this.#permissionModes(),
      capabilities: { ...this.capabilities, import: canImport },
      commands: this.#info.commands
    };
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
    void this.#history.stop();
  }

  /// The agent's sessions, without the ones the probe opened.
  async listSessions(options: SessionListing): Promise<NativeSessionSummary[]> {
    const sessions = await this.#history.list(options);
    return this.#learnFolder ? excludeFolders(sessions, [this.#learnFolder]) : sessions;
  }

  readonly historyAttachments = true;

  readSession(nativeId: string, options?: HistoryReadOptions): Promise<NativeHistory> {
    return this.#history.read(nativeId, options);
  }

  stop(): Promise<void> {
    return this.#history.stop();
  }

  open(options: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession> {
    return AcpSession.open(this.#config, options, listener, {
      environment: this.#options.environment,
      hostVersion: this.#options.hostVersion,
      log: this.#options.log,
      ...(this.#options.trace ? { trace: this.#options.trace } : {}),
      ...(this.#options.dataDirectory ? { instructionsFolder: join(this.#options.dataDirectory, 'acp', 'instructions') } : {}),
      onInfo: info => this.#remember(info)
    });
  }

  #remember(info: Partial<AcpSessionInfo>): void {
    this.#info = { ...this.#info, ...info };
    const current = currentValue(this.#info.configOptions, 'model');
    if (current && info.configOptions) this.#efforts.set(current, selectEntries(info.configOptions, 'thought_level').map(entry => entry.value));
    this.#save();
  }

  /// The folder of the Host's where the probe opens its session, left out of the session lists.
  get #learnFolder(): string | null {
    return this.#options.dataDirectory ? join(this.#options.dataDirectory, 'acp', `${this.id}-models`) : null;
  }

  /// An agent reports its models and modes only for a session: on a Host no session has run it on
  /// yet, one is opened, once, with no MCP servers of OrZen's, in a folder of the Host's, then
  /// closed, then deleted where the agent can delete it (the protocol's `session/delete`, or its own
  /// command), so its own list keeps no empty session; else one is left in that folder.
  async #learn(connection: ClientSideConnection, initialized: InitializeResponse): Promise<void> {
    const folder = this.#learnFolder;
    if (!folder || this.#learned || selectEntries(this.#info.configOptions, 'model').length || this.#info.modes) return;
    this.#learned = true;
    try {
      mkdirSync(folder, { recursive: true });
      const created = await withTimeout(connection.newSession({ cwd: folder, mcpServers: [] }), LEARN_TIMEOUT_MS, `${this.name} 没有响应`);
      this.#remember({ configOptions: created.configOptions ?? [], modes: created.modes ?? null });
      const capabilities = initialized.agentCapabilities?.sessionCapabilities;
      if (capabilities?.close) await withTimeout(connection.closeSession({ sessionId: created.sessionId }), 3_000).catch(() => undefined);
      if (capabilities?.delete) await withTimeout(connection.deleteSession({ sessionId: created.sessionId }), 10_000);
      else await this.#config.deleteSession?.(created.sessionId);
    } catch (error) {
      this.#options.log('acp.models.failed', { agent: this.id, error: errorText(error) });
    }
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
function models(options: SessionConfigOption[], known: Map<string, string[]>): AgentModel[] {
  const efforts = selectEntries(options, 'thought_level').map(entry => entry.value);
  return selectEntries(options, 'model').map(entry => ({ id: entry.value, name: entry.name, efforts: known.get(entry.value) ?? efforts }));
}

function currentValue(options: SessionConfigOption[], category: string): string | null {
  const option = options.find(candidate => candidate.category === category && candidate.type === 'select');
  return option && 'currentValue' in option && typeof option.currentValue === 'string' ? option.currentValue : null;
}
