import type { AgentStatus } from '../contracts/agents.ts';

/// An agent's answer about itself (available, models, commands), probed at most every few
/// minutes, since probing starts a process or a request.
///
/// A probe that fails after one that worked is most likely a busy or waking machine, not an
/// agent that went away: the last good answer stays while the probe retries every 30 seconds,
/// and the failure shows only after 10 minutes of failing. A probe that never worked shows its
/// failure at once and also retries every 30 seconds. Callers at the same time share one probe.
export class ProbeCache<T> {
  static readonly freshMs = 5 * 60_000;
  static readonly retryMs = 30_000;
  static readonly giveUpMs = 10 * 60_000;

  #probe: () => Promise<T>;
  #ok: (value: T) => boolean;
  #now: () => number;
  #shown: { value: T; at: number } | null = null;
  #good: T | null = null;
  #failingSince: number | null = null;
  #running: Promise<T> | null = null;

  constructor(probe: () => Promise<T>, ok: (value: T) => boolean, now: () => number = Date.now) {
    this.#probe = probe;
    this.#ok = ok;
    this.#now = now;
  }

  get(): Promise<T> {
    const age = this.#shown ? this.#now() - this.#shown.at : Infinity;
    if (this.#shown && age < (this.#failingSince === null ? ProbeCache.freshMs : ProbeCache.retryMs)) {
      return Promise.resolve(this.#shown.value);
    }
    this.#running ??= this.#refresh().finally(() => { this.#running = null; });
    return this.#running;
  }

  /// What it says may no longer hold: the next `get` probes.
  forget(): void {
    this.#shown = null;
  }

  /// The answer last given, without probing; null before the first probe ends.
  get last(): T | null {
    return this.#shown?.value ?? null;
  }

  async #refresh(): Promise<T> {
    const value = await this.#probe();
    const now = this.#now();
    if (this.#ok(value)) {
      this.#good = value;
      this.#failingSince = null;
    } else {
      this.#failingSince ??= now;
    }
    const shown = this.#failingSince !== null && this.#good !== null && now - this.#failingSince < ProbeCache.giveUpMs
      ? this.#good
      : value;
    this.#shown = { value: shown, at: now };
    return shown;
  }
}

/// An agent that starts but is not signed in answers nothing, or answers with its sign-in error as
/// Claude Code does: it is not one to start conversations or background work with.
export function withSignIn(status: AgentStatus, signedIn: boolean | null): AgentStatus {
  return status.available && signedIn === false ? { ...status, available: false, reason: `${status.name} 没有登录` } : status;
}
