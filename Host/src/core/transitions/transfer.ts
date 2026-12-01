import type { ConversationExport } from '../../contracts/extensions.ts';
import type { Conversation, ConversationKind } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { now } from './common.ts';

// Conversations that moved here from another machine.

export interface ReceivedPlace {
  cwd: string;
  kind: ConversationKind;
  /// The repository whose worktree `cwd` is in here (`Conversation.project`).
  project: string | null;
  /// The agent the top conversation goes on with, and its permission mode when it is not the one
  /// it ran on there.
  agent: string;
  permissionMode: string | null;
  from: { machine: string; name: string };
}

/// Writes another machine's conversations with their ids, all in the folder they work in here.
/// Turns keep what they say but no native session: each agent starts one of its own here, and is
/// handed what it has not seen.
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
