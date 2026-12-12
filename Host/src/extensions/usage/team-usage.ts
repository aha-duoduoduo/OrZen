import type { HostApi } from '../../contracts/extensions.ts';
import { optional } from '../../contracts/extensions.ts';
import type { Conversation, ModelUsage, Turn } from '../../contracts/records.ts';
import { dayFormat, zoneOf } from '../shared/time.ts';
import { checksIn, type Check } from './checks.ts';
import { periodRange } from './index.ts';
import { emptyTally, merge, ranHere, used, type Ledger, type Tally } from './ledger.ts';
import { WeeklyWorth } from './weekly.ts';
import { worth } from './worth.ts';

/// Conversations told of one by one, those that used most today first; with the rest counted, the
/// answer for a large project stays under some 3,000 characters.
const LISTED = 20;
const TURNS_LISTED = 30;
const NOTE = '百分数是约占那一家每周额度的多少（同一账号在别处也用时偏大）；还换算不出时写美元，“约”是按单价折算的。';

/// `team_usage`: how each of a project's conversations stands, for whoever weighs what to do about
/// it. Only from what this Host already has: the turns, what the running ones told so far, the
/// limits as last told and the commands recorded. Nothing is asked of an account for it.
export class TeamUsage {
  #host: HostApi;
  #ledger: Ledger;
  #agentName: (agent: string) => string;
  #weekly: WeeklyWorth;
  /// What the running turns used so far, by turn.
  #running = new Map<string, ModelUsage[]>();
  /// When a model last answered in each conversation, as far as it was heard.
  #called = new Map<string, number>();

  constructor(host: HostApi, ledger: Ledger, agentName: (agent: string) => string) {
    this.#host = host;
    this.#ledger = ledger;
    this.#agentName = agentName;
    this.#weekly = new WeeklyWorth(host, (agent, counts, since) => this.#spent(agent, counts, since));
  }

