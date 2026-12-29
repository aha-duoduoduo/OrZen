import { REMOTE_TOOLS_SERVER, type AgentEvent, type AgentItemEvent, type AgentSession, type AgentSettings, type AgentTurnInput, type PermissionMode } from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import type { RequestAnswer } from '../../contracts/records.ts';
import type { CodexAppServer, ServerRequest } from './client.ts';
import { asyncQuestions, contextOf, isUsageLimit, itemEvent, todoEvent, turnEnded, TurnUsageCounter, occupied } from './mapping.ts';
import { parseCommand } from '../commands.ts';
import { codexSkills } from './commands.ts';
import { callFor, elicitationAnswer, elicitationQuestions, isToolApproval, toolApproval, toolApprovalAnswer, type McpCall } from './elicitation.ts';
import { fileNote, isImage } from '../attachments.ts';
import { exitEvents } from '../process.ts';
import { NO_ENVIRONMENT } from './remote.ts';
import { machineToolAllowed } from '../tools.ts';
import { errorText } from '../../contracts/errors.ts';
import { unsubscribeThread } from './unsubscribe.ts';

export const PERMISSION_MODE_NAMES: PermissionMode[] = [
  { id: 'default', name: '按 Codex 设置', description: '使用这台主机上 Codex 自己的设置', lent: '使用出借主机上 Codex 自己的设置' },
  { id: 'read-only', name: '只读', description: '只能读取文件，修改和运行命令前先问你' },
  { id: 'auto', name: '工作目录内自动', description: '在工作目录内直接修改和运行命令，超出范围时问你', lent: '在工作目录内直接修改，运行命令和超出范围时问你' },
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
  threadModel: string | null;
  model: string | null;
  defaultModel?: () => Promise<string | null>;
  effort: string | null;
  fast: boolean;
  fastTier: (model: string | null) => Promise<string | null>;
  server: CodexAppServer;
  emit: (event: AgentEvent) => void;
  log: Log;
  /// Ends what the turn started and stopping it leaves running.
  stopWork?: (turnIds: ReadonlySet<string>) => Promise<void>;
  /// The turns Codex went on in for one of the conversation's, which knows the last alone.
  oneTurn?: (turnIds: string[]) => void;
  trustedServers: Set<string>;
  permissionMode?: string | null;
  /// Run for another machine: every turn without an execution environment, its `machine` tools asked for here.
  remote?: { cwd: string } | null;
  usageLimitReset: () => Promise<string | null>;
  activeSessions?: () => ReadonlySet<string>;
  stillClosing?: () => boolean;
  onClose: () => void;
}

export class CodexSession implements AgentSession {
  readonly nativeId: string;
  readonly canSteer = true;
  #state: CodexSessionState;
  #turnId: string | null = null;
  /// Codex's turns the Host's turn went on in: a message that came as one ended began another.
  #turnIds = new Set<string>();
  /// Those told to stop whose work is not seen to have ended.
  #unstopped: Set<string> | null = null;
  #model: string | null;
  #resetModel = false;
  #effort: string | null;
  #fast: boolean;
  #pending = new Map<number | string, string>();
  #calls = new Map<string, McpCall>();
  #usage = new TurnUsageCounter();
  #summaryParts = new Map<string, number>();
  #taskNames = new Map<string, string>();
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
  #activeSubagents = new Set<string>();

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

  get backgroundWork(): boolean {
    return this.#activeSubagents.size > 0;
  }

  subagentRunning(threadId: string, active: boolean): void {
    const before = this.backgroundWork;
    if (active) this.#activeSubagents.add(threadId);
    else this.#activeSubagents.delete(threadId);
    if (this.backgroundWork !== before) this.#state.emit({ type: 'info', background: this.backgroundWork });
  }

