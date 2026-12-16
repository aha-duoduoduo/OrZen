import {
  isCompactCommand,
  type AgentDriver, type AgentEvent, type AgentSession, type AgentSettings, type InlineMedia, type StoredAttachment
} from '../contracts/agents.ts';
import type { Log, SessionAdditions, SessionOpenContext, TurnStartContext } from '../contracts/extensions.ts';
import type { AttachmentRef, Conversation, Item, ModelUsage, RequestAnswer, Sender, Thread, Turn, TurnInput } from '../contracts/records.ts';
import type { Store } from '../store/store.ts';
import type { Writer } from '../store/writer.ts';
import { checkFolderAccess } from './folder-access.ts';
import * as transitions from './transitions/index.ts';
import type { BackgroundWork, CutConversation, CutState } from './transitions/index.ts';
import { errorText, HostError, unlessGivenUp } from '../contracts/errors.ts';
import { forAgent } from './sent-files.ts';

const FLUSH_INTERVAL_MS = 400;
const IDLE_CLOSE_MS = 30 * 60_000;
/// How long an agent has to end its turn after being asked to stop, before the Host closes it.
const STOP_GRACE_MS = 15_000;
/// Claude Code begins a turn of its own a moment after its work in the background ends (1.5
/// seconds when measured); until then the conversation still goes on with that work.
const BACKGROUND_SETTLE_MS = 15_000;

export interface TextDelta {
  conversationId: string;
  itemId: string;
  /// Length of the item's text before this delta; a client whose copy differs waits for the next
  /// stored version instead.
  offset: number;
  text: string;
}

export interface RunnerDependencies {
  store: Store;
  driver(agent: string): AgentDriver;
  hostVersion: string;
  attachmentDirectory: string;
  sessionAdditions(context: SessionOpenContext): Promise<SessionAdditions>;
  /// Where the conversation's agent is to compact (`compactionPoint`); null for its own settings.
  compactAt(conversation: Conversation): number | null;
  /// Counts changes to the extensions loaded, whose tools and instructions a session takes when it opens.
  extensionsRevision(): number;
  turnContext(context: TurnStartContext): Promise<{ text: string[]; attachments: AttachmentRef[] }>;
  attachmentsFor(input: TurnInput): StoredAttachment[];
  onDelta(delta: TextDelta): void;
  onTurnEnded(turn: Turn): void;
  onBackgroundEnded(conversation: Conversation): void;
  /// The machine running the agent restarted: ends what went on here as this Host's restart does.
  onCut(cut: CutConversation): void;
  onAgentTitled(conversation: Conversation, title: string): void;
  /// The agent changed the conversation's permission mode by itself.
  onAgentMode(conversationId: string): void;
  onUsage(conversationId: string, turnId: string, usage: ModelUsage[]): void;
  onRequestOpened(item: Item): void;
  onInlineMedia(item: Item, media: InlineMedia[]): void;
  log: Log;
}

interface StreamBuffer {
  itemId: string;
  text: string;
  timer: NodeJS.Timeout | null;
}

