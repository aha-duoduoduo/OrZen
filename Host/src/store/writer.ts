import type { SQLInputValue } from 'node:sqlite';
import type { ChangeSet, Conversation, Item, Task, Thread, Turn } from '../contracts/records.ts';
import type { Store } from './store.ts';

type Columns = Record<string, SQLInputValue>;

interface Table<T> {
  name: string;
  columns(record: T): Columns;
}

const nullable = (value: string | null | undefined): string | null => value ?? null;

const CONVERSATIONS: Table<Conversation> = {
  name: 'conversations',
  columns: record => ({ parent_id: nullable(record.parentId), activity_at: record.activityAt, archived_at: nullable(record.archivedAt) })
};
const THREADS: Table<Thread> = {
  name: 'threads',
  columns: record => ({ conversation_id: record.conversationId, agent: record.agent, native_id: record.nativeId ?? '' })
};
const TURNS: Table<Turn> = {
  name: 'turns',
  columns: record => ({
    conversation_id: record.conversationId, thread_id: nullable(record.threadId), position: record.position, status: record.status
  })
};
const ITEMS: Table<Item> = {
  name: 'items',
  columns: record => ({
    conversation_id: record.conversationId, turn_id: nullable(record.turnId), parent_id: nullable(record.parentId),
    position: record.position, native_id: nullable(record.nativeId), kind: record.kind, status: record.status,
    deleted: record.deleted ? 1 : 0
  })
};
const TASKS: Table<Task> = {
  name: 'tasks',
  columns: record => ({
    kind: record.kind, key: nullable(record.key), conversation_id: nullable(record.conversationId),
    status: record.status, due_at: record.dueAt
  })
};

const now = (): string => new Date().toISOString();

export class Writer {
  readonly read: Store;
  #bumpSeq: () => number;
  #run: (sql: string, values: SQLInputValue[]) => void;
  #seq = 0;
  #conversations = new Map<string, Conversation>();
  #turns = new Map<string, Turn>();
  #items = new Map<string, Item>();
  #tasks = new Map<string, Task>();

  constructor(read: Store, bumpSeq: () => number, run: (sql: string, values: SQLInputValue[]) => void) {
    this.read = read;
    this.#bumpSeq = bumpSeq;
    this.#run = run;
  }

  get seq(): number {
    this.#seq ||= this.#bumpSeq();
    return this.#seq;
  }

  putConversation(record: Conversation): Conversation {
    const before = this.read.conversation(record.id);
    const saved = this.#put(CONVERSATIONS, { ...record, permissionMode: this.#modeOf(record), updatedAt: now() });
    this.#conversations.set(saved.id, saved);
    if (before && (before.permissionMode !== saved.permissionMode || before.agent !== saved.agent)) {
      for (const child of this.read.children(saved.id)) if (child.followsPermission) this.putConversation(child);
    }
    return saved;
  }

  #modeOf({ followsPermission, parentId, agent, permissionMode }: Conversation): string | null {
    const parent = followsPermission && parentId ? this.read.conversation(parentId) : null;
    if (!parent) return permissionMode;
    return parent.agent === agent ? parent.permissionMode : this.read.askingMode(agent);
  }

  putThread(record: Thread): Thread {
    return this.#put(THREADS, record);
  }

  putTurn(record: Turn): Turn {
    const saved = this.#put(TURNS, record);
    this.#turns.set(saved.id, saved);
    return saved;
  }

  putItem(record: Item): Item {
    const saved = this.#put(ITEMS, { ...record, updatedAt: now() });
    this.#items.set(saved.id, saved);
    return saved;
  }

  putTask(record: Task): Task {
    const saved = this.#put(TASKS, { ...record, updatedAt: now() });
    this.#tasks.set(saved.id, saved);
    return saved;
  }

  removeConversationContent(conversationId: string): void {
    for (const table of ['threads', 'turns', 'items', 'tasks']) this.#run(`DELETE FROM ${table} WHERE conversation_id = ?`, [conversationId]);
    this.#run('DELETE FROM state WHERE owner = ?', [conversationId]);
    this.read.sections.remove(conversationId);
  }

  setState(scope: string, owner: string, key: string, value: unknown): void {
    if (value === null || value === undefined) {
      this.#run('DELETE FROM state WHERE scope = ? AND owner = ? AND key = ?', [scope, owner, key]);
      return;
    }
    this.#run(
      `INSERT INTO state (scope, owner, key, seq, data) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (scope, owner, key) DO UPDATE SET seq = excluded.seq, data = excluded.data`,
      [scope, owner, key, this.seq, JSON.stringify(value)]
    );
  }

  changes(): ChangeSet | null {
    if (!this.#seq) return null;
    return {
      seq: this.#seq,
      conversations: [...this.#conversations.values()],
      turns: [...this.#turns.values()],
      items: [...this.#items.values()],
      tasks: [...this.#tasks.values()]
    };
  }

  #put<T extends { id: string; seq: number }>(table: Table<T>, record: T): T {
    const saved = { ...record, seq: this.seq };
    const columns = table.columns(saved);
    const names = Object.keys(columns);
    const { seq: _seq, ...data } = saved;
    this.#run(
      `INSERT INTO ${table.name} (id, ${names.join(', ')}, seq, data) VALUES (?, ${names.map(() => '?').join(', ')}, ?, ?)
       ON CONFLICT (id) DO UPDATE SET ${names.map(name => `${name} = excluded.${name}`).join(', ')}, seq = excluded.seq, data = excluded.data`,
      [saved.id, ...Object.values(columns), saved.seq, JSON.stringify(data)]
    );
    return saved;
  }
}
