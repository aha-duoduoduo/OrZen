import type { HistoryTurn, NativeHistory, NativeSessionSummary } from '../../contracts/agents.ts';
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
      ...(archived ? { archived: true } : {})
    });
    for (const thread of (response.data ?? []) as Record<string, any>[]) {
      if (thread.parentThreadId || thread.ephemeral || found.has(String(thread.id))) continue;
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
  return { ...summary(thread), model: typeof thread.model === 'string' ? thread.model : null, turns };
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
