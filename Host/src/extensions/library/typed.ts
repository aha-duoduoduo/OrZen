import type { HostApi } from '../../contracts/extensions.ts';
import type { Item, Sender } from '../../contracts/records.ts';
import { zoneOf } from '../shared/time.ts';
import { searchExcerpt } from './excerpt.ts';

const SPAN = 2_000;

interface TypedHit {
  conversationId: string;
  title: string;
  itemId: string;
  at: string;
  snippet: string;
  /// The user took the turn back later.
  reverted?: true;
}

/// Only what the user wrote: who checks whether the user agreed to something must not be answered
/// with an agent's words saying so. It reads to the end however long that takes, as "not found" has
/// to mean it is not there; `more` is true when `count` ended it first.
export async function searchTyped(host: HostApi, query: string, count: number, signal: AbortSignal): Promise<{ found: TypedHit[]; more: boolean; timeZone: string }> {
  const text = query.trim();
  const found: TypedHit[] = [];
  const timeZone = zoneOf(null);
  for (let below: number | null = null; text && !signal.aborted;) {
    const stretch = host.read.searchStretch(text, below, SPAN, { fromUser: true });
    for (const { item } of stretch.found) {
      const words = typedIn(item);
      if (!words.toLowerCase().includes(text.toLowerCase())) continue;
      if (found.length === count) return { found, more: true, timeZone };
      found.push({
        conversationId: item.conversationId, title: host.read.conversation(item.conversationId)?.title ?? '', itemId: item.id,
        at: new Date(item.createdAt).toLocaleString('sv-SE', { timeZone }), snippet: searchExcerpt(words, text),
        ...(item.turnId && host.read.turn(item.turnId)?.reverted ? { reverted: true as const } : {})
      });
    }
    below = stretch.next;
    if (below === null) break;
    await new Promise(resolve => setImmediate(resolve));
  }
  return { found, more: false, timeZone };
}

/// Without the passages quoted in it, which the app puts in as Markdown quotes: they are mostly an
/// agent's.
function typedIn(item: Item): string {
  const from = item.data.from as Extract<Sender, { kind: 'user' }>;
  const words = from.via ? from.typed ?? '' : String(item.data.text ?? '');
  return words.split('\n').filter(line => !/^\s*>/.test(line)).join('\n').trim();
}
