import { REMOTE_TOOLS_SERVER } from '../../contracts/agents.ts';

export const REMOTE_OWN_TOOLS = ['Agent', 'TodoWrite', 'WebFetch', 'WebSearch', 'AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode', 'TaskOutput', 'TaskStop'];

export function machineToolDecision(toolName: string, mode: string): 'allow' | 'deny' | null {
  const prefix = `mcp__${REMOTE_TOOLS_SERVER}__`;
  if (!toolName.startsWith(prefix)) return null;
  const tool = toolName.slice(prefix.length);
  if (tool === 'Read' || tool === 'Glob' || tool === 'Grep') return 'allow';
  if (mode === 'plan') return 'deny';
  return mode === 'acceptEdits' && (tool === 'Write' || tool === 'Edit') ? 'allow' : null;
}
