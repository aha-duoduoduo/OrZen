import { REMOTE_TOOLS_SERVER } from '../../contracts/agents.ts';

/// Claude Code's own tools that stay when it works on another machine: none touch files or commands
/// here. Those are that machine's (`REMOTE_TOOLS_SERVER`), through MCP.
export const REMOTE_OWN_TOOLS = ['Agent', 'TodoWrite', 'WebFetch', 'WebSearch', 'AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode', 'TaskOutput', 'TaskStop'];

/// What a machine's tools do without asking, as Claude Code's own do in each mode: reading always,
/// changing files when edits are accepted, nothing that changes anything while planning.
export function machineToolDecision(toolName: string, mode: string): 'allow' | 'deny' | null {
  const prefix = `mcp__${REMOTE_TOOLS_SERVER}__`;
  if (!toolName.startsWith(prefix)) return null;
  const tool = toolName.slice(prefix.length);
  if (tool === 'Read' || tool === 'Glob' || tool === 'Grep') return 'allow';
  if (mode === 'plan') return 'deny';
  return mode === 'acceptEdits' && (tool === 'Write' || tool === 'Edit') ? 'allow' : null;
}
