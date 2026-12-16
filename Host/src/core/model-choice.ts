import { HostError } from '../contracts/errors.ts';
import type { AgentDriver, AgentModel, AgentStatus } from '../contracts/agents.ts';
import type { Store } from '../store/store.ts';
import { agentStatuses } from './agent-options.ts';

/// Which of an agent's models OrZen offers, in which order and under which names, for an agent with
/// `capabilities.modelChoice`. It is OrZen's alone (user's rule, 2026-12-13): the agent's own files
/// and processes are not touched and may run any model, as the user uses them elsewhere; the ids
/// given to it stay its own.
export interface ModelChoice {
  order: string[];
  /// The ones offered; null offers all of them, those the agent adds later too.
  shown: string[] | null;
  names: Record<string, string>;
  /// What a conversation given no model runs; null leaves it to the agent's own.
  default: string | null;
}

/// A model as the page that manages them lists it: under the agent's own name, with the user's.
export interface ManagedModel {
  id: string;
  name: string;
  alias?: string;
  shown: boolean;
}

export class ModelChoices {
  #store: Store;
  #agents: Map<string, AgentDriver>;

  constructor(store: Store, agents: Map<string, AgentDriver>) {
    this.#store = store;
    this.#agents = agents;
  }

  /// Every agent's status with its models as offered, the others in `hiddenModels`.
  async statuses(): Promise<AgentStatus[]> {
    return (await agentStatuses(this.#agents)).map(status => this.#apply(status));
  }

  /// All of an agent's models in the order kept, the offered ones before the others: among
  /// hundreds, those chosen are then together, to order them.
  /// `ownDefault` is the agent's own, from which the page works out the default as `#default` does.
  async read(agent: string): Promise<{ models: ManagedModel[]; default: string | null; chosenDefault: string | null; ownDefault: string | null }> {
    const driver = this.#managed(agent);
    const models = this.#ordered(agent, (await driver.status()).models);
    const offered = this.#offered(agent, models);
    const names = this.#saved(agent)?.names ?? {};
    const shown = new Set(offered.map(model => model.id));
    return {
      models: [...offered, ...models.filter(model => !shown.has(model.id))].map(model => ({ id: model.id, name: model.name, ...(names[model.id] ? { alias: names[model.id] } : {}), shown: shown.has(model.id) })),
      default: this.#default(agent, offered),
      chosenDefault: this.#saved(agent)?.default ?? null,
      ownDefault: this.#own(agent)
    };
  }

  save(agent: string, values: Record<string, unknown>): void {
    this.#managed(agent);
    const ids = (value: unknown) => {
      if (!Array.isArray(value) || !value.every(id => typeof id === 'string' && id)) throw new HostError('invalid', '模型不对');
      return [...new Set(value as string[])];
    };
    const shown = values.shown === null ? null : ids(values.shown);
    if (shown && !shown.length) throw new HostError('invalid', '至少要勾选一个模型');
    const names = values.names;
    if (!names || typeof names !== 'object' || Array.isArray(names)) throw new HostError('invalid', '模型不对');
    const choice: ModelChoice = {
      order: ids(values.order),
      shown,
      names: Object.fromEntries(Object.entries(names).flatMap(([id, name]) => (typeof name === 'string' && name.trim() ? [[id, name.trim()]] : []))),
      default: typeof values.default === 'string' && values.default ? values.default : null
    };
    this.#store.write(tx => tx.setState('host', 'model-choice', agent, choice));
  }

  /// The model a new conversation on the agent is given when none was asked for: none where
  /// nothing was chosen, which leaves it to the agent's own settings.
  async defaultModel(agent: string): Promise<string | null> {
    const driver = this.#agents.get(agent);
    if (!driver?.capabilities.modelChoice || !this.#saved(agent)) return null;
    const status = await driver.status().catch(() => null);
    return status ? this.#default(agent, this.#offered(agent, this.#ordered(agent, status.models))) : null;
  }

  #apply(status: AgentStatus): AgentStatus {
    if (!status.capabilities.modelChoice || !this.#saved(status.id)) return status;
    const models = this.#ordered(status.id, status.models);
    const offered = this.#offered(status.id, models);
    const names = this.#saved(status.id)!.names;
    const chosen = this.#default(status.id, offered);
    const named = (model: AgentModel): AgentModel => ({ ...model, name: names[model.id] ?? model.name, ...(model.id === chosen ? { default: true } : {}) });
    const shown = new Set(offered);
    return { ...status, models: offered.map(named), hiddenModels: models.filter(model => !shown.has(model)).map(named) };
  }

  /// Ones the kept order does not have follow it, as the agent lists them.
  #ordered(agent: string, models: AgentModel[]): AgentModel[] {
    const order = new Map(this.#saved(agent)?.order.map((id, index) => [id, index]));
    return models.toSorted((one, other) => (order.get(one.id) ?? order.size) - (order.get(other.id) ?? order.size));
  }

  /// All of them on a machine that has none of the ones chosen, so it still has models to run.
  #offered(agent: string, models: AgentModel[]): AgentModel[] {
    const shown = this.#saved(agent)?.shown;
    if (!shown) return models;
    const wanted = new Set(shown);
    const offered = models.filter(model => wanted.has(model.id));
    return offered.length ? offered : models;
  }

  /// The default chosen in OrZen, else the agent's own, while offered; else the first offered.
  /// Null where the agent's own is not known and nothing hides it.
  #default(agent: string, offered: AgentModel[]): string | null {
    const choice = this.#saved(agent);
    const has = (id: string | null | undefined) => Boolean(id) && offered.some(model => model.id === id);
    if (has(choice?.default)) return choice!.default;
    const own = this.#own(agent);
    if (has(own)) return own;
    return own || choice?.shown ? offered[0]?.id ?? null : null;
  }

  #own(agent: string): string | null {
    return this.#agents.get(agent)?.ownModel?.() ?? null;
  }

  #managed(agent: string): AgentDriver {
    const driver = this.#agents.get(agent);
    if (!driver?.capabilities.modelChoice) throw new HostError('unsupported', `${driver?.name ?? agent} 的模型不在这里管理`);
    return driver;
  }

  #saved(agent: string): ModelChoice | null {
    return this.#store.state<ModelChoice>('host', 'model-choice', agent) ?? null;
  }
}
