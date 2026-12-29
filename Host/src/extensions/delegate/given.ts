import type { HostApi } from '../../contracts/extensions.ts';
import type { Conversation, Sender, Turn } from '../../contracts/records.ts';
import { HostError, WorkLeft } from '../../contracts/errors.ts';
import { byStart, isTask, lastStarted } from './tasks.ts';

const TASK_END_MS = 5_000;

export type StopTask = (id: string, which?: () => Turn | null, stop?: (when: () => boolean) => Promise<void>) => Promise<void>;

/// The work turns gave to tasks, ended as those turns are stopped or gone back on.
export class GivenWork {
  #host: HostApi;
  #stopTask: StopTask;
  /// Messages on their way to tasks, by the turn that sends them.
  #sending = new Map<Promise<unknown>, string>();
  #stopped = new Set<string>();

  constructor(host: HostApi, stopTask: StopTask) {
    this.#host = host;
    this.#stopTask = stopTask;
  }

  /// Sends a task its message, for the turn that asks for it: not any more once that was stopped.
  async send<T>(turnId: string | undefined, send: () => Promise<T>): Promise<T> {
    if (!turnId) return send();
    if (this.#stopped.has(turnId)) throw new HostError('busy', '这一轮已经停止');
    const sending = send();
    this.#sending.set(sending, turnId);
    return sending.finally(() => this.#sending.delete(sending));
  }

  /// Ends what still runs of it, and waits for that; what the user asked of a task, and what other
  /// turns gave out, goes on.
  async end(parent: Conversation, turns: Turn[]): Promise<void> {
    const ids = new Set(turns.map(turn => turn.id));
    for (const id of ids) this.#stopped.add(id);
    for (;;) {
      const sending = [...this.#sending].flatMap(([sent, turnId]) => ids.has(turnId) ? [sent] : []);
      const ended = await Promise.allSettled(this.#host.read.children(parent.id).filter(isTask).map(child => this.#endIn(child, turns)));
      for (const result of ended) if (result.status === 'rejected') throw result.reason;
      if (!sending.length) return;
      await Promise.race([Promise.allSettled(sending), new Promise(resolve => setTimeout(resolve, 50))]);
    }
  }

  async #endIn(child: Conversation, turns: Turn[]): Promise<void> {
    const host = this.#host;
    const given = () => givenTurns(host, child, turns);
    const ours = (turn: Turn | null) => turn && given().some(({ id }) => id === turn.id) ? turn : null;
    const running = () => ours(host.read.runningTurn(child.id));
    const inBackground = () => !host.read.runningTurn(child.id) && host.read.requireConversation(child.id).continues === 'background'
      ? ours(lastStarted(host, child.id)) : null;
    // They would run once the user goes on there.
    const withdrawn = given().filter(turn => turn.status === 'queued').map(turn => host.removeQueued(turn.id).catch(() => undefined));
    const stopped = await Promise.allSettled([running() ? this.#stopTask(child.id, running, when => host.interrupt(child.id, { when, turnOnly: true })) : null]);
    await Promise.all(withdrawn);
    // A task that has answered may have left work, and given out what still runs.
    const over = given().filter(turn => turn.startedAt);
    const end = (when?: () => boolean) => host.endWork(child.id, over, when);
    const left = await Promise.allSettled(over.length ? [this.end(child, over), inBackground() ? this.#stopTask(child.id, inBackground, end) : end()] : []);
    for (const result of [...stopped, ...left]) if (result.status === 'rejected') throw result.reason;
    const deadline = Date.now() + TASK_END_MS;
    while (running()) {
      if (Date.now() > deadline) throw new WorkLeft(`task ${child.id} still works`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

/// A task's turns that these turns of its parent asked for, and those that went on from them by
/// themselves. One the user wrote into is the user's, and so is what goes on from it.
function givenTurns(host: HostApi, child: Conversation, by: Turn[]): Turn[] {
  const asked = (turn: Turn) => turn.from.kind === 'agent' && !turn.from.machine && turn.from.conversationId === child.parentId
    && by.some(({ startedAt, completedAt }) => startedAt && turn.createdAt >= startedAt && (!completedAt || turn.createdAt <= completedAt));
  const given = new Map<string, Turn>();
  // Begun by what a task of its own came to, which one of these turns gave out.
  const tells = ({ from, createdAt }: Turn) => {
    const teller = from.kind === 'agent' && !from.machine && from.conversationId !== child.id ? host.read.conversation(from.conversationId) : null;
    if (teller?.parentId !== child.id || !isTask(teller)) return false;
    const told = byStart(host.read.conversationTurns(teller.id)).findLast(({ startedAt }) => startedAt && startedAt <= createdAt);
    return Boolean(told) && givenTurns(host, teller, [...given.values()]).some(({ id }) => id === told!.id);
  };
  let before = '';
  for (const turn of byStart(host.read.conversationTurns(child.id))) {
    if (turn.status === 'cancelled' || turn.reverted) continue;
    const goesOn = given.has(turn.continuesTurn ?? before) && (Boolean(turn.continuesTurn) || byItself(turn, child)) || tells(turn);
    const users = turn.from.kind === 'user'
      || host.read.turnItems(turn.id, 'user').some(item => (item.data.from as Sender | undefined)?.kind === 'user');
    if (!users && (asked(turn) || goesOn)) given.set(turn.id, turn);
    if (turn.status !== 'queued') before = turn.id;
  }
  return [...given.values()];
}

function byItself({ from }: Turn, child: Conversation): boolean {
  return from.kind === 'extension' || (from.kind === 'agent' && !from.machine && from.conversationId === child.id);
}
