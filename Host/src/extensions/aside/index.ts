import { randomUUID } from 'node:crypto';
import type { Extension } from '../../contracts/extensions.ts';
import type { Turn } from '../../contracts/records.ts';
import { HostError } from '../../contracts/errors.ts';

/// A side question, as Claude Code's /btw: asked beside a conversation without adding to it.
/// With the conversation's context it forks it at its last finished turn, the agent's native
/// session branched there; without, it starts empty in the same folder. Either way it is a child
/// of the conversation, so lists leave it out and deleting the conversation deletes it, and the
/// agent may do what it may in the conversation, changing files included, also as that changes
/// (the user's choice, 2026-12-14: both may change one file at the same time, with no warning).
/// `aside.ask({conversationId, text, context?, requestId?})` returns what `message.send` does, as
/// soon as the question is recorded; a follow-up goes to the side conversation as any message does.
export function aside(): Extension {
  return {
    name: 'aside',
    description: '在对话旁边问一句：可以带上对话的内容，权限和对话一样，不进对话列表',
    setup(host) {
      host.method('ask', async (params, context) => {
        const source = host.read.requireConversation(params.conversationId);
        const text = typeof params.text === 'string' ? params.text.trim() : '';
        if (!text) throw new HostError('invalid', '没有问题');
        const requestId = typeof params.requestId === 'string' && params.requestId ? params.requestId : randomUUID();
        const through = params.context === false ? null : lastFinished(host.read.conversationTurns(source.id));
        return host.send({
          requestId, text, asUser: context.user, answerWhenRecorded: true,
          ...(through ? { fork: { conversationId: source.id, throughTurnId: through.id, role: 'aside' } } : {
            create: {
              agent: source.agent, kind: source.kind, cwd: source.kind === 'project' ? source.cwd : null,
              model: source.model, effort: source.effort, followsPermission: true, parentId: source.id, role: 'aside'
            }
          })
        });
      });
    }
  };
}

const FINISHED = new Set(['completed', 'interrupted', 'failed']);

/// The last turn that ended and was not undone: one running is still being written.
function lastFinished(turns: Turn[]): Turn | null {
  return turns.filter(turn => !turn.reverted && FINISHED.has(turn.status)).sort((a, b) => a.position - b.position).at(-1) ?? null;
}

export default aside;
