import type { NativeHistory } from '../../contracts/agents.ts';
import type { Conversation, ConversationKind, Item, Origin, Sender, Thread, Turn, TurnInput, TurnStatus } from '../../contracts/records.ts';
import type { Writer } from '../../store/writer.ts';
import { HostError } from '../../contracts/errors.ts';
import { newId } from '../../store/ids.ts';
import { conversation, newThread, newTurn, now, previewOf } from './common.ts';
import { IMPORTED_TITLE } from '../../contracts/language.ts';
import { createConversation, titleOf } from './conversations.ts';
import { appendItem } from './items.ts';
import { openThread } from './threads.ts';

// Rewinding, forking and importing: conversations made from turns that already ran.

/// A native session a rewind or fork made: a branch of an earlier one that has seen up to
/// `seenPosition`, or, without `nativeId`, a fresh session the agent starts when next used, so
/// the part it should know is handed over instead.
export interface BranchedThread {
  agent: string;
  nativeId: string | null;
  model: string | null;
  seenPosition: number;
  /// What the earlier session was given up to there and never read.
  unread?: string[];
  branchedFrom: { threadId: string; turnId: string } | null;
}

/// The agent's native session cannot go on: its next one starts fresh, handed what it should know.
export function freshThread(tx: Writer, conversationId: string, agent: string, model: string | null): Thread {
  return putBranchedThread(tx, conversationId, { agent, nativeId: null, model, seenPosition: -1, branchedFrom: null });
}

function putBranchedThread(tx: Writer, conversationId: string, branch: BranchedThread): Thread {
  return tx.putThread(newThread({ conversationId, ...branch }));
}

const SUMMARY_PAGE = 200;

const FINISHED = new Set<TurnStatus>(['completed', 'interrupted', 'failed']);

/// The turns an agent ran and that still count: finished and not reverted.
export function effectiveTurns(turns: Turn[]): Turn[] {
  return turns.filter(entry => !entry.reverted && FINISHED.has(entry.status));
}

/// The conversation goes back to before `from`: that turn and the ones after it are reverted, and
/// the agents' native sessions are replaced by `threads`. Queued messages stay queued.
export function rewind(tx: Writer, conversationId: string, from: Turn, by: Sender, threads: BranchedThread[]): Turn[] {
  const time = now();
  const dropped = effectiveTurns(tx.read.conversationTurns(conversationId)).filter(entry => entry.position >= from.position);
  for (const entry of dropped) tx.putTurn({ ...entry, reverted: { at: time, by } });
  for (const thread of threads) putBranchedThread(tx, conversationId, thread);
  settleSummary(tx, conversationId, time);
  return dropped;
}

/// A new conversation with this one's turns up to and including `through`, copied; its native
/// sessions are still to come (`attachBranches`). `child`: under it, started by an extension, and
/// in its permission mode.
export function forkConversation(tx: Writer, source: Conversation, through: Turn, title: string, child?: Origin): Conversation {
  const created = createConversation(tx, {
    title, kind: source.kind, cwd: source.cwd, ...(source.project ? { project: source.project } : {}), agent: source.agent, model: source.model, effort: source.effort,
    ...(source.fast ? { fast: true } : {}),
    permissionMode: source.permissionMode, ...(child ? { followsPermission: true } : {}), parentId: child ? source.id : null, origin: child ?? { kind: 'user' }
  });
  const turns = effectiveTurns(tx.read.conversationTurns(source.id)).filter(entry => entry.position <= through.position);
  const turnIds = new Map(turns.map(entry => [entry.id, newId()]));
  const items = tx.read.conversationItems(source.id);
  const last = Math.max(-1, ...items.filter(item => item.turnId && turnIds.has(item.turnId)).map(item => item.position));
  // Items outside turns (a forwarded request, an extension's note) come along when they are earlier.
  const copied = items.filter(item => (item.turnId ? turnIds.has(item.turnId) : item.position <= last && item.status !== 'pending'));
  const itemIds = new Map(copied.map(item => [item.id, newId()]));
  const time = now();
  for (const item of copied) {
    tx.putItem(endedCopy({
      ...item, id: itemIds.get(item.id)!, conversationId: created.id, turnId: item.turnId ? turnIds.get(item.turnId)! : null,
      parentId: item.parentId ? itemIds.get(item.parentId) ?? null : null, data: copiedData(item)
    }, time));
  }
  for (const entry of turns) {
    tx.putTurn({
      ...entry, id: turnIds.get(entry.id)!, conversationId: created.id, threadId: null, copiedFrom: { conversationId: source.id, turnId: entry.id },
      userItemId: entry.userItemId ? itemIds.get(entry.userItemId) ?? null : null
    });
  }
  tx.putConversation({ ...conversation(tx, created.id), forkedFrom: { conversationId: source.id, turnId: through.id } });
  return settleSummary(tx, created.id, now());
}

