import { windowCoversModel, type UsageLimits, type UsageWindow } from '../../contracts/agents.ts';
import type { HostApi } from '../../contracts/extensions.ts';

const HOUR = 3_600_000;
const WEEK_MINUTES = 10_080;
const ENOUGH_PERCENT = 5;
const ENOUGH_SPENT = 1;
const EMPTIED_PERCENT = 3;

interface Known {
  percent: number;
  resetsAt: string;
  plan: string | null;
  since?: number;
  perPercent?: number;
}

export class WeeklyWorth {
  #host: HostApi;
  #spent: (agent: string, counts: (model: string) => boolean, since: number) => number;
  #limits = new Map<string, UsageLimits>();

  constructor(host: HostApi, spent: (agent: string, counts: (model: string) => boolean, since: number) => number) {
    this.#host = host;
    this.#spent = spent;
  }

  get limits(): ReadonlyMap<string, UsageLimits> {
    return this.#limits;
  }

  told(agent: string, limits: UsageLimits, now = Date.now()): void {
    this.#limits.set(agent, limits);
    if (limits.elsewhere) return;
    for (const window of limits.windows) {
      if (!weekly(window) || !window.resetsAt) continue;
      const reset = Date.parse(window.resetsAt);
      const before = this.#known(agent, window.id);
      const same = before && before.plan === limits.plan && Math.abs(Date.parse(before.resetsAt) - reset) < HOUR;
      if (same && before.percent === window.usedPercent) continue;
      const since = same ? before.percent - window.usedPercent >= EMPTIED_PERCENT ? now : before.since : undefined;
      const spent = window.usedPercent >= ENOUGH_PERCENT && window.usedPercent < 100
        ? this.#spent(agent, model => windowCoversModel(window, model), since ?? reset - WEEK_MINUTES * 60_000) : 0;
      const perPercent = spent >= ENOUGH_SPENT ? spent / window.usedPercent : before?.plan === limits.plan ? before.perPercent : undefined;
      this.#host.state.set(`weekly:${agent}:${window.id}`, {
        percent: window.usedPercent, resetsAt: window.resetsAt, plan: limits.plan, ...(since ? { since } : {}), ...(perPercent ? { perPercent } : {})
      } satisfies Known);
    }
  }

  share(agent: string, model: string, cost: number): number | null {
    const limits = this.#limits.get(agent);
    const window = limits && !limits.elsewhere ? limits.windows.find(entry => weekly(entry) && windowCoversModel(entry, model)) : null;
    const perPercent = window && this.#known(agent, window.id)?.perPercent;
    return perPercent ? cost / perPercent : null;
  }

  #known(agent: string, window: string): Known | null {
    return this.#host.state.get<Known>(`weekly:${agent}:${window}`);
  }
}

function weekly(window: UsageWindow): boolean {
  return window.windowMinutes === WEEK_MINUTES && (!window.model || Boolean(window.group));
}
