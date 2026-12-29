import type { BackgroundCommand, CommandNote, CommandsHere } from '../contracts/commands.ts';
import { errorText } from '../contracts/errors.ts';
import type { Log, SendResult, TaskOutcome } from '../contracts/extensions.ts';
import type { Task } from '../contracts/records.ts';
import { redacted } from '../contracts/sanitize.ts';
import type { Store } from '../store/store.ts';
import { COMMAND, commandTasks, type CommandTask } from './command-tasks.ts';
import type { ConversationService } from './service.ts';
import type { TaskRunner } from './tasks.ts';

const AFTER_RESTART_MS = 10_000;
const RECHECK_MS = 30_000;
/// How often it is tried while the agent does not start though its machine is there, as one being
/// updated; then the failed turn stands, for the user to see.
const TRIES = 10;
/// A command still running: its task is due once it ended.
const NOT_YET = Number.MAX_SAFE_INTEGER;

export interface CommandResultsOptions {
  commands: CommandsHere;
  store: Store;
  service: ConversationService;
  tasks: TaskRunner;
  log: Log;
  /// Whether the machine its agent runs on is not connected: a turn started now would fail.
  away(conversationId: string): boolean;
  /// Whether a conversation goes on by itself after a restart (the user's setting).
  resumes(): boolean;
  recheckMs?: number;
  afterRestartMs?: number;
}

/// Tells a conversation what its commands here came to (`CommandsHere`). Each command has
/// one record, a task in the database, from when it goes to the background until its conversation
/// was told: whether work is under way, what a restart cut and what a stop drops are all read from
/// it, and its message's request id is the record's, so it comes once.
export class CommandResults {
  #options: CommandResultsOptions;
  /// Those whose message is with the conversation now: no longer under way.
  #going = new Set<string>();

