import { randomUUID } from 'node:crypto';
import type { HostApi } from '../../contracts/extensions.ts';
import { heirOf } from './answers.ts';

// What a turn has for another conversation besides its answer (a task done, a release with nothing
// left, words for the user): kept until the turn ends and sent as one message, with the answer when
// that conversation waits for one. Each message is a turn of the other's, which reads its whole
// context again; one task done was three of them (2026-12-12). Kept in the extension's state until
// it is in the other conversation, so a restart or a send that fails loses nothing.

export type Word = string | { cwd: string; release: string };

/// `awaited`: only for one that still waits for it, so not once it is archived.
interface Entry { id: string; to: string; text: Word; awaited?: true }

const HELD = 'held';

export class Held {
  #host: HostApi;
  /// Entries on their way now, so nothing else sends them too.
  #giving = new Set<string>();

  #releaseDone: (cwd: string, release: string) => string | null;

  constructor(host: HostApi, releaseDone: (cwd: string, release: string) => string | null) {
    this.#host = host;
    this.#releaseDone = releaseDone;
  }

  add(from: string, to: string, text: Word, awaited = false): void {
    this.#save(from, [...this.#all(from), { id: randomUUID(), to, text, ...(awaited ? { awaited: true } : {}) }]);
  }

  recipients(from: string): string[] {
    return [...new Set(this.#all(from).filter(entry => !this.#giving.has(entry.id)).map(entry => entry.to))];
  }

  /// Sends with `send` what is kept for `to`, none perhaps; it stays kept when that fails.
  async give<T>(from: string, to: string, send: (texts: string[]) => Promise<T>): Promise<T> {
    const entries = this.#all(from).filter(entry => entry.to === to && !this.#giving.has(entry.id));
    const ids = new Set(entries.map(entry => entry.id));
    for (const id of ids) this.#giving.add(id);
    try {
      const texts = entries.filter(entry => !entry.awaited || !this.#host.read.conversation(to)?.archivedAt)
        .map(({ text }) => (typeof text === 'string' ? text : this.#releaseDone(text.cwd, text.release)));
      const sent = await send([...new Set(texts.filter(text => text !== null))]);
      if (ids.size) this.#save(from, this.#all(from).filter(entry => !ids.has(entry.id)));
      return sent;
    } finally {
      for (const id of ids) this.#giving.delete(id);
    }
  }

  #all(from: string): Entry[] {
    return (this.#host.state.get<Entry[]>(HELD, from) ?? []).map(entry => ({ ...entry, to: heirOf(this.#host, entry.to) }));
  }

  #save(from: string, entries: Entry[]): void {
    this.#host.state.set(HELD, entries.length ? entries : null, from);
  }
}
