import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { McpServer } from '../../contracts/agents.ts';

/// What every Claude Code a Host starts runs with. Its own
/// messaging between the sessions on this machine is off (an undocumented switch, seen to work in
/// 2.1.318: no session list, no inbox socket, messages to its own subagents still go): OrZen's
/// tools are the one way its conversations reach each other, on any agent and machine.
export const SESSION_VARIABLES: Readonly<Record<string, string>> = { CLAUDE_CODE_HARBOR_KITE: '0' };

/// MCP servers by name, as Claude Code takes them, through its SDK or on its command line.
export function mcpServers(servers: McpServer[]): Record<string, McpServerConfig> {
  return Object.fromEntries(servers.map(server => [server.name, mcpConfig(server)]));
}

/// The tool name prefixes of trusted servers, whose tools run without asking.
export function trustedPrefixes(servers: McpServer[]): string[] {
  return servers.filter(server => server.trusted).map(server => `mcp__${server.name}__`);
}

function mcpConfig(server: McpServer): McpServerConfig {
  return server.type === 'http'
    ? { type: 'http', url: server.url, ...(server.headers ? { headers: server.headers } : {}) }
    : { type: 'stdio', command: server.command, args: server.args, ...(server.env ? { env: server.env } : {}) };
}
