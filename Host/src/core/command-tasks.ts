import type { BackgroundCommand } from '../contracts/commands.ts';
import type { Task, Turn } from '../contracts/records.ts';

export const COMMAND = 'command';

/// What a `command` task holds. A command has one from when it goes to the background until its
/// conversation was told what it came to: first the command alone, then with the words. One without
/// `command` is a word about commands still running (`about`).
export interface CommandTask {
  command?: BackgroundCommand;
  text?: string;
  /// A restart of this Host cut it.
  cut?: true;
  about?: string[];
  check?: true;
}

/// A turn that tells a conversation what its commands came to.
export function tellsOfCommands(turn: Turn): boolean {
  return turn.from.kind === 'extension' && (turn.ext.automation as { reason?: string } | undefined)?.reason === COMMAND;
}

/// The commands of a conversation that still run, or whose result is still to be told.
export function commandTasks(read: { openTasks(conversationId: string): Task[] }, conversationId: string): Task[] {
  return read.openTasks(conversationId).filter(task => task.kind === COMMAND && (task.input as CommandTask).command);
}
