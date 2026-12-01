import type { Conversation, Thread, Turn } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { newId } from '../../store/ids.ts';
import { truncateStrings } from '../text.ts';
import { HostError } from '../../contracts/errors.ts';
import { withoutImagePaths } from '../../contracts/media-types.ts';

/// Longer strings in item data are cut before they are stored.
const STORED_TEXT_LIMIT = 512 * 1024;
/// How much of an answer a conversation keeps as its preview.
const PREVIEW_LENGTH = 200;

export const now = (): string => new Date().toISOString();

export function conversation(tx: Writer, id: string): Conversation {
  const current = tx.read.conversation(id);
  if (!current) throw new HostError('not_found', '对话不存在');
  return current;
}

export function turn(tx: Writer, id: string): Turn {
  const current = tx.read.turn(id);
  if (!current) throw new HostError('not_found', '轮次不存在');
  return current;
}

export function queued(tx: Writer, id: string): Turn {
  const current = turn(tx, id);
  if (current.status !== 'queued') throw new HostError('busy', '这条消息已经开始运行');
  return current;
}

export function stored(data: Record<string, unknown>): Record<string, unknown> {
  return truncateStrings(data, STORED_TEXT_LIMIT).value;
}

/// A new turn at the end of the conversation, with what is given and nothing else yet.
export function newTurn(
  tx: Writer, { conversationId, status, input, from, ...given }: Pick<Turn, 'conversationId' | 'status' | 'input' | 'from'> & Partial<Turn>
): Turn {
  return {
    id: newId(), conversationId, threadId: null, position: tx.read.nextTurnPosition(conversationId), status, reverted: null, copiedFrom: null,
    input, from, agent: null, agentVersion: null, model: null, effort: null, permissionMode: null, hostVersion: null, nativeTurnId: null,
    userItemId: null, failure: null, stoppedBy: null, usage: null, context: null, durationMs: null,
    createdAt: now(), startedAt: null, firstOutputAt: null, completedAt: null, ext: {}, seq: 0, ...given
  };
}

/// A new native session, which has seen nothing yet unless given otherwise.
export function newThread({ conversationId, agent, nativeId, model, ...given }: Pick<Thread, 'conversationId' | 'agent' | 'nativeId' | 'model'> & Partial<Thread>): Thread {
  return {
    id: newId(), conversationId, agent, nativeId, agentVersion: null, model, seenPosition: -1, branchedFrom: null, state: null,
    createdAt: now(), seq: 0, ...given
  };
}

/// The start of an answer, as a conversation shows it in the list.
export function previewOf(text: string): string {
  return withoutImagePaths(text).trim().slice(0, PREVIEW_LENGTH);
}
