import type { AgentSession } from '../contracts/agents.ts';
import { leftWork } from '../contracts/errors.ts';

/// The sessions a conversation closes. What they had running is under way until each is closed: it
/// may write files until then. One whose work was not seen to end is kept, and closed again with the
/// next.
export class ClosingSessions {
  #left = new Set<AgentSession>();
  #working = 0;
  #ended: Promise<unknown> = Promise.resolve();
  #onLeft: (error: unknown) => void;

  constructor(onLeft: (error: unknown) => void) {
    this.#onLeft = onLeft;
  }

  get underWay(): boolean {
    return this.#working > 0 || this.workLeft;
  }

  get workLeft(): boolean {
    return this.#left.size > 0;
  }

  /// Once none being closed has work any more.
  get ended(): Promise<unknown> {
    return this.#ended;
  }

  async close(session: AgentSession | null, working: boolean): Promise<void> {
    const sessions = [...this.#left, ...(session ? [session] : [])];
    if (!sessions.length) return;
    if (working) this.#working += 1;
    const closing = Promise.all(sessions.map(one => this.#close(one))).finally(() => { if (working) this.#working -= 1; });
    if (working) this.#ended = Promise.allSettled([this.#ended, closing]);
    await closing;
  }

  async #close(session: AgentSession): Promise<void> {
    try {
      await session.close();
      this.#left.delete(session);
    } catch (error) {
      if (!leftWork(error)) throw error;
      this.#left.add(session);
      this.#onLeft(error);
    }
  }
}
