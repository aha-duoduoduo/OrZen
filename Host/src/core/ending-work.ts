import { sessionAgent, type AgentDriver } from '../contracts/agents.ts';
import { errorText, HostError, unlessGivenUp, WorkLeft } from '../contracts/errors.ts';
import type { EndWorkContext, Log } from '../contracts/extensions.ts';
import type { Conversation, Sender, Thread, Turn } from '../contracts/records.ts';
import type { Store } from '../store/store.ts';
import type { ConversationRunner } from './runner.ts';

const END_WORK_MS = 10_000;
const CLOSE_MS = 15_000;
const STILL_WORKS = '有工作没有停下，可能还在改动文件。请稍后再试';
const NOT_BACK = '还有工作没有停下，没有回退，也没有还原文件。请稍后再试';

export interface EndingWorkOptions {
  store: Store;
  agents: Map<string, AgentDriver>;
  commands: { stop(conversationId: string, begun?: (at: number) => boolean): Promise<void> };
  endOthers(context: EndWorkContext): Promise<void>;
  log: Log;
}

/// Ends what a conversation left running, as a turn is stopped and before it goes back.
export class EndingWork {
  #options: EndingWorkOptions;

  constructor(options: EndingWorkOptions) {
    this.#options = options;
  }

  /// What a stopped turn started outside its agent's session: commands a borrowed agent runs here, one
  /// that goes to the background as it is told to stop too, and what it handed to others.
  async ofTurn(conversation: Conversation, turn: Turn): Promise<void> {
    const { store, commands, endOthers } = this.#options;
    const since = turn.startedAt ? Date.parse(turn.startedAt) : Infinity;
    // The next may begin meanwhile, where the turn's own agent is away.
    const until = () => Date.parse(store.turn(turn.id)?.completedAt ?? '') || Infinity;
    const end = () => commands.stop(conversation.id, at => at >= since && at <= until());
    // Its calls are given up first, as the agent is told to stop.
    await Promise.resolve();
    const ended = await Promise.allSettled([end(), endOthers({ conversation, turns: [turn] })]);
    await end();
    for (const result of ended) if (result.status === 'rejected') throw result.reason;
  }

