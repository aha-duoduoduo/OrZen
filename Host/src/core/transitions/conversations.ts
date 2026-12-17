import type { ContextUsage, Conversation, ConversationKind, Origin } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { newId } from '../../store/ids.ts';
import { conversation, now, turn } from './common.ts';

const TITLE_LENGTH = 200;

export interface ConversationInput {
  title: string;
  kind: ConversationKind;
  cwd: string;
  project?: string;
  agent: string;
  model: string | null;
  effort: string | null;
  fast?: boolean;
  permissionMode: string | null;
  followsPermission?: true;
  parentId: string | null;
  origin: Origin;
}

export function createConversation(tx: Writer, input: ConversationInput): Conversation {
  const time = now();
  return tx.putConversation({
    id: newId(), ...input, titleSource: 'auto', status: 'idle', preview: '', queueHeld: false,
    pinnedAt: null, archivedAt: null, readAt: null, noticedAt: null, deletedAt: null, forkedFrom: null, context: null, ext: {}, createdAt: time, updatedAt: time, activityAt: time, seq: 0
  });
}

export function titleOf(text: string): string {
  return text.trim().slice(0, TITLE_LENGTH);
}

export function updateConversation(tx: Writer, id: string, patch: Partial<Conversation>): Conversation {
  return tx.putConversation({ ...conversation(tx, id), ...patch });
}

/// Deletes conversations: their content goes, and each record stays only as a marker, emptied of
/// what it said, so clients drop it too.
export function deleteConversations(tx: Writer, ids: string[]): Conversation[] {
  const time = now();
  return ids.map(id => {
    const current = conversation(tx, id);
    tx.removeConversationContent(id);
    return tx.putConversation({ ...current, title: '', preview: '', ext: {}, context: null, status: 'idle', deletedAt: time });
  });
}

export function moveConversation(tx: Writer, id: string, cwd: string, kind: Conversation['kind'], project: string | null): Conversation {
  const { project: _before, ...current } = conversation(tx, id);
  return tx.putConversation({ ...current, cwd, kind, ...(project ? { project } : {}) });
}

export function setConversationExt(tx: Writer, id: string, name: string, value: unknown): Conversation {
  const current = conversation(tx, id);
  const ext = { ...current.ext };
  if (value === null || value === undefined) delete ext[name];
  else ext[name] = value;
  return tx.putConversation({ ...current, ext });
}

export function refreshStatus(tx: Writer, conversationId: string): Conversation {
  const current = conversation(tx, conversationId);
  const status = tx.read.pendingRequests(conversationId).length ? 'waiting'
    : tx.read.runningTurn(conversationId) ? 'running'
    : 'idle';
  if (current.status === status) return current;
  return tx.putConversation({ ...current, status, ...(status === 'running' ? { continues: null } : {}) });
}

export function recordAgentStatus(tx: Writer, conversationId: string, key: string | null, text: string | null): void {
  const { agentStatus = {}, ...current } = conversation(tx, conversationId);
  const next = key === null ? {} : Object.fromEntries([...Object.entries(agentStatus).filter(([name]) => name !== key), ...(text ? [[key, text]] : [])]);
  if (JSON.stringify(next) === JSON.stringify(agentStatus)) return;
  tx.putConversation(Object.keys(next).length ? { ...current, agentStatus: next } : current);
}

/// Context use goes on the conversation, and on the turn it was measured after.
export function recordContext(tx: Writer, conversationId: string, context: ContextUsage, turnId: string | null): void {
  tx.putConversation({ ...conversation(tx, conversationId), context });
  if (turnId) tx.putTurn({ ...turn(tx, turnId), context });
}
