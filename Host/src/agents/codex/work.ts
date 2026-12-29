import { errorText, WorkLeft } from '../../contracts/errors.ts';
import type { Log } from '../../contracts/extensions.ts';
import type { CodexAppServer } from './client.ts';

/// How long what was told to stop has to end before the turn ends without it.
const END_WAIT_MS = 5_000;

/// What runs in an app server, by thread. Stopping a turn ends the model's work alone (0.180.0,
/// 2026-12-28): the command it waits for, those in the background and its subagents all go on, and
/// so they do after the thread is unsubscribed. Each is ended here, with a call of its own.
export class CodexWork {
  #server: Pick<CodexAppServer, 'alive' | 'request'>;
  #parentOf: (threadId: string) => string | undefined;
  #log: Log;
  /// The turn each thread runs.
  #turns = new Map<string, string>();
  /// The session's turn a subagent's turn began in; one with none began by itself.
  #origins = new Map<string, string>();
  /// Who started each subagent, kept once the driver let go of it with its session: it may still run.
  #startedBy = new Map<string, string>();
  /// Commands not ended, by item: the turn of the session they belong to.
  #commands = new Map<string, { threadId: string; origin: string }>();
  /// The turns one of the conversation's went on in, by the last, where there were several.
  #wentOn = new Map<string, string[]>();
  /// Turns that were stopped: what still comes to run in one ends too.
  #stopped = new Set<string>();

  constructor(server: Pick<CodexAppServer, 'alive' | 'request'>, parentOf: (threadId: string) => string | undefined, log: Log) {
    this.#server = server;
    this.#parentOf = parentOf;
    this.#log = log;
  }

  note(method: string, params: Record<string, any>): void {
    const threadId = String(params.threadId ?? '');
    if (method === 'turn/started') {
      const turnId = String(params.turn?.id ?? '');
      const parent = this.#parentOf(threadId);
      const above = parent && this.#turns.get(parent);
      if (parent) this.#startedBy.set(threadId, parent);
      this.#turns.set(threadId, turnId);
      if (above) this.#origins.set(turnId, this.#origins.get(above) ?? above);
      if (this.#stopped.has(this.#origin(turnId))) void this.#interrupt(threadId, turnId);
    } else if (method === 'turn/completed') {
      this.#turns.delete(threadId);
    } else if (method === 'thread/closed') {
      this.#turns.delete(threadId);
      for (const [itemId, command] of this.#commands) if (command.threadId === threadId) this.#commands.delete(itemId);
    } else if (params.item?.type === 'commandExecution') {
      const itemId = String(params.item.id);
      if (method === 'item/completed') this.#commands.delete(itemId);
      else if (method === 'item/started') {
        const origin = this.#origin(String(params.turnId ?? this.#turns.get(threadId) ?? ''));
        this.#commands.set(itemId, { threadId, origin });
        if (this.#stopped.has(origin)) void this.#terminate([itemId]);
      }
    }
  }

  oneTurn(turnIds: string[]): void {
    if (turnIds.length > 1) this.#wentOn.set(turnIds.at(-1)!, turnIds);
  }

  /// Ends what a session's turns started, its subagents' too, and waits until it and they have ended;
  /// fails when not. What an earlier turn left running goes on.
  async stopTurns(given: ReadonlySet<string>): Promise<void> {
    const turnIds = new Set([...given].flatMap(turnId => this.#wentOn.get(turnId) ?? [turnId]));
    for (const turnId of turnIds) this.#stopped.add(turnId);
    await this.#end(origin => turnIds.has(origin), () => false);
  }

  /// Ends all that runs in a thread and those of its subagents, whichever turn started it.
  async stopThread(threadId: string): Promise<void> {
    await this.#end(() => false, id => {
      for (let current: string | undefined = id, depth = 0; current && depth < 8; current = this.#parentOf(current) ?? this.#startedBy.get(current), depth += 1) {
        if (current === threadId) return true;
      }
      return false;
    });
  }

  async #end(ofTurn: (origin: string) => boolean, ofThread: (threadId: string) => boolean): Promise<void> {
    const running = () => [...this.#turns].filter(([threadId, turnId]) => ofTurn(this.#origin(turnId)) || ofThread(threadId));
    const commands = () => [...this.#commands].filter(([, command]) => ofTurn(command.origin) || ofThread(command.threadId)).map(([itemId]) => itemId);
    if (!this.#server.alive) return;
    // The session's own turn is told to stop by the session.
    const others = running().filter(([, turnId]) => !ofTurn(turnId));
    await Promise.all([this.#terminate(commands()), ...others.map(([threadId, turnId]) => this.#interrupt(threadId, turnId))]);
    const deadline = Date.now() + END_WAIT_MS;
    while (this.#server.alive && (running().length || commands().length)) {
      if (Date.now() > deadline) throw new WorkLeft(`${running().length} turns and ${commands().length} commands of Codex still run`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  #origin(turnId: string): string {
    return this.#origins.get(turnId) ?? turnId;
  }

  async #interrupt(threadId: string, turnId: string): Promise<void> {
    await this.#server.request('turn/interrupt', { threadId, turnId }).catch(error => {
      this.#log('codex.subagent.interrupt.failed', { threadId, error: errorText(error) });
    });
  }

  async #terminate(itemIds: string[]): Promise<void> {
    const threads = new Set(itemIds.flatMap(itemId => this.#commands.get(itemId)?.threadId ?? []));
    await Promise.all([...threads].map(async threadId => {
      try {
        let cursor: string | null = null;
        do {
          const page: Record<string, any> = await this.#server.request('thread/backgroundTerminals/list', { threadId, cursor });
          const ending = ((page.data ?? []) as { itemId: string; processId: string }[]).filter(({ itemId }) => itemIds.includes(itemId));
          await Promise.all(ending.map(({ processId }) => this.#server.request('thread/backgroundTerminals/terminate', { threadId, processId })));
          cursor = page.nextCursor ?? null;
        } while (cursor);
      } catch (error) {
        this.#log('codex.command.stop.failed', { threadId, error: errorText(error) });
      }
    }));
  }
}
