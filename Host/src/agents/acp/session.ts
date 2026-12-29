import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import {
  ClientSideConnection, ndJsonStream, PROTOCOL_VERSION,
  type ContentBlock, type InitializeResponse, type McpServer as AcpMcpServer, type PermissionOption,
  type PromptResponse, type RequestPermissionRequest, type RequestPermissionResponse, type SessionConfigOption,
  type SessionModeState, type SessionNotification
} from '@agentclientprotocol/sdk';
import {
  CONVERSATION_VARIABLE, REMOTE_TOOLS_SERVER, type AgentEvent, type AgentSession, type AgentSettings, type AgentTrace, type AgentTurnInput, type McpServer, type OpenSessionOptions
} from '../../contracts/agents.ts';
import type { AgentProgram, HistoryEntry, HistoryReadOptions, LimitsRead, NativeConfig, NativeHistory, NativeSessionSummary, SessionListing, UsageLimits } from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import type { ModelUsage, RequestAnswer } from '../../contracts/records.ts';
import { machineToolAllowed, permissionAction } from '../tools.ts';
import { AcpUpdateMapper, mcpCall } from './mapping.ts';
import type { AcpFlavor, FlavorQuestion } from './flavor.ts';
import { fileNote, isImage } from '../attachments.ts';
import { AcpExit } from './exit.ts';
import { exitEvents, withTimeout } from '../process.ts';
import { errorText } from '../../contracts/errors.ts';
import { stopProcess } from '../../contracts/line-process.ts';

export interface AcpHistorySource {
  list(options: SessionListing): Promise<NativeSessionSummary[]>;
  read(nativeId: string, options?: HistoryReadOptions): Promise<NativeHistory>;
  stop(): Promise<void>;
}

export interface AcpAgentConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  flavor?: AcpFlavor;
  program?: AgentProgram;
  limits?: (options?: LimitsRead) => Promise<UsageLimits | null>;
  titleModel?: () => Promise<string | null>;
  signedIn?: (version?: string | null) => Promise<boolean | null>;
  nativeConfig?: NativeConfig;
  ignoreHistoryFolders?: string[];
  isInternalHistoryFolder?: (cwd: string) => Promise<boolean>;
  /// Its own way to delete a session, where the protocol's `session/delete` is not offered. With
  /// the folder it was in, when that is known. One it has no more is deleted.
  deleteSession?: (sessionId: string, cwd?: string) => Promise<void>;
  history?: AcpHistorySource;
  /// Writes what a session has not seen into it (`OpenSessionOptions.history`), as its own messages
  /// and tool calls, and gives the session to resume: the one given, or a new one.
  writeHistory?: (session: { nativeId: string | null; cwd: string; model: string | null }, history: HistoryEntry[]) => Promise<string>;
  rulesFile?: () => Promise<string>;
  projectRules?: string[];
}

export interface AcpSessionInfo {
  configOptions: SessionConfigOption[];
  modes: SessionModeState | null;
  commands: { name: string; description: string }[];
  ownModel?: string | null;
  /// Each model's context window, as the agent reports it with a turn's usage (`usage_update`).
  windows?: Record<string, number>;
  version?: string | null;
}

interface AcpSessionDependencies {
  environment: () => Promise<NodeJS.ProcessEnv>;
  hostVersion: string;
  log: Log;
  trace?: AgentTrace;
  onProcess?: (child: ChildProcess) => void;
  onInfo: (info: Partial<AcpSessionInfo>) => void;
  instructionsFolder?: string;
}

const INITIALIZE_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 3_000;
const STEER_METHOD = '_session/steering';

function supportsSteering(initialized: InitializeResponse): boolean {
  const steering = (initialized._meta as { steering?: { supported?: unknown } } | null | undefined)?.steering;
  return steering?.supported === true;
}

export interface AcpConnection {
  child: ChildProcessWithoutNullStreams;
  connection: ClientSideConnection;
  initialized: InitializeResponse;
  exit: AcpExit;
}

export function forConversation(config: AcpAgentConfig, conversationId: string): AcpAgentConfig {
  return { ...config, env: { ...config.env, [CONVERSATION_VARIABLE]: conversationId } };
}

function withCompactAt(config: AcpAgentConfig, compactAt: number | null | undefined): AcpAgentConfig {
  const variable = compactAt && compactAt > 0 ? config.flavor?.compactAt?.env : undefined;
  return variable ? { ...config, env: { ...config.env, [variable]: String(compactAt) } } : config;
}

