import { allModels, type AgentModel } from '../../contracts/agents.ts';
import type { Extension, HostApi, HostReader } from '../../contracts/extensions.ts';
import type { Turn } from '../../contracts/records.ts';
import { dayFormat, zoneOf } from '../shared/time.ts';
import { TeamUsage } from './team-usage.ts';
import { emptyTally, Ledger, merge, ranHere, used, type LedgerEntry, type Tally } from './ledger.ts';

const PAGE = 1_000;
const DAY = 86_400_000;
/// The days the `week` period covers, today the last of them.
const WEEK = 7;

export type UsagePeriod = 'today' | 'week' | 'all';

export interface ConversationUsage extends Tally {
  conversationId: string;
  title: string;
  agent: string;
}

export interface UsageSummary {
  timeZone: string;
  /// Inclusive calendar dates in timeZone; lifetime starts at the first recorded usage.
  range: { period: UsagePeriod; from: string | null; to: string };
  totals: Tally;
  peakDay: { date: string; tokens: number } | null;
  activeDays: number;
  /// Days in a row with usage, up to today (or yesterday, when today has none yet).
  streak: number;
  days: ({ date: string } & Tally)[];
  /// `name`: the model's name in its agent's list when last used, for when the list no longer has it.
  models: ({ model: string; name?: string; agents: string[]; share: number } & Tally)[];
  agents: ({ agent: string } & Tally)[];
  clients: ({ client: string } & Tally)[];
}

/// Usage across every agent and model: totals, each day, each model, agent and device, from the
/// ledger each ended turn adds to. Clients draw the usage page, and the new-conversation page's
/// calendar, from `usage.summary`. Agents read how their project's conversations stand from
/// `team_usage` (`team-usage.ts`).
export function usage(): Extension {
  return {
    name: 'usage',
    setup(host) {
      const cache = new Map<string, UsageSummary>();
      const details = new Map<string, ConversationUsage[]>();
      const clear = () => { cache.clear(); details.clear(); };
      const ledger = new Ledger(host.state);

      // The agents' model lists as last read, for the names the ledger keeps: read again after
      // each turn, so a turn's count never waits for an agent's answer.
      // An agent that does not start now keeps the list it had.
      const lists = new Map<string, AgentModel[]>();
      const agentNames = new Map<string, string>();
      const readLists = () => void host.agents().then(statuses => {
        for (const agent of statuses) {
          agentNames.set(agent.id, agent.name);
          if (agent.models.length) lists.set(agent.id, allModels(agent));
        }
      }, () => undefined);
      readLists();
      new TeamUsage(host, ledger, agent => agentNames.get(agent) ?? agent).register();

      host.on('turnEnded', (_conversation, turn) => {
        ledger.add(turn, (agent, model) => listedName(lists.get(agent) ?? [], model));
        clear();
        readLists();
      });
      host.on('conversationDeleted', clear);
      // A Pi provider renamed: what its models used stays theirs.
      host.on('modelsRenamed', (agent, names) => {
        if (ledger.rename(agent, names)) clear();
      });
      /// The agent's models known by other ids now (`names`, old id to new), in its conversations,
      /// their turns and the usage counted.
      host.method('renameModels', params => {
        const agent = typeof params.agent === 'string' ? params.agent : '';
        const names = Object.fromEntries(Object.entries(params.names && typeof params.names === 'object' ? params.names : {})
          .filter((pair): pair is [string, string] => typeof pair[1] === 'string' && pair[1] !== '' && pair[1] !== pair[0]));
        if (!agent || !Object.keys(names).length) return { conversations: 0, turns: 0, tallies: 0 };
        const tallies = ledger.rename(agent, names);
        const renamed = host.renameModels(agent, names);
        clear();
        return { ...renamed, tallies };
      });
      /// The top conversations that finished a turn on a day (`YYYY-MM-DD`).
      host.method('day', params => {
        const timeZone = zoneOf(params.timeZone);
        const date = typeof params.date === 'string' ? params.date : '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { conversations: [] };
        return { conversations: conversationsOnDate(host.read, timeZone, date) };
      });
      /// A model's usage by conversation, most first: the first `limit`, and how many there are.
      host.method('conversations', params => {
        const timeZone = zoneOf(params.timeZone);
        const period: UsagePeriod = params.period === 'today' || params.period === 'week' ? params.period : 'all';
        const model = typeof params.model === 'string' ? params.model : 'unknown';
        const limit = typeof params.limit === 'number' && Number.isFinite(params.limit) ? Math.max(1, Math.min(50, Math.floor(params.limit))) : 20;
        const now = new Date();
        const key = `${timeZone}|${period}|${model}|${dayFormat(timeZone)(now)}`;
        let rows = details.get(key);
        if (!rows) {
          rows = conversationUsage(host.read, turns(host), timeZone, now, period, model);
          if (details.size >= 32) details.delete(details.keys().next().value!);
          details.set(key, rows);
        }
        return {
          rows: rows.slice(0, limit).map(row => ({ ...row, title: host.read.conversation(row.conversationId)?.title ?? row.title })),
          total: rows.length
        };
      });
      host.method('summary', params => {
        const timeZone = zoneOf(params.timeZone);
        const period: UsagePeriod = params.period === 'today' || params.period === 'week' ? params.period : 'all';
        const now = new Date();
        const key = `${timeZone}|${period}|${dayFormat(timeZone)(now)}`;
        let summary = cache.get(key);
        if (!summary) {
          summary = summarize(ledger.entries(), timeZone, now, period);
          cache.set(key, summary);
        }
        return summary;
      });
    }
  };
}