  register(): void {
    const host = this.#host;
    host.on('limits', (agent, limits) => this.#weekly.told(agent, limits));
    host.on('turnUsage', (conversationId, turnId, usage) => {
      this.#running.set(turnId, usage);
      this.#called.set(conversationId, Date.now());
    });
    host.on('turnEnded', (_conversation, turn) => void this.#running.delete(turn.id));
    host.on('conversationDeleted', conversation => void this.#called.delete(conversation.id));
    host.tool({
      name: 'team_usage',
      description: [
        "How this project's conversations active today stand: agent, model and effort, what each used today and in seven days (as a share of the weekly allowance, or in dollars), its context and compactions, cache, builds and tests; and what each agent has left.",
        '`conversation` (a name or id) adds its turns of today. From what this machine recorded: it asks no account and no model.'
      ].join(' '),
      inputSchema: { type: 'object', properties: { conversation: { type: 'string' } } },
      call: async (args, context) => {
        const self = host.read.requireConversation(context.conversationId);
        const wanted = optional(args.conversation);
        const members = host.read.conversations({ includeArchived: true }).filter(entry => !entry.parentId && !entry.deletedAt && projectOf(entry) === projectOf(self));
        if (!wanted) return this.#project(self, members);
        const name = wanted.trim().toLowerCase();
        const found = members.find(entry => entry.id === wanted.trim()) ?? members.find(entry => entry.title.toLowerCase() === name)
          ?? members.find(entry => entry.title.toLowerCase().includes(name));
        if (!found) return { text: `No conversation of this project is called "${wanted}".`, isError: true };
        return this.#one(found);
      }
    });
  }

  #project(self: Conversation, members: Conversation[]): string {
    const now = new Date();
    const { day, week, today } = days(now);
    const taken = members.filter(entry => entry.status !== 'idle' || day(new Date(entry.activityAt)) >= week).map(entry => this.#take(entry, now));
    const shown = taken.filter(entry => entry.conversation.status !== 'idle' || day(new Date(entry.conversation.activityAt)) === today || entry.today.length)
      .sort((one, other) => cost(other.today) - cost(one.today));
    const rest = shown.slice(LISTED);
    return [
      `${this.#host.read.projectName(projectOf(self))}：今天 ${this.#amount(taken.flatMap(entry => entry.today))}，近七天 ${this.#amount(taken.flatMap(entry => entry.week))}。${NOTE}`,
      this.#left(now),
      ...shown.slice(0, LISTED).map(entry => this.#line(entry, now)),
      ...(rest.length ? [`另有 ${rest.length} 个用得更少，今天共 ${this.#amount(rest.flatMap(entry => entry.today))}`] : [])
    ].join('\n');
  }

  #one(conversation: Conversation): string {
    const now = new Date();
    const taken = this.#take(conversation, now);
    const turns = taken.turns.filter(turn => turn.conversationId === conversation.id);
    const children = taken.today.filter(part => part.conversationId !== conversation.id);
    return [
      NOTE,
      this.#left(now),
      this.#line(taken, now),
      ...(turns.length > TURNS_LISTED ? [`今天共 ${turns.length} 轮，下面是最近 ${TURNS_LISTED} 轮：`] : [`今天 ${turns.length} 轮：`]),
      ...turns.slice(-TURNS_LISTED).map((turn, index, listed) => this.#turn(turn, listed[index - 1], taken, now)),
      ...(children.length ? [`它的子代理对话：${this.#amount(children)}`] : [])
    ].join('\n');
  }

  /// A conversation's turns with its subagents', as used today and in the week, by the day a turn
  /// ended as the usage page counts them; a running one is today's.
  #take(conversation: Conversation, now: Date): Taken {
    const { day, week, today } = days(now);
    const family = [conversation];
    for (const entry of family) family.push(...this.#host.read.children(entry.id));
    const taken: Taken = { conversation, turns: [], today: [], week: [], untold: false, lastCall: this.#called.get(conversation.id) ?? null, lastModel: null };
    for (const member of family) {
      for (const turn of this.#host.read.conversationTurns(member.id)) {
        if (!ranHere(turn) || !turn.startedAt) continue;
        const running = turn.status === 'running';
        if (!running && !turn.completedAt) continue;
        const date = running ? today : day(new Date(turn.completedAt!));
        if (date < week) continue;
        if (member === conversation && turn.agent === conversation.agent && turn.model) taken.lastModel = turn.model;
        const usage = running ? this.#running.get(turn.id) : turn.usage;
        if (running && !usage) taken.untold = true;
        if (!running && member === conversation && usage?.length) taken.lastCall = Math.max(taken.lastCall ?? 0, Date.parse(turn.completedAt!));
        const parts = (usage ?? []).map((entry): Part => ({
          conversationId: member.id, turnId: turn.id, agent: turn.agent ?? member.agent, model: entry.model ?? turn.model ?? 'unknown', used: used(entry)
        }));
        taken.week.push(...parts);
        if (date !== today) continue;
        taken.today.push(...parts);
        taken.turns.push(turn);
      }
    }
    return taken;
  }

  #line(taken: Taken, now: Date): string {
    const { conversation } = taken;
    const own = taken.today.filter(part => part.conversationId === conversation.id);
    const state = conversation.status === 'idle' ? '' : conversation.status === 'waiting' ? '，在等用户' : '，运行中';
    const { context } = conversation;
    const compactions = this.#compactions(taken.turns.filter(turn => turn.conversationId === conversation.id), now);
    const called = taken.lastCall ? `${ago(now.getTime() - taken.lastCall)}前调用` : null;
    return [
      `「${conversation.title}」${this.#runs(conversation.agent, conversation.model ?? taken.lastModel, conversation.effort)}${state}`,
      [
        `今天 ${this.#amount(taken.today)}${detail(taken.today)}${taken.untold ? '，不含正在运行的这一轮' : ''}，七天 ${this.#amount(taken.week)}`,
        [
          context?.maxTokens ? `上下文 ${tokens(context.usedTokens)}（${this.#host.compactAt(conversation.id) ? '压缩点' : '上限'}的 ${Math.round(context.usedTokens / context.maxTokens * 100)}%）` : null,
          compactions ? `今天压缩 ${compactions} 次` : null
        ].filter(Boolean).join('，'),
        [cached(own), called].filter(Boolean).join('，'), this.#checks(taken.turns, now)
      ].filter(Boolean).join('；')
    ].join('\n');
  }

  /// What it ran on is said where it is not what `before` ran on.
  #turn(turn: Turn, before: Turn | undefined, taken: Taken, now: Date): string {
    const runs = (entry: Turn) => this.#runs(entry.agent ?? taken.conversation.agent, entry.model, entry.effort);
    const parts = taken.today.filter(part => part.turnId === turn.id);
    const end = turn.completedAt ? new Date(turn.completedAt) : now;
    const compactions = this.#compactions([turn], now);
    const state = turn.status === 'running' ? `运行中${this.#running.has(turn.id) ? '' : '，用量还不知道'}` : turn.status === 'failed' ? '失败' : turn.status === 'interrupted' ? '被停下' : null;
    return [
      `- ${clock(new Date(turn.startedAt!), now)} 起 ${ago(end.getTime() - Date.parse(turn.startedAt!))}`, before && runs(before) === runs(turn) ? null : runs(turn),
      state, parts.length ? `${this.#amount(parts)}${detail(parts)}` : null, cached(parts), compactions ? `压缩 ${compactions} 次` : null, this.#checks([turn], now)
    ].filter(Boolean).join('；');
  }

  #runs(agent: string, model: string | null, effort: string | null): string {
    return [this.#agentName(agent), model, effort].filter(Boolean).join(' ');
  }

  /// What was used, for each agent: the share of its weekly allowance, else dollars, else tokens.
  #amount(parts: Part[]): string {
    const agents = new Map<string, Part[]>();
    for (const part of parts) agents.set(part.agent, [...agents.get(part.agent) ?? [], part]);
    const amounts = [...agents].sort(([, one], [, other]) => cost(other) - cost(one)).map(([agent, own]) => {
      const worths = own.map(part => ({ part, worth: worth(agent, part.model, part.used) }));
      const unpriced = worths.reduce((sum, entry) => sum + entry.worth.unpriced, 0);
      const priced = worths.filter(entry => entry.worth.cost > 0);
      const shares = priced.map(entry => this.#weekly.share(agent, entry.part.model, entry.worth.cost));
      const total = priced.reduce((sum, entry) => sum + entry.worth.cost, 0);
      const known = !priced.length ? null
        : shares.every(share => share !== null) ? `${percent(shares.reduce<number>((sum, share) => sum + share!, 0))}`
        : priced.some(entry => entry.worth.reckoned) ? `约 ${dollars(total)}` : dollars(total);
      const amount = [known, unpriced ? `${tokens(unpriced)} Token` : null].filter(Boolean).join('加 ') || '0';
      return agents.size > 1 ? `${this.#agentName(agent)} ${amount}` : amount;
    });
    return amounts.join('、') || '没有用量';
  }

  /// What each agent has left, as last told, with how old that is.
  #left(now: Date): string {
    const agents = [...this.#weekly.limits].map(([agent, limits]) => {
      const windows = limits.windows.map(window => `${window.label}剩 ${Math.max(0, Math.round(100 - window.usedPercent))}%${window.resetsAt ? `（${clock(new Date(Date.parse(window.resetsAt) + 30_000), now)} 重置）` : ''}`);
      const balances = (limits.balances ?? []).flatMap(balance => balance.remaining === null ? [] : [`${balance.label} 剩 ${balance.remaining.toFixed(2)} ${balance.unit}`]);
      const credits = limits.credits ? [limits.credits.unlimited ? '积分不限' : `积分 ${Math.round(limits.credits.balance ?? 0)}`] : [];
      const told = [...windows, ...credits, ...balances];
      const at = [limits.checkedAt, ...limits.windows.map(window => window.checkedAt ?? '')].sort().at(-1)!;
      return told.length ? `${this.#agentName(agent)} ${told.join('、')}（${ago(now.getTime() - Date.parse(at))}前）` : null;
    }).filter(Boolean);
    return `剩余额度：${agents.join('；') || 'Host 启动后还没有读到过'}`;
  }

  #compactions(turns: Turn[], now: Date): number {
    const { day, today } = days(now);
    return turns.reduce((count, turn) => count + this.#host.read.turnItems(turn.id, 'compaction')
      .filter(item => item.status === 'completed' && day(new Date(item.createdAt)) === today).length, 0);
  }