/// The native sessions a fork goes on in, branched where it was cut. A copied turn belongs to the
/// one that has seen it: the branch of the session it ran in, cut at or after it. One no session
/// of the fork has seen belongs to none, so that the source's session, and its later turns, never
/// count as the fork's.
export function attachBranches(tx: Writer, forkId: string, threads: BranchedThread[]): void {
  const copies = new Map(tx.read.conversationItems(forkId).map(item => [item.data.copiedFrom, item.id]));
  const branched = threads.map(thread => ({
    thread: putBranchedThread(tx, forkId, { ...thread, ...(thread.unread ? { unread: thread.unread.flatMap(id => copies.get(id) ?? []) } : {}) }),
    from: thread.branchedFrom
  }));
  for (const entry of tx.read.conversationTurns(forkId)) {
    const ranIn = entry.copiedFrom && tx.read.turn(entry.copiedFrom.turnId)?.threadId;
    const own = ranIn && branched.find(({ from }) => from?.threadId === ranIn);
    const cut = own && own.from && tx.read.turn(own.from.turnId);
    if (own && cut && entry.position <= cut.position) tx.putTurn({ ...entry, threadId: own.thread.id });
  }
}

/// A native session read back becomes a conversation that continues it: its turns and items as
/// they were, and the session as the conversation's, having seen all of it.
interface ImportedInput extends TurnInput { original: string }

export function importConversation(tx: Writer, agent: string, history: NativeHistory, kind: ConversationKind, project: string | null,
  archived: boolean, inputs: ImportedInput[], permissionMode: string | null, media?: true): Conversation {
  const created = createConversation(tx, {
    title: titleOf(history.title.trim().split('\n')[0]!) || IMPORTED_TITLE, kind, cwd: history.cwd, ...(project ? { project } : {}), agent,
    model: history.model, effort: null, permissionMode, parentId: null, origin: { kind: 'user' }
  });
  const thread = openThread(tx, { conversationId: created.id, agent, nativeId: history.nativeId, model: history.model });
  const seen = new Set<string>();
  history.turns.forEach((entry, index) => {
    const { text, attachments } = inputs[index]!;
    const time = entry.startedAt ?? entry.completedAt ?? history.createdAt ?? history.updatedAt ?? now();
    const turnId = newId();
    const userItem = appendItem(tx, {
      conversationId: created.id, turnId, kind: 'user', status: 'completed',
      data: { text, attachments, from: { kind: 'user' }, delivery: 'started' },
      time: entry.startedAt, createdAt: time
    });
    const ids = new Map<string, string>();
    for (const item of entry.items) {
      const unique = !seen.has(item.nativeId);
      seen.add(item.nativeId);
      const saved = appendItem(tx, {
        conversationId: created.id, turnId, kind: item.kind, data: item.data,
        status: item.status === 'running' || item.status === 'pending' ? 'interrupted' : item.status,
        nativeId: unique ? item.nativeId : null, parentId: item.parentNativeId ? ids.get(item.parentNativeId) ?? null : null,
        time: entry.completedAt, createdAt: time
      });
      ids.set(item.nativeId, saved.id);
    }
    tx.putTurn(newTurn(tx, {
      id: turnId, conversationId: created.id, threadId: thread.id, status: entry.status, input: { text, attachments },
      from: { kind: 'user' }, agent, model: entry.model ?? history.model, nativeTurnId: entry.nativeTurnId, userItemId: userItem.id,
      createdAt: time, startedAt: entry.startedAt, completedAt: entry.completedAt, imported: true
    }));
  });
  tx.putThread({ ...tx.read.thread(thread.id)!, seenPosition: tx.read.nextItemPosition(created.id) - 1 });
  const summary = settleSummary(tx, created.id, history.updatedAt ?? now());
  // Read where it ran: it does not come in as news.
  return tx.putConversation({
    ...summary, createdAt: history.createdAt ?? summary.createdAt, readAt: summary.activityAt, archivedAt: archived ? summary.activityAt : null,
    titleSource: history.named ? 'user' : summary.titleSource,
    imported: { agent, nativeId: history.nativeId, at: now(), metadata: { source: history.source, named: history.named }, ...(history.named ? { nativeTitle: created.title } : {}), ...(media ? { media } : {}) }
  });
}

