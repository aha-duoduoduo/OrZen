import type { AnsweredTo, Continuation, Conversation, Failure, Item, ItemStatus, MediaRef, ModelUsage, Sender, Turn, TurnInput, TurnStatus } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { conversation, newTurn, now, queued, turn } from './common.ts';
import { refreshStatus } from './conversations.ts';
import { appendItem, withdrawItem } from './items.ts';
import { resolveRequest } from './requests.ts';
import { turnSeen } from './threads.ts';

// Turns: queued, run and ended, and what a conversation goes on with after one.

/// The most of an agent's message for the user (`notify_user`) a turn keeps.
const MAX_ALERT = 8000;

export function queueTurn(tx: Writer, conversationId: string, input: TurnInput, from: Sender, ext: Record<string, unknown> = {},
  options: { continuesTurn?: string | null; quiet?: boolean; answersSender?: boolean } = {}): Turn {
  return tx.putTurn(newTurn(tx, {
    conversationId, status: 'queued', input, from, ext, ...(options.continuesTurn ? { continuesTurn: options.continuesTurn } : {}),
    ...(options.quiet ? { quiet: true } : {}), ...(options.answersSender ? { answersSender: true } : {})
  }));
}

export function cancelQueued(tx: Writer, turnId: string): Turn {
  const cancelled = tx.putTurn({ ...queued(tx, turnId), status: 'cancelled', completedAt: now() });
  // A held queue with nothing left in it holds nothing, and would still read as paused.
  if (!tx.read.nextQueued(cancelled.conversationId)) {
    holdQueue(tx, cancelled.conversationId, false);
  }
  return cancelled;
}

export function holdQueue(tx: Writer, conversationId: string, held: boolean): void {
  const current = conversation(tx, conversationId);
  if (current.queueHeld !== held) tx.putConversation({ ...current, queueHeld: held });
}

/// The queued turn starts: its message becomes the user item it begins with.
export function startTurn(tx: Writer, turnId: string, delivery: 'started' | 'queued'): { turn: Turn; userItem: Item } {
  const current = queued(tx, turnId);
  const time = now();
  const userItem = appendItem(tx, {
    conversationId: current.conversationId, turnId, kind: 'user', status: 'completed',
    data: { text: current.input.text, attachments: current.input.attachments, from: current.from, delivery }
  });
  const turn = tx.putTurn({ ...current, status: 'running', userItemId: userItem.id, startedAt: time });
  tx.putConversation({ ...noticed(conversation(tx, current.conversationId)), queueHeld: false, activityAt: time });
  refreshStatus(tx, current.conversationId);
  return { turn, userItem };
}

/// A turn that started but whose message never went to the agent waits again, first in the queue.
export function requeueTurn(tx: Writer, running: Turn): void {
  if (running.userItemId) withdrawItem(tx, running.userItemId);
  tx.putTurn({ ...running, status: 'queued', threadId: null, userItemId: null, startedAt: null });
  refreshStatus(tx, running.conversationId);
}

/// What the running turn runs on, known once its agent session is open.
export function recordTurnRun(
  tx: Writer, turnId: string,
  run: Partial<Pick<Turn, 'threadId' | 'agent' | 'agentVersion' | 'model' | 'effort' | 'fast' | 'permissionMode' | 'hostVersion'>>
): Turn {
  return tx.putTurn({ ...turn(tx, turnId), ...run });
}

export function markFirstOutput(tx: Writer, turnId: string): void {
  const current = turn(tx, turnId);
  if (!current.firstOutputAt) tx.putTurn({ ...current, firstOutputAt: now() });
}

/// A turn the agent began by itself. Its sender is the conversation's own agent; it has no message.
/// Begun with nothing but wake-ups going on, it is one of them firing (`Turn.wakeup`).
export function beginAgentTurn(tx: Writer, conversationId: string, run: Pick<Turn, 'threadId' | 'agent' | 'model'>): Turn {
  const current = conversation(tx, conversationId);
  const time = now();
  const started = tx.putTurn(newTurn(tx, {
    conversationId, threadId: run.threadId, status: 'running', input: { text: '', attachments: [] }, from: { kind: 'agent', conversationId },
    agent: run.agent, model: run.model, effort: current.effort, permissionMode: current.permissionMode, createdAt: time, startedAt: time,
    ...(current.continues === 'wakeup' ? { wakeup: true } : {})
  }));
  tx.putConversation({ ...noticed(current), activityAt: time });
  refreshStatus(tx, conversationId);
  return started;
}