  #checks(turns: Turn[], now: Date): string | null {
    const { day, today } = days(now);
    const counts: Record<Check, number> = { build: 0, test: 0 };
    let failed = 0;
    for (const item of turns.flatMap(turn => this.#host.read.turnItems(turn.id, 'command'))) {
      if (item.status === 'running' || typeof item.data.command !== 'string' || day(new Date(item.createdAt)) !== today) continue;
      const checks = checksIn(item.data.command);
      for (const check of checks) counts[check] += 1;
      if (checks.size && (item.status === 'failed' || Number(item.data.exitCode ?? 0) !== 0)) failed += 1;
    }
    const done = [counts.build ? `编译约 ${counts.build}` : null, counts.test ? `测试约 ${counts.test}` : null].filter(Boolean);
    return done.length ? `${done.join('、')}${failed ? `，没通过 ${failed}` : ''}` : null;
  }

  /// Dollars used here since a time, of the models that count: ended turns by the hour they ended,
  /// and the running ones so far.
  #spent(agent: string, counts: (model: string) => boolean, since: number): number {
    const from = new Date(since).toISOString().slice(0, 13);
    const tallies = new Map<string, Tally>();
    const add = (model: string, tally: Tally) => {
      if (!counts(model)) return;
      const sum = tallies.get(model) ?? emptyTally();
      tallies.set(model, sum);
      merge(sum, tally);
    };
    let total = 0;
    for (const entry of this.#ledger.entries()) if (entry.source === 'orzen' && entry.agent === agent && entry.hour >= from) add(entry.model, entry);
    for (const [model, tally] of tallies) total += worth(agent, model, tally).cost;
    tallies.clear();
    for (const [turnId, usage] of this.#running) {
      const turn = this.#host.read.turn(turnId);
      if (turn?.status !== 'running') this.#running.delete(turnId);
      else if (turn.agent === agent) for (const entry of usage) add(entry.model ?? turn.model ?? 'unknown', used(entry));
    }
    for (const [model, tally] of tallies) total += worth(agent, model, tally).cost;
    return total;
  }
}

