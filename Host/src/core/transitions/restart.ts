import type { Item, Turn } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { endedCopy } from './branches.ts';
import { now } from './common.ts';
import { refreshStatus } from './conversations.ts';
import { resolveRequest } from './requests.ts';
import { endTurn, holdQueue, refreshContinuation } from './turns.ts';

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

/// Work still running when the Host stops cannot continue: its agent processes go with it. Runs
/// when the Host stops, and again when it starts, for a Host that stopped without doing so.
/// Returns the turns this ended: failed, as nobody chose to stop them, so they read as not
/// finished and can be sent again; `interrupted` is left for a turn someone stopped. Also returns
/// the work agents went on with in the background after their turns ended, which this cut.
export function endUnfinished(tx: Writer): { ended: Turn[]; background: Item[] } {
  for (const request of tx.read.pendingRequests()) {
    if (request.data.copiedFrom) tx.putItem(endedCopy(request, now()));
    else if (!request.data.asMessage) resolveRequest(tx, request.id, 'expired');
  }
  const ended = tx.read.runningTurns().map(running => {
    const turn = endTurn(tx, running.id, {
      status: 'failed', failure: { class: 'host_restart', message: 'Host 已重启，这一轮已中断' }
    });
    if (tx.read.nextQueued(running.conversationId)) holdQueue(tx, running.conversationId, true);
    return turn;
  });
  const endedIds = new Set(ended.map(turn => turn.id));
  const background = endLeftRunning(tx)
    .filter(item => item.data.background === true && item.turnId && !endedIds.has(item.turnId));
  for (const current of tx.read.conversations({ includeArchived: true })) {
    if (current.status !== 'idle') refreshStatus(tx, current.id);
    // What it had in the background ended with its session; a copied message it waited on ended above.
    if (current.continues === 'background' || current.continues === 'wakeup') refreshContinuation(tx, current.id, null);
    else if (current.continues === 'reply') refreshContinuation(tx, current.id);
  }
  return { ended, background };
}
