import type { HostApi } from '../../contracts/extensions.ts';
import { finalAnswer } from '../shared/conversations.ts';
import type { Item, Turn } from '../../contracts/records.ts';
import { answeredKey, limited, replyText, type Ask, type Relayed } from './parties.ts';

// Who waits for a turn's answer, who it answered at once already and where it was then, and
// whether it worked on after that: what decides who gets the turn's final answer.

/// Who waits for this turn's answer: the sender of a message it started with and of those that
/// joined it, in it or in the turn it continues after a cut. A reply or a notice is not asked by
/// anyone, which is what keeps two agents from going on. A turn the agent began by itself also
/// answers those the turn before it left waiting for work it went on with in the background.
export function asksOf(host: HostApi, conversationId: string, turn: Turn): { asks: Ask[]; turnIds: string[] } {
  const asks: Ask[] = takesCarried(host, conversationId, turn) ? carried(host, conversationId) : [];
  const turnIds: string[] = [];
  for (let current: Turn | null = turn; current;) {
    turnIds.push(current.id);
    const relayed = current.ext.relay as Relayed | undefined;
    if (relayed?.kind === 'message') asks.push(askOf(host, relayed, current.id));
    // Those that joined it carry theirs in the message, written as it joined.
    for (const item of host.read.turnItems(current.id, 'user')) {
      const joined = (item.data.ext as { relay?: Relayed } | undefined)?.relay;
      if (joined?.kind === 'message' && joined.key) asks.push({ ...askOf(host, joined, joined.key), at: item.position });
    }
    current = current.continuesTurn ? host.read.turn(current.continuesTurn) : null;
  }
  return { asks, turnIds };
}

/// Whether the turn is about work the agent had left in the background: begun by the agent itself,
/// as that work is done, or going on after a restart cut it, the turn before having ended well.
export function takesCarried(host: HostApi, conversationId: string, turn: Turn): boolean {
  return (turn.from.kind === 'agent' && !turn.from.machine && turn.from.conversationId === conversationId)
    || (turn.continuesTurn !== undefined && host.read.turn(turn.continuesTurn)?.status === 'completed');
}

/// Senders a turn answered while its agent went on with what they asked for in the background
/// (2026-11-28: two members' work was done in the turns their agents began once their builds
/// ended, and their coordinator, answered before that, waited on): the turn the agent begins by
/// itself answers them too. Each such turn takes them, and leaves them again when it goes on in
/// the background once more. A turn in between, as for a question the user asks, leaves them
/// waiting: what it answers is not what they asked for.
const CARRIED = 'carried';

export function carried(host: HostApi, conversationId: string): Ask[] {
  return (host.state.get<Ask[]>(CARRIED, conversationId) ?? []).map(ask => passed(host, ask));
}

/// Each message is kept, not one for each sender: every line that waits is to end (2026-12-13).
export function carry(host: HostApi, conversationId: string, asks: Ask[]): void {
  const each = [...new Map(asks.map(ask => [`${ask.machine ?? ''}:${ask.key}`, ask])).values()];
  host.state.set(CARRIED, each.length ? each : null, conversationId);
}

function askOf(host: HostApi, relayed: Relayed, key: string): Ask {
  return passed(host, { from: relayed.from, key: relayed.key ?? key, ...(relayed.machine ? { machine: relayed.machine } : {}) });
}

/// One on another machine is followed there, as the answer arrives.
function passed(host: HostApi, ask: Ask): Ask {
  const from = ask.machine ? ask.from : heirOf(host, ask.from);
  return from === ask.from ? ask : { ...ask, from, line: ask.line ?? ask.from };
}

/// The conversation that took over this one's role, or the one after it: what was on its way to
/// this one goes there, as a message would bring this one back from the archive. One the user
/// brought back gets its own again.
export function heirOf(host: HostApi, conversationId: string): string {
  const heir = host.state.get<string>('heir', conversationId);
  if (!heir) return conversationId;
  const left = host.read.conversation(conversationId)?.archivedAt || host.state.get<boolean>('archiveAfterTurn', conversationId);
  return left ? heirOf(host, heir) : conversationId;
}