  constructor(options: CommandResultsOptions) {
    this.#options = options;
    const { commands, tasks, service } = options;
    commands.onNote = (conversationId, note) => this.#noted(conversationId, note);
    commands.onRunning = (conversationId, running) => {
      for (const command of running) tasks.schedule({ kind: COMMAND, conversationId, key: keyOf(conversationId, command), dueAt: NOT_YET, input: { command } satisfies CommandTask });
      service.backgroundChanged(conversationId);
    };
    tasks.handle(COMMAND, task => this.#tell(task));
  }

  /// Commands still run, or what they came to is still to be told.
  underWay(conversationId: string): boolean {
    return commandTasks(this.#options.store, conversationId).some(task => !this.#going.has(task.id));
  }

  /// Ends what the conversation runs, and drops what is still to be told, also one just being sent.
  /// With `begun`, only commands it picks by when they began, and what those came to. Answers once they ended:
  /// until then they may write files, and count as under way; fails when some did not.
  async stop(conversationId: string, begun: (at: number) => boolean = () => true): Promise<void> {
    const { commands, store, service } = this.#options;
    const stopped = store.openTasks(conversationId).filter(task => task.kind === COMMAND
      && begun((task.input as CommandTask).command?.startedAt ?? 0));
    const running = new Set(commands.running(conversationId).map(command => command.id));
    const runs = (task: Task) => running.has((task.input as CommandTask).command?.id ?? '');
    for (const task of stopped) if (!runs(task)) this.#drop(task);
    try {
      await commands.stop(conversationId, begun);
    } finally {
      // One that did not end keeps its record.
      const left = new Set(commands.running(conversationId).map(command => command.id));
      for (const task of stopped) if (runs(task) && !left.has((task.input as CommandTask).command!.id)) this.#drop(task);
      service.backgroundChanged(conversationId);
    }
  }

  /// Before the conversations go on after a start, and after what a Host that was killed left
  /// running was ended (`AgentProcesses`): commands without a result were cut. Not run again.
  interrupted(): void {
    const { store, tasks, afterRestartMs = AFTER_RESTART_MS } = this.#options;
    const cut = new Map<string, Task[]>();
    for (const task of [...store.tasksWithStatus('scheduled'), ...store.tasksWithStatus('running')]) {
      if (task.kind !== COMMAND) continue;
      const { command, text, about } = task.input as CommandTask;
      if (about) this.#drop(task);
      else if (command && text === undefined) cut.set(task.conversationId!, [...cut.get(task.conversationId!) ?? [], task]);
    }
    for (const [first, ...others] of cut.values()) {
      const commands = [first!, ...others].map(task => (task.input as CommandTask).command!);
      tasks.change(first!.id, { input: { command: commands[0]!, text: cutText(commands, command => this.#options.commands.groupRuns(command)), cut: true } satisfies CommandTask, dueAt: Date.now() + afterRestartMs });
      for (const other of others) this.#drop(other);
    }
  }

  #drop(task: Task): void {
    this.#options.store.write(tx => {
      const current = tx.read.task(task.id);
      if (current && ['scheduled', 'running'].includes(current.status)) tx.putTask({ ...current, status: 'cancelled', dueAt: Date.now() });
    });
  }

  #noted(conversationId: string, note: CommandNote): void {
    const { store, tasks } = this.#options;
    const text = worded(note)!;
    const { about, ended, check } = note;
    if (about) {
      // One request to look waits at a time, for all it is due for.
      const before = check ? store.openTasks(conversationId).filter(task => task.kind === COMMAND && (task.input as CommandTask).check) : [];
      for (const task of before) this.#drop(task);
      tasks.schedule({ kind: COMMAND, conversationId, input: { text, about: [...new Set([...before.flatMap(task => (task.input as CommandTask).about!), ...about])], ...(check ? { check } : {}) } satisfies CommandTask });
    }
    const task = ended ? store.taskByKey(keyOf(conversationId, ended)) : null;
    if (!ended || !task) return;
    // Killed while the agent works: by itself, as a rule.
    if (note.killed && store.runningTurn(conversationId)) this.#drop(task);
    else tasks.change(task.id, { input: { command: ended, text } satisfies CommandTask, dueAt: Date.now() });
  }

  async #tell(task: Task): Promise<TaskOutcome> {
    const { store, service, log } = this.#options;
    const conversationId = task.conversationId!;
    try {
      const not = this.#notNow(task);
      if (not) return not;
      const last = store.conversationTurns(conversationId).findLast(turn => turn.status !== 'cancelled' && turn.status !== 'queued');
      const requestId = this.#requestId(task);
      const agent = agentTold(store, conversationId);
      let tries = Number(task.checkpoint ?? 0);
      try {
        const sent = await service.send({
          requestId, conversationId, text: this.#text(task)!,
          from: { kind: 'extension', name: 'automation' }, ext: { automation: { reason: 'command' } },
          // As a turn the agent begins by itself: whoever waits for the work hears of it, and the
          // user is told as of the turn before.
          ...(last?.status === 'completed' ? { continuesTurn: last.id, ...(last.answersSender ? { answersSender: true } : {}) } : {}),
          ...(store.conversation(conversationId)?.lastTurnQuiet ? { quiet: true } : {}),
          stands: () => {
            // Worded for that agent (`#text`): changed since, it is told later, worded for the other.
            if (this.#notNow(task) || agentTold(store, conversationId) !== agent) return false;
            this.#going.add(task.id);
            return true;
          },
          again: () => {
            if (!this.#options.away(conversationId) && ++tries >= TRIES) return false;
            this.#going.delete(task.id);
            return true;
          }
        });
        return { status: 'done', result: sent };
      } catch (error) {
        log('command.result.failed', { conversationId, error: errorText(error) });
        // Its turn stands, failed.
        if (this.#requestId(task) === requestId && store.receipt(requestId)) return { status: 'done', result: { failed: errorText(error) } };
        return this.#notNow(task) ?? { ...this.#later(), checkpoint: tries };
      }
    } finally {
      this.#going.delete(task.id);
      setImmediate(() => service.backgroundChanged(conversationId));
    }
  }

  /// Why it is not told now: never, or later; null when it is.
  #notNow(task: Task): TaskOutcome | null {
    const { store, commands, resumes } = this.#options;
    const { cut, about, check } = task.input as CommandTask;
    const skip = (skipped: string): TaskOutcome => ({ status: 'done', result: { skipped } });
    const conversation = store.conversation(task.conversationId!);
    if (!conversation || conversation.archivedAt) return skip('对话已不存在或在归档里');
    if (store.task(task.id)?.status !== 'running') return skip('已停止');
    if (cut && !resumes()) return skip('已关闭');
    if (check ? !this.#text(task) : about && !commands.running(conversation.id).some(command => about.includes(command.id))) return skip('命令已经结束');
    // A turn a restart cut goes on first: anything said before it would take its place.
    if (store.openTasks(conversation.id).some(other => (other.input as { reason?: string } | null)?.reason === 'host_restart')) return this.#later();
    return this.#options.away(conversation.id) ? this.#later() : null;
  }

  /// Without the credentials in it once another agent has worked in the conversation: the command
  /// may be the other's.
  #text(task: Task): string | null {
    const { store, commands } = this.#options;
    const { check, about, text } = task.input as CommandTask;
    const words = check ? worded(commands.checkIn(task.conversationId!, about!)) : text!;
    const agent = agentTold(store, task.conversationId!);
    return words && store.conversationTurns(task.conversationId!).some(turn => turn.agent && turn.agent !== agent) ? redacted(words) : words;
  }

  #later(): Extract<TaskOutcome, { status: 'sleep' }> {
    return { status: 'sleep', until: Date.now() + (this.#options.recheckMs ?? RECHECK_MS) };
  }

  /// The record's, with a number: a message that was withdrawn (`SendParams.again`) used up its own.
  #requestId(task: Task): string {
    const { store } = this.#options;
    for (let attempt = 0; ; attempt += 1) {
      const id = `command:${task.id}:${attempt}`;
      const sent = store.receipt<SendResult>(id);
      if (!sent || store.turn(sent.turnId)?.status !== 'cancelled') return id;
    }
  }
}

/// The agent a message goes to now: the running turn's, as the conversation may have changed since.
export function agentTold(store: Store, conversationId: string): string | null {
  return store.runningTurn(conversationId)?.agent ?? store.conversation(conversationId)?.agent ?? null;
}

function worded(note: CommandNote | null): string | null {
  return note && `${note.summary}\n\n${note.content}`;
}

function keyOf(conversationId: string, command: BackgroundCommand): string {
  return `command:${conversationId}:${command.id}:${command.startedAt}`;
}

function cutText(cut: BackgroundCommand[], runs: (command: BackgroundCommand) => boolean): string {
  return [
    '这台电脑上 OrZen 的 Host 程序重启了（例如更新，电脑本身不一定重启过），你在后台运行的这些命令被中断，没有重新运行：',
    ...cut.map(entry => {
      const { id, command, pid, logPath } = entry;
      const left = runs(entry) ? `进程组 ${pid} 里还有进程在运行，不能确定是不是这条命令的，没有终止` : `进程组 ${pid} 已经结束`;
      return `- ${id}：\`${command.trim().replace(/\s+/g, ' ').slice(0, 200)}\`（${left}，到中断为止的输出在 ${logPath}）`;
    }),
    '先看输出，弄清它们已经做到哪里；还有进程在运行的，先确认它是不是还在做这件事。只有结果还需要、而且重复做一遍没有害处时才重新运行。'
  ].join('\n');
}
