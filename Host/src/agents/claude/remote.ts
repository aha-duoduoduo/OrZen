import { REMOTE_TOOLS_SERVER } from '../../contracts/agents.ts';
import { machineToolAllowed } from '../tools.ts';

export const REMOTE_OWN_TOOLS = ['Agent', 'TodoWrite', 'WebFetch', 'WebSearch', 'AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode', 'TaskOutput', 'TaskStop'];

export function machineToolDecision(toolName: string, input: unknown, mode: string, remote: { cwd: string }): 'allow' | 'deny' | null {
  const prefix = `mcp__${REMOTE_TOOLS_SERVER}__`;
  if (!toolName.startsWith(prefix)) return null;
  const tool = toolName.slice(prefix.length);
  if (machineToolAllowed(tool, input, remote, false)) return 'allow';
  if (mode === 'plan') return 'deny';
  return machineToolAllowed(tool, input, remote, mode === 'acceptEdits') ? 'allow' : null;
}
