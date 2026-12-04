import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { HistoryReadOptions, NativeHistory, NativeSessionSummary, SessionListing } from '../../contracts/agents.ts';
import { HostError } from '../../contracts/errors.ts';
import { dshHome } from './deepseek-home.ts';
import { acpTurns } from './history.ts';
import type { AcpHistorySource } from './session.ts';

/// The session log DeepSeek Harness 0.2 writes: `$DSH_HOME/sessions/<folder>/<id>/session.v4.jsonl.zstd`,
/// one JSON record a line, compressed a frame at a time. Its ACP server offers no `session/load`,
/// so its sessions are read here. A log it cannot read is left out of the list; when there are
/// sessions and none of them can be read, the format is said to have changed, not that there are none.
const LOG = 'session.v4.jsonl.zstd';
const FORMAT_CHANGED = 'DeepSeek Harness 的会话格式变了，暂时读不了旧会话';

interface DshRecord { type: string; time?: number; data?: Record<string, any>; [key: string]: unknown }

/// A session folder, with its log of this version or null when it has only another's.
interface Found { id: string; file: string | null }

type Listed = NativeSessionSummary & { root: boolean };

/// DeepSeek Harness's own session files, listed and read back as the protocol's updates would
/// have shown them, so an imported session reads as it ran. Subagents' sessions are left out.
export function deepSeekHistory(environment: () => Promise<NodeJS.ProcessEnv>, transform?: (update: SessionUpdate) => SessionUpdate | null): AcpHistorySource {
  const home = async () => dshHome(await environment());
  /// Each log's summary, by its path, while its size and time stay the same: listing reads every log.
  const summaries = new Map<string, { mtimeMs: number; size: number; summary: Listed | null }>();
  const summary = async (found: Found): Promise<Listed | null> => {
    if (!found.file) return null;
    const file = found.file;
    const now = await stat(file).catch(() => null);
    if (!now) return null;
    const kept = summaries.get(file);
    if (kept && kept.mtimeMs === now.mtimeMs && kept.size === now.size) return kept.summary;
    const records = await readLog(file).catch(() => null);
    const listed = records ? { ...summaryOf(found.id, records), root: !(Number(records[0]?.delegationDepth) > 0) } : null;
    summaries.set(file, { mtimeMs: now.mtimeMs, size: now.size, summary: listed });
    return listed;
  };
  return {
    list: async ({ limit, cwd, query, archived }: SessionListing): Promise<NativeSessionSummary[]> => {
      if (archived) return [];
      const wanted = cwd ? await realpath(cwd).catch(() => cwd) : null;
      const words = query?.trim().toLowerCase() ?? '';
      const sessions = await sessionFolders(await home());
      const read: Listed[] = [];
      for (const found of sessions) {
        const listed = await summary(found);
        if (listed) read.push(listed);
      }
      if (sessions.length && !read.length) throw new Error(FORMAT_CHANGED);
      const kept = [];
      for (const listed of read) {
        if (!listed.root) continue;
        if (wanted && await realpath(listed.cwd).catch(() => listed.cwd) !== wanted) continue;
        if (words && !listed.title.toLowerCase().includes(words) && !listed.cwd.toLowerCase().includes(words)) continue;
        const { root: _root, ...entry } = listed;
        kept.push(entry);
      }
      return kept.sort((one, other) => (other.updatedAt ?? '').localeCompare(one.updatedAt ?? '')).slice(0, Math.max(0, limit));
    },
    read: async (nativeId: string, _options?: HistoryReadOptions): Promise<NativeHistory> => {
      const found = await sessionFolder(await home(), nativeId);
      if (!found) throw new HostError('not_found', '找不到这个 DeepSeek 会话');
      if (!found.file) throw new Error(FORMAT_CHANGED);
      const records = await readLog(found.file).catch(() => { throw new Error(FORMAT_CHANGED); });
      return { ...summaryOf(nativeId, records), ...historyOf(nativeId, records, transform) };
    },
    stop: async () => undefined
  };
}

/// Every session folder, by the folder of the directory it ran in.
async function sessionFolders(home: string): Promise<Found[]> {
  const root = join(home, 'sessions');
  const found: Found[] = [];
  for (const folder of await directories(root)) {
    for (const session of await directories(join(root, folder))) {
      const kept = await logOf(join(root, folder, session), session);
      if (kept) found.push(kept);
    }
  }
  return found;
}

/// One session's folder, looked for by its id in each directory's folder.
async function sessionFolder(home: string, nativeId: string): Promise<Found | null> {
  const root = join(home, 'sessions');
  for (const folder of await directories(root)) {
    const kept = await logOf(join(root, folder, nativeId), nativeId);
    if (kept) return kept;
  }
  return null;
}

async function logOf(path: string, id: string): Promise<Found | null> {
  const files = await readdir(path).catch(() => null);
  if (files?.includes(LOG)) return { id, file: join(path, LOG) };
  return files?.some(name => /^session\.v\d+\./.test(name)) ? { id, file: null } : null;
}

async function directories(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  return entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
}

async function readLog(file: string): Promise<DshRecord[]> {
  // Decompressed here rather than on the thread pool: a frame is one write, and 300 logs of 400
  // frames each took 3 s that way against 2 s here, blocking up to 182 ms against 75 (2026-12-04).
  const records = zstdFrames(await readFile(file)).map(frame => zstdDecompressSync(frame).toString('utf8')).join('').split('\n').filter(Boolean).map(line => JSON.parse(line) as DshRecord);
  if (records[0]?.type !== 'session' || records[0].version !== 4) throw new Error('header');
  return records;
}

