/// A command of an agent's that goes on in the background.
export interface BackgroundCommand {
  id: string;
  command: string;
  cwd: string;
  /// Of its shell, and of the process group all it starts is in.
  pid: number;
  logPath: string;
  startedAt: number;
}

export interface CommandNote {
  content: string;
  summary: string;
  killed?: boolean;
  /// The command it says the end of.
  ended?: BackgroundCommand;
  /// Those it says still run: nothing to tell once they have ended.
  about?: string[];
  /// Asks to look at commands gone silent: said anew when it is told late (`checkIn`).
  check?: true;
}

/// The commands run here for agents of other machines, by conversation (`agents/remote/commands.ts`).
export interface CommandsHere {
  onNote: (conversationId: string, note: CommandNote) => void;
  onRunning: (conversationId: string, running: BackgroundCommand[]) => void;
  running(conversationId: string): BackgroundCommand[];
  checkIn(conversationId: string, ids: string[]): CommandNote | null;
  /// `begun` picks them by when they began; without it, all.
  stop(conversationId: string, begun?: (at: number) => boolean): Promise<void>;
  /// Whether anything runs in the process group a command had, its own or not.
  groupRuns(command: BackgroundCommand): boolean;
}
