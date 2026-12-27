import type { Item, Turn } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { commandTasks, tellsOfCommands } from '../command-tasks.ts';
import { endedCopy } from './branches.ts';
import { now } from './common.ts';
import { refreshStatus } from './conversations.ts';
import { resolveRequest } from './requests.ts';
import { endTurn, holdQueue, refreshContinuation, requeueTurn, withdrawTurn, type TurnOutcome } from './turns.ts';

export function endLeftRunning(tx: Writer, conversationId?: string): Item[] {
  const time = now();
  return tx.read.runningOutsideTurns(conversationId).flatMap(item => item.data.copiedFrom ? [tx.putItem(endedCopy(item, time))]
    : item.data.awaiting === true ? [] : [tx.putItem({ ...item, status: 'interrupted', completedAt: time })]);
}

export interface CutConversation {
  conversationId: string;
  message: string;
  requests: string[];
}

export type CutState = Pick<TurnOutcome, 'stoppedBy' | 'unsent'> & { waiting?: boolean };

export interface Unfinished {
  ended: Turn[];
  background: Item[];
  quiet: Turn[];
  requeued: string[];
}

/// Work still running when the Host stops cannot continue: its agent processes go with it. Runs
/// when the Host stops, and again when it starts, for a Host that stopped without doing so; and
/// for the one conversation (`cut`) whose agent ran on another machine that restarted.
/// Returns the turns this ended: failed, as nobody chose to stop them, so they read as not
/// finished and can be sent again; a turn someone had stopped ends as stopped. Also returns
/// the work agents went on with in the background after their turns ended, which this cut.
export function endUnfinished(tx: Writer, stateOf: (conversationId: string) => CutState = () => ({}), cut?: CutConversation): Unfinished {
  const one = cut?.conversationId;
  for (const request of tx.read.pendingRequests(one)) {
    if (cut && !cut.requests.includes(request.id)) continue;
    if (request.data.copiedFrom) tx.putItem(endedCopy(request, now()));
    else if (!request.data.asMessage) resolveRequest(tx, request.id, 'expired');
  }
  const requeued: string[] = [];
  const ended = tx.read.runningTurns().filter(running => !one || running.conversationId === one).flatMap(running => {
    const { waiting, ...state } = stateOf(running.conversationId);
    // Another conversation's or an extension's message goes as it is once the Host is back, its
    // one copy. The user's fails: their app gives them the words back as its connection drops.
    // Killed, the Host left no word of it: a turn without a session yet had not gone either.
    if ((waiting || !running.threadId) && !state.stoppedBy && running.from.kind !== 'user') {
      // Its command's record sends it again, once the machine its agent runs on is there.
      if (tellsOfCommands(running)) {
        withdrawTurn(tx, running);
        return [];
      }
      requeueTurn(tx, running);
      requeued.push(running.conversationId);
      return [];
    }
    const turn = endTurn(tx, running.id, {
      ...state, ...(state.stoppedBy ? { status: 'interrupted', failure: null }
        : { status: 'failed', failure: { class: 'host_restart', message: cut?.message ?? 'Host 已重启，这一轮已中断' } })
    });
    if (tx.read.nextQueued(running.conversationId)) holdQueue(tx, running.conversationId, true);
    return [turn];
  });
  const endedIds = new Set(ended.map(turn => turn.id));
  const background = endLeftRunning(tx, one)
    .filter(item => item.data.background === true && item.turnId && !endedIds.has(item.turnId));
  const quiet: Turn[] = [];
  const own = one ? tx.read.conversation(one) : null;
  for (const current of one ? (own ? [own] : []) : tx.read.conversations({ includeArchived: true })) {
    if (current.status !== 'idle') refreshStatus(tx, current.id);
    // What its commands came to, or that this cut them, is still told: it goes on from there.
    if (current.continues === 'background' && commandTasks(tx.read, current.id).length) continue;
    if (current.continues === 'background') quiet.push(...tx.read.conversationTurns(current.id).filter(turn => turn.status === 'completed').slice(-1));
    if (current.continues === 'background' || current.continues === 'wakeup') refreshContinuation(tx, current.id, null);
    else if (current.continues === 'reply') refreshContinuation(tx, current.id);
  }
  return { ended, background, quiet, requeued };
}
