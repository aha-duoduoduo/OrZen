import type { Note } from './background-commands.ts';

/// Hands the agent what its background commands have to say without breaking into its work: while
/// it runs, with its next tool result; once it stops, in one message for all that came in, after a
/// moment to gather what ends together. Each a message of its own would come after the agent's
/// answer and have it answer again, once for each. A command killed while the agent works, by the
/// agent as a rule, needs no word unless something else is said.
export class NoteQueue {
  #send: (content: string, summary: string) => void;
  #show: (summary: string) => void;
  #gatherMs: number;
  #busy = false;
  #pending: (Note & { quiet: boolean })[] = [];
  #timer: NodeJS.Timeout | null = null;

  constructor(options: { send(content: string, summary: string): void; show(summary: string): void; gatherMs?: number }) {
    this.#send = options.send;
    this.#show = options.show;
    this.#gatherMs = options.gatherMs ?? 2_000;
  }

  add(note: Note): void {
    this.#pending.push({ ...note, quiet: this.#busy && Boolean(note.killed) });
    if (!this.#busy) this.#later();
  }

  /// The agent began or ended a run.
  running(busy: boolean): void {
    this.#busy = busy;
    if (busy) {
      if (this.#timer) clearTimeout(this.#timer);
      this.#timer = null;
    } else if (this.#pending.some(note => !note.quiet)) this.#later();
    else this.#pending = [];
  }

  /// What to add to a result the agent gets while it works; each note shows in the conversation.
  forTool(): string | null {
    if (!this.#pending.length) return null;
    const notes = this.#pending.splice(0);
    for (const note of notes) this.#show(note.summary);
    return ['[Background commands, since your last step]', ...notes.map(note => note.content)].join('\n\n');
  }

  close(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #later(): void {
    this.#timer ??= setTimeout(() => {
      this.#timer = null;
      if (this.#busy || !this.#pending.length) return;
      const notes = this.#pending.splice(0);
      this.#send(notes.map(note => note.content).join('\n\n---\n\n'), notes.map(note => note.summary).join('；'));
    }, this.#gatherMs);
  }
}
