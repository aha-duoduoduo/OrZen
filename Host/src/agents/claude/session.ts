import type { ChildProcess } from 'node:child_process';
import { claudeCompactWindow } from '../compaction.ts';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
import { mcpServers, trustedPrefixes } from './mcp.ts';
import { machineToolDecision, REMOTE_OWN_TOOLS } from './remote.ts';
import { errorText } from '../../contracts/errors.ts';

interface ClaudeSessionDependencies {
  query: (input: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;
  claudePath: string;
  /// Whether Claude Code writes now and then what each subagent is doing.
  progressSummaries: boolean;
  environment: () => Promise<NodeJS.ProcessEnv>;
  log: Log;
  trace?: AgentTrace;
  onProcess?: (child: ChildProcess) => void;
  /// Each plan limit Claude Code reports as the session runs: how full a window is now.
  rateLimit?: (info: SDKRateLimitInfo) => void;
}

/// What the adapter keeps with a native session: the usage totals at the end of its last turn,
/// so a resumed session's first turn is counted from there.
interface SavedState {
  usage?: UsageTotals;
}

/// One Claude Code conversation run by the user's own `claude` through the Agent SDK. The process
/// stays up between turns; messages go in through one open input stream.
export class ClaudeSession implements AgentSession {
  readonly nativeId: string;
  readonly canSteer = true;
  readonly model: string | null;
  /// Work that goes on without the user, waking the session when done or due: its background
  /// tasks, and the wake-ups it set for itself (CronCreate, /loop), which only its Stop hook names.
  get backgroundWork(): boolean { return this.#tasks || this.#wakeups; }
  get wakeupsOnly(): boolean { return this.#wakeups && !this.#tasks; }
  #tasks = false;
  #wakeups = false;
  #query: Query;
  #input: InputQueue;
  #emit: (event: AgentEvent) => void;
  #mapper: ClaudeMessageMapper;
  #log: Log;
  #usage: UsageTotals;
  /// The open turn's model calls.
  #calls = new RunningUsage();
  /// Tool name prefixes of trusted MCP servers, whose tools run without asking.
  #trusted: string[];
  #trace: AgentTrace | null;
  #rateLimit: ((info: SDKRateLimitInfo) => void) | null;
  /// The mode the session runs in now: as opened, changed by the user, or by Claude Code itself.
  #permissionMode: string;
  /// Working on another machine: a file there is not one this machine could read by its path.
  #remote: boolean;
  #turnOpen = false;
  #steered = false;
  #interrupted = false;
  /// The open turn is the Host's /compact.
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
  /// Claude Code's own folder, for a session opened new here whose first turn has not ended: the
  /// name Claude Code gives it is read from its record then.
  #unnamed: string | null;
  #finished: Promise<void>;
  #exited: Promise<unknown>;

  private constructor(state: {
    nativeId: string; model: string | null; query: Query; input: InputQueue; emit: (event: AgentEvent) => void;
    log: Log; usage: UsageTotals; trusted: string[]; trace: AgentTrace | null; permissionMode: string; remote: boolean;
    rateLimit: ((info: SDKRateLimitInfo) => void) | null; record: string | null; unnamed: string | null; exited: Promise<unknown>;
  }) {
    this.#unnamed = state.unnamed;
    const record = state.record;
    this.#mapper = new ClaudeMessageMapper(taskId => record ? subagentCall(record, taskId) : null);
    this.#rateLimit = state.rateLimit;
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
    const model = options.model;
    const sdkOptions: Options = {
      cwd: options.cwd,
      pathToClaudeCodeExecutable: dependencies.claudePath,
      env: {
        ...(await dependencies.environment()), [CONVERSATION_VARIABLE]: options.conversationId,
        // That machine's tools are all it has for files, so they are not kept behind a search.
        ...(options.remote ? { ENABLE_TOOL_SEARCH: 'false' } : {})
      },
      ...(options.remote ? {
        // The file and shell tools would touch this machine: those of the machine it works on stand in.
        // Only the servers that machine hands over: this one's own stay out of its reach.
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
      // Without it, a session started in another mode refuses to be switched to bypassing them.
      allowDangerouslySkipPermissions: true,
      canUseTool,
      hooks: {
        Stop: [{
          hooks: [async input => {
            // Forks Claude Code runs for itself (suggestions, compaction) stop with an agent's ID.
            if (session && input.hook_event_name === 'Stop' && !input.agent_id) session.#noteWakeups(input.session_crons?.length ?? 0);
            return {};
          }]
        }],
        PostToolUse: [{ matcher: 'Bash', hooks: [async input => session ? session.#joined.movedOutput(input) : {}] }]
      },
      mcpServers: mcpServers(options.mcpServers),
      stderr: line => dependencies.log('claude.stderr', { nativeId, line: line.slice(0, 2000) }),
      ...(model ? { model } : {}),
      ...(options.effort ? { effort: options.effort as EffortLevel } : {}),
      // For this session alone: the user's own settings stay as they are.
      ...(options.compactAt || options.remote ? {
        settings: {
          ...(options.compactAt ? { autoCompactWindow: claudeCompactWindow(options.compactAt) } : {}),
          // Its memory for another machine's project is kept there, and it is told of it: one here
          // would be another.
          ...(options.remote ? { autoMemoryEnabled: false } : {})
        }
      } : {}),
      ...(options.nativeId ? { resume: options.nativeId } : { sessionId: nativeId })
    };
    // A session it did not save totals for (imported) is counted from
    // what Claude Code recorded when it last exited.
    const saved = (options.state as SavedState | null)?.usage;
    const usage = saved ?? (options.nativeId ? (await recordedUsage(claudeHome(sdkOptions.env ?? {}), options.nativeId)) as UsageTotals | null : null) ?? {};
    // Its record, where Claude Code notes which call started each subagent: one started before
    // this process may be sent a message and work again.
    const record = options.nativeId ? await sessionFile(claudeHome(sdkOptions.env ?? {}), options.nativeId) : null;
    const { result: query, child } = startedBy(() => dependencies.query({ prompt: input, options: sdkOptions }));
    if (child) dependencies.onProcess?.(child);
    else dependencies.log('claude.process.unknown', { nativeId });
    session = new ClaudeSession({
      exited: child ? ended(child) : Promise.resolve(), nativeId, model, query, input, emit, log: dependencies.log, usage,
      trusted: trustedPrefixes(options.mcpServers),
      trace: dependencies.trace ?? null,
      rateLimit: dependencies.rateLimit ?? null,
      permissionMode,
      remote: options.remote === true,
      record,
      unnamed: options.nativeId ? null : claudeHome(sdkOptions.env ?? {})
    });
    return session;
  }

  async send(input: AgentTurnInput): Promise<void> {
    const message = await userMessage(input, this.#remote);
    this.#turnOpen = true;
    this.#steered = false;
    this.#interrupted = false;
    this.#compactTurn = isCompactCommand(input.text);
    this.#joined.clear();
    this.#opening = input.messageId;
    this.#mapper.beginTurn();
    this.#push(message);
  }

  async steer(input: AgentTurnInput): Promise<void> {
    if (!this.#turnOpen) throw new Error('当前没有正在运行的一轮');
    // Read first: an attachment that cannot be read leaves the turn as it was, not waiting on it.
    const message = await userMessage(input, this.#remote);
    if (!this.#turnOpen) throw new Error('当前没有正在运行的一轮');
    this.#steered = true;
    this.#joined.add(message, input.fromUser === true, this.#compactTurn || this.#mapper.compacting);
  }

  async interrupt(): Promise<void> {
    if (!this.#turnOpen) return;
    this.#interrupted = true;
    const opening = this.#opening;
    this.#opening = null;
    // It would outlive the stop in the queue and run by itself.
    const [dropped] = await Promise.all([opening ? this.#cancel(opening).catch(() => false) : false, this.#joined.stop()]);
    if (opening && dropped) this.#emit({ type: 'messageRead', messageId: opening, read: false });
    await this.#query.interrupt();
  }

  async update(settings: AgentSettings): Promise<'applied' | 'restart'> {
    if (settings.model !== undefined) {
      await this.#query.setModel(namedModel(settings.model) ?? undefined);
    }
    // Cleared, Claude Code would go to the model's own default and pass over the user's settings,
    // which a new process takes as it starts.
    if (settings.effort === null) return 'restart';
    if (settings.effort !== undefined) await this.#query.applyFlagSettings({ effortLevel: settings.effort as EffortLevel });
    if (settings.permissionMode !== undefined) {
      await this.#query.setPermissionMode((settings.permissionMode ?? 'default') as PermissionMode);
      this.#permissionMode = settings.permissionMode ?? 'default';
    }
    return 'applied';
  }

  /// Claude Code changes its mode mid-turn as its own terminal does: the turn's next tool asks or not by it.
  permissionNow(permissionMode: string | null): void {
    void this.update({ permissionMode }).catch(error => this.#log('claude.permission.mode.failed', { nativeId: this.nativeId, error: errorText(error) }));
  }

  async close(): Promise<void> {
    this.#input.close();
    this.#query.close();
    // The SDK's messages end before the process does; it kills one that does not end by itself.
    await Promise.all([this.#finished, this.#exited]);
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

  /// Applies a change to what goes on in the background, telling the Host when that ends or starts.
  #noteBackground(change: () => void): void {
    const before = [this.backgroundWork, this.wakeupsOnly].join();
    change();
    if ([this.backgroundWork, this.wakeupsOnly].join() !== before) this.#emit({ type: 'info', background: this.backgroundWork, wakeupsOnly: this.wakeupsOnly });
  }

  /// The mode it reports, only when it changed: Claude Code says it with each status.
  #modeChange<T extends { type: string; permissionMode?: string }>(event: T): T {
    if (event.type !== 'info' || !event.permissionMode) return event;
    if (event.permissionMode === this.#permissionMode) {
      const { permissionMode: _same, ...rest } = event;
      return rest as T;
    }
    this.#permissionMode = event.permissionMode;
    return event;
  }

  /// Claude Code says when it begins on a message it was sent (`command_lifecycle`, not in the
  /// SDK's types), and names the messages each run took.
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
          this.#noteBackground(() => { this.#tasks = message.tasks.some(task => !task.ambient); });
        }
        // Claude Code answering with no turn open is a turn it began itself, after a background
        // task finished; the Host records it as one.
        if (!this.#turnOpen && (message.type === 'assistant' || message.type === 'stream_event') && !message.parent_tool_use_id) {
          this.#turnOpen = true;
          this.#steered = false;
          this.#interrupted = false;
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
          if (event.type !== 'result') {
            this.#emit(event);
            // A compaction within a turn leaves the session smaller now, not when the turn ends.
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
          // A turn that did not complete: Claude Code takes them as a turn of its own.
          this.#joined.follow();
          this.#joined.clear();
          const totals = event.result.modelUsage ?? {};
          const usage = turnUsage(totals, this.#usage, this.#calls.requests());
          this.#usage = totals;
          this.#calls.clear();
          this.#emit({ type: 'state', state: { usage: totals } satisfies SavedState });
          // Before the turn ends, which is when the Host titles it otherwise.
          if (this.#unnamed) await this.#ownTitle(this.#unnamed);
          this.#emit({
            type: 'turnEnded', ...ended, usage, durationMs: null, nativeTurnId: this.#mapper.lastEntryId
          });
          void this.#reportContext();
        }
        // Compaction within the turn is done, and the turn goes on from it.
        if (this.#turnOpen && !this.#compactTurn && !this.#mapper.compacting) this.#joined.release();
      }
    } catch (error) {
      failure = errorText(error);
      this.#log('claude.session.failed', { nativeId: this.nativeId, error: failure });
    }
    this.#joined.clear();
    this.#tasks = false;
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
  async #ownTitle(home: string): Promise<void> {
    this.#unnamed = null;
    const title = await aiTitle(home, this.nativeId).catch(error => {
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
    const decided = this.#remote ? machineToolDecision(toolName, this.#permissionMode) : null;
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
      // A subagent that asks holds up nothing: the turn's own goes to the background.
      if (!context.agentID) this.#joined.asks(context.requestId, cancel);
    });
  }
}

/// The model to name to Claude Code: none for its own default (`default` in its list), which it
/// picks by itself.
export function namedModel(model: string | null | undefined): string | null {
  return model && model !== 'default' ? model : null;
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

/// The SDK reads user messages from one async iterable that stays open for the whole session.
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
