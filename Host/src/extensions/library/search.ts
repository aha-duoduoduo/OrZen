import type { HostApi } from '../../contracts/extensions.ts';
import type { Conversation, Item } from '../../contracts/records.ts';
import { searchExcerpt } from './excerpt.ts';

interface MessageHit {
  conversation: Conversation;
  itemId: string;
  turnId: string | null;
  position: number;
  snippet: string;
  at: string;
}

/// Rows read in one stretch: about 10 milliseconds of the Host's time on the scale-test database
/// (1.2 million items), 70 at the most, so a search never holds up answers and requests longer.
const SPAN = 2_000;
/// How long one page keeps looking before it answers with what it found and where to go on: a
/// word that is rare or absent would otherwise read the whole table first.
const BUDGET = 1_500;

/// Messages and answers containing `query`, newest first, a stretch of the table at a time with
/// other work let run between: up to `count`, or what `budget` milliseconds find. `cursor` is
/// where the next page starts, null once the oldest row was read.
export async function scan(host: HostApi, query: string, options: { count: number; cursor: number | null; cwd?: string }):
  Promise<{ found: Item[]; cursor: number | null }> {
  const found: Item[] = [];
  const started = Date.now();
  let below = options.cursor;
  for (;;) {
    const stretch = host.read.searchStretch(query, below, SPAN, options.cwd);
    for (const { item, row } of stretch.found) {
      found.push(item);
      // Full: the next page starts below this row, without reading on for nothing.
      if (found.length === options.count) return { found, cursor: row };
    }
    below = stretch.next;
    if (below === null || Date.now() - started > BUDGET) return { found, cursor: below };
    await new Promise(resolve => setImmediate(resolve));
  }
}

/// Messages only, a page at a time, for a search the user asks to make of message text: titles
/// stay a local, immediate search in the app. Item identity lets a result open the actual
/// message, including one in an archived conversation. A page ends with `cursor`, passed back
/// for the next, null when no rows are left.
export async function searchPage(host: HostApi, params: Record<string, unknown>) {
  const query = String(params.query ?? '').trim();
  const count = integer(params.limit, 20, 100);
  const cursor = Number.isSafeInteger(params.cursor) && Number(params.cursor) > 0 ? Number(params.cursor) : null;
  if (!query) return { hits: [], cursor: null };
  const cwd = typeof params.cwd === 'string' ? params.cwd : undefined;
  const page = await scan(host, query, { count, cursor, cwd });
  const hits: MessageHit[] = [];
  for (const item of page.found) {
    const conversation = host.read.conversation(item.conversationId);
    if (!conversation || conversation.deletedAt) continue;
    hits.push({ conversation, itemId: item.id, turnId: item.turnId, position: item.position,
      snippet: searchExcerpt(String(item.data.text ?? ''), query), at: item.createdAt });
  }
  return { hits, cursor: page.cursor };
}

/// A count a client or an agent asked for, from 1 to `maximum`; `fallback` when it gave none.
export function integer(value: unknown, fallback: number, maximum: number) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? Math.min(parsed, maximum) : fallback;
}
