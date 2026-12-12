import type { Log, ScheduleInput, TaskHandler, TaskOutcome } from '../contracts/extensions.ts';
import type { Task } from '../contracts/records.ts';
import type { Store } from '../store/store.ts';
import type { Writer } from '../store/writer.ts';
import { newId } from '../store/ids.ts';
import { refreshContinuation } from './transitions/index.ts';
import { errorText } from '../contracts/errors.ts';

const BATCH = 20;
const MAX_TIMER_MS = 2 ** 31 - 1;
/// A handler that throws is retried this many times, a minute apart per attempt.
const MAX_THROWN_ATTEMPTS = 5;

/// Runs tasks when they are due. One timer waits for the earliest due task; nothing polls. A task
/// that was running when the Host stopped runs again, so handlers must be safe to repeat. Tasks
/// of a kind nobody handles (an extension that is turned off) are left alone.
export class TaskRunner {
  #store: Store;
  #log: Log;
  /// A task that was to go on from a cut turn is over, whether it did or not.
  #over: (() => void) | undefined;
  #handlers = new Map<string, TaskHandler>();
  #running = new Map<string, Promise<void>>();
  #timer: NodeJS.Timeout | null = null;
  #started = false;

  constructor({ store, log, over }: { store: Store; log: Log; over?: () => void }) {
    this.#store = store;
    this.#log = log;
    this.#over = over;
  }

  handle(kind: string, handler: TaskHandler): void {
    if (this.#handlers.has(kind)) throw new Error(`任务种类 ${kind} 已有处理函数`);
    this.#handlers.set(kind, handler);
    this.#arm();
  }

  /// Tasks of this kind wait in the table until a handler comes back.
  unhandle(kind: string): void {
    this.#handlers.delete(kind);
  }

  /// Schedules a task; a task with the same key is returned instead of a new one.
  schedule(input: ScheduleInput): Task {
    const task = this.#store.write(tx => {
      const existing = input.key ? tx.read.taskByKey(input.key) : null;
      if (existing) return existing;
      const time = new Date().toISOString();
      return tx.putTask({
        id: newId(), kind: input.kind, key: input.key ?? null, conversationId: input.conversationId ?? null,
        ...(input.followUp ? { followUp: true } : {}), ...(input.continuesTurn ? { continuesTurn: input.continuesTurn } : {}), status: 'scheduled', dueAt: input.dueAt ?? Date.now(), label: input.label ?? null, input: input.input ?? null,
        checkpoint: null, attempts: 0, result: null, error: null, createdAt: time, updatedAt: time, seq: 0
      });
    });
    this.#arm();
    return task;
  }

  cancel(id: string): void {
    this.#store.write(tx => {
      const task = tx.read.task(id);
      if (task?.status !== 'scheduled') return;
      tx.putTask({ ...task, status: 'cancelled' });
      followUpOver(tx, task);
    });
    if (this.#store.task(id)?.continuesTurn) this.#over?.();
  }

  /// Puts back tasks a stopped Host left running, and starts waiting for due ones.
  start(): void {
    this.#store.write(tx => {
      for (const task of tx.read.tasksWithStatus('running')) tx.putTask({ ...task, status: 'scheduled' });
    });
    this.#started = true;
    this.#arm();
  }

  async stop(): Promise<void> {
    this.#started = false;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await Promise.allSettled([...this.#running.values()]);
  }

  #arm(): void {
    if (!this.#started) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    const next = this.#store.nextDue([...this.#handlers.keys()]);
    if (next === null) return;
    this.#timer = setTimeout(() => this.#runDue(), Math.min(Math.max(0, next - Date.now()), MAX_TIMER_MS));
    this.#timer.unref();
  }

  #runDue(): void {
    this.#timer = null;
    if (!this.#started) return;
    const due = this.#store.dueTasks([...this.#handlers.keys()], Date.now(), BATCH);
    for (const task of due) {
      const run = this.#run(task).finally(() => {
        this.#running.delete(task.id);
        this.#arm();
      });
      this.#running.set(task.id, run);
    }
    this.#arm();
  }

  async #run(scheduled: Task): Promise<void> {
    // As it is now: a task of the same batch that ran first may have cancelled or changed it.
    const task = this.#store.write(tx => {
      const current = tx.read.task(scheduled.id);
      return current?.status === 'scheduled' ? tx.putTask({ ...current, status: 'running', attempts: current.attempts + 1 }) : null;
    });
    if (!task) return;
    const handler = this.#handlers.get(task.kind)!;
    let outcome: TaskOutcome;
    try {
      outcome = await handler(task);
    } catch (error) {
      const message = errorText(error);
      this.#log('task.failed', { id: task.id, kind: task.kind, attempt: task.attempts, error: message });
      outcome = task.attempts >= MAX_THROWN_ATTEMPTS
        ? { status: 'failed', error: message }
        : { status: 'retry', at: Date.now() + task.attempts * 60_000, error: message };
    }
    if (!this.#started && outcome.status !== 'done' && outcome.status !== 'failed') return;
    this.#store.write(tx => {
      const current = tx.read.task(task.id);
      if (!current || current.status !== 'running') return;
      switch (outcome.status) {
        case 'done': tx.putTask({ ...current, status: 'done', result: outcome.result ?? null, error: null }); followUpOver(tx, current); return;
        case 'failed': tx.putTask({ ...current, status: 'failed', error: outcome.error }); followUpOver(tx, current); return;
        case 'retry': tx.putTask({ ...current, status: 'scheduled', dueAt: outcome.at, error: outcome.error }); return;
        case 'sleep': tx.putTask({ ...current, status: 'scheduled', dueAt: outcome.until, checkpoint: outcome.checkpoint ?? current.checkpoint });
      }
    });
    if (task.continuesTurn && (outcome.status === 'done' || outcome.status === 'failed')) this.#over?.();
  }
}

/// A follow-up that ended without a turn, cancelled or skipped, leaves nothing to go on with.
function followUpOver(tx: Writer, task: Task): void {
  if (task.followUp && task.conversationId) refreshContinuation(tx, task.conversationId);
}