/// Refresh only the user entries saved by the old import. Later turns, branches and settings stay intact.
export function repairImportedInputs(tx: Writer, id: string, inputs: ImportedInput[], metadata: NonNullable<Conversation['imported']>['metadata']): Conversation {
  const current = conversation(tx, id);
  if (!current.imported || current.imported.media) throw new HostError('invalid', '这个会话不需要补查附件');
  const turns = tx.read.conversationTurns(id).filter(turn => turn.imported);
  if (inputs.length < turns.length || turns.some((turn, index) => turn.input.text !== inputs[index]?.original || !turn.userItemId)) {
    throw new HostError('invalid', '原会话的消息已变化，无法补查附件');
  }
  for (const [index, turn] of turns.entries()) {
    const { text, attachments } = inputs[index]!;
    const item = tx.read.item(turn.userItemId!)!;
    if (!attachments.length && turn.input.text === text) continue;
    tx.putTurn({ ...turn, input: { text, attachments } });
    tx.putItem({ ...item, data: { ...item.data, text, attachments } });
  }
  return tx.putConversation({ ...current, imported: { ...current.imported, metadata: current.imported.metadata ?? metadata, media: true } });
}

/// A copied item says what it copies, and loses the buttons of its display: they act on the
/// original's live work, such as a subagent still running there.
function copiedData(item: Item): Record<string, unknown> {
  const display = item.data.display as Record<string, unknown> | undefined;
  return { ...item.data, copiedFrom: item.id, ...(display ? { display: { ...display, actions: [] } } : {}) };
}

/// A copy still running or pending ends: what it stands for, such as a message's answer, a
/// request's or a background command's, comes back to the original only.
export function endedCopy(item: Item, time: string): Item {
  if (item.status !== 'running' && item.status !== 'pending') return item;
  const { awaiting: _awaiting, background: _background, ...data } = item.data;
  const display = data.display as Record<string, unknown> | undefined;
  return {
    ...item, status: item.status === 'pending' ? 'cancelled' : 'interrupted', completedAt: item.completedAt ?? time,
    data: display?.status === 'running' ? { ...data, display: { ...display, status: 'info' } } : data
  };
}

/// The preview and context use of what still counts.
function settleSummary(tx: Writer, conversationId: string, time: string): Conversation {
  const kept = effectiveTurns(tx.read.conversationTurns(conversationId));
  const reverted = new Set(tx.read.conversationTurns(conversationId).filter(entry => entry.reverted).map(entry => entry.id));
  const counts = (item: Item) => item.kind === 'assistant' && item.status === 'completed' && !item.parentId && !(item.turnId && reverted.has(item.turnId));
  // Read back a page at a time: what went back may be longer than a page.
  let answer: Item | undefined;
  for (let page = tx.read.recentItems(conversationId, SUMMARY_PAGE); page.length && !answer;) {
    answer = [...page].reverse().find(counts);
    page = page.length < SUMMARY_PAGE ? [] : tx.read.itemsBefore(conversationId, page[0]!.position, SUMMARY_PAGE);
  }
  const text = typeof answer?.data.text === 'string' ? previewOf(answer.data.text) : '';
  return tx.putConversation({ ...conversation(tx, conversationId), preview: text, context: kept.at(-1)?.context ?? null, activityAt: time });
}