/// The running turn tells the user when it ends, for `reason`, though another conversation started it.
/// `message`: what the user is told, as the agent wrote it for them.
export function alertTurn(tx: Writer, turnId: string, message: string): Turn {
  return tx.putTurn({ ...turn(tx, turnId), alert: message.trim().slice(0, MAX_ALERT) });
}

/// The running turn ends quietly, `meta` kept on it under the extension's name.
export function quietTurn(tx: Writer, turnId: string, extension: string, meta: unknown): Turn {
  const current = turn(tx, turnId);
  return tx.putTurn({ ...current, quiet: true, ext: { ...current.ext, [extension]: meta } });
}

/// Its agent has nothing for those whose messages it read: up to the first that joined the turn and
/// it had not read by then. An agent takes those between two steps, so one that does not tell
/// (`tellsRead`) read what came before a tool call ended; one that came since, as while it thought
/// (2026-12-13: Pi, 0.8 seconds after the first), may be unread.
export function noAnswer(tx: Writer, turnId: string, tellsRead: boolean): Turn {
  const current = turn(tx, turnId);
  const waiting = new Set(current.threadId ? tx.read.thread(current.threadId)?.unread : []);
  const ended = tellsRead ? '' : lastStepEnded(tx, current);
  const unread = tx.read.turnItems(turnId, 'user').filter(item => item.id !== current.userItemId && (waiting.has(item.id) || (!tellsRead && item.createdAt >= ended)));
  const last = tx.read.recentItems(current.conversationId, 1)[0]?.position ?? 0;
  return tx.putTurn({ ...current, noAnswer: unread.length ? Math.min(...unread.map(item => item.position)) - 1 : last });
}

const STEPS = ['command', 'file_change', 'search', 'web', 'subagent', 'tool', 'plan', 'todo', 'compaction'];

function lastStepEnded(tx: Writer, current: Turn): string {
  return STEPS.flatMap(kind => tx.read.turnItems(current.id, kind)).reduce((last, item) => (item.completedAt && item.completedAt > last ? item.completedAt : last), '');
}

/// The turn's models under the ids they are known by now (`names`, old id to new).
export function renameTurnModels(tx: Writer, turnId: string, names: Record<string, string>): Turn {
  const current = turn(tx, turnId);
  const to = (model: string | null) => model !== null && Object.hasOwn(names, model) ? names[model]! : model;
  return tx.putTurn({ ...current, model: to(current.model), usage: current.usage?.map(entry => ({ ...entry, model: to(entry.model) })) ?? null });
}

/// The copies of what the turn's word to the user shows, in place of those it had.
export function setAlertMedia(tx: Writer, turnId: string, media: MediaRef[]): Turn {
  return tx.putTurn({ ...turn(tx, turnId), alertMedia: media });
}

/// Whom the ended turn answered.
export function setAnsweredTo(tx: Writer, turnId: string, to: AnsweredTo[]): Turn {
  return tx.putTurn({ ...turn(tx, turnId), answeredTo: to });
}

/// A message joins the running turn; what extensions keep with it (`ext`) is kept on its item, as
/// a turn of its own keeps it on the turn.
export function steerTurn(tx: Writer, running: Turn, input: TurnInput, from: Sender, ext: Record<string, unknown> = {}): Item {
  tx.putConversation({ ...conversation(tx, running.conversationId), activityAt: now() });
  return appendItem(tx, {
    conversationId: running.conversationId, turnId: running.id, kind: 'user', status: 'completed',
    data: { text: input.text, attachments: input.attachments, from, delivery: 'steered', ...(Object.keys(ext).length ? { ext } : {}) }
  });
}

/// What an agent has going on without the user: work that will finish, or only wake-ups it set.
export type BackgroundWork = 'background' | 'wakeup' | null;

