import type { UsageLimits, UsageWindow } from '../../contracts/agents.ts';
import type { HostApi } from '../../contracts/extensions.ts';

const HOUR = 3_600_000;
const WEEK_MINUTES = 10_080;
/// Too little of the week used says too little: the figures come in whole percents.
const ENOUGH_PERCENT = 5;
/// So does too little used here, in dollars, where the rest was used somewhere else.
const ENOUGH_SPENT = 1;
/// Less is the same figure rounded another way; more is a reset that emptied the window.
const EMPTIED_PERCENT = 3;

/// What is known of a weekly window: as last told, since when it counts if a reset emptied it
/// midway, and the dollars one percent of it stood for when last worked out.
interface Known {
  percent: number;
  resetsAt: string;
  plan: string | null;
  since?: number;
  perPercent?: number;
}

/// What one percent of an account's weekly allowance is worth: what this machine used since the
/// window began, over how full it is now. Use elsewhere on the same account makes it look smaller,
/// and the shares worked out with it larger than they are. `spent` gives the dollars used here since a time.
export class WeeklyWorth {
  #host: HostApi;
  #spent: (agent: string, counts: (model: string) => boolean, since: number) => number;
  #limits = new Map<string, UsageLimits>();

  constructor(host: HostApi, spent: (agent: string, counts: (model: string) => boolean, since: number) => number) {
    this.#host = host;
    this.#spent = spent;
  }

  /// The limits as last told, by agent.
  get limits(): ReadonlyMap<string, UsageLimits> {
    return this.#limits;
  }

  told(agent: string, limits: UsageLimits, now = Date.now()): void {
    this.#limits.set(agent, limits);
    // The account is another machine's, which used the rest of it.
    if (limits.elsewhere) return;
    for (const window of limits.windows) {
      if (!weekly(agent, window) || !window.resetsAt) continue;
      const reset = Date.parse(window.resetsAt);
      const before = this.#known(agent, window.id);
      const same = before && before.plan === limits.plan && Math.abs(Date.parse(before.resetsAt) - reset) < HOUR;
      if (same && before.percent === window.usedPercent) continue;
      const since = same ? before.percent - window.usedPercent >= EMPTIED_PERCENT ? now : before.since : undefined;
      // Used up, work may go on with credits, which are no part of the window.
      const spent = window.usedPercent >= ENOUGH_PERCENT && window.usedPercent < 100
        ? this.#spent(agent, model => poolOf(agent, model) === window.id || (poolOf(agent, model) === null && !window.model), since ?? reset - WEEK_MINUTES * 60_000) : 0;
      const perPercent = spent >= ENOUGH_SPENT ? spent / window.usedPercent : before?.plan === limits.plan ? before.perPercent : undefined;
      this.#host.state.set(`weekly:${agent}:${window.id}`, {
        percent: window.usedPercent, resetsAt: window.resetsAt, plan: limits.plan, ...(since ? { since } : {}), ...(perPercent ? { perPercent } : {})
      } satisfies Known);
    }
  }

  /// The share of the weekly allowance `cost` is, in percent; null when too little is known.
  share(agent: string, model: string, cost: number): number | null {
    const limits = this.#limits.get(agent);
    const pool = poolOf(agent, model);
    const window = limits && !limits.elsewhere ? limits.windows.find(entry => weekly(agent, entry) && (pool ? entry.id === pool : !entry.model)) : null;
    const perPercent = window && this.#known(agent, window.id)?.perPercent;
    return perPercent ? cost / perPercent : null;
  }

  #known(agent: string, window: string): Known | null {
    return this.#host.state.get<Known>(`weekly:${agent}:${window}`);
  }
}

/// The window of its own that Antigravity counts a model in: its Claude and GPT ones apart from
/// Gemini's. Elsewhere all count in the account's.
function poolOf(agent: string, model: string): string | null {
  return agent === 'antigravity' && !/gemini/i.test(model) ? 'others-week' : null;
}

/// A weekly window all of an account's models count in, or one of Antigravity's two.
function weekly(agent: string, window: UsageWindow): boolean {
  return window.windowMinutes === WEEK_MINUTES && (!window.model || agent === 'antigravity');
}
