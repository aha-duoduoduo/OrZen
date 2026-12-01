import type { Conversation } from '../../contracts/records.ts';

/// Whether a conversation counts on the apps' badge: it waits for you, or has something you have
/// not read, as the apps' lists mark it (`SidebarModel.glyph`, `ActivityCounts.badge`). Only those
/// the lists show: not a subagent's, not put away, and not still going on by itself.
export function needsYou(conversation: Conversation): boolean {
  if (conversation.parentId || conversation.deletedAt || conversation.archivedAt) return false;
  if (conversation.status === 'waiting') return true;
  if (conversation.status !== 'idle' || conversation.queueHeld) return false;
  const unread = conversation.readAt === null || conversation.readAt < conversation.activityAt;
  // A follow-up it asked for in its last turn does not hide what that turn said.
  const goesOn = conversation.continues != null && conversation.continues !== 'follow_up';
  return unread && !goesOn;
}

/// The conversations on this machine that count on the badge, kept as they change.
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
