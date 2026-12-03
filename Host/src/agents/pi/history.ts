import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { HistoryTurn, NativeHistory, NativeSessionSummary } from '../../contracts/agents.ts';
import { parseObject } from '../jsonl.ts';
import { textParts } from '../tools.ts';
import { PiEventMapper } from './mapping.ts';
import type { PiRecord } from './rpc.ts';
import { findSession } from './sessions.ts';

const HEAD_BYTES = 64 * 1024;

type Entry = Record<string, any> & { type: string; id?: string; parentId?: string | null };

/// Sessions newest first, each read only as far as its header and first message.
export async function piSessions(directory: string, limit: number, cwd: string | null): Promise<NativeSessionSummary[]> {
  const files = (await Promise.all((await readdir(directory).catch(() => [] as string[])).map(async folder =>
    (await readdir(join(directory, folder)).catch(() => [] as string[])).filter(name => name.endsWith('.jsonl')).map(name => join(directory, folder, name))
  ))).flat();
  const dated = await Promise.all(files.map(async path => ({ path, modified: (await stat(path)).mtimeMs })));
  const sessions: NativeSessionSummary[] = [];
  for (const { path, modified } of dated.sort((a, b) => b.modified - a.modified)) {
    if (sessions.length >= limit) break;
    const lines = entriesOf(await head(path));
    const header = lines[0];
    if (header?.type !== 'session' || (cwd && header.cwd !== cwd)) continue;
    const named = lines.find(entry => entry.type === 'session_info' && entry.name);
    const first = lines.find(entry => entry.type === 'message' && entry.message?.role === 'user');
    sessions.push({
      nativeId: String(header.id), title: String(named?.name ?? (first ? textParts(first.message.content) : '')).slice(0, 200),
      cwd: String(header.cwd ?? ''), createdAt: header.timestamp ?? null, updatedAt: new Date(modified).toISOString()
    });
  }
  return sessions;
}

/// The session's active branch, from its root to the last entry, turned into turns through the
/// mapping live events take. A turn starts at each user message, whose entry is the turn's anchor,
/// as it is live; a tool call with no result was cut off.
export async function piHistory(directory: string, nativeId: string): Promise<NativeHistory> {
  const path = await find(directory, nativeId);
  const [header, ...entries] = entriesOf(await readFile(path, 'utf8'));
  if (header?.type !== 'session') throw new Error('Pi 会话文件格式不对');
  const byId = new Map(entries.filter(entry => entry.id).map(entry => [entry.id!, entry]));
  const branch: Entry[] = [];
  for (let entry: Entry | undefined = entries.at(-1); entry; entry = entry.parentId ? byId.get(entry.parentId) : undefined) branch.unshift(entry);
  const mapper = new PiEventMapper(`${nativeId.slice(0, 8)}-import`);
  const turns: HistoryTurn[] = [];
  let model: string | null = null;
  for (const entry of branch) {
    const message = entry.type === 'message' ? entry.message : null;
    if (!message) continue;
    const turn = turns.at(-1);
    if (message.role === 'user') {
      mapper.beginTurn();
      turns.push({ text: textParts(message.content), status: 'completed', items: [], model: null, nativeTurnId: entry.id ?? null, startedAt: entry.timestamp ?? null, completedAt: entry.timestamp ?? null });
      continue;
    }
    if (!turn) continue;
    turn.completedAt = entry.timestamp ?? turn.completedAt;
    if (message.role === 'assistant' && message.provider && message.model) turn.model = model = `${message.provider}/${message.model}`;
    if (message.role === 'assistant' && message.stopReason === 'aborted') turn.status = 'interrupted';
    for (const event of liveEvents(message).flatMap(record => mapper.map(record))) {
      if (event.type !== 'item') continue;
      const item = turn.items.find(existing => existing.nativeId === event.nativeId);
      if (item) Object.assign(item, { status: event.status, data: { ...item.data, ...event.data } });
      else turn.items.push({ nativeId: event.nativeId, kind: event.kind, status: event.status, data: event.data });
    }
  }
  for (const item of turns.flatMap(turn => turn.items)) if (item.status === 'running') item.status = 'interrupted';
  const name = entries.findLast(entry => entry.type === 'session_info' && entry.name)?.name?.trim();
  return {
    nativeId: String(header.id), title: name || (turns[0]?.text.split('\n')[0]?.slice(0, 200) ?? ''), named: Boolean(name), cwd: String(header.cwd ?? ''),
    createdAt: header.timestamp ?? null, updatedAt: turns.at(-1)?.completedAt ?? header.timestamp ?? null, model, turns
  };
}

/// A message of the session file as the events that bring it live: an answer ends, its tool calls
/// start, a tool's result ends its call.
function liveEvents(message: PiRecord): PiRecord[] {
  if (message.role === 'assistant') {
    const calls = (Array.isArray(message.content) ? message.content as PiRecord[] : []).filter(block => block.type === 'toolCall');
    return [
      { type: 'message_end', message },
      ...calls.map(call => ({ type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args: call.arguments ?? {} }))
    ];
  }
  if (message.role === 'toolResult') {
    return [{ type: 'tool_execution_end', toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError, result: message }];
  }
  return [];
}

async function find(directory: string, nativeId: string): Promise<string> {
  const path = await findSession(directory, nativeId);
  if (!path) throw new Error('找不到这个 Pi 会话');
  return path;
}

async function head(path: string): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    return bytesRead < HEAD_BYTES ? text : text.slice(0, text.lastIndexOf('\n'));
  } finally {
    await handle.close();
  }
}

function entriesOf(text: string): Entry[] {
  return text.split('\n').flatMap(line => (parseObject(line) as Entry | null) ?? []);
}
