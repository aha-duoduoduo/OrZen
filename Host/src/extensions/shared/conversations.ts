import type { HostApi } from '../../contracts/extensions.ts';
import type { Conversation } from '../../contracts/records.ts';

// What extensions that start conversations from others, and send work between them, share.

/// The permission mode a conversation started from `from` on `agent` asks for: no more than `from`
/// may do on the same agent. Other agents' modes do not compare, so they start from their own default.
export function inheritedPermission(from: Pick<Conversation, 'agent' | 'permissionMode'>, agent: string): string | null {
  return agent === from.agent ? from.permissionMode : null;
}

/// What a turn answered last, empty when it said nothing.
export function finalAnswer(host: HostApi, turnId: string): string {
  const answers = host.read.turnItems(turnId, 'assistant').filter(item => !item.parentId && typeof item.data.text === 'string');
  return String(answers.at(-1)?.data.text ?? '').trim();
}
