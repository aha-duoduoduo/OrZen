import type { HostApi } from '../../contracts/extensions.ts';
import type { Item, Turn } from '../../contracts/records.ts';
import { answeredKey, type Ask, type Relayed } from './parties.ts';

// Who waits for a turn's answer, who it answered at once already and where it was then, and
// whether it worked on after that: what decides who gets the turn's final answer.

/// Who waits for this turn's answer: the sender of a message it started with and of those that
/// joined it, in it or in the turn it continues after a cut. A reply or a notice is not asked by
/// anyone, which is what keeps two agents from going on. A turn the agent began by itself also
/// answers those the turn before it left waiting for work it went on with in the background.
export function asksOf(host: HostApi, conversationId: string, turn: Turn): { asks: Ask[]; turnIds: string[] } {
  const asks: Ask[] = ownTurn(conversationId, turn) ? [...(host.state.get<Ask[]>(CARRIED, conversationId) ?? [])] : [];
  const turnIds: string[] = [];
  for (let current: Turn | null = turn; current;) {
    turnIds.push(current.id);
    const relayed = current.ext.relay as Relayed | undefined;
    if (relayed?.kind === 'message') asks.push(askOf(relayed, current.id));
    // Those that joined it carry theirs in the message, written as it joined.
    for (const item of host.read.turnItems(current.id, 'user')) {
      const joined = (item.data.ext as { relay?: Relayed } | undefined)?.relay;
      if (joined?.kind === 'message' && joined.key) asks.push(askOf(joined, joined.key));
    }
    current = current.continuesTurn ? host.read.turn(current.continuesTurn) : null;
  }
  return { asks, turnIds };
}

/// Begun by the conversation's own agent, as when work it left in the background is done.
export function ownTurn(conversationId: string, turn: Turn): boolean {
  return turn.from.kind === 'agent' && !turn.from.machine && turn.from.conversationId === conversationId;
}

/// Senders a turn answered while its agent went on with what they asked for in the background
/// (2026-11-28: two members' work was done in the turns their agents began once their builds
/// ended, and their coordinator, answered before that, waited on): the turn the agent begins by
/// itself answers them too. Each such turn takes them, and leaves them again when it goes on in
/// the background once more.
const CARRIED = 'carried';

export function carry(host: HostApi, conversationId: string, asks: Ask[]): void {
  host.state.set(CARRIED, asks.length ? asks : null, conversationId);
}

function askOf(relayed: Relayed, key: string): Ask {
  return { from: relayed.from, key: relayed.key ?? key, ...(relayed.machine ? { machine: relayed.machine } : {}) };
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

export function bySender(asks: Ask[]): Ask[] {
  return [...new Map(asks.map(ask => [`${ask.machine ?? ''}:${ask.from}`, ask])).values()];
}

/// Steps that are work: what an agent writes or thinks is not, nor another answer at once.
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
  return [item.data.name, item.data.tool].some(name => typeof name === 'string' && /(^|__|\/)conversation_reply$/.test(name));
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
