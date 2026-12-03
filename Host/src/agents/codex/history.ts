import type { HistoryTurn, NativeHistory, NativeSessionSummary } from '../../contracts/agents.ts';
import type { NativeSessionMetadata } from '../../contracts/records.ts';
import type { CodexAppServer } from './client.ts';
import { textParts } from '../tools.ts';
import { itemEvent } from './mapping.ts';

/// The longest a whole thread may take to read: one of hundreds of megabytes takes minutes.
const READ_TIMEOUT_MS = 10 * 60_000;

/// Threads the user started, newest first; subagent and ephemeral threads are left out. Codex
/// pages its list (at most 100 a page) and can list one thread twice, once per rollout file;
/// `query` is matched against titles by Codex itself, past the first page.
export async function codexSessions(server: CodexAppServer, limit: number, cwd: string | null, query = '', archived = false): Promise<NativeSessionSummary[]> {
  const found = new Map<string, NativeSessionSummary>();
  let cursor: string | null = null;
  do {
    const response: Record<string, any> = await server.request('thread/list', {
      limit: Math.min(100, limit), sortKey: 'updated_at', ...(cursor ? { cursor } : {}), ...(cwd ? { cwd } : {}), ...(query ? { searchTerm: query } : {}),
      // The server defaults to interactive sessions when no kinds are given.
      sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'],
      ...(archived ? { archived: true } : {})
    });
    for (const thread of (response.data ?? []) as Record<string, any>[]) {
      if (thread.parentThreadId || thread.source?.subAgent || thread.ephemeral || found.has(String(thread.id))) continue;
      found.set(String(thread.id), summary(thread));
      if (found.size >= limit) break;
    }
    cursor = typeof response.nextCursor === 'string' ? response.nextCursor : null;
  } while (cursor && found.size < limit);
  return [...found.values()];
}

/// A thread read back with its turns; items go through the same mapping as live ones.
export async function codexHistory(server: CodexAppServer, threadId: string): Promise<NativeHistory> {
  const { thread } = await server.request('thread/read', { threadId, includeTurns: true }, READ_TIMEOUT_MS);
  const turns: HistoryTurn[] = ((thread.turns ?? []) as Record<string, any>[]).map(turn => {
    const items = (turn.items ?? []) as Record<string, any>[];
    const prompt = items.find(item => item.type === 'userMessage');
    return {
      text: textParts(prompt?.content),
      status: turn.status === 'interrupted' ? 'interrupted' : turn.status === 'failed' ? 'failed' : 'completed',
      items: items.filter(item => item.type !== 'userMessage').flatMap(item => {
        const event = itemEvent(threadId, item, 'completed');
        return event ? [{ nativeId: event.nativeId, parentNativeId: event.parentNativeId ?? null, kind: event.kind, status: event.status, data: event.data }] : [];
      }),
      model: null,
      nativeTurnId: typeof turn.id === 'string' ? turn.id : null,
      startedAt: time(turn.startedAt),
      completedAt: time(turn.completedAt)
    };
  });
  return { ...summary(thread), ...metadata(thread), model: typeof thread.model === 'string' ? thread.model : null, turns };
}

export async function codexSessionMetadata(server: CodexAppServer, threadId: string): Promise<NativeSessionMetadata> {
  const { thread } = await server.request('thread/read', { threadId, includeTurns: false });
  return metadata(thread);
}

function metadata(thread: Record<string, any>): NativeSessionMetadata {
  const source = thread.source;
  const kind = typeof source === 'string' ? source : typeof source?.custom === 'string' ? 'custom' : source?.subAgent ? 'subAgent' : null;
  const originator = typeof thread.originator === 'string' ? thread.originator : source?.custom;
  const client = typeof originator === 'string' ? originator.trim().slice(0, 120) : '';
  return {
    named: typeof thread.name === 'string' && Boolean(thread.name.trim()),
    ...(kind || client ? { source: { ...(kind ? { kind } : {}), ...(client ? { client } : {}) } } : {})
  };
}

function summary(thread: Record<string, any>): NativeSessionSummary {
  return {
    nativeId: String(thread.id), title: String(thread.name ?? thread.preview ?? ''), cwd: String(thread.cwd ?? ''),
    createdAt: time(thread.createdAt), updatedAt: time(thread.updatedAt ?? thread.recencyAt)
  };
}

function time(seconds: unknown): string | null {
  return typeof seconds === 'number' && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
}
