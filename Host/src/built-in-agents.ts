import type { ChildProcess } from 'node:child_process';
import { AcpDriver } from './agents/acp/driver.ts';
import { antigravityAgent, antigravityFlavor } from './agents/acp/antigravity.ts';
import { openCodeAgent, openCodeFlavor } from './agents/acp/opencode.ts';
import { deepSeekAgent, deepSeekFlavor } from './agents/acp/deepseek.ts';
import type { AcpAgentConfig } from './agents/acp/session.ts';
import type { AcpFlavor } from './agents/acp/flavor.ts';
import { lateAgent } from './agents/late.ts';
import { ClaudeDriver } from './agents/claude/driver.ts';
import { CodexDriver } from './agents/codex/driver.ts';
import { PiDriver } from './agents/pi/driver.ts';
import { RemoteDriver } from './agents/remote/driver.ts';
import { borrowable, type BorrowableAgent } from './agents/remote/choice.ts';
import type { AgentDriver, AgentTrace } from './contracts/agents.ts';
import type { Log } from './contracts/extensions.ts';
import type { Config } from './config.ts';
import { packageVersion } from './server/version.ts';

export interface BuiltInAgentsOptions {
  config: Pick<Config, 'claudePath' | 'codexPath' | 'piPath' | 'dataDirectory' | 'acpAgents' | 'onlyAgents'>;
  environment: () => Promise<NodeJS.ProcessEnv>;
  log: Log;
  /// What one agent's driver gets besides: where it traces to and who keeps its processes.
  extra?: (agent: string) => { trace?: AgentTrace; onProcess?: (child: ChildProcess) => void };
}

const BUILT_IN_FLAVORS: Record<string, AcpFlavor | undefined> = { antigravity: antigravityFlavor, opencode: openCodeFlavor, deepseek: deepSeekFlavor };

/// The agents a host has: its own, which it lends to the owner's other machines and borrows from
/// them when it does not have one itself (docs/connection.md), and the ones configured by command.
export function builtInAgents({ config, environment, log, extra = () => ({}) }: BuiltInAgentsOptions): { agents: AgentDriver[]; runs: AgentDriver[]; uses: BorrowableAgent[] } {
  const acp = (agent: AcpAgentConfig) => new AcpDriver(agent, { environment, hostVersion: packageVersion(), dataDirectory: config.dataDirectory, log, ...extra(agent.id) });
  const late = (id: string, name: string, find: () => Promise<AcpAgentConfig | null>) =>
    lateAgent(id, name, async () => { const found = await find(); return found && acp(found); });
  const only = (agent: AgentDriver) => config.onlyAgents.length === 0 || config.onlyAgents.includes(agent.id);
  const own = [
    new ClaudeDriver({ executablePath: config.claudePath, dataDirectory: config.dataDirectory, environment, log, ...extra('claude-code') }),
    new CodexDriver({ executablePath: config.codexPath, environment, hostVersion: packageVersion(), log, ...extra('codex') }),
    new PiDriver({ executablePath: config.piPath, environment, log, ...extra('pi') }),
    ...[
      late('antigravity', 'Antigravity', () => antigravityAgent(environment, { dataDirectory: config.dataDirectory, log })),
      late('opencode', 'OpenCode', () => openCodeAgent(environment)),
      late('deepseek', 'DeepSeek', () => deepSeekAgent(environment))
    ].filter(agent => !config.acpAgents.some(configured => configured.id === agent.id))
  ].filter(only);
  const configured = config.acpAgents.map(agent => acp({ ...agent, flavor: BUILT_IN_FLAVORS[agent.id] })).filter(only);
  const uses = own.map(local => borrowable(local, new RemoteDriver({ agent: local.id, name: local.name, environment, log, dataDirectory: config.dataDirectory, onProcess: extra(local.id).onProcess })));
  return { agents: [...uses, ...configured], runs: [...own, ...configured], uses };
}