/// The frames of a zstd stream, each to decompress on its own: Node's decompression stops after
/// the first, and the log appends one per write. A frame cut off at the end, a write that did not
/// finish, is left out.
export function zstdFrames(bytes: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  let at = 0;
  while (at + 4 <= bytes.length) {
    const magic = bytes.readUInt32LE(at);
    if ((magic & 0xfffffff0) === 0x184d2a50) { at += 8 + bytes.readUInt32LE(at + 4); continue; }
    if (magic !== 0xfd2fb528) throw new Error('not a zstd frame');
    const start = at;
    const descriptor = bytes[at + 4]!;
    const single = (descriptor >> 5) & 1;
    at += 5 + (single ? 0 : 1) + [0, 1, 2, 4][descriptor & 3]! + [single, 2, 4, 8][descriptor >> 6]!;
    for (let last = 0; !last && at + 3 <= bytes.length;) {
      const header = bytes.readUIntLE(at, 3);
      last = header & 1;
      const type = (header >> 1) & 3;
      if (type === 3) throw new Error('reserved zstd block');
      at += 3 + (type === 1 ? 1 : header >> 3);
      if (!last) continue;
      if ((descriptor >> 2) & 1) at += 4;
      if (at <= bytes.length) frames.push(bytes.subarray(start, at));
    }
  }
  return frames;
}

function summaryOf(nativeId: string, records: DshRecord[]): NativeSessionSummary {
  const header = records[0]!;
  const title = [...records].reverse().find(record => record.type === 'session/title')?.data?.title;
  const last = records.reduce((latest, record) => Math.max(latest, Number(record.time) || 0), Number(header.createdAt) || 0);
  return {
    nativeId, title: typeof title === 'string' ? title : '', cwd: String(header.cwd ?? ''),
    createdAt: header.createdAt ? new Date(Number(header.createdAt)).toISOString() : null,
    updatedAt: last ? new Date(last).toISOString() : null
  };
}

/// The log as the protocol's updates, through the same mapping as a live session, each turn with
/// its own times, ending and model.
function historyOf(nativeId: string, records: DshRecord[], transform?: (update: SessionUpdate) => SessionUpdate | null): Pick<NativeHistory, 'model' | 'turns'> {
  const updates: SessionUpdate[] = [];
  const turns = new Map<number, { startedAt: string | null; completedAt: string | null; status: 'completed' | 'interrupted' | 'failed'; model: string | null }>();
  /// The turn each message the user sent ran in, in order.
  const asked: number[] = [];
  let turn = 0;
  let model: string | null = null;
  let lastMessage: string | null = null;
  const at = (record: DshRecord) => (record.time ? new Date(record.time).toISOString() : null);
  for (const record of records) {
    const data = record.data ?? {};
    switch (record.type) {
      case 'turn/start':
        turn = Number(data.turn) || turn + 1;
        turns.set(turn, { startedAt: at(record), completedAt: null, status: 'interrupted', model });
        break;
      case 'turn/end': {
        const entry = turns.get(Number(data.turn) || turn);
        const reason = data.reason?.kind;
        if (entry) Object.assign(entry, { completedAt: at(record), status: reason === 'completed' ? 'completed' : reason === 'failed' || reason === 'error' ? 'failed' : 'interrupted', model });
        break;
      }
      case 'request/context':
        // As its ACP server names a model choice: the provider and the model.
        if (typeof data.model === 'string') model = JSON.stringify([String(data.provider ?? 'deepseek-official'), data.model]);
        break;
      case 'user/message': {
        if (data.source?.kind !== 'user') break;
        const id = typeof data.id === 'string' ? data.id : null;
        if (id === null || id !== lastMessage) asked.push(turn);
        lastMessage = id;
        for (const block of data.content ?? []) {
          const content = block.type === 'text'
            ? { type: 'text' as const, text: String(block.text ?? '') }
            : { type: 'resource_link' as const, name: String(block.name ?? block.filename ?? '附件'), uri: String(block.uri ?? block.url ?? block.name ?? '') };
          updates.push({ sessionUpdate: 'user_message_chunk', content, ...(id ? { messageId: id } : {}) });
        }
        break;
      }
      case 'assistant/message':
        for (const block of data.message?.content ?? []) {
          if (block.type === 'text') updates.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: String(block.text ?? '') } });
          else if (block.type === 'thinking' || block.type === 'reasoning') {
            updates.push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: String(block.thinking ?? block.text ?? '') } });
          } else if (block.type === 'tool-call') {
            updates.push({ sessionUpdate: 'tool_call', toolCallId: String(block.id), title: String(block.name ?? ''), kind: 'other', status: 'in_progress', rawInput: parsed(block.arguments) });
          }
        }
        break;
      case 'tool/result': {
        const message = data.message ?? {};
        const text = (message.content ?? []).filter((block: any) => block.type === 'text').map((block: any) => String(block.text)).join('\n');
        updates.push({
          sessionUpdate: 'tool_call_update', toolCallId: String(message.toolCallId), status: message.isError ? 'failed' : 'completed',
          content: [{ type: 'content', content: { type: 'text', text } }]
        });
        break;
      }
    }
  }
  const read = acpTurns(updates, { prefix: nativeId, ...(transform ? { transform } : {}) });
  return {
    model,
    // Each message the user sent starts a turn here; its times and ending are the turn it ran in.
    turns: read.map((entry, index) => {
      const ran = asked.length === read.length ? turns.get(asked[index]!) : undefined;
      return ran ? { ...entry, status: ran.status, model: ran.model, startedAt: ran.startedAt, completedAt: ran.completedAt } : entry;
    })
  };
}

function parsed(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return (value ?? {}) as Record<string, unknown>;
  try { return JSON.parse(value) as Record<string, unknown>; } catch { return { arguments: value }; }
}
