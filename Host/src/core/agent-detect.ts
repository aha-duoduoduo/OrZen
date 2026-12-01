import type { AgentDriver } from '../contracts/agents.ts';
import { ucuProgram, type UcuSearch } from '../contracts/ucu.ts';

export interface AgentPresence {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  /// Null when it is not installed, or its adapter cannot tell.
  signedIn: boolean | null;
}

/// What the first start shows: each agent run on this machine, whether it is installed and signed
/// in, and whether UCU (which OrZen uses to work in the Mac's apps) is. Only reads: nothing is installed and no sign-in starts. An agent another
/// machine runs is not this one's to show.
export async function detectAgents(agents: Map<string, AgentDriver>, home: string, ucuSearch: UcuSearch = {}): Promise<{ agents: AgentPresence[]; ucu: { installed: boolean } }> {
  const found = await Promise.all([...agents.values()].filter(driver => driver.program).map(async (driver): Promise<AgentPresence> => {
    const version = await driver.program!.version().catch(() => null);
    const signedIn = version ? await driver.signedIn?.().catch(() => null) ?? null : null;
    return { id: driver.id, name: driver.name, installed: Boolean(version), version, signedIn };
  }));
  return { agents: found, ucu: { installed: ucuProgram(home, ucuSearch) !== null } };
}
