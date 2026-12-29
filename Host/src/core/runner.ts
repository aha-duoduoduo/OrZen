import {
  isCompactCommand,
  type AgentDriver, type AgentEvent, type AgentSession, type AgentSettings, type InlineMedia, type StoredAttachment
} from '../contracts/agents.ts';
import type { Log, SessionAdditions, SessionOpenContext, TurnStartContext } from '../contracts/extensions.ts';
import type { AttachmentRef, Conversation, Item, ModelUsage, RequestAnswer, Sender, Thread, Turn, TurnInput } from '../contracts/records.ts';
import type { Store } from '../store/store.ts';
import type { Writer } from '../store/writer.ts';
import { checkFolderAccess } from './folder-access.ts';
import { ClosingSessions } from './closing-sessions.ts';
import { Delay } from './delay.ts';
import { StreamedText } from './streamed-text.ts';
import * as transitions from './transitions/index.ts';
import type { BackgroundWork, CutConversation, CutState } from './transitions/index.ts';
import { errorText, HostError, leftWork, unlessGivenUp } from '../contracts/errors.ts';
import { forAgent } from './sent-files.ts';

const IDLE_CLOSE_MS = 30 * 60_000;
/// How long an agent has to end its turn after being asked to stop, before the Host closes it.
const STOP_GRACE_MS = 15_000;
/// Claude Code begins a turn of its own a moment after its work in the background ends (1.5
/// seconds when measured); until then the conversation still goes on with that work.
const BACKGROUND_SETTLE_MS = 15_000;

export interface TextDelta {
  conversationId: string;
  itemId: string;
  offset: number;
  text: string;
}

export interface RunnerDependencies {
  store: Store;
  driver(agent: string): AgentDriver;
  hostVersion: string;
  attachmentDirectory: string;
  sessionAdditions(context: SessionOpenContext): Promise<SessionAdditions>;
  compactAt(conversation: Conversation): number | null;
  extensionsRevision(): number;
  turnContext(context: TurnStartContext): Promise<{ text: string[]; attachments: AttachmentRef[] }>;
  attachmentsFor(input: TurnInput): StoredAttachment[];
  onDelta(delta: TextDelta): void;
  onTurnEnded(turn: Turn): void;
  onBackgroundEnded(conversation: Conversation): void;
  /// Commands of its own run on this machine for an agent on another (`CommandResults`).
  commandsUnderWay(conversationId: string): boolean;
  onCut(cut: CutConversation): void;
  onAgentTitled(conversation: Conversation, title: string): void;
  onAgentMode(conversationId: string): void;
  onUsage(conversationId: string, turnId: string, usage: ModelUsage[]): void;
  onRequestOpened(item: Item): void;
  onInlineMedia(item: Item, media: InlineMedia[]): void;
  log: Log;
}

export class ConversationRunner {
  readonly conversationId: string;
  #deps: RunnerDependencies;
  #session: AgentSession | null = null;
  #agent: string | null = null;
  #thread: Thread | null = null;
  #threadIsNew = false;
  #threadPatch: Partial<Pick<Thread, 'agentVersion' | 'model' | 'state'>> = {};
  #opening: Promise<void> | null = null;
  #revision = 0;
  #compactAt: number | null = null;
  #mode: string | null | undefined;
  #turnId: string | null = null;
  #lastTurnId: string | null = null;
  #outputSeen = false;
  #stoppedBy: Sender | null = null;
  /// The turn's message is on its way to the agent; aborted when the turn is stopped meanwhile.
  #starting: AbortController | null = null;
  #deadline: { deadline?: number } = {};
  #steering = new Set<AbortController>();
  #handed = false;
  #rebuilt = false;
  #responders = new Map<string, (answer: RequestAnswer) => void>();
  #requestItems = new Map<string, string>();
  #text: StreamedText;
  #idle = new Delay();
  #settling = new Delay();
  #amid = false;
  #closing: ClosingSessions;
  /// A stop did not see the open session's work end.
  #unended = false;
  /// Whose events say how a turn ends: the session last opened, until it is given up on.
  #source: object | null = null;
  /// A stop waits for what the turn started: from the turn's end on, its session's events wait with it.
  #stopping: { turnId: string | null; source: object | null; asked: Promise<void>; held: AgentEvent[] } | null = null;
  #untold = false;
  #pendingSettings: AgentSettings | null = null;
  #applying: Promise<void> = Promise.resolve();