export interface TurnOutcome {
  status: Extract<TurnStatus, 'completed' | 'interrupted' | 'failed'>;
  failure: Failure | null;
  usage?: ModelUsage[] | null;
  durationMs?: number | null;
  nativeTurnId?: string | null;
  stoppedBy?: Sender | null;
  /// The agent went on with work in the background, and starts a turn by itself once it is done.
  background?: BackgroundWork;
  /// The agent never had the turn's message: its session has not seen it, and is told of it as it
  /// is of what another agent did.
  unsent?: boolean;
}

/// How long a turn worked: its wall time less the time it stood waiting for an answer (a
/// permission, a question, a plan to approve), so a question left for an hour does not read as an
/// hour of work. Overlapping requests count once.
function workedFor(tx: Writer, turnId: string, wall: number | null, end: string): number | null {
  if (wall === null) return null;
  const spans = tx.read.turnItems(turnId, 'request')
    .map(request => [Date.parse(request.createdAt), Date.parse(request.completedAt ?? end)] as const)
    .filter(([from, to]) => Number.isFinite(from) && Number.isFinite(to) && to > from)
    .sort((a, b) => a[0] - b[0]);
  let waited = 0;
  let reach = -Infinity;
  for (const [from, to] of spans) {
    const start = Math.max(from, reach);
    if (to > start) waited += to - start;
    reach = Math.max(reach, to);
  }
  return Math.max(0, wall - waited);
}

/// Ends a running turn: what still runs settles with it, its open requests are cancelled, and a
/// failure or stop is noted in the conversation.
export function endTurn(tx: Writer, turnId: string, outcome: TurnOutcome): Turn {
  const current = turn(tx, turnId);
  if (current.status !== 'running') return current;
  const time = now();
  const settled: ItemStatus = outcome.status === 'completed' ? 'completed' : outcome.status;
  // What the agent goes on with in the background outlives the turn, with the steps inside it.
  const going = new Set<string>();
  for (const item of tx.read.runningItems(turnId)) {
    if (item.data.background === true || item.data.awaiting === true || (item.parentId !== null && going.has(item.parentId))) going.add(item.id);
    else tx.putItem({ ...item, status: settled, completedAt: time });
  }
  for (const request of tx.read.pendingRequests(current.conversationId)) {
    if (request.turnId === turnId && !request.data.asMessage) resolveRequest(tx, request.id, 'cancelled');
  }
  if (outcome.failure) {
    appendItem(tx, { conversationId: current.conversationId, turnId, kind: 'error', status: 'completed', data: { ...outcome.failure } });
  } else if (outcome.status === 'interrupted') {
    appendItem(tx, { conversationId: current.conversationId, turnId, kind: 'notice', status: 'completed', data: { text: '已停止', level: 'info' } });
  }
  const thread = current.threadId ? tx.read.thread(current.threadId) : null;
  const owner = conversation(tx, current.conversationId);
  const ended = tx.putTurn({
    ...current,
    status: outcome.status,
    failure: outcome.failure,
    usage: outcome.usage ?? null,
    durationMs: workedFor(tx, turnId, outcome.durationMs ?? (current.startedAt ? Date.parse(time) - Date.parse(current.startedAt) : null), time),
    nativeTurnId: outcome.nativeTurnId ?? current.nativeTurnId,
    stoppedBy: outcome.stoppedBy ?? null,
    agentVersion: current.agentVersion ?? thread?.agentVersion ?? null,
    context: owner.context,
    completedAt: time
  });
  if (thread && !outcome.unsent) turnSeen(tx, thread, current);
  const continues = outcome.status === 'completed' ? continuation(tx, owner, outcome.background ?? null) : null;
  tx.putConversation({ ...owner, activityAt: time, lastTurnStatus: outcome.status, continues, ...told(tx, ended, owner, time) });
  refreshStatus(tx, current.conversationId);
  // The conversation that sent this one its work may have been going on with it.
  if (owner.parentId) refreshContinuation(tx, owner.parentId);
  return ended;
}

/// An idle conversation's `continues` again, after what it went on with ended without starting a
/// turn: background work the agent dropped or lost with its session, a subagent that stopped.
/// `background` says what the agent still has in the background; unchanged by default.
export function refreshContinuation(tx: Writer, conversationId: string, background?: BackgroundWork): void {
  const current = tx.read.conversation(conversationId);
  if (!current || current.status !== 'idle' || !current.continues) return;
  const kept = current.continues === 'background' || current.continues === 'wakeup' ? current.continues : null;
  const continues = continuation(tx, current, background === undefined ? kept : background);
  if (continues === current.continues) return;
  tx.putConversation({ ...current, continues });
  // The conversation that sent this one its work may have been going on with it.
  if (current.parentId) refreshContinuation(tx, current.parentId);
}