  async send(input: AgentTurnInput): Promise<void> {
    this.#usage.reset();
    this.#turnIds.clear();
    const { server } = this.#state;
    const command = parseCommand(input.text);
    if (command?.name === 'compact') {
      await server.request('thread/compact/start', { threadId: this.nativeId });
      return;
    }
    // Lent, its own review reads the folder here, which has none of that machine's changes
    // (0.178.0, measured 2026-12-18): it is asked to review them with the `machine` tools instead.
    if (command?.name === 'review' && this.#state.remote) {
      await this.#start(userInput({ ...input, text: lentReview(command.rest) }), input.messageId);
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
    // Codex 0.179.0 keeps the last turn's model when turn/start omits `model` (measured 2026-12-20):
    // send its own default once after switching back to default.
    const resetting = !this.#model && this.#resetModel;
    const model = this.#model ?? (resetting ? await this.#state.defaultModel?.() ?? null : null);
    // Each turn sets the thread's speed, so one the Codex app made fast does not stay fast here,
    // and Codex records the speed it ran at.
    const tier = await this.#state.fastTier(model ?? this.#state.threadModel);
    const response = await this.#state.server.request('turn/start', {
      threadId: this.nativeId,
      input,
      clientUserMessageId: messageId,
      ...(model ? { model } : {}),
      ...(this.#effort ? { effort: this.#effort } : {}),
      ...(tier ? { serviceTier: this.#fast ? tier : 'default' } : {}),
      ...(this.#state.remote ? NO_ENVIRONMENT : {})
    }).catch(occupied);
    if (model) this.#state.threadModel = model;
    if (resetting) this.#resetModel = false;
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
    const turnId = this.#turnId;
    if (!turnId) return;
    const turns = this.#unstopped = new Set([...this.#turnIds, turnId]);
    // At once, as Codex may take long to answer; then again, for what came to run until it did.
    const stop = async () => this.#state.stopWork?.(turns);
    await Promise.all([
      this.#state.server.request('turn/interrupt', { threadId: this.nativeId, turnId }).catch(error => {
        this.#state.log('codex.interrupt.failed', { threadId: this.nativeId, error: errorText(error) });
      }),
      stop().catch(() => undefined)
    ]);
    await stop();
    if (this.#unstopped === turns) this.#unstopped = null;
  }

  async update(settings: AgentSettings): Promise<'applied' | 'restart'> {
    if (settings.model !== undefined) {
      this.#model = settings.model;
      this.#resetModel = settings.model === null;
    }
    if (settings.effort !== undefined) this.#effort = settings.effort;
    if (settings.fast !== undefined) this.#fast = settings.fast;
    return settings.permissionMode !== undefined ? 'restart' : 'applied';
  }

  async close(): Promise<void> {
    // Before it is let go of: until then Codex says what has ended.
    if (this.#unstopped) await this.#state.stopWork?.(this.#unstopped);
    this.#unstopped = null;
    this.#activeSubagents.clear();
    this.#state.onClose();
    if (!this.#state.server.alive) return;
    // Codex 0.178.0 and 0.179.0 bug (measured 2026-12-20): unsubscribe idle descendants with the parent.
    await unsubscribeThread({
      server: this.#state.server,
      threadId: this.nativeId,
      activeSessions: this.#state.activeSessions,
      stillClosing: this.#state.stillClosing,
      log: this.#state.log
    });
  }

  handleNotification(method: string, params: Record<string, any>): void {
    const emit = this.#state.emit;
    switch (method) {
      case 'turn/started':
        this.#turnId = String(params.turn?.id ?? this.#turnId);
        this.#turnIds.add(this.#turnId);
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
          this.#calls.set(`${this.nativeId}:${item.id}`, { threadId: this.nativeId, itemId: String(item.id), server: String(item.server), tool: String(item.tool), arguments: item.arguments });
        } else if (item.type === 'mcpToolCall') {
          this.#calls.delete(`${this.nativeId}:${item.id}`);
        }
        const event = itemEvent(this.nativeId, item, method === 'item/started' ? 'started' : 'completed');
        if (event) emit(item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent' ? this.#named(event, item.receiverThreadIds?.[0]) : event);
        const questions = method === 'item/completed' && item.type === 'agentMessage' ? asyncQuestions(item) : [];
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

  /// An MCP tool call of one of its subagents, which asks through this session before it runs.
  subagentItem(threadId: string, method: string, params: Record<string, any>): void {
    const item = params.item ?? {};
    if (item.type !== 'mcpToolCall') return;
    const key = `${threadId}:${item.id}`;
    if (method === 'item/started') this.#calls.set(key, { threadId, itemId: String(item.id), server: String(item.server), tool: String(item.tool), arguments: item.arguments });
    else if (method === 'item/completed') this.#calls.delete(key);
  }

  subagentNamed(threadId: string, taskName: string): void {
    this.#taskNames.set(threadId, taskName);
    const waiting = this.#unnamed.get(threadId);
    if (!waiting) return;
    this.#unnamed.delete(threadId);
    this.#state.emit({ type: 'item', nativeId: waiting.nativeId, kind: waiting.kind, status: waiting.status, data: { taskName } });
  }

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
      case 'mcpServer/elicitation/request': {
        const call = callFor(params, this.#calls.values());
        const { remote, permissionMode } = this.#state;
        const machineTool = isToolApproval(params) && remote && params.serverName === REMOTE_TOOLS_SERVER && call
          && machineToolAllowed(call.tool, call.arguments, remote, permissionMode === 'auto');
        if (this.#state.trustedServers.has(String(params.serverName)) || machineTool) {
          server.respond(request.id, { action: 'accept', content: {}, _meta: null });
          return;
        }
        this.#pending.set(request.id, nativeId);
        emit({
          type: 'request', nativeId, respond,
          data: isToolApproval(params)
            ? toolApproval(params, call)
            : { request: 'question', questions: elicitationQuestions(params) }
        });
        return;
      }
      default:
        server.respondError(request.id, `OrZen 不支持 ${request.method}`);
    }
  }

  serverExited(code: number | null): void {
    const running = Boolean(this.#turnId);
    this.#turnId = null;
    this.#activeSubagents.clear();
    for (const event of exitEvents('Codex', code, { running, stopped: this.#unstopped !== null, usage: running ? this.#usage.take() : null })) this.#state.emit(event);
  }

  async #turnCompleted(turn: Record<string, any>): Promise<void> {
    for (const [id] of this.#pending) this.#resolved(id);
    this.#summaryParts.clear();
    await Promise.all(this.#steering);
    const late = this.#late;
    this.#late = [];
    if (late.length && turn.status === 'completed' && !this.#unstopped) {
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
    this.#state.oneTurn?.([...this.#turnIds]);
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

function lentReview(focus: string): string {
  return [
    `Review the uncommitted changes in the working directory, using the ${REMOTE_TOOLS_SERVER} tools: git status, git diff and git diff --staged, and the new files.`,
    'Report the problems you find, most serious first, each with its file and line. Change nothing.',
    ...(focus ? [`Focus: ${focus}`] : [])
  ].join(' ');
}
