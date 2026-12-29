import type { Item, ItemKind, ItemStatus, MediaRef } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { newId } from '../../store/ids.ts';
import { HostError } from '../../contracts/errors.ts';
import { conversation, now, previewOf, stored } from './common.ts';

export interface ItemInput {
  conversationId: string;
  turnId: string | null;
  kind: ItemKind | `x.${string}`;
  status: ItemStatus;
  data: Record<string, unknown>;
  nativeId?: string | null;
  parentId?: string | null;
  createdAt?: string;
  time?: string | null;
}

export function appendItem(tx: Writer, input: ItemInput): Item {
  const time = input.createdAt ?? now();
  const settled = input.status !== 'running' && input.status !== 'pending';
  return tx.putItem({
    id: newId(), conversationId: input.conversationId, turnId: input.turnId, parentId: input.parentId ?? null,
    position: tx.read.nextItemPosition(input.conversationId), nativeId: input.nativeId ?? null, kind: input.kind,
    status: input.status, data: stored(input.data), createdAt: time, updatedAt: time,
    completedAt: settled ? input.time === undefined ? time : input.time : null, deleted: false, seq: 0
  });
}

export function withdrawItem(tx: Writer, itemId: string): void {
  const item = tx.read.item(itemId);
  if (item && !item.deleted) tx.putItem({ ...item, deleted: true });
}

export interface AgentItem {
  nativeId: string;
  parentNativeId?: string | null;
  kind: ItemKind | `x.${string}`;
  status: ItemStatus;
  data: Record<string, unknown>;
}

/// `late`: of a session given up on, which is no news of the conversation.
export function recordItem(tx: Writer, conversationId: string, turnId: string | null, event: AgentItem, late = false): Item {
  const existing = tx.read.itemByNativeId(conversationId, event.nativeId);
  let item: Item;
  if (existing) {
    item = tx.putItem({
      ...existing, kind: event.kind, status: event.status, data: stored({ ...existing.data, ...event.data }),
      completedAt: event.status === 'running' ? null : existing.completedAt ?? now()
    });
  } else {
    // A step inside another item belongs to that item's turn, also when it comes after the turn.
    const parent = event.parentNativeId ? tx.read.itemByNativeId(conversationId, event.parentNativeId) : null;
    item = appendItem(tx, {
      conversationId, turnId: parent ? parent.turnId : turnId, kind: event.kind, status: event.status, data: event.data,
      nativeId: event.nativeId, parentId: parent?.id ?? null
    });
  }
  const text = typeof item.data.text === 'string' ? item.data.text.trim() : '';
  if (!late && item.kind === 'assistant' && item.status === 'completed' && !item.parentId && text) {
    tx.putConversation({ ...conversation(tx, conversationId), preview: previewOf(text), activityAt: now() });
  }
  return item;
}

export function setItemMedia(tx: Writer, itemId: string, media: MediaRef[]): Item {
  const item = tx.read.item(itemId);
  if (!item) throw new HostError('not_found', '条目不存在');
  const kept = Array.isArray(item.data.media) ? item.data.media as MediaRef[] : [];
  const added = media.filter(entry => !kept.some(other => other.id === entry.id && other.source === entry.source));
  return tx.putItem({ ...item, data: { ...item.data, media: [...kept, ...added] } });
}

export function streamItem(tx: Writer, conversationId: string, turnId: string | null, nativeId: string, kind: 'assistant' | 'reasoning'): Item {
  return tx.read.itemByNativeId(conversationId, nativeId)
    ?? appendItem(tx, { conversationId, turnId, kind, status: 'running', data: { text: '' }, nativeId });
}

export function saveStreamedText(tx: Writer, conversationId: string, nativeId: string, text: string): void {
  const item = tx.read.itemByNativeId(conversationId, nativeId);
  if (item?.status === 'running') tx.putItem({ ...item, data: stored({ ...item.data, text }) });
}
