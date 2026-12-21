import type { OpenSessionOptions } from '../../contracts/agents.ts';
import type { CodexAppServer } from './client.ts';

/// Codex for another machine (`OpenSessionOptions.remote`): its features that work on the files,
/// programs and screen of the machine it runs on are off, and so is every MCP server configured
/// here; the thread and each turn run with no execution environment (`environments: []`, an
/// experimental field), which refuses what is left of its own file tools (apply_patch). Measured
/// with Codex 0.178.0 (2026-12-18): what remains are the `machine` and OrZen tools, web search,
/// goals, the clock and the question; a subagent it spawns calls the `machine` tools too, its
/// `collaboration` tools have no switch since `multi_agent` was deprecated; and with no environment
/// it reads no AGENTS.md of the folder it runs in, while the user's own (~/.codex/AGENTS.md) stays.
const OFF = [
  'shell_tool', 'unified_exec', 'view_image', 'computer_use', 'browser_use', 'browser_use_external', 'in_app_browser',
  'apps', 'plugins', 'image_generation', 'multi_agent', 'hooks'
];

export const NO_ENVIRONMENT = { environments: [] };

/// `configured`: the MCP servers of Codex's own config for that folder (`config/read`).
export function remoteConfig(configured: Record<string, unknown>, options: Pick<OpenSessionOptions, 'mcpServers'>): Record<string, unknown> {
  const given = new Set(options.mcpServers.map(entry => entry.name));
  return {
    ...Object.fromEntries(OFF.map(feature => [`features.${feature}`, false])),
    ...Object.fromEntries(Object.keys(configured).filter(name => !given.has(name)).map(name => [`mcp_servers.${name}.enabled`, false]))
  };
}

/// What a one-shot thread for another machine (`GenerateInput.lent`) and its turn start with: as its sessions.
export async function lentThread(server: CodexAppServer, cwd: string): Promise<OneShot> {
  const read = await server.request('config/read', { includeLayers: false, cwd });
  return { thread: { config: remoteConfig(read?.config?.mcp_servers ?? {}, { mcpServers: [] }), ...NO_ENVIRONMENT }, turn: NO_ENVIRONMENT };
}

/// More settings of a one-shot thread, and of the turn it runs.
export interface OneShot {
  thread: Record<string, unknown>;
  turn: Record<string, unknown>;
}
