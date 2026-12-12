import type { Turn } from '../contracts/records.ts';
import type { Store } from '../store/store.ts';
import type { Writer } from '../store/writer.ts';
import * as transitions from './transitions/index.ts';

/// Models of an agent known by other names now: the conversations that use them, and the turns
/// that ran them, are written with the new ones. A session already open keeps the name it opened
/// with until it opens again.
export function renameModels(store: Store, write: <T>(body: (tx: Writer) => T) => T, agent: string, names: Record<string, string>): { conversations: number; turns: number } {
  const renamed = store.conversations({ includeArchived: true }).filter(conversation =>
    conversation.agent === agent && conversation.model && Object.hasOwn(names, conversation.model));
  const named = (model: string | null) => model !== null && Object.hasOwn(names, model);
  const turns: string[] = [];
  for (let after: string | null = null, page: Turn[]; (page = store.turnsAfter(after, 1_000)).length; after = page.at(-1)!.id) {
    for (const turn of page) if (turn.agent === agent && (named(turn.model) || turn.usage?.some(entry => named(entry.model)))) turns.push(turn.id);
  }
  if (renamed.length || turns.length) {
    write(tx => {
      for (const conversation of renamed) transitions.updateConversation(tx, conversation.id, { model: names[conversation.model!]! });
      for (const turn of turns) transitions.renameTurnModels(tx, turn, names);
    });
  }
  return { conversations: renamed.length, turns: turns.length };
}
