import type { UsageLimits } from '../../contracts/agents.ts';
import type { HostApi } from '../../contracts/extensions.ts';
import { errorText } from '../../contracts/errors.ts';

/// Limits change little in a minute: each agent's are read at most this often…
const SETTLED_MS = 60_000;
/// …or this often once a window is nearly used up, when it can run out any moment.
const NEAR_MS = 15_000;
const NEAR_PERCENT = 90;

/// Each agent's limits, read through its adapter: reads asked at once share one, and a read asked
/// `fresh` (the agents' tool, the apps' refresh) goes to the account unless one just did. Each
/// read, and what a model's reply told since, is pushed to the apps (`limits.changed`), whose usage
/// rings show it at once. A reply knows only some of the numbers, so it does not count as a read.
export class LimitReads {
  #host: HostApi;
  #last = new Map<string, { at: number; value: UsageLimits | null }>();
  #reading = new Map<string, Promise<UsageLimits | null>>();
  #now: () => number;

  constructor(host: HostApi, now: () => number) {
    this.#host = host;
    this.#now = now;
    host.on('limits', (agent, value) => {
      this.#last.set(agent, { at: this.#last.get(agent)?.at ?? -Infinity, value });
      host.push({ all: true }, 'changed', { agent, limits: value });
    });
  }

  /// `force`: read now whenever it was last, after something that changes them (a reset used).
  read(agent: string, how: { fresh?: boolean; force?: boolean } = {}): Promise<UsageLimits | null> {
    const going = this.#reading.get(agent);
    // One begun before what changed them is not the read asked for.
    if (going) return how.force ? going.then(() => this.read(agent, how)) : going;
    const last = this.#last.get(agent);
    const gap = !how.fresh ? SETTLED_MS : nearlyUsedUp(last?.value) ? NEAR_MS : SETTLED_MS;
    if (last && !how.force && this.#now() - last.at < gap) return Promise.resolve(last.value);
    const read = this.#host.limits(agent, how.fresh || how.force ? { fresh: true } : undefined).then(value => {
      this.#last.set(agent, { at: this.#now(), value });
      return value;
    }, error => {
      // A read that fails (a busy machine, a slow start) keeps the last answer, which says when it
      // was checked, and waits as long as a read before the next.
      this.#host.log('read.failed', { agent, error: errorText(error) });
      this.#last.set(agent, { at: this.#now(), value: last?.value ?? null });
      return last?.value ?? null;
    }).finally(() => this.#reading.delete(agent));
    this.#reading.set(agent, read);
    return read;
  }
}

function nearlyUsedUp(limits: UsageLimits | null | undefined): boolean {
  return (limits?.windows ?? []).some(window => window.usedPercent >= NEAR_PERCENT);
}
