import type { ChildProcess } from 'node:child_process';
import { readdir, rm, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackgroundCommand, CommandNote, CommandsHere } from '../../contracts/commands.ts';
import { BackgroundCommands, groupMembers, type BackgroundLimits } from '../background-commands.ts';

const KEEP_OUTPUT_MS = 14 * 24 * 60 * 60_000;

/// The commands agents of other machines run here. They belong to the conversation, not to its
/// session: that ends as the machine lending the agent restarts or is away for long, and a command
/// of an hour goes on here all the same.
export class ConversationCommands implements CommandsHere {
  #directory: string;
  #limits: Partial<BackgroundLimits>;
  #sets = new Map<string, BackgroundCommands>();
  #track: ((child: ChildProcess) => () => void) | undefined;
  onNote: (conversationId: string, note: CommandNote) => void = () => undefined;
  onRunning: (conversationId: string, running: BackgroundCommand[]) => void = () => undefined;

  constructor(directory: string, limits: Partial<BackgroundLimits> = {}, track?: (child: ChildProcess) => () => void) {
    this.#directory = directory;
    this.#limits = limits;
    this.#track = track;
  }

  of(conversationId: string): BackgroundCommands {
    let set = this.#sets.get(conversationId);
    if (!set) {
      set = new BackgroundCommands({
        limits: this.#limits, directory: join(this.#directory, conversationId),
        notify: note => this.onNote(conversationId, note),
        count: running => this.onRunning(conversationId, running),
        ...(this.#track ? { track: this.#track } : {})
      });
      this.#sets.set(conversationId, set);
    }
    return set;
  }

  running(conversationId: string): BackgroundCommand[] {
    return this.#sets.get(conversationId)?.moved ?? [];
  }

  groupRuns(command: BackgroundCommand): boolean {
    return groupMembers(command.pid).length > 0;
  }

  checkIn(conversationId: string, ids: string[]): CommandNote | null {
    return this.#sets.get(conversationId)?.checkIn(ids) ?? null;
  }

  /// Ends what the conversation runs, each command with its own process group, and says nothing of
  /// it; with `since`, only those begun then or later. Answers once they have ended. A session still
  /// open goes on with the same set.
  async stop(conversationId: string, begun?: (at: number) => boolean): Promise<void> {
    await this.#sets.get(conversationId)?.drop(begun);
  }

  /// The Host stops, and they with it: their records say so once it is back (`CommandResults`).
  close(): void {
    for (const set of this.#sets.values()) set.close();
    this.#sets.clear();
  }

  async forget(conversationId: string): Promise<void> {
    this.#sets.get(conversationId)?.close();
    this.#sets.delete(conversationId);
    await rm(join(this.#directory, conversationId), { recursive: true, force: true });
  }

  /// Removes output nothing has been added to for two weeks.
  async sweep(): Promise<void> {
    const before = Date.now() - KEEP_OUTPUT_MS;
    for (const conversationId of await readdir(this.#directory).catch(() => [])) {
      const folder = join(this.#directory, conversationId);
      if (this.running(conversationId).length) continue;
      for (const name of await readdir(folder).catch(() => [])) {
        const path = join(folder, name);
        if (await stat(path).then(info => info.mtimeMs < before, () => false)) await rm(path, { force: true });
      }
      await rmdir(folder).catch(() => undefined);
    }
  }
}
