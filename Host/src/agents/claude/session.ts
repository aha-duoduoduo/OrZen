import type { ChildProcess } from 'node:child_process';
import { claudeCompactWindow } from '../compaction.ts';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  CanUseTool, EffortLevel, Options, PermissionMode, Query, SDKRateLimitInfo, SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk';
import {
  compacted, CONVERSATION_VARIABLE, isCompactCommand, type AgentEvent, type AgentSession, type AgentSettings, type AgentTrace, type AgentTurnInput, type OpenSessionOptions
} from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import { JoinedMessages } from './joined.ts';
import { ClaudeMessageMapper } from './mapping.ts';
import { RunningUsage } from './running-usage.ts';
import { sessionGone, turnEnd, turnUsage, type UsageTotals } from './turn-end.ts';
import { aiTitle, claudeHome, sessionFile, subagentCall } from './session-files.ts';
import { recordedUsage } from './transcript.ts';
import { describeRequest, permissionResult, refusedWhenBypassed } from './permissions.ts';
import { isImage } from '../attachments.ts';
import { ended, startedBy } from '../processes.ts';
import { commandShells, endSessions } from './shells.ts';
import { mcpServers, trustedPrefixes } from './mcp.ts';
import { machineToolDecision, REMOTE_OWN_TOOLS } from './remote.ts';
import { errorText, WorkLeft } from '../../contracts/errors.ts';
import { parseObject } from '../jsonl.ts';

interface ClaudeSessionDependencies {
  query: (input: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;
  claudePath: string;
  progressSummaries: boolean;
  environment: () => Promise<NodeJS.ProcessEnv>;
  log: Log;
  trace?: AgentTrace;
  onProcess?: (child: ChildProcess) => void;
  rateLimit?: (info: SDKRateLimitInfo) => void;
}

interface SavedState {
  usage?: UsageTotals;
}

const TASK_END_MS = 3_000;

export class ClaudeSession implements AgentSession {
  readonly nativeId: string;
  readonly canSteer = true;
  /// What it runs: the model chosen, then the one Claude Code names as each turn starts, its own
  /// too; null for the default not yet named.
  model: string | null;
  get backgroundWork(): boolean { return this.#background.size > 0 || this.#wakeups; }
  get wakeupsOnly(): boolean { return this.#wakeups && !this.#background.size; }
  #wakeups = false;
  #query: Query;
  #input: InputQueue;
  #emit: (event: AgentEvent) => void;
  #mapper: ClaudeMessageMapper;
  #log: Log;
  #usage: UsageTotals;
  #calls = new RunningUsage();
  #trusted: string[];
  #trace: AgentTrace | null;
  #rateLimit: ((info: SDKRateLimitInfo) => void) | null;
  #permissionMode: string;
  #cwd: string;
  #environment: () => Promise<NodeJS.ProcessEnv>;
  #remote: { cwd: string } | null;
  #turnOpen = false;
  #steered = false;
  #interrupted = false;
  /// Tasks in the background with their types, and those of them an earlier turn started.
  #background = new Map<string, { type: string; at: number }>();
  #earlier = new Set<string>();
  #earlierShells: Promise<number[] | null> = Promise.resolve([]);
  /// Shells of commands that ran as it closed, whose jobs are not seen to have ended.
  #left: number[] = [];
  /// A stop did not see all it ended end: closing looks at every command.
  #unseen = false;
  #pid: number | undefined;
  #compactTurn = false;
  /// Messages that joined the open turn and Claude Code has not begun on. One that comes as the
  /// turn's last answer is written is taken after its result, as a run of its own; the turn goes on
  /// until it is answered, so it is answered in the turn it joined, to its sender (2026-11-27: 5 of
  /// 562 turns Claude Code began by itself were such a message).
  #joined: JoinedMessages;
  /// The message that opened the turn, while Claude Code has not begun on it. A session resumed after
  /// it was cut off with a command in the background first takes the word that the command was
  /// stopped, as a run of its own with a result of its own (2.1.345): that result, whose origin is a
  /// task notification, is not the turn's end (2026-12-12: two senders got "no answer", and the work
  /// went on in a turn nobody waited for).
  #opening: string | null = null;
  #unnamed: { home: string; cwd: string } | null;
  #finished: Promise<void>;
  #exited: Promise<unknown>;

  private constructor(state: {
    nativeId: string; model: string | null; query: Query; input: InputQueue; emit: (event: AgentEvent) => void;
    log: Log; usage: UsageTotals; trusted: string[]; trace: AgentTrace | null; permissionMode: string; cwd: string;
    environment: () => Promise<NodeJS.ProcessEnv>; remote: { cwd: string } | null;
    rateLimit: ((info: SDKRateLimitInfo) => void) | null; record: string | null; unnamed: { home: string; cwd: string } | null; exited: Promise<unknown>; pid: number | undefined;
  }) {
    this.#unnamed = state.unnamed;
    const record = state.record;
    this.#mapper = new ClaudeMessageMapper(taskId => record ? subagentCall(record, taskId) : null);
    this.#rateLimit = state.rateLimit;
    this.#cwd = state.cwd;
    this.#environment = state.environment;
    this.#remote = state.remote;
    this.nativeId = state.nativeId;
    this.model = state.model;
    this.#query = state.query;
    this.#joined = new JoinedMessages(this.#mapper.calls, {
      push: message => this.#push(message),
      background: id => this.#query.backgroundTasks(id),
      cancel: id => this.#cancel(id),
      read: (messageId, read) => this.#emit({ type: 'messageRead', messageId, read })
    });
    this.#input = state.input;
    this.#emit = state.emit;
    this.#log = state.log;
    this.#usage = state.usage;
    this.#trusted = state.trusted;
    this.#trace = state.trace;
    this.#permissionMode = state.permissionMode;
    this.#exited = state.exited;
    this.#pid = state.pid;
    this.#finished = this.#consume();
  }