/// A sender's line answered with `conversation_reply`, and the position of the conversation's last
/// item then.
interface Answered {
  key: string;
  at: number;
}

export function answeredIn(host: HostApi, conversationId: string, turnIds: string[]): Map<string, number> {
  return new Map(turnIds.flatMap(id => host.state.get<Answered[]>(answeredKey(id), conversationId) ?? []).map(entry => [entry.key, entry.at]));
}

/// Who the turn's agent had nothing for (`nothing_new`): the sender of the message it read last. What
/// came before that, such as the task it was on when another message joined, is still answered
/// (2026-12-13: Pi wrote what a task came to, called it for a word that had joined, and the task's
/// answer was lost), unless it wrote nothing at all.
export function nothingFor(host: HostApi, turn: Turn, turnIds: string[], asks: Ask[]): (ask: Ask) => boolean {
  const said = turn.status === 'completed' ? turn.noAnswer : undefined;
  if (said === undefined) return () => false;
  const joined = turnIds.flatMap(id => host.read.turnItems(id, 'user').filter(item => item.id !== host.read.turn(id)?.userItemId && item.position <= said));
  const last = Math.max(0, ...joined.map(item => item.position));
  const silent = !finalAnswer(host, turn.id);
  const none = (ask: Ask) => (ask.at ?? 0) <= said && (silent || (ask.at ?? 0) === last);
  // One that gets an answer to another message of its own is not told of this one besides.
  return ask => !asks.some(other => other.from === ask.from && other.machine === ask.machine && !none(other));
}

/// The answer of a turn that ended. One that said it had nothing for a message wrote its answer to
/// another before or after that: all it wrote since its last step of work goes.
export function turnAnswer(host: HostApi, turn: Turn): string {
  if (turn.status !== 'completed' || turn.noAnswer === undefined) return replyText(host, turn);
  const worked = [...WORK].flatMap(kind => host.read.turnItems(turn.id, kind)).filter(item => !item.parentId && !answersAtOnce(item));
  const since = Math.max(-1, ...worked.map(item => item.position));
  const written = host.read.turnItems(turn.id, 'assistant').filter(item => !item.parentId && item.position > since)
    .sort((one, other) => one.position - other.position).map(item => String(item.data.text ?? '').trim()).filter(Boolean);
  return written.length ? limited(written.join('\n\n')) : replyText(host, turn);
}

/// One for each sender, its last.
export function bySender(asks: Ask[]): Ask[] {
  return [...new Map(asks.map(ask => [`${ask.machine ?? ''}:${ask.from}`, ask])).values()];
}

/// Steps that are work: what an agent writes or thinks is not, nor another answer at once or the
/// word that there is none.
const WORK = new Set(['command', 'file_change', 'search', 'web', 'subagent', 'tool', 'plan', 'todo', 'request']);
const PAGE = 200;

export function workSince(host: HostApi, conversationId: string, turnIds: Set<string>, at: number): boolean {
  for (let after = at; ;) {
    const page = host.read.itemsAfter(conversationId, after, PAGE);
    if (page.some(item => item.turnId !== null && turnIds.has(item.turnId) && WORK.has(item.kind) && !answersAtOnce(item))) return true;
    if (page.length < PAGE) return false;
    after = page.at(-1)!.position;
  }
}

function answersAtOnce(item: Item): boolean {
  return [item.data.name, item.data.tool].some(name => typeof name === 'string' && /(^|__|\/)(conversation_reply|nothing_new)$/.test(name));
}

/// Records that a turn answered these senders' lines at once, with the position of the
/// conversation's last item then; one answered again is recorded anew.
export function recordAnswered(host: HostApi, conversationId: string, turnId: string, keys: Ask[], at: number): void {
  const given = (host.state.get<Answered[]>(answeredKey(turnId), conversationId) ?? []).filter(entry => !keys.some(ask => ask.key === entry.key));
  host.state.set(answeredKey(turnId), [...given, ...keys.map(ask => ({ key: ask.key, at }))], conversationId);
}

/// What the turns' answers at once were, gone once the turn has ended.
export function forgetAnswered(host: HostApi, conversationId: string, turnIds: string[]): void {
  for (const id of turnIds) host.state.set(answeredKey(id), null, conversationId);
}
