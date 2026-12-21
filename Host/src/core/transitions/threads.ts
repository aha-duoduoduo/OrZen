import { isCompactCommand } from '../../contracts/agents.ts';
import type { Thread, Turn } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { newId } from '../../store/ids.ts';
import { HostError } from '../../contracts/errors.ts';
import { newThread, now } from './common.ts';

export function openThread(tx: Writer, input: Pick<Thread, 'conversationId' | 'agent' | 'model'> & Partial<Pick<Thread, 'state'>> & { nativeId: string }): Thread {
  return tx.putThread(newThread(input));
}

export function historySeen(tx: Writer, threadId: string, position: number): void {
  const thread = tx.read.thread(threadId);
  if (thread && position > thread.seenPosition) tx.putThread({ ...thread, seenPosition: position, unread: undefined });
}

export function messageRead(tx: Writer, threadId: string, itemId: string, read: boolean): void {
  const thread = tx.read.thread(threadId);
  if (!thread || Boolean(thread.unread?.includes(itemId)) === !read) return;
  const others = (thread.unread ?? []).filter(id => id !== itemId);
  tx.putThread({ ...thread, unread: read ? others.length ? others : undefined : [...others, itemId] });
}

export function turnSeen(tx: Writer, thread: Thread, turn: Turn): void {
  const opening = turn.userItemId ? tx.read.item(turn.userItemId) : null;
  if (opening && thread.unread?.includes(opening.id)) return;
  const brought = opening && !isCompactCommand(turn.input.text);
  const unread = thread.unread?.filter(id => !brought || (tx.read.item(id)?.position ?? -1) > opening.position);
  tx.putThread({ ...thread, seenPosition: tx.read.nextItemPosition(turn.conversationId) - 1, unread: unread?.length ? unread : undefined });
}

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
