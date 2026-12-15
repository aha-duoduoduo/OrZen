import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Every row keeps its whole record as JSON in `data`; the other columns are copies of the fields
// queries use. New record fields need no migration, a new query needs at most an index. Values
// are checked in code, never with CHECK constraints, so adding one is not a table rebuild.
const MIGRATIONS = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE conversations (
    id TEXT PRIMARY KEY, parent_id TEXT, activity_at TEXT NOT NULL, archived_at TEXT,
    seq INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX conversations_seq ON conversations (seq);
  CREATE INDEX conversations_parent ON conversations (parent_id);
  CREATE TABLE threads (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, agent TEXT NOT NULL, native_id TEXT NOT NULL,
    seq INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX threads_conversation ON threads (conversation_id, agent);
  CREATE TABLE turns (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, thread_id TEXT, position INTEGER NOT NULL,
    status TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX turns_position ON turns (conversation_id, position);
  CREATE INDEX turns_seq ON turns (conversation_id, seq);
  CREATE INDEX turns_status ON turns (status);
  CREATE TABLE items (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, turn_id TEXT, parent_id TEXT,
    position INTEGER NOT NULL, native_id TEXT, kind TEXT NOT NULL, status TEXT NOT NULL,
    deleted INTEGER NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL,
    UNIQUE (conversation_id, native_id)
  );
  CREATE INDEX items_position ON items (conversation_id, position);
  CREATE INDEX items_seq ON items (conversation_id, seq);
  CREATE INDEX items_turn ON items (turn_id, status);
  CREATE INDEX items_pending ON items (conversation_id) WHERE kind = 'request' AND status = 'pending';
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT UNIQUE, conversation_id TEXT,
    status TEXT NOT NULL, due_at INTEGER NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX tasks_due ON tasks (status, due_at);
  CREATE INDEX tasks_conversation ON tasks (conversation_id, seq);
  CREATE TABLE state (
    scope TEXT NOT NULL, owner TEXT NOT NULL, key TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (scope, owner, key)
  );
  CREATE TABLE attachments (id TEXT PRIMARY KEY, conversation_id TEXT, created_at TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE receipts (request_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL);
  `,
  `
  CREATE INDEX IF NOT EXISTS items_running ON items (conversation_id) WHERE status = 'running';
  `,
  // 2026-10-29 Claude Code's terminal became a way of running Claude Code rather than an agent of
  // its own: what ran as it is Claude Code's, with run mode `terminal`. The changed conversations
  // and turns get a new sequence number, so apps hear of it.
  `
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'seq';
  UPDATE threads SET agent = 'claude-code', data = json_set(data, '$.agent', 'claude-code') WHERE agent = 'claude-code-terminal';
  UPDATE conversations SET data = json_set(data, '$.agent', 'claude-code', '$.runMode', 'terminal'),
    seq = COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'seq'), seq)
    WHERE json_extract(data, '$.agent') = 'claude-code-terminal';
  UPDATE turns SET data = json_set(data, '$.agent', 'claude-code', '$.runMode', 'terminal'),
    seq = COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'seq'), seq)
    WHERE json_extract(data, '$.agent') = 'claude-code-terminal';
  `,
  // 2026-11-29 the terminal way was removed, and with it run modes: Claude Code's conversations
  // and turns run through the SDK. The apps no longer read the field, so nobody need hear of it.
  `
  UPDATE conversations SET data = json_remove(data, '$.runMode') WHERE json_extract(data, '$.runMode') IS NOT NULL;
  UPDATE turns SET data = json_remove(data, '$.runMode') WHERE json_extract(data, '$.runMode') IS NOT NULL;
  `,
  // Earlier Antigravity imports used the time of import for each old answer.
  `
  UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'seq';
  UPDATE turns SET data = json_set(data, '$.startedAt', NULL, '$.completedAt', NULL),
    seq = COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'seq'), seq)
    WHERE json_extract(data, '$.imported') = 1 AND json_extract(data, '$.agent') = 'antigravity';
  `,
  // Where each conversation is cut into sections (`sections.ts`): an index, made again when it is
  // lost. The others find a turn's first items, the steps inside one and a conversation's subagents
  // without reading the rest.
  `
  CREATE TABLE sections (
    conversation_id TEXT NOT NULL, start INTEGER NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (conversation_id, start)
  ) WITHOUT ROWID;
  CREATE INDEX items_parent ON items (parent_id) WHERE parent_id IS NOT NULL;
  CREATE INDEX items_turn_top ON items (turn_id, position, kind) WHERE parent_id IS NULL AND deleted = 0;
  CREATE INDEX items_subagents ON items (conversation_id, position) WHERE kind = 'subagent' AND parent_id IS NULL;
  `
];

/// How many migrations this version has. The launcher backs the database up before it tries a
/// version whose number differs (`scripts/stage-runtime.ts` writes it to `schema.json`).
export const SCHEMA_VERSION = MIGRATIONS.length;

export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db: DatabaseSync): void {
  const current = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  for (let version = current; version < MIGRATIONS.length; version += 1) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRATIONS[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}