export async function connectAgent(
  config: AcpAgentConfig,
  cwd: string,
  dependencies: Pick<AcpSessionDependencies, 'environment' | 'hostVersion' | 'log' | 'onProcess'>,
  client: (connection: ClientSideConnection) => ClientHandlers
): Promise<AcpConnection> {
  const child = spawn(config.command, config.args, {
    cwd,
    env: { ...(await dependencies.environment()), ...config.env },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const exit = new AcpExit(child, config, dependencies.log);
  const spawned = new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  await spawned;
  dependencies.onProcess?.(child);
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
  );
  const connection = new ClientSideConnection(agent => client(agent as unknown as ClientSideConnection), stream);
  exit.connected(() => connection.signal.aborted);
  try {
    const initialized = await withTimeout(connection.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'orzen-host', title: 'OrZen', version: dependencies.hostVersion }
    }), INITIALIZE_TIMEOUT_MS, `${config.name} 没有响应`);
    exit.version = initialized.agentInfo?.version;
    return { child, connection, initialized, exit };
  } catch (error) {
    const failure = await exit.failure(error);
    await stopProcess(child, { terminate: true, graceMs: KILL_GRACE_MS });
    throw failure;
  }
}

async function launchInstructions(config: AcpAgentConfig, options: OpenSessionOptions, folder: string | undefined): Promise<AcpAgentConfig | null> {
  const way = config.flavor?.launchInstructions;
  if (!way || !options.instructions || !folder) return null;
  const file = join(folder, `${config.id}-${options.conversationId}${way.extension}`);
  await mkdir(folder, { recursive: true });
  await writeFile(file, way.content(options.instructions));
  const { args = [], env = {} } = way.launch(file, config.env);
  return { ...config, args: [...config.args, ...args], env: { ...config.env, ...env } };
}

export interface ClientHandlers {
  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  sessionUpdate(params: SessionNotification): Promise<void>;
}

/// One conversation run by an ACP agent. An agent that declares the steering extension, or whose
/// flavor takes a prompt sent mid-turn into the turn, takes messages into the running turn; for
/// the others the Host queues messages sent meanwhile.
export class AcpSession implements AgentSession {
  readonly nativeId: string;
  readonly canSteer: boolean;
  #child: ChildProcessWithoutNullStreams;
  #connection: ClientSideConnection;
  #exit: AcpExit;
  #closing = false;
  #initialized: InitializeResponse;
  #emit: (event: AgentEvent) => void;
  #dependencies: AcpSessionDependencies;
  #mapper: AcpUpdateMapper;
  #configOptions: SessionConfigOption[] = [];
  #pending = new Map<string, (response: RequestPermissionResponse) => void>();
  #requests = 0;
  #prompting = false;
  #cancelled = false;
  #keepOthers = false;
  #lastMessage: string | null = null;
  #left = false;
  #prompts = 0;
  #said: string[] = [];
  #allowAll = false;
  /// True while opening or switching into full access, so a mode update naming its native mode
  /// is still reported as full access instead of overwriting the conversation's mode.
  #enteringAllowAll = false;
  #flavor: AcpFlavor | undefined;
  #unnamed: boolean;
  #cwd: string;
  #remote: { cwd: string } | null;
  #mode: string | null;
  #transform: ((update: SessionNotification['update']) => SessionNotification['update'] | null) | null;

  private constructor(state: {
    nativeId: string; child: ChildProcessWithoutNullStreams; connection: ClientSideConnection; exit: AcpExit;
    initialized: InitializeResponse; emit: (event: AgentEvent) => void; dependencies: AcpSessionDependencies;
    mapper: AcpUpdateMapper; flavor: AcpFlavor | undefined; created: boolean; cwd: string;
    remote: { cwd: string } | null; mode: string | null;
  }) {
    this.nativeId = state.nativeId;
    this.#cwd = state.cwd;
    this.#remote = state.remote;
    this.#mode = state.mode;
    this.#flavor = state.flavor;
    this.#unnamed = state.created && state.flavor?.namesSessions === 'list';
    this.#transform = state.flavor?.updates?.() ?? null;
    this.canSteer = supportsSteering(state.initialized) || Boolean(state.flavor?.steersWithPrompt?.(state.initialized));
    this.#child = state.child;
    this.#connection = state.connection;
    this.#exit = state.exit;
    this.#initialized = state.initialized;
    this.#emit = state.emit;
    this.#dependencies = state.dependencies;
    this.#mapper = state.mapper;
    this.#child.once('exit', () => void this.#exited());
  }

