import type { AgentEvent, AgentItemEvent, AgentSession, AgentSettings, AgentTurnInput, PermissionMode } from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import type { RequestAnswer } from '../../contracts/records.ts';
import type { CodexAppServer, ServerRequest } from './client.ts';
import { asyncQuestions, contextOf, isUsageLimit, itemEvent, todoEvent, turnEnded, TurnUsageCounter, occupied } from './mapping.ts';
import { parseCommand } from '../commands.ts';
import { codexSkills } from './commands.ts';
import { callFor, elicitationAnswer, elicitationQuestions, isToolApproval, toolApproval, toolApprovalAnswer, type McpCall } from './elicitation.ts';
import { fileNote, isImage } from '../attachments.ts';
import { exitEvents } from '../process.ts';
import { errorText } from '../../contracts/errors.ts';

/// Permission modes the Host offers for Codex, as approval policy and sandbox. `default` passes
/// neither, so `~/.codex/config.toml` decides, as in a terminal.
export const PERMISSION_MODE_NAMES: PermissionMode[] = [
  { id: 'default', name: '按 Codex 设置', description: '使用这台主机上 Codex 自己的设置' },
  { id: 'read-only', name: '只读', description: '只能读取文件，修改和运行命令前先问你' },
  { id: 'auto', name: '工作目录内自动', description: '在工作目录内直接修改和运行命令，超出范围时问你' },
  { id: 'full-access', name: '完全放开', description: '不再询问，可以访问整台主机' }
];

export const PERMISSION_MODES: Record<string, { approvalPolicy: string; sandbox: string } | null> = {
  default: null,
  'read-only': { approvalPolicy: 'on-request', sandbox: 'read-only' },
  auto: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  'full-access': { approvalPolicy: 'never', sandbox: 'danger-full-access' }
};


export interface CodexSessionState {
  threadId: string;
  cwd: string;
  /// The model the thread runs by default, and the one the conversation asks for instead.
  threadModel: string | null;
  model: string | null;
  effort: string | null;
  fast: boolean;
  /// The model's faster service tier, when it has one.
  fastTier: (model: string | null) => Promise<string | null>;
  server: CodexAppServer;
  emit: (event: AgentEvent) => void;
  log: Log;
  /// MCP servers whose tool calls need no approval.
  trustedServers: Set<string>;
  /// When the used-up usage limit resets, asked when a turn hits it.
  usageLimitReset: () => Promise<string | null>;
  onClose: () => void;
}

/// One conversation as a Codex thread. The shared App Server routes this thread's notifications
/// and requests here.
export class CodexSession implements AgentSession {
  readonly nativeId: string;
  readonly canSteer = true;
  #state: CodexSessionState;
  #turnId: string | null = null;
  #model: string | null;
  #effort: string | null;
  #fast: boolean;
  #pending = new Map<number | string, string>();
  /// MCP tool calls running now, by item, to name the approval Codex asks for one.
  #calls = new Map<string, McpCall>();
  #usage = new TurnUsageCounter();
  #summaryParts = new Map<string, number>();
  /// The task names of the subagent threads spawned under this one, by thread.
  #taskNames = new Map<string, string>();
  /// Spawn items whose thread had no name yet, by that thread.
  #unnamed = new Map<string, AgentItemEvent>();
  /// Messages being sent into the running turn, and those Codex refused because its turn had just
  /// ended: those go on in a turn of Codex's own, the Host's turn going on with it, so they are
  /// answered in the turn they joined.
  #steering = new Set<Promise<void>>();
  #late: AgentTurnInput[] = [];
  /// The turn's items started and not completed. With none, the model is at work unseen: Codex
  /// shows a tool call only once it is written, and a message sent then ends the model's response
  /// there, the call half written dropped without a word to the model, which writes it again
  /// (0.174.0, 2026-12-09: a 200-line file, 283 tokens in, written over from the start). Such
  /// messages wait for the next item, whatever it is.
  #open = new Set<string>();
  #unseen: AgentTurnInput[] = [];

  constructor(state: CodexSessionState) {
    this.nativeId = state.threadId;
    this.#model = state.model;
    this.#effort = state.effort;
    this.#fast = state.fast;
    this.#state = state;
  }

  get model(): string | null {
    return this.#model ?? this.#state.threadModel;
  }

