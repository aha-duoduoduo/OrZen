import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type {
  Attachment, ChangeSet, Conversation, Item, Task, Thread, Turn
} from '../contracts/records.ts';
import { openDatabase } from './database.ts';
import { SectionIndex } from './sections.ts';
import { Writer } from './writer.ts';
import type { ConversationEvidence, ConversationOutline } from '../contracts/extensions.ts';

type Row = Record<string, unknown>;
const now = (): string => new Date().toISOString();
/// Read the first visible user message with the existing position index.
const firstMessageSql = (source: '?' | 'conversations.id') => `SELECT json_extract(items.data, '$.data.text') FROM items
  LEFT JOIN turns ON turns.id = items.turn_id
  WHERE items.conversation_id = ${source} AND items.kind = 'user' AND items.deleted = 0
  AND items.parent_id IS NULL AND json_extract(turns.data, '$.reverted') IS NULL
  ORDER BY items.position LIMIT 1`;

/// A conversation not deleted; deleted ones stay as markers for clients to sync.
const LIVE = `json_extract(data, '$.deletedAt') IS NULL`;

/// The Host's database. Every write runs in one transaction that stamps the rows it changes with
/// one new sequence number; after the commit the changed records are published together, and a
/// client that missed them reads everything with a larger sequence number.
export class Store {
  readonly #db: DatabaseSync;
  readonly #path: string;
  /// An agent's permission mode that asks first (`AgentDriver.askingMode`).
  readonly askingMode: (agent: string) => string | null;
  #statements = new Map<string, StatementSync>();
  #listeners = new Set<(changes: ChangeSet) => void>();
  #writing = false;
  /// Where each conversation is cut into sections; not itself a record, so nothing is published
  /// of it and no sequence number goes up.
  readonly sections = new SectionIndex({
    all: (sql, values) => this.#statement(sql).all(...values) as Row[],
    run: (sql, values) => this.#run(sql, values),
    transaction: body => {
      this.#db.exec('BEGIN IMMEDIATE');
      try { body(); this.#db.exec('COMMIT'); } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
    }
  });

  constructor(path: string, askingMode: (agent: string) => string | null = () => null) {
    this.askingMode = askingMode;
    this.#path = path;
    this.#db = openDatabase(path);
    if (this.#meta('seq') === null) this.#setMeta('seq', '0');
  }

  get seq(): number {
    return Number(this.#meta('seq') ?? 0);
  }

  /// A stable identity for this Host, kept with its data.
  hostId(): string {
    let id = this.#meta('host_id');
    if (!id) {
      id = crypto.randomUUID();
      this.#setMeta('host_id', id);
    }
    return id;
  }

  /// The name the owner gave this machine, which outranks the one it was installed with.
  hostName(): string | null {
    return this.#meta('host_name');
  }

  setHostName(name: string): void {
    this.#setMeta('host_name', name);
  }

  /// A random key kept with the Host's data, made the first time it is asked for.
  secret(name: string): string {
    let value = this.#meta(`secret_${name}`);
    if (!value) {
      value = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
      this.#setMeta(`secret_${name}`, value);
    }
    return value;
  }

  onChange(listener: (changes: ChangeSet) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /// Runs `body` in one transaction; transactions do not nest.
  write<T>(body: (writer: Writer) => T): T {
    if (this.#writing) throw new Error('写入事务不能嵌套');
    const writer = new Writer(this, () => this.#bumpSeq(), (sql, values) => this.#run(sql, values));
    // Marked once the transaction has begun: one that could not begin (another process holding
    // the database past the busy timeout) left every later write refused as nested.
    this.#db.exec('BEGIN IMMEDIATE');
    this.#writing = true;
    let result: T;
    try {
      result = body(writer);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    } finally {
      this.#writing = false;
    }
    const changes = writer.changes();
    if (changes) for (const listener of this.#listeners) listener(changes);
    return result;
  }

  // Conversations

  conversation(id: string): Conversation | null {
    return this.#one(`SELECT data, seq FROM conversations WHERE id = ? AND ${LIVE}`, [id]);
  }

  /// Conversations changed after `since`, deleted ones included so clients can drop them; with 0,
  /// all of them except archived and deleted ones.
  conversations({ since = 0, includeArchived = false }: { since?: number; includeArchived?: boolean } = {}): Conversation[] {
    const filter = since > 0 ? '' : includeArchived ? `AND ${LIVE}` : `AND archived_at IS NULL AND ${LIVE}`;
    return this.#all(`SELECT data, seq FROM conversations WHERE seq > ? ${filter} ORDER BY activity_at DESC`, [since]);
  }

  *conversationCatalog(): Iterable<ConversationOutline> {
    const rows = this.#statement(`SELECT json_object(
      'id', id, 'title', json_extract(data, '$.title'), 'kind', json_extract(data, '$.kind'),
      'cwd', json_extract(data, '$.cwd'), 'project', json_extract(data, '$.project'),
      'agent', json_extract(data, '$.agent'), 'titleSource', json_extract(data, '$.titleSource'),
      'origin', json_extract(data, '$.origin'), 'imported', json_extract(data, '$.imported'),
      'parentId', parent_id, 'archivedAt', archived_at, 'activityAt', activity_at
      ) AS outline, (${firstMessageSql('conversations.id')}) AS firstMessage
      FROM conversations WHERE ${LIVE} ORDER BY id DESC`).iterate() as Iterable<Row>;
    for (const row of rows) yield { ...JSON.parse(String(row.outline)), firstMessage: typeof row.firstMessage === 'string' ? row.firstMessage : null };
  }

  conversationIds(): string[] {
    return this.#statement(`SELECT id FROM conversations WHERE ${LIVE}`).all().map(row => String(row.id));
  }

  firstMessage(conversationId: string): string | null {
    const row = this.#statement(`SELECT (${firstMessageSql('?')}) AS text`).get(conversationId);
    return typeof row?.text === 'string' ? row.text : null;
  }

  conversationEvidence(id: string): ConversationEvidence {
    const excerpt = (kind: 'assistant' | 'user', order: 'ASC' | 'DESC') => {
      const row = this.#statement(`SELECT substr(json_extract(items.data, '$.data.text'), 1, 360) AS text
        FROM items LEFT JOIN turns ON turns.id = items.turn_id
        WHERE items.conversation_id = ? AND items.kind = ? AND items.parent_id IS NULL AND items.deleted = 0
        AND json_extract(turns.data, '$.reverted') IS NULL
        AND COALESCE(json_extract(items.data, '$.data.phase'), '') != 'commentary'
        AND length(trim(json_extract(items.data, '$.data.text'))) > 0
        ORDER BY items.position ${order} LIMIT 1`).get(id, kind);
      return typeof row?.text === 'string' ? row.text : '';
    };
    const files = this.#statement(`SELECT DISTINCT path, cwd, changed FROM (
        SELECT
          CASE items.kind WHEN 'file_change' THEN json_extract(file.value, '$.path')
            WHEN 'x.checkpoints.turn' THEN json_extract(file.value, '$.path')
            WHEN 'command' THEN file.value ELSE json_extract(items.data, '$.data.path') END AS path,
          json_extract(items.data, '$.data.cwd') AS cwd, items.kind IN ('file_change', 'x.checkpoints.turn') AS changed
        FROM items LEFT JOIN turns ON turns.id = items.turn_id
        JOIN json_each(CASE items.kind WHEN 'file_change' THEN json_extract(items.data, '$.data.changes')
          WHEN 'x.checkpoints.turn' THEN json_extract(items.data, '$.data.files')
          WHEN 'command' THEN json_extract(items.data, '$.data.readPaths') ELSE '[null]' END) AS file
        WHERE items.conversation_id = ? AND items.status = 'completed' AND items.deleted = 0
        AND (items.kind IN ('file_change', 'command', 'x.checkpoints.turn') OR (items.kind = 'search' AND
          json_extract(items.data, '$.data.pattern') IS NULL AND json_extract(items.data, '$.data.path') IS NOT NULL))
        AND json_extract(turns.data, '$.reverted') IS NULL
      ) WHERE path IS NOT NULL AND path != '' LIMIT 120`).all(id);
    return { firstAnswer: excerpt('assistant', 'ASC'), lastMessage: excerpt('user', 'DESC'),
      files: files.map(row => ({ path: String(row.path), cwd: typeof row.cwd === 'string' ? row.cwd : null, changed: Boolean(row.changed) })) };
  }

  /// Archived conversations, latest activity first, a page at a time before `before`.
  archivedConversations(before: string | null, limit: number): Conversation[] {
    return this.#all(
      `SELECT data, seq FROM conversations WHERE archived_at IS NOT NULL AND ${LIVE} AND activity_at < ? ORDER BY activity_at DESC LIMIT ?`,
      [before ?? '9999', limit]
    );
  }

  children(parentId: string): Conversation[] {
    return this.#all(`SELECT data, seq FROM conversations WHERE parent_id = ? AND ${LIVE} ORDER BY id`, [parentId]);
  }

  /// The conversations above this one, the nearest first.
  ancestors(conversationId: string): Conversation[] {
    const found: Conversation[] = [];
    for (let parentId = this.conversation(conversationId)?.parentId; parentId;) {
      const parent = this.conversation(parentId);
      if (!parent) break;
      found.push(parent);
      parentId = parent.parentId;
    }
    return found;
  }

  /// The conversations started in a folder or listed under its project (`project`), archived ones
  /// too; subagents' under them.
  conversationsIn(cwd: string): Conversation[] {
    return this.#all(`SELECT data, seq FROM conversations WHERE parent_id IS NULL AND (json_extract(data, '$.cwd') = ? OR json_extract(data, '$.project') = ?) AND ${LIVE}`, [cwd, cwd]);
  }


  // Threads

  /// The agent's latest native session in the conversation.
  latestThread(conversationId: string, agent: string): Thread | null {
    return this.#one('SELECT data, seq FROM threads WHERE conversation_id = ? AND agent = ? ORDER BY id DESC LIMIT 1', [conversationId, agent]);
  }

  thread(id: string): Thread | null {
    return this.#one('SELECT data, seq FROM threads WHERE id = ?', [id]);
  }

  /// Whether a conversation already holds this native session of the agent.
  holdsNativeSession(agent: string, nativeId: string): boolean {
    return this.#statement('SELECT 1 FROM threads WHERE agent = ? AND native_id = ? LIMIT 1').get(agent, nativeId) !== undefined;
  }

  importedConversation(agent: string, nativeId: string): Conversation | null {
    const row = this.#statement('SELECT conversation_id FROM threads WHERE agent = ? AND native_id = ?').all(agent, nativeId);
    for (const entry of row) {
      const conversation = this.conversation(String(entry.conversation_id));
      if (conversation && !conversation.deletedAt && conversation.imported?.agent === agent && conversation.imported.nativeId === nativeId) return conversation;
    }
    return null;
  }

  /// Every native session the conversation has had, the oldest first.
  conversationThreads(conversationId: string): Thread[] {
    return this.#all('SELECT data, seq FROM threads WHERE conversation_id = ? ORDER BY id', [conversationId]);
  }

  /// Each agent's latest native session in the conversation.
  latestThreads(conversationId: string): Thread[] {
    return this.#all(
      'SELECT data, seq FROM threads WHERE id IN (SELECT MAX(id) FROM threads WHERE conversation_id = ? GROUP BY agent)',
      [conversationId]
    );
  }

  // Turns

  turn(id: string): Turn | null {
    return this.#one('SELECT data, seq FROM turns WHERE id = ?', [id]);
  }

  /// Found by their status, few in all: by conversation, every turn of a long one was read.
  openTurns(conversationId: string): Turn[] {
    return this.#all(
      `SELECT data, seq FROM turns INDEXED BY turns_status WHERE conversation_id = ? AND status IN ('queued', 'running') ORDER BY position`,
      [conversationId]
    );
  }

  /// The conversation's running turn; it runs one at a time.
  runningTurn(conversationId: string): Turn | null {
    return this.#one(`SELECT data, seq FROM turns INDEXED BY turns_status WHERE conversation_id = ? AND status = 'running' ORDER BY position LIMIT 1`, [conversationId]);
  }

  /// The first of the conversation's queued turns: the one to start next.
  nextQueued(conversationId: string): Turn | null {
    return this.#one(`SELECT data, seq FROM turns INDEXED BY turns_status WHERE conversation_id = ? AND status = 'queued' ORDER BY position LIMIT 1`, [conversationId]);
  }

  runningTurns(): Turn[] {
    return this.#all(`SELECT data, seq FROM turns WHERE status = 'running'`, []);
  }

  recentTurns(conversationId: string, limit: number): Turn[] {
    return this.#all<Turn>('SELECT data, seq FROM turns WHERE conversation_id = ? ORDER BY position DESC LIMIT ?', [conversationId, limit]).reverse();
  }

  /// All of a conversation's turns, by position.
  conversationTurns(conversationId: string): Turn[] {
    return this.#all('SELECT data, seq FROM turns WHERE conversation_id = ? ORDER BY position', [conversationId]);
  }

  /// The turns that ran in a native session, by position.
  threadTurns(threadId: string): Turn[] {
    return this.#all('SELECT data, seq FROM turns WHERE thread_id = ? ORDER BY position', [threadId]);
  }

  /// Every turn in creation order, a page at a time.
  turnsAfter(afterId: string | null, limit: number): Turn[] {
    return this.#all('SELECT data, seq FROM turns WHERE id > ? ORDER BY id LIMIT ?', [afterId ?? '', limit]);
  }

  latestTurn(conversationId: string): Turn | null {
    return this.recentTurns(conversationId, 1)[0] ?? null;
  }

  turnsSince(conversationId: string, since: number): Turn[] {
    return this.#all('SELECT data, seq FROM turns WHERE conversation_id = ? AND seq > ? ORDER BY position', [conversationId, since]);
  }

  nextTurnPosition(conversationId: string): number {
    return this.#scalar('SELECT COALESCE(MAX(position), -1) + 1 AS value FROM turns WHERE conversation_id = ?', [conversationId]);
  }

  // Items

  item(id: string): Item | null {
    return this.#one('SELECT data, seq FROM items WHERE id = ?', [id]);
  }

  /// The first item of a turn.
  firstItem(turnId: string): Item | null {
    return this.#one('SELECT data, seq FROM items WHERE turn_id = ? AND parent_id IS NULL AND deleted = 0 ORDER BY position LIMIT 1', [turnId]);
  }

  itemByNativeId(conversationId: string, nativeId: string): Item | null {
    return this.#one('SELECT data, seq FROM items WHERE conversation_id = ? AND native_id = ?', [conversationId, nativeId]);
  }

  /// The latest `limit` items, oldest first.
  recentItems(conversationId: string, limit: number): Item[] {
    return this.#all<Item>(
      'SELECT data, seq FROM items WHERE conversation_id = ? AND deleted = 0 ORDER BY position DESC LIMIT ?',
      [conversationId, limit]
    ).reverse();
  }

  itemsBefore(conversationId: string, position: number, limit: number): Item[] {
    return this.#all<Item>(
      'SELECT data, seq FROM items WHERE conversation_id = ? AND deleted = 0 AND position < ? ORDER BY position DESC LIMIT ?',
      [conversationId, position, limit]
    ).reverse();
  }

  itemsAfter(conversationId: string, position: number, limit: number): Item[] {
    return this.#all(
      'SELECT data, seq FROM items WHERE conversation_id = ? AND deleted = 0 AND position > ? ORDER BY position LIMIT ?',
      [conversationId, position, limit]
    );
  }

  /// All of a conversation's items, by position.
  conversationItems(conversationId: string): Item[] {
    return this.#all('SELECT data, seq FROM items WHERE conversation_id = ? ORDER BY position', [conversationId]);
  }

  /// The position of the turn's last item; -1 when it has none.
  lastItemPosition(turnId: string): number {
    return this.#scalar('SELECT COALESCE(MAX(position), -1) AS value FROM items WHERE turn_id = ?', [turnId]);
  }

  /// Items changed after `since`, deleted ones included so clients can drop them.
  itemsSince(conversationId: string, since: number, limit: number): Item[] {
    return this.#all('SELECT data, seq FROM items WHERE conversation_id = ? AND seq > ? ORDER BY position LIMIT ?', [conversationId, since, limit]);
  }

  /// Messages and answers containing `text`, newest first, in one stretch of the table: the
  /// `span` rows below `below` (from the newest when null). A stretch is a range of the table's
  /// own row numbers, so reading it costs the same whether it holds many matches or none, and a
  /// search can go a stretch at a time, letting other work run between. `next` is where the
  /// following stretch starts, null at the oldest row.
  searchStretch(text: string, below: number | null, span: number, cwd?: string): { found: { item: Item; row: number }[]; next: number | null } {
    const top = below ?? this.#scalar('SELECT COALESCE(MAX(rowid), 0) + 1 AS value FROM items', []);
    const floor = Math.max(1, top - span);
    const pattern = `%${text.replace(/[\\%_]/g, character => `\\${character}`)}%`;
    const project = cwd == null ? '' : ` AND json_extract(c.data, '$.kind') = 'project' AND json_extract(c.data, '$.cwd') = ?`;
    const rows = this.#statement(
      `SELECT i.rowid AS row, i.data, i.seq FROM items i JOIN conversations c ON c.id = i.conversation_id
       WHERE i.rowid >= ? AND i.rowid < ? AND i.kind IN ('user', 'assistant') AND i.deleted = 0
       AND json_extract(c.data, '$.deletedAt') IS NULL AND json_extract(i.data, '$.data.text') LIKE ? ESCAPE '\\'${project}
       ORDER BY i.rowid DESC`
    ).all(floor, top, pattern, ...(cwd == null ? [] : [cwd])) as Row[];
    return { found: rows.map(row => ({ item: record<Item>(row), row: Number(row.row) })), next: floor > 1 ? floor : null };
  }

  runningItems(turnId: string): Item[] {
    return this.#all(`SELECT data, seq FROM items WHERE turn_id = ? AND status = 'running' ORDER BY position`, [turnId]);
  }

  /// Items still running outside the turns that run, in one conversation or in all: work an agent
  /// goes on with in the background.
  runningOutsideTurns(conversationId?: string): Item[] {
    return this.#all(
      `SELECT i.data, i.seq FROM items i INDEXED BY items_running LEFT JOIN turns t ON t.id = i.turn_id
       WHERE i.status = 'running'${conversationId ? ' AND i.conversation_id = ?' : ''} AND (t.status IS NULL OR t.status != 'running')`,
      conversationId ? [conversationId] : []
    );
  }

  /// Items an extension marked as waiting on something outside the conversation (`awaiting`), such
  /// as another conversation's answer, still running: the conversation goes on with them.
  awaitingItems(conversationId: string): Item[] {
    return this.#all(`SELECT data, seq FROM items INDEXED BY items_running WHERE conversation_id = ? AND status = 'running' AND json_extract(data, '$.data.awaiting') = 1`, [conversationId]);
  }

  /// One turn's items of one kind, such as its requests or an extension's record of it.
  turnItems(turnId: string, kind: string): Item[] {
    return this.#all('SELECT data, seq FROM items WHERE turn_id = ? AND kind = ? AND deleted = 0', [turnId, kind]);
  }

  /// Through the partial index of pending requests: left to itself, SQLite walks the
  /// conversation's items in position order to skip the sort, which reads every item of a long one.
  pendingRequests(conversationId?: string): Item[] {
    return conversationId
      ? this.#all(`SELECT data, seq FROM items INDEXED BY items_pending WHERE conversation_id = ? AND kind = 'request' AND status = 'pending' ORDER BY position`, [conversationId])
      : this.#all(`SELECT data, seq FROM items INDEXED BY items_pending WHERE kind = 'request' AND status = 'pending'`, []);
  }

  /// The subagents the agent started itself in turns still standing, and what each said last.
  subagents(conversationId: string): { item: Item; said: Item | null }[] {
    return this.#all<Item>(`SELECT i.data, i.seq FROM items i LEFT JOIN turns t ON t.id = i.turn_id
      WHERE i.conversation_id = ? AND i.kind = 'subagent' AND i.parent_id IS NULL AND i.deleted = 0 AND json_extract(t.data, '$.reverted') IS NULL
      ORDER BY i.position`, [conversationId]).map(item => ({
      item,
      said: this.#one(`SELECT data, seq FROM items INDEXED BY items_parent WHERE parent_id = ? AND kind = 'assistant' AND deleted = 0 ORDER BY position DESC LIMIT 1`, [item.id])
    }));
  }

  /// The steps inside an item, those inside them too, by position.
  innerItems(itemId: string): Item[] {
    return this.#all(`WITH RECURSIVE inside(id) AS (
        SELECT id FROM items INDEXED BY items_parent WHERE parent_id = ?
        UNION ALL SELECT i.id FROM items i INDEXED BY items_parent JOIN inside ON i.parent_id = inside.id)
      SELECT data, seq FROM items WHERE id IN (SELECT id FROM inside) AND deleted = 0 ORDER BY position`, [itemId]);
  }

  /// The messages sent, newest first, before `position`, each with its turn's answer; `typed`, only
  /// those the user typed, of turns still standing.
  prompts(conversationId: string, before: number, limit: number, typed: boolean): { item: Item; answer: string }[] {
    const only = typed ? `AND COALESCE(json_extract(data, '$.data.from.kind'), 'user') = 'user' AND json_extract(data, '$.data.from.via') IS NULL
      AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.id = items.turn_id AND json_extract(t.data, '$.reverted') IS NOT NULL)` : '';
    return this.#all<Item>(`SELECT data, seq FROM items WHERE conversation_id = ? AND position < ? AND kind = 'user' AND deleted = 0 AND parent_id IS NULL
      AND trim(COALESCE(json_extract(data, '$.data.text'), '')) != '' ${only}
      ORDER BY position DESC LIMIT ?`, [conversationId, before, limit]).map(item => {
      const answer = typed && item.turnId ? this.#statement(`SELECT substr(json_extract(data, '$.data.text'), 1, 400) AS text FROM items
        WHERE turn_id = ? AND parent_id IS NULL AND deleted = 0 AND kind = 'assistant' AND COALESCE(json_extract(data, '$.data.phase'), '') != 'commentary'
        ORDER BY position DESC LIMIT 1`).get(item.turnId) as Row | undefined : undefined;
      return { item, answer: typeof answer?.text === 'string' ? answer.text : '' };
    });
  }

  /// The first turn that ended after `after` and by `until`, of those still standing.
  firstEnded(conversationId: string, after: string, until: string): string | null {
    const row = this.#statement(`SELECT id FROM turns WHERE conversation_id = ? AND json_extract(data, '$.completedAt') > ? AND json_extract(data, '$.completedAt') <= ?
      AND json_extract(data, '$.reverted') IS NULL AND json_extract(data, '$.status') != 'cancelled' ORDER BY position LIMIT 1`)
      .get(conversationId, after, until) as Row | undefined;
    return row ? String(row.id) : null;
  }

  hasAttachments(conversationId: string, from: number, to: number): boolean {
    return this.#statement(`SELECT 1 FROM items WHERE conversation_id = ? AND position >= ? AND position < ? AND kind = 'user' AND parent_id IS NULL AND deleted = 0
      AND json_array_length(data, '$.data.attachments') > 0 LIMIT 1`).get(conversationId, from, to) !== undefined;
  }

  /// What can be searched of a conversation from `from` up to `to`: messages, answers, plans, notices
  /// a turn may have for its answer, and what turns told the user.
  words(conversationId: string, from: number, to: number): string[] {
    return (this.#statement(`SELECT json_extract(data, '$.data.text') AS text FROM items WHERE conversation_id = ? AND position >= ? AND position < ?
      AND kind IN ('user', 'assistant', 'notice', 'plan') AND parent_id IS NULL AND deleted = 0
      UNION ALL SELECT json_extract(data, '$.data.plan') FROM items WHERE conversation_id = ? AND position >= ? AND position < ?
      AND kind IN ('plan', 'request') AND parent_id IS NULL AND deleted = 0
      UNION ALL SELECT json_extract(t.data, '$.alert') FROM turns t WHERE t.id IN (SELECT turn_id FROM items WHERE conversation_id = ? AND position >= ? AND position < ?)
      AND json_extract(t.data, '$.alert') IS NOT NULL`)
      .all(conversationId, from, to, conversationId, from, to, conversationId, from, to) as Row[]).flatMap(row => typeof row.text === 'string' ? [row.text] : []);
  }

  nextItemPosition(conversationId: string): number {
    return this.#scalar('SELECT COALESCE(MAX(position), -1) + 1 AS value FROM items WHERE conversation_id = ?', [conversationId]);
  }

  // Tasks

  task(id: string): Task | null {
    return this.#one('SELECT data, seq FROM tasks WHERE id = ?', [id]);
  }

  taskByKey(key: string): Task | null {
    return this.#one('SELECT data, seq FROM tasks WHERE key = ?', [key]);
  }

  /// Scheduled tasks of these kinds due by `time`, earliest first.
  dueTasks(kinds: string[], time: number, limit: number): Task[] {
    if (!kinds.length) return [];
    return this.#all(
      `SELECT data, seq FROM tasks WHERE status = 'scheduled' AND due_at <= ? AND kind IN (${kinds.map(() => '?').join(', ')}) ORDER BY due_at LIMIT ?`,
      [time, ...kinds, limit]
    );
  }

  nextDue(kinds: string[]): number | null {
    if (!kinds.length) return null;
    const row = this.#statement(
      `SELECT MIN(due_at) AS value FROM tasks WHERE status = 'scheduled' AND kind IN (${kinds.map(() => '?').join(', ')})`
    ).get(...kinds) as Row;
    return row.value == null ? null : Number(row.value);
  }

  /// When the earliest scheduled task of any kind is due; null when none is.
  nextScheduled(): number | null {
    const row = this.#statement(`SELECT MIN(due_at) AS value FROM tasks WHERE status = 'scheduled'`).get() as Row;
    return row.value == null ? null : Number(row.value);
  }

  tasksWithStatus(status: Task['status']): Task[] {
    return this.#all('SELECT data, seq FROM tasks WHERE status = ?', [status]);
  }

  openTasks(conversationId: string): Task[] {
    return this.#all(
      `SELECT data, seq FROM tasks WHERE conversation_id = ? AND status IN ('scheduled', 'running') ORDER BY due_at`,
      [conversationId]
    );
  }

  tasksSince(conversationId: string, since: number): Task[] {
    return this.#all('SELECT data, seq FROM tasks WHERE conversation_id = ? AND seq > ? ORDER BY seq', [conversationId, since]);
  }

  // Extension state, attachments, receipts

  state<T>(scope: string, owner: string, key: string): T | null {
    const row = this.#statement('SELECT data FROM state WHERE scope = ? AND owner = ? AND key = ?').get(scope, owner, key) as Row | undefined;
    return row ? JSON.parse(String(row.data)) as T : null;
  }

  /// Every value one owner keeps in a scope.
  states<T>(scope: string, owner: string): T[] {
    return (this.#statement('SELECT data FROM state WHERE scope = ? AND owner = ?').all(scope, owner) as Row[])
      .map(row => JSON.parse(String(row.data)) as T);
  }

  attachment(id: string): Attachment | null {
    const row = this.#statement('SELECT data FROM attachments WHERE id = ?').get(id) as Row | undefined;
    return row ? JSON.parse(String(row.data)) as Attachment : null;
  }

  /// An earlier attachment of the conversation with the same bytes.
  sameAttachment(attachment: Attachment): Attachment | null {
    const row = this.#statement(`SELECT data FROM attachments WHERE conversation_id = ? AND id != ?
      AND json_extract(data, '$.sha256') = ? ORDER BY created_at LIMIT 1`).get(attachment.conversationId, attachment.id, attachment.sha256) as Row | undefined;
    return row ? JSON.parse(String(row.data)) as Attachment : null;
  }

  /// Attachments no message refers to, uploaded before `olderThan` and not held in a draft since
  /// `heldBefore`, found away from the Host's only thread (`unused-attachments.ts`). That thread
  /// reads the database as it was when it began: what was written since is read here, so a message
  /// that came meanwhile keeps what it shows.
  async unusedAttachments(olderThan: Date, heldBefore = olderThan): Promise<Attachment[]> {
    const since = this.#currentSeq();
    return this.#referredSince(await this.#unusedThen(olderThan, heldBefore), since);
  }

  /// Removes the records of attachments no message refers to, and returns them, so their files go
  /// too. The last look and the removal are one step: nothing writes between them.
  async removeUnusedAttachments(olderThan: Date, heldBefore = olderThan): Promise<Attachment[]> {
    const since = this.#currentSeq();
    const unused = this.#referredSince(await this.#unusedThen(olderThan, heldBefore), since);
    for (const attachment of unused) this.removeAttachment(attachment.id);
    return unused;
  }

  #unusedThen(olderThan: Date, heldBefore: Date): Promise<Attachment[]> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./unused-attachments.ts', import.meta.url), {
        workerData: { path: this.#path, olderThan: olderThan.toISOString(), heldBefore: heldBefore.toISOString() }
      });
      worker.unref();
      worker.once('message', (rows: string[]) => resolve(rows.map(row => JSON.parse(row) as Attachment)));
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`查找未使用的附件时退出：${code}`)));
    });
  }

  /// Still in a draft on an app, as of `at`: those this Host has.
  holdAttachments(ids: string[], at: Date): void {
    for (const id of ids) this.#run(`UPDATE attachments SET data = json_set(data, '$.heldAt', ?) WHERE id = ?`, [at.toISOString(), id]);
  }

  /// `found` less those a turn or item written after sequence number `since` names.
  #referredSince(found: Attachment[], since: number): Attachment[] {
    if (!found.length) return found;
    const written = this.#statement('SELECT data FROM items WHERE seq > ? UNION ALL SELECT data FROM turns WHERE seq > ?')
      .all(since, since).map(row => String((row as Row).data));
    return found.filter(attachment => !written.some(data => data.includes(attachment.id)));
  }

  #currentSeq(): number {
    const row = this.#statement(`SELECT value FROM meta WHERE key = 'seq'`).get() as Row | undefined;
    return Number(row?.value ?? 0);
  }

  removeAttachment(id: string): void {
    this.#run('DELETE FROM attachments WHERE id = ?', [id]);
  }

  insertAttachment(attachment: Attachment): void {
    this.#run('INSERT INTO attachments (id, conversation_id, created_at, data) VALUES (?, ?, ?, ?)',
      [attachment.id, attachment.conversationId, attachment.createdAt, JSON.stringify(attachment)]);
  }

  receipt<T>(requestId: string): T | null {
    const row = this.#statement('SELECT data FROM receipts WHERE request_id = ?').get(requestId) as Row | undefined;
    return row ? JSON.parse(String(row.data)) as T : null;
  }

  saveReceipt(requestId: string, result: unknown): void {
    this.#run('INSERT OR REPLACE INTO receipts (request_id, created_at, data) VALUES (?, ?, ?)', [requestId, now(), JSON.stringify(result)]);
  }

  /// Finished tasks have no further use once they are old.
  pruneTasks(olderThan: Date): void {
    this.#run(`DELETE FROM tasks WHERE status IN ('done', 'failed', 'cancelled') AND due_at < ?`, [olderThan.getTime()]);
  }

  /// Receipts only guard retries of a request that may have been lost in transit.
  pruneReceipts(olderThan: Date): void {
    this.#run('DELETE FROM receipts WHERE created_at < ?', [olderThan.toISOString()]);
  }

  close(): void {
    this.#db.close();
  }

  #bumpSeq(): number {
    const row = this.#statement(`UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'seq' RETURNING value`).get() as Row;
    return Number(row.value);
  }

  #meta(key: string): string | null {
    const row = this.#statement('SELECT value FROM meta WHERE key = ?').get(key) as Row | undefined;
    return row ? String(row.value) : null;
  }

  #setMeta(key: string, value: string): void {
    this.#run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [key, value]);
  }

  #statement(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  #run(sql: string, values: SQLInputValue[]): void {
    this.#statement(sql).run(...values);
  }

  #scalar(sql: string, values: SQLInputValue[]): number {
    return Number((this.#statement(sql).get(...values) as Row).value);
  }

  #one<T>(sql: string, values: SQLInputValue[]): T | null {
    const row = this.#statement(sql).get(...values) as Row | undefined;
    return row ? record<T>(row) : null;
  }

  #all<T>(sql: string, values: SQLInputValue[]): T[] {
    return (this.#statement(sql).all(...values) as Row[]).map(row => record<T>(row));
  }
}

function record<T>(row: Row): T {
  return { ...JSON.parse(String(row.data)), seq: Number(row.seq) } as T;
}