  static async open(
    config: AcpAgentConfig,
    options: OpenSessionOptions,
    emit: (event: AgentEvent) => void,
    dependencies: AcpSessionDependencies,
    held: (AcpConnection & { client: ClientHandlers }) | null = null
  ): Promise<AcpSession> {
    let session: AcpSession | null = null;
    const early: SessionNotification[] = [];
    const trace = dependencies.trace;
    const launched = await launchInstructions(config, options, dependencies.instructionsFolder);
    const handlers: ClientHandlers = {
      requestPermission: params => {
        trace?.('in', { requestPermission: params });
        return session ? session.#permission(params) : Promise.resolve({ outcome: { outcome: 'cancelled' } });
      },
      sessionUpdate: async params => {
        trace?.('in', { sessionUpdate: params });
        if (session) session.#update(params);
        else early.push(params);
      }
    };
    if (held) Object.assign(held.client, handlers);
    const { child, connection, initialized, exit } = held ?? await connectAgent(
      forConversation(withCompactAt(launched ?? config, options.compactAt), options.conversationId),
      options.cwd, dependencies, () => handlers
    );
    const flavor = config.flavor;
    const capabilities = initialized.agentCapabilities ?? {};
    const sessionCapabilities = capabilities.sessionCapabilities ?? {};
    const instructions = launched ? undefined : options.instructions;
    const instructionsMeta = instructions && !sessionCapabilities.systemPrompt
      ? flavor?.instructionsMeta?.(initialized, instructions) ?? null : null;
    const common = {
      cwd: options.cwd,
      mcpServers: acpServers(options.mcpServers, Boolean(capabilities.mcpCapabilities?.http || flavor?.httpMcp)),
      ...(sessionCapabilities.additionalDirectories ? { additionalDirectories: [options.attachmentDirectory] } : {}),
      ...(instructions && sessionCapabilities.systemPrompt
        ? { systemPrompt: { mode: 'append', content: [{ type: 'text' as const, text: instructions }] } }
        : {}),
      ...(instructionsMeta ? { _meta: instructionsMeta } : {})
    };
    let nativeId: string;
    let configOptions: SessionConfigOption[] = [];
    let modes: SessionModeState | null = null;
    try {
      if (options.nativeId && sessionCapabilities.resume) {
        const resumed = await connection.resumeSession({ sessionId: options.nativeId, ...common });
        nativeId = options.nativeId;
        configOptions = resumed.configOptions ?? [];
        modes = resumed.modes ?? null;
      } else if (options.nativeId && capabilities.loadSession) {
        const loaded = await connection.loadSession({ sessionId: options.nativeId, ...common });
        early.length = 0;
        nativeId = options.nativeId;
        configOptions = loaded.configOptions ?? [];
        modes = loaded.modes ?? null;
      } else {
        const created = await connection.newSession(common);
        nativeId = created.sessionId;
        configOptions = created.configOptions ?? [];
        modes = created.modes ?? null;
      }
    } catch (error) {
      const failure = await exit.failure(error);
      await stopProcess(child, { terminate: true, graceMs: KILL_GRACE_MS });
      const explained = flavor?.explain?.(error);
      throw explained ? new Error(explained.message) : failure;
    }
    session = new AcpSession({
      nativeId, child, connection, exit, initialized, emit, dependencies,
      mapper: new AcpUpdateMapper(randomBytes(4).toString('hex')), flavor, created: !options.nativeId, cwd: options.cwd,
      remote: options.remote ?? null, mode: options.permissionMode ?? null
    });
    session.#configOptions = configOptions;
    const version = initialized.agentInfo?.version ?? null;
    dependencies.onInfo({ configOptions, modes, ...(options.nativeId ? {} : { ownModel: session.model }), ...(version ? { version } : {}) });
    if (version) emit({ type: 'info', version });
    const wantAllowAll = Boolean(flavor?.fullAccess && options.permissionMode === flavor.fullAccess.mode.id);
    if (wantAllowAll) session.#enteringAllowAll = true;
    try {
      for (const update of early) session.#update(update);
      const apply = async (setting: string, work: () => Promise<unknown>) => {
        try {
          await work();
        } catch (error) {
          dependencies.log('acp.settings.failed', { agent: config.id, setting, error: String(error) });
        }
      };
      // Permission mode goes independently of model and effort: an unknown model or unsupported
      // effort must not skip allowing tool calls when the conversation is set to full access.
      if (options.permissionMode) await apply('permissionMode', () => session.update({ permissionMode: options.permissionMode }));
      if (options.model) await apply('model', () => session.update({ model: options.model }));
      if (options.effort) await apply('effort', () => session.update({ effort: options.effort }));
    } finally {
      session.#enteringAllowAll = false;
    }
    if (exit.gone) throw await exit.failure(new Error(`${config.name} 已退出`));
    return session;
  }