  async send(input: AgentTurnInput): Promise<void> {
    this.#usage.reset();
    const { server } = this.#state;
    // Compaction and review run as turns of their own; their notifications name the turn.
    const command = parseCommand(input.text);
    if (command?.name === 'compact') {
      await server.request('thread/compact/start', { threadId: this.nativeId });
      return;
    }
    if (command?.name === 'review') {
      const response = await server.request('review/start', {
        threadId: this.nativeId, delivery: 'inline',
        target: command.rest ? { type: 'custom', instructions: command.rest } : { type: 'uncommittedChanges' }
      });
      this.#turnId = String(response.turn?.id ?? this.#turnId ?? '');
      return;
    }
    const skill = command ? (await codexSkills(server, this.#state.cwd).catch(() => [])).find(entry => entry.name === command.name) : undefined;
    await this.#start(skill ? [{ type: 'skill', name: skill.name, path: skill.path }, ...userInput({ ...input, text: command!.rest })] : userInput(input), input.messageId);
  }

  async #start(input: unknown[], messageId: string): Promise<void> {
    // Each turn sets the thread's speed, so one the Codex app made fast does not stay fast here,
    // and Codex records the speed it ran at.
    const tier = await this.#state.fastTier(this.model);
    const response = await this.#state.server.request('turn/start', {
      threadId: this.nativeId,
      input,
      clientUserMessageId: messageId,
      ...(this.#model ? { model: this.#model } : {}),
      ...(this.#effort ? { effort: this.#effort } : {}),
      ...(tier ? { serviceTier: this.#fast ? tier : 'default' } : {})
    }).catch(occupied);
    this.#turnId = String(response.turn?.id ?? this.#turnId ?? '');
  }

  async steer(input: AgentTurnInput): Promise<void> {
    if (!this.#turnId) throw new Error('当前没有正在运行的一轮');
    if (this.#open.size) await this.#steer(input);
    else this.#hold(this.#unseen, input);
  }

  /// One kept here until Codex can take it is not read yet: a turn that ends otherwise leaves it
  /// for the next message, which brings it.
  #hold(list: AgentTurnInput[], input: AgentTurnInput): void {
    list.push(input);
    this.#state.emit({ type: 'messageRead', messageId: input.messageId, read: false });
  }

  #read(inputs: AgentTurnInput[]): void {
    for (const input of inputs) this.#state.emit({ type: 'messageRead', messageId: input.messageId, read: true });
  }

  async #steer(input: AgentTurnInput): Promise<void> {
    const sent = this.#state.server.request('turn/steer', {
      threadId: this.nativeId, expectedTurnId: this.#turnId, input: userInput(input), clientUserMessageId: input.messageId
    }).then(() => this.#read([input]), (error: unknown) => {
      if (!/no active turn/i.test(errorText(error))) throw error;
      this.#hold(this.#late, input);
    });
    const settled = sent.catch(() => undefined);
    this.#steering.add(settled);
    try {
      await sent;
    } finally {
      this.#steering.delete(settled);
    }
  }

  async interrupt(): Promise<void> {
    if (!this.#turnId) return;
    await this.#state.server.request('turn/interrupt', { threadId: this.nativeId, turnId: this.#turnId });
  }

  /// Model, effort and speed ride along with the next `turn/start`. The approval policy and sandbox
  /// are set when the thread is started or resumed, so a new permission mode needs a new session.
  async update(settings: AgentSettings): Promise<'applied' | 'restart'> {
    if (settings.model !== undefined) this.#model = settings.model;
    if (settings.effort !== undefined) this.#effort = settings.effort;
    if (settings.fast !== undefined) this.#fast = settings.fast;
    return settings.permissionMode !== undefined ? 'restart' : 'applied';
  }

  async close(): Promise<void> {
    this.#state.onClose();
    if (this.#state.server.alive) {
      await this.#state.server.request('thread/unsubscribe', { threadId: this.nativeId }).catch(() => undefined);
    }
  }

  handleNotification(method: string, params: Record<string, any>): void {
    const emit = this.#state.emit;
    switch (method) {
      case 'turn/started':
        this.#turnId = String(params.turn?.id ?? this.#turnId);
        this.#open.clear();
        return;
      case 'item/started':
      case 'item/completed': {
        const item = params.item ?? {};
        if (method === 'item/started' && item.type !== 'userMessage') {
          this.#open.add(String(item.id));
          for (const input of this.#unseen.splice(0)) {
            void this.#steer(input).catch(error => this.#state.log('codex.steer.failed', { threadId: this.nativeId, error: errorText(error) }));
          }
        } else this.#open.delete(String(item.id));
        if (item.type === 'mcpToolCall' && method === 'item/started') {
          this.#calls.set(String(item.id), { itemId: String(item.id), server: String(item.server), tool: String(item.tool), arguments: item.arguments });
        } else if (item.type === 'mcpToolCall') {
          this.#calls.delete(String(item.id));
        }
        const event = itemEvent(this.nativeId, item, method === 'item/started' ? 'started' : 'completed');
        if (event) emit(item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent' ? this.#named(event, item.receiverThreadIds?.[0]) : event);
        const questions = method === 'item/completed' && item.type === 'agentMessage' ? asyncQuestions(item) : [];
        // Codex goes on without the answer; the Host sends it as the user's next message.
        if (questions.length) {
          emit({ type: 'request', nativeId: `${this.nativeId}:${item.id}:ask`, data: { request: 'question', questions, asMessage: true }, respond: () => undefined });
        }
        return;
      }
      case 'item/agentMessage/delta':
        emit({ type: 'delta', nativeId: `${this.nativeId}:${params.itemId}`, kind: 'assistant', text: String(params.delta ?? '') });
        return;
      case 'item/reasoning/summaryTextDelta': {
        const nativeId = `${this.nativeId}:${params.itemId}`;
        const part = Number(params.summaryIndex ?? 0);
        const previous = this.#summaryParts.get(nativeId);
        this.#summaryParts.set(nativeId, part);
        const separator = previous !== undefined && previous !== part ? '\n\n' : '';
        emit({ type: 'delta', nativeId, kind: 'reasoning', text: separator + String(params.delta ?? '') });
        return;
      }
      case 'turn/plan/updated':
        emit(todoEvent(this.nativeId, params));
        return;
      case 'thread/tokenUsage/updated': {
        const tokenUsage = params.tokenUsage ?? {};
        if (this.#turnId && tokenUsage.last) this.#usage.add(tokenUsage.last, this.model);
        const context = contextOf(tokenUsage);
        const usage = this.#usage.get();
        if (context || usage) emit({ type: 'info', ...(context ? { context } : {}), ...(usage ? { usage } : {}) });
        return;
      }
      case 'model/rerouted':
        if (typeof params.toModel === 'string') emit({ type: 'info', model: params.toModel });
        return;
      case 'serverRequest/resolved':
        this.#resolved(params.requestId);
        return;
      case 'turn/completed':
        this.#calls.clear();
        this.#open.clear();
        this.#late.push(...this.#unseen.splice(0));
        void this.#turnCompleted(params.turn ?? {});
        return;
      default:
        return;
    }
  }

  /// Codex started a subagent thread under this one, named by its task: the spawn item that made
  /// it shows the name, also when the item came first.
  subagentNamed(threadId: string, taskName: string): void {
    this.#taskNames.set(threadId, taskName);
    const waiting = this.#unnamed.get(threadId);
    if (!waiting) return;
    this.#unnamed.delete(threadId);
    this.#state.emit({ type: 'item', nativeId: waiting.nativeId, kind: waiting.kind, status: waiting.status, data: { taskName } });
  }

  /// A spawn item with its thread's task name, or kept for the name to follow.
  #named(event: AgentItemEvent, threadId: unknown): AgentItemEvent {
    if (typeof threadId !== 'string') return event;
    const taskName = this.#taskNames.get(threadId);
    if (taskName) return { ...event, data: { ...event.data, taskName } };
    this.#unnamed.set(threadId, event);
    return event;
  }

  handleRequest(request: ServerRequest): void {
    const { server, emit } = this.#state;
    const params = request.params;
    const nativeId = `codex-request-${request.id}`;
    const respond = (answer: RequestAnswer) => {
      if (!this.#pending.delete(request.id)) return;
      server.respond(request.id, codexAnswer(request.method, params, answer));
    };
    const toolItemId = params.itemId ? `${this.nativeId}:${params.itemId}` : undefined;
    switch (request.method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'item/permissions/requestApproval': {
        const command = request.method === 'item/commandExecution/requestApproval';
        const files = request.method === 'item/fileChange/requestApproval';
        this.#pending.set(request.id, nativeId);
        emit({
          type: 'request', nativeId, respond,
          data: {
            request: 'permission',
            action: command ? 'command' : files ? 'file_change' : 'tool',
            tool: command ? 'commandExecution' : files ? 'fileChange' : 'permissions',
            input: command ? { command: params.command, cwd: params.cwd, reason: params.reason }
              : files ? { reason: params.reason, grantRoot: params.grantRoot }
              : { permissions: params.permissions, reason: params.reason },
            canAllowForSession: true,
            ...(toolItemId ? { toolItemId } : {})
          }
        });
        return;
      }
      case 'item/tool/requestUserInput': {
        this.#pending.set(request.id, nativeId);
        const questions = (Array.isArray(params.questions) ? params.questions : []) as Record<string, any>[];
        emit({
          type: 'request', nativeId, respond,
          data: {
            request: 'question',
            questions: questions.map(question => ({
              id: String(question.id),
              header: String(question.header ?? ''),
              question: String(question.question ?? ''),
              options: (Array.isArray(question.options) ? question.options : []).map((option: Record<string, unknown>) => ({
                label: String(option.label ?? ''),
                description: String(option.description ?? '')
              })),
              multiSelect: false
            }))
          }
        });
        return;
      }
      case 'mcpServer/elicitation/request':
        // The Host's own MCP server asks nothing itself; a request naming it is Codex asking to
        // approve one of its tools, which the Host trusts.
        if (this.#state.trustedServers.has(String(params.serverName))) {
          server.respond(request.id, { action: 'accept', content: {}, _meta: null });
          return;
        }
        // Codex asking to run another server's tool is a permission, as for a command; the server
        // asking for input is a question.
        this.#pending.set(request.id, nativeId);
        emit({
          type: 'request', nativeId, respond,
          data: isToolApproval(params)
            ? toolApproval(params, callFor(params, this.#calls.values()), this.nativeId)
            : { request: 'question', questions: elicitationQuestions(params) }
        });
        return;
      default:
        server.respondError(request.id, `OrZen 不支持 ${request.method}`);
    }
  }

  /// The App Server process ended; nothing of this session survives it.
  serverExited(code: number | null): void {
    const running = Boolean(this.#turnId);
    this.#turnId = null;
    for (const event of exitEvents('Codex', code, { running, usage: running ? this.#usage.take() : null })) this.#state.emit(event);
  }

  async #turnCompleted(turn: Record<string, any>): Promise<void> {
    for (const [id] of this.#pending) this.#resolved(id);
    this.#summaryParts.clear();
    // A message sent as the turn ended is refused for it only after it ended.
    await Promise.all(this.#steering);
    const late = this.#late;
    this.#late = [];
    if (late.length && turn.status === 'completed') {
      this.#state.log('codex.turn.continues', { threadId: this.nativeId, joined: late.length });
      try {
        await this.#start(late.flatMap(input => userInput(input)), late[0]!.messageId);
        this.#read(late);
        return;
      } catch (error) {
        this.#state.log('codex.late.failed', { threadId: this.nativeId, error: errorText(error) });
      }
    }
    this.#turnId = null;
    const usage = this.#usage.take();
    const resetAt = turn.status === 'failed' && isUsageLimit(turn.error)
      ? await this.#state.usageLimitReset().catch(() => null)
      : null;
    this.#state.emit(turnEnded(turn, usage, resetAt));
  }

  #resolved(requestId: number | string): void {
    const nativeId = this.#pending.get(requestId);
    if (!nativeId) return;
    this.#pending.delete(requestId);
    this.#state.emit({ type: 'requestCancelled', nativeId });
  }
}

function userInput(input: AgentTurnInput): Record<string, unknown>[] {
  const files = input.attachments.filter(attachment => !isImage(attachment));
  const fileLines = files.map(fileNote).join('\n');
  const text = [fileLines, input.text.trim()].filter(Boolean).join('\n\n');
  return [
    ...input.context.map(context => ({ type: 'text', text: context, text_elements: [] })),
    ...input.attachments.filter(attachment => isImage(attachment))
      .map(image => ({ type: 'localImage', path: image.path })),
    ...(text ? [{ type: 'text', text, text_elements: [] }] : [])
  ];
}

function codexAnswer(method: string, params: Record<string, unknown>, answer: RequestAnswer): unknown {
  if (method === 'mcpServer/elicitation/request') return isToolApproval(params) ? toolApprovalAnswer(answer) : elicitationAnswer(params, answer);
  if (method === 'item/tool/requestUserInput') {
    const answers = 'answers' in answer ? answer.answers : {};
    return { answers: Object.fromEntries(Object.entries(answers).map(([id, values]) => [id, { answers: values }])) };
  }
  const decision = 'decision' in answer ? answer.decision : 'deny';
  if (method === 'item/permissions/requestApproval') {
    return decision === 'deny'
      ? { permissions: {} }
      : { permissions: params.permissions ?? {}, scope: decision === 'allowForSession' ? 'session' : 'turn' };
  }
  return { decision: decision === 'allow' ? 'accept' : decision === 'allowForSession' ? 'acceptForSession' : 'decline' };
}