/// Runs one conversation's turns in an agent session and hands what the agent reports to the
/// state transitions. The session belongs to the conversation's current agent; when the agent
/// changes, the next turn opens that agent's session.
export class ConversationRunner {
  readonly conversationId: string;
  #deps: RunnerDependencies;
  #session: AgentSession | null = null;
  #agent: string | null = null;
  #thread: Thread | null = null;
  #threadIsNew = false;
  #threadPatch: Partial<Pick<Thread, 'agentVersion' | 'model' | 'state'>> = {};
  #opening: Promise<void> | null = null;
  /// The extensions' revision the open session took its tools and instructions from.
  #revision = 0;
  /// Where the open session was told to compact; null for the agent's own settings.
  #compactAt: number | null = null;
  /// The permission mode the open session is in; undefined where that is not known.
  #mode: string | null | undefined;
  #turnId: string | null = null;
  #lastTurnId: string | null = null;
  #outputSeen = false;
  #stoppedBy: Sender | null = null;
  /// The turn's message is on its way to the agent; aborted when the turn is stopped meanwhile.
  #starting: AbortController | null = null;
  #deadline: { deadline?: number } = {};
  #steering = new Set<AbortController>();
  /// The message was given to the session, which has yet to say it took it.
  #handed = false;
  /// A stop that also ends what the agent has in the background, by closing it once the turn ends.
  #closeAfterTurn = false;
  /// This turn already moved to a new native session, after its own could not go on.
  #rebuilt = false;
  #responders = new Map<string, (answer: RequestAnswer) => void>();
  #requestItems = new Map<string, string>();
  #buffers = new Map<string, StreamBuffer>();
  #idleTimer: NodeJS.Timeout | null = null;
  #settleTimer: NodeJS.Timeout | null = null;
  /// The turn began while the agent had work in the background: another question in between.
  #amid = false;
  /// Such a turn ended and the work had ended with it. The agent heard of that in the turn, or is
  /// about to begin one of its own for it: until then extensions are not told that it ended.
  #untold = false;
  /// Settings changed while a turn runs, for the next turn.
  #pendingSettings: AgentSettings | null = null;
  /// Settings currently applying to the idle session; the next turn waits for this.
  #applying: Promise<void> = Promise.resolve();

  constructor(conversationId: string, dependencies: RunnerDependencies) {
    this.conversationId = conversationId;
    this.#deps = dependencies;
  }

  get busy(): boolean {
    return this.#turnId !== null || this.#responders.size > 0;
  }

  /// A message is on its way to the agent, which may be on a machine that is away: what the user
  /// does meanwhile does not wait for it.
  get sending(): boolean {
    return this.#turnId !== null && (this.#starting !== null || this.#steering.size > 0);
  }

  /// How its turn stands, should it be cut now.
  get cutState(): CutState {
    return { stoppedBy: this.#stoppedBy, ...(this.#unsent ? { unsent: true } : {}), ...(this.#unsent && !this.#handed ? { waiting: true } : {}) };
  }

  get #unsent(): boolean {
    return this.#starting !== null && !this.#outputSeen;
  }