/// A model's name in an agent's list. Turns record the model they ran (`claude-haiku-5-5`) while
/// the list may offer an alias (`haiku`, named "Haiku 5.5"), so a name that ends the id also counts.
export function listedName(models: AgentModel[], id: string): string | null {
  const named = (model: AgentModel | undefined) => model && model.id !== 'default' && model.name && model.name !== id ? model.name : null;
  const exact = models.find(model => model.id === id);
  if (exact) return named(exact);
  const wanted = slug(id);
  return named(models.find(model => {
    const name = slug(model.name);
    return name !== '' && (wanted === name || wanted.endsWith(`-${name}`));
  }));
}

function slug(text: string): string {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join('-');
}

function* turns(host: HostApi): Generator<Turn> {
  let after: string | null = null;
  for (;;) {
    const page = host.read.turns(after, PAGE);
    yield* page;
    if (page.length < PAGE) return;
    after = page.at(-1)!.id;
  }
}

export function summarize(source: Iterable<LedgerEntry>, timeZone: string, now: Date, period: UsagePeriod = 'all'): UsageSummary {
  const totals = emptyTally();
  const days = new Map<string, Tally>();
  const models = new Map<string, Tally & { agents: Set<string>; name?: string; named?: string }>();
  const agents = new Map<string, Tally>();
  const clients = new Map<string, Tally>();
  const day = dayFormat(timeZone);
  const dates = new Map<string, string>();
  const { from, to } = periodRange(day, now, period);
  for (const entry of source) {
    let date = dates.get(entry.hour);
    if (!date) dates.set(entry.hour, date = day(new Date(`${entry.hour}:00:00.000Z`)));
    if (date > to || (from !== null && date < from)) continue;
    const model = at(models, entry.model, () => ({ ...emptyTally(), agents: new Set<string>() } as Tally & { agents: Set<string>; name?: string; named?: string }));
    model.agents.add(entry.agent);
    // The name it went by most lately.
    if (entry.name && (!model.named || entry.hour > model.named)) {
      model.name = entry.name;
      model.named = entry.hour;
    }
    for (const target of [totals, at(days, date), model, at(agents, entry.agent), at(clients, entry.client)]) merge(target, entry);
  }
  const sortedDays = [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, value]) => ({ date, ...value }));
  const peak = sortedDays.reduce<{ date: string; tokens: number } | null>((best, entry) =>
    !best || entry.tokens > best.tokens ? { date: entry.date, tokens: entry.tokens } : best, null);
  return {
    timeZone,
    range: { period, from: from ?? sortedDays[0]?.date ?? null, to },
    totals,
    peakDay: peak,
    activeDays: sortedDays.length,
    streak: streak(new Set(days.keys()), day, now),
    days: sortedDays,
    models: [...models].map(([model, { agents: used, name, named: _named, ...value }]) => ({
      model, ...(name ? { name } : {}), agents: [...used], share: totals.tokens ? value.tokens / totals.tokens : 0, ...value
    })).sort((a, b) => b.tokens - a.tokens),
    agents: [...agents].map(([agent, value]) => ({ agent, ...value })).sort((a, b) => b.tokens - a.tokens),
    clients: [...clients].map(([client, value]) => ({ client, ...value })).sort((a, b) => b.tokens - a.tokens)
  };
}

