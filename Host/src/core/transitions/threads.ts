import type { Thread } from '../../contracts/records.ts';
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
  if (thread && position > thread.seenPosition) tx.putThread({ ...thread, seenPosition: position });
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
