import { isCompactCommand } from '../../contracts/agents.ts';
import type { Thread, Turn } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { newId } from '../../store/ids.ts';
import { HostError } from '../../contracts/errors.ts';
import { newThread, now } from './common.ts';

// Native sessions.

export function openThread(tx: Writer, input: Pick<Thread, 'conversationId' | 'agent' | 'model'> & { nativeId: string }): Thread {
  return tx.putThread(newThread(input));
}

/// History was written into the native session: it has seen up to `position`.
export function historySeen(tx: Writer, threadId: string, position: number): void {
  const thread = tx.read.thread(threadId);
  if (thread && position > thread.seenPosition) tx.putThread({ ...thread, seenPosition: position, unread: undefined });
}

/// A message given to the native session waits there, or the agent has begun on it.
export function messageRead(tx: Writer, threadId: string, itemId: string, read: boolean): void {
  const thread = tx.read.thread(threadId);
  if (!thread || Boolean(thread.unread?.includes(itemId)) === !read) return;
  const others = (thread.unread ?? []).filter(id => id !== itemId);
  tx.putThread({ ...thread, unread: read ? others.length ? others : undefined : [...others, itemId] });
}

/// A turn ended: the native session has seen everything up to now, but for what it was given and
/// did not begin on. A message that opened a turn brought it what it had not read before; not a
/// compaction command, which goes alone.
export function turnSeen(tx: Writer, thread: Thread, turn: Turn): void {
  const opening = turn.userItemId ? tx.read.item(turn.userItemId) : null;
  if (opening && thread.unread?.includes(opening.id)) return;
  const brought = opening && !isCompactCommand(turn.input.text);
  const unread = thread.unread?.filter(id => !brought || (tx.read.item(id)?.position ?? -1) > opening.position);
  tx.putThread({ ...thread, seenPosition: tx.read.nextItemPosition(turn.conversationId) - 1, unread: unread?.length ? unread : undefined });
}

/// The native session moved to another folder as a new one that goes on from it, as Codex's copy
/// does: the conversation's next turn runs on it. The old one stays recorded, for the turns that
/// ran on it and to be deleted with the conversation.
export function movedThread(tx: Writer, threadId: string, nativeId: string): Thread {
  const current = tx.read.thread(threadId);
  if (!current) throw new HostError('not_found', 'Agent 的会话不存在');
  return tx.putThread({ ...current, id: newId(), nativeId, branchedFrom: null, createdAt: now(), seq: 0 });
}

export function updateThread(tx: Writer, id: string, patch: Partial<Pick<Thread, 'agentVersion' | 'model' | 'state'>>): Thread {
  const current = tx.read.thread(id);
  if (!current) throw new HostError('not_found', 'Agent 的会话不存在');
  return tx.putThread({ ...current, ...patch });
}