  get backgroundWork(): boolean {
    return Boolean(this.#session?.backgroundWork);
  }

  /// What the session has going on without the user, for the conversation's record.
  get #background(): BackgroundWork {
    if (!this.#session?.backgroundWork) return null;
    return this.#session.wakeupsOnly ? 'wakeup' : 'background';
  }

  /// Whether something the agent runs in the background, not just a wake-up, would end with it.
  get backgroundTasks(): boolean {
    return this.#background === 'background';
  }

  get canSteer(): boolean {
    return this.#turnId !== null && Boolean(this.#session?.canSteer);
  }

  /// Opens or resumes the agent's session and sends the turn's message; again, as it is, when the
  /// machine running the agent restarted before it had the message. One that cannot be given by
  /// `deadline` is given up, and not sent later. `branch` makes the native session it goes on in,
  /// for the first turn of a fork answered before that.
  async start(turn: Turn, userItem: Item, deadline: number, branch?: () => Promise<void>): Promise<void> {
    this.#clearIdle();
    this.#amid = this.backgroundTasks || this.#settleTimer !== null;
    this.#untold = false;
    this.#clearSettle();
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
            void this.close().catch(() => undefined);
            return;
          }
          if (starting.signal.aborted || (error as { code?: unknown }).code !== 'gone') {
            this.#turnId = null;
            if (starting.signal.aborted) void this.close().catch(() => undefined);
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
    // Extensions changed since the session opened (an update took them on without a restart):
    // it opens again, resuming its native session, so the agent has their tools and
    // instructions as they are now; not while it has work going on in the background.
    if (this.#session && this.#revision !== this.#deps.extensionsRevision() && !this.backgroundTasks) await this.close();
    // So does one told to compact elsewhere than the conversation now says: the agents take it
    // only as a session opens.
    if (this.#session && this.#deps.compactAt(this.#conversation()) !== this.#compactAt && !this.backgroundTasks) await this.close();
    this.#handed = false;
    await this.#ensureSession(userItem.position);
    await this.#takeSettings(userItem.position);
    const session = this.#session!;
    // The stored thread knows what earlier turns of this session have seen.
    const thread = this.#deps.store.thread(this.#thread!.id) ?? this.#thread!;
    const conversation = this.#conversation();
    const running = this.#write(tx => transitions.recordTurnRun(tx, turn.id, {
      threadId: thread.id, agent: thread.agent, agentVersion: thread.agentVersion,
      model: session.model ?? conversation.model, effort: conversation.effort, ...(conversation.fast ? { fast: true } : {}),
      permissionMode: conversation.permissionMode, hostVersion: this.#deps.hostVersion
    }));
    const added = await this.#deps.turnContext({ conversation, turn: running, thread, newThread: this.#threadIsNew, ...this.#deadline });
    // The compaction command goes alone: words ahead of it would make it a message.
    const context = isCompactCommand(turn.input.text) ? { text: [], attachments: [] } : added;
    // Changed while the extensions were asked: another session, perhaps, which starts again.
    if (this.#due() && !this.#stoppedBy) return this.#run(turn, userItem);
    this.#threadIsNew = false;
    // Stopped while its session opened, or while it was opened again: the message does not go.
    if (this.#stoppedBy) return this.#turnEnded({ type: 'turnEnded', status: 'interrupted', failure: null, usage: null, durationMs: null });
    // The Host closed meanwhile: the turn is over, or waits for the next one.
    if (this.#deps.store.turn(turn.id)?.status !== 'running') {
      await this.close();
      throw new HostError('busy', '主机正在关闭');
    }
    this.#handed = true;
    await session.send(forAgent(userItem, turn.input, context, this.#deps.attachmentsFor), this.#starting?.signal);
    // Stopped while it went: the session had nothing to stop when asked.
    if (this.#stoppedBy && this.#turnId === turn.id) void this.interrupt(this.#stoppedBy, this.#closeAfterTurn);
  }

  /// Settings changed while the session opened, which it opened without: they hold for the message
  /// it is about to be given, or it would work in a mode the user had just taken from it.
  async #takeSettings(before: number): Promise<void> {
    for (let settings = this.#due(); settings && !this.#stoppedBy; settings = this.#due()) {
      this.#pendingSettings = null;
      if (await this.#update(settings) !== 'restart') continue;
      await this.close();
      await this.#ensureSession(before);
    }
  }

  /// Those, and the conversation's permission mode where the session is in another one. Moved to
  /// another agent as this one started, the conversation has that agent's mode, for its next turn.
  #due(): AgentSettings | null {
    const { agent, permissionMode } = this.#conversation();
    return agent !== this.#agent || permissionMode === this.#mode ? this.#pendingSettings : { ...this.#pendingSettings, permissionMode };
  }

  /// The native session cannot go on, whatever is sent: the conversation's records stand, so the
  /// same turn runs again in a new session handed them, once. The turn ends with the first failure
  /// when that cannot be done or the user stopped it meanwhile.
  async #rebuild(failed: Extract<AgentEvent, { type: 'turnEnded' }>): Promise<void> {
    const store = this.#deps.store;
    const turn = store.turn(this.#turnId!);
    const userItem = turn?.userItemId ? store.item(turn.userItemId) : null;
    const agent = this.#agent;
    const model = this.#thread?.model ?? null;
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
      if (this.#stoppedBy) return this.#turnEnded({ type: 'turnEnded', status: 'interrupted', failure: null, usage: null, durationMs: null });
      this.#write(tx => {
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

  /// Asks the agent to stop. One that does not end the turn in time is closed: the turn ends as
  /// stopped first, so whatever the closing agent reports cannot make it a failure.
  async interrupt(by: Sender, closeAfter = false): Promise<void> {
    this.#stoppedBy = by;
    this.#closeAfterTurn = closeAfter && this.#turnId !== null;
    for (const waiting of [this.#starting, ...this.#steering]) waiting?.abort();
    const session = this.#session;
    const turnId = this.#turnId;
    // None open, as while it opens again: the turn ends before its message goes (`#run`).
    if (!session) return;
    const asked = session.interrupt().catch(error => {
      this.#deps.log('runner.interrupt.failed', { conversationId: this.conversationId, error: errorText(error) });
    });
    const began = Date.now();
    await Promise.race([asked, new Promise(resolve => setTimeout(resolve, STOP_GRACE_MS).unref())]);
    if (turnId === null || this.#turnId !== turnId) return;
    // One grace in all, however long asking took of it.
    setTimeout(() => {
      if (this.#turnId !== turnId) return;
      this.#deps.log('runner.interrupt.forced', { conversationId: this.conversationId, turnId });
      this.#turnEnded({ type: 'turnEnded', status: 'interrupted', failure: null, usage: null, durationMs: null });
      void this.close();
    }, Math.max(0, STOP_GRACE_MS - (Date.now() - began))).unref();
  }

  /// Applies settings to the live session. Settings the agent takes only at start close the
  /// session, at once or when the running turn ends, and the next turn resumes with them.
  /// A change while a turn runs is for the next turn: it applies once this one ends.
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

  /// The session takes on the conversation's permission mode: at once where it can, a running turn
  /// included; else it closes when idle, and the next turn starts in it.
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

  async close(): Promise<void> {
    this.#clearIdle();
    const session = this.#session;
    this.#session = null;
    this.#agent = null;
    this.#thread = null;
    await session?.close();
    // What it had in the background ended with it, whether or not it says so.
    this.#refreshBackground(null);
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
    // As they are by now: they may have changed while the extensions were asked.
    const current = this.#conversation();
    if (current.agent === agent) this.#pendingSettings = null;
    const settings = current.agent === agent ? current : conversation;
    const opening = driver.open({
      conversationId: this.conversationId,
      // A fresh session a rewind or fork left has no native session yet.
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
      else this.#handle(event);
    });
    const session = await opening.catch(error => {
      // What was written stays in the native session: the next try must not write it again.
      if (written && previous?.nativeId) seen(previous.id);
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

  #handle(event: AgentEvent): void {
    try {
      switch (event.type) {
        case 'item':
          this.#output();
          if (typeof event.data.text === 'string') this.#dropBuffer(event.nativeId);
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
          this.#clearSettle();
          if (event.restarted && !this.#unsent) this.#cut(event.error ?? '');
          this.#write(tx => {
            transitions.endLeftRunning(tx, this.conversationId);
            transitions.recordAgentStatus(tx, this.conversationId, null, null);
          });
          // What it did in the background ended with it.
          this.#refreshBackground(null);
          if (event.error) this.#deps.log('runner.session.ended', { conversationId: this.conversationId, error: event.error });
          return;
      }
    } catch (error) {
      this.#deps.log('runner.event.failed', {
        conversationId: this.conversationId, event: event.type, error: errorText(error)
      });
    }
  }

  /// The machine running the agent restarted, and its turn and background work went with it.
  #cut(message: string): void {
    this.#flushBuffers();
    this.#deps.onCut({ conversationId: this.conversationId, message, requests: [...this.#responders.keys()] });
    if (this.#turnId !== null) this.#lastTurnId = this.#turnId;
    this.#turnId = null;
    this.#pendingSettings = null;
    this.#closeAfterTurn = false;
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
    let buffer = this.#buffers.get(nativeId);
    if (!buffer) {
      const item = this.#write(tx => transitions.streamItem(tx, this.conversationId, this.#turnId, nativeId, kind));
      buffer = { itemId: item.id, text: typeof item.data.text === 'string' ? item.data.text : '', timer: null };
      this.#buffers.set(nativeId, buffer);
    }
    const offset = buffer.text.length;
    buffer.text += text;
    this.#deps.onDelta({ conversationId: this.conversationId, itemId: buffer.itemId, offset, text });
    buffer.timer ??= setTimeout(() => this.#flush(nativeId), FLUSH_INTERVAL_MS);
  }

  #flush(nativeId: string): void {
    const buffer = this.#buffers.get(nativeId);
    if (!buffer) return;
    buffer.timer = null;
    this.#write(tx => transitions.saveStreamedText(tx, this.conversationId, nativeId, buffer.text));
  }

  #dropBuffer(nativeId: string): void {
    const buffer = this.#buffers.get(nativeId);
    if (buffer?.timer) clearTimeout(buffer.timer);
    this.#buffers.delete(nativeId);
  }

  #agentStarted(): void {
    if (this.#turnId !== null || !this.#thread) return;
    this.#clearIdle();
    this.#amid = false;
    this.#untold = false;
    this.#clearSettle();
    const thread = this.#thread;
    const turn = this.#write(tx => transitions.beginAgentTurn(tx, this.conversationId, {
      threadId: thread.id, agent: thread.agent, model: this.#session?.model ?? thread.model
    }));
    this.#turnId = turn.id;
    this.#outputSeen = false;
    this.#stoppedBy = null;
  }

  #flushBuffers(): void {
    for (const nativeId of [...this.#buffers.keys()]) {
      this.#flush(nativeId);
      this.#dropBuffer(nativeId);
    }
  }

  #turnEnded(event: Extract<AgentEvent, { type: 'turnEnded' }>): void {
    this.#flushBuffers();
    if (event.failure?.class === 'session' && !this.#rebuilt && this.#turnId !== null) {
      this.#rebuilt = true;
      void this.#rebuild(event);
      return;
    }
    const turnId = this.#turnId;
    this.#turnId = null;
    this.#responders.clear();
    this.#requestItems.clear();
    // The Host may have ended the turn already, when it stopped.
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
    if (this.#closeAfterTurn) {
      this.#closeAfterTurn = false;
      void this.close().catch(() => undefined);
    }
  }

  /// The conversation goes on with what is left in the background; extensions hear when what would
  /// finish by itself ended with no turn to say so.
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
    // The model an agent reports once a turn runs is the one that ran it.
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
    // The work the agent left in the background is done: it goes on no more if no turn of its own
    // begins for it.
    if (event.background === false && this.#turnId === null && !this.#settleTimer) this.#settle();
    // The agent changed its own mode (Claude Code entering plan mode): the conversation shows it.
    // Adapters report a mode only when it changes.
    const conversation = this.#conversation();
    if (event.permissionMode) this.#mode = event.permissionMode;
    if (event.permissionMode && event.permissionMode !== conversation.permissionMode) {
      this.#write(tx => transitions.updateConversation(tx, this.conversationId, { permissionMode: event.permissionMode }));
      this.#deps.onAgentMode(this.conversationId);
    }
  }

  /// What the agent says about its native session; kept until the session's thread is known.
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
    this.#clearIdle();
    this.#idleTimer = setTimeout(() => {
      if (this.busy) return;
      // Closing the agent would end what it does in the background; it is looked at again later.
      if (this.backgroundWork) this.#scheduleIdleClose();
      else void this.close();
    }, IDLE_CLOSE_MS);
    this.#idleTimer.unref();
  }

  #clearIdle(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
  }

  #settle(): void {
    this.#clearSettle();
    this.#settleTimer = setTimeout(() => {
      this.#settleTimer = null;
      if (this.#turnId === null) this.#refreshBackground(this.#background);
    }, BACKGROUND_SETTLE_MS);
    this.#settleTimer.unref();
  }

  #clearSettle(): void {
    if (this.#settleTimer) clearTimeout(this.#settleTimer);
    this.#settleTimer = null;
  }
}