  get model(): string | null {
    const option = this.#configOptions.find(candidate => candidate.category === 'model' && candidate.type === 'select');
    return option && 'currentValue' in option && typeof option.currentValue === 'string' ? option.currentValue : null;
  }

  get supportsImages(): boolean {
    return Boolean(this.#initialized.agentCapabilities?.promptCapabilities?.image);
  }

  async send(input: AgentTurnInput): Promise<void> {
    const prompt = await this.#prompt(input);
    this.#prompting = true;
    this.#cancelled = false;
    this.#lastMessage = null;
    this.#prompts = 0;
    this.#said = [];
    this.#mapper.beginTurn();
    this.#run(prompt);
  }

  /// The message joins the running turn: by the steering extension, whose `session/prompt`
  /// answers when the steered work is done too, or for a flavor that steers with prompts as one
  /// more prompt, the turn ending once every one of them has answered. If the turn ended just
  /// before, the agent or the Host says so instead of starting a turn the Host does not know about.
  async steer(input: AgentTurnInput): Promise<void> {
    if (!this.canSteer) throw new Error('这个 Agent 不支持在运行中插话');
    // ACP text has no end marker; what the agent writes after the message is a new answer.
    for (const event of this.#mapper.finish()) this.#out(event);
    if (!supportsSteering(this.#initialized)) {
      if (!this.#prompting) throw new Error('这一轮已经结束，请重新发送');
      const prompt = await this.#prompt(input);
      if (!this.#prompting) throw new Error('这一轮已经结束，请重新发送');
      this.#run(prompt);
      return;
    }
    const response = await this.#connection.extMethod(STEER_METHOD, {
      sessionId: this.nativeId,
      prompt: await this.#prompt(input),
      _meta: { steering: { idleBehavior: 'promptRequired' } }
    });
    if (response.outcome !== 'injected') throw new Error('这一轮已经结束，请重新发送');
  }

  #run(prompt: ContentBlock[]): void {
    this.#prompts += 1;
    this.#dependencies.trace?.('out', { prompt });
    void this.#connection.prompt({ sessionId: this.nativeId, prompt }).then(
      async response => {
        this.#dependencies.trace?.('in', { promptResponse: response });
        if (--this.#prompts > 0) return;
        this.#endTurn();
        // Before the turn ends, which is when the Host titles it otherwise.
        if (this.#unnamed && response.stopReason === 'end_turn') await this.#listedTitle();
        const said = response.stopReason === 'end_turn' ? this.#flavor?.failure?.(this.#said) ?? null : null;
        const status = response.stopReason === 'cancelled' || this.#cancelled ? 'interrupted'
          : response.stopReason === 'refusal' || said ? 'failed' : 'completed';
        await this.#turnEnded({
          type: 'turnEnded', status, usage: this.#usage(response), durationMs: null, nativeTurnId: this.#lastMessage,
          failure: said ? { ...said, code: null }
            : status === 'failed' ? { class: 'refused', message: '模型拒绝了这个请求', code: 'refusal' } : null
        });
      },
      async error => {
        if (this.#exit.gone) return void this.#exited();
        if (--this.#prompts > 0) return;
        this.#endTurn();
        const explained = this.#flavor?.explain?.(error);
        await this.#turnEnded({
          type: 'turnEnded', status: this.#cancelled ? 'interrupted' : 'failed', usage: null, durationMs: null, nativeTurnId: this.#lastMessage,
          failure: this.#cancelled ? null : {
            class: explained?.class ?? 'provider',
            message: explained?.message ?? (error instanceof Error ? error.message : String(error?.message ?? error)),
            code: typeof error?.code === 'number' ? String(error.code) : null
          }
        });
      }
    );
  }