  static async open(
    options: OpenSessionOptions,
    emit: (event: AgentEvent) => void,
    dependencies: ClaudeSessionDependencies
  ): Promise<ClaudeSession> {
    const nativeId = options.nativeId ?? randomUUID();
    const input = new InputQueue();
    let session: ClaudeSession | null = null;
    const canUseTool: CanUseTool = (toolName, toolInput, context) =>
      session ? session.#permission(toolName, toolInput, context) : Promise.resolve({ behavior: 'deny', message: '会话尚未就绪' });
    const permissionMode = (options.permissionMode ?? 'default') as PermissionMode;
    const model = namedModel(options.model);
    const environment = await dependencies.environment();
    // Resuming without a model leaves Claude Code 2.1.353 on the session's previous model; passing
    // "default" or setModel(undefined) skips settings.json's model (including suffixes like [1m])
    // and env.ANTHROPIC_MODEL (measured 2026-12-20).
    const launchModel = model ?? (options.nativeId ? await defaultClaudeModel(environment, options.cwd, Boolean(options.remote)) : null);
    const sdkOptions: Options = {
      cwd: options.cwd,
      pathToClaudeCodeExecutable: dependencies.claudePath,
      env: {
        ...environment, [CONVERSATION_VARIABLE]: options.conversationId,
        ...(options.remote ? { ENABLE_TOOL_SEARCH: 'false' } : {})
      },
      ...(options.remote ? {
        tools: REMOTE_OWN_TOOLS, settingSources: ['user' as const], strictMcpConfig: true
      } : {
        additionalDirectories: [options.attachmentDirectory], settingSources: ['user' as const, 'project' as const, 'local' as const]
      }),
      systemPrompt: { type: 'preset', preset: 'claude_code', ...(options.instructions ? { append: options.instructions } : {}) },
      includePartialMessages: true,
      agentProgressSummaries: dependencies.progressSummaries,
      // Claude Code otherwise hands a program its thinking with the words left out.
      extraArgs: { 'thinking-display': 'summarized' },
      // The SDK would otherwise approve tool calls by itself; Claude Code's own interface asks the user.
      permissionMode,
      allowDangerouslySkipPermissions: true,
      canUseTool,
      hooks: {
        Stop: [{
          hooks: [async input => {
            if (session && input.hook_event_name === 'Stop' && !input.agent_id) session.#noteWakeups(input.session_crons?.length ?? 0);
            return {};
          }]
        }],
        PostToolUse: [{ matcher: 'Bash', hooks: [async input => session ? session.#joined.movedOutput(input) : {}] }]
      },
      mcpServers: mcpServers(options.mcpServers),
      stderr: line => dependencies.log('claude.stderr', { nativeId, line: line.slice(0, 2000) }),
      ...(launchModel ? { model: launchModel } : {}),
      ...(options.effort ? { effort: options.effort as EffortLevel } : {}),
      ...(options.compactAt || options.remote ? {
        settings: {
          ...(options.compactAt ? { autoCompactWindow: claudeCompactWindow(options.compactAt) } : {}),
          ...(options.remote ? { autoMemoryEnabled: false } : {})
        }
      } : {}),
      ...(options.nativeId ? { resume: options.nativeId } : { sessionId: nativeId })
    };
    const saved = (options.state as SavedState | null)?.usage;
    const usage = saved ?? (options.nativeId ? (await recordedUsage(claudeHome(sdkOptions.env ?? {}), options.nativeId, options.cwd)) as UsageTotals | null : null) ?? {};
    // Its record, where Claude Code notes which call started each subagent: one started before
    // this process may be sent a message and work again.
    const record = options.nativeId ? await sessionFile(claudeHome(sdkOptions.env ?? {}), options.nativeId, options.cwd) : null;
    const { result: query, child } = startedBy(() => dependencies.query({ prompt: input, options: sdkOptions }));
    if (child) dependencies.onProcess?.(child);
    else dependencies.log('claude.process.unknown', { nativeId });
    session = new ClaudeSession({
      exited: child ? ended(child) : Promise.resolve(), pid: child?.pid, nativeId, model, query, input, emit, log: dependencies.log, usage,
      trusted: trustedPrefixes(options.mcpServers),
      trace: dependencies.trace ?? null,
      rateLimit: dependencies.rateLimit ?? null,
      permissionMode,
      cwd: options.cwd,
      environment: dependencies.environment,
      remote: options.remote ?? null,
      record,
      unnamed: options.nativeId ? null : { home: claudeHome(sdkOptions.env ?? {}), cwd: options.cwd }
    });
    return session;
  }

  async send(input: AgentTurnInput): Promise<void> {
    const message = await userMessage(input, Boolean(this.#remote));
    this.#turnOpen = true;
    this.#steered = false;
    this.#interrupted = false;
    this.#beginWork();
    this.#compactTurn = isCompactCommand(input.text);
    this.#joined.clear();
    this.#opening = input.messageId;
    this.#mapper.beginTurn();
    this.#push(message);
  }

  async steer(input: AgentTurnInput): Promise<void> {
    if (!this.#turnOpen) throw new Error('当前没有正在运行的一轮');
    // Read first: an attachment that cannot be read leaves the turn as it was, not waiting on it.
    const message = await userMessage(input, Boolean(this.#remote));
    if (!this.#turnOpen) throw new Error('当前没有正在运行的一轮');
    this.#steered = true;
    this.#joined.add(message, input.fromUser === true, this.#compactTurn || this.#mapper.compacting);
  }

  /// Claude Code ends the command it waits for, but not those in the background, nor what a command
  /// detached from its shell, which not even closing the session ends (2.1.358, 2026-12-28).
  async interrupt(): Promise<void> {
    if (!this.#turnOpen) return;
    this.#interrupted = true;
    this.#unseen = true;
    const earlier = { tasks: this.#earlier, shells: await this.#earlierShells };
    const before = await this.#commandShells();
    const opening = this.#opening;
    this.#opening = null;
    const [dropped] = await Promise.all([opening ? this.#cancel(opening).catch(() => false) : false, this.#joined.stop()]);
    if (opening && dropped) this.#emit({ type: 'messageRead', messageId: opening, read: false });
    await this.#query.interrupt();
    // A subagent of an earlier turn may have started any of them meanwhile: which, ps does not say.
    const known = earlier.shells && ![...earlier.tasks].some(id => this.#background.get(id)?.type === 'local_agent') ? earlier.shells : null;
    const shells = known ? [before, await this.#commandShells()].flatMap(list => list?.filter(shell => !known.includes(shell)) ?? []) : [];
    const tasks = [...this.#background.keys()].filter(id => !earlier.tasks.has(id));
    await this.#endTasks(tasks, shells);
    if (!before || !earlier.shells) throw new WorkLeft('its commands could not be listed');
    this.#unseen = false;
  }

  async endBackground(begun: (at: number) => boolean): Promise<void> {
    const tasks = [...this.#background].flatMap(([id, { at }]) => begun(at) ? [id] : []);
    if (!tasks.length) return;
    // What they detached is told from the rest only where there is no rest.
    const alone = tasks.length === this.#background.size && !this.#turnOpen;
    const shells = alone ? await this.#commandShells() : [];
    await this.#endTasks(tasks, shells ?? []);
    if (!shells) throw new WorkLeft('its commands could not be listed');
  }

  async #endTasks(tasks: string[], shells: number[]): Promise<void> {
    // One that has ended meanwhile is refused: whether it runs is what Claude Code says of it.
    await Promise.all(tasks.map(id => this.#query.stopTask(id).catch(error => this.#log('claude.task.stop.failed', { nativeId: this.nativeId, error: errorText(error) }))));
    await endSessions([...new Set(shells)]);
    const deadline = Date.now() + TASK_END_MS;
    while (tasks.some(id => this.#background.has(id))) {
      if (Date.now() > deadline) throw new WorkLeft('a task in the background still runs');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }

  /// What an earlier turn left running, told by its shells too: there are some only with its tasks.
  #beginWork(): void {
    this.#earlier = new Set(this.#background.keys());
    this.#earlierShells = this.#earlier.size ? this.#commandShells() : Promise.resolve([]);
  }

  /// Null when they could not be listed.
  async #commandShells(): Promise<number[] | null> {
    if (this.#pid === undefined || this.#remote) return [];
    return commandShells(this.#pid).catch(error => {
      this.#log('claude.commands.unlisted', { nativeId: this.nativeId, error: errorText(error) });
      return null;
    });
  }

  async update(settings: AgentSettings): Promise<'applied' | 'restart'> {
    if (settings.model !== undefined) {
      const chosen = namedModel(settings.model) ?? await defaultClaudeModel(await this.#environment(), this.#cwd, Boolean(this.#remote));
      await this.#query.setModel(chosen);
      this.model = namedModel(settings.model);
    }
    if (settings.effort === null) return 'restart';
    if (settings.effort !== undefined) await this.#query.applyFlagSettings({ effortLevel: settings.effort as EffortLevel });
    if (settings.permissionMode !== undefined) {
      await this.#query.setPermissionMode((settings.permissionMode ?? 'default') as PermissionMode);
      this.#permissionMode = settings.permissionMode ?? 'default';
    }
    return 'applied';
  }

  permissionNow(permissionMode: string | null): void {
    void this.update({ permissionMode }).catch(error => this.#log('claude.permission.mode.failed', { nativeId: this.nativeId, error: errorText(error) }));
  }

  async close(): Promise<void> {
    const running = this.#turnOpen || this.#background.size || this.#unseen ? await this.#commandShells() : [];
    this.#pid = undefined;
    this.#left.push(...running ?? []);
    this.#input.close();
    this.#query.close();
    // The SDK's messages end before the process does; it kills one that does not end by itself.
    await Promise.all([this.#finished, this.#exited]);
    await endSessions(this.#left);
    this.#left = [];
    if (!running) throw new WorkLeft('its commands could not be listed');
  }

  /// Takes a message Claude Code has not begun on out of its queue; whether it was there.
  /// Not in the SDK's types (0.3.318).
  async #cancel(messageId: string): Promise<boolean> {
    const query = this.#query as Query & { cancelAsyncMessage?: (id: string) => Promise<unknown> };
    return await query.cancelAsyncMessage?.(messageId) === true;
  }

  #noteWakeups(count: number): void {
    this.#noteBackground(() => { this.#wakeups = count > 0; });
  }

  #noteBackground(change: () => void): void {
    const before = [this.backgroundWork, this.wakeupsOnly].join();
    change();
    if ([this.backgroundWork, this.wakeupsOnly].join() !== before) this.#emit({ type: 'info', background: this.backgroundWork, wakeupsOnly: this.wakeupsOnly });
  }

  #modeChange<T extends { type: string; permissionMode?: string }>(event: T): T {
    if (event.type !== 'info' || !event.permissionMode) return event;
    if (event.permissionMode === this.#permissionMode) {
      const { permissionMode: _same, ...rest } = event;
      return rest as T;
    }
    this.#permissionMode = event.permissionMode;
    return event;
  }

  #noteTaken(message: unknown): void {
    const { type, command_uuid: id, state, user_message_uuids: taken } = message as { type: string; command_uuid?: string; state?: string; user_message_uuids?: string[] };
    for (const uuid of [...(type === 'command_lifecycle' && id && state !== 'queued' ? [id] : []), ...(taken ?? [])]) {
      this.#joined.taken(uuid, state !== 'cancelled');
      if (uuid === this.#opening) this.#opening = null;
    }
  }

  #push(message: SDKUserMessage): void {
    this.#trace?.('out', message);
    this.#input.push(message);
  }

  async #consume(): Promise<void> {
    let failure: string | null = null;
    try {
      for await (const message of this.#query) {
        this.#trace?.('in', message);
        this.#noteTaken(message);
        if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
          this.#noteBackground(() => { this.#background = new Map(message.tasks.filter(task => !task.ambient).map(task => [task.task_id, { type: task.task_type, at: this.#background.get(task.task_id)?.at ?? Date.now() }])); });
        }
        if (!this.#turnOpen && (message.type === 'assistant' || message.type === 'stream_event') && !message.parent_tool_use_id) {
          this.#turnOpen = true;
          this.#steered = false;
          this.#interrupted = false;
          this.#beginWork();
          this.#compactTurn = false;
          this.#joined.clear();
          this.#opening = null;
          this.#mapper.beginTurn();
          this.#emit({ type: 'turnStarted' });
        }
        if (this.#calls.note(message) && this.#turnOpen) this.#emit({ type: 'info', usage: this.#calls.usage() });
        if (message.type === 'rate_limit_event' && message.rate_limit_info) this.#rateLimit?.(message.rate_limit_info);
        const events = this.#mapper.map(message);
        for (const mapped of events) {
          const event = this.#modeChange(mapped);
          if (event.type === 'info' && event.model) this.model = event.model;
          if (event.type !== 'result') {
            this.#emit(event);
            if (compacted(event)) void this.#reportContext();
            continue;
          }
          if (!this.#turnOpen) continue;
          if (this.#opening && event.result.origin?.kind === 'task-notification') {
            this.#log('claude.turn.notified', { nativeId: this.nativeId });
            continue;
          }
          const ended = turnEnd(event.result, {
            interrupted: this.#interrupted, steered: this.#steered,
            assistantError: this.#mapper.lastError, assistantErrorText: this.#mapper.lastErrorText, usageLimit: this.#mapper.usageLimit(),
            compactionError: this.#compactTurn ? this.#mapper.compactionError : null
          });
          if (!ended) continue;
          if (ended.status === 'completed' && this.#joined.size) {
            this.#log('claude.turn.continues', { nativeId: this.nativeId, joined: this.#joined.size });
            this.#compactTurn = false;
            this.#joined.follow();
            continue;
          }
          this.#turnOpen = false;
          this.#joined.follow();
          this.#joined.clear();
          const totals = event.result.modelUsage ?? {};
          const usage = turnUsage(totals, this.#usage, this.#calls.requests());
          this.#usage = totals;
          this.#calls.clear();
          this.#emit({ type: 'state', state: { usage: totals } satisfies SavedState });
          // Before the turn ends, which is when the Host titles it otherwise.
          if (this.#unnamed) await this.#ownTitle(this.#unnamed.home, this.#unnamed.cwd);
          this.#emit({
            type: 'turnEnded', ...ended, usage, durationMs: null, nativeTurnId: this.#mapper.lastEntryId
          });
          void this.#reportContext();
        }
        if (this.#turnOpen && !this.#compactTurn && !this.#mapper.compacting) this.#joined.release();
      }
    } catch (error) {
      failure = errorText(error);
      this.#log('claude.session.failed', { nativeId: this.nativeId, error: failure });
    }
    this.#joined.clear();
    this.#background.clear();
    this.#wakeups = false;
    if (this.#turnOpen) {
      this.#turnOpen = false;
      this.#emit({
        type: 'turnEnded',
        status: this.#interrupted ? 'interrupted' : 'failed',
        failure: this.#interrupted ? null : { class: failure && sessionGone(failure) ? 'session' : 'transport', message: failure ?? 'Claude Code 已退出' },
        usage: null,
        durationMs: null
      });
    }
    this.#emit({ type: 'ended', error: failure });
  }

  /// The name Claude Code gave the session from its first message, with its own small model, as it
  /// does in the terminal (2.1.318: an "ai-title" line in its record, written as the turn starts).
  async #ownTitle(home: string, cwd: string): Promise<void> {
    this.#unnamed = null;
    const title = await aiTitle(home, this.nativeId, cwd).catch(error => {
      this.#log('claude.title.failed', { nativeId: this.nativeId, error: errorText(error) });
      return null;
    });
    if (title) this.#emit({ type: 'info', title });
  }

  async #reportContext(): Promise<void> {
    try {
      const usage = await this.#query.getContextUsage();
      this.#emit({ type: 'info', context: { usedTokens: usage.totalTokens, maxTokens: usage.maxTokens } });
    } catch {
      // Context usage is informational; a session that is closing cannot report it.
    }
  }

  #permission(
    toolName: string,
    input: Record<string, unknown>,
    context: Parameters<CanUseTool>[2]
  ): Promise<Awaited<ReturnType<CanUseTool>>> {
    if (this.#trusted.some(prefix => toolName.startsWith(prefix))) return Promise.resolve({ behavior: 'allow', updatedInput: input });
    const decided = this.#remote ? machineToolDecision(toolName, input, this.#permissionMode, this.#remote) : null;
    if (decided === 'allow') return Promise.resolve({ behavior: 'allow', updatedInput: input });
    if (decided === 'deny') return Promise.resolve({ behavior: 'deny', message: '先出计划的模式下不能修改文件或运行命令' });
    const refusal = refusedWhenBypassed(this.#permissionMode, context);
    if (refusal) {
      this.#log('claude.permission.refused', { nativeId: this.nativeId, reason: context.decisionReason });
      return Promise.resolve(refusal);
    }
    const request = describeRequest(toolName, input, context);
    return new Promise(resolve => {
      let settled = false;
      const settle = (value: Awaited<ReturnType<CanUseTool>>) => {
        if (settled) return;
        settled = true;
        this.#joined.settled(context.requestId);
        resolve(value);
      };
      const cancel = (message: string) => {
        if (settled) return;
        this.#emit({ type: 'requestCancelled', nativeId: context.requestId });
        settle({ behavior: 'deny', message });
      };
      context.signal.addEventListener('abort', () => cancel('本轮已结束'), { once: true });
      this.#emit({
        type: 'request',
        nativeId: context.requestId,
        data: request,
        respond: answer => settle(permissionResult(request, input, context, answer))
      });
      if (!context.agentID) this.#joined.asks(context.requestId, cancel);
    });
  }
}

export function namedModel(model: string | null | undefined): string | null {
  return model && model !== 'default' ? model : null;
}

/// The model a fresh "default" session runs, matching Claude Code 2.1.353's precedence: process
/// ANTHROPIC_MODEL, then env.ANTHROPIC_MODEL and `model` across local, project and user settings
/// (user only when lent, matching settingSources), else "default".
async function defaultClaudeModel(environment: NodeJS.ProcessEnv, cwd: string, remote: boolean): Promise<string> {
  const nonEmpty = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;
  const fromProcess = nonEmpty(environment.ANTHROPIC_MODEL);
  if (fromProcess) return fromProcess;
  const files = remote
    ? [join(claudeHome(environment), 'settings.json')]
    : [join(cwd, '.claude', 'settings.local.json'), join(cwd, '.claude', 'settings.json'), join(claudeHome(environment), 'settings.json')];
  const layers = await Promise.all(files.map(file => readFile(file, 'utf8').then(parseObject, () => null)));
  for (const layer of layers) {
    const fromEnv = nonEmpty((layer?.env as Record<string, unknown> | undefined)?.ANTHROPIC_MODEL);
    if (fromEnv) return fromEnv;
  }
  for (const layer of layers) {
    const fromModel = nonEmpty(layer?.model);
    if (fromModel) return fromModel;
  }
  return 'default';
}

async function userMessage(input: AgentTurnInput, remote: boolean): Promise<SDKUserMessage> {
  return {
    type: 'user',
    uuid: input.messageId as SDKUserMessage['uuid'],
    parent_tool_use_id: null,
    message: { role: 'user', content: await messageContent(input, remote) }
  };
}

/// Images go in as content blocks, as the API takes them. Other files are mentioned by path, the
/// way a person does in Claude Code, and Claude reads them itself; the path is quoted because
/// directories may contain spaces. Context from extensions comes first, as its own blocks.
async function messageContent(input: AgentTurnInput, remote: boolean): Promise<SDKUserMessage['message']['content']> {
  const images = input.attachments.filter(attachment => isImage(attachment));
  const mentions = input.attachments
    .filter(attachment => !isImage(attachment))
    .map(attachment => (remote ? `Attached file: ${attachment.path}` : `@"${attachment.path}"`))
    .join(' ');
  const typed = [mentions, input.text.trim()].filter(Boolean).join('\n\n');
  if (!images.length && !input.context.length) return typed;
  const blocks = await Promise.all(images.map(async image => ({
    type: 'image' as const,
    source: {
      type: 'base64' as const,
      media_type: image.mimeType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp',
      data: await readFile(image.path, 'base64')
    }
  })));
  return [
    ...input.context.map(text => ({ type: 'text' as const, text })),
    ...blocks,
    ...(typed ? [{ type: 'text' as const, text: typed }] : [])
  ];
}

class InputQueue implements AsyncIterable<SDKUserMessage> {
  #items: SDKUserMessage[] = [];
  #waiters: ((result: IteratorResult<SDKUserMessage>) => void)[] = [];
  #closed = false;

  push(message: SDKUserMessage): void {
    if (this.#closed) throw new Error('Claude Code 已退出');
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ value: message, done: false });
    else this.#items.push(message);
  }

  close(): void {
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.#items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.#closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise(resolve => this.#waiters.push(resolve));
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      }
    };
  }
}