/// What a conversation whose turn just completed goes on with without the user, or null.
function continuation(tx: Writer, owner: Conversation, background: BackgroundWork): Continuation | null {
  if (background) return background;
  const sent = (entry: Turn | null) => entry?.from.kind === 'agent' && entry.from.conversationId === owner.id;
  if (tx.read.children(owner.id).some(child => sent(tx.read.runningTurn(child.id))
    || (child.continues === 'background' && tx.read.conversationTurns(child.id).some(sent)))) return 'subagent';
  if (tx.read.awaitingItems(owner.id).length) return 'reply';
  if (!owner.queueHeld && tx.read.nextQueued(owner.id)) return 'queue';
  // A follow-up goes on from the turn that set it; a later turn stands by itself, however long
  // the follow-up still has to wait.
  const followUps = tx.read.openTasks(owner.id).filter(task => task.followUp);
  if (followUps.length) {
    const last = tx.read.conversationTurns(owner.id).findLast(entry => entry.status === 'completed');
    if (last && followUps.some(task => task.createdAt >= (last.startedAt ?? last.createdAt))) return 'follow_up';
  }
  return null;
}

/// A conversation that had news for the user before this: everything up to its last activity was
/// theirs to read. Set once, when a conversation older than `noticedAt` starts its next turn.
function noticed(current: Conversation): Conversation {
  return current.noticedAt === undefined ? { ...current, noticedAt: current.activityAt } : current;
}

/// What an ended turn tells the user. One another conversation started, that nobody joined, whose
/// agent did not call on the user and that did not fail, is quiet: it is not pushed, and a
/// conversation the user had read up to its last news stays read; so is one sent to be quiet (an
/// agent's own schedule). One that answers its sender alone (`answersSender`) is quiet even when
/// it fails. A turn the agent began by itself, or one its own subagent's result started, goes on
/// from the one before. Any other is news (`noticedAt`).
function told(tx: Writer, ended: Turn, owner: Conversation, time: string): Pick<Conversation, 'lastTurnQuiet' | 'lastTurnAlert' | 'readAt' | 'noticedAt'> {
  const from = ended.from;
  // Begun by its own agent or its own subagent's result: it goes on from the turn before.
  const own = from.kind === 'agent' && !from.machine
    && (from.conversationId === owner.id || tx.read.conversation(from.conversationId)?.parentId === owner.id);
  // Not the user's doing: sent to be quiet, carried on from a quiet turn, or started by another
  // conversation (here, on another machine, or through the team extension).
  const byOthers = ended.quiet === true
    || (own ? owner.lastTurnQuiet === true : from.kind === 'agent' || (from.kind === 'extension' && from.name === 'relay'));
  // A restart's cut is the Host's, not news of the work.
  const failed = ended.status === 'failed' && ended.failure?.class !== 'host_restart';
  // The user wrote into it: whatever started it, it is theirs.
  const joined = tx.read.turnItems(ended.id, 'user').some(item => (item.data.from as Sender | undefined)?.kind === 'user');
  const quiet = !joined && (ended.answersSender === true || (byOthers && !ended.alert && !failed));
  const alert = ended.alert ? { lastTurnAlert: ended.alert } : { lastTurnAlert: undefined };
  if (!quiet) return { ...alert, lastTurnQuiet: undefined, readAt: owner.readAt, noticedAt: time };
  // Read up to its last news, it stays read. The two empty values differ: null, it never had news,
  // so there is nothing unread; absent, a conversation from before `noticedAt`, whose news is
  // not known, so it is not taken as read (`noticed` sets it as its next turn starts).
  const caughtUp = owner.noticedAt === null || (owner.noticedAt !== undefined && owner.readAt !== null && owner.readAt >= owner.noticedAt);
  return { ...alert, lastTurnQuiet: true, readAt: caughtUp ? time : owner.readAt, noticedAt: owner.noticedAt };
}