  /// All a subagent left running, once `turn`, being stopped, is over, and `others`, what that turn
  /// started outside its session. It may not show (`ofTurns`).
  async whole(conversationId: string, turn: Turn | null, runner: ConversationRunner | undefined, others: Promise<void>): Promise<void> {
    const { store } = this.#options;
    const deadline = Date.now() + 2 * CLOSE_MS;
    while (turn && store.turn(turn.id)?.status === 'running') {
      if (Date.now() > deadline) throw new HostError('busy', STILL_WORKS);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await this.all(conversationId, runner, Boolean(runner?.backgroundTasks || runner?.session?.stopsWhole));
    this.#check(conversationId, await Promise.allSettled([others]), STILL_WORKS);
  }

  /// All a conversation left running, no turn of its running, and `others` with it; `close`: with its
  /// session. It fails when that was not seen to end.
  async all(conversationId: string, runner: ConversationRunner | undefined, close: boolean, message = STILL_WORKS, others: Promise<unknown>[] = []): Promise<void> {
    const { commands } = this.#options;
    this.#check(conversationId, await Promise.allSettled([commands.stop(conversationId), ...others, ...this.#ofThreads(conversationId)]), message);
    // Its session goes only then: until it does, the agent says what has ended, to the next try too.
    const over = !runner || await this.#over(runner, close);
    // A borrowed agent could start one until its session was closed.
    this.#check(conversationId, await Promise.allSettled([commands.stop(conversationId)]), message);
    if (!over) throw new HostError('busy', message);
  }

  /// Before a conversation goes back: with what the turns gone back on handed to others.
  async before(conversation: Conversation, from: Turn, runner: ConversationRunner | undefined): Promise<void> {
    const turns = this.#options.store.conversationTurns(conversation.id).filter(turn => turn.position >= from.position && !turn.reverted);
    await this.all(conversation.id, runner, true, NOT_BACK, [this.#options.endOthers({ conversation, turns })]);
  }

  /// As `all`, for a conversation that goes: what did not end is noted alone.
  async leaving(conversationId: string, runner: ConversationRunner | undefined): Promise<void> {
    const { commands } = this.#options;
    const ended = await Promise.allSettled([commands.stop(conversationId), ...this.#ofThreads(conversationId)]);
    await runner?.close().catch(() => undefined);
    ended.push(...await Promise.allSettled([commands.stop(conversationId)]));
    for (const result of ended) if (result.status === 'rejected') this.#failed(conversationId, result.reason);
  }

  /// What these turns left running, now that they are over, and nothing of the conversation's others.
  /// It may not show: a session of Codex does not tell of a command in the background (0.180.0).
  async ofTurns(conversationId: string, turns: Turn[], runner: ConversationRunner | undefined): Promise<void> {
    const { store, commands } = this.#options;
    const ids = new Set(turns.map(turn => turn.id));
    // By when they ran: one that waited in the queue may run after a later one.
    const started = store.conversationTurns(conversationId).filter(turn => turn.startedAt && turn.status !== 'cancelled')
      .sort((one, other) => one.startedAt!.localeCompare(other.startedAt!));
    // What begins between two turns is the first one's.
    const begun = (at: number) => ids.has(started.findLast(turn => Date.parse(turn.startedAt!) <= at)?.id ?? '');
    const byThread = Map.groupBy(turns.filter(turn => turn.threadId && turn.nativeTurnId), turn => turn.threadId!);
    const [byTurn, ...ended] = await Promise.allSettled([
      Promise.all([...byThread].map(([threadId, own]) => this.#ofThread(store.thread(threadId), own.map(turn => turn.nativeTurnId!)))),
      commands.stop(conversationId, begun), runner?.session?.endBackground?.(begun)
    ]);
    for (const result of [byTurn, ...ended]) if (result.status === 'rejected') throw result.reason;
    if (runner) await this.#closeFor(conversationId, turns, started.filter(turn => !ids.has(turn.id)), runner, byTurn.status === 'fulfilled' && byTurn.value.includes('away'));
    // A borrowed agent could start one until it was told, or its session closed.
    await commands.stop(conversationId, begun);
  }

  /// Closes a session that can end what `turns` left in no other way, unless that ends what `others` did.
  async #closeFor(conversationId: string, turns: Turn[], others: Turn[], runner: ConversationRunner, away: boolean): Promise<void> {
    const { session } = runner;
    // Codex and Claude Code end each on its own, where they can be told to.
    const each = !away && (Boolean(session?.endBackground) || await this.#endsByTurn(turns.at(-1)!));
    const works = Boolean(session?.backgroundWork && !session.wakeupsOnly);
    const running = this.#options.store.runningTurn(conversationId) !== null;
    // One that cannot say whether it works is closed, though not over what the user asked of it. One
    // away could come back and go on here. Else a turn that was stopped has ended its own.
    const mixed = session?.stopsWhole ? running || others.some(turn => this.#users(turn))
      : away && session ? running || (works && others.length > 0)
      : !each && works && others.length > 0 && (runner.workLeft || turns.some(turn => turn.status !== 'interrupted'));
    if (mixed) throw new WorkLeft('what these turns left cannot be told from the rest');
    const close = Boolean(session && (session.stopsWhole || away)) || (!others.length && (runner.workLeft || (!each && works)));
    if (!await this.#over(runner, close)) throw new WorkLeft('a session did not end its work');
  }

  /// Whether the user asked for some of its work.
  usersToo(conversationId: string): boolean {
    return this.#options.store.conversationTurns(conversationId).some(turn => turn.startedAt && this.#users(turn));
  }

  #users(turn: Turn): boolean {
    return turn.from.kind === 'user'
      || this.#options.store.turnItems(turn.id, 'user').some(item => (item.data.from as Sender | undefined)?.kind === 'user');
  }

  /// Whether no session of it works any more, its open one closed first with `close`.
  async #over(runner: ConversationRunner, close: boolean): Promise<boolean> {
    const over = (close ? runner.close() : Promise.resolve()).then(() => runner.workOver());
    return unlessGivenUp(over, AbortSignal.timeout(CLOSE_MS)).catch(error => {
      this.#failed(runner.conversationId, error);
      return false;
    });
  }

  async #endsByTurn(turn: Turn): Promise<boolean> {
    return Boolean((await this.#driver(turn.threadId ? this.#options.store.thread(turn.threadId) : null))?.endWork);
  }

  #ofThreads(conversationId: string): Promise<void | 'away'>[] {
    return this.#options.store.conversationThreads(conversationId).map(thread => this.#ofThread(thread));
  }

  async #ofThread(thread: Thread | null, turns?: string[]): Promise<void | 'away'> {
    const ending = (await this.#driver(thread))?.endWork?.(thread!.nativeId!, turns);
    if (ending) return unlessGivenUp(ending, AbortSignal.timeout(END_WORK_MS));
  }

  /// On the machine its session is on; where that cannot be told, all that may have it are asked.
  async #driver(thread: Thread | null): Promise<AgentDriver | null> {
    const agent = thread && this.#options.agents.get(thread.agent);
    if (!agent?.endWork || !thread?.nativeId) return null;
    return sessionAgent(agent, thread.state, thread.nativeId).catch(() => agent);
  }

  #check(conversationId: string, ended: PromiseSettledResult<unknown>[], message: string): void {
    const failures = ended.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []);
    for (const error of failures) this.#failed(conversationId, error);
    if (failures.length) throw new HostError('busy', message);
  }

  #failed(conversationId: string, error: unknown): void {
    this.#options.log('work.end.failed', { conversationId, error: errorText(error) });
  }
}