  constructor(conversationId: string, dependencies: RunnerDependencies) {
    this.conversationId = conversationId;
    this.#deps = dependencies;
    this.#closing = new ClosingSessions(error => dependencies.log('runner.work.left', { conversationId, error: errorText(error) }));
    this.#text = new StreamedText({
      save: (nativeId, text) => this.#write(tx => transitions.saveStreamedText(tx, conversationId, nativeId, text)),
      delta: (itemId, offset, text) => dependencies.onDelta({ conversationId, itemId, offset, text })
    });
  }

  get busy(): boolean {
    return this.#turnId !== null || this.#responders.size > 0;
  }

  /// A message is on its way to the agent, which may be on a machine that is away: what the user
  /// does meanwhile does not wait for it.
  get sending(): boolean {
    return this.#turnId !== null && (this.#starting !== null || this.#steering.size > 0);
  }

  get cutState(): CutState {
    return { stoppedBy: this.#stoppedBy, ...(this.#unsent ? { unsent: true } : {}), ...(this.#unsent && !this.#handed ? { waiting: true } : {}) };
  }

  get #unsent(): boolean {
    return this.#starting !== null && !this.#outputSeen;
  }

  get backgroundWork(): boolean {
    return this.#background !== null;
  }

  get #background(): BackgroundWork {
    if (this.#sessionTasks || this.#deps.commandsUnderWay(this.conversationId)) return 'background';
    return this.#session?.backgroundWork ? 'wakeup' : null;
  }

  /// Work that ends with its session.
  get #sessionTasks(): boolean {
    return this.#closing.underWay || this.#unended || Boolean(this.#session?.backgroundWork && !this.#session.wakeupsOnly);
  }

  backgroundChanged(): void {
    if (this.#turnId === null && !this.#settling.pending) this.#refreshBackground(this.#background);
  }

  get backgroundTasks(): boolean {
    return this.#background === 'background';
  }

  /// Whether stopping or closing its sessions left work that was not seen to end.
  get workLeft(): boolean {
    return this.#unended || this.#closing.workLeft;
  }

  /// Once no session being closed works any more, one that did not end told so again: whether none is
  /// left. An open one whose stop did not see all end counts until it is closed.
  async workOver(): Promise<boolean> {
    await this.#closing.close(null, true);
    await this.#closing.ended;
    this.backgroundChanged();
    return !this.workLeft;
  }

  get session(): AgentSession | null {
    return this.#session;
  }

  get canSteer(): boolean {
    return this.#turnId !== null && Boolean(this.#session?.canSteer);
  }

  /// Opens or resumes the agent's session and sends the turn's message; again, as it is, when the
  /// machine running the agent restarted before it had the message. One that cannot be given by
  /// `deadline` is given up, and not sent later. `branch` makes the native session it goes on in,
  /// for the first turn of a fork answered before that.
  async start(turn: Turn, userItem: Item, deadline: number, branch?: () => Promise<void>): Promise<void> {
    this.#idle.clear();
    this.#amid = this.backgroundTasks || this.#settling.pending;
    this.#untold = false;
    this.#settling.clear();
    this.#turnId = turn.id;
    this.#outputSeen = false;
    this.#stoppedBy = null;
    this.#rebuilt = false;
    const starting = this.#starting = new AbortController();
    this.#deadline = { deadline };
    const late = setTimeout(() => starting.abort(), Math.max(0, deadline - Date.now()));
    try {
      for (;;) {
        try {
          if (branch) await unlessGivenUp(branch(), starting.signal);
          branch = undefined;
          return await this.#run(turn, userItem);
        } catch (error) {
          // Cut meanwhile, as the Host closed.
          if (this.#turnId !== turn.id) throw error;
          if (this.#stoppedBy) {
            this.#turnEnded({ type: 'turnEnded', status: 'interrupted', failure: null, usage: null, durationMs: null });
            // What went may still reach its session, which must not do it beside the next turn.
            this.#abandon();
            return;
          }
          if (starting.signal.aborted || (error as { code?: unknown }).code !== 'gone') {
            this.#turnId = null;
            if (starting.signal.aborted) this.#abandon();
            throw error;
          }
        }
      }
    } finally {
      clearTimeout(late);
      this.#starting = null;
      this.#deadline = {};
    }
  }

  async #run(turn: Turn, userItem: Item): Promise<void> {
    await this.#applying;
    if (this.#session && this.#revision !== this.#deps.extensionsRevision() && !this.#sessionTasks) await this.close();
    if (this.#session && this.#deps.compactAt(this.#conversation()) !== this.#compactAt && !this.#sessionTasks) await this.close();
    this.#handed = false;
    await this.#ensureSession(userItem.position);
    await this.#takeSettings(userItem.position);
    const session = this.#session!;
    const thread = this.#deps.store.thread(this.#thread!.id) ?? this.#thread!;
    const conversation = this.#conversation();
    const running = this.#write(tx => transitions.recordTurnRun(tx, turn.id, {
      threadId: thread.id, agent: thread.agent, agentVersion: thread.agentVersion,
      model: session.model ?? conversation.model, effort: conversation.effort, ...(conversation.fast ? { fast: true } : {}),
      permissionMode: conversation.permissionMode, hostVersion: this.#deps.hostVersion
    }));
    const added = await this.#deps.turnContext({ conversation, turn: running, thread, newThread: this.#threadIsNew, ...this.#deadline });
    const context = isCompactCommand(turn.input.text) ? { text: [], attachments: [] } : added;
    if (this.#due() && !this.#stoppedBy) return this.#run(turn, userItem);
    this.#threadIsNew = false;
    if (this.#stoppedBy) return this.#turnEnded({ type: 'turnEnded', status: 'interrupted', failure: null, usage: null, durationMs: null });
    // The Host closed meanwhile: the turn is over, or waits for the next one.
    if (this.#deps.store.turn(turn.id)?.status !== 'running') {
      await this.close();
      throw new HostError('busy', '主机正在关闭');
    }
    this.#handed = true;
    await session.send(forAgent(userItem, turn.input, context, this.#deps.attachmentsFor), this.#starting?.signal);
    if (this.#stoppedBy && this.#turnId === turn.id) void this.interrupt(this.#stoppedBy);
  }

  async #takeSettings(before: number): Promise<void> {
    for (let settings = this.#due(); settings && !this.#stoppedBy; settings = this.#due()) {
      this.#pendingSettings = null;
      if (await this.#update(settings) !== 'restart') continue;
      await this.close();
      await this.#ensureSession(before);
    }
  }

  #due(): AgentSettings | null {
    const { agent, permissionMode } = this.#conversation();
    return agent !== this.#agent || permissionMode === this.#mode ? this.#pendingSettings : { ...this.#pendingSettings, permissionMode };
  }

  /// The native session cannot go on, whatever is sent: the conversation's records stand, so the
  /// same turn runs again, once: in that session where another machine has it, otherwise in a new
  /// session handed them. The turn ends with the first failure
  /// when that cannot be done or the user stopped it meanwhile.
  async #rebuild(failed: Extract<AgentEvent, { type: 'turnEnded' }>): Promise<void> {
    const store = this.#deps.store;
    const turn = store.turn(this.#turnId!);
    const userItem = turn?.userItemId ? store.item(turn.userItemId) : null;
    const agent = this.#agent;
    const kept = this.#thread;
    const model = kept?.model ?? null;
    this.#deps.log('runner.session.rebuild', { conversationId: this.conversationId, agent, error: failed.failure?.message });
    try {
      if (!turn || !userItem || !agent) throw new Error('这一轮没有可以重发的消息');
      this.#responders.clear();
      this.#requestItems.clear();
      const session = this.#session;
      this.#session = null;
      this.#agent = null;
      this.#thread = null;
      await session?.close();
      const elsewhere = kept?.nativeId ? await this.#deps.driver(agent).sessionElsewhere?.(kept.nativeId, kept.state).catch(() => null) : null;
      if (this.#stoppedBy) return this.#turnEnded({ type: 'turnEnded', status: 'interrupted', failure: null, usage: null, durationMs: null });
      if (elsewhere && kept) this.#write(tx => transitions.updateThread(tx, kept.id, { state: elsewhere }));
      else this.#write(tx => {
        transitions.freshThread(tx, this.conversationId, agent, model);
        transitions.appendItem(tx, {
          conversationId: this.conversationId, turnId: turn.id, kind: 'notice', status: 'completed',
          data: { text: 'Agent 的会话无法续接，已按对话记录重新开始', level: 'info' }
        });
      });
      await this.#run(turn, userItem);
    } catch (error) {
      this.#deps.log('runner.session.rebuild.failed', { conversationId: this.conversationId, error: errorText(error) });
      this.#turnEnded(failed);
    }
  }

  async steer(input: TurnInput, userItem: Item, context: string[] = [], deadline = Infinity): Promise<void> {
    if (!this.#session || this.#turnId === null) throw new HostError('invalid', '当前没有正在运行的一轮');
    const steering = new AbortController();
    const late = Number.isFinite(deadline) ? setTimeout(() => steering.abort(), Math.max(0, deadline - Date.now())) : undefined;
    this.#steering.add(steering);
    try {
      await this.#session.steer(forAgent(userItem, input, { text: context, attachments: [] }, this.#deps.attachmentsFor), steering.signal);
    } finally {
      clearTimeout(late);
      this.#steering.delete(steering);
    }
  }

  /// Asks the agent to stop. The turn ends once what it started has, `others` with it, as that may
  /// write files until then. One that does not end the turn in time is closed: the turn ends as
  /// stopped first, so whatever the closing agent reports cannot make it a failure.
  /// `keepOthers`: see `AgentSession.interrupt`.
  async interrupt(by: Sender, others: Promise<unknown> = Promise.resolve(), keepOthers = false): Promise<void> {
    this.#stoppedBy = by;
    for (const waiting of [this.#starting, ...this.#steering]) waiting?.abort();
    const session = this.#session;
    const turnId = this.#turnId;
    if (!session) {
      await others.catch(error => this.#stopFailed(turnId, error, null));
      return;
    }
    // Told to stop again, it still waits for what it did before. Set first: the turn may end as it is asked.
    const before = this.#stopping;
    const stopping = { turnId, source: this.#source, asked: before?.asked ?? Promise.resolve(), held: before?.held ?? [] };
    if (turnId !== null) this.#stopping = stopping;
    const asked = stopping.asked = Promise.all([before?.asked, ...[session.interrupt(keepOthers), others].map(stop => stop.catch(error => this.#stopFailed(turnId, error, session)))]).then(() => {
      if (this.#stopping !== stopping) return;
      this.#stopping = null;
      for (const event of stopping.held) this.#handle(event);
    });
    const began = Date.now();
    await Promise.race([asked, new Promise(resolve => setTimeout(resolve, STOP_GRACE_MS).unref())]);
    if (turnId === null || this.#turnId !== turnId) return;
    setTimeout(() => {
      if (this.#turnId !== turnId) return;
      this.#deps.log('runner.interrupt.forced', { conversationId: this.conversationId, turnId });
      this.#turnEnded({ type: 'turnEnded', status: 'interrupted', failure: null, usage: null, durationMs: null });
      this.#abandon(true);
    }, Math.max(0, STOP_GRACE_MS - (Date.now() - began))).unref();
  }

  /// Closes a session that may still work on what it was given: nothing it says is of a later turn.
  #abandon(working = false): void {
    void this.close(working).catch(error => this.#deps.log('runner.close.failed', { conversationId: this.conversationId, error: errorText(error) }));
    this.#source = null;
    this.#handle({ type: 'ended', error: null });
  }

  #stopFailed(turnId: string | null, error: unknown, session: AgentSession | null): void {
    this.#deps.log('runner.interrupt.failed', { conversationId: this.conversationId, error: errorText(error) });
    if (!leftWork(error) || this.#unended) return;
    this.#unended = session !== null && this.#session === session;
    this.#write(tx => transitions.appendItem(tx, {
      conversationId: this.conversationId, turnId, kind: 'notice', status: 'completed',
      data: { text: '有工作没有停下，可能还在改动文件', level: 'warning' }
    }));
  }

  async update(settings: AgentSettings): Promise<void> {
    if (this.#turnId !== null) {
      this.#pendingSettings = { ...this.#pendingSettings, ...settings };
      if (settings.permissionMode !== undefined) this.permissionNow();
      return;
    }
    const applying = this.#applying.then(async () => { if (this.#session && await this.#update(settings) === 'restart') await this.close(); });
    this.#applying = applying.catch(() => undefined);
    await applying;
  }

  async #update(settings: AgentSettings): Promise<'applied' | 'restart'> {
    const result = await this.#session!.update(settings);
    if (settings.permissionMode !== undefined) this.#mode = settings.permissionMode;
    return result;
  }

  permissionNow(): void {
    if (this.#session?.permissionNow) {
      this.#session.permissionNow(this.#conversation().permissionMode);
      this.#mode = undefined;
    } else if (this.#turnId === null) void this.close().catch(() => undefined);
  }

  responder(itemId: string): ((answer: RequestAnswer) => void) | null {
    return this.#responders.get(itemId) ?? null;
  }

  answered(itemId: string): void {
    this.#responders.delete(itemId);
    for (const [nativeId, id] of this.#requestItems) if (id === itemId) this.#requestItems.delete(nativeId);
  }

  /// `working`: it did not stop in time.
  async close(working = false): Promise<void> {
    this.#idle.clear();
    const session = this.#session;
    // One that cannot say whether it works counts as working until it is closed.
    const tasks = working || this.#unended || Boolean(session?.stopsWhole || (session?.backgroundWork && !session.wakeupsOnly));
    this.#unended = false;
    this.#session = null;
    this.#agent = null;
    this.#thread = null;
    this.#threadPatch = {};
    await this.#closing.close(session, tasks);
    this.#refreshBackground(this.#background);
  }

  async #ensureSession(before: number | null = null): Promise<void> {
    const agent = this.#conversation().agent;
    if (this.#session && this.#agent !== agent) await this.close();
    if (this.#session) return;
    this.#opening ??= this.#open(agent, before).finally(() => { this.#opening = null; });
    await this.#opening;
  }

  async #open(agent: string, before: number | null): Promise<void> {
    const conversation = this.#conversation();
    const driver = this.#deps.driver(agent);
    const previous = this.#deps.store.latestThread(this.conversationId, agent);
    await unlessGivenUp(checkFolderAccess(conversation.cwd), this.#starting?.signal);
    this.#revision = this.#deps.extensionsRevision();
    const additions = await unlessGivenUp(this.#deps.sessionAdditions({
      conversation, agent, thread: previous, before: driver.capabilities.history ? before : null, ...this.#deadline
    }), this.#starting?.signal);
    const history = additions.history ?? null;
    const compactAt = this.#deps.compactAt(conversation);
    // A session that never had a message has no record to go on from.
    const resumed = previous && previous.seenPosition >= 0 ? previous : null;
    let written = false as boolean;
    const seen = (threadId: string) => this.#write(tx => transitions.historySeen(tx, threadId, history!.through));
    const current = this.#conversation();
    if (current.agent === agent) this.#pendingSettings = null;
    const settings = current.agent === agent ? current : conversation;
    // What the session says it keeps while it opens is its own, kept for the record it turns out to
    // have: a new native session gets a record of its own, and one that fails to open leaves none.
    const held = this.#thread;
    this.#thread = null;
    this.#threadPatch = {};
    const source = this.#source = {};
    const opening = driver.open({
      conversationId: this.conversationId,
      nativeId: resumed?.nativeId ?? null,
      state: resumed?.state ?? null,
      cwd: conversation.cwd,
      model: settings.model,
      effort: settings.effort,
      fast: settings.fast === true,
      permissionMode: settings.permissionMode,
      ...(compactAt ? { compactAt } : {}),
      instructions: additions.instructions ?? null,
      mcpServers: additions.mcpServers ?? [],
      attachmentDirectory: this.#deps.attachmentDirectory,
      ...(this.#starting ? { signal: this.#starting.signal } : {}),
      ...(history ? { history: history.entries } : {})
    }, event => {
      if (event.type === 'historyWritten') written = true;
      else if (this.#stopping?.source === source && (event.type === 'turnEnded' || this.#stopping.held.length)) this.#stopping.held.push(event);
      else if (this.#source === source) this.#handle(event);
      else this.#late(event);
    });
    const session = await opening.catch(error => {
      // What was written stays in the native session: the next try must not write it again.
      if (written && previous?.nativeId) seen(previous.id);
      this.#thread = held;
      this.#threadPatch = {};
      throw error;
    });
    // An agent that cannot resume starts a new native session; it backs the conversation from now on.
    let thread = previous;
    if (!thread || session.nativeId !== thread.nativeId) {
      thread = this.#write(tx => transitions.openThread(tx, {
        conversationId: this.conversationId, agent, nativeId: session.nativeId, model: session.model ?? conversation.model
      }));
      this.#threadIsNew = true;
    }
    this.#session = session;
    this.#agent = agent;
    this.#thread = thread;
    this.#compactAt = compactAt;
    this.#mode = settings.permissionMode;
    this.#saveThread({});
    if (written) seen(thread.id);
  }

  /// From a session closed or given up on: how a step it had begun ended, and nothing for a later turn.
  #late(event: AgentEvent): void {
    if (event.type !== 'item' || event.status === 'running' || !this.#deps.store.itemByNativeId(this.conversationId, event.nativeId)) return;
    this.#write(tx => transitions.recordItem(tx, this.conversationId, null, event, true));
  }

  #handle(event: AgentEvent): void {
    try {
      switch (event.type) {
        case 'item':
          this.#output();
          if (typeof event.data.text === 'string') this.#text.drop(event.nativeId);
          {
            const item = this.#write(tx => transitions.recordItem(tx, this.conversationId, this.#turnId, event));
            if (event.inlineMedia?.length) this.#deps.onInlineMedia(item, event.inlineMedia);
          }
          return;
        case 'delta': return this.#delta(event.nativeId, event.kind, event.text);
        case 'request': {
          const item = this.#write(tx => transitions.openRequest(tx, this.conversationId, this.#turnId, event.data));
          this.#responders.set(item.id, event.respond);
          this.#requestItems.set(event.nativeId, item.id);
          this.#deps.onRequestOpened(item);
          return;
        }
        case 'requestCancelled': {
          const itemId = this.#requestItems.get(event.nativeId);
          if (!itemId) return;
          this.answered(itemId);
          this.#write(tx => transitions.resolveRequest(tx, itemId, 'cancelled'));
          return;
        }
        case 'turnEnded': return this.#turnEnded(event);
        case 'turnStarted': return this.#agentStarted();
        case 'info': return this.#info(event);
        case 'state': return this.#saveThread({ state: event.state });
        case 'messageRead': {
          const thread = this.#thread;
          if (thread) this.#write(tx => transitions.messageRead(tx, thread.id, event.messageId, event.read));
          return;
        }
        case 'ended':
          this.#session = null;
          this.#agent = null;
          this.#settling.clear();
          if (event.restarted && !this.#unsent) this.#cut(event.error ?? '');
          this.#write(tx => {
            transitions.endLeftRunning(tx, this.conversationId);
            transitions.recordAgentStatus(tx, this.conversationId, null, null);
          });
          this.#refreshBackground(this.#background);
          if (event.error) this.#deps.log('runner.session.ended', { conversationId: this.conversationId, error: event.error });
          return;
      }
    } catch (error) {
      this.#deps.log('runner.event.failed', {
        conversationId: this.conversationId, event: event.type, error: errorText(error)
      });
    }
  }

  #cut(message: string): void {
    this.#text.flush();
    this.#deps.onCut({ conversationId: this.conversationId, message, requests: [...this.#responders.keys()] });
    if (this.#turnId !== null) this.#lastTurnId = this.#turnId;
    this.#turnId = null;
    this.#stopping = null;
    this.#pendingSettings = null;
    this.#responders.clear();
    this.#requestItems.clear();
  }

  #output(): void {
    if (this.#outputSeen || this.#turnId === null) return;
    this.#outputSeen = true;
    const turnId = this.#turnId;
    this.#write(tx => transitions.markFirstOutput(tx, turnId));
  }

  #delta(nativeId: string, kind: 'assistant' | 'reasoning', text: string): void {
    this.#output();
    this.#text.add(nativeId, text, () => this.#write(tx => transitions.streamItem(tx, this.conversationId, this.#turnId, nativeId, kind)));
  }

  #agentStarted(): void {
    if (this.#turnId !== null || !this.#thread) return;
    this.#idle.clear();
    this.#amid = false;
    this.#untold = false;
    this.#settling.clear();
    const thread = this.#thread;
    const turn = this.#write(tx => transitions.beginAgentTurn(tx, this.conversationId, {
      threadId: thread.id, agent: thread.agent, model: this.#session?.model ?? thread.model
    }));
    this.#turnId = turn.id;
    this.#outputSeen = false;
    this.#stoppedBy = null;
  }

  #turnEnded(event: Extract<AgentEvent, { type: 'turnEnded' }>): void {
    this.#text.flush();
    if (event.failure?.class === 'session' && !this.#rebuilt && this.#turnId !== null) {
      this.#rebuilt = true;
      void this.#rebuild(event);
      return;
    }
    const turnId = this.#turnId;
    this.#turnId = null;
    this.#responders.clear();
    this.#requestItems.clear();
    // Over without its session saying so, which is closed then.
    const held = this.#stopping?.held ?? [];
    this.#stopping = null;
    for (const said of held) if (said.type === 'state') this.#handle(said); else this.#late(said);
    if (!turnId || this.#deps.store.turn(turnId)?.status !== 'running') return;
    const turn = this.#write(tx => transitions.endTurn(tx, turnId, {
      status: event.status, failure: event.failure, usage: event.usage, durationMs: event.durationMs,
      nativeTurnId: event.nativeTurnId ?? null, stoppedBy: event.status === 'interrupted' ? this.#stoppedBy : null,
      background: this.#background, unsent: event.status !== 'completed' && this.#unsent
    }));
    this.#lastTurnId = turnId;
    const pending = this.#pendingSettings;
    this.#pendingSettings = null;
    if (pending) {
      void this.update(pending).catch(error => this.#deps.log('runner.settings.failed', { conversationId: this.conversationId, settings: pending, error: errorText(error) }));
    }
    this.#scheduleIdleClose();
    if (this.#amid && !this.backgroundTasks) {
      this.#untold = true;
      this.#settle();
    }
    this.#deps.onTurnEnded(turn);
  }

  #refreshBackground(background: BackgroundWork): void {
    const before = this.#deps.store.conversation(this.conversationId)?.continues;
    this.#write(tx => transitions.refreshContinuation(tx, this.conversationId, background));
    const after = this.#deps.store.conversation(this.conversationId);
    const untold = this.#untold;
    this.#untold = false;
    if ((before === 'background' || untold) && after && after.continues !== 'background') this.#deps.onBackgroundEnded(after);
  }

  #info(event: Extract<AgentEvent, { type: 'info' }>): void {
    const titled = event.title ? this.#deps.store.conversation(this.conversationId) : null;
    if (titled) this.#deps.onAgentTitled(titled, event.title!);
    if (event.version || event.model) {
      this.#saveThread({ ...(event.version ? { agentVersion: event.version } : {}), ...(event.model ? { model: event.model } : {}) });
    }
    const turnId = this.#turnId;
    if (turnId && event.usage) this.#deps.onUsage(this.conversationId, turnId, event.usage);
    if (turnId && (event.model || event.version)) {
      this.#write(tx => transitions.recordTurnRun(tx, turnId, {
        ...(event.model ? { model: event.model } : {}), ...(event.version ? { agentVersion: event.version } : {})
      }));
    }
    // Measured against where the session compacts, so the ring is full when it does.
    const context = event.context && this.#compactAt ? { ...event.context, maxTokens: Math.min(event.context.maxTokens, this.#compactAt) } : event.context;
    if (context) this.#write(tx => transitions.recordContext(tx, this.conversationId, context, this.#turnId ?? this.#lastTurnId));
    const status = event.status;
    if (status) this.#write(tx => transitions.recordAgentStatus(tx, this.conversationId, status.key, status.text));
    if (event.background === false && this.#turnId === null && !this.#settling.pending) this.#settle();
    const conversation = this.#conversation();
    if (event.permissionMode) this.#mode = event.permissionMode;
    if (event.permissionMode && event.permissionMode !== conversation.permissionMode) {
      this.#write(tx => transitions.updateConversation(tx, this.conversationId, { permissionMode: event.permissionMode }));
      this.#deps.onAgentMode(this.conversationId);
    }
  }

  #saveThread(patch: Partial<Pick<Thread, 'agentVersion' | 'model' | 'state'>>): void {
    this.#threadPatch = { ...this.#threadPatch, ...patch };
    const thread = this.#thread;
    if (!thread || !Object.keys(this.#threadPatch).length) return;
    const pending = this.#threadPatch;
    this.#threadPatch = {};
    this.#thread = this.#write(tx => transitions.updateThread(tx, thread.id, pending));
  }

  #conversation(): Conversation {
    const conversation = this.#deps.store.conversation(this.conversationId);
    if (!conversation) throw new HostError('not_found', '对话不存在');
    return conversation;
  }

  #write<T>(body: (tx: Writer) => T): T {
    return this.#deps.store.write(body);
  }

  #scheduleIdleClose(): void {
    this.#idle.set(IDLE_CLOSE_MS, () => {
      if (this.busy) return;
      if (this.backgroundWork) this.#scheduleIdleClose();
      else void this.close();
    });
  }

  #settle(): void {
    this.#settling.set(BACKGROUND_SETTLE_MS, () => {
      if (this.#turnId === null) this.#refreshBackground(this.#background);
    });
  }
}
