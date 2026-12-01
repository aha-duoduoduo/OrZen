import type { Item, Question, RequestAnswer, RequestData, Sender } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { HostError } from '../../contracts/errors.ts';
import { conversation, now } from './common.ts';
import { refreshStatus } from './conversations.ts';
import { appendItem } from './items.ts';

// Requests to the user, and their copies in the conversation at the top.

export function openRequest(tx: Writer, conversationId: string, turnId: string | null, data: RequestData): Item {
  let request = data;
  // Agents name the tool call a permission is for by their own ID; clients know the Host's.
  if (request.request === 'permission' && request.toolItemId) {
    const tool = tx.read.itemByNativeId(conversationId, request.toolItemId);
    const { toolItemId: _native, ...rest } = request;
    request = tool ? { ...rest, toolItemId: tool.id } : rest;
  }
  let item = appendItem(tx, { conversationId, turnId, kind: 'request', status: 'pending', data: { ...request } });
  const owner = tx.putConversation({ ...conversation(tx, conversationId), activityAt: now() });
  refreshStatus(tx, conversationId);
  // A child conversation (a subagent, a team member) is not where the user looks: its request also
  // shows in the conversation at the top, where answering it answers the original.
  const root = tx.read.ancestors(conversationId).at(-1);
  if (root) {
    const copy = appendItem(tx, {
      conversationId: root.id, turnId: null, kind: 'request', status: 'pending',
      data: { ...request, forwardedFrom: { conversationId, itemId: item.id, title: owner.title, agent: owner.agent } }
    });
    item = tx.putItem({ ...item, data: { ...item.data, forwardedTo: { conversationId: root.id, itemId: copy.id } } });
    tx.putConversation({ ...conversation(tx, root.id), activityAt: now() });
    refreshStatus(tx, root.id);
  }
  return item;
}

/// What the user says next answers the questions an agent asked without waiting.
export function answerWithMessage(tx: Writer, conversationId: string, text: string, by: Sender): void {
  for (const request of tx.read.pendingRequests(conversationId)) {
    const data = request.data as RequestData;
    if (data.request === 'question' && data.asMessage) resolveRequest(tx, request.id, 'answered', messageAnswer(data.questions, text), by);
  }
}

/// A message written in place of a question's choices, recorded as the answer to its first.
export function messageAnswer(questions: Question[], text: string): RequestAnswer {
  return { answers: { [questions[0]?.id ?? 'q1']: [text] } };
}

export function resolveRequest(
  tx: Writer, itemId: string, status: 'answered' | 'cancelled' | 'expired', answer?: RequestAnswer, by?: Sender
): Item {
  const current = tx.read.item(itemId);
  if (!current || current.kind !== 'request') throw new HostError('not_found', '请求不存在');
  if (current.status !== 'pending') return current;
  const item = tx.putItem({
    ...current, status, completedAt: now(),
    data: { ...current.data, ...(answer ? { answer } : {}), ...(by ? { answeredBy: by } : {}) }
  });
  refreshStatus(tx, current.conversationId);
  // The original and its copy in the top conversation settle together.
  const counterpart = (current.data.forwardedTo ?? current.data.forwardedFrom) as { itemId?: string } | undefined;
  if (counterpart?.itemId && tx.read.item(counterpart.itemId)) resolveRequest(tx, counterpart.itemId, status, answer, by);
  return item;
}
