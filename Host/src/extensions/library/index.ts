import type { Extension, HostApi } from '../../contracts/extensions.ts';
import type { Conversation } from '../../contracts/records.ts';
import { integer } from '../shared/limits.ts';
import { searchExcerpt } from './excerpt.ts';
import { scan, searchPage } from './search.ts';
import { searchTyped } from './typed.ts';

interface SearchHit {
  conversationId: string;
  title: string;
  agent: string;
  itemId: string | null;
  snippet: string;
  at: string;
}

export function library(): Extension {
  return {
    name: 'library',
    setup(host) {
      host.method('searchPage', params => searchPage(host, params));

      host.tool({
        name: 'search_conversations',
        description: 'Searches earlier conversations on this machine, across every agent, by words in their titles and messages. With from_user, only in what the user wrote, archived conversations too: to check what the user said or agreed to. It never gives what an agent wrote, another conversation sent or a schedule; `query` is a few words as the user would have written them.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' }, from_user: { type: 'boolean' } }, required: ['query'] },
        async call(args, context) {
          const query = String(args.query ?? '');
          const limit = integer(args.limit, 20, 100);
          return JSON.stringify(args.from_user === true ? await searchTyped(host, query, limit, context.signal) : await search(host, query, limit), null, 2);
        }
      });
    }
  };
}

async function search(host: HostApi, query: string, count: number): Promise<SearchHit[]> {
  const text = query.trim();
  if (!text) return [];
  const lower = text.toLowerCase();
  const hits = new Map<string, SearchHit>();
  for (const conversation of host.read.conversations({ includeArchived: true })) {
    if (conversation.title.toLowerCase().includes(lower)) hits.set(conversation.id, hit(conversation, null, conversation.title, conversation.activityAt));
  }
  for (const item of (await scan(host, text, { count: count * 5, cursor: null })).found) {
    if (hits.has(item.conversationId)) continue;
    const conversation = host.read.conversation(item.conversationId);
    if (conversation) hits.set(conversation.id, hit(conversation, item.id, searchExcerpt(String(item.data.text ?? ''), text), item.createdAt));
  }
  return [...hits.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, count);
}

function hit(conversation: Conversation, itemId: string | null, snippetText: string, at: string): SearchHit {
  return { conversationId: conversation.id, title: conversation.title, agent: conversation.agent, itemId, snippet: snippetText, at };
}

export default library;
