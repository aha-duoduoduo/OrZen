import type { Conversation, Turn } from '../contracts/records.ts';
import type { Store } from '../store/store.ts';
import type { Writer } from '../store/writer.ts';
import type { HostEventEmitter } from './service.ts';

const OWNER = 'host';
const KEY = 'cutTurns';

/// The turns a restart cut, and those whose work in the background it cut, each until a turn goes
/// on from it, which then answers for it, or until nothing will: then the extensions are told
/// (`turnAbandoned`, `backgroundEnded`), so whoever waits for it does not wait for ever. Whether
/// something will is the turn's own task (`Task.continuesTurn`), not any other of the conversation.
/// Kept over restarts: a Host that closes tells nobody, the next one does.
export class CutTurns {
  #store: Store;
  #events: HostEventEmitter;

  constructor(store: Store, events: HostEventEmitter) {
    this.#store = store;
    this.#events = events;
  }

  add(tx: Writer, turnIds: string[]): void {
    if (turnIds.length) tx.setState(OWNER, '', KEY, [...new Set([...this.#waiting(), ...turnIds])]);
  }

  #waiting(): string[] {
    return this.#store.state<string[]>(OWNER, '', KEY) ?? [];
  }

  /// Looks at them again: after a cut, when a task that was to go on ended, and as conversations go.
  /// `leaving` are about to be deleted.
  settle(leaving: string[] = []): void {
    for (const id of this.#waiting()) {
      const turn = this.#store.turn(id);
      const conversation = turn && this.#store.conversation(turn.conversationId);
      const gone = conversation && (conversation.archivedAt !== null || leaving.includes(conversation.id));
      if (conversation && !gone && this.#store.openTasks(conversation.id).some(task => task.continuesTurn === id)) continue;
      // One it told of can come back here by what it does.
      if (!this.#waiting().includes(id)) continue;
      this.#store.write(tx => tx.setState(OWNER, '', KEY, this.#waiting().filter(entry => entry !== id)));
      if (conversation && !this.#taken(turn)) this.#tell(conversation, turn);
    }
  }

  #taken(turn: Turn): boolean {
    return this.#store.conversationTurns(turn.conversationId).some(entry => entry.continuesTurn === turn.id && entry.status !== 'cancelled');
  }

  #tell(conversation: Conversation, turn: Turn): void {
    if (turn.status === 'failed') this.#events.emit('turnAbandoned', conversation, turn);
    else this.#events.emit('backgroundEnded', conversation);
  }
}
