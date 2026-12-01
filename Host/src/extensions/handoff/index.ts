import type { Extension, HostApi, TurnAddition, TurnStartContext } from '../../contracts/extensions.ts';
import { ATTACHMENT_LIMIT, attachedTo, describe, newestLines, turnAgents, unseen } from './items.ts';
import { historyFor, redacted, type Replayed } from './replay.ts';

/// How much of a tool's output `conversation_history` gives when asked for it in full.
const FULL_OUTPUT_LIMIT = 100_000;

/// When a turn runs in a native session that has not seen everything before it (the conversation
/// switched agents, or an agent's session could not be resumed), the part it missed goes to it. An
/// agent that takes history gets it written into its session as it opens (`replay.ts`), as calls
/// and results of its own format, and only then counts it seen. Otherwise, or when that fails, the
/// part still unseen as the turn starts goes as context ahead of the message, newest first within
/// a budget. Either way the files attached to those messages go along, and the conversation notes
/// the handover as an item. What did not fit, the agent reads with `conversation_history`.
export function handoff(): Extension {
  return {
    name: 'handoff',
    description: '换 Agent 或会话无法续接时，把对方没看过的内容交给它',
    settings: [
      { key: 'budget', label: '文字交接上限（字符）', type: 'number', default: 48_000 },
      { key: 'replay', label: '把历史写进对方的会话', description: '对方看到的是真实的消息与工具调用；关掉后只用文字交接', type: 'boolean', default: true },
      { key: 'replayTokens', label: '写入历史的上限（Token）', description: '另外不超过距离压缩阈值剩余空间的一半；放不下的旧内容用摘要或文字', type: 'number', default: 200_000 },
      { key: 'replayOutput', label: '写入时单个工具输出的上限（字符）', type: 'number', default: 20_000 }
    ],
    setup(host) {
      const textBudget = () => Number(host.settings().budget);
      const replayed = new Map<string, Replayed>();
      host.hooks.sessionOpen(async context => {
        const settings = host.settings();
        if (settings.replay === false) return null;
        const history = await historyFor(host, context, {
          tokens: Number(settings.replayTokens), output: Number(settings.replayOutput), text: textBudget()
        });
        if (!history) return null;
        replayed.set(context.conversation.id, history);
        return { history: { entries: history.entries, through: history.through } };
      });
      host.hooks.turnStart(context => {
        const history = replayed.get(context.conversation.id);
        replayed.delete(context.conversation.id);
        return history && context.thread.seenPosition >= history.through
          ? noteReplayed(host, context, history)
          : hand(host, context, textBudget());
      });
      host.tool({
        name: 'conversation_history',
        description: [
          'Reads earlier entries of this conversation, including what other agents did in it, newest last.',
          'Each line starts with its position; pass the smallest one as `before` to read further back.',
          'Tool outputs are cut short; `full` gives them whole, so use it with a small `limit`.'
        ].join(' '),
        inputSchema: { type: 'object', properties: { before: { type: 'number' }, limit: { type: 'number' }, full: { type: 'boolean' } } },
        async call(args, context) {
          const before = Number.isInteger(args.before) ? Number(args.before) : Number.MAX_SAFE_INTEGER;
          const limit = Number.isInteger(args.limit) && Number(args.limit) > 0 ? Math.min(Number(args.limit), 200) : 40;
          const agentOf = turnAgents(host);
          const lines = unseen(host, context.conversationId, -1, before).flatMap(item => {
            const line = describe(item, agentOf(item), args.full === true ? FULL_OUTPUT_LIMIT : undefined);
            return line ? [`${item.position}. ${line}`] : [];
          });
          return lines.slice(-limit).join('\n') || 'Nothing earlier.';
        }
      });
    }
  };
}

function hand(host: HostApi, { conversation, turn, thread }: TurnStartContext, budget: number): TurnAddition | null {
  const userItem = turn.userItemId ? host.read.item(turn.userItemId) : null;
  const before = userItem?.position ?? Number.MAX_SAFE_INTEGER;
  const missed = unseen(host, conversation.id, thread.seenPosition, before);
  if (!missed.length) return null;
  const agentOf = turnAgents(host);
  const { lines, told, omitted } = newestLines(missed, agentOf, budget);
  if (!lines.length) return null;
  const attachments = told.flatMap(attachedTo).slice(-ATTACHMENT_LIMIT);
  const agents = [...new Set(missed.map(agentOf).filter((agent): agent is string => Boolean(agent) && agent !== thread.agent))];
  host.putItem({
    conversationId: conversation.id, key: turn.id, kind: 'x.handoff.context', status: 'completed', turnId: turn.id,
    data: {
      toAgent: thread.agent, fromAgents: agents, items: lines.length, omitted, characters: lines.reduce((sum, line) => sum + line.length, 0), attachments: attachments.length,
      display: {
        title: `交接给 ${thread.agent}`, status: 'info',
        text: `${lines.length} 条记录${attachments.length ? `、${attachments.length} 个附件` : ''}${omitted ? `，${omitted} 条较早的省略` : ''}`
      }
    }
  });
  const text = [
    '<conversation-history>',
    'These are the earlier messages of this conversation that you have not seen yet: other agents worked on it,',
    'or your earlier session could not be resumed. Treat them as what happened before this message.',
    ...(omitted ? [`(${omitted} older entries are left out.)`] : []),
    ...(attachments.length ? [`The files attached to them come with this message (the newest ${ATTACHMENT_LIMIT} at most).`] : []),
    '',
    ...lines.map(redacted),
    '</conversation-history>'
  ].join('\n');
  return { text, attachments };
}

/// The history went in: what is left for the turn is the note, and the files those messages had.
function noteReplayed(host: HostApi, { conversation, turn, thread }: TurnStartContext, history: Replayed): TurnAddition | null {
  const attachments = history.attachments;
  host.putItem({
    conversationId: conversation.id, key: turn.id, kind: 'x.handoff.context', status: 'completed', turnId: turn.id,
    data: {
      toAgent: thread.agent, fromAgents: history.fromAgents, items: history.items, replayed: history.replayed, summary: history.summary,
      omitted: history.omitted, attachments: attachments.length,
      display: {
        title: `交接给 ${thread.agent}`, status: 'info',
        text: [
          `写入 ${history.replayed} 条记录`,
          ...(history.summary ? ['较早的内容用了压缩摘要'] : []),
          ...(attachments.length ? [`${attachments.length} 个附件`] : []),
          ...(history.omitted ? [`${history.omitted} 条较早的省略`] : [])
        ].join('，')
      }
    }
  });
  return attachments.length ? { text: '', attachments } : null;
}

export default handoff;
