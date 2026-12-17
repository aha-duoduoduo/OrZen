import type { Conversation } from '../../contracts/records.ts';

export function needsYou(conversation: Conversation): boolean {
  if (conversation.parentId || conversation.deletedAt || conversation.archivedAt) return false;
  if (conversation.status === 'waiting') return true;
  if (conversation.status !== 'idle' || conversation.queueHeld) return false;
  const unread = conversation.readAt === null || conversation.readAt < conversation.activityAt;
  const goesOn = conversation.continues != null && conversation.continues !== 'follow_up';
  return unread && !goesOn;
}

export class Attention {
  #ids = new Set<string>();

  constructor(conversations: Conversation[]) {
    for (const conversation of conversations) this.track(conversation);
  }

  track(conversation: Conversation): void {
    if (needsYou(conversation)) this.#ids.add(conversation.id);
    else this.#ids.delete(conversation.id);
  }

  get count(): number {
    return this.#ids.size;
  }
}
