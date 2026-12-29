import type { EventEmitter } from 'node:events';
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AgentDriver, AgentSettings, StoredAttachment } from '../contracts/agents.ts';
import type {
  ConversationExport, ExtensionItem, HostEvents, Log, NewConversation, SendInput, SendResult, SessionAdditions, SessionOpenContext, EndWorkContext, StopOptions, TurnStartContext
} from '../contracts/extensions.ts';
import type {
  AttachmentRef, Conversation, Item, MediaRef, NotificationSetting, Origin, RequestAnswer, RequestData, Sender, Turn, TurnInput, MachineRequest } from '../contracts/records.ts';
import type { Store } from '../store/store.ts';
import type { Writer } from '../store/writer.ts';
import { KeyedMutex } from '../contracts/keyed-mutex.ts';
import { ConversationRunner, type TextDelta } from './runner.ts';
import { ConversationBranches } from './branching.ts';
import { ConversationRequests } from './requests.ts';
import { worktreeRepository } from './repository.ts';
import { renameModels } from './renamed-models.ts';
import { ConversationPlaces, DeletingSessions, type MoveResult } from './sessions.ts';
import { EndingWork } from './ending-work.ts';
import * as transitions from './transitions/index.ts';
import { errorText, HostError } from '../contracts/errors.ts';
import { restoreErrorTitles, titleFrom } from './titles.ts';
import { CutTurns } from './cut-turns.ts';
import { compactionPoint, idleCompactAfter } from './compaction.ts';

const MAX_NESTING = 8;
const MAX_TEXT_LENGTH = 120_000;
/// Where a conversation may be set to compact: Claude Code takes a window of 100,000 at least,
/// some 33,000 above where it compacts.
const MIN_COMPACT_AT = 70_000;
const MAX_COMPACT_AT = 2_000_000;

/// How long a message has to reach its agent, which may be on a machine that is away, before its
/// turn fails: the apps give the user their words back after a minute (`HostConnection.call`), and
/// one that went later than that would be done twice.
const HAND_OVER_MS = 45_000;
const REQUEUED = 'requeued';

export type HostEventEmitter = EventEmitter<HostEvents & { delta: [TextDelta] }>;

export interface SendParams extends SendInput {
  from: Sender;
  origin?: Origin;
  ext?: Record<string, unknown>;
  /// Asked as it goes in, in order with what else happens to the conversation: whether it still is
  /// to. Such a message is not queued, where that could change: its sender comes back with it.
  stands?(): boolean;
  /// Asked when the agent could not be given it: whether it is sent again later, so that this
  /// attempt leaves nothing in the conversation.
  again?(): boolean;
}

export interface RewindResult {
  reverted: string[];
  sent: SendResult | null;
}

export interface ConversationPatch {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  read?: boolean;
  agent?: string;
  /// The agent the settings with it were chosen for: refused when the conversation has another.
  forAgent?: string;
  model?: string | null;
  effort?: string | null;
  fast?: boolean;
  permissionMode?: string | null;
  compactAt?: number | null;
  notifications?: NotificationSetting | 'default';
}

export interface ServiceOptions {
  defaultPermission?: (agent: string) => string | null;
  defaultModel?: (agent: string) => Promise<string | null>;
  compactAt?: (agent: string) => number | null;
  coordinatorCompactAt?: (agent: string) => number | null;
  store: Store;
  agents: Map<string, AgentDriver>;
  hostVersion: string;
  attachmentDirectory: string;
  attachments: ConstructorParameters<typeof ConversationBranches>[0]['attachments'];
  chatRoot: string;
  hooks: {
    sessionAdditions(context: SessionOpenContext): Promise<SessionAdditions>;
    revision(): number;
    turnContext(context: TurnStartContext): Promise<{ text: string[]; attachments: AttachmentRef[] }>;
    coordinates(conversation: Conversation): boolean;
    endWork(context: EndWorkContext): Promise<void>;
  };
  events: HostEventEmitter;
  log: Log;
  commands: { underWay(conversationId: string): boolean; stop(conversationId: string, begun?: (at: number) => boolean): Promise<void> };
}

export class ConversationService {
  #options: ServiceOptions;
  #store: Store;
  #runners = new Map<string, ConversationRunner>();
  /// Requests being handled, by id: a retry that comes meanwhile waits for the same answer.
  #sending = new Map<string, Promise<SendResult>>();
  #mutex = new KeyedMutex();
  #places: ConversationPlaces;
  #cutTurns: CutTurns;
  #stopping = false;
  #requests: ConversationRequests;
  #branches: ConversationBranches;
  #ending: EndingWork;

