import { homedir } from 'node:os';
import { agentSetup } from './desktop-apps.ts';
import { COMPACT_AT_OPTION, COORDINATOR_COMPACT_OPTION, DEFAULT_PERMISSION_OPTION, type AgentDriver, type AgentStatus } from '../contracts/agents.ts';
import type { SettingSpec } from '../contracts/extensions.ts';
import { HostError } from '../contracts/errors.ts';
import type { Store } from '../store/store.ts';
import { changedSettings, describeSettings, settingValues } from './settings.ts';

/// The options adapters declare for how they run their agent on this machine, such as the name
/// Claude Code gives its requests: saved values over the declared defaults, handed to the adapter
/// when the Host starts and whenever they change. The apps show them as they show extensions'.
export class AgentOptions {
  #store: Store;
  #agents: Map<string, AgentDriver>;

  constructor(store: Store, agents: Map<string, AgentDriver>) {
    this.#store = store;
    this.#agents = agents;
  }

  /// Gives every adapter with options its values.
  apply(): void {
    for (const driver of this.#agents.values()) if (driver.options?.length) driver.configure?.(this.#values(driver));
  }

  /// The declared options with their values, for the apps; a secret only says whether it is set.
  describe(agent: string): (SettingSpec & { value: unknown })[] {
    return describeSettings(this.#agents.get(agent)?.options ?? [], this.#saved(agent));
  }

  /// Saves values after checking them against the declared options; null resets one.
  configure(agent: string, values: Record<string, unknown>): void {
    const driver = this.#agents.get(agent);
    if (!driver?.options?.length) throw new HostError('not_found', `${agent} 没有选项`);
    const saved = changedSettings(driver.options, this.#saved(agent), values);
    this.#store.write(tx => tx.setState('host', 'agent-options', agent, saved));
    driver.configure?.(this.#values(driver));
  }

  /// The permission mode the agent's conversations start in, when it has that option.
  defaultPermission(agent: string): string | null {
    const driver = this.#agents.get(agent);
    const value = driver?.options?.some(spec => spec.key === DEFAULT_PERMISSION_OPTION) ? this.#values(driver)[DEFAULT_PERMISSION_OPTION] : null;
    return typeof value === 'string' ? value : null;
  }

  /// Where regular conversations on the agent compact, when it has that option; null for where
  /// its own settings put it.
  compactAt(agent: string): number | null {
    return this.#compactOption(agent, COMPACT_AT_OPTION);
  }

  /// Where a project's coordinator on the agent compacts, when it has that option; null for
  /// where its own settings put it.
  coordinatorCompactAt(agent: string): number | null {
    return this.#compactOption(agent, COORDINATOR_COMPACT_OPTION);
  }

  #compactOption(agent: string, key: string): number | null {
    const driver = this.#agents.get(agent);
    if (!driver?.options?.some(spec => spec.key === key)) return null;
    const value = Number(this.#values(driver)[key]);
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  #values(driver: AgentDriver): Record<string, unknown> {
    return settingValues(driver.options ?? [], this.#saved(driver.id));
  }

  #saved(agent: string): Record<string, unknown> {
    return this.#store.state<Record<string, unknown>>('host', 'agent-options', agent) ?? {};
  }
}

/// Every agent's status; one that fails to report counts as unavailable.
export function agentStatuses(agents: Map<string, AgentDriver>): Promise<AgentStatus[]> {
  return Promise.all([...agents.values()].map(async agent => {
    const status = await agent.status().catch((error): AgentStatus => ({
      id: agent.id, name: agent.name, available: false, reason: String(error?.message ?? error), version: null,
      models: [], permissionModes: [], capabilities: agent.capabilities, commands: []
    }));
    const installed = status.available || status.version !== null || await programHere(agent);
    // Not available while installed: signed out, or failing.
    const signedIn = installed && !status.available ? await agent.signedIn?.().catch(() => null) ?? null : null;
    return {
      ...status,
      installed,
      setup: await agentSetup(agent.id, { installed, signedIn }, homedir()),
      capabilities: { ...status.capabilities, import: status.capabilities.import ?? Boolean(agent.listSessions && agent.readSession) }
    };
  }));
}

/// Whether an agent that does not start has its program here all the same (not signed in, or
/// failing), asked at most every 30 seconds, as the apps ask for the agents.
const programs = new WeakMap<AgentDriver, { at: number; here: Promise<boolean> }>();
function programHere(agent: AgentDriver): Promise<boolean> {
  const known = programs.get(agent);
  if (known && Date.now() - known.at < 30_000) return known.here;
  const here = agent.program ? agent.program.version().then(Boolean, () => false) : Promise.resolve(false);
  programs.set(agent, { at: Date.now(), here });
  return here;
}
