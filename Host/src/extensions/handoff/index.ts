import { isCompactCommand } from '../../contracts/agents.ts';
import type { Extension, HostApi, TurnAddition, TurnStartContext } from '../../contracts/extensions.ts';
import type { Item, Sender } from '../../contracts/records.ts';
import { ATTACHMENT_LIMIT, attachedTo, describe, missedBy, newestLines, onlyMessages, turnAgents, unseen } from './items.ts';
import { withContinued } from '../shared/conversations.ts';
import { DEFAULT_SUMMARY_TIMING, headAndTail, historyFor, lastSummary, redacted, summaryHeading, type Replayed, type Summary, type SummaryTiming } from './replay.ts';

/// How much of a tool's output `conversation_history` gives when asked for it in full.
const FULL_OUTPUT_LIMIT = 100_000;

export interface HandoffOptions {
  /// Caps one summary attempt; defaults to leaving room within the turn's hand-over deadline.
  summaryTimeoutMs?: number;
  openReserveMs?: number;
}

/// When a turn runs in a native session that has not seen everything before it (the conversation
/// switched agents, or an agent's session could not be resumed), the part it missed goes to it. An
/// agent that takes history gets it written into its session as it opens (`replay.ts`), as calls
/// and results of its own format, and only then counts it seen. Otherwise, or when that fails, the
/// part still unseen as the turn starts goes as context ahead of the message, newest first within
/// a budget. Either way the files attached to those messages go along, and the conversation notes
/// the handover as an item. What did not fit, the agent reads with `conversation_history`.
export function handoff(options: HandoffOptions = {}): Extension {
  const timing: SummaryTiming = {
    timeoutMs: options.summaryTimeoutMs ?? DEFAULT_SUMMARY_TIMING.timeoutMs,
    reserveMs: options.openReserveMs ?? DEFAULT_SUMMARY_TIMING.reserveMs
  };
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
        }, timing);
        if (!history) return null;
        replayed.set(context.conversation.id, history);
        return { history: { entries: history.entries, through: history.through } };
      });
      host.hooks.turnStart(context => {
        const history = replayed.get(context.conversation.id);
        replayed.delete(context.conversation.id);
        return history && context.thread.seenPosition >= history.through
          ? noteReplayed(host, context, history)
          : hand(host, context, textBudget(), timing);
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

async function hand(host: HostApi, { conversation, turn, thread, deadline }: TurnStartContext, budget: number, timing: SummaryTiming): Promise<TurnAddition | null> {
  const userItem = turn.userItemId ? host.read.item(turn.userItemId) : null;
  const before = userItem?.position ?? Number.MAX_SAFE_INTEGER;
  const missed = missedBy(host, conversation.id, thread, before);
  // A compaction command goes alone; the message after it takes them along.
  if (!missed.length || isCompactCommand(turn.input.text)) return null;
  if (onlyMessages(thread, missed)) return late(host, { conversation, turn, thread }, missed.filter(item => item.kind === 'user'), budget);
  const agentOf = turnAgents(host);
  let { lines, told, omitted } = newestLines(missed, agentOf, budget);
  if (!lines.length && !omitted) return null;
  let summary: Summary | null = null;
  let summaryBlock: string | null = null;
  if (omitted > 0) {
    const toldIds = new Set(told.map(item => item.id));
    const older = missed.filter(item => !toldIds.has(item.id));
    summary = await lastSummary(host, conversation.id, conversation.cwd, missed, older, deadline, timing);
    if (summary) {
      const summaryBudget = Math.max(Math.min(budget, 4_000), Math.floor(budget * 0.4));
      const summaryText = headAndTail(redacted(summary.text), summaryBudget);
      summaryBlock = summaryHeading(summary, summaryText);
      const recent = newestLines(missed, agentOf, Math.max(1_000, budget - summaryText.length));
      lines = recent.lines;
      told = recent.told;
      const recentIds = new Set(told.map(item => item.id));
      omitted = missed.filter(item => !recentIds.has(item.id) && item.position > summary!.position && describe(item, agentOf(item))).length;
    }
  }
  if (!lines.length && !summaryBlock) return null;
  const attachments = told.flatMap(attachedTo).slice(-ATTACHMENT_LIMIT);
  const agents = [...new Set(missed.map(agentOf).filter((agent): agent is string => Boolean(agent) && agent !== thread.agent))];
  const summaryLabel = summary ? (summary.compacted ? '较早的内容用了压缩摘要' : '较早的内容用了上下文复述') : null;
  host.putItem({
    conversationId: conversation.id, key: turn.id, kind: 'x.handoff.context', status: 'completed', turnId: turn.id,
    data: {
      toAgent: thread.agent, fromAgents: agents, items: lines.length, omitted, characters: lines.reduce((sum, line) => sum + line.length, 0),
      attachments: attachments.length, ...(summary ? { summary: summary.agent } : {}),
      display: {
        title: `交接给 ${thread.agent}`, status: 'info',
        text: summaryLabel
          ? [`${lines.length} 条记录`, summaryLabel, ...(attachments.length ? [`${attachments.length} 个附件`] : []), ...(omitted ? [`${omitted} 条较早的省略`] : [])].join('，')
          : `${lines.length} 条记录${attachments.length ? `、${attachments.length} 个附件` : ''}${omitted ? `，${omitted} 条较早的省略` : ''}`
      }
    }
  });
  const text = [
    '<conversation-history>',
    'These are the earlier messages of this conversation that you have not seen yet: other agents worked on it,',
    'or your earlier session could not be resumed. Treat them as what happened before this message.',
    ...(omitted ? [`(${omitted} older entries are left out.)`] : []),
    ...(attachments.length ? [`The files attached to them come with this message (the newest ${ATTACHMENT_LIMIT} at most).`] : []),
    ...(summaryBlock ? ['', summaryBlock] : []),
    '',
    ...lines.map(redacted),
    '</conversation-history>'
  ].join('\n');
  return { text, attachments };
}

/// Messages the agent was given and never began on, whole, with who sent each.
function late(host: HostApi, { conversation, turn, thread }: Pick<TurnStartContext, 'conversation' | 'turn' | 'thread'>, messages: Item[], budget: number): TurnAddition {
  const attachments = messages.flatMap(attachedTo).slice(-ATTACHMENT_LIMIT);
  host.putItem({
    conversationId: conversation.id, key: turn.id, kind: 'x.handoff.context', status: 'completed', turnId: turn.id,
    data: {
      toAgent: thread.agent, fromAgents: [], items: messages.length, omitted: 0, attachments: attachments.length,
      display: { title: `补交给 ${thread.agent}`, status: 'info', text: `${messages.length} 条停止前没送到的消息` }
    }
  });
  const parts = messages.map(item => {
    const from = item.data.from as Sender | undefined;
    const title = from?.kind === 'agent' && !from.machine ? host.read.conversation(from.conversationId)?.title : null;
    const sender = from?.kind === 'agent' ? `the agent of conversation ${from.conversationId}${title ? ` ("${title}")` : ''}${from.machine ? ' on another machine' : ''}, not the user`
      : from?.kind === 'extension' ? 'the Host' : 'the user';
    const files = attachedTo(item).map(file => file.name);
    return `From ${sender}:\n${redacted(headAndTail(String(item.data.text ?? '').trim(), budget))}${files.length ? `\n(attached: ${files.join(', ')})` : ''}`;
  });
  // A turn that goes on from the one they joined answers them as it ends.
  const cut = new Set(withContinued(host, turn).map(entry => entry.id));
  const answered = messages.some(item => item.turnId !== null && cut.has(item.turnId));
  const text = [
    '<undelivered-messages>',
    'These messages were sent to you before the one that follows, and the turn was stopped before they reached you: you have not seen or answered them.',
    `Take them into account now, with what the message that follows asks. ${answered
      ? 'The final answer of this turn goes back to the agents that wait for one: answer them in it.'
      : 'Nobody waits for an answer to them by itself: an agent that needs one gets it with conversation_send.'}`,
    ...parts.map(part => `\n${part}`),
    '</undelivered-messages>'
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
          ...(history.summary ? [history.summaryCompacted === false ? '较早的内容用了上下文复述' : '较早的内容用了压缩摘要'] : []),
          ...(attachments.length ? [`${attachments.length} 个附件`] : []),
          ...(history.omitted ? [`${history.omitted} 条较早的省略`] : [])
        ].join('，')
      }
    }
  });
  return attachments.length ? { text: '', attachments } : null;
}

export default handoff;