  async #turnEnded(event: Extract<AgentEvent, { type: 'turnEnded' }>): Promise<void> {
    const ends = event.status === 'interrupted' && this.stopsWhole && !this.#keepOthers;
    if (ends) {
      this.#left = true;
      await this.close();
    }
    this.#emit(event);
    if (ends) this.#emit({ type: 'ended', error: null });
  }

  async #listedTitle(): Promise<void> {
    this.#unnamed = false;
    try {
      const listed = await withTimeout(this.#connection.listSessions({ cwd: this.#cwd }), 5_000, '列出会话超时');
      const title = listed.sessions.find(entry => entry.sessionId === this.nativeId)?.title?.trim();
      // OpenCode 1.19.3 names a session "New session - <ISO time>" until it has titled it.
      if (!title || /^(New|Child) session - \d{4}-\d{2}-\d{2}T/.test(title)) return;
      this.#emit({ type: 'info', title });
    } catch (error) {
      this.#dependencies.log('acp.title.failed', { nativeId: this.nativeId, error: errorText(error) });
    }
  }

  get stopsWhole(): boolean {
    return this.#flavor?.stopEndsProcess === true;
  }

  async interrupt(keepOthers = false): Promise<void> {
    if (!this.#prompting) return;
    this.#cancelled = true;
    this.#keepOthers = keepOthers;
    this.#cancelPending();
    await this.#connection.cancel({ sessionId: this.nativeId });
  }

  async update(settings: AgentSettings): Promise<'applied' | 'restart'> {
    if (settings.permissionMode === null) this.#allowAll = false;
    if (settings.model === null || settings.effort === null || settings.permissionMode === null) return 'restart';
    let failure: unknown = null;
    const attempt = async (work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        failure ??= error;
      }
    };
    if (settings.permissionMode) await attempt(() => this.#applyMode(settings.permissionMode!));
    if (settings.model) await attempt(() => this.#choose('model', settings.model));
    if (settings.effort) await attempt(() => this.#choose('thought_level', settings.effort));
    this.#dependencies.onInfo({ configOptions: this.#configOptions });
    if (failure) throw failure;
    return 'applied';
  }

  permissionNow(permissionMode: string | null): void {
    this.#mode = permissionMode;
    const full = this.#flavor?.fullAccess;
    if (full) this.#allowAll = permissionMode === full.mode.id;
  }

  async #choose(category: string, value: string | null | undefined): Promise<void> {
    if (!value) return;
    const option = this.#configOptions.find(candidate => candidate.category === category && candidate.type === 'select');
    if (!option) return;
    const response = await this.#connection.setSessionConfigOption({ sessionId: this.nativeId, configId: option.id, value });
    this.#configOptions = response.configOptions ?? this.#configOptions;
  }

  async #applyMode(permissionMode: string): Promise<void> {
    const full = this.#flavor?.fullAccess;
    const allowAll = full?.mode.id === permissionMode;
    const mode = allowAll ? full!.native : permissionMode;
    this.#mode = permissionMode;
    // Asking again starts at once; allowing everything only once the agent runs in its mode.
    if (!allowAll) this.#allowAll = false;
    this.#enteringAllowAll = allowAll;
    try {
      const modeOption = this.#configOptions.find(option => option.category === 'mode');
      if (mode === null) {
      } else if (modeOption) await this.#choose('mode', mode);
      else await this.#connection.setSessionMode({ sessionId: this.nativeId, modeId: mode });
      this.#allowAll = allowAll;
    } finally {
      this.#enteringAllowAll = false;
    }
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#cancelPending();
    if (this.#initialized.agentCapabilities?.sessionCapabilities?.close) {
      await withTimeout(this.#connection.closeSession({ sessionId: this.nativeId }), 3_000).catch(() => undefined);
    }
    // Waited for: the conversation's next process must not start while this one still works.
    await stopProcess(this.#child, { terminate: true, graceMs: KILL_GRACE_MS });
  }

  #usage(response: PromptResponse): ModelUsage[] | null {
    const usage = response.usage;
    if (!usage) return null;
    return [{
      model: this.model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cachedReadTokens ?? 0, cacheWriteTokens: usage.cachedWriteTokens ?? 0,
      reasoningTokens: usage.thoughtTokens ?? null, costUSD: null, requests: null
    }];
  }

  async #prompt(input: AgentTurnInput): Promise<ContentBlock[]> {
    const files: ContentBlock[] = [];
    for (const attachment of input.attachments) {
      if (isImage(attachment) && this.supportsImages) {
        files.push({ type: 'image', mimeType: attachment.mimeType, data: await readFile(attachment.path, 'base64') });
      } else if (this.#remote && !isImage(attachment)) {
        // A file stays on the machine that borrows it, read there with the `machine` tools; a
        // picture comes here with the message.
        files.push({ type: 'text', text: fileNote(attachment) });
      } else {
        files.push({ type: 'resource_link', name: attachment.name, mimeType: attachment.mimeType, uri: pathToFileURL(attachment.path).href });
      }
    }
    const text = this.#flavor?.compactAlone && /^\/compact(\s|$)/.test(input.text.trim()) ? '/compact' : input.text;
    const fixed = Buffer.byteLength(text) + files.reduce((sum, block) => sum + Buffer.byteLength(
      block.type === 'text' ? block.text : block.type === 'resource_link' ? block.name + block.uri : ''
    ), 0);
    const blocks: ContentBlock[] = [...fitted(input.context, fixed, this.#flavor?.promptBytes).map(part => ({ type: 'text' as const, text: part })), ...files];
    if (text.trim()) blocks.push({ type: 'text', text });
    return blocks;
  }

  #update(notification: SessionNotification): void {
    if (notification.sessionId !== this.nativeId) return;
    if (this.#flavor?.forkAfter && notification.update.sessionUpdate === 'agent_message_chunk') this.#lastMessage = notification.update.messageId ?? this.#lastMessage;
    const questions = this.#flavor?.asks?.(notification.update);
    if (questions?.length && 'toolCallId' in notification.update) {
      this.#emit({ type: 'request', nativeId: `${this.nativeId}:${notification.update.toolCallId}:ask`, data: { request: 'question', questions, asMessage: true }, respond: () => undefined });
    }
    const update = this.#transform ? this.#transform(notification.update) : notification.update;
    if (!update) return;
    for (const event of this.#mapper.map(update)) {
      if (event.type === 'info' && event.permissionMode && !this.#allowAll && !this.#enteringAllowAll) this.#mode = event.permissionMode;
      if (event.type === 'commands') this.#dependencies.onInfo({ commands: event.commands });
      else if (event.type === 'info' && (this.#allowAll || this.#enteringAllowAll) && event.permissionMode === this.#flavor?.fullAccess?.native) {
        this.#out({ ...event, permissionMode: this.#flavor!.fullAccess!.mode.id });
      } else this.#out(event);
    }
  }

  #out(event: AgentEvent): void {
    if (event.type === 'item' && event.kind === 'assistant' && event.status === 'completed') this.#said.push(String(event.data.text ?? ''));
    this.#emit(event);
  }

  #permission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const nativeId = `acp-permission-${this.#requests++}`;
    const asked = this.#flavor?.question?.(params);
    if (asked) return this.#question(nativeId, asked);
    if (this.#allowAll) return Promise.resolve(permissionResponse(params.options, { decision: 'allow' }));
    const toolCall = params.toolCall;
    const call = mcpCall(this.#mapper.call(toolCall));
    const machine = this.#remote && call?.server === REMOTE_TOOLS_SERVER ? call : null;
    if (machine && machineToolAllowed(machine.tool, machine.input, this.#remote!, Boolean(this.#flavor?.remote?.edits.includes(this.#mode)))) {
      return Promise.resolve(permissionResponse(params.options, { decision: 'allow' }));
    }
    return new Promise(resolve => {
      this.#pending.set(nativeId, resolve);
      this.#emit({
        type: 'request',
        nativeId,
        data: {
          request: 'permission',
          action: permissionAction(this.#mapper.tool(toolCall).kind),
          tool: machine ? `mcp__${machine.server}__${machine.tool}` : toolCall.title || toolCall.kind || 'tool',
          input: machine?.input ?? toolCall.rawInput ?? {},
          ...(toolCall.title ? { title: toolCall.title } : {}),
          canAllowForSession: params.options.some(option => option.kind === 'allow_always'),
          toolItemId: this.#mapper.toolId(toolCall.toolCallId)
        },
        respond: answer => {
          if (!this.#pending.delete(nativeId)) return;
          resolve(permissionResponse(params.options, answer));
        }
      });
    });
  }

  #question(nativeId: string, asked: FlavorQuestion): Promise<RequestPermissionResponse> {
    return new Promise(resolve => {
      this.#pending.set(nativeId, resolve);
      this.#emit({
        type: 'request', nativeId, data: { request: 'question', questions: [asked.question] },
        respond: answer => {
          if (!this.#pending.delete(nativeId)) return;
          const chosen = 'answers' in answer ? (answer.answers[asked.question.id] ?? []).map(label => asked.answer(label)).find(Boolean) : null;
          resolve(chosen ?? { outcome: { outcome: 'cancelled' } });
        }
      });
    });
  }

  #cancelPending(): void {
    for (const [nativeId, resolve] of this.#pending) {
      this.#emit({ type: 'requestCancelled', nativeId });
      resolve({ outcome: { outcome: 'cancelled' } });
    }
    this.#pending.clear();
  }

  #endTurn(): void {
    this.#prompting = false;
    this.#cancelPending();
    for (const event of this.#mapper.finish()) this.#out(event);
  }

  async #exited(): Promise<void> {
    const closed = this.#closing;
    const reason = closed || this.#cancelled ? null : await this.#exit.reason();
    if (this.#closing && !closed) return;
    void stopProcess(this.#child, { terminate: true, graceMs: KILL_GRACE_MS });
    const stopped = this.#closing || this.#cancelled;
    const running = this.#prompting;
    if (running) this.#endTurn();
    else if (this.#left) return;
    this.#left = true;
    for (const event of exitEvents('Agent', this.#child.exitCode, { running, stopped, reason })) this.#emit(event);
  }
}

function acpServers(servers: McpServer[], http: boolean): AcpMcpServer[] {
  return servers.flatMap((server): AcpMcpServer[] => {
    if (server.type === 'stdio') {
      return [{
        name: server.name, command: server.command, args: server.args,
        env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value }))
      }];
    }
    if (!http) return [];
    return [{
      type: 'http', name: server.name, url: server.url,
      headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value }))
    }];
  });
}

