import type { ConversationExport } from '../../contracts/extensions.ts';
import type { Conversation, ConversationKind } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { now } from './common.ts';

export interface ReceivedPlace {
  cwd: string;
  kind: ConversationKind;
  project: string | null;
  agent: string;
  permissionMode: string | null;
  from: { machine: string; name: string };
}

export function receiveConversations(tx: Writer, exported: ConversationExport, place: ReceivedPlace): Conversation {
  const time = now();
  const [top] = exported.conversations;
  if (!top) throw new Error('没有对话');
  let received: Conversation | null = null;
  for (const { project: _there, ...entry } of exported.conversations) {
    const sameAgent = entry.id !== top.id || place.agent === entry.agent;
    const saved = tx.putConversation({
      ...entry, cwd: place.cwd, kind: place.kind, ...(place.project ? { project: place.project } : {}), status: 'idle', continues: null, queueHeld: false, deletedAt: null,
      ...(sameAgent ? {} : { agent: place.agent, model: null, effort: null, permissionMode: place.permissionMode }),
      transferred: { from: place.from.machine, name: place.from.name, cwd: entry.cwd, at: time }
    });
    received ??= saved;
  }
  for (const turn of exported.turns) tx.putTurn({ ...turn, threadId: null });
  for (const item of exported.items) tx.putItem(item);
  return received!;
}
