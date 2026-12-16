import type { AgentDriver, AgentSetup } from '../contracts/agents.ts';
import { ucuProgram, type UcuSearch } from '../contracts/ucu.ts';
import { agentSetup, hasDesktopApp } from './desktop-apps.ts';

export interface AgentPresence {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  /// Null when it is not installed, or its adapter cannot tell.
  signedIn: boolean | null;
  /// Its desktop app is here while its CLI is not, or is not signed in.
  setup: AgentSetup | null;
}

/// What the first start shows: each agent run on this machine, whether it is installed and signed
/// in, what is left to do for one whose desktop app is here without its CLI, and whether UCU (which
/// OrZen uses to work in the Mac's apps) is. Only reads: nothing is installed and no sign-in starts.
/// An agent another machine runs is not this one's to show.
export async function detectAgents(agents: Map<string, AgentDriver>, home: string, ucuSearch: UcuSearch = {}): Promise<{ agents: AgentPresence[]; ucu: { installed: boolean } }> {
  const checked = await Promise.all([...agents.values()].map(async (driver): Promise<AgentPresence | null> => {
    // One whose CLI was not found looks for it again (at most every 30 seconds, `lateAgent`) as
    // it reports how it stands, so a CLI-only agent or one installed meanwhile comes in before filtering.
    if (!driver.program) await driver.status().catch(() => null);
    if (!driver.program && !await hasDesktopApp(driver.id, home)) return null;
    const version = await driver.program?.version().catch(() => null) ?? null;
    const signedIn = version ? await driver.signedIn?.().catch(() => null) ?? null : null;
    const setup = await agentSetup(driver.id, { installed: Boolean(version), signedIn }, home);
    return { id: driver.id, name: driver.name, installed: Boolean(version), version, signedIn, setup };
  }));
  return { agents: checked.filter(entry => entry !== null), ucu: { installed: await ucuProgram(home, ucuSearch) !== null } };
}
