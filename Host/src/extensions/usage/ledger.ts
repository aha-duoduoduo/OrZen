import type { HostApi } from '../../contracts/extensions.ts';
import type { ModelUsage, Turn } from '../../contracts/records.ts';

/// Tokens and calls added up; `turns` counts a turn once, on its first model.
export interface Tally {
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUSD: number;
  /// Model requests where the agent reports them.
  requests: number;
  turns: number;
}

/// Where usage was counted: turns run here, or history brought from Codex Manager, kept in the
/// ledgers of the machines that had it.
export type LedgerSource = 'orzen' | 'codex-manager';

export interface LedgerEntry extends Tally {
  /// The UTC hour it was used in, `2026-10-30T05`.
  hour: string;
  source: LedgerSource;
  agent: string;
  model: string;
  /// The device a person sent from, or the kind of sender (agent, extension); `import` for history.
  client: string;
  /// The model's name in the agent's list when it was used, for when the list no longer has it.
  name?: string;
}

/// A model's name in its agent's list now, or null when the list has no such model.
export type ModelNames = (agent: string, model: string) => string | null;

/// A tally as stored, with the model's name when it was counted.
type Stored = Tally & { name?: string };

/// Turns read from an imported session ran elsewhere, and a fork's copies of earlier turns are
/// counted where they ran.
export function ranHere(turn: Turn): boolean {
  return !turn.copiedFrom && !turn.imported;
}

type Key = Pick<LedgerEntry, 'source' | 'agent' | 'model' | 'client'>;

const DAYS = 'ledger:days';
const FIELDS = ['tokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUSD', 'requests', 'turns'] as const;
const SEPARATOR = '\u001f';

/// What the usage page counts, kept apart from the turns: each hour's tally by source, agent,
/// model and sender. Deleting a conversation takes its turns but leaves what they used, and a
/// forked conversation's copies of earlier turns are never counted. Stored a UTC day to a key,
/// so a turn's end rewrites that day's hours only.
export class Ledger {
  #state: HostApi['state'];
  #hours = new Map<string, Map<string, Stored>>();

  constructor(state: HostApi['state']) {
    this.#state = state;
    for (const day of state.get<string[]>(DAYS) ?? []) {
      const saved = state.get<Record<string, Record<string, Stored>>>(dayKey(day)) ?? {};
      for (const [hour, entries] of Object.entries(saved)) this.#hours.set(hour, new Map(Object.entries(entries)));
    }
  }

  /// A turn that ended here.
  add(turn: Turn, names: ModelNames = () => null): void {
    this.#save(this.#count(turn, names));
  }

  /// The agent's models known by other ids now: what they used is counted under the new ones.
  /// Returns how many tallies moved.
  rename(agent: string, names: Record<string, string>): number {
    const hours: string[] = [];
    let moved = 0;
    for (const [hour, entries] of this.#hours) {
      for (const [name, tally] of [...entries]) {
        const key = parse(name);
        const to = key.agent === agent && Object.hasOwn(names, key.model) ? names[key.model]! : null;
        if (!to || to === key.model) continue;
        entries.delete(name);
        // The name it had belongs to the old id; the new one's comes from the list.
        const { name: _old, ...value } = tally;
        merge(this.#tally(hour, { ...key, model: to }), value);
        hours.push(hour);
        moved += 1;
      }
    }
    this.#save(hours);
    return moved;
  }

  *entries(): Generator<LedgerEntry> {
    for (const [hour, entries] of this.#hours) {
      for (const [key, tally] of entries) yield { hour, ...parse(key), ...tally };
    }
  }

  #count(turn: Turn, names: ModelNames): string[] {
    if (!turn.usage?.length || !turn.completedAt || !ranHere(turn)) return [];
    const completed = new Date(turn.completedAt);
    if (!Number.isFinite(completed.getTime())) return [];
    const hour = completed.toISOString().slice(0, 13);
    const agent = turn.agent ?? 'unknown';
    const client = turn.from.kind === 'user' ? turn.from.client ?? 'unknown' : turn.from.kind;
    turn.usage.forEach((entry, index) => {
      const model = entry.model ?? turn.model ?? 'unknown';
      const tally = this.#tally(hour, { source: 'orzen', agent, model, client });
      merge(tally, used(entry));
      const name = names(agent, model);
      if (name) tally.name = name;
      if (index === 0) tally.turns += 1;
    });
    return [hour];
  }

  #tally(hour: string, key: Key): Stored {
    let entries = this.#hours.get(hour);
    if (!entries) this.#hours.set(hour, entries = new Map());
    const name = [key.source, key.agent, key.model, key.client].join(SEPARATOR);
    let tally = entries.get(name);
    if (!tally) entries.set(name, tally = emptyTally());
    return tally;
  }

  #save(hours: Iterable<string>): void {
    const days = new Set([...hours].map(hour => hour.slice(0, 10)));
    if (!days.size) return;
    for (const day of days) {
      const value: Record<string, Record<string, Stored>> = {};
      for (let hour = 0; hour < 24; hour += 1) {
        const key = `${day}T${String(hour).padStart(2, '0')}`;
        const entries = this.#hours.get(key);
        if (entries?.size) value[key] = Object.fromEntries(entries);
      }
      this.#state.set(dayKey(day), Object.keys(value).length ? value : null);
    }
    const known = new Set(this.#state.get<string[]>(DAYS) ?? []);
    if ([...days].some(day => !known.has(day))) this.#state.set(DAYS, [...new Set([...known, ...days])].sort());
  }
}

export function emptyTally(): Tally {
  return { tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUSD: 0, requests: 0, turns: 0 };
}

export function merge(target: Tally, value: Tally): void {
  for (const field of FIELDS) target[field] += value[field];
}

/// A model's part of a turn as the ledger counts it.
export function used(entry: ModelUsage): Tally {
  return {
    tokens: entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheWriteTokens,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    cacheReadTokens: entry.cacheReadTokens,
    cacheWriteTokens: entry.cacheWriteTokens,
    costUSD: entry.costUSD ?? 0,
    requests: entry.requests ?? 0,
    turns: 0
  };
}

function parse(key: string): Key {
  const [source, agent, model, client] = key.split(SEPARATOR) as [LedgerSource, string, string, string];
  return { source, agent, model, client };
}

function dayKey(day: string): string {
  return `ledger:${day}`;
}