function permissionResponse(options: PermissionOption[], answer: RequestAnswer): RequestPermissionResponse {
  const decision = 'decision' in answer ? answer.decision : 'deny';
  const preferred = decision === 'allowForSession' ? ['allow_always', 'allow_once']
    : decision === 'allow' ? ['allow_once', 'allow_always']
    : ['reject_once', 'reject_always'];
  for (const kind of preferred) {
    const option = options.find(candidate => candidate.kind === kind);
    if (option) return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

/// What goes before the message, shortened in the middle of its longest part for as long as the
/// prompt holds more bytes than the agent takes (`AcpFlavor.promptBytes`): past that it cuts the
/// prompt from its end, the message first. A message that does not fit by itself is refused.
export function fitted(context: string[], message: number, limit: number | undefined): string[] {
  if (!limit) return context;
  if (message > limit) throw new Error(`这条消息和附件有 ${message} 字节，超过了这个 Agent 一轮能收的 ${limit} 字节`);
  const parts = [...context];
  for (;;) {
    const over = parts.reduce((sum, part) => sum + Buffer.byteLength(part), message) - limit;
    if (over <= 0 || !parts.length) return parts;
    const longest = parts.reduce((most, part, index) => (Buffer.byteLength(part) > Buffer.byteLength(parts[most]!) ? index : most), 0);
    const part = parts[longest]!;
    const marker = (left: number) => `\n…[${left} characters left out]…\n`;
    const half = Math.floor((Buffer.byteLength(part) - over - Buffer.byteLength(marker(part.length))) / 2);
    if (half <= 0) {
      parts.splice(longest, 1);
      continue;
    }
    const head = fits(part, half, false);
    const tail = fits(part.slice(head), half, true);
    parts[longest] = `${part.slice(0, head)}${marker(part.length - head - tail)}${part.slice(part.length - tail)}`;
  }
}

/// How many characters from the start, or the end, of `text` take at most `bytes` of UTF-8.
function fits(text: string, bytes: number, fromEnd: boolean): number {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const size = Buffer.byteLength(fromEnd ? text.slice(text.length - middle) : text.slice(0, middle));
    if (size <= bytes) low = middle;
    else high = middle - 1;
  }
  // Not between the two halves of a character outside the Basic Multilingual Plane.
  const edge = fromEnd ? text.charCodeAt(text.length - low) : text.charCodeAt(low - 1);
  return low && (fromEnd ? edge >= 0xdc00 && edge <= 0xdfff : edge >= 0xd800 && edge <= 0xdbff) ? low - 1 : low;
}