/// Each conversation's part of a model's usage in the period, by the day its turns ended, as the
/// chart counts them; most first.
function conversationUsage(read: Pick<HostReader, 'conversation'>, source: Iterable<Turn>, timeZone: string, now: Date,
  period: UsagePeriod, model: string): ConversationUsage[] {
  const day = dayFormat(timeZone);
  const { from, to } = periodRange(day, now, period);
  const totals = new Map<string, ConversationUsage>();
  for (const turn of source) {
    if (!turn.usage?.length || !turn.completedAt || !ranHere(turn)) continue;
    const completed = new Date(turn.completedAt);
    if (!Number.isFinite(completed.getTime())) continue;
    const date = day(completed);
    if (date > to || (from !== null && date < from)) continue;
    const entries = turn.usage.filter(entry => (entry.model ?? turn.model ?? 'unknown') === model);
    if (!entries.length) continue;
    let row = totals.get(turn.conversationId);
    if (!row) {
      const conversation = read.conversation(turn.conversationId);
      if (!conversation || conversation.deletedAt) continue;
      row = { ...emptyTally(), conversationId: conversation.id, title: conversation.title, agent: turn.agent ?? conversation.agent };
      totals.set(conversation.id, row);
    }
    row.turns += 1;
    for (const entry of entries) merge(row, used(entry));
  }
  return [...totals.values()].sort((a, b) => b.tokens - a.tokens || a.conversationId.localeCompare(b.conversationId));
}

export function periodRange(day: (date: Date) => string, now: Date, period: UsagePeriod): { from: string | null; to: string } {
  const to = day(now);
  const from = period === 'all' ? null : period === 'today' ? to : dateBefore(to, WEEK - 1);
  return { from, to };
}

/// The calendar date `count` days before `date` ("YYYY-MM-DD"). Days go by date, not by 24 hours,
/// which across a change to or from summer time lands on the wrong day.
function dateBefore(date: string, count: number): string {
  return new Date(Date.parse(`${date}T12:00:00.000Z`) - count * DAY).toISOString().slice(0, 10);
}

export function conversationsOnDate(read: Pick<HostReader, 'conversations' | 'conversationTurns'>, timeZone: string, date: string) {
  const day = dayFormat(timeZone);
  // Any time zone's start of this date is later than UTC minus fourteen hours.
  const earliest = Date.parse(`${date}T00:00:00.000Z`) - 14 * 3_600_000;
  return read.conversations({ includeArchived: true })
    .filter(conversation => !conversation.deletedAt && conversation.parentId === null && Date.parse(conversation.activityAt) >= earliest)
    .map(conversation => {
      let completedAt = '';
      for (const turn of read.conversationTurns(conversation.id)) {
        if (!turn.completedAt || turn.completedAt <= completedAt) continue;
        const ended = new Date(turn.completedAt);
        if (Number.isFinite(ended.getTime()) && day(ended) === date) completedAt = turn.completedAt;
      }
      return { conversation, completedAt };
    })
    .filter(value => value.completedAt !== '')
    .sort((a, b) => b.completedAt.localeCompare(a.completedAt) || a.conversation.id.localeCompare(b.conversation.id))
    .map(value => value.conversation);
}

function streak(active: Set<string>, day: (date: Date) => string, now: Date): number {
  const today = day(now);
  const daysAgo = (count: number) => dateBefore(today, count);
  const start = active.has(daysAgo(0)) ? 0 : 1;
  let count = 0;
  while (active.has(daysAgo(start + count))) count += 1;
  return count;
}

function at<T>(map: Map<string, T>, key: string, create: () => T = emptyTally as () => T): T {
  let value = map.get(key);
  if (!value) {
    value = create();
    map.set(key, value);
  }
  return value;
}

export default usage;
