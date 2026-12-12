import type { Item, Turn } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { endedCopy } from './branches.ts';
import { now } from './common.ts';
import { refreshStatus } from './conversations.ts';
import { resolveRequest } from './requests.ts';
import { endTurn, holdQueue, refreshContinuation, requeueTurn, type TurnOutcome } from './turns.ts';

// What the Host's stopping and starting does to what was running.

/// What an agent left running when it stopped, in one conversation or in all: work it had in the
/// background, which nothing can report on anymore.
export function endLeftRunning(tx: Writer, conversationId?: string): Item[] {
  const time = now();
  // A message sent to another conversation waits for its answer whatever the agent does; its copy
  // in a fork waits for nothing, as forks made before they ended their copies left some waiting.
  return tx.read.runningOutsideTurns(conversationId).flatMap(item => item.data.copiedFrom ? [tx.putItem(endedCopy(item, time))]
    : item.data.awaiting === true ? [] : [tx.putItem({ ...item, status: 'interrupted', completedAt: time })]);
}

/// One conversation whose agent's machine restarted, in place of all of this Host's.
export interface CutConversation {
  conversationId: string;
  /// Why, as its turn's failure says it.
  message: string;
  /// The requests its agent had open; an extension's still stand.
  requests: string[];
}

/// How a turn stood as it was cut: stopped by someone already, or its message not known to be with
/// the agent (`unsent`), or not even on its way to it (`waiting`).
export type CutState = Pick<TurnOutcome, 'stoppedBy' | 'unsent'> & { waiting?: boolean };

/// What the cut ended: turns, work in the background, and `quiet`, the last turns of conversations
/// that went on in the background and do no more.
export interface Unfinished {
  ended: Turn[];
  background: Item[];
  quiet: Turn[];
  /// Conversations whose message goes once the Host is back.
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
    if (waiting && !state.stoppedBy && running.from.kind !== 'user') {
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
    // What it had in the background ended with its session; a copied message it waited on ended above.
    if (current.continues === 'background') quiet.push(...tx.read.conversationTurns(current.id).filter(turn => turn.status === 'completed').slice(-1));
    if (current.continues === 'background' || current.continues === 'wakeup') refreshContinuation(tx, current.id, null);
    else if (current.continues === 'reply') refreshContinuation(tx, current.id);
  }
  return { ended, background, quiet, requeued };
}
