import type { HostApi } from '../../contracts/extensions.ts';
import type { Conversation, Turn } from '../../contracts/records.ts';

// What extensions that start conversations from others, and send work between them, share.

/// The permission mode a conversation started from `from` on `agent` asks for: no more than `from`
/// may do on the same agent. Other agents' modes do not compare, so they start from their own default.
export function inheritedPermission(from: Pick<Conversation, 'agent' | 'permissionMode'>, agent: string): string | null {
  return agent === from.agent ? from.permissionMode : null;
}

/// Whether a restart cut something of the conversation, or that turn of it, that is to go on by
/// itself (`Task.continuesTurn`).
export function toGoOn(host: HostApi, conversationId: string, turnId?: string): boolean {
  return host.read.openTasks(conversationId).some(task => task.continuesTurn && (!turnId || task.continuesTurn === turnId));
}

/// The turn with those it goes on from, newest first.
export function withContinued(host: HostApi, turn: Turn): Turn[] {
  const before = turn.continuesTurn ? host.read.turn(turn.continuesTurn) : null;
  return [turn, ...(before ? withContinued(host, before) : [])];
}

/// What a turn answered last, empty when it said nothing.
export function finalAnswer(host: HostApi, turnId: string): string {
  const answers = host.read.turnItems(turnId, 'assistant').filter(item => !item.parentId && typeof item.data.text === 'string');
  return String(answers.at(-1)?.data.text ?? '').trim();
}