  constructor(options: ServiceOptions) {
    this.#options = options;
    this.#store = options.store;
    this.#cutTurns = new CutTurns(options.store, options.events);
    const { store, agents, log, events, chatRoot } = options;
    this.#requests = new ConversationRequests({
      store, events, log, runner: id => this.#runners.get(id), send: params => this.send(params),
      takesReason: request => {
        const agent = (request.turnId ? store.turn(request.turnId)?.agent : null) ?? store.conversation(request.conversationId)?.agent;
        return Boolean(agent && agents.get(agent)?.capabilities.declineReason);
      }
    });
    this.#ending = new EndingWork({ store, agents, commands: options.commands, endOthers: context => options.hooks.endWork(context), log });
    const deleting = new DeletingSessions();
    this.#branches = new ConversationBranches({ store, agents, deleting, log, events, chatRoot, attachments: options.attachments, defaultPermission: options.defaultPermission });
    this.#places = new ConversationPlaces({
      store, agents, deleting, log, events, chatRoot,
      lock: (conversationId, body) => this.#mutex.run(conversationId, body),
      release: ids => this.#stop(ids), busy: id => this.#busy(id), dropAsks: ids => this.#requests.drop(ids),
      leaving: ids => this.#cutTurns.settle(ids)
    });
  }

  started(): void {
    restoreErrorTitles(this.#store, body => this.#write(body));
    this.recover();
    this.#options.events.emit('recovered');
    const waiting = this.#store.state<string[]>('host', '', REQUEUED) ?? [];
    if (waiting.length) this.#write(tx => tx.setState('host', '', REQUEUED, null));
    for (const id of waiting) void this.#mutex.run(id, () => this.#startNext(id));
  }

  recover(cut?: transitions.CutConversation): void {
    const { ended, background } = this.#write(tx => {
      const unfinished = transitions.endUnfinished(tx, id => this.#runners.get(id)?.cutState ?? {}, cut);
      const { ended, background, quiet, requeued } = unfinished;
      this.#cutTurns.add(tx, [
        ...ended.filter(turn => turn.status === 'failed').map(turn => turn.id), ...background.map(item => item.turnId!), ...quiet.map(turn => turn.id)
      ]);
      if (requeued.length) tx.setState('host', '', REQUEUED, requeued);
      return unfinished;
    });
    for (const turn of ended) this.#turnEnded(turn);
    for (const turnId of new Set(background.map(item => item.turnId!))) {
      const turn = this.#store.turn(turnId);
      const conversation = turn && this.#store.conversation(turn.conversationId);
      if (conversation) this.#options.events.emit('backgroundInterrupted', conversation, turn, background.filter(item => item.turnId === turnId));
    }
    this.settleCut();
  }

  /// Commands of the conversation's own began or ended (`CommandResults`).
  backgroundChanged(conversationId: string): void {
    if (this.#stopping) return;
    if (this.#store.conversation(conversationId)?.continues === 'background') this.#runner(conversationId).backgroundChanged();
    else this.#runners.get(conversationId)?.backgroundChanged();
  }

  settleCut(): void {
    if (!this.#stopping) this.#cutTurns.settle();
  }

  send(params: SendParams): Promise<SendResult> {
    const done = this.#store.receipt<SendResult>(params.requestId);
    if (done) return Promise.resolve(done);
    const going = this.#sending.get(params.requestId);
    if (going) return going;
    const sending = this.#sendOnce(params);
    if (!params.requestId) return sending;
    this.#sending.set(params.requestId, sending);
    const forget = () => this.#sending.delete(params.requestId);
    sending.then(forget, forget);
    return sending;
  }

  async #sendOnce(params: SendParams): Promise<SendResult> {
    const deadline = Date.now() + HAND_OVER_MS;
    const input = this.#input(params);
    const forked = params.fork ? this.#branches.forkChild(params.fork.conversationId, params.fork.throughTurnId, params.origin ?? { kind: 'user' }) : null;
    const created = forked?.fork ?? (params.conversationId ? null : await this.#create(params, input.text));
    const conversationId = params.conversationId ?? created!.id;
    // Answered early, a start that then fails shows as its turn's failure, as for any turn.
    const result = await new Promise<SendResult>((resolve, reject) => {
      const recorded = (recorded: SendResult) => {
        this.#store.saveReceipt(params.requestId, recorded);
        if (params.answerWhenRecorded) resolve(recorded);
      };
      this.#mutex.run(conversationId, () => this.#send(conversationId, input, params, recorded, deadline, forked?.branch)).then(resolve, reject);
    });
    this.#store.saveReceipt(params.requestId, result);
    return result;
  }

  /// In order with what else happens to the conversation; but a message on its way to an agent on
  /// a machine that is away could hold it for as long: what the user does meanwhile goes ahead.
  #inTurn<T>(conversationId: string, body: () => Promise<T>): Promise<T> {
    return this.#runners.get(conversationId)?.sending ? body() : this.#mutex.run(conversationId, body);
  }

  /// A subagent's conversation stops as a whole, with all it left running, unless `turnOnly`. `when`
  /// is asked as it is about to stop: what ran as the caller looked may be over, and another turn the user's.
  /// Messages sent after it wait until all of a subagent's has ended.
  async interrupt(conversationId: string, by: Sender, { when, turnOnly = false }: StopOptions = {}): Promise<void> {
    const stop = () => {
      if (when && !when()) return null;
      const runner = this.#runners.get(conversationId);
      const running = this.#store.runningTurn(conversationId);
      let others = Promise.resolve();
      let stopped = Promise.resolve();
      if (runner?.busy) {
        if (running) others = this.#ending.ofTurn(this.#require(conversationId), running);
        stopped = runner.interrupt(by, others, turnOnly && this.#ending.usersToo(conversationId));
      } else if (running) this.#turnEnded(this.#write(tx => transitions.endTurn(tx, running.id, { status: 'interrupted', failure: null, stoppedBy: by })));
      others.catch(() => undefined);
      return { stopped, whole: () => this.#ending.whole(conversationId, running, runner, others) };
    };
    const whole = !turnOnly && Boolean(this.#store.conversation(conversationId)?.parentId);
    // Told at once also while a message is on its way, which holds the conversation.
    const sending = this.#runners.get(conversationId)?.sending ? stop() : undefined;
    if (sending === null) return;
    if (sending && !whole) return sending.stopped;
    await this.#mutex.run(conversationId, async () => {
      const stopping = sending ?? stop();
      await stopping?.stopped;
      if (whole) await stopping?.whole();
    });
  }

  async endWork(conversationId: string, turns: Turn[], when?: () => boolean): Promise<void> {
    await this.#inTurn(conversationId, async () => {
      if (!when || when()) await this.#ending.ofTurns(conversationId, turns, this.#runners.get(conversationId));
    });
  }

  /// Whether it has work in the background, or what that came to still to be told.
  backgroundTasks(conversationId: string): boolean {
    return this.#runners.get(conversationId)?.backgroundTasks ?? this.#options.commands.underWay(conversationId);
  }

  respond(itemId: string, answer: RequestAnswer, by: Sender): void {
    this.#requests.respond(itemId, answer, by);
  }

  compactAt(conversation: Conversation): number | null {
    return compactionPoint(conversation, this.#options.agents.get(conversation.agent), this.#options.hooks.coordinates(conversation), {
      regular: agent => this.#options.compactAt?.(agent) ?? null,
      coordinator: agent => this.#options.coordinatorCompactAt?.(agent) ?? null
    });
  }

  /// How long the conversation may sit idle before the Host compacts it (`idleCompactAfter`).
  idleCompactAfter(conversation: Conversation): number | null {
    return idleCompactAfter(conversation, this.#options.agents.get(conversation.agent));
  }

  async update(conversationId: string, patch: ConversationPatch, expectedTitle?: Pick<Conversation, 'title' | 'titleSource'>): Promise<Conversation> {
    return this.#inTurn(conversationId, async () => {
      const conversation = this.#require(conversationId);
      const runner = this.#runners.get(conversationId);
      if (expectedTitle && (conversation.deletedAt || conversation.title !== expectedTitle.title || conversation.titleSource !== expectedTitle.titleSource)) {
        throw new HostError('conflict', '对话已删除或标题已变化，请重新查看');
      }
      if (patch.forAgent !== undefined && patch.forAgent !== conversation.agent) throw new HostError('conflict', '对话已换了 Agent，请重新选择');
      const switching = patch.agent !== undefined && patch.agent !== conversation.agent;
      const reset = patch.model === null || (switching && patch.model === undefined);
      const fallback = reset ? await this.#options.defaultModel?.(patch.agent ?? conversation.agent) ?? null : null;
      if (patch.archived && this.#busy(conversationId)) throw new HostError('busy', '对话正在运行，请先停止');
      if (switching) this.#driver(patch.agent!);
      const time = new Date().toISOString();
      const changes: Partial<Conversation> = {};
      if (patch.title !== undefined) Object.assign(changes, { title: transitions.titleOf(patch.title) || conversation.title, titleSource: 'user' });
      if (patch.pinned !== undefined) changes.pinnedAt = patch.pinned ? time : null;
      if (patch.archived !== undefined) changes.archivedAt = patch.archived ? time : null;
      if (patch.read !== undefined) changes.readAt = patch.read ? conversation.activityAt : null;
      if (patch.notifications !== undefined) {
        if (!['default', 'needs_you', 'off'].includes(patch.notifications)) throw new HostError('invalid', 'notifications 只能是 default、needs_you 或 off');
        changes.notifications = patch.notifications === 'default' ? undefined : patch.notifications;
      }
      // Settings belong to an agent; a new agent starts from its own defaults unless given others.
      if (switching) Object.assign(changes, { agent: patch.agent, model: null, effort: null, fast: undefined, permissionMode: this.#options.defaultPermission?.(patch.agent!) ?? null });
      const settings: AgentSettings = {};
      for (const key of ['model', 'effort', 'permissionMode'] as const) {
        if (patch[key] !== undefined) changes[key] = settings[key] = patch[key];
      }
      if (fallback) changes.model = settings.model = fallback;
      if (switching || patch.permissionMode !== undefined) changes.followsPermission = undefined;
      if (patch.fast !== undefined) changes.fast = (settings.fast = patch.fast === true) || undefined;
      if (patch.compactAt !== undefined) {
        if (patch.compactAt !== null && (!Number.isInteger(patch.compactAt) || (patch.compactAt !== 0 && (patch.compactAt < MIN_COMPACT_AT || patch.compactAt > MAX_COMPACT_AT)))) {
          throw new HostError('invalid', `压缩点要在 ${MIN_COMPACT_AT} 到 ${MAX_COMPACT_AT} 之间，0 表示按 Agent 自己的设置`);
        }
        changes.compactAt = patch.compactAt ?? undefined;
      }
      const updated = this.#write(tx => transitions.updateConversation(tx, conversationId, changes));
      if (updated.permissionMode !== conversation.permissionMode || switching) this.#permissionNow(conversationId);
      if (patch.archived) {
        // Not put away while something of its may still write: that would be seen, and stopped, no more.
        await this.#ending.all(conversationId, runner, true).catch(error => {
          this.#write(tx => transitions.updateConversation(tx, conversationId, { archivedAt: null }));
          throw error;
        });
      } else if (runner && switching && !runner.busy) await runner.close();
      else if (runner && !switching && Object.keys(settings).length) await runner.update(settings);
      if (patch.archived) {
        this.#runners.delete(conversationId);
        this.settleCut();
        this.#options.events.emit('conversationArchived', this.#require(conversationId));
      }
      return updated;
    });
  }

  #permissionNow(conversationId: string): void {
    for (const child of this.#store.children(conversationId)) {
      if (!child.followsPermission) continue;
      this.#runners.get(child.id)?.permissionNow();
      this.#permissionNow(child.id);
    }
  }

  delete(conversationId: string): Promise<void> {
    return this.#places.delete(conversationId);
  }

  move(conversationId: string, cwd: string, expectedCwd?: string): Promise<MoveResult> {
    return this.#places.move(conversationId, cwd, expectedCwd);
  }

  exportConversation(conversationId: string): Promise<ConversationExport> {
    return this.#places.export(conversationId);
  }

  /// `moved`: deletes the exported conversation here, unless something came in since; else it
  /// takes messages again.
  settleExport(conversationId: string, moved: boolean): Promise<void> {
    return this.#places.settleExport(conversationId, moved);
  }

  receiveConversation(exported: ConversationExport, place: { cwd: string; agent: string; from: { machine: string; name: string } }): Promise<Conversation> {
    return this.#places.receive(exported, { ...place, permissionMode: this.#options.defaultPermission?.(place.agent) ?? null });
  }

  deleteProject(cwd: string): Promise<{ deleted: number }> {
    return this.#places.deleteProject(cwd);
  }

  #busy(id: string): boolean {
    return this.#runners.get(id)?.busy === true || this.#store.runningTurn(id) !== null;
  }

  async #stop(ids: string[]): Promise<void> {
    if (ids.some(id => this.#busy(id))) throw new HostError('busy', '对话或它的子代理正在运行，请先停止');
    for (const id of ids) {
      await this.#ending.leaving(id, this.#runners.get(id));
      this.#runners.delete(id);
    }
  }

  /// Goes back to before a turn: it and the turns after it are reverted, and each agent's native
  /// session is branched at the last turn kept. With a message, it is sent next: an edit of the
  /// reverted turn's message.
  /// `first` runs once nothing runs in it, its commands and its agent's background work ended, before
  /// it goes back (files put back with it, which those could write again); when it fails, the
  /// conversation has not gone back.
  /// Answered once the message's turn is recorded, as a message starting a conversation is: the
  /// agent opening its session took Antigravity 2 to 5 seconds (2026-12-04). A start that then
  /// fails shows as its turn's failure.
  rewind(conversationId: string, turnId: string, by: Sender, message?: { text: string; attachmentIds?: string[] }, first?: () => Promise<void>): Promise<RewindResult> {
    return new Promise<RewindResult>((resolve, reject) => {
      this.#mutex.run(conversationId, async () => {
        const conversation = this.#require(conversationId);
        const target = this.#store.turn(turnId);
        if (!target || target.conversationId !== conversationId) throw new HostError('not_found', '轮次不存在');
        if (target.reverted) throw new HostError('invalid', '这一轮已经回退');
        if (this.#busy(conversationId)) throw new HostError('busy', '对话正在运行，请先停止');
        const params: SendParams | null = message
          ? { requestId: '', from: by, text: message.text, ...(message.attachmentIds ? { attachmentIds: message.attachmentIds } : {}) }
          : null;
        const input = params ? this.#input(params) : null;
        await this.#ending.before(conversation, target, this.#runners.get(conversationId));
        this.#runners.delete(conversationId);
        await first?.();
        const reverted = (await this.#branches.revert(conversation, target, by)).map(turn => turn.id);
        const sent = input && params ? await this.#send(conversationId, input, params, result => resolve({ reverted, sent: result })) : null;
        return { reverted, sent };
      }).then(resolve, reject);
    });
  }

  fork(conversationId: string, throughTurnId: string, title?: string): Promise<Conversation> {
    return this.#branches.fork(conversationId, throughTurnId, title);
  }

  /// A native session becomes a conversation that continues it, unless one already holds it.
  importSession(agent: string, nativeId: string, chatRoots: string[], cwd?: string, archived = false, chatFolders: string[] = [], repair = false, signal?: AbortSignal, existing = false): Promise<Conversation> {
    return this.#branches.importSession(agent, nativeId, chatRoots, cwd, archived, chatFolders, repair, signal, existing);
  }

  ask(conversationId: string | null, data: RequestData, signal?: AbortSignal): Promise<RequestAnswer | null> {
    return this.#requests.ask(conversationId, data, signal);
  }

  machineRequests(): MachineRequest[] {
    return this.#requests.machineRequests();
  }

  async createConversation(create: NewConversation, title: string, origin: Origin): Promise<Conversation> {
    const created = await this.#create({ requestId: '', from: { kind: 'extension', name: '' }, text: '', create, origin }, title);
    return this.#write(tx => transitions.updateConversation(tx, created.id, { titleSource: 'user' }));
  }

  setGeneratedTitle(conversationId: string, title: string, replacing = false): boolean {
    const conversation = this.#store.conversation(conversationId);
    const cleaned = transitions.titleOf(title);
    if (!conversation || (conversation.titleSource === 'user' && !replacing) || !cleaned) return false;
    this.#write(tx => transitions.updateConversation(tx, conversationId, { title: cleaned, titleSource: 'generated' }));
    return true;
  }

  renameModels(agent: string, names: Record<string, string>): { conversations: number; turns: number } {
    return renameModels(this.#store, body => this.#write(body), agent, names);
  }

  setExtensionData(conversationId: string, name: string, value: unknown): Conversation {
    return this.#write(tx => transitions.setConversationExt(tx, conversationId, name, value));
  }

  putExtensionItem(name: string, item: ExtensionItem): Item {
    if (!item.kind.startsWith(`x.${name}.`)) throw new Error(`扩展 ${name} 的条目种类必须以 x.${name}. 开头`);
    if (!this.#store.conversation(item.conversationId)) throw new HostError('not_found', '对话不存在');
    return this.#write(tx => {
      const recorded = transitions.recordItem(tx, item.conversationId, item.turnId ?? null, {
        nativeId: `${name}:${item.key}`, kind: item.kind as `x.${string}`, status: item.status, data: item.data
      });
      if (recorded.data.awaiting === true && recorded.status !== 'running') transitions.refreshContinuation(tx, item.conversationId);
      return recorded;
    });
  }

  changeRunningTurn(conversationId: string, change: (tx: Writer, turnId: string) => Turn): Turn | null {
    const running = this.#store.runningTurn(conversationId);
    return running && this.#write(tx => change(tx, running.id));
  }

  alertTurn(conversationId: string, reason: string): Turn | null {
    return this.changeRunningTurn(conversationId, (tx, turnId) => transitions.alertTurn(tx, turnId, reason));
  }

  setItemMedia(itemId: string, media: MediaRef[]): Item {
    return this.#write(tx => transitions.setItemMedia(tx, itemId, media));
  }

  changeTurn(change: (tx: Writer) => Turn): Turn {
    return this.#write(change);
  }

  async removeQueued(turnId: string): Promise<void> {
    const turn = this.#store.turn(turnId);
    if (!turn) return;
    await this.#mutex.run(turn.conversationId, async () => { this.#write(tx => transitions.cancelQueued(tx, turnId)); });
  }

  async resumeQueue(conversationId: string): Promise<void> {
    await this.#mutex.run(conversationId, async () => {
      this.#write(tx => transitions.holdQueue(tx, conversationId, false));
      if (!this.#runners.get(conversationId)?.busy) await this.#startNext(conversationId);
    });
  }

  /// Running turns end as interrupted by the restart before their agents stop, so what continues
  /// after a restart sees them as such rather than as agents that failed.
  /// Ends every agent, and starts none from here on: what is queued stays queued.
  async shutdown(): Promise<void> {
    this.#stopping = true;
    this.#requests.drop(null);
    this.recover();
    await Promise.all([...this.#runners.values()].map(runner => runner.close().catch(() => undefined)));
    this.#runners.clear();
  }

  #byOthers(turn: Turn): boolean {
    const from = turn.from;
    if (from.kind === 'extension') return true;
    if (from.kind !== 'agent' || from.machine) return from.kind === 'agent';
    return from.conversationId !== turn.conversationId && this.#store.conversation(from.conversationId)?.parentId !== turn.conversationId;
  }

  async #send(conversationId: string, input: TurnInput, params: SendParams, recorded?: (result: SendResult) => void, deadline?: number, branch?: () => Promise<void>): Promise<SendResult> {
    if (this.#stopping) throw new HostError('busy', '主机正在关闭');
    const conversation = this.#require(conversationId);
    if (this.#places.leaving(conversationId)) throw new HostError('busy', '这个对话正在移到别的主机，移好后在那台主机上接着发');
    if (params.stands && !params.stands()) throw new HostError('conflict', '这条消息不用再发了');
    if (params.from.kind === 'user' && input.text.trim()) this.#write(tx => transitions.answerWithMessage(tx, conversationId, input.text, params.from));
    const runner = this.#runner(conversation.id);
    if (conversation.archivedAt) this.#write(tx => transitions.updateConversation(tx, conversationId, { archivedAt: null }));
    const delivery = params.delivery ?? 'auto';
    if (runner.busy) {
      const steer = delivery === 'steer' || (delivery === 'auto' && runner.canSteer);
      if (steer && !runner.canSteer) throw new HostError('unsupported', '这个 Agent 不支持在运行中插话');
      const running = this.#store.runningTurn(conversationId);
      if (steer && running) {
        const item = this.#write(tx => transitions.steerTurn(tx, running, input, params.from, params.ext));
        const context = params.from.kind === 'user' && this.#byOthers(running) ? [...(params.context ?? []), TAKEN_OVER] : params.context;
        const failure = await runner.steer(input, item, context, deadline).then(() => null, (error: unknown) => ({ error }));
        if (!failure) return { conversationId, turnId: running.id, delivery: 'steered' };
        this.#write(tx => transitions.withdrawSteered(tx, item));
        if (this.#stopping || this.#store.turn(running.id)?.failure?.class !== 'host_restart') throw failure.error;
      }
      if (params.stands) throw new HostError('busy', '对话正在运行');
      const queued = this.#write(tx => {
        const turn = transitions.queueTurn(tx, conversationId, input, params.from, params.ext, { continuesTurn: params.continuesTurn, quiet: params.quiet, answersSender: params.answersSender });
        if (!runner.busy) transitions.holdQueue(tx, conversationId, true);
        return turn;
      });
      return { conversationId, turnId: queued.id, delivery: 'queued' };
    }
    const turn = this.#write(tx => transitions.queueTurn(tx, conversationId, input, params.from, params.ext, { continuesTurn: params.continuesTurn, quiet: params.quiet, answersSender: params.answersSender }));
    const result: SendResult = { conversationId, turnId: turn.id, delivery: 'started' };
    await this.#start(runner, turn.id, 'started', () => recorded?.(result), deadline, branch, params.again);
    return result;
  }

  async #start(runner: ConversationRunner, turnId: string, delivery: 'started' | 'queued', recorded?: () => void, deadline = Date.now() + HAND_OVER_MS, branch?: () => Promise<void>, again?: () => boolean): Promise<void> {
    const { turn, userItem } = this.#write(tx => transitions.startTurn(tx, turnId, delivery));
    recorded?.();
    try {
      await runner.start(turn, userItem, deadline, branch);
    } catch (error) {
      const message = errorText(error);
      this.#options.log('turn.start.failed', { conversationId: turn.conversationId, error: message });
      const cut = this.#store.turn(turn.id);
      if (cut?.status === 'cancelled') throw error;
      if (cut && cut.status !== 'running') return;
      if (cut && again?.()) {
        this.#write(tx => transitions.withdrawTurn(tx, cut));
        void this.#mutex.run(turn.conversationId, () => this.#startNext(turn.conversationId));
        throw error;
      }
      const ended = this.#write(tx => transitions.endTurn(tx, turn.id, { status: 'failed', failure: { class: 'unknown', message }, unsent: true }));
      this.#turnEnded(ended);
      this.#goOn(ended);
      throw error;
    }
  }

  async #startNext(conversationId: string): Promise<void> {
    if (this.#stopping) return;
    const conversation = this.#store.conversation(conversationId);
    if (!conversation || conversation.queueHeld || conversation.archivedAt) return;
    const next = this.#store.nextQueued(conversationId);
    if (next) await this.#start(this.#runner(conversationId), next.id, 'queued').catch(() => undefined);
  }

  #runner(conversationId: string): ConversationRunner {
    let runner = this.#runners.get(conversationId);
    if (runner) return runner;
    const { store, hostVersion, attachmentDirectory, hooks, events, log } = this.#options;
    runner = new ConversationRunner(conversationId, {
      store, hostVersion, attachmentDirectory, log,
      driver: agent => this.#driver(agent),
      sessionAdditions: context => hooks.sessionAdditions(context),
      compactAt: conversation => this.compactAt(conversation),
      extensionsRevision: () => hooks.revision(),
      turnContext: context => hooks.turnContext(context),
      attachmentsFor: input => this.#stored(input.attachments),
      onDelta: delta => events.emit('delta', delta), onUsage: (...used) => events.emit('turnUsage', ...used),
      onRequestOpened: item => this.#requests.opened(item),
      onCut: cut => this.recover(cut),
      onInlineMedia: (item, media) => events.emit('inlineMedia', item, media),
      onBackgroundEnded: conversation => { if (!this.#stopping) events.emit('backgroundEnded', conversation); }, // Closing, `recovered` tells.
      commandsUnderWay: id => this.#options.commands.underWay(id),
      onAgentMode: id => this.#permissionNow(id),
      onAgentTitled: (conversation, title) => events.emit('agentTitled', conversation, title),
      onTurnEnded: turn => {
        this.#turnEnded(turn);
        this.#goOn(turn);
      }
    });
    this.#runners.set(conversationId, runner);
    return runner;
  }

  /// After a turn ends, also one that could not start, the next queued one starts. A stopped
  /// turn, or one the agent cannot go on with for now, holds the queue until the user resumes it
  /// or sends again; one cut as the machine running its agent restarted, until it is taken up again.
  #goOn(turn: Turn): void {
    const { conversationId } = turn;
    const hold = turn.status === 'interrupted' || ['usage_limit', 'auth', 'model', 'host_restart'].includes(turn.failure?.class ?? '');
    if (hold) {
      if (this.#store.nextQueued(conversationId)) this.#write(tx => transitions.holdQueue(tx, conversationId, true));
      return;
    }
    void this.#mutex.run(conversationId, () => this.#startNext(conversationId));
  }

  #turnEnded(turn: Turn): void {
    const conversation = this.#store.conversation(turn.conversationId);
    if (conversation) this.#options.events.emit('turnEnded', conversation, turn);
  }

  async #create(params: SendParams, text: string): Promise<Conversation> {
    const create: NewConversation | null | undefined = params.create;
    if (!create) throw new HostError('invalid', '缺少对话');
    const driver = this.#driver(create.agent);
    if (create.kind === 'project' && !create.cwd) throw new HostError('invalid', '项目对话需要工作目录');
    let cwd: string;
    if (create.cwd) {
      const info = await stat(create.cwd).catch(() => null);
      if (!info?.isDirectory()) throw new HostError('invalid', '工作目录不存在');
      cwd = create.cwd;
    } else {
      cwd = await this.#chatFolder();
    }
    if (create.parentId && !this.#store.conversation(create.parentId)) throw new HostError('not_found', '上层对话不存在');
    if (create.parentId && this.#store.ancestors(create.parentId).length + 1 >= MAX_NESTING) throw new HostError('invalid', `子代理最多 ${MAX_NESTING - 1} 层`);
    const project = create.kind === 'project' ? await worktreeRepository(cwd) : null;
    const model = create.model ?? (create.role === 'aside' ? null : await this.#options.defaultModel?.(driver.id) ?? null);
    return this.#write(tx => transitions.createConversation(tx, {
      title: titleFrom(text), kind: create.kind, cwd, ...(project ? { project } : {}), agent: driver.id,
      model, effort: create.effort ?? null, permissionMode: create.permissionMode ?? this.#options.defaultPermission?.(driver.id) ?? null,
      ...(create.fast ? { fast: true } : {}), ...(create.followsPermission ? { followsPermission: true } : {}),
      parentId: create.parentId ?? null, origin: params.origin ?? { kind: 'user' }
    }));
  }

  async #chatFolder(): Promise<string> {
    const date = new Date().toISOString().slice(0, 10);
    const path = join(this.#options.chatRoot, `${date}-${randomBytes(4).toString('hex')}`);
    await mkdir(join(path, 'outputs'), { recursive: true });
    return path;
  }

  #input(params: SendParams): TurnInput {
    const text = String(params.text ?? '');
    if (text.length > MAX_TEXT_LENGTH) throw new HostError('invalid', '消息太长');
    const attachments: AttachmentRef[] = (params.attachmentIds ?? []).map(id => {
      const attachment = this.#store.attachment(id);
      if (!attachment) throw new HostError('not_found', '附件不存在或已过期');
      return { id: attachment.id, name: attachment.name, mimeType: attachment.mimeType, size: attachment.size };
    });
    if (!text.trim() && !attachments.length) throw new HostError('invalid', '消息为空');
    return { text, attachments };
  }

  #stored(refs: AttachmentRef[]): StoredAttachment[] {
    return refs.flatMap(ref => {
      const attachment = this.#store.attachment(ref.id);
      return attachment ? [{ id: attachment.id, name: attachment.name, mimeType: attachment.mimeType, path: attachment.path }] : [];
    });
  }

  #driver(id: string): AgentDriver {
    const driver = this.#options.agents.get(id);
    if (!driver) throw new HostError('not_found', `没有 ${id} 这个 Agent`);
    return driver;
  }

  #require(conversationId: string): Conversation {
    const conversation = this.#store.conversation(conversationId);
    if (!conversation) throw new HostError('not_found', '对话不存在');
    return conversation;
  }

  #write<T>(body: (tx: Writer) => T): T {
    return this.#store.write(body);
  }
}

const TAKEN_OVER = 'The user wrote this into a turn they did not start: from here the turn is theirs, so write its final answer to them, and they are notified as it ends. A conversation that waits for this turn\'s answer still gets it.';