/// What one turn used of one model.
interface Part {
  conversationId: string;
  turnId: string;
  agent: string;
  model: string;
  used: Tally;
}

interface Taken {
  conversation: Conversation;
  /// Today's turns, its subagents' too.
  turns: Turn[];
  today: Part[];
  week: Part[];
  /// A running turn whose agent does not tell what it used until it ends.
  untold: boolean;
  lastCall: number | null;
  /// What the conversation's agent ran last, for one left to the agent's own choice of model.
  lastModel: string | null;
}

function projectOf(conversation: Conversation): string {
  return conversation.project ?? conversation.cwd;
}

function days(now: Date) {
  const day = dayFormat(zoneOf(null));
  const { from, to } = periodRange(day, now, 'week');
  return { day, week: from!, today: to };
}

function cost(parts: Part[]): number {
  return parts.reduce((sum, part) => sum + worth(part.agent, part.model, part.used).cost, 0);
}

/// Where the cost went and over how many calls: "（读缓存 61%、写缓存 22%、输出 15%，412 次调用）".
function detail(parts: Part[]): string {
  const worths = parts.map(part => worth(part.agent, part.model, part.used));
  const sum = (field: 'cost' | 'read' | 'write' | 'output') => worths.reduce((total, entry) => total + entry[field], 0);
  const whole = sum('cost');
  const requests = parts.reduce((total, part) => total + part.used.requests, 0);
  const share = (field: 'read' | 'write' | 'output') => `${Math.round(sum(field) / whole * 100)}%`;
  const told = [
    ...(sum('read') + sum('write') + sum('output') > 0 ? [`读缓存 ${share('read')}、写缓存 ${share('write')}、输出 ${share('output')}`] : []),
    ...(requests ? [`${requests} 次调用`] : [])
  ];
  return told.length ? `（${told.join('，')}）` : '';
}

/// How much of what the model was given came from its cache.
function cached(parts: Part[]): string | null {
  const sum = parts.reduce((total, { used: { inputTokens, cacheReadTokens, cacheWriteTokens } }) =>
    ({ read: total.read + cacheReadTokens, all: total.all + inputTokens + cacheReadTokens + cacheWriteTokens }), { read: 0, all: 0 });
  return sum.all ? `缓存读到 ${Math.floor(sum.read / sum.all * 100)}%` : null;
}

function tokens(count: number): string {
  return count >= 1e8 ? `${(count / 1e8).toFixed(1)} 亿` : count >= 1e4 ? `${(count / 1e4).toFixed(1)} 万` : String(count);
}

function percent(value: number): string {
  return value < 0.01 ? '不到 0.01%' : value < 1 ? `${value.toFixed(2)}%` : value < 10 ? `${value.toFixed(1)}%` : `${Math.round(value)}%`;
}

function dollars(value: number): string {
  return value < 0.01 ? '不到 0.01 美元' : `${value < 10 ? value.toFixed(2) : Math.round(value)} 美元`;
}

function ago(milliseconds: number): string {
  const minutes = Math.round(milliseconds / 60_000);
  return minutes < 1 ? '不到 1 分钟' : minutes < 60 ? `${minutes} 分钟` : minutes < 2_880 ? `${(minutes / 60).toFixed(1)} 小时` : `${Math.round(minutes / 1_440)} 天`;
}

/// "14:02", with the date when it is another day.
function clock(date: Date, now: Date): string {
  const two = (value: number) => String(value).padStart(2, '0');
  const time = `${two(date.getHours())}:${two(date.getMinutes())}`;
  return date.toDateString() === now.toDateString() ? time : `${date.getMonth() + 1}-${date.getDate()} ${time}`;
}
