import type { CodexAppServer } from './client.ts';
import type { Log } from '../../contracts/extensions.ts';
import { errorText } from '../../contracts/errors.ts';

const MAX_DEPTH = 16;

interface ThreadInfo {
  parent: string | null;
  active: boolean;
  subagent: boolean;
}

export interface UnsubscribeOptions {
  server: CodexAppServer;
  threadId: string;
  activeSessions?: () => ReadonlySet<string>;
  stillClosing?: () => boolean;
  log: Log;
}

// Codex 0.178.0 and 0.179.0 bug (measured 2026-12-20): a subagent that ran code_mode stays loaded
// after its parent unsubscribes, holding onto MCP and repl processes; remove once Codex fixes this.
export async function unsubscribeThread(options: UnsubscribeOptions): Promise<void> {
  const { server, threadId, log } = options;
  const stillClosing = options.stillClosing ?? (() => true);
  if (!server.alive || !stillClosing()) return;

  const descendants = await idleDescendants(options, stillClosing);
  if (!server.alive || !stillClosing()) return;

  for (const childId of descendants) {
    if (!server.alive || !stillClosing()) return;
    await server.request('thread/unsubscribe', { threadId: childId }).catch(error => {
      log('codex.unsubscribe.failed', { threadId: childId, parentThreadId: threadId, error: errorText(error) });
    });
  }

  if (!server.alive || !stillClosing()) return;
  await server.request('thread/unsubscribe', { threadId }).catch(error => {
    log('codex.unsubscribe.failed', { threadId, error: errorText(error) });
  });
}

async function idleDescendants(options: UnsubscribeOptions, stillClosing: () => boolean): Promise<string[]> {
  const { server, threadId, log } = options;
  let loaded: string[];
  try {
    const response = await server.request('thread/loaded/list', {});
    loaded = Array.isArray(response?.data) ? response.data.filter((id: unknown): id is string => typeof id === 'string') : [];
  } catch (error) {
    log('codex.unsubscribe.list_failed', { threadId, error: errorText(error) });
    return [];
  }
  if (!stillClosing()) return [];

  const occupied = options.activeSessions ? options.activeSessions() : new Set<string>();
  const candidates = loaded.filter(id => id !== threadId && !occupied.has(id));
  if (!candidates.length) return [];

  const cache = new Map<string, ThreadInfo | null>();
  const readInfo = async (id: string): Promise<ThreadInfo | null> => {
    if (cache.has(id)) return cache.get(id) ?? null;
    try {
      const response = await server.request('thread/read', { threadId: id, includeTurns: false });
      const info = parseThreadInfo(response?.thread);
      if (info.subagent && !info.parent) log('codex.unsubscribe.owner_unknown', { threadId, candidate: id });
      cache.set(id, info);
      return info;
    } catch (error) {
      log('codex.unsubscribe.read_failed', { threadId, candidate: id, error: errorText(error) });
      cache.set(id, null);
      return null;
    }
  };

  await Promise.all(candidates.map(id => readInfo(id)));
  if (!stillClosing()) return [];

  const matched = new Map<string, { depth: number; chain: string[]; active: boolean }>();
  for (const id of candidates) {
    const entry = cache.get(id);
    if (!entry?.parent) continue;
    const chain: string[] = [];
    const seen = new Set<string>([id]);
    let current: string | null = entry.parent;
    let owns = false;
    for (let depth = 1; current && depth <= MAX_DEPTH; depth += 1) {
      if (current === threadId) {
        owns = true;
        matched.set(id, { depth, chain, active: entry.active });
        break;
      }
      if (seen.has(current) || occupied.has(current)) break;
      seen.add(current);
      chain.push(current);
      const next = await readInfo(current);
      if (!stillClosing()) return [];
      current = next?.parent ?? null;
    }
    if (!owns) continue;
  }

  const protectedIds = new Set<string>();
  for (const [id, entry] of matched) {
    if (!entry.active) continue;
    log('codex.unsubscribe.child_active', { threadId, childThreadId: id });
    protectedIds.add(id);
    for (const ancestor of entry.chain) protectedIds.add(ancestor);
  }

  return [...matched.entries()]
    .filter(([id]) => !protectedIds.has(id))
    .sort((a, b) => b[1].depth - a[1].depth)
    .map(([id]) => id);
}

function parseThreadInfo(thread: unknown): ThreadInfo {
  const record = thread && typeof thread === 'object' ? thread as Record<string, any> : null;
  const source = record?.source && typeof record.source === 'object' ? record.source as Record<string, any> : null;
  const spawn = source?.subAgent?.thread_spawn ?? source?.subagent?.thread_spawn ?? null;
  const parent = nonEmpty(record?.parentThreadId) ?? nonEmpty(spawn?.parent_thread_id);
  const subagent = Boolean(parent || record?.threadSource === 'subagent' || source?.subAgent || source?.subagent);
  const active = record?.status?.type === 'active';
  return { parent, active, subagent };
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
